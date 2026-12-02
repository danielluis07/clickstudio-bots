import { SuspensionGuidance } from "@/components/billing/suspension-guidance";
import type { BillingCheckout } from "@/modules/billing";
import { formatDate } from "@/platform/format";

// What subscribing does now, or what the owner is waiting for.
export function BillingGuidance({ checkout }: { checkout: BillingCheckout }) {
  const { subscription, suspensionCause, trialEndsAt } = checkout;
  if (suspensionCause) return <SuspensionGuidance checkout={checkout} cause={suspensionCause} />;

  let text: string;
  const canChangeCardHere = checkout.canChangeCard && checkout.available;
  const cancelled = subscription?.status === "cancelled";
  const botActiveUntil = subscription?.botActiveUntil;
  if (cancelled && subscription.paidUntil && botActiveUntil) {
    text = `Assinatura cancelada. O Bot continua respondendo até ${formatDate(botActiveUntil)}. Para continuar depois disso, assine de novo abaixo: a primeira cobrança só acontece nesse dia.`;
  } else if (cancelled && botActiveUntil) {
    text = `Assinatura cancelada com uma cobrança pendente. O Bot para de responder em ${formatDate(botActiveUntil)}. Ao assinar de novo, o cartão é cobrado na hora.`;
  } else if (subscription?.graceEndsAt && canChangeCardHere) {
    text = `A última cobrança foi recusada. Troque o cartão abaixo para o Mercado Pago cobrar no novo cartão; sem isso, o Bot para de responder em ${formatDate(subscription.graceEndsAt)}.`;
  } else if (subscription?.active) {
    text =
      "Sua assinatura está ativa. O Mercado Pago cobra o cartão todo mês e envia o recibo por e-mail.";
  } else if (subscription?.status === "paused" && canChangeCardHere) {
    text = "O Mercado Pago pausou esta assinatura. Troque o cartão abaixo para reativá-la.";
  } else if (!checkout.canSubscribe) {
    text =
      "O Mercado Pago ainda não confirmou esta assinatura. Esta página mostra a situação assim que ele avisar.";
  } else if (trialEndsAt) {
    text = `Assine agora e continue usando sem interrupção: a primeira cobrança só acontece depois de ${formatDate(trialEndsAt)}, quando o teste termina.`;
  } else {
    text = "A cobrança está desligada neste ambiente. Uma assinatura feita aqui é cobrada na hora.";
  }

  return <p className="text-sm text-muted-foreground">{text}</p>;
}
