import type { billingWarningKinds } from "@/db/schema";
import { formatDateTime } from "@/platform/format";
import { escapeHtml, type Email } from "@/platform/mailer";

export type BillingWarningKind = (typeof billingWarningKinds)[number];

type Warning = { tenantName: string; eventAt: Date };

// The texts don't depend on when they are sent, so a retry normally repeats
// the same email under the same idempotency key. If the Tenant's name or the
// owner's address changed in between, Resend refuses the key's reuse.
const copy: Record<
  BillingWarningKind,
  (warning: Warning) => { subject: string; paragraphs: string[]; link: string }
> = {
  trial_ending: ({ tenantName, eventAt }) => ({
    subject: `O período de teste de ${tenantName} está terminando`,
    paragraphs: [
      `O período de teste de ${tenantName} no ClickStudio Bots termina em ${formatDateTime(eventAt)}.`,
      "Depois disso, o Bot para de responder até o plano ser assinado. Assinando antes, a primeira cobrança só acontece depois que o teste termina.",
    ],
    link: "Assine o plano",
  }),
  charge_failed: ({ tenantName, eventAt }) => ({
    subject: `A cobrança de ${tenantName} foi recusada`,
    paragraphs: [
      `A cobrança da assinatura de ${tenantName} no ClickStudio Bots foi recusada.`,
      `O Bot continua respondendo até ${formatDateTime(eventAt)}. Se nenhuma cobrança for aprovada até lá, ele para de responder.`,
    ],
    link: "Confira a assinatura",
  }),
  suspended: ({ tenantName }) => ({
    subject: `O Bot de ${tenantName} parou de responder`,
    paragraphs: [
      `O Bot de ${tenantName} parou de responder porque o negócio está sem uma assinatura em dia no ClickStudio Bots.`,
      "As conversas, os dados e as respostas da equipe continuam funcionando. O Bot volta a responder assim que o Mercado Pago aprovar a cobrança.",
    ],
    link: "Confira a assinatura",
  }),
};

export const billingWarningEmail = ({
  kind,
  billingUrl,
  ...warning
}: Warning & { kind: BillingWarningKind; billingUrl: string }): Omit<Email, "to"> => {
  const { subject, paragraphs, link } = copy[kind](warning);
  const url = escapeHtml(billingUrl);
  return {
    subject,
    text: ["Olá!", ...paragraphs, `${link}: ${billingUrl}`, "Equipe ClickStudio Bots"].join("\n\n"),
    html: [
      "<p>Olá!</p>",
      ...paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`),
      `<p><a href="${url}">${link}</a></p>`,
      `<p>Ou copie este endereço no navegador: ${url}</p>`,
      "<p>Equipe ClickStudio Bots</p>",
    ].join("\n"),
  };
};
