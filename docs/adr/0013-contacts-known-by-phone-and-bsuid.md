---
status: accepted
---

# Know a Contact by phone and by BSUID, and store the BSUID before it is needed

WhatsApp usernames let a person hide their phone number. Meta then leaves it out of webhooks, unless the business number exchanged messages with it in the last 30 days or it is in the portfolio's contact book, and identifies the person by a business-scoped user id (BSUID) that comes in every webhook either way ([Meta's guide](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids), read on 2026-11-30).

A Contact has two addresses, `phone` and `bsuid`. **The BSUID is stored whenever an event carries it beside the phone**, because a person who has hidden their number can then be recognised only by a BSUID we already have. It cannot be backfilled past the 30 days of raw events.

This is built in two steps (#290). The first, done, stores the BSUID and makes Contact deletion and its replay barrier cover both addresses. Filing, finding and answering still need a phone. The second, not built yet, files and answers Contacts known only by BSUID.

## Rules

- **The phone wins.** An event with both addresses belongs to the Contact with that phone. If another Contact holds the BSUID, it moves, and that Contact keeps its Conversation and everything else. Contacts are never merged.
- **The latest event decides.** `bsuid_seen_at` is when the event that gave the BSUID happened, so events applied in any order end at the latest. This is also what happens when a Tenant moves its number: a BSUID belongs to a business portfolio, so the new portfolio's BSUIDs replace the old ones as events arrive.
- **Deletion covers both.** It locks both addresses, erases the raw events that name either and leaves one hashed barrier for each.
- **A changed number is the same Contact** (second step). Meta regenerates the BSUID and sends a `system` message, `user_changed_number` or `user_changed_user_id`, with the previous BSUID when it has it. The Contact found by it takes the new addresses and keeps its Conversation, unless the new ones already have a Contact. Its old addresses stay tied to it, so that deletion still covers them.
- **Stored events of hidden numbers are filed without acting** (second step). An administrator's one-off script files what is left of the 30 days as imported messages: no Bot turn, Handoff or Alert.

## Considered Options

- **Wait until usernames reach Brazil, then build it all:** rejected. Every Contact who hid their number before that would come back as a new one.
- **Build both steps at once:** rejected. The second makes `contact.phone` nullable and changes filing, sending, search and the inbox. The first is small and is the part that loses data by waiting.
- **Merge two Contacts found to be one person:** rejected. It cannot be undone, holds two Conversations' locks at once, and a wrong match would show one person's messages under another.
- **A table of addresses per Contact:** not yet. The second step needs one for the addresses a Contact used to have. Until then two columns hold everything.
- **Read `contacts[].user_id`:** rejected. A batch shares `contacts` between its messages. The BSUID beside each item (`from_user_id`, `to_user_id`, `recipient_user_id`) needs no matching.
- **Parent BSUIDs:** ignored. They exist only for businesses that enrol several portfolios with Meta.

## Consequences

- Meta's contact book is on by default and keeps sending the phone of anyone the portfolio exchanged messages with after it launched. Hidden numbers should mostly be people new to the business. A Tenant that disables the contact book, or comes back to someone from before it, is exposed sooner.
- Until the second step, a message with no phone is still `unsupported_event` and alerts (#277), and an imported thread or app contact with none is lost. A changed number still makes a new Contact.
- A Contact's earlier BSUID, replaced by a newer one, is not kept. Raw events that carry it beside the phone are erased with the Contact; one that carries only it waits for the 30-day retention.
- Whether usernames are live in Brazil is not confirmed. Reservations are reported open since June 2026, and Meta says only that usernames roll out gradually during 2026.
