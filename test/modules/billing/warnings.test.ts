import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "@/db/database";
import { member, organization, subscription, user } from "@/db/schema";
import { createBilling, planAmountCents } from "@/modules/billing";
import { createPlatformAdmin } from "@/modules/identity";
import { resolveTenantScope, type TenantScope } from "@/modules/tenancy";
import { createTestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { createTestMailer, type TestMailer } from "@/test/support/mailer";
import {
  createTestSubscriptionGateway,
  type TestSubscriptionGateway,
} from "@/test/support/subscription-gateway";

const day = 24 * 60 * 60 * 1000;
const halfHour = 30 * 60 * 1000;
let db: Database;
let clock: ReturnType<typeof createTestClock>;
let gateway: TestSubscriptionGateway;
let mailer: TestMailer;

const appUrl = "https://bots.example.com";
const billing = (enabled = true) =>
  createBilling({
    db,
    clock,
    enabled,
    subscriptions: { gateway, appUrl },
    warnings: { mailer, appUrl },
  });

const seedMember = async (
  role: "owner" | "admin" | "member",
  userId = `${role}-user`,
): Promise<TenantScope> => {
  await db.insert(user).values({ id: userId, name: role, email: `${userId}@sorriso.example` });
  await db.insert(member).values({ organizationId: "tenant", userId, role });
  return (await resolveTenantScope(db, { userId }))!;
};

const card = { cardToken: "card-token", payerEmail: "pagamentos@sorriso.example" };

// A charge of the Subscription, made now, in Mercado Pago's records.
const charge = (id: string, status: "approved" | "rejected") =>
  gateway.payments.set(id, {
    id,
    status,
    amountCents: planAmountCents,
    createdAt: clock.now(),
    approvedAt: status === "approved" ? clock.now() : null,
    subscriptionId: "preapproval-1",
    externalReference: null,
    modifiedAt: clock.now(),
  });

// An owner who subscribed during the Trial, now at the Trial end: the day of
// the first monthly charge (2026-12-31T12:00Z).
const subscribedAtTrialEnd = async () => {
  const owner = await seedMember("owner");
  await billing().launch();
  await billing().subscribe(owner, card);
  clock.advance(30 * day);
  return owner;
};

// That first charge, refused and notified.
const refusedCharge = async () => {
  const owner = await subscribedAtTrialEnd();
  charge("refused", "rejected");
  await billing().receiveNotification({ type: "payment", id: "refused" });
  return owner;
};

const recipients = () => mailer.sent.map(({ to }) => to).sort();

beforeEach(async () => {
  db = await createTestDatabase();
  clock = createTestClock(new Date("2026-12-01T12:00:00Z"));
  gateway = createTestSubscriptionGateway(clock);
  mailer = createTestMailer();
  await db.insert(organization).values({ id: "tenant", name: "Clínica & Cia", slug: "tenant" });
});

afterEach(() => closeTestDatabase(db));

test("every owner is emailed once, from exactly 3 days before the Trial ends", async () => {
  await seedMember("owner");
  await seedMember("owner", "second-owner");
  await seedMember("admin");
  await seedMember("member");
  await billing().launch();

  clock.advance(27 * day - 1);
  await billing().sendWarnings();
  expect(mailer.sent).toEqual([]);

  clock.advance(1);
  await billing().sendWarnings();
  expect(recipients()).toEqual(["owner-user@sorriso.example", "second-owner@sorriso.example"]);
  const [email] = mailer.sent;
  expect(email!.subject).toBe("O período de teste de Clínica & Cia está terminando");
  // 12:00 UTC on 2026-12-31 is 09:00 in Brasília.
  expect(email!.text).toContain("termina em 31 de dezembro de 2026 às 09:00");
  expect(email!.text).toContain("https://bots.example.com/painel/assinatura");
  expect(email!.html).toContain("Clínica &amp; Cia");

  clock.advance(halfHour);
  await billing().sendWarnings();
  expect(mailer.sent).toHaveLength(2);
});

test("a Tenant that subscribed is not told its Trial is ending", async () => {
  const owner = await seedMember("owner");
  await billing().launch();
  await billing().subscribe(owner, card);

  clock.advance(28 * day);
  await billing().sendWarnings();
  expect(mailer.sent).toEqual([]);
});

test("extending the Trial makes its new end a new event", async () => {
  await seedMember("owner");
  const { id: adminId } = await createPlatformAdmin(db, {
    name: "Admin",
    email: "admin@clickstudio.example",
    password: "admin-password-123",
  });
  await billing().launch();
  clock.advance(27 * day);
  await billing().sendWarnings();

  await billing().extendTrial(adminId, "tenant", new Date("2027-01-20T03:00:00Z"));
  await billing().sendWarnings();
  expect(mailer.sent).toHaveLength(1);

  clock.set(new Date("2027-01-17T03:00:00Z"));
  await billing().sendWarnings();
  await billing().sendWarnings();
  expect(mailer.sent).toHaveLength(2);
});

test("a refused charge emails every owner at once, and only once when the webhook and the sweep repeat", async () => {
  await seedMember("owner", "second-owner");
  await refusedCharge();
  expect(recipients()).toEqual(["owner-user@sorriso.example", "second-owner@sorriso.example"]);
  expect(mailer.sent[0]!.subject).toBe("A cobrança de Clínica & Cia foi recusada");
  expect(mailer.sent[0]!.text).toContain("até 7 de janeiro de 2027 às 09:00");
  expect(mailer.sent[0]!.text).toContain("https://bots.example.com/painel/assinatura");

  await billing().receiveNotification({ type: "payment", id: "refused" });
  clock.advance(day);
  charge("refused-again", "rejected");
  await billing().receiveNotification({ type: "payment", id: "refused-again" });
  await billing().sweep();
  await billing().sendWarnings();
  expect(mailer.sent).toHaveLength(2);
});

test("a later refused charge, after the first was settled, is a new event", async () => {
  await refusedCharge();
  clock.advance(day);
  charge("retry", "approved");
  await billing().receiveNotification({ type: "payment", id: "retry" });

  clock.advance(30 * day);
  charge("next-month", "rejected");
  await billing().receiveNotification({ type: "payment", id: "next-month" });
  expect(mailer.sent).toHaveLength(2);
});

test("a refused charge whose webhook was lost is emailed by the sweep", async () => {
  await subscribedAtTrialEnd();
  charge("refused", "rejected");
  gateway.authorizedPayments.set("invoice-1", {
    subscriptionId: "preapproval-1",
    paymentId: "refused",
  });

  await billing().sweep();
  await billing().sendWarnings();
  expect(recipients()).toEqual(["owner-user@sorriso.example"]);
});

test("with the mailer down, the refused charge's webhook still succeeds and the sweep emails later", async () => {
  mailer.failNext();
  const owner = await refusedCharge();
  expect(await billing().checkout(owner)).toMatchObject({
    subscription: { graceEndsAt: new Date("2027-01-07T12:00:00Z") },
  });
  expect(mailer.sent).toEqual([]);

  clock.advance(halfHour);
  await billing().sendWarnings();
  expect(mailer.sent).toHaveLength(1);
});

test("every owner is emailed once when the Tenant is Suspended after its Trial", async () => {
  await seedMember("owner");
  await seedMember("owner", "second-owner");
  await seedMember("member");
  await billing().launch();
  clock.advance(30 * day);

  for (let run = 0; run < 3; run += 1) {
    await billing().sweep();
    await billing().sendWarnings();
    clock.advance(halfHour);
  }
  expect(recipients()).toEqual(["owner-user@sorriso.example", "second-owner@sorriso.example"]);
  expect(mailer.sent[0]!.subject).toBe("O Bot de Clínica & Cia parou de responder");
  expect(mailer.sent[0]!.text).toContain("https://bots.example.com/painel/assinatura");

  // Someone who becomes an owner days later isn't told of an old suspension.
  clock.advance(5 * day);
  await seedMember("owner", "late-owner");
  await billing().sendWarnings();
  expect(mailer.sent).toHaveLength(2);
});

test("a Tenant Suspended after its Grace period is emailed once", async () => {
  await refusedCharge();
  mailer.sent.length = 0;
  clock.advance(7 * day);
  await billing().sweep();
  await billing().sendWarnings();
  await billing().sendWarnings();
  expect(mailer.sent.map(({ subject }) => subject)).toEqual([
    "O Bot de Clínica & Cia parou de responder",
  ]);
});

test("with billing off nothing is sent, not even for a refused charge", async () => {
  await seedMember("owner");
  await billing().launch();
  clock.advance(28 * day);
  await billing(false).sendWarnings();

  await billing().subscribe((await resolveTenantScope(db, { userId: "owner-user" }))!, card);
  clock.advance(2 * day);
  charge("refused", "rejected");
  await billing(false).receiveNotification({ type: "payment", id: "refused" });
  await billing(false).sendWarnings();

  // Suspended while billing was on, then turned off before the email left.
  clock.advance(7 * day);
  await billing().sweep();
  await billing(false).sendWarnings();
  expect(mailer.sent).toEqual([]);
});

test("a canceled Tenant gets no warnings", async () => {
  await seedMember("owner");
  await billing().launch();
  await db.update(organization).set({ canceledAt: clock.now() });
  clock.advance(28 * day);
  await billing().sendWarnings();
  expect(mailer.sent).toEqual([]);
});

test("two runs at once send each email once", async () => {
  await seedMember("owner");
  await billing().launch();
  clock.advance(28 * day);
  await Promise.all([billing().sendWarnings(), billing().sendWarnings()]);
  expect(mailer.sent).toHaveLength(1);
});

test("a send whose outcome is unknown is retried with the same email and key, and no longer than Resend remembers it", async () => {
  await seedMember("owner");
  await billing().launch();
  clock.advance(27 * day);
  // Resend takes the email, and its answer is lost.
  const attempts: unknown[] = [];
  mailer.send = async (email) => {
    attempts.push(email);
    throw new Error("Timed out");
  };
  await expect(billing().sendWarnings()).rejects.toThrow("Billing warnings failed");
  clock.advance(halfHour);
  await expect(billing().sendWarnings()).rejects.toThrow("Billing warnings failed");
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(attempts[0]).toMatchObject({ idempotencyKey: expect.any(String) });

  clock.advance(day);
  await billing().sendWarnings();
  expect(attempts).toHaveLength(2);
});

test("an address the mailer refuses doesn't block the other owners", async () => {
  await seedMember("owner", "a-refused");
  await seedMember("owner", "b-fine");
  await billing().launch();
  clock.advance(28 * day);
  const send = mailer.send;
  mailer.send = async (email) => {
    if (email.to.startsWith("a-refused")) throw new Error("Refused");
    await send(email);
  };
  await expect(billing().sendWarnings()).rejects.toThrow("Billing warnings failed");
  clock.advance(halfHour);
  await expect(billing().sendWarnings()).rejects.toThrow("Billing warnings failed");
  expect(recipients()).toEqual(["b-fine@sorriso.example"]);
});

// The refused address is of one kind of warning and the other owner's of a
// later kind in the same run.
test("a refused address doesn't block the other kinds of warning", async () => {
  await refusedCharge();
  mailer.sent.length = 0;
  await seedMember("owner", "a-refused");
  await db.insert(organization).values({
    id: "other",
    name: "Outra",
    slug: "other",
    trialEndsAt: new Date(clock.now().getTime() + day),
  });
  await db.insert(member).values({ organizationId: "other", userId: "owner-user", role: "owner" });
  const send = mailer.send;
  mailer.send = async (email) => {
    if (email.to.startsWith("a-refused")) throw new Error("Refused");
    await send(email);
  };
  await expect(billing().sendWarnings()).rejects.toThrow("Billing warnings failed");
  expect(mailer.sent.map(({ subject }) => subject)).toEqual([
    "O período de teste de Outra está terminando",
  ]);
});

// Another Tenant of the same owner, whose Trial ends in a day.
const seedEndingTrial = async (id: string) => {
  await db.insert(organization).values({
    id,
    name: id,
    slug: id,
    trialEndsAt: new Date(clock.now().getTime() + day),
  });
  await db.insert(member).values({ organizationId: id, userId: "owner-user", role: "owner" });
};

test("an owner who subscribes while the run is sending gets no stale warning", async () => {
  await seedMember("owner");
  await seedEndingTrial("a-first");
  await seedEndingTrial("b-second");
  const second = (await resolveTenantScope(db, { userId: "owner-user" }))!;
  const send = mailer.send;
  mailer.send = async (email) => {
    await send(email);
    await billing().subscribe({ ...second, tenantId: "b-second" }, card);
  };
  await billing().sendWarnings();
  expect(mailer.sent.map(({ subject }) => subject)).toEqual([
    "O período de teste de a-first está terminando",
  ]);
});

test("a slow mailer ends the run in time for the rest of the sweep, and the next run sends what is left", async () => {
  await seedMember("owner");
  for (const id of ["a", "b", "c"]) await seedEndingTrial(id);
  const send = mailer.send;
  mailer.send = async (email) => {
    clock.advance(12_000);
    await send(email);
  };
  await billing().sendWarnings();
  expect(mailer.sent).toHaveLength(2);
  await billing().sendWarnings();
  expect(mailer.sent).toHaveLength(3);
});

test("a full batch of one kind that fails at its first email doesn't use up the other kinds' share", async () => {
  await refusedCharge();
  mailer.sent.length = 0;
  for (let i = 0; i < 50; i += 1) await seedMember("owner", `refused-${i}`);
  await seedEndingTrial("other");
  const send = mailer.send;
  mailer.send = async (email) => {
    if (email.to.startsWith("refused-")) throw new Error("Refused");
    await send(email);
  };
  await expect(billing().sendWarnings()).rejects.toThrow("Billing warnings failed");
  expect(recipients()).toEqual(["owner-user@sorriso.example"]);
});

test("a Suspended Tenant is still emailed when the sweep's emails didn't run for a day", async () => {
  await seedMember("owner");
  await billing().launch();
  clock.advance(30 * day);
  await billing().sweep();
  clock.advance(day);
  await billing().sendWarnings();
  expect(mailer.sent).toHaveLength(1);
});

test("a Tenant whose cancelled Subscription paid past the Trial end isn't told the Bot stops then", async () => {
  const owner = await seedMember("owner");
  await billing().launch();
  await billing().subscribe(owner, card);
  await billing().cancelSubscription(owner);
  clock.advance(28 * day);
  await db.update(subscription).set({ paidUntil: new Date("2027-01-15T12:00:00Z") });
  await billing().sendWarnings();
  expect(mailer.sent).toEqual([]);

  // Paid only to the Trial end, it is.
  await db.update(subscription).set({ paidUntil: new Date("2026-12-31T12:00:00Z") });
  await billing().sendWarnings();
  expect(mailer.sent).toHaveLength(1);
});

test("a late refusal on a Subscription the owner cancelled with a paid month left isn't emailed", async () => {
  const owner = await subscribedAtTrialEnd();
  gateway.runCharges();
  await billing().receiveNotification({ type: "subscription_preapproval", id: "preapproval-1" });
  clock.advance(day);
  await billing().cancelSubscription(owner);
  charge("late-refusal", "rejected");
  await billing().receiveNotification({ type: "payment", id: "late-refusal" });
  await billing().sendWarnings();
  expect(mailer.sent).toEqual([]);
});
