import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Database } from "@/db/database";
import { member, organization, subscriptionAttempt, user } from "@/db/schema";
import { createBilling, planAmountCents } from "@/modules/billing";
import { pruneCanceledTenants, resolveTenantScope, type TenantScope } from "@/modules/tenancy";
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
  // The preapproval's id is recorded, so nothing depends on the search.
  gateway.hideFromSearch(true);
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

  gateway.failCancels(false);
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
    createdAt: clock.now(),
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

// The first attempt's answer, notification and search results are all lost
// until it is given up on.
const giveUp = async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(3 * day + 1);
  await billing().settleAttempts();
  expect(await attempts()).toMatchObject([{ outcome: "nothing" }]);
};
const pay = (id: string) => billing().receiveNotification({ type: "payment", id });
const invoice = (id: string) =>
  billing().receiveNotification({ type: "subscription_authorized_payment", id });

test("a monthly charge notified before it has a payment adopts the preapproval it names", async () => {
  await loseAnswer();
  clock.advance(5 * minute);
  gateway.authorizedPayments.set("invoice", { subscriptionId: "preapproval-1", paymentId: null });
  await invoice("invoice");

  expect(await subscription()).toMatchObject({ active: true });
  expect(alerts()).toEqual(["billing_preapproval_adopted"]);
});

test("a payment that names only a given-up attempt the search can't find is refused, and looked for again", async () => {
  await giveUp();
  charge("p", "preapproval-1", gateway.created[0].externalReference);
  await expect(pay("p")).rejects.toThrow("was not found");
  expect(await attempts()).toMatchObject([{ outcome: null }]);

  // For three more days: the payment proves it exists.
  clock.advance(2 * day);
  await billing().settleAttempts();
  expect(await attempts()).toMatchObject([{ outcome: null }]);

  gateway.hideFromSearch(false);
  await billing().settleAttempts();
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(await subscription()).toMatchObject({ active: true });
  expect(await chargeIds()).toEqual(["p"]);
});

test("a payment that names our Tenant but no Subscription we can find is refused", async () => {
  charge("p", "preapproval-1", "tenant");
  await expect(pay("p")).rejects.toThrow("was not found");
});

test("a given-up attempt found by a payment whose cancel fails is cancelled by the sweep", async () => {
  await giveUp();
  await billing().subscribe(owner, card);
  gateway.hideFromSearch(false);
  gateway.failCancels(true);
  charge("p", "preapproval-1", gateway.created[0].externalReference);
  await expect(pay("p")).rejects.toThrow("timed out");

  gateway.failCancels(false);
  clock.advance(30 * minute);
  await billing().settleAttempts();
  expect(authorized()).toEqual(["preapproval-2"]);
  expect(await chargeIds()).toEqual(["p"]);
});

test("a given-up attempt found by a payment after the Tenant was Suspended ends the suspension", async () => {
  clock.advance(27 * day);
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(3 * day + 1);
  charge("p", "preapproval-1", gateway.created[0].externalReference);
  await billing().settleAttempts();
  clock.advance(30 * minute);
  await billing().sweep();
  expect((await billing().status(owner)).suspended).toBe(true);

  gateway.hideFromSearch(false);
  await pay("p");
  expect((await billing().status(owner)).suspended).toBe(false);
});

// The first attempt is lost and the second is stored, then paused.
const pausedWithOneLost = async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(2 * minute);
  await billing().subscribe(owner, card);
  clock.advance(minute);
  const stored = gateway.subscriptions.get("preapproval-2")!;
  gateway.subscriptions.set(stored.id, { ...stored, status: "paused", modifiedAt: clock.now() });
};

test("with the Subscription paused, an authorized preapproval is adopted and the paused one cancelled", async () => {
  await pausedWithOneLost();
  await notify("preapproval-2");
  await notify("preapproval-1");

  expect(authorized()).toEqual(["preapproval-1"]);
  expect(gateway.subscriptions.get("preapproval-2")!.status).toBe("cancelled");
  expect(await subscription()).toMatchObject({ active: true });

  // What is heard of the one it replaced changes and reports nothing more.
  const reported = alerts().length;
  await notify("preapproval-2");
  expect(await subscription()).toMatchObject({ active: true });
  expect(alerts()).toHaveLength(reported);
});

