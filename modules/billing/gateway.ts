// The payment provider behind Subscriptions (ADR 0012): Mercado Pago's
// `preapproval` in production (`platform/mercado-pago.ts`), a fake in tests.
// Amounts are in centavos.

// A Subscription as the provider holds it. `status` is the provider's own:
// `authorized` (active), `pending`, `paused` or `cancelled`.
export type ProviderSubscription = {
  id: string;
  status: string;
  // Null when the provider answers without one; the stored email is kept.
  payerEmail: string | null;
  amountCents: number;
  nextChargeAt: Date | null;
  // The latest successful charge, or null before the first.
  lastCharge: { at: Date; amountCents: number } | null;
  // When the provider last changed it, so an older read never overwrites a
  // newer one.
  modifiedAt: Date;
  createdAt: Date;
  // The card's brand as the provider names it (`visa`, `master`, …), when it
  // says. The provider never returns the card's last digits.
  cardBrand: string | null;
  // As given when it was created. Another application's Subscription on the
  // same account has its own, or none.
  externalReference: string | null;
};

export type ProviderPayment = {
  id: string;
  // The provider's own: `approved`, `rejected`, `refunded`, …
  status: string;
  // Why, in the provider's own words: `reimbursed` on a `charged_back` one is
  // a chargeback decided in our favour.
  statusDetail?: string | null;
  amountCents: number;
  // When the charge was attempted: a `rejected` one starts the Grace period
  // from here.
  createdAt: Date;
  approvedAt: Date | null;
  // The Subscription the payment charged, when the payment names it.
  subscriptionId: string | null;
  // The payment's external reference: its Subscription's, when the provider
  // copies it there.
  externalReference: string | null;
  // When the provider last changed it (a refund, say), so an older read
  // never overwrites a newer one.
  modifiedAt: Date;
};

export type NewProviderSubscription = {
  // From the Card Payment Brick: card data never reaches our servers.
  cardToken: string;
  payerEmail: string;
  amountCents: number;
  // The first charge; null charges now.
  startDate: Date | null;
  reason: string;
  // Names the Tenant and the attempt, to recognise a Subscription whose
  // answer never arrived.
  externalReference: string;
  // The attempt's own. The provider may ignore it.
  idempotencyKey: string;
  backUrl: string;
};

// A refusal's `cause` is for the log only.
type GatewayAnswer =
  | { ok: true; subscription: ProviderSubscription }
  | { ok: false; error: "rejected"; cause: unknown };

export type SubscriptionGateway = {
  // Monthly, in BRL. A refused card or request is `rejected`; an unreachable
  // provider throws, and so does any answer that doesn't say whether it was
  // created, or that refuses our credentials rather than the card.
  createSubscription(subscription: NewProviderSubscription): Promise<GatewayAnswer>;
  fetchSubscription(id: string): Promise<ProviderSubscription>;
  // The same, or null when the provider has no such Subscription or won't
  // show it to us (another application's).
  findSubscription(id: string): Promise<ProviderSubscription | null>;
  // The ids of the Subscriptions with exactly that reference, whatever their
  // status. `payerEmail` finds them sooner. One just created may not be found
  // yet.
  // Like the other two that may take several requests, it calls `beforeRequest`
  // before each, and stops if that throws.
  searchSubscriptions(
    by: { payerEmail: string; externalReference: string },
    beforeRequest?: () => void,
  ): Promise<string[]>;
  updateSubscription(id: string, change: { status: "cancelled" }): Promise<ProviderSubscription>;
  // Replaces the card that pays the Subscription; the amount and the charge
  // date stay. `resume` also reactivates a paused one. A refused card or
  // request is `rejected`; an unreachable provider, or one that refuses our
  // credentials, throws.
  changeCard(id: string, change: { cardToken: string; resume: boolean }): Promise<GatewayAnswer>;
  fetchPayment(id: string): Promise<ProviderPayment>;
  // The payments a chargeback disputes.
  fetchChargebackPaymentIds(id: string): Promise<string[]>;
  // One monthly charge of a Subscription, and the payment that settled it.
  fetchAuthorizedPayment(id: string): Promise<{ subscriptionId: string; paymentId: string | null }>;
  // A Subscription's most recent monthly charge and its latest payment, or
  // null before the first. The sweep reads it to recover a lost payment
  // notification.
  fetchLatestAuthorizedPayment(
    subscriptionId: string,
    beforeRequest?: () => void,
  ): Promise<{ subscriptionId: string; paymentId: string | null } | null>;
  // The payments of all of a Subscription's monthly charges, oldest first.
  fetchPaymentIds(subscriptionId: string, beforeRequest?: () => void): Promise<string[]>;
};
