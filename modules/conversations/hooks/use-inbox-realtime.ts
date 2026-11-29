"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { invalidateInbox } from "@/modules/conversations/hooks/realtime";
import { realtimeConnection } from "@/modules/conversations/hooks/realtime-connection";
import { useTRPC, useTRPCClient } from "@/trpc/client";

export const useInboxRealtime = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const trpcClient = useTRPCClient();

  useEffect(
    () =>
      realtimeConnection.joinInbox({
        issueToken: () => trpcClient.realtime.token.mutate(),
        invalidate: (ping) => {
          void invalidateInbox(queryClient, trpc, ping);
        },
      }),
    [queryClient, trpc, trpcClient],
  );
};
