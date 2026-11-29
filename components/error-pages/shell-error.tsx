"use client";

import { DashboardPage } from "@/components/dashboard/dashboard-page";
import { ErrorCode } from "@/components/error-pages/error-code";
import { ErrorGuidance } from "@/components/error-pages/error-guidance";
import { HomeLink } from "@/components/error-pages/home-link";
import { RetryButton } from "@/components/error-pages/retry-button";

type ShellErrorProps = { error: unknown; retry: () => void };

// A failed page inside the dashboard or admin shell, which stays in place.
export function ShellError({ error, retry }: ShellErrorProps) {
  return (
    <DashboardPage title="Algo deu errado" description={<ErrorGuidance />} width="form">
      <title>Algo deu errado | ClickStudio Bots</title>
      <ErrorCode error={error} />
      <div className="flex flex-wrap gap-2">
        <RetryButton retry={retry} />
        <HomeLink />
      </div>
    </DashboardPage>
  );
}
