import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { signedInHomePath } from "@/server/auth/redirects";

// Without a session, the dashboard leads to the sign-in page (ADR 0004).
export function HomeLink() {
  return (
    <Link
      href={signedInHomePath}
      prefetch={false}
      className={cn(buttonVariants({ variant: "outline" }))}
    >
      Ir para o painel
    </Link>
  );
}
