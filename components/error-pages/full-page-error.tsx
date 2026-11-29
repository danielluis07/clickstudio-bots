"use client";

import { ErrorCode } from "@/components/error-pages/error-code";
import { ErrorGuidance } from "@/components/error-pages/error-guidance";
import { HomeLink } from "@/components/error-pages/home-link";
import { MessagePage } from "@/components/error-pages/message-page";
import { RetryButton } from "@/components/error-pages/retry-button";

type FullPageErrorProps = { error: unknown; retry: () => void };

export function FullPageError({ error, retry }: FullPageErrorProps) {
  return (
    <>
      <title>Algo deu errado | ClickStudio Bots</title>
      <MessagePage
        title="Algo deu errado"
        description={<ErrorGuidance />}
        detail={<ErrorCode error={error} />}
        actions={
          <>
            <RetryButton retry={retry} />
            <HomeLink />
          </>
        }
      />
    </>
  );
}
