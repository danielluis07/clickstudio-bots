import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { TRPCClientError } from "@trpc/client";
import { createRealtimeConnection } from "@/modules/conversations/hooks";

const accessOf = (tenantId: string, memberId: string) => ({
  channel: `tenant:${tenantId}:inbox`,
  alertsChannel: `tenant:${tenantId}:member:${memberId}:alerts`,
  tokenRequest: {
    keyName: "test.key",
    timestamp: 1,
    nonce: "test",
    mac: "signed",
    capability: "{}",
  },
});
const access = accessOf("tenant-a", "member-a");

const refusal = (code: string) =>
  TRPCClientError.from({ error: { message: code, code: -32003, data: { code } } } as never);

type Listener = (message: { data?: unknown }) => void;
type AuthCallback = (
  params: unknown,
  callback: (error: unknown, token: unknown) => void,
) => unknown;

// One fake connection to Ably's browser SDK.
const createFakeClient = (authCallback: AuthCallback) => {
  const channels = new Map<
    string,
    { listeners: Map<string, Listener>; states: Map<string, () => void> }
  >();
  let onFailed: (() => void) | undefined;
  const fake = {
    fail: () => onFailed?.(),
    connected: false,
    closed: false,
    channelNames: () => [...channels.keys()],
    deliver: (name: string, event: string, data: unknown) =>
      channels.get(name)?.listeners.get(event)?.({ data }),
    changeState: (name: string, state: "attached" | "update") =>
      channels.get(name)?.states.get(state)?.(),
    // The listener as the SDK holds it, to deliver a message after cleanup.
    heldListener: (name: string, event: string) => channels.get(name)!.listeners.get(event)!,
    listenerCount: () =>
      [...channels.values()].reduce(
        (total, { listeners, states }) => total + listeners.size + states.size,
        0,
      ),
    authorize: () =>
      new Promise<{ error: unknown; token: unknown }>((resolve) => {
        authCallback({}, (error, token) => resolve({ error, token }));
      }),
  };
  const client = {
    connection: {
      on: (_event: "failed", listener: () => void) => {
        onFailed = listener;
      },
    },
    channels: {
      get: (name: string) => {
        const channel = channels.get(name) ?? { listeners: new Map(), states: new Map() };
        channels.set(name, channel);
        return {
          subscribe: async (event: string, listener: Listener) => {
            channel.listeners.set(event, listener);
          },
          unsubscribe: (event: string) => {
            channel.listeners.delete(event);
          },
          on: (state: string, listener: () => void) => {
            channel.states.set(state, listener);
          },
          off: (state: string) => {
            channel.states.delete(state);
          },
        };
      },
    },
    connect: () => {
      fake.connected = true;
    },
    close: () => {
      fake.closed = true;
    },
  };
  return { fake, client };
};

const setUp = () => {
  const clients: ReturnType<typeof createFakeClient>["fake"][] = [];
  const tab = {
    clients,
    tokenRequests: 0,
    answer: async () => access,
    connection: createRealtimeConnection({
      loadClient: async () => (options) => {
        const { fake, client } = createFakeClient(options.authCallback as AuthCallback);
        clients.push(fake);
        return client;
      },
    }),
    issueToken: () => {
      tab.tokenRequests += 1;
      return tab.answer();
    },
    openInbox: () => {
      const pings: unknown[] = [];
      const leave = tab.connection.joinInbox({
        issueToken: tab.issueToken,
        invalidate: (ping) => pings.push(ping),
      });
      return { pings, leave };
    },
    openBell: () => {
      const pings: unknown[] = [];
      const leave = tab.connection.joinAlerts({
        issueToken: tab.issueToken,
        refresh: (alertId) => pings.push(alertId),
      });
      return { pings, leave };
    },
  };
  return tab;
};

const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
};

const mutedErrors = () => spyOn(console, "error").mockImplementation(() => {});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("the inbox and the bell share one connection and one token, and both receive their pings", async () => {
  const tab = setUp();
  const inbox = tab.openInbox();
  const bell = tab.openBell();
  await settle();

  expect(tab.clients).toHaveLength(1);
  expect(tab.tokenRequests).toBe(1);
  const [client] = tab.clients;
  expect(client.connected).toBe(true);
  expect((await client.authorize()).token).toEqual(access.tokenRequest);
  expect(tab.tokenRequests).toBe(1);

  client.deliver(access.channel, "invalidate", { conversationId: "conversation-a" });
  client.deliver(access.alertsChannel, "alert", { alertId: "alert-a" });
  expect(inbox.pings).toEqual([{ conversationId: "conversation-a" }]);
  expect(bell.pings).toEqual(["alert-a"]);
});

test("each channel accepts IDs only and catches up on attachment and recovery", async () => {
  const tab = setUp();
  const inbox = tab.openInbox();
  const bell = tab.openBell();
  await settle();
  const [client] = tab.clients;

  client.deliver(access.channel, "invalidate", { contactId: "contact-a" });
  for (const data of [
    null,
    {},
    { conversationId: "" },
    { conversationId: "a", text: "private" },
    { phone: "55119999" },
  ])
    client.deliver(access.channel, "invalidate", data);
  for (const data of [
    null,
    {},
    { alertId: "" },
    { alertId: "a", text: "private" },
    { conversationId: "c" },
  ])
    client.deliver(access.alertsChannel, "alert", data);
  expect(inbox.pings).toEqual([{ contactId: "contact-a" }]);
  expect(bell.pings).toEqual([]);

  for (const state of ["attached", "update"] as const) {
    client.changeState(access.channel, state);
    client.changeState(access.alertsChannel, state);
  }
  expect(inbox.pings).toEqual([{ contactId: "contact-a" }, undefined, undefined]);
  expect(bell.pings).toEqual([undefined, undefined]);
});

