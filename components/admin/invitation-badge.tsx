import { Badge } from "@/components/ui/badge";
import type { OwnerlessTenant } from "@/modules/tenancy";

export function InvitationBadge({ invitation }: { invitation: OwnerlessTenant["invitation"] }) {
  if (!invitation) return <Badge variant="outline">Sem convite</Badge>;
  if (invitation.expired) return <Badge variant="destructive">Expirado</Badge>;
  return <Badge variant="secondary">Pendente</Badge>;
}
