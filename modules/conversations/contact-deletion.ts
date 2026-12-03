import { and, asc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Database, Transaction } from "@/db/database";
import {
  channel,
  contact,
  contactDeletion,
  contactFormerAddress,
  conversation,
  inboxEvent,
  message,
  messageChange,
  organization,
} from "@/db/schema";
import type { ChannelRoute } from "@/modules/channels";
import {
  addressesChanged,
  contactAddressHash,
  listAddresses,
  lockAddresses,
  lockAddressHolders,
  readDeletedAt,
  withAddressLocks,
  type ContactAddresses,
} from "@/modules/conversations/contact-addresses";
import { claimContact, type SeenContact } from "@/modules/conversations/contact-identity";
import { recordMemberActivity, type TenantScope, isOwner, forbidden } from "@/modules/tenancy";
import type { Clock } from "@/platform/clock";
import { notifyInbox, type Notifier } from "@/platform/notifier";

// Meta timestamps have second precision. Suppress the ambiguous deletion
// second as well: a delayed old message is indistinguishable from a fresh
// one within that second, and must never restore erased data.
const predatesDeletion = (deletedAt: Date | null, occurredAt: Date, receivedAt?: Date) =>
  deletedAt !== null &&
  (occurredAt <= deletedAt || (receivedAt !== undefined && receivedAt <= deletedAt));

export const createContactDeletion =
  (dependencies: { db: Database; notifier: Notifier; clock: Clock }) =>
  (scope: TenantScope, contactId: string) =>
    deleteContact({ ...dependencies, scope, contactId });

export type ContactDeletion = ReturnType<typeof createContactDeletion>;

// Shares the Tenant row lock with cancellation and deletion: a job that already
// resolved a Channel must finish before them or be refused. False when refused.
export const lockActiveTenant = async (tx: Transaction, tenantId: string) => {
  const [tenant] = await tx
    .select({ canceledAt: organization.canceledAt })
    .from(organization)
    .where(eq(organization.id, tenantId))
    .for("share");
  return tenant !== undefined && tenant.canceledAt === null;
};

// Only admitted events may advance a Conversation. This stays private so filing
// never re-locks or re-checks a partially filtered batch.
const fileConversation = async (
  tx: Transaction,
  route: ChannelRoute,
  contactId: string,
  sentAt: Date,
) => {
  const [{ conversationId }] = await tx
    .insert(conversation)
    .values({
      tenantId: route.tenantId,
      channelId: route.channelId,
      contactId,
      lastMessageAt: sentAt,
    })
    .onConflictDoUpdate({
      target: [conversation.channelId, conversation.contactId],
      set: {
        lastMessageAt: sql`greatest(${conversation.lastMessageAt}, excluded.last_message_at)`,
      },
    })
    .returning({ conversationId: conversation.id });
  return conversationId;
};

type Admission<Event> = Omit<SeenContact, "seenAt"> & {
  events: Event[];
  occurredAt: (event: Event) => Date;
};

// Owns the complete admission protocol and its short transaction. Event writers
// see only admitted events; deletion timestamps and lock ordering stay here.
// Passing an existing transaction uses a savepoint, keeping an echo's preceding
// wamid lock and these locks held until the outer transaction commits.
const admit = <Event, Result>(
  db: Database,
  route: ChannelRoute,
  { events: candidates, occurredAt, ...identity }: Admission<Event>,
  create: boolean,
  record: (admitted: {
    tx: Transaction;
    events: Event[];
    addressHash: string;
    bsuidHash: string | null;
    contactId: string | null;
    latest: Date;
  }) => Promise<Result>,
): Promise<Result | null> =>
  withAddressLocks(db, async (tx) => {
    const { tenantId } = route;
    if (!(await lockActiveTenant(tx, tenantId))) return null;
    const addresses = listAddresses(identity);
    // A reader never lets an event without an address this far.
    if (addresses.length === 0) return null;
    const found = await lockAddressHolders(tx, tenantId, addresses);
    const deletedAt = await readDeletedAt(tx, tenantId, addresses);
    const events = candidates.filter(
      (event) => !predatesDeletion(deletedAt, occurredAt(event), identity.receivedAt),
    );
    if (events.length === 0) return null;
    const latest = new Date(Math.max(...events.map((event) => occurredAt(event).getTime())));
    const seen = { ...identity, seenAt: latest };
    const contactId = await claimContact(tx, tenantId, found, seen, create);
    return record({
      tx,
      events,
      addressHash: contactAddressHash(tenantId, addresses[0]),
      bsuidHash: identity.bsuid ? contactAddressHash(tenantId, identity.bsuid) : null,
      contactId,
      latest,
    });
  });

// Admits events about a Contact, known or not, without creating one.
export const withContactAdmission = <Event, Result>(
  db: Database,
  route: ChannelRoute,
  input: Admission<Event>,
  record: (admitted: {
    tx: Transaction;
    events: Event[];
    addressHash: string;
    bsuidHash: string | null;
    contactId: string | null;
  }) => Promise<Result>,
) => admit(db, route, input, false, record);

