# ClickStudio Bots

A multi-tenant platform where businesses connect their WhatsApp and Instagram accounts and let an AI responder answer their customers, with a dashboard to follow and take over conversations.

## Parties

**Tenant**:
A business that subscribes to the platform; the unit of billing and data isolation.
_Avoid_: User, client, account, company, workspace

**Member**:
A person who logs into a Tenant's dashboard, such as an owner or an attendant.
_Avoid_: User, agent, operator

**Contact**:
An end customer who messages a Tenant through one of its Channels.
_Avoid_: Customer, lead, user, client

**BSUID**:
Meta's business-scoped user id: what it calls one person towards one business portfolio. It comes beside the phone number, or in its place when the person hides their number.
_Avoid_: User id, WhatsApp id, username

**Contact details**:
What a Tenant knows about a Contact beyond the phone number: name, email, city and need. The Bot captures them when the Tenant enables capture; Members see and edit them on the Contact.
_Avoid_: Lead, request, captured data

## Messaging

**Channel**:
One WhatsApp number or Instagram account that a Tenant has connected to the platform.
_Avoid_: Integration, account, connection, number

**Conversation**:
The thread of messages between one Contact and one Tenant on one Channel.
_Avoid_: Chat, ticket, thread, session

**Active Conversation**:
A Conversation that received at least one Contact message within a given period. Conversations never end, so activity over a period is measured in Active Conversations.
_Avoid_: Open conversation, new conversation, session

**Bot**:
A Tenant's configured AI responder that answers Contacts automatically.
_Avoid_: Agent, assistant, chatbot, AI

**Bot reply**:
One message the Bot sends to a Contact. Messages written by Members and template messages are not Bot replies.
_Avoid_: Credit, interaction, message

**Bot turn**:
One pass of the Bot over a Conversation's unanswered Contact messages, ending in at most one Bot reply, a Handoff, or nothing. Only one Bot turn runs per Conversation at a time, and messages that arrive during it wait for the next one.
_Avoid_: Job, run, cycle

**Handoff**:
The moment a Conversation passes from the Bot to the Tenant's Members, whether a Member takes over or the Bot steps aside.
_Avoid_: Escalation, transfer, takeover

**Handoff event**:
The record of one Handoff: when it happened, which Conversation, its reason, and whether the Bot or a Member caused it. A Handoff of a Conversation already with the team records none.
_Avoid_: Handoff log, escalation record

**Return event**:
The record of one return of a Conversation from the team to the Bot: when it happened, which Conversation, what returned it ("Devolver ao Bot", "Resolvida", the Contact's message after a "Bot indisponível" Handoff, or a quiet service window) and the Member who did it, if one did. A return of a Conversation already with the Bot records none.
_Avoid_: Resume log, de-escalation record

**Alert**:
A signal in the dashboard telling one Member that something happened in their Tenant which may need a person: a Handoff the Bot caused, or a new Contact message. Each Member reads and clears their own Alerts. Handoffs a Member causes and returns to the Bot raise none.
_Avoid_: Notification, ping

**Alert preferences**:
A Member's own choice of which Alerts they receive (whether Handoffs the Bot causes raise one, and which new Contact messages do: none, only those in Conversations the team owns, or all), and whether Alerts also play a sound or show a browser notification. They apply only to Alerts raised after the choice. A Contact message raises at most one Alert per Member.
_Avoid_: Notification settings, subscriptions

**Knowledge base**:
Everything a Tenant has told its Bot about the business. The Bot answers Contacts only from it.
_Avoid_: Training data, training, context, documents

**Knowledge entry**:
One piece of business information in a Tenant's Knowledge base, expressed as an FAQ or a Text section.
_Avoid_: Document, training item

**FAQ**:
A Knowledge entry consisting of a question and its answer.
_Avoid_: Prompt, question alone

**Text section**:
A Knowledge entry consisting of a title and free-form text about the business.
_Avoid_: Document, article

## Bot behaviour

**Business profile**:
What the Bot knows the business is: its name, what it offers, its address and its Business hours. Distinct from the Knowledge base, which holds what the business tells Contacts.
_Avoid_: Company info, business settings

**Behaviour settings**:
The bounded choices a Tenant's owner makes about how its Bot acts: its tone, emoji use, greeting, rules, Refused topics, Handoff topics and Schedule. They are settings, not a conversation flow, and do not include the Business profile.
_Avoid_: Bot config, flow, prompt

**Business hours**:
When a Tenant is open to Contacts: at most one opening interval per weekday, in São Paulo time.
_Avoid_: Opening times, working hours, office hours

**Schedule**:
When a Tenant's Bot may reply: always, or only outside Business hours. Being outside it pauses the Bot but never causes a Handoff.
_Avoid_: Availability, shift, Bot hours

**Refused topic**:
A subject the Bot politely declines to discuss, without a Handoff.
_Avoid_: Blocked topic, forbidden subject

**Handoff topic**:
A subject that always makes the Bot hand the Conversation to the Tenant's Members.
_Avoid_: Escalation topic, transfer topic

## Billing

**Plan**:
What a Tenant pays for: one flat monthly price in reais, the same for every Tenant.
_Avoid_: Tier, package, pricing

**Trial**:
The 30 days a Tenant uses the platform free, before it must have a Subscription. They count from the Tenant's creation or from the day billing begins, whichever is later. No card is asked for to start it, and the platform administrator may extend one Tenant's Trial.
_Avoid_: Free period, test, demo

**Subscription**:
A Tenant's standing agreement to pay for the Plan every month by credit card, set up and cancelled only by its owner.
_Avoid_: Payment, signature, membership, plan

**Subscription attempt**:
One try by an owner to subscribe, recorded before Mercado Pago is asked, so that whatever it creates there is found even when the answer never arrives. One made for a Tenant that we have no record of is recorded when it is found.
_Avoid_: Order, checkout, request

**Charge**:
One attempt by Mercado Pago to take a Subscription's monthly price from the card, approved or refused, and later perhaps refunded or charged back. A refused Charge that is retried is a new Charge. The owner sees every Charge in the payment history.
_Avoid_: Payment, invoice, transaction

**Chargeback**:
A Charge the cardholder disputes with their bank and whose money is taken back. It ends the Subscription and Suspends the Tenant, and winning the dispute later restores neither. A dispute still in mediation isn't one yet.
_Avoid_: Contestation, reversal, refund

**Grace period**:
The 7 days after a failed monthly charge during which the Tenant keeps its Bot while the charge is retried.
_Avoid_: Overdue period, tolerance

**Suspended**:
A Tenant whose Trial or Grace period has ended without an active Subscription, or whose Subscription a Chargeback or a refund ended: its Bot stops replying, but its Members, data and dashboard remain, and paying restores it at once. Distinct from a Bot the owner paused and from a Tenant that was canceled.
_Avoid_: Blocked, paused, inactive, delinquent

## Dashboard

**Tour**:
A one-time guided walk through the dashboard that shows a Member what each area is for, tailored to their role. It changes nothing. A Member sees it by themselves once, on their first visit, and can replay it whenever they like. Distinct from Primeiros passos, which gets the Bot live.
_Avoid_: Onboarding, tutorial, walkthrough, first steps
