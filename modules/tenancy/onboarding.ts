import { hashPassword, verifyPassword } from "better-auth/crypto";
import { forbidden } from "@/modules/tenancy/scope";
import { and, asc, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Database, Transaction } from "@/db/database";
import { account, invitation, legalAcceptance, member, organization, user } from "@/db/schema";
import { createSignInThrottle, createUserRepository, isPlatformAdmin } from "@/modules/identity";
import { termsVersion } from "@/modules/legal";
import { tenantOwnerInvitationEmail } from "@/modules/tenancy/invitation-email";
import {
  invitationExpiry,
  invitationLifetimeDays,
  invitationUrl,
} from "@/modules/tenancy/invitations";
import { recordActivity, recordAdminActivity } from "@/modules/tenancy/activity";
import type { Clock } from "@/platform/clock";
import { logError } from "@/platform/diagnostics";
import type { Mailer } from "@/platform/mailer";

type TenantOnboardingDependencies = {
  db: Database;
  mailer: Mailer;
  clock: Clock;
  appUrl: string;
  // A new Tenant's Trial end, from billing; none when left out.
  trialEndFor?: (createdAt: Date) => Date | null;
};

const ownerEmailSchema = z.string().trim().toLowerCase().pipe(z.email());

const newTenantSchema = z.object({
  tenantName: z.string().trim().min(1).max(120),
  ownerEmail: ownerEmailSchema,
});

export type NewTenant = z.input<typeof newTenantSchema>;

const ownerInvitationSchema = z.object({
  tenantId: z.string().min(1),
  ownerEmail: ownerEmailSchema,
});

export type OwnerInvitation = z.input<typeof ownerInvitationSchema>;

export type OwnerlessTenant = {
  id: string;
  name: string;
  // Null once the administrator who sent it was deleted, which deletes it.
  invitation: { id: string; email: string; expired: boolean } | null;
};

const isPendingOwnerInvitation = and(
  eq(invitation.role, "owner"),
  eq(invitation.status, "pending"),
);

// Better Auth's default email/password length limits.
const newMemberSchema = z.object({
  name: z.string().trim().min(1).max(120),
  password: z.string().min(8).max(128),
});

export type InvitationAcceptance = {
  invitationId: string;
  acceptedTerms: boolean;
  // Ignored when the invited email already has an account.
  name?: string;
  password: string;
  // Counts toward the IP's sign-in attempt limit; null when unknown.
  clientIp?: string | null;
};

const findUserWithPassword = async (db: Database, email: string) => {
  const [found] = await db
    .select({ id: user.id, passwordHash: account.password })
    .from(user)
    .leftJoin(account, and(eq(account.userId, user.id), eq(account.providerId, "credential")))
    .where(eq(user.email, email))
    .limit(1);
  return found ?? null;
};

const slugify = (value: string) =>
  value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

