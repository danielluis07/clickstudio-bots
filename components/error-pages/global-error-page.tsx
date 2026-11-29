"use client";

import { ErrorCode } from "@/components/error-pages/error-code";
import { ErrorGuidance } from "@/components/error-pages/error-guidance";
import { MessagePage } from "@/components/error-pages/message-page";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { signedInHomePath } from "@/server/auth/redirects";

const reload = () => window.location.reload();

// The root layout failed, so the router may not work either: both ways out
// load the document again. Next also prerenders this as its 500 page, where
// `retry` would only refresh that page.
export function GlobalErrorPage({ error }: { error: unknown }) {
  return (
    <>
      <title>Algo deu errado | ClickStudio Bots</title>
      <MessagePage
        title="Algo deu errado"
        description={<ErrorGuidance />}
        detail={<ErrorCode error={error} />}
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
    </>
  );
}
