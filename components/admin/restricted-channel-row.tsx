import { LiftRestrictionForm } from "@/components/admin/lift-restriction-form";
import { TableCell, TableRow } from "@/components/ui/table";
import type { RestrictedChannel } from "@/modules/channels";
import { formatDateTime } from "@/platform/format";
import { liftRestrictionAction } from "@/server/actions/admin";

export function RestrictedChannelRow({ channel }: { channel: RestrictedChannel }) {
  return (
    <TableRow>
      <TableCell>{channel.tenantName}</TableCell>
      <TableCell>{channel.displayPhoneNumber}</TableCell>
      <TableCell>{channel.restrictedAt ? formatDateTime(channel.restrictedAt) : "—"}</TableCell>
      <TableCell>
        <LiftRestrictionForm
          tenantId={channel.tenantId}
          tenantName={channel.tenantName}
          action={liftRestrictionAction}
        />
      </TableCell>
    </TableRow>
  );
}
