import { Suspense } from "react";
import { DashboardShell } from "@/components/dashboard/dashboard-shell";
import { ShellSkeleton } from "@/components/app-shell/shell-skeleton";
import { TRPCReactProvider } from "@/trpc/client";

export default function DashboardLayout({ children }: LayoutProps<"/painel">) {
  return (
    <TRPCReactProvider>
      <Suspense fallback={<ShellSkeleton label="Carregando painel" />}>
        <DashboardShell>{children}</DashboardShell>
      </Suspense>
    </TRPCReactProvider>
  );
}
