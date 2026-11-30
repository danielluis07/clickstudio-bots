import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { botReplyUsage, contact, conversation, handoffEvent, message } from "@/db/schema";
import {
  dailyContactReplyLimit,
  createBotActivation,
  createBotSandbox,
  createBotSettingsEditor,
  createLiveBot,
  createBotAllowance,
  type BotAllowance,
  type BotJob,
} from "@/modules/bot";
import {
  createConversationRepository,
  deleteContact,
  handOffAndNotify,
  hasUnansweredContactMessages,
  readBotEligibility,
  recordMessageStatus,
  recordNumberChange,
  recordInboundTextMessage,
} from "@/modules/conversations";
import { createKnowledgeBaseEditor } from "@/modules/knowledge-base";
import { RetryableError } from "@/platform/retryable";
import { createPostgresTestDatabase } from "@/test/support/postgres";
import { seedLiveBot } from "@/test/support/live-bot";
import { createTestModel } from "@/test/support/model";
import { saveTestSettings, testBotSettings } from "@/test/support/bot";
import { createTestJobQueue } from "@/test/support/job-queue";
import { createTestNotifier } from "@/test/support/notifier";
import { createTestWhatsAppSender } from "@/test/support/whatsapp-sender";
import { createTestMailer } from "@/test/support/mailer";

const url = process.env.BOT_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>;

