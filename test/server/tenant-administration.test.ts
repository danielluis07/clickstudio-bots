import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "@/db/database";
import { createPlatformAdmin } from "@/modules/identity";
import { createTenantLifecycle, createTenantOnboarding } from "@/modules/tenancy";
import { idleFormState } from "@/server/actions/form-state";
import {
  createCreateTenantAction,
  createResendOwnerInvitationAction,
} from "@/server/tenant-administration";
import { createTestClock, type TestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { createTestMailer, type TestMailer } from "@/test/support/mailer";

let db: Database;
let mailer: TestMailer;
let clock: TestClock;
let onboarding: ReturnType<typeof createTenantOnboarding>;
let adminId: string;

beforeEach(async () => {
  db = await createTestDatabase();
  mailer = createTestMailer();
  clock = createTestClock();
  onboarding = createTenantOnboarding({ db, mailer, clock, appUrl: "https://bots.example.com" });
  adminId = (
    await createPlatformAdmin(db, {
      name: "Admin",
      email: "admin@clickstudio.example",
      password: "admin-password-123",
    })
  ).id;
});

afterEach(() => closeTestDatabase(db));

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};

const guardFor = (userId: string) => async () => ({ user: { id: userId } });

const createAs = (userId: string, fields: Record<string, string>) =>
  createCreateTenantAction({ onboarding, requireAdmin: guardFor(userId) })(
    idleFormState,
    form(fields),
  );

const resendAs = (userId: string, fields: Record<string, string>) =>
  createResendOwnerInvitationAction({ onboarding, requireAdmin: guardFor(userId) })(
    idleFormState,
    form(fields),
  );

const newTenant = { tenantName: "Clínica Sorriso", ownerEmail: "dona@sorriso.example" };

const seedTenant = async () => {
  const created = await onboarding.createTenant(adminId, newTenant);
  if (!created.ok) throw new Error("setup failed");
  return created;
};

const accept = (invitationId: string) =>
  onboarding.acceptInvitation({
    invitationId,
    acceptedTerms: true,
    name: "Dona Sorriso",
    password: "senha-segura-123",
  });

const unauthorized = async () => {
  throw new Error("Unauthorized");
};

test("both actions authenticate before parsing input", async () => {
  const dependencies = { onboarding, requireAdmin: unauthorized };
  for (const action of [
    createCreateTenantAction(dependencies),
    createResendOwnerInvitationAction(dependencies),
  ])
    await expect(action(idleFormState, new FormData())).rejects.toThrow("Unauthorized");
});

test("creating a Tenant says the invitation was sent", async () => {
  expect(await createAs(adminId, newTenant)).toEqual({
    status: "success",
    message: "Negócio criado. O convite foi enviado para dona@sorriso.example.",
  });
});

test("creating a Tenant whose email fails is done, with a link that works", async () => {
  mailer.failNext();

  const state = await createAs(adminId, newTenant);

  if (state.status !== "undelivered") throw new Error(`unexpected ${state.status}`);
  expect(state.message).toBe("Negócio criado.");
  expect(state.ownerEmail).toBe("dona@sorriso.example");
  expect(state.invitationUrl).toStartWith("https://bots.example.com/convite/");
  expect(state.invitationUrl).toEndWith(`/convite/${state.invitationId}`);
  expect(await accept(state.invitationUrl.split("/convite/")[1])).toMatchObject({ ok: true });
});

test("creating a Tenant answers each refusal in pt-BR", async () => {
  expect(await createAs("someone", newTenant)).toEqual({
    status: "error",
    message: "Você não tem permissão para criar negócios.",
  });
  expect(await createAs(adminId, { ...newTenant, ownerEmail: "dona" })).toEqual({
    status: "error",
    message: "Informe o nome do negócio e um e-mail válido para o responsável.",
  });
});

test("resending says where the invitation went", async () => {
  const { tenantId } = await seedTenant();

  expect(await resendAs(adminId, { tenantId, ownerEmail: "outra@sorriso.example" })).toEqual({
    status: "success",
    message: "Convite reenviado para outra@sorriso.example.",
  });
});

test("a resend whose email fails is done, with a link that works", async () => {
  const { tenantId } = await seedTenant();
  mailer.failNext();

  const state = await resendAs(adminId, { tenantId, ownerEmail: "dona@sorriso.example" });

  if (state.status !== "undelivered") throw new Error(`unexpected ${state.status}`);
  expect(state.message).toBe("Novo convite criado. Só este link funciona agora.");
  expect(state.ownerEmail).toBe("dona@sorriso.example");
  expect(state.invitationUrl).toEndWith(`/convite/${state.invitationId}`);
  expect(await accept(state.invitationUrl.split("/convite/")[1])).toMatchObject({
    ok: true,
    tenantId,
  });
});

test("resending answers each refusal in pt-BR", async () => {
  const pending = await seedTenant();
  const canceled = await seedTenant();
  const owned = await seedTenant();
  expect(await accept(owned.invitationId)).toMatchObject({ ok: true });
  const lifecycle = createTenantLifecycle({
    db,
    clock,
    getWhatsApp: () => {
      throw new Error("No Channel to disconnect");
    },
  });
  await lifecycle.cancel(adminId, canceled.tenantId);
  const ownerEmail = "dona@sorriso.example";

  const cases: [string, Record<string, string>, string][] = [
    [
      "someone",
      { tenantId: pending.tenantId, ownerEmail },
      "Você não tem permissão para reenviar convites.",
    ],
    [
      adminId,
      { tenantId: pending.tenantId, ownerEmail: "dona" },
      "Informe um e-mail válido para o responsável.",
    ],
    [adminId, { tenantId: "missing", ownerEmail }, "Negócio não encontrado."],
    [
      adminId,
      { tenantId: canceled.tenantId, ownerEmail },
      "Este negócio foi cancelado. Reative-o antes de reenviar o convite.",
    ],
    [adminId, { tenantId: owned.tenantId, ownerEmail }, "Este negócio já tem um responsável."],
  ];
  for (const [userId, fields, message] of cases)
    expect(await resendAs(userId, fields)).toEqual({ status: "error", message });
});
