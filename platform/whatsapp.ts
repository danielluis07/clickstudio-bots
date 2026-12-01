import { z } from "zod";
import {
  createWhatsAppTokenCipher,
  CredentialRejectedError,
  type EncryptedWhatsAppToken,
  type WhatsAppCredentialContext,
} from "@/platform/whatsapp-credentials";
import { logError } from "@/platform/diagnostics";
import { RetryableError } from "@/platform/retryable";

// Delivery statuses arrive under `messages`; there is no `statuses` field.
export const whatsAppWebhookFields = [
  "messages",
  "account_update",
  "smb_message_echoes",
  "history",
  "smb_app_state_sync",
] as const;

const metaGraphApiUrl = "https://graph.facebook.com";
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Graph API calls carry the app secret, each Tenant's token and every outgoing
// message, so they go only to Meta or to a fake on this machine. Takes a bare
// origin: no path, credentials, query or fragment.
export const isGraphApiOrigin = (value: string) => {
  try {
    const url = new URL(value);
    const bare = url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash;
    if (!bare) return false;
    if (url.origin === metaGraphApiUrl) return true;
    return (
      (url.protocol === "http:" || url.protocol === "https:") && loopbackHosts.has(url.hostname)
    );
  } catch {
    // An unparseable origin is a configuration answer, not a failure.
    return false;
  }
};

// How long one Graph API call may take, its body included. A send makes one
// call, and one refused for the credential a second, shorter one to confirm it.
// Both are part of a Bot turn's worst case (#305).
export const metaTimeoutMs = 15_000;
export const credentialCheckTimeoutMs = 5_000;

type Options = {
  appId: string;
  appSecret: string;
  graphVersion: string;
  // Meta's Graph API origin. Only the browser suite replaces it, with a fake on
  // a loopback address; any other origin is refused (isGraphApiOrigin).
  graphApiUrl?: string;
  activeKeyVersion: string;
  encryptionKeys: Record<string, string>;
  fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
};

const phoneSchema = z.object({
  id: z.string().regex(/^\d+$/),
  display_phone_number: z.string().min(1),
  is_on_biz_app: z.boolean(),
  platform_type: z.string(),
});

// A failed Graph API call. It keeps only Meta's diagnostic codes: never the
// vendor body, URL, header, token or a transport error's message.
export class WhatsAppRequestError extends Error {
  override name = "WhatsAppRequestError";
  constructor(
    readonly httpStatus?: number,
    readonly metaCode?: number,
    readonly metaSubcode?: number,
    readonly fbtraceId?: string,
    options?: ErrorOptions,
  ) {
    super("WhatsApp request failed", options);
  }
}

const metaErrorSchema = z.object({
  error: z.object({
    code: z.number().int().optional().catch(undefined),
    error_subcode: z.number().int().optional().catch(undefined),
    fbtrace_id: z.string().optional().catch(undefined),
  }),
});

const readMetaError = async (response: Response) => {
  // Only the error's codes are kept; the message may echo the request.
  const parsed = metaErrorSchema.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data.error : {};
};

// Meta's throttling codes (application, WABA, Cloud API and pair rate
// limits) and its "try again later" codes.
const transientMetaCodes = new Set([1, 2, 4, 80007, 130429, 131000, 131016, 131056]);

// A send Meta answered with a refusal it may lift: a 429, or a 5xx or
// transient code in Meta's own error body. Meta did not send it. A timeout,
// a dropped connection or a 5xx without Meta's body may have sent.
const isRetryableSend = (error: unknown) =>
  error instanceof WhatsAppRequestError &&
  (error.httpStatus === 429 ||
    (error.metaCode !== undefined &&
      ((error.httpStatus ?? 0) >= 500 || transientMetaCodes.has(error.metaCode))));

// Meta's codes for a credential that no longer grants access: an
// authentication failure (0), an invalid, expired or revoked token (190, and
// 102 for a session), and a permission removed from the app (10, 200-299,
// and WhatsApp's 131005). One such refusal of a send may have another cause,
// so it is confirmed before the owner is asked to reconnect (#307).
const credentialMetaCodes = new Set([0, 10, 102, 190, 131005]);

export const isCredentialRejected = (error: unknown) =>
  error instanceof WhatsAppRequestError &&
  error.metaCode !== undefined &&
  (credentialMetaCodes.has(error.metaCode) || (error.metaCode >= 200 && error.metaCode <= 299));

