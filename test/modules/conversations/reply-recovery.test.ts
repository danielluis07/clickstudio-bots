import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { Database } from "@/db/database";
import { channel, contact, conversation, member, message, organization, user } from "@/db/schema";
import { resolveChannelPhoneNumber, type ChannelRoute } from "@/modules/channels";
import {
  createConversationRepository,
  failUnansweredReplies,
  recordInboundTextMessage,
  recordMessageEcho,
  recordSentWamid,
  replyAnswerDeadlineMs,
} from "@/modules/conversations";
import { resolveTenantScope, type TenantScope } from "@/modules/tenancy";
import { credentialCheckTimeoutMs, metaTimeoutMs } from "@/platform/whatsapp";
import { createTestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { createTestNotifier, type TestNotifier } from "@/test/support/notifier";

let db: Database;
let ana: TenantScope;
let otto: TenantScope;
let route: ChannelRoute;
let otherRoute: ChannelRoute;
let notifier: TestNotifier;
let sequence = 0;
const clock = createTestClock();
const repliedAt = new Date("2026-10-21T10:00:00Z");

const receive = async (to: ChannelRoute, scope: TenantScope) => {
  await recordInboundTextMessage(db, to, {
    wamid: `wamid.IN${++sequence}`,
    from: "5511988887777",
    profileName: "Ana",
    text: "Oi",
    sentAt: new Date("2026-10-21T09:00:00Z"),
  });
  const { conversations } = await createConversationRepository(db, scope).listConversations();
  return conversations[0]!.id;
};

// What a function stopped before recording Meta's answer leaves behind.
const leavePending = async (
  scope: TenantScope,
  conversationId: string,
  text: string,
  sentAt = repliedAt,
) =>
  (await createConversationRepository(db, scope).insertPendingReply(conversationId, {
    text,
    sentAt,
  }))!.id;

const statuses = async (conversationId: string) => {
  const rows = await db
    .select({ text: message.text, status: message.status, direction: message.direction })
    .from(message)
    .where(eq(message.conversationId, conversationId));
  return Object.fromEntries(
    rows
      .filter(({ direction }) => direction === "outbound")
      .map(({ text, status }) => [text, status]),
  );
};

const sweepAt = (time: string) => {
  clock.set(new Date(time));
  return failUnansweredReplies({ db, clock, notifier });
};

beforeAll(async () => {
  db = await createTestDatabase();
  for (const [id, phoneNumberId] of [
    ["a", "300"],
    ["b", "301"],
  ] as const) {
    await db.insert(user).values({ id, name: id, email: `${id}@example.com` });
    await db.insert(organization).values({ id: `tenant-${id}`, name: id, slug: id });
    await db.insert(member).values({ organizationId: `tenant-${id}`, userId: id, role: "owner" });
    await db.insert(channel).values({
      id: `channel-${id}`,
      tenantId: `tenant-${id}`,
      wabaId: `waba-${id}`,
      phoneNumberId,
      displayPhoneNumber: "+55 11 99999-0000",
      credential: { keyVersion: "v1", iv: "", ciphertext: "", tag: "" },
      subscriptionFields: [],
    });
  }
  ana = (await resolveTenantScope(db, { userId: "a" }))!;
  otto = (await resolveTenantScope(db, { userId: "b" }))!;
  route = (await resolveChannelPhoneNumber(db, "300"))!;
  otherRoute = (await resolveChannelPhoneNumber(db, "301"))!;
});

afterAll(() => closeTestDatabase(db));

beforeEach(async () => {
  await db.update(organization).set({ canceledAt: null });
  await db.delete(message);
  await db.delete(conversation);
  await db.delete(contact);
  notifier = createTestNotifier();
});

test("a dashboard reply Meta never answered fails two minutes after it was sent", async () => {
  const conversationId = await receive(route, ana);
  await leavePending(ana, conversationId, "Já respondo");

  await sweepAt("2026-10-21T10:01:59.999Z");
  expect(await statuses(conversationId)).toEqual({ "Já respondo": "pending" });
  expect(notifier.pings).toEqual([]);

  await sweepAt("2026-10-21T10:02:00Z");
  expect(await statuses(conversationId)).toEqual({ "Já respondo": "failed" });
  expect(notifier.pings).toEqual([{ tenantId: "tenant-a", ping: { conversationId } }]);

  // Settled once: the next sweep finds nothing.
  await sweepAt("2026-10-21T10:30:00Z");
  expect(notifier.pings).toHaveLength(1);
});

test("a reply Meta answered keeps waiting for its delivery status", async () => {
  const conversationId = await receive(route, ana);
  const id = await leavePending(ana, conversationId, "Enviada");
  await db.transaction((tx) => recordSentWamid(tx, ana, id, "wamid.OUT"));

  await sweepAt("2026-10-21T11:00:00Z");

  expect(await statuses(conversationId)).toEqual({ Enviada: "pending" });
  expect(notifier.pings).toEqual([]);
});

test("each Tenant's replies are settled, and only its own inbox is pinged", async () => {
  const first = await receive(route, ana);
  const second = await receive(otherRoute, otto);
  await leavePending(ana, first, "De A");
  await leavePending(otto, second, "De B", new Date("2026-10-21T10:00:01Z"));

  await sweepAt("2026-10-21T10:30:00Z");

  expect(await statuses(first)).toEqual({ "De A": "failed" });
  expect(await statuses(second)).toEqual({ "De B": "failed" });
  expect(notifier.pings).toEqual([
    { tenantId: "tenant-a", ping: { conversationId: first } },
    { tenantId: "tenant-b", ping: { conversationId: second } },
  ]);
});

test("a canceled Tenant's older replies do not fill the batch", async () => {
  const canceled = await receive(otherRoute, otto);
  const active = await receive(route, ana);
  for (let index = 0; index < 100; index++)
    await leavePending(otto, canceled, `Antiga ${index}`, new Date("2026-10-21T09:30:00Z"));
  await leavePending(ana, active, "Já respondo");
  await db
    .update(organization)
    .set({ canceledAt: repliedAt })
    .where(eq(organization.id, "tenant-b"));

  await sweepAt("2026-10-21T10:30:00Z");

  expect(await statuses(active)).toEqual({ "Já respondo": "failed" });
  expect(new Set(Object.values(await statuses(canceled)))).toEqual(new Set(["pending"]));
});

test("one sweep settles the 100 oldest, and the next one the rest", async () => {
  const conversationId = await receive(route, ana);
  await leavePending(ana, conversationId, "Mais nova", new Date("2026-10-21T10:00:01Z"));
  for (let index = 0; index < 100; index++)
    await leavePending(ana, conversationId, `Resposta ${index}`);

  await sweepAt("2026-10-21T10:30:00Z");
  const left = Object.entries(await statuses(conversationId)).filter(
    ([, status]) => status === "pending",
  );
  expect(left).toEqual([["Mais nova", "pending"]]);

  await sweepAt("2026-10-21T11:00:00Z");
  expect((await statuses(conversationId))["Mais nova"]).toBe("failed");
});

// An echo is unresolved only while a Bot reply awaits Meta's answer. Settling
// it here would lose the app reply's Handoff if the Bot's send then succeeded.
test("an echo waiting for a Bot reply still hands off after a dashboard reply is settled", async () => {
  const conversationId = await receive(route, ana);
  await leavePending(ana, conversationId, "Já respondo");
  const repository = createConversationRepository(db, ana);
  // The Conversation went back to the Bot, whose reply is in flight.
  await db
    .update(conversation)
    .set({ owner: "bot", waiting: false, handoffReason: null })
    .where(eq(conversation.id, conversationId));
  const [botReply] = await db
    .insert(message)
    .values({
      tenantId: "tenant-a",
      conversationId,
      direction: "outbound",
      origin: "bot",
      status: "pending",
      type: "text",
      text: "Olá!",
      sentAt: new Date("2026-10-21T10:29:59Z"),
    })
    .returning({ id: message.id });
  await recordMessageEcho(db, route, {
    wamid: "wamid.APP",
    to: "5511988887777",
    type: "text",
    text: "Pelo app",
    sentAt: new Date("2026-10-21T10:29:59Z"),
  });

  await sweepAt("2026-10-21T10:30:00Z");
  expect(await statuses(conversationId)).toMatchObject({
    "Já respondo": "failed",
    "Olá!": "pending",
  });
  expect((await repository.getConversation(conversationId))?.owner).toBe("bot");

  await db.transaction((tx) => recordSentWamid(tx, route, botReply!.id, "wamid.BOT"));
  expect(await repository.getConversation(conversationId)).toMatchObject({
    owner: "team",
    handoffReason: "app_reply",
  });
});

test("the tRPC route's time limit fits Meta's answer and ends well before a reply is settled", () => {
  // Read as Next.js reads it: importing the route would build the real services.
  const source = readFileSync(
    new URL("../../../app/api/trpc/[trpc]/route.ts", import.meta.url),
    "utf8",
  );
  const seconds = source.match(/^export const maxDuration = (\d+);\r?$/m)?.[1];
  if (!seconds) throw new Error("the tRPC route must export a literal maxDuration");
  expect(metaTimeoutMs + credentialCheckTimeoutMs).toBeLessThan(Number(seconds) * 1_000);
  // The margin: a commit already on its way, and clock skew between functions.
  expect(Number(seconds) * 1_000 + 30_000).toBeLessThanOrEqual(replyAnswerDeadlineMs);
});
