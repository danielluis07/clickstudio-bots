import { and, desc, eq, ilike, inArray, like, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Database } from "@/db/database";
import {
  botReturnEvent,
  contact,
  conversation,
  handoffEvent,
  member,
  message,
  user,
} from "@/db/schema";
import { contactReachable } from "@/modules/conversations/bot-eligibility";
import { botReplyingUntil } from "@/modules/conversations/bot-replying";
import { recordSentWamid } from "@/modules/conversations/echoes";
import { handOff } from "@/modules/conversations/handoff";
import { currentText, editedAt, revokedAt } from "@/modules/conversations/message-text";
import type { TenantScope } from "@/modules/tenancy";
import type { ContactRecipient } from "@/modules/conversations/whatsapp-sender";
import type { ChannelRoute } from "@/modules/channels";
import type { ContactDetails } from "@/modules/conversations/contact-details";
import { hourMs } from "@/platform/time";

// Where a message to the Contact goes: the phone while it has one. Null when
// nothing can be sent to it (ADR 0013).
export const recipientOf = ({
  phone,
  bsuid,
}: {
  phone: string | null;
  bsuid: string | null;
}): ContactRecipient | null => (phone ? { to: phone } : bsuid ? { recipient: bsuid } : null);

// Matches the Contact name a Member gave, the name saved in the WhatsApp
// Business app, the WhatsApp profile name, the username, with or without "@",
// or the phone digits, so "(21) 98888-7777" finds 5521988887777. Never the
// BSUID, which Members do not see.
const matchesSearch = (search: string) => {
  const term = search.trim();
  if (!term) return undefined;
  const contains = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;
  const pattern = contains(term);
  const username = term.replace(/^@/, "");
  const digits = term.replace(/\D/g, "");
  const phoneShaped = digits && /^[\d\s()+.-]+$/.test(term);
  return or(
    ilike(contact.name, pattern),
    ilike(contact.appName, pattern),
    ilike(contact.profileName, pattern),
    username ? ilike(contact.username, contains(username)) : undefined,
    phoneShaped ? like(contact.phone, `%${digits}%`) : undefined,
  );
};

export type ConversationCursor = { lastMessageAt: Date; id: string };
export type MessageCursor = { sentAt: Date; id: string };

// How many of a Conversation's latest Handoffs and returns to the Bot the
// thread receives.
export const handoffHistoryLimit = 100;

const contactFields = {
  id: contact.id,
  phone: contact.phone,
  username: contact.username,
  profileName: contact.profileName,
  appName: contact.appName,
  name: contact.name,
};

// The Contact panel also shows and edits the other details.
const contactPanelFields = {
  ...contactFields,
  email: contact.email,
  city: contact.city,
  need: contact.need,
};

// WhatsApp lets a business reply freely for 24 hours after the Contact's
// latest message. The one definition, shared by the dashboard and the Bot:
// only the Contact's live messages open it; imported history never does.
export const serviceWindowHours = 24;

// A service window is open at `now` if a live Contact message was sent after this.
export const serviceWindowCutoff = (now: Date) =>
  new Date(now.getTime() - serviceWindowHours * hourMs);

const opensServiceWindow = () => sql`${message.conversationId} = ${conversation.id}
  and ${message.origin} = 'contact' and not ${message.imported}`;

// When the Conversation's service window closes; null until the Contact has
// written live, since the window never opens otherwise.
const serviceWindowClosesAt = () =>
  sql`(select max(${message.sentAt}) + make_interval(hours => ${serviceWindowHours})
    from ${message} where ${opensServiceWindow()})`.mapWith(message.sentAt) as SQL<Date | null>;

// Whether the Conversation's service window is open at `now`.
export const serviceWindowOpen = (now: Date) => sql`exists(
  select 1 from ${message} where ${opensServiceWindow()}
  and ${message.sentAt} > ${serviceWindowCutoff(now).toISOString()}::timestamptz
)`;

// Rows after the cursor in (time, id) descending order. Timestamps come from
// JS dates, so millisecond precision loses nothing.
const before = (time: AnyPgColumn, id: AnyPgColumn, cursor: { at: Date; id: string } | null) =>
  cursor
    ? sql`(${time}, ${id}) < (${cursor.at.toISOString()}::timestamptz, ${cursor.id})`
    : undefined;

// The Conversation's latest message, which the list previews. The subquery's
// own `message` shadows the joined one, so it reads every message of the
// row's Conversation.
const latestMessageId = () =>
  sql<string | null>`(select ${message.id} from ${message}
    where ${message.conversationId} = ${conversation.id}
    order by ${message.sentAt} desc, ${message.id} desc limit 1)`;