// Admits events that belong in a Conversation, creating the Contact and the
// Conversation when they are new.
export const withConversationAdmission = <Event, Result>(
  db: Database,
  route: ChannelRoute,
  input: Admission<Event>,
  record: (admitted: {
    tx: Transaction;
    events: Event[];
    conversationId: string;
  }) => Promise<Result>,
) =>
  admit(db, route, input, true, async ({ tx, events, contactId, latest }) =>
    record({
      tx,
      events,
      conversationId: await fileConversation(tx, route, contactId!, latest),
    }),
  );

// Stores the BSUID of an event that files nothing for its Contact, such as a
// delivery status, on the Contact with its phone, or the phone on the one with
// its BSUID, creating none. Statuses come often and neither changes often, so
// one that tells nothing new takes no lock.
export const recordContactBsuid = async (
  db: Database,
  route: ChannelRoute,
  seen: {
    phone: string;
    bsuid: string;
    seenAt: Date;
    receivedAt?: Date;
    onClosed?: (conversationIds: string[]) => void;
  },
) => {
  const found = await db
    .select({ phone: contact.phone, bsuid: contact.bsuid })
    .from(contact)
    .where(
      and(
        eq(contact.tenantId, route.tenantId),
        or(eq(contact.phone, seen.phone), eq(contact.bsuid, seen.bsuid)),
      ),
    );
  const known = found.some(({ phone, bsuid }) => phone === seen.phone && bsuid === seen.bsuid);
  if (found.length === 0 || known) return;
  await withContactAdmission(
    db,
    route,
    { ...seen, events: [seen], occurredAt: (event) => event.seenAt },
    async () => null,
  );
};

// An address the Contact gave up. `taken` when it is a BSUID another Contact
// has now: that Contact's own events may name it from before the move, always
// beside a phone this one never had.
type GivenUp = { address: string; until: Date; taken: boolean };

// Whether the event, or any message of its thread, is from before `until`.
// Timestamps are seconds; an app contact's may also be 13 digits of
// milliseconds, as its reader takes them.
const happenedBy = (until: Date) => sql`exists(
  select 1 from (
    select ${inboxEvent.payload} #>> '{value,messages,0,timestamp}', false
    union all select ${inboxEvent.payload} #>> '{value,statuses,0,timestamp}', false
    union all select ${inboxEvent.payload} #>> '{value,message_echoes,0,timestamp}', false
    union all select ${inboxEvent.payload} #>> '{value,state_sync,0,metadata,timestamp}', true
    union all select seconds #>> '{}', false from jsonb_path_query(
      ${inboxEvent.payload}, '$.value.history[*].threads[*].messages[*].timestamp') seconds
  ) times(stamp, milliseconds)
  where case
    when stamp ~ '^[0-9]{1,12}$'
      then to_timestamp(stamp::bigint) <= ${until.toISOString()}::timestamptz
    when milliseconds and stamp ~ '^[0-9]{13}$'
      then to_timestamp(stamp::bigint / 1000.0) <= ${until.toISOString()}::timestamptz
    else false end
)`;

// The events an address the Contact gave up makes its own: those received until
// then, and later ones about what happened before it, which were filed here
// too. The next owner of a number has another BSUID.
const eventsOfGivenUp = ({ address, until, taken }: GivenUp, own: string[]) => {
  const received = lte(inboxEvent.receivedAt, until);
  const bsuidIsOwn = or(isNull(inboxEvent.contactBsuid), inArray(inboxEvent.contactBsuid, own));
  const phoneIsOwn = or(isNull(inboxEvent.contactPhone), inArray(inboxEvent.contactPhone, own));
  return or(
    and(eq(inboxEvent.contactPhone, address), or(received, and(happenedBy(until), bsuidIsOwn))),
    and(
      eq(inboxEvent.contactBsuid, address),
      taken ? and(phoneIsOwn, received) : or(received, happenedBy(until)),
    ),
  );
};

// Raw Meta events about the Contact on the Tenant's Channel keep their row, so
// the dedupe key still makes a redelivery a no-op, but lose their content.
// Unsettled ones settle now: a queued job, sweep or replay finds nothing to do.
const eraseInboxEvents = async (
  tx: Transaction,
  tenantId: string,
  { phone, bsuid }: ContactAddresses,
  former: GivenUp[],
  erasedAt: Date,
) => {
  const own = [...listAddresses({ phone, bsuid }), ...former.map(({ address }) => address)];
  // `or()` of nothing would match every event of the Channel.
  if (!phone && !bsuid && former.length === 0) return;
  const events = and(
    inArray(
      inboxEvent.phoneNumberId,
      tx
        .select({ phoneNumberId: channel.phoneNumberId })
        .from(channel)
        .where(eq(channel.tenantId, tenantId)),
    ),
    or(
      phone ? eq(inboxEvent.contactPhone, phone) : undefined,
      bsuid ? eq(inboxEvent.contactBsuid, bsuid) : undefined,
      ...former.map((row) => eventsOfGivenUp(row, own)),
    ),
  );
  await tx
    .update(inboxEvent)
    .set({
      status: "ignored",
      ignoredReason: "contact_deleted",
      processedAt: erasedAt,
      errorClass: null,
      failedAt: null,
    })
    .where(and(events, inArray(inboxEvent.status, ["pending", "failed"])));
  await tx
    .update(inboxEvent)
    .set({ payload: { erased: true } })
    .where(events);
};

