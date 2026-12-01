import { createHmac } from "node:crypto";
import type { WebhookInbox } from "@/modules/webhook-inbox";
import type { TestJobQueue } from "@/test/support/job-queue";

// Synthetic Meta webhook deliveries. Never commit real Contact payloads.

export const metaAppSecret = "test-app-secret";

export const signMetaDelivery = (body: string, secret = metaAppSecret) =>
  `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;

type Metadata = { phoneNumberId: string };

export const textMessageChange = ({
  phoneNumberId,
  wamid,
  from = "5511988887777",
  bsuid,
  username,
  name = "Maria Teste",
  body = "Olá, vocês abrem sábado?",
  timestamp = "1792497600",
}: Metadata & {
  wamid: string;
  // Null hides the Contact's phone number, as Meta does for some usernames.
  from?: string | null;
  bsuid?: string;
  username?: string;
  name?: string;
  body?: string;
  timestamp?: string;
}) => ({
  field: "messages",
  value: {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "5511999990000", phone_number_id: phoneNumberId },
    contacts: [
      {
        profile: { name, ...(username && { username }) },
        ...(from !== null && { wa_id: from }),
        ...(bsuid && { user_id: bsuid }),
      },
    ],
    messages: [
      {
        ...(from !== null && { from }),
        ...(bsuid && { from_user_id: bsuid }),
        id: wamid,
        timestamp,
        type: "text",
        text: { body },
      },
    ],
  },
});

export const mediaMessageChange = ({
  type,
  caption,
  duration,
  ...input
}: Parameters<typeof textMessageChange>[0] & {
  type: string;
  caption?: string;
  duration?: number;
}) => {
  const change = textMessageChange(input);
  const [original] = change.value.messages;
  return {
    ...change,
    value: {
      ...change.value,
      messages: [
        {
          ...(original.from && { from: original.from }),
          ...(original.from_user_id && { from_user_id: original.from_user_id }),
          id: original.id,
          timestamp: original.timestamp,
          type,
          [type]: {
            id: "synthetic-media-id",
            mime_type: "application/octet-stream",
            sha256: "synthetic-media-hash",
            caption,
            duration,
            voice: type === "audio",
          },
        },
      ],
    },
  };
};

export const statusChange = ({
  phoneNumberId,
  wamid,
  status,
  timestamp = "1792497700",
  recipient = "5511988887777",
  bsuid,
  errorCode,
}: Metadata & {
  wamid: string;
  status: "sent" | "delivered" | "read" | "failed";
  timestamp?: string;
  recipient?: string;
  bsuid?: string;
  // Meta's error for a failed status.
  errorCode?: number;
}) => ({
  field: "messages",
  value: {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "5511999990000", phone_number_id: phoneNumberId },
    statuses: [
      {
        id: wamid,
        status,
        timestamp,
        recipient_id: recipient,
        ...(bsuid && { recipient_user_id: bsuid }),
        ...(errorCode && {
          errors: [{ code: errorCode, title: "Message undeliverable", message: "Undeliverable" }],
        }),
      },
    ],
  },
});

// An edit or revoke of an earlier message, by the Contact or, echoed, by the
// business in the WhatsApp Business app. The event has its own wamid and names
// the original; it reuses the original's wamid unless told otherwise.
export const referencingChange = ({
  phoneNumberId,
  wamid,
  originalWamid = wamid,
  type,
  by = "contact",
  phone = "5511988887777",
  bsuid,
  body = "Olá, editado",
  timestamp = "1792497900",
}: Metadata & {
  wamid: string;
  originalWamid?: string;
  type: "edit" | "revoke";
  by?: "contact" | "app";
  // The Contact's wa_id: who sent it, or whom the app sent it to.
  phone?: string | null;
  bsuid?: string;
  body?: string;
  timestamp?: string;
}) => {
  const event = {
    id: wamid,
    timestamp,
    type,
    [type]:
      type === "edit"
        ? { original_message_id: originalWamid, message: { type: "text", text: { body } } }
        : { original_message_id: originalWamid },
  };
  const metadata = { display_phone_number: "5511999990000", phone_number_id: phoneNumberId };
  return by === "contact"
    ? {
        field: "messages",
        value: {
          messaging_product: "whatsapp",
          metadata,
          messages: [
            {
              ...(phone !== null && { from: phone }),
              ...(bsuid && { from_user_id: bsuid }),
              ...event,
            },
          ],
        },
      }
    : {
        field: "smb_message_echoes",
        value: {
          messaging_product: "whatsapp",
          metadata,
          message_echoes: [
            {
              from: "5511999990000",
              ...(phone !== null && { to: phone }),
              ...(bsuid && { to_user_id: bsuid }),
              ...event,
            },
          ],
        },
      };
};

// The Contact's reaction to an earlier message; an empty emoji removes it.
export const reactionChange = ({
  phoneNumberId,
  wamid,
  reactedWamid,
  from = "5511988887777",
  emoji = "👍",
  timestamp = "1792497900",
}: Metadata & {
  wamid: string;
  reactedWamid: string;
  from?: string;
  emoji?: string;
  timestamp?: string;
}) => ({
  field: "messages",
  value: {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "5511999990000", phone_number_id: phoneNumberId },
    contacts: [{ profile: { name: "Maria Teste" }, wa_id: from }],
    messages: [
      {
        from,
        id: wamid,
        timestamp,
        type: "reaction",
        reaction: { message_id: reactedWamid, emoji },
      },
    ],
  },
});

// A notice WhatsApp itself sends about a Contact, such as a new phone number,
// delivered as if it were one of their messages.
export const systemMessageChange = ({
  phoneNumberId,
  wamid,
  from = "5511988887777",
  bsuid,
  previousBsuid,
  timestamp = "1792497900",
}: Metadata & {
  wamid: string;
  // Null hides both numbers.
  from?: string | null;
  // The Contact's new BSUID, and the one it replaces.
  bsuid?: string;
  previousBsuid?: string;
  timestamp?: string;
}) => ({
  field: "messages",
  value: {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "5511999990000", phone_number_id: phoneNumberId },
    messages: [
      {
        ...(from !== null && { from }),
        id: wamid,
        timestamp,
        type: "system",
        system: {
          ...(from !== null
            ? {
                body: `User A changed from ${from} to 5511977776666`,
                wa_id: "5511977776666",
                type: "user_changed_number",
              }
            : {
                body: `User changed from ${previousBsuid} to ${bsuid}`,
                type: "user_changed_user_id",
              }),
          ...(bsuid && { user_id: bsuid }),
          ...(previousBsuid && { previous_user_id: previousBsuid }),
        },
      },
    ],
  },
});

// A message the business sent from the WhatsApp Business app or a companion
// device, echoed to the platform through coexistence. A media echo carries
// Meta's media id and, when the Member wrote one, a caption.
export const messageEchoChange = ({
  phoneNumberId,
  wamid,
  to = "5511988887777",
  bsuid,
  type = "text",
  body = "Abrimos sim, das 9h às 13h.",
  caption,
  timestamp = "1792497800",
}: Metadata & {
  wamid: string;
  to?: string | null;
  bsuid?: string;
  type?: string;
  body?: string;
  caption?: string;
  timestamp?: string;
}) => ({
  field: "smb_message_echoes",
  value: {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "5511999990000", phone_number_id: phoneNumberId },
    message_echoes: [
      {
        from: "5511999990000",
        ...(to !== null && { to }),
        ...(bsuid && { to_user_id: bsuid }),
        id: wamid,
        timestamp,
        type,
        [type]:
          type === "text"
            ? { body }
            : { id: `media-${wamid}`, mime_type: "application/octet-stream", caption },
      },
    ],
  },
});

export const metaDelivery = (...changes: { field: string; value: unknown }[]) =>
  JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "200", changes }] });

// A change to a whole WhatsApp Business Account. It names the WABA (the entry
// id) and no phone number id.
export const accountUpdateDelivery = (wabaId: string, value: Record<string, unknown>) =>
  JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: wabaId, time: 1792497600, changes: [{ field: "account_update", value }] }],
  });

type HistoryMessage = {
  wamid: string;
  // The Contact's wa_id for their messages, the business number otherwise.
  // Null while the Contact hides their number.
  from: string | null;
  timestamp: string;
  body?: string;
  type?: string;
  status?: "SENT" | "DELIVERED" | "READ" | "PLAYED" | "ERROR" | "PENDING";
  groupId?: string;
};

// One chunk of the WhatsApp Business app's history, shared after onboarding.
export const historyChange = ({
  phoneNumberId,
  phase = 0,
  chunkOrder = 1,
  progress = 100,
  threads,
}: Metadata & {
  phase?: 0 | 1 | 2;
  chunkOrder?: number;
  progress?: number;
  threads: { id: string | null; bsuid?: string; messages: HistoryMessage[] }[];
}) => ({
  field: "history",
  value: {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "5511999990000", phone_number_id: phoneNumberId },
    history: [
      {
        metadata: { phase, chunk_order: chunkOrder, progress },
        threads: threads.map(({ id, bsuid, messages }) => ({
          ...(id !== null && { id }),
          ...(bsuid && { context: { ...(id !== null && { wa_id: id }), user_id: bsuid } }),
          messages: messages.map(
            ({
              wamid,
              from,
              timestamp,
              body = "Mensagem antiga",
              type = "text",
              status = "READ",
              groupId,
            }) => ({
              ...(from !== null && { from }),
              ...(from === id ? bsuid && { from_user_id: bsuid } : id !== null && { to: id }),
              id: wamid,
              timestamp,
              type,
              ...(type === "text" ? { text: { body } } : {}),
              ...(groupId ? { group_id: groupId } : {}),
              history_context: { status },
            }),
          ),
        })),
      },
    ],
  },
});

// The business turned history sharing off in the WhatsApp Business app.
export const historyDeclinedChange = ({
  phoneNumberId,
  code = 2593109,
}: Metadata & { code?: number }) => ({
  field: "history",
  value: {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "5511999990000", phone_number_id: phoneNumberId },
    history: [
      {
        errors: [
          {
            code,
            title: "History sync is turned off by the business from the WhatsApp Business App",
            message: "History sync is turned off by the business from the WhatsApp Business App",
            error_data: {
              details: "History sync is turned off by the business from the WhatsApp Business App",
            },
          },
        ],
      },
    ],
  },
});

// Contacts saved in the WhatsApp Business app, added, edited or removed.
export const contactSyncChange = ({
  phoneNumberId,
  contacts,
}: Metadata & {
  contacts: {
    phone: string | null;
    bsuid?: string;
    fullName?: string;
    firstName?: string;
    action?: "add" | "remove";
    timestamp?: string;
  }[];
}) => ({
  field: "smb_app_state_sync",
  value: {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "5511999990000", phone_number_id: phoneNumberId },
    state_sync: contacts.map(
      ({ phone, bsuid, fullName, firstName, action = "add", timestamp = "1792497600" }) => ({
        type: "contact",
        contact:
          action === "add"
            ? {
                full_name: fullName,
                first_name: firstName ?? fullName?.split(" ")[0],
                ...(phone !== null && { phone_number: phone }),
                ...(bsuid && { user_id: bsuid }),
              }
            : { ...(phone !== null && { phone_number: phone }), ...(bsuid && { user_id: bsuid }) },
        action,
        metadata: { timestamp },
      }),
    ),
  },
});

// Meta delivers the changes in one signed request, and every job it queued runs.
export const deliverChanges = async (
  inbox: Pick<WebhookInbox, "receive" | "process">,
  queue: Pick<TestJobQueue, "take">,
  ...changes: Parameters<typeof metaDelivery>
) => {
  const body = metaDelivery(...changes);
  await inbox.receive({ body, signature: signMetaDelivery(body) });
  for (const job of queue.take()) await inbox.process(job.inboxEventId);
};
