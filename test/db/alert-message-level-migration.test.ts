import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import type { Database } from "@/db/database";
import { member, organization, user } from "@/db/schema";
import { createMemberAlertPreferences } from "@/modules/conversations";
import { resolveTenantScope } from "@/modules/tenancy";
import { createTestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";

let db: Database;
const clock = createTestClock(new Date("2026-12-04T12:00:00Z"));
const migration = readFileSync(
  `${import.meta.dir}/../../drizzle/20261204152832_alert_message_level/migration.sql`,
  "utf8",
);
const members = ["all-both", "all-only", "team-only", "neither", "no-row"];

// The fully migrated harness has the column and no longer the old switches
// (dropped by a later migration): put the table back as the previous release
// had it, save the old switches as it did, and run the migration over them.
const migrateWith = (saved: Record<string, { team: boolean; any: boolean }>) =>
  db.transaction(async (tx) => {
    await tx.execute(sql`alter table alert_preference drop column message_alerts`);
    await tx.execute(sql`alter table alert_preference
      add column team_message boolean default true not null,
      add column any_message boolean default false not null`);
    for (const [userId, { team, any }] of Object.entries(saved))
      await tx.execute(sql`insert into alert_preference
        (member_id, handoff, team_message, any_message, sound, browser_notification, updated_at)
        select id, true, ${team}, ${any}, false, false, now() from member where user_id = ${userId}`);
    for (const statement of migration.split("--> statement-breakpoint"))
      await tx.execute(sql.raw(statement));
  });

const messageAlertsOf = async (userId: string) =>
  (
    await createMemberAlertPreferences(
      { db, clock },
      (await resolveTenantScope(db, { userId }))!,
    ).get()
  ).messageAlerts;

beforeEach(async () => {
  db = await createTestDatabase();
  await db.insert(organization).values({ id: "tenant", name: "Tenant", slug: "tenant" });
  for (const id of members) {
    await db.insert(user).values({ id, name: id, email: `${id}@example.com` });
    await db.insert(member).values({ organizationId: "tenant", userId: id, role: "member" });
  }
});

afterEach(() => closeTestDatabase(db));

test("saved message switches become the message level that raises the same Alerts", async () => {
  await migrateWith({
    "all-both": { team: true, any: true },
    "all-only": { team: false, any: true },
    "team-only": { team: true, any: false },
    neither: { team: false, any: false },
  });

  expect(await messageAlertsOf("all-both")).toBe("all");
  expect(await messageAlertsOf("all-only")).toBe("all");
  expect(await messageAlertsOf("team-only")).toBe("team");
  expect(await messageAlertsOf("neither")).toBe("none");
  expect(await messageAlertsOf("no-row")).toBe("team");
});
