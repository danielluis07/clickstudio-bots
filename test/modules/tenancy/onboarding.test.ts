import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "@/db/database";
import { createTenantLifecycle, createTenantOnboarding } from "@/modules/tenancy";
import {
  createPlatformAdmin,
  createSignInThrottle,
  createUserRepository,
} from "@/modules/identity";
import { createTestClock, type TestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { createTestMailer, type TestMailer } from "@/test/support/mailer";

const appUrl = "https://bots.example.com";

let db: Database;
let mailer: TestMailer;
let clock: TestClock;
let onboarding: ReturnType<typeof createTenantOnboarding>;
let lifecycle: ReturnType<typeof createTenantLifecycle>;
let adminId: string;

afterEach(() => closeTestDatabase(db));

beforeEach(async () => {
  db = await createTestDatabase();
  mailer = createTestMailer();
  clock = createTestClock();
  onboarding = createTenantOnboarding({ db, mailer, clock, appUrl });
  lifecycle = createTenantLifecycle({
    db,
    clock,
    getWhatsApp: () => {
      throw new Error("No Channel to disconnect");
    },
  });
  ({ id: adminId } = await createPlatformAdmin(db, {
    name: "Daniel Admin",
    email: "admin@clickstudio.example",
    password: "admin-password-123",
  }));
});

describe("creating a Tenant", () => {
  test("a platform administrator creates a Tenant and invites its owner by email in pt-BR", async () => {
    const result = await onboarding.createTenant(adminId, {
      tenantName: "Clínica Sorriso",
      ownerEmail: "Dona@Sorriso.example ",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.emailSent).toBe(true);
    expect(result.ownerEmail).toBe("dona@sorriso.example");
    expect(result.invitationUrl).toStartWith(`${appUrl}/convite/`);

    expect(mailer.sent).toHaveLength(1);
    const [email] = mailer.sent;
    expect(email.to).toBe("dona@sorriso.example");
    expect(email.subject).toBe("Convite para o ClickStudio Bots: Clínica Sorriso");
    expect(email.text).toContain(result.invitationUrl);
    expect(email.html).toContain(result.invitationUrl);

    const invitation = await onboarding.findInvitation(result.invitationId);
    expect(invitation).toMatchObject({
      status: "pending",
      tenantName: "Clínica Sorriso",
      email: "dona@sorriso.example",
      hasAccount: false,
      canAccept: true,
    });
  });

  test("a Tenant owner who is not a platform administrator cannot create a Tenant", async () => {
    const created = await onboarding.createTenant(adminId, {
      tenantName: "Clínica Sorriso",
      ownerEmail: "dona@sorriso.example",
    });
    if (!created.ok) throw new Error("setup failed");
    const owner = await onboarding.acceptInvitation({
      invitationId: created.invitationId,
      acceptedTerms: true,
      name: "Dona Sorriso",
      password: "senha-segura-123",
    });
    if (!owner.ok) throw new Error("setup failed");
    mailer.sent.length = 0;

    for (const actorUserId of [owner.userId, "unknown-user-id"]) {
      const result = await onboarding.createTenant(actorUserId, {
        tenantName: "Outro Negócio",
        ownerEmail: "outro@negocio.example",
      });
      expect(result).toEqual({ ok: false, error: "forbidden" });
    }
    expect(mailer.sent).toHaveLength(0);
  });

  test("a mail failure still keeps the invitation and returns its link for manual delivery", async () => {
    mailer.failNext();

    const result = await onboarding.createTenant(adminId, {
      tenantName: "Clínica Sorriso",
      ownerEmail: "dona@sorriso.example",
    });

    expect(result).toMatchObject({ ok: true, emailSent: false });
    if (!result.ok) return;
    expect(await onboarding.findInvitation(result.invitationId)).toMatchObject({
      status: "pending",
    });
  });

  test("rejects a blank Tenant name or an invalid owner email", async () => {
    for (const input of [
      { tenantName: "  ", ownerEmail: "dona@sorriso.example" },
      { tenantName: "Clínica Sorriso", ownerEmail: "not-an-email" },
    ]) {
      expect(await onboarding.createTenant(adminId, input)).toEqual({
        ok: false,
        error: "invalid",
      });
    }
    expect(mailer.sent).toHaveLength(0);
  });
});

describe("accepting an owner invitation", () => {
  const inviteOwner = async (ownerEmail = "dona@sorriso.example") => {
    const created = await onboarding.createTenant(adminId, {
      tenantName: "Clínica Sorriso",
      ownerEmail,
    });
    if (!created.ok) throw new Error("setup failed");
    return created;
  };

  const ownerAcceptance = (invitationId: string) => ({
    invitationId,
    acceptedTerms: true,
    name: "Dona Sorriso",
    password: "senha-segura-123",
  });

  test("cannot be accepted without the Terms and DPA click-through", async () => {
    const { invitationId } = await inviteOwner();

    expect(
      await onboarding.acceptInvitation({
        ...ownerAcceptance(invitationId),
        acceptedTerms: false,
      }),
    ).toEqual({ ok: false, error: "terms_required" });
    expect(await onboarding.findInvitation(invitationId)).toMatchObject({
      status: "pending",
    });
  });

  test("creates the owner's account and joins the invited Tenant", async () => {
    const { invitationId, tenantId } = await inviteOwner();

    const result = await onboarding.acceptInvitation(ownerAcceptance(invitationId));

    expect(result).toMatchObject({
      ok: true,
      tenantId,
      email: "dona@sorriso.example",
    });
    expect(await onboarding.findInvitation(invitationId)).toMatchObject({
      status: "accepted",
      canAccept: false,
    });
  });

  test("an invitation can only be accepted once", async () => {
    const { invitationId } = await inviteOwner();
    await onboarding.acceptInvitation(ownerAcceptance(invitationId));

    expect(await onboarding.acceptInvitation(ownerAcceptance(invitationId))).toEqual({
      ok: false,
      error: "unavailable",
    });
  });

  test("an expired invitation cannot be accepted", async () => {
    const { invitationId } = await inviteOwner();
    clock.advance(7 * 24 * 60 * 60 * 1000);
    expect(await onboarding.findInvitation(invitationId)).toMatchObject({
      status: "pending",
      canAccept: false,
    });

    expect(await onboarding.acceptInvitation(ownerAcceptance(invitationId))).toEqual({
      ok: false,
      error: "unavailable",
    });
  });

  test("an unknown invitation cannot be accepted", async () => {
    expect(await onboarding.acceptInvitation(ownerAcceptance("missing-invitation"))).toEqual({
      ok: false,
      error: "unavailable",
    });
  });

  test("rejects a password shorter than eight characters for a new account", async () => {
    const { invitationId } = await inviteOwner();

    expect(
      await onboarding.acceptInvitation({
        ...ownerAcceptance(invitationId),
        password: "curta",
      }),
    ).toEqual({ ok: false, error: "invalid" });
  });

  test("an email that already has an account must confirm its current password", async () => {
    const first = await inviteOwner();
    await onboarding.acceptInvitation(ownerAcceptance(first.invitationId));
    const second = await inviteOwner();
    expect(await onboarding.findInvitation(second.invitationId)).toMatchObject({
      hasAccount: true,
    });

    expect(
      await onboarding.acceptInvitation({
        ...ownerAcceptance(second.invitationId),
        password: "senha-errada-123",
      }),
    ).toEqual({ ok: false, error: "wrong_password" });

    expect(await onboarding.acceptInvitation(ownerAcceptance(second.invitationId))).toMatchObject({
      ok: true,
      tenantId: second.tenantId,
    });
  });

  test("password checks for an existing account share the sign-in attempt limit", async () => {
    const first = await inviteOwner();
    await onboarding.acceptInvitation(ownerAcceptance(first.invitationId));
    const second = await inviteOwner();
    const signIns = createSignInThrottle({ db, clock });
    for (let i = 0; i < 5; i++) await signIns.attempt({ email: "dona@sorriso.example" });
    for (let i = 0; i < 5; i++) {
      expect(
        await onboarding.acceptInvitation({
          ...ownerAcceptance(second.invitationId),
          password: `palpite-${i}-errado`,
        }),
      ).toEqual({ ok: false, error: "wrong_password" });
    }

    expect(await onboarding.acceptInvitation(ownerAcceptance(second.invitationId))).toEqual({
      ok: false,
      error: "too_many_attempts",
    });

    clock.advance(15 * 60_000);
    expect(await onboarding.acceptInvitation(ownerAcceptance(second.invitationId))).toMatchObject({
      ok: true,
      tenantId: second.tenantId,
    });
  });

  test("the client IP's attempts count toward its sign-in limit too", async () => {
    const first = await inviteOwner();
    await onboarding.acceptInvitation(ownerAcceptance(first.invitationId));
    const second = await inviteOwner();
    const signIns = createSignInThrottle({ db, clock });
    for (let i = 0; i < 10; i++) {
      await signIns.attempt({ ip: "203.0.113.9", email: `outra-${i}@sorriso.example` });
    }

    expect(
      await onboarding.acceptInvitation({
        ...ownerAcceptance(second.invitationId),
        clientIp: "203.0.113.9",
      }),
    ).toEqual({ ok: false, error: "too_many_attempts" });
  });
});

describe("resending an owner's invitation", () => {
  const createTenant = async (ownerEmail = "dona@sorriso.example") => {
    const created = await onboarding.createTenant(adminId, {
      tenantName: "Clínica Sorriso",
      ownerEmail,
    });
    if (!created.ok) throw new Error("setup failed");
    mailer.sent.length = 0;
    return created;
  };

  const accept = (invitationId: string) =>
    onboarding.acceptInvitation({
      invitationId,
      acceptedTerms: true,
      name: "Dona Sorriso",
      password: "senha-segura-123",
    });

  test("refuses the old link and emails a new one that works", async () => {
    const { tenantId, invitationId } = await createTenant();

    const resent = await onboarding.resendOwnerInvitation(adminId, {
      tenantId,
      ownerEmail: "dona@sorriso.example",
    });

    if (!resent.ok) throw new Error(`refused: ${resent.error}`);
    expect(resent.emailSent).toBe(true);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0].to).toBe("dona@sorriso.example");
    expect(mailer.sent[0].text).toContain(`${appUrl}/convite/${resent.invitationId}`);
    expect(await accept(invitationId)).toEqual({ ok: false, error: "unavailable" });
    expect(await accept(resent.invitationId)).toMatchObject({ ok: true, tenantId });
  });

  test("is refused to anyone but a platform administrator", async () => {
    const other = await createTenant("outra@dona.example");
    const owner = await accept(other.invitationId);
    if (!owner.ok) throw new Error("setup failed");
    const { tenantId, invitationId } = await createTenant();

    for (const actorUserId of [owner.userId, "unknown-user-id"]) {
      expect(
        await onboarding.resendOwnerInvitation(actorUserId, {
          tenantId,
          ownerEmail: "intrusa@example.com",
        }),
      ).toEqual({ ok: false, error: "forbidden" });
    }
    expect(mailer.sent).toHaveLength(0);
    expect(await onboarding.findInvitation(invitationId)).toMatchObject({ canAccept: true });
  });

  test("is refused for a canceled Tenant", async () => {
    const { tenantId, invitationId } = await createTenant();
    expect(await lifecycle.cancel(adminId, tenantId)).toMatchObject({ ok: true });

    expect(
      await onboarding.resendOwnerInvitation(adminId, {
        tenantId,
        ownerEmail: "dona@sorriso.example",
      }),
    ).toEqual({ ok: false, error: "canceled" });

    expect(mailer.sent).toHaveLength(0);
    // Reactivating the Tenant brings its untouched invitation back.
    expect(await lifecycle.reactivate(adminId, tenantId)).toMatchObject({ ok: true });
    expect(await onboarding.findInvitation(invitationId)).toMatchObject({ canAccept: true });
  });

  test("is refused for a Tenant that already has an owner", async () => {
    const { tenantId, invitationId } = await createTenant();
    expect(await accept(invitationId)).toMatchObject({ ok: true });

    expect(
      await onboarding.resendOwnerInvitation(adminId, {
        tenantId,
        ownerEmail: "outra@sorriso.example",
      }),
    ).toEqual({ ok: false, error: "has_owner" });
    expect(mailer.sent).toHaveLength(0);
  });

  test("is refused for an unknown Tenant or an invalid email", async () => {
    const { tenantId, invitationId } = await createTenant();

    expect(
      await onboarding.resendOwnerInvitation(adminId, {
        tenantId: "missing-tenant",
        ownerEmail: "dona@sorriso.example",
      }),
    ).toEqual({ ok: false, error: "not_found" });
    expect(
      await onboarding.resendOwnerInvitation(adminId, { tenantId, ownerEmail: "not-an-email" }),
    ).toEqual({ ok: false, error: "invalid" });
    expect(mailer.sent).toHaveLength(0);
    expect(await onboarding.findInvitation(invitationId)).toMatchObject({ canAccept: true });
  });

  test("works after the invitation expired, and the new one lasts 7 days", async () => {
    const { tenantId } = await createTenant();
    const day = 24 * 60 * 60 * 1000;
    clock.advance(10 * day);

    const resent = await onboarding.resendOwnerInvitation(adminId, {
      tenantId,
      ownerEmail: "dona@sorriso.example",
    });
    if (!resent.ok) throw new Error(`refused: ${resent.error}`);

    clock.advance(7 * day - 1);
    expect(await onboarding.findInvitation(resent.invitationId)).toMatchObject({ canAccept: true });
    clock.advance(1);
    expect(await onboarding.findInvitation(resent.invitationId)).toMatchObject({
      canAccept: false,
    });
  });

  test("goes to a corrected email, and the first one can no longer accept", async () => {
    const { tenantId, invitationId } = await createTenant("dna@sorriso.example");

    const resent = await onboarding.resendOwnerInvitation(adminId, {
      tenantId,
      ownerEmail: " Dona@Sorriso.example",
    });

    if (!resent.ok) throw new Error(`refused: ${resent.error}`);
    expect(mailer.sent.map(({ to }) => to)).toEqual(["dona@sorriso.example"]);
    expect(await onboarding.findInvitation(invitationId)).toMatchObject({ canAccept: false });
    expect(await onboarding.findInvitation(resent.invitationId)).toMatchObject({
      email: "dona@sorriso.example",
      canAccept: true,
    });
  });

  test("a mail failure keeps the new invitation and returns its link", async () => {
    const { tenantId, invitationId } = await createTenant();
    mailer.failNext();

    const resent = await onboarding.resendOwnerInvitation(adminId, {
      tenantId,
      ownerEmail: "dona@sorriso.example",
    });

    if (!resent.ok) throw new Error(`refused: ${resent.error}`);
    expect(resent.emailSent).toBe(false);
    expect(resent.invitationUrl).toBe(`${appUrl}/convite/${resent.invitationId}`);
    expect(await accept(invitationId)).toEqual({ ok: false, error: "unavailable" });
    expect(await accept(resent.invitationId)).toMatchObject({ ok: true, tenantId });
  });

  test("leaves another Tenant's invitation to the same email alone", async () => {
    const other = await createTenant();
    const { tenantId } = await createTenant();

    await onboarding.resendOwnerInvitation(adminId, {
      tenantId,
      ownerEmail: "dona@sorriso.example",
    });

    expect(await onboarding.findInvitation(other.invitationId)).toMatchObject({ canAccept: true });
  });
});

