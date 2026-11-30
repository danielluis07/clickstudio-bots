import { AdminTrials } from "@/components/admin/admin-trials";
import { CreateTenantForm } from "@/components/admin/create-tenant-form";
import { OwnerlessTenants } from "@/components/admin/ownerless-tenants";
import { RestrictedChannels } from "@/components/admin/restricted-channels";
import { tenantOnboarding } from "@/server/services";

export async function AdminTenants({ actorId }: { actorId: string }) {
  const ownerless = await tenantOnboarding.listOwnerless(actorId);
  const tenants = ownerless.ok ? ownerless.tenants : [];

  return (
    <div className="flex flex-col gap-8">
      <h1 className="text-3xl font-semibold tracking-tight">Administração</h1>
      <section aria-labelledby="novo-negocio" className="flex flex-col gap-6">
        <div className="flex flex-col gap-2">
          <h2 id="novo-negocio" className="text-xl font-semibold">
            Novo negócio
          </h2>
          <p className="text-muted-foreground">
            Crie o negócio e convide a pessoa responsável. O acesso só começa quando o convite é
            aceito.
          </p>
        </div>
        <CreateTenantForm
          openInvitationIds={tenants.flatMap((tenant) => tenant.invitation?.id ?? [])}
        />
      </section>
      <OwnerlessTenants tenants={tenants} />
      <RestrictedChannels actorId={actorId} />
      <AdminTrials actorId={actorId} />
    </div>
  );
}
