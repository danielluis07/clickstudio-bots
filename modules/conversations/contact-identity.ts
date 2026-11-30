import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Transaction } from "@/db/database";
import { contact, contactFormerAddress, conversation } from "@/db/schema";
import type {
  AddressHolder,
  ContactAddresses,
  FormerAddress,
} from "@/modules/conversations/contact-addresses";

// Who an event says it is from or to, and when (ADR 0013).
export type SeenContact = ContactAddresses & {
  // Undefined when the event does not tell, null when it tells there is none.
  username?: string | null;
  profileName?: string | null;
  seenAt: Date;
  // When the platform got the event; the event's own time if it does not say.
  receivedAt?: Date;
  // Told of the Conversations that became read-only, to refresh them once the
  // transaction has committed.
  onClosed?: (conversationIds: string[]) => void;
};

type Resolved = { holder: AddressHolder; current: boolean };

// The Contact an event is about. The phone wins, but a number can pass to
// someone else: an event from before its last owner gave it up is that owner's,
// unless the BSUID says it is the new one's. Without a Contact for it, the
// BSUID's counts only while that Contact has no phone: another phone with the
// same BSUID is another Contact. An event from before an address changed hands
// still reaches the Contact that had it.
export const resolveHolder = (
  { holders, former }: { holders: AddressHolder[]; former: FormerAddress[] },
  { phone, bsuid, seenAt }: SeenContact,
): Resolved | null => {
  const current = (holder: AddressHolder | undefined) =>
    holder ? { holder, current: true } : null;
  // The one that gave it up first after the event.
  const past = (address: string) => {
    const owner = former.find((row) => row.address === address && row.until >= seenAt);
    const holder = owner && holders.find(({ id }) => id === owner.contactId);
    return holder ? { holder, current: false } : null;
  };
  if (phone) {
    const byPhone = current(holders.find((holder) => holder.phone === phone));
    const before = past(phone);
    const namesCurrent = byPhone && bsuid && byPhone.holder.bsuid === bsuid;
    const found = namesCurrent ? byPhone : (before ?? byPhone);
    if (found) return found;
  }
  if (!bsuid) return null;
  const byBsuid = holders.find((holder) => holder.bsuid === bsuid);
  if (phone) return current(byBsuid?.phone ? undefined : byBsuid);
  return current(byBsuid) ?? past(bsuid);
};

// Remembers an address a Contact no longer has, so that its deletion still
// covers what was said under it. `until` is when the platform learned of it.
export const keepFormerAddress = async (
  tx: Transaction,
  tenantId: string,
  { contactId, address, until }: FormerAddress,
) => {
  await tx
    .insert(contactFormerAddress)
    .values({ tenantId, contactId, address, until })
    .onConflictDoUpdate({
      target: [contactFormerAddress.contactId, contactFormerAddress.address],
      set: { until: sql`greatest(${contactFormerAddress.until}, excluded.until)` },
    });
};

// A Contact left with no address is read-only: nothing can be sent to it, so
// its Conversations leave the waiting list. Both Contacts' Conversations are
// locked in one order first, since the caller goes on to write the other's.
const closeConversations = async (
  tx: Transaction,
  tenantId: string,
  contactId: string,
  otherContactId: string,
) => {
  await tx
    .select({ id: conversation.id })
    .from(conversation)
    .where(
      and(
        eq(conversation.tenantId, tenantId),
        inArray(conversation.contactId, [contactId, otherContactId]),
      ),
    )
    .orderBy(asc(conversation.id))
    .for("update");
  const closed = await tx
    .update(conversation)
    .set({ waiting: false, resumeOnContactMessage: false })
    .where(and(eq(conversation.tenantId, tenantId), eq(conversation.contactId, contactId)))
    .returning({ id: conversation.id });
  return closed.map(({ id }) => id);
};

// Finds the Contact an event is about, creating it if `create`, and stores
// what the event tells about it. A BSUID another Contact holds moves here.
// The latest event decides the BSUID and the username, so events applied in
// any order end at the latest. The caller holds the locks of
// `lockAddressHolders`.
export const claimContact = async (
  tx: Transaction,
  tenantId: string,
  found: { holders: AddressHolder[]; former: FormerAddress[] },
  seen: SeenContact,
  create: boolean,
): Promise<string | null> => {
  const { phone = null, bsuid = null, username, profileName, seenAt } = seen;
  const until = seen.receivedAt ?? seenAt;
  let resolved = resolveHolder(found, seen);
  if (!resolved) {
    if (!create) return null;
    // Without a phone nobody holds the BSUID, or it would have been found.
    const own = { phone, bsuid: phone ? null : bsuid };
    const [created] = await tx
      .insert(contact)
      .values({ tenantId, ...own, profileName })
      .returning({ id: contact.id });
    resolved = { holder: { id: created.id, ...own, bsuidSeenAt: null }, current: true };
  }
  const { holder, current } = resolved;
  const newer = (other: AddressHolder) => !other.bsuidSeenAt || other.bsuidSeenAt <= seenAt;
  const other = found.holders.find((row) => row.bsuid === bsuid && row.id !== holder.id);
  // An event that reached it by an address it gave up tells nothing new.
  const stores = bsuid && current && newer(holder) && (!other || newer(other));
  const changes: Partial<typeof contact.$inferInsert> = {};
  if (profileName && current && (!bsuid || newer(holder))) changes.profileName = profileName;
  if (stores) {
    if (other) {
      await tx.update(contact).set({ bsuid: null }).where(eq(contact.id, other.id));
      await keepFormerAddress(tx, tenantId, { contactId: other.id, address: bsuid, until });
    }
    if (holder.bsuid && holder.bsuid !== bsuid)
      await keepFormerAddress(tx, tenantId, {
        contactId: holder.id,
        address: holder.bsuid,
        until,
      });
    Object.assign(changes, { bsuid, bsuidSeenAt: seenAt, phone: holder.phone ?? phone });
    if (username !== undefined) changes.username = username;
  }
  if (Object.keys(changes).length)
    await tx.update(contact).set(changes).where(eq(contact.id, holder.id));
  if (stores && other && !other.phone)
    seen.onClosed?.(await closeConversations(tx, tenantId, other.id, holder.id));
  return holder.id;
};
