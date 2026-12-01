# Handoff ownership and controls

Issue: [#57](https://github.com/danielluis07/clickstudio-bots/issues/57).
Decision: [Handoff #29](https://github.com/danielluis07/clickstudio-bots/issues/29#issuecomment-6274170033).

CI applies the migration in production before the new code serves ([ADR 0009](adr/0009-production-migrations-gate-the-vercel-promotion.md)). The migration adds the Conversation's
`waiting` flag and the message's `echo_unresolved` flag. Conversations already
with the team are put on the waiting list. The automatic return's migration
(#139) adds `resume_on_contact_message`, false for existing rows: a
`bot_unavailable` Handoff from before it returns only after a quiet service
window, since there is no telling whether a Member acted on it. The
notice-once migration (#185) adds `unavailable_notice_sent`, false for existing
rows: their next unavailability sends the notice once more.
The Handoff events migration
([#194](https://github.com/danielluis07/clickstudio-bots/issues/194)) adds the
empty `handoff_event` table. Past Handoffs cannot be recovered, so events, and
any stats built on them, start from that deploy. The pending Handoff migration
([#105](https://github.com/danielluis07/clickstudio-bots/issues/105)) adds
`pending_handoff_reason` and `pending_handoff_at`, the model Handoff the Bot
put off to ask for required Contact details and when it asked. Every Handoff, "Resolvida" and "Devolver ao Bot"
clear it ([Required details before a Handoff](contact-capture.md#required-details-before-a-handoff)).

The reasons were renamed from Portuguese identifiers to English in
[#173](https://github.com/danielluis07/clickstudio-bots/issues/173). Its
migration rewrites the stored `conversation.handoff_reason` and
`bot_turn_record.handoff_reason` values.

## What Members see

Each Conversation in the list shows a small owner icon (a bot, or a headset
for the team), its latest message cut to one line, and an **Em aberto** badge
while it is on the waiting list. The icon's name, read aloud and shown on
hover, is "Bot respondendo" or, for the team, the pt-BR reason of the latest
Handoff. The header shows the owner, **Bot** or **Equipe**, and
**Em aberto** while waiting. The **Em aberto** filter above the list (URL
`?filtro=abertas`; the old `?filtro=aguardando` still works) shows only
waiting Conversations.

A Conversation whose Contact was left with no address is read-only: the header
has no Handoff controls, the composer says that the person now writes in another
Conversation, **Assumir** is refused, the Bot is not eligible, and it left the
waiting list when that happened ([ADR 0013](adr/0013-contacts-known-by-phone-and-bsuid.md)).

| Reason | Shown as | Cause |
| --- | --- | --- |
| `no_answer` | O Bot não soube responder | Model Handoff, media the Bot cannot read, or [too much to answer](live-bot.md#how-much-a-turn-answers) |
| `contact_request` | O contato pediu atendimento | Model Handoff |
| `handoff_topic` | Regra do negócio | Model Handoff |
| `bot_unavailable` | Bot indisponível | Provider, sender or uncertain send failure |
| `reply_undelivered` | Resposta não entregue | Meta accepted a Bot reply and later reported it as failed ([Undelivered replies](#undelivered-replies)) |
| `allowance_exhausted` | Limite de respostas atingido | Allowance hook refused |
| `contact_cap_reached` | Limite diário do contato atingido | [Daily cap per Contact](bot-reply-allowance.md#daily-cap-per-contact) reached |
| `claimed` | Assumida por um membro | **Assumir** |
| `dashboard_reply` | Membro respondeu pelo painel | Dashboard reply |
| `app_reply` | Membro respondeu pelo app | Unmatched app echo |

The schema enum is the single list of reasons, exported as
`ConversationHandoffReason`. The Bot's Model reasons and its system reasons are
declared as a type-checked subset of it.

Every Handoff is written by `handOff` in `modules/conversations/handoff.ts`:
**Assumir**, dashboard replies, app echoes, the live turn's Model Handoff in its
reservation, failed sends, failed deliveries and the reply gate's system Handoffs. It only moves a
Bot-owned Conversation. A live turn passes its lease token, so a turn whose
lease expired cannot hand off. Callers inside a transaction notify the inbox
after they commit; others use `handOffAndNotify`, which notifies only when the
Conversation changed hands.

A change of hands the Bot caused also raises a Handoff Alert for every Member
whose Alert preferences have Handoffs on,
in the same transaction ([ADR 0010](adr/0010-alerts-stored-per-member-and-written-with-their-event.md),
[Realtime inbox](realtime-inbox.md#alerts)). Member Handoffs raise none.

A Bot-initiated Handoff sends its short notice to the Contact through the
normal reservation and send gates. System Handoffs (`bot_unavailable`,
`reply_undelivered`, `allowance_exhausted`, `contact_cap_reached`) send nothing.

The unavailability notice ("No momento não consigo responder, vou chamar
alguém da equipe.") is sent once per outage
([#185](https://github.com/danielluis07/clickstudio-bots/issues/185)). During a
long Model outage, each Contact message returns the Conversation to the Bot
(see [Resuming](#resuming)), and each of those turns fails again. Once the
Contact has the notice, the reservation withholds the next one: it hands off
as `bot_unavailable` without storing a reply, so no Bot reply is spent, and
the turn's Contact messages stay unanswered for the next return. The notice
is sent again only after a turn reserves any other reply, a Member acts
(**Assumir**, a dashboard or app reply, **Devolver ao Bot**, **Resolvida**), or
the notice's own send or delivery fails.

## Taking over

- **Assumir** hands a Bot-owned Conversation to the team without sending.
- A dashboard reply hands off in the same transaction that stores the pending
  reply, before Meta is called, so a failed send still silences the Bot.
- A new outbound app echo whose wamid is not an own send hands off, whether it
  is text or media (image, audio, video, document, sticker or another kind).
  Matched own echoes, repeated echoes, edits/revokes (`original_message_id`),
  reactions and imported history never do.

A Handoff of a Conversation already with the team keeps its original reason,
including a failed Bot send after **Assumir**. Every Handoff puts the
Conversation on the waiting list.

An echo can arrive before Meta answers the Bot's own send, while its pending
row has no wamid yet. Such an echo is filed with `echo_unresolved`, without a
Handoff. When the send's wamid is stored, a matching echo row gives way as
before; any unresolved echo left was a Member's app reply and hands off as
`app_reply`. A failed or stuck send already hands off as
`bot_unavailable`. If the worker crashes after reserving, the Conversation
keeps showing **Bot** until the next turn or the
[sweep](inbox-operations.md#the-sweep) fails the stuck send; the Bot sends
nothing meanwhile, because the pending row
blocks every retry. A Conversation row lock serializes echo filing with the
send's outcome.

## Undelivered replies

Issue: [#284](https://github.com/danielluis07/clickstudio-bots/issues/284).

Meta accepts a message first and reports later whether it was delivered. A
`failed` status for a Bot reply hands the Conversation off as
`reply_undelivered`, with a Handoff Alert, in the transaction that marks the
reply failed (`handOffUndelivered`, `modules/conversations/undelivered.ts`).

- **Once per reply.** Only the status that moves the reply to `failed` hands
  off. A redelivered one changes nothing, even after a Member marked the
  Conversation **Resolvida**.
- **Whenever it arrives.** A `failed` status processed before the reply's
  wamid is stored, kept as an early status or put on the row of the reply's own
  echo, hands off when the wamid is stored.
- **Already with the team.** The Conversation keeps its reason, its return on
  the Contact's message if it has one, and raises no second Alert. A failed
  Handoff notice is this case.
- **Nothing is resent.** The reply still counts toward the
  [allowance](bot-reply-allowance.md), since Meta accepted it.
- **It stays with the team** when the Contact writes again, unlike
  `bot_unavailable`: a blocked or unpaid account would fail the Bot's next
  reply as well. Only a Member, or a quiet service window, returns it.
- **Every error code hands off**, even those that would fail a Member's reply
  from the dashboard too (131047, window closed; 131026, number cannot
  receive). The team can still use the app or another channel, and the thread
  shows Meta's code.
- **The Channel's health does not change**, not even for 131031 or 131042. Meta
  reports a ban or restriction as an `account_update`, with the ban's end and
  usually the restriction's. A
  message's error code has no end, so it could leave the Channel unhealthy
  for good ([Channel health](whatsapp-setup.md#channel-health)).
- **A dashboard reply** that Meta reports as failed changes only its own
  status, **Não enviada** in the thread.

## Resuming

Any Member can resume, whoever took over. A Conversation also returns to the
Bot on its own in two cases
([#139](https://github.com/danielluis07/clickstudio-bots/issues/139),
[ADR 0008](adr/0008-automatic-return-to-the-bot.md)).

- **Devolver ao Bot** returns ownership to the Bot. The Conversation stays on
  the waiting list with its reason.
- **Resolvida** returns ownership to the Bot, clears the reason and removes the
  waiting item. It is also offered for a Bot-owned Conversation still waiting.
- **The Contact writes after a `bot_unavailable` Handoff** that no Member has
  acted on. The provider has likely recovered; if not, the turn hands off
  again. **Assumir**, a dashboard reply or an app echo after the Handoff is a
  Member acting on it, even though the reason stays `bot_unavailable`. The
  Conversation's `resume_on_contact_message` flag tracks this: only a
  `bot_unavailable` change of hands sets it, and any Member Handoff or return
  clears it. Only a new Contact message returns it, never a redelivery. An
  audio or a media message with no caption returns the Conversation and then
  hands it off again as `no_answer`.
- **A service window passes with no message from either side.** The
  [sweep](inbox-operations.md#the-sweep) returns any Handoff whose last message,
  from the Contact, a Member or the Bot, is at least 24 hours old. This
  applies to every reason, `bot_unavailable` included. The Bot could not reply
  outside the window anyway; it answers the Contact's next message.

Both automatic returns behave as **Devolver ao Bot**: the Conversation stays on
the waiting list with its reason, so the team still sees what happened.

When a Conversation leaves the team, every live Contact message still unanswered
(the same `unansweredContactMessages` a Bot turn answers) is settled for the Bot
in the same transaction: those received during the Handoff,
and any question the Bot had not answered before it, which the team now owns.
They remain visible to the Model as Conversation history. The Bot answers only
the next Contact message; it never replies to the Handoff backlog. Reservation
requires every message in the turn's snapshot to still be unanswered, so a
Handoff and resume during a turn's Model call cannot answer that backlog either.
The quiet-window return settles the backlog the same way.

The return on the Contact's next message is the exception. No Member acted
during the Handoff, so nobody answered its backlog, and the Bot's next turn
answers every Contact message still unanswered, including the one that
returned the Conversation, within
[what a turn answers](live-bot.md#how-much-a-turn-answers). A failed send or the Model's unavailability notice
already covered the messages of the turn that handed off; a turn the reply
gate handed off before reserving left them unanswered, and they are answered
now.

All four ways back to the Bot go through the one `resume` in
`modules/conversations/handoff.ts`.

## States and transitions

Issue: [#184](https://github.com/danielluis07/clickstudio-bots/issues/184).

Five columns of `conversation` decide who owns a Conversation and what happens
next: `owner`, `handoff_reason`, `waiting`, `resume_on_contact_message` and
`returned_by_member_at`. The only functions that write them are `handOff` and
`resume` in `modules/conversations/handoff.ts`; every transition below calls
one of the two. Read this section before adding a rule here, such as the
return at the end of Business hours that
[ADR 0008](adr/0008-automatic-return-to-the-bot.md) defers, and update it in
the same change.

### States

| State | `owner` | `handoff_reason` | `waiting` | `resume_on_contact_message` |
| --- | --- | --- | --- | --- |
| **Bot** | `bot` | null | false | false |
| **Bot, waiting**: returned, not yet **Resolvida** | `bot` | any reason | true | false |
| **Team** | `team` | any reason | true | false |
| **Team, returns on the Contact's message**: a `bot_unavailable` Handoff no Member has acted on | `team` | `bot_unavailable` | true | true |

`returned_by_member_at` is not part of the state. It holds when a Member last
returned the Conversation, for the
[daily cap per Contact](bot-reply-allowance.md#daily-cap-per-contact), and
may be set in any state.

`unavailable_notice_sent` is not part of the state either. It is true while
the Bot's latest reservation was its unavailability notice and no Member has
acted since, and may be set in any state. Reservation writes it: true for the
notice, false for any other reply. A failed send (`failPending`), a failed
delivery of the Bot's latest reply (`handOffUndelivered`), a Member's
Handoff and a Member's return set it false; the automatic returns leave it.
While it is true, a turn that would send the notice again hands off as
`bot_unavailable` instead (see
[What Members see](#what-members-see)).

These combinations must never occur:

- `waiting` true with no `handoff_reason`, or a `handoff_reason` with
  `waiting` false. They are set together and cleared together.
- `owner` `team` with `waiting` false.
- `resume_on_contact_message` true unless `owner` is `team` and the reason is
  `bot_unavailable`.

No database constraint enforces them. The transition tests in
`test/modules/conversations/handoff.test.ts` check all three after every
transition.

### The Bot lease

The Bot lease (`bot_lease_token`, `bot_lease_until`) is written only by
`claim`, `release` and `clearExpired` in `bot-lease.ts` (see
[Locks and leases](locking.md#leases)). It never changes the state, but it
fences the writes a live turn makes. The reply gate's Handoffs pass the
turn's token, so a turn whose lease expired cannot hand off. A skipped turn's
`bot_skipped_at` is fenced the same way. Reservation renews the lease only
while it still holds the token and the Conversation is Bot-owned. Every other transition ignores the lease. A turn that is running
when one of them commits finds out at reservation, which refuses a team-owned
Conversation or a settled snapshot.

### Handoffs

Each one calls `handOff(reason)`. Applied to a Conversation in **Bot** or
**Bot, waiting**, it leaves:

| Column | Afterwards |
| --- | --- |
| `owner` | `team` |
| `handoff_reason` | the Handoff's reason, replacing any earlier one |
| `waiting` | true |
| `resume_on_contact_message` | true for `bot_unavailable`, false otherwise |
| `returned_by_member_at` | unchanged |

It also records one [Handoff event](#handoff-events) in the same transaction.

| Trigger | Reason | Writer |
| --- | --- | --- |
| Member command: **Assumir** | `claimed` | `takeOver`, `handoff.ts` |
| Member command: dashboard reply, stored before Meta is called | `dashboard_reply` | `insertPendingReply`, `repository.ts` |
| Member's app reply: a new echo that matches no own send | `app_reply` | `recordMessageEcho`, `echoes.ts` |
| Member's app reply: an echo filed while a Bot reply awaited its wamid, still unmatched once the wamid is stored | `app_reply` | `resolveUnresolvedEchoes` from `recordSentWamid`, `echoes.ts` |
| Contact message: an audio, or media with no caption | `no_answer` | `recordInboundMessage`, `inbound.ts` |
| The Bot's turn: the Model hands off, or its unavailability notice | `no_answer`, `contact_request`, `handoff_topic`, `bot_unavailable` | `reserve`, `bot-reservation.ts`, in the reservation that stores the notice, or that withholds a repeated unavailability notice |
| The Bot's turn: the reply gate, under the turn's lease | `allowance_exhausted`, `contact_cap_reached`, `bot_unavailable` | `handOff` on `LiveBotTurn` (`handOffAndNotify` with the lease token), `bot-turns.ts` |
| The Bot's turn: [too much to answer](live-bot.md#how-much-a-turn-answers), without the Model | `no_answer`, or the reason put off to ask for details | `reserve`, `bot-reservation.ts`, in the reservation that stores the notice |
| The Bot's turn: a failed send, or a pending reply left without a wamid by an earlier turn | `bot_unavailable` | `failPending`, `bot-reservation.ts` |
| Meta: a `failed` status for a Bot reply | `reply_undelivered` | `handOffUndelivered`, `undelivered.ts`, from `recordMessageStatus`, or from `recordSentWamid` when the status arrived before the wamid was stored |
| The sweep: a pending reply stranded by an expired lease | `bot_unavailable` | `failPending` from `recoverStaleBotTurns`, `bot-recovery.ts` |

Applied to a Conversation in **Team** or **Team, returns on the Contact's
message**, a Handoff changes nothing, so the reason stays the one that put it
with the team. The one exception: a Member's Handoff (`claimed`,
`dashboard_reply`, `app_reply`) sets `resume_on_contact_message` false, moving
**Team, returns on the Contact's message** to **Team**.

A Handoff settles no Contact message. Those a live turn answered, or left to
the team as too much to answer, were settled by its reservation, with any older
than a service window. The rest stay unanswered until a return decides.

### Returns to the Bot

Each one calls `resume`. All four set `owner` to `bot` and
`resume_on_contact_message` to false.

| Trigger | From | Writer | `handoff_reason`, `waiting` | `returned_by_member_at` | Unanswered Contact messages |
| --- | --- | --- | --- | --- | --- |
| Member command: **Devolver ao Bot**, one or many | any state | `returnToBot`, `bulkReturnToBot`, `handoff.ts` | unchanged | now | settled for the Bot, if it was with the team |
| Member command: **Resolvida** | any state | `resolve`, `handoff.ts` | null, false | now | settled for the Bot, if it was with the team |
| Contact message: the first delivery of a new message | **Team, returns on the Contact's message** only | `resumeOnContactMessage` from `recordInboundMessage`, `inbound.ts` | unchanged | unchanged | left for the Bot, which answers those of the last 24 hours |
| The sweep: no message from either side for 24 hours | **Team** or **Team, returns on the Contact's message** | `returnQuietHandoffs`, `handoff.ts` | unchanged | unchanged | settled for the Bot |

So **Devolver ao Bot** and the two automatic returns lead to **Bot, waiting**,
and **Resolvida** leads to **Bot**. A Member return of a Conversation already
with the Bot changes only `returned_by_member_at`, and for **Resolvida** clears
the waiting item; it settles nothing, because those messages are the Bot's
current turn.

Settling sets `bot_answered` on every Contact message in
`unansweredContactMessages`, in the same transaction as the return. The Bot
then answers only the Contact's next message. Only the Contact-message return
leaves them unanswered, because no Member acted during that Handoff, so no
one answered them (see [Resuming](#resuming)).

An audio or a captionless media message that returns a **Team, returns on the
Contact's message** Conversation then hands it straight off again as
`no_answer`, in the same transaction: the end state is **Team** with reason
`no_answer`.

## Handoff events

Issue: [#194](https://github.com/danielluis07/clickstudio-bots/issues/194).

`conversation.handoff_reason` holds only the latest Handoff, and **Devolver ao
Bot** or **Resolvida** later overwrite it. So `handOff` also appends a row to
`handoff_event` each time a Conversation changes hands, in the same
transaction as the ownership `UPDATE`: both commit or neither does. A Handoff
of a Conversation already with the team changes no hands and records nothing,
even when a Member's Handoff clears `resume_on_contact_message`. "How many
Conversations had a Handoff in this period" is a count of distinct
`conversation_id` over `occurred_at`.

| Column | Holds |
| --- | --- |
| `tenant_id` | The Tenant |
| `conversation_id` | The Conversation that changed hands |
| `reason` | The Handoff's reason, from the same enum as `conversation.handoff_reason` |
| `actor` | `member` for `claimed`, `dashboard_reply` and `app_reply`; `bot` for every other reason |
| `member_id` | The Member who acted, for **Assumir** and dashboard replies, the two Handoffs made under a `TenantScope`. Null for the Bot and for app replies, whose Member the platform cannot know. |
| `occurred_at` | The database's time of the transaction that handed off |

Like [Member activity](member-activity.md), the record holds ids and codes
only, never message text, names or phone numbers. It is kept apart from
`member_activity` because most Handoffs have no Member actor, and from
`bot_turn_record` because many Handoffs happen outside a Bot turn.

Events are deleted with their Conversation, by `ON DELETE CASCADE`, so Contact
deletion and Tenant deletion remove them too. They have no foreign key to the
Tenant or the Member (see [Locks and leases](locking.md#handoff-events)), so
`member_id` stays after that Member is removed. Nothing else prunes them, and
they are left out of the Tenant export, like `bot_turn_record`.

### Return events

`resume` also appends a row to `bot_return_event` for each Conversation it
moves from the team back to the Bot, in the same transaction as the ownership
`UPDATE`. A return of a Conversation already with the Bot (a repeated
**Devolver ao Bot**, or **Resolvida** on a Conversation still waiting) changes
no hands and records nothing. They are kept apart from `handoff_event`, so the
Handoff stats stay a count of Handoffs.

| Column | Holds |
| --- | --- |
| `tenant_id` | The Tenant |
| `conversation_id` | The Conversation that returned |
| `trigger` | `returned` (**Devolver ao Bot**, one or many), `resolved` (**Resolvida**), `contact_message` (the Contact wrote after an unacted `bot_unavailable` Handoff) or `quiet` (the sweep, after a service window with no message) |
| `member_id` | The Member who returned it, for `returned` and `resolved`. Null for the automatic returns. |
| `occurred_at` | The database's time of the transaction that returned it |

Like Handoff events they hold ids and codes only, are deleted with their
Conversation, have no foreign key to the Tenant or the Member, and are left out
of the Tenant export. Returns before the `bot_return_event` migration cannot
be recovered, so older threads show no return dividers.

### In the thread

The Conversation view draws each Handoff event and return event as a divider
("Passou para a equipe: O contato pediu atendimento", "Juliana assumiu a
conversa", "Juliana devolveu a conversa ao Bot", "Voltou para o Bot: 24 horas
sem mensagens"). The `conversations.handoffs` query returns the latest 100 of
both, oldest first, each marked with its `kind`, naming the Member at read
time; the event itself still holds only the id. It
is separate from the message pages, so the Bot's history reads and the
thread's paging are unchanged. Each divider follows the latest loaded message
sent at or before `occurred_at`, with two seconds of slack because the event
takes the database's time and the reply that caused it the app's. An event
older than every loaded message appears once **Carregar anteriores** loads
the message before it.

## Remaining race

The pre-send check runs inside the reservation transaction, immediately before
Meta is called: it rechecks ownership along with pause, activation,
subscription and the service window. A Handoff committed before reservation
prevents the send. It cannot see a Member's app reply whose echo is late or
never arrives (WhatsApp for Windows and WearOS send no echo). If the Member
replies in the app while the Bot is generating and the echo is processed after
the Bot's reservation, both replies reach the Contact; the echo then hands off
and the Bot stays silent afterwards. The real-number coexistence test measures
echo latency to size this window.

## Verification

```powershell
bun test test/modules/conversations/handoff.test.ts test/trpc/router.test.ts
```

The transition tests at the end of `handoff.test.ts` cover every row of
[States and transitions](#states-and-transitions).

Entry points: `modules/conversations/handoff.ts` (Member commands and the
shared Handoff write), `modules/conversations/echoes.ts`,
`modules/conversations/bot-turns.ts`, `bot-reservation.ts`, `trpc/routers/conversations.ts` and
`components/inbox/handoff-controls.tsx`.
