import { and, asc, eq, gt, isNotNull, isNull, lte, not, or, sql } from "drizzle-orm";
import type { Database } from "@/db/database";
import { billingWarning, member, organization, subscription, user } from "@/db/schema";
import { hasActiveSubscription } from "@/modules/billing/subscriptions";
import { billingWarningEmail, type BillingWarningKind } from "@/modules/billing/warning-emails";
import type { Clock } from "@/platform/clock";
import type { Mailer } from "@/platform/mailer";
import { dayMs } from "@/platform/time";

// How long before the Trial end its owners are emailed.
const trialEmailMs = 3 * dayMs;
// Resend remembers an idempotency key for 24 hours. A warning it may already
// have sent is never retried after that, so no owner gets it twice.
const retryMs = 23 * 60 * 60 * 1000;
// Longer than one call to the mailer takes before it times out (15s).
const leaseMs = 60_000;
// How many emails one sweep run sends at most (ADR 0007).
const sendBatch = 50;

export type WarningsConfig = {
  mailer: Mailer;
  // The billing page's origin, for the emails' link.
  appUrl: string;
};

// The owners' warning emails (#262). What is due is read from the Tenant's
// current billing state, so a warning that no longer applies is never sent,
// and `billing_warning` records each event's email to each owner. Without
// `config`, or with billing off, nothing is sent.
export const createWarnings = ({
  db,
  clock,
  enabled,
  config,
}: {
  db: Database;
  clock: Clock;
  enabled: boolean;
  config: WarningsConfig | null;
}) => {
  // Each event: the instant that identifies it, and whether it is happening.
  const events = (now: Date) => ({
    charge_failed: {
      eventAt: subscription.graceEndsAt,
      happening: and(gt(subscription.graceEndsAt, now), isNull(organization.suspendedAt)),
    },
    // Only lately Suspended: an owner who joins later sees the banner.
    suspended: {
      eventAt: organization.suspendedAt,
      happening: gt(organization.suspendedAt, new Date(now.getTime() - retryMs)),
    },
    trial_ending: {
      eventAt: organization.trialEndsAt,
      happening: and(
        gt(organization.trialEndsAt, now),
        lte(organization.trialEndsAt, new Date(now.getTime() + trialEmailMs)),
        isNull(organization.suspendedAt),
        not(hasActiveSubscription),
      ),
    },
  });

  const retryable = (now: Date) =>
    and(
      isNull(billingWarning.sentAt),
      lte(billingWarning.leaseUntil, now),
      gt(billingWarning.firstTriedAt, new Date(now.getTime() - retryMs)),
    );

  // The owners still to be emailed about one kind of event, those tried before
  // last, so a refused address doesn't block the others.
  const due = async (kind: BillingWarningKind, limit: number, tenantId?: string) => {
    const now = clock.now();
    const { eventAt, happening } = events(now)[kind];
    const rows = await db
      .select({
        tenantId: organization.id,
        tenantName: organization.name,
        userId: user.id,
        to: user.email,
        eventAt,
      })
      .from(organization)
      .innerJoin(member, and(eq(member.organizationId, organization.id), eq(member.role, "owner")))
      .innerJoin(user, eq(user.id, member.userId))
      .leftJoin(subscription, eq(subscription.tenantId, organization.id))
      .leftJoin(
        billingWarning,
        and(
          eq(billingWarning.tenantId, organization.id),
          eq(billingWarning.kind, kind),
          eq(billingWarning.eventAt, eventAt),
          eq(billingWarning.userId, user.id),
        ),
      )
      .where(
        and(
          isNull(organization.canceledAt),
          isNotNull(eventAt),
          happening,
          or(isNull(billingWarning.id), retryable(now)),
          tenantId ? eq(organization.id, tenantId) : undefined,
        ),
      )
      .orderBy(
        sql`${billingWarning.leaseUntil} asc nulls first`,
        asc(organization.id),
        asc(user.id),
      )
      .limit(limit);
    return rows.map((row) => ({ ...row, kind, eventAt: row.eventAt! }));
  };
  type Due = Awaited<ReturnType<typeof due>>[number];

  // Claims the email with one statement before sending it, so of two runs at
  // once one sends. A failed or interrupted send is retried once its lease
  // expires, with the same idempotency key.
  const deliver = async ({ mailer, appUrl }: WarningsConfig, warning: Due) => {
    const { kind, tenantId, userId, eventAt, to, tenantName } = warning;
    const now = clock.now();
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const [claimed] = await db
      .insert(billingWarning)
      .values({ tenantId, kind, eventAt, userId, firstTriedAt: now, leaseUntil })
      .onConflictDoUpdate({
        target: [
          billingWarning.tenantId,
          billingWarning.kind,
          billingWarning.eventAt,
          billingWarning.userId,
        ],
        set: { leaseUntil },
        setWhere: retryable(now),
      })
      .returning({ id: billingWarning.id });
    if (!claimed) return false;
    await mailer.send({
      to,
      idempotencyKey: `billing-warning/${claimed.id}`,
      ...billingWarningEmail({
        kind,
        tenantName,
        eventAt,
        billingUrl: `${appUrl}/painel/assinatura`,
      }),
    });
    await db
      .update(billingWarning)
      .set({ sentAt: clock.now() })
      .where(eq(billingWarning.id, claimed.id));
    return true;
  };

  return {
    // Run by the sweep (ADR 0007) after it enforced billing: emails every
    // owner whose Tenant's Trial is ending, charge failed or Bot stopped. The
    // first failure of a kind ends that kind, since the mailer is likely down
    // and waiting out each call's timeout would use up the sweep's time limit.
    // The other kinds still run, so one refused address doesn't block them,
    // and the failure is then rethrown. Returns how many it sent.
    async sendWarnings() {
      if (!enabled || !config) return 0;
      let sent = 0;
      let left = sendBatch;
      const errors: unknown[] = [];
      for (const kind of ["charge_failed", "suspended", "trial_ending"] as const) {
        if (!left) break;
        const warnings = await due(kind, left);
        left -= warnings.length;
        try {
          for (const warning of warnings) if (await deliver(config, warning)) sent += 1;
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "Billing warnings failed");
      return sent;
    },

    // Right after a refused charge's notification. A failure is left to the
    // sweep, which retries and reports it: Mercado Pago's notification was
    // applied either way.
    async sendChargeFailed(tenantId: string) {
      if (!enabled || !config) return;
      try {
        for (const warning of await due("charge_failed", sendBatch, tenantId))
          await deliver(config, warning);
      } catch {}
    },
  };
};
