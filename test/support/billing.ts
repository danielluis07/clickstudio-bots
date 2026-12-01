import { createBilling, planAmountCents, type SubscriptionGateway } from "@/modules/billing";
import type { Clock } from "@/platform/clock";
import type { TestSubscriptionGateway } from "@/test/support/subscription-gateway";

export const testAppUrl = "https://bots.example.com";

export const testCard = { cardToken: "card-token", payerEmail: "pagamentos@sorriso.example" };

// Billing, switched on, with Mercado Pago behind `gateway`.
export const createTestBilling = ({
  gateway,
  enabled = true,
  ...dependencies
}: { gateway: SubscriptionGateway; enabled?: boolean } & Omit<
  Parameters<typeof createBilling>[0],
  "enabled" | "subscriptions"
>) =>
  createBilling({
    ...dependencies,
    enabled,
    subscriptions: { gateway, appUrl: testAppUrl },
  });

// A charge of the Subscription in Mercado Pago's records, made now unless `at`
// says when. Nothing is notified.
export const recordTestCharge = (
  { gateway, clock }: { gateway: TestSubscriptionGateway; clock: Clock },
  id: string,
  status: string,
  {
    amountCents = planAmountCents,
    subscriptionId = "preapproval-1",
    at = clock.now(),
  }: { amountCents?: number; subscriptionId?: string; at?: Date } = {},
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
};
