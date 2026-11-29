"use client";

import { ErrorMessagePage } from "@/components/error-pages/error-message-page";
import { HomeLink } from "@/components/error-pages/home-link";
import { RetryButton } from "@/components/error-pages/retry-button";

type FullPageErrorProps = { error: unknown; retry: () => void };

export function FullPageError({ error, retry }: FullPageErrorProps) {
  return (
    <ErrorMessagePage
      error={error}
      actions={
        <>
          <RetryButton retry={retry} />
          <HomeLink />
        </>
      }
    />
  );
}
