import type { Clock } from "@/platform/clock";
import type { SubscriptionGateway } from "@/modules/billing/gateway";

// How long one sweep run may spend on Mercado Pago, in all its tasks. No call
// starts later than this, so with the last one's timeout (10 seconds) it stays
// well within the sweep's 60 seconds.
const sweepBudgetMs = 15_000;

// Until which share of the budget each task, in the order they run, starts
// another item, so a task with slow work every run doesn't keep the ones after
// it from theirs. An item already started may use all that is left.
const startShare = {
  "settle-subscription-attempts": 1 / 3,
  "enforce-billing": 2 / 3,
  "cancel-canceled-tenant-subscriptions": 1,
};

export type BudgetedTask = keyof typeof startShare;

// Thrown instead of calling Mercado Pago once the budget is spent. `first`
// when it interrupted its task's first item of the run.
export class OutOfTimeError extends Error {
  override name = "OutOfTimeError";
  constructor(readonly first: boolean) {
    super("The sweep's time for Mercado Pago is spent");
  }
}

// One sweep run's time for Mercado Pago (#297), counted from its first use.
export const createSweepBudget = (clock: Clock, limitMs = sweepBudgetMs) => {
  let startedAt: number | null = null;
  let onFirst = false;
  const leftOut: { task: BudgetedTask; reached: boolean }[] = [];

  const elapsedMs = () => {
    const now = clock.now().getTime();
    startedAt ??= now;
    return now - startedAt;
  };
  const check = () => {
    if (elapsedMs() >= limitMs) throw new OutOfTimeError(onFirst);
  };

  return {
    // The tasks that left work for the next run, and whether each reached any
    // of its own.
    leftOut: leftOut as readonly { task: BudgetedTask; reached: boolean }[],

    // The same gateway, whose calls throw `OutOfTimeError` once the budget is
    // spent. Only what the sweep calls.
    limit: (gateway: SubscriptionGateway): SubscriptionGateway => {
      const within = <T>(call: () => Promise<T>) => {
        check();
        return call();
      };
      return {
        ...gateway,
        fetchSubscription: async (id) => within(() => gateway.fetchSubscription(id)),
        findSubscription: async (id) => within(() => gateway.findSubscription(id)),
        searchSubscriptions: async (by) => within(() => gateway.searchSubscriptions(by, check)),
        updateSubscription: async (id, change) =>
          within(() => gateway.updateSubscription(id, change)),
        fetchPayment: async (id) => within(() => gateway.fetchPayment(id)),
        fetchLatestAuthorizedPayment: async (id) =>
          within(() => gateway.fetchLatestAuthorizedPayment(id, check)),
        fetchPaymentIds: async (id) => within(() => gateway.fetchPaymentIds(id, check)),
      };
    },

    // Does the task's items in order while there is time, and returns how many
    // it finished. `stamp` sends an item to the back of the queue before it is
    // started. One interrupted halfway returns to the front (`putBack`), unless
    // it was the first: it could keep the others out for ever. Any other
    // failure ends the run and is rethrown.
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
      for (const [done, item] of items.entries()) {
        if (elapsedMs() >= limitMs * startShare[task]) {
          leftOut.push({ task, reached: done > 0 });
          return done;
        }
        onFirst = done === 0;
        await stamp(item);
        try {
          await work(item);
        } catch (error) {
          if (!(error instanceof OutOfTimeError)) throw error;
          if (!error.first) await putBack(item);
          leftOut.push({ task, reached: true });
          return done;
        }
      }
      return items.length;
    },
  };
};

export type SweepBudget = ReturnType<typeof createSweepBudget>;

// For the cancel command, which has no time limit.
export const createUnlimitedBudget = (clock: Clock) =>
  createSweepBudget(clock, Number.POSITIVE_INFINITY);
