import Link from "next/link";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { SuspensionCause } from "@/modules/billing";

// What each cause says. The owner reads `link`, to the billing page, and then
// `owner`; other Members read `members`.
const texts: Record<
  SuspensionCause,
  { title: string; link: string; owner: string; members: string }
> = {
  trial_ended: {
    title: "o período de teste terminou",
    link: "Assine o plano",
    owner: "para o Bot voltar a responder na hora.",
    members: "Peça ao responsável pelo negócio para assinar o plano e o Bot voltar a responder.",
  },
  charge_unpaid: {
    title: "a assinatura está com uma cobrança pendente",
    link: "Troque o cartão",
    owner:
      "para o Bot voltar a responder assim que o Mercado Pago aprovar a cobrança no novo cartão.",
    members: "Peça ao responsável pelo negócio para trocar o cartão e o Bot voltar a responder.",
  },
  awaiting_charge: {
    title: "a cobrança da assinatura ainda não foi aprovada",
    link: "Aguarde a aprovação da cobrança",
    owner: "pelo Mercado Pago para o Bot voltar a responder.",
    members:
      "O Bot volta a responder assim que o Mercado Pago aprovar a cobrança. Se demorar, fale com o responsável pelo negócio.",
  },
  subscription_cancelled: {
    title: "a assinatura foi cancelada",
    link: "Assine de novo",
    owner: "para o Bot voltar a responder assim que o Mercado Pago aprovar a cobrança.",
    members: "Peça ao responsável pelo negócio para assinar de novo e o Bot voltar a responder.",
  },
  charge_reversed: {
    title: "uma cobrança da assinatura foi contestada ou estornada",
    link: "Assine de novo",
    owner: "para o Bot voltar a responder assim que o Mercado Pago aprovar a cobrança.",
    members: "Peça ao responsável pelo negócio para assinar de novo e o Bot voltar a responder.",
  },
};

// The banner every Member of a Suspended Tenant sees, saying why. Only the
// owner, who alone can subscribe and change the card, is sent to the billing
// page. The call to action is a plain link, which the Alert styles: `Button`
// would load react-dom, and an earlier load of react-dom breaks the
// browser-event component tests that run later in the same `bun test` process.
export function SuspensionNotice({ cause, isOwner }: { cause: SuspensionCause; isOwner: boolean }) {
  const { title, link, owner, members } = texts[cause];
  return (
    <Alert variant="destructive">
      <AlertTitle>{`O Bot parou de responder: ${title}`}</AlertTitle>
      <AlertDescription>
        As conversas, os dados e as respostas da equipe continuam funcionando.{" "}
        {isOwner ? (
          <>
            <Link href="/painel/assinatura">{link}</Link> {owner}
          </>
        ) : (
          members
        )}
      </AlertDescription>
    </Alert>
  );
}
