import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { asc, sql } from "drizzle-orm";
import type { Database } from "@/db/database";
import { channel, contact, inboxEvent, organization } from "@/db/schema";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { statusChange, systemMessageChange, textMessageChange } from "@/test/support/meta-webhook";

let db: Database;
let sequence = 0;
// The migration's last statement fills the BSUIDs of existing Contacts.
const backfill = readFileSync(
  `${import.meta.dir}/../../drizzle/20261130105408_contact_bsuid/migration.sql`,
  "utf8",
)
  .split("--> statement-breakpoint")
  .at(-1)!;
const runBackfill = () => db.execute(sql.raw(backfill));
const ana = "5511900000001";
const bruno = "5511900000002";

const store = (phoneNumberId: string, payload: unknown, receivedAt: string) =>
  db.insert(inboxEvent).values({
    dedupeKey: `event-${++sequence}`,
    field: "messages",
    phoneNumberId,
    payload,
    status: "processed",
    receivedAt: new Date(receivedAt),
  });
const message = (from: string, bsuid: string, phoneNumberId = "300") =>
  textMessageChange({ phoneNumberId, wamid: `wamid.${sequence}`, from, bsuid });
const stored = () =>
  db
    .select({ id: contact.id, bsuid: contact.bsuid, seenAt: contact.bsuidSeenAt })
    .from(contact)
    .orderBy(asc(contact.id));

beforeEach(async () => {
  db = await createTestDatabase();
  for (const [id, phoneNumberId] of [
    ["a", "300"],
    ["b", "301"],
  ]) {
    await db.insert(organization).values({ id, name: id, slug: id });
    await db.insert(channel).values({
      id: `channel-${id}`,
      tenantId: id,
      wabaId: `waba-${id}`,
      phoneNumberId,
      displayPhoneNumber: "+5511999990000",
      credential: { keyVersion: "v1", iv: "", ciphertext: "", tag: "" },
      subscriptionFields: [],
    });
  }
  await db.insert(contact).values([
    { id: "ana-a", tenantId: "a", phone: ana },
    { id: "ana-b", tenantId: "b", phone: ana },
    { id: "bruno-a", tenantId: "a", phone: bruno },
  ]);
});
afterEach(() => closeTestDatabase(db));

test("each Contact takes the BSUID of its latest stored event, per Tenant", async () => {
  await store("300", message(ana, "BR.new"), "2026-11-20T12:00:00Z");
  await store("300", message(ana, "BR.old"), "2026-11-10T12:00:00Z");
  await store("301", message(ana, "BR.other", "301"), "2026-11-21T12:00:00Z");
  await runBackfill();
  expect(await stored()).toEqual([
    { id: "ana-a", bsuid: "BR.new", seenAt: new Date("2026-11-20T12:00:00Z") },
    { id: "ana-b", bsuid: "BR.other", seenAt: new Date("2026-11-21T12:00:00Z") },
    { id: "bruno-a", bsuid: null, seenAt: null },
  ]);
});

test("a delivery status gives its recipient's BSUID", async () => {
  const status = statusChange({
    phoneNumberId: "300",
    wamid: "wamid.sent",
    status: "read",
    recipient: ana,
    bsuid: "BR.status",
  });
  await store("300", status, "2026-11-20T12:00:00Z");
  await runBackfill();
  expect((await stored())[0].bsuid).toBe("BR.status");
});

test("system notices, malformed BSUIDs and erased events give nothing", async () => {
  const notice = systemMessageChange({
    phoneNumberId: "300",
    wamid: "wamid.system",
    from: ana,
    previousBsuid: "BR.old",
    bsuid: "BR.new",
  });
  await store("300", notice, "2026-11-20T12:00:00Z");
  await store("300", message(bruno, "not a bsuid"), "2026-11-20T12:00:00Z");
  await store("300", { erased: true }, "2026-11-20T12:00:00Z");
  await runBackfill();
  expect((await stored()).map(({ bsuid }) => bsuid)).toEqual([null, null, null]);
});

test("the latest of two Contacts seen with one BSUID keeps it", async () => {
  await store("300", message(ana, "BR.shared"), "2026-11-10T12:00:00Z");
  await store("300", message(bruno, "BR.shared"), "2026-11-20T12:00:00Z");
  await runBackfill();
  expect((await stored()).map(({ bsuid }) => bsuid)).toEqual([null, null, "BR.shared"]);
});
