import { TriangleAlertIcon } from "lucide-react";
import { FormMessage } from "@/components/forms/form-message";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { OwnerInvitationState } from "@/modules/tenancy/hooks";

// An invitation whose email failed is done: a warning with the link to send
// by hand, never an error that invites submitting the form again. The link
// goes away once its invitation is no longer open: resent or accepted.
export function OwnerInvitationMessage({
  state,
  openInvitationIds,
}: {
  state: OwnerInvitationState;
  openInvitationIds: string[];
}) {
  if (state.status !== "undelivered") return <FormMessage state={state} />;
  if (!openInvitationIds.includes(state.invitationId)) return null;

  return (
    <Alert>
      <TriangleAlertIcon />
      <AlertTitle>{state.message}</AlertTitle>
      <AlertDescription>
        O e-mail com o convite não foi enviado. Envie este link para {state.ownerEmail}:{" "}
        <span className="break-all text-foreground select-all">{state.invitationUrl}</span>
      </AlertDescription>
    </Alert>
  );
}
