import { randomBytes } from "node:crypto";
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { Database } from "@/db/database";
import { organization, subscription, subscriptionAttempt } from "@/db/schema";
import type { Clock } from "@/platform/clock";
import { reportDiagnostic, writeDiagnostic, type Diagnostics } from "@/platform/diagnostics";
import type {
  ProviderPayment,
  ProviderSubscription,
  SubscriptionGateway,
} from "@/modules/billing/gateway";
import { activeStatus, cancelledStatus } from "@/modules/billing/provider-status";

type Attempt = typeof subscriptionAttempt.$inferSelect;
type OurSubscription = { tenantId: string; mercadoPagoId: string; amountCents: number };
// Whose an unknown preapproval is. One made before attempts were recorded
// has none.
type Owner = { tenantId: string; attempt: Attempt | null };

// How long a subscribe may still be running: one Mercado Pago call, which
// times out after 10 seconds, and what comes after it. Until then its own
// answer decides, and the sweep leaves it alone.
const inFlightMs = 60 * 1000;

// How long an attempt is looked for. How soon Mercado Pago's search finds a
// new preapproval isn't documented.
const searchMs = 3 * 24 * 60 * 60 * 1000;

// How many attempts one sweep run looks for at most (ADR 0007).
const attemptBatch = 20;

// Short and plain: Mercado Pago documents no limit for a preapproval's
// `external_reference`, but other APIs of theirs take 64 characters of
// letters, digits, `-` and `_`.
const newReference = (tenantId: string) => `${tenantId}_${randomBytes(12).toString("hex")}`;

// The Tenant a reference may name: all of it (as before attempts), or what
// comes before its suffix.
const tenantIdsIn = (reference: string) => {
  const suffix = /^(.+)_[0-9a-f]{24}$/.exec(reference);
  return suffix ? [reference, suffix[1]] : [reference];
};

