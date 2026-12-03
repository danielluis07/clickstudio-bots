import { z } from "zod";
import type { AccountUpdate } from "@/modules/channels";
import type {
  AppContact,
  ImportedHistory,
  InboundMessage,
  MessageChange,
  MessageEcho,
  MessageStatusUpdate,
  NumberChange,
} from "@/modules/conversations";
import { referencingTypes } from "@/modules/webhook-inbox/split-delivery";

// Meta's Unix timestamp in seconds.
const timestampSchema = z
  .string()
  .regex(/^\d{1,12}$/)
  .transform((seconds) => new Date(Number(seconds) * 1000));

// Contacts saved in the WhatsApp Business app arrive with seconds, as Meta
// documents, or with 13 digits, read as milliseconds.
const appTimestampSchema = z.union([
  timestampSchema,
  z
    .string()
    .regex(/^\d{13}$/)
    .transform((milliseconds) => new Date(Number(milliseconds))),
]);

const textSchema = z.object({ body: z.string() });

// Group chats are outside the product: a message in one names its group.
const notInGroup = { group_id: z.never().optional() };

const waIdSchema = z.string().regex(/^\d{1,20}$/);
// Meta's business-scoped user id (ADR 0013). Beside a phone it only adds to what
// is stored, so one of another shape costs the BSUID and never the event. Where
// Meta hides the phone it is all there is, and the event cannot be read.
const bsuidSchema = z.string().regex(/^[A-Z]{2}\.[A-Za-z0-9]{1,128}$/);
const optionalBsuidSchema = bsuidSchema.optional().catch(undefined);
// Undefined when there is none, and null when there is one of another shape,
// which tells nothing.
const usernameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._]{1,64}$/)
  .nullish()
  .catch(null);
const recipientIdSchema = z
  .string()
  .regex(/^\+?\d{1,20}$/)
  .transform((phone) => phone.replace("+", ""));

// Only the profile comes from here, so an entry of another shape costs the name
// and the username, never the event. Meta leaves the wa_id out for Contacts
// who hide their number, and a batch shares the array between its events.
const contactsSchema = z
  .array(
    z
      .object({
        wa_id: z.string().optional(),
        user_id: z.string().optional(),
        profile: z
          .object({ name: z.string().optional().catch(undefined), username: usernameSchema })
          .optional()
          .catch(undefined),
      })
      .nullable()
      .catch(null),
  )
  .optional()
  .catch(undefined);

type Addresses = { phone: string | null; bsuid: string | null };

const readProfile = (contacts: z.infer<typeof contactsSchema>, { phone, bsuid }: Addresses) =>
  contacts?.find(
    (candidate) =>
      candidate &&
      ((phone !== null && candidate.wa_id === phone) ||
        (bsuid !== null && candidate.user_id === bsuid)),
  )?.profile;

// Null when the event names the Contact by neither.
const readAddresses = (phone: string | undefined, bsuid: string | undefined): Addresses | null =>
  phone || bsuid ? { phone: phone ?? null, bsuid: bsuid ?? null } : null;

const inboundMessageEventSchema = z.object({
  field: z.literal("messages"),
  value: z.object({
    contacts: contactsSchema,
    messages: z.tuple([
      z.looseObject({
        from: waIdSchema.optional(),
        from_user_id: optionalBsuidSchema,
        id: z.string().min(1),
        timestamp: timestampSchema,
        type: z.string().min(1),
        text: textSchema.optional(),
        ...notInGroup,
      }),
    ]),
  }),
});

const mediaTypeSchema = z.enum(["audio", "image", "video", "document", "sticker", "unsupported"]);
const captionSchema = z.object({ caption: z.string().optional() });

// A live message's kind and text: a text's body, or a media caption. Media
// content is never fetched or retained. Null for a message that is about
// another one, a notice from WhatsApp itself (`system`), or a text without a
// body.
const readContent = (
  item: { type: string; text?: { body: string } } & Record<string, unknown>,
): Pick<InboundMessage, "type" | "text"> | null => {
  if (referencingTypes.has(item.type) || item.type === "system") return null;
  if (item.type === "text") return item.text ? { type: "text", text: item.text.body } : null;
  const type = mediaTypeSchema.catch("unsupported").parse(item.type);
  const media = captionSchema.safeParse(item[item.type]);
  return {
    type,
    text: type !== "audio" && media.success ? media.data.caption?.trim() || null : null,
  };
};

