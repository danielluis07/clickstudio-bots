import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BillingGuidance } from "@/components/billing/billing-guidance";
import { SuspensionNotice } from "@/components/billing/suspension-notice";
import type { BillingCheckout } from "@/modules/billing";

const banners = [
  ["trial_ended", "o período de teste terminou", "Assine o plano", "assinar o plano"],
  ["charge_unpaid", "está com uma cobrança pendente", "Troque o cartão", "trocar o cartão"],
  ["awaiting_charge", "ainda não foi aprovada", "Aguarde a aprovação da cobrança", "fale com o"],
  ["subscription_cancelled", "a assinatura foi cancelada", "Assine de novo", "assinar de novo"],
  ["charge_reversed", "foi contestada ou estornada", "Assine de novo", "assinar de novo"],
] as const;

for (const [cause, why, link, ask] of banners) {
  test(`${cause}: the owner is told why and sent to the billing page`, () => {
    const banner = renderToStaticMarkup(<SuspensionNotice cause={cause} isOwner />);

    expect(banner).toContain('role="alert"');
    expect(banner).toContain("O Bot parou de responder: ");
    expect(banner).toContain(why);
    expect(banner).toContain(
      "As conversas, os dados e as respostas da equipe continuam funcionando",
    );
    expect(banner).toContain('href="/painel/assinatura"');
    expect(banner).toContain(`>${link}</a> `);
  });

  test(`${cause}: other Members are told why and asked to speak to the owner`, () => {
    const banner = renderToStaticMarkup(<SuspensionNotice cause={cause} isOwner={false} />);

    expect(banner).toContain(why);
    expect(banner).toContain("responsável pelo negócio");
    expect(banner).toContain(ask);
    expect(banner).not.toContain("/painel/assinatura");
  });
}

const checkout: BillingCheckout = {
  ok: true,
  planAmountCents: 9990,
  trialEndsAt: new Date("2026-12-31T12:00:00Z"),
  suspended: true,
  suspensionCause: null,
  available: true,
  canSubscribe: false,
  canChangeCard: true,
  canCancel: true,
  subscription: {
    active: true,
    status: "authorized",
    payerEmail: "pagamentos@sorriso.example",
    amountCents: 9990,
    nextChargeAt: null,
    graceEndsAt: null,
    paidUntil: null,
    botActiveUntil: null,
    card: null,
  },
};

const guidance = [
  ["trial_ended", "Ao assinar, o cartão é cobrado na hora"],
  ["charge_unpaid", "Troque o cartão abaixo"],
  ["awaiting_charge", "Assinatura feita."],
  ["subscription_cancelled", "Ao assinar de novo, o cartão é cobrado na hora"],
  ["charge_reversed", "está sendo cancelada no Mercado Pago"],
] as const;

for (const [suspensionCause, text] of guidance)
  test(`${suspensionCause}: the billing page says what to do`, () => {
    expect(
      renderToStaticMarkup(<BillingGuidance checkout={{ ...checkout, suspensionCause }} />),
    ).toContain(text);
  });
