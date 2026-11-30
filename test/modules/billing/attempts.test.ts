import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Database } from "@/db/database";
import { member, organization, subscriptionAttempt, user } from "@/db/schema";
import { createBilling, planAmountCents } from "@/modules/billing";
import { resolveTenantScope, type TenantScope } from "@/modules/tenancy";
import { createTestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase, queryTestDatabase } from "@/test/support/database";
import { createTestDiagnostics } from "@/test/support/diagnostics";
import {
  createTestSubscriptionGateway,
  type TestSubscriptionGateway,
} from "@/test/support/subscription-gateway";

const minute = 60 * 1000;
const day = 24 * 60 * minute;
let db: Database;
let clock: ReturnType<typeof createTestClock>;
let gateway: TestSubscriptionGateway;
let diagnostics: ReturnType<typeof createTestDiagnostics>;
let owner: TenantScope;

const card = {
  cardToken: "card-token",
  payerEmail: "pagamentos@sorriso.example",
  lastFourDigits: "3311",
};

const billing = () =>
  createBilling({
    db,
    clock,
    enabled: true,
    subscriptions: { gateway, appUrl: "https://bots.example.com" },
    diagnostics,
  });

// Mercado Pago's preapprovals that charge the card.
const authorized = () =>
  [...gateway.subscriptions.values()]
    .filter(({ status }) => status === "authorized")
    .map(({ id }) => id);

const alerts = () => diagnostics.alerts.map(({ kind }) => kind);
const notify = (id: string) =>
  billing().receiveNotification({ type: "subscription_preapproval", id });

// Mercado Pago creates the preapproval and its answer never arrives.
const loseAnswer = async () => {
  gateway.loseNextAnswer();
  await expect(billing().subscribe(owner, card)).rejects.toThrow("timed out");
};

// A payment of the preapproval, made now, in Mercado Pago's records.
const charge = (id: string, subscriptionId: string, externalReference: string | null = null) => {
  gateway.payments.set(id, {
    id,
    status: "approved",
    amountCents: planAmountCents,
    createdAt: clock.now(),
    approvedAt: clock.now(),
    subscriptionId: externalReference ? null : subscriptionId,
    externalReference,
    modifiedAt: clock.now(),
  });
  gateway.authorizedPayments.set(`invoice-${id}`, { subscriptionId, paymentId: id });
};

// What the owner sees of the Subscription.
const subscription = async () => {
  const checkout = await billing().checkout(owner);
  return checkout.ok ? checkout.subscription : null;
};
const chargeIds = async () => {
  const history = await billing().charges(owner);
  return history.ok ? history.charges.map(({ id }) => id) : [];
};
const attempts = () =>
  db.select().from(subscriptionAttempt).orderBy(subscriptionAttempt.attemptedAt);

beforeEach(async () => {
  db = await createTestDatabase();
  clock = createTestClock(new Date("2026-12-01T12:00:00Z"));
  gateway = createTestSubscriptionGateway(clock);
  diagnostics = createTestDiagnostics();
  await db.insert(organization).values({ id: "tenant", name: "Clínica Sorriso", slug: "tenant" });
  await db.insert(user).values({ id: "dona", name: "Dona", email: "dona@sorriso.example" });
  await db.insert(member).values({ organizationId: "tenant", userId: "dona", role: "owner" });
  owner = (await resolveTenantScope(db, { userId: "dona" }))!;
  await billing().launch();
});

afterEach(() => closeTestDatabase(db));

test("the attempt is recorded before Mercado Pago is called, and named in what it is sent", async () => {
  const create = gateway.createSubscription;
  let recorded: Awaited<ReturnType<typeof attempts>> = [];
  gateway.createSubscription = async (values) => {
    recorded = await attempts();
    return create(values);
  };

  await billing().subscribe(owner, card);

  expect(recorded).toMatchObject([{ tenantId: "tenant", outcome: null, mercadoPagoId: null }]);
  expect(gateway.created[0]).toMatchObject({
    externalReference: recorded[0].reference,
    idempotencyKey: recorded[0].id,
  });
  expect(await attempts()).toMatchObject([
    { outcome: "subscribed", mercadoPagoId: "preapproval-1" },
  ]);
});