test("a pause that wasn't heard of doesn't keep the authorized one from being adopted", async () => {
  await pausedWithOneLost();
  await notify("preapproval-1");
  expect(authorized()).toEqual(["preapproval-1"]);
});

test("a paused Subscription that can't be cancelled keeps both until the sweep manages to", async () => {
  await pausedWithOneLost();
  gateway.failCancels(true);
  await expect(notify("preapproval-1")).rejects.toThrow("timed out");
  expect(await subscription()).toMatchObject({ status: "paused" });

  gateway.failCancels(false);
  clock.advance(30 * minute);
  await billing().settleAttempts();
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(await subscription()).toMatchObject({ active: true });
});

test("an answer that isn't authorized yet succeeds if a notification already adopted it", async () => {
  const create = gateway.createSubscription;
  gateway.createSubscription = async (values) => {
    const created = await create(values);
    if (created.ok) created.subscription.status = "pending";
    await notify("preapproval-1");
    return created;
  };
  gateway.failCancels(true);

  expect(await billing().subscribe(owner, card)).toMatchObject({ ok: true });
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(await subscription()).toMatchObject({ active: true });
});

test("a preapproval a subscribe gave up on is never adopted, even by the first Subscription to be stored", async () => {
  const create = gateway.createSubscription;
  gateway.createSubscription = async (values) => {
    const created = await create(values);
    if (created.ok) created.subscription.status = "pending";
    return created;
  };
  gateway.failCancels(true);
  expect(await billing().subscribe(owner, card)).toEqual({ ok: false, error: "card_rejected" });
  await notify("preapproval-1").catch(() => {});
  expect(await subscription()).toBeNull();
});

test("the owner isn't locked out by one that Mercado Pago won't cancel", async () => {
  const create = gateway.createSubscription;
  gateway.createSubscription = async (values) => {
    const created = await create(values);
    if (created.ok) created.subscription.status = "pending";
    return created;
  };
  gateway.failCancels(true);
  await billing().subscribe(owner, card);
  gateway.createSubscription = create;

  expect(await billing().subscribe(owner, card)).toMatchObject({ ok: true, recovered: false });
  gateway.failCancels(false);
  clock.advance(30 * minute);
  await billing().settleAttempts();
  expect(authorized()).toEqual(["preapproval-2"]);
});

// A database that runs `before` once, ahead of the first transaction, as if
// the request had stalled there.
const stallingAt = (before: () => Promise<unknown>) => {
  let stalled = false;
  return new Proxy(db, {
    get(target, key, receiver) {
      if (key !== "transaction") return Reflect.get(target, key, receiver);
      return async (...args: Parameters<Database["transaction"]>) => {
        if (!stalled) {
          stalled = true;
          await before();
        }
        return target.transaction(...args);
      };
    },
  });
};
const stalledBilling = (before: () => Promise<unknown>) =>
  createBilling({
    db: stallingAt(before),
    clock,
    enabled: true,
    subscriptions: { gateway, appUrl: "https://bots.example.com" },
    diagnostics,
  });

test("a second cancel that stalls until the owner subscribes again leaves the new attempt alone", async () => {
  await billing().subscribe(owner, card);
  await stalledBilling(async () => {
    await billing().cancelSubscription(owner);
    clock.advance(minute);
    await loseAnswer();
  }).cancelSubscription(owner);

  clock.advance(30 * minute);
  await billing().settleAttempts();
  expect(authorized()).toEqual(["preapproval-2"]);
  expect(await subscription()).toMatchObject({ active: true });
});

test("a preapproval adopted just before its subscribe gives it up is kept", async () => {
  const create = gateway.createSubscription;
  gateway.createSubscription = async (values) => {
    const created = await create(values);
    if (created.ok) created.subscription.status = "pending";
    return created;
  };
  const answer = await stalledBilling(() => notify("preapproval-1")).subscribe(owner, card);
  expect(answer).toMatchObject({ ok: true });
  expect(authorized()).toEqual(["preapproval-1"]);
});

