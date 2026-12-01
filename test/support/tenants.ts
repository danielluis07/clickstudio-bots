import type { Database } from "@/db/database";
import { channel, member, organization, user } from "@/db/schema";
import { resolveTenantScope, type TenantScope } from "@/modules/tenancy";

export const scopeOf = async (
  db: Database,
  userId: string,
  activeTenantId?: string,
): Promise<TenantScope> => {
  const scope = await resolveTenantScope(db, { userId, activeTenantId });
  if (!scope) throw new Error("expected a Tenant scope");
  return scope;
};

export const seedTenant = async (
  db: Database,
  values: { id: string } & Partial<typeof organization.$inferInsert>,
) => {
  await db.insert(organization).values({ name: values.id, slug: values.id, ...values });
};

// A new user who is a Member of the Tenant.
export const seedMember = async (
  db: Database,
  {
    tenantId,
    role,
    userId,
    ...values
  }: {
    tenantId: string;
    role: "owner" | "admin" | "member";
    userId: string;
    name?: string;
    email?: string;
    // The platform role, not the Tenant's.
    platformAdmin?: boolean;
  },
) => {
  await db.insert(user).values({
    id: userId,
    name: values.name ?? userId,
    email: values.email ?? `${userId}@example.com`,
    role: values.platformAdmin ? "admin" : "user",
  });
  await db.insert(member).values({ organizationId: tenantId, userId, role });
  return scopeOf(db, userId, tenantId);
};

// Two Tenants, the first with an attendant too.
export const seedTwoTenants = async (db: Database) => {
  await seedTenant(db, { id: "tenant-a" });
  await seedTenant(db, { id: "tenant-b" });
  return {
    ownerA: await seedMember(db, { tenantId: "tenant-a", role: "owner", userId: "owner-a" }),
    attendantA: await seedMember(db, {
      tenantId: "tenant-a",
      role: "member",
      userId: "attendant-a",
    }),
    ownerB: await seedMember(db, { tenantId: "tenant-b", role: "owner", userId: "owner-b" }),
  };
};

type NewChannel = typeof channel.$inferInsert;

// A Channel row whose credential opens nothing.
export const testChannel = (
  values: Pick<NewChannel, "tenantId" | "wabaId" | "phoneNumberId"> & Partial<NewChannel>,
): NewChannel => ({
  displayPhoneNumber: "+55 11 99999-0000",
  credential: { keyVersion: "v1", iv: "", ciphertext: "", tag: "" },
  subscriptionFields: [],
  ...values,
});
