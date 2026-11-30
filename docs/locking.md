# Locks and leases

Issue: [#153](https://github.com/danielluis07/clickstudio-bots/issues/153).
Lease design: [ADR 0002](adr/0002-serverless-only-with-qstash-and-postgres-lease.md).

This page lists every database lock and every lease in `modules/`, what each
protects, and the one order they are taken in. Read it before adding a lock, a
`for("update")`/`for("share")`, an advisory lock or a lease column, or before
making a transaction write to a table it did not write before. Update the page
in the same change.

## Locks and leases are different things

A **lock** is held by Postgres until its transaction ends. While one
transaction waits for a lock another holds, it does nothing else, so two
transactions taking two locks in opposite orders can deadlock. Every lock here
is transaction-scoped: `for("update")`, `for("share")`,
`pg_advisory_xact_lock`, and the row locks Postgres takes on its own (see
[Implicit row locks](#implicit-row-locks)). None is session-scoped, and none is
released early.

A **lease** is a token and an expiry stored in a row. Claiming one is a single
short `UPDATE ... where lease is free` (or a write under a lock that is already
held), and a claimant that finds it taken gets `busy` and never waits. Leases
take part in no deadlock. They are what protects work that spans an external
call: the database lock is gone by then.

## The ordering rule

Take locks in this order. Skip the ranks you do not need, but never wait for a
lock of a lower rank while holding one of a higher rank. Take several rows of
one table in ascending id.

| Rank | Lock | Kind |
| --- | --- | --- |
| 1 | wamid lock (`tenantId:wamid`) | advisory |
| 2 | Tenant row (`organization`) | `for share` or `for update` |
| 3 | Contact address lock (`contact:<sha256(tenantId:address)>`), one for each address, in ascending hash | advisory |
| 4 | Rows owned by the Tenant, from owner to owned. Inbox side: Contact → Conversation → Message → Alert. Tenancy side: Channel, Invitation → User → Member → Alert preference, Knowledge entry, Subscription, Subscription attempt, Charge, Billing warning | row |
| 5 | Reply usage row (`bot_reply_usage`, Tenant and month) | row |

Why this order:

- The **wamid lock** comes first because an echo has to know whether its wamid
  is already stored before it decides to admit anything. Nothing that holds the
  Tenant row or a Contact lock ever asks for a wamid lock.
- The **Tenant row** comes before everything else in the Tenant, because
  cancellation and deletion hold it `for update` to shut out every writer that
  holds it `for share`.
- The **Contact address lock** comes before any row about that Contact, so
  that admission and Contact deletion settle first who wins. A Contact has up to
  two addresses, its phone and its BSUID, and those it gave up
  ([ADR 0013](adr/0013-contacts-known-by-phone-and-bsuid.md)). An event locks its
  own addresses and those of every Contact that has or had one of them, sorted
  by hash, before any is used (`lockAddressHolders`). So whoever changes a
  Contact's addresses holds all its current locks, and two events about the
  same Contacts never write them at once. If they changed between reading and
  locking them, the transaction, or the savepoint, starts again
  (`withAddressLocks`): locking one more address would break the order.
- The **reply usage row** is a counter shared by the whole Tenant. It is taken
  last so it is held for the fewest statements, and nothing waits on another
  lock while holding it.

### Implicit row locks

Postgres locks rows that are not written as `for(...)`. They count toward the
rule:

- `UPDATE` and `DELETE` lock every row they change, like `for update`.
- `INSERT ... ON CONFLICT DO UPDATE` locks the existing row it updates.
- `ON DELETE CASCADE` and `ON DELETE SET NULL` lock the child rows they touch,
  in the order Postgres chooses.
- Inserting a row that references another takes `for key share` on the
  referenced row. That blocks only deleting that row or changing its key, never
  the ordinary updates below.
- A row the transaction has just inserted is invisible to others, so locking it
  never waits. A concurrent insert of the same unique key does wait. Every such
  key here is already serialised by a lock of a lower rank: the wamid, the
  Contact address or the Conversation row.

### Member activity entries

Many Member and administrator actions end their transaction with an insert into
`member_activity` (`recordActivity`, `modules/tenancy/activity.ts`; see
[Member activity](member-activity.md)). The table has no foreign keys and no
unique key besides a fresh id, so the insert takes no lock that can wait, and
it adds no rank. That is deliberate: a reference to the Tenant row would take
`for key share` on it after the action's row locks, a rank 4 → 2 wait that
could deadlock with `inviteMember`, which holds the Tenant row `for update` and
then waits on Invitation rows.

Recording made these actions transactions where they were single statements:
"Assumir" (the Handoff `UPDATE` of one Conversation), cancelling an invitation
(one Invitation row), pausing the Bot (the Channel row) and the three settings
saves (one settings upsert). Each still takes one row lock.

Lifting a Channel's restriction (`createChannelRestrictions`) updates one Channel
row in a transaction, reads the Tenant's name without a lock, then inserts its
entry. It holds that one row lock.

### Handoff events

Every Handoff that changes hands ends with an insert into `handoff_event`
(`handOff`, `modules/conversations/handoff.ts`; see
[Handoff events](handoff.md#handoff-events)). Its only foreign key is to the
Conversation, and the insert runs only after `handOff`'s `UPDATE` changed that
Conversation row, so this transaction already holds it and its `for key share`
never waits. It has no reference to the Tenant row or the Member row, for the
reason given above for Member activity, and no unique key besides a fresh id.
It adds no rank.

`handOffAndNotify`, used by the reply gate under the Bot lease, was a single
`UPDATE`. It is now a transaction of that `UPDATE` and the insert, and still
takes one row lock.

Deleting a Conversation, through Contact deletion or Tenant deletion, cascades
to its Handoff events. Only a transaction that holds the Conversation row ever
inserts one, so the cascade waits for nothing the Conversation row did not
already wait for.

### Return events

Every return to the Bot that changes hands ends with an insert into
`bot_return_event` (`resume`, `modules/conversations/handoff.ts`; see
[Return events](handoff.md#return-events)). Its only foreign key is to the
Conversation, and `resume` has already locked those Conversation rows
`for update` and updated them, so the insert's `for key share` never waits.
Like Handoff events, it has no reference to the Tenant or the Member row, no
unique key besides a fresh id, and adds no rank. Deleting a Conversation
cascades to its return events, which wait for nothing the Conversation row
did not already wait for.

### Dashboard replies left pending

The sweep's `failUnansweredReplies` (`modules/conversations/reply-recovery.ts`)
fails each such reply with a single-statement `UPDATE` of one Message row
(rank 4), outside any transaction, and notifies after it. It holds nothing while
it waits, so it adds no rank and takes no Conversation lock: it changes neither
the Conversation nor its echoes. The `UPDATE` repeats that it is pending without a
wamid, so a reply that got its wamid or failed meanwhile is left alone. No lease is
needed: the tRPC route's `maxDuration` ends the sending function well before
`replyAnswerDeadlineMs`.

### Alerts

Alerts ([ADR 0010](adr/0010-alerts-stored-per-member-and-written-with-their-event.md),
`raiseHandoffAlerts` and `raiseMessageAlerts`,
`modules/conversations/alerts.ts`) are written by the
transaction of the Handoff or Contact message that raises them, last, after
the Conversation and its Message rows. Their only foreign key is to the
Conversation, which that transaction already holds (`handOff`'s `UPDATE`, or
the inbound upsert), so the insert's `for key share` never waits. They have
no reference to the Tenant row or the Member row, for the reason given above
for Member activity. Reading the Tenant's Members and their Alert preferences
to pick recipients is a plain `SELECT` and takes no lock.

Alert preferences (`alert_preference`, `modules/conversations/alert-preferences.ts`)
are written only by the Member's own single-statement upsert, which takes
`for key share` on that Member row and holds no other lock. Removing a Member
cascades from the Member row to their preference row; an upsert holding that
row waits for nothing, so the removal only waits for it to commit.

Two raises for the same Conversation are serialised by its row, so merging
into a Member's unread Alert (`INSERT ... ON CONFLICT DO UPDATE` on the
partial unique index) never races another raise. Reading, clearing and the
daily prune are single statements on Alert rows alone, and wait for nothing
else. A raise that meets one of them waits on the Alert row, holding the
Conversation row, which none of them ever asks for.

Removing a Member deletes that Member's Alerts last (see
[Exceptions](#exceptions)). A raise that read the Member list just before the
removal committed can still write an Alert for the removed Member. No scope
resolves to that Member id again, a re-invited person gets a new one, and the
daily prune deletes the row.

### Sign-in attempt counters

Sign-in attempt counters (`sign_in_attempt`, `createSignInThrottle`,
`modules/identity/sign-in-throttle.ts`; #77) are written by a single-statement
`INSERT ... ON CONFLICT DO UPDATE` per key, never inside a transaction. Each
statement locks one counter row and commits before the next key is counted, and
the table has no foreign keys. Concurrent attempts on one key wait for each
other's upsert and nothing else, which is what makes the count exact. The daily
prune deletes only rows whose window has ended. `acceptInvitation` counts its
attempt before its transaction opens, so it adds no rank.

### Billing's Tenant row and Subscription updates

Billing (`modules/billing/billing.ts`; see [Billing](billing.md)) writes the
Trial end and the Suspended state on many Tenant rows (rank 2) at once. The
launch action, and the sweep's `enforce-billing` task with billing off, do it
with one `UPDATE` outside any transaction, which locks them in the order
Postgres chooses. With billing on, `enforce-billing` Suspends in one short
transaction: it locks the Tenants to Suspend `for update`, in ascending id,
then Suspends with one `UPDATE` those of them that still don't pay. The second
statement is needed because a single `UPDATE` that waited for a Tenant row would
still read the `subscription` row as it was before the wait, and Suspend a
Tenant whose charge was being recorded. None of the three holds any other lock.
Launch and Suspending never run over the same rows: launch takes only Tenants
with no Trial end, and Suspending only those with one. Lifting every suspension
runs only with billing off, and Suspending and launch only with it on. Every
other path holds at most one Tenant row at a time, so the order across rows
can't deadlock. A statement that meets a Tenant row held `for update` waits for
that transaction, and, if Suspending holds it, for whichever transaction holds
the next row Suspending waits for. That includes inserts that reference the
Tenant (`for key share`), while it is being Suspended or its charge recorded.
Both transactions are a few statements long, and no insert waiting for one
holds a lock it needs.
A new Tenant's Trial end is part of its own insert in `createTenant` and adds
no lock. Extending a Trial (`extendTrial`) updates one Tenant row in a
transaction, then inserts its activity entry, which waits for nothing
([member activity entries](#member-activity-entries)); it holds that one row
and no other lock.

Subscriptions (`modules/billing/subscriptions.ts`) take no lock across a
Mercado Pago call. Which `preapproval` is the Tenant's, and which are unwanted,
is decided only in `withTenant` (`modules/billing/attempts.ts`): a short
transaction that locks the Tenant row `for update` (rank 2), reads the Tenant's
`subscription` and does one of four things. `store` writes the `subscription`
row, then the attempt of the one it replaces, and then the Tenant row it already
holds. `renounce` marks its one attempt unwanted. `disown` writes the
`subscription` row's `disowned_at`. `attemptOf` inserts an attempt for a
`preapproval` that has none (all rank 4). The Tenant row serialises all four,
and Tenant deletion with them, so inserting the same `mercado_pago_id`
twice never races, and one that finds the Tenant gone adopts nothing. Each
locks at most one row of each table.
It is `for update` because two of these under `for share` could both find no
Subscription. Holding it, they wait only for single statements on those rows,
which hold nothing else.
Every other write of a Subscription attempt is one statement on one row outside
any transaction: recording it, noting its `preapproval`, opening it again,
`checked_at`, and closing it. Recording one takes `for key share` on the Tenant
row (rank 2). Its `reference` and its `preapproval`'s id are each unique.
`attemptOf`'s insert waits for a single statement that is writing the same one,
holding the Tenant row, and then does nothing (`ON CONFLICT DO NOTHING`); that
statement waits for nothing `attemptOf` holds, since it doesn't write the
Tenant's key.
`subscribe` records its attempt, creates the `preapproval`, notes its id, calls
`store`, and then closes the attempt, or calls `renounce` and cancels it at
Mercado Pago. Settling an attempt (a notification, the sweep's
`settle-subscription-attempts`, or the next subscribe) takes no lease: several
may settle the same `preapproval` at once, `store` lets only one be the
Tenant's, `renounce` keeps one that is by then, and a cancel that finds it cancelled counts as done. Between those,
it re-reads Mercado Pago and writes as a notification does: the `subscription`
row (its own, and the stored one it re-reads or cancels) and the Charges, each a
single statement outside any transaction, and what an approved charge settles,
in `recordCharge`'s transaction (below). The attempt is closed last, so one interrupted halfway is settled
again.
A Mercado Pago notification, and
the sweep's reconciliation of each Subscription it re-reads, write after the
Mercado Pago call that fed them. The `subscription` row's state, the start of
its Grace period, and for the sweep `reconciled_at` (before the calls, put back
if its time for Mercado Pago ends halfway) are single `UPDATE`s outside any
transaction (rank 4). A successful charge is recorded by `recordCharge` in one
short transaction: it locks the Tenant row `for update` (rank 2), ends the Grace
period and records the charge's time on the `subscription` row (rank 4), and
lifts the suspension on the Tenant row it already holds. They commit together
because whether the suspension ends depends on the Grace period still being
there: ended alone, it would leave a Tenant that paid Suspended. It runs no
Mercado Pago call, and holding the Tenant row it waits only for single
statements on that `subscription` row, which hold nothing else. Starting a Grace period reads
the Tenant row's `suspended_at` in a subquery, which takes no row lock.
A chargeback or a refund that ends the Subscription is applied by `reverse` in
one short transaction: it locks the Tenant row `for update` (rank 2), reads the
Charges without locking them, ends the `subscription` row (rank 4) and Suspends
the Tenant row it already holds. They commit together, and serialised with
`recordCharge`, so a charge recorded at the same time can't lift the suspension.
Only after it commits is the `preapproval` cancelled at Mercado Pago, and the
returned state applied as a notification would.
Changing the card (`changeCard`) also calls Mercado Pago first, then writes
the `subscription` row's card with one `UPDATE` outside any transaction, then
applies the returned state as a notification would.
Cancelling (`cancelSubscription`, and `cancelForCanceledTenants` for canceled
Tenants and for Subscriptions a chargeback or a refund ended, which first writes `reconciled_at`, and puts it back like
reconciliation does) calls `disown`, then re-reads and applies the `preapproval` as a notification would, then
writes the `subscription` row's `paid_until` with a single `UPDATE` outside any
transaction, then calls Mercado Pago and applies the returned state. The canceled-Tenant query joins
`organization` without locking it.
Each payment a notification or the sweep's reconciliation applies is first
stored as a Charge with one `INSERT ... ON CONFLICT (mercado_pago_id) DO
UPDATE ... WHERE provider_modified_at <= ...` outside any transaction, before
the `subscription` row's updates. Its foreign key takes `for key share` on the
Tenant row (rank 2), and a conflict locks that one `subscription_charge` row
(rank 4); the statement holds nothing else and ends at once. A payment of a
Subscription since replaced updates its stored Charge with one `UPDATE`
outside any transaction, locking that one `subscription_charge` row (rank 4)
and nothing else.
A warning email (`modules/billing/warnings.ts`) is claimed with one `INSERT ...
ON CONFLICT DO UPDATE` outside any transaction, before the mailer call, and
marked sent with one `UPDATE` after it. The claim's foreign key takes
`for key share` on the Tenant row (rank 2), and a conflict locks that one
`billing_warning` row (rank 4). Of two first claims at once, the second waits on
the unique key for the first statement and then skips it; no lower lock
serialises them, and none is needed, since neither holds anything the other
waits for. Each statement holds nothing else and ends at
once. The row has no foreign key to the User.
The sweep's `check-billing-budget` writes the one row of `billing_sweep` with
one `INSERT ... ON CONFLICT DO UPDATE` outside any transaction. No other path
writes that row, it has no foreign key, and the statement holds nothing else.
Tenant deletion cascades into `subscription_attempt`, `subscription`,
`subscription_charge` and `billing_warning` under the Tenant row it already holds `for update`.

## Every lock

### Advisory locks

| Lock | Protects | Taken in | Released |
| --- | --- | --- | --- |
| wamid lock | Every write about one wamid of a Tenant: giving a sent message its wamid, filing that wamid's echo, recording its delivery status or keeping it as an early status. Without it, an echo or a status can race the send's own answer. | `lockWamid` (`modules/conversations/wamid-lock.ts`), called by `recordSentWamid` and `recordMessageEcho` (`echoes.ts`) and `recordMessageStatus` (`statuses.ts`) | At commit |
| Contact address lock | Creating and deleting a Contact at one address, and changing a Contact's addresses. A job that started before a deletion either commits first, and is deleted, or reads the deletion barrier and files nothing that predates it. | `lockAddresses` (`modules/conversations/contact-addresses.ts`), called by `lockAddressHolders` (admission and `recordNumberChange`) and `deleteContact` | At commit |

### Row locks written as `for(...)`

| Site | Lock | Protects |
| --- | --- | --- |
| `lockActiveTenant`, `contact-deletion.ts` (from admission and `recordNumberChange`) | Tenant row `for share` | Admission against cancellation and Tenant deletion: a job that already resolved a Channel either finishes before cancellation commits, or sees `canceled_at` and files nothing. |
| `closeConversations`, `modules/conversations/contact-identity.ts` (from admission, when a Contact is left with no address) | Conversation rows `for update`, ascending id: that Contact's and the one's that took its BSUID | Admission writes the second right after. A bulk return to the Bot takes both in the same order. |
| `lockConversation` (from `handOff` and `takeOver`, `handoff.ts`) | Conversation row `for update` | Whether the Contact can still be reached: `closeConversations` holds this row when that changes, and an `UPDATE` that waited for it would still read the Contact as it was. Every caller takes this row next anyway. |
| `acceptInvitation`, `modules/tenancy/onboarding.ts` | Tenant row `for share` | Joining a Tenant against its cancellation or deletion. |
| `claim` (cancel, reactivate, disconnect), `modules/tenancy/lifecycle.ts` | Tenant row `for update` | Claiming the Tenant lifecycle lease and recording cancellation, against every `for share` holder. |
| `reactivate`, `lifecycle.ts` | Tenant row `for update` | Clearing `canceled_at` only while the lease token is still this operation's and the recovery window is open. |
| `claimSubscription`, `modules/channels/repository.ts` | Tenant row `for update` | Claiming the Tenant lifecycle lease for a Member's subscription. |
| `finishSubscription`, `channels/repository.ts` | Tenant row `for update` | Releasing that lease, or keeping it to unsubscribe, with no cancellation slipping in between the check and the release. |
| `finishCanceledSubscription`, `channels/repository.ts` | Tenant row `for update` | Recording the compensating unsubscribe and releasing the lease. |
| `pruneCanceledTenants`, `modules/tenancy/retention.ts` | Tenant row `for update` | Rechecking that the Tenant is still past recovery, holds no live lease, and has no Subscription that isn't cancelled nor open Subscription attempt, before deleting it. |
| `pruneCanceledTenants`, `retention.ts` | User rows `for update`, ascending id | Deciding which of the Tenant's Users are no longer needed by any Tenant or role. |
| `inviteMember`, `modules/tenancy/members.ts` | Tenant row `for update` | The seat count: two invitations at once cannot both take the last seat. |
| `resendOwnerInvitation`, `modules/tenancy/onboarding.ts` | Tenant row `for update` | Replacing the owner's invitation against its acceptance, cancellation, deletion and another resend: an acceptance either commits first, and the resend sees the owner, or finds its invitation canceled. |
| `removeMember`, `members.ts` | User row `for update` | Deleting a User with no other membership: an acceptance elsewhere must wait for it, so the check cannot miss that acceptance. |
| `saveWithinCap`, `modules/knowledge-base/editor.ts` (from `addEntry`, `editEntry` and `importFile`) | Tenant row `for update` | The Knowledge base size cap: two saves at once cannot both fit under it. A file import reads the file's text before the transaction, so no lock is held while parsing. |
| `lockConversation`, `modules/conversations/conversation-lock.ts` (from `recordSentWamid` and `recordMessageEcho`, `echoes.ts`) | Conversation row `for update` | Filing an echo against the outcome of the Bot reply that may be its source. |
| `lockConversation` (from `recordMessageStatus`, `statuses.ts`, for a Bot reply's `failed` status only) | Conversation row `for update` | The order: failing the reply writes its Message row and then hands off, so the Conversation row is taken before either. |
| `failPending`, `modules/conversations/bot-reservation.ts` | Conversation row `for update` | Failing a pending Bot reply against a reservation and the sweep's cleanup. |
| `reserve`, `bot-reservation.ts` | Message rows `for update` (the snapshot's unanswered Contact messages) | That the snapshot is still unanswered when the Bot reply is reserved: a Member's resume cannot settle it at the same moment. |
| `resume`, `modules/conversations/handoff.ts` | Conversation rows `for update`, ascending id | Returning one or many Conversations to the Bot. The order keeps bulk returns from deadlocking with each other. |
| `reserve` (allowance), `modules/bot/allowance.ts` | Reply usage row `for update` | The monthly reply allowance: the counter and the pending reservations are read together, so concurrent turns cannot overshoot. |
| `withTenant`, `modules/billing/attempts.ts` (from `store`, `renounce`, `disown` and `attemptOf`) | Tenant row `for update` | Which `preapproval` is the Tenant's Subscription and which are unwanted, against another decision about the same Tenant and against its deletion. |
| `recordCharge`, `modules/billing/subscriptions.ts` | Tenant row `for update` | Ending the Grace period and the suspension together, against the sweep Suspending the Tenant in between. |
| `sweep`, `modules/billing/billing.ts` | Tenant rows `for update`, ascending id | Whether each Tenant still doesn't pay when it is Suspended: a charge being recorded commits first and is seen. |

### Leases

| Lease | Columns | Protects | Taken | Released | Lasts |
| --- | --- | --- | --- | --- | --- |
| Bot lease | `conversation.bot_lease_token`, `bot_lease_until` | One Bot turn per Conversation, across the Model call and the send to Meta. Every write of the turn is fenced by the token: `reserve`, `consume`, `markSkipped` (`bot_skipped_at`, the inbox's "Bot digitando…" cutoff), and `handOff` with `leaseToken`. The ownership transitions it fences are listed under [The Bot lease](handoff.md#the-bot-lease). | `claim` in `bot-lease.ts` (one conditional `UPDATE`), renewed by `reserve` | `release` in `runBotTurn`'s `finally`; after a crash, `clearExpired` in `recoverStaleBotTurns` | `botLeaseMs`, 120 s, renewed at reservation |
| Tenant lifecycle lease | `organization.lifecycle_token`, `lifecycle_lease_until` | One Meta subscribe or unsubscribe per Tenant at a time: cancellation, disconnection, reactivation and a Member's subscription. Retention skips a Tenant that holds one. | `claim` in `lifecycle.ts` and `claimSubscription`, both under the Tenant row lock | `release` in `lifecycle.ts`'s `finally`; `finishSubscription` or `finishCanceledSubscription` | `tenantOperationLeaseMs`, 120 s |
| Reply warning lease | `bot_reply_usage.warning_claim_token`, `warning_lease_until` | Sending the 80% allowance email once per Tenant and month, across the call to the mailer. | `deliverWarning` in `allowance.ts` (one conditional `UPDATE`) | Same function, after the send succeeds or fails. An expired claim is retried by `retryWarnings`. | 60 s |
| Billing warning lease | `billing_warning.lease_until` | Sending one billing warning email to one owner once, across the call to the mailer. It has no token: the only write after the send marks it sent, which is true whoever holds the lease. | `deliver` in `modules/billing/warnings.ts` (one upsert) | Never early. A sent row is never claimed again; an unsent one is retried by the sweep once the lease expires. | 60 s |

If a cancellation finds a Member's subscription holding the lifecycle lease, it
records `canceled_at` at once and leaves the lease alone. The subscription's
`finishSubscription` then sees the cancellation and unsubscribes before it
releases the lease.

`channel.app_contacts_sync` and `history_sync` move from `pending` to
`requested` in `claimSync`. That is a one-time state change with no expiry,
not a lease.

## How long locks are held

Every lock above lasts only as long as its transaction, and every transaction
that takes one does database work only. No lock is held across a call to the
Model, the Meta Graph API, the mailer, QStash or the inbox notifier:

- A Bot turn snapshots, calls the Model, reserves, sends and acknowledges in
  separate transactions. Only the Bot lease spans the calls.
- Tenant lifecycle operations commit their claim, call Meta, then lock the
  Tenant row again to finish. Only the lifecycle lease spans the call.
- Invitations and the reply warning send their email after the transaction
  commits.
- Every caller notifies the inbox after its transaction commits.
- `beforeReserve` (allowance and daily Contact cap) and `onAcknowledged`
  (reply usage) run inside the transaction, but only read and write the
  database.

A lease may span external calls. The expiry bounds it, and an expired holder's
token no longer matches, so its later writes change nothing. The billing
warning lease is the one without a token (see its row above).

The application's database role bounds the rest ([Database roles](../README.md#database-roles)):
a statement that waits more than 5s for a lock fails (`lock_timeout`), and a
transaction left idle for 15s is ended (`idle_in_transaction_session_timeout`).
A job whose statement fails returns HTTP 500 and QStash retries it; a daily
task that fails alerts and runs again the next day.

## Every path that takes more than one lock

Ranks are those of the [ordering rule](#the-ordering-rule).

| Path | Order taken |
| --- | --- |
| Inbound message, edit or revoke, imported history, app contact (`withContactAdmission`, `withConversationAdmission`) | Tenant row (2, share) → Contact addresses, sorted (3) → Contact rows, the one that loses the BSUID and the event's own (4) → `closeConversations`, only if the first is left with no address (4) → Conversation row, upsert (4) → `resumeOnContactMessage`/`handOff` on that same Conversation (4) → Message rows (4) → Alert rows of that Conversation (4), a new inbound message only |
| Echo (`recordMessageEcho`) | wamid (1) → admission in a savepoint: Tenant row (2, share) → Contact addresses, sorted (3) → Contact rows and `closeConversations`, as above (4) → Conversation row, upsert and `for update` (4) → message insert and early status. An error inside rolls back the whole transaction, so no lock outlives a failure. |
| A delivery status's BSUID (`recordContactBsuid`), a transaction of its own that commits before the status's, only when it is not the one stored | Tenant row (2, share) → Contact addresses, sorted (3) → Contact rows and `closeConversations`, as above (4) |
| Changed number (`recordNumberChange`) | Tenant row (2, share) → Contact addresses, sorted (3) → Contact row (4) |
| Delivery status (`recordMessageStatus`) | wamid (1) → Message row, or the early status row (4) |
| A Bot reply's `failed` status (`recordMessageStatus`) | wamid (1) → Conversation row `for update` (4) → Message row (4) → Handoff on that same Conversation → its Alert rows (4) |
| Bot or dashboard reply acknowledged (`recordSentWamid`) | wamid (1) → Conversation row `for update` (4) → Message rows (4) → Handoff on that same Conversation → its Alert rows (4), a reply already reported as failed only → reply usage upsert (5), Bot replies only |
| Bot reply reservation (`reserve`) | Conversation row, fencing `UPDATE` (4) → Message rows `for update` (4) → Handoff on that same Conversation → its Alert rows (4) → reply usage row `for update` (5) → message insert |
| Pending Bot reply failed (`failPending`) | Conversation row `for update` (4) → Message rows (4) → Handoff on that same Conversation → its Alert rows (4) |
| Return to the Bot (`resume`) | Conversation rows `for update`, ascending id (4) → Message rows (4) → those same Conversations → return event rows of those that were with the team (4) |
| Dashboard reply stored (`insertPendingReply`) | New message row → Conversation row (4). The new row is invisible to others, so the Conversation row is the only lock that can wait. |
| Contact deletion (`deleteContact`) | Contact addresses, sorted (3) → message changes → Contact row → cascade to former addresses and Conversation → Message, Handoff events, return events, Alerts (4) → inbox events. Message changes are only ever written under this Contact's address lock, and inbox events only by single statements outside any transaction, so nothing that holds one of those rows waits for another lock. |
| Cancel, disconnect, reactivate (`claim`) | Tenant row `for update` (2) → Channel rows (4) |
| Member subscription (`claimSubscription`, `finishSubscription`, `finishCanceledSubscription`) | Tenant row `for update` (2) → Channel rows (4) |
| Invitation (`inviteMember`) | Tenant row `for update` (2) → Invitation rows (4) |
| Owner invitation resent (`resendOwnerInvitation`) | Tenant row `for update` (2) → Invitation rows → the administrator's User row, `for key share` through the new Invitation's foreign key (4) |
| Invitation accepted (`acceptInvitation`) | Tenant row `for share` (2) → Invitation row → new User → new Member (4) |
| Knowledge entry saved or imported from a file (`saveWithinCap`) | Tenant row `for update` (2) → Knowledge entry (4) |
| Subscription stored (`store`: subscribing, or adopting from a notification, the sweep or a retry) | Tenant row `for update` (2) → Subscription row, upsert (4) → the replaced Subscription's attempt row (4) → that same Tenant row |
| A `preapproval` given up (`renounce`), or one with no attempt recorded (`attemptOf`) | Tenant row `for update` (2) → its Subscription attempt row (4) |
| Suspending (`sweep`, the `enforce-billing` task) | Tenant rows `for update`, ascending id (2) → those same Tenant rows |
| A successful charge (`recordCharge`: a notification, reconciliation, settling an attempt, changing the card or cancelling) | Tenant row `for update` (2) → Subscription row (4) → that same Tenant row |
| A Subscription being cancelled (`disown`) | Tenant row `for update` (2) → Subscription row (4) |

### Exceptions

**`removeMember` locks the Member row before the User row.** Its `DELETE` of the
Member comes first, then `for update` on the User. That reverses the
User → Member order, and the delete also sets `author_member_id` to null on
that Member's messages and Knowledge entries. The only other transaction that
locks a User and then deletes Member rows is Tenant deletion. It deletes only
the Member rows of a canceled Tenant, which no `TenantScope` resolves to, so
`removeMember` can never hold one of them. Tenant deletion deletes a User only
when no Member row of theirs is visible, so it never cascades into the Member
row that `removeMember` holds. No path that holds a Message or Knowledge entry
row waits for a User or Member row.

`removeMember` then deletes the Member's Alert rows, after the Member and User
rows. A raise holding one of those Alert rows holds its Conversation row and
never waits for a User or Member row (it reads the Members without a lock), so
`removeMember` only waits for it to commit.

**Tenant deletion (`pruneCanceledTenants`) takes everything in cascade order.**
It locks the Tenant row `for update`, then its Users, then deletes the Tenant.
Postgres then cascades through every Tenant-owned table in its own order,
including Conversations, Messages and the reply usage row, which breaks rank
4 → 5. That is safe for these reasons:

- The Tenant was canceled more than `tenantRecoveryDays` ago and holds no live
  lifecycle lease. Both are rechecked under the lock.
- A canceled Tenant resolves no `ChannelRoute` and no `TenantScope`, so no
  inbound event, Bot turn, acknowledgment, status or dashboard action can start
  for it.
- Admission and invitation acceptance hold the Tenant row `for share` and wait
  behind the deletion, then find the Tenant gone.

If a path that writes to a canceled Tenant without a route or scope is ever
added, it must lock the Tenant row `for share` first, as admission does.
Adopting a `preapproval` is such a path: a notification or the sweep may store a
Subscription for a canceled Tenant, and `withTenant` locks its row `for update`.
Cancelling a canceled Tenant's Subscription calls `disown`, which locks it too.
Recording a successful charge (`recordCharge`) does too, and changes nothing
once the Tenant is gone.
Billing's other writes for a canceled Tenant are single statements that each
lock one row and hold nothing while they wait, so they need none. Deletion also
leaves a Tenant with an open Subscription attempt or a Subscription that isn't
cancelled for a later day. It reads both after locking the Tenant row, in
statements of their own, so it sees what was committed while it waited.

## Adding a lock

1. Find its rank in [the ordering rule](#the-ordering-rule). If it fits none,
   choose a place and give the reason here.
2. Check every path in [the table of paths](#every-path-that-takes-more-than-one-lock)
   that will take it together with another lock, counting
   [implicit row locks](#implicit-row-locks).
3. Never hold it across an external call. Use a lease when work must span
   one.
4. Add it to this page in the same change.