test("an adoption that stalls until the owner cancels adopts nothing", async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(2 * minute);
  await billing().subscribe(owner, card);
  await stalledBilling(() => billing().cancelSubscription(owner)).receiveNotification({
    type: "subscription_preapproval",
    id: "preapproval-1",
  });
  expect(authorized()).toEqual([]);
  expect(await subscription()).toMatchObject({ status: "cancelled" });
});

test("a subscribe that dies after a notification adopted it is reported by the sweep", async () => {
  await loseAnswer();
  await notify("preapproval-1");
  expect(alerts()).toEqual([]);
  expect(await subscription()).toMatchObject({ active: true });

  clock.advance(30 * minute);
  await billing().settleAttempts();
  expect(alerts()).toEqual(["billing_preapproval_adopted"]);
  expect(await billing().settleAttempts()).toBe(0);
});

test("every Charge of a cancelled preapproval is in the payment history, even one with no attempt", async () => {
  await billing().subscribe(owner, card);
  const ours = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set("older", { ...ours, id: "older", externalReference: "tenant" });
  charge("november", "older");
  clock.advance(day);
  charge("december", "older");
  await notify("older");
  expect(authorized()).toEqual(["preapproval-1"]);
  expect((await chargeIds()).sort()).toEqual(["december", "november"]);

  // And one heard of only after it was cancelled.
  charge("late", "older");
  await pay("late");
  expect((await chargeIds()).sort()).toEqual(["december", "late", "november"]);
  expect(alerts()).toEqual([
    "billing_preapproval_cancelled",
    ...Array(3).fill("billing_duplicate_charged"),
  ]);
});

test("one with no attempt whose cancel fails is cancelled by the sweep", async () => {
  await billing().subscribe(owner, card);
  const ours = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set("older", { ...ours, id: "older", externalReference: "tenant" });
  gateway.failCancels(true);
  await expect(notify("older")).rejects.toThrow("timed out");
  gateway.failCancels(false);
  await billing().settleAttempts();
  expect(authorized()).toEqual(["preapproval-1"]);
});

test("a second preapproval of the same attempt is cancelled, even if that fails at first", async () => {
  await loseAnswer();
  const first = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set("twin", { ...first, id: "twin" });
  clock.advance(30 * minute);
  gateway.failCancels(true);
  await expect(billing().settleAttempts()).rejects.toThrow("timed out");
  gateway.failCancels(false);
  await billing().settleAttempts();
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(await subscription()).toMatchObject({ active: true });
});

test("a notification read before the Subscription was cancelled and replaced reports nothing", async () => {
  await billing().subscribe(owner, card);
  charge("legitimate", "preapproval-1");
  const stale = structuredClone(gateway.subscriptions.get("preapproval-1")!);
  await billing().cancelSubscription(owner);
  clock.advance(minute);
  await billing().subscribe(owner, card);
  const fetch = gateway.fetchSubscription;
  let first = true;
  gateway.fetchSubscription = async (id) => {
    if (id !== "preapproval-1" || !first) return fetch(id);
    first = false;
    return stale;
  };

  await notify("preapproval-1");
  expect(alerts()).toEqual([]);
  expect(authorized()).toEqual(["preapproval-2"]);
});

test("an adopted Subscription replaced before its subscribe was settled isn't a duplicate", async () => {
  await loseAnswer();
  await notify("preapproval-1");
  charge("legitimate", "preapproval-1");
  await billing().cancelSubscription(owner);
  gateway.hideFromSearch(true);
  await billing().subscribe(owner, card);
  await pay("legitimate");
  await notify("preapproval-1");
  clock.advance(30 * minute);
  await billing().settleAttempts();

  expect(alerts()).not.toContain("billing_duplicate_charged");
  expect(authorized()).toEqual(["preapproval-2"]);
});

test("a canceled Tenant isn't deleted while a preapproval of its may still charge", async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  await db.update(organization).set({ canceledAt: clock.now() });
  await db.update(subscriptionAttempt).set({ searchUntil: new Date("2028-01-01") });
  clock.advance(31 * day);
  expect(await pruneCanceledTenants(db, clock)).toEqual({ deleted: 0 });

  // Adopted, it is still to be cancelled.
  await notify("preapproval-1");
  expect(await pruneCanceledTenants(db, clock)).toEqual({ deleted: 0 });

  await billing().cancelForCanceledTenants();
  expect(authorized()).toEqual([]);
  expect(await pruneCanceledTenants(db, clock)).toEqual({ deleted: 1 });
});

