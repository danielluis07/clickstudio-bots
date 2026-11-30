import { and, asc, eq, isNull, lte } from "drizzle-orm";
import type { Database } from "@/db/database";
import { message } from "@/db/schema";
import { resolveBotConversation } from "@/modules/conversations/bot-lease";
import { tenantActive } from "@/modules/conversations/bot-recovery";
import type { Clock } from "@/platform/clock";
import { notifyInbox, type Notifier } from "@/platform/notifier";

// Past the tRPC route's `maxDuration`, with a margin: by then the function that
// sent the reply is gone, so Meta's answer can no longer arrive.
export const replyAnswerDeadlineMs = 120_000;

// Bounds the scan; the next sweep continues where it stopped.
const recoveryBatch = 100;

const awaitingMeta = and(
  eq(message.origin, "dashboard"),
  eq(message.status, "pending"),
  isNull(message.wamid),
);

// The sweep's settling of dashboard replies whose function stopped before
// recording Meta's answer. Never resent: the Contact may have received them.
// Each already handed off when it was stored, and unresolved echoes wait only
// for Bot replies, so neither changes here. One row per statement, so none
// holds another lock while it waits (docs/locking.md).
export const failUnansweredReplies = async ({
  db,
  clock,
  notifier,
}: {
  db: Database;
  clock: Clock;
  notifier: Notifier;
}) => {
  // A privileged global scan only, oldest first. Mutations use the resolved
  // ChannelRoute.
  const found = await db
    .select({ id: message.id, conversationId: message.conversationId })
    .from(message)
    .where(
      and(
        awaitingMeta,
        lte(message.sentAt, new Date(clock.now().getTime() - replyAnswerDeadlineMs)),
        tenantActive(message.tenantId),
      ),
    )
    .orderBy(asc(message.sentAt))
    .limit(recoveryBatch);
  for (const { id, conversationId } of found) {
    const scope = await resolveBotConversation(db, conversationId);
    if (!scope) continue;
    const failed = await db
      .update(message)
      .set({ status: "failed" })
      .where(and(eq(message.id, id), eq(message.tenantId, scope.tenantId), awaitingMeta))
      .returning({ id: message.id });
    if (failed.length) await notifyInbox(notifier, scope.tenantId, { conversationId });
  }
};
