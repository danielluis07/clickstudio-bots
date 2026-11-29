import { DashboardPage } from "@/components/dashboard/dashboard-page";
import { HomeLink } from "@/components/error-pages/home-link";
import { NotFoundGuidance } from "@/components/error-pages/not-found-guidance";

// Inside the shell, so a signed-in person without a Tenant, for whom every
// dashboard page is not found, can still sign out.
export default function DashboardNotFound() {
  return (
    <DashboardPage title="Página não encontrada" description={<NotFoundGuidance />} width="form">
      <div>
        <HomeLink />
      </div>
    </DashboardPage>
  );
}
