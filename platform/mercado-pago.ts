import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { isMercadoPagoCode } from "@/platform/diagnostics";

const apiUrl = "https://api.mercadopago.com";

// A failed Mercado Pago call. It keeps only the HTTP status and, for a
// refusal, Mercado Pago's validated error code: never the vendor body, URL,
// header or token.
export class MercadoPagoRequestError extends Error {
  override name = "MercadoPagoRequestError";
  constructor(
    readonly httpStatus?: number,
    readonly code?: string,
    options?: ErrorOptions,
  ) {
    super("Mercado Pago request failed", options);
  }
}

// Mercado Pago's ids are digits or hex; anything else could reach another
// path.
export const isMercadoPagoResourceId = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

const resourceId = (id: string) => {
  if (!isMercadoPagoResourceId(id)) throw new MercadoPagoRequestError();
  return id;
};

const centsOf = (amount: number) => Math.round(amount * 100);
const dateOf = (value: string | null | undefined) => (value ? new Date(value) : null);

// Ours is text, but the search reference's example shows a number.
const externalReferenceSchema = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((value) => (value ? String(value) : null));

const preapprovalSchema = z.object({
  id: z.string().min(1),
  status: z.string().min(1),
  payer_email: z.string().nullish(),
  auto_recurring: z.object({ transaction_amount: z.coerce.number() }),
  next_payment_date: z.string().nullish(),
  // The charge history in the preapproval reference.
  summarized: z
    .object({
      last_charged_date: z.string().nullish(),
      last_charged_amount: z.coerce.number().nullish(),
    })
    .nullish(),
  last_modified: z.string().min(1),
  date_created: z.string().nullish(),
  // The card's brand (`visa`, `master`, …). The preapproval reference
  // returns no last digits of the card.
  payment_method_id: z.string().nullish(),
  external_reference: externalReferenceSchema,
});

const preapprovalSearchSchema = z.object({
  paging: z.object({ total: z.number() }),
  results: z.array(
    z.object({ id: z.string().min(1), external_reference: externalReferenceSchema }),
  ),
});

const paymentSchema = z.object({
  id: z.union([z.number(), z.string()]),
  status: z.string().min(1),
  status_detail: z.string().nullish(),
  transaction_amount: z.coerce.number(),
  date_created: z.string().min(1),
  date_approved: z.string().nullish(),
  date_last_updated: z.string().nullish(),
  external_reference: z.string().nullish(),
  // Where Mercado Pago names the preapproval a charge belongs to. Not in the
  // payments reference. In the sandbox a renewal had `metadata.preapproval_id`;
  // the first charge had neither, and is matched by `external_reference`.
  point_of_interaction: z
    .object({
      transaction_data: z.object({ subscription_id: z.string().nullish() }).nullish(),
    })
    .nullish(),
  metadata: z.object({ preapproval_id: z.string().nullish() }).nullish(),
});

const chargebackSchema = z.object({
  payments: z.array(z.union([z.number(), z.string()])),
});

const authorizedPaymentSchema = z.object({
  preapproval_id: z.string().min(1),
  payment: z.object({ id: z.union([z.number(), z.string()]) }).nullish(),
});

const authorizedPaymentSearchSchema = z.object({
  paging: z.object({ total: z.number(), limit: z.number() }),
  results: z.array(authorizedPaymentSchema.extend({ date_created: z.string().min(1) })),
});

const toSubscription = (body: unknown) => {
  const preapproval = preapprovalSchema.parse(body);
  const lastChargedAt = dateOf(preapproval.summarized?.last_charged_date);
  const lastChargedAmount = preapproval.summarized?.last_charged_amount;
  return {
    id: preapproval.id,
    status: preapproval.status,
    payerEmail: preapproval.payer_email || null,
    amountCents: centsOf(preapproval.auto_recurring.transaction_amount),
    nextChargeAt: dateOf(preapproval.next_payment_date),
    lastCharge:
      lastChargedAt && typeof lastChargedAmount === "number"
        ? { at: lastChargedAt, amountCents: centsOf(lastChargedAmount) }
        : null,
    modifiedAt: new Date(preapproval.last_modified),
    createdAt: new Date(preapproval.date_created || preapproval.last_modified),
    cardBrand: preapproval.payment_method_id || null,
    externalReference: preapproval.external_reference,
  };
};

const httpStatusOf = (error: unknown) =>
  error instanceof MercadoPagoRequestError ? error.httpStatus : undefined;

// These don't refuse the card: a revoked or wrong token (401, 403), nothing
// there (404), a timeout (408), a conflict (409, an idempotency key already
// used) and a rate limit (429).
const failedCallStatuses = [401, 403, 404, 408, 409, 429];

// Any other 4xx is Mercado Pago refusing the card or the request.
const isRefusalStatus = (status: number) =>
  status >= 400 && status < 500 && !failedCallStatuses.includes(status);

const isRefusal = (error: unknown) => isRefusalStatus(httpStatusOf(error) ?? 0);

const causeSchema = z.array(z.unknown());
const codeSchema = z.looseObject({ code: z.unknown() }).partial();
const errorBodySchema = z
  .object({ cause: z.unknown(), code: z.unknown(), error: z.unknown() })
  .partial();