test("a preapproval being settled when its Tenant is deleted is cancelled", async () => {
  await giveUp();
  const fetch = gateway.fetchSubscription;
  let reads = 0;
  gateway.fetchSubscription = async (id) => {
    if (++reads === 2) await db.delete(organization).where(eq(organization.id, "tenant"));
    return fetch(id);
  };
  await notify("preapproval-1");
  expect(authorized()).toEqual([]);
  expect(alerts()).toEqual(["billing_attempt_unsettled", "billing_preapproval_cancelled"]);
});

test("a Subscription from before attempts that was replaced isn't a duplicate", async () => {
  await billing().subscribe(owner, card);
  await billing().cancelSubscription(owner);
  await db.delete(subscriptionAttempt);
  clock.advance(minute);
  await billing().subscribe(owner, card);
  charge("old", "preapproval-1");

  await pay("old");
  await notify("preapproval-1");
  expect(alerts()).toEqual([]);
  expect(await chargeIds()).toEqual([]);
});

test("a replaced Subscription's payment that names its reference is ignored, not refused", async () => {
  await billing().subscribe(owner, card);
  await billing().cancelSubscription(owner);
  clock.advance(minute);
  await billing().subscribe(owner, card);
  charge("old", "preapproval-1", gateway.created[0].externalReference);

  await pay("old");
  expect(alerts()).toEqual([]);
  expect(await chargeIds()).toEqual([]);
});

test("a second preapproval of an attempt leaves the attempt with its first", async () => {
  await billing().subscribe(owner, card);
  const first = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set("twin", { ...first, id: "twin" });
  await notify("twin");

  expect(authorized()).toEqual(["preapproval-1"]);
  const named = (await attempts()).find(
    ({ reference }) => reference === gateway.created[0].externalReference,
  );
  expect(named).toMatchObject({ mercadoPagoId: "preapproval-1", outcome: "subscribed" });
});

test("a second preapproval of an attempt the owner no longer wants is cancelled", async () => {
  await billing().subscribe(owner, card);
  const first = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set("twin", { ...first, id: "twin" });
  await billing().cancelSubscription(owner);

  await notify("twin");
  expect(authorized()).toEqual([]);
  expect(await subscription()).toMatchObject({ status: "cancelled" });
});

test("one that isn't authorized yet waits for its subscribe, and is cancelled once that is over", async () => {
  await loseAnswer();
  const record = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set(record.id, { ...record, status: "pending" });
  await notify(record.id);
  expect(gateway.updates).toEqual([]);

  clock.advance(minute);
  await billing().settleAttempts();
  expect(gateway.subscriptions.get(record.id)!.status).toBe("cancelled");
  expect(await subscription()).toBeNull();
  expect(alerts()).toEqual(["billing_preapproval_cancelled"]);
});

// A preapproval from before attempts: it names only its Tenant.
const legacy = (id: string, createdAt = clock.now()) => {
  const ours = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set(id, { ...ours, id, createdAt, externalReference: "tenant" });
};

test("one adopted while the owner's cancel stalls is the one cancelled", async () => {
  await pausedWithOneLost();
  await notify("preapproval-2");
  clock.advance(minute);
  const answer = await stalledBilling(() => notify("preapproval-1")).cancelSubscription(owner);

  expect(answer).toMatchObject({ ok: true });
  expect(authorized()).toEqual([]);
  expect(await subscription()).toMatchObject({ status: "cancelled" });
});

test("one from before attempts, made before the owner cancelled, is never adopted", async () => {
  await billing().subscribe(owner, card);
  legacy("older");
  clock.advance(minute);
  await billing().cancelSubscription(owner);
  clock.advance(minute);
  await notify("older");
  expect(authorized()).toEqual([]);

  // One made since is.
  legacy("newer");
  gateway.subscriptions.set("newer", {
    ...gateway.subscriptions.get("newer")!,
    status: "authorized",
  });
  clock.advance(5 * minute);
  await notify("newer");
  expect(authorized()).toEqual(["newer"]);
});

