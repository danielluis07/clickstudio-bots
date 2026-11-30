import { createHash } from "node:crypto";
import { and, asc, eq, inArray, max, or, sql } from "drizzle-orm";
import type { Database, Transaction } from "@/db/database";
import { contact, contactDeletion, contactFormerAddress } from "@/db/schema";

// What Meta knows a Contact by: the phone, the BSUID, or both (ADR 0013). A
// phone is digits and a BSUID has a period, so one never passes for the other.
export type ContactAddresses = { phone?: string | null; bsuid?: string | null };

export const listAddresses = ({ phone, bsuid }: ContactAddresses) =>
  [phone, bsuid].filter((address) => typeof address === "string");

export const contactAddressHash = (tenantId: string, address: string) =>
  createHash("sha256").update(`${tenantId}:${address}`).digest("hex");

// A Contact's addresses changed between reading them and locking them.
class AddressesChangedError extends Error {}

export const addressesChanged = () => new AddressesChangedError("Contact addresses changed");

const maxAttempts = 5;

// Runs a transaction that locks addresses, from the start again when they
// changed before it held them: locking one more would break the order
// (docs/locking.md). Inside another transaction this is a savepoint, whose
// rollback releases the locks it took.
export const withAddressLocks = async <T>(
  db: Database,
  run: (tx: Transaction) => Promise<T>,
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(run);
    } catch (error) {
      if (!(error instanceof AddressesChangedError) || attempt === maxAttempts) throw error;
    }
  }
};

// Sorted by hash, so every transaction locks the addresses it shares with
// another in the same order.
export const lockAddresses = async (tx: Transaction, tenantId: string, addresses: string[]) => {
  const hashes = [...new Set(addresses)].map((address) => contactAddressHash(tenantId, address));
  for (const addressHash of hashes.sort())
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`contact:${addressHash}`}, 0))`,
    );
};

// When a Contact with one of these addresses was last deleted.
export const readDeletedAt = async (tx: Transaction, tenantId: string, addresses: string[]) => {
  const hashes = addresses.map((address) => contactAddressHash(tenantId, address));
  const [marker] = await tx
    .select({ deletedAt: max(contactDeletion.deletedAt) })
    .from(contactDeletion)
    .where(
      and(eq(contactDeletion.tenantId, tenantId), inArray(contactDeletion.addressHash, hashes)),
    );
  return marker?.deletedAt ?? null;
};

export type AddressHolder = {
  id: string;
  phone: string | null;
  bsuid: string | null;
  bsuidSeenAt: Date | null;
};

export type FormerAddress = { contactId: string; address: string; until: Date };

const readHolders = async (tx: Transaction, tenantId: string, addresses: string[]) => {
  const former: FormerAddress[] = await tx
    .select({
      contactId: contactFormerAddress.contactId,
      address: contactFormerAddress.address,
      until: contactFormerAddress.until,
    })
    .from(contactFormerAddress)
    .where(
      and(
        eq(contactFormerAddress.tenantId, tenantId),
        inArray(contactFormerAddress.address, addresses),
      ),
    )
    .orderBy(asc(contactFormerAddress.until));
  const holders: AddressHolder[] = await tx
    .select({
      id: contact.id,
      phone: contact.phone,
      bsuid: contact.bsuid,
      bsuidSeenAt: contact.bsuidSeenAt,
    })
    .from(contact)
    .where(
      and(
        eq(contact.tenantId, tenantId),
        or(
          inArray(contact.phone, addresses),
          inArray(contact.bsuid, addresses),
          former.length
            ? inArray(
                contact.id,
                former.map(({ contactId }) => contactId),
              )
            : undefined,
        ),
      ),
    )
    .orderBy(asc(contact.id));
  return { holders, former };
};

// The Contacts that have these addresses or had them, with every address they
// have now locked beside the given ones. Until the transaction ends nobody
// else changes those addresses, gives a Contact one of them or deletes one of
// these Contacts.
export const lockAddressHolders = async (
  tx: Transaction,
  tenantId: string,
  addresses: string[],
) => {
  const before = await readHolders(tx, tenantId, addresses);
  const locked = new Set([...addresses, ...before.holders.flatMap(listAddresses)]);
  await lockAddresses(tx, tenantId, [...locked]);
  const found = await readHolders(tx, tenantId, addresses);
  if (found.holders.flatMap(listAddresses).some((address) => !locked.has(address)))
    throw addressesChanged();
  return found;
};