// Fetches one row past the page to learn whether another page follows.
const toPage = <Row, Cursor>(rows: Row[], limit: number, cursorOf: (row: Row) => Cursor) => {
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  return { page, nextCursor: hasMore ? cursorOf(page[page.length - 1]) : null };
};

// What Members see and change in the inbox: every query is bound to the
// scope's Tenant, whatever Conversation or Contact id the caller passes.
export const createConversationRepository = (db: Database, scope: TenantScope | ChannelRoute) => {
  const getConversation = async (conversationId: string) => {
    const [found] = await db
      .select({
        id: conversation.id,
        channelId: conversation.channelId,
        owner: conversation.owner,
        handoffReason: conversation.handoffReason,
        waiting: conversation.waiting,
        contact: contactPanelFields,
        // False once nothing can be sent to the Contact: read-only.
        reachable: contactReachable,
        serviceWindowClosesAt: serviceWindowClosesAt(),
        botReplyingUntil: botReplyingUntil(scope),
      })
      .from(conversation)
      .innerJoin(contact, eq(contact.id, conversation.contactId))
      .where(and(eq(conversation.id, conversationId), eq(conversation.tenantId, scope.tenantId)));
    return found ?? null;
  };

  return {
    getConversation,

    // Apart from what Members see: it may be the BSUID.
    async findRecipient(conversationId: string) {
      const [found] = await db
        .select({ phone: contact.phone, bsuid: contact.bsuid })
        .from(conversation)
        .innerJoin(contact, eq(contact.id, conversation.contactId))
        .where(and(eq(conversation.id, conversationId), eq(conversation.tenantId, scope.tenantId)));
      return found ? recipientOf(found) : null;
    },

    // With `waiting`, only those on the waiting list for the team.
    async listConversations({
      search = "",
      waiting = false,
      cursor = null,
      limit = 30,
    }: {
      search?: string;
      waiting?: boolean;
      cursor?: ConversationCursor | null;
      limit?: number;
    } = {}) {
      const rows = await db
        .select({
          id: conversation.id,
          channelId: conversation.channelId,
          owner: conversation.owner,
          handoffReason: conversation.handoffReason,
          waiting: conversation.waiting,
          contact: contactFields,
          lastMessageAt: conversation.lastMessageAt,
          botReplyingUntil: botReplyingUntil(scope),
          messageType: message.type,
          messageText: currentText,
          revokedAt,
        })
        .from(conversation)
        .innerJoin(contact, eq(contact.id, conversation.contactId))
        .leftJoin(message, eq(message.id, latestMessageId()))
        .where(
          and(
            eq(conversation.tenantId, scope.tenantId),
            matchesSearch(search),
            waiting ? eq(conversation.waiting, true) : undefined,
            before(
              conversation.lastMessageAt,
              conversation.id,
              cursor && { at: cursor.lastMessageAt, id: cursor.id },
            ),
          ),
        )
        .orderBy(desc(conversation.lastMessageAt), desc(conversation.id))
        .limit(limit + 1);
      const { page, nextCursor } = toPage(rows, limit, (row): ConversationCursor => ({
        lastMessageAt: row.lastMessageAt,
        id: row.id,
      }));
      return {
        conversations: page.map(({ messageType, messageText, revokedAt, ...row }) => ({
          ...row,
          // Null only for a Conversation with no message yet.
          lastMessage: messageType
            ? { type: messageType, text: messageText, revoked: revokedAt !== null }
            : null,
        })),
        nextCursor,
      };
    },

    // The latest messages in the order they were sent; the cursor pages back to
    // older ones. Null when the Conversation is not the Tenant's.
    async listMessages(
      conversationId: string,
      {
        cursor = null,
        limit = 50,
        messageIds,
      }: {
        cursor?: MessageCursor | null;
        limit?: number;
        messageIds?: string[];
      } = {},
    ) {
      if (!(await getConversation(conversationId))) return null;
      const rows = await db
        .select({
          id: message.id,
          wamid: message.wamid,
          direction: message.direction,
          origin: message.origin,
          // Null for the Contact's messages and once the author is removed.
          authorName: user.name,
          status: message.status,
          failureCode: message.failureCode,
          type: message.type,
          // As last edited; a revoked message shows no text.
          text: currentText,
          sentAt: message.sentAt,
          imported: message.imported,
          editedAt,
          revokedAt,
        })
        .from(message)
        .leftJoin(member, eq(member.id, message.authorMemberId))
        .leftJoin(user, eq(user.id, member.userId))
        .where(
          and(
            eq(message.conversationId, conversationId),
            eq(message.tenantId, scope.tenantId),
            messageIds ? inArray(message.id, messageIds) : undefined,
            before(message.sentAt, message.id, cursor && { at: cursor.sentAt, id: cursor.id }),
          ),
        )
        // Meta's timestamps are whole seconds; within one, insertion order
        // decides (docs/whatsapp-setup.md#message-order).
        .orderBy(desc(message.sentAt), desc(message.id))
        .limit(limit + 1);
      const { page, nextCursor } = toPage(rows, limit, (row): MessageCursor => ({
        sentAt: row.sentAt,
        id: row.id,
      }));
      return { messages: page.reverse(), nextCursor };
    },

    // Each time the Conversation changed hands, to the team (a Handoff) or
    // back to the Bot (a return), oldest first, for the thread's dividers.
    // Only the latest are kept: a Conversation rarely changes hands this often,
    // and the thread shows only those among its loaded messages.
    async listHandoffs(conversationId: string) {
      if (!(await getConversation(conversationId))) return null;
      const memberOf = (memberId: AnyPgColumn) =>
        and(eq(member.id, memberId), eq(member.organizationId, scope.tenantId));
      const handoffs = await db
        .select({
          kind: sql<"handoff">`'handoff'`,
          id: handoffEvent.id,
          reason: handoffEvent.reason,
          actor: handoffEvent.actor,
          // Null for the Bot, for app replies and once the Member is removed.
          memberName: user.name,
          occurredAt: handoffEvent.occurredAt,
        })
        .from(handoffEvent)
        .leftJoin(member, memberOf(handoffEvent.memberId))
        .leftJoin(user, eq(user.id, member.userId))
        .where(
          and(
            eq(handoffEvent.conversationId, conversationId),
            eq(handoffEvent.tenantId, scope.tenantId),
          ),
        )
        .orderBy(desc(handoffEvent.occurredAt), desc(handoffEvent.id))
        .limit(handoffHistoryLimit);
      const returns = await db
        .select({
          kind: sql<"return">`'return'`,
          id: botReturnEvent.id,
          trigger: botReturnEvent.trigger,
          // Null for the automatic returns and once the Member is removed.
          memberName: user.name,
          occurredAt: botReturnEvent.occurredAt,
        })
        .from(botReturnEvent)
        .leftJoin(member, memberOf(botReturnEvent.memberId))
        .leftJoin(user, eq(user.id, member.userId))
        .where(
          and(
            eq(botReturnEvent.conversationId, conversationId),
            eq(botReturnEvent.tenantId, scope.tenantId),
          ),
        )
        .orderBy(desc(botReturnEvent.occurredAt), desc(botReturnEvent.id))
        .limit(handoffHistoryLimit);
      // A return and a Handoff in one transaction share its time: the
      // Contact's audio returns a "Bot indisponível" Handoff and hands it off
      // again. The return came first, so it sorts first. Each list is read
      // newest first; reversed, events of one kind at one time keep id order.
      return [...returns.reverse(), ...handoffs.reverse()]
        .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
        .slice(-handoffHistoryLimit);
    },

    // Stores the scope's Member's reply before it is sent, so a send that
    // fails or never answers still shows in the Conversation. The reply
    // silences the Bot before Meta is called.
    async insertPendingReply(
      conversationId: string,
      { text, sentAt }: { text: string; sentAt: Date },
    ) {
      if (!("memberId" in scope)) throw new Error("A dashboard reply requires a Member");
      return db.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(message)
          .values({
            tenantId: scope.tenantId,
            conversationId,
            direction: "outbound",
            origin: "dashboard",
            authorMemberId: scope.memberId,
            status: "pending",
            type: "text",
            text,
            sentAt,
          })
          .returning({ id: message.id });
        await tx
          .update(conversation)
          .set({
            lastMessageAt: sql`greatest(${conversation.lastMessageAt}, ${sentAt.toISOString()}::timestamptz)`,
          })
          .where(
            and(eq(conversation.id, conversationId), eq(conversation.tenantId, scope.tenantId)),
          );
        await handOff(tx, scope, conversationId, "dashboard_reply");
        return inserted;
      });
    },

    // Meta's wamid lets delivery statuses find the reply; without one the
    // send failed.
    async recordReplySent(messageId: string, sent: { wamid: string } | null) {
      if (sent)
        return db.transaction(async (tx) => {
          await recordSentWamid(tx, scope, messageId, sent.wamid);
        });
      await db
        .update(message)
        .set({ status: "failed" })
        .where(and(eq(message.id, messageId), eq(message.tenantId, scope.tenantId)));
    },

    // Replaces every detail with checked values. A null name shows the
    // WhatsApp profile name again. Null when the Contact is not the Tenant's.
    async updateContactDetails(contactId: string, details: ContactDetails) {
      const [updated] = await db
        .update(contact)
        .set(details)
        .where(and(eq(contact.id, contactId), eq(contact.tenantId, scope.tenantId)))
        .returning(contactPanelFields);
      return updated ?? null;
    },
  };
};
