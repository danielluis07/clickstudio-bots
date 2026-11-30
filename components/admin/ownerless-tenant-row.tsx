import { InvitationBadge } from "@/components/admin/invitation-badge";
import { ResendOwnerInvitationForm } from "@/components/admin/resend-owner-invitation-form";
import { TableCell, TableRow } from "@/components/ui/table";
import type { OwnerlessTenant } from "@/modules/tenancy";
import { resendOwnerInvitationAction } from "@/server/actions/admin";

export function OwnerlessTenantRow({ tenant }: { tenant: OwnerlessTenant }) {
  return (
    <TableRow>
      <TableCell className="align-top">{tenant.name}</TableCell>
      <TableCell className="align-top">{tenant.invitation?.email ?? "—"}</TableCell>
      <TableCell className="align-top">
        <InvitationBadge invitation={tenant.invitation} />
      </TableCell>
      <TableCell className="align-top whitespace-normal">
        <ResendOwnerInvitationForm tenant={tenant} action={resendOwnerInvitationAction} />
      </TableCell>
    </TableRow>
  );
}
