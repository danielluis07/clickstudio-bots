import { TRPCClientError } from "@trpc/client";
import type { ClientOptions, TokenRequest } from "ably";
import type { InboxPing } from "@/platform/notifier";

// The small portion of the browser SDK used here, also implemented by the
// fake connection in tests. No application data travels over this interface.
type RealtimeClient = {
  channels: {
    get(name: string): {
      subscribe(name: string, listener: (message: { data?: unknown }) => void): Promise<unknown>;
      unsubscribe(name: string, listener: (message: { data?: unknown }) => void): void;
      on(event: "attached" | "update", listener: () => void): void;
      off(event: "attached" | "update", listener: () => void): void;
    };
  };
  connection: { on(event: "failed", listener: () => void): unknown };
  connect(): void;
  close(): void;
};

type RealtimeClientOptions = Pick<ClientOptions, "autoConnect" | "authCallback">;
type RealtimeClientFactory = (options: RealtimeClientOptions) => RealtimeClient;
type RealtimeAccess = { channel: string; alertsChannel: string; tokenRequest: TokenRequest };
type IssueToken = () => Promise<RealtimeAccess>;

const loadAblyClient = async (): Promise<RealtimeClientFactory> => {
  const { Realtime } = await import("ably");
  return (options) => new Realtime(options);
};

// The single identifier a ping may carry, or null for anything else.
const readId = (data: unknown, key: string) =>
  data &&
  typeof data === "object" &&
  Object.keys(data).length === 1 &&
  key in data &&
  typeof (data as Record<string, unknown>)[key] === "string" &&
  (data as Record<string, string>)[key].length > 0
    ? (data as Record<string, string>)[key]
    : null;

const readInboxPing = (data: unknown): InboxPing | null => {
  const conversationId = readId(data, "conversationId");
  if (conversationId) return { conversationId };
  const contactId = readId(data, "contactId");
  return contactId ? { contactId } : null;
};

const readAlertId = (data: unknown) => readId(data, "alertId");

// The screens listening to one channel. Each hears every ping, and nothing
// (`undefined`) when it must catch up: on every attachment, the first (after
// the initial reads) and recovery after a lost connection or continuity, and
// on joining a channel that is already attached.
const createFeed = <Ping>({
  event,
  label,
  read,
}: {
  event: string;
  label: string;
  read: (data: unknown) => Ping | null;
}) => {
  const listeners = new Set<(ping?: Ping) => void>();
  let attached = false;
  const tell = (ping?: Ping) => {
    for (const listener of listeners) listener(ping);
  };

  return {
    isEmpty: () => listeners.size === 0,
    add(receive: (ping?: Ping) => void) {
      // Wrapped, so two screens may join with the same function.
      const listener = (ping?: Ping) => receive(ping);
      listeners.add(listener);
      if (attached) listener();
      return () => {
        listeners.delete(listener);
      };
    },
    open(client: RealtimeClient, channelName: string) {
      const channel = client.channels.get(channelName);
      let active = true;
      const onMessage = ({ data }: { data?: unknown }) => {
        const ping = read(data);
        if (active && ping) tell(ping);
      };
      const onAttached = () => {
        if (!active) return;
        attached = true;
        tell();
      };
      channel.on("attached", onAttached);
      channel.on("update", onAttached);
      void channel.subscribe(event, onMessage).catch(() => {
        if (active) console.error(`${label} subscription failed`);
      });
      return () => {
        active = false;
        attached = false;
        channel.unsubscribe(event, onMessage);
        channel.off("attached", onAttached);
        channel.off("update", onAttached);
      };
    },
  };
};

// Disabled realtime and authorization refusals need no retry. Network, server
// and chunk-loading failures recover while the page stays open.
const isRefusal = (error: unknown) =>
  error instanceof TRPCClientError &&
  ["UNAUTHORIZED", "FORBIDDEN", "PRECONDITION_FAILED"].includes(error.data?.code);