// What a message tells: Meta names the username of whoever has one, so none
// means it is gone (null), and an unreadable one means nothing (undefined).
const clearedUsername = (username: string | null | undefined) =>
  username === undefined ? null : (username ?? undefined);

// The Contact's live message.
export const readInboundMessage = (payload: unknown): InboundMessage | null => {
  const parsed = inboundMessageEventSchema.safeParse(payload);
  if (!parsed.success) return null;
  const [inbound] = parsed.data.value.messages;
  const content = readContent(inbound);
  const addresses = readAddresses(inbound.from, inbound.from_user_id);
  if (!content || !addresses) return null;
  const profile = readProfile(parsed.data.value.contacts, addresses);
  return {
    wamid: inbound.id,
    from: addresses.phone,
    bsuid: addresses.bsuid,
    username: profile && clearedUsername(profile.username),
    profileName: profile?.name ?? null,
    ...content,
    sentAt: inbound.timestamp,
  };
};

const statusEventSchema = z.object({
  field: z.literal("messages"),
  value: z.object({
    statuses: z.tuple([
      z.object({
        id: z.string().min(1),
        status: z.enum(["sent", "delivered", "read", "failed"]),
        // Why Meta could not deliver it; only a failed status carries it.
        errors: z
          .array(z.object({ code: z.number().int() }))
          .optional()
          .catch(undefined),
      }),
    ]),
  }),
});

// The delivery status of a sent message an inbox event carries, if any.
export const readMessageStatus = (payload: unknown): MessageStatusUpdate | null => {
  const parsed = statusEventSchema.safeParse(payload);
  if (!parsed.success) return null;
  const [{ id, status, errors }] = parsed.data.value.statuses;
  return {
    wamid: id,
    status,
    failureCode: status === "failed" ? (errors?.[0]?.code ?? null) : null,
  };
};

const statusRecipientSchema = z.object({
  field: z.literal("messages"),
  value: z.object({
    statuses: z.tuple([
      z.object({
        timestamp: timestampSchema,
        recipient_id: recipientIdSchema,
        recipient_user_id: bsuidSchema,
      }),
    ]),
  }),
});

// Whom a delivery status says the message went to, when it names them both by
// phone and by BSUID. Read apart from the status, which needs neither.
export const readStatusRecipient = (payload: unknown) => {
  const parsed = statusRecipientSchema.safeParse(payload);
  if (!parsed.success) return null;
  const [{ recipient_id: phone, recipient_user_id: bsuid, timestamp }] = parsed.data.value.statuses;
  return { phone, bsuid, seenAt: timestamp };
};

const messageEchoEventSchema = z.object({
  field: z.literal("smb_message_echoes"),
  value: z.object({
    contacts: contactsSchema,
    message_echoes: z.tuple([
      z.looseObject({
        // Meta's reference shows the recipient both with and without "+".
        to: recipientIdSchema.optional(),
        to_user_id: optionalBsuidSchema,
        id: z.string().min(1),
        timestamp: timestampSchema,
        type: z.string().min(1),
        text: textSchema.optional(),
        ...notInGroup,
      }),
    ]),
  }),
});

// The message a Member sent from the WhatsApp Business app that an inbox
// event echoes, if any: a text or media of any kind, but never a system
// notice, nor an edit, revoke or reaction, which are about another message.
export const readMessageEcho = (payload: unknown): MessageEcho | null => {
  const parsed = messageEchoEventSchema.safeParse(payload);
  if (!parsed.success) return null;
  const [echo] = parsed.data.value.message_echoes;
  const content = readContent(echo);
  const addresses = readAddresses(echo.to, echo.to_user_id);
  return (
    content &&
    addresses && {
      wamid: echo.id,
      to: addresses.phone,
      bsuid: addresses.bsuid,
      username: readProfile(parsed.data.value.contacts, addresses)?.username ?? undefined,
      ...content,
      sentAt: echo.timestamp,
    }
  );
};

const changeEnvelope = { id: z.string().min(1), timestamp: timestampSchema, ...notInGroup };

const changeSchema = z.discriminatedUnion("type", [
  z.object({
    ...changeEnvelope,
    type: z.literal("edit"),
    // Edits to media captions are not shown yet.
    edit: z.object({
      original_message_id: z.string().min(1),
      message: z.object({ type: z.literal("text"), text: textSchema }),
    }),
  }),
  z.object({
    ...changeEnvelope,
    type: z.literal("revoke"),
    revoke: z.object({ original_message_id: z.string().min(1) }),
  }),
]);

