# WhatsApp Channel setup

Issue: [#42](https://github.com/danielluis07/clickstudio-bots/issues/42).
Architecture: [ADR 0001](adr/0001-direct-meta-tech-provider.md).

## Environment and database

Configure these server-only variables on the deployment that hosts `/painel`:

| Variable | Value |
| --- | --- |
| `META_APP_ID` | Meta Tech Provider app ID |
| `META_APP_SECRET` | The app secret |
| `META_WHATSAPP_SIGNUP_CONFIG_ID` | Facebook Login for Business **v4** configuration ID |
| `META_GRAPH_API_VERSION` | Graph API version; defaults to `v26.0` |
| `WHATSAPP_TOKEN_KEY_VERSION` | Active encryption key version, for example `2026-10` |
| `WHATSAPP_TOKEN_KEYS` | JSON object mapping versions to base64-encoded, random 32-byte keys |
| `META_WEBHOOK_VERIFY_TOKEN` | Random string (16+ characters) entered as the webhook's **Verify token** in Meta |
| `QSTASH_TOKEN` | QStash token of the **US East** region |
| `QSTASH_URL` | QStash API URL; defaults to the US East region, `https://qstash-us-east-1.upstash.io` |
| `QSTASH_CURRENT_SIGNING_KEY` / `QSTASH_NEXT_SIGNING_KEY` | The US East region's signing keys, used to authenticate jobs |

The verification handshake needs only `META_WEBHOOK_VERIFY_TOKEN`. The webhook
stores deliveries only when `META_APP_SECRET` and `QSTASH_TOKEN` are set. Without
them it answers 503 and Meta keeps retrying. The job endpoint also needs both
signing keys. QStash tokens and keys are per region; use the US East region's.
A token from another region fails every enqueue: the webhook answers 500 and
Meta keeps retrying, so events wait in the inbox but are never processed.

Generate each encryption key with:

```powershell
bun -e 'console.log(require("node:crypto").randomBytes(32).toString("base64"))'
```

Set `WHATSAPP_TOKEN_KEYS` to `{"2026-10":"<generated base64 key>"}` and
`WHATSAPP_TOKEN_KEY_VERSION` to `2026-10`. Keep the keys in the deployment's secret
store. To rotate, add a new key and change the active version; retain every old
version while stored Channels still use it. Removing an old key prevents those
Channels from authenticating. Restore that key before retrying their subscription.

CI applies the migration in production before the new code serves ([ADR 0009](adr/0009-production-migrations-gate-the-vercel-promotion.md)). The migration adds a Channel table with unique Tenant, WABA and
phone-number IDs. It does not modify existing Tenant data. A Tenant's Channel is
deleted when its Tenant is deleted.

Without the Meta configuration or encryption variables, the dashboard remains
available and explains that Channel connection is unavailable. No Meta or
database deployment changes are performed by the application at build time.

## Meta app configuration

1. Use our direct Tech Provider app with Cloud API access. Complete the required
   App Review/Advanced Access before onboarding paying Tenants.
2. In **Facebook Login for Business → Configurations**, create a configuration
   with the **Embedded Signup** variation and select the **Cloud API** product.
   Product selection makes this a v4 configuration; the JavaScript session
   payload can still report version 3. Use a Business Integration System User
   business token. Request `whatsapp_business_management` and
   `whatsapp_business_messaging`; avoid unrelated permissions.
3. Under Facebook Login for Business settings, enable the JavaScript SDK and
   applicable OAuth login options. Add the actual HTTPS hosting domain to
   **Allowed Domains** and the launch page to the permitted OAuth redirect URIs.
4. Set the app's WhatsApp webhook callback URL to
   `https://<host>/api/webhooks/whatsapp` and its verify token to
   `META_WEBHOOK_VERIFY_TOKEN`; Meta checks both with a handshake when saved.
   Then subscribe its `whatsapp_business_account` object to **all** of:
   `messages`, `account_update`, `smb_message_echoes`, `history`,
   `smb_app_state_sync`. Message delivery statuses use `messages`.
   History and contacts arrive through `history` and `smb_app_state_sync`
   ([history import](#history-import-and-contacts-sync)).
5. Set the configuration ID in the environment. The launch supplies
   `featureType: "whatsapp_business_app_onboarding"`, session logging, and
   `response_type: "code"`. It does not select a legacy signup version or declare
   product permissions in the JavaScript call.

The server exchanges the code and discovers the phone on the authorized WABA,
requiring `is_on_biz_app: true` and `platform_type: "CLOUD_API"`. If Meta omits
`phone_number_id`, exactly one eligible number must be discoverable. The server
rejects an ambiguous WABA rather than selecting an arbitrary number. Coexistence
numbers are already registered; this flow does not register them again.

The server checks the app's active webhook fields through `/{app-id}/subscriptions`
and calls `POST /{waba-id}/subscribed_apps` with the business token. WABA
subscriptions inherit the app's fields. The Channel records the required fields,
attempt time and success/failure; only confirmed success marks it subscribed.
Missing fields, rejected requests and timeouts leave the encrypted credential
stored and the Bot off. The owner can retry from the dashboard after correcting
the app setup, without repeating signup. A persisted `pending` attempt is also
retryable if execution stopped after storing the Channel.

Plaintext tokens exist only inside the WhatsApp adapter. The database receives an
AES-256-GCM envelope with a random 96-bit IV and key version. Authenticated data
binds it to Tenant, WABA, phone and version. Channel summaries, action responses
and routing lookups omit credentials. Tokens are sent to Meta in Authorization
headers, never URL query parameters, jobs, models or logs. Code exchange uses a
POST body so the app secret and authorization code do not enter request URLs.
Vendor errors are replaced with fixed error codes/messages.

## Webhook inbox

Issue: [#43](https://github.com/danielluis07/clickstudio-bots/issues/43).
Architecture: [ADR 0002](adr/0002-serverless-only-with-qstash-and-postgres-lease.md).

`POST /api/webhooks/whatsapp` checks `X-Hub-Signature-256` against the app secret
and rejects a bad signature with 401, storing nothing. It splits a valid delivery
into one `inbox_event` row per message, status or other change. Each row is keyed by
`<field>:<phone-number-id>:<wamid>` when that wamid identifies the event, otherwise
by a hash of the event. Meta does not promise a wamid is unique across numbers, so
the same wamid on two numbers stays two events. A status, edit or revoke only refers to a message, so it is hashed. Several
statuses about one message therefore stay separate events. Redelivering an event,
in any batch, never stores it twice.

After storing, the webhook enqueues one QStash job per still-pending event,
carrying only `{ inboxEventId }`, and returns 200. If enqueueing fails it returns
500. The stored events stay pending, and Meta's redelivery enqueues them again.
Meta retries for up to seven days. An event left pending without a live job is
re-enqueued by the [sweep](inbox-operations.md#the-sweep) at its first run after
five minutes.
Redelivery can enqueue a duplicate
job for an event that is already queued; processing treats it as a no-op.

QStash calls `POST /api/jobs/process-inbox-event`. The route rejects requests
without a valid `Upstash-Signature` for that exact URL and body (401) and payloads
other than an id (400). Processing resolves the Tenant only from the Channel
whose phone-number-id the event names. A text message becomes the Contact (unique
per Tenant and phone), their Conversation on that Channel, and the message
(unique per wamid). An event the platform does not handle settles as
`ignored` with a reason:

| Reason | Meaning |
| --- | --- |
| `unknown_channel` | No Channel has the event's phone-number-id, or the WABA id of an `account_update`. |
| `known_event` | Ignored on purpose: a reaction or removed reaction, a caption edit, a `system` message (a notice from WhatsApp itself, that changes nothing; see below), a group message (or its edit or revoke), a group's history thread, the media of an imported message, or an `account_update` that changes nothing. |
| `unsupported_event` | The platform does not understand it, for example a message or an echo with neither a phone number nor a BSUID. If it carries a message or an echo, it [alerts](inbox-operations.md#unreadable-events) (#277). |
| `contact_deleted` | Its Contact was deleted before it was processed. |

A `system` message arrives as if the Contact had written it, but nobody did
(#278). It is never stored, creates no Contact, never opens the service window,
raises no Alert, and causes no Handoff or Bot turn. One that says a Contact
changed their number, with the BSUID they had, gives that Contact the new
addresses and settles as `processed` ([BSUID](#bsuid)).

A `contacts` entry of no use only costs the profile name and the username; its message is
filed. Processing is idempotent, so QStash retries and duplicate jobs are
safe. A job that keeps failing goes to QStash's dead-letter queue; inspecting
and replaying those uses the [internal recovery view](inbox-operations.md).

A delivery status moves its outbound message's status forward, never back. A
`failed` status keeps Meta's first error code in `failure_code`, and the inbox
shows it with a Portuguese reason for the common ones. One for a Bot reply hands
the Conversation off ([Undelivered replies](handoff.md#undelivered-replies)). Meta's
first status can be processed before the platform stores the wamid Meta answered
the send with (#146). Such a status settles as `processed` and is kept in
`early_message_status`, under the same per-wamid lock that storing the wamid
takes. Storing the wamid, from a send's answer or an app echo, applies it. Early
statuses whose wamid is never stored are dropped by the daily `prune-early-statuses`
task after a day.

### BSUID

Meta sends a Contact's BSUID beside their phone number, and only the BSUID once
they hide the number. The platform files events by either and stores both on
the Contact ([ADR 0013](adr/0013-contacts-known-by-phone-and-bsuid.md)), from
these fields:

| Event | BSUID |
| --- | --- |
| Message, edit or revoke | `messages[].from_user_id` |
| App echo, or its edit or revoke | `message_echoes[].to_user_id` |
| Delivery status | `statuses[].recipient_user_id` |
| Imported history | `history[].threads[].context.user_id` |
| App contact | `state_sync[].contact.user_id` |
| Changed number | `messages[].system.previous_user_id` and `user_id` |

Only a message, an echo or imported history creates a Contact. The latest event
decides, and a BSUID held by another Contact of the Tenant moves to the one with
the phone. One that is not a country code, a period and letters or digits costs only the
BSUID, unless it is all the event has: then it is `unsupported_event`, as above.
Replies go to the phone number while there is one, and otherwise to the BSUID,
in the Graph API's `recipient` field.

The WhatsApp username comes in `profile.username`, or `username` in history and
app contacts. A message without it means the Contact has none.

CI applies the migration in production before the new code serves ([ADR 0009](adr/0009-production-migrations-gate-the-vercel-promotion.md)). The migration
rewrites `inbox_event` to add the generated `contact_bsuid`, and gives each
existing Contact the BSUID of its latest raw event, which keeps it for 30 days.
A Contact who writes between the migration and the promotion gets theirs from
their next event.

The second migration (`contact_by_bsuid`) lets `contact.phone` be null and adds
the username and the empty `contact_former_address`. Addresses given up before
it are not known.

The App Dashboard's webhook test can send messages and statuses with a hidden
number, a BSUID or both.

### Message order

A Conversation shows its messages by `sent_at`, then by insertion (`id`, a
UUIDv7). Meta's timestamps have one-second precision, and each event is
processed by its own job, so two Contact messages sent within the same second
can show, and reach the Bot's turn, in either order. Meta gives nothing finer to
order them by, and a swap inside one second rarely changes meaning, so this is
accepted. Dashboard and Bot replies take the server clock in milliseconds and
are not affected.

### Coexistence echoes, edits and revokes

Issue: [#46](https://github.com/danielluis07/clickstudio-bots/issues/46).

A `smb_message_echoes` message whose wamid matches a message the platform sent is
an own echo. It creates nothing and is not Conversation activity. Any other
echo is a Member's reply from the WhatsApp Business app (`origin: "app"`),
shown as "Equipe (app WhatsApp)", since the echo does not say which Member
sent it. A media echo (#140) keeps only its kind and optional caption, as
inbound media does; no attachment is downloaded. `recordMessageEcho` returns
this classification (`app_reply` or `own_echo`) for Handoff. Ownership is never inferred from read receipts, text
or timing. If an echo is processed before Meta's answer to our send is stored,
it is first filed as an app reply. Storing the wamid then replaces that row
with the dashboard reply under a per-wamid lock, keeping its delivery status. Handoff (#57) must treat that
window as a known limitation.

Edits and revokes, by the Contact (`messages`) or from the app
(`smb_message_echoes`), carry their own wamid and name `original_message_id`. Each
is stored in `message_change` and applied when messages are read. So it takes
effect whichever of the change and its original arrives first. The latest
edit's text wins. A revoke is final and hides the text ("Mensagem apagada").
A change applies only to a message in the same Tenant, in its author's
direction. Changes never move a Conversation's latest activity.

### History import and contacts sync

Issue: [#49](https://github.com/danielluis07/clickstudio-bots/issues/49).

CI applies the migration in production before the new code serves ([ADR 0009](adr/0009-production-migrations-gate-the-vercel-promotion.md)). The migration adds the Channel's
`contacts_sync` and `history_sync` states (default `pending`), the Contact's
`app_name` and `app_name_changed_at`, and the message's `imported` flag
(default `false`). Existing rows keep their data.

Meta accepts `POST /{phone-number-id}/smb_app_data` once per onboarding, within
24 hours, for each of `smb_app_state_sync` (contacts) and `history`. As soon as
the subscription is confirmed, by signup or by an owner's retry, the platform
requests contacts and then history. Each request is claimed in the database
first, so concurrent retries ask once. A request Meta refuses is not repeated:
a second attempt needs offboarding and a new Embedded Signup. Meta's response
only confirms acceptance; its `request_id` is not stored.

The dashboard shows "Histórico não importado" on the Channel card and above the
inbox when the history request was refused, the business declined to share
history (any `history` error, including `2593109`), or 24 hours passed without
a confirmed subscription. Channels connected before this deployment were never
asked and show it too.

Each history chunk is split into one inbox event per Contact thread, keyed by a
hash of the thread and its chunk metadata, so redelivered chunks are stored
once. Chunks of every phase may arrive in any order. Text messages are filed in
the Contact's Conversation with `imported = true`: the Contact's own as
inbound, the business's as app replies with the shared delivery status (a
`PENDING` one shows none). Media placeholders and other types are skipped. A
wamid already received live keeps its live record. Imported messages enqueue no
job, so they never start a Bot turn, a Handoff or a counted Bot reply; they only
ping the open inbox. They may later serve as context within the replay window.

Each `smb_app_state_sync` contact sets the `app_name` of the Contact with that
phone, and a removal clears it. Only people who have written to the business
are Contacts, so the rest of the app's contacts are not stored and no Contact
is created or duplicated. Meta sends the initial contacts before history, so a
person first seen in imported history gets an app name only from a later app
edit. Only a change newer than the applied one counts, so out-of-order events
end at the latest. Meta documents the contact's `metadata.timestamp` in
seconds, but real events also carry 13 digits, read as milliseconds
([#321](https://github.com/danielluis07/clickstudio-bots/issues/321)); events
in either unit order against each other, and contact deletion reads both. A
timestamp in neither unit settles the event as `unsupported_event`. The inbox shows the name a Member gave
in the dashboard first, then the app name, then the WhatsApp profile name; sync
never overwrites the dashboard name.

Groups are outside the product. Meta leaves them out of history; messages that
name a `group_id`, live or in history, and history threads not keyed by a
Contact's wa_id are ignored. A live one, its edit or revoke, or a thread keyed
by a group (`…@g.us`) settles as `known_event`; a thread keyed by anything else,
as `unsupported_event`.

### Channel health

Issue: [#145](https://github.com/danielluis07/clickstudio-bots/issues/145).

CI applies the migration in production before the new code serves ([ADR 0009](adr/0009-production-migrations-gate-the-vercel-promotion.md)). The migration adds the Channel's
`health` (default `healthy`), `health_changed_at`, `health_alerted_at` and
`restricted_until`.

A Channel's `health` says whether Meta still lets it send. Anything but
`healthy` makes the Channel ineligible for the Bot, so no Bot turn is enqueued,
run or recovered by the sweep. Its Conversations stay with the Bot, which
resumes once the Channel is healthy again; Members cannot send through it
either, so a Handoff would not help.

| Health | Set when | Cleared when |
| --- | --- | --- |
| `credential_rejected` | Meta refuses a Bot or Member send for the credential (codes 0, 10, 102, 190, 200–299 and 131005) and [confirms it](#confirming-a-rejected-credential) | The owner reconnects |
| `removed` | `account_update`: `PARTNER_REMOVED`, `PARTNER_APP_UNINSTALLED`, `ACCOUNT_DELETED` or `ACCOUNT_OFFBOARDED` | The owner reconnects |
| `banned` | `account_update`: `DISABLED_UPDATE` with `waba_ban_state` `DISABLE` | `DISABLED_UPDATE` with `REINSTATE` |
| `restricted` | `account_update`: `ACCOUNT_RESTRICTION` with `RESTRICTED_CUSTOMER_INITIATED_MESSAGING` | Its `expiration` passes; without one, the platform administrator [lifts it](#lifting-a-restriction-without-an-end) |

A transient refusal (429, Meta's throttling codes, a 5xx) or a send that may
have reached Meta never changes the health, nor does a `failed` delivery status,
whatever its code. The send that meets a rejected
credential still fails its reply and hands off as **Bot indisponível**, once.
A lesser state never replaces a more lasting one: removal over a ban, a ban
over a rejected credential or a restriction.

`account_update` events name the WABA, not a phone number id, so they are
routed by the entry id (`resolveChannelWaba`). Other documented events
(`VERIFIED_ACCOUNT`, `PARTNER_ADDED`, `PARTNER_APP_INSTALLED`,
`ACCOUNT_VIOLATION`, `ACCOUNT_RECONNECTED`, a scheduled ban, restrictions on
business-initiated messaging or adding numbers, pricing and certification
updates) are settled as `ignored` with `known_event`. An event the platform
does not know stays `unsupported_event` for inspection.

The Channel card on the Painel shows each state in pt-BR. For
`credential_rejected` and `removed`, the owner sees **Reconectar WhatsApp
Business**, which runs Embedded Signup again. It must select the same WABA and
number; the Channel, its Conversations and history are kept, the new
credential replaces the old one, and the app subscribes to the WABA again.
Another number is refused: changing numbers goes through support.

The [sweep](inbox-operations.md#the-sweep) lifts restrictions that have ended
and alerts the platform administrator once per new state.

#### Confirming a rejected credential

Issue: [#307](https://github.com/danielluis07/clickstudio-bots/issues/307).

One refusal may have another cause, and marking the Channel stops the Bot for
every Contact. So the adapter (`platform/whatsapp.ts`) answers a refusal with
one of those codes by reading the Channel's own phone number (`GET
/<phone-number-id>?fields=id`) with the same token, before `sendText` rejects:

| The read | Result |
| --- | --- |
| Refused with one of those codes, or with 100 and subcode 33 (the number is no longer visible to the token) | Confirmed: the Channel becomes `credential_rejected` |
| Succeeds | Not confirmed |
| Anything else: a timeout (5 s), a 429, a 5xx, another code | Not confirmed |

Not confirmed leaves the Channel healthy. The send is not retried, so its turn
hands off as **Bot indisponível**, and a Member's reply shows **Não enviada**.
Nothing is remembered: the next refused send asks again, so a revoked token
marks the Channel on the first turn whose read Meta answers.

A read that succeeds proves access to the number, not permission to message. If
only that permission was removed, sends keep being refused, each turn hands
off, and the Channel stays healthy. The
[`bot_handoff_spike` alert](inbox-operations.md#the-sweep) and the
`meta_request_failed` logs (`sendText`) show it; ask the owner to restore the
permission in Meta.

#### Lifting a restriction without an end

When Meta gives no `expiration`, nothing here ends the restriction: no known
`account_update` event reports its end. `/admin` lists those Channels under
**Canais restringidos sem data de término**. Confirm in WhatsApp Manager that
the restriction is over, then click **Encerrar restrição**: the Channel becomes
healthy and the Bot replies again. It is recorded as
`channel.restriction_lifted` in [Member activity](member-activity.md).

A restriction with an `expiration`, a ban, a removal or a rejected credential
cannot be lifted there, nor can one of a canceled Tenant. If Meta restricts the
number again, the Channel becomes `restricted` again and alerts again.

## Live validation

Use the dedicated Brazilian demo WhatsApp Business number required by #37:

1. Sign in as the Tenant owner, read the pt-BR instructions, and click
   **Conectar WhatsApp Business**. Confirm the popup is permitted by the browser.
2. Select the existing Business app number and complete the phone confirmation.
   Confirm the callback/code can arrive in either order, and the connected number
   appears once, with the Bot off and the subscription confirmed.
   Spend more than three minutes in the Meta popup and confirm completion still
   works; there is no timeout while the owner navigates Meta. After either the
   code or session result arrives, a one-minute timeout bounds the wait for its
   complementary result.
3. Verify cancellation, denied permissions and blocked SDK/popups show a useful
   message; verify an attendant cannot launch signup or retry subscriptions.
4. Remove a required app field temporarily on the demo app, connect a fresh demo
   Tenant and verify the saved Channel shows an unconfirmed subscription. Restore
   the field and retry as owner. Confirm the Bot stays off.
5. Complete the broader #37 real-number gate: inbound/status delivery, app
   echoes, history/app-state events and app continuity. Verify both sharing
   and declining history in the app during signup, that imported Conversations
   and app contact names appear, and that no Bot activity follows. Explicitly check Windows/WearOS gaps. Do not infer this gate passed
   from automated tests or subscription success.

Automated checks use PGlite and fake Meta HTTP responses through the public
Channel service and WhatsApp adapter. They do not use a real number or grant.

## Official references

Consulted on 2026-10-20:

- [Embedded Signup implementation](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/implementation)
- [Embedded Signup v4](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/version-4)
- [Onboarding as a Tech Provider](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-customers-as-a-tech-provider)
- [Onboarding Business app users (coexistence)](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users)
- [App subscription reference](https://developers.facebook.com/docs/graph-api/reference/app/subscriptions/)