suite("live turns on real Postgres", () => {
  beforeAll(async () => {
    database = await createPostgresTestDatabase(url!);
  });
  afterAll(async () => {
    await database?.close();
  });

  const setup = async () => {
    const db = database.db;
    const { scope, route, clock } = await seedLiveBot(db);
    const model = createTestModel();
    const sender = createTestWhatsAppSender();
    const queue = createTestJobQueue<BotJob>();
    const mailer = createTestMailer();
    const allowance = createBotAllowance({ db, clock, mailer });
    await saveTestSettings(createBotSettingsEditor({ db, clock }), scope, testBotSettings);
    await createKnowledgeBaseEditor({ db, clock }).addEntry(scope, {
      kind: "faq",
      title: "Preço?",
      body: "R$ 80",
    });
    model.script({ text: "O corte custa R$ 80." });
    await createBotSandbox({
      activation: createBotActivation({ db, clock }),
      db,
      clock,
      model,
    }).respond(scope, { text: "Preço?", history: [] });
    await createBotActivation({ db, clock }).activate(scope);
    const conversationId = (await recordInboundTextMessage(db, route, {
      wamid: crypto.randomUUID(),
      from: "5511999990001",
      profileName: "Ana",
      text: "Preço?",
      sentAt: clock.now(),
    }))!;
    const dependencies = {
      db,
      clock,
      model,
      queue,
      notifier: createTestNotifier(),
      getSender: () => sender,
      allowance,
      burst: null,
    };
    return {
      db,
      scope,
      route,
      clock,
      model,
      sender,
      queue,
      conversationId,
      dependencies,
      allowance,
      mailer,
      reader: createConversationRepository(db, scope),
    };
  };

  test("concurrent acknowledged replies increment atomically and send one 80% warning", async () => {
    const {
      db,
      scope,
      route,
      clock,
      model,
      sender,
      dependencies,
      conversationId,
      allowance,
      mailer,
    } = await setup();
    await db
      .insert(botReplyUsage)
      .values({ tenantId: scope.tenantId, period: "2026-10-01", replies: 3999 });
    const otherConversationId = (await recordInboundTextMessage(db, route, {
      wamid: crypto.randomUUID(),
      from: "5511999990002",
      profileName: null,
      text: "Preço?",
      sentAt: clock.now(),
    }))!;
    const accepted = Promise.withResolvers<void>();
    let arrivals = 0;
    sender.beforeAnswering(async () => {
      if (++arrivals === 2) accepted.resolve();
      await accepted.promise;
    });
    model.script({ text: "R$ 80." }, { text: "R$ 80." });
    // Warning contention can ask a worker to retry after persisting its reply.
    await Promise.allSettled([
      createLiveBot(dependencies).run(conversationId),
      createLiveBot(dependencies).run(otherConversationId),
    ]);
    await createLiveBot(dependencies).run(conversationId);
    await createLiveBot(dependencies).run(otherConversationId);
    expect(await allowance.status(scope)).toMatchObject({ used: 4001, warning: true });
    expect(mailer.sent).toHaveLength(1);
    expect(sender.sent).toHaveLength(2);
  });

  test("competing workers cannot both send for one answered-message key", async () => {
    const { scope, model, sender, dependencies, conversationId, reader, allowance } = await setup();
    model.script({ text: "O corte custa R$ 80." });
    await Promise.all(
      Array.from({ length: 12 }, () => createLiveBot(dependencies).run(conversationId)),
    );
    expect(sender.sent).toHaveLength(1);
    expect(await allowance.status(scope)).toMatchObject({ used: 1 });
    expect(
      (await reader.listMessages(conversationId))!.messages.filter(
        ({ origin }) => origin === "bot",
      ),
    ).toHaveLength(1);
  });

  test("retried turns and refused sends still send one reply across competing workers", async () => {
    const { scope, model, sender, dependencies, conversationId, reader, allowance } = await setup();
    const retrying = { ...dependencies, sleep: async () => {} };
    model.script(
      new RetryableError("Model temporarily unavailable", { cause: new Error("529 overloaded") }),
      { text: "O corte custa R$ 80." },
    );
    // The first delivery meets the Model outage and asks the queue for another.
    expect(await createLiveBot(retrying).run(conversationId, { attempt: 1 })).toBe("retry");
    // Redeliveries, the sweep's jobs and duplicates compete while Meta refuses twice.
    sender.refuseNext(2);
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        createLiveBot(retrying).run(conversationId, { attempt: 2 + (index % 2) }),
      ),
    );
    await Promise.all(Array.from({ length: 4 }, () => createLiveBot(retrying).run(conversationId)));
    expect(sender.sent).toHaveLength(1);
    expect(sender.attempts).toBe(3);
    expect(await allowance.status(scope)).toMatchObject({ used: 1 });
    expect(
      (await reader.listMessages(conversationId))!.messages.filter(
        ({ origin }) => origin === "bot",
      ),
    ).toEqual([expect.objectContaining({ wamid: "wamid.OUT1" })]);
    expect(await reader.getConversation(conversationId)).toMatchObject({ owner: "bot" });
  });

  test("a ChannelRoute cannot read or hand off another Tenant's Conversation", async () => {
    const { db, clock, conversationId, reader } = await setup();
    const other = await seedLiveBot(db);
    expect(await readBotEligibility(db, other.route, conversationId, clock.now())).toBeNull();
    expect(await hasUnansweredContactMessages(db, other.route, conversationId)).toBe(false);
    expect(
      await handOffAndNotify(
        db,
        createTestNotifier(),
        other.route,
        conversationId,
        "bot_unavailable",
        {
          leaseToken: "foreign",
        },
      ),
    ).toBe(false);
    expect(await reader.getConversation(conversationId)).toMatchObject({
      owner: "bot",
      handoffReason: null,
    });
  });

  test("an expired lease recovers while its former holder cannot send", async () => {
    const { clock, model, sender, dependencies, conversationId } = await setup();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const generate = model.generate;
    let first = true;
    model.generate = async (request) => {
      if (first) {
        first = false;
        entered.resolve();
        await release.promise;
      }
      return generate(request);
    };
    model.script({ text: "O corte custa R$ 80." }, { text: "O corte custa R$ 80." });
    const stale = createLiveBot(dependencies).run(conversationId);
    await entered.promise;
    clock.advance(120_001);
    try {
      await createLiveBot(dependencies).run(conversationId);
    } finally {
      release.resolve();
    }
    await stale;
    expect(sender.sent).toHaveLength(1);
  });

  test("a pending Meta call holds no database lock and an expired-lease retry never resends", async () => {
    const { clock, model, sender, dependencies, conversationId, reader } = await setup();
    model.script({ text: "O corte custa R$ 80." });
    let probeCompleted = false;
    sender.beforeAnswering(async () => {
      // A second connection must be able to change ownership while Meta waits.
      // The timeout turns an accidental transaction around the send into a failure.
      await dependencies.db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '1s'`);
        await tx
          .update(conversation)
          .set({ handoffReason: "claimed" })
          .where(eq(conversation.id, conversationId));
      });
      probeCompleted = true;
      clock.advance(120_001);
      await createLiveBot(dependencies).run(conversationId);
    });
    await createLiveBot(dependencies).run(conversationId);
    expect(probeCompleted).toBe(true);
    expect(sender.sent).toHaveLength(1);
    expect(await reader.getConversation(conversationId)).toMatchObject({
      owner: "team",
      handoffReason: "bot_unavailable",
    });
  });

  test("a failed status racing its own send and its redeliveries hands off once, without deadlock", async () => {
    const { db, route, clock, model, sender, dependencies, conversationId, reader } = await setup();
    model.script({ text: "O corte custa R$ 80." });
    // The wamid is unique per Tenant, and this Tenant has sent nothing else.
    const fail = () =>
      recordMessageStatus(db, route, {
        wamid: "wamid.OUT1",
        status: "failed",
        failureCode: 131026,
        receivedAt: clock.now(),
      });
    let racing: Promise<unknown>[] = [];
    sender.beforeAnswering(async () => {
      racing = [fail(), fail(), fail()];
    });
    await createLiveBot(dependencies).run(conversationId);
    await Promise.all([...racing, fail(), fail()]);

    expect(sender.attempts).toBe(1);
    expect(await reader.getConversation(conversationId)).toMatchObject({
      owner: "team",
      handoffReason: "reply_undelivered",
    });
    expect(
      await db
        .select({ reason: handoffEvent.reason })
        .from(handoffEvent)
        .where(eq(handoffEvent.conversationId, conversationId)),
    ).toEqual([{ reason: "reply_undelivered" }]);
  });

  test("a failed status racing Assumir, a new Contact message and a Bot turn never deadlocks", async () => {
    const { db, scope, route, clock, model, sender, dependencies, conversationId, reader } =
      await setup();
    model.script({ text: "O corte custa R$ 80." });
    await createLiveBot(dependencies).run(conversationId);
    model.script({ text: "A barba custa R$ 40." });
    await Promise.all([
      recordMessageStatus(db, route, {
        wamid: "wamid.OUT1",
        status: "failed",
        failureCode: 131026,
        receivedAt: clock.now(),
      }),
      recordInboundTextMessage(db, route, {
        wamid: crypto.randomUUID(),
        from: "5511999990001",
        profileName: "Ana",
        text: "E a barba?",
        sentAt: clock.now(),
      }),
      createLiveBot(dependencies).run(conversationId),
      handOffAndNotify(db, dependencies.notifier, scope, conversationId, "claimed"),
    ]);

    expect(sender.sent.filter(({ text }) => text === "O corte custa R$ 80.")).toHaveLength(1);
    expect(await reader.getConversation(conversationId)).toMatchObject({ owner: "team" });
  });

  const botReplies = (
    db: typeof database.db,
    tenantId: string,
    conversationId: string,
    count: number,
    sentAt: Date,
  ) =>
    db.insert(message).values(
      Array.from({ length: count }, () => ({
        tenantId,
        conversationId,
        direction: "outbound" as const,
        origin: "bot" as const,
        type: "text" as const,
        text: "R$ 80.",
        status: "sent" as const,
        wamid: crypto.randomUUID(),
        sentAt,
      })),
    );

  test("a reply committed after the gate passed cannot carry a Contact past the daily cap", async () => {
    const { db, scope, clock, model, sender, dependencies, conversationId, reader, allowance } =
      await setup();
    await botReplies(db, scope.tenantId, conversationId, dailyContactReplyLimit - 1, clock.now());
    model.script({ text: "R$ 80." });
    let raced = false;
    // Another turn's reply commits on its own connection while this turn's
    // reservation transaction is open, after its gate checks passed.
    const racing: BotAllowance = {
      ...allowance,
      async reserve(tx, turn) {
        await allowance.reserve(tx, turn);
        if (raced) return;
        raced = true;
        await botReplies(db, scope.tenantId, conversationId, 1, clock.now());
      },
    };
    // An expected race: the job retries without an alert.
    expect(await createLiveBot({ ...dependencies, allowance: racing }).run(conversationId)).toBe(
      "retry",
    );
    expect(sender.sent).toHaveLength(0);
    expect(await createLiveBot(dependencies).run(conversationId)).toBe("handoff");
    expect(sender.sent).toHaveLength(0);
    expect(await reader.getConversation(conversationId)).toMatchObject({
      owner: "team",
      handoffReason: "contact_cap_reached",
    });
  });

  test("concurrent turns for a Contact one reply under the cap send one reply, then hand off", async () => {
    const { db, scope, route, clock, model, sender, dependencies, conversationId, reader } =
      await setup();
    await botReplies(db, scope.tenantId, conversationId, dailyContactReplyLimit - 1, clock.now());
    model.script({ text: "R$ 80." }, { text: "R$ 80." });
    await Promise.allSettled([
      createLiveBot(dependencies).run(conversationId),
      createLiveBot(dependencies).run(conversationId),
    ]);
    expect(sender.sent).toHaveLength(1);
    await recordInboundTextMessage(db, route, {
      wamid: crypto.randomUUID(),
      from: "5511999990001",
      profileName: null,
      text: "Mais uma",
      sentAt: clock.now(),
    });
    expect(await createLiveBot(dependencies).run(conversationId)).toBe("handoff");
    expect(sender.sent).toHaveLength(1);
    expect(await reader.getConversation(conversationId)).toMatchObject({
      owner: "team",
      handoffReason: "contact_cap_reached",
    });
  });

  // Resolves once this many other sessions wait for a lock, so a test forces the
  // one interleaving it is about instead of repeating until it happens.
  const lockWaiters = async (count: number) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const { rows } = await database.db.execute<{ waiting: number }>(sql`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      if (rows[0].waiting >= count) return;
      await Bun.sleep(20);
    }
    throw new Error(`Never saw ${count} sessions waiting for a lock`);
  };

  test("events that swap BSUIDs between two Contacts do not deadlock", async () => {
    const { db, scope, route, clock } = await setup();
    const ana = "5511999990002";
    const bruno = "5511999990003";
    const receive = (from: string, bsuid: string, seconds: number) =>
      recordInboundTextMessage(db, route, {
        wamid: crypto.randomUUID(),
        from,
        bsuid,
        profileName: null,
        text: "Oi",
        sentAt: new Date(clock.now().getTime() + seconds * 1000),
      });
    await receive(ana, "BR.a", 0);
    await receive(bruno, "BR.b", 0);
    let swap: Promise<PromiseSettledResult<string | null>[]>;
    // Holding both rows lets each event reach its first one, then frees them at once.
    await db.transaction(async (tx) => {
      await tx
        .select({ id: contact.id })
        .from(contact)
        .where(eq(contact.tenantId, scope.tenantId))
        .for("update");
      swap = Promise.allSettled([receive(ana, "BR.b", 1), receive(bruno, "BR.a", 1)]);
      await lockWaiters(2);
    });
    expect((await swap!).map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
    const stored = await db
      .select({ phone: contact.phone, bsuid: contact.bsuid })
      .from(contact)
      .where(eq(contact.tenantId, scope.tenantId));
    expect(Object.fromEntries(stored.map(({ phone, bsuid }) => [phone, bsuid]))).toMatchObject({
      [ana]: "BR.b",
      [bruno]: "BR.a",
    });
  });

  test("deleting a Contact whose BSUID changes meanwhile bars the new one", async () => {
    const { db, scope, route, clock, dependencies } = await setup();
    const phone = "5511999990004";
    const inboundFrom = (from: string, bsuid: string, seconds: number) => ({
      wamid: crypto.randomUUID(),
      from,
      bsuid,
      profileName: null,
      text: "Oi",
      // Before the deletion, so none of them may survive it.
      sentAt: new Date(clock.now().getTime() - 60_000 + seconds * 1000),
    });
    const ofTenant = eq(contact.tenantId, scope.tenantId);
    const before = await db.select({ id: contact.id }).from(contact).where(ofTenant);
    await recordInboundTextMessage(db, route, inboundFrom(phone, "BR.old", 0));
    const [{ id: contactId }] = await db
      .select({ id: contact.id })
      .from(contact)
      .where(and(ofTenant, eq(contact.phone, phone)));
    let deletion: ReturnType<typeof deleteContact>;
    // The deletion reads the old BSUID, then waits for the phone's lock while
    // the event that holds it stores the new one.
    await db.transaction(async (tx) => {
      await recordInboundTextMessage(tx, route, inboundFrom(phone, "BR.new", 1));
      const { notifier } = dependencies;
      deletion = deleteContact({ db, scope, clock, notifier, contactId });
      await lockWaiters(1);
    });
    expect(await deletion!).toEqual({ ok: true });
    // Only its BSUID says it is the deleted Contact's.
    await recordInboundTextMessage(db, route, inboundFrom("551199990004", "BR.new", 2));
    expect(await db.select({ id: contact.id }).from(contact).where(ofTenant)).toEqual(before);
  });

  test("deleting a Contact whose number changes meanwhile bars the new addresses", async () => {
    const { db, scope, route, clock, dependencies } = await setup();
    const ofTenant = eq(contact.tenantId, scope.tenantId);
    const before = await db.select({ id: contact.id }).from(contact).where(ofTenant);
    const seconds = (offset: number) => new Date(clock.now().getTime() - 60_000 + offset * 1000);
    const receive = (from: string | null, bsuid: string, offset: number) =>
      recordInboundTextMessage(db, route, {
        wamid: crypto.randomUUID(),
        from,
        bsuid,
        profileName: null,
        text: "Oi",
        sentAt: seconds(offset),
      });
    await receive("5511999990005", "BR.before", 0);
    const [{ id: contactId }] = await db
      .select({ id: contact.id })
      .from(contact)
      .where(and(ofTenant, eq(contact.bsuid, "BR.before")));
    let deletion: ReturnType<typeof deleteContact>;
    // The deletion reads the old addresses, then waits for their locks while
    // the change that holds them commits the new ones.
    await db.transaction(async (tx) => {
      await recordNumberChange(tx, route, {
        previousBsuid: "BR.before",
        bsuid: "BR.after",
        phone: null,
        changedAt: seconds(1),
        receivedAt: seconds(2),
      });
      deletion = deleteContact({
        db,
        scope,
        clock,
        notifier: dependencies.notifier,
        contactId,
      });
      await lockWaiters(1);
    });
    expect(await deletion!).toEqual({ ok: true });
    await receive(null, "BR.after", 3);
    await receive("5511999990005", "BR.before", 1);
    expect(await db.select({ id: contact.id }).from(contact).where(ofTenant)).toEqual(before);
  });
});
