import { randomBytes } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { Database, Transaction } from "@/db/database";
import { organization, subscription, subscriptionAttempt } from "@/db/schema";
import type { TenantScope } from "@/modules/tenancy";
import type { Clock } from "@/platform/clock";
import {
  reportDiagnostic,
  reportError,
  writeDiagnostic,
  type Diagnostics,
} from "@/platform/diagnostics";
import { dayMs } from "@/platform/time";
import type {
  ProviderPayment,
  ProviderSubscription,
  SubscriptionGateway,
} from "@/modules/billing/gateway";
import { activeStatus, cancelledStatus } from "@/modules/billing/provider-status";
import { OutOfTimeError, type SweepBudget } from "@/modules/billing/sweep-budget";

type Attempt = typeof subscriptionAttempt.$inferSelect;
export type OurSubscription = { tenantId: string; mercadoPagoId: string; amountCents: number };

// What became of a preapproval of ours. `replaced` is a former Subscription,
// and `waiting` one whose own subscribe will decide.
type Settlement = "subscribed" | "cancelled" | "replaced" | "waiting";

// How long a subscribe may still be running: one Mercado Pago call, which
// times out after 10 seconds, and what comes after it. Until then its own
// answer decides, and the sweep leaves it alone.
const inFlightMs = 60 * 1000;

