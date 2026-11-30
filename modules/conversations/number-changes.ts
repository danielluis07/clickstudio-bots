import { eq } from "drizzle-orm";
import type { Database } from "@/db/database";
import { contact } from "@/db/schema";
import type { ChannelRoute } from "@/modules/channels";
import {
  listAddresses,
  lockAddressHolders,
  withAddressLocks,
} from "@/modules/conversations/contact-addresses";
import { lockActiveTenant } from "@/modules/conversations/contact-deletion";
import { keepFormerAddress } from "@/modules/conversations/contact-identity";

// WhatsApp's notice that a person changed their number, which also gives them
// a new BSUID. The phone is null when Meta does not share the new one.
export type NumberChange = {
  previousBsuid: string;
  bsuid: string;
  phone: string | null;
  changedAt: Date;
  receivedAt: Date;
};

// The Contact with the previous BSUID takes the new addresses and keeps its
// Conversation. Its phone is the old number either way, so without a new one
// it has none and replies go to the BSUID. Nothing changes when a Contact
// already has a new address, or when it heard of a later BSUID: a Contact made
// after a deletion always did, so this needs no replay barrier. Returns the
// Contact's id when it changed.
export const recordNumberChange = (
  db: Database,
  route: ChannelRoute,
  { previousBsuid, bsuid, phone, changedAt, receivedAt }: NumberChange,
) =>
  withAddressLocks(db, async (tx) => {
    const { tenantId } = route;
    if (!(await lockActiveTenant(tx, tenantId))) return null;
    const addresses = [previousBsuid, ...listAddresses({ phone, bsuid })];
    const { holders } = await lockAddressHolders(tx, tenantId, addresses);
    const changed = holders.find((holder) => holder.bsuid === previousBsuid);
    if (!changed || (changed.bsuidSeenAt && changed.bsuidSeenAt > changedAt)) return null;
    const taken = holders.some(
      (holder) =>
        holder.id !== changed.id &&
        (holder.bsuid === bsuid || (phone !== null && holder.phone === phone)),
    );
    if (taken) return null;
    for (const address of listAddresses(changed))
      if (address !== phone && address !== bsuid)
        await keepFormerAddress(tx, tenantId, {
          contactId: changed.id,
          address,
          until: receivedAt,
        });
    await tx
      .update(contact)
      .set({ phone, bsuid, bsuidSeenAt: changedAt })
      .where(eq(contact.id, changed.id));
    return changed.id;
  });