test("a reference is at most 64 letters, digits, dashes and underscores", async () => {
  const id = Bun.randomUUIDv7();
  await db.insert(organization).values({ id, name: "Outra", slug: "other" });
  await db.insert(member).values({ organizationId: id, userId: "dona", role: "owner" });
  await billing().subscribe({ ...owner, tenantId: id }, card);

  expect(gateway.created[0].externalReference).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
});

test("a lost answer's notification adopts the preapproval, showing the card it was made with", async () => {
  await loseAnswer();
  clock.advance(5 * minute);
  await notify("preapproval-1");

  expect(await subscription()).toMatchObject({
    active: true,
    payerEmail: "pagamentos@sorriso.example",
    nextChargeAt: new Date("2026-12-31T12:00:00Z"),
    card: { brand: "visa", lastFour: "3311" },
  });
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(alerts()).toEqual(["billing_preapproval_adopted"]);

  // The same notification again, and the sweep, change and report nothing.
  await notify("preapproval-1");
  await billing().settleAttempts();
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(alerts()).toHaveLength(1);
  expect(await billing().subscribe(owner, card)).toEqual({
    ok: false,
    error: "already_subscribed",
  });
});

test("with the notification lost too, the sweep adopts it", async () => {
  await loseAnswer();
  clock.advance(30 * minute);

  expect(await billing().settleAttempts()).toBe(1);

  expect(await subscription()).toMatchObject({ active: true, card: { lastFour: "3311" } });
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(alerts()).toEqual(["billing_preapproval_adopted"]);
  // Settled: nothing is looked for again.
  expect(await billing().settleAttempts()).toBe(0);
});

test("the owner tries again: what the lost attempt created is kept, and nothing else is created", async () => {
  await loseAnswer();
  clock.advance(5 * minute);

  expect(await billing().subscribe(owner, { ...card, cardToken: "another" })).toEqual({
    ok: true,
    firstChargeAt: new Date("2026-12-31T12:00:00Z"),
    afterPaidMonth: false,
    suspended: false,
    recovered: true,
  });
  expect(gateway.created).toHaveLength(1);
  expect(authorized()).toEqual(["preapproval-1"]);
});

test.each([
  ["the sweep", () => billing().settleAttempts()],
  ["its notification", () => notify("preapproval-1")],
])(
  "the owner tries again before Mercado Pago's search finds the first: %s cancels it",
  async (_, settle) => {
    gateway.hideFromSearch(true);
    await loseAnswer();
    clock.advance(2 * minute);
    expect(await billing().subscribe(owner, card)).toMatchObject({ ok: true, recovered: false });
    expect(authorized()).toEqual(["preapproval-1", "preapproval-2"]);

    gateway.hideFromSearch(false);
    clock.advance(30 * minute);
    await settle();

    expect(authorized()).toEqual(["preapproval-2"]);
    expect(await subscription()).toMatchObject({ active: true });
    expect(alerts()).toEqual(["billing_preapproval_cancelled"]);
  },
);

test("Mercado Pago unreachable when the owner tries again: nothing new is created", async () => {
  await loseAnswer();
  gateway.searchSubscriptions = async () => {
    throw new Error("Mercado Pago timed out");
  };

  await expect(billing().subscribe(owner, card)).rejects.toThrow("timed out");
  expect(gateway.created).toHaveLength(1);
});

test("two subscribes at once whose losing cancel fails end with one", async () => {
  gateway.failCancels(true);
  const results = await Promise.all([
    billing().subscribe(owner, card),
    billing().subscribe(owner, card),
  ]);
  expect(results).toContainEqual({ ok: false, error: "already_subscribed" });
  expect(results.filter(({ ok }) => ok)).toHaveLength(1);
  expect(authorized()).toHaveLength(2);
  expect(alerts()).toEqual(["billing_subscribe_failed"]);

  // Still failing: the sweep reports it and tries again next time.
  clock.advance(30 * minute);
  await expect(billing().settleAttempts()).rejects.toThrow("timed out");
  expect(authorized()).toHaveLength(2);

  // The preapproval is known, so it doesn't depend on Mercado Pago's search.
  gateway.failCancels(false);
  gateway.hideFromSearch(true);
  clock.advance(30 * minute);
  await billing().settleAttempts();
  expect(authorized()).toHaveLength(1);
  expect(await subscription()).toMatchObject({ active: true });
});