// How long an attempt is looked for, from its start or from the last sign that
// it created something. How soon Mercado Pago's search finds a new preapproval
// isn't documented.
const searchMs = 3 * dayMs;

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
  budget,
  diagnostics,
  ourSubscription,
  applySubscription,
  applyPayment,
  storeCharge,
  alertDispute,
}: {
  db: Database;
  clock: Clock;
  config: { gateway: SubscriptionGateway } | null;
  // The sweep's time for Mercado Pago, which `config`'s gateway keeps to.
  budget: SweepBudget;
  diagnostics?: Diagnostics;
  ourSubscription: (
    by: { mercadoPagoId: string } | { tenantId: string },
  ) => Promise<OurSubscription | null>;
  applySubscription: (provider: ProviderSubscription) => Promise<void>;
  applyPayment: (row: OurSubscription, payment: ProviderPayment) => Promise<void>;
  storeCharge: (row: OurSubscription, payment: ProviderPayment) => Promise<boolean>;
  alertDispute: (tenantId: string, payment: ProviderPayment) => Promise<void>;
}) => {
  const inFlight = ({ attemptedAt }: Attempt) =>
    clock.now().getTime() - attemptedAt.getTime() < inFlightMs;
  const searchUntil = () => new Date(clock.now().getTime() + searchMs);

  const report = (
    kind:
      | "billing_preapproval_adopted"
      | "billing_preapproval_cancelled"
      | "billing_duplicate_charged"
      | "billing_attempt_unsettled",
    tenantId: string,
  ) => reportDiagnostic(diagnostics, { kind, tenantId });

  const update = (attempt: Attempt, values: Partial<Attempt>) =>
    db.update(subscriptionAttempt).set(values).where(eq(subscriptionAttempt.id, attempt.id));

  // An attempt that became the Subscription stays so.
  const unlessSubscribed = ({ id }: Attempt) =>
    and(
      eq(subscriptionAttempt.id, id),
      or(isNull(subscriptionAttempt.outcome), ne(subscriptionAttempt.outcome, "subscribed")),
    );
  const close = (attempt: Attempt, outcome: NonNullable<Attempt["outcome"]>) =>
    db.update(subscriptionAttempt).set({ outcome }).where(unlessSubscribed(attempt));

  // Opens an attempt again, with what is now known of it, so the sweep tries
  // again whatever fails from here on. Null, and unchanged, for one that became
  // the Subscription.
  const reopen = async (attempt: Attempt, values: { mercadoPagoId?: string } = {}) => {
    const [reopened] = await db
      .update(subscriptionAttempt)
      .set({ ...values, outcome: null, searchUntil: searchUntil() })
      .where(unlessSubscribed(attempt))
      .returning();
    return reopened ?? null;
  };

  const attemptBy = async (
    by: { id: string } | { reference: string } | { mercadoPagoId: string },
  ) => {
    const [attempt] = await db
      .select()
      .from(subscriptionAttempt)
      .where(
        "id" in by
          ? eq(subscriptionAttempt.id, by.id)
          : "reference" in by
            ? eq(subscriptionAttempt.reference, by.reference)
            : eq(subscriptionAttempt.mercadoPagoId, by.mercadoPagoId),
      );
    return attempt ?? null;
  };

  // The Tenant a reference names, or null when it isn't ours: another
  // application's on the same account.
  const tenantNamed = async (reference: string | null) => {
    if (!reference) return null;
    const attempt = await attemptBy({ reference });
    if (attempt) return attempt.tenantId;
    const [tenant] = await db
      .select({ id: organization.id })
      .from(organization)
      .where(inArray(organization.id, tenantIdsIn(reference)));
    return tenant?.id ?? null;
  };

  // Everything that decides which preapproval is the Tenant's happens here,
  // holding its row (docs/locking.md): what is stored, what is unwanted, and a
  // deletion never change meanwhile. `gone` once the Tenant is deleted.
  const withTenant = <T>(
    tenantId: string,
    decide: (
      tx: Transaction,
      current: { mercadoPagoId: string; status: string; disownedAt: Date | null } | null,
    ) => Promise<T>,
  ) =>
    db.transaction(async (tx) => {
      const [tenant] = await tx
        .select({ id: organization.id })
        .from(organization)
        .where(eq(organization.id, tenantId))
        .for("update");
      if (!tenant) return "gone" as const;
      const [current] = await tx
        .select({
          mercadoPagoId: subscription.mercadoPagoId,
          status: subscription.status,
          disownedAt: subscription.disownedAt,
        })
        .from(subscription)
        .where(eq(subscription.tenantId, tenantId));
      return decide(tx, current ?? null);
    });

  // The attempt that made the preapproval. One with no attempt of its own (it
  // names only its Tenant, or an attempt that already made another) gets a
  // row, dated when the preapproval was made, so the sweep tries again what
  // fails here. It is never in flight.
  const attemptOf = async (provider: ProviderSubscription, tenantId: string) => {
    const reference = provider.externalReference!;
    const own = await attemptBy({ mercadoPagoId: provider.id });
    if (own) return own;
    const named = await attemptBy({ reference });
    if (named?.mercadoPagoId === provider.id) return named;
    if (named && !named.mercadoPagoId) return reopen(named, { mercadoPagoId: provider.id });
    // A preapproval already cancelled with no attempt of its own has nothing
    // left to settle.
    if (!named && provider.status === cancelledStatus) return null;
    await withTenant(tenantId, async (tx) => {
      const [latest] = await tx
        .select()
        .from(subscriptionAttempt)
        .where(eq(subscriptionAttempt.reference, reference));
      await tx
        .insert(subscriptionAttempt)
        .values({
          tenantId,
          // Two runs at once write one row. A preapproval's id is no reference.
          reference: provider.id,
          mercadoPagoId: provider.id,
          attemptedAt: new Date(
            Math.min(provider.createdAt.getTime(), clock.now().getTime() - inFlightMs),
          ),
          searchUntil: searchUntil(),
          payerEmail: provider.payerEmail ?? latest?.payerEmail ?? "",
          cardLastFour: latest?.cardLastFour ?? null,
          unwantedAt: latest?.unwantedAt ?? null,
        })
        .onConflictDoNothing();
    });
    return attemptBy({ mercadoPagoId: provider.id });
  };

  // Stores the attempt's preapproval as the Tenant's Subscription, over a
  // cancelled one only. `known` when it already is (its notification came
  // before its answer), and `taken` when the Tenant has another. A Tenant
  // Suspended after the attempt, because we didn't know it had subscribed,
  // wouldn't have been, so its suspension ends. One Suspended before that waits
  // for its charge.
  const store = (attempt: Attempt, provider: ProviderSubscription) =>
    withTenant(
      attempt.tenantId,
      async (tx, current): Promise<"stored" | "known" | "unwanted" | "taken"> => {
        if (current?.mercadoPagoId === provider.id) return "known";
        const [stored] = await tx
          .select({ unwantedAt: subscriptionAttempt.unwantedAt })
          .from(subscriptionAttempt)
          .where(eq(subscriptionAttempt.id, attempt.id));
        const disowned = current?.disownedAt && attempt.attemptedAt < current.disownedAt;
        if (!stored || stored.unwantedAt || disowned) return "unwanted";
        if (current && current.status !== cancelledStatus) return "taken";
        const values = {
          mercadoPagoId: provider.id,
          status: provider.status,
          payerEmail: provider.payerEmail ?? attempt.payerEmail,
          amountCents: provider.amountCents,
          nextChargeAt: provider.nextChargeAt,
          providerModifiedAt: provider.modifiedAt,
          graceEndsAt: null,
          lastChargedAt: null,
          paidUntil: null,
          reversedAt: null,
          cardBrand: provider.cardBrand,
          cardLastFour: attempt.cardLastFour,
        };
        await tx
          .insert(subscription)
          .values({ tenantId: attempt.tenantId, ...values })
          .onConflictDoUpdate({ target: subscription.tenantId, set: values });
        // The one it replaces was a Subscription, so what is heard of it later
        // is never taken for a duplicate.
        if (current)
          await tx
            .update(subscriptionAttempt)
            .set({ outcome: "subscribed" })
            .where(eq(subscriptionAttempt.mercadoPagoId, current.mercadoPagoId));
        await tx
          .update(organization)
          .set({ suspendedAt: null })
          .where(
            and(
              eq(organization.id, attempt.tenantId),
              gt(organization.suspendedAt, attempt.attemptedAt),
            ),
          );
        return "stored";
      },
    );

  // Cancels a preapproval. One already cancelled, by another run, counts as
  // done.
  const cancelAtProvider = async (id: string) => {
    const { gateway } = config!;
    try {
      return await gateway.updateSubscription(id, { status: "cancelled" });
    } catch (error) {
      const current = await gateway.fetchSubscription(id).catch(() => null);
      if (current?.status !== cancelledStatus) throw error;
      return current;
    }
  };

  // Every payment of a preapproval, oldest first.
  const paymentsOf = async (id: string) => {
    const { gateway } = config!;
    const payments: ProviderPayment[] = [];
    for (const paymentId of await gateway.fetchPaymentIds(id))
      payments.push(await gateway.fetchPayment(paymentId));
    return payments;
  };

  // A Charge of a preapproval that was cancelled rather than adopted: it shows
  // in the owner's payment history, and an approved one is reported for a
  // person to refund. Nothing is refunded automatically.
  const recordUnwantedCharge = async (
    tenantId: string,
    { id, amountCents }: ProviderSubscription,
    payment: ProviderPayment,
  ) => {
    const stored = await storeCharge({ tenantId, mercadoPagoId: id, amountCents }, payment);
    if (stored) await alertDispute(tenantId, payment);
    if (stored && payment.status === "approved")
      await report("billing_duplicate_charged", tenantId);
  };
  const recordUnwantedCharges = async (tenantId: string, provider: ProviderSubscription) => {
    for (const payment of await paymentsOf(provider.id))
      await recordUnwantedCharge(tenantId, provider, payment);
  };

  // Makes the preapproval the Tenant's Subscription. Only an active one stands
  // in its way (`taken`). The one stored is read again, since Mercado Pago may
  // have cancelled or paused it without us hearing. One neither active nor
  // cancelled (paused) is cancelled first: it could be resumed, and both would
  // charge.
  const adopt = async (
    attempt: Attempt,
    provider: ProviderSubscription,
  ): Promise<"adopted" | "taken" | "refused"> => {
    if (provider.status !== activeStatus) return "refused";
    const tryStore = async () => {
      const result = await store(attempt, provider);
      if (result === "taken") return "taken";
      return result === "stored" || result === "known" ? "adopted" : "refused";
    };
    const first = await tryStore();
    if (first !== "taken") return first;
    const current = await ourSubscription({ tenantId: attempt.tenantId });
    if (!current || current.mercadoPagoId === provider.id) return "taken";
    const latest = await config!.gateway.fetchSubscription(current.mercadoPagoId);
    await applySubscription(latest);
    if (latest.status === activeStatus) return "taken";
    if (latest.status !== cancelledStatus)
      await applySubscription(await cancelAtProvider(current.mercadoPagoId));
    return tryStore();
  };

  // Gives up an attempt's preapproval, so that it is never adopted, before it
  // is cancelled. `kept` if it is the Subscription by now, however it became
  // so. With `onlyIfTaken`, it is given up only to another that is active.
  const renounce = (
    attempt: Attempt,
    mercadoPagoId: string,
    { onlyIfTaken }: { onlyIfTaken: boolean },
  ) =>
    withTenant(
      attempt.tenantId,
      async (tx, current): Promise<"kept" | "undecided" | "renounced"> => {
        if (current?.mercadoPagoId === mercadoPagoId) return "kept";
        if (onlyIfTaken && current?.status !== activeStatus) return "undecided";
        await tx
          .update(subscriptionAttempt)
          .set({ unwantedAt: clock.now() })
          .where(eq(subscriptionAttempt.id, attempt.id));
        return "renounced";
      },
    );

  // Cancels a preapproval that isn't adopted, and reports it.
  const cancelUnknown = async (
    tenantId: string,
    provider: ProviderSubscription,
  ): Promise<Settlement> => {
    await cancelAtProvider(provider.id);
    await report("billing_preapproval_cancelled", tenantId);
    return "cancelled";
  };

  // Decides what becomes of an attempt's preapproval, and brings its charges
  // up to date. The attempt is closed last, so a failure halfway is tried
  // again by the sweep.
  const settle = async (seen: Attempt, read: ProviderSubscription): Promise<Settlement> => {
    const { tenantId } = seen;
    let adopted = false;
    let provider = read;
    if (!(await ourSubscription({ mercadoPagoId: read.id }))) {
      // Read again now that it is known not to be stored: the first read may
      // be from before it was cancelled and replaced.
      provider = await config!.gateway.fetchSubscription(read.id);
      const current = await attemptBy({ id: seen.id });
      if (!current)
        return provider.status === cancelledStatus ? "replaced" : cancelUnknown(tenantId, provider);
      if (provider.status === cancelledStatus) {
        if (current.outcome === "subscribed") return "replaced";
        if (current.outcome !== "cancelled") {
          await reopen(current, { mercadoPagoId: provider.id });
          // Cancelled by a run that may have ended before it could say so.
          await report("billing_preapproval_cancelled", tenantId);
          await recordUnwantedCharges(tenantId, provider);
          await close(current, "cancelled");
        }
        return "cancelled";
      }
      if (provider.status !== activeStatus && inFlight(current)) return "waiting";
      await reopen(current, { mercadoPagoId: provider.id });
      const result = await adopt(current, provider);
      adopted = result === "adopted";
      if (!adopted) {
        const decided = await renounce(current, provider.id, { onlyIfTaken: result === "taken" });
        // What was in its way went away meanwhile: decided again next time.
        if (decided === "undecided") throw new Error("The Tenant's Subscription changed");
        if (decided !== "kept") {
          await cancelUnknown(tenantId, provider);
          await recordUnwantedCharges(tenantId, provider);
          await close(current, "cancelled");
          return "cancelled";
        }
      }
    }

    await applySubscription(provider);
    const attempt = await attemptBy({ id: seen.id });
    const row = await ourSubscription({ mercadoPagoId: provider.id });
    if (!attempt || attempt.outcome || !row) return "subscribed";
    for (const payment of await paymentsOf(provider.id)) await applyPayment(row, payment);
    if (inFlight(attempt)) {
      // Mercado Pago's notification can arrive before its answer. Left open,
      // it is closed without a word by its subscribe, or reported by the sweep
      // if that never finished.
      if (adopted)
        (diagnostics?.log ?? writeDiagnostic)({ kind: "billing_preapproval_adopted", tenantId });
      return "subscribed";
    }
    await report("billing_preapproval_adopted", tenantId);
    await close(attempt, "subscribed");
    return "subscribed";
  };

  // An unknown preapproval a notification named, or null when it isn't ours.
  const settleUnknown = async (provider: ProviderSubscription) => {
    const tenantId = await tenantNamed(provider.externalReference);
    if (!tenantId) return null;
    const attempt = await attemptOf(provider, tenantId);
    const settlement = attempt ? await settle(attempt, provider) : ("replaced" as const);
    return { tenantId, provider, settlement };
  };

  const isStored = async ({ id }: Attempt) => {
    const mercadoPagoId = (await attemptBy({ id }))?.mercadoPagoId;
    return Boolean(mercadoPagoId && (await ourSubscription({ mercadoPagoId })));
  };
  const isUnwanted = async ({ id, tenantId, attemptedAt }: Attempt) => {
    if ((await attemptBy({ id }))?.unwantedAt) return true;
    const [disowned] = await db
      .select({ id: subscription.id })
      .from(subscription)
      .where(and(eq(subscription.tenantId, tenantId), gt(subscription.disownedAt, attemptedAt)));
    return Boolean(disowned);
  };

  // Looks at Mercado Pago for what the attempt created and settles it. One
  // not found is closed once it has been looked for long enough, and reported
  // for a person to look.
  // Returns whether it is the Tenant's Subscription.
  const settleAttempt = async (attempt: Attempt) => {
    const { gateway } = config!;
    const giveUp = async () => {
      await report("billing_attempt_unsettled", attempt.tenantId);
      await close(attempt, "nothing");
      return false;
    };
    const overdue = clock.now() > attempt.searchUntil;
    if (attempt.mercadoPagoId) {
      const provider = await gateway.findSubscription(attempt.mercadoPagoId);
      if (provider) return (await settle(attempt, provider)) === "subscribed";
      if (overdue) return giveUp();
      throw new Error("The attempt's preapproval was not found");
    }
    let found: string[];
    try {
      found = await gateway.searchSubscriptions({
        payerEmail: attempt.payerEmail,
        externalReference: attempt.reference,
      });
    } catch (error) {
      // A search that never answers doesn't keep the owner out for ever, nor
      // one that takes longer than the whole of a sweep's time. One that only
      // had what was left of it is tried again.
      const cutShort = error instanceof OutOfTimeError && !error.hadWholeBudget;
      if (overdue && !cutShort) return giveUp();
      throw error;
    }
    if (!found.length) return overdue ? giveUp() : false;
    // Each gets its attempt before any is settled, so none is forgotten if one
    // fails.
    const created: [Attempt, ProviderSubscription][] = [];
    for (const id of found) {
      const provider = await gateway.fetchSubscription(id);
      const own = await attemptOf(provider, attempt.tenantId);
      if (own) created.push([own, provider]);
    }
    let subscribed = false;
    for (const [own, provider] of created)
      if ((await settle(own, provider)) === "subscribed") subscribed = true;
    return subscribed;
  };

  return {
    store,
    close,
    settleUnknown,
    recordUnwantedCharge,
    tenantNamed,

    // Records an attempt. Called before Mercado Pago is.
    async open(
      { tenantId }: TenantScope,
      card: { payerEmail: string; lastFourDigits?: string | null },
    ) {
      const [attempt] = await db
        .insert(subscriptionAttempt)
        .values({
          tenantId,
          reference: newReference(tenantId),
          attemptedAt: clock.now(),
          searchUntil: searchUntil(),
          payerEmail: card.payerEmail,
          cardLastFour: card.lastFourDigits ?? null,
        })
        .returning();
      return attempt;
    },

    recordPreapproval: (attempt: Attempt, mercadoPagoId: string) =>
      update(attempt, { mercadoPagoId }),

    // Gives up what a subscribe created: marked unwanted, so it is never
    // adopted, and cancelled now, or by the sweep if that fails. `kept` when a
    // notification made it the Subscription first.
    async discard(attempt: Attempt, mercadoPagoId: string) {
      const { tenantId } = attempt;
      const decided = await renounce(attempt, mercadoPagoId, { onlyIfTaken: false });
      if (decided === "kept") return "kept" as const;
      try {
        await recordUnwantedCharges(tenantId, await cancelAtProvider(mercadoPagoId));
        await close(attempt, "cancelled");
      } catch (error) {
        await reportError(diagnostics, "billing_subscribe_failed", error, { tenantId });
      }
      return "discarded" as const;
    },

    // The Tenant asked to cancel at `askedAt`: nothing created before that is
    // ever adopted. Returns its Subscription, or null if it has none to cancel
    // or has since made another. One adopted since it asked is returned.
    async disown(tenantId: string, askedAt: Date) {
      const decided = await withTenant(tenantId, async (tx, current) => {
        if (!current) return null;
        await tx
          .update(subscription)
          .set({ disownedAt: askedAt })
          .where(
            and(
              eq(subscription.tenantId, tenantId),
              or(isNull(subscription.disownedAt), lt(subscription.disownedAt, askedAt)),
            ),
          );
        const [madeSince] = await tx
          .select({ id: subscriptionAttempt.id })
          .from(subscriptionAttempt)
          .where(
            and(
              eq(subscriptionAttempt.mercadoPagoId, current.mercadoPagoId),
              gt(subscriptionAttempt.attemptedAt, askedAt),
            ),
          );
        return current.status === cancelledStatus || madeSince ? null : current.mercadoPagoId;
      });
      return decided === "gone" ? null : decided;
    },

    // The preapproval with that id, or null for one our token can't read, which
    // is another application's.
    find: (id: string) => config!.gateway.findSubscription(id),

    // The preapproval of the attempt a payment's reference names, looked for
    // at Mercado Pago if its answer never arrived: a payment proves it exists,
    // so one given up on is opened again. Null for any other reference.
    async preapprovalOf(reference: string) {
      const attempt = await attemptBy({ reference });
      if (!attempt || attempt.mercadoPagoId) return attempt?.mercadoPagoId ?? null;
      const open = await reopen(attempt);
      if (open) await settleAttempt(open);
      return (await attemptBy({ reference }))?.mercadoPagoId ?? null;
    },

    // Settles the Tenant's attempts that never got an answer, before it tries
    // again. Returns whether one of them is its Subscription. One that is
    // already stored, or only waiting to be cancelled, is left to the sweep if
    // Mercado Pago fails.
    async settleOpenOf({ tenantId }: TenantScope) {
      const open = await db
        .select()
        .from(subscriptionAttempt)
        .where(and(eq(subscriptionAttempt.tenantId, tenantId), isNull(subscriptionAttempt.outcome)))
        .orderBy(asc(subscriptionAttempt.attemptedAt), asc(subscriptionAttempt.id));
      let subscribed = false;
      for (const attempt of open)
        try {
          if (await settleAttempt(attempt)) subscribed = true;
        } catch (error) {
          const kept = await isStored(attempt);
          if (!kept && !(await isUnwanted(attempt))) throw error;
          if (kept) subscribed = true;
          await reportError(diagnostics, "billing_subscribe_failed", error, { tenantId });
        }
      return subscribed;
    },

    // Settles every attempt that never got an answer, so a lost notification
    // doesn't matter. Like `reconcile`, the ones looked for longest ago go
    // first, and the first failure ends the run and is rethrown. What the
    // budget has no time for waits for the next run. Returns how many it
    // looked for.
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
      return budget.each("settle-subscription-attempts", due, {
        stamp: (attempt) => update(attempt, { checkedAt: clock.now() }),
        work: settleAttempt,
        putBack: (attempt) => update(attempt, { checkedAt: attempt.checkedAt }),
      });
    },
  };
};
