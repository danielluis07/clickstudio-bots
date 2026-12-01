# Inbox recovery and daily maintenance

Issue: [#48](https://github.com/danielluis07/clickstudio-bots/issues/48).

The selected Sentry storage region is **US (Iowa)**. This replaces the original
EU requirement in #48 following the project owner's region decision.

## Deployment

CI applies the migration in production before the new code serves ([ADR 0009](adr/0009-production-migrations-gate-the-vercel-promotion.md)). The migration adds nullable failure
metadata and a received-at index; it preserves existing inbox events.

Configure these server-only variables in addition to the existing
[WhatsApp and QStash configuration](whatsapp-setup.md):

| Variable | Value |
| --- | --- |
| `SENTRY_DSN` | Project DSN from a Sentry organization created in the **US (Iowa)** region. The application accepts HTTPS `o….ingest.us.sentry.io` and `o….ingest.sentry.io` DSNs. |
| `CRON_SECRET` | Random secret of at least 16 characters. Vercel sends it as `Authorization: Bearer <secret>`. |

The repository configures the integration; creating the US Sentry organization,
setting its project DSN and an issue alert rule, and setting deployment secrets
are deployment steps. Production requires both variables and does not build
without them; elsewhere they are optional. Without `SENTRY_DSN`, diagnostics go only to the scrubbed
structured logger. Without `CRON_SECRET`, the daily endpoint returns 503 and
does not delete anything. Use the DSN supplied by the US project.

Every boundary follows one rule (#136): catch, record a scrubbed diagnostic,
then answer what the caller expects. Two kinds of failure are told apart:

| Failure | Where it goes |
| --- | --- |
| Unexpected: the WhatsApp webhook cannot store a delivery, a Bot job or the inbox failure callback throws, a sweep or daily task fails, a tRPC procedure fails with an internal error, a page, Server Action, route handler or the proxy throws and nothing catches it (`request_failed`), the dead letter | Structured log **and** Sentry |
| Condition: a message or app echo could not be read (see [unreadable events](#unreadable-events)), the inbox queue is not draining, a Tenant's **Bot indisponível** Handoffs jump (see [the sweep](#the-sweep)), the sweep keeps running out of time for Mercado Pago (see [Billing](billing.md#the-sweeps-time-for-mercado-pago)), a canceled Tenant's Subscription can't be cancelled or keeps it from being deleted (see [Billing](billing.md#when-a-canceled-tenant-cannot-be-deleted)), or the sweep stopped running (see [the watchdog](#the-watchdog)) | Structured log **and** Sentry, grouped into one issue per kind and Tenant |
| Expected: a Meta call fails (4xx, 5xx, timeout), the Model fails and the turn hands off, an inbox job attempt fails (retries end in the dead letter), an invitation e-mail or realtime ping fails, the queue refuses an enqueue | Structured log only |

Successful message processing and dashboard requests make no Sentry network
calls. Its region affects alert delivery latency, not the successful messaging
path. US storage avoids a cross-Atlantic route from the planned US East
application deployment; no production latency benchmark is implied by this
choice. A Sentry delivery failure never changes a route's answer: the record is
already in the log, and a `diagnostic_delivery_failed` line follows it.

Each server instance sends at most 10 Sentry events per kind, and for a
condition per Tenant, per minute (`alertLimit` in `platform/sentry.ts`). A burst
of one failure would otherwise cost quota and add up to two seconds of delivery to every failing request.
Past the limit each record is still logged, and the window's first events
have already opened or reopened the issue. A dead letter past the limit is
acknowledged with its log line only.

A record (`platform/diagnostics.ts`) may carry: the diagnostic kind, the error
class and the innermost known cause class, stack frames, Postgres SQLSTATE,
Meta's HTTP status, `code`, `error_subcode` and `fbtrace_id`, the Model
provider's status and request id, a code-defined operation name (tRPC path,
task, Meta call, or the kind of route that threw), the Tenant, Conversation and
inbox event ids, and Next's error digest. It never
carries error messages, request or response bodies, message text, names or
phone numbers. Each field is rebuilt from an allowlist and validated, never
copied. Stack frames are code locations only: they are read from what the
runtime writes after the message, so a message cannot inject a frame, and
paths are made relative to the project (or to `node_modules/`) so they do not
name the machine's user.

For Sentry SDK v11, PII collection is disabled through `dataCollection`: user
information, cookies, HTTP headers/bodies, URL query parameters, GraphQL/AI data,
database query data, queue arguments, stack variables and source context are all
disabled. An isolated client has no automatic integrations or tracing. Only
explicit reports are captured. `beforeSend` rebuilds each event from the
scrubbed diagnostic alone, removing request data, users, breadcrumbs, contexts,
error messages and attachments; its frames become the event's stack trace.
Structured logs use the same allowlist. SDK buffering is flushed before the
route returns (tRPC and `request_failed` report through `waitUntil`, so no
response waits on them).

`instrumentation.ts` reports uncaught errors (#280). It reads only the error,
its digest and the route type; `redirect()` and `notFound()` are not failures.
The digest is a hash. To follow a report from a person, take the **Código do
erro** on their screen, search the server log for it, and search Sentry for the
`digest` tag. The same failure has the same digest in every request.

## Find and replay an event

Sign in as the platform administrator and open **Eventos com falha** at
`/admin/eventos`. The view shows event IDs, a bounded error class, status and
timestamps in Brasília time, 50 events per page. It never loads raw payloads,
phone numbers or Contact/message content into the view. It includes both
processing failures awaiting a retry and failures to enqueue a stored delivery.
Use **Atualizar** to load the current state.

Failed events are replayed automatically first (#135; see
[Automatic replay](#automatic-replay)). The **Situação** column shows when the
next automatic replay is due, or **Tentativas esgotadas** once none are left.

Correct the underlying cause, then choose **Reprocessar**. The action checks the
session, validates the event ID, and checks the administrator's current database
role again. It accepts no Tenant ID or event payload. Replay invokes the same
idempotent processor as a normal job and resolves its Tenant from the stored
event's Channel phone-number ID. A completed or ignored event stays completed;
replaying it again does not write messages or publish another ping. A pruned
event is unavailable. Unknown Channels and unsupported events remain ignored.

Normal processing errors keep the event pending for QStash retries and record
only an allowlisted class. When retries are exhausted, QStash calls
`POST /api/jobs/inbox-event-failed`. New inbox jobs register this failure callback
automatically. The callback verifies the QStash signature against its configured
URL, requires the original inbox job endpoint, and decodes only its ID-only
source body. Callback response bodies, headers and caller IPs are discarded.
An event whose endpoint was unreachable has class `JobDeliveryError`.

The callback marks an unsettled event failed. While it has automatic replays
left, that is all it does. After the last one, it also sends a scrubbed Sentry
error. Successful alert delivery is recorded separately so a failed/interrupted alert
can be retried by QStash. Buffer draining is not treated as delivery: only a
successful HTTP ingestion response acknowledges the alert. Duplicate callbacks after acknowledgment do nothing;
concurrent callbacks use a stable Sentry event ID. A callback arriving after
successful processing cannot reopen the event. A delivered job does not process
a failed event; only the sweep's automatic replay or an administrator does.

### Unreadable events

Issue: [#277](https://github.com/danielluis07/clickstudio-bots/issues/277).

An event that carries a Contact's message (`messages`) or an app echo
(`smb_message_echoes`) on a known Channel, but has a shape the platform does not
understand, settles as `ignored` with `unsupported_event` and alerts
`inbox_event_unreadable`. The alert carries the Tenant id, the inbox event id and
the webhook field as `operation`, and nothing else. It is sent once, by the job
that settles the event: a redelivery, a duplicate job or a replay does not repeat
it. If Sentry does not receive it, the event stays settled and the log keeps its
line. A server that stops between settling and alerting leaves neither. Events
ignored on purpose ([`known_event`](whatsapp-setup.md#webhook-inbox)), delivery statuses, history,
contact sync and `account_update` never raise it.

When it alerts:

1. Tell the Tenant. With `messages`, a Contact's message was not filed and the Bot
   will not answer it; a Member can read and answer it in the WhatsApp Business
   app. With `smb_message_echoes`, a Member's reply from the app was not filed and
   did not silence the Bot; a Member can take the Conversation over in the
   dashboard. An edit or revoke that could not be read leaves the filed message
   as it was.
2. See which fields Meta sent, without reading the content:

   ```sql
   select field, received_at, jsonb_object_keys(
     coalesce(payload #> '{value,messages,0}', payload #> '{value,message_echoes,0}')
   )
   from inbox_event where id = '<inbox event id>';
   ```

   A message without `from`, or an echo without `to`, is about a Contact whose
   phone number WhatsApp hides and is filed by its BSUID
   ([BSUID](whatsapp-setup.md#bsuid)), so one that is unreadable has no BSUID, or
   one of another shape, or is older than that. Any other
   shape is a change in Meta's webhook: compare it with
   `modules/webhook-inbox/event-readers.ts`. Never paste a payload into an issue.
3. Fix the reader, or add the event to those ignored on purpose, then resolve the
   Sentry issue so that the next unreadable event opens it again. **Reprocessar**
   does not file the event later: an ignored event stays ignored. Its payload is
   kept for 30 days.

### Automatic replay

The sweep replays a failed event up to three times, 10 minutes, 1 hour and 4
hours after the failure before each one. A replay puts the event back to
`pending` and enqueues a normal job, so each one gets QStash's three retries
and the failure callback again. With QStash's own backoff of about 33 minutes
per job, an event that keeps failing alerts roughly seven and a half hours
after it arrived. That outlasts an outage of several hours and leaves time to
answer inside WhatsApp's 24-hour service window. A replayed message that is
still recent can start a Bot turn, exactly as on its first delivery.

If enqueuing a replay fails, the event stays `pending` and the stalled-event
scan enqueues it 35 minutes later. Events alerted before this feature existed
are not replayed automatically.

### Bulk replay

**Reprocessar esta página** replays the events listed on the current page;
**Reprocessar todos** replays every listed failure. Both check the session and
the administrator's current database role, and accept only event IDs (at most
one page of 50) or no IDs at all, never a Tenant ID or payload. Each event goes
back to `pending` with a fresh set of three automatic replays and a fresh
alert, and is enqueued as a normal job, 100 per QStash batch. Refresh the page
to see which ones are left.

Jobs already published before this deployment do not acquire a callback
retroactively. Previously recorded processing errors are not backfilled.
Inspect QStash's existing dead-letter queue during rollout; an administrator can
recover a known retained pending event through the same replay action.

## Delete a Contact

A Tenant owner can choose **Excluir contato** in the Contact panel (#66).
The confirmation warns that the Contact, its Conversations and captured data
are permanently removed, and reminds the owner to delete the
Conversation in the WhatsApp Business app too. The mutation checks the current
Tenant membership and owner role on the server. Other Members have no delete
control and cannot invoke the operation directly.

CI applies the migration in production before the new code serves ([ADR 0009](adr/0009-production-migrations-gate-the-vercel-promotion.md)). Deletion atomically
removes the Contact, all its Conversations/messages, and message edits/revokes,
including changes whose original message has not arrived. Captured fields are
columns of the Contact row, so they are erased with it. Voice transcription is
[deferred](voice-notes.md) (#62). If introduced in the future, transcripts must
participate in the same Contact/Conversation erasure.

The migration backfills existing edit/revoke address hashes from their original
messages or retained signed inbox events, checking Tenant and event identity.
It refuses to complete if a legacy change has neither source: resolve its
address attribution through the privacy handling process before rerunning.
Do not bypass the required hash constraint, which prevents unattributed text
from escaping later Contact erasure.

A replay barrier stores only the Tenant ID, a SHA-256 hash of the Tenant ID and
address, and the deletion time: one for each address the Contact had, its phone
and its BSUID ([ADR 0013](adr/0013-contacts-known-by-phone-and-bsuid.md)). An
event that names one is suppressed if it predates the deletion. An address the
Contact had given up, such as an old number, is barred and erased only for what
happened or was received until then, since someone else may have it now. A BSUID
another Contact has now is not barred. This is pseudonymous erasure metadata,
not an anonymization guarantee. It is retained until the Tenant is deleted and
contains no names, raw phones or BSUIDs, or message content. Contact writes and deletion
share a short transaction lock per address; external calls never hold this lock.

The internal admission module in `modules/conversations/contact-deletion.ts`
owns this lock, deletion chronology, history filtering and Contact/Conversation
filing in one transaction. Event writers receive only admitted events. Echo
reconciliation keeps its message lock first and runs admission in a savepoint;
both locks remain held until the outer transaction commits.

Pending/failed inbox events received on or before deletion settle without
restoring Contact data. Messages/echoes, imported history, edits/revokes and app
contact names dated on or before deletion are also suppressed when delivered
later. Mixed history chunks retain only messages after deletion. A genuinely
new message creates a fresh Contact and Conversation; the barrier remains so
later imports cannot restore the deleted content into that new Conversation.
WhatsApp timestamps have only second precision. A message sent in the same
second as deletion is ambiguous, even if received later, and is suppressed to
avoid restoring old content. A fresh message timestamped in a subsequent second
can create the new Contact.
Terminal processed/ignored events remain no-ops.

### Raw inbox events of a deleted Contact

Issue: [#150](https://github.com/danielluis07/clickstudio-bots/issues/150).

Deletion also erases, in the same transaction, the raw inbox events about the
Contact's address on the Tenant's Channel. Each split event is about at most
one address, which the generated `contact_phone` column reads from its
payload: a message's, edit's or reaction's sender, a status's or echo's
recipient, a history thread's wa_id or an app contact's number, with any `+`
removed. `contact_bsuid` reads the BSUID of that same Contact, and for a notice
of a changed number the one it replaces. An event that names either is erased,
so one without a phone number is too, if the Contact's BSUID was stored. Events about no Contact, such as `account_update`, have none.

Every matching row, in any status, keeps its id, dedupe key and timestamps,
but its payload becomes `{"erased": true}` and its `contact_phone` and
`contact_bsuid` become null. Keeping the dedupe key means a Meta redelivery of the same event stays a
no-op instead of storing the content again. Pending and failed rows settle as
`ignored` with reason `contact_deleted` and leave **Eventos com falha**, so a
queued job, the sweep, an automatic or bulk replay and **Reprocessar** all
find a settled event and do nothing. Even an unsettled tombstone would be
ignored as unsupported. A job that read the payload before the deletion
committed is still refused by the replay barrier above.

CI applies the migration in production before the new code serves ([ADR 0009](adr/0009-production-migrations-gate-the-vercel-promotion.md)). The migration adds the generated
column and its index; Postgres computes the column for existing rows, so
events stored before the deployment are erased too.

What this does not cover:

- An event delivered after the deletion that carries older content, such as a
  late history chunk, is not filed (see above) but keeps its payload under
  the 30-day retention below.
- An [unreadable event](#unreadable-events) with no address of the Contact
  follows the 30-day retention.
- A signed delivery the platform could not split is stored whole as
  `unrecognized`, with no address, and also follows the 30-day retention.
- The `contacts` array of a batch, which all its events share, is not read for
  an address. An event of another Contact keeps the copy it carries.
- A hash dedupe key is a SHA-256 of the event's content. It holds no readable
  text or phone, but someone who already knows the exact content can match it.
- Backups keep the deleted rows for the recovery window disclosed on the
  Privacy page; a restore must reapply pending deletions.

## Daily tasks

Vercel invokes `GET /api/cron/daily` daily at **05:00 UTC** (`0 5 * * *`) after
production deployment. The endpoint rejects missing/incorrect credentials with
401, compares the bearer token in constant time, and disables caching. It deletes
raw inbox rows strictly older than 30 days by `receivedAt`, in every status.
Rows exactly 30 days old remain until the next run. It also deletes
[Bot turn records](live-bot.md#turn-records) older than 13 months, and alerts
when [the sweep](#the-watchdog) stopped running. Duplicate calls are safe.

The same endpoint retries canceled Channels' disconnections and hard-deletes
Tenants at their 30-day recovery deadline. See the
[Tenant lifecycle runbook](tenant-lifecycle.md) for cancellation, reactivation,
manual JSON/CSV exports and billing-record retention.

The task list is composed in `server/services.ts`. Later tickets can append
their own daily tasks without adding schedules or auth entry points. Each task
has a fixed name and its own failure boundary; independent later tasks still run
after a failure. The response contains names and success flags only, returning
500 if any task failed. Vercel does not automatically retry failed cron calls;
check production cron logs and rerun the authenticated endpoint after fixing a
failure. Scheduled invocations run only in production.

## The sweep

Issue: [#134](https://github.com/danielluis07/clickstudio-bots/issues/134).
Decision: [ADR 0007](adr/0007-periodic-sweep-on-a-qstash-schedule.md).

A QStash schedule calls `POST /api/jobs/sweep` every 30 minutes
(`sweepIntervalMinutes` in `platform/qstash.ts`; see
[ADR 0011](adr/0011-sweep-every-30-minutes-on-neon-free.md)). The route
verifies the QStash signature against its own URL and returns 401 otherwise, or
503 without the QStash signing keys. Each run has 60 seconds. The alerts run
first: after a large incident the recovery tasks can use the whole time, and
the alerts matter most then. Each run:

1. Alerts `inbox_queue_stale` with its age in seconds while the oldest
   `pending` inbox event that never failed was received more than 65 minutes
   ago (five minutes plus two sweep intervals), past two requeues. Failed events alert on their own, after their last
   automatic replay.
2. Alerts `bot_handoff_spike` with counts for each Tenant whose
   [turn records](live-bot.md#turn-records) in the last hour show at least
   three **Bot indisponível** Handoffs, at least 20% of its turns that ended in
   a reply or a Handoff, and at least twice its rate over the six days before.
   A Tenant with no earlier turns is judged on the first two conditions.
   Skipped turns and retried attempts are not counted.
3. Makes `restricted` Channels whose restriction has ended healthy, then
   alerts `channel_unhealthy` once for each Channel that reached a new
   [health](whatsapp-setup.md#channel-health), with the Tenant and the state
   as `operation`. For `credential_rejected` and `removed`, ask the owner to
   reconnect; for `banned` and `restricted`, the owner appeals to Meta. A
   restriction without an end is
   [lifted on `/admin`](whatsapp-setup.md#lifting-a-restriction-without-an-end).
4. Looks at Mercado Pago (`settle-subscription-attempts`), with billing on or
   off, for what up to 20 Subscription attempts that never got an answer
   created, and adopts or cancels it. It stops at the first failed call. See
   [Subscription attempts](billing.md#subscription-attempts).
   Then enforces billing (`enforce-billing`): first re-checks with Mercado Pago
   up to 100 active Subscriptions whose charge is due or that have a Grace
   period, so a lost webhook doesn't leave a status wrong. It stops at the
   first failed call. Then Suspends every Tenant
   whose Trial has ended without an active Subscription, or whose Grace
   period ended with the charge unpaid, so its Bot stops replying. If
   Mercado Pago is unreachable it still Suspends from what is stored and the
   task is reported as failed. With billing off it Suspends nobody, lifts any
   suspension and calls nothing. See [Billing](billing.md).
   Then (`cancel-canceled-tenant-subscriptions`), with billing on or off,
   cancels at Mercado Pago up to 100 Subscriptions of canceled Tenants, or
   that a chargeback or a refund ended, that aren't cancelled yet, so one the cancel command couldn't cancel is
   retried. It stops at the first failed call.
   These three share 15 seconds for Mercado Pago, plus at most the 10-second
   timeout of the last call, so the tasks below always run. What doesn't fit
   waits for the next run, and is first in it unless it took the whole 15
   seconds. `check-billing-budget` then logs
   `billing_sweep_out_of_time` if they ran out, and reports it if the previous
   run did too or one of them reached none of its work. See
   [the budget](billing.md#the-sweeps-time-for-mercado-pago).
5. Re-enqueues up to 100 inbox events still `pending` five minutes after they
   were received, oldest first. An event whose job already failed waits until
   35 minutes after its last failure or replay, so QStash's own retries come
   first.
6. Replays up to 100 failed events whose next
   [automatic replay](#automatic-replay) is due.
7. Fails Bot replies stuck without a wamid behind an expired lease, hands those
   Conversations off and clears the expired leases. Then it re-enqueues eligible
   unanswered messages from the recovered Conversations.
8. Re-enqueues up to 100 Bot-owned, eligible Conversations with no live lease
   whose newest unanswered Contact message was sent between two minutes and one
   hour ago and passes the [reply gate](live-bot.md#reply-gate). A message
   skipped outside the Schedule is never answered later by the sweep. The
   Schedule and allowance are per Tenant, so a skip leaves that Tenant's other
   Conversations out of the run, which scans up to three pages. Canceled
   Tenants are left out of lease recovery.
9. Fails up to 100 dashboard replies, oldest first, still pending without a
   wamid two minutes after they were sent (`replyAnswerDeadlineMs`), and pings
   the inbox, which then shows **Não enviada**. The tRPC route's `maxDuration`
   is 60 seconds, so Meta's answer can no longer arrive by then. The reply is
   never resent: it may have reached the Contact, as any send that timed out.
   Canceled Tenants are left out. App echoes keep waiting: one is unresolved
   only while a Bot reply awaits its wamid, and that reply's outcome settles it.
10. Returns to the Bot up to 100 Handoffs, oldest first, with no message from
    either side for 24 hours, a whole service window. They stay on the waiting
    list, and their backlog is settled as after **Devolver ao Bot**. See
    [Resuming](handoff.md#resuming).
    Then (`send-billing-warnings`) emails owners whose Trial is ending, charge
    failed or Bot was Suspended, up to 50 emails. See
    [Warnings](billing.md#warnings).

The first two alerts repeat on every sweep while the condition holds; Sentry
groups them into one issue per kind (and Tenant), so its issue alert fires once.

Each task has its own failure boundary, as in the daily endpoint. A failed task
logs `sweep_task_failed` with its error class only. Running the sweep again
right away does no harm: it may enqueue the same jobs twice, but they are
idempotent and their second delivery changes nothing.

QStash retries each job with an explicit count: three for
`process-inbox-event` and `run-bot-turn`. The sweep itself is not retried; the
next run comes 30 minutes later.

Create or update the QStash schedule after the first deploy of an environment,
and again whenever `APP_URL`, `QSTASH_URL` or `sweepIntervalMinutes` changes. Run it with that
environment's public `APP_URL` and its QStash credentials, not the local
`.env`: QStash cannot call `localhost`, and the script refuses a local
`APP_URL`. Variables set in the shell take precedence over `.env`:

```powershell
$env:APP_URL = 'https://<production domain>'
$env:QSTASH_TOKEN = '<production QStash token>'
bun run sweep:schedule
Remove-Item Env:APP_URL, Env:QSTASH_TOKEN
```

Set `QSTASH_URL` the same way if that environment uses another QStash region.
To confirm the schedule, run `bun run doctor` with the same variables (see
[the watchdog](#the-watchdog)).
Schedule it only after the deployment whose migration adds the partial indexes
the sweep's scans use has been promoted; CI applies that migration
([ADR 0009](adr/0009-production-migrations-gate-the-vercel-promotion.md)).

### The watchdog

Issue: [#182](https://github.com/danielluis07/clickstudio-bots/issues/182).

The sweep's alerts live inside the sweep, so a sweep that stops running would
report nothing. Two checks sit outside it:

- **Each run records when it finished.** The sweep's last task,
  `record-sweep-run`, writes the time to the one row of `sweep_run`. It runs
  even when an earlier task failed, since those alert on their own.
- **The daily cron alerts `sweep_stale`** when no sweep finished in the last
  90 minutes (three missed runs), with the time since the last one as
  `ageSeconds`, or without an age when no run was ever recorded. Vercel calls
  the daily cron independently of QStash, so it fires when the schedule is
  missing, paused, deleted, calls an old URL, or is refused after a signing-key
  rotation. It checks once a day, so a dead sweep is found up to 24 hours late.
- **`bun run doctor` checks the schedule.** With `QSTASH_TOKEN` set and a
  public `APP_URL`, it reads the QStash schedule `sweep` and fails when it is
  missing, paused, or calls another URL than this `APP_URL`'s
  `/api/jobs/sweep`. It never creates or changes the schedule. Without a token,
  or with a local `APP_URL` and QStash's cloud, the check is skipped.

When `sweep_stale` alerts:

1. Run `bun run doctor` with the environment's `APP_URL` and `QSTASH_TOKEN`,
   as for `bun run sweep:schedule` above. If the schedule is missing or calls
   another URL, run `bun run sweep:schedule`. If it is paused, resume it in the
   QStash console.
2. If the schedule is fine, open its logs in the QStash console. A 401 means
   the signature was refused: check that `QSTASH_CURRENT_SIGNING_KEY` and
   `QSTASH_NEXT_SIGNING_KEY` in Vercel match QStash's current keys, and that
   `APP_URL` is the URL QStash calls. A 503 means the signing keys are not set.
   A timeout or 5xx points at the deployment or the database; look for
   `sweep_task_failed` and the function logs.
3. After a fix, the next run comes within 30 minutes. Confirm a new
   `finished_at` in `sweep_run`. Work stuck in the meantime is picked up by the
   normal scans, except messages older than the sweep's one-hour limit.

## References

- [QStash callbacks and failure callbacks](https://upstash.com/docs/qstash/features/callbacks)
- [QStash schedules](https://upstash.com/docs/qstash/features/schedules)
- [Sentry data storage locations](https://docs.sentry.io/organization/data-storage-location/)
- [Sentry Node configuration](https://docs.sentry.io/platforms/javascript/guides/node/configuration/options/)
- [Vercel cron authentication and management](https://vercel.com/docs/cron-jobs/manage-cron-jobs)
