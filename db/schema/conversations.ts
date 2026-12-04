import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { id, timestamps } from "@/db/columns";
import { channel } from "@/db/schema/channels";
import { member, organization } from "@/db/schema/tenancy";

// Minimal replay barrier, independent of the deleted Contact's id: a row for
// each address it had. Keep no name, phone, BSUID,
// message text or captured data. The cutoff survives a fresh
// Contact so late historical events cannot restore earlier content.
export const contactDeletion = pgTable(
  "contact_deletion",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    addressHash: text("address_hash").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("contact_deletion_tenant_id_address_hash_unique").on(t.tenantId, t.addressHash),
  ],
);

export const contact = pgTable(
  "contact",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The Contact's WhatsApp id (wa_id), their phone number in digits. Null
    // while they hide it. With no BSUID either, nothing can be sent to them.
    phone: text("phone"),
    // Meta's business-scoped user id for the Contact (BSUID, ADR 0013), from
    // the latest event that carried it beside the phone, and when that event
    // happened. Scoped to the Tenant's business portfolio. Null until Meta
    // sends one.
    bsuid: text("bsuid"),
    bsuidSeenAt: timestamp("bsuid_seen_at", { withTimezone: true }),
    // The WhatsApp username, without "@", for who has one.
    username: text("username"),
    // The WhatsApp profile name, refreshed from each inbound message.
    profileName: text("profile_name"),
    // The name a Member gave the Contact. Shown instead of the profile name and
    // never overwritten by inbound messages.
    name: text("name"),
    // The name saved for the Contact in the WhatsApp Business app's contacts,
    // synced through coexistence, and when the app last changed it.
    appName: text("app_name"),
    appNameChangedAt: timestamp("app_name_changed_at", { withTimezone: true }),
    // Details the Bot captured or a Member entered; the name above is the
    // captured name too. Deleted with the Contact.
    email: text("email"),
    city: text("city"),
    need: text("need"),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("contact_tenant_id_phone_unique").on(t.tenantId, t.phone),
    // Partial, so that no foreign key can refer to it and changing a BSUID
    // never waits for an insert that references the Contact (docs/locking.md).
    uniqueIndex("contact_tenant_id_bsuid_unique")
      .on(t.tenantId, t.bsuid)
      .where(sql`${t.bsuid} is not null`),
  ],
);

// An address a Contact no longer has, and when the platform learned of it: a
// number they changed, or a BSUID another Contact took (ADR 0013). Its
// deletion erases and bars what was said under it until then. Deleted with it.
export const contactFormerAddress = pgTable(
  "contact_former_address",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    contactId: text("contact_id")
      .notNull()
      .references(() => contact.id, { onDelete: "cascade" }),
    address: text("address").notNull(),
    until: timestamp("until", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("contact_former_address_contact_id_address_unique").on(t.contactId, t.address),
    index("contact_former_address_tenant_id_address_idx").on(t.tenantId, t.address),
  ],
);

// The single list of Handoff reasons (docs/handoff.md).
export const handoffReasons = [
  "no_answer",
  "contact_request",
  "handoff_topic",
  "bot_unavailable",
  "reply_undelivered",
  "allowance_exhausted",
  "contact_cap_reached",
  "claimed",
  "dashboard_reply",
  "app_reply",
] as const;

// The reasons the Bot's model may give for a Handoff.
export const modelHandoffReasons = [
  "no_answer",
  "contact_request",
  "handoff_topic",
] as const satisfies readonly (typeof handoffReasons)[number][];