// Subscription attempts (#292): each subscribe is recorded before Mercado Pago
// is called, so a preapproval that exists there without our record is never
// left to charge the card unseen. Notifications, the sweep and the owner's
// retry all settle one the same way: it becomes the Tenant's Subscription or
// is cancelled.
export const createAttempts = ({
  db,
  clock,
  config,
  diagnostics,
  ourSubscription,
  applySubscription,
  applyLatestCharge,
  storeCharge,
}: {
  db: Database;
  clock: Clock;
  config: { gateway: SubscriptionGateway } | null;
  diagnostics?: Diagnostics;
  ourSubscription: (
    by: { mercadoPagoId: string } | { tenantId: string },
  ) => Promise<OurSubscription | null>;
  applySubscription: (provider: ProviderSubscription) => Promise<void>;
  applyLatestCharge: (row: OurSubscription) => Promise<void>;
  storeCharge: (row: OurSubscription, payment: ProviderPayment) => Promise<boolean>;
}) => {
  const inFlight = (attempt: Attempt | null) =>
    Boolean(attempt) && clock.now().getTime() - attempt!.attemptedAt.getTime() < inFlightMs;

  const report = (
    kind:
      "billing_preapproval_adopted" | "billing_preapproval_cancelled" | "billing_duplicate_charged",
    tenantId: string,
  ) => reportDiagnostic(diagnostics, { kind, tenantId });

  const update = (attempt: Attempt, values: Partial<Attempt>) =>
    db.update(subscriptionAttempt).set(values).where(eq(subscriptionAttempt.id, attempt.id));

  // An attempt that became the Subscription stays so, even if it also created
  // a second preapproval.
  const close = (
    attempt: Attempt,
    outcome: NonNullable<Attempt["outcome"]>,
    mercadoPagoId = attempt.mercadoPagoId,
  ) =>
    db
      .update(subscriptionAttempt)
      .set({ outcome, ...(mercadoPagoId ? { mercadoPagoId } : {}) })
      .where(
        and(
          eq(subscriptionAttempt.id, attempt.id),
          or(isNull(subscriptionAttempt.outcome), ne(subscriptionAttempt.outcome, "subscribed")),
        ),
      );

  const attemptNamed = async (reference: string) => {
    const [attempt] = await db
      .select()
      .from(subscriptionAttempt)
      .where(eq(subscriptionAttempt.reference, reference));
    return attempt ?? null;
  };

  // Whose a preapproval with this reference is, or null when it isn't ours:
  // another application's on the same account.
  const ownerOf = async (reference: string | null): Promise<Owner | null> => {
    if (!reference) return null;
    const attempt = await attemptNamed(reference);
    if (attempt) return { tenantId: attempt.tenantId, attempt };
    const [tenant] = await db
      .select({ id: organization.id })
      .from(organization)
      .where(inArray(organization.id, tenantIdsIn(reference)));
    return tenant ? { tenantId: tenant.id, attempt: null } : null;
  };

  // Stores the preapproval as the Tenant's Subscription, over a cancelled one
  // only. `known` when it already is (its notification came before its
  // answer), and `taken` when the Tenant has another or no longer wants it.
  const store = async (
    tenantId: string,
    provider: ProviderSubscription,
    attempt: Attempt | null,
  ): Promise<"stored" | "known" | "taken"> => {
    const values = {
      mercadoPagoId: provider.id,
      status: provider.status,
      payerEmail: provider.payerEmail ?? attempt?.payerEmail ?? "",
      amountCents: provider.amountCents,
      nextChargeAt: provider.nextChargeAt,
      providerModifiedAt: provider.modifiedAt,
      graceEndsAt: null,
      lastChargedAt: null,
      paidUntil: null,
      cardBrand: provider.cardBrand,
      cardLastFour: attempt?.cardLastFour ?? null,
    };
    const stillWanted =
      attempt &&
      notExists(
        db
          .select({ id: subscriptionAttempt.id })
          .from(subscriptionAttempt)
          .where(
            and(eq(subscriptionAttempt.id, attempt.id), isNotNull(subscriptionAttempt.unwantedAt)),
          ),
      );
    const [stored] = await db
      .insert(subscription)
      .values({ tenantId, ...values })
      .onConflictDoUpdate({
        target: subscription.tenantId,
        set: values,
        setWhere: and(
          eq(subscription.status, cancelledStatus),
          ne(subscription.mercadoPagoId, provider.id),
          stillWanted ?? undefined,
        ),
      })
      .returning({ id: subscription.id });
    if (stored) return "stored";
    return (await ourSubscription({ mercadoPagoId: provider.id })) ? "known" : "taken";
  };

  // Cancels a preapproval that isn't the Tenant's Subscription. One already
  // cancelled, by another run, counts as done.
  const cancelStranger = async (id: string) => {
    const { gateway } = config!;
    try {
      await gateway.updateSubscription(id, { status: "cancelled" });
    } catch (error) {
      const current = await gateway.fetchSubscription(id).catch(() => null);
      if (current?.status !== cancelledStatus) throw error;
    }
  };

  // A Charge of a preapproval that was cancelled as a duplicate: it shows in
  // the owner's payment history, and an approved one is reported for a person
  // to refund. Nothing is refunded automatically.
  const recordDuplicateCharge = async (
    { tenantId, provider }: { tenantId: string; provider: ProviderSubscription },
    payment: ProviderPayment,
  ) => {
    const stored = await storeCharge(
      { tenantId, mercadoPagoId: provider.id, amountCents: provider.amountCents },
      payment,
    );
    if (stored && payment.status === "approved")
      await report("billing_duplicate_charged", tenantId);
  };

  const recordLatestDuplicateCharge = async (tenantId: string, provider: ProviderSubscription) => {
    const { gateway } = config!;
    const latest = await gateway.fetchLatestAuthorizedPayment(provider.id);
    if (!latest?.paymentId) return;
    const payment = await gateway.fetchPayment(latest.paymentId);
    await recordDuplicateCharge({ tenantId, provider }, payment);
  };

  // Whether the preapproval becomes the Tenant's Subscription. Before giving
  // up, the one stored is read again: Mercado Pago may have cancelled it
  // without us hearing, and the Tenant would end with none.
  const adopt = async (
    tenantId: string,
    provider: ProviderSubscription,
    attempt: Attempt | null,
  ) => {
    if (provider.status !== activeStatus || attempt?.unwantedAt) return false;
    if ((await store(tenantId, provider, attempt)) !== "taken") return true;
    const current = await ourSubscription({ tenantId });
    if (!current) return false;
    await applySubscription(await config!.gateway.fetchSubscription(current.mercadoPagoId));
    return (await store(tenantId, provider, attempt)) !== "taken";
  };

  // A Tenant Suspended after it subscribed, because we didn't know it had,
  // wouldn't have been: its suspension ends. One Suspended before that waits
  // for its charge.
  const liftSuspensionSince = ({ tenantId, attemptedAt }: Attempt) =>
    db
      .update(organization)
      .set({ suspendedAt: null })
      .where(and(eq(organization.id, tenantId), gte(organization.suspendedAt, attemptedAt)));

  // Decides what becomes of one preapproval of ours, and brings its charges up
  // to date. The attempt is closed by the caller, after everything else, so a
  // failure halfway is tried again. `replaced` is a former Subscription, and
  // `waiting` one whose own subscribe will decide.
  const settlePreapproval = async (
    provider: ProviderSubscription,
    { tenantId, attempt }: Owner,
  ): Promise<"subscribed" | "duplicate" | "replaced" | "waiting"> => {
    const known = await ourSubscription({ mercadoPagoId: provider.id });
    if (!known) {
      if (provider.status === cancelledStatus) {
        const wasOurs = attempt?.outcome === "subscribed" && attempt.mercadoPagoId === provider.id;
        if (!attempt || wasOurs) return "replaced";
        if (attempt.outcome !== "duplicate") await recordLatestDuplicateCharge(tenantId, provider);
        return "duplicate";
      }
      if (provider.status !== activeStatus && inFlight(attempt)) return "waiting";
      if (!(await adopt(tenantId, provider, attempt))) {
        await cancelStranger(provider.id);
        await report("billing_preapproval_cancelled", tenantId);
        await recordLatestDuplicateCharge(tenantId, provider);
        return "duplicate";
      }
      // Mercado Pago's notification can arrive before its answer, so one whose
      // subscribe may still be running is logged, not alerted. If that
      // subscribe fails, it alerts on its own.
      if (inFlight(attempt))
        (diagnostics?.log ?? writeDiagnostic)({ kind: "billing_preapproval_adopted", tenantId });
      else await report("billing_preapproval_adopted", tenantId);
    }
    if (attempt && !attempt.outcome) await liftSuspensionSince(attempt);
    await applySubscription(provider);
    const row = await ourSubscription({ mercadoPagoId: provider.id });
    if (row) await applyLatestCharge(row);
    return "subscribed";
  };

  // An unknown preapproval a notification named, or null when it isn't ours.
  // Its attempt is open until it is settled, even one given up on, so the
  // sweep tries again what fails here.
  const settleUnknown = async (provider: ProviderSubscription) => {
    const owner = await ownerOf(provider.externalReference);
    if (!owner) return null;
    if (
      owner.attempt &&
      owner.attempt.outcome !== "subscribed" &&
      provider.status !== cancelledStatus
    ) {
      owner.attempt.outcome = null;
      await update(owner.attempt, { mercadoPagoId: provider.id, outcome: null });
    }
    const outcome = await settlePreapproval(provider, owner);
    if (owner.attempt && (outcome === "subscribed" || outcome === "duplicate"))
      await close(owner.attempt, outcome, provider.id);
    return { tenantId: owner.tenantId, provider, outcome };
  };

  // Looks at Mercado Pago for what the attempt created and settles it. One
  // that created nothing is closed once it has been looked for long enough.
  // Returns whether it is the Tenant's Subscription.
  const settleAttempt = async (attempt: Attempt) => {
    const { gateway } = config!;
    const { tenantId, payerEmail, reference } = attempt;
    const ids = attempt.mercadoPagoId
      ? [attempt.mercadoPagoId]
      : await gateway.searchSubscriptions({ payerEmail, externalReference: reference });
    const settled = new Map<string, string>();
    for (const id of ids) {
      const provider = await gateway.fetchSubscription(id);
      settled.set(await settlePreapproval(provider, { tenantId, attempt }), id);
    }
    const age = clock.now().getTime() - attempt.attemptedAt.getTime();
    if (settled.has("subscribed")) await close(attempt, "subscribed", settled.get("subscribed"));
    else if (settled.has("waiting")) return false;
    else if (ids.length) await close(attempt, "duplicate", settled.get("duplicate"));
    else if (age > searchMs) await close(attempt, "nothing");
    return settled.has("subscribed");
  };

  return {
    store,
    close,
    settleUnknown,
    recordDuplicateCharge,

    // Records an attempt. Called before Mercado Pago is.
    async open(tenantId: string, card: { payerEmail: string; lastFourDigits?: string | null }) {
      const [attempt] = await db
        .insert(subscriptionAttempt)
        .values({
          tenantId,
          reference: newReference(tenantId),
          attemptedAt: clock.now(),
          payerEmail: card.payerEmail,
          cardLastFour: card.lastFourDigits ?? null,
        })
        .returning();
      return attempt;
    },

    recordPreapproval: (attempt: Attempt, mercadoPagoId: string) =>
      update(attempt, { mercadoPagoId }),

    // Cancels what the attempt created. It is marked unwanted first, so if the
    // cancel fails the sweep cancels it rather than adopting it.
    async discard(attempt: Attempt, mercadoPagoId: string) {
      await update(attempt, { unwantedAt: clock.now() });
      await cancelStranger(mercadoPagoId);
      await close(attempt, "duplicate", mercadoPagoId);
    },

    // Whatever the Tenant's attempts so far created is no longer wanted. The
    // rows are locked in ascending id, so two at once can't deadlock
    // (docs/locking.md).
    disown: (tenantId: string) =>
      db
        .update(subscriptionAttempt)
        .set({ unwantedAt: clock.now() })
        .where(
          inArray(
            subscriptionAttempt.id,
            db
              .select({ id: subscriptionAttempt.id })
              .from(subscriptionAttempt)
              .where(
                and(
                  eq(subscriptionAttempt.tenantId, tenantId),
                  isNull(subscriptionAttempt.unwantedAt),
                ),
              )
              .orderBy(asc(subscriptionAttempt.id))
              .for("update"),
          ),
        ),

    // The same as `settleUnknown`, for one a payment names. One Mercado Pago
    // doesn't have isn't ours.
    async settleUnknownId(id: string) {
      const provider = await config!.gateway.findSubscription(id);
      return provider && settleUnknown(provider);
    },

    // The preapproval of the attempt a payment's reference names, looked for
    // at Mercado Pago if its answer never arrived. Null for any other
    // reference.
    async preapprovalOf(reference: string) {
      const attempt = await attemptNamed(reference);
      if (!attempt || attempt.mercadoPagoId) return attempt?.mercadoPagoId ?? null;
      await settleAttempt(attempt);
      return (await attemptNamed(reference))?.mercadoPagoId ?? null;
    },

    // Settles the Tenant's attempts that never got an answer, before it tries
    // again. Returns whether one of them is its Subscription.
    async settleOpenOf(tenantId: string) {
      const open = await db
        .select()
        .from(subscriptionAttempt)
        .where(and(eq(subscriptionAttempt.tenantId, tenantId), isNull(subscriptionAttempt.outcome)))
        .orderBy(asc(subscriptionAttempt.attemptedAt), asc(subscriptionAttempt.id));
      let subscribed = false;
      for (const attempt of open) if (await settleAttempt(attempt)) subscribed = true;
      return subscribed;
    },

    // Settles every attempt that never got an answer, so a lost notification
    // doesn't matter. Like `reconcile`, the ones looked for longest ago go
    // first, and the first failure ends the run and is rethrown. Returns how
    // many it looked for.
    async settleDue() {
      if (!config) return 0;
      const due = await db
        .select()
        .from(subscriptionAttempt)
        .where(
          and(
            isNull(subscriptionAttempt.outcome),
            lte(subscriptionAttempt.attemptedAt, new Date(clock.now().getTime() - inFlightMs)),
          ),
        )
        .orderBy(sql`${subscriptionAttempt.checkedAt} asc nulls first`, asc(subscriptionAttempt.id))
        .limit(attemptBatch);
      for (const attempt of due) {
        await update(attempt, { checkedAt: clock.now() });
        await settleAttempt(attempt);
      }
      return due.length;
    },
  };
};
