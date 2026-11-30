import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Database } from "@/db/database";
import { member, organization, subscription, user } from "@/db/schema";
import { createBilling, planAmountCents } from "@/modules/billing";
import { resolveTenantScope, type TenantScope } from "@/modules/tenancy";
import { createTestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { createTestDiagnostics } from "@/test/support/diagnostics";
import {
  createTestSubscriptionGateway,
  type TestSubscriptionGateway,
} from "@/test/support/subscription-gateway";

const day = 24 * 60 * 60 * 1000;
const tenantId = "11111111-1111-4111-8111-111111111111";
const card = { cardToken: "card-token", payerEmail: "pagamentos@sorriso.example" };
let db: Database;
let clock: ReturnType<typeof createTestClock>;
let gateway: TestSubscriptionGateway;
let diagnostics: ReturnType<typeof createTestDiagnostics>;
let owner: TenantScope;

const billing = (enabled = true) =>
  createBilling({
    db,
    clock,
    enabled,
    subscriptions: { gateway, appUrl: "https://bots.example.com" },
    diagnostics,
  });

const alerts = () => diagnostics.alerts.map(({ kind }) => kind);
const suspended = async () => (await billing().status(owner)).suspended;
const providerStatus = (id = "preapproval-1") => gateway.subscriptions.get(id)!.status;
const notify = (id: string, type = "payment") => billing().receiveNotification({ type, id });

// A charge Mercado Pago makes now, and its notification.
const pay = async (id: string, { status = "approved", subscriptionId = "preapproval-1" } = {}) => {
  gateway.payments.set(id, {
    id,
    status,
    amountCents: planAmountCents,
    createdAt: clock.now(),
    approvedAt: status === "approved" ? clock.now() : null,
    subscriptionId,
    externalReference: null,
    modifiedAt: clock.now(),
  });
  await notify(id);
};

// Mercado Pago changes a payment a day later, without or with its
// notification.
const change = (id: string, status: string, statusDetail: string | null = null) => {
  clock.advance(day);
  const payment = gateway.payments.get(id)!;
  gateway.payments.set(id, { ...payment, status, statusDetail, modifiedAt: clock.now() });
};
const changed = async (id: string, status: string, statusDetail: string | null = null) => {
  change(id, status, statusDetail);
  await notify(id);
};

const expectEnded = async () => {
  expect(await suspended()).toBe(true);
  expect(providerStatus()).toBe("cancelled");
  expect(await billing().checkout(owner)).toMatchObject({
    suspensionCause: "charge_reversed",
    canSubscribe: true,
    subscription: { status: "cancelled", paidUntil: null, botActiveUntil: null, graceEndsAt: null },
  });
};
const expectUntouched = async () => {
  expect(await suspended()).toBe(false);
  expect(providerStatus()).toBe("authorized");
};

// The first month was just paid, at the Trial end.
beforeEach(async () => {
  db = await createTestDatabase();
  clock = createTestClock(new Date("2026-12-01T12:00:00Z"));
  gateway = createTestSubscriptionGateway(clock);
  diagnostics = createTestDiagnostics();
  await db.insert(organization).values({ id: tenantId, name: "Clínica Sorriso", slug: "tenant" });
  await db.insert(user).values({ id: "owner", name: "Dona", email: "dona@sorriso.example" });
  await db.insert(member).values({ organizationId: tenantId, userId: "owner", role: "owner" });
  owner = (await resolveTenantScope(db, { userId: "owner" }))!;
  await billing().launch();
  await billing().subscribe(owner, card);
  clock.advance(30 * day);
  const record = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set("preapproval-1", {
    ...record,
    nextChargeAt: new Date(clock.now().getTime() + 31 * day),
    modifiedAt: clock.now(),
  });
  await pay("first");
});

afterEach(() => closeTestDatabase(db));

test("a chargeback cancels the Subscription and Suspends the Tenant at once", async () => {
  await changed("first", "charged_back", "in_process");
  await expectEnded();
});

test("a chargeback alerts the administrator with the Tenant and nothing of the payment", async () => {
  await changed("first", "charged_back", "in_process");
  expect(diagnostics.alerts).toEqual([{ kind: "billing_charged_back", tenantId }]);
});

test("a chargeback is applied from its own topic", async () => {
  gateway.chargebacks.set("chargeback-1", ["first"]);
  change("first", "charged_back", "in_process");
  await notify("chargeback-1", "topic_chargebacks_wh");

  await expectEnded();
  expect(alerts()).toEqual(["billing_charged_back"]);
});

test("a chargeback of an older month ends the Subscription too", async () => {
  clock.advance(31 * day);
  await pay("second");
  await changed("first", "charged_back", "settled");
  await expectEnded();
});

test("repeated and out-of-order notifications change nothing more", async () => {
  const approved = gateway.payments.get("first")!;
  await changed("first", "charged_back", "in_process");
  const read = async () => {
    const [row] = await db.select().from(subscription);
    return { ...row, updatedAt: null, suspended: await suspended() };
  };
  const before = await read();

  clock.advance(day);
  await notify("first");
  await changed("first", "charged_back", "settled");
  gateway.payments.set("first", approved);
  await notify("first");

  await expectEnded();
  expect(await read()).toEqual(before);
  expect(gateway.updates).toHaveLength(1);
});

test("a chargeback already won when it is first read ends nothing, nor does an older read of it", async () => {
  change("first", "charged_back", "in_process");
  const inProcess = gateway.payments.get("first")!;
  await changed("first", "charged_back", "reimbursed");
  gateway.payments.set("first", inProcess);
  await notify("first");

  await expectUntouched();
  expect(alerts()).toEqual([]);
});

test("a dispute in progress only alerts", async () => {
  await changed("first", "in_mediation");
  await expectUntouched();
  expect(diagnostics.alerts).toEqual([{ kind: "billing_charge_disputed", tenantId }]);
});

test("a chargeback won after it ended the Subscription restores nothing", async () => {
  await changed("first", "charged_back", "in_process");
  await changed("first", "charged_back", "reimbursed");

  await expectEnded();
  expect(await billing().charges(owner)).toMatchObject({
    charges: [{ id: "first", status: "charged_back_reimbursed" }],
  });
});

test("a full refund of the latest paid Charge ends the Subscription, and alerts nobody", async () => {
  await changed("first", "refunded", "refunded");
  await expectEnded();
  expect(alerts()).toEqual([]);
});

test("a refund of an older month changes only the history", async () => {
  clock.advance(31 * day);
  await pay("second");
  await changed("first", "refunded");
  await expectUntouched();
});

test("so does one whose newer Charge is known only from the preapproval", async () => {
  clock.advance(31 * day);
  const record = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set("preapproval-1", {
    ...record,
    lastCharge: { at: clock.now(), amountCents: planAmountCents },
    modifiedAt: clock.now(),
  });
  await changed("first", "refunded");
  await expectUntouched();
});

test("the preapproval's slightly later time for the refunded Charge isn't a newer one", async () => {
  const record = gateway.subscriptions.get("preapproval-1")!;
  gateway.subscriptions.set("preapproval-1", {
    ...record,
    lastCharge: { at: new Date(clock.now().getTime() + 5000), amountCents: planAmountCents },
    modifiedAt: clock.now(),
  });
  await changed("first", "refunded");
  await expectEnded();
});

test("a partial refund and the card check's refund change nothing", async () => {
  await changed("first", "approved", "partially_refunded");
  const payment = gateway.payments.get("first")!;
  gateway.payments.set("check", { ...payment, id: "check", status: "refunded", amountCents: 100 });
  await notify("check");
  await expectUntouched();
});

test("a refund after the owner cancelled ends the paid month", async () => {
  await billing().cancelSubscription(owner);
  await billing().sweep();
  expect(await suspended()).toBe(false);
  await changed("first", "refunded");
  await expectEnded();
});

test("a chargeback ends a Grace period, and a refusal starts no other", async () => {
  clock.advance(31 * day);
  await pay("refused", { status: "rejected" });
  await changed("first", "charged_back");
  await expectEnded();
  await notify("refused");
  await expectEnded();
});

test("one Mercado Pago fails to cancel is left to the sweep, and takes no new card meanwhile", async () => {
  gateway.failCancels(true);
  await changed("first", "charged_back");
  expect(alerts()).toEqual(["billing_charged_back", "billing_cancel_failed"]);
  expect(await suspended()).toBe(true);
  expect(await billing().checkout(owner)).toMatchObject({
    canSubscribe: false,
    canChangeCard: false,
  });
  expect(await billing().changeCard(owner, { cardToken: "new-card" })).toEqual({
    ok: false,
    error: "no_subscription",
  });

  gateway.failCancels(false);
  expect(await billing().cancelForCanceledTenants()).toBe(1);
  await expectEnded();
  expect(await billing().cancelForCanceledTenants()).toBe(0);
});

test("a charge made before it could be cancelled lifts nothing, and is reported", async () => {
  gateway.failCancels(true);
  await changed("first", "charged_back");
  clock.advance(31 * day);
  await pay("second");

  expect(await suspended()).toBe(true);
  expect(alerts()).toContain("billing_charged_after_reversal");
});

test("the owner subscribes again and is charged at once, and the old chargeback no longer counts", async () => {
  await changed("first", "charged_back");
  clock.advance(day);
  expect(await billing().subscribe(owner, card)).toMatchObject({ ok: true, firstChargeAt: null });
  expect(await billing().status(owner)).toMatchObject({ suspensionCause: "awaiting_charge" });
  clock.advance(day);
  await pay("again", { subscriptionId: "preapproval-2" });
  expect(await suspended()).toBe(false);

  await changed("first", "charged_back", "settled");
  await billing().sweep();
  expect(await suspended()).toBe(false);
  expect(providerStatus("preapproval-2")).toBe("authorized");
});

test("a chargeback of a replaced Subscription's Charge alerts and changes nothing else", async () => {
  await billing().cancelSubscription(owner);
  clock.advance(32 * day);
  await billing().sweep();
  clock.advance(day);
  await billing().subscribe(owner, card);
  await pay("again", { subscriptionId: "preapproval-2" });
  await changed("first", "charged_back");

  expect(alerts()).toEqual(["billing_charged_back"]);
  expect(await suspended()).toBe(false);
  expect(providerStatus("preapproval-2")).toBe("authorized");
});

test("what an earlier attempt left at Mercado Pago is cancelled, never adopted", async () => {
  await billing().cancelSubscription(owner);
  clock.advance(day);
  gateway.loseNextAnswer();
  const lost = billing().subscribe(owner, card);
  expect(await lost.catch((error: Error) => error.message)).toContain("timed out");
  await changed("first", "charged_back");
  await billing().settleAttempts();

  expect(providerStatus("preapproval-2")).toBe("cancelled");
  await expectEnded();
});

test("a Tenant whose Trial was extended keeps its Bot until that ends", async () => {
  await billing().cancelSubscription(owner);
  const trialEndsAt = new Date(clock.now().getTime() + 60 * day);
  await db.update(organization).set({ trialEndsAt }).where(eq(organization.id, tenantId));
  await changed("first", "charged_back");
  expect(await suspended()).toBe(false);

  clock.advance(60 * day);
  await billing().sweep();
  await expectEnded();
});

test("with billing off the Subscription is cancelled and nobody is Suspended", async () => {
  change("first", "charged_back");
  await billing(false).receiveNotification({ type: "payment", id: "first" });

  expect(providerStatus()).toBe("cancelled");
  const [tenant] = await db.select().from(organization).where(eq(organization.id, tenantId));
  expect(tenant.suspendedAt).toBeNull();
});
