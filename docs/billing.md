# Billing

Issues: [#253](https://github.com/danielluis07/clickstudio-bots/issues/253) (parent),
[#255](https://github.com/danielluis07/clickstudio-bots/issues/255) (switch, Trial and Suspended),
[#256](https://github.com/danielluis07/clickstudio-bots/issues/256) (extending a Trial),
[#257](https://github.com/danielluis07/clickstudio-bots/issues/257) (subscribing),
[#258](https://github.com/danielluis07/clickstudio-bots/issues/258) (failed charges, Grace period, reconciliation),
[#259](https://github.com/danielluis07/clickstudio-bots/issues/259) (changing the card),
[#260](https://github.com/danielluis07/clickstudio-bots/issues/260) (cancelling),
[#262](https://github.com/danielluis07/clickstudio-bots/issues/262) (warnings),
[#292](https://github.com/danielluis07/clickstudio-bots/issues/292) (Subscription attempts),
[#293](https://github.com/danielluis07/clickstudio-bots/issues/293) (refused cards and failed calls),
[#297](https://github.com/danielluis07/clickstudio-bots/issues/297) (the sweep's time for Mercado Pago),
[#298](https://github.com/danielluis07/clickstudio-bots/issues/298) (refunds and chargebacks).
Decision: [ADR 0012](adr/0012-mercado-pago-subscriptions-with-card-payment-brick.md).
Terms: `GLOSSARY.md` → Billing.

Code: `modules/billing/` (the domain, and the `SubscriptionGateway` port in
`gateway.ts`), `platform/mercado-pago.ts` (the Mercado Pago adapter and the
webhook signature check), `server/mercado-pago-webhook.ts` (the webhook route)
and `server/billing-subscription.ts` (the subscribe, change-card and cancel
actions).

## The switch

`BILLING_ENABLED` (`platform/env.ts`) is set per environment. It is off by
default and stays off in production until launch. Dev and preview run with it on.

With the switch **off**:

- New Tenants get no Trial end, and no Trial counts down.
- The sweep Suspends nobody, and it lifts any suspension left from when the
  switch was on. The banner goes at once, but the Bot of a Tenant Suspended
  before the switch went off replies again only after that sweep run, up to
  30 minutes later.
- Members see no billing banner. The billing page (`/painel/assinatura`) is
  not found, except for a platform administrator who owns a Tenant, so the
  flow can be tried before launch. With no Trial counting down, such a
  Subscription is charged at once.
- Mercado Pago's webhooks are still processed.
- Owners get no warning emails.
- `bun run billing:launch` refuses to run.
- `/admin` shows no Trials, and extending one is refused.

## The Trial

Each Tenant has a Trial end (`organization.trial_ends_at`):

- A Tenant created while billing is on gets its creation time + 30 days.
- A Tenant created while billing is off gets none until launch.

## Extending a Trial

The platform administrator extends one Tenant's Trial from `/admin`, under
"Períodos de teste" (`extendTrial` in `modules/billing/billing.ts`). They pick
the Trial's last day, and the Trial ends at the following midnight in
Brasília. The new end must be in the future. A Tenant with an active
Subscription has no Trial to extend and is refused.

Extending also lifts the Tenant's suspension at once, so its Bot replies
again with no sweep needed. A Tenant Suspended after its Grace period still
has its `authorized` Subscription, so extending is refused for it and only a
successful charge lifts that suspension. Once Mercado Pago has cancelled or
paused that Subscription, extending is no longer refused, as for any Tenant
without an active Subscription.

Each extension is recorded in the activity log as `trial.extended`, with the
administrator as actor ([Member activity](member-activity.md)).

## Launching

Once the switch is on in an environment, run the launch action with that
environment's `DATABASE_URL` and `BILLING_ENABLED=true`:

```sh
bun run billing:launch admin@example.com
```

It checks that the email belongs to a platform administrator. Then it gives
every Tenant without a Trial end now + 30 days. Tenants that already have
one, including those created after the switch went on, keep theirs. Running
it again changes nothing.

## Suspended

The sweep's `enforce-billing` task ([the sweep](inbox-operations.md#the-sweep))
marks a Tenant Suspended (`organization.suspended_at`) once its Trial has ended
and it doesn't pay for the Plan (`paysForPlan` in
`modules/billing/subscriptions.ts`). A Tenant pays for the Plan while it has
a Subscription whose Mercado Pago status is `authorized` and no overdue
charge, or a [Grace period](#grace-period) still running, unless
[a chargeback or a refund](#refunds-and-chargebacks) ended it. So a Tenant is
Suspended when its Trial ends without a Subscription, when its Grace period
ends unpaid, and when Mercado Pago cancels or pauses its Subscription (at the
end of the Grace period if one is running). Canceled Tenants are left alone.

While a Tenant is Suspended:

- Its Bot doesn't reply. Suspension is part of `botEligible`
  (`modules/conversations/bot-eligibility.ts`), so the reply gate, the
  reservation and the sweep's Bot recovery all agree. Conversations stay with
  the Bot and are answered once the suspension is lifted.
- Contact messages are still received and stored, and Members still open
  Conversations and send replies: `activeTenant` (`modules/channels`) ignores
  suspension.
- Every Member sees a banner above the dashboard that says why. Only the
  owner's banner links to the billing page; other Members are asked to speak
  to the owner.

`billing.status` and `billing.checkout` return the cause (`suspensionCause`,
read by `modules/billing/suspension.ts`), or null while the Tenant isn't
Suspended or billing is off. The banner and the billing page use it:

| Cause | When | The owner is asked to |
| --- | --- | --- |
| `charge_reversed` | A Subscription that [a chargeback or a refund](#refunds-and-chargebacks) ended, whatever its status | subscribe again, once it is `cancelled` |
| `trial_ended` | No Subscription | subscribe |
| `charge_unpaid` | A Subscription that isn't `cancelled`, with a Grace period (even one that ended), `paused`, or whose latest Charge was refused | change the card |
| `awaiting_charge` | Any other Subscription that isn't `cancelled`: just made, not confirmed yet, or with a retry under way | wait |
| `subscription_cancelled` | A `cancelled` Subscription | subscribe again |

A refusal while Suspended starts no Grace period, which is why the latest
Charge counts. Only Charges of the Subscription itself do
(`subscription_charge.subscription_mercado_pago_id`), not those of one it
replaced or of a duplicate.

Suspended is separate from a canceled Tenant (`canceled_at`) and from a Bot
the owner paused (`channel.bot_paused`).

## Subscribing

The Plan is R$ 99,90 a month (`planAmountCents` in
`modules/billing/subscriptions.ts`), credit card only, in one installment.
The owner opens "Assinatura" in the sidebar (`/painel/assinatura`), shown only
to whoever may subscribe. Admins and members get a 404 for the page and
`forbidden` from the action.

The page shows the Plan, the Trial end or the Subscription's status and next
charge, the payer email (pre-filled with the owner's login email, editable)
and Mercado Pago's **Card Payment Brick**. The Brick loads from
`https://sdk.mercadopago.com/js/v2` (`useCardPaymentBrick`), runs in Mercado
Pago's iframe and turns the card into a token there. Only that token and the
payer email reach `subscribeAction`; card data never reaches our server.

`billing.subscribe` records a [Subscription attempt](#subscription-attempts),
then creates a `preapproval` with the card token, the Plan's amount in BRL, a
monthly frequency, `external_reference` set to the attempt's reference and
`status: "authorized"`:

- **During the Trial**, `start_date` is **one day after** the Trial end.
  Mercado Pago charges on the `start_date`'s calendar day (in its `-04:00`
  zone) at the time of day the Subscription was created, and charges at once
  when that day is today (see [The `start_date`
  cutoff](#the-start_date-cutoff)). A `start_date` equal to the Trial end
  could be charged up to a day before it, or at once on its last day. One day
  later, the first charge always lands after the Trial end, within two days
  of it. The owner gets those hours for free.
  The owner's confirmation takes the date from Mercado Pago's answer, not
  from the `start_date` sent. If the answer carries a charge
  (`summarized.last_charged_date`), or a `next_payment_date` a day or more
  after the `start_date`, the owner is told the card is charged now.
- **While Suspended** (or with billing off, or a Trial that ended before the
  sweep ran), there is no `start_date`, so the card is charged at once. The
  suspension ends when that charge's approval arrives (see below), not when
  the Subscription is created.

The Subscription is stored in `subscription`: one row per Tenant, holding the
`preapproval` id, Mercado Pago's status, the payer email, the amount and the
next charge date. A Tenant whose Subscription isn't `cancelled` can't
subscribe again; a cancelled one is replaced. If two subscribes race, one row
wins and the other `preapproval` is cancelled at Mercado Pago. A `preapproval`
that Mercado Pago doesn't authorize at once is cancelled and reported to the
owner as a refused card. If either cancel fails, the owner gets the same
answer, `billing_subscribe_failed` is reported and the sweep cancels it.

## Refused card or failed call

How an answer to creating a Subscription or changing its card is read:

| Answer | Meaning | Owner is told | Recorded |
| --- | --- | --- | --- |
| 401, 403 (revoked or wrong token), 404, 408, 409, 429, 5xx, a timeout, an unreadable answer | The call failed | Mercado Pago is unreachable | `billing_subscribe_failed` or `billing_change_card_failed`, in Sentry |
| Any other 4xx | The card was refused | The card was refused | `billing_card_refused`, only in the log |

`billing_card_refused` carries the Tenant's id, the operation, the HTTP status
(`providerStatus`) and Mercado Pago's error code (`mercadoPagoCode`: the first
well-formed of `cause[].code`, `code` and `error`). A malformed code is dropped.
It never carries the message, the body, the token or the email.

## Subscription attempts

A `preapproval` can exist at Mercado Pago without us knowing: the create times
out, its answer can't be read, or our database fails after it. It would charge
the card every month unseen. So every subscribe is one `subscription_attempt`
row (`modules/billing/attempts.ts`), written **before** Mercado Pago is called.
It keeps what is needed to find and adopt whatever it creates: the payer email,
the card's last 4 digits and its own `reference`.

- **`reference`** is sent as `external_reference`: the Tenant's id, `_`, and 24
  random hex digits. The whole is at most 64 letters, digits, `-` and `_`.
- The attempt's id is sent as **`X-Idempotency-Key`**. Nothing relies on it:
  Mercado Pago doesn't document it for `preapproval`.

An attempt is **open** (`outcome` is null) until what came of it is settled:
`subscribed`, `cancelled` (a `preapproval` that never became the Subscription)
or `nothing` (refused, or never found). A [refused card](#refused-card-or-failed-call)
closes it; a failed call leaves it open.

**Adopted or cancelled.** Three paths find what an open attempt created, and
all settle it the same way (`settle`):

1. **A notification** about a `preapproval` we don't know, or about a charge
   or a payment of one, whose `external_reference` is an attempt's or names one
   of our Tenants. An attempt already closed is opened again first, so the
   sweep tries again what fails. A payment that names one of our Tenants and
   whose `preapproval` can't be found answers 500, unless its Charge is already
   stored or it is of a former Subscription: it is reported as
   `billing_notification_failed` and Mercado Pago sends it again. A card check
   that names only its reference looks for nothing.
2. **The sweep's** `settle-subscription-attempts` task, with billing on or off,
   before billing is enforced. It looks for every open attempt older than 60
   seconds (a newer one's own answer may still come), up to 20 a run, the ones
   looked for longest ago first, within [the sweep's time for Mercado
   Pago](#the-sweeps-time-for-mercado-pago). The first failed call ends the run and is
   reported as `sweep_task_failed`. An attempt is given up on once a search
   three days after it (or after the last sign that it created something,
   `search_until`) finds nothing, fails or takes longer than a whole run's
   [time](#the-sweeps-time-for-mercado-pago), or still can't find the one it is
   known to have made. Until then, any of these but finding nothing or running out of time fails the run. That is reported as `billing_attempt_unsettled`.
3. **The owner's retry**, before anything new is created. If the first try did
   create the Subscription, that one is kept, with the card of the first try,
   and the owner is told so. If Mercado Pago can't be reached, nothing is
   created.

An `authorized` one becomes the Tenant's Subscription unless the Tenant has an
active one. Otherwise it is cancelled. Before cancelling, the stored
Subscription is re-read, in case Mercado Pago cancelled or paused it without us
hearing. A stored one that is paused is cancelled first, so it can't be resumed
and charge too. An unknown one that isn't `authorized` is cancelled.

Every `preapproval` of ours has its own attempt. One found without any (it
names only its Tenant, or an attempt that already made another) gets a row with
the `preapproval`'s id as its `reference`, unless it is already cancelled and
names only its Tenant. Which `preapproval` is the Tenant's
is only decided holding the Tenant's row ([Locks](locking.md)), and an unknown
one is read again first, so a notification read before it was cancelled and
replaced does nothing.

**Unwanted.** What an attempt created is cancelled, never adopted, in two cases:

- **It was given up** (`unwanted_at`), by its subscribe or by whoever settled
  it: the Tenant had an active one, or Mercado Pago didn't authorize it. It is
  decided together with what is stored, so one given up is either already the
  Subscription, and then it is kept, or never will be. If what stood in its way
  went away meanwhile, it isn't given up, and it is decided again.
- **The owner, or a canceled Tenant, asked to cancel after it was made**
  (`subscription.disowned_at`). Otherwise a leftover found after the owner
  cancelled would subscribe them again. This compares instants, so it also holds
  for one that had no attempt (by Mercado Pago's `date_created`). One adopted
  while the cancel was being made is the one cancelled.

An unwanted one that Mercado Pago won't cancel is left to the sweep and doesn't
keep the owner from subscribing again.

**A canceled Tenant** isn't deleted while it has an open attempt or a
Subscription that isn't cancelled ([Daily hard
deletion](tenant-lifecycle.md#daily-hard-deletion)).

**After adopting**, all its charges are applied to the Subscription and the
payment history. Warning emails are left to the sweep. A
Tenant Suspended since the attempt, because we didn't know it had subscribed,
is no longer Suspended. One Suspended before it waits for its charge, as in any
subscribe. An adopted Subscription shows the last 4 digits stored with the
attempt.

**Reports.** Each is one Sentry issue per Tenant:

| Kind | Meaning |
| --- | --- |
| `billing_preapproval_adopted` | One we had no record of became the Subscription. While its subscribe may still be running (60 seconds) it is only logged, since a notification can arrive before the answer. The attempt stays open, so if that subscribe never finishes the sweep reports it. |
| `billing_preapproval_cancelled` | One was cancelled rather than adopted. |
| `billing_duplicate_charged` | One cancelled rather than adopted had an approved Charge. Each of its Charges is checked when it is cancelled. **A person must refund it** in Mercado Pago's panel; nothing is refunded automatically. The Charges are in the owner's payment history. |
| `billing_attempt_unsettled` | An attempt was given up on after three days without knowing what it created. **A person must look** for it in Mercado Pago's panel. A later notification still settles it. |

**Not ours.** A `preapproval` whose reference is neither an attempt's nor names
one of our Tenants belongs to another application on the account and is left
alone. Two environments that share an account must therefore not share Tenant
ids (a database copied from the other): each would adopt or cancel the other's.

Subscribing again before Mercado Pago's search finds the first `preapproval`
creates a second one. It isn't prevented, and it doesn't last: the first
notification or sweep to see the older one cancels it.

## Changing the card

Once the Tenant has a Subscription that isn't `cancelled` (a paused one
included), the billing page shows the card that pays it under "Cartão",
masked: the brand Mercado Pago names (`payment_method_id` on the
preapproval) and the last 4 digits, as in "Visa •••• 3311". Mercado Pago
returns no digits of the card, so the last 4 come from the Card Payment
Brick's `AdditionalData.lastFourDigits`, sent with the token. They are kept
only for display (`subscription.card_last_four`), and anything but 4 digits
is dropped. Both are also stored when subscribing.

"Alterar cartão" opens the Brick again. Only the owner sees it, as for
subscribing. `billing.changeCard` sends `PUT /preapproval/{id}` with the new
`card_token_id` ("Alterar cartão do meio de pagamento primário" in Mercado
Pago's subscription management docs). The Subscription keeps its row, its
`preapproval` id, its amount and its next charge date. A paused Subscription
is also sent `status: "authorized"`, so the new card resumes it. After a
[refused card or a failed call](#refused-card-or-failed-call) the stored card
stays.

**During a Grace period** this is how the owner fixes a failed charge. The
billing page asks for a new card, before and after the Tenant is Suspended.
Mercado Pago's docs don't say whether changing the card charges the overdue
amount at once or waits for the next retry, so nothing is charged by us: the
next retry charges the new card, and that charge ends the Grace period and
any suspension like any successful charge (see below). The owner is told the
overdue charge (or the one refused while Suspended) will be made on the new card at Mercado Pago's next try.

## Cancelling

**The owner cancels** from "Cancelar assinatura" on the billing page, shown
only to the owner and only for a Subscription that isn't `cancelled`, after a
confirmation (`billing.cancelSubscription`). The `preapproval` is cancelled at
once (`PUT /preapproval/{id}` with `status: "cancelled"`), so Mercado Pago
never charges it again. There are no refunds for part of a month: the Tenant
keeps its Bot until the end of the month already paid for, and the next sweep
run after that Suspends it.

That date is stored in `subscription.paid_until`. Before cancelling,
`GET /preapproval/{id}` is read and applied, so a charge whose webhook was
lost still counts, and its `next_payment_date` becomes `paid_until`: the
first charge's date for a Subscription not charged yet (up to two days after
the Trial end or the previous paid month, see above), otherwise the end of
the month the last charge paid for. A `cancelled` Subscription with `paid_until`
in the future still pays for the Plan (`paysForPlan`). With a charge overdue
nothing is paid for: `paid_until` stays null and the Bot stops when the
[Grace period](#grace-period) ends. A Subscription Mercado Pago cancelled by
itself, or one cancelled while the Tenant is Suspended, gets no `paid_until`
either. `paid_until` is written before Mercado Pago is called and kept if the
call fails: it only counts once the status is `cancelled`, so a cancellation
Mercado Pago made but answered too late still keeps the paid month.

After cancelling, the billing page shows "Bot ativo até" with the date the
Bot stops, and the card form again. **Subscribing again before that date**
sets `start_date` to one day after `paid_until` (or the Trial end, whichever
is later), so the new Subscription's first charge lands within two days after
the paid month ends, and nothing is charged twice. With a charge overdue,
subscribing again charges at once, as while Suspended.

Accepted: an owner who cancels before the first charge keeps the Bot until
that charge's date, up to two days past the Trial end or the paid month. Each
cancel and new subscribe before a first charge moves that date about a day
further. Each round needs a new card through the Brick, and stopping it would
need the original end kept in its own column, so it is accepted
([#340](https://github.com/danielluis07/clickstudio-bots/issues/340)).

If Mercado Pago can't be reached, nothing changes, `billing_cancel_failed` is
reported, and the owner is asked to try again.

**A canceled Tenant** (`organization.canceled_at`, `bun run tenant:cancel`)
has its Subscription cancelled immediately (`cancelForCanceledTenants`), with
billing on or off: the cancel command does it right after canceling the
Tenant, and exits with code 2 if Mercado Pago fails. The sweep's
`cancel-canceled-tenant-subscriptions` task then retries every 30 minutes
until it succeeds, so a failure is never dropped. `paid_until` is kept as for
an owner's cancellation, so a Tenant reactivated within its recovery window
keeps its Bot for the month it paid for, and then must subscribe again.

Without `MERCADO_PAGO_ACCESS_TOKEN` nothing can be cancelled. If a canceled
Tenant has a Subscription that isn't `cancelled`, every sweep then reports
`billing_cancel_unconfigured` (one Sentry issue for all Tenants, since the cause
is the same), and the cancel command says so and exits with code 2.

### When a canceled Tenant cannot be deleted

A canceled Tenant is [deleted after 30 days](tenant-lifecycle.md#daily-hard-deletion),
and its `subscription` row with it. While that Subscription isn't `cancelled`
(`authorized`, `paused`, `pending`), or an attempt is open, the Tenant is kept:
deleting it would leave a card being charged with nothing here naming the
`preapproval`. The daily task reports `billing_tenant_deletion_blocked`, one
Sentry issue per Tenant, until the cause is fixed. The Privacy Policy's 30 days
have passed, so **a person must fix it**. Later days add events to the same
issue: an alert rule that only tells of new and regressed issues tells of it once,
so leave it unresolved and look again until the Tenant is gone.

1. Check that production has the access token, and set it if it doesn't. A
   missing one is reported as `billing_cancel_unconfigured` when there is a
   Subscription to cancel, but not when there is only an open attempt.
2. If `sweep_task_failed` names `cancel-canceled-tenant-subscriptions` or
   `settle-subscription-attempts`, its Mercado Pago status says why. A
   `preapproval` Mercado Pago refuses to cancel can be cancelled in its panel,
   and the next sweep stores that.
3. The next daily run after the Subscription is `cancelled` and its attempts
   are settled deletes the Tenant.

## Mercado Pago notifications

`POST /api/webhooks/mercado-pago` receives the `subscription_preapproval`,
`subscription_authorized_payment`, `payment` and `topic_chargebacks_wh` topics:

1. **Signature.** `x-signature` is `ts=<seconds>,v1=<hex>`: the HMAC-SHA256,
   keyed with `MERCADO_PAGO_WEBHOOK_SECRET`, of
   `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`, with any pair whose value
   is missing left out. This follows the official Node SDK's
   `WebhookSignatureValidator`. The id is `data.id` from the query string,
   else from the body, else the `?id=` of legacy "Pagamentos (legacy)"
   notifications. It is accepted as received or in lowercase (the docs ask
   for lowercase alphanumeric ids, while the SDK signs them as received). A bad
   signature gets 401. There is no timestamp tolerance: retries aren't
   documented to be re-signed, and a replay changes nothing.
2. **Fetch, never trust the body.** The topic decides what is fetched:
   `GET /preapproval/{id}`, `GET /authorized_payments/{id}` and then its
   payment, `GET /v1/payments/{id}`, or `GET /v1/chargebacks/{id}` and then
   each payment it disputes. A `preapproval` we don't know is
   [adopted or cancelled](#subscription-attempts) if it is ours, and ignored
   if it isn't, as are other topics.
3. **Apply idempotently.** A preapproval's state is stored unless a newer
   one (Mercado Pago's `last_modified`) already is. So a repeated or
   out-of-order notification changes nothing more, and no dedupe table is
   needed.
4. **An approved charge ends a suspension.** A charge of one of our
   Subscriptions, for at least the Subscription's amount and made after the
   Tenant was Suspended, clears `suspended_at`, and the Bot replies again.
   Mercado Pago's card check (R$ 0,00) doesn't count, and neither does a
   replayed payment from before the suspension. Three signals carry a charge,
   so a missing topic or field doesn't leave a paying Tenant Suspended:
   - an `approved` payment, found through its authorized payment. That can
     be read only about a minute after the charge, so its first
     notifications fail and are sent again
     ([#339](https://github.com/danielluis07/clickstudio-bots/issues/339),
     see below);
   - an `approved` payment linked to the Subscription
     (`point_of_interaction.transaction_data.subscription_id` or
     `metadata.preapproval_id`), or else through its `external_reference`
     to the attempt that made the Subscription. A renewal's payment carries
     `metadata.preapproval_id`; the first charge's carries neither, and is
     matched by `external_reference`, which Mercado Pago copies from the
     `preapproval` to its payments;
   - the preapproval's own `summarized.last_charged_date` and
     `last_charged_amount`, read on every `subscription_preapproval`
     notification.

5. **A refused charge starts the Grace period** (below). It arrives as a
   `rejected` payment, through either payment signal above.

Anything but 200 makes Mercado Pago retry (every 15 minutes, then less
often), so a failed fetch answers 500 and is reported as
`billing_notification_failed`. Unconfigured, the route answers 503.

One failure is expected and only logged: a `subscription_authorized_payment`
whose `GET /authorized_payments/{id}` answers 404 while the notification's
`date` is less than an hour old. In the sandbox an authorized payment became
readable 45 to 50 seconds after its charge, and every notification before that
got a 404 ([#339](https://github.com/danielluis07/clickstudio-bots/issues/339)).
It still answers 500, so Mercado Pago sends it again; it isn't answered 200,
since a renewal may be known only through this topic. A 404 an hour or more
after the event, or on a notification without a `date`, is reported. The
charge is found meanwhile through the `payment` notification and, if that is
lost too, through the sweep's `GET /authorized_payments/search`, which lists
it.

## Payment history

The billing page lists every Charge of the Tenant, newest first, with its
date, amount in BRL and status (Aprovado, Recusado, Estornado, …). Only the
owner sees it (`billing.charges`), and only their own Tenant's, under the same
rule as the rest of the page.

Each payment a notification or the sweep's reconciliation fetches for one of
our Subscriptions is stored in `subscription_charge`, keyed by Mercado Pago's
payment id, whatever its status. A retry is a new payment, so a refused charge
that is later approved shows both attempts. A later status of the same payment
(a refund, a chargeback) replaces the stored one unless a newer state is
already stored (the payment's `date_last_updated`), so out-of-order
notifications never roll a refund back. A payment of a Subscription the owner
has since replaced still updates its stored Charge, so a late refund shows,
though nothing new is stored for it. A Charge of a `preapproval` cancelled as a
duplicate is stored too. The card check, below the Subscription's
amount, isn't listed.

The history starts with the first payment notified after this change: there
is no backfill, since billing wasn't live before it. If both the refusal's and
the retry's notifications are lost, the sweep recovers only the latest
payment, so the refusal is missing from the history.

There is no nota fiscal. Mercado Pago emails its own receipt to the payer
email.

## Refunds and chargebacks

What each status of a Charge of the Tenant's current Subscription does:

| Mercado Pago's status | Stored as, shown as | Effect | Alert |
| --- | --- | --- | --- |
| `approved` | the same, "Aprovado" | Ends a Grace period and a suspension. A partial refund (`partially_refunded`) keeps this status and changes nothing | none |
| `rejected` | the same, "Recusado" | Starts the [Grace period](#grace-period) | none |
| `pending`, `in_process`, `authorized`, `cancelled` | the same | None | none |
| `in_mediation` | the same, "Em disputa" | None: it may still be decided in our favour | `billing_charge_disputed` |
| `charged_back`, under way or lost | the same, "Contestado" | **Ends the Subscription**, whichever month it paid for | `billing_charged_back` |
| `charged_back` with the detail `reimbursed` (won) | `charged_back_reimbursed`, "Contestação encerrada" | None. It restores nothing: a cancelled `preapproval` can't be resumed, so the owner subscribes again | none |
| `refunded`, the latest paid Charge | the same, "Estornado" | **Ends the Subscription**: the month is no longer paid for | none, a person made it |
| `refunded`, an older month | the same, "Estornado" | None | none |

A refund can't say why it was made: **a goodwill refund of the latest month
stops the Bot too.** To give money back and keep the Bot, make a partial refund.

**Ending the Subscription** (`reverse` in `modules/billing/subscriptions.ts`):

1. In one transaction, `subscription.reversed_at` is set, any Grace period and
   `paid_until` are dropped, `disowned_at` is set (nothing an earlier attempt
   left at Mercado Pago is [adopted](#subscription-attempts)) and the Tenant is
   Suspended at once. It isn't Suspended with billing off, when it is canceled,
   or while its Trial is still running (one the administrator extended): then
   the sweep Suspends it when the Trial ends.
2. The `preapproval` is cancelled, so the card isn't charged again. If that
   fails, `billing_cancel_failed` is reported and the sweep's
   `cancel-canceled-tenant-subscriptions` task tries again, with billing on or
   off. Until it succeeds the owner can't change the card or subscribe again.
   What the sweep itself finds is cancelled by that task too.

A Charge made before the cancellation lifts nothing. It is reported as
`billing_charged_after_reversal`, and **a person must refund it**.

**Subscribing again** needs no administrator. There is no paid month left, so
the card is charged at once (or at the end of a Trial still running), and that
Charge lifts the suspension.

**Only the current Subscription's Charges count.** A refund or a chargeback of
a replaced Subscription's Charge, or of a duplicate's, changes only the
history. A chargeback of one is alerted all the same.

**Repeated and out-of-order notifications.** `reversed_at` is set once, so
later ones end nothing more. A read older than the stored one
(`date_last_updated`) neither ends nor alerts anything. A repeated one alerts
again, into the same Sentry issue (one per Tenant and kind), so an alert isn't
lost when a notification is interrupted. Alerts carry the Tenant's id only,
nothing of the card, the payer or the payment.

**The latest paid Charge** is the one with no newer stored Charge that was paid
and not refunded, and no newer `last_charged_at`, which may be known before the
Charge is. Mercado Pago's two times for one charge may differ, so under a day
apart they are the same one.

The sweep doesn't look for a lost refund or chargeback notification: Mercado
Pago's retries are what recovers one.

## Grace period

When a monthly charge is refused, the Tenant gets 7 days (`graceDays`) while
Mercado Pago retries the card. Its Bot keeps replying. The end is stored in
`subscription.grace_ends_at`: the refused payment's `date_created` + 7 days.

- **It starts** on a `rejected` payment for at least the Subscription's
  amount (a refused card check doesn't count). It starts only once, only if
  the refusal is newer than the last successful charge
  (`subscription.last_charged_at`, so a replayed refusal starts nothing), and
  not while the Tenant is already Suspended.
- **It ends** with a successful charge made after it started: a retry, or a
  charge on a new card ("Alterar cartão", #259). The charge clears
  `grace_ends_at` and lifts a suspension that began before it, together in one
  transaction ([Locks and leases](locking.md)). Each of the three charge
  signals counts.
- **When it ends unpaid**, the next sweep run Suspends the Tenant (at most 30
  minutes later). A retry that succeeds after that still ends the suspension,
  and so does one that succeeded in time but was reported only after the
  sweep had Suspended the Tenant.
- **If Mercado Pago cancels or pauses** the Subscription once its retries are
  used up, the Tenant keeps its Bot until the Grace period ends and is then
  Suspended.

While a Grace period is running, the billing page shows "Bot ativo até" with
its end. Subscribing again over a cancelled Subscription starts with no
Grace period.

## Reconciliation

Webhooks can be lost, so before it enforces anything the sweep's
`enforce-billing` task re-reads from Mercado Pago (`reconcile` in
`modules/billing/subscriptions.ts`) what a notification would have said.
To keep each run cheap (ADR 0011), it reads only `authorized` Subscriptions
whose charge is due (`next_charge_at` has passed: a successful charge moves
it a month ahead) or that have a Grace period. A Subscription on Trial,
already charged this month, cancelled or paused costs nothing, and with
billing off nothing is read.

For each one, three calls:

1. `GET /preapproval/{id}`: the status (a cancellation or pause Mercado Pago
   made), the next charge and `summarized.last_charged_date`, applied as a
   `subscription_preapproval` notification would be;
2. `GET /authorized_payments/search?preapproval_id=…`: the newest monthly
   charge;
3. `GET /v1/payments/{id}` for its payment, applied as a payment
   notification would be. A refusal starts the Grace period and an approval
   ends it.

The writes are the same idempotent ones as for notifications, so a sweep
that runs while a webhook arrives changes nothing more. A run re-reads at
most 100 Subscriptions, the ones re-read longest ago first
(`subscription.reconciled_at`). The first failed call ends the run: Mercado
Pago is likely down, and waiting out a 10-second timeout per Subscription
would use up the sweep's 60-second limit before the Bot's own recovery. The
failed Subscription goes to the back of the queue, so it doesn't block the
others next run. Either way the task still Suspends from what is stored,
then reports `sweep_task_failed`. A slow Mercado Pago is bounded by [the
sweep's time for it](#the-sweeps-time-for-mercado-pago).

A Tenant Suspended after its Grace period keeps an `authorized`
Subscription with a Grace period until Mercado Pago cancels or pauses it,
so it is re-read every run. That costs three Mercado Pago calls and no extra
database work, and it is how a late retry with a lost webhook is found.

## The sweep's time for Mercado Pago

The first failed call bounds an unreachable Mercado Pago. A slow one is bounded
by one budget of **15 seconds** per sweep run (`modules/billing/sweep-budget.ts`),
shared by every task that calls it and counted from the first of them. No
request, not even a search's next page, starts after it. The last one may take
its 10-second timeout, so billing calls nothing after 25 seconds of the sweep's 60.

The tasks are `settle-subscription-attempts`, `enforce-billing` (re-reading
Subscriptions) and `cancel-canceled-tenant-subscriptions`, in this order. The
cancel command has no budget.

**What is left out** waits for the next run, which starts with it
(`reconciled_at`, `checked_at`). One interrupted halfway returns to the front,
unless it had the whole budget: then it goes to the back, as a failed one does,
so it can't keep the others out. An interrupted item is safe to do again, as
after a failed call.

**A task that got nothing done** starts the next run
(`billing_sweep.first_task`): in that run the tasks before it call nothing, so it
has the whole budget and slow work in one task can't keep another out for ever.
The order doesn't change: when re-reading Subscriptions is what waits, that run
Suspends from what is stored. The run after that begins with the first task
again, unless another one got nothing done.

**Running out fails nothing.** The task succeeds and billing is still enforced
from what is stored. `check-billing-budget` records it as
`billing_sweep_out_of_time`, with the task as `operation`. It is only logged
the first time, and reported (one Sentry issue) when:

- the previous run ran out too (`billing_sweep.spent_runs`), or
- a task with work to do reached none of it in this run.

When it is reported, see whether Mercado Pago is slow. If it isn't, there is
more work per run than fits: `operation` says in which task.

## Warnings

**Banner.** From 7 days before the Trial ends, every Member of a Tenant
without an active Subscription sees "Seu teste termina em N dias" above the
dashboard (`trialDaysLeft` in `billing.status`). Only the owner's links to
the billing page. Once Suspended, the suspension banner replaces it.

**Emails** (`modules/billing/warnings.ts`, texts in `warning-emails.ts`) go to
every owner of the Tenant:

| Email | Sent when | Event |
| --- | --- | --- |
| Trial ending | 3 days before the Trial end, without an active Subscription | the Trial end (an extension is a new event) |
| Charge failed | A Grace period starts | the Grace period's end |
| Suspended | The sweep Suspended the Tenant, in the last 3 days | when it was Suspended |

What is due is read from the current state, again just before each email, so a warning that no longer
applies (the owner subscribed, a retry succeeded) isn't sent. Canceled
Tenants get none. A Subscription the owner cancelled with a paid period left
gets no charge-failed email, and no Trial one if it paid past the Trial end. The sweep's `send-billing-warnings` task sends up to 50
emails per run, starting none after 20 seconds, and a refused charge's notification also sends that Tenant's
at once; if that fails, the notification is still applied and the sweep
sends it later. With several failures, each kind stops at its first and the
task is reported as `sweep_task_failed`.

**At most once.** Each event's email to each owner is one `billing_warning`
row, claimed with a 60-second lease before the send and marked sent after it.
An interrupted or failed send is retried by later runs with the row's id as
Resend's idempotency key. Resend remembers a key for 24 hours, so a row is
retried only for 23 hours after its first try: if Resend is down for longer,
that email is lost rather than possibly sent twice. It is also lost if the
Tenant is renamed or the owner's address changes after a try Resend took:
Resend refuses the same key with another email.

## Mercado Pago setup

Env vars (`platform/env.ts`), per environment:

| Variable | Value |
| --- | --- |
| `BILLING_ENABLED` | `true` in dev and preview; `false` in production until launch |
| `MERCADO_PAGO_ACCESS_TOKEN` | Server-only access token (test credentials outside production) |
| `MERCADO_PAGO_PUBLIC_KEY` | The public key the Brick uses; handed to the browser |
| `MERCADO_PAGO_WEBHOOK_SECRET` | "Assinatura secreta" from Suas integrações → Webhooks |

Without the access token, the page says billing isn't configured and the
webhook answers 503. Without the secret, the webhook answers 503.

In Suas integrações → Webhooks, point each environment at
`<APP_URL>/api/webhooks/mercado-pago` and enable `subscription_preapproval`
(Planos e assinaturas), `payment` ("Pagamentos (legacy)") and
`subscription_authorized_payment` if the panel offers it, and
`topic_chargebacks_wh` (Contestações).

### Testing with test cards

With test credentials, subscribe from `/painel/assinatura` using Mercado Pago's
Brazilian test cards (expiry `11/30`):

| Card | Number | CVV |
| --- | --- | --- |
| Mastercard | 5480 8328 0103 3311 | 123 |
| Visa | 4235 6477 2802 5682 | 123 |
| American Express | 3753 651535 56885 | 1234 |

The cardholder name picks the outcome: `APRO` approves and `OTHE` refuses
(others such as `FUND` and `SECU` refuse for a given reason). Use CPF
`12345678909`. A refusing name is refused as soon as the card is checked:
changing the card to one answers 402. So a **refused renewal can't be
produced in the sandbox**, and nothing that depends on one has been observed
(see [Sandbox results](#sandbox-results)). To try the Grace period, use the
monthly interval in production with a card you control. To test the Suspended path, let a Tenant's Trial end (or set
`trial_ends_at` in the past), run the sweep, then subscribe.

### Sandbox results

Observed on 2026-12-01 and 02 with test credentials, through the webhook
([#301](https://github.com/danielluis07/clickstudio-bots/issues/301)). The
recorded answers are fixtures for the adapter's tests
(`test/fixtures/mercado-pago/`). Where they settle an item below, it says so.

Seen working: subscribing with a `start_date` 30 days ahead and with none, the
first charge, a renewal (one-day interval), a refused card change, cancelling
and its paid period, and the signature on `payment`,
`subscription_authorized_payment` and `subscription_preapproval`.

Not observed:

- **Anything after a refused renewal**, which the sandbox can't produce (see
  above): which topics it fires, retries, `next_payment_date` and
  `summarized.last_charged_date` on a refusal, the overdue charge after a card
  change, and resuming a paused Subscription.
- **A monthly renewal**: one is due on 2027-01-01.
- **A `start_date` more than 30 days ahead**, and whether a waiting charge
  is actually made on its day.
- **A payer email** other than the test buyer's; `X-Idempotency-Key`; the
  search by `payer_email`; the legacy `?id=` notification;
  `topic_chargebacks_wh`; subscribing while Suspended; cancelling a Tenant;
  production.

Differences, each with its issue:
[#339](https://github.com/danielluis07/clickstudio-bots/issues/339) (an
authorized payment isn't readable at first),
[#340](https://github.com/danielluis07/clickstudio-bots/issues/340) (a
`start_date` on the same day is charged at once, see below) and
[#345](https://github.com/danielluis07/clickstudio-bots/issues/345) (the
search order).

### The `start_date` cutoff

Observed on 2026-12-02 for #340, with the production monthly interval: ten
preapprovals created at 17:32 `-04:00`, each with a `start_date` further
ahead, read back 90 s later, then cancelled.

| `start_date` ahead | Its day in `-04:00` | Result |
| --- | --- | --- |
| 5 min, 30 min, 2 h | the same day | charged at once |
| 6 h (23:32 `-04:00`, already the next day in Brasília) | the same day | charged at once |
| 12 h, 23 h, 24 h, 25 h | the next day | waits: `free_trial` of 1 day |
| 2 days, 3 days | 2 and 3 days later | waits: `free_trial` of 2 and 3 days |

- **The cutoff is the calendar day in `-04:00`**, the zone of every date
  Mercado Pago returns, not a number of hours: a `start_date` on the day of
  creation is charged at once, one on any later day waits.
- **A waiting charge takes the `start_date`'s day and the creation's time of
  day.** With `start_date` 12 h ahead (05:32 next day), `next_payment_date`
  was 17:32 that day, 12 h later; with 25 h ahead (18:32 next day), it was
  17:32, an hour **before** the `start_date`. So the charge can come up to a
  day before or after the `start_date`.
- **A charge made at once is in the create answer**:
  `summarized.last_charged_date` was set, `free_trial` null and
  `next_payment_date` a month later, in all four.
- `free_trial` is in days (`frequency_type: "days"`, `first_invoice_offset`
  the number of days) for short offsets, and in months for 30 days.

### What Mercado Pago's docs do and don't settle

Checked on 2026-11-26 against the developer docs, the API reference and the
Node SDK's source:

- **Signature format**: settled, as above.
- **Card check**: **observed**: R$ 0,00 (`operation_type: card_validation`),
  seen once, when the first charge waited for a `start_date`, and not when it
  was charged at once. It is
  ignored because it is below the Plan's amount.
- **`start_date`**: **observed**: 30 days ahead is accepted and becomes
  `auto_recurring.free_trial`; `next_payment_date` keeps the day but takes the
  creation's time of day. Without one, the first installment is charged
  within seconds, not after an hour. On the day of creation, it is charged at
  once ([The `start_date` cutoff](#the-start_date-cutoff)). More than 30 days
  ahead, and the charge on the day itself, weren't observed.
- **Which payment belongs to a Subscription**: **observed**:
  `GET /authorized_payments/{id}` names the `preapproval_id`, but answers 404
  for about a minute after the charge
  ([#339](https://github.com/danielluis07/clickstudio-bots/issues/339)). A
  renewal's payment has `metadata.preapproval_id` (`operation_type:
  recurring_payment`); the first charge's has neither field (`regular_payment`)
  and is matched by `external_reference`. `point_of_interaction` was null on
  both.
- **Sandbox payer email**: **observed**: the test buyer's is accepted. Every
  `preapproval` answer returns `payer_email` empty, even when one was sent.

Checked on 2026-11-27, for the Grace period and reconciliation:

- **Retries**: the docs only say "automatic retries if a payment is
  rejected". They give no count, no window, and don't say whether Mercado
  Pago cancels or pauses the Subscription when retries run out, or whether
  `next_payment_date` moves after a refusal. The Grace period therefore
  depends on none of these: it is 7 days from the refusal, whatever Mercado
  Pago does, and both cancelled and paused are handled. If `next_payment_date`
  does move after a refusal whose webhook is lost, the sweep stops seeing
  the charge as due and finds the refusal only at the next charge date or
  through a later notification.
- **`summarized.last_charged_date` and `last_charged_amount`**: the docs
  don't say whether they count only successful charges. They are read as a
  successful charge, as since #257. Confirm on a refused renewal that they
  don't move.
- **A paused Subscription**: the owner can't subscribe again over it (only a
  `cancelled` one is replaced), so a Tenant Suspended with one needs
  "Alterar cartão", which also sends `status: "authorized"`, or a
  cancellation.
- **Which webhook a refusal fires**: not documented. The adapter treats a
  `rejected` payment as the refusal, whether it arrives as `payment` or
  through `subscription_authorized_payment`. Confirm it in the sandbox with
  a renewal charge that is refused.
- **`summarized.semaphore`**: only the value `green` appears, with no
  meanings, so it isn't used. **Observed**: `null` before any charge, `green`
  after a successful one.
- **Invoice search order**: `GET /authorized_payments/search` takes
  `preapproval_id` but documents no sort. **Observed** on 2026-12-02: newest
  first, 12 per page (`paging.limit: 12`). Since that isn't promised, the
  adapter reads the first page and, when there is more than one, the last
  (`offset`, `limit`), and picks the newest by `date_created` across both.
  Either order puts the newest on one of them, in at most two calls
  ([#345](https://github.com/danielluis07/clickstudio-bots/issues/345)).

Checked on 2026-11-27, for changing the card:

- **The card change**: settled. `PUT /preapproval/{id}` with `card_token_id`.
- **Card details on the preapproval**: the reference shows `card_id` and
  `payment_method_id`, with no last digits or first digits. The last 4 come
  from the Brick's `AdditionalData`, which `sdk-js`'s
  `docs/bricks/card-payment.md` types as `bin`, `lastFourDigits`,
  `cardholderName` and `paymentTypeId`. **Observed**: the live Brick passes
  `lastFourDigits`.
- **The overdue charge after a card change**: not documented, neither an
  immediate charge nor a retry schedule. Confirm in the sandbox that a
  refused renewal is retried on the new card, and how soon.
- **Resuming a paused Subscription**: the management docs pause and
  reactivate with `status`. Confirm that a Subscription Mercado Pago paused
  after failed retries accepts `status: "authorized"` with a new card.

Checked on 2026-11-30, for Subscription attempts, in the API reference and the
Node SDK's source. None of it was tried in the sandbox:

- **`X-Idempotency-Key` on `POST /preapproval`**: not documented. The SDK sends
  one on every POST, with a new random key for each call. Confirm in the
  sandbox whether two creates with the same key and card token return the same
  `preapproval`.
- **Finding a `preapproval` by `external_reference`**: `GET /preapproval/search`
  documents `q`, `payer_email`, `payer_id`, `preapproval_plan_id`,
  `transaction_amount`, `semaphore`, `status`, `sort`, `offset` and `limit`, and
  no `external_reference` filter. The adapter searches by `payer_email`, then,
  if nothing matches, reads the whole account, and matches the reference itself.
  Confirm that `payer_email` finds a `preapproval` created with that email: if
  it doesn't, every open attempt reads the whole account on every sweep.
- **How soon the search finds a new one**: not documented. Hence the three days.
- **`external_reference` length and characters**: "free text", with no limit
  given. **Observed**: 61 characters are accepted, returned whole, and copied
  to the payments.
- **Status spelling**: the search reference says `canceled`, everything else
  `cancelled`. The status is always read from `GET /preapproval/{id}`.
  **Observed**: `GET` and `PUT /preapproval/{id}` both say `cancelled`.
- **A notification about another application's `preapproval`**: the answer to
  `GET /preapproval/{id}` for one our token can't read isn't documented. A 400, 403 or
  404 for a payment's or a charge's `preapproval` is ignored, unless the payment
  names one of our Tenants. Anything else is ignored too if the payment names
  another application's reference, and retried if not.

Checked on 2026-11-30, for refunds and chargebacks, in the developer docs. None
of it was tried in the sandbox:

- **A won chargeback**: the payment stays `charged_back`, and its
  `status_detail` goes from `in_process` to `reimbursed` (won) or `settled`
  (lost). Confirm that `date_last_updated` moves when only the detail changes.
- **A partial refund**: the payment stays `approved`, with the detail
  `partially_refunded`.
- **Chargeback notifications**: `topic_chargebacks_wh` is sent when one is
  created or changes, and `GET /v1/chargebacks/{id}` names its payments.
  Whether the `payment` topic is always sent too isn't documented, so either is
  enough. Confirm that the answer's `payments` holds plain ids, and that a
  Subscription's payment is covered by this topic.

Not settled, for [refused cards](#refused-card-or-failed-call):

- **A bad card answered with 401 or 404**: the docs show card token errors only
  as 400. Confirm in the sandbox that an invalid, expired or used card token,
  and a card that fails validation, aren't answered with a 401 or 404: those
  would be reported and shown as an unreachable Mercado Pago.