test("the loser whose cancel failed isn't adopted once the owner cancels the winner", async () => {
  gateway.failCancels(true);
  await Promise.all([billing().subscribe(owner, card), billing().subscribe(owner, card)]);
  gateway.failCancels(false);
  clock.advance(minute);
  await billing().cancelSubscription(owner);

  clock.advance(30 * minute);
  await billing().settleAttempts();

  expect(authorized()).toEqual([]);
  expect(await subscription()).toMatchObject({ status: "cancelled" });
});

test("a lost attempt's preapproval found after the owner cancelled is cancelled, not adopted", async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(2 * minute);
  await billing().subscribe(owner, card);
  await billing().cancelSubscription(owner);
  expect(authorized()).toEqual(["preapproval-1"]);

  clock.advance(5 * minute);
  await notify("preapproval-1");
  expect(authorized()).toEqual([]);
  expect(await subscription()).toMatchObject({ status: "cancelled" });

  // Subscribing again after that works as ever.
  expect(await billing().subscribe(owner, card)).toMatchObject({ ok: true });
  expect(authorized()).toEqual(["preapproval-3"]);
});

test("a notification that arrives before its answer adopts it, and subscribing still succeeds", async () => {
  const create = gateway.createSubscription;
  gateway.createSubscription = async (values) => {
    const created = await create(values);
    await notify("preapproval-1");
    return created;
  };

  expect(await billing().subscribe(owner, card)).toMatchObject({ ok: true, recovered: false });
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(await subscription()).toMatchObject({ active: true, card: { lastFour: "3311" } });
  // Nothing went wrong, so it is logged and nobody is alerted.
  expect(alerts()).toEqual([]);
  expect(diagnostics.logs.map(({ kind }) => kind)).toEqual(["billing_preapproval_adopted"]);
});

test("an answer that arrives after its preapproval was adopted and then cancelled doesn't revive it", async () => {
  const create = gateway.createSubscription;
  gateway.createSubscription = async (values) => {
    const created = await create(values);
    await notify("preapproval-1");
    gateway.subscriptions.set("preapproval-1", {
      ...gateway.subscriptions.get("preapproval-1")!,
      status: "cancelled",
      modifiedAt: new Date(clock.now().getTime() + 1),
    });
    await notify("preapproval-1");
    return created;
  };

  await billing().subscribe(owner, card);
  expect(await subscription()).toMatchObject({ active: false, status: "cancelled" });
});

test("the sweep leaves a subscribe that may still be running alone", async () => {
  await loseAnswer();
  clock.advance(59_000);
  expect(await billing().settleAttempts()).toBe(0);
  clock.advance(1000);
  expect(await billing().settleAttempts()).toBe(1);
});

test("a Subscription the database fails to store is kept at Mercado Pago, and adopted", async () => {
  await queryTestDatabase(
    db,
    "alter table subscription add constraint broken check (status <> 'authorized') not valid",
  );
  await expect(billing().subscribe(owner, card)).rejects.toThrow();
  expect(authorized()).toEqual(["preapproval-1"]);

  await queryTestDatabase(db, "alter table subscription drop constraint broken");
  clock.advance(30 * minute);
  await billing().settleAttempts();
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(await subscription()).toMatchObject({ active: true });
});

test("an unknown preapproval with no attempt is adopted by its Tenant, or cancelled if it has a Subscription", async () => {
  const foreign = {
    id: "older",
    status: "authorized",
    payerEmail: null,
    amountCents: planAmountCents,
    nextChargeAt: new Date("2026-12-31T12:00:00Z"),
    lastCharge: null,
    modifiedAt: clock.now(),
    cardBrand: null,
    externalReference: "tenant",
  };
  gateway.subscriptions.set("older", foreign);
  await notify("older");
  expect(await subscription()).toMatchObject({ active: true });

  // Its Tenant named with the suffix of an attempt we have no record of.
  const externalReference = `tenant_${"a".repeat(24)}`;
  gateway.subscriptions.set("second", { ...foreign, id: "second", externalReference });
  await notify("second");
  expect(authorized()).toEqual(["older"]);
  expect(alerts()).toEqual(["billing_preapproval_adopted", "billing_preapproval_cancelled"]);
});