// The Contact changes their inbound messages; the app, the Tenant's outbound ones.
const messageChangeEventSchema = z.union([
  z
    .object({
      field: z.literal("messages"),
      value: z.object({
        messages: z.tuple([
          changeSchema.and(
            z.object({ from: waIdSchema.optional(), from_user_id: optionalBsuidSchema }),
          ),
        ]),
      }),
    })
    .transform(({ value }) => ({
      direction: "inbound" as const,
      addresses: readAddresses(value.messages[0].from, value.messages[0].from_user_id),
      change: value.messages[0],
    })),
  z
    .object({
      field: z.literal("smb_message_echoes"),
      value: z.object({
        message_echoes: z.tuple([
          changeSchema.and(
            z.object({ to: recipientIdSchema.optional(), to_user_id: optionalBsuidSchema }),
          ),
        ]),
      }),
    })
    .transform(({ value }) => ({
      direction: "outbound" as const,
      addresses: readAddresses(value.message_echoes[0].to, value.message_echoes[0].to_user_id),
      change: value.message_echoes[0],
    })),
]);

// The Contact's edit or revoke of their message, or an app edit or revoke of
// the Tenant's, that an inbox event carries, if any.
export const readMessageChange = (payload: unknown): MessageChange | null => {
  const parsed = messageChangeEventSchema.safeParse(payload);
  if (!parsed.success) return null;
  const { direction, addresses, change } = parsed.data;
  if (!addresses) return null;
  const event = { wamid: change.id, direction, ...addresses, changedAt: change.timestamp };
  return change.type === "edit"
    ? {
        ...event,
        originalWamid: change.edit.original_message_id,
        kind: "edit",
        text: change.edit.message.text.body,
      }
    : { ...event, originalWamid: change.revoke.original_message_id, kind: "revoke" };
};

// How far an app message had got when history was shared. A pending one
// shows no status rather than one the platform is still sending.
const historyStatuses = {
  PENDING: null,
  SENT: "sent",
  DELIVERED: "delivered",
  READ: "read",
  PLAYED: "read",
  ERROR: "failed",
} as const;

const historyMessageSchema = z.object({
  from: waIdSchema.optional(),
  from_user_id: optionalBsuidSchema,
  id: z.string().min(1),
  timestamp: timestampSchema,
  type: z.literal("text"),
  text: textSchema,
  history_context: z
    .object({ status: z.enum(Object.keys(historyStatuses) as (keyof typeof historyStatuses)[]) })
    .optional(),
  ...notInGroup,
});

const historyEventSchema = z.object({
  field: z.literal("history"),
  value: z.object({
    metadata: z.object({ display_phone_number: z.string() }).optional().catch(undefined),
    history: z.tuple([
      z.union([
        // Any error means the history will not arrive, 2593109 being the
        // business declining to share it.
        z
          .object({ errors: z.array(z.object({ code: z.number() })).min(1) })
          .transform(() => ({ declined: true as const })),
        z
          .object({
            // A thread's id is the Contact's wa_id, if they do not hide it; groups
            // are not threads with a Contact.
            threads: z.tuple([
              z.object({
                id: waIdSchema.optional(),
                context: z
                  .object({ user_id: optionalBsuidSchema, username: usernameSchema })
                  .optional()
                  .catch(undefined),
                messages: z.array(z.unknown()),
              }),
            ]),
          })
          .transform(({ threads: [thread] }) => ({ declined: false as const, thread })),
      ]),
    ]),
  }),
});

// One Contact's part of a shared app history chunk, keeping only the text
// messages the inbox shows; or whether the business declined to share it.
export const readHistory = (
  payload: unknown,
): { declined: true } | { declined: false; history: ImportedHistory } | null => {
  const parsed = historyEventSchema.safeParse(payload);
  if (!parsed.success) return null;
  const [history] = parsed.data.value.history;
  if (history.declined) return history;
  const { id, context, messages } = history.thread;
  const business = parsed.data.value.metadata?.display_phone_number.replace(/\D/g, "");
  const addresses = readAddresses(id, context?.user_id);
  if (!addresses) return null;
  return {
    declined: false,
    history: {
      ...addresses,
      username: context?.username ?? undefined,
      messages: messages.flatMap((candidate) => {
        const parsedMessage = historyMessageSchema.safeParse(candidate);
        if (!parsedMessage.success) return [];
        const { from, from_user_id, id, timestamp, text, history_context } = parsedMessage.data;
        // The Contact's own messages come from the thread's wa_id. Without one,
        // they are those that do not come from the business, which never hides
        // its number. The BSUID does not tell: Meta may set it on either side's.
        if (!from && from_user_id !== addresses.bsuid) return [];
        if (from && !addresses.phone && !business) return [];
        const inbound = !from || (addresses.phone ? from === addresses.phone : from !== business);
        return [
          {
            wamid: id,
            direction: inbound ? ("inbound" as const) : ("outbound" as const),
            status: inbound ? null : historyStatuses[history_context?.status ?? "PENDING"],
            text: text.body,
            sentAt: timestamp,
          },
        ];
      }),
    },
  };
};

