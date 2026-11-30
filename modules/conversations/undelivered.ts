import { and, eq, gt, notExists } from "drizzle-orm";
import type { Transaction } from "@/db/database";
import { conversation, message } from "@/db/schema";
import { handOff } from "@/modules/conversations/handoff";
import type { AlertPing } from "@/platform/notifier";

// Meta accepted the Bot reply and then reported it as failed (#284): the
// Contact never got it, so the Conversation goes to the team and nothing is
// resent. One already with the team keeps its reason and raises no Alert. The
// caller holds the Conversation row and calls this only when the reply's
// status moved to failed, so a redelivered status hands off no second time.
export const handOffUndelivered = async (
  tx: Transaction,
  scope: { tenantId: string },
  { conversationId, createdAt }: { conversationId: string; createdAt: Date },
  alerts?: AlertPing[],
) => {
  const laterBotReplies = tx
    .select({ id: message.id })
    .from(message)
    .where(
      and(
        eq(message.tenantId, scope.tenantId),
        eq(message.conversationId, conversationId),
        eq(message.origin, "bot"),
        gt(message.createdAt, createdAt),
      ),
    );
  // If it was the unavailability notice the flag stands for, the Contact does
  // not have it, so the next outage sends it.
  await tx
    .update(conversation)
    .set({ unavailableNoticeSent: false })
    .where(
      and(
        eq(conversation.id, conversationId),
        eq(conversation.tenantId, scope.tenantId),
        eq(conversation.unavailableNoticeSent, true),
        notExists(laterBotReplies),
      ),
    );
  await handOff(tx, scope, conversationId, "reply_undelivered", { alerts });
};
