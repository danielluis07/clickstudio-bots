import type { ProviderPayment } from "@/modules/billing/gateway";

export const refundedStatus = "refunded";
export const disputedStatus = "in_mediation";
export const chargedBackStatus = "charged_back";
// Ours: Mercado Pago keeps `charged_back` on a chargeback decided in our
// favour, and only its detail (`reimbursed`) says so.
export const chargebackWonStatus = "charged_back_reimbursed";

// The status a payment's Charge is stored with.
export const chargeStatusOf = ({ status, statusDetail }: ProviderPayment) =>
  status === chargedBackStatus && statusDetail === "reimbursed" ? chargebackWonStatus : status;

// A Charge that was paid and not refunded, disputed or not.
export const paidStatuses = ["approved", disputedStatus, chargedBackStatus, chargebackWonStatus];