test("a search that never answers is given up on and reported, and doesn't lock the owner out", async () => {
  await loseAnswer();
  const search = gateway.searchSubscriptions;
  gateway.searchSubscriptions = async () => {
    throw new Error("Unreadable answer");
  };
  clock.advance(3 * day);
  await expect(billing().settleAttempts()).rejects.toThrow("Unreadable");
  clock.advance(1);
  await billing().settleAttempts();
  expect(alerts()).toEqual(["billing_attempt_unsettled"]);
  expect(await attempts()).toMatchObject([{ outcome: "nothing" }]);

  gateway.searchSubscriptions = search;
  await notify("preapproval-1");
  expect(authorized()).toEqual(["preapproval-1"]);
});

test("a preapproval Mercado Pago no longer has is given up on and reported", async () => {
  gateway.failCancels(true);
  await Promise.all([billing().subscribe(owner, card), billing().subscribe(owner, card)]);
  const open = (await attempts()).find(({ outcome }) => !outcome)!;
  const gone = gateway.subscriptions.get(open.mercadoPagoId!)!;
  gateway.subscriptions.delete(gone.id);
  clock.advance(30 * minute);
  await expect(billing().settleAttempts()).rejects.toThrow("was not found");
  clock.advance(3 * day);
  await billing().settleAttempts();
  expect(alerts()).toContain("billing_attempt_unsettled");
  expect(await billing().settleAttempts()).toBe(0);

  // Heard of again: it is open again until it is cancelled.
  gateway.subscriptions.set(gone.id, gone);
  await expect(notify(gone.id)).rejects.toThrow("timed out");
  gateway.failCancels(false);
  expect(await billing().settleAttempts()).toBe(1);
  expect(authorized()).toHaveLength(1);
});

test("Charges that can't be read neither lift a later suspension nor lock the owner out", async () => {
  clock.advance(29 * day);
  await loseAnswer();
  clock.advance(5 * minute);
  gateway.fetchPaymentIds = async () => {
    throw new Error("Mercado Pago is down");
  };
  await expect(notify("preapproval-1")).rejects.toThrow("down");
  expect(await subscription()).toMatchObject({ active: true });
  clock.advance(minute);
  await db.update(organization).set({ suspendedAt: clock.now() });
  await expect(billing().settleAttempts()).rejects.toThrow("down");
  expect((await billing().status(owner)).suspended).toBe(true);

  await billing().cancelSubscription(owner);
  clock.advance(minute);
  expect(await billing().subscribe(owner, card)).toMatchObject({ ok: true, recovered: false });
  expect(authorized()).toEqual(["preapproval-2"]);
});

test("a cancel whose answer is lost is still reported, with its Charges", async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(2 * minute);
  await billing().subscribe(owner, card);
  charge("twice", "preapproval-1");
  const update = gateway.updateSubscription;
  const fetch = gateway.fetchSubscription;
  gateway.updateSubscription = async (id, change) => {
    await update(id, change);
    gateway.fetchSubscription = async () => {
      throw new Error("Mercado Pago timed out");
    };
    throw new Error("Mercado Pago timed out");
  };
  await expect(notify("preapproval-1")).rejects.toThrow("timed out");
  expect(alerts()).toEqual([]);

  gateway.fetchSubscription = fetch;
  clock.advance(30 * minute);
  await billing().settleAttempts();
  expect(alerts()).toEqual(["billing_preapproval_cancelled", "billing_duplicate_charged"]);
  expect(await chargeIds()).toEqual(["twice"]);
});

test("the losing subscribe's Charge is in the payment history and reported, with its notification lost", async () => {
  const create = gateway.createSubscription;
  gateway.createSubscription = async (values) => {
    const created = await create(values);
    if (created.ok) charge(`of-${created.subscription.id}`, created.subscription.id);
    return created;
  };
  await Promise.all([billing().subscribe(owner, card), billing().subscribe(owner, card)]);
  expect(authorized()).toHaveLength(1);
  expect(await chargeIds()).toHaveLength(1);
  expect(alerts()).toEqual(["billing_duplicate_charged"]);
});