// `cause[].code` is the most specific, then `code` or `error`
// (`bad_request`). Undefined when there is none, all are malformed or the
// body isn't JSON.
const errorCodeOf = async (response: Response) => {
  try {
    const { cause, code, error } = errorBodySchema.parse(await response.json());
    const causes = causeSchema.parse([cause].flat());
    const causeCodes = causes.map((each) => codeSchema.safeParse(each).data?.code);
    return [...causeCodes, code, error]
      .map((each) => (typeof each === "number" ? String(each) : each))
      .find(isMercadoPagoCode);
  } catch {
    // The status alone already says the card was refused.
    return undefined;
  }
};

const searchPageSize = 50;

// Subscriptions (`preapproval`) and the payments that settle them, on Mercado
// Pago's REST API. Implements `SubscriptionGateway` (`modules/billing`).
export const createMercadoPagoGateway = ({
  accessToken,
  fetch = globalThis.fetch,
}: {
  accessToken: string;
  fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
}) => {
  const call = async (
    method: string,
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ) => {
    let response: Response;
    try {
      response = await fetch(`${apiUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new MercadoPagoRequestError(undefined, undefined, { cause: error });
    }
    if (!response.ok) {
      if (isRefusalStatus(response.status))
        throw new MercadoPagoRequestError(response.status, await errorCodeOf(response));
      await response.body?.cancel();
      throw new MercadoPagoRequestError(response.status);
    }
    return response.json() as Promise<unknown>;
  };

  // Every result of a search, page by page. `beforeRequest` is called before
  // each, and may throw to stop.
  const everyPage = async <T>(
    path: string,
    filter: Record<string, string>,
    schema: z.ZodType<{ paging: { total: number }; results: T[] }>,
    beforeRequest?: () => void,
  ) => {
    const results: T[] = [];
    while (true) {
      const query = new URLSearchParams({
        ...filter,
        offset: String(results.length),
        limit: String(searchPageSize),
      });
      beforeRequest?.();
      const page = schema.parse(await call("GET", `${path}?${query}`));
      results.push(...page.results);
      if (!page.results.length || results.length >= page.paging.total) return results;
    }
  };

  const getPreapproval = async (id: string) =>
    toSubscription(await call("GET", `/preapproval/${resourceId(id)}`));

  // The preapproval a request answers with, or `rejected` when Mercado Pago
  // refuses it.
  const subscriptionOrRejected = async (request: () => Promise<unknown>) => {
    try {
      return { ok: true as const, subscription: toSubscription(await request()) };
    } catch (error) {
      if (isRefusal(error)) return { ok: false as const, error: "rejected" as const, cause: error };
      throw error;
    }
  };

  return {
    async createSubscription(subscription: {
      cardToken: string;
      payerEmail: string;
      amountCents: number;
      startDate: Date | null;
      reason: string;
      externalReference: string;
      idempotencyKey: string;
      backUrl: string;
    }) {
      const body = {
        reason: subscription.reason,
        external_reference: subscription.externalReference,
        payer_email: subscription.payerEmail,
        card_token_id: subscription.cardToken,
        auto_recurring: {
          frequency: 1,
          frequency_type: "months",
          transaction_amount: subscription.amountCents / 100,
          currency_id: "BRL",
          ...(subscription.startDate ? { start_date: subscription.startDate.toISOString() } : {}),
        },
        back_url: subscription.backUrl,
        status: "authorized",
      };
      return subscriptionOrRejected(() =>
        // The header isn't documented for preapprovals, so nothing relies on it.
        call("POST", "/preapproval", body, {
          "X-Idempotency-Key": subscription.idempotencyKey,
        }),
      );
    },

    fetchSubscription: getPreapproval,

    async findSubscription(id: string) {
      try {
        return await getPreapproval(id);
      } catch (error) {
        if ([400, 403, 404].includes(httpStatusOf(error) ?? 0)) return null;
        throw error;
      }
    },

    // `GET /preapproval/search` has no filter by external reference, so all of
    // the payer's are read and matched here, and if none matches all of the
    // account's, since Mercado Pago may hold another email for the payer.
    async searchSubscriptions(
      by: { payerEmail: string; externalReference: string },
      beforeRequest?: () => void,
    ) {
      const matching = async (filter: { payer_email?: string }) => {
        const found = await everyPage(
          "/preapproval/search",
          filter,
          preapprovalSearchSchema,
          beforeRequest,
        );
        const ours = found.filter((each) => each.external_reference === by.externalReference);
        return ours.map(({ id }) => id);
      };
      const ids = by.payerEmail ? await matching({ payer_email: by.payerEmail }) : [];
      return ids.length ? ids : matching({});
    },

    async updateSubscription(id: string, change: { status: "cancelled" }) {
      return toSubscription(
        await call("PUT", `/preapproval/${resourceId(id)}`, { status: change.status }),
      );
    },

    // "Alterar cartão do meio de pagamento primário": a PUT with the new
    // `card_token_id`. `status: "authorized"` reactivates a paused one.
    async changeCard(id: string, change: { cardToken: string; resume: boolean }) {
      return subscriptionOrRejected(() =>
        call("PUT", `/preapproval/${resourceId(id)}`, {
          card_token_id: change.cardToken,
          ...(change.resume ? { status: "authorized" } : {}),
        }),
      );
    },

    async fetchPayment(id: string) {
      const payment = paymentSchema.parse(await call("GET", `/v1/payments/${resourceId(id)}`));
      return {
        id: String(payment.id),
        status: payment.status,
        statusDetail: payment.status_detail || null,
        amountCents: centsOf(payment.transaction_amount),
        createdAt: new Date(payment.date_created),
        approvedAt: dateOf(payment.date_approved),
        subscriptionId:
          payment.point_of_interaction?.transaction_data?.subscription_id ||
          payment.metadata?.preapproval_id ||
          null,
        externalReference: payment.external_reference || null,
        modifiedAt: new Date(payment.date_last_updated || payment.date_created),
      };
    },

    async fetchChargebackPaymentIds(id: string) {
      const { payments } = chargebackSchema.parse(
        await call("GET", `/v1/chargebacks/${resourceId(id)}`),
      );
      return payments.map(String);
    },

    async fetchAuthorizedPayment(id: string) {
      const found = authorizedPaymentSchema.parse(
        await call("GET", `/authorized_payments/${resourceId(id)}`),
      );
      return {
        subscriptionId: found.preapproval_id,
        paymentId: found.payment ? String(found.payment.id) : null,
      };
    },

    // `GET /authorized_payments/search?preapproval_id=` documents no sort. The
    // sandbox answered newest first, but that isn't promised, so the newest is
    // picked by `date_created` across the first page and, when there is more
    // than one, the last (`offset`/`limit`, as Mercado Pago's other searches
    // take them). Either order puts it on one of the two (#345).
    async fetchLatestAuthorizedPayment(subscriptionId: string, beforeRequest?: () => void) {
      const path = `/authorized_payments/search?${new URLSearchParams({
        preapproval_id: resourceId(subscriptionId),
      })}`;
      beforeRequest?.();
      const first = authorizedPaymentSearchSchema.parse(await call("GET", path));
      const charges = [...first.results];
      const { total, limit } = first.paging;
      if (total > first.results.length && limit > 0) {
        beforeRequest?.();
        const last = authorizedPaymentSearchSchema.parse(
          await call("GET", `${path}&offset=${Math.max(0, total - limit)}&limit=${limit}`),
        );
        charges.push(...last.results);
      }
      const [latest] = charges.toSorted(
        (a, b) => Date.parse(b.date_created) - Date.parse(a.date_created),
      );
      return latest
        ? {
            subscriptionId: latest.preapproval_id,
            paymentId: latest.payment ? String(latest.payment.id) : null,
          }
        : null;
    },

    // Every page, since the search documents no sort.
    async fetchPaymentIds(subscriptionId: string, beforeRequest?: () => void) {
      const charges = await everyPage(
        "/authorized_payments/search",
        { preapproval_id: resourceId(subscriptionId) },
        authorizedPaymentSearchSchema,
        beforeRequest,
      );
      return charges
        .toSorted((a, b) => Date.parse(a.date_created) - Date.parse(b.date_created))
        .flatMap(({ payment }) => (payment ? [String(payment.id)] : []));
    },
  };
};

// Mercado Pago's `x-signature` header is `ts=<seconds>,v1=<hex>`: the
// HMAC-SHA256, keyed with the webhook's secret, of the manifest
// `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`. A pair whose value is
// missing is left out. This follows the official SDK's validator
// (`WebhookSignatureValidator` in mercadopago/sdk-nodejs). The docs ask for an
// alphanumeric id in lowercase while the SDK signs it as received, so both
// spellings are accepted; either way only the secret's holder could sign it.
// There is no timestamp tolerance: Mercado Pago's retries are not documented
// to re-sign, and replaying a notification changes nothing (billing fetches
// the resource and applies it idempotently).
export const verifyMercadoPagoSignature = ({
  signature,
  requestId,
  dataId,
  secret,
}: {
  signature: string | null;
  requestId: string | null;
  dataId: string | null;
  secret: string;
}) => {
  if (!signature) return false;
  let ts: string | undefined;
  let hash: string | undefined;
  for (const part of signature.split(",")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim().toLowerCase();
    const value = part.slice(separator + 1).trim();
    if (key === "ts") ts = value;
    else if (key === "v1") hash = value.toLowerCase();
  }
  if (!ts || !/^\d+$/.test(ts) || !hash || !/^[0-9a-f]{64}$/.test(hash)) return false;

  const ids = dataId ? [...new Set([dataId.trim(), dataId.trim().toLowerCase()])] : [null];
  return ids.some((id) => {
    const parts = [];
    if (id) parts.push(`id:${id}`);
    if (requestId?.trim()) parts.push(`request-id:${requestId.trim()}`);
    parts.push(`ts:${ts}`);
    const expected = createHmac("sha256", secret)
      .update(`${parts.join(";")};`)
      .digest();
    return timingSafeEqual(expected, Buffer.from(hash, "hex"));
  });
};
