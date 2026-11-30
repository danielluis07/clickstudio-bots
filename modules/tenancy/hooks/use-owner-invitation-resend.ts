"use client";

import { useState } from "react";

// "undelivered" is done, not refused: the invitation exists, but its email
// was not sent, so the administrator sends the link by hand.
export type OwnerInvitationState =
  | { status: "idle" }
  | { status: "error"; message: string }
  | { status: "success"; message: string }
  | {
      status: "undelivered";
      message: string;
      ownerEmail: string;
      invitationId: string;
      invitationUrl: string;
    };

type ResendOwnerInvitation = (
  previous: OwnerInvitationState,
  formData: FormData,
) => Promise<OwnerInvitationState>;

// A call that fails, or whose answer is lost, replaces the previous message:
// an earlier success or link must not pass for this attempt's.
export const useOwnerInvitationResend = (resend: ResendOwnerInvitation) => {
  const [state, setState] = useState<OwnerInvitationState>({ status: "idle" });

  const submit = async (formData: FormData) => {
    try {
      setState(await resend(state, formData));
    } catch (error) {
      setState({
        status: "error",
        message: "Não foi possível confirmar o reenvio. Atualize a página e tente novamente.",
      });
      // The confirmation logs it, or follows it when it is a redirect.
      throw error;
    }
  };

  return { state, submit };
};