test("another application's payment whose preapproval can't be read is ignored", async () => {
  gateway.findSubscription = async () => {
    throw new Error("Unreadable answer");
  };
  charge("foreign", "theirs");
  gateway.payments.set("foreign", {
    ...gateway.payments.get("foreign")!,
    subscriptionId: "theirs",
    externalReference: "YG-1234",
  });
  await pay("foreign");
  await invoice("invoice-foreign");
  expect(alerts()).toEqual([]);
  expect(await chargeIds()).toEqual([]);
});

test("a notification that overlaps a subscribe's end neither reopens its attempt nor reports it", async () => {
  await loseAnswer();
  clock.advance(5 * minute);
  await notify("preapproval-1");
  await billing().cancelSubscription(owner);
  clock.advance(minute);
  await billing().subscribe(owner, card);
  clock.advance(5 * minute);
  const before = alerts().length;

  // It reads that preapproval-3 isn't stored, and only then is it.
  const create = gateway.createSubscription;
  await billing().cancelSubscription(owner);
  clock.advance(minute);
  gateway.createSubscription = async (values) => {
    const created = await create(values);
    const fetch = gateway.fetchSubscription;
    let reads = 0;
    gateway.fetchSubscription = async (id) => {
      const read = await fetch(id);
      if (++reads === 2) {
        overlapping = true;
        await finished;
      }
      return read;
    };
    notified = notify("preapproval-3");
    while (!overlapping) await Bun.sleep(1);
    gateway.fetchSubscription = fetch;
    return created;
  };
  let overlapping = false;
  let notified: Promise<unknown> = Promise.resolve();
  let finish = () => {};
  const finished = new Promise<void>((resolve) => (finish = resolve));
  expect(await billing().subscribe(owner, card)).toMatchObject({ ok: true });
  finish();
  await notified;

  clock.advance(30 * minute);
  expect(await billing().settleAttempts()).toBe(0);
  expect(alerts()).toHaveLength(before);
  expect(authorized()).toEqual(["preapproval-3"]);
});

test("a refused card's check that names only its attempt looks for nothing", async () => {
  gateway.rejectNext();
  await billing().subscribe(owner, card);
  charge("check", "none", gateway.created[0].externalReference);
  gateway.payments.set("check", {
    ...gateway.payments.get("check")!,
    status: "rejected",
    amountCents: 100,
  });
  await pay("check");
  expect(gateway.searches).toEqual([]);
  expect(await attempts()).toMatchObject([{ outcome: "nothing" }]);
});

test("a second cancel that stalls until the owner has subscribed again cancels nothing newer", async () => {
  await billing().subscribe(owner, card);
  clock.advance(minute);
  await stalledBilling(async () => {
    await billing().cancelSubscription(owner);
    clock.advance(minute);
    await billing().subscribe(owner, card);
  }).cancelSubscription(owner);

  expect(authorized()).toEqual(["preapproval-2"]);
  expect(await subscription()).toMatchObject({ active: true });
});

test("a retry that adopts it and then can't read its Charges still tells the owner it was kept", async () => {
  await loseAnswer();
  clock.advance(5 * minute);
  gateway.fetchPaymentIds = async () => {
    throw new Error("Mercado Pago is down");
  };
  expect(await billing().subscribe(owner, card)).toMatchObject({ ok: true, recovered: true });
  expect(authorized()).toEqual(["preapproval-1"]);
});

test("a second preapproval of an attempt its subscribe gave up is cancelled too", async () => {
  const create = gateway.createSubscription;
  gateway.createSubscription = async (values) => {
    const created = await create(values);
    if (created.ok) created.subscription.status = "pending";
    return created;
  };
  await billing().subscribe(owner, card);
  const first = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set("twin", { ...first, id: "twin", status: "authorized" });
  await notify("twin");
  expect(authorized()).toEqual([]);
  expect(await subscription()).toBeNull();
});

// A database that runs `after` once, right after the first transaction.
const pausingAfter = (after: () => Promise<unknown>) => {
  let paused = false;
  return createBilling({
    db: new Proxy(db, {
      get(target, key, receiver) {
        if (key !== "transaction") return Reflect.get(target, key, receiver);
        return async (...args: Parameters<Database["transaction"]>) => {
          const result = await target.transaction(...args);
          if (!paused) {
            paused = true;
            await after();
          }
          return result;
        };
      },
    }),
    clock,
    enabled: true,
    subscriptions: { gateway, appUrl: "https://bots.example.com" },
    diagnostics,
  });
};