// The answer to reading the Channel's own number that confirms a rejected
// credential: another refusal for the credential, or Meta no longer showing the
// number to it (100 with subcode 33). A 429 or 5xx confirms nothing.
const confirmsRejection = (error: unknown) =>
  error instanceof WhatsAppRequestError &&
  error.httpStatus !== 429 &&
  (error.httpStatus ?? 0) < 500 &&
  (isCredentialRejected(error) || (error.metaCode === 100 && error.metaSubcode === 33));

// Every failed call is recorded here, as an expected failure that does not
// alert, so callers may answer "unavailable" and discard the error.
// Takes only the Tenant id from the call's input, never the text or phone.
const recordFailure = (operation: string, error: unknown, { tenantId }: { tenantId?: string }) =>
  logError("meta_request_failed", error, { tenantId, operation });

export const createWhatsAppAdapter = (options: Options) => {
  const graphApiUrl = options.graphApiUrl ?? metaGraphApiUrl;
  if (!isGraphApiOrigin(graphApiUrl))
    throw new Error("The Graph API origin must be Meta's or a loopback address");
  const cipher = createWhatsAppTokenCipher(options.activeKeyVersion, options.encryptionKeys);
  const http = options.fetch ?? globalThis.fetch;
  const baseUrl = `${graphApiUrl.replace(/\/+$/, "")}/${options.graphVersion}`;

  const request = async (
    path: string,
    init: RequestInit,
    timeoutMs = metaTimeoutMs,
  ): Promise<unknown> => {
    let response: Response;
    try {
      response = await http(`${baseUrl}/${path}`, {
        ...init,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // The cause's class (TimeoutError, TypeError) is recorded, not its message.
      throw new WhatsAppRequestError(undefined, undefined, undefined, undefined, { cause: error });
    }
    if (!response.ok) {
      const meta = await readMetaError(response);
      throw new WhatsAppRequestError(
        response.status,
        meta.code,
        meta.error_subcode,
        meta.fbtrace_id ?? response.headers.get("x-fb-trace-id") ?? undefined,
      );
    }
    try {
      return await response.json();
    } catch (error) {
      throw new WhatsAppRequestError(response.status, undefined, undefined, undefined, {
        cause: error,
      });
    }
  };

  // Whether the token really lost access to the Channel's number. Only Meta
  // saying so counts: a read that fails for another reason confirms nothing,
  // and the next refused send asks again.
  const confirmCredentialRejected = async (
    input: WhatsAppCredentialContext & { credential: EncryptedWhatsAppToken },
  ) => {
    try {
      await request(
        `${input.phoneNumberId}?fields=id`,
        { headers: { Authorization: `Bearer ${cipher.decrypt(input.credential, input)}` } },
        credentialCheckTimeoutMs,
      );
      return false;
    } catch (error) {
      recordFailure("confirmCredential", error, input);
      return confirmsRejection(error);
    }
  };

  return {
    async exchangeSignup(input: {
      tenantId: string;
      code: string;
      wabaId: string;
      phoneNumberId?: string;
    }) {
      try {
        const result = await request("oauth/access_token", {
          method: "POST",
          body: new URLSearchParams({
            client_id: options.appId,
            client_secret: options.appSecret,
            code: input.code,
          }),
        });
        const { access_token: token } = z.object({ access_token: z.string().min(1) }).parse(result);
        // The browser's asset ids are hints. Meta must authorize the WABA and
        // confirm that the selected phone is registered for coexistence.
        const phones = z
          .object({ data: z.array(phoneSchema) })
          .parse(
            await request(
              `${input.wabaId}/phone_numbers?fields=id,display_phone_number,is_on_biz_app,platform_type&limit=100`,
              { headers: { Authorization: `Bearer ${token}` } },
            ),
          );
        const candidates = phones.data.filter(
          (phone) =>
            phone.is_on_biz_app &&
            phone.platform_type === "CLOUD_API" &&
            (!input.phoneNumberId || phone.id === input.phoneNumberId),
        );
        if (candidates.length !== 1) throw new Error();
        const phone = candidates[0];
        const context = { tenantId: input.tenantId, wabaId: input.wabaId, phoneNumberId: phone.id };
        return {
          phoneNumberId: phone.id,
          displayPhoneNumber: phone.display_phone_number,
          credential: cipher.encrypt(token, context),
        };
      } catch (error) {
        recordFailure("exchangeSignup", error, { tenantId: input.tenantId });
        throw new Error("WhatsApp signup failed", { cause: error });
      }
    },

    async subscribe(input: WhatsAppCredentialContext & { credential: EncryptedWhatsAppToken }) {
      try {
        // WABA subscriptions inherit the app's configured fields. Verify those
        // fields rather than claiming that subscribed_apps configures them.
        const appSubscriptions = z
          .object({
            data: z.array(
              z.object({
                object: z.string(),
                active: z.boolean(),
                fields: z.array(z.union([z.string(), z.object({ name: z.string() })])),
              }),
            ),
          })
          .parse(
            await request(`${options.appId}/subscriptions`, {
              headers: { Authorization: `Bearer ${options.appId}|${options.appSecret}` },
            }),
          );
        const fields = new Set(
          appSubscriptions.data
            .filter(
              (subscription) =>
                subscription.object === "whatsapp_business_account" && subscription.active,
            )
            .flatMap((subscription) =>
              subscription.fields.map((field) => (typeof field === "string" ? field : field.name)),
            ),
        );
        if (!whatsAppWebhookFields.every((field) => fields.has(field))) {
          return { ok: false as const, error: "missing_webhook_fields" as const };
        }
        const result = await request(`${input.wabaId}/subscribed_apps`, {
          method: "POST",
          headers: { Authorization: `Bearer ${cipher.decrypt(input.credential, input)}` },
        });
        if (!z.object({ success: z.literal(true) }).safeParse(result).success) {
          throw new Error();
        }
        return { ok: true as const };
      } catch (error) {
        recordFailure("subscribe", error, input);
        return { ok: false as const, error: "subscription_failed" as const };
      }
    },

    async unsubscribe(input: WhatsAppCredentialContext & { credential: EncryptedWhatsAppToken }) {
      try {
        const result = await request(`${input.wabaId}/subscribed_apps`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${cipher.decrypt(input.credential, input)}` },
        });
        return { ok: z.object({ success: z.literal(true) }).safeParse(result).success };
      } catch (error) {
        recordFailure("unsubscribe", error, input);
        return { ok: false };
      }
    },

    async requestAppSync(
      input: WhatsAppCredentialContext & {
        credential: EncryptedWhatsAppToken;
        syncType: "smb_app_state_sync" | "history";
      },
    ) {
      try {
        const result = await request(`${input.phoneNumberId}/smb_app_data`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cipher.decrypt(input.credential, input)}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ messaging_product: "whatsapp", sync_type: input.syncType }),
        });
        // Acceptance only; whether the business shares its history arrives later.
        return { ok: z.object({ request_id: z.string().min(1) }).safeParse(result).success };
      } catch (error) {
        recordFailure("requestAppSync", error, input);
        return { ok: false };
      }
    },

    async sendText(
      input: WhatsAppCredentialContext & {
        credential: EncryptedWhatsAppToken;
        text: string;
        // A phone number or, under its own name, a BSUID.
      } & ({ to: string } | { recipient: string }),
    ) {
      try {
        const token = cipher.decrypt(input.credential, input);
        const result = await request(`${input.phoneNumberId}/messages`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            ...("to" in input ? { to: input.to } : { recipient: input.recipient }),
            type: "text",
            text: { body: input.text, preview_url: false },
          }),
        });
        const {
          messages: [sent],
        } = z.object({ messages: z.tuple([z.object({ id: z.string().min(1) })]) }).parse(result);
        return { wamid: sent.id };
      } catch (error) {
        recordFailure("sendText", error, input);
        if (isCredentialRejected(error)) {
          if (await confirmCredentialRejected(input))
            throw new CredentialRejectedError("WhatsApp credential rejected", { cause: error });
          // Not retried, so a turn confirms at most once.
          throw new Error("WhatsApp send failed", { cause: error });
        }
        if (isRetryableSend(error))
          throw new RetryableError("WhatsApp send refused", { cause: error });
        throw new Error("WhatsApp send failed", { cause: error });
      }
    },

    // Meta shows "digitando…" until the next message, or for up to 25 s.
    async indicateTyping(
      input: WhatsAppCredentialContext & { credential: EncryptedWhatsAppToken; wamid: string },
    ) {
      try {
        const token = cipher.decrypt(input.credential, input);
        await request(`${input.phoneNumberId}/messages`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            status: "read",
            message_id: input.wamid,
            typing_indicator: { type: "text" },
          }),
        });
      } catch (error) {
        recordFailure("indicateTyping", error, input);
        throw new Error("WhatsApp typing indicator failed", { cause: error });
      }
    },
  };
};