export const createTenantOnboarding = ({
  db,
  mailer,
  clock,
  appUrl,
  trialEndFor = () => null,
}: TenantOnboardingDependencies) => {
  const signInThrottle = createSignInThrottle({ db, clock });
  const findInvitation = async (invitationId: string) => {
    const [found] = await db
      .select({
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        status: invitation.status,
        expiresAt: invitation.expiresAt,
        tenantName: organization.name,
        tenantId: organization.id,
        existingUserId: user.id,
      })
      .from(invitation)
      .innerJoin(organization, eq(organization.id, invitation.organizationId))
      .leftJoin(user, eq(user.email, invitation.email))
      .where(and(eq(invitation.id, invitationId), isNull(organization.canceledAt)))
      .limit(1);
    if (!found) return null;
    const { existingUserId, ...rest } = found;
    return {
      ...rest,
      hasAccount: existingUserId !== null,
      canAccept: found.status === "pending" && found.expiresAt > clock.now(),
    };
  };

  const insertOwnerInvitation = async (
    tx: Transaction,
    actorUserId: string,
    { tenantId, ownerEmail }: OwnerInvitation,
  ) => {
    const [inserted] = await tx
      .insert(invitation)
      .values({
        organizationId: tenantId,
        email: ownerEmail,
        role: "owner",
        expiresAt: invitationExpiry(clock),
        inviterId: actorUserId,
      })
      .returning({ id: invitation.id });
    return inserted.id;
  };

  // Called after the invitation commits: no lock is held across the mailer.
  const sendOwnerInvitation = async ({
    tenantId,
    tenantName,
    ownerEmail,
    invitationId,
  }: OwnerInvitation & { tenantName: string; invitationId: string }) => {
    const url = invitationUrl(appUrl, invitationId);
    const emailSent = await mailer
      .send(
        tenantOwnerInvitationEmail({
          to: ownerEmail,
          tenantName,
          invitationUrl: url,
          expiresInDays: invitationLifetimeDays,
        }),
      )
      .then(() => true)
      // The administrator gets the link to send; the log says why it failed.
      .catch((error: unknown) => {
        logError("email_send_failed", error, { tenantId, operation: "owner-invitation" });
        return false;
      });
    return {
      ok: true as const,
      tenantId,
      ownerEmail,
      invitationId,
      invitationUrl: url,
      emailSent,
    };
  };

  return {
    findInvitation,

    async createTenant(actorUserId: string, input: NewTenant) {
      if (!(await isPlatformAdmin(db, actorUserId))) {
        return forbidden;
      }
      const parsed = newTenantSchema.safeParse(input);
      if (!parsed.success) {
        return { ok: false as const, error: "invalid" as const };
      }
      const { tenantName, ownerEmail } = parsed.data;
      const tenantId = Bun.randomUUIDv7();

      const invitationId = await db.transaction(async (tx) => {
        await tx.insert(organization).values({
          id: tenantId,
          name: tenantName,
          slug: `${slugify(tenantName)}-${tenantId.slice(-8)}`,
          trialEndsAt: trialEndFor(clock.now()),
        });
        const createdId = await insertOwnerInvitation(tx, actorUserId, { tenantId, ownerEmail });
        await recordAdminActivity(
          tx,
          { tenantId, adminId: actorUserId },
          { action: "invitation.created", subjectIds: [createdId], at: clock.now() },
        );
        return createdId;
      });

      return sendOwnerInvitation({ tenantId, tenantName, ownerEmail, invitationId });
    },

    // The Tenants whose owner has not joined, for the platform administrator
    // to resend their invitations. Canceled Tenants are left out: a resend is
    // refused for them.
    async listOwnerless(actorUserId: string) {
      if (!(await isPlatformAdmin(db, actorUserId))) {
        return forbidden;
      }
      const tenants = await db
        .select({
          id: organization.id,
          name: organization.name,
          invitation: {
            id: invitation.id,
            email: invitation.email,
            expiresAt: invitation.expiresAt,
          },
        })
        .from(organization)
        .leftJoin(
          invitation,
          and(eq(invitation.organizationId, organization.id), isPendingOwnerInvitation),
        )
        .leftJoin(member, and(eq(member.organizationId, organization.id), eq(member.role, "owner")))
        .where(and(isNull(organization.canceledAt), isNull(member.id)))
        .orderBy(asc(organization.name), asc(organization.id));
      return {
        ok: true as const,
        tenants: tenants.map(({ invitation: pending, ...tenant }): OwnerlessTenant => ({
          ...tenant,
          invitation: pending && {
            id: pending.id,
            email: pending.email,
            expired: pending.expiresAt <= clock.now(),
          },
        })),
      };
    },

    // Replaces the pending invitation of a Tenant that has no owner yet, to
    // the same email or a corrected one, and emails the new link.
    async resendOwnerInvitation(actorUserId: string, input: OwnerInvitation) {
      if (!(await isPlatformAdmin(db, actorUserId))) {
        return forbidden;
      }
      const parsed = ownerInvitationSchema.safeParse(input);
      if (!parsed.success) {
        return { ok: false as const, error: "invalid" as const };
      }
      const { tenantId, ownerEmail } = parsed.data;

      const created = await db.transaction(async (tx) => {
        // Against an acceptance, which holds the Tenant row for share: either
        // it commits first and the owner is seen below, or it finds its
        // invitation canceled. Also serialises two resends.
        const [tenant] = await tx
          .select({ name: organization.name, canceledAt: organization.canceledAt })
          .from(organization)
          .where(eq(organization.id, tenantId))
          .for("update");
        if (!tenant) return { error: "not_found" as const };
        if (tenant.canceledAt) return { error: "canceled" as const };
        const [owner] = await tx
          .select({ id: member.id })
          .from(member)
          .where(and(eq(member.organizationId, tenantId), eq(member.role, "owner")))
          .limit(1);
        if (owner) return { error: "has_owner" as const };

        await tx
          .update(invitation)
          .set({ status: "canceled" })
          .where(and(eq(invitation.organizationId, tenantId), isPendingOwnerInvitation));
        const invitationId = await insertOwnerInvitation(tx, actorUserId, {
          tenantId,
          ownerEmail,
        });
        await recordAdminActivity(
          tx,
          { tenantId, adminId: actorUserId },
          { action: "invitation.resent", subjectIds: [invitationId], at: clock.now() },
        );
        return { tenantName: tenant.name, invitationId };
      });

      if (created.error) {
        return { ok: false as const, error: created.error };
      }

      return sendOwnerInvitation({ tenantId, ownerEmail, ...created });
    },

    async acceptInvitation(input: InvitationAcceptance) {
      const { invitationId, acceptedTerms, password } = input;

      const pending = await findInvitation(invitationId);
      if (!pending?.canAccept) {
        return { ok: false as const, error: "unavailable" as const };
      }
      // The owner assents to the Terms and DPA on the business's behalf;
      // Members join under that assent.
      if (pending.role === "owner" && !acceptedTerms) {
        return { ok: false as const, error: "terms_required" as const };
      }

      const existingUser = await findUserWithPassword(db, pending.email);
      let newUser: { name: string; passwordHash: string } | null = null;
      if (existingUser) {
        // Checking an existing account's password is a sign-in attempt and
        // shares its limit, so an invitation cannot be used to guess it (#77).
        if (!(await signInThrottle.attempt({ ip: input.clientIp, email: pending.email }))) {
          return { ok: false as const, error: "too_many_attempts" as const };
        }
        const valid =
          existingUser.passwordHash !== null &&
          (await verifyPassword({ hash: existingUser.passwordHash, password }));
        if (!valid) {
          return { ok: false as const, error: "wrong_password" as const };
        }
      } else {
        const parsed = newMemberSchema.safeParse(input);
        if (!parsed.success) {
          return { ok: false as const, error: "invalid" as const };
        }
        newUser = {
          name: parsed.data.name,
          passwordHash: await hashPassword(parsed.data.password),
        };
      }

      const accepted = await db.transaction(async (tx) => {
        const [tenant] = await tx
          .select({ id: organization.id })
          .from(organization)
          .where(and(eq(organization.id, pending.tenantId), isNull(organization.canceledAt)))
          .for("share");
        if (!tenant) return null;
        const [claimed] = await tx
          .update(invitation)
          .set({ status: "accepted" })
          .where(
            and(
              eq(invitation.id, invitationId),
              eq(invitation.status, "pending"),
              // Re-checked here: an invitation that expired since the read
              // above no longer holds a seat.
              gt(invitation.expiresAt, clock.now()),
            ),
          )
          .returning();
        if (!claimed) return null;

        const userId = newUser
          ? (
              await createUserRepository(tx).createWithPassword({
                ...newUser,
                email: claimed.email,
                // Following the emailed link proves ownership of the address.
                emailVerified: true,
              })
            ).id
          : existingUser?.id;
        if (!userId) return null;

        await tx
          .insert(member)
          .values({
            organizationId: claimed.organizationId,
            userId,
            role: claimed.role ?? "member",
          })
          .onConflictDoNothing();
        if (claimed.role === "owner") {
          await tx.insert(legalAcceptance).values({
            tenantId: claimed.organizationId,
            userId,
            invitationId: claimed.id,
            termsVersion,
            acceptedAt: clock.now(),
          });
        }
        await recordActivity(
          tx,
          { tenantId: claimed.organizationId, actorUserId: userId },
          { action: "invitation.accepted", subjectIds: [claimed.id], at: clock.now() },
        );
        return { userId, tenantId: claimed.organizationId, email: claimed.email };
      });

      if (!accepted) {
        return { ok: false as const, error: "unavailable" as const };
      }
      return { ok: true as const, ...accepted };
    },
  };
};

export type TenantOnboarding = ReturnType<typeof createTenantOnboarding>;
