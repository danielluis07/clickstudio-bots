import type { ReactNode } from "react";
import { ErrorCode } from "@/components/error-pages/error-code";
import { ErrorGuidance } from "@/components/error-pages/error-guidance";
import { MessagePage } from "@/components/error-pages/message-page";

// A failed page outside any shell; the caller decides how to leave it.
export function ErrorMessagePage({ error, actions }: { error: unknown; actions: ReactNode }) {
  return (
    <>
      <title>Algo deu errado | ClickStudio Bots</title>
      <MessagePage
        title="Algo deu errado"
        description={<ErrorGuidance />}
        detail={<ErrorCode error={error} />}
        actions={actions}
      />
    </>
  );
}