export const conversation = pgTable(
  "conversation",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => channel.id),
    contactId: text("contact_id")
      .notNull()
      .references(() => contact.id, { onDelete: "cascade" }),
    owner: text("owner", { enum: ["bot", "team"] })
      .notNull()
      .default("bot"),
    // Why the latest Handoff happened. Kept after "Devolver ao Bot" while the
    // Conversation still waits; "Resolvida" clears it.
    handoffReason: text("handoff_reason", { enum: handoffReasons }),
    // On the waiting list for the team. Every Handoff adds it; only "Resolvida"
    // removes it, independently of who owns the Conversation.
    waiting: boolean("waiting").notNull().default(false),
    // A "Bot indisponível" Handoff no Member has acted on since: the Contact's
    // next message returns the Conversation to the Bot. Any Member Handoff
    // clears it.
    resumeOnContactMessage: boolean("resume_on_contact_message").notNull().default(false),
    // The Bot's latest reply was its unavailability notice, and no Member has
    // acted since. A turn that would send it again hands off without it, so a
    // long Model outage tells the Contact once.
    unavailableNoticeSent: boolean("unavailable_notice_sent").notNull().default(false),
    // The model's Handoff that the Bot's latest reply put off to ask for
    // missing required Contact details (#105), and when it asked. The next Bot
    // turn completes it, unless the request is older than the Bot's context
    // window. Any Handoff, "Resolvida" and "Devolver ao Bot" clear both.
    pendingHandoffReason: text("pending_handoff_reason", { enum: modelHandoffReasons }),
    pendingHandoffAt: timestamp("pending_handoff_at", { withTimezone: true }),
    // When a Member last returned the Conversation to the Bot. The daily reply
    // cap per Contact counts only Bot replies sent after it.
    returnedByMemberAt: timestamp("returned_by_member_at", { withTimezone: true }),
    botLeaseToken: text("bot_lease_token"),
    botLeaseUntil: timestamp("bot_lease_until", { withTimezone: true }),
    // When a Bot turn last left the Contact's messages unanswered on purpose,
    // such as outside the Schedule. The inbox stops showing the Bot replying
    // to the messages sent before it (#229).
    botSkippedAt: timestamp("bot_skipped_at", { withTimezone: true }),
    // When the latest message was sent; the inbox lists the most recent first.
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("conversation_channel_id_contact_id_unique").on(t.channelId, t.contactId),
    // A Contact's Conversations on every Channel: the home page's new Contacts.
    index("conversation_contact_id_idx").on(t.contactId),
    index("conversation_tenant_id_last_message_at_idx").on(
      t.tenantId,
      t.lastMessageAt.desc(),
      t.id.desc(),
    ),
    // The sweep's scan for expired leases; only a running turn holds one.
    index("conversation_bot_lease_until_idx")
      .on(t.botLeaseUntil)
      .where(sql`${t.botLeaseUntil} is not null`),
    // The sweep's scan for Handoffs quiet long enough to return to the Bot.
    index("conversation_team_last_message_at_idx")
      .on(t.lastMessageAt)
      .where(sql`${t.owner} = 'team'`),
  ],
);