const appContactEventSchema = z.object({
  field: z.literal("smb_app_state_sync"),
  value: z.object({
    state_sync: z.tuple([
      z.discriminatedUnion("action", [
        z.object({
          type: z.literal("contact"),
          action: z.literal("add"),
          contact: z.object({
            phone_number: z.string().optional(),
            user_id: optionalBsuidSchema,
            username: usernameSchema,
            full_name: z.string().optional(),
            first_name: z.string().optional(),
          }),
          metadata: z.object({ timestamp: appTimestampSchema }),
        }),
        z.object({
          type: z.literal("contact"),
          action: z.literal("remove"),
          contact: z.object({
            phone_number: z.string().optional(),
            user_id: optionalBsuidSchema,
            username: usernameSchema,
          }),
          metadata: z.object({ timestamp: appTimestampSchema }),
        }),
      ]),
    ]),
  }),
});

// A Contact added, edited or removed in the WhatsApp Business app's
// contacts, if the inbox event carries one.
export const readAppContact = (payload: unknown): AppContact | null => {
  const parsed = appContactEventSchema.safeParse(payload);
  if (!parsed.success) return null;
  const [change] = parsed.data.value.state_sync;
  const phone = waIdSchema
    .optional()
    .safeParse(change.contact.phone_number?.replace(/^\+/, "") || undefined);
  const addresses = phone.success ? readAddresses(phone.data, change.contact.user_id) : null;
  if (!addresses) return null;
  const name =
    change.action === "add"
      ? (change.contact.full_name ?? change.contact.first_name)?.trim() || null
      : null;
  return {
    ...addresses,
    username: change.contact.username ?? undefined,
    name,
    changedAt: change.metadata.timestamp,
  };
};

const numberChangeEventSchema = z.object({
  field: z.literal("messages"),
  value: z.object({
    messages: z.tuple([
      z.object({
        timestamp: timestampSchema,
        type: z.literal("system"),
        system: z.object({
          type: z.enum(["user_changed_number", "user_changed_user_id"]),
          previous_user_id: bsuidSchema,
          user_id: bsuidSchema,
          wa_id: recipientIdSchema.optional(),
        }),
        ...notInGroup,
      }),
    ]),
  }),
});

// WhatsApp's notice that a Contact changed their number, if it names the BSUID
// they had: the only sure way to tell whose it was.
export const readNumberChange = (payload: unknown): Omit<NumberChange, "receivedAt"> | null => {
  const parsed = numberChangeEventSchema.safeParse(payload);
  if (!parsed.success) return null;
  const [{ system, timestamp }] = parsed.data.value.messages;
  return {
    previousBsuid: system.previous_user_id,
    bsuid: system.user_id,
    phone: system.wa_id ?? null,
    changedAt: timestamp,
  };
};

// A message or echo the product ignores on purpose, whoever it is from: it
// names a group, reacts to a message, edits a media caption, or is a notice
// from WhatsApp itself that changes nothing (#278).
const ignoredItemSchema = z.union([
  z.object({ group_id: z.string().min(1) }),
  z.object({ type: z.enum(["reaction", "system"]) }),
  z.object({
    type: z.literal("edit"),
    edit: z.object({ message: z.object({ type: z.enum(["image", "video", "document"]) }) }),
  }),
]);

const ignoredEventSchema = z.discriminatedUnion("field", [
  z.object({
    field: z.literal("messages"),
    value: z.object({ messages: z.tuple([ignoredItemSchema]) }),
  }),
  z.object({
    field: z.literal("smb_message_echoes"),
    value: z.object({ message_echoes: z.tuple([ignoredItemSchema]) }),
  }),
  z.object({
    field: z.literal("history"),
    // A group's thread, or the media of an imported message: it arrives
    // apart from its thread, and only texts are imported.
    value: z.union([
      z.object({
        history: z.tuple([
          z.object({ threads: z.tuple([z.object({ id: z.string().endsWith("@g.us") })]) }),
        ]),
      }),
      z.object({ messages: z.array(z.unknown()).min(1) }),
    ]),
  }),
]);

