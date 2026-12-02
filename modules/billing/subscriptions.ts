import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { Database, Transaction } from "@/db/database";
import { organization, subscription, subscriptionCharge } from "@/db/schema";
import { isPlatformAdmin } from "@/modules/identity";
import { forbidden, isOwner, type TenantScope } from "@/modules/tenancy";
import type { Clock } from "@/platform/clock";
import {
  annotateError,
  logError,
  reportDiagnostic,
  reportError,
  type Diagnostics,
} from "@/platform/diagnostics";
import { dayMs } from "@/platform/time";
import { createAttempts, type OurSubscription } from "@/modules/billing/attempts";
import {
  chargedBackStatus,
  chargeStatusOf,
  disputedStatus,
  paidStatuses,
  refundedStatus,
} from "@/modules/billing/charge-status";
import { createUnlimitedBudget, type SweepBudget } from "@/modules/billing/sweep-budget";
import { activeStatus, cancelledStatus, pausedStatus } from "@/modules/billing/provider-status";
import { readSuspensionCause } from "@/modules/billing/suspension";
import type {
  ProviderPayment,
  ProviderSubscription,
  SubscriptionGateway,
} from "@/modules/billing/gateway";

// The Plan: one flat monthly price, in centavos (R$ 99,90).
export const planAmountCents = 9990;
const planReason = "ClickStudio Bots: plano mensal";

// The Grace period (ADR 0012): how long after a failed monthly charge the
// Tenant keeps its Bot while Mercado Pago retries.
const graceDays = 7;
const graceMs = graceDays * dayMs;
const graceEndFrom = (failedAt: Date) => new Date(failedAt.getTime() + graceMs);

// When a new Subscription is first charged, from Mercado Pago's answer rather
// than the `start_date` sent, or null when it is charged now. Mercado Pago
// charges at once a `start_date` on the day of creation (#340): the answer
// then carries the charge, or, if the charge isn't in it yet, a next charge
// one interval later. One that waits keeps the `start_date`'s day at the time
// of day it was created, so less than a day off.
const firstChargeOf = (provider: ProviderSubscription, startDate: Date | null, now: Date) => {
  if (!startDate || provider.lastCharge) return null;
  const at = provider.nextChargeAt ?? startDate;
  if (at <= now || at.getTime() - startDate.getTime() >= dayMs) return null;
  return at;
};

// Whether the Tenant row's Tenant has an active Subscription. For statements
// on `organization`.
export const hasActiveSubscription = sql<boolean>`exists(
  select 1 from ${subscription}
  where ${subscription.tenantId} = ${organization.id} and ${subscription.status} = ${activeStatus}
)`;

// Whether the Tenant row's Tenant pays for the Plan at `now`: its
// Subscription is active with no charge overdue, a failed charge's Grace
// period is still running, or it was cancelled by us with part of the month
// already paid for left. One that a chargeback or a refund ended
// pays for nothing. A Subscription Mercado Pago cancels or pauses once
// its retries are used up pays for nothing after its Grace period. For
// statements on `organization`.
export const paysForPlan = (now: Date) => sql<boolean>`exists(
  select 1 from ${subscription}
  where ${subscription.tenantId} = ${organization.id} and ${subscription.reversedAt} is null and (
    ${subscription.graceEndsAt} > ${now.toISOString()}::timestamptz
    or (${subscription.status} = ${activeStatus} and ${subscription.graceEndsAt} is null)
    or (${subscription.status} = ${cancelledStatus} and ${subscription.paidUntil} > ${now.toISOString()}::timestamptz)
  )
)`;

// A Charge's outcome as it bears on the Subscription: when, and how much, in
// centavos.
type ChargeAttempt = { at: Date; amountCents: number };

// Mercado Pago's card check when subscribing is smaller than the
// Subscription's amount, and is no Charge: it settles nothing, starts no
// Grace period and isn't in the payment history.
const isCardCheck = (row: { amountCents: number }, amountCents: number) =>
  amountCents < row.amountCents;

// A card from the Card Payment Brick: its token, and the last 4 digits the
// Brick showed, when it gives them, kept only to show the owner which card
// pays.
export type BrickCard = { cardToken: string; lastFourDigits?: string | null };

// Mercado Pago's two times for one charge (the payment's and the
// preapproval's) may differ a little. Further apart is another month's.
const sameChargeMs = dayMs;

// How many Subscriptions one sweep run re-reads at most (ADR 0007).
const reconcileBatch = 100;

export type SubscriptionsConfig = {
  gateway: SubscriptionGateway;
  // The billing page's origin, for Mercado Pago's `back_url`.
  appUrl: string;
};

