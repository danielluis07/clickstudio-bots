import type { BillingCheckout, SuspensionCause } from "@/modules/billing";

// What the owner of a Suspended Tenant does about it on the billing page, or
// what they are waiting for.
export function SuspensionGuidance({
  checkout,
  cause,
}: {
  checkout: BillingCheckout;
  cause: SuspensionCause;
}) {
  const { available, canChangeCard, canSubscribe, subscription } = checkout;
  const text = {
    trial_ended:
      "O período de teste terminou e o Bot parou de responder. Ao assinar, o cartão é cobrado na hora e o Bot volta assim que o Mercado Pago aprovar a cobrança.",
    charge_unpaid:
      canChangeCard && available
        ? "A assinatura está com uma cobrança pendente e o Bot parou de responder. Troque o cartão abaixo: o Bot volta assim que o Mercado Pago aprovar a cobrança no novo cartão."
        : "A assinatura está com uma cobrança pendente e o Bot parou de responder.",
    awaiting_charge: subscription?.active
      ? "Assinatura feita. O Bot volta a responder assim que o Mercado Pago aprovar a cobrança, o que costuma levar alguns minutos."
      : "O Mercado Pago ainda não confirmou esta assinatura. Esta página mostra a situação assim que ele avisar.",
    subscription_cancelled:
      "A assinatura foi cancelada e o Bot parou de responder. Ao assinar de novo, o cartão é cobrado na hora e o Bot volta assim que o Mercado Pago aprovar a cobrança.",
    charge_reversed: canSubscribe
      ? "Uma cobrança da assinatura foi contestada ou estornada. A assinatura foi encerrada e o Bot parou de responder. Ao assinar de novo, o cartão é cobrado na hora e o Bot volta assim que o Mercado Pago aprovar a cobrança."
      : "Uma cobrança da assinatura foi contestada ou estornada e o Bot parou de responder. A assinatura está sendo cancelada no Mercado Pago. Depois disso, você poderá assinar de novo nesta página.",
  }[cause];

  return <p className="text-sm text-muted-foreground">{text}</p>;
}
