import { z } from "zod";
import type { Billing } from "@/modules/billing";
import { systemClock, type Clock } from "@/platform/clock";
import { logError, reportError, type Diagnostics } from "@/platform/diagnostics";
import {
  isMercadoPagoResourceId,
  MercadoPagoRequestError,
  verifyMercadoPagoSignature,
} from "@/platform/mercado-pago";
import { emptyResponse as empty, parseJson } from "@/server/http";

// Only what routing needs; the resource itself is fetched from Mercado Pago.
const notificationSchema = z
  .object({
    type: z.string().optional().catch(undefined),
    // When the event happened; a retry is expected to resend it unchanged.
    date: z.iso.datetime({ offset: true }).optional().catch(undefined),
    data: z
      .object({ id: z.union([z.string(), z.number()]).optional() })
      .optional()
      .catch(undefined),
  })
  .catch({});

// An authorized payment answers 404 until about a minute after its charge
// (#339), so its first notifications fail. They still answer 500, so Mercado
// Pago sends them again, but are only logged while the event is younger than
// this. One still unreadable after it is reported. Without a `date` it is
// reported at once.
const notReadyFor = 60 * 60 * 1000;

const isNotReadyYet = (type: string, error: unknown, date: string | undefined, now: Date) =>
  type === "subscription_authorized_payment" &&
  error instanceof MercadoPagoRequestError &&
  error.httpStatus === 404 &&
  date !== undefined &&
  now.getTime() - Date.parse(date) < notReadyFor;

// Mercado Pago's webhooks for `subscription_preapproval`,
// `subscription_authorized_payment` and `payment` (ADR 0012). The signed id
// is `data.id` from the query string, else from the body, else the `?id=` of
// legacy notifications; the same id is the one billing fetches. Anything but
// 200 or 201 makes Mercado Pago retry (every 15 minutes, then less often),
// which recovers a failed fetch.
export const createMercadoPagoWebhookRoute = ({
  billing,
  secret,
  diagnostics,
  clock = systemClock,
}: {
  billing: Pick<Billing, "receiveNotification"> | null;
  secret: string | null;
  diagnostics?: Diagnostics;
  clock?: Clock;
}) => ({
  async POST(request: Request) {
    if (!billing || !secret) return empty(503);
    const query = new URL(request.url).searchParams;
    // A notification may come without a body; the query string still names it.
    const body = notificationSchema.parse(parseJson(await request.text()));
    const bodyId = body.data?.id === undefined ? null : String(body.data.id);
    const id = query.get("data.id") ?? bodyId ?? query.get("id");
    const verified = verifyMercadoPagoSignature({
      signature: request.headers.get("x-signature"),
      requestId: request.headers.get("x-request-id"),
      dataId: id,
      secret,
    });
    if (!verified) return empty(401);

    const type = body.type ?? query.get("type") ?? query.get("topic");
    if (!id || !type) return empty(200);
    if (!isMercadoPagoResourceId(id)) return empty(400);
    try {
      await billing.receiveNotification({ type, id });
      return empty(200);
    } catch (error) {
      if (isNotReadyYet(type, error, body.date, clock.now()))
        logError("billing_notification_failed", error, {}, diagnostics?.log);
      else await reportError(diagnostics, "billing_notification_failed", error);
      return empty(500);
    }
  },
});
