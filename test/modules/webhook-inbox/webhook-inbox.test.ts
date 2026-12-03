import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import type { Database } from "@/db/database";
import {
  channel,
  contact,
  conversation,
  inboxEvent,
  member,
  message,
  messageChange,
  organization,
  user,
} from "@/db/schema";
import { createConversationRepository, createReplyService } from "@/modules/conversations";
import { resolveTenantScope, type TenantScope } from "@/modules/tenancy";
import { createWebhookInbox } from "@/modules/webhook-inbox";
import type { Diagnostic } from "@/platform/diagnostics";
import { createTestInboxBot } from "@/test/support/bot";
import { createTestClock } from "@/test/support/clock";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { createTestJobQueue, type TestJobQueue } from "@/test/support/job-queue";
import { createTestWhatsAppSender } from "@/test/support/whatsapp-sender";
import { createTestNotifier, type TestNotifier } from "@/test/support/notifier";
import {
  accountUpdateDelivery,
  contactSyncChange,
  historyChange,
  messageEchoChange,
  metaAppSecret,
  metaDelivery,
  reactionChange,
  referencingChange,
  signMetaDelivery,
  statusChange,
  systemMessageChange,
  textMessageChange,
} from "@/test/support/meta-webhook";
import { testChannel } from "@/test/support/tenants";

let db: Database;
let tenantA: TenantScope;
let tenantB: TenantScope;
let queue: TestJobQueue;
let notifier: TestNotifier;
let inbox: ReturnType<typeof createWebhookInbox>;
const clock = createTestClock(new Date("2026-10-20T12:00:00Z"));

const receive = (body: string) => inbox.receive({ body, signature: signMetaDelivery(body) });

// Delivers every enqueued job, as QStash would.
const runJobs = async () => {
  for (const job of queue.take()) await inbox.process(job.inboxEventId);
};

const conversationsOf = async (scope: TenantScope) => {
  const repository = createConversationRepository(db, scope);
  return Promise.all(
    (await repository.listConversations()).conversations.map(
      async ({ id, channelId, contact }) => ({
        id,
        channelId,
        contactPhone: contact.phone,
        contactProfileName: contact.profileName,
        messages: (await repository.listMessages(id))!.messages,
      }),
    ),
  );
};

afterAll(() => closeTestDatabase(db));

beforeAll(async () => {
  db = await createTestDatabase();
  await db.insert(user).values([
    { id: "owner-a", name: "Owner A", email: "a@example.com" },
    { id: "owner-b", name: "Owner B", email: "b@example.com" },
  ]);
  await db.insert(organization).values([
    { id: "tenant-a", name: "Tenant A", slug: "a" },
    { id: "tenant-b", name: "Tenant B", slug: "b" },
  ]);
  await db.insert(member).values([
    { organizationId: "tenant-a", userId: "owner-a", role: "owner" },
    { organizationId: "tenant-b", userId: "owner-b", role: "owner" },
  ]);
  await db.insert(channel).values([
    testChannel({
      id: "channel-a",
      tenantId: "tenant-a",
      wabaId: "200",
      phoneNumberId: "300",
    }),
    testChannel({
      id: "channel-b",
      tenantId: "tenant-b",
      wabaId: "201",
      phoneNumberId: "301",
      displayPhoneNumber: "+55 11 99999-0001",
    }),
  ]);
  tenantA = (await resolveTenantScope(db, { userId: "owner-a" }))!;
  tenantB = (await resolveTenantScope(db, { userId: "owner-b" }))!;
});

beforeEach(async () => {
  await db.delete(message);
  await db.delete(messageChange);
  await db.delete(conversation);
  await db.delete(contact);
  await db.delete(inboxEvent);
  queue = createTestJobQueue();
  notifier = createTestNotifier();
  inbox = createWebhookInbox({ db, clock, queue, notifier, appSecret: metaAppSecret });
});

