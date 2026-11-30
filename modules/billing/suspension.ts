import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/db/database";
import { subscription, subscriptionCharge } from "@/db/schema";
import { cancelledStatus, pausedStatus } from "@/modules/billing/provider-status";

// Why a Tenant is Suspended, which decides what its owner is asked to do:
// subscribe, change the card, wait, or subscribe again.
export type SuspensionCause =
  | "trial_ended"
  | "charge_unpaid"
  | "awaiting_charge"
  | "subscription_cancelled"
  | "charge_reversed";

// Why a Suspended Tenant is. Only its current Subscription's own Charges
// count: not those of one it replaced, nor of a duplicate. A refusal while
// Suspended starts no Grace period, so the latest Charge says so too, unless a
// successful one is known to be newer.
export const readSuspensionCause = async (
  db: Database,
  tenantId: string,
): Promise<SuspensionCause> => {
  const [latest] = await db
    .select({
      status: subscription.status,
      graceEndsAt: subscription.graceEndsAt,
      reversedAt: subscription.reversedAt,
      lastChargedAt: subscription.lastChargedAt,
      chargeStatus: subscriptionCharge.status,
      chargedAt: subscriptionCharge.chargedAt,
    })
    .from(subscription)
    .leftJoin(
      subscriptionCharge,
      and(
        eq(subscriptionCharge.tenantId, subscription.tenantId),
        eq(subscriptionCharge.subscriptionMercadoPagoId, subscription.mercadoPagoId),
      ),
    )
    .where(eq(subscription.tenantId, tenantId))
    .orderBy(desc(subscriptionCharge.chargedAt), desc(subscriptionCharge.mercadoPagoId))
    .limit(1);
  if (!latest) return "trial_ended";
  if (latest.reversedAt) return "charge_reversed";
  if (latest.status === cancelledStatus) return "subscription_cancelled";
  const { chargedAt, lastChargedAt } = latest;
  const refused =
    latest.chargeStatus === "rejected" &&
    chargedAt !== null &&
    (!lastChargedAt || lastChargedAt < chargedAt);
  return latest.graceEndsAt || latest.status === pausedStatus || refused
    ? "charge_unpaid"
    : "awaiting_charge";
};