test("another application's preapproval on the same account, and its payments, are still ignored", async () => {
  await billing().subscribe(owner, card);
  const ours = gateway.subscriptions.get("preapproval-1")!;
  for (const [id, externalReference] of [
    ["none", null],
    ["other", "YG-1234"],
    ["unknown-tenant", `outro_${"a".repeat(24)}`],
    ["almost", "tenant_1"],
  ] as const) {
    gateway.subscriptions.set(id, { ...ours, id, externalReference });
    await notify(id);
    charge(`payment-${id}`, id);
    await billing().receiveNotification({ type: "payment", id: `payment-${id}` });
    await billing().receiveNotification({
      type: "subscription_authorized_payment",
      id: `invoice-payment-${id}`,
    });
  }
  charge("gone", "not-at-mercado-pago");
  await billing().receiveNotification({ type: "payment", id: "gone" });

  expect(authorized()).toEqual(["preapproval-1", "none", "other", "unknown-tenant", "almost"]);
  expect(gateway.updates).toEqual([]);
  expect(alerts()).toEqual([]);
  expect(await chargeIds()).toEqual([]);
});

test("a duplicate's Charge is in the payment history and is reported to be refunded", async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(2 * minute);
  await billing().subscribe(owner, card);
  gateway.hideFromSearch(false);
  charge("charged-twice", "preapproval-1");

  clock.advance(30 * minute);
  await billing().settleAttempts();

  expect(authorized()).toEqual(["preapproval-2"]);
  expect(alerts()).toEqual(["billing_preapproval_cancelled", "billing_duplicate_charged"]);
  expect(await chargeIds()).toEqual(["charged-twice"]);

  // One notified only after the cancellation, naming just its reference.
  charge("late", "preapproval-1", gateway.created[0].externalReference);
  await billing().receiveNotification({ type: "payment", id: "late" });
  expect((await chargeIds()).sort()).toEqual(["charged-twice", "late"]);
  expect(alerts().at(-1)).toBe("billing_duplicate_charged");
});

test("a Suspended Tenant's lost attempt is charged: the payment's notification adopts it and ends the suspension", async () => {
  for (const named of ["preapproval", "reference"] as const) {
    await db.delete(subscriptionAttempt);
    gateway = createTestSubscriptionGateway(clock);
    clock.advance(31 * day);
    await billing().sweep();
    expect((await billing().status(owner)).suspended).toBe(true);
    await loseAnswer();
    clock.advance(60 * minute);

    const { externalReference } = gateway.created[0];
    charge(`by-${named}`, "preapproval-1", named === "reference" ? externalReference : null);
    await billing().receiveNotification({ type: "payment", id: `by-${named}` });

    expect((await billing().status(owner)).suspended).toBe(false);
    expect(await subscription()).toMatchObject({ active: true });
    expect(await chargeIds()).toContain(`by-${named}`);

    // Ready for the other way: the Subscription ends and is unpaid.
    const record = gateway.subscriptions.get("preapproval-1")!;
    clock.advance(minute);
    gateway.subscriptions.set(record.id, {
      ...record,
      status: "cancelled",
      modifiedAt: clock.now(),
    });
    await notify(record.id);
  }
});

test("a Tenant Suspended only because its lost attempt wasn't found yet returns when it is", async () => {
  clock.advance(29 * day);
  gateway.hideFromSearch(true);
  await loseAnswer();
  // Charged on the Trial end, before the sweep Suspends it.
  clock.advance(day);
  charge("first", "preapproval-1");
  clock.advance(minute);
  await billing().settleAttempts();
  await billing().sweep();
  expect((await billing().status(owner)).suspended).toBe(true);

  gateway.hideFromSearch(false);
  await billing().settleAttempts();
  expect((await billing().status(owner)).suspended).toBe(false);
  expect(await chargeIds()).toEqual(["first"]);
});

test("an adopted Subscription's suspension from before the attempt waits for its charge", async () => {
  clock.advance(31 * day);
  await billing().sweep();
  clock.advance(minute);
  await loseAnswer();
  clock.advance(minute);
  await billing().settleAttempts();
  expect(await subscription()).toMatchObject({ active: true });
  expect((await billing().status(owner)).suspended).toBe(true);
});

test("a duplicate isn't cancelled in favour of a Subscription Mercado Pago cancelled without us hearing", async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(2 * minute);
  await billing().subscribe(owner, card);
  clock.advance(minute);
  gateway.subscriptions.set("preapproval-2", {
    ...gateway.subscriptions.get("preapproval-2")!,
    status: "cancelled",
    modifiedAt: clock.now(),
  });

  await notify("preapproval-1");
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(await subscription()).toMatchObject({ active: true });
});

