import type { QueryClient } from "@tanstack/react-query";
import type { InboxPing } from "@/platform/notifier";
import type { useTRPC } from "@/trpc/client";

// Pings are hints. All Contact/message data comes back through the existing
// authenticated queries, including the search and pagination variants.
export const invalidateInbox = (
  queryClient: QueryClient,
  trpc: ReturnType<typeof useTRPC>,
  ping?: InboxPing,
) => {
  const filters = [trpc.conversations.list.pathFilter()];
  if (ping && "conversationId" in ping) {
    filters.push(
      trpc.conversations.get.queryFilter({ conversationId: ping.conversationId }),
      trpc.conversations.messages.infiniteQueryFilter({ conversationId: ping.conversationId }),
      trpc.conversations.handoffs.queryFilter({ conversationId: ping.conversationId }),
    );
  } else {
    filters.push(trpc.conversations.get.pathFilter());
    if (!ping)
      filters.push(
        trpc.conversations.messages.pathFilter(),
        trpc.conversations.handoffs.pathFilter(),
      );
  }
  return Promise.all(filters.map((filter) => queryClient.invalidateQueries(filter)));
};