// One row each time a Conversation changes hands from the Bot to the team
// (#194), written by `handOff` with the change. A Handoff of a Conversation
// already with the team writes none. Ids and codes only, never message text,
// names or phone numbers. Deleted with its Conversation, so with the Contact
// and with the Tenant. No foreign key to the Tenant or the Member: the insert
// must take no lock that can wait (docs/locking.md).
export const handoffEvent = pgTable(
  "handoff_event",
  {
    id: id(),
    tenantId: text("tenant_id").notNull(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    reason: text("reason", { enum: handoffReasons }).notNull(),
    // Who caused it: a Member for "claimed", "dashboard_reply" and
    // "app_reply", the Bot for every other reason.
    actor: text("actor", { enum: ["bot", "member"] }).notNull(),
    // The Member, when the platform knows who acted: "Assumir" and dashboard
    // replies. Null for the Bot and for app replies. Kept after the Member is
    // removed.
    memberId: text("member_id"),
    // The database's time of the transaction that handed off.
    occurredAt: timestamp("occurred_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("handoff_event_tenant_id_occurred_at_idx").on(t.tenantId, t.occurredAt),
    index("handoff_event_conversation_id_idx").on(t.conversationId),
  ],
);

// What returned a Conversation to the Bot: a Member's "Devolver ao Bot" or
// "Resolvida", the Contact's message after an unacted "Bot indisponível"
// Handoff, or the sweep after a quiet service window.
export const botReturnTriggers = ["returned", "resolved", "contact_message", "quiet"] as const;

// One row each time a Conversation changes hands from the team back to the
// Bot, written by `resume` with the change, for the thread's dividers. A
// return of a Conversation already with the Bot writes none. Kept like Handoff
// events: ids and codes only, deleted with the Conversation, no foreign key to
// the Tenant or the Member (docs/locking.md).
export const botReturnEvent = pgTable(
  "bot_return_event",
  {
    id: id(),
    tenantId: text("tenant_id").notNull(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    trigger: text("trigger", { enum: botReturnTriggers }).notNull(),
    // The Member who returned it, for "returned" and "resolved". Kept after
    // the Member is removed.
    memberId: text("member_id"),
    // The database's time of the transaction that returned it.
    occurredAt: timestamp("occurred_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("bot_return_event_conversation_id_idx").on(t.conversationId)],
);

export const message = pgTable(
  "message",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    // Null only while a dashboard reply awaits Meta's answer, or after Meta
    // refused it.
    wamid: text("wamid"),
    direction: text("direction", { enum: ["inbound", "outbound"] }).notNull(),
    // Who wrote it: the Contact, a Member replying from the dashboard, or a
    // Member replying from the WhatsApp Business app, seen through its echo.
    origin: text("origin", { enum: ["contact", "dashboard", "app", "bot"] }).notNull(),
    // Contact messages covered by a reserved Bot reply. Imported messages never qualify.
    botAnswered: boolean("bot_answered").notNull().default(false),
    answeredMessageId: text("answered_message_id"),
    // The Member who wrote a dashboard reply. Null for other origins, and once
    // that Member is removed.
    authorMemberId: text("author_member_id").references(() => member.id, { onDelete: "set null" }),
    // Delivery of an outbound message; null for inbound ones. Only moves forward.
    status: text("status", { enum: ["pending", "sent", "delivered", "read", "failed"] }),
    // Meta's error code for a `failed` delivery status, when it gave one.
    failureCode: integer("failure_code"),
    // Media keeps only its kind and optional caption, never the attachment.
    type: text("type", {
      enum: ["text", "audio", "image", "video", "document", "sticker", "unsupported"],
    }).notNull(),
    text: text("text"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
    // Shared from the WhatsApp Business app's history after onboarding. Never a
    // reason for a Bot turn, a Handoff or a counted Bot reply.
    imported: boolean("imported").notNull().default(false),
    // An app echo filed while a Bot reply awaited Meta's wamid: it may be that
    // reply's own echo, so its Handoff waits until the send's outcome is known.
    echoUnresolved: boolean("echo_unresolved").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("message_tenant_id_wamid_unique").on(t.tenantId, t.wamid),
    uniqueIndex("message_conversation_answered_message_unique").on(
      t.conversationId,
      t.answeredMessageId,
    ),
    index("message_conversation_id_sent_at_idx").on(t.conversationId, t.sentAt),
    // The home page's stats: a Tenant's messages in a period.
    index("message_tenant_id_sent_at_idx").on(t.tenantId, t.sentAt),
    // The sweep's scans across all Tenants: Bot and dashboard replies stuck
    // before Meta answered, and Contact messages no Bot reply has covered yet.
    index("message_pending_bot_reply_created_at_idx")
      .on(t.createdAt)
      .where(sql`${t.origin} = 'bot' and ${t.status} = 'pending' and ${t.wamid} is null`),
    index("message_pending_dashboard_reply_sent_at_idx")
      .on(t.sentAt)
      .where(sql`${t.origin} = 'dashboard' and ${t.status} = 'pending' and ${t.wamid} is null`),
    index("message_unanswered_contact_sent_at_idx")
      .on(t.sentAt)
      .where(sql`${t.origin} = 'contact' and ${t.imported} = false and ${t.botAnswered} = false`),
  ],
);

// An edit or revoke of a message, by the Contact or by a Member in the
// WhatsApp Business app. Kept apart from the message and matched to it by the
// original's wamid when read, so it applies whichever of the two arrives first.
export const messageChange = pgTable(
  "message_change",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The change event's own wamid.
    wamid: text("wamid").notNull(),
    originalWamid: text("original_wamid").notNull(),
    // Locates an edit for erasure even if its original message has not arrived.
    contactAddressHash: text("contact_address_hash").notNull(),
    // The BSUID's, beside the phone's above: the Contact may keep only one.
    contactBsuidHash: text("contact_bsuid_hash"),
    // The direction of the changed message: the Contact changes only their own
    // messages, and the Tenant only its own.
    direction: text("direction", { enum: ["inbound", "outbound"] }).notNull(),
    kind: text("kind", { enum: ["edit", "revoke"] }).notNull(),
    // An edit's new text; null for a revoke.
    text: text("text"),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("message_change_tenant_id_kind_wamid_unique").on(t.tenantId, t.kind, t.wamid),
    index("message_change_tenant_id_original_wamid_idx").on(t.tenantId, t.originalWamid),
    index("message_change_tenant_id_contact_address_hash_idx").on(t.tenantId, t.contactAddressHash),
    index("message_change_tenant_id_contact_bsuid_hash_idx").on(t.tenantId, t.contactBsuidHash),
  ],
);

// A delivery status that arrived before the platform stored its message's
// wamid. Applied when that wamid is recorded; one for a message the platform
// never stores is pruned. Only moves forward, like the message's own status.
export const earlyMessageStatus = pgTable(
  "early_message_status",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    wamid: text("wamid").notNull(),
    status: text("status", { enum: ["sent", "delivered", "read", "failed"] }).notNull(),
    failureCode: integer("failure_code"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("early_message_status_tenant_id_wamid_unique").on(t.tenantId, t.wamid),
    // The daily prune's scan across all Tenants.
    index("early_message_status_received_at_idx").on(t.receivedAt),
  ],
);

// What an Alert tells a Member (#215): a Handoff the Bot caused, a Contact
// message in a Conversation the team owns, or one in any Conversation.
export const alertKinds = ["handoff", "team_message", "any_message"] as const;

// One Member's Alert about one Conversation (ADR 0010), raised in the same
// transaction as the Handoff or Contact message, which already holds the
// Conversation row. Unread Alerts of one kind for one Conversation merge into
// one row with a count. Ids only: the bell reads the Contact and the preview
// from the Conversation and its latest Contact message. Deleted with the
// Conversation, so with the Contact and the Tenant. No foreign key to the
// Member or the Tenant, for the reason given for Handoff events: removing a
// Member deletes their Alerts itself.
export const alert = pgTable(
  "alert",
  {
    id: id(),
    tenantId: text("tenant_id").notNull(),
    memberId: text("member_id").notNull(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: alertKinds }).notNull(),
    // How many events this row merged while unread.
    count: integer("count").notNull().default(1),
    // The Conversation's latest Contact message when the latest event was
    // raised, for the preview. No foreign key: it is deleted only with the
    // Conversation, which deletes this row too.
    messageId: text("message_id"),
    // The latest event merged, so a retried job or Bot turn that raises the
    // same event again counts it once.
    eventKey: text("event_key").notNull(),
    // The database's time of the transaction that raised the latest event;
    // the bell lists the newest first.
    raisedAt: timestamp("raised_at", { withTimezone: true }).defaultNow().notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [
    // The row the next event of this kind merges into.
    uniqueIndex("alert_member_id_conversation_id_kind_unread_unique")
      .on(t.memberId, t.conversationId, t.kind)
      .where(sql`${t.readAt} is null`),
    index("alert_member_id_raised_at_idx").on(t.memberId, t.raisedAt.desc(), t.id.desc()),
    index("alert_conversation_id_idx").on(t.conversationId),
    // The daily prune's scan across all Tenants.
    index("alert_raised_at_idx").on(t.raisedAt),
  ],
);

// Which new Contact messages raise an Alert for a Member (#354): none, only
// those in Conversations the team owns, or all. Nested, so a message raises at
// most one Alert per Member.
export const messageAlertLevels = ["none", "team", "all"] as const;

// A Member's Alert preferences (#217). No row means the defaults below. Raises
// read it without a lock and only when they pick recipients, so a change
// applies to Alerts raised after it and never to past ones. Deleted with the
// Member, so with the Tenant.
export const alertPreference = pgTable("alert_preference", {
  memberId: text("member_id")
    .primaryKey()
    .references(() => member.id, { onDelete: "cascade" }),
  handoff: boolean("handoff").notNull().default(true),
  messageAlerts: text("message_alerts", { enum: messageAlertLevels }).notNull().default("team"),
  // Replaced by `message_alerts` (#354). No code reads or writes them; a
  // follow-up migration drops them once no deployed code uses them (ADR 0009).
  teamMessage: boolean("team_message").notNull().default(true),
  anyMessage: boolean("any_message").notNull().default(false),
  sound: boolean("sound").notNull().default(false),
  browserNotification: boolean("browser_notification").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});
