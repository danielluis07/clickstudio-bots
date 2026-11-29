import { expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { createTRPCClient, httpLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import superjson from "superjson";
import { invalidateInbox } from "@/modules/conversations/hooks";
import type { AppRouter } from "@/trpc/routers/_app";

test("an inbound ping refetches the open Conversation and inbox through their existing queries", async () => {
  const queryClient = new QueryClient();
  const trpc = createTRPCOptionsProxy<AppRouter>({
    queryClient,
    client: createTRPCClient<AppRouter>({
      links: [httpLink({ url: "/api/trpc", transformer: superjson })],
    }),
  });
  let stored = ["Olá"];
  const messages = new QueryObserver(queryClient, {
    queryKey: trpc.conversations.messages.infiniteQueryKey({ conversationId: "conversation-a" }),
    queryFn: async () => stored,
    staleTime: Infinity,
  });
  let inboxReads = 0;
  const inbox = new QueryObserver(queryClient, {
    queryKey: trpc.conversations.list.infiniteQueryKey({ search: "" }),
    queryFn: async () => ++inboxReads,
    staleTime: Infinity,
  });
  const stopMessages = messages.subscribe(() => {});
  const stopInbox = inbox.subscribe(() => {});
  await Promise.all([messages.refetch(), inbox.refetch()]);
  const otherKey = trpc.conversations.messages.infiniteQueryKey({
    conversationId: "conversation-b",
  });
  queryClient.setQueryData(otherKey, {
    pages: [{ messages: [], nextCursor: null }],
    pageParams: [null],
  });
  const readsBefore = inboxReads;

  stored = ["Olá", "Nova mensagem"];
  await invalidateInbox(queryClient, trpc, { conversationId: "conversation-a" });

  expect(messages.getCurrentResult().data).toEqual(["Olá", "Nova mensagem"]);
  expect(inboxReads).toBe(readsBefore + 1);
  expect(queryClient.getQueryState(otherKey)?.isInvalidated).toBe(false);
  stopMessages();
  stopInbox();
  queryClient.clear();
});

test("Contact pings refresh Conversation details, and reconnect invalidates every cached inbox query", async () => {
  const queryClient = new QueryClient();
  const trpc = createTRPCOptionsProxy<AppRouter>({
    queryClient,
    client: createTRPCClient<AppRouter>({
      links: [httpLink({ url: "/api/trpc", transformer: superjson })],
    }),
  });
  const keys = [
    trpc.conversations.list.infiniteQueryKey({ search: "Ana" }),
    trpc.conversations.get.queryKey({ conversationId: "conversation-a" }),
    trpc.conversations.messages.infiniteQueryKey({ conversationId: "conversation-a" }),
  ];
  for (const key of keys) queryClient.setQueryData([...key], {});

  await invalidateInbox(queryClient, trpc, { contactId: "contact-a" });
  expect(keys.map((key) => queryClient.getQueryState(key)?.isInvalidated)).toEqual([
    true,
    true,
    false,
  ]);
  await invalidateInbox(queryClient, trpc);
  expect(keys.map((key) => queryClient.getQueryState(key)?.isInvalidated)).toEqual([
    true,
    true,
    true,
  ]);
  queryClient.clear();
});
