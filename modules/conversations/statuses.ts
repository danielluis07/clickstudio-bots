import { and, eq, lt, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { Database, Transaction } from "@/db/database";
import { earlyMessageStatus, message } from "@/db/schema";
import type { ChannelRoute } from "@/modules/channels";
import { lockConversation } from "@/modules/conversations/conversation-lock";
import { findMessageConversation } from "@/modules/conversations/message-conversation";
import { handOffUndelivered } from "@/modules/conversations/undelivered";
import { lockWamid } from "@/modules/conversations/wamid-lock";
import type { Clock } from "@/platform/clock";
import type { AlertPing } from "@/platform/notifier";
import { dayMs } from "@/platform/time";

export type MessageStatusUpdate = {
  wamid: string;
  status: "sent" | "delivered" | "read" | "failed";
  // Meta's error code, for a failed status that gave one.
  failureCode?: number | null;
};

// Meta answers a send within seconds, so an early status still unmatched after
// this long is for a message the platform never stores.

// Meta may deliver statuses out of order, so a message's status only moves
// forward along this progression.
const progression = message.status.enumValues;

const rankOf = (status: SQL | AnyColumn) =>
  sql`array_position(array[${sql.join(
    progression.map((step) => sql`${step}`),
    sql`, `,
  )}]::text[], ${status})`;

// True when the message's status moved; a repeated or older one moves nothing.
const advanceStatus = async (
  tx: Transaction,
  tenantId: string,
  wamid: string,
  { status, failureCode }: Pick<MessageStatusUpdate, "status" | "failureCode">,
) => {
  const advanced = await tx
    .update(message)
    .set({ status, failureCode: status === "failed" ? (failureCode ?? null) : null })
    .where(
      and(
        eq(message.tenantId, tenantId),
        eq(message.wamid, wamid),
        eq(message.direction, "outbound"),
        sql`${rankOf(message.status)} < ${rankOf(sql`${status}::text`)}`,
      ),
    )
    .returning({ id: message.id });
  return advanced.length > 0;
};

// Applies the status kept for a wamid that had not been stored when it
// arrived. The caller has just stored the wamid, under its lock. Returns the
// status the message moved to, or null when none was kept or it moved nothing.
export const applyEarlyStatus = async (tx: Transaction, tenantId: string, wamid: string) => {
  const [early] = await tx
    .delete(earlyMessageStatus)
    .where(and(eq(earlyMessageStatus.tenantId, tenantId), eq(earlyMessageStatus.wamid, wamid)))
    .returning({ status: earlyMessageStatus.status, failureCode: earlyMessageStatus.failureCode });
  return early && (await advanceStatus(tx, tenantId, wamid, early)) ? early.status : null;
};

// Reflects Meta's delivery status on the Channel's outbound message. Creates
// no message: a status that arrives before its wamid is stored, as when it
// wins the race with the send's own answer, is kept until the wamid is. A Bot
// reply that fails hands off to the team, once however often Meta repeats the
// status. The Alerts that raises are added to `alerts` once the transaction has
// committed, for the caller to announce.
export const recordMessageStatus = async (
  db: Database,
  route: ChannelRoute,
  update: MessageStatusUpdate & { receivedAt: Date },
  alerts?: AlertPing[],
) => {
  const raised: AlertPing[] = [];
  const conversationId = await db.transaction(async (tx) => {
    await lockWamid(tx, route.tenantId, update.wamid);
    const [stored] = await tx
      .select({
        origin: message.origin,
        conversationId: message.conversationId,
        createdAt: message.createdAt,
      })
      .from(message)
      .where(and(eq(message.tenantId, route.tenantId), eq(message.wamid, update.wamid)));
    if (!stored) {
      await tx
        .insert(earlyMessageStatus)
        .values({
          tenantId: route.tenantId,
          wamid: update.wamid,
          status: update.status,
          failureCode: update.failureCode ?? null,
          receivedAt: update.receivedAt,
        })
        .onConflictDoUpdate({
          target: [earlyMessageStatus.tenantId, earlyMessageStatus.wamid],
          set: { status: update.status, failureCode: update.failureCode ?? null },
          setWhere: sql`${rankOf(earlyMessageStatus.status)} < ${rankOf(sql`${update.status}::text`)}`,
        });
      return null;
    }
    const botReplyFailed = stored.origin === "bot" && update.status === "failed";
    if (botReplyFailed) await lockConversation(tx, route.tenantId, stored.conversationId);
    const advanced = await advanceStatus(tx, route.tenantId, update.wamid, update);
    if (botReplyFailed && advanced) await handOffUndelivered(tx, route, stored, raised);
    // Look up even on a retry that already applied the status: a failed ping
    // must still be deliverable after the database write committed.
    return findMessageConversation(tx, route, update.wamid, "outbound");
  });
  alerts?.push(...raised);
  return conversationId;
};

// Drops early statuses whose message never got its wamid stored.
export const pruneEarlyMessageStatuses = async (db: Database, clock: Clock) => {
  const pruned = await db
    .delete(earlyMessageStatus)
    .where(lt(earlyMessageStatus.receivedAt, new Date(clock.now().getTime() - dayMs)))
    .returning({ wamid: earlyMessageStatus.wamid });
  return pruned.length;
};
