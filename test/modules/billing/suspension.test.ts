import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "@/db/database";
import { member, organization, subscription, user } from "@/db/schema";
import { createBilling, planAmountCents } from "@/modules/billing";
import { resolveTenantScope, type TenantScope } from "@/modules/tenancy";
import { createTestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import {
  createTestSubscriptionGateway,
  type TestSubscriptionGateway,
} from "@/test/support/subscription-gateway";

const day = 24 * 60 * 60 * 1000;
const card = { cardToken: "card-token", payerEmail: "pagamentos@sorriso.example" };
let db: Database;
let clock: ReturnType<typeof createTestClock>;
let gateway: TestSubscriptionGateway;
let owner: TenantScope;

const billing = (enabled = true) =>
  createBilling({
    db,
    clock,
    enabled,
    subscriptions: { gateway, appUrl: "https://bots.example.com" },
  });

// The cause the banner shows, checked to be the billing page's too.
const cause = async () => {
  const { suspensionCause } = await billing().status(owner);
  expect(await billing().checkout(owner)).toMatchObject({ suspensionCause });
  return suspensionCause;
};

const pay = async (
  id: string,
  status: string,
  { amountCents = planAmountCents, subscriptionId = "preapproval-1", at = clock.now() } = {},
) => {
  gateway.payments.set(id, {
    id,
    status,
    amountCents,
    createdAt: at,
    approvedAt: status === "approved" ? at : null,
    subscriptionId,
    externalReference: null,
    modifiedAt: clock.now(),
  });
  await billing().receiveNotification({ type: "payment", id });
};

const providerStatus = async (status: string) => {
  gateway.subscriptions.set("preapproval-1", {
    ...gateway.subscriptions.get("preapproval-1")!,
    status,
    modifiedAt: clock.now(),
  });
  await billing().receiveNotification({ type: "subscription_preapproval", id: "preapproval-1" });
};

const suspendAtTrialEnd = async () => {
  clock.advance(31 * day);
  await billing().sweep();
};

// Suspended when its Trial ended, then subscribed: the first charge is due.
const subscribeSuspended = async () => {
  await suspendAtTrialEnd();
  clock.advance(60_000);
  await billing().subscribe(owner, card);
  clock.advance(60_000);
};

beforeEach(async () => {
  db = await createTestDatabase();
  clock = createTestClock(new Date("2026-12-01T12:00:00Z"));
  gateway = createTestSubscriptionGateway(clock);
  await db.insert(organization).values({ id: "tenant", name: "Clínica Sorriso", slug: "tenant" });
  await db.insert(user).values({ id: "owner", name: "Dona", email: "dona@sorriso.example" });
  await db.insert(member).values({ organizationId: "tenant", userId: "owner", role: "owner" });
  owner = (await resolveTenantScope(db, { userId: "owner" }))!;
  await billing().launch();
});

afterEach(() => closeTestDatabase(db));

test("a Tenant that isn't Suspended has no cause", async () => {
  expect(await cause()).toBeNull();
});

test("with billing off there is no cause, even for a Tenant still marked Suspended", async () => {
  await suspendAtTrialEnd();
  expect(await billing(false).status(owner)).toMatchObject({
    suspended: false,
    suspensionCause: null,
  });
});

test("the Trial ended, then the owner subscribes, then the charge is approved", async () => {
  await suspendAtTrialEnd();
  expect(await cause()).toBe("trial_ended");

  clock.advance(60_000);
  await billing().subscribe(owner, card);
  expect(await cause()).toBe("awaiting_charge");

  clock.advance(60_000);
  await pay("first", "approved");
  expect(await cause()).toBeNull();
});

test("a first charge refused while Suspended is unpaid, and changing the card says so", async () => {
  await subscribeSuspended();
  await pay("card-check", "rejected", { amountCents: 100 });
  expect(await cause()).toBe("awaiting_charge");

  await pay("first", "rejected");
  expect(await cause()).toBe("charge_unpaid");
  expect(await billing().checkout(owner)).toMatchObject({ subscription: { graceEndsAt: null } });

  expect(await billing().changeCard(owner, { cardToken: "new" })).toEqual({
    ok: true,
    overdue: true,
  });
});

test("while a retry is under way the latest Charge is no longer the refused one", async () => {
  await subscribeSuspended();
  await pay("first", "rejected");
  clock.advance(60_000);
  await pay("retry", "in_process");
  expect(await cause()).toBe("awaiting_charge");

  clock.advance(60_000);
  await pay("retry", "rejected");
  expect(await cause()).toBe("charge_unpaid");
});

test("a refusal notified after a newer Charge doesn't count", async () => {
  await subscribeSuspended();
  const refusedAt = clock.now();
  clock.advance(60_000);
  await pay("retry", "in_process");
  await pay("first", "rejected", { at: refusedAt });
  expect(await cause()).toBe("awaiting_charge");
});

test("a refusal older than the latest successful charge known doesn't count", async () => {
  await subscribeSuspended();
  await pay("first", "rejected");
  await db.update(subscription).set({ lastChargedAt: clock.now() });
  expect(await cause()).toBe("awaiting_charge");
});

test("a Grace period that ended unpaid is unpaid", async () => {
  await billing().subscribe(owner, card);
  clock.advance(30 * day);
  await pay("monthly", "rejected");
  expect(await cause()).toBeNull();

  clock.advance(8 * day);
  await billing().sweep();
  expect(await cause()).toBe("charge_unpaid");
});

test("a paused Subscription is unpaid until a new card resumes it", async () => {
  await subscribeSuspended();
  await providerStatus("paused");
  expect(await cause()).toBe("charge_unpaid");

  clock.advance(60_000);
  await billing().changeCard(owner, { cardToken: "new" });
  expect(await cause()).toBe("awaiting_charge");
});

test("a Subscription Mercado Pago hasn't confirmed awaits its charge", async () => {
  await subscribeSuspended();
  await providerStatus("pending");
  expect(await cause()).toBe("awaiting_charge");
});

test("a cancelled Subscription is cancelled, whatever its Charges", async () => {
  await subscribeSuspended();
  await pay("first", "rejected");
  await billing().cancelSubscription(owner);
  expect(await cause()).toBe("subscription_cancelled");
});

test("subscribing again isn't unpaid for a refusal of the Subscription it replaced, even one notified late", async () => {
  await subscribeSuspended();
  await pay("first", "rejected");
  await billing().cancelSubscription(owner);
  clock.advance(60_000);
  await billing().subscribe(owner, card);
  expect(await cause()).toBe("awaiting_charge");

  clock.advance(60_000);
  await pay("first", "rejected");
  expect(await cause()).toBe("awaiting_charge");

  const [{ mercadoPagoId }] = await db.select().from(subscription);
  await pay("second", "rejected", { subscriptionId: mercadoPagoId });
  expect(await cause()).toBe("charge_unpaid");
});
