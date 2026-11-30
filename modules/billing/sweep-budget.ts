import type { Clock } from "@/platform/clock";
import type { SubscriptionGateway } from "@/modules/billing/gateway";

// How long one sweep run may spend on Mercado Pago, in all its tasks. No call
// starts later than this, so with the last one's timeout (10 seconds) it stays
// well within the sweep's 60 seconds.
const sweepBudgetMs = 15_000;

// The tasks that share it, in the order they run (`server/services.ts`).
export const budgetedTasks = [
  "settle-subscription-attempts",
  "enforce-billing",
  "cancel-canceled-tenant-subscriptions",
] as const;
export type BudgetedTask = (typeof budgetedTasks)[number];

// What a task left for the next run. `reached` when it started any of its
// items, and `served` unless it got nothing done and didn't have the whole
// budget to do it.
type LeftOut = { task: BudgetedTask; reached: boolean; served: boolean };

// Thrown instead of calling Mercado Pago once the budget is spent.
// `hadWholeBudget` when the item it interrupts was the run's first: more time
// won't come.
export class OutOfTimeError extends Error {
  override name = "OutOfTimeError";
  constructor(readonly hadWholeBudget: boolean) {
    super("The sweep's time for Mercado Pago is spent");
  }
}

// One sweep run's time for Mercado Pago (#297), counted from its first item.
// `loadFirstTask` gives the task the last run left unserved: those before it
// start nothing in this run, so it has the whole budget.
export const createSweepBudget = (
  clock: Clock,
  {
    limitMs = sweepBudgetMs,
    loadFirstTask = async () => null,
  }: { limitMs?: number; loadFirstTask?: () => Promise<BudgetedTask | null> } = {},
) => {
  let startedAt: number | null = null;
  let itemsStarted = 0;
  const leftOut: LeftOut[] = [];
  let firstTask: Promise<BudgetedTask | null> | undefined;

  const isSpent = () => {
    const now = clock.now().getTime();
    startedAt ??= now;
    return now - startedAt >= limitMs;
  };
  const check = () => {
    if (isSpent()) throw new OutOfTimeError(itemsStarted === 1);
  };
  const yieldsItsTurn = async (task: BudgetedTask) => {
    const first = await (firstTask ??= loadFirstTask());
    return first !== null && budgetedTasks.indexOf(task) < budgetedTasks.indexOf(first);
  };

  return {
    // The tasks that ran out of time.
    leftOut: leftOut as readonly LeftOut[],

    // The same gateway, whose calls throw `OutOfTimeError` once the budget is
    // spent. Only those the sweep makes.
    limit: (gateway: SubscriptionGateway): SubscriptionGateway => {
      const within = async <T>(call: () => Promise<T>) => {
        check();
        return call();
      };
      return {
        ...gateway,
        fetchSubscription: (id) => within(() => gateway.fetchSubscription(id)),
        findSubscription: (id) => within(() => gateway.findSubscription(id)),
        searchSubscriptions: (by) => within(() => gateway.searchSubscriptions(by, check)),
        updateSubscription: (id, change) => within(() => gateway.updateSubscription(id, change)),
        fetchPayment: (id) => within(() => gateway.fetchPayment(id)),
        fetchLatestAuthorizedPayment: (id) =>
          within(() => gateway.fetchLatestAuthorizedPayment(id, check)),
        fetchPaymentIds: (id) => within(() => gateway.fetchPaymentIds(id, check)),
      };
    },

    // Does the task's items in order while there is time, and returns how many
    // it finished. `stamp` sends an item to the back of the queue before it is
    // started. One interrupted halfway returns to the front (`putBack`), unless
    // it had the whole budget: it would keep the others out for ever. Any
    // other failure ends the task and is rethrown.
    async each<T>(
      task: BudgetedTask,
      items: readonly T[],
      {
        stamp,
        work,
        putBack,
      }: {
        stamp: (item: T) => Promise<unknown>;
        work: (item: T) => Promise<unknown>;
        putBack: (item: T) => Promise<unknown>;
      },
    ) {
      if (!items.length || (await yieldsItsTurn(task))) return 0;
      for (const [done, item] of items.entries()) {
        if (isSpent()) {
          leftOut.push({ task, reached: done > 0, served: done > 0 });
          return done;
        }
        itemsStarted += 1;
        await stamp(item);
        try {
          await work(item);
        } catch (error) {
          const outOfTime = error instanceof OutOfTimeError;
          const served = done > 0 || !outOfTime || error.hadWholeBudget;
          // A call that failed may have used all that was left too.
          if (outOfTime || isSpent()) leftOut.push({ task, reached: true, served });
          if (!outOfTime) throw error;
          if (!error.hadWholeBudget) await putBack(item);
          return done;
        }
      }
      return items.length;
    },
  };
};

export type SweepBudget = ReturnType<typeof createSweepBudget>;

// For whatever runs outside the sweep, such as the cancel command.
export const createUnlimitedBudget = (clock: Clock) =>
  createSweepBudget(clock, { limitMs: Number.POSITIVE_INFINITY });
