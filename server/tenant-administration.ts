import type { TenantOnboarding } from "@/modules/tenancy";
import type { OwnerInvitationState } from "@/modules/tenancy/hooks";
import { formText } from "@/server/actions/form-state";
import type { AdminGuard } from "@/server/auth/admin-guard";

type Dependencies = { onboarding: TenantOnboarding; requireAdmin: AdminGuard };

const createErrorMessages = {
  forbidden: "Você não tem permissão para criar negócios.",
  invalid: "Informe o nome do negócio e um e-mail válido para o responsável.",
} as const;

const resendErrorMessages = {
  forbidden: "Você não tem permissão para reenviar convites.",
  invalid: "Informe um e-mail válido para o responsável.",
  not_found: "Negócio não encontrado.",
  canceled: "Este negócio foi cancelado. Reative-o antes de reenviar o convite.",
  has_owner: "Este negócio já tem um responsável.",
} as const;

// The onboarding module re-checks that the actor is a platform administrator.

export const createCreateTenantAction =
  ({ onboarding, requireAdmin }: Dependencies) =>
  async (_previous: OwnerInvitationState, formData: FormData): Promise<OwnerInvitationState> => {
    const { user } = await requireAdmin();
    const result = await onboarding.createTenant(user.id, {
      tenantName: formText(formData, "tenantName"),
      ownerEmail: formText(formData, "ownerEmail"),
    });
    if (!result.ok) return { status: "error", message: createErrorMessages[result.error] };
    const { ownerEmail, invitationId, invitationUrl, emailSent } = result;
    if (!emailSent)
      return {
        status: "undelivered",
        message: "Negócio criado.",
        ownerEmail,
        invitationId,
        invitationUrl,
      };
    return {
      status: "success",
      message: `Negócio criado. O convite foi enviado para ${ownerEmail}.`,
    };
  };

export const createResendOwnerInvitationAction =
  ({ onboarding, requireAdmin }: Dependencies) =>
  async (_previous: OwnerInvitationState, formData: FormData): Promise<OwnerInvitationState> => {
    const { user } = await requireAdmin();
    const result = await onboarding.resendOwnerInvitation(user.id, {
      tenantId: formText(formData, "tenantId"),
      ownerEmail: formText(formData, "ownerEmail"),
    });
    if (!result.ok) return { status: "error", message: resendErrorMessages[result.error] };
    const { ownerEmail, invitationId, invitationUrl, emailSent } = result;
    if (!emailSent)
      return {
        status: "undelivered",
        message: "Novo convite criado. Só este link funciona agora.",
        ownerEmail,
        invitationId,
        invitationUrl,
      };
    return { status: "success", message: `Convite reenviado para ${ownerEmail}.` };
  };
