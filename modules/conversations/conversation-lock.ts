import { and, eq } from "drizzle-orm";
import type { Transaction } from "@/db/database";
import { conversation } from "@/db/schema";

// Serialises the outcomes of a Conversation's outbound messages, such as its
// echoes, its Bot reply's send and a failed delivery, until the transaction
// ends. Taken before any of its Message rows (docs/locking.md).
export const lockConversation = (tx: Transaction, tenantId: string, conversationId: string) =>
  tx
    .select({ id: conversation.id })
    .from(conversation)
    .where(and(eq(conversation.id, conversationId), eq(conversation.tenantId, tenantId)))
    .for("update");
