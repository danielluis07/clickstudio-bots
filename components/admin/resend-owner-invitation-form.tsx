"use client";

import type { FormEvent } from "react";
import { OwnerInvitationMessage } from "@/components/admin/owner-invitation-message";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { OwnerlessTenant } from "@/modules/tenancy";
import { useOwnerInvitationResend, type OwnerInvitationState } from "@/modules/tenancy/hooks";
import { useConfirm } from "@/providers/confirm-provider";
import { formText } from "@/server/actions/form-state";

type ResendOwnerInvitationAction = (
  previous: OwnerInvitationState,
  formData: FormData,
) => Promise<OwnerInvitationState>;

// Resending revokes the link already sent, so it asks for confirmation.
export function ResendOwnerInvitationForm({
  tenant: { id, name, invitation },
  action,
}: {
  tenant: OwnerlessTenant;
  action: ResendOwnerInvitationAction;
}) {
  const { confirm } = useConfirm();
  const { state, submit } = useOwnerInvitationResend(action);
  const inputId = `ownerEmail-${id}`;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const sending = `Um novo convite será enviado para ${formText(formData, "ownerEmail")}.`;
    confirm({
      title: `Reenviar o convite de ${name}?`,
      message: invitation ? `${sending} O link do convite anterior deixará de funcionar.` : sending,
      action: () => submit(formData),
    });
  }

  return (
    <form onSubmit={handleSubmit}>
      <input type="hidden" name="tenantId" value={id} />
      <Field>
        <FieldLabel htmlFor={inputId} className="sr-only">
          E-mail do responsável por {name}
        </FieldLabel>
        <div className="flex flex-wrap items-center gap-2">
          {/* Keyed by the invitation: after a resend, the correction is the new default. */}
          <Input
            key={invitation?.id}
            id={inputId}
            name="ownerEmail"
            type="email"
            autoComplete="off"
            required
            defaultValue={invitation?.email ?? ""}
            className="w-64"
          />
          {/* `requestSubmit` validates the email, as Enter in the field does. */}
          <Button type="button" onClick={(event) => event.currentTarget.form?.requestSubmit()}>
            Reenviar convite
          </Button>
        </div>
        <OwnerInvitationMessage
          state={state}
          openInvitationIds={invitation ? [invitation.id] : []}
        />
      </Field>
    </form>
  );
}
