import { OwnerlessTenantRow } from "@/components/admin/ownerless-tenant-row";
import {
  Table,
  TableBody,
  TableCaption,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { invitationLifetimeDays, type OwnerlessTenant } from "@/modules/tenancy";

// Nothing when every Tenant has its owner.
export function OwnerlessTenants({ tenants }: { tenants: OwnerlessTenant[] }) {
  if (tenants.length === 0) return null;

  return (
    <section aria-labelledby="sem-responsavel" className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h2 id="sem-responsavel" className="text-xl font-semibold">
          Negócios sem responsável
        </h2>
        <p className="text-muted-foreground">
          O convite destes negócios ainda não foi aceito. Ao reenviar, o link anterior deixa de
          funcionar e o novo convite vale por {invitationLifetimeDays} dias. Corrija o e-mail antes,
          se preciso.
        </p>
      </div>
      <Table>
        <TableCaption>Negócios que aguardam o aceite do responsável.</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead>Negócio</TableHead>
            <TableHead>E-mail convidado</TableHead>
            <TableHead>Convite</TableHead>
            <TableHead>Reenviar para</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {tenants.map((tenant) => (
            <OwnerlessTenantRow key={tenant.id} tenant={tenant} />
          ))}
        </TableBody>
      </Table>
    </section>
  );
}
