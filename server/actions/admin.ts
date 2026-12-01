"use server";

import { refresh } from "next/cache";
import type { OwnerInvitationState } from "@/modules/tenancy/hooks";
import type { FormState } from "@/server/actions/form-state";
import { requireAdmin } from "@/server/auth/guards";
import { createLiftRestrictionAction } from "@/server/channel-administration";
import { channelRestrictions, tenantOnboarding } from "@/server/services";
import {
  createCreateTenantAction,
  createResendOwnerInvitationAction,
} from "@/server/tenant-administration";

export async function createTenantAction(
  previous: OwnerInvitationState,
  formData: FormData,
): Promise<OwnerInvitationState> {
  const state = await createCreateTenantAction({
    onboarding: tenantOnboarding,
    requireAdmin,
  })(previous, formData);
  if (state.status !== "error") refresh();
  return state;
}

// Called after the form's confirmation.
export async function resendOwnerInvitationAction(
  previous: OwnerInvitationState,
  formData: FormData,
): Promise<OwnerInvitationState> {
  const state = await createResendOwnerInvitationAction({
    onboarding: tenantOnboarding,
    requireAdmin,
  })(previous, formData);
  if (state.status !== "error") refresh();
  return state;
}

export async function liftRestrictionAction(
  previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const state = await createLiftRestrictionAction({
    restrictions: channelRestrictions,
    requireAdmin,
  })(previous, formData);
  if (state.status === "success") refresh();
  return state;
}