const readContactAddresses = async (tx: Transaction, tenantId: string, contactId: string) => {
  const [found] = await tx
    .select({ phone: contact.phone, bsuid: contact.bsuid })
    .from(contact)
    .where(and(eq(contact.id, contactId), eq(contact.tenantId, tenantId)));
  if (!found) return null;
  const former = await tx
    .select({ address: contactFormerAddress.address, until: contactFormerAddress.until })
    .from(contactFormerAddress)
    .where(eq(contactFormerAddress.contactId, contactId))
    .orderBy(asc(contactFormerAddress.address));
  // Had again since it was given up, it counts as it is now.
  const current = listAddresses(found);
  return { ...found, current, former: former.filter((row) => !current.includes(row.address)) };
};

export const deleteContact = async ({
  db,
  scope,
  notifier,
  clock,
  contactId,
}: {
  db: Database;
  scope: TenantScope;
  notifier: Notifier;
  clock: Clock;
  contactId: string;
}) => {
  if (!isOwner(scope)) return forbidden;
  const deleted = await withAddressLocks(db, async (tx) => {
    const { tenantId } = scope;
    const found = await readContactAddresses(tx, tenantId, contactId);
    if (!found) return false;
    const { current, former } = found;
    const hashOf = (address: string) => contactAddressHash(tenantId, address);
    await lockAddresses(tx, tenantId, [...current, ...former.map(({ address }) => address)]);
    // A competing deletion may have removed this id while we waited. Never
    // erase changes belonging to a fresh Contact at the same address.
    const locked = await readContactAddresses(tx, tenantId, contactId);
    if (!locked) return false;
    if (JSON.stringify(locked) !== JSON.stringify(found)) throw addressesChanged();
    const deletedAt = clock.now();
    const takenBsuids = former.length
      ? await tx
          .select({ bsuid: contact.bsuid })
          .from(contact)
          .where(
            and(
              eq(contact.tenantId, tenantId),
              ne(contact.id, contactId),
              inArray(
                contact.bsuid,
                former.map(({ address }) => address),
              ),
            ),
          )
      : [];
    const givenUp = former.map((row) => ({
      ...row,
      taken: takenBsuids.some(({ bsuid }) => bsuid === row.address),
    }));
    // Not for a BSUID another Contact has now: it would bar what that Contact
    // sent before the move. What names only that BSUID is filed there anyway.
    const barriers = [
      ...current.map((address) => ({ address, until: deletedAt })),
      ...givenUp.filter(({ taken }) => !taken),
    ].map(({ address, until }) => ({ hash: hashOf(address), until }));
    const wamids = tx
      .select({ wamid: message.wamid })
      .from(message)
      .innerJoin(conversation, eq(conversation.id, message.conversationId))
      .where(and(eq(conversation.contactId, contactId), eq(conversation.tenantId, scope.tenantId)));
    await tx
      .delete(messageChange)
      .where(
        and(
          eq(messageChange.tenantId, scope.tenantId),
          or(
            inArray(messageChange.contactAddressHash, current.map(hashOf)),
            inArray(messageChange.contactBsuidHash, current.map(hashOf)),
            ...givenUp.map(({ address, until, taken }) =>
              and(
                lte(messageChange.changedAt, until),
                or(
                  eq(messageChange.contactAddressHash, hashOf(address)),
                  taken ? undefined : eq(messageChange.contactBsuidHash, hashOf(address)),
                ),
              ),
            ),
            inArray(messageChange.originalWamid, wamids),
          ),
        ),
      );
    const [removed] = await tx
      .delete(contact)
      .where(and(eq(contact.id, contactId), eq(contact.tenantId, scope.tenantId)))
      .returning({ id: contact.id });
    if (!removed) return false;
    if (barriers.length)
      await tx
        .insert(contactDeletion)
        .values(
          barriers.map(({ hash, until }) => ({ tenantId, addressHash: hash, deletedAt: until })),
        )
        .onConflictDoUpdate({
          target: [contactDeletion.tenantId, contactDeletion.addressHash],
          set: { deletedAt: sql`greatest(${contactDeletion.deletedAt}, excluded.deleted_at)` },
        });
    await eraseInboxEvents(tx, tenantId, found, givenUp, deletedAt);
    // The entry keeps the Contact's id, which no longer resolves: nothing
    // in it identifies the person.
    await recordMemberActivity(tx, scope, {
      action: "contact.deleted",
      subjectIds: [contactId],
      at: deletedAt,
    });
    return true;
  });
  if (!deleted) return { ok: false as const, error: "not_found" as const };
  await notifyInbox(notifier, scope.tenantId, { contactId });
  return { ok: true as const };
};
