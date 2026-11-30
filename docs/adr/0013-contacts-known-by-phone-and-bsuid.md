---
status: accepted
---

# Know a Contact by phone and by BSUID, and store the BSUID before it is needed

WhatsApp usernames let a person hide their phone number. Meta then leaves it out of webhooks, unless the business number exchanged messages with it in the last 30 days or it is in the portfolio's contact book, and identifies the person by a business-scoped user id (BSUID) that comes in every webhook either way ([Meta's guide](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids), read on 2026-11-30).

A Contact has two addresses, `phone` and `bsuid`. **The BSUID is stored whenever an event carries it beside the phone**, because a person who has hidden their number can then be recognised only by a BSUID we already have. It cannot be backfilled past the 30 days of raw events.

This was built in steps (#290). The first stored the BSUID and made Contact deletion and its replay barrier cover both addresses. The second files, finds and answers Contacts known only by BSUID, follows number changes and shows usernames. What remains is the script that files the events stored before it.

## Rules

- **The phone wins.** An event with both addresses belongs to the Contact with that phone. If another Contact holds the BSUID, it moves, and that Contact keeps its Conversation and everything else. Contacts are never merged. A Contact known only by BSUID gains the phone when no Contact has it.
- **The latest event decides.** `bsuid_seen_at` is when the event that gave the BSUID happened, so events applied in any order end at the latest. The username follows it. This is also what happens when a Tenant moves its number: a BSUID belongs to a business portfolio, so the new portfolio's BSUIDs replace the old ones as events arrive.
- **A changed number is the same Contact.** Meta regenerates the BSUID and sends a `system` message, `user_changed_number` or `user_changed_user_id`, with the previous BSUID when it has it. The Contact found by it takes the new addresses and keeps its Conversation, unless the new ones already have a Contact. Without the new phone it has none: the stored one is the old number. A notice without the previous BSUID changes nothing.
- **A Contact keeps the addresses it gave up**, with when the platform learned of it (`contact_former_address`). An event from before then still reaches that Contact, even when the number has a new owner by the time it is processed, unless its BSUID is the new owner's. One from after it belongs to whoever has the address now.
- **Deletion covers every address.** It locks them all, erases the raw events that name one and leaves a hashed barrier for each. An address given up counts only for what happened or was received until then, so nothing of its next owner is erased or barred. A BSUID that moved to another Contact gets no barrier: it would bar what that Contact sent before the move.
- **Replies go to the phone while there is one**, otherwise to the BSUID, in Meta's `recipient` field. Never both.
- **A Contact can be left with no address**: one known only by BSUID, when the BSUID moves to a Contact with a phone. Its Conversations are read-only and leave the waiting list, the Bot does nothing there, and no Handoff reaches them, so a Bot reply reported as failed only shows as failed.
- **Members never see the BSUID.** A hidden phone shows as the username, or "Número oculto" without one, and search matches the username.
- **Stored events of hidden numbers are filed without acting** (still to be built). An administrator's one-off script files what is left of the 30 days as imported messages: no Bot turn, Handoff or Alert.

## Considered Options

- **Wait until usernames reach Brazil, then build it all:** rejected. Every Contact who hid their number before that would come back as a new one.
- **Build both steps at once:** rejected. The second makes `contact.phone` nullable and changes filing, sending, search and the inbox. The first is small and is the part that loses data by waiting.
- **Merge two Contacts found to be one person:** rejected. It cannot be undone, holds two Conversations' locks at once, and a wrong match would show one person's messages under another.
- **A table of every address per Contact:** rejected. A Contact has at most one phone and one BSUID at a time, which two columns hold and two unique indexes protect. Only the addresses it gave up need rows.
- **Send to the BSUID whenever it is known:** rejected. It would move every reply to a path never used in production, and Meta recommends the phone so that it keeps coming in webhooks.
- **Find a changed number by the old phone in `from`:** rejected. Meta does not say which number `from` holds, and a wrong guess would give one person's Conversation to another.
- **Read `contacts[].user_id`:** rejected. A batch shares `contacts` between its messages. The BSUID beside each item (`from_user_id`, `to_user_id`, `recipient_user_id`) needs no matching.
- **Parent BSUIDs:** ignored. They exist only for businesses that enrol several portfolios with Meta.

## Consequences

- Meta's contact book is on by default and keeps sending the phone of anyone the portfolio exchanged messages with after it launched. Hidden numbers should mostly be people new to the business. A Tenant that disables the contact book, or comes back to someone from before it, is exposed sooner.
- The message from a new number can be processed before the notice of the change. It creates a Contact, and the notice then changes nothing, so the person has two.
- A Contact message still unanswered when its Contact is left with no address is not answered there. The person has just written in the other Conversation, where the Bot and the team see them.
- A deployment from before the second step cannot show a Contact without a phone, so once one exists a rollback past it breaks the inbox.
- Whether usernames are live in Brazil is not confirmed. Reservations are reported open since June 2026, and Meta says only that usernames roll out gradually during 2026.
