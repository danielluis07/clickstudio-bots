# Realtime inbox

Set `ABLY_API_KEY` in the server environment (`.env` locally, Vercel environment variables when deployed). Create an Ably Pub/Sub app and a key with `publish` and `subscribe` capabilities restricted to `tenant:*:inbox` and `tenant:*:member:*:alerts`. Keep the key server-only; it has no `NEXT_PUBLIC_` counterpart. Ably documents resource patterns and token restrictions in [Capabilities](https://ably.com/docs/auth/capabilities).

Without this variable, messaging, Alerts and authenticated queries continue to work, but live updates are disabled. The token procedure refuses with `PRECONDITION_FAILED`, and the browser logs `Realtime unavailable` once per dashboard load and again each time Conversas opens. No Ably credentials are needed for the routine test suite.

## Data and authorization

`Notifier` is the shared port in `platform/notifier.ts`. The Ably adapter publishes an `invalidate` event on `tenant:<tenantId>:inbox`. Its payload is exactly one of:

```json
{ "conversationId": "<id>" }
```

```json
{ "contactId": "<id>" }
```

The adapter explicitly projects these identifiers. Message text, names, phone numbers and credentials never belong in a ping.

Alerts ([ADR 0010](adr/0010-alerts-stored-per-member-and-written-with-their-event.md)) travel on each Member's own channel, `tenant:<tenantId>:member:<memberId>:alerts`. The adapter publishes an `alert` event whose payload is exactly:

```json
{ "alertId": "<id>" }
```

The browser calls the authenticated `realtime.token` tRPC mutation. `tenantProcedure` resolves current membership before the server signs an Ably TokenRequest, with a 60-minute TTL and `subscribe` access to exactly that Tenant's inbox channel and the Member's own Alerts channel, never another Member's. It returns both channel names. The procedure accepts no Tenant, Member, channel or capability input. The Member id is the token's client identity. The [Ably TokenRequest flow](https://ably.com/docs/auth/token) exchanges that signed request for a token without exposing the API key.

The SDK renews through the same mutation, rechecking membership. If the session's Tenant or Member changes, or the renewal is refused (signed out, removed, or realtime disabled), or Ably fails the connection for good, the browser closes it; a screen that joins later, such as Conversas, opens a new one. Other renewal failures leave the SDK retrying.

The TTL is 60 minutes because each renewal reads Postgres: an idle tab makes about one token request an hour, so it lets production's compute suspend ([ADR 0011](adr/0011-sweep-every-30-minutes-on-neon-free.md)). The trade-off is that removal does not revoke an already issued Ably token, so a removed Member can keep receiving pings for up to an hour. That is acceptable because pings carry only ids, and every application data read rechecks membership regardless of token lifetime.

## Delivery and refetch

Inbound messages, app replies, delivery statuses, edits and revocations notify after their database writes commit. Pings are best effort (`notifyInbox`, `platform/notifier.ts`): a failed publish is logged as `notification_failed` and the webhook inbox job still settles, because a retry would enqueue another Bot job (#142). Browsers catch up when they refetch on focus and reconnect. A job that fails for another reason is retried and pings again; duplicate pings are safe.

Dashboard replies notify after the pending reply commits and again after the send outcome is stored, or after the [sweep](inbox-operations.md#the-sweep) fails one whose outcome never was. Contact renames notify after the authorized update. These interactive operations keep their successful write/send result if notification delivery fails, and log only `notification_failed`.

Each dashboard tab has one Ably connection (`createRealtimeConnection`, `modules/conversations/hooks/realtime-connection.ts`), shared by the inbox and the Alerts. The first of them to mount loads the browser SDK and opens it, retrying transient startup failures every five seconds. Disabled realtime and authorization refusals stop startup retries until a screen joins again. The last to unmount cancels retries, removes listeners and closes it: leaving Conversas keeps Alerts live, and leaving the dashboard closes the connection. Both channels stay attached while it is open, so a tab outside Conversas still receives inbox pings, which it ignores without any query. Returning to Conversas invalidates all inbox queries to catch up.

Pings invalidate the Conversation list and the affected Conversation details and messages; Contact renames invalidate the list and Contact details displayed in Conversations. Attachment and recovery invalidate all inbox queries to catch up on changes missed while offline or before subscribing. Refetches use authenticated, Tenant-scoped tRPC procedures, following ADR 0006.

Future Conversation state changes should publish a `conversationId` ping through the same port after committing their writes.

### Bot replying

While the Bot may answer a Contact message, the inbox shows "Bot digitando…" below the thread and in place of the list's preview (#229). There is no separate event: `conversations.get` and `conversations.list` return `botReplyingUntil`, computed from stored data. It is the latest Contact message the Bot has neither answered nor skipped, plus 60 s, while the Bot may reply in the Conversation; otherwise null. The browser hides the indicator at that time without another ping. The Bot's reply or Handoff stops it through the pings those writes already publish. A turn that skips on purpose, such as outside the Schedule, writes `conversation.bot_skipped_at` under its lease and publishes a `conversationId` ping; one that finds nothing to answer marks the messages answered and pings too. Since `sentAt` is Meta's timestamp, a webhook delivered late shortens the indicator, and one over 60 s late shows none. The lease is left out on purpose: a turn releases it after its last ping, so the inbox would keep showing a finished turn.

On the Contact's side, once the reply gate lets a turn call the Model, the Bot marks the Contact's latest message read with WhatsApp's typing indicator ("digitando…" for up to 25 s). It is best effort and never awaited: a failure is logged by the adapter and never delays or fails the turn. Member replies send none.

## Alerts

Alerts are written in the same transaction as the Handoff or Contact message that raises them (`raiseHandoffAlerts` and `raiseMessageAlerts`, `modules/conversations/alerts.ts`), so a failed write fails the job and QStash retries it. The Alerts a transaction raised are announced after it commits, one `alert` ping per Member, best effort like inbox pings: the webhook inbox job announces those of an inbound message or a Bot reply's failed delivery, a Bot turn those of its Handoffs. Each Member gets only the kinds their Alert preferences enable when the event is raised (`alert_preference`; Handoffs on and messages only in team Conversations, until the Member changes them in the Notificações section of Configurações). A Handoff the Bot causes raises a Handoff Alert. Which new Contact messages raise an Alert is one nested choice (`message_alerts`: `none`, `team` or `all`). A message in a Conversation the team owns raises a Team message Alert for Members who chose `team` or `all`; one in a Bot-owned Conversation raises an Any message Alert for those who chose `all`. So a Member gets at most one Alert per message. Changing preferences never adds or removes past Alerts. Assumir, Member replies and returns to the Bot raise none. Unread Alerts of one kind for one Conversation merge into one with a count, which moves to the top; each keeps its latest event's key, so a retried job or Bot turn adds nothing.

The subscription lives in the `/painel` header's bell (`AlertBell`), so it runs on every dashboard page. It listens to `alertsChannel` on the tab's shared connection and refetches `alerts.list` on each ping and on every (re)attachment. Opening a Conversation in Conversas, by any route, marks its Alerts read through `alerts.markConversationRead`; while it stays open in a visible tab, Alerts raised for it are marked read as they arrive. "Limpar tudo" deletes the Member's own Alerts.

Every dashboard tab puts the unread count in front of its title, e.g. `(3) Painel`, and keeps it there across navigations (`useAlertTabTitle`). There are no toasts. A ping with an Alert id can also play a sound and show a browser notification, each only if the Member's Alert preferences turn it on (`createAlertSignaller`, `modules/conversations/hooks/alert-signals.ts`). The notification carries the Contact's name and the kind, never message text, and shows only when no dashboard tab is in front. Clicking it opens the Conversation. The browser is asked for notification permission only when the Member turns the switch on; if it refuses, the switch stays off. Permission belongs to each browser while the preference follows the Member, so the switch shows on only in browsers that granted it. The tab that signals reads the preferences fresh, so a switch changed in another tab counts. With several tabs open, each offers the Alert (its id and merge count) and the first to claim it at a higher count than any claimed before, under a browser-wide Web Lock with the claims recorded in `localStorage`, is the only one that signals (`browser-alert-signals.ts` holds the browser adapters). Background tabs claim after a delay and browsers throttle their timers, so a notification can lag by a second or more. A winning tab the Member never interacted with may be refused audio, and then no sound plays. A tab showing the Alert's Conversation in front claims first and stays silent, so an Alert that arrives read signals nowhere. A tab in front claims before background tabs. Without Web Locks, each tab decides on its own.

The daily cron's `prune-alerts` deletes Alerts whose latest event is more than 30 days old. Deleting a Contact deletes their Alerts with the Conversation, and removing a Member deletes that Member's. Alerts are not part of the Tenant data export.

## Manual check with Ably configured

1. Open `/painel/conversas` in two Member sessions belonging to one Tenant and select a Conversation.
2. Send an inbound WhatsApp message. Both inboxes and the open Conversation should refresh without a reload.
3. Reply from one dashboard and from the WhatsApp Business app; check that the other dashboard updates, including delivery status, edits and revocations.
4. Disconnect and reconnect the browser's network, then check that messages received while offline appear after reattachment.
5. Inspect Ably events: payloads must contain only a Conversation or Contact id. A different Tenant's dashboard must receive none of those events.
6. With both sessions on another dashboard page, take over a Conversation in one and send an inbound message to it: both bells count one Alert without a reload. Open the Conversation from one bell: only that Member's Alert turns read. Alert payloads must contain only an Alert id, on the receiving Member's own channel.
7. In the browser's network panel, open Conversas: there is one Ably WebSocket. Move to another dashboard page and back: it stays the same one. Leave the dashboard: it closes.

Automated tests exercise token isolation, public messaging operations and Alert raising with a fake Notifier, and browser cache invalidation/subscription cleanup. They do not contact a live Ably app.
