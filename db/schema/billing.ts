import { isNull, sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "@/db/schema/tenancy";
import { id, timestamps } from "@/db/columns";

// A Tenant's Subscription (ADR 0012): Mercado Pago's `preapproval`, written
// only by `modules/billing`. One per Tenant; a cancelled one is replaced when
// the owner subscribes again. Not the Channel's Meta webhook subscription
// (`channel.subscription_status`).
export const subscription = pgTable("subscription", {
  id: id(),
  tenantId: text("tenant_id")
    .notNull()
    .unique()
    .references(() => organization.id, { onDelete: "cascade" }),
  mercadoPagoId: text("mercado_pago_id").notNull().unique(),
  // Mercado Pago's own status. Only `authorized` is an active Subscription.
  status: text("status").notNull(),
  payerEmail: text("payer_email").notNull(),
  amountCents: integer("amount_cents").notNull(),
  nextChargeAt: timestamp("next_charge_at", { withTimezone: true }),
  // The card that pays it, for the owner to recognise: the brand Mercado Pago
  // names (`visa`, `master`, …) and the last 4 digits the Card Payment Brick
  // showed. Either may be null; never the card's number.
  cardBrand: text("card_brand"),
  cardLastFour: text("card_last_four"),
  // The Grace period's end: 7 days after a failed monthly charge, null while
  // no charge is overdue. A successful charge clears it.
  graceEndsAt: timestamp("grace_ends_at", { withTimezone: true }),
  // Set when the owner (or a canceled Tenant) cancels: the end of the Trial
  // or of the month already paid for, until which the cancelled Subscription
  // still pays for the Plan. Null for one Mercado Pago cancelled itself, and
  // when cancelled with a charge overdue (the Grace period then decides).
  paidUntil: timestamp("paid_until", { withTimezone: true }),
  // When the owner (or a canceled Tenant) last asked to cancel. Whatever was
  // created before it is never adopted (#292). Kept when the row is replaced.
  disownedAt: timestamp("disowned_at", { withTimezone: true }),
  // When a chargeback, or a full refund of its latest paid Charge, ended it
  // (#298): it pays for nothing any more, and is cancelled at Mercado Pago.
  reversedAt: timestamp("reversed_at", { withTimezone: true }),
  // The latest successful charge seen, so a failure from before it (a
  // replayed notification) starts no Grace period.
  lastChargedAt: timestamp("last_charged_at", { withTimezone: true }),
  // When the sweep last re-read it from Mercado Pago, so each run starts with
  // the ones it re-read longest ago.
  reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
  // Mercado Pago's `last_modified` for the state stored here. An older read
  // (webhooks arrive out of order) never overwrites a newer one.
  providerModifiedAt: timestamp("provider_modified_at", { withTimezone: true }).notNull(),
  ...timestamps(),
});

export const subscriptionAttemptOutcomes = ["subscribed", "cancelled", "nothing"] as const;

// One Subscription attempt, recorded before Mercado Pago is called, so a
// `preapproval` whose answer never arrived is still found and adopted or
// cancelled (#292). Written only by `modules/billing`. Its id is sent as
// `X-Idempotency-Key`. A preapproval found with no attempt of its own gets
// one, with the preapproval's id as its reference.
export const subscriptionAttempt = pgTable(
  "subscription_attempt",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The preapproval's `external_reference`: the Tenant's id, then this
    // attempt's own suffix. For one found with no attempt, its own id.
    reference: text("reference").notNull().unique(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
    // Until when Mercado Pago is searched for what it created.
    searchUntil: timestamp("search_until", { withTimezone: true }).notNull(),
    // What the Subscription is stored with if it is adopted, and the email
    // Mercado Pago is searched by.
    payerEmail: text("payer_email").notNull(),
    cardLastFour: text("card_last_four"),
    // The preapproval it created, once known.
    mercadoPagoId: text("mercado_pago_id").unique(),
    // What came of it; null while that isn't settled. `subscribed`: the
    // Tenant's Subscription. `cancelled`: a preapproval that never was, and
    // was cancelled. `nothing`: refused, or never found.
    outcome: text("outcome", { enum: subscriptionAttemptOutcomes }),
    // Set once whatever it created must be cancelled rather than adopted: its
    // subscribe lost to another, or wasn't authorized at once.
    unwantedAt: timestamp("unwanted_at", { withTimezone: true }),
    // When the sweep last looked for what it created, so each run starts with
    // the ones looked for longest ago.
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    index("subscription_attempt_tenant_idx").on(t.tenantId),
    index("subscription_attempt_open_idx").on(t.checkedAt).where(isNull(t.outcome)),
  ],
);

// One Charge of a Tenant's Subscription: a Mercado Pago payment, kept up to
// date by its notifications, for the owner's payment history. Written only by
// `modules/billing`. A retried charge is a new payment, so a refusal and the
// retry that succeeded are two rows. The card check is not stored.
export const subscriptionCharge = pgTable(
  "subscription_charge",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    mercadoPagoId: text("mercado_pago_id").notNull().unique(),
    // The preapproval it charged, which may since have been replaced, or
    // cancelled as a duplicate. Null only for one stored before this column.
    subscriptionMercadoPagoId: text("subscription_mercado_pago_id"),
    // Mercado Pago's own status: `approved`, `rejected`, `refunded`, …, except
    // a chargeback decided in our favour (`modules/billing/charge-status.ts`).
    status: text("status").notNull(),
    amountCents: integer("amount_cents").notNull(),
    // When the charge was attempted.
    chargedAt: timestamp("charged_at", { withTimezone: true }).notNull(),
    // Mercado Pago's `date_last_updated` for the state stored here. An older
    // read (notifications arrive out of order) never overwrites a newer one.
    providerModifiedAt: timestamp("provider_modified_at", { withTimezone: true }).notNull(),
    ...timestamps(),
  },
  (t) => [index("subscription_charge_tenant_charged_at_idx").on(t.tenantId, t.chargedAt)],
);

// What one sweep run tells the next about its time for Mercado Pago, in its one
// row (#297): how many runs in a row ran out of it, and the task that got
// nothing done, which starts the next run.
export const billingSweep = pgTable(
  "billing_sweep",
  {
    id: text("id").primaryKey().default("sweep"),
    spentRuns: integer("spent_runs").notNull(),
    firstTask: text("first_task"),
  },
  (t) => [check("billing_sweep_single_row", sql`${t.id} = 'sweep'`)],
);

// In the order the sweep sends them.
export const billingWarningKinds = ["charge_failed", "suspended", "trial_ending"] as const;

// One billing warning email to one owner of a Tenant about one event, so each
// is sent at most once. Written only by `modules/billing/warnings.ts`.
export const billingWarning = pgTable(
  "billing_warning",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: billingWarningKinds }).notNull(),
    // The instant that identifies the event: the Trial end, the Grace
    // period's end, or when the Tenant was Suspended.
    eventAt: timestamp("event_at", { withTimezone: true }).notNull(),
    // The owner. No foreign key, so writing one never waits for the User row.
    userId: text("user_id").notNull(),
    firstTriedAt: timestamp("first_tried_at", { withTimezone: true }).notNull(),
    // While it is in the future, no other run sends the email.
    leaseUntil: timestamp("lease_until", { withTimezone: true }).notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [uniqueIndex("billing_warning_event_unique").on(t.tenantId, t.kind, t.eventAt, t.userId)],
);
