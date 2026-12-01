import type { TenantOnboarding } from "@/modules/tenancy";

// A Tenant the administrator created, whose owner accepted the invitation.
export const onboardTenant = async (
  onboarding: TenantOnboarding,
  adminId: string,
  { tenantName, ownerEmail }: { tenantName: string; ownerEmail: string },
) => {
  const created = await onboarding.createTenant(adminId, { tenantName, ownerEmail });
  if (!created.ok) throw new Error("setup failed");
  const accepted = await onboarding.acceptInvitation({
    invitationId: created.invitationId,
    acceptedTerms: true,
    name: `Dono ${tenantName}`,
    password: "senha-segura-123",
  });
  if (!accepted.ok) throw new Error("setup failed");
  return { tenantId: created.tenantId, ownerId: accepted.userId };
};
