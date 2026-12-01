import { and, asc, eq, isNull } from "drizzle-orm";
import type { Database } from "@/db/database";
import { channel, organization } from "@/db/schema";
import { becomes } from "@/modules/channels/health";
import { activeTenant } from "@/modules/channels/repository";
import { isPlatformAdmin } from "@/modules/identity";
import { forbidden, recordAdminActivity } from "@/modules/tenancy";
import type { Clock } from "@/platform/clock";

// Restrictions Meta gave no end for. The sweep never lifts one, and no known
// Meta event reports its end, so the platform administrator lifts it once Meta
// no longer shows it (#307).
const openRestriction = and(
  eq(channel.health, "restricted"),
  isNull(channel.restrictedUntil),
  activeTenant,
);

export const createChannelRestrictions = ({ db, clock }: { db: Database; clock: Clock }) => ({
  // Every Channel with one, for the platform administrator to pick.
  async list(actorId: string) {
    if (!(await isPlatformAdmin(db, actorId))) return forbidden;
    const channels = await db
      .select({
        tenantId: channel.tenantId,
        tenantName: organization.name,
        displayPhoneNumber: channel.displayPhoneNumber,
        restrictedAt: channel.healthChangedAt,
      })
      .from(channel)
      .innerJoin(organization, eq(organization.id, channel.tenantId))
      .where(openRestriction)
      .orderBy(asc(organization.name), asc(organization.id));
    return { ok: true as const, channels };
  },

  // A restriction that gained an end meanwhile, or another state, is left alone.
  async lift(actorId: string, tenantId: string) {
    if (!(await isPlatformAdmin(db, actorId))) return forbidden;
    const now = clock.now();
    return db.transaction(async (tx) => {
      const [lifted] = await tx
        .update(channel)
        .set(becomes("healthy", now))
        .where(and(eq(channel.tenantId, tenantId), openRestriction))
        .returning({ tenantId: channel.tenantId });
      if (!lifted) return { ok: false as const, error: "not_restricted" as const };
      const [tenant] = await tx
        .select({ name: organization.name })
        .from(organization)
        .where(eq(organization.id, tenantId));
      await recordAdminActivity(
        tx,
        { tenantId, adminId: actorId },
        { action: "channel.restriction_lifted", at: now },
      );
      return { ok: true as const, tenantName: tenant.name };
    });
  },
});

export type ChannelRestrictions = ReturnType<typeof createChannelRestrictions>;

export type RestrictedChannel = Extract<
  Awaited<ReturnType<ChannelRestrictions["list"]>>,
  { ok: true }
>["channels"][number];