// Opens a connection and retries transient startup failures every five
// seconds. `onEnd` runs if it ends on its own: refused,
// authorization changed, or failed for good.
const openConnection = ({
  issueToken,
  loadClient,
  subscribe,
  onEnd,
}: {
  issueToken: IssueToken;
  loadClient: () => Promise<RealtimeClientFactory>;
  subscribe: (client: RealtimeClient, access: RealtimeAccess) => () => void;
  onEnd: () => void;
}) => {
  let disposed = false;
  let disconnect: (() => void) | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const close = () => {
    disposed = true;
    clearTimeout(retryTimer);
    disconnect?.();
    disconnect = undefined;
  };
  const end = () => {
    if (disposed) return;
    close();
    onEnd();
  };

  const start = async () => {
    try {
      const [createClient, access] = await Promise.all([loadClient(), issueToken()]);
      if (disposed) return;
      let initial = true;
      const client = createClient({
        autoConnect: false,
        authCallback: (_params, callback) => {
          if (initial) {
            initial = false;
            callback(null, access.tokenRequest);
            return;
          }
          // Renewal rechecks the session and membership. Never retain the
          // old Tenant's or Member's subscription when authorization changes.
          void issueToken().then(
            (renewed) => {
              if (
                disposed ||
                renewed.channel !== access.channel ||
                renewed.alertsChannel !== access.alertsChannel
              ) {
                end();
                callback("Realtime authorization changed", null);
                return;
              }
              callback(null, renewed.tokenRequest);
            },
            (error: unknown) => {
              // The SDK retries a failed renewal every few seconds, which an
              // idle tab must not do against a refusal.
              if (isRefusal(error)) end();
              callback("Realtime authorization failed", null);
            },
          );
        },
      });
      const unsubscribe = subscribe(client, access);
      disconnect = () => {
        unsubscribe();
        client.close();
      };
      // The SDK never leaves this state, so the next screen to join needs a
      // new client.
      client.connection.on("failed", end);
      client.connect();
    } catch (error) {
      if (disposed) return;
      disconnect?.();
      disconnect = undefined;
      console.error("Realtime unavailable");
      if (isRefusal(error)) {
        end();
        return;
      }
      retryTimer = setTimeout(() => {
        void start();
      }, 5000);
    }
  };
  void start();
  return close;
};

// One Ably connection for the whole tab: the first screen to join opens it and
// the last to leave closes it. Both channels stay attached for as long as it
// is open. Detaching the inbox's when Conversas closes would race with coming
// back: the SDK suspends a channel that reattaches before its detach settles.
export const createRealtimeConnection = ({
  loadClient = loadAblyClient,
}: { loadClient?: () => Promise<RealtimeClientFactory> } = {}) => {
  const inbox = createFeed({ event: "invalidate", label: "Inbox", read: readInboxPing });
  const alerts = createFeed({ event: "alert", label: "Alerts", read: readAlertId });
  let close: (() => void) | undefined;

  const join = (issueToken: IssueToken, removeListener: () => void) => {
    // Also reopens one that ended on its own, as whoever is signed in now.
    close ??= openConnection({
      issueToken,
      loadClient,
      subscribe: (client, access) => {
        const stopInbox = inbox.open(client, access.channel);
        const stopAlerts = alerts.open(client, access.alertsChannel);
        return () => {
          stopInbox();
          stopAlerts();
        };
      },
      onEnd: () => {
        close = undefined;
      },
    });
    return () => {
      removeListener();
      if (!inbox.isEmpty() || !alerts.isEmpty()) return;
      close?.();
      close = undefined;
    };
  };

  return {
    joinInbox: ({
      issueToken,
      invalidate,
    }: {
      issueToken: IssueToken;
      invalidate: (ping?: InboxPing) => void;
    }) => join(issueToken, inbox.add(invalidate)),
    // The Member's own Alerts. `refresh` gets the new Alert's id.
    joinAlerts: ({
      issueToken,
      refresh,
    }: {
      issueToken: IssueToken;
      refresh: (alertId?: string) => void;
    }) => join(issueToken, alerts.add(refresh)),
  };
};

// This tab's connection, shared by every dashboard screen.
export const realtimeConnection = createRealtimeConnection();
