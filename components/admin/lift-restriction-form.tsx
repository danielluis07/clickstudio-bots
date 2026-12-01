"use client";

import { useActionState } from "react";
import { FormMessage } from "@/components/forms/form-message";
import { SubmitButton } from "@/components/forms/submit-button";
import { idleFormState, type FormState } from "@/server/actions/form-state";

type LiftRestrictionAction = (previous: FormState, formData: FormData) => Promise<FormState>;

export function LiftRestrictionForm({
  tenantId,
  tenantName,
  action,
}: {
  tenantId: string;
  tenantName: string;
  action: LiftRestrictionAction;
}) {
  const [state, formAction, pending] = useActionState(action, idleFormState);

  return (
    <form action={formAction} className="flex flex-col gap-2">
      <input type="hidden" name="tenantId" value={tenantId} />
      <div>
        <SubmitButton pending={pending}>
          Encerrar restrição<span className="sr-only"> de {tenantName}</span>
        </SubmitButton>
      </div>
      <FormMessage state={state} />
    </form>
  );
}
