"use client";

import { ErrorMessagePage } from "@/components/error-pages/error-message-page";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { signedInHomePath } from "@/server/auth/redirects";

const reload = () => window.location.reload();

// The root layout failed, so the router may not work either: both ways out
// load the document again.
export function GlobalErrorPage({ error }: { error: unknown }) {
  return (
    <ErrorMessagePage
      error={error}
      actions={
        <>
          <Button type="button" onClick={reload}>
            Tentar de novo
          </Button>
          <a href={signedInHomePath} className={cn(buttonVariants({ variant: "outline" }))}>
            Ir para o painel
          </a>
        </>
      }
    />
  );
}
