import { afterAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { renderToStaticMarkup } from "react-dom/server";
import { OwnerInvitationMessage } from "@/components/admin/owner-invitation-message";
import type { OwnerlessTenant } from "@/modules/tenancy";

// Base UI decides at import whether layout effects run. Imported without a
// DOM, it would turn them off for every later test file in the process.
GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());

const { ResendOwnerInvitationForm } =
  await import("@/components/admin/resend-owner-invitation-form");

const invitationUrl = "https://bots.example.com/convite/01a229f2";

const undelivered = {
  status: "undelivered",
  message: "Negócio criado.",
  ownerEmail: "dona@sorriso.example",
  invitationId: "01a229f2",
  invitationUrl,
} as const;

test("nothing shows before the form is sent", () => {
  expect(
    renderToStaticMarkup(
      <OwnerInvitationMessage state={{ status: "idle" }} openInvitationIds={[]} />,
    ),
  ).toBe("");
});

test("an invitation whose email failed shows as done, with a warning and its link", () => {
  const message = renderToStaticMarkup(
    <OwnerInvitationMessage state={undelivered} openInvitationIds={["01a229f2"]} />,
  );

  expect(message).toContain("Negócio criado.");
  expect(message).toContain("O e-mail com o convite não foi enviado.");
  expect(message).toContain("dona@sorriso.example");
  expect(message).toContain(invitationUrl);
  expect(message).not.toContain("text-destructive");
});

test("a link that was since replaced or accepted is no longer shown", () => {
  expect(
    renderToStaticMarkup(
      <OwnerInvitationMessage state={undelivered} openInvitationIds={["another"]} />,
    ),
  ).toBe("");
});

test("a refusal shows as an error", () => {
  const message = renderToStaticMarkup(
    <OwnerInvitationMessage
      state={{ status: "error", message: "Este negócio já tem um responsável." }}
      openInvitationIds={[]}
    />,
  );

  expect(message).toContain('role="alert"');
  expect(message).toContain("Este negócio já tem um responsável.");
});

const resendForm = (invitation: OwnerlessTenant["invitation"]) =>
  renderToStaticMarkup(
    <ResendOwnerInvitationForm
      tenant={{ id: "tenant-1", name: "Clínica Sorriso", invitation }}
      action={async (state) => state}
    />,
  );

test("the resend form starts from the invited email, which can be corrected", () => {
  const form = resendForm({ id: "01a229f2", email: "dna@sorriso.example", expired: true });

  expect(form).toContain('value="dna@sorriso.example"');
  expect(form).toContain('value="tenant-1"');
  expect(form).toContain("E-mail do responsável por Clínica Sorriso");
  expect(form).toContain("Reenviar convite");
});

test("a Tenant without an invitation gets an empty email to fill in", () => {
  const form = resendForm(null);

  expect(form).toContain('type="email"');
  expect(form).not.toContain("@");
});
