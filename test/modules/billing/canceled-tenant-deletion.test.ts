import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import type { Database } from "@/db/database";
import { organization, subscription, subscriptionAttempt } from "@/db/schema";
import { createBilling } from "@/modules/billing";
import { pruneCanceledTenants } from "@/modules/tenancy";
import { createTestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { createTestDiagnostics } from "@/test/support/diagnostics";
import { createTestSubscriptionGateway } from "@/test/support/subscription-gateway";

// Deletion goes in this order.
const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const third = "00000000-0000-4000-8000-000000000003";
let db: Database;
let clock: ReturnType<typeof createTestClock>;
let gateway: ReturnType<typeof createTestSubscriptionGateway>;
let diagnostics: ReturnType<typeof createTestDiagnostics>;

// Canceled 30 days ago, with a Subscription if it has a status.
const seedCanceled = async (id: string, status?: string) => {
  await db
    .insert(organization)
    .values({ id, name: "Negócio", slug: id, canceledAt: new Date("2026-11-01T12:00:00Z") });
  if (!status) return;
  const payerEmail = "pagamentos@sorriso.example";
  const created = await gateway.createSubscription({
    cardToken: "card-token",
    payerEmail,
    amountCents: 9990,
    startDate: clock.now(),
    reason: "Plano",
    externalReference: id,
    idempotencyKey: id,
    backUrl: "https://bots.example.com",
  });
  if (!created.ok) throw new Error("The test gateway refused the card");
  gateway.subscriptions.get(created.subscription.id)!.status = status;
  await db.insert(subscription).values({
    tenantId: id,
    mercadoPagoId: created.subscription.id,
    status,
    payerEmail,
    amountCents: 9990,
    providerModifiedAt: clock.now(),
  });
};

const prune = () => pruneCanceledTenants(db, clock, diagnostics);
const remaining = async () =>
  (await db.select({ id: organization.id }).from(organization).orderBy(organization.id)).map(
    ({ id }) => id,
  );
const cancel = (configured = true) =>
  createBilling({
    db,
    clock,
    enabled: false,
    subscriptions: configured ? { gateway, appUrl: "https://bots.example.com" } : null,
    diagnostics,
  }).cancelForCanceledTenants();

beforeEach(async () => {
  db = await createTestDatabase();
  clock = createTestClock(new Date("2026-12-01T12:00:00Z"));
  gateway = createTestSubscriptionGateway(clock);
  diagnostics = createTestDiagnostics();
});

afterEach(() => closeTestDatabase(db));

test.each(["authorized", "paused", "pending"])(
  "a canceled Tenant with a Subscription %s is kept and reported, then deleted once it is cancelled",
  async (status) => {
    await seedCanceled(first, status);
    await seedCanceled(second);
    await seedCanceled(third, "cancelled");

    expect(await prune()).toEqual({ deleted: 2 });
    expect(await remaining()).toEqual([first]);
    expect(diagnostics.alerts).toEqual([
      { kind: "billing_tenant_deletion_blocked", tenantId: first },
    ]);

    expect(await cancel()).toBe(1);
    expect(await prune()).toEqual({ deleted: 1 });
    expect(await remaining()).toEqual([]);
    expect(diagnostics.alerts).toHaveLength(1);
  },
);

test("a canceled Tenant with an open Subscription attempt is kept and reported", async () => {
  await seedCanceled(first);
  await db.insert(subscriptionAttempt).values({
    tenantId: first,
    reference: first,
    attemptedAt: clock.now(),
    searchUntil: clock.now(),
    payerEmail: "pagamentos@sorriso.example",
  });

  expect(await prune()).toEqual({ deleted: 0 });
  expect(diagnostics.alerts).toEqual([
    { kind: "billing_tenant_deletion_blocked", tenantId: first },
  ]);
});

test("a Tenant still within its recovery window is kept without a report", async () => {
  await seedCanceled(first, "authorized");
  await db.update(organization).set({ canceledAt: new Date("2026-11-01T12:00:00.001Z") });
  expect(await prune()).toEqual({ deleted: 0 });
  expect(diagnostics.alerts).toEqual([]);
});

test("a Tenant whose deletion fails doesn't stop the others, and fails the task", async () => {
  await seedCanceled(first);
  await seedCanceled(second, "authorized");
  await seedCanceled(third);
  await db.execute(
    sql.raw(`create function refuse_deletion() returns trigger language plpgsql as
      $$ begin raise exception 'refused'; end $$`),
  );
  await db.execute(
    sql.raw(`create trigger refuse_deletion before delete on organization
      for each row when (old.id = '${first}') execute function refuse_deletion()`),
  );

  await expect(prune()).rejects.toThrow("Tenant deletion failed");
  expect(await remaining()).toEqual([first, second]);
  expect(diagnostics.alerts).toMatchObject([
    { kind: "tenant_deletion_failed", tenantId: first },
    { kind: "billing_tenant_deletion_blocked", tenantId: second },
  ]);

  await db.execute(sql`drop trigger refuse_deletion on organization`);
  expect(await prune()).toEqual({ deleted: 1 });
  expect(await remaining()).toEqual([second]);
});

test("without Mercado Pago configured, a Subscription to cancel is reported", async () => {
  await seedCanceled(first, "authorized");
  await seedCanceled(second, "paused");
  expect(await cancel(false)).toBe(0);
  expect(diagnostics.alerts).toEqual([{ kind: "billing_cancel_unconfigured" }]);
});

test("without Mercado Pago configured, nothing to cancel reports nothing", async () => {
  await seedCanceled(first, "cancelled");
  await seedCanceled(second);
  await seedCanceled(third, "authorized");
  await db.update(organization).set({ canceledAt: null }).where(eq(organization.id, third));
  expect(await cancel(false)).toBe(0);
  expect(diagnostics.alerts).toEqual([]);
});
