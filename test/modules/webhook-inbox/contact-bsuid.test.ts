import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Database } from "@/db/database";
import {
  channel,
  contact,
  contactDeletion,
  conversation,
  inboxEvent,
  member,
  message,
  messageChange,
  organization,
  user,
} from "@/db/schema";
import { deleteContact } from "@/modules/conversations";
import { resolveTenantScope, type TenantScope } from "@/modules/tenancy";
import { createWebhookInbox } from "@/modules/webhook-inbox";
import { createTestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { createTestJobQueue } from "@/test/support/job-queue";
import { createTestNotifier } from "@/test/support/notifier";
import {
  contactSyncChange,
  historyChange,
  messageEchoChange,
  metaAppSecret,
  metaDelivery,
  referencingChange,
  signMetaDelivery,
  statusChange,
  systemMessageChange,
  textMessageChange,
} from "@/test/support/meta-webhook";

let db: Database;
let owner: TenantScope;
let sequence = 0;
const clock = createTestClock(new Date("2026-11-30T12:00:00Z"));
const notifier = createTestNotifier();
const queue = createTestJobQueue();
let inbox: ReturnType<typeof createWebhookInbox>;
const phoneNumberId = "300";
const ana = "5511988887777";
const bruno = "5511900000002";
const anaBsuid = "BR.13491208655302741918";
const wamid = () => `wamid.bsuid.${++sequence}`;
const at = (minutes: number) => String(clock.now().getTime() / 1000 + minutes * 60);

const deliver = async (...changes: Parameters<typeof metaDelivery>) => {
  const body = metaDelivery(...changes);
  await inbox.receive({ body, signature: signMetaDelivery(body) });
  for (const job of queue.take()) await inbox.process(job.inboxEventId);
};
const text = (from: string, bsuid?: string, minutes = 0) =>
  deliver(
    textMessageChange({ phoneNumberId, wamid: wamid(), from, bsuid, timestamp: at(minutes) }),
  );
const contactOf = async (phone: string) =>
  (await db.select().from(contact).where(eq(contact.phone, phone))).at(0);
const bsuidOf = async (phone: string) => (await contactOf(phone))?.bsuid;
const remove = async (phone: string) =>
  deleteContact({ db, scope: owner, clock, notifier, contactId: (await contactOf(phone))!.id });

beforeAll(async () => {
  db = await createTestDatabase();
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.com" });
  for (const [id, number] of [
    ["tenant", phoneNumberId],
    ["other", "301"],
  ]) {
    await db.insert(organization).values({ id, name: id, slug: id });
    await db.insert(channel).values({
      id: `channel-${id}`,
      tenantId: id,
      wabaId: `waba-${id}`,
      phoneNumberId: number,
      displayPhoneNumber: "+5511999990000",
      credential: { keyVersion: "v1", iv: "", ciphertext: "", tag: "" },
      subscriptionFields: [],
    });
  }
  await db.insert(member).values({ organizationId: "tenant", userId: "owner", role: "owner" });
  owner = (await resolveTenantScope(db, { userId: "owner" }))!;
  inbox = createWebhookInbox({ db, clock, queue, notifier, appSecret: metaAppSecret });
});
afterAll(() => closeTestDatabase(db));
beforeEach(async () => {
  await db.delete(contact);
  await db.delete(messageChange);
  await db.delete(inboxEvent);
  await db.delete(contactDeletion);
  clock.advance(24 * 60 * 60 * 1000);
  queue.take();
});

test("a message with both identities stores both", async () => {
  await text(ana, anaBsuid);
  expect(await contactOf(ana)).toMatchObject({ phone: ana, bsuid: anaBsuid });
});

const carriers = {
  "an app echo": () =>
    messageEchoChange({ phoneNumberId, wamid: wamid(), bsuid: anaBsuid, timestamp: at(1) }),
  "a Contact's edit": () =>
    referencingChange({
      phoneNumberId,
      wamid: wamid(),
      type: "edit",
      bsuid: anaBsuid,
      timestamp: at(1),
    }),
  "a Contact's revoke": () =>
    referencingChange({
      phoneNumberId,
      wamid: wamid(),
      type: "revoke",
      bsuid: anaBsuid,
      timestamp: at(1),
    }),
  "an app revoke": () =>
    referencingChange({
      phoneNumberId,
      wamid: wamid(),
      type: "revoke",
      by: "app",
      bsuid: anaBsuid,
      timestamp: at(1),
    }),
  "a delivery status": () =>
    statusChange({
      phoneNumberId,
      wamid: wamid(),
      status: "delivered",
      bsuid: anaBsuid,
      timestamp: at(1),
    }),
  "imported history": () =>
    historyChange({
      phoneNumberId,
      threads: [
        {
          id: ana,
          bsuid: anaBsuid,
          messages: [{ wamid: wamid(), from: ana, timestamp: at(1) }],
        },
      ],
    }),
  "a saved app contact": () =>
    contactSyncChange({
      phoneNumberId,
      contacts: [{ phone: ana, fullName: "Ana", bsuid: anaBsuid, timestamp: at(1) }],
    }),
  "a removed app contact": () =>
    contactSyncChange({
      phoneNumberId,
      contacts: [{ phone: ana, action: "remove", bsuid: anaBsuid, timestamp: at(1) }],
    }),
};

for (const [name, change] of Object.entries(carriers))
  test(`${name} stores the BSUID of a known Contact`, async () => {
    await text(ana);
    expect(await bsuidOf(ana)).toBeNull();
    await deliver(change());
    expect(await bsuidOf(ana)).toBe(anaBsuid);
  });

test("a status, an edit or an app contact creates no Contact", async () => {
  await deliver(carriers["a delivery status"]());
  await deliver(carriers["a Contact's edit"]());
  await deliver(carriers["a saved app contact"]());
  expect(await db.select().from(contact)).toEqual([]);
});

test("a malformed BSUID costs the BSUID and never the message", async () => {
  await text(ana, "not a bsuid");
  expect(await bsuidOf(ana)).toBeNull();
  expect(await db.select().from(message)).toHaveLength(1);
});

test("an event without a BSUID keeps the stored one", async () => {
  await text(ana, anaBsuid);
  await text(ana, undefined, 1);
  expect(await bsuidOf(ana)).toBe(anaBsuid);
});

test("only the latest event decides the BSUID, in whatever order they arrive", async () => {
  await text(ana, "BR.new", 5);
  await text(ana, "BR.old", 1);
  expect(await bsuidOf(ana)).toBe("BR.new");
  await text(ana, "BR.newest", 10);
  expect(await bsuidOf(ana)).toBe("BR.newest");
});

test("a late delivery status does not replace a newer BSUID", async () => {
  await text(ana, "BR.new", 5);
  await deliver(carriers["a delivery status"]());
  expect(await bsuidOf(ana)).toBe("BR.new");
});

test("the phone wins: a BSUID another Contact holds moves, and both keep their Conversations", async () => {
  await text(bruno, anaBsuid);
  await text(ana, anaBsuid, 1);
  expect(await bsuidOf(ana)).toBe(anaBsuid);
  expect(await bsuidOf(bruno)).toBeNull();
  expect(await db.select().from(conversation)).toHaveLength(2);
  expect(await db.select().from(message)).toHaveLength(2);
});

test("an older event takes no BSUID from a Contact that got it later", async () => {
  await text(bruno, anaBsuid, 5);
  await text(ana, anaBsuid, 1);
  expect(await bsuidOf(bruno)).toBe(anaBsuid);
  expect(await bsuidOf(ana)).toBeNull();
  expect(await db.select().from(message)).toHaveLength(2);
});

test("an event that leaves no Contact takes no BSUID from another", async () => {
  await text(bruno, anaBsuid);
  await deliver(carriers["a saved app contact"]());
  expect(await bsuidOf(bruno)).toBe(anaBsuid);
});

test("one BSUID under two Tenants is two Contacts", async () => {
  await text(ana, anaBsuid);
  await deliver(
    textMessageChange({ phoneNumberId: "301", wamid: wamid(), from: ana, bsuid: anaBsuid }),
  );
  const stored = await db.select({ bsuid: contact.bsuid }).from(contact);
  expect(stored).toEqual([{ bsuid: anaBsuid }, { bsuid: anaBsuid }]);
});

test("a notice of a changed number still changes nothing", async () => {
  await text(ana, anaBsuid);
  await deliver(
    systemMessageChange({
      phoneNumberId,
      wamid: wamid(),
      previousBsuid: anaBsuid,
      bsuid: "BR.new",
      timestamp: at(1),
    }),
  );
  expect(await bsuidOf(ana)).toBe(anaBsuid);
});

test("deletion bars an earlier event that names the Contact by BSUID under another phone", async () => {
  await text(ana, anaBsuid, -10);
  await remove(ana);
  // The same person, their number in another form, in an event from before.
  await text("551188887777", anaBsuid, -5);
  expect(await db.select().from(contact)).toEqual([]);
  // A new message creates a fresh Contact, as it does by phone.
  clock.advance(60_000);
  await text(ana, anaBsuid);
  expect(await bsuidOf(ana)).toBe(anaBsuid);
});

test("the barrier keeps no raw BSUID", async () => {
  await text(ana, anaBsuid, -10);
  await remove(ana);
  const markers = await db.select().from(contactDeletion);
  expect(markers).toHaveLength(2);
  expect(JSON.stringify(markers)).not.toContain(anaBsuid);
});

test("deletion erases stored events that name the Contact only by BSUID", async () => {
  await text(ana, anaBsuid, -10);
  // None carries a phone, so the platform cannot file them yet.
  await deliver(
    textMessageChange({
      phoneNumberId,
      wamid: wamid(),
      from: null,
      bsuid: anaBsuid,
      body: "segredo",
      timestamp: at(-5),
    }),
    systemMessageChange({
      phoneNumberId,
      wamid: wamid(),
      from: null,
      previousBsuid: anaBsuid,
      bsuid: "BR.new",
      timestamp: at(-4),
    }),
    textMessageChange({
      phoneNumberId,
      wamid: wamid(),
      from: null,
      bsuid: "BR.someone",
      body: "de outra pessoa",
      timestamp: at(-5),
    }),
  );
  await remove(ana);
  const payloads = (await db.select().from(inboxEvent)).map(({ payload }) =>
    JSON.stringify(payload),
  );
  expect(payloads).toHaveLength(4);
  expect(payloads.filter((payload) => payload === '{"erased":true}')).toHaveLength(3);
  expect(payloads.some((payload) => payload.includes("segredo"))).toBe(false);
  expect(payloads.some((payload) => payload.includes("de outra pessoa"))).toBe(true);
});

test("deleting one Tenant's Contact keeps another Tenant's events with the same BSUID", async () => {
  await text(ana, anaBsuid, -10);
  await deliver(
    textMessageChange({ phoneNumberId: "301", wamid: wamid(), from: ana, bsuid: anaBsuid }),
  );
  await remove(ana);
  const kept = await db.select().from(inboxEvent).where(eq(inboxEvent.phoneNumberId, "301"));
  expect(kept[0].contactBsuid).toBe(anaBsuid);
});