// Whether the product ignores the event on purpose, rather than because it
// does not understand it. Asked only about an event no reader above reads.
export const isIgnoredOnPurpose = (payload: unknown) =>
  ignoredEventSchema.safeParse(payload).success;

const messageCarryingEventSchema = z.discriminatedUnion("field", [
  z.object({
    field: z.literal("messages"),
    value: z.object({ messages: z.array(z.unknown()).min(1) }),
  }),
  z.object({
    field: z.literal("smb_message_echoes"),
    value: z.object({ message_echoes: z.array(z.unknown()).min(1) }),
  }),
]);

// Whether the event carries something a Contact or the app sent, so that not
// understanding it may lose a message or a Handoff.
export const carriesMessage = (payload: unknown) =>
  messageCarryingEventSchema.safeParse(payload).success;

// The WABA an event names: Meta's entry id, kept on every split event.
export const readWabaId = (payload: unknown) => {
  const parsed = z.object({ wabaId: z.string().min(1) }).safeParse(payload);
  return parsed.success ? parsed.data.wabaId : null;
};

// `account_update` events that end the app's access to the number: the
// business removed the partner or uninstalled the app, deleted the WABA, or
// moved its number off the Cloud API.
const removalEvents = new Set([
  "PARTNER_REMOVED",
  "PARTNER_APP_UNINSTALLED",
  "ACCOUNT_DELETED",
  "ACCOUNT_OFFBOARDED",
]);

// `account_update` events Meta documents that never change whether the Bot
// can reply. A restriction or ban state not listed here is read below.
const knownAccountEvents = new Set([
  "ACCOUNT_RECONNECTED",
  "ACCOUNT_VIOLATION",
  "AUTH_INTL_PRICE_ELIGIBILITY_UPDATE",
  "BUSINESS_PRIMARY_LOCATION_COUNTRY_UPDATE",
  "MM_LITE_TERMS_SIGNED",
  "PARTNER_ADDED",
  "PARTNER_APP_INSTALLED",
  "PARTNER_CLIENT_CERTIFICATION_STATUS_UPDATE",
  "VERIFIED_ACCOUNT",
  "VOLUME_BASED_PRICING_TIER_UPDATE",
]);

// Meta's Unix timestamp in seconds, as a number or a string.
const expirationSchema = z
  .union([z.number().int().positive(), z.string().regex(/^\d{1,12}$/)])
  .transform((seconds) => new Date(Number(seconds) * 1000));

const accountUpdateEventSchema = z.object({
  field: z.literal("account_update"),
  value: z.looseObject({
    event: z.string().min(1),
    ban_info: z
      .object({ waba_ban_state: z.union([z.string(), z.array(z.string())]) })
      .optional()
      .catch(undefined),
    restriction_info: z
      .array(z.object({ restriction_type: z.string(), expiration: expirationSchema.optional() }))
      .optional()
      .catch(undefined),
  }),
});

// What an `account_update` event means for the Channel: an update to apply,
// "known" for a documented event that changes nothing, or null for an event
// the platform does not know, which stays inspectable as unsupported.
export const readAccountUpdate = (payload: unknown): AccountUpdate | "known" | null => {
  const parsed = accountUpdateEventSchema.safeParse(payload);
  if (!parsed.success) return null;
  const { event, ban_info: ban, restriction_info: restrictions } = parsed.data.value;
  if (removalEvents.has(event)) return { kind: "removed" };
  if (knownAccountEvents.has(event)) return "known";
  if (event === "DISABLED_UPDATE") {
    const states = [ban?.waba_ban_state ?? []].flat();
    if (states.includes("DISABLE")) return { kind: "banned" };
    if (states.includes("REINSTATE")) return { kind: "reinstated" };
    // A ban only scheduled still lets the number send.
    return states.includes("SCHEDULE_FOR_DISABLE") ? "known" : null;
  }
  if (event === "ACCOUNT_RESTRICTION") {
    if (!restrictions) return null;
    // Only a block on replying to Contacts stops the Bot; it never starts
    // conversations or adds numbers.
    const replies = restrictions.find(
      ({ restriction_type: type }) => type === "RESTRICTED_CUSTOMER_INITIATED_MESSAGING",
    );
    return replies ? { kind: "restricted", until: replies.expiration ?? null } : "known";
  }
  return null;
};