describe("listing the Tenants that have no owner yet", () => {
  const createTenant = async (tenantName: string, ownerEmail: string) => {
    const created = await onboarding.createTenant(adminId, { tenantName, ownerEmail });
    if (!created.ok) throw new Error("setup failed");
    return created;
  };

  test("names each with its invited email and whether the invitation expired", async () => {
    const expired = await createTenant("Padaria Pão Quente", "dono@padaria.example");
    clock.advance(7 * 24 * 60 * 60 * 1000);
    const pending = await createTenant("Clínica Sorriso", "dona@sorriso.example");

    expect(await onboarding.listOwnerless(adminId)).toEqual({
      ok: true,
      tenants: [
        {
          id: pending.tenantId,
          name: "Clínica Sorriso",
          invitation: { id: pending.invitationId, email: "dona@sorriso.example", expired: false },
        },
        {
          id: expired.tenantId,
          name: "Padaria Pão Quente",
          invitation: { id: expired.invitationId, email: "dono@padaria.example", expired: true },
        },
      ],
    });
  });

  test("a resent invitation shows as pending, with the corrected email, once", async () => {
    const { tenantId } = await createTenant("Clínica Sorriso", "dna@sorriso.example");
    clock.advance(7 * 24 * 60 * 60 * 1000);
    const resent = await onboarding.resendOwnerInvitation(adminId, {
      tenantId,
      ownerEmail: "dona@sorriso.example",
    });
    if (!resent.ok) throw new Error(`refused: ${resent.error}`);

    expect(await onboarding.listOwnerless(adminId)).toMatchObject({
      tenants: [
        {
          id: tenantId,
          invitation: { id: resent.invitationId, email: "dona@sorriso.example", expired: false },
        },
      ],
    });
  });

  test("leaves out canceled Tenants and those with an owner", async () => {
    const owned = await createTenant("Clínica Sorriso", "dona@sorriso.example");
    await onboarding.acceptInvitation({
      invitationId: owned.invitationId,
      acceptedTerms: true,
      name: "Dona Sorriso",
      password: "senha-segura-123",
    });
    const canceled = await createTenant("Padaria Pão Quente", "dono@padaria.example");
    await lifecycle.cancel(adminId, canceled.tenantId);

    expect(await onboarding.listOwnerless(adminId)).toEqual({ ok: true, tenants: [] });
  });

  // Deleting the administrator who sent an invitation deletes the invitation.
  test("a Tenant left without any invitation is listed and can be sent one", async () => {
    const former = await createPlatformAdmin(db, {
      name: "Ex Admin",
      email: "ex@clickstudio.example",
      password: "admin-password-123",
    });
    const created = await onboarding.createTenant(former.id, {
      tenantName: "Clínica Sorriso",
      ownerEmail: "dona@sorriso.example",
    });
    if (!created.ok) throw new Error("setup failed");
    await createUserRepository(db).delete(former.id);

    expect(await onboarding.listOwnerless(adminId)).toEqual({
      ok: true,
      tenants: [{ id: created.tenantId, name: "Clínica Sorriso", invitation: null }],
    });
    expect(
      await onboarding.resendOwnerInvitation(adminId, {
        tenantId: created.tenantId,
        ownerEmail: "dona@sorriso.example",
      }),
    ).toMatchObject({ ok: true, emailSent: true });
  });

  test("is refused to anyone but a platform administrator", async () => {
    await createTenant("Clínica Sorriso", "dona@sorriso.example");

    expect(await onboarding.listOwnerless("unknown-user-id")).toEqual({
      ok: false,
      error: "forbidden",
    });
  });
});
