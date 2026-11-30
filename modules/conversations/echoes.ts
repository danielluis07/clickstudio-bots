import { and, eq, isNull, sql } from "drizzle-orm";
import type { Database, Transaction } from "@/db/database";
import { message } from "@/db/schema";
import type { ChannelRoute } from "@/modules/channels";
import type { TenantScope } from "@/modules/tenancy";
import { withConversationAdmission } from "@/modules/conversations/contact-deletion";
import { lockConversation } from "@/modules/conversations/conversation-lock";
import { handOff } from "@/modules/conversations/handoff";
import type { InboundMessage } from "@/modules/conversations/inbound";
import { applyEarlyStatus } from "@/modules/conversations/statuses";
import { handOffUndelivered } from "@/modules/conversations/undelivered";
import { lockWamid } from "@/modules/conversations/wamid-lock";
import type { AlertPing } from "@/platform/notifier";

// A message a Member sent from the WhatsApp Business app or a companion
// device, which coexistence echoes to the platform. Media keeps only its kind
// and optional caption, as inbound media does.
export type MessageEcho = Pick<InboundMessage, "type" | "text"> & {
  wamid: string;
  // The Contact's wa_id, null while they hide their number.
  to: string | null;
  bsuid?: string | null;
  username?: string | null;
  sentAt: Date;
  receivedAt?: Date;
  onClosed?: (conversationIds: string[]) => void;
};

// What an echo was: a Member's reply from the app, or the echo of a message
// the platform sent itself. Only an app reply is Members' activity, which
// Handoff relies on; ownership is never inferred any other way.
export type EchoClassification = {
  echo: "app_reply" | "own_echo";
  conversationId: string;
};

// Settles the app echoes filed while the Bot's reply awaited its wamid. Those
// still standing once the reply has its wamid were a Member's app replies.
export const resolveUnresolvedEchoes = async (
  tx: Transaction,
  tenantId: string,
  conversationId: string,
  { handOff: handsOff }: { handOff: boolean },
) => {
  const resolved = await tx
    .update(message)
    .set({ echoUnresolved: false })
    .where(
      and(
        eq(message.tenantId, tenantId),
        eq(message.conversationId, conversationId),
        eq(message.echoUnresolved, true),
      ),
    )
    .returning({ id: message.id });
  if (handsOff && resolved.length) await handOff(tx, { tenantId }, conversationId, "app_reply");
};

// Gives the Tenant's sent message the wamid Meta answered with. Its echo may
// have been filed as an app reply before that answer; it was this message all
// along, so the echo's row gives way and its delivery status carries over.
// A Bot reply Meta has already reported as failed hands off to the team, and
// the Alerts that raises are added to `alerts`, for the caller to announce
// after the transaction commits.
// Returns whether this is a newly acknowledged production Bot reply. The caller
// records its usage in this same transaction, so neither write can commit alone.
export const recordSentWamid = async (
  tx: Transaction,
  scope: ChannelRoute | TenantScope,
  messageId: string,
  wamid: string,
  alerts?: AlertPing[],
) => {
  const { tenantId } = scope;
  await lockWamid(tx, tenantId, wamid);
  const [sent] = await tx
    .select({
      origin: message.origin,
      conversationId: message.conversationId,
      createdAt: message.createdAt,
    })
    .from(message)
    .where(and(eq(message.id, messageId), eq(message.tenantId, tenantId)));
  if (sent) await lockConversation(tx, tenantId, sent.conversationId);
  const [echoed] = await tx
    .delete(message)
    .where(and(eq(message.tenantId, tenantId), eq(message.wamid, wamid), eq(message.origin, "app")))
    .returning({ status: message.status, failureCode: message.failureCode });
  const acknowledged = await tx
    .update(message)
    .set({
      wamid,
      failureCode: echoed?.failureCode ?? null,
      status:
        echoed?.status ??
        sql`case when ${message.origin} = 'bot' then 'sent' else ${message.status} end`,
    })
    .where(and(eq(message.id, messageId), eq(message.tenantId, tenantId), isNull(message.wamid)))
    .returning({
      origin: message.origin,
      direction: message.direction,
      imported: message.imported,
      type: message.type,
    });
  const reply = acknowledged[0];
  // A status that won the race with Meta's answer was kept for this wamid.
  const early = reply ? await applyEarlyStatus(tx, tenantId, wamid) : null;
  if (sent?.origin === "bot") {
    await resolveUnresolvedEchoes(tx, tenantId, sent.conversationId, { handOff: true });
    // Reported before the wamid was stored: kept for it, or put on its echo's
    // row. A Member whose echo was just resolved is already on it.
    if (reply && (early === "failed" || echoed?.status === "failed"))
      await handOffUndelivered(tx, scope, sent, alerts);
  }
  return (
    reply?.origin === "bot" &&
    reply.direction === "outbound" &&
    reply.type === "text" &&
    !reply.imported
  );
};

const classify = (stored: { origin: string; conversationId: string }): EchoClassification => ({
  echo: stored.origin === "app" ? "app_reply" : "own_echo",
  conversationId: stored.conversationId,
});

// Files an echo not matched to the platform's own send as a Member's reply
// from the app, which silences the Bot. An echo of an own send changes
// nothing. Safe to repeat: a repeated echo is classified as it was the first
// time, and only the first filing hands off.
export const recordMessageEcho = (db: Database, route: ChannelRoute, echo: MessageEcho) =>
  db.transaction(async (tx): Promise<EchoClassification | null> => {
    const findStored = async () => {
      const [stored] = await tx
        .select({ origin: message.origin, conversationId: message.conversationId })
        .from(message)
        .where(and(eq(message.tenantId, route.tenantId), eq(message.wamid, echo.wamid)));
      return stored;
    };
    await lockWamid(tx, route.tenantId, echo.wamid);
    const stored = await findStored();
    if (stored) return classify(stored);

    return withConversationAdmission(
      tx,
      route,
      {
        phone: echo.to,
        bsuid: echo.bsuid,
        username: echo.username,
        receivedAt: echo.receivedAt,
        onClosed: echo.onClosed,
        events: [echo],
        occurredAt: (event) => event.sentAt,
      },
      async ({ tx, conversationId }) => {
        await lockConversation(tx, route.tenantId, conversationId);
        // While the Bot's reply awaits its wamid, this may be that reply's echo.
        const [botSending] = await tx
          .select({ id: message.id })
          .from(message)
          .where(
            and(
              eq(message.tenantId, route.tenantId),
              eq(message.conversationId, conversationId),
              eq(message.origin, "bot"),
              eq(message.status, "pending"),
              isNull(message.wamid),
            ),
          )
          .limit(1);
        const [inserted] = await tx
          .insert(message)
          .values({
            tenantId: route.tenantId,
            conversationId,
            wamid: echo.wamid,
            direction: "outbound",
            origin: "app",
            // Echoed means sent; later statuses move it forward.
            status: "sent",
            type: echo.type,
            text: echo.text,
            sentAt: echo.sentAt,
            echoUnresolved: Boolean(botSending),
          })
          .onConflictDoNothing({ target: [message.tenantId, message.wamid] })
          .returning({ origin: message.origin, conversationId: message.conversationId });
        if (inserted) await applyEarlyStatus(tx, route.tenantId, echo.wamid);
        if (inserted && !botSending) await handOff(tx, route, conversationId, "app_reply");
        // A concurrent job stored the same wamid first.
        return classify(inserted ?? (await findStored()));
      },
    );
  });