test.each(["paused", "cancelled"])(
  "two settlements at once of one found over a %s Subscription keep it",
  async (status) => {
    await pausedWithOneLost();
    const stored = gateway.subscriptions.get("preapproval-2")!;
    gateway.subscriptions.set(stored.id, { ...stored, status });
    charge("first", "preapproval-1");
    clock.advance(5 * minute);

    await pausingAfter(() => notify("preapproval-1")).receiveNotification({
      type: "subscription_preapproval",
      id: "preapproval-1",
    });

    expect(authorized()).toEqual(["preapproval-1"]);
    expect(await subscription()).toMatchObject({ active: true });
    expect(alerts()).toEqual(["billing_preapproval_adopted"]);
    expect(await chargeIds()).toEqual(["first"]);
  },
);

test("what stood in its way going away while it is given up has it decided again", async () => {
  gateway.hideFromSearch(true);
  await loseAnswer();
  clock.advance(2 * minute);
  await billing().subscribe(owner, card);
  clock.advance(minute);
  // Mercado Pago cancels the stored one just after it was read as active.
  const fetch = gateway.fetchSubscription;
  gateway.fetchSubscription = async (id) => {
    const read = await fetch(id);
    if (id !== "preapproval-2") return read;
    gateway.fetchSubscription = fetch;
    gateway.subscriptions.set(id, { ...read, status: "cancelled", modifiedAt: clock.now() });
    await billing().receiveNotification({ type: "subscription_preapproval", id });
    return read;
  };
  await notify("preapproval-1").catch(() => {});
  expect(authorized()).toEqual(["preapproval-1"]);

  await notify("preapproval-2");
  clock.advance(30 * minute);
  await billing().settleAttempts();
  expect(authorized()).toEqual(["preapproval-1"]);
  expect(await subscription()).toMatchObject({ active: true });
});

test("a canceled-Tenant run that stalls until the Tenant is back and subscribed cancels nothing newer", async () => {
  await billing().subscribe(owner, card);
  await db.update(organization).set({ canceledAt: clock.now() });
  clock.advance(minute);
  // It stalls right after it read which Subscriptions to cancel.
  let stalled = false;
  const slow = createBilling({
    db: new Proxy(db, {
      get(target, key, receiver) {
        if (key !== "update" || stalled) return Reflect.get(target, key, receiver);
        stalled = true;
        return () => ({
          set: () => ({
            async where() {
              await billing().cancelForCanceledTenants();
              await target.update(organization).set({ canceledAt: null });
              clock.advance(minute);
              await billing().subscribe(owner, card);
              clock.advance(minute);
            },
          }),
        });
      },
    }),
    clock,
    enabled: true,
    subscriptions: { gateway, appUrl: "https://bots.example.com" },
    diagnostics,
  });
  await slow.cancelForCanceledTenants();

  expect(authorized()).toEqual(["preapproval-2"]);
  expect(await subscription()).toMatchObject({ active: true });
});

test("a payment with another reference still settles the preapproval of ours that it names", async () => {
  await loseAnswer();
  clock.advance(5 * minute);
  charge("p", "preapproval-1");
  gateway.payments.set("p", { ...gateway.payments.get("p")!, externalReference: "YG-1234" });
  await invoice("invoice-p");
  expect(await subscription()).toMatchObject({ active: true });
  expect(await chargeIds()).toEqual(["p"]);
});

test("a given-up attempt found cancelled whose Charges can't be read is tried again", async () => {
  await giveUp();
  // Given up on with its preapproval known: Mercado Pago had lost it.
  await db.update(subscriptionAttempt).set({ mercadoPagoId: "preapproval-1" });
  const record = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set(record.id, { ...record, status: "cancelled" });
  charge("p", record.id);
  const fetch = gateway.fetchPaymentIds;
  gateway.fetchPaymentIds = async () => {
    throw new Error("Mercado Pago is down");
  };
  await expect(notify(record.id)).rejects.toThrow("down");
  gateway.fetchPaymentIds = fetch;
  await billing().settleAttempts();
  expect(await chargeIds()).toEqual(["p"]);
});
