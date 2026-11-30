import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Database } from "@/db/database";
import { member, organization, user } from "@/db/schema";
import { createBilling, type SubscriptionGateway } from "@/modules/billing";
import { resolveTenantScope, type TenantScope } from "@/modules/tenancy";
import { createQStashJobVerifier } from "@/platform/qstash";
import { alertStaleSweep, createSweepRoute, recordSweepRun } from "@/server/sweep";
import { createTestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { createTestDiagnostics } from "@/test/support/diagnostics";
import { qstashSigningKeys, signQStashRequest } from "@/test/support/qstash";
import {
  createTestSubscriptionGateway,
  type TestSubscriptionGateway,
} from "@/test/support/subscription-gateway";

const second = 1000;
const halfHour = 30 * 60 * second;
const day = 48 * halfHour;
const url = "https://bots.example.com/api/jobs/sweep";
const verifier = createQStashJobVerifier(qstashSigningKeys);

let db: Database;
let clock: ReturnType<typeof createTestClock>;
let gateway: TestSubscriptionGateway;
let diagnostics: ReturnType<typeof createTestDiagnostics>;
// How long each Mercado Pago call takes, and which calls the last sweep made.
let callMs: number;
let calls: { method: string; id: unknown }[];
let recovered: number;

// Mercado Pago, slow: each call moves the clock.
const slowGateway = () => {
  const slow = Object.entries(gateway)
    .filter(([, value]) => typeof value === "function")
    .map(([method, real]) => [
      method,
      (...args: unknown[]) => {
        calls.push({ method, id: args[0] });
        clock.advance(callMs);
        return (real as (...args: unknown[]) => unknown)(...args);
      },
    ]);
  return Object.fromEntries(slow) as SubscriptionGateway;
};

const billing = () =>
  createBilling({
    db,
    clock,
    enabled: true,
    subscriptions: { gateway: slowGateway(), appUrl: "https://bots.example.com" },
    diagnostics,
  });

// One signed sweep, with billing's tasks in their order and the Bot's recovery
// after them. Returns the failed tasks and how long it took.
const sweep = async () => {
  calls = [];
  const started = clock.now().getTime();
  const route = createSweepRoute({
    config: { verifier, url },
    diagnostics,
    tasks: () => {
      const run = billing();
      const budget = run.startSweepBudget();
      return [
        { name: "settle-subscription-attempts", run: () => run.settleAttempts(budget) },
        { name: "enforce-billing", run: () => run.sweep(budget) },
        {
          name: "cancel-canceled-tenant-subscriptions",
          run: () => run.cancelForCanceledTenants(budget),
        },
        { name: "check-billing-budget", run: () => run.checkSweepBudget(budget) },
        { name: "sweep-bot-turns", run: async () => void (recovered += 1) },
        { name: "record-sweep-run", run: () => recordSweepRun({ db, clock }) },
      ];
    },
  });
  const response = await route.POST(
    new Request(url, {
      method: "POST",
      body: "",
      headers: { "upstash-signature": signQStashRequest({ url, body: "" }) },
    }),
  );
  const { tasks } = (await response.json()) as { tasks: { name: string; ok: boolean }[] };
  return {
    failed: tasks.filter(({ ok }) => !ok).map(({ name }) => name),
    seconds: (clock.now().getTime() - started) / second,
  };
};

const seedOwner = async (id: string): Promise<TenantScope> => {
  await db.insert(organization).values({ id, name: id, slug: id });
  await db.insert(user).values({ id: `owner-${id}`, name: id, email: `${id}@clinica.example` });
  await db.insert(member).values({ organizationId: id, userId: `owner-${id}`, role: "owner" });
  return (await resolveTenantScope(db, { userId: `owner-${id}` }))!;
};
const card = ({ tenantId }: TenantScope) => ({
  cardToken: "card-token",
  payerEmail: `${tenantId}@clinica.example`,
});

// Tenants whose Subscription's charge is due today: each is re-read.
const seedDue = async (count: number) => {
  const tenants = Array.from({ length: count }, (_, n) => `due-${n}`);
  for (const id of tenants) {
    const owner = await seedOwner(id);
    await billing().launch();
    await billing().subscribe(owner, card(owner));
  }
  clock.advance(30 * day);
  return tenants;
};

// A Tenant that subscribed without Mercado Pago's answer arriving.
const seedOpenAttempt = async (id: string) => {
  const owner = await seedOwner(id);
  gateway.loseNextAnswer();
  await expect(billing().subscribe(owner, card(owner))).rejects.toThrow("timed out");
  clock.advance(120 * second);
  return owner;
};

const cancelTenant = (id: string) =>
  db.update(organization).set({ canceledAt: clock.now() }).where(eq(organization.id, id));

// The Subscriptions the last sweep read, in order.
const reRead = () =>
  calls.filter(({ method }) => method === "fetchSubscription").map(({ id }) => String(id));
const outOfTime = (entries: { kind: string; operation?: string }[]) =>
  entries
    .filter(({ kind }) => kind === "billing_sweep_out_of_time")
    .map(({ operation }) => operation);

beforeEach(async () => {
  db = await createTestDatabase();
  clock = createTestClock(new Date("2026-12-01T12:00:00Z"));
  gateway = createTestSubscriptionGateway(clock);
  diagnostics = createTestDiagnostics();
  callMs = 0;
  calls = [];
  recovered = 0;
});

afterEach(() => closeTestDatabase(db));

test("with slow calls, every task after billing runs, and the run is recorded", async () => {
  await seedDue(20);
  callMs = 1 * second;

  const { failed, seconds } = await sweep();

  expect(failed).toEqual([]);
  expect(seconds).toBeLessThanOrEqual(16);
  expect(recovered).toBe(1);
  expect(await alertStaleSweep({ db, clock, diagnostics })).toBeNull();
});

test("with every call almost timing out, billing ends within the budget and one call", async () => {
  await seedDue(3);
  await seedOpenAttempt("open");
  await cancelTenant("due-0");
  callMs = 9.9 * second;

  const { seconds } = await sweep();

  expect(seconds).toBeLessThanOrEqual(25);
  expect(recovered).toBe(1);
});

test("what was left out is re-read first by the next run", async () => {
  await seedDue(12);
  callMs = 1 * second;

  const read: string[] = [];
  for (let run = 0; run < 3; run += 1) {
    await sweep();
    read.push(...reRead());
    clock.advance(halfHour);
  }

  // Two calls each: the eighth is interrupted after its first, so the next run
  // begins with it. No other is read twice before all twelve are.
  expect(read[8]).toBe(read[7]);
  expect(new Set(read.slice(0, 13)).size).toBe(12);
});

test("one interrupted halfway is the first of the next run", async () => {
  await seedDue(4);
  const fetchSubscription = gateway.fetchSubscription;
  let reads = 0;
  // The second one's first call uses all the time there is.
  gateway.fetchSubscription = async (id) => {
    reads += 1;
    if (reads === 2) clock.advance(15 * second);
    return fetchSubscription(id);
  };

  await sweep();
  const [first, interrupted, ...others] = reRead();
  expect(others).toEqual([]);

  clock.advance(halfHour);
  await sweep();
  expect(reRead()).toHaveLength(4);
  expect(reRead()[0]).toBe(interrupted);
  expect(reRead()[3]).toBe(first);
});

test("a Subscription too slow for a whole run doesn't keep the others out", async () => {
  await seedDue(2);
  callMs = 20 * second;

  await sweep();
  const [slow] = reRead();
  clock.advance(halfHour);
  await sweep();

  expect(reRead()).toHaveLength(1);
  expect(reRead()).not.toContain(slow);
});

test("out of time, billing is enforced from what is stored", async () => {
  await seedDue(20);
  const unpaid = await seedOwner("unpaid");
  await db
    .update(organization)
    .set({ trialEndsAt: clock.now() })
    .where(eq(organization.id, "unpaid"));
  callMs = 1 * second;

  await sweep();

  expect(await billing().status(unpaid)).toMatchObject({ suspended: true });
});

test("a failed call still ends the re-reading, and is still reported", async () => {
  await seedDue(3);
  gateway.fetchSubscription = async () => {
    throw new Error("Mercado Pago is down");
  };

  const { failed } = await sweep();

  expect(failed).toEqual(["enforce-billing"]);
  expect(reRead()).toHaveLength(1);
  expect(diagnostics.alerts).toMatchObject([
    { kind: "sweep_task_failed", operation: "enforce-billing" },
  ]);
  expect(recovered).toBe(1);
});

test("running out of time once is logged, and reported from the second run in a row", async () => {
  await seedDue(20);
  callMs = 1 * second;

  await sweep();
  expect(outOfTime(diagnostics.logs)).toEqual(["enforce-billing"]);
  expect(outOfTime(diagnostics.alerts)).toEqual([]);

  // A run with time for everything: the next is the first in a row again.
  callMs = 0;
  clock.advance(halfHour);
  await sweep();
  callMs = 1 * second;
  clock.advance(halfHour);
  await sweep();
  expect(outOfTime(diagnostics.logs)).toHaveLength(2);
  expect(outOfTime(diagnostics.alerts)).toEqual([]);

  clock.advance(halfHour);
  await sweep();
  expect(outOfTime(diagnostics.alerts)).toEqual(["enforce-billing"]);
});

test("a task whose turn never came is reported at once", async () => {
  await seedDue(4);
  await cancelTenant("due-0");
  // The second Subscription re-read uses all that is left.
  callMs = 4 * second;

  await sweep();

  expect(outOfTime(diagnostics.alerts)).toContain("cancel-canceled-tenant-subscriptions");
});

test("a slow attempt that takes all the time every run doesn't keep the rest out", async () => {
  await seedDue(2);
  await seedOwner("canceled").then((owner) => billing().subscribe(owner, card(owner)));
  await cancelTenant("canceled");
  await seedOpenAttempt("open");
  // Nothing is found, so the attempt is looked for again by every run.
  gateway.hideFromSearch(true);
  const search = gateway.searchSubscriptions;
  gateway.searchSubscriptions = async (by) => {
    clock.advance(15 * second);
    return search(by);
  };
  // Two Subscriptions take the whole of a run too.
  callMs = 4 * second;

  const work: string[][] = [];
  for (let run = 0; run < 4; run += 1) {
    await sweep();
    work.push([...new Set(calls.map(({ method }) => method))]);
    clock.advance(halfHour);
  }

  expect(work[0]).toEqual(["searchSubscriptions"]);
  expect(work[1]).toContain("fetchLatestAuthorizedPayment");
  expect(work[1]).not.toContain("searchSubscriptions");
  expect(gateway.updates).toEqual([
    { id: gateway.updates[0]?.id, change: { status: "cancelled" } },
  ]);
  expect(work.flat().filter((method) => method === "searchSubscriptions").length).toBeGreaterThan(
    1,
  );
});

test("what only had the time another task left gets a whole run next", async () => {
  await seedOpenAttempt("open");
  gateway.hideFromSearch(true);
  const search = gateway.searchSubscriptions;
  gateway.searchSubscriptions = async (by) => {
    clock.advance(12 * second);
    return search(by);
  };
  const owner = await seedOwner("canceled");
  await billing().subscribe(owner, card(owner));
  await cancelTenant("canceled");
  // Reading it and cancelling it take longer than the search leaves.
  callMs = 4 * second;

  await sweep();
  expect(gateway.updates).toEqual([]);
  clock.advance(halfHour);
  await sweep();
  expect(gateway.updates).toHaveLength(1);
  // Then the attempt has its turn again.
  clock.advance(halfHour);
  await sweep();
  expect(calls.map(({ method }) => method)).toContain("searchSubscriptions");
});

test("the attempts left out are looked for first by the next run", async () => {
  for (const id of ["open-0", "open-1", "open-2", "open-3", "open-4", "open-5"])
    await seedOpenAttempt(id);
  gateway.hideFromSearch(true);
  callMs = 4 * second;
  const searched = () => gateway.searches.splice(0).map(({ payerEmail }) => payerEmail);

  await sweep();
  const first = searched();
  expect(first).toHaveLength(4);
  clock.advance(halfHour);
  await sweep();
  expect(first).not.toContain(searched()[0]);
});

test("an overdue attempt cut short by the budget is given up on only if it had all of it", async () => {
  await seedOpenAttempt("open-0");
  await seedOpenAttempt("open-1");
  clock.advance(4 * day);
  const limited = gateway.searchSubscriptions;
  // A search of many pages, whose every request takes 4 seconds.
  gateway.searchSubscriptions = async (by, beforeRequest) => {
    for (let page = 0; page < 5; page += 1) {
      beforeRequest?.();
      clock.advance(4 * second);
    }
    return limited(by);
  };
  const givenUp = () =>
    diagnostics.alerts.filter(({ kind }) => kind === "billing_attempt_unsettled").length;

  await sweep();
  expect(givenUp()).toBe(1);
  expect(outOfTime(diagnostics.logs)).toEqual(["settle-subscription-attempts"]);
  clock.advance(halfHour);
  await sweep();
  expect(givenUp()).toBe(2);
});

test("the cancel command has no time limit", async () => {
  const tenants = await seedDue(5);
  for (const id of tenants) await cancelTenant(id);
  callMs = 8 * second;

  expect(await billing().cancelForCanceledTenants()).toBe(5);
});