// The owner's side of billing: the billing page, subscribing with a card
// token from the Card Payment Brick, and Mercado Pago's notifications.
// Without `config` (no Mercado Pago credentials) the page says so and
// subscribing is refused.
export const createSubscriptions = ({
  db,
  clock,
  enabled,
  config: given,
  budget: sweepBudget,
  diagnostics,
  onRefusedCharge,
}: {
  db: Database;
  clock: Clock;
  enabled: boolean;
  config: SubscriptionsConfig | null;
  // The sweep run's time for Mercado Pago. Without one, there is no limit.
  budget?: SweepBudget;
  diagnostics?: Diagnostics;
  // Told of the Tenant after a refused payment's notification is
  // applied, card checks and repeated notifications included. Must not throw.
  onRefusedCharge: (tenantId: string) => Promise<void>;
}) => {
  const budget = sweepBudget ?? createUnlimitedBudget(clock);
  const config =
    given && sweepBudget ? { ...given, gateway: sweepBudget.limit(given.gateway) } : given;

  // When the sweep last re-read a Subscription, which orders the next run.
  const setReconciledAt = (
    { mercadoPagoId }: { mercadoPagoId: string },
    reconciledAt: Date | null,
  ) =>
    db
      .update(subscription)
      .set({ reconciledAt })
      .where(eq(subscription.mercadoPagoId, mercadoPagoId));

  // An expected failure: it says why to whoever helps the owner, and alerts
  // nobody.
  const logRefusal = (
    { tenantId }: TenantScope,
    operation: "createSubscription" | "changeCard",
    cause: unknown,
  ) => logError("billing_card_refused", cause, { tenantId, operation }, diagnostics?.log);

  // Only owners subscribe (ADR 0012). With billing off, only the platform
  // administrator does, to try it before launch.
  const canManage = async (scope: TenantScope) =>
    isOwner(scope) && (enabled || (await isPlatformAdmin(db, scope.userId)));

  // With billing off no Trial counts down and nobody is Suspended.
  const tenantState = async (tenantId: string) => {
    const [tenant] = await db
      .select({ trialEndsAt: organization.trialEndsAt, suspendedAt: organization.suspendedAt })
      .from(organization)
      .where(eq(organization.id, tenantId));
    const suspended = enabled && Boolean(tenant?.suspendedAt);
    return {
      trialEndsAt: enabled ? (tenant?.trialEndsAt ?? null) : null,
      suspended,
      suspensionCause: suspended ? await readSuspensionCause(db, tenantId) : null,
    };
  };

  const storedSubscription = async (tenantId: string) => {
    const [row] = await db.select().from(subscription).where(eq(subscription.tenantId, tenantId));
    return row ?? null;
  };

  // A Tenant subscribes when it has no Subscription or only a cancelled one.
  const canSubscribeOver = (stored: { status: string } | null) =>
    !stored || stored.status === cancelledStatus;

  // Mercado Pago may still charge any Subscription that isn't cancelled, a
  // paused one included, so its card can be changed and it can be cancelled.
  const mayStillCharge = (stored: { status: string } | null) =>
    Boolean(stored) && stored!.status !== cancelledStatus;

  // One that a chargeback or a refund ended is only waiting to be cancelled.
  const mayChangeCard = (stored: { status: string; reversedAt: Date | null } | null) =>
    mayStillCharge(stored) && !stored!.reversedAt;

  // Until when the Tenant's Bot replies, as the owner should read it: for a
  // cancelled Subscription, the end of the month already paid for or of its
  // Grace period; for one still charged, the date it would be if cancelled
  // now. Null once that is past or the Tenant is Suspended. Matches what
  // `cancelKeepingPaidPeriod` stores and `paysForPlan` honours.
  const botActiveUntil = (
    stored: {
      status: string;
      nextChargeAt: Date | null;
      graceEndsAt: Date | null;
      paidUntil: Date | null;
      reversedAt: Date | null;
    },
    suspended: boolean,
  ) => {
    if (suspended || stored.reversedAt) return null;
    const end =
      stored.status === cancelledStatus
        ? (stored.paidUntil ?? stored.graceEndsAt)
        : (stored.graceEndsAt ?? stored.nextChargeAt);
    return end && end > clock.now() ? end : null;
  };

  // One of our Subscriptions, found by Mercado Pago's id or by its Tenant.
  // Another preapproval on the account matches nothing.
  const ourSubscription = async (by: { mercadoPagoId: string } | { tenantId: string }) => {
    const [row] = await db
      .select({
        tenantId: subscription.tenantId,
        mercadoPagoId: subscription.mercadoPagoId,
        amountCents: subscription.amountCents,
      })
      .from(subscription)
      .where(
        "mercadoPagoId" in by
          ? eq(subscription.mercadoPagoId, by.mercadoPagoId)
          : eq(subscription.tenantId, by.tenantId),
      );
    return row ?? null;
  };

  // A successful charge of the Subscription's amount ends a Grace period that
  // began before it, and the suspension that Grace period led to, even when
  // the charge is reported only after the sweep Suspended the Tenant. Without
  // a Grace period it ends a suspension that began before it. The card check
  // Mercado Pago makes when subscribing is smaller, and a charge from before
  // either (a replayed notification) settles nothing. Nor does any charge of
  // one that a chargeback or a refund ended. The three writes happen
  // together, holding the Tenant row first (docs/locking.md): whether the
  // suspension ends depends on the Grace period still being there.
  const recordCharge = async (row: OurSubscription, charge: ChargeAttempt) => {
    if (isCardCheck(row, charge.amountCents)) return;
    const ours = eq(subscription.mercadoPagoId, row.mercadoPagoId);
    const tenant = eq(organization.id, row.tenantId);
    await db.transaction(async (tx) => {
      await tx.select({ id: organization.id }).from(organization).where(tenant).for("update");
      const [current] = await tx
        .select({ reversedAt: subscription.reversedAt })
        .from(subscription)
        .where(ours);
      if (!current || current.reversedAt) return;
      const endedGrace = await tx
        .update(subscription)
        .set({ graceEndsAt: null })
        .where(and(ours, lte(subscription.graceEndsAt, graceEndFrom(charge.at))))
        .returning({ id: subscription.id });
      await tx
        .update(subscription)
        .set({ lastChargedAt: charge.at })
        .where(
          and(
            ours,
            or(isNull(subscription.lastChargedAt), lt(subscription.lastChargedAt, charge.at)),
          ),
        );
      await tx
        .update(organization)
        .set({ suspendedAt: null })
        .where(
          and(tenant, endedGrace.length ? undefined : lte(organization.suspendedAt, charge.at)),
        );
    });
  };

  // A refused charge of the Subscription's amount starts its Grace period,
  // unless one is already running, a later charge succeeded, or the Tenant is
  // already Suspended (it has no Bot to keep).
  const recordFailedCharge = (row: OurSubscription, failure: ChargeAttempt) =>
    isCardCheck(row, failure.amountCents)
      ? undefined
      : db
          .update(subscription)
          .set({ graceEndsAt: graceEndFrom(failure.at) })
          .where(
            and(
              eq(subscription.mercadoPagoId, row.mercadoPagoId),
              isNull(subscription.graceEndsAt),
              isNull(subscription.reversedAt),
              or(isNull(subscription.lastChargedAt), lt(subscription.lastChargedAt, failure.at)),
              notExists(
                db
                  .select({ id: organization.id })
                  .from(organization)
                  .where(
                    and(
                      eq(organization.id, subscription.tenantId),
                      isNotNull(organization.suspendedAt),
                    ),
                  ),
              ),
            ),
          );

  // Applies Mercado Pago's current state to the Subscription it names, unless
  // a newer state is already stored, and counts its latest charge.
  const applySubscription = async (provider: ProviderSubscription) => {
    await db
      .update(subscription)
      .set({
        status: provider.status,
        ...(provider.payerEmail ? { payerEmail: provider.payerEmail } : {}),
        amountCents: provider.amountCents,
        nextChargeAt: provider.nextChargeAt,
        providerModifiedAt: provider.modifiedAt,
      })
      .where(
        and(
          eq(subscription.mercadoPagoId, provider.id),
          lte(subscription.providerModifiedAt, provider.modifiedAt),
        ),
      );
    if (!provider.lastCharge) return;
    const row = await ourSubscription({ mercadoPagoId: provider.id });
    if (row) await recordCharge(row, provider.lastCharge);
  };

  // A payment's state as a stored Charge, and the guard that keeps an older
  // read from overwriting a newer one.
  const chargeValues = (payment: ProviderPayment) => ({
    status: chargeStatusOf(payment),
    amountCents: payment.amountCents,
    chargedAt: payment.createdAt,
    providerModifiedAt: payment.modifiedAt,
  });
  const notNewerThan = (payment: ProviderPayment) =>
    lte(subscriptionCharge.providerModifiedAt, payment.modifiedAt);

  // Tells the platform administrator that a Charge is disputed or was charged
  // back, naming the Tenant and nothing of the payment. Repeated with its
  // notification, so an interrupted one isn't lost; Sentry groups them.
  const alertDispute = async (tenantId: string, payment: ProviderPayment) => {
    const status = chargeStatusOf(payment);
    if (status === disputedStatus)
      await reportDiagnostic(diagnostics, { kind: "billing_charge_disputed", tenantId });
    else if (status === chargedBackStatus)
      await reportDiagnostic(diagnostics, { kind: "billing_charged_back", tenantId });
  };

  // Stores the Charge for the owner's payment history, unless a newer state
  // of it is already stored. Returns whether it stored one: a card check isn't.
  const storeCharge = async (row: OurSubscription, payment: ProviderPayment) => {
    if (isCardCheck(row, payment.amountCents)) return false;
    const values = { ...chargeValues(payment), subscriptionMercadoPagoId: row.mercadoPagoId };
    const [stored] = await db
      .insert(subscriptionCharge)
      .values({ tenantId: row.tenantId, mercadoPagoId: payment.id, ...values })
      .onConflictDoUpdate({
        target: subscriptionCharge.mercadoPagoId,
        set: values,
        setWhere: notNewerThan(payment),
      })
      .returning({ id: subscriptionCharge.id });
    return Boolean(stored);
  };

  // A payment that is no longer one of our Subscriptions' (it charged one
  // the owner has since replaced) still updates its stored Charge, so a
  // later refund shows. It stores nothing new, and ends no Subscription.
  const refreshStoredCharge = async (payment: ProviderPayment) => {
    const [stored] = await db
      .update(subscriptionCharge)
      .set(chargeValues(payment))
      .where(and(eq(subscriptionCharge.mercadoPagoId, payment.id), notNewerThan(payment)))
      .returning({ tenantId: subscriptionCharge.tenantId });
    if (stored) await alertDispute(stored.tenantId, payment);
  };

  const isStoredCharge = async (payment: ProviderPayment) => {
    const [stored] = await db
      .select({ id: subscriptionCharge.id })
      .from(subscriptionCharge)
      .where(eq(subscriptionCharge.mercadoPagoId, payment.id));
    return Boolean(stored);
  };

  // Whether the refunded payment is the latest paid Charge: refunding an older
  // month leaves the current one paid.
  const isLatestPaid = async (
    tx: Transaction,
    row: OurSubscription,
    lastChargedAt: Date | null,
    payment: ProviderPayment,
  ) => {
    const paidAt = payment.approvedAt ?? payment.createdAt;
    if (lastChargedAt && lastChargedAt.getTime() > paidAt.getTime() + sameChargeMs) return false;
    const [newer] = await tx
      .select({ id: subscriptionCharge.id })
      .from(subscriptionCharge)
      .where(
        and(
          eq(subscriptionCharge.subscriptionMercadoPagoId, row.mercadoPagoId),
          inArray(subscriptionCharge.status, paidStatuses),
          gt(subscriptionCharge.chargedAt, payment.createdAt),
        ),
      )
      .limit(1);
    return !newer;
  };

  // Ends the Subscription after a chargeback of any of its Charges, or a full
  // refund of the latest paid one (#298). Only the first does anything: the
  // Subscription pays for nothing any more, what the Tenant's attempts left at
  // Mercado Pago before this is never adopted, and the Tenant is Suspended at
  // once unless its Trial is still running. The transaction holds the Tenant
  // row first (docs/locking.md), and Mercado Pago is called after it.
  const reverse = async (row: OurSubscription, payment: ProviderPayment) => {
    const status = chargeStatusOf(payment);
    if (status !== chargedBackStatus && status !== refundedStatus) return;
    const ours = eq(subscription.mercadoPagoId, row.mercadoPagoId);
    const tenant = eq(organization.id, row.tenantId);
    await db.transaction(async (tx) => {
      await tx.select({ id: organization.id }).from(organization).where(tenant).for("update");
      const [current] = await tx
        .select({
          reversedAt: subscription.reversedAt,
          lastChargedAt: subscription.lastChargedAt,
        })
        .from(subscription)
        .where(ours);
      if (!current || current.reversedAt) return;
      if (
        status === refundedStatus &&
        !(await isLatestPaid(tx, row, current.lastChargedAt, payment))
      )
        return;
      const now = clock.now();
      await tx
        .update(subscription)
        .set({ reversedAt: now, graceEndsAt: null, paidUntil: null, disownedAt: now })
        .where(ours);
      if (!enabled) return;
      await tx
        .update(organization)
        .set({ suspendedAt: now })
        .where(
          and(
            tenant,
            isNull(organization.suspendedAt),
            isNull(organization.canceledAt),
            lte(organization.trialEndsAt, now),
          ),
        );
    });
  };

  // Mercado Pago charged a Subscription after a chargeback or a refund ended
  // it, before it could be cancelled. It settles nothing, so a person must
  // refund it.
  const reportChargedAfterReversal = async (row: OurSubscription, chargedAt: Date) => {
    const [after] = await db
      .select({ id: subscription.id })
      .from(subscription)
      .where(
        and(
          eq(subscription.mercadoPagoId, row.mercadoPagoId),
          lt(subscription.reversedAt, chargedAt),
        ),
      );
    if (after)
      await reportDiagnostic(diagnostics, {
        kind: "billing_charged_after_reversal",
        tenantId: row.tenantId,
      });
  };

  // A charge of one of our Subscriptions: an approved one may end the Grace
  // period and the suspension, a rejected one starts the Grace period, and a
  // chargeback or a full refund may end the Subscription. A read older than
  // the one stored ends and alerts nothing.
  const applyPayment = async (row: OurSubscription, payment: ProviderPayment) => {
    const stored = await storeCharge(row, payment);
    if (stored) {
      await reverse(row, payment);
      await alertDispute(row.tenantId, payment);
    }
    if (payment.status === "approved" && payment.approvedAt) {
      await recordCharge(row, { at: payment.approvedAt, amountCents: payment.amountCents });
      if (stored) await reportChargedAfterReversal(row, payment.approvedAt);
    } else if (payment.status === "rejected")
      await recordFailedCharge(row, { at: payment.createdAt, amountCents: payment.amountCents });
  };

  // Cancels a Subscription that a chargeback or a refund ended, so the card is
  // never charged again. A failure is reported and left to the sweep.
  const cancelReversed = async ({ tenantId, mercadoPagoId }: OurSubscription) => {
    const [waiting] = await db
      .select({ id: subscription.id })
      .from(subscription)
      .where(
        and(
          eq(subscription.mercadoPagoId, mercadoPagoId),
          isNotNull(subscription.reversedAt),
          ne(subscription.status, cancelledStatus),
        ),
      );
    if (!waiting) return;
    try {
      await applySubscription(
        await config!.gateway.updateSubscription(mercadoPagoId, { status: "cancelled" }),
      );
    } catch (error) {
      await reportError(diagnostics, "billing_cancel_failed", error, { tenantId });
    }
  };

  // A payment notification: refreshes the Subscription, then applies the
  // payment.
  const settle = async (row: OurSubscription, payment: ProviderPayment) => {
    await applySubscription(await config!.gateway.fetchSubscription(row.mercadoPagoId));
    await applyPayment(row, payment);
    await cancelReversed(row);
    if (payment.status === "rejected") await onRefusedCharge(row.tenantId);
  };

  const attempts = createAttempts({
    db,
    clock,
    config,
    budget,
    diagnostics,
    ourSubscription,
    applySubscription,
    applyPayment,
    storeCharge,
    alertDispute,
  });

  // The Subscription a payment charged, when only its external reference says
  // (the Subscription's id isn't in the payments reference): the one of the
  // attempt it names, or of the Tenant.
  const subscriptionByReference = async (reference: string) => {
    const mercadoPagoId = await attempts.preapprovalOf(reference);
    if (mercadoPagoId) return { mercadoPagoId };
    const row = await ourSubscription({ tenantId: reference });
    return row && { mercadoPagoId: row.mercadoPagoId };
  };

  // The unknown preapproval a payment or a charge names. The payment's own
  // reference doesn't say whose it is, but when it names another application,
  // one that can't be read is taken to be that application's.
  const settleNamed = async (mercadoPagoId: string, reference: string | null) => {
    const foreign = Boolean(reference) && !(await attempts.tenantNamed(reference));
    const provider = await attempts.find(mercadoPagoId).catch((error) => {
      if (foreign) return null;
      throw error;
    });
    return provider && attempts.settleUnknown(provider);
  };

  // A payment's notification: settles it on the Subscription it charged. One
  // we don't know is settled first, since it may be ours. A payment that names
  // one of our Tenants and whose Subscription can't be found throws, so it is
  // reported and Mercado Pago sends it again.
  // A card check is no charge, so one alone looks for nothing.
  const receivePayment = async (payment: ProviderPayment, subscriptionId: string | null) => {
    const reference = payment.externalReference;
    if (!subscriptionId && isCardCheck({ amountCents: planAmountCents }, payment.amountCents))
      return void (await refreshStoredCharge(payment));
    const charged = subscriptionId
      ? { mercadoPagoId: subscriptionId }
      : reference && (await subscriptionByReference(reference));
    if (charged) {
      const known = await ourSubscription(charged);
      if (known) return settle(known, payment);
      const unknown = await settleNamed(charged.mercadoPagoId, reference);
      if (unknown?.settlement === "cancelled")
        return attempts.recordUnwantedCharge(unknown.tenantId, unknown.provider, payment);
      const row = await ourSubscription(charged);
      if (row) return settle(row, payment);
      if (unknown?.settlement === "replaced") {
        // One never stored has nothing to refresh, but is told of all the same.
        if (await isStoredCharge(payment)) await refreshStoredCharge(payment);
        else await alertDispute(unknown.tenantId, payment);
        return;
      }
    }
    await refreshStoredCharge(payment);
    const tenantId = await attempts.tenantNamed(reference);
    if (tenantId && !(await isStoredCharge(payment)))
      throw annotateError(new Error("The payment's Subscription was not found"), { tenantId });
  };

  // Cancels one of our Subscriptions at Mercado Pago, so it is never charged
  // again, keeping what is already paid for. It re-reads Mercado Pago first,
  // so a charge whose notification was lost still counts, and records the
  // next charge date as the end of the Trial or of the month already paid
  // for. With a charge overdue nothing is paid for, and the Grace period
  // decides, and a Suspended Tenant has nothing paid for either. One Mercado
  // Pago already cancelled is left as it is. `paid_until` is written before
  // Mercado Pago is called and kept if the call fails: it counts only once
  // the status is cancelled, so neither the cancellation's own notification
  // nor a call that timed out after Mercado Pago cancelled loses the paid
  // month. A cancel tried again recomputes it. Before that, nothing the
  // Tenant's attempts left at Mercado Pago before it asked (`askedAt`) can be
  // adopted any more, and one adopted since is the one cancelled.
  const cancelKeepingPaidPeriod = async (tenantId: string, askedAt: Date) => {
    const mercadoPagoId = await attempts.disown(tenantId, askedAt);
    if (!mercadoPagoId) return;
    const current = await config!.gateway.fetchSubscription(mercadoPagoId);
    await applySubscription(current);
    if (current.status === cancelledStatus) return;
    const ours = eq(subscription.mercadoPagoId, mercadoPagoId);
    const [stored] = await db
      .select({ graceEndsAt: subscription.graceEndsAt, suspendedAt: organization.suspendedAt })
      .from(subscription)
      .innerJoin(organization, eq(organization.id, subscription.tenantId))
      .where(ours);
    const paidUntil = stored?.graceEndsAt || stored?.suspendedAt ? null : current.nextChargeAt;
    await db
      .update(subscription)
      .set({ paidUntil })
      .where(and(ours, isNull(subscription.reversedAt)));
    await applySubscription(
      await config!.gateway.updateSubscription(mercadoPagoId, { status: "cancelled" }),
    );
  };

  return {
    canManage,

    // What the billing page shows.
    async checkout(scope: TenantScope) {
      if (!(await canManage(scope))) return forbidden;
      const stored = await storedSubscription(scope.tenantId);
      const state = await tenantState(scope.tenantId);
      const cancelled = stored?.status === cancelledStatus;
      return {
        ok: true as const,
        planAmountCents,
        ...state,
        available: Boolean(config),
        // Whether the card form shows.
        canSubscribe: canSubscribeOver(stored),
        // Whether "Alterar cartão" shows.
        canChangeCard: mayChangeCard(stored),
        // Whether "Cancelar assinatura" shows.
        canCancel: mayStillCharge(stored),
        subscription: stored && {
          active: stored.status === activeStatus,
          status: stored.status,
          payerEmail: stored.payerEmail,
          amountCents: stored.amountCents,
          nextChargeAt: stored.nextChargeAt,
          // Set while a failed charge is overdue: the Bot stops on this date
          // unless a charge succeeds first.
          graceEndsAt: stored.graceEndsAt,
          // Set once cancelled by the owner: the end of the Trial or of the
          // month already paid for.
          paidUntil: cancelled ? stored.paidUntil : null,
          // Until when the Bot replies once cancelled (or would, if cancelled
          // now), or null.
          botActiveUntil: botActiveUntil(stored, state.suspended),
          // The card that pays, or null when nothing is known of it.
          card:
            stored.cardBrand || stored.cardLastFour
              ? { brand: stored.cardBrand, lastFour: stored.cardLastFour }
              : null,
        },
      };
    },

    // The owner's payment history: every Charge of the scope's Tenant,
    // newest first, refusals and refunds included.
    async charges(scope: TenantScope) {
      if (!(await canManage(scope))) return forbidden;
      const charges = await db
        .select({
          id: subscriptionCharge.mercadoPagoId,
          status: subscriptionCharge.status,
          amountCents: subscriptionCharge.amountCents,
          chargedAt: subscriptionCharge.chargedAt,
        })
        .from(subscriptionCharge)
        .where(eq(subscriptionCharge.tenantId, scope.tenantId))
        .orderBy(desc(subscriptionCharge.chargedAt), desc(subscriptionCharge.mercadoPagoId));
      return { ok: true as const, charges };
    },

    // Subscribes the scope's Tenant with a card token from the Brick. During
    // the Trial the first charge waits until after the Trial end; otherwise
    // (Suspended, or billing off) the card is charged now. `firstChargeAt` is
    // the date Mercado Pago answered, or null when it charges now. A Tenant
    // whose Subscription isn't cancelled can't subscribe again. An attempt
    // that never got its answer is settled first: if it did create the
    // Subscription, that one is kept and nothing new is created (`recovered`).
    async subscribe(scope: TenantScope, card: BrickCard & { payerEmail: string }) {
      if (!(await canManage(scope))) return forbidden;
      if (!config) return { ok: false as const, error: "unavailable" as const };
      const alreadySubscribed = { ok: false as const, error: "already_subscribed" as const };
      if (!canSubscribeOver(await storedSubscription(scope.tenantId))) return alreadySubscribed;

      const recovered = await attempts.settleOpenOf(scope);
      const previous = await storedSubscription(scope.tenantId);
      if (previous && !canSubscribeOver(previous)) {
        if (!recovered) return alreadySubscribed;
        const { suspended } = await tenantState(scope.tenantId);
        const { nextChargeAt } = previous;
        return {
          ok: true as const,
          firstChargeAt: nextChargeAt && nextChargeAt > clock.now() ? nextChargeAt : null,
          afterPaidMonth: false,
          suspended,
          recovered: true,
        };
      }

      // The first charge waits for the Trial end, or for the end of the month
      // a cancelled Subscription already paid for, so nothing is charged twice.
      const { trialEndsAt, suspended } = await tenantState(scope.tenantId);
      const ahead = (date: Date | null | undefined) =>
        !suspended && date && date > clock.now() ? date : null;
      const trialEnd = ahead(trialEndsAt);
      const paidEnd = ahead(previous?.paidUntil);
      const afterPaidMonth = Boolean(paidEnd && (!trialEnd || paidEnd > trialEnd));
      const end = afterPaidMonth ? paidEnd : trialEnd;
      // Mercado Pago charges on the `start_date`'s calendar day, at the time
      // of day the Subscription was created, and at once when that day is
      // today (#340): up to a day before the date sent. A day later, the
      // charge always lands after the end, within two days of it.
      const startDate = end && new Date(end.getTime() + dayMs);
      // A failure from here on leaves the attempt open: if the Subscription
      // was created, its notification, the sweep or a retry adopts it.
      const attempt = await attempts.open(scope, card);
      const created = await config.gateway.createSubscription({
        cardToken: card.cardToken,
        payerEmail: card.payerEmail,
        amountCents: planAmountCents,
        startDate,
        reason: planReason,
        externalReference: attempt.reference,
        idempotencyKey: attempt.id,
        backUrl: `${config.appUrl}/painel/assinatura`,
      });
      const cardRejected = { ok: false as const, error: "card_rejected" as const };
      if (!created.ok) {
        logRefusal(scope, "createSubscription", created.cause);
        await attempts.close(attempt, "nothing");
        return cardRejected;
      }
      const provider = created.subscription;
      await attempts.recordPreapproval(attempt, provider.id);
      // With a card token Mercado Pago authorizes at once or refuses. Anything
      // else might charge later, so it is cancelled. Of two subscribes at once
      // one is stored and the other cancelled.
      const active = provider.status === activeStatus;
      const stored = active ? await attempts.store(attempt, provider) : "refused";
      if (stored !== "stored" && (await attempts.discard(attempt, provider.id)) === "discarded")
        return active ? alreadySubscribed : cardRejected;
      await attempts.close(attempt, "subscribed");
      const firstChargeAt = firstChargeOf(provider, startDate, clock.now());
      return {
        ok: true as const,
        firstChargeAt,
        // Whether the first charge waits for the month already paid for,
        // rather than for the Trial end.
        afterPaidMonth: Boolean(firstChargeAt) && afterPaidMonth,
        suspended,
        // Whether an earlier attempt had already made it.
        recovered: false,
      };
    },

    // "Alterar cartão": the owner's new card from the Brick replaces the one
    // that pays the Subscription. Its id, amount and charge date stay, and a
    // paused one is resumed. Mercado Pago doesn't document charging an
    // overdue amount when the card changes: its retries charge the new card,
    // and that charge ends the Grace period as any successful charge does.
    // `overdue` says a failed charge is still waiting for one, with a Grace
    // period or, for one refused while Suspended, without.
    async changeCard(scope: TenantScope, card: BrickCard) {
      if (!(await canManage(scope))) return forbidden;
      if (!config) return { ok: false as const, error: "unavailable" as const };
      const stored = await storedSubscription(scope.tenantId);
      if (!stored || !mayChangeCard(stored))
        return { ok: false as const, error: "no_subscription" as const };

      const changed = await config.gateway.changeCard(stored.mercadoPagoId, {
        cardToken: card.cardToken,
        resume: stored.status === pausedStatus,
      });
      if (!changed.ok) {
        logRefusal(scope, "changeCard", changed.cause);
        return { ok: false as const, error: "card_rejected" as const };
      }
      await db
        .update(subscription)
        .set({
          cardBrand: changed.subscription.cardBrand,
          cardLastFour: card.lastFourDigits ?? null,
        })
        .where(eq(subscription.mercadoPagoId, stored.mercadoPagoId));
      await applySubscription(changed.subscription);
      const after = await storedSubscription(scope.tenantId);
      const { suspensionCause } = await tenantState(scope.tenantId);
      return {
        ok: true as const,
        overdue: Boolean(after?.graceEndsAt) || suspensionCause === "charge_unpaid",
      };
    },

    // The owner cancels the Subscription. Mercado Pago never charges it again,
    // and the Tenant keeps its Bot until the end of the Trial or of the month
    // already paid for (no refunds for part of a month), or of a running
    // Grace period, and is then Suspended by the sweep. `endsAt` is that
    // date, or null when the Bot has already stopped.
    async cancelSubscription(scope: TenantScope) {
      if (!(await canManage(scope))) return forbidden;
      if (!config) return { ok: false as const, error: "unavailable" as const };
      const askedAt = clock.now();
      const stored = await storedSubscription(scope.tenantId);
      if (!stored || stored.status === cancelledStatus)
        return { ok: false as const, error: "no_subscription" as const };

      await cancelKeepingPaidPeriod(scope.tenantId, askedAt);
      const after = await storedSubscription(scope.tenantId);
      const { suspended } = await tenantState(scope.tenantId);
      return { ok: true as const, endsAt: after && botActiveUntil(after, suspended) };
    },

    // A canceled Tenant (`organization.canceled_at`) is never charged again:
    // its Subscription is cancelled at Mercado Pago, keeping the paid period
    // in case the Tenant is reactivated. So is any Tenant's that a chargeback
    // or a refund ended, with no paid period. Run by the cancel command right away
    // and by every sweep, with billing on or off, so one Mercado Pago failed
    // to cancel is retried, not dropped. Like `reconcile`, the first failure
    // ends the run and is rethrown, what the budget has no time for waits for
    // the next run, and the ones tried longest ago go first.
    // Without Mercado Pago configured it can cancel nothing, and reports that
    // if there is something to cancel: once, since the cause is the same for
    // all. Returns how many it cancelled.
    async cancelForCanceledTenants() {
      const toCancel = and(
        or(isNotNull(organization.canceledAt), isNotNull(subscription.reversedAt)),
        ne(subscription.status, cancelledStatus),
      );
      if (!config) {
        const [waiting] = await db
          .select({ id: subscription.id })
          .from(subscription)
          .innerJoin(organization, eq(organization.id, subscription.tenantId))
          .where(toCancel)
          .limit(1);
        if (waiting) await reportDiagnostic(diagnostics, { kind: "billing_cancel_unconfigured" });
        return 0;
      }
      // Before they are read: one subscribed again since is left alone.
      const askedAt = clock.now();
      const due = await db
        .select({
          tenantId: subscription.tenantId,
          mercadoPagoId: subscription.mercadoPagoId,
          reconciledAt: subscription.reconciledAt,
        })
        .from(subscription)
        .innerJoin(organization, eq(organization.id, subscription.tenantId))
        .where(toCancel)
        .orderBy(sql`${subscription.reconciledAt} asc nulls first`, asc(subscription.id))
        .limit(reconcileBatch);
      return budget.each("cancel-canceled-tenant-subscriptions", due, {
        stamp: (row) => setReconciledAt(row, clock.now()),
        work: ({ tenantId }) => cancelKeepingPaidPeriod(tenantId, askedAt),
        putBack: (row) => setReconciledAt(row, row.reconciledAt),
      });
    },

    // A verified Mercado Pago notification. The body is only a signal: the
    // resource is fetched from Mercado Pago and applied idempotently, so a
    // repeated or out-of-order notification changes nothing more. One about a
    // preapproval we don't know whose reference names one of our Tenants is
    // never ignored: it is adopted or cancelled. Other topics are ignored.
    async receiveNotification({ type, id }: { type: string; id: string }) {
      if (!config) return;
      const { gateway } = config;
      if (type === "subscription_preapproval") {
        const provider = await gateway.fetchSubscription(id);
        if (await ourSubscription({ mercadoPagoId: id })) await applySubscription(provider);
        else await attempts.settleUnknown(provider);
      } else if (type === "subscription_authorized_payment") {
        const invoice = await gateway.fetchAuthorizedPayment(id);
        const mercadoPagoId = invoice.subscriptionId;
        if (invoice.paymentId)
          await receivePayment(await gateway.fetchPayment(invoice.paymentId), mercadoPagoId);
        // Not charged yet, but it names a preapproval that may be ours.
        else if (!(await ourSubscription({ mercadoPagoId })))
          await settleNamed(mercadoPagoId, null);
      } else if (type === "payment") {
        const payment = await gateway.fetchPayment(id);
        await receivePayment(payment, payment.subscriptionId);
      } else if (type === "topic_chargebacks_wh") {
        // Whether the disputed payment is always notified too isn't documented.
        for (const paymentId of await gateway.fetchChargebackPaymentIds(id)) {
          const payment = await gateway.fetchPayment(paymentId);
          await receivePayment(payment, payment.subscriptionId);
        }
      }
    },

    // Run by every sweep, with billing on or off, before `reconcile`.
    settleAttempts: attempts.settleDue,

    // Run by the sweep before it enforces deadlines: re-reads from Mercado
    // Pago what a lost notification would have told us. To keep each run
    // cheap (ADR 0011) it reads only active Subscriptions whose charge is due
    // (a successful one moves the next charge a month ahead) or that have a
    // Grace period; one on Trial, already charged this month, or cancelled
    // costs nothing. At most `reconcileBatch` per run, the ones re-read
    // longest ago first. The first failure ends the run and is rethrown:
    // Mercado Pago is likely down, and waiting out each call's timeout would
    // use up the sweep's time limit. The failed one goes to the back, so it
    // doesn't block the others next run. What the budget has no time for waits
    // for the next run, and fails nothing.
    async reconcile() {
      if (!config) return;
      const { gateway } = config;
      const due = await db
        .select({
          tenantId: subscription.tenantId,
          mercadoPagoId: subscription.mercadoPagoId,
          amountCents: subscription.amountCents,
          reconciledAt: subscription.reconciledAt,
        })
        .from(subscription)
        .where(
          and(
            eq(subscription.status, activeStatus),
            or(isNotNull(subscription.graceEndsAt), lte(subscription.nextChargeAt, clock.now())),
          ),
        )
        .orderBy(sql`${subscription.reconciledAt} asc nulls first`, asc(subscription.id))
        .limit(reconcileBatch);
      await budget.each("enforce-billing", due, {
        stamp: (row) => setReconciledAt(row, clock.now()),
        work: async (row) => {
          await applySubscription(await gateway.fetchSubscription(row.mercadoPagoId));
          const latest = await gateway.fetchLatestAuthorizedPayment(row.mercadoPagoId);
          if (latest?.paymentId)
            await applyPayment(row, await gateway.fetchPayment(latest.paymentId));
        },
        putBack: (row) => setReconciledAt(row, row.reconciledAt),
      });
    },
  };
};
