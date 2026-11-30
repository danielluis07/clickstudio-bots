"use server";

import { refresh } from "next/cache";
import type { OwnerInvitationState } from "@/modules/tenancy/hooks";
import { requireAdmin } from "@/server/auth/guards";
import { tenantOnboarding } from "@/server/services";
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
