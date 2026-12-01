import type { ChannelRestrictions } from "@/modules/channels";
import { formText, type FormState } from "@/server/actions/form-state";
import type { AdminGuard } from "@/server/auth/admin-guard";

const errorMessages = {
  forbidden: "Você não tem permissão para encerrar restrições.",
  not_restricted: "Este Canal não tem mais uma restrição sem data de término.",
} as const;

export const createLiftRestrictionAction =
  ({
    restrictions,
    requireAdmin,
  }: {
    restrictions: ChannelRestrictions;
    requireAdmin: AdminGuard;
  }) =>
  async (_previous: FormState, formData: FormData): Promise<FormState> => {
    const { user } = await requireAdmin();
    const result = await restrictions.lift(user.id, formText(formData, "tenantId"));
    if (!result.ok) return { status: "error", message: errorMessages[result.error] };
    return {
      status: "success",
      message: `A restrição do Canal de ${result.tenantName} foi encerrada.`,
    };
  };
