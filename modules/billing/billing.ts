import { and, asc, eq, inArray, isNotNull, isNull, lte, not, sql } from "drizzle-orm";
import type { Database } from "@/db/database";
import { billingSweep, organization } from "@/db/schema";
import { isPlatformAdmin } from "@/modules/identity";
import { forbidden, recordAdminActivity, type TenantScope } from "@/modules/tenancy";
import type { Clock } from "@/platform/clock";
import { reportDiagnostic, writeDiagnostic, type Diagnostics } from "@/platform/diagnostics";
import { dayMs } from "@/platform/time";
import {
  createSubscriptions,
  hasActiveSubscription,
  paysForPlan,
  type SubscriptionsConfig,
} from "@/modules/billing/subscriptions";
import { budgetedTasks, createSweepBudget, type SweepBudget } from "@/modules/billing/sweep-budget";
import { readSuspensionCause } from "@/modules/billing/suspension";
import { createWarnings, type WarningsConfig } from "@/modules/billing/warnings";

export const trialDays = 30;
const trialMs = trialDays * dayMs;
// How long before the Trial end Members are warned it is ending.
const trialWarningDays = 7;

// Billing behind its per-environment switch (ADR 0012). While `enabled` is
// false no Trial counts down and no Tenant is Suspended. `subscriptions` is
// Mercado Pago, or null where it isn't configured. `warnings` is where owners'
// warning emails go, or null to send none.
export const createBilling = ({
  db,
  clock,
  enabled,
  subscriptions = null,
  warnings = null,
  diagnostics,
}: {
  db: Database;
  clock: Clock;
  enabled: boolean;
  subscriptions?: SubscriptionsConfig | null;
  warnings?: WarningsConfig | null;
  // Told of preapprovals found at Mercado Pago that we had no record of.
  diagnostics?: Diagnostics;
}) => {
  const trialEndFrom = (start: Date) => new Date(start.getTime() + trialMs);
  const { sendWarnings, sendChargeFailed } = createWarnings({
    db,
    clock,
    enabled,
    config: warnings,
  });
  const subscriptionsWithin = (budget?: SweepBudget) =>
    createSubscriptions({
      db,
      clock,
      enabled,
      config: subscriptions,
      budget,
      diagnostics,
      onRefusedCharge: sendChargeFailed,
    });
  const { reconcile, ...subscriptionActions } = subscriptionsWithin();

  return {
    ...subscriptionActions,
    sendWarnings,

    // One sweep run's time for Mercado Pago, which the run passes to each of
    // its billing tasks and then to `checkSweepBudget`.
    startSweepBudget: () =>
      createSweepBudget(clock, {
        async loadFirstTask() {
          const [last] = await db.select({ firstTask: billingSweep.firstTask }).from(billingSweep);
          return budgetedTasks.find((task) => task === last?.firstTask) ?? null;
        },
      }),

    settleAttempts: (budget?: SweepBudget) => subscriptionsWithin(budget).settleAttempts(),
    cancelForCanceledTenants: (budget?: SweepBudget) =>
      subscriptionsWithin(budget).cancelForCanceledTenants(),

    // Logs each task the run's budget ran out for. It is reported instead when
    // the previous run's ran out too, or when a task reached none of its work.
    // The first task that got nothing done starts the next run.
    async checkSweepBudget({ leftOut }: SweepBudget) {
      const ranOut = leftOut.length > 0;
      const firstTask = leftOut.find(({ served }) => !served)?.task ?? null;
      const spentRuns = ranOut ? sql`${billingSweep.spentRuns} + 1` : 0;
      const [run] = await db
        .insert(billingSweep)
        .values({ spentRuns: ranOut ? 1 : 0, firstTask })
        .onConflictDoUpdate({ target: billingSweep.id, set: { spentRuns, firstTask } })
        .returning({ spentRuns: billingSweep.spentRuns });
      const report = run.spentRuns > 1 || leftOut.some(({ reached }) => !reached);
      for (const { task } of leftOut) {
        const entry = { kind: "billing_sweep_out_of_time" as const, operation: task };
        if (report) await reportDiagnostic(diagnostics, entry);
        else (diagnostics?.log ?? writeDiagnostic)(entry);
      }
    },

    // A new Tenant's Trial end: 30 days from its creation while billing is
    // on, none while it is off (the launch action sets it later).
    trialEndFor: (createdAt: Date) => (enabled ? trialEndFrom(createdAt) : null),

    // The launch action: every Tenant without a Trial end gets 30 days from
    // now. Tenants that already have one keep it, so running it again
    // changes nothing.
    async launch() {
      if (!enabled) return { ok: false as const, error: "billing_disabled" as const };
      const started = await db
        .update(organization)
        .set({ trialEndsAt: trialEndFrom(clock.now()) })
        .where(isNull(organization.trialEndsAt))
        .returning({ id: organization.id });
      return { ok: true as const, started: started.length };
    },

    // Run by the sweep (ADR 0007): Suspends every Tenant whose Trial has ended
    // and that doesn't pay for the Plan: no active Subscription, or a Grace
    // period that ended with the charge unpaid. A canceled Tenant is left
    // alone, being already stopped for its own reason. With billing off it
    // Suspends nobody and lifts any suspension left from when it was on.
    // First it reconciles Subscriptions with Mercado Pago, so a lost
    // notification doesn't Suspend a paying Tenant. With Mercado Pago down
    // it still Suspends from what is stored, then reports the failure. Out of
    // the budget's time it Suspends from what is stored too, and nothing failed.
    async sweep(budget?: SweepBudget) {
      if (!enabled) {
        await db
          .update(organization)
          .set({ suspendedAt: null })
          .where(isNotNull(organization.suspendedAt));
        return 0;
      }
      const reconcileFailure = await (
        budget ? subscriptionsWithin(budget).reconcile() : reconcile()
      ).then(
        () => null,
        (error: unknown) => ({ error }),
      );
      const now = clock.now();
      const due = and(
        isNull(organization.suspendedAt),
        isNull(organization.canceledAt),
        lte(organization.trialEndsAt, now),
        not(paysForPlan(now)),
      );
      // Locked, and only then decided by a statement of its own: one that
      // waited for a charge being recorded would still read the Subscription
      // as it was, and Suspend a Tenant that just paid (docs/locking.md).
      const suspended = await db.transaction(async (tx) => {
        const tenants = await tx
          .select({ id: organization.id })
          .from(organization)
          .where(due)
          .orderBy(asc(organization.id))
          .for("update");
        const ids = tenants.map(({ id }) => id);
        return tx
          .update(organization)
          .set({ suspendedAt: now })
          .where(and(inArray(organization.id, ids), due))
          .returning({ id: organization.id });
      });
      if (reconcileFailure) throw reconcileFailure.error;
      return suspended.length;
    },

    // Every Tenant's Trial end and Suspended state, for the platform
    // administrator to pick the one to extend.
    async trials(actorId: string) {
      if (!(await isPlatformAdmin(db, actorId))) return forbidden;
      if (!enabled) return { ok: false as const, error: "billing_disabled" as const };
      const tenants = await db
        .select({
          id: organization.id,
          name: organization.name,
          trialEndsAt: organization.trialEndsAt,
          suspendedAt: organization.suspendedAt,
        })
        .from(organization)
        .orderBy(asc(organization.name), asc(organization.id));
      return {
        ok: true as const,
        tenants: tenants.map(({ suspendedAt, ...tenant }) => ({
          ...tenant,
          suspended: Boolean(suspendedAt),
        })),
      };
    },

    // The platform administrator moves one Tenant's Trial end to a later
    // instant. A Tenant Suspended because its Trial ended returns to normal at
    // once. A Tenant with an active Subscription has no Trial left to extend.
    async extendTrial(actorId: string, tenantId: string, trialEndsAt: Date) {
      if (!(await isPlatformAdmin(db, actorId))) return forbidden;
      if (!enabled) return { ok: false as const, error: "billing_disabled" as const };
      const now = clock.now();
      if (trialEndsAt <= now) return { ok: false as const, error: "not_future" as const };
      return db.transaction(async (tx) => {
        const [extended] = await tx
          .update(organization)
          .set({ trialEndsAt, suspendedAt: null })
          .where(and(eq(organization.id, tenantId), not(hasActiveSubscription)))
          .returning({ name: organization.name });
        if (!extended) {
          const [found] = await tx
            .select({ id: organization.id })
            .from(organization)
            .where(eq(organization.id, tenantId));
          return found
            ? { ok: false as const, error: "subscribed" as const }
            : { ok: false as const, error: "not_found" as const };
        }
        await recordAdminActivity(
          tx,
          { tenantId, adminId: actorId },
          { action: "trial.extended", at: now },
        );
        return { ok: true as const, tenantName: extended.name, trialEndsAt };
      });
    },

    // What the scope's Tenant's Members see of billing. `trialDaysLeft` counts
    // whole days, rounded up, to the Trial end, from exactly
    // `trialWarningDays` before it, for a Tenant without an active
    // Subscription.
    async status(scope: TenantScope) {
      if (!enabled)
        return { trialEndsAt: null, suspended: false, suspensionCause: null, trialDaysLeft: null };
      const [found] = await db
        .select({
          trialEndsAt: organization.trialEndsAt,
          suspendedAt: organization.suspendedAt,
          subscribed: hasActiveSubscription,
        })
        .from(organization)
        .where(eq(organization.id, scope.tenantId));
      const trialEndsAt = found?.trialEndsAt ?? null;
      const msLeft =
        trialEndsAt && !found?.subscribed ? trialEndsAt.getTime() - clock.now().getTime() : 0;
      const suspended = Boolean(found?.suspendedAt);
      return {
        trialEndsAt,
        suspended,
        // Why, or null while it isn't Suspended.
        suspensionCause: suspended ? await readSuspensionCause(db, scope.tenantId) : null,
        trialDaysLeft:
          msLeft > 0 && msLeft <= trialWarningDays * dayMs ? Math.ceil(msLeft / dayMs) : null,
      };
    },
  };
};

export type Billing = ReturnType<typeof createBilling>;

// What the billing page shows its owner.
export type BillingCheckout = Extract<Awaited<ReturnType<Billing["checkout"]>>, { ok: true }>;

// One Charge in the owner's payment history.
export type BillingCharge = Extract<
  Awaited<ReturnType<Billing["charges"]>>,
  { ok: true }
>["charges"][number];

// One row of the platform administrator's list of Trials.
export type TenantTrial = Extract<
  Awaited<ReturnType<Billing["trials"]>>,
  { ok: true }
>["tenants"][number];
