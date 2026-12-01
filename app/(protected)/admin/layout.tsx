import { Suspense } from "react";
import { AdminShell } from "@/components/admin/admin-shell";
import { ShellSkeleton } from "@/components/app-shell/shell-skeleton";

export default function AdminLayout({ children }: LayoutProps<"/admin">) {
  return (
    <Suspense fallback={<ShellSkeleton label="Carregando administração" />}>
      <AdminShell>{children}</AdminShell>
    </Suspense>
  );
}
