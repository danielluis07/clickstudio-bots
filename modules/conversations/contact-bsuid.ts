import { and, asc, eq, isNull, lte, ne, or } from "drizzle-orm";
import type { Transaction } from "@/db/database";
import { contact } from "@/db/schema";

// A Contact's phone and the BSUID one event carried beside it, and when that
// event happened (ADR 0013).
export type SeenBsuid = { tenantId: string; phone: string; bsuid: string; seenAt: Date };

// Locks the Contact with the phone and the one that has the BSUID, before
// anything else locks either. Two events that swap BSUIDs between the same
// Contacts then take both rows in one order (docs/locking.md). Not
// `for update`, which would block inserts that only reference a Contact.
export const lockBsuidContacts = async (
  tx: Transaction,
  { tenantId, phone, bsuid }: Omit<SeenBsuid, "seenAt">,
) => {
  await tx
    .select({ id: contact.id })
    .from(contact)
    .where(
      and(eq(contact.tenantId, tenantId), or(eq(contact.phone, phone), eq(contact.bsuid, bsuid))),
    )
    .orderBy(asc(contact.id))
    .for("no key update");
};

// Stores the BSUID on the Contact with this phone, creating none. The phone
// wins: a BSUID another Contact holds moves here, and that Contact keeps
// everything else. An event older than the one a BSUID came from changes
// nothing, so events applied in any order end at the latest. The caller holds
// the locks of both addresses and of `lockBsuidContacts`.
export const storeBsuid = async (
  tx: Transaction,
  { tenantId, phone, bsuid, seenAt }: SeenBsuid,
) => {
  const notNewer = or(isNull(contact.bsuidSeenAt), lte(contact.bsuidSeenAt, seenAt));
  const [target] = await tx
    .select({ id: contact.id })
    .from(contact)
    .where(and(eq(contact.tenantId, tenantId), eq(contact.phone, phone), notNewer));
  if (!target) return;
  const heldElsewhere = and(
    eq(contact.tenantId, tenantId),
    eq(contact.bsuid, bsuid),
    ne(contact.id, target.id),
  );
  const [held] = await tx
    .select({ id: contact.id, seenAt: contact.bsuidSeenAt })
    .from(contact)
    .where(heldElsewhere);
  if (held?.seenAt && held.seenAt > seenAt) return;
  if (held) await tx.update(contact).set({ bsuid: null }).where(eq(contact.id, held.id));
  await tx.update(contact).set({ bsuid, bsuidSeenAt: seenAt }).where(eq(contact.id, target.id));
};
