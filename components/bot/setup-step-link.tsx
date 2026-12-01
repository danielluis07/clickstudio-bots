import Link from "next/link";

const steps = {
  profile: { href: "/painel/bot/perfil", label: "Preencher" },
  knowledge: { href: "/painel/base-de-conhecimento", label: "Adicionar" },
  tested: { href: "/painel/bot/testar", label: "Testar" },
} as const;

// Where the owner completes one of the Bot's activation checks.
export function SetupStepLink({ step }: { step: keyof typeof steps }) {
  const { href, label } = steps[step];
  return (
    <Link
      href={href}
      className="text-sm font-medium text-primary underline-offset-4 hover:underline"
    >
      {label}
    </Link>
  );
}