test("leaving Conversas keeps Alerts live, and returning catches up without another connection", async () => {
  const tab = setUp();
  const bell = tab.openBell();
  const first = tab.openInbox();
  await settle();
  const [client] = tab.clients;
  client.changeState(access.channel, "attached");
  expect(first.pings).toEqual([undefined]);

  first.leave();
  client.deliver(access.channel, "invalidate", { conversationId: "while-away" });
  client.deliver(access.alertsChannel, "alert", { alertId: "alert-a" });
  expect(client.closed).toBe(false);
  expect(first.pings).toEqual([undefined]);
  expect(bell.pings).toEqual(["alert-a"]);

  const second = tab.openInbox();
  await settle();
  expect(tab.clients).toHaveLength(1);
  expect(tab.tokenRequests).toBe(1);
  expect(second.pings).toEqual([undefined]);
  client.deliver(access.channel, "invalidate", { conversationId: "conversation-a" });
  expect(second.pings).toEqual([undefined, { conversationId: "conversation-a" }]);
});

test("leaving the dashboard closes the connection and ignores a late message", async () => {
  const tab = setUp();
  const inbox = tab.openInbox();
  const bell = tab.openBell();
  await settle();
  const [client] = tab.clients;
  const late = client.heldListener(access.alertsChannel, "alert");

  bell.leave();
  expect(client.closed).toBe(false);
  inbox.leave();
  expect(client.closed).toBe(true);
  expect(client.listenerCount()).toBe(0);

  // Neither a late message nor a repeated cleanup reaches the next connection.
  const next = tab.openBell();
  late({ data: { alertId: "late" } });
  inbox.leave();
  await settle();
  expect(next.pings).toEqual([]);
  expect(tab.clients).toHaveLength(2);
  expect(tab.clients[1].closed).toBe(false);
});

test("leaving during authorization prevents a late connection from opening", async () => {
  const tab = setUp();
  let authorize: (value: typeof access) => void = () => {};
  tab.answer = () =>
    new Promise((resolve) => {
      authorize = resolve;
    });
  const bell = tab.openBell();
  await settle();
  bell.leave();
  authorize(access);
  await settle();
  expect(tab.clients).toHaveLength(0);
});

test.each([
  ["Tenant", accessOf("tenant-b", "member-a")],
  ["Member", accessOf("tenant-a", "member-b")],
])("a renewal that resolves to another %s closes the connection", async (_name, other) => {
  const tab = setUp();
  const bell = tab.openBell();
  tab.openInbox();
  await settle();
  const [client] = tab.clients;
  await client.authorize();
  const late = client.heldListener(access.alertsChannel, "alert");

  tab.answer = async () => other;
  const { error, token } = await client.authorize();
  expect(error).toBeString();
  expect(token).toBeNull();
  expect(client.closed).toBe(true);
  late({ data: { alertId: "late" } });
  expect(bell.pings).toEqual([]);

  // Opening Conversas again connects as whoever is signed in now.
  tab.openInbox();
  await settle();
  expect(tab.clients).toHaveLength(2);
  expect(tab.clients[1].channelNames().sort()).toEqual([other.channel, other.alertsChannel].sort());
});

test("a failed renewal keeps the connection for the SDK to retry", async () => {
  const tab = setUp();
  tab.openBell();
  await settle();
  const [client] = tab.clients;
  await client.authorize();

  tab.answer = () => Promise.reject(new Error("Temporary network failure"));
  expect((await client.authorize()).error).toBeString();
  expect(client.closed).toBe(false);

  tab.answer = async () => access;
  expect((await client.authorize()).token).toEqual(access.tokenRequest);
});

test.each(["UNAUTHORIZED", "FORBIDDEN", "PRECONDITION_FAILED"])(
  "a renewal refused as %s closes the connection, so an idle tab stops asking",
  async (code) => {
    const tab = setUp();
    tab.openBell();
    await settle();
    const [client] = tab.clients;
    await client.authorize();

    tab.answer = () => Promise.reject(refusal(code));
    expect((await client.authorize()).error).toBeString();
    expect(client.closed).toBe(true);
  },
);

test("a connection Ably fails for good is replaced when a screen joins", async () => {
  const tab = setUp();
  const bell = tab.openBell();
  await settle();
  tab.clients[0].fail();
  expect(tab.clients[0].closed).toBe(true);

  tab.openInbox();
  await settle();
  expect(tab.clients).toHaveLength(2);
  tab.clients[1].deliver(access.alertsChannel, "alert", { alertId: "alert-a" });
  expect(bell.pings).toEqual(["alert-a"]);
});

test("a temporary startup failure retries after five seconds, once for the whole tab", async () => {
  jest.useFakeTimers();
  mutedErrors();
  const tab = setUp();
  tab.answer = () => Promise.reject(new Error("Temporary network failure"));
  tab.openBell();
  await settle();
  tab.openInbox();
  await settle();
  expect(tab.tokenRequests).toBe(1);

  tab.answer = async () => access;
  jest.advanceTimersByTime(5000);
  await settle();
  expect(tab.tokenRequests).toBe(2);
  expect(tab.clients).toHaveLength(1);
  expect(tab.clients[0].connected).toBe(true);
});

test("a refused start is not retried until a screen joins", async () => {
  jest.useFakeTimers();
  const consoleError = mutedErrors();
  const tab = setUp();
  tab.answer = () => Promise.reject(refusal("PRECONDITION_FAILED"));
  tab.openBell();
  await settle();
  jest.advanceTimersByTime(60_000);
  await settle();
  expect(tab.tokenRequests).toBe(1);
  expect(consoleError).toHaveBeenCalledTimes(1);

  tab.openInbox();
  await settle();
  expect(tab.tokenRequests).toBe(2);
});
