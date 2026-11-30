// Tenants and their Members: creating a Tenant and inviting its owner,
// accepting invitations, the owner inviting and removing Members, and the
// TenantScope that every query on Tenant-owned data requires.
export { invitationLifetimeDays } from "@/modules/tenancy/invitations";
export { memberRoleLabel } from "@/modules/tenancy/labels";
export {
  createMemberManagement,
  memberAllowance,
  type NewMemberInvitation,
} from "@/modules/tenancy/members";
export {
  createTenantOnboarding,
  type InvitationAcceptance,
  type NewTenant,
  type OwnerInvitation,
  type OwnerlessTenant,
  type TenantOnboarding,
} from "@/modules/tenancy/onboarding";
export { passwordConfirmationError } from "@/modules/tenancy/password-confirmation";
export { createTenantRepository, findTenantOwnerEmail } from "@/modules/tenancy/repository";
export {
  forbidden,
  isOwner,
  resolveTenantScope,
  type MemberRole,
  type TenantScope,
} from "@/modules/tenancy/scope";
export { createTenantLifecycle } from "@/modules/tenancy/lifecycle";
export { tenantOperationLeaseMs, tenantRecoveryDays } from "@/modules/tenancy/lifecycle-policy";
export { pruneCanceledTenants } from "@/modules/tenancy/retention";
export { createTenantExport, type TenantExportFile } from "@/modules/tenancy/export";
export {
  recordAdminActivity,
  recordMemberActivity,
  type MemberActivityAction,
} from "@/modules/tenancy/activity";
export { createMemberTour, type MemberTour } from "@/modules/tenancy/tour";
