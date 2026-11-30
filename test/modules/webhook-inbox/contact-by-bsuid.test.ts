import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import type { Database } from "@/db/database";
import {
  channel,
  contact,
  contactDeletion,
  contactFormerAddress,
  conversation,
  inboxEvent,
  member,
  message,
  messageChange,
  organization,
  user,
} from "@/db/schema";
import { resolveChannelPhoneNumber, type ChannelRoute } from "@/modules/channels";
import {
  createConversationRepository,
  createHandoffControls,
  createReplyService,
  deleteContact,
  readBotEligibility,
} from "@/modules/conversations";
import { resolveTenantScope, type TenantScope } from "@/modules/tenancy";
import { createWebhookInbox } from "@/modules/webhook-inbox";
import { createTestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { createTestJobQueue } from "@/test/support/job-queue";
import {
  contactSyncChange,
  historyChange,
  messageEchoChange,
  metaAppSecret,
  metaDelivery,
  referencingChange,
  signMetaDelivery,
  systemMessageChange,
  textMessageChange,
} from "@/test/support/meta-webhook";
import { createTestNotifier } from "@/test/support/notifier";
import { createTestWhatsAppSender } from "@/test/support/whatsapp-sender";

let db: Database;
let owner: TenantScope;
let route: ChannelRoute;
let inbox: ReturnType<typeof createWebhookInbox>;
let sender: ReturnType<typeof createTestWhatsAppSender>;
let sequence = 0;
const clock = createTestClock(new Date("2026-12-01T12:00:00Z"));
const notifier = createTestNotifier();
const queue = createTestJobQueue();
const phoneNumberId = "300";
const phone = "5511988887777";
const newPhone = "5511977776666";
const bsuid = "BR.1001";
const newBsuid = "BR.2002";
const wamid = () => `wamid.by.${++sequence}`;
const at = (minutes: number) => String(clock.now().getTime() / 1000 + minutes * 60);

type Change = Parameters<typeof metaDelivery>[0];
// Stores each event without running it, so a test can choose the order.
const store = async (change: Change) => {
  const body = metaDelivery(change);
  await inbox.receive({ body, signature: signMetaDelivery(body) });
  const jobs = queue.take();
  return async () => {
    for (const job of jobs) await inbox.process(job.inboxEventId);
  };
};
const deliver = async (...changes: Change[]) => {
  for (const change of changes) await (await store(change))();
};
const textFrom = (
  from: string | null,
  id: string | undefined,
  minutes = 0,
  extra: { name?: string; body?: string; username?: string } = {},
) =>
  textMessageChange({
    phoneNumberId,
    wamid: wamid(),
    from,
    bsuid: id,
    timestamp: at(minutes),
    ...extra,
  });
const changedNumber = (minutes = 0, shared: string | null = null, previous: string = bsuid) =>
  systemMessageChange({
    phoneNumberId,
    wamid: wamid(),
    from: shared ? phone : null,
    previousBsuid: previous,
    bsuid: newBsuid,
    timestamp: at(minutes),
  });
const contacts = () =>
  db
    .select({ phone: contact.phone, bsuid: contact.bsuid })
    .from(contact)
    .orderBy(asc(contact.createdAt), asc(contact.id));
const onlyContact = async () => {
  const found = await db.select().from(contact);
  expect(found).toHaveLength(1);
  return found[0];
};
const contactWith = async (address: string) =>
  (await db.select().from(contact)).find((row) => row.phone === address || row.bsuid === address)!;
const conversationOf = async (contactId: string) =>
  (await db.select().from(conversation).where(eq(conversation.contactId, contactId)))[0];
const repository = () => createConversationRepository(db, owner);
const remove = (contactId: string) =>
  deleteContact({ db, scope: owner, clock, notifier, contactId });
const reply = (conversationId: string) =>
  createReplyService({ db, clock, notifier, getSender: () => sender }).sendReply(owner, {
    conversationId,
    text: "Abrimos sim.",
  });

beforeAll(async () => {
  db = await createTestDatabase();
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.com" });
  await db.insert(organization).values({ id: "tenant", name: "Tenant", slug: "tenant" });
  await db.insert(channel).values({
    id: "channel",
    tenantId: "tenant",
    wabaId: "200",
    phoneNumberId,
    displayPhoneNumber: "+5511999990000",
    credential: { keyVersion: "v1", iv: "", ciphertext: "", tag: "" },
    subscriptionFields: [],
    subscriptionStatus: "subscribed",
    botEnabled: true,
  });
  await db.insert(member).values({ organizationId: "tenant", userId: "owner", role: "owner" });
  owner = (await resolveTenantScope(db, { userId: "owner" }))!;
  route = (await resolveChannelPhoneNumber(db, phoneNumberId))!;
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
  sender = createTestWhatsAppSender();
});

describe("a Contact whose phone is hidden", () => {
  test("is created by its first message and found by the next", async () => {
    await deliver(textFrom(null, bsuid, 0, { name: "Ana" }), textFrom(null, bsuid, 1));
    expect(await onlyContact()).toMatchObject({ phone: null, bsuid, profileName: "Maria Teste" });
    expect(await db.select().from(message)).toHaveLength(2);
  });

  test("who hides it later keeps their Conversation", async () => {
    await deliver(textFrom(phone, bsuid), textFrom(null, bsuid, 1));
    expect(await contacts()).toEqual([{ phone, bsuid }]);
    expect(await db.select().from(conversation)).toHaveLength(1);
  });

  test("who shows it later gains it", async () => {
    await deliver(textFrom(null, bsuid), textFrom(phone, bsuid, 1));
    expect(await contacts()).toEqual([{ phone, bsuid }]);
    expect(await db.select().from(message)).toHaveLength(2);
  });

  test("an older event with the phone does not replace what a newer one told", async () => {
    await deliver(textFrom(null, bsuid, 5), textFrom(phone, bsuid, 1));
    expect(await contacts()).toEqual([{ phone: null, bsuid }]);
  });

  test("an app echo hands off, and creates the Contact if it is new", async () => {
    await deliver(
      textFrom(null, bsuid),
      messageEchoChange({ phoneNumberId, wamid: wamid(), to: null, bsuid, timestamp: at(1) }),
      messageEchoChange({
        phoneNumberId,
        wamid: wamid(),
        to: null,
        bsuid: newBsuid,
        timestamp: at(1),
      }),
    );
    const { id } = await contactWith(bsuid);
    expect(await conversationOf(id)).toMatchObject({ owner: "team", handoffReason: "app_reply" });
    expect(await contactWith(newBsuid)).toMatchObject({ phone: null });
  });

  test("edits and revokes apply to their messages", async () => {
    const original = textFrom(null, bsuid, 0);
    await deliver(original);
    const [{ wamid: originalWamid, conversationId }] = await db.select().from(message);
    await deliver(
      referencingChange({
        phoneNumberId,
        wamid: wamid(),
        originalWamid: originalWamid!,
        type: "edit",
        phone: null,
        bsuid,
        timestamp: at(1),
      }),
    );
    const shown = await repository().listMessages(conversationId);
    expect(shown!.messages[0].text).toBe("Olá, editado");
  });

  test("imported history tells their messages from the business's", async () => {
    await deliver(
      historyChange({
        phoneNumberId,
        threads: [
          {
            id: null,
            bsuid,
            messages: [
              { wamid: wamid(), from: null, timestamp: at(-9), body: "Oi" },
              { wamid: wamid(), from: "5511999990000", timestamp: at(-8), body: "Olá!" },
            ],
          },
        ],
      }),
    );
    const { id } = await onlyContact();
    const { messages } = (await repository().listMessages((await conversationOf(id)).id))!;
    expect(messages.map(({ direction, text }) => ({ direction, text }))).toEqual([
      { direction: "inbound", text: "Oi" },
      { direction: "outbound", text: "Olá!" },
    ]);
  });

  test("an app contact names them by BSUID", async () => {
    await deliver(
      textFrom(null, bsuid),
      contactSyncChange({
        phoneNumberId,
        contacts: [{ phone: null, bsuid, fullName: "Ana Souza", timestamp: at(1) }],
      }),
    );
    expect(await onlyContact()).toMatchObject({ appName: "Ana Souza" });
  });

  test("an event with neither address is still unreadable", async () => {
    await deliver(textFrom(null, undefined), textFrom(null, "not a bsuid"));
    expect(await db.select().from(contact)).toEqual([]);
    const reasons = await db.select({ reason: inboxEvent.ignoredReason }).from(inboxEvent);
    expect(reasons).toEqual([{ reason: "unsupported_event" }, { reason: "unsupported_event" }]);
  });

  test("a Member's reply goes to the BSUID, and to the phone of who has one", async () => {
    await deliver(textFrom(null, bsuid), textFrom(phone, newBsuid));
    expect(await reply((await conversationOf((await contactWith(bsuid)).id)).id)).toEqual({
      ok: true,
    });
    await reply((await conversationOf((await contactWith(phone)).id)).id);
    expect(sender.sent[0]).toMatchObject({ recipient: bsuid });
    expect(sender.sent[0]).not.toHaveProperty("to");
    expect(sender.sent[1]).toMatchObject({ to: phone });
    expect(sender.sent[1]).not.toHaveProperty("recipient");
  });

  test("Members never see the BSUID, nor find anyone by it", async () => {
    await deliver(textFrom(null, bsuid));
    const { conversations } = await repository().listConversations();
    const opened = await repository().getConversation(conversations[0].id);
    expect(JSON.stringify([conversations, opened])).not.toContain(bsuid);
    const found = await repository().listConversations({ search: "1001" });
    expect(found.conversations).toEqual([]);
  });

  test("deletion erases and bars them by BSUID", async () => {
    await deliver(textFrom(null, bsuid, -10, { body: "segredo" }));
    const late = await store(textFrom(null, bsuid, -5));
    expect(await remove((await onlyContact()).id)).toEqual({ ok: true });
    await late();
    await deliver(textFrom(null, bsuid, -4));
    expect(await contacts()).toEqual([]);
    const payloads = await db.select({ payload: inboxEvent.payload }).from(inboxEvent);
    expect(JSON.stringify(payloads)).not.toContain("segredo");
    clock.advance(60_000);
    await deliver(textFrom(null, bsuid));
    expect(await contacts()).toEqual([{ phone: null, bsuid }]);
  });

  test("deletion erases an edit whose message never arrived", async () => {
    await deliver(
      textFrom(null, bsuid, -10),
      referencingChange({
        phoneNumberId,
        wamid: wamid(),
        originalWamid: "wamid.never",
        type: "edit",
        phone: null,
        bsuid,
        timestamp: at(-9),
      }),
    );
    expect(await db.select().from(messageChange)).toHaveLength(1);
    await remove((await onlyContact()).id);
    expect(await db.select().from(messageChange)).toEqual([]);
  });
});

describe("the username", () => {
  test("is stored, shown and searched, with or without @", async () => {
    await deliver(textFrom(null, bsuid, 0, { username: "maria.silva" }));
    for (const search of ["maria.silva", "@maria", "MARIA.S"]) {
      const { conversations } = await repository().listConversations({ search });
      expect(conversations[0]?.contact).toMatchObject({ username: "maria.silva", phone: null });
    }
    const other = await repository().listConversations({ search: "@joao" });
    expect(other.conversations).toEqual([]);
    const at = await repository().listConversations({ search: "@" });
    expect(at.conversations).toEqual([]);
  });

  test("follows the latest message, and goes when the person has none", async () => {
    await deliver(
      textFrom(phone, bsuid, 5, { username: "nova" }),
      textFrom(phone, bsuid, 1, { username: "antiga" }),
    );
    expect(await onlyContact()).toMatchObject({ username: "nova" });
    await deliver(textFrom(phone, bsuid, 6));
    expect(await onlyContact()).toMatchObject({ username: null });
  });

  test("stays when an event without a profile says nothing about it", async () => {
    await deliver(
      textFrom(null, bsuid, 0, { username: "maria" }),
      messageEchoChange({ phoneNumberId, wamid: wamid(), to: null, bsuid, timestamp: at(1) }),
    );
    expect(await onlyContact()).toMatchObject({ username: "maria" });
  });
});

describe("a changed number", () => {
  test("is the same Contact with the new phone, when Meta shares it", async () => {
    await deliver(
      textFrom(phone, bsuid),
      changedNumber(1, newPhone),
      textFrom(newPhone, newBsuid, 2),
    );
    expect(await contacts()).toEqual([{ phone: newPhone, bsuid: newBsuid }]);
    expect(await db.select().from(message)).toHaveLength(2);
  });

  test("without the new phone clears the old one, and replies go to the new BSUID", async () => {
    await deliver(textFrom(phone, bsuid), changedNumber(1));
    expect(await contacts()).toEqual([{ phone: null, bsuid: newBsuid }]);
    await reply((await conversationOf((await onlyContact()).id)).id);
    expect(sender.sent[0]).toMatchObject({ recipient: newBsuid });
  });

  test("stores no message, hands off nothing and repeats as a no-op", async () => {
    const notice = changedNumber(1);
    await deliver(textFrom(phone, bsuid), notice);
    const run = await store({ ...notice, value: { ...notice.value } });
    await run();
    expect(await db.select().from(message)).toHaveLength(1);
    expect(await conversationOf((await onlyContact()).id)).toMatchObject({ owner: "bot" });
  });

  test("changes nothing when a Contact already has the new BSUID or phone", async () => {
    await deliver(textFrom(phone, bsuid), textFrom(null, newBsuid), changedNumber(1));
    expect(await contacts()).toEqual([
      { phone, bsuid },
      { phone: null, bsuid: newBsuid },
    ]);
    await db.delete(contact);
    await deliver(
      textFrom(phone, bsuid),
      textFrom(newPhone, undefined),
      changedNumber(1, newPhone),
    );
    expect(await contacts()).toEqual([
      { phone, bsuid },
      { phone: newPhone, bsuid: null },
    ]);
  });

  test("of someone unknown changes nothing and is not unreadable", async () => {
    await deliver(changedNumber());
    expect(await contacts()).toEqual([]);
    const [event] = await db.select().from(inboxEvent);
    expect(event.ignoredReason).toBe("known_event");
  });

  test("older than the stored BSUID changes nothing", async () => {
    await deliver(textFrom(phone, bsuid, 5), changedNumber(1));
    expect(await contacts()).toEqual([{ phone, bsuid }]);
  });

  test("a message from before it, processed late, reaches the same Contact", async () => {
    await deliver(textFrom(phone, bsuid, -10));
    const late = await store(textFrom(phone, bsuid, -5));
    await deliver(changedNumber(-1));
    await late();
    expect(await contacts()).toEqual([{ phone: null, bsuid: newBsuid }]);
    expect(await db.select().from(message)).toHaveLength(2);
  });

  test("a message from the old number between the change and its notice tells nothing new", async () => {
    await deliver(textFrom(phone, bsuid, -10));
    const late = await store(textFrom(phone, bsuid, -2));
    // Changed five minutes ago, but the platform only hears of it now.
    await deliver(changedNumber(-5));
    await late();
    expect(await contacts()).toEqual([{ phone: null, bsuid: newBsuid }]);
    expect(await db.select().from(message)).toHaveLength(2);
  });

  test("the old number, when someone else gets it, is a new Contact", async () => {
    await deliver(textFrom(phone, bsuid, -10), changedNumber(-5));
    clock.advance(60 * 60_000);
    await deliver(textFrom(phone, "BR.3003"));
    expect(await contacts()).toEqual([
      { phone: null, bsuid: newBsuid },
      { phone, bsuid: "BR.3003" },
    ]);
  });

  test("deletion erases and bars the old addresses, but not their next owner", async () => {
    await deliver(textFrom(phone, bsuid, -10, { body: "segredo antigo" }), changedNumber(-5));
    const { id } = await onlyContact();
    clock.advance(60 * 60_000);
    await deliver(textFrom(phone, "BR.3003", 0, { body: "de outra pessoa" }));
    const pending = await store(textFrom(phone, "BR.3003", 0, { body: "ainda na fila" }));
    clock.advance(60_000);
    expect(await remove(id)).toEqual({ ok: true });
    await pending();
    const payloads = JSON.stringify(await db.select().from(inboxEvent));
    expect(payloads).not.toContain("segredo antigo");
    expect(payloads).not.toContain(newBsuid);
    expect(payloads).toContain("de outra pessoa");
    expect(await contacts()).toEqual([{ phone, bsuid: "BR.3003" }]);
    expect(await db.select().from(message)).toHaveLength(2);
    // What the deleted Contact sent from the old number stays barred.
    await deliver(textFrom(phone, bsuid, -120));
    expect(await db.select().from(message)).toHaveLength(2);
    expect(await db.select().from(contactFormerAddress)).toEqual([]);
  });

  test("deletion keeps edits sent under an address after it was given up", async () => {
    await deliver(textFrom(phone, bsuid, -10), changedNumber(-5));
    const { id } = await onlyContact();
    clock.advance(60 * 60_000);
    await deliver(
      textFrom(phone, "BR.3003"),
      referencingChange({
        phoneNumberId,
        wamid: wamid(),
        originalWamid: "wamid.later",
        type: "edit",
        phone,
        bsuid: "BR.3003",
        timestamp: at(0),
      }),
    );
    clock.advance(60_000);
    await remove(id);
    expect(await db.select().from(messageChange)).toHaveLength(1);
  });
});

describe("a Contact left with no address", () => {
  // Known by phone, then by BSUID alone, then seen to be one person.
  const orphan = async () => {
    await deliver(textFrom(phone, undefined, -10), textFrom(null, bsuid, -9, { body: "segredo" }));
    const left = await contactWith(bsuid);
    await db
      .update(conversation)
      .set({ owner: "bot", waiting: true, handoffReason: "no_answer" })
      .where(eq(conversation.contactId, left.id));
    await deliver(textFrom(phone, bsuid, -8, { body: "agora com número" }));
    return { left, conversationId: (await conversationOf(left.id)).id };
  };

  test("keeps its history, leaves the waiting list and takes no new message", async () => {
    const { left, conversationId } = await orphan();
    expect(await contacts()).toEqual([
      { phone, bsuid },
      { phone: null, bsuid: null },
    ]);
    expect(await conversationOf(left.id)).toMatchObject({ waiting: false });
    await deliver(textFrom(null, bsuid, -7));
    expect((await repository().listMessages(conversationId))!.messages).toHaveLength(1);
    const { id } = await contactWith(phone);
    const other = (await conversationOf(id)).id;
    expect((await repository().listMessages(other))!.messages).toHaveLength(3);
  });

  test("is read-only: no reply, no Assumir and no Bot", async () => {
    const { conversationId } = await orphan();
    expect(await reply(conversationId)).toEqual({ ok: false, error: "unreachable" });
    expect(sender.attempts).toBe(0);
    const controls = createHandoffControls({ db, clock, notifier });
    expect(await controls.takeOver(owner, conversationId)).toEqual({
      ok: false,
      error: "unreachable",
    });
    expect(await repository().getConversation(conversationId)).toMatchObject({
      reachable: false,
      waiting: false,
    });
    const eligibility = await readBotEligibility(db, route, conversationId, clock.now());
    expect(eligibility).toMatchObject({ eligible: false });
    const other = await conversationOf((await contactWith(phone)).id);
    expect(await repository().getConversation(other.id)).toMatchObject({ reachable: true });
    expect(await readBotEligibility(db, route, other.id, clock.now())).toMatchObject({
      eligible: true,
    });
  });

  test("its deletion erases what came before and nothing of the other's", async () => {
    const { left } = await orphan();
    clock.advance(60_000);
    const pending = await store(textFrom(phone, bsuid, 0, { body: "depois" }));
    clock.advance(60_000);
    await remove(left.id);
    await pending();
    const payloads = JSON.stringify(await db.select().from(inboxEvent));
    expect(payloads).not.toContain("segredo");
    expect(payloads).toContain("depois");
    expect(await contacts()).toEqual([{ phone, bsuid }]);
    expect(await db.select().from(message)).toHaveLength(3);
    await deliver(textFrom(null, bsuid, 0));
    expect(await db.select().from(message)).toHaveLength(4);
  });

  test("its deletion does not lower the barrier of the other's", async () => {
    const { left } = await orphan();
    clock.advance(60_000);
    const late = await store(textFrom(null, bsuid, 0));
    clock.advance(60_000);
    await remove((await contactWith(phone)).id);
    await remove(left.id);
    await late();
    await deliver(textFrom(null, bsuid, -1));
    expect(await contacts()).toEqual([]);
  });

  test("deleting one that never had an address erases nobody's events", async () => {
    await deliver(textFrom(phone, bsuid, 0, { body: "de outra pessoa" }));
    await db.insert(contact).values({ id: "nobody", tenantId: "tenant", phone: null });
    expect(await remove("nobody")).toEqual({ ok: true });
    expect(JSON.stringify(await db.select().from(inboxEvent))).toContain("de outra pessoa");
  });

  test("a newer holder of the BSUID keeps it, and nobody is left without an address", async () => {
    await deliver(
      textFrom(null, bsuid, 5),
      textFrom(phone, undefined, 0),
      textFrom(phone, bsuid, 1),
    );
    expect(await contacts()).toEqual([
      { phone: null, bsuid },
      { phone, bsuid: null },
    ]);
  });
});