test("a refused card leaves nothing to look for", async () => {
  gateway.rejectNext();
  await billing().subscribe(owner, card);
  clock.advance(30 * minute);
  expect(await billing().settleAttempts()).toBe(0);
  expect(gateway.searches).toEqual([]);
});

test("an attempt that created nothing is looked for for three days, and its late notification still counts", async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(3 * day);
  await billing().settleAttempts();
  expect(await attempts()).toMatchObject([{ outcome: null }]);

  clock.advance(1);
  await billing().settleAttempts();
  expect(await attempts()).toMatchObject([{ outcome: "nothing" }]);
  expect(await billing().settleAttempts()).toBe(0);

  await notify("preapproval-1");
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(await subscription()).toMatchObject({ active: true });
  expect(await attempts()).toMatchObject([{ outcome: "subscribed" }]);
});

test("a given-up attempt whose late cancel fails is tried again by the sweep", async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(3 * day + 1);
  await billing().settleAttempts();
  await billing().subscribe(owner, card);

  gateway.failCancels(true);
  await expect(notify("preapproval-1")).rejects.toThrow("timed out");
  gateway.failCancels(false);
  clock.advance(30 * minute);
  await billing().settleAttempts();
  expect(authorized()).toEqual(["preapproval-2"]);
});

test("the first failure ends the sweep's run, and the one that failed goes to the back", async () => {
  await db.insert(organization).values({ id: "other", name: "Outra", slug: "other" });
  await db.insert(user).values({ id: "dona2", name: "Dona", email: "dona@outra.example" });
  await db.insert(member).values({ organizationId: "other", userId: "dona2", role: "owner" });
  await billing().launch();
  await loseAnswer();
  owner = (await resolveTenantScope(db, { userId: "dona2" }))!;
  await loseAnswer();
  const fetch = gateway.fetchSubscription;
  gateway.fetchSubscription = async (id) => {
    if (id === "preapproval-1") throw new Error("Mercado Pago is down");
    return fetch(id);
  };

  clock.advance(30 * minute);
  await expect(billing().settleAttempts()).rejects.toThrow("down");
  clock.advance(30 * minute);
  await expect(billing().settleAttempts()).rejects.toThrow("down");
  expect(await subscription()).toMatchObject({ active: true });
  const [stuck] = await db
    .select()
    .from(subscriptionAttempt)
    .where(eq(subscriptionAttempt.tenantId, "tenant"));
  expect(stuck.outcome).toBeNull();
});

test("a canceled Tenant's lost attempt ends cancelled", async () => {
  await loseAnswer();
  await db.update(organization).set({ canceledAt: clock.now() });
  clock.advance(30 * minute);
  await billing().settleAttempts();
  await billing().cancelForCanceledTenants();
  expect(authorized()).toEqual([]);
});

test("a replaced Subscription's late notifications adopt nothing and report nothing", async () => {
  await billing().subscribe(owner, card);
  await billing().cancelSubscription(owner);
  clock.advance(minute);
  await billing().subscribe(owner, card);
  charge("old", "preapproval-1");

  await notify("preapproval-1");
  await billing().receiveNotification({ type: "payment", id: "old" });

  expect(authorized()).toEqual(["preapproval-2"]);
  expect(await chargeIds()).toEqual([]);
  expect(alerts()).toEqual([]);
});

test("a Subscription not authorized at once whose cancel fails is cancelled by the sweep, never adopted", async () => {
  const create = gateway.createSubscription;
  gateway.createSubscription = async (values) => {
    const created = await create(values);
    if (created.ok) created.subscription.status = "pending";
    return created;
  };
  gateway.failCancels(true);
  expect(await billing().subscribe(owner, card)).toEqual({ ok: false, error: "card_rejected" });

  gateway.failCancels(false);
  clock.advance(30 * minute);
  await billing().settleAttempts();
  expect(authorized()).toEqual([]);
  expect(await subscription()).toBeNull();
});

test("a cancel another run already made counts as done", async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(2 * minute);
  await billing().subscribe(owner, card);
  const update = gateway.updateSubscription;
  gateway.updateSubscription = async (id, change) => {
    await update(id, change);
    throw new Error("Already cancelled");
  };

  await notify("preapproval-1");
  expect(authorized()).toEqual(["preapproval-2"]);
});