describe("Webhook inbox", () => {
  test("a committed inbound message publishes only its Conversation id to its Tenant", async () => {
    await receive(
      metaDelivery(
        textMessageChange({ phoneNumberId: "300", wamid: "wamid.PING", body: "Conteúdo privado" }),
      ),
    );
    expect(notifier.pings).toEqual([]);
    await runJobs();

    const [found] = await conversationsOf(tenantA);
    expect(notifier.pings).toEqual([{ tenantId: "tenant-a", ping: { conversationId: found.id } }]);
    expect(found.messages[0].text).toBe("Conteúdo privado");
  });

  test("a failed ping still settles the event and enqueues one Bot job", async () => {
    const bot = createTestInboxBot();
    const logged: Diagnostic[] = [];
    inbox = createWebhookInbox({
      db,
      clock,
      queue,
      notifier,
      appSecret: metaAppSecret,
      bot,
      diagnostics: { log: (entry) => logged.push(entry), alert: async () => {} },
    });
    await receive(metaDelivery(textMessageChange({ phoneNumberId: "300", wamid: "wamid.RETRY" })));
    const [job] = queue.take();
    notifier.failNext();
    expect(await inbox.process(job.inboxEventId)).toEqual({ ok: true, status: "processed" });
    // A duplicate delivery finds it settled and enqueues nothing more.
    expect(await inbox.process(job.inboxEventId)).toEqual({ ok: true, status: "processed" });

    const [found] = await conversationsOf(tenantA);
    expect(found.messages).toHaveLength(1);
    expect(bot.enqueued).toEqual([found.id]);
    expect(notifier.pings).toEqual([]);
    expect(logged).toEqual([
      expect.objectContaining({
        kind: "notification_failed",
        tenantId: "tenant-a",
        conversationId: found.id,
      }),
    ]);
    expect(
      await db
        .select({ status: inboxEvent.status, failedAt: inboxEvent.failedAt })
        .from(inboxEvent)
        .where(eq(inboxEvent.id, job.inboxEventId)),
    ).toEqual([{ status: "processed", failedAt: null }]);
  });

  test("app replies and their delivery statuses notify only their Conversation's Tenant", async () => {
    await receive(
      metaDelivery(messageEchoChange({ phoneNumberId: "301", wamid: "wamid.APP-PING" })),
    );
    await runJobs();
    const [found] = await conversationsOf(tenantB);
    expect(notifier.pings).toEqual([{ tenantId: "tenant-b", ping: { conversationId: found.id } }]);

    notifier.pings.length = 0;
    await receive(
      metaDelivery(statusChange({ phoneNumberId: "301", wamid: "wamid.APP-PING", status: "read" })),
    );
    const [job] = queue.take();
    expect(await inbox.process(job.inboxEventId)).toEqual({ ok: true, status: "processed" });
    expect(notifier.pings).toEqual([{ tenantId: "tenant-b", ping: { conversationId: found.id } }]);
    expect((await conversationsOf(tenantB))[0].messages[0].status).toBe("read");
  });

  test("a signed text message becomes one Contact, one Conversation and one message", async () => {
    const delivery = metaDelivery(
      textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1", body: "Olá!" }),
    );

    expect(await receive(delivery)).toEqual({ ok: true });
    await runJobs();

    expect(await conversationsOf(tenantA)).toEqual([
      {
        id: expect.any(String),
        channelId: "channel-a",
        contactPhone: "5511988887777",
        contactProfileName: "Maria Teste",
        messages: [
          {
            id: expect.any(String),
            wamid: "wamid.A1",
            direction: "inbound",
            origin: "contact",
            authorName: null,
            status: null,
            failureCode: null,
            type: "text",
            text: "Olá!",
            sentAt: new Date("2026-10-20T12:00:00Z"),
            imported: false,
            editedAt: null,
            revokedAt: null,
          },
        ],
      },
    ]);
    expect(await conversationsOf(tenantB)).toEqual([]);
  });

  test("replaying a delivery, or an event inside another batch, creates no duplicates", async () => {
    const first = textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1" });
    await receive(metaDelivery(first));
    await runJobs();
    const stored = await conversationsOf(tenantA);

    expect(await receive(metaDelivery(first))).toEqual({ ok: true });
    expect(queue.take()).toEqual([]);

    // Meta may batch the same message with new events about it. Each status
    // refers to the same wamid, yet each is a distinct event to process.
    const rebatched = metaDelivery(
      textMessageChange({ phoneNumberId: "300", wamid: "wamid.A2", body: "Segunda mensagem" }),
      first,
      statusChange({ phoneNumberId: "300", wamid: "wamid.OUT1", status: "delivered" }),
      statusChange({
        phoneNumberId: "300",
        wamid: "wamid.OUT1",
        status: "read",
        timestamp: "1792497800",
      }),
    );
    expect(await receive(rebatched)).toEqual({ ok: true });
    expect(queue.jobs).toHaveLength(3);
    await runJobs();
    await receive(rebatched);
    await runJobs();

    const [conversationAfter] = await conversationsOf(tenantA);
    expect(conversationAfter.id).toBe(stored[0].id);
    expect(conversationAfter.messages.map(({ wamid }) => wamid)).toEqual(["wamid.A1", "wamid.A2"]);
  });

  test("rejects invalid signatures without storing or enqueueing anything", async () => {
    const delivery = metaDelivery(textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1" }));
    const tampered = delivery.replace("Olá", "Oi");

    for (const signature of [
      null,
      "",
      "sha256=",
      signMetaDelivery(delivery, "another-secret"),
      signMetaDelivery(delivery),
      `sha1=${signMetaDelivery(tampered).slice(7)}`,
    ]) {
      expect(await inbox.receive({ body: tampered, signature })).toEqual({
        ok: false,
        error: "invalid_signature",
      });
    }

    expect(queue.jobs).toEqual([]);
    // Storage is the criterion itself, so this one check reads the table.
    expect(await db.$count(inboxEvent)).toBe(0);
  });

  test("an event stored before a failed enqueue stays unprocessed and is recovered by redelivery", async () => {
    const delivery = metaDelivery(textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1" }));
    queue.failing = true;

    expect(await receive(delivery)).toEqual({ ok: false, error: "enqueue_failed" });
    expect(await conversationsOf(tenantA)).toEqual([]);

    // Meta retries a delivery that was not acknowledged.
    queue.failing = false;
    expect(await receive(delivery)).toEqual({ ok: true });
    expect(queue.jobs).toHaveLength(1);
    await runJobs();
    expect((await conversationsOf(tenantA))[0].messages).toHaveLength(1);
  });

  test("an event for an unknown phone-number-id creates data in no Tenant", async () => {
    await receive(metaDelivery(textMessageChange({ phoneNumberId: "999", wamid: "wamid.X1" })));
    const [job] = queue.take();

    expect(await inbox.process(job.inboxEventId)).toEqual({ ok: true, status: "ignored" });
    expect(await conversationsOf(tenantA)).toEqual([]);
    expect(await conversationsOf(tenantB)).toEqual([]);
    expect(await inbox.process("missing")).toEqual({ ok: false, error: "not_found" });
  });

  test("files each event under the Tenant of the Channel it addressed", async () => {
    await receive(
      metaDelivery(
        textMessageChange({ phoneNumberId: "301", wamid: "wamid.B1", body: "Para B" }),
        textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1", body: "Para A" }),
      ),
    );
    await runJobs();

    expect(
      (await conversationsOf(tenantA)).flatMap(({ messages }) => messages.map(({ text }) => text)),
    ).toEqual(["Para A"]);
    expect(await conversationsOf(tenantB)).toMatchObject([
      { channelId: "channel-b", messages: [{ text: "Para B" }] },
    ]);
  });

  test("the same wamid on two numbers is two events, one for each Tenant", async () => {
    await receive(
      metaDelivery(
        textMessageChange({ phoneNumberId: "300", wamid: "wamid.SHARED", body: "Para A" }),
        textMessageChange({ phoneNumberId: "301", wamid: "wamid.SHARED", body: "Para B" }),
      ),
    );
    expect(queue.jobs).toHaveLength(2);
    await runJobs();

    expect(await conversationsOf(tenantA)).toMatchObject([{ messages: [{ text: "Para A" }] }]);
    expect(await conversationsOf(tenantB)).toMatchObject([{ messages: [{ text: "Para B" }] }]);
  });

  test("edits and revokes reusing a message's wamid stay distinct, processable events", async () => {
    await receive(metaDelivery(textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1" })));
    await runJobs();

    const edit = referencingChange({ phoneNumberId: "300", wamid: "wamid.A1", type: "edit" });
    const revoke = referencingChange({ phoneNumberId: "300", wamid: "wamid.A1", type: "revoke" });
    await receive(metaDelivery(edit, revoke));
    expect(queue.jobs).toHaveLength(2);
    await runJobs();
    await receive(metaDelivery(edit));
    expect(queue.take()).toEqual([]);

    expect((await conversationsOf(tenantA))[0].messages).toMatchObject([
      { wamid: "wamid.A1", text: null, revokedAt: expect.any(Date) },
    ]);
  });

  test("duplicate jobs for one event, even concurrent ones, store its message once", async () => {
    await receive(metaDelivery(textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1" })));
    const [job] = queue.take();

    await Promise.all([inbox.process(job.inboxEventId), inbox.process(job.inboxEventId)]);
    await inbox.process(job.inboxEventId);

    const conversations = await conversationsOf(tenantA);
    expect(conversations).toHaveLength(1);
    expect(conversations[0].messages).toHaveLength(1);
  });
});

describe("Account updates", () => {
  const healthOf = async () =>
    Object.fromEntries(
      (
        await db
          .select({ id: channel.id, health: channel.health, until: channel.restrictedUntil })
          .from(channel)
          .orderBy(channel.id)
      ).map(({ id, health, until }) => [id, until ? { health, until } : { health }]),
    );
  const deliver = async (wabaId: string, value: Record<string, unknown>) => {
    await receive(accountUpdateDelivery(wabaId, value));
    const [job] = queue.take();
    const result = await inbox.process(job.inboxEventId);
    const [stored] = await db
      .select({ ignoredReason: inboxEvent.ignoredReason })
      .from(inboxEvent)
      .where(eq(inboxEvent.id, job.inboxEventId));
    return { ...result, ...stored };
  };

  beforeEach(async () => {
    await db
      .update(channel)
      .set({ health: "healthy", restrictedUntil: null, healthChangedAt: null });
  });

  test("a restriction on replying to Contacts restricts only that WABA's Channel until it ends", async () => {
    expect(
      await deliver("201", {
        phone_number: "5511999990001",
        event: "ACCOUNT_RESTRICTION",
        restriction_info: [
          { restriction_type: "RESTRICTED_BIZ_INITIATED_MESSAGING", expiration: 1792500000 },
          { restriction_type: "RESTRICTED_CUSTOMER_INITIATED_MESSAGING", expiration: 1792584000 },
        ],
      }),
    ).toMatchObject({ status: "processed", ignoredReason: null });
    expect(await healthOf()).toEqual({
      "channel-a": { health: "healthy" },
      "channel-b": { health: "restricted", until: new Date(1792584000 * 1000) },
    });
    // Nothing for the inbox: the Painel reads the Channel itself.
    expect(notifier.pings).toEqual([]);
  });

  test("removing the partner marks the Channel removed, and a later ban does not replace it", async () => {
    expect(
      await deliver("200", {
        event: "PARTNER_REMOVED",
        waba_info: { waba_id: "200", owner_business_id: "900" },
      }),
    ).toMatchObject({ status: "processed" });
    await deliver("200", { event: "DISABLED_UPDATE", ban_info: { waba_ban_state: ["DISABLE"] } });
    expect(await healthOf()).toMatchObject({ "channel-a": { health: "removed" } });
  });

  test("a ban stops the Channel and Meta's reinstatement restores it", async () => {
    await deliver("200", {
      event: "DISABLED_UPDATE",
      ban_info: { waba_ban_state: "DISABLE", waba_ban_date: "2026-10-20" },
    });
    expect(await healthOf()).toMatchObject({ "channel-a": { health: "banned" } });
    await deliver("200", { event: "DISABLED_UPDATE", ban_info: { waba_ban_state: "REINSTATE" } });
    expect(await healthOf()).toMatchObject({ "channel-a": { health: "healthy" } });
  });

  test("known events that do not affect sending are ignored as known", async () => {
    for (const value of [
      { event: "VERIFIED_ACCOUNT" },
      { event: "PARTNER_ADDED", waba_info: { waba_id: "200" } },
      { event: "DISABLED_UPDATE", ban_info: { waba_ban_state: ["SCHEDULE_FOR_DISABLE"] } },
      {
        event: "ACCOUNT_RESTRICTION",
        restriction_info: [{ restriction_type: "RESTRICTED_ADD_PHONE_NUMBER_ACTION" }],
      },
    ])
      expect(await deliver("200", value)).toMatchObject({
        status: "ignored",
        ignoredReason: "known_event",
      });
    expect(await healthOf()).toMatchObject({ "channel-a": { health: "healthy" } });
  });

  test("an unknown event stays unsupported, and an unknown WABA files nothing", async () => {
    expect(await deliver("200", { event: "SOMETHING_NEW" })).toMatchObject({
      status: "ignored",
      ignoredReason: "unsupported_event",
    });
    expect(await deliver("999", { event: "PARTNER_REMOVED" })).toMatchObject({
      status: "ignored",
      ignoredReason: "unknown_channel",
    });
    expect(await healthOf()).toEqual({
      "channel-a": { health: "healthy" },
      "channel-b": { health: "healthy" },
    });
  });
});

describe("Coexistence echoes", () => {
  test("a reply sent from the WhatsApp Business app appears as the team's reply", async () => {
    await receive(
      metaDelivery(
        textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1", timestamp: "1792497600" }),
      ),
    );
    await receive(
      metaDelivery(
        messageEchoChange({
          phoneNumberId: "300",
          wamid: "wamid.APP1",
          body: "Abrimos sim!",
          timestamp: "1792497800",
        }),
      ),
    );
    await runJobs();

    const [{ messages }] = await conversationsOf(tenantA);
    expect(messages.at(-1)).toEqual({
      id: expect.any(String),
      wamid: "wamid.APP1",
      direction: "outbound",
      origin: "app",
      authorName: null,
      status: "sent",
      failureCode: null,
      type: "text",
      text: "Abrimos sim!",
      sentAt: new Date("2026-10-20T12:03:20Z"),
      imported: false,
      editedAt: null,
      revokedAt: null,
    });
  });

  test("media sent from the app appears as the team's reply with its kind and optional caption", async () => {
    await receive(
      metaDelivery(
        textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1", timestamp: "1792497600" }),
        messageEchoChange({
          phoneNumberId: "300",
          wamid: "wamid.APP1",
          type: "image",
          caption: " Nosso cardápio ",
          timestamp: "1792497700",
        }),
        messageEchoChange({
          phoneNumberId: "300",
          wamid: "wamid.APP2",
          type: "document",
          timestamp: "1792497800",
        }),
        messageEchoChange({
          phoneNumberId: "300",
          wamid: "wamid.APP3",
          type: "location",
          timestamp: "1792497900",
        }),
      ),
    );
    await runJobs();

    const [{ messages }] = await conversationsOf(tenantA);
    expect(
      messages.map(({ wamid, direction, origin, status, type, text }) => ({
        wamid,
        direction,
        origin,
        status,
        type,
        text,
      })),
    ).toEqual([
      expect.objectContaining({ wamid: "wamid.A1" }),
      {
        wamid: "wamid.APP1",
        direction: "outbound",
        origin: "app",
        status: "sent",
        type: "image",
        text: "Nosso cardápio",
      },
      {
        wamid: "wamid.APP2",
        direction: "outbound",
        origin: "app",
        status: "sent",
        type: "document",
        text: null,
      },
      {
        wamid: "wamid.APP3",
        direction: "outbound",
        origin: "app",
        status: "sent",
        type: "unsupported",
        text: null,
      },
    ]);
  });
});

describe("Edits and revokes", () => {
  test("edits and revokes invalidate the existing Conversation without carrying their text", async () => {
    await receive(
      metaDelivery(textMessageChange({ phoneNumberId: "300", wamid: "wamid.ORIGINAL" })),
    );
    await runJobs();
    const [found] = await conversationsOf(tenantA);
    notifier.pings.length = 0;

    await receive(
      metaDelivery(
        referencingChange({
          phoneNumberId: "300",
          wamid: "wamid.EDIT",
          originalWamid: "wamid.ORIGINAL",
          type: "edit",
          body: "Texto editado privado",
        }),
        referencingChange({
          phoneNumberId: "300",
          wamid: "wamid.REVOKE",
          originalWamid: "wamid.ORIGINAL",
          type: "revoke",
        }),
      ),
    );
    await runJobs();
    expect(notifier.pings).toEqual([
      { tenantId: "tenant-a", ping: { conversationId: found.id } },
      { tenantId: "tenant-a", ping: { conversationId: found.id } },
    ]);
  });

  // A Contact message and a team reply from the app, both edited later.
  const exchange = async () => {
    await receive(
      metaDelivery(
        textMessageChange({
          phoneNumberId: "300",
          wamid: "wamid.A1",
          body: "Vocês abrem sábado?",
          timestamp: "1792497600",
        }),
        messageEchoChange({
          phoneNumberId: "300",
          wamid: "wamid.APP1",
          body: "Abrimos sim",
          timestamp: "1792497700",
        }),
      ),
    );
    await runJobs();
  };

  const deliver = async (...changes: Parameters<typeof metaDelivery>) => {
    for (const change of changes) {
      await receive(metaDelivery(change));
      await runJobs();
    }
  };

  const displayedOf = async (scope: TenantScope) =>
    (await conversationsOf(scope)).flatMap(({ messages }) =>
      messages.map(({ wamid, text, sentAt, editedAt, revokedAt }) => ({
        wamid,
        text,
        sentAt,
        editedAt,
        revokedAt,
      })),
    );

  test("an edit by the Contact or from the app updates the original message in place", async () => {
    await exchange();

    await deliver(
      referencingChange({
        phoneNumberId: "300",
        wamid: "wamid.E1",
        originalWamid: "wamid.A1",
        type: "edit",
        body: "Vocês abrem domingo?",
        timestamp: "1792497900",
      }),
      referencingChange({
        phoneNumberId: "300",
        wamid: "wamid.E2",
        originalWamid: "wamid.APP1",
        type: "edit",
        by: "app",
        body: "Abrimos sim, das 9h às 13h",
        timestamp: "1792498000",
      }),
    );

    expect(await displayedOf(tenantA)).toEqual([
      {
        wamid: "wamid.A1",
        text: "Vocês abrem domingo?",
        sentAt: new Date("2026-10-20T12:00:00Z"),
        editedAt: new Date("2026-10-20T12:05:00Z"),
        revokedAt: null,
      },
      {
        wamid: "wamid.APP1",
        text: "Abrimos sim, das 9h às 13h",
        sentAt: new Date("2026-10-20T12:01:40Z"),
        editedAt: new Date("2026-10-20T12:06:40Z"),
        revokedAt: null,
      },
    ]);
  });

  test("a revoke by the Contact or from the app hides the original message's text in place", async () => {
    await exchange();

    await deliver(
      referencingChange({
        phoneNumberId: "300",
        wamid: "wamid.R1",
        originalWamid: "wamid.A1",
        type: "revoke",
        timestamp: "1792497900",
      }),
      referencingChange({
        phoneNumberId: "300",
        wamid: "wamid.R2",
        originalWamid: "wamid.APP1",
        type: "revoke",
        by: "app",
        timestamp: "1792498000",
      }),
    );

    expect(await displayedOf(tenantA)).toEqual([
      {
        wamid: "wamid.A1",
        text: null,
        sentAt: new Date("2026-10-20T12:00:00Z"),
        editedAt: null,
        revokedAt: new Date("2026-10-20T12:05:00Z"),
      },
      {
        wamid: "wamid.APP1",
        text: null,
        sentAt: new Date("2026-10-20T12:01:40Z"),
        editedAt: null,
        revokedAt: new Date("2026-10-20T12:06:40Z"),
      },
    ]);
  });

  test("changes arriving out of order or repeatedly settle on the latest edit, and a revoke stays final", async () => {
    const firstEdit = referencingChange({
      phoneNumberId: "300",
      wamid: "wamid.E1",
      originalWamid: "wamid.A1",
      type: "edit",
      body: "Primeira edição",
      timestamp: "1792497900",
    });
    const secondEdit = referencingChange({
      phoneNumberId: "300",
      wamid: "wamid.E2",
      originalWamid: "wamid.A1",
      type: "edit",
      body: "Segunda edição",
      timestamp: "1792498000",
    });
    // The latest edit arrives before the original message and the first edit.
    await deliver(secondEdit);
    await exchange();
    // Redelivered together, with duplicate jobs.
    await receive(metaDelivery(firstEdit, secondEdit));
    const jobs = queue.take();
    await Promise.all([...jobs, ...jobs].map((job) => inbox.process(job.inboxEventId)));

    expect((await displayedOf(tenantA))[0]).toEqual({
      wamid: "wamid.A1",
      text: "Segunda edição",
      sentAt: new Date("2026-10-20T12:00:00Z"),
      editedAt: new Date("2026-10-20T12:06:40Z"),
      revokedAt: null,
    });

    // An edit delivered after the revoke does not bring the text back.
    await deliver(
      referencingChange({
        phoneNumberId: "300",
        wamid: "wamid.R1",
        originalWamid: "wamid.A1",
        type: "revoke",
        timestamp: "1792498100",
      }),
      referencingChange({
        phoneNumberId: "300",
        wamid: "wamid.E3",
        originalWamid: "wamid.A1",
        type: "edit",
        body: "Tarde demais",
        timestamp: "1792498200",
      }),
    );
    expect((await displayedOf(tenantA))[0]).toMatchObject({
      wamid: "wamid.A1",
      text: null,
      revokedAt: new Date("2026-10-20T12:08:20Z"),
    });
  });

  test("a change only reaches its own Tenant's message, in the direction of who changed it", async () => {
    await exchange();

    await deliver(
      // The Contact cannot change the team's reply, nor the app the Contact's message.
      referencingChange({
        phoneNumberId: "300",
        wamid: "wamid.X1",
        originalWamid: "wamid.APP1",
        type: "revoke",
      }),
      referencingChange({
        phoneNumberId: "300",
        wamid: "wamid.X2",
        originalWamid: "wamid.A1",
        type: "edit",
        by: "app",
        body: "Adulterado",
      }),
      // Another Tenant's Channel naming this Tenant's message.
      referencingChange({
        phoneNumberId: "301",
        wamid: "wamid.X3",
        originalWamid: "wamid.A1",
        type: "revoke",
      }),
    );

    expect(
      (await displayedOf(tenantA)).map(({ text, editedAt, revokedAt }) => ({
        text,
        editedAt,
        revokedAt,
      })),
    ).toEqual([
      { text: "Vocês abrem sábado?", editedAt: null, revokedAt: null },
      { text: "Abrimos sim", editedAt: null, revokedAt: null },
    ]);
    expect(await conversationsOf(tenantB)).toEqual([]);
  });

  test("echoes of the platform's own sends, edits and revokes are not new activity", async () => {
    await receive(
      metaDelivery(
        textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1", timestamp: "1792497600" }),
      ),
    );
    await runJobs();
    const [{ id: conversationId }] = await conversationsOf(tenantA);
    const replies = createReplyService({
      db,
      clock,
      notifier,
      getSender: createTestWhatsAppSender,
    });
    await replies.sendReply(tenantA, { conversationId, text: "Abrimos sim!" });
    const lastMessageAt = async () =>
      (await createConversationRepository(db, tenantA).listConversations()).conversations[0]
        .lastMessageAt;
    const before = await lastMessageAt();

    await deliver(
      messageEchoChange({
        phoneNumberId: "300",
        wamid: "wamid.OUT1",
        body: "Abrimos sim!",
        timestamp: "1792498500",
      }),
      referencingChange({
        phoneNumberId: "300",
        wamid: "wamid.E1",
        originalWamid: "wamid.A1",
        type: "edit",
        timestamp: "1792498600",
      }),
      referencingChange({
        phoneNumberId: "300",
        wamid: "wamid.R1",
        originalWamid: "wamid.OUT1",
        type: "revoke",
        by: "app",
        timestamp: "1792498700",
      }),
    );

    const [{ messages }] = await conversationsOf(tenantA);
    expect(messages.map(({ wamid, origin }) => ({ wamid, origin }))).toEqual([
      { wamid: "wamid.A1", origin: "contact" },
      { wamid: "wamid.OUT1", origin: "dashboard" },
    ]);
    expect(await lastMessageAt()).toEqual(before);
  });
});

describe("Delivery statuses", () => {
  // A Contact message, then a Member's dashboard reply to it, which Meta
  // accepts as wamid.OUT1.
  const replyToContact = async () => {
    await receive(metaDelivery(textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1" })));
    await runJobs();
    const [{ id: conversationId }] = await conversationsOf(tenantA);
    const replies = createReplyService({
      db,
      clock,
      notifier,
      getSender: createTestWhatsAppSender,
    });
    expect(await replies.sendReply(tenantA, { conversationId, text: "Abrimos sim!" })).toEqual({
      ok: true,
    });
  };

  const statusesOf = async (scope: TenantScope) =>
    (await conversationsOf(scope)).flatMap(({ messages }) =>
      messages.map(({ wamid, status }) => ({ wamid, status })),
    );

  const deliver = async (...changes: ReturnType<typeof statusChange>[]) => {
    for (const change of changes) {
      await receive(metaDelivery(change));
      await runJobs();
    }
  };

  test("sent, delivered and read update the reply without creating messages", async () => {
    await replyToContact();
    expect(await statusesOf(tenantA)).toEqual([
      { wamid: "wamid.A1", status: null },
      { wamid: "wamid.OUT1", status: "pending" },
    ]);

    for (const status of ["sent", "delivered", "read"] as const) {
      await deliver(statusChange({ phoneNumberId: "300", wamid: "wamid.OUT1", status }));
      expect(await statusesOf(tenantA)).toEqual([
        { wamid: "wamid.A1", status: null },
        { wamid: "wamid.OUT1", status },
      ]);
    }
  });

  test("a status arriving after a later one does not move the reply back", async () => {
    await replyToContact();

    await deliver(
      statusChange({
        phoneNumberId: "300",
        wamid: "wamid.OUT1",
        status: "read",
        timestamp: "1792497800",
      }),
      statusChange({
        phoneNumberId: "300",
        wamid: "wamid.OUT1",
        status: "sent",
        timestamp: "1792497600",
      }),
      statusChange({
        phoneNumberId: "300",
        wamid: "wamid.OUT1",
        status: "delivered",
        timestamp: "1792497700",
      }),
    );

    expect((await statusesOf(tenantA)).at(-1)).toEqual({ wamid: "wamid.OUT1", status: "read" });
  });

  test("a failed status marks the reply as failed", async () => {
    await replyToContact();

    await deliver(
      statusChange({ phoneNumberId: "300", wamid: "wamid.OUT1", status: "sent" }),
      statusChange({
        phoneNumberId: "300",
        wamid: "wamid.OUT1",
        status: "failed",
        timestamp: "1792497800",
      }),
    );

    expect((await statusesOf(tenantA)).at(-1)).toEqual({ wamid: "wamid.OUT1", status: "failed" });
  });

  test("a failed status keeps Meta's error code for the Member", async () => {
    await replyToContact();

    await deliver(
      statusChange({
        phoneNumberId: "300",
        wamid: "wamid.OUT1",
        status: "failed",
        errorCode: 131026,
      }),
    );

    const [{ messages }] = await conversationsOf(tenantA);
    expect(messages.at(-1)).toMatchObject({ status: "failed", failureCode: 131026 });
    expect(messages[0]).toMatchObject({ failureCode: null });
  });

  test("a status for another Channel's message, or for an unknown one, changes nothing", async () => {
    await replyToContact();

    await deliver(
      statusChange({ phoneNumberId: "301", wamid: "wamid.OUT1", status: "read" }),
      statusChange({ phoneNumberId: "300", wamid: "wamid.UNKNOWN", status: "read" }),
    );

    expect(await statusesOf(tenantA)).toEqual([
      { wamid: "wamid.A1", status: null },
      { wamid: "wamid.OUT1", status: "pending" },
    ]);
    expect(await conversationsOf(tenantB)).toEqual([]);
  });
});

describe("Events the platform does not file", () => {
  let alerts: Diagnostic[];
  let logs: Diagnostic[];

  const createInbox = (alert: (entry: Diagnostic) => Promise<void>) =>
    createWebhookInbox({
      db,
      clock,
      queue,
      notifier,
      appSecret: metaAppSecret,
      diagnostics: { log: (entry) => logs.push(entry), alert },
    });

  beforeEach(() => {
    alerts = [];
    logs = [];
    inbox = createInbox(async (entry) => {
      alerts.push(entry);
    });
  });

  // Replaces or, with undefined, removes fields of a change's only message or
  // echo, as a delivery from Meta would carry it.
  const withItem = (
    change: { field: string; value: Record<string, unknown> },
    key: "messages" | "message_echoes",
    fields: Record<string, unknown>,
  ) => ({
    ...change,
    value: { ...change.value, [key]: [{ ...(change.value[key] as object[])[0], ...fields }] },
  });
  const inboundText = (fields: Record<string, unknown>) =>
    withItem(
      textMessageChange({ phoneNumberId: "300", wamid: "wamid.U1", body: "Conteúdo privado" }),
      "messages",
      fields,
    );
  const echoText = (fields: Record<string, unknown>) =>
    withItem(
      messageEchoChange({ phoneNumberId: "300", wamid: "wamid.U2", body: "Resposta privada" }),
      "message_echoes",
      fields,
    );
  const edit = (by: "contact" | "app", message: unknown, fields: Record<string, unknown> = {}) =>
    withItem(
      referencingChange({ phoneNumberId: "300", wamid: "wamid.EDIT", type: "edit", by }),
      by === "contact" ? "messages" : "message_echoes",
      { edit: { original_message_id: "wamid.ORIGINAL", message }, ...fields },
    );
  const metadata = { display_phone_number: "5511999990000", phone_number_id: "300" };
  const reaction = { type: "reaction", text: undefined, reaction: { message_id: "wamid.OUT" } };
  const textEdit = { type: "text", text: { body: "Editado" } };
  const captionEdit = { type: "image", image: { caption: "Nova legenda", id: "media" } };

  // Every event of one delivery is processed; returns how each settled.
  const deliver = async (body: string) => {
    await receive(body);
    const ids = queue.jobs.map(({ inboxEventId }) => inboxEventId);
    await runJobs();
    return db
      .select({
        id: inboxEvent.id,
        status: inboxEvent.status,
        ignoredReason: inboxEvent.ignoredReason,
      })
      .from(inboxEvent)
      .where(inArray(inboxEvent.id, ids));
  };

  test.each([
    ["a reaction", reactionChange({ phoneNumberId: "300", wamid: "w", reactedWamid: "o" })],
    [
      "a removed reaction",
      reactionChange({ phoneNumberId: "300", wamid: "w", reactedWamid: "o", emoji: "" }),
    ],
    ["a removed reaction without an emoji", inboundText(reaction)],
    ["a reaction from the app", echoText(reaction)],
    ["a system message", systemMessageChange({ phoneNumberId: "300", wamid: "w" })],
    ["a system message without a sender", inboundText({ type: "system", from: undefined })],
    ["a system message from the app", echoText({ type: "system", text: undefined })],
    ["a group message", inboundText({ group_id: "120363000000000001" })],
    ["a group message without a sender", inboundText({ group_id: "1203", from: undefined })],
    ["an echo to a group", echoText({ group_id: "1203", to: undefined })],
    ["an edit in a group", edit("contact", textEdit, { group_id: "1203" })],
    ["an edit in a group from the app", edit("app", textEdit, { group_id: "1203" })],
    [
      "a revoke in a group",
      withItem(
        referencingChange({ phoneNumberId: "300", wamid: "wamid.REVOKE", type: "revoke" }),
        "messages",
        { group_id: "1203" },
      ),
    ],
    ["a caption edit", edit("contact", captionEdit)],
    ["a caption edit without a sender", edit("contact", captionEdit, { from: undefined })],
    ["a caption edit from the app", edit("app", captionEdit)],
    [
      "a history thread that is not a Contact's",
      historyChange({ phoneNumberId: "300", threads: [{ id: "1203@g.us", messages: [] }] }),
    ],
    [
      "the media of an imported message",
      { field: "history", value: { metadata, messages: [{ id: "w", type: "image" }] } },
    ],
  ])("%s is known, and raises no alert", async (_name, change) => {
    expect(await deliver(metaDelivery(change))).toMatchObject([
      { status: "ignored", ignoredReason: "known_event" },
    ]);
    expect(await conversationsOf(tenantA)).toEqual([]);
    expect(await db.$count(contact)).toBe(0);
    expect(await db.$count(messageChange)).toBe(0);
    expect(alerts).toEqual([]);
  });

  test.each([
    ["a message without a sender", "messages", inboundText({ from: undefined })],
    ["a text without a body", "messages", inboundText({ text: undefined })],
    ["an echo without a recipient", "smb_message_echoes", echoText({ to: undefined })],
    ["an edit without a sender", "messages", edit("contact", textEdit, { from: undefined })],
  ])("%s is unsupported and alerts without its content", async (_name, field, change) => {
    const [settled] = await deliver(metaDelivery(change));
    expect(settled).toMatchObject({ status: "ignored", ignoredReason: "unsupported_event" });
    // Exactly these fields: no content, name or phone number.
    expect(alerts).toEqual([
      {
        kind: "inbox_event_unreadable",
        tenantId: "tenant-a",
        inboxEventId: settled.id,
        operation: field,
      },
    ]);
  });

  test("an unreadable message alerts once, however often it is delivered or replayed", async () => {
    await db
      .insert(user)
      .values({ id: "admin", name: "Admin", email: "admin@example.com", role: "admin" });
    const body = metaDelivery(inboundText({ from: undefined }));
    await receive(body);
    const [{ inboxEventId }] = queue.take();
    await Promise.all([inbox.process(inboxEventId), inbox.process(inboxEventId)]);
    await receive(body);
    await runJobs();
    expect(await inbox.process(inboxEventId)).toEqual({ ok: true, status: "ignored" });
    expect(await inbox.replay("admin", inboxEventId)).toEqual({ ok: true, status: "ignored" });

    expect(alerts).toHaveLength(1);
  });

  test("an alert Sentry does not receive still settles the event", async () => {
    inbox = createInbox(async () => {
      throw new Error("Diagnostic delivery failed");
    });
    expect(await deliver(metaDelivery(inboundText({ from: undefined })))).toMatchObject([
      { status: "ignored", ignoredReason: "unsupported_event" },
    ]);
    expect(logs).toMatchObject([
      { kind: "diagnostic_delivery_failed", operation: "inbox_event_unreadable" },
    ]);
  });

  test.each([
    ["a status", statusChange({ phoneNumberId: "300", wamid: "w", status: "new" as "sent" })],
    ["errors alone", { field: "messages", value: { metadata, errors: [{ code: 131000 }] } }],
    ["history", { field: "history", value: { metadata, history: [{}] } }],
    ["contact sync", contactSyncChange({ phoneNumberId: "300", contacts: [{ phone: "?" }] })],
    [
      "a contact sync timed in neither seconds nor milliseconds",
      contactSyncChange({
        phoneNumberId: "300",
        contacts: [{ phone: "5511988887777", fullName: "Ana", timestamp: "17924976000000" }],
      }),
    ],
    ["an account update", { field: "account_update", value: { metadata, event: "NEW" } }],
  ])("%s the platform does not understand raises no alert", async (_name, change) => {
    expect(await deliver(metaDelivery(change))).toMatchObject([
      { status: "ignored", ignoredReason: "unsupported_event" },
    ]);
    expect(alerts).toEqual([]);
  });

  test("an unreadable message to an unknown Channel raises no alert", async () => {
    const change = inboundText({ from: undefined });
    const unknown = { ...metadata, phone_number_id: "999" };
    expect(
      await deliver(metaDelivery({ ...change, value: { ...change.value, metadata: unknown } })),
    ).toMatchObject([{ status: "ignored", ignoredReason: "unknown_channel" }]);
    expect(alerts).toEqual([]);
  });

  test.each([
    ["has no wa_id", [{ profile: { name: "Maria Teste" } }]],
    ["has no profile", [{ wa_id: "5511988887777" }]],
    ["has a profile without a name", [{ wa_id: "5511988887777", profile: { username: "m" } }]],
    ["is null", [null]],
  ])("a message whose contacts entry %s is filed without a name", async (_name, contacts) => {
    const change = textMessageChange({ phoneNumberId: "300", wamid: "wamid.A1", body: "Olá!" });
    expect(
      await deliver(metaDelivery({ ...change, value: { ...change.value, contacts } })),
    ).toMatchObject([{ status: "processed", ignoredReason: null }]);
    expect(await conversationsOf(tenantA)).toMatchObject([
      { contactPhone: "5511988887777", contactProfileName: null, messages: [{ text: "Olá!" }] },
    ]);
    expect(alerts).toEqual([]);
  });
});
