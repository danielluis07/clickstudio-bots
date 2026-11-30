import { and, asc, eq, isNull, lte, ne, notExists, or, sql } from "drizzle-orm";
import type { Database } from "@/db/database";
import {
  channel,
  inboxEvent,
  member,
  memberActivity,
  organization,
  session,
  subscription,
  subscriptionAttempt,
  user,
  verification,
} from "@/db/schema";
import { tenantRecoveryDays } from "@/modules/tenancy/lifecycle-policy";
import type { Clock } from "@/platform/clock";
import { reportDiagnostic, reportError, type Diagnostics } from "@/platform/diagnostics";
import { daysBefore } from "@/platform/time";

// System-only maintenance, called by the authenticated daily task. Recheck
// eligibility under the same row lock as cancellation and reactivation. A
// Tenant that is kept, or whose deletion fails, doesn't stop the others. Both
// are reported at the end, since a slow report must not keep the others here,
// and a failure then fails the task.
export const pruneCanceledTenants = async (
  db: Database,
  clock: Clock,
  diagnostics?: Diagnostics,
) => {
  const now = clock.now();
  const cutoff = daysBefore(now, tenantRecoveryDays);
  const expired = and(
    lte(organization.canceledAt, cutoff),
    or(isNull(organization.lifecycleLeaseUntil), lte(organization.lifecycleLeaseUntil, now)),
  );
  const candidates = await db
    .select({ id: organization.id })
    .from(organization)
    .where(expired)
    .orderBy(asc(organization.id));
  // Holding the Tenant row, so its eligibility can't change meanwhile.
  const deleteTenant = (tenantId: string) =>
    db.transaction(async (tx) => {
      // The longest legitimate statements: the cascade from the Tenant and the
      // scan of raw inbox events. Requests keep the role's shorter limit (#148).
      await tx.execute(sql`set local statement_timeout = '120s'`);
      const [tenant] = await tx
        .select({ id: organization.id })
        .from(organization)
        .where(and(eq(organization.id, tenantId), expired))
        .for("update");
      if (!tenant) return "ineligible" as const;
      // Deleting it would forget a preapproval that may still charge the card.
      // The sweep cancels or settles it first (#292). Read after the lock, in a
      // statement of its own, so one adopted while waiting for it is seen.
      const [charging] = await tx
        .select({ id: subscription.id })
        .from(subscription)
        .where(and(eq(subscription.tenantId, tenantId), ne(subscription.status, "cancelled")))
        .limit(1);
      const [unsettled] = await tx
        .select({ id: subscriptionAttempt.id })
        .from(subscriptionAttempt)
        .where(and(eq(subscriptionAttempt.tenantId, tenantId), isNull(subscriptionAttempt.outcome)))
        .limit(1);
      if (charging || unsettled) return "blocked" as const;
      const identities = await tx
        .select({ id: user.id, email: user.email })
        .from(user)
        .innerJoin(member, eq(member.userId, user.id))
        .where(eq(member.organizationId, tenantId))
        .orderBy(asc(user.id))
        .for("update", { of: user });
      const [stored] = await tx.select().from(channel).where(eq(channel.tenantId, tenantId));
      if (stored)
        await tx
          .delete(inboxEvent)
          .where(
            or(
              eq(inboxEvent.phoneNumberId, stored.phoneNumberId),
              sql`${inboxEvent.payload}->>'wabaId' = ${stored.wabaId}`,
            ),
          );
      // Shared sessions must no longer point at an organization that is gone.
      await tx
        .update(session)
        .set({ activeOrganizationId: null })
        .where(eq(session.activeOrganizationId, tenantId));
      // All product data, including encrypted Channel tokens, cascades from
      // the Tenant. Manual billing/invoices are held outside this database.
      await tx.delete(organization).where(eq(organization.id, tenantId));
      // The activity log has no foreign key to cascade through. Its trigger
      // allows these deletes only now that the Tenant row is gone.
      await tx.delete(memberActivity).where(eq(memberActivity.tenantId, tenantId));
      for (const identity of identities) {
        const exclusive = and(
          eq(user.id, identity.id),
          ne(user.role, "admin"),
          notExists(
            tx.select({ id: member.id }).from(member).where(eq(member.userId, identity.id)),
          ),
        );
        const [removedUser] = await tx.delete(user).where(exclusive).returning({ id: user.id });
        if (removedUser)
          await tx
            .delete(verification)
            .where(
              or(eq(verification.value, identity.id), eq(verification.identifier, identity.email)),
            );
      }
      return "deleted" as const;
    });

  let deleted = 0;
  const blocked: string[] = [];
  const failed: { tenantId: string; error: unknown }[] = [];
  for (const { id: tenantId } of candidates) {
    try {
      const outcome = await deleteTenant(tenantId);
      if (outcome === "deleted") deleted++;
      if (outcome === "blocked") blocked.push(tenantId);
    } catch (error) {
      failed.push({ tenantId, error });
    }
  }
  await Promise.all([
    ...failed.map(({ tenantId, error }) =>
      reportError(diagnostics, "tenant_deletion_failed", error, { tenantId }),
    ),
    ...blocked.map((tenantId) =>
      reportDiagnostic(diagnostics, { kind: "billing_tenant_deletion_blocked", tenantId }),
    ),
  ]);
  if (failed.length) throw new Error("Tenant deletion failed");
  return { deleted };
};
