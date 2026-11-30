import { afterEach, expect, test } from "bun:test";
import type { Database } from "@/db/database";
import { and, eq } from "drizzle-orm";
import { botReturnEvent, conversation, handoffEvent, member, message, user } from "@/db/schema";
import { resolveTenantScope } from "@/modules/tenancy";
import {
  createBotActivation,
  createBotSandbox,
  createBotSettingsEditor,
  createLiveBot,
  type BotAllowance,
  type BotJob,
} from "@/modules/bot";
import { createKnowledgeBaseEditor } from "@/modules/knowledge-base";
import {
  createConversationRepository,
  createHandoffControls,
  createMemberAlerts,
  handOffAndNotify,
  createReplyService,
  recordInboundMessage,
  recordInboundTextMessage,
  recordSentWamid,
  returnQuietHandoffs,
  type ConversationHandoffReason,
} from "@/modules/conversations";
import { closeTestDatabase, createTestDatabase } from "@/test/support/database";
import { seedLiveBot } from "@/test/support/live-bot";
import { createTestBotAllowance, saveTestSettings, testBotSettings } from "@/test/support/bot";
import { createTestModel, type TestModel } from "@/test/support/model";
import { createTestJobQueue } from "@/test/support/job-queue";
import { createTestNotifier } from "@/test/support/notifier";
import { createTestWhatsAppSender } from "@/test/support/whatsapp-sender";
import { createWebhookInbox } from "@/modules/webhook-inbox";
import {
  historyChange,
  mediaMessageChange,
  messageEchoChange,
  metaAppSecret,
  referencingChange,
  metaDelivery,
  signMetaDelivery,
  statusChange,
} from "@/test/support/meta-webhook";

let db: Database;
afterEach(async () => {
  if (db) await closeTestDatabase(db);
});

const contactPhone = "5511999990001";

// Runs the action while the next Model call is in flight.
const duringGeneration = (model: TestModel, action: () => Promise<unknown>) => {
  const generate = model.generate;
  model.generate = async (request) => {
    model.generate = generate;
    await action();
    return generate(request);
  };
};

const addAttendant = async (tenantId: string) => {
  const userId = `attendant-${crypto.randomUUID()}`;
  await db.insert(user).values({ id: userId, name: "Ari", email: `${userId}@example.com` });
  await db.insert(member).values({ organizationId: tenantId, userId, role: "member" });
  return (await resolveTenantScope(db, { userId, activeTenantId: tenantId }))!;
};

// An activated Bot and one Bot-owned Conversation with an unanswered message.
// `canReply` stands in for the monthly reply allowance.
const setup = async ({ canReply }: { canReply?: BotAllowance["canReply"] } = {}) => {
  db = await createTestDatabase();
  const seeded = await seedLiveBot(db);
  const { scope, route, clock } = seeded;
  const model = createTestModel();
  const sender = createTestWhatsAppSender();
  const queue = createTestJobQueue<BotJob>();
  const notifier = createTestNotifier();
  const activation = createBotActivation({ db, clock });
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
  await activation.activate(scope);
  const receive = async (text: string, from = contactPhone) => {
    clock.advance(1000);
    return (await recordInboundTextMessage(db, route, {
      wamid: crypto.randomUUID(),
      from,
      profileName: "Ana",
      text,
      sentAt: clock.now(),
    }))!;
  };
  const conversationId = await receive("Quanto custa?");
  const worker = createLiveBot({
    burst: null,
    db,
    clock,
    model,
    queue,
    notifier,
    getSender: () => sender,
    allowance: createTestBotAllowance(canReply),
  });
  const repository = createConversationRepository(db, scope);
  const jobs = createTestJobQueue();
  const inbox = createWebhookInbox({
    db,
    clock,
    queue: jobs,
    notifier,
    appSecret: metaAppSecret,
    bot: worker,
  });
  // Delivers signed Meta changes and processes them as the inbox job would.
  const deliver = async (...changes: { field: string; value: unknown }[]) => {
    const body = metaDelivery(...changes);
    await inbox.receive({ body, signature: signMetaDelivery(body) });
    for (const job of jobs.take()) await inbox.process(job.inboxEventId);
  };
  const timestamp = () => String(Math.floor(clock.now().getTime() / 1000));
  return {
    ...seeded,
    model,
    sender,
    queue,
    notifier,
    conversationId,
    receive,
    deliver,
    timestamp,
    worker,
    repository,
    controls: createHandoffControls({ db, clock, notifier }),
    replies: createReplyService({
      db,
      clock,
      notifier,
      getSender: () => sender,
    }),
    ownership: async () => {
      const found = await repository.getConversation(conversationId);
      return {
        owner: found?.owner,
        handoffReason: found?.handoffReason,
        waiting: found?.waiting,
      };
    },
  };
};

test("Assumir silences the Bot without sending anything to the Contact", async () => {
  const { scope, sender, conversationId, worker, controls, ownership } = await setup();

  expect(await controls.takeOver(scope, conversationId)).toEqual({ ok: true });
  await worker.run(conversationId);

  expect(sender.sent).toEqual([]);
  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "claimed",
    waiting: true,
  });
});

test("a dashboard reply silences the Bot, even when its send fails", async () => {
  const { scope, sender, conversationId, receive, worker, replies, ownership } = await setup();
  sender.failNext();

  expect(
    await replies.sendReply(scope, {
      conversationId,
      text: "Já vejo para você",
    }),
  ).toEqual({
    ok: false,
    error: "send_failed",
  });
  await receive("Oi?");
  await worker.run(conversationId);

  expect(sender.sent).toEqual([]);
  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "dashboard_reply",
    waiting: true,
  });
});

test("a reply from the WhatsApp Business app, seen through its echo, silences the Bot", async () => {
  const { phoneNumberId, sender, conversationId, deliver, timestamp, worker, ownership } =
    await setup();

  await deliver(
    messageEchoChange({
      phoneNumberId,
      wamid: "wamid.APP1",
      to: contactPhone,
      timestamp: timestamp(),
    }),
  );
  await worker.run(conversationId);

  expect(sender.sent).toEqual([]);
  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "app_reply",
    waiting: true,
  });
});

for (const type of ["image", "audio", "video", "document", "sticker"])
  test(`a ${type} sent from the WhatsApp Business app silences the Bot, once`, async () => {
    const { scope, phoneNumberId, sender, conversationId, deliver, timestamp, worker, ownership } =
      await setup();
    const echo = messageEchoChange({
      phoneNumberId,
      wamid: "wamid.APPMEDIA1",
      to: contactPhone,
      type,
      timestamp: timestamp(),
    });

    await deliver(echo);
    // Redelivered, as Meta may.
    await deliver(echo);
    await worker.run(conversationId);

    expect(sender.sent).toEqual([]);
    expect(await ownership()).toEqual({
      owner: "team",
      handoffReason: "app_reply",
      waiting: true,
    });
    expect(await handoffEvents(conversationId)).toEqual([
      {
        tenantId: scope.tenantId,
        reason: "app_reply",
        actor: "member",
        memberId: null,
      },
    ]);
  });

test("the Bot's own echoes, app edits and imported history cause no Handoff", async () => {
  const fixture = await setup();
  const { phoneNumberId, model, sender, conversationId, receive, deliver, timestamp } = fixture;
  const { worker, ownership } = fixture;
  model.script({ text: "O corte custa R$ 80." });
  // The echo of the Bot's reply arrives before Meta answers the send.
  sender.beforeAnswering((wamid) =>
    deliver(
      messageEchoChange({
        phoneNumberId,
        wamid,
        to: contactPhone,
        timestamp: timestamp(),
      }),
    ),
  );
  await worker.run(conversationId);
  sender.beforeAnswering(async () => {});
  // And once more after the wamid is stored.
  await deliver(
    messageEchoChange({
      phoneNumberId,
      wamid: "wamid.OUT1",
      to: contactPhone,
      timestamp: timestamp(),
    }),
  );
  await deliver(
    referencingChange({
      phoneNumberId,
      wamid: "wamid.EDIT1",
      originalWamid: "wamid.OUT1",
      type: "edit",
      by: "app",
      phone: contactPhone,
      timestamp: timestamp(),
    }),
    referencingChange({
      phoneNumberId,
      wamid: "wamid.REVOKE1",
      originalWamid: "wamid.OUT1",
      type: "revoke",
      by: "app",
      phone: contactPhone,
      timestamp: timestamp(),
    }),
    historyChange({
      phoneNumberId,
      threads: [
        {
          id: contactPhone,
          messages: [
            {
              wamid: "wamid.OLD1",
              from: "5511999990000",
              timestamp: "1792400000",
            },
          ],
        },
      ],
    }),
  );
  expect(await ownership()).toEqual({
    owner: "bot",
    handoffReason: null,
    waiting: false,
  });

  await receive("E a barba?");
  model.script({ text: "A barba custa R$ 40." });
  await worker.run(conversationId);
  expect(sender.sent.map(({ text }) => text)).toEqual([
    "O corte custa R$ 80.",
    "A barba custa R$ 40.",
  ]);
});

for (const type of ["text", "audio"])
  test(`an app ${type} reply arriving while the Bot's reply awaits Meta hands off once the send settles`, async () => {
    const fixture = await setup();
    const { phoneNumberId, model, sender, conversationId, receive, deliver, timestamp } = fixture;
    const { worker, ownership } = fixture;
    model.script({ text: "O corte custa R$ 80." });
    sender.beforeAnswering(() =>
      deliver(
        messageEchoChange({
          phoneNumberId,
          wamid: "wamid.APP1",
          to: contactPhone,
          type,
          timestamp: timestamp(),
        }),
      ),
    );
    await worker.run(conversationId);

    expect(await ownership()).toEqual({
      owner: "team",
      handoffReason: "app_reply",
      waiting: true,
    });
    await receive("Obrigada!");
    model.script({ text: "Por nada." });
    await worker.run(conversationId);
    expect(sender.sent).toHaveLength(1);
  });

test("any Member can return the Bot, which answers only the next Contact message", async () => {
  const { scope, model, sender, conversationId, receive, worker, controls, ownership } =
    await setup();
  const attendant = await addAttendant(scope.tenantId);
  await controls.takeOver(scope, conversationId);
  await receive("Alguém aí?");
  await worker.run(conversationId);

  expect(await controls.returnToBot(attendant, conversationId)).toEqual({
    ok: true,
  });
  // "Devolver ao Bot" keeps the Conversation on the waiting list.
  expect(await ownership()).toEqual({
    owner: "bot",
    handoffReason: "claimed",
    waiting: true,
  });
  await worker.run(conversationId);
  expect(sender.sent).toEqual([]);

  await receive("Vocês abrem sábado?");
  model.script({ text: "Abrimos sim." });
  await worker.run(conversationId);
  expect(sender.sent.map(({ text }) => text)).toEqual(["Abrimos sim."]);
  const contactTexts = model.requests
    .at(-1)!
    .messages.filter((entry) => entry.role === "user")
    .map((entry) => ("text" in entry ? entry.text : ""));
  expect(contactTexts.at(-1)).toBe("Vocês abrem sábado?");
});

test("a Member bulk returns selected Handoffs without backlog replies, answering only new messages", async () => {
  const { scope, model, sender, conversationId, receive, worker, controls, repository, notifier } =
    await setup();
  const secondPhone = "5511999990002";
  const secondId = await receive("Olá", secondPhone);
  const unselectedId = await receive("Oi", "5511999990003");
  for (const id of [conversationId, secondId, unselectedId]) await controls.takeOver(scope, id);
  await receive("Alguém aí?");
  await receive("Estou aguardando", secondPhone);
  const attendant = await addAttendant(scope.tenantId);
  notifier.pings.length = 0;

  expect(await controls.bulkReturnToBot(attendant, [conversationId, secondId])).toEqual({
    ok: true,
  });
  for (const id of [conversationId, secondId]) {
    expect(await repository.getConversation(id)).toMatchObject({
      owner: "bot",
      handoffReason: "claimed",
      waiting: true,
    });
    expect(await worker.run(id)).toBe("skipped");
  }
  expect(sender.sent).toEqual([]);
  expect(await repository.getConversation(unselectedId)).toMatchObject({
    owner: "team",
  });
  expect(notifier.pings.map(({ ping }) => ping)).toEqual(
    expect.arrayContaining([{ conversationId }, { conversationId: secondId }]),
  );

  await receive("Vocês abrem sábado?");
  model.script({ text: "Abrimos sim." });
  await worker.run(conversationId);
  await receive("E domingo?", secondPhone);
  model.script({ text: "Domingo fechamos." });
  await worker.run(secondId);
  expect(sender.sent.map((send) => ({ to: "to" in send && send.to, text: send.text }))).toEqual([
    { to: contactPhone, text: "Abrimos sim." },
    { to: secondPhone, text: "Domingo fechamos." },
  ]);
});

test("bulk return refuses a mixed-Tenant or missing selection without changing any Conversation", async () => {
  const { scope, clock, conversationId, controls, repository, notifier } = await setup();
  const other = await seedLiveBot(db);
  const foreignId = (await recordInboundTextMessage(db, other.route, {
    wamid: "wamid.FOREIGN",
    from: contactPhone,
    profileName: "Ana",
    text: "Oi",
    sentAt: clock.now(),
  }))!;
  const foreignRepository = createConversationRepository(db, other.scope);
  await controls.takeOver(scope, conversationId);
  await controls.takeOver(other.scope, foreignId);
  notifier.pings.length = 0;

  for (const unavailable of [foreignId, crypto.randomUUID()]) {
    expect(await controls.bulkReturnToBot(scope, [conversationId, unavailable])).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await repository.getConversation(conversationId)).toMatchObject({
      owner: "team",
    });
    expect(await foreignRepository.getConversation(foreignId)).toMatchObject({
      owner: "team",
    });
  }
  expect(notifier.pings).toEqual([]);
});

test("bulk return tolerates duplicate and already-returned selections without settling a live Bot turn", async () => {
  const { scope, model, sender, conversationId, receive, worker, controls, repository } =
    await setup();
  const secondId = await receive("Oi", "5511999990002");
  await controls.takeOver(scope, secondId);

  expect(await controls.bulkReturnToBot(scope, [conversationId, secondId, secondId])).toEqual({
    ok: true,
  });
  expect(await repository.getConversation(secondId)).toMatchObject({
    owner: "bot",
    waiting: true,
  });
  model.script({ text: "O corte custa R$ 80." });
  await worker.run(conversationId);
  await worker.run(secondId);
  expect(sender.sent.map(({ text }) => text)).toEqual(["O corte custa R$ 80."]);
});

test("Resolvida returns the Bot and clears the waiting item", async () => {
  const { scope, model, sender, conversationId, receive, worker, controls, ownership } =
    await setup();
  await controls.takeOver(scope, conversationId);
  await receive("Alguém aí?");

  expect(await controls.resolve(scope, conversationId)).toEqual({ ok: true });
  expect(await ownership()).toEqual({
    owner: "bot",
    handoffReason: null,
    waiting: false,
  });
  await worker.run(conversationId);
  expect(sender.sent).toEqual([]);
  await receive("Vocês abrem sábado?");
  model.script({ text: "Abrimos sim." });
  await worker.run(conversationId);
  expect(sender.sent.map(({ text }) => text)).toEqual(["Abrimos sim."]);
});

test("Handoff controls refuse another Tenant's Conversation", async () => {
  const { conversationId, controls, ownership } = await setup();
  const other = await seedLiveBot(db);
  for (const command of [controls.takeOver, controls.returnToBot, controls.resolve])
    expect(await command(other.scope, conversationId)).toEqual({
      ok: false,
      error: "not_found",
    });
  expect(await ownership()).toEqual({
    owner: "bot",
    handoffReason: null,
    waiting: false,
  });
});

test("a Handoff arriving between turn start and send prevents the send", async () => {
  const fixture = await setup();
  const { scope, phoneNumberId, model, sender, conversationId, deliver, timestamp } = fixture;
  const { worker, controls, replies } = fixture;
  const handoffs = [
    () => controls.takeOver(scope, conversationId),
    () => replies.sendReply(scope, { conversationId, text: "Deixa comigo" }),
    () =>
      deliver(
        messageEchoChange({
          phoneNumberId,
          wamid: "wamid.APP1",
          to: contactPhone,
          timestamp: timestamp(),
        }),
      ),
  ];
  for (const handoff of handoffs) {
    duringGeneration(model, handoff);
    model.script({ text: "O corte custa R$ 80." });
    await worker.run(conversationId);
    expect(sender.sent.filter(({ text }) => text === "O corte custa R$ 80.")).toEqual([]);
    await controls.returnToBot(scope, conversationId);
    await fixture.receive("Quanto custa?");
  }
});

test("a Handoff and resume during generation never answer the Handoff backlog", async () => {
  const { scope, model, sender, conversationId, worker, controls, ownership } = await setup();
  duringGeneration(model, async () => {
    await controls.takeOver(scope, conversationId);
    await controls.resolve(scope, conversationId);
  });
  model.script({ text: "O corte custa R$ 80." });

  await worker.run(conversationId);

  expect(sender.sent).toEqual([]);
  expect(await ownership()).toEqual({
    owner: "bot",
    handoffReason: null,
    waiting: false,
  });
});

test("a Bot-initiated Handoff tells the Contact and joins the waiting list", async () => {
  const { model, sender, conversationId, worker, ownership } = await setup();
  model.script({
    toolCalls: [{ id: "handoff", name: "handoff", input: { reason: "contact_request" } }],
  });

  await worker.run(conversationId);

  expect(sender.sent.map(({ text }) => text)).toEqual([
    "Certo, vou chamar alguém da equipe para continuar o atendimento.",
  ]);
  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "contact_request",
    waiting: true,
  });
});

test("the waiting filter lists Conversations until they are resolved", async () => {
  const { scope, route, clock, conversationId, controls, repository } = await setup();
  await recordInboundTextMessage(db, route, {
    wamid: "wamid.OTHER",
    from: "5511999990002",
    profileName: "Bia",
    text: "Oi",
    sentAt: clock.now(),
  });
  const waitingIds = async () =>
    (await repository.listConversations({ waiting: true })).conversations.map(({ id }) => id);

  expect(await waitingIds()).toEqual([]);
  await controls.takeOver(scope, conversationId);
  expect(await waitingIds()).toEqual([conversationId]);
  await controls.returnToBot(scope, conversationId);
  expect(await waitingIds()).toEqual([conversationId]);
  await controls.resolve(scope, conversationId);
  expect(await waitingIds()).toEqual([]);
  expect((await repository.listConversations()).conversations).toHaveLength(2);
});

test("a failed Bot send after Assumir keeps the Member's Handoff reason", async () => {
  const { scope, model, sender, conversationId, worker, controls, ownership } = await setup();
  model.script({ text: "O corte custa R$ 80." });
  sender.beforeAnswering(async () => {
    await controls.takeOver(scope, conversationId);
    throw new Error("connection lost after Meta accepted");
  });

  await worker.run(conversationId);

  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "claimed",
    waiting: true,
  });
});

test("a live turn's Handoff needs its lease, and only a change of hands notifies the inbox", async () => {
  const { route, conversationId, notifier, ownership } = await setup();
  await db
    .update(conversation)
    .set({ botLeaseToken: "holder" })
    .where(eq(conversation.id, conversationId));
  const pings = notifier.pings.length;
  const handOff = (leaseToken: string, reason: "allowance_exhausted" | "bot_unavailable") =>
    handOffAndNotify(db, notifier, route, conversationId, reason, {
      leaseToken,
    });

  expect(await handOff("expired-holder", "allowance_exhausted")).toBe(false);
  expect(await ownership()).toEqual({
    owner: "bot",
    handoffReason: null,
    waiting: false,
  });
  expect(await handOff("holder", "allowance_exhausted")).toBe(true);
  expect(await handOff("holder", "bot_unavailable")).toBe(false);

  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "allowance_exhausted",
    waiting: true,
  });
  expect(notifier.pings.slice(pings)).toEqual([
    { tenantId: route.tenantId, ping: { conversationId } },
  ]);
});

type Fixture = Awaited<ReturnType<typeof setup>>;

const dayMs = 24 * 60 * 60 * 1000;

const unansweredTexts = async (conversationId: string) =>
  (
    await db
      .select({ text: message.text })
      .from(message)
      .where(
        and(
          eq(message.conversationId, conversationId),
          eq(message.origin, "contact"),
          eq(message.botAnswered, false),
        ),
      )
  ).map(({ text }) => text);

// The Model fails, so the turn hands the Conversation off as "Bot indisponível".
const failModel = async ({ model, conversationId, worker, ownership }: Fixture) => {
  model.script(new Error("provider down"));
  await worker.run(conversationId);
  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "bot_unavailable",
    waiting: true,
  });
};

test("after a Bot indisponível Handoff, the Contact's next messages return the Bot, which answers them", async () => {
  const fixture = await setup();
  const { model, sender, conversationId, receive, worker, ownership } = fixture;
  await failModel(fixture);
  const sentBefore = sender.sent.length;

  await receive("Alô?");
  // Still waiting, with its reason, as after "Devolver ao Bot".
  expect(await ownership()).toEqual({
    owner: "bot",
    handoffReason: "bot_unavailable",
    waiting: true,
  });
  await receive("Ainda estão aí?");
  model.script({ text: "Estamos sim! O corte custa R$ 80." });
  await worker.run(conversationId);

  expect(sender.sent.slice(sentBefore).map(({ text }) => text)).toEqual([
    "Estamos sim! O corte custa R$ 80.",
  ]);
  const contactTexts = model.requests
    .at(-1)!
    .messages.filter((entry) => entry.role === "user")
    .map((entry) => ("text" in entry ? entry.text : ""));
  // One turn answers both messages.
  expect(contactTexts.at(-1)).toBe("Alô?\n\nAinda estão aí?");
  expect(await unansweredTexts(conversationId)).toEqual([]);
});

const unavailableNotice = "No momento não consigo responder, vou chamar alguém da equipe.";

test("a long Model outage sends the unavailability notice once, until a turn succeeds", async () => {
  const fixture = await setup();
  const { model, sender, conversationId, receive, worker, ownership, notifier } = fixture;
  const sentTexts = () => sender.sent.map(({ text }) => text);
  await failModel(fixture);
  expect(sentTexts()).toEqual([unavailableNotice]);

  // Each further message returns the Bot, which fails again without a second notice.
  for (const text of ["Alô?", "Ainda estão aí?"]) {
    await receive(text);
    const pings = notifier.pings.length;
    await failModel(fixture);
    expect(notifier.pings.length).toBeGreaterThan(pings);
  }
  expect(sentTexts()).toEqual([unavailableNotice]);
  // Nobody answered them: the next return leaves them to the Bot.
  expect(await unansweredTexts(conversationId)).toEqual(["Alô?", "Ainda estão aí?"]);

  await receive("Oi?");
  model.script({ text: "Estamos sim!" });
  await worker.run(conversationId);
  expect(await unansweredTexts(conversationId)).toEqual([]);
  expect(await ownership()).toMatchObject({ owner: "bot" });

  // The Model answered, so the next outage tells the Contact again.
  await receive("E amanhã?");
  await failModel(fixture);
  expect(sentTexts()).toEqual([unavailableNotice, "Estamos sim!", unavailableNotice]);
});

test("after a Member returns the Conversation, the next outage sends the notice again", async () => {
  const fixture = await setup();
  const { scope, sender, conversationId, receive, controls } = fixture;
  await failModel(fixture);
  await controls.returnToBot(scope, conversationId);

  await receive("Alô?");
  await failModel(fixture);

  expect(sender.sent.map(({ text }) => text)).toEqual([unavailableNotice, unavailableNotice]);
});

test.each([
  [
    "Assumir",
    ({ scope, controls, conversationId }: Fixture) => controls.takeOver(scope, conversationId),
  ],
  [
    "a dashboard reply",
    ({ scope, replies, conversationId }: Fixture) =>
      replies.sendReply(scope, { conversationId, text: "Já vejo para você" }),
  ],
  [
    "an app reply",
    ({ phoneNumberId, deliver, timestamp }: Fixture) =>
      deliver(
        messageEchoChange({
          phoneNumberId,
          wamid: "wamid.APP1",
          to: contactPhone,
          timestamp: timestamp(),
        }),
      ),
  ],
] as const)(
  "after %s, a Bot indisponível Handoff stays with the team on the Contact's next message",
  async (_action, act) => {
    const fixture = await setup();
    const { sender, conversationId, receive, worker, ownership } = fixture;
    await failModel(fixture);
    await act(fixture);
    const sentBefore = sender.sent.length;

    await receive("Alô?");
    await worker.run(conversationId);

    expect(await ownership()).toEqual({
      owner: "team",
      handoffReason: "bot_unavailable",
      waiting: true,
    });
    expect(sender.sent.length).toBe(sentBefore);
  },
);

test("other Handoffs stay with the team on the Contact's next message", async () => {
  const { route, notifier, conversationId, receive, ownership } = await setup();
  await handOffAndNotify(db, notifier, route, conversationId, "allowance_exhausted");

  await receive("Alô?");

  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "allowance_exhausted",
    waiting: true,
  });
});

test("an audio after a Bot indisponível Handoff returns the Bot, which hands off again for the audio", async () => {
  const fixture = await setup();
  const { route, clock, ownership } = fixture;
  await failModel(fixture);

  clock.advance(1000);
  await recordInboundMessage(db, route, {
    wamid: "wamid.AUDIO1",
    from: contactPhone,
    profileName: "Ana",
    type: "audio",
    text: null,
    sentAt: clock.now(),
  });

  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "no_answer",
    waiting: true,
  });
});

const mediaPlaceholders = [
  ["audio", "[Unsupported audio attachment; no caption]"],
  ["image", "[Unsupported image attachment; no caption]"],
  ["video", "[Unsupported video attachment; no caption]"],
  ["document", "[Unsupported document attachment; no caption]"],
  ["sticker", "[Unsupported sticker attachment; no caption]"],
  // A kind the platform does not file by name, such as a location.
  ["location", "[Unsupported attachment; no caption]"],
] as const;

// Answers the first text, files the media through `send`, marks the Conversation
// resolved, then returns what the Model was sent for the Contact's next text.
const answerAfterMedia = async (fixture: Fixture, send: () => Promise<unknown>) => {
  const { scope, clock, model, sender, conversationId, receive, worker, controls } = fixture;
  model.script({ text: "O corte custa R$ 80." });
  await worker.run(conversationId);
  clock.advance(1000);
  await send();
  await controls.resolve(scope, conversationId);

  await receive("Vocês abrem sábado?");
  model.script({ text: "Abrimos sim." });
  await worker.run(conversationId);

  expect(sender.sent.at(-1)?.text).toBe("Abrimos sim.");
  expect(await fixture.ownership()).toMatchObject({ owner: "bot", waiting: false });
  return model.requests.at(-1)!.messages;
};

test.each(mediaPlaceholders)(
  "the Bot answers the Contact's next text after their %s handed off and a Member resolved it",
  async (type, placeholder) => {
    const fixture = await setup();
    const { scope, phoneNumberId, clock, conversationId, deliver, timestamp, replies, ownership } =
      fixture;

    const messages = await answerAfterMedia(fixture, async () => {
      await deliver(
        mediaMessageChange({
          phoneNumberId,
          wamid: "wamid.MEDIA1",
          from: contactPhone,
          type,
          timestamp: timestamp(),
        }),
      );
      expect(await ownership()).toMatchObject({ owner: "team", handoffReason: "no_answer" });
      clock.advance(1000);
      await replies.sendReply(scope, { conversationId, text: "Já te ouvi, pode vir" });
    });

    expect(messages).toEqual([
      { role: "user", text: "Quanto custa?" },
      { role: "assistant", text: "O corte custa R$ 80." },
      { role: "user", text: placeholder },
      { role: "assistant", text: "[Team member] Já te ouvi, pode vir" },
      { role: "user", text: "Vocês abrem sábado?" },
    ]);
  },
);

test.each(mediaPlaceholders)(
  "the Bot answers the Contact's next text after a Member's %s from the app, and knows it was sent",
  async (type, placeholder) => {
    const fixture = await setup();
    const { phoneNumberId, deliver, timestamp, ownership } = fixture;

    const messages = await answerAfterMedia(fixture, async () => {
      await deliver(
        messageEchoChange({
          phoneNumberId,
          wamid: "wamid.APPMEDIA1",
          to: contactPhone,
          type,
          timestamp: timestamp(),
        }),
      );
      expect(await ownership()).toMatchObject({ owner: "team", handoffReason: "app_reply" });
    });

    expect(messages).toEqual([
      { role: "user", text: "Quanto custa?" },
      { role: "assistant", text: "O corte custa R$ 80." },
      { role: "assistant", text: `[Team member] ${placeholder}` },
      { role: "user", text: "Vocês abrem sábado?" },
    ]);
  },
);

test("a Handoff quiet for a whole service window returns to the Bot, which answers only the next message", async () => {
  const fixture = await setup();
  const { scope, model, sender, clock, notifier, conversationId, receive, worker, controls } =
    fixture;
  const { ownership } = fixture;
  await controls.takeOver(scope, conversationId);
  await receive("Alguém aí?");
  const sweep = () => returnQuietHandoffs({ db, clock, notifier });

  clock.advance(dayMs - 1000);
  await sweep();
  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "claimed",
    waiting: true,
  });

  clock.advance(1000);
  const pings = notifier.pings.length;
  await sweep();
  expect(await ownership()).toEqual({
    owner: "bot",
    handoffReason: "claimed",
    waiting: true,
  });
  expect(notifier.pings.slice(pings)).toEqual([
    { tenantId: scope.tenantId, ping: { conversationId } },
  ]);
  // The Handoff backlog is settled, as after "Devolver ao Bot".
  expect(await unansweredTexts(conversationId)).toEqual([]);

  await receive("Vocês abrem sábado?");
  model.script({ text: "Abrimos sim." });
  await worker.run(conversationId);
  expect(sender.sent.map(({ text }) => text)).toEqual(["Abrimos sim."]);
});

test("a message from either side keeps a Handoff with the team for another service window", async () => {
  const { scope, clock, notifier, conversationId, receive, controls, replies, ownership } =
    await setup();
  await controls.takeOver(scope, conversationId);
  const sweep = () => returnQuietHandoffs({ db, clock, notifier });

  clock.advance(20 * 60 * 60 * 1000);
  await replies.sendReply(scope, { conversationId, text: "Já vejo para você" });
  clock.advance(20 * 60 * 60 * 1000);
  await sweep();
  expect((await ownership()).owner).toBe("team");

  await receive("Obrigada!");
  clock.advance(dayMs - 1000);
  await sweep();
  expect((await ownership()).owner).toBe("team");

  clock.advance(1000);
  await sweep();
  expect((await ownership()).owner).toBe("bot");
});

// States and transitions (docs/handoff.md#states-and-transitions). Each test
// drives one transition and reads every ownership column afterwards.

// Every column that decides who owns a Conversation, checked against the
// combinations that must never occur.
const ownershipColumns = async (conversationId: string) => {
  const [found] = await db
    .select({
      owner: conversation.owner,
      handoffReason: conversation.handoffReason,
      waiting: conversation.waiting,
      resumeOnContactMessage: conversation.resumeOnContactMessage,
      returnedByMemberAt: conversation.returnedByMemberAt,
    })
    .from(conversation)
    .where(eq(conversation.id, conversationId));
  const columns = found!;
  expect(columns.waiting).toBe(columns.handoffReason !== null);
  if (columns.owner === "team") expect(columns.waiting).toBe(true);
  if (columns.resumeOnContactMessage)
    expect([columns.owner, columns.handoffReason]).toEqual(["team", "bot_unavailable"]);
  return columns;
};

// The Handoff events recorded for a Conversation, oldest first.
const handoffEvents = async (conversationId: string) =>
  (
    await db
      .select({
        tenantId: handoffEvent.tenantId,
        reason: handoffEvent.reason,
        actor: handoffEvent.actor,
        memberId: handoffEvent.memberId,
        occurredAt: handoffEvent.occurredAt,
      })
      .from(handoffEvent)
      .where(eq(handoffEvent.conversationId, conversationId))
      .orderBy(handoffEvent.occurredAt, handoffEvent.id)
  ).map(({ occurredAt, ...event }) => {
    expect(occurredAt).toBeInstanceOf(Date);
    return event;
  });

// The return events recorded for a Conversation, oldest first.
const botReturnEvents = async (conversationId: string) =>
  (
    await db
      .select({
        tenantId: botReturnEvent.tenantId,
        trigger: botReturnEvent.trigger,
        memberId: botReturnEvent.memberId,
        occurredAt: botReturnEvent.occurredAt,
      })
      .from(botReturnEvent)
      .where(eq(botReturnEvent.conversationId, conversationId))
      .orderBy(botReturnEvent.occurredAt, botReturnEvent.id)
  ).map(({ occurredAt, ...event }) => {
    expect(occurredAt).toBeInstanceOf(Date);
    return event;
  });

const memberReasons: ConversationHandoffReason[] = ["claimed", "dashboard_reply", "app_reply"];

const appEcho = ({ phoneNumberId, deliver, timestamp }: Fixture) =>
  deliver(
    messageEchoChange({
      phoneNumberId,
      wamid: "wamid.APP1",
      to: contactPhone,
      timestamp: timestamp(),
    }),
  );

// Meta reports the message as failed. A later timestamp is another delivery of
// the status, which the webhook inbox does not drop as a duplicate.
const failDelivery = (
  { phoneNumberId, deliver }: Fixture,
  wamid = "wamid.OUT1",
  { errorCode = 131026, timestamp = "1792497700" } = {},
) => deliver(statusChange({ phoneNumberId, wamid, status: "failed", errorCode, timestamp }));

const answerContact = async ({ model, worker, conversationId }: Fixture) => {
  model.script({ text: "O corte custa R$ 80." });
  await worker.run(conversationId);
};

// The echo of the Bot's own send, processed before Meta answers the send.
const ownEcho = ({ phoneNumberId, deliver, timestamp }: Fixture, wamid: string) =>
  deliver(messageEchoChange({ phoneNumberId, wamid, to: contactPhone, timestamp: timestamp() }));

type HandoffTransition = {
  trigger: string;
  reason: ConversationHandoffReason;
  canReply?: BotAllowance["canReply"];
  act: (fixture: Fixture) => Promise<unknown>;
};

const handoffTransitions: HandoffTransition[] = [
  {
    trigger: "Assumir",
    reason: "claimed",
    act: ({ scope, controls, conversationId }) => controls.takeOver(scope, conversationId),
  },
  {
    trigger: "a dashboard reply",
    reason: "dashboard_reply",
    act: ({ scope, replies, conversationId }) =>
      replies.sendReply(scope, { conversationId, text: "Já vejo para você" }),
  },
  { trigger: "an app echo", reason: "app_reply", act: appEcho },
  {
    trigger: "an app echo filed while the Bot's reply awaited its wamid",
    reason: "app_reply",
    act: (fixture) => {
      fixture.model.script({ text: "O corte custa R$ 80." });
      fixture.sender.beforeAnswering(() => appEcho(fixture));
      return fixture.worker.run(fixture.conversationId);
    },
  },
  {
    trigger: "an audio from the Contact",
    reason: "no_answer",
    act: ({ route, clock }) => {
      clock.advance(1000);
      return recordInboundMessage(db, route, {
        wamid: "wamid.AUDIO1",
        from: contactPhone,
        profileName: "Ana",
        type: "audio",
        text: null,
        sentAt: clock.now(),
      });
    },
  },
  {
    trigger: "the Model's Handoff, at reservation",
    reason: "contact_request",
    act: ({ model, worker, conversationId }) => {
      model.script({
        toolCalls: [
          {
            id: "handoff",
            name: "handoff",
            input: { reason: "contact_request" },
          },
        ],
      });
      return worker.run(conversationId);
    },
  },
  {
    trigger: "the Model's unavailability notice, at reservation",
    reason: "bot_unavailable",
    act: ({ model, worker, conversationId }) => {
      model.script(new Error("provider down"));
      return worker.run(conversationId);
    },
  },
  {
    trigger: "the reply gate, under the Bot lease",
    reason: "allowance_exhausted",
    canReply: async () => false,
    act: ({ worker, conversationId }) => worker.run(conversationId),
  },
  {
    trigger: "a failed Bot send",
    reason: "bot_unavailable",
    act: ({ model, sender, worker, conversationId }) => {
      model.script({ text: "O corte custa R$ 80." });
      sender.failNext();
      return worker.run(conversationId);
    },
  },
  {
    trigger: "a Bot reply Meta reports as failed",
    reason: "reply_undelivered",
    act: async (fixture) => {
      await answerContact(fixture);
      await failDelivery(fixture);
    },
  },
  {
    trigger: "a Bot reply Meta reports as failed before its wamid is stored",
    reason: "reply_undelivered",
    act: (fixture) => {
      fixture.sender.beforeAnswering((wamid) => failDelivery(fixture, wamid));
      return answerContact(fixture);
    },
  },
  {
    trigger: "a Bot reply whose echo Meta reports as failed before its wamid is stored",
    reason: "reply_undelivered",
    act: (fixture) => {
      fixture.sender.beforeAnswering(async (wamid) => {
        await ownEcho(fixture, wamid);
        await failDelivery(fixture, wamid);
      });
      return answerContact(fixture);
    },
  },
  {
    trigger:
      "a Bot reply whose echo arrives after its failed status and before its wamid is stored",
    reason: "reply_undelivered",
    act: (fixture) => {
      fixture.sender.beforeAnswering(async (wamid) => {
        await failDelivery(fixture, wamid);
        await ownEcho(fixture, wamid);
      });
      return answerContact(fixture);
    },
  },
  {
    trigger: "the sweep, failing a Bot reply stranded by a crashed turn",
    reason: "bot_unavailable",
    act: async ({ scope, clock, worker, conversationId }) => {
      await db.insert(message).values({
        tenantId: scope.tenantId,
        conversationId,
        direction: "outbound",
        origin: "bot",
        status: "pending",
        type: "text",
        text: "O corte custa R$ 80.",
        sentAt: clock.now(),
        createdAt: clock.now(),
      });
      await db
        .update(conversation)
        .set({ botLeaseToken: "crashed", botLeaseUntil: clock.now() })
        .where(eq(conversation.id, conversationId));
      clock.advance(3 * 60_000);
      return worker.sweep();
    },
  },
];

test.each(handoffTransitions.map((transition) => [transition.trigger, transition] as const))(
  "Handoff by %s moves a Bot-owned Conversation to the team and records one event",
  async (_trigger, { reason, canReply, act }) => {
    const fixture = await setup({ canReply });

    await act(fixture);

    expect(await ownershipColumns(fixture.conversationId)).toEqual({
      owner: "team",
      handoffReason: reason,
      waiting: true,
      resumeOnContactMessage: reason === "bot_unavailable",
      returnedByMemberAt: null,
    });
    // Only Assumir and a dashboard reply know which Member acted.
    const knownMember = reason === "claimed" || reason === "dashboard_reply";
    expect(await handoffEvents(fixture.conversationId)).toEqual([
      {
        tenantId: fixture.scope.tenantId,
        reason,
        actor: memberReasons.includes(reason) ? "member" : "bot",
        memberId: knownMember ? fixture.scope.memberId : null,
      },
    ]);
  },
);

test("every Handoff reason records one event when the Conversation changes hands, and none when it does not", async () => {
  const { scope, route, notifier, conversationId, controls } = await setup();
  const reasons: ConversationHandoffReason[] = [
    "no_answer",
    "contact_request",
    "handoff_topic",
    "bot_unavailable",
    "reply_undelivered",
    "allowance_exhausted",
    "contact_cap_reached",
    "claimed",
    "dashboard_reply",
    "app_reply",
  ];

  for (const reason of reasons) {
    expect(await handOffAndNotify(db, notifier, route, conversationId, reason)).toBe(true);
    // Already with the team: no change of hands, no event.
    expect(await handOffAndNotify(db, notifier, route, conversationId, reason)).toBe(false);
    await controls.returnToBot(scope, conversationId);
  }

  expect(await handoffEvents(conversationId)).toEqual(
    reasons.map((reason) => ({
      tenantId: route.tenantId,
      reason,
      actor: memberReasons.includes(reason) ? "member" : "bot",
      memberId: null,
    })),
  );
});

// The Bot's messages, oldest first, with what Meta said of their delivery.
const botMessages = async (conversationId: string) =>
  db
    .select({ text: message.text, status: message.status, failureCode: message.failureCode })
    .from(message)
    .where(and(eq(message.conversationId, conversationId), eq(message.origin, "bot")))
    .orderBy(message.sentAt, message.id);

const handoffAlerts = async ({ scope, clock }: Fixture) =>
  (await createMemberAlerts({ db, clock }, scope).list()).alerts.filter(
    ({ kind }) => kind === "handoff",
  );

const beforeItsWamid = (fixture: Fixture) => {
  fixture.sender.beforeAnswering((wamid) => failDelivery(fixture, wamid));
  return answerContact(fixture);
};

test.each([
  [
    "after it was sent",
    async (fixture: Fixture) => {
      await answerContact(fixture);
      await failDelivery(fixture);
    },
  ],
  ["before its wamid was stored", beforeItsWamid],
  [
    "through its echo, before its wamid was stored",
    (fixture: Fixture) => {
      fixture.sender.beforeAnswering(async (wamid) => {
        await ownEcho(fixture, wamid);
        await failDelivery(fixture, wamid);
      });
      return answerContact(fixture);
    },
  ],
] as const)(
  "a Bot reply that failed %s alerts once, keeps Meta's code and is never resent",
  async (_when, act) => {
    const fixture = await setup();
    const { scope, conversationId, sender, notifier, queue, worker } = fixture;

    await act(fixture);
    await failDelivery(fixture, "wamid.OUT1", { timestamp: "1792497800" });
    queue.take();
    await worker.run(conversationId);
    await worker.sweep();

    const alerts = await handoffAlerts(fixture);
    expect(alerts).toMatchObject([{ conversationId, count: 1 }]);
    expect(notifier.alerts).toEqual([
      { tenantId: scope.tenantId, ping: { memberId: scope.memberId, alertId: alerts[0].id } },
    ]);
    expect(await handoffEvents(conversationId)).toHaveLength(1);
    expect(sender.attempts).toBe(1);
    expect(queue.take()).toEqual([]);
    expect(await botMessages(conversationId)).toEqual([
      { text: "O corte custa R$ 80.", status: "failed", failureCode: 131026 },
    ]);
  },
);

test("a failed status redelivered after Resolvida does not hand off again", async () => {
  const fixture = await setup();
  const { scope, conversationId, controls, ownership } = fixture;
  await answerContact(fixture);
  await failDelivery(fixture);
  await controls.resolve(scope, conversationId);

  await failDelivery(fixture, "wamid.OUT1", { timestamp: "1792497800" });

  expect(await ownership()).toEqual({ owner: "bot", handoffReason: null, waiting: false });
  expect(await handoffAlerts(fixture)).toMatchObject([{ count: 1 }]);
});

test.each([
  [
    "a Member",
    "claimed",
    0,
    async (fixture: Fixture) => {
      await answerContact(fixture);
      await fixture.controls.takeOver(fixture.scope, fixture.conversationId);
    },
  ],
  [
    "the Model's own Handoff",
    "contact_request",
    1,
    ({ model, worker, conversationId }: Fixture) => {
      model.script({
        toolCalls: [{ id: "handoff", name: "handoff", input: { reason: "contact_request" } }],
      });
      return worker.run(conversationId);
    },
  ],
  ["the Model's unavailability", "bot_unavailable", 1, (fixture: Fixture) => failModel(fixture)],
] as const)(
  "a Bot reply that fails once the Conversation is with the team through %s keeps its reason and raises no Alert",
  async (_who, reason, alertCount, act) => {
    const fixture = await setup();
    await act(fixture);
    const before = await ownershipColumns(fixture.conversationId);

    await failDelivery(fixture);

    expect(await ownershipColumns(fixture.conversationId)).toEqual(before);
    expect(before).toMatchObject({ owner: "team", handoffReason: reason });
    const alerts = await handoffAlerts(fixture);
    expect(alerts.map(({ count }) => count)).toEqual(Array(alertCount).fill(1));
    expect(await handoffEvents(fixture.conversationId)).toHaveLength(1);
  },
);

test("a Conversation handed off for an undelivered reply stays with the team when the Contact writes again", async () => {
  const fixture = await setup();
  const { conversationId, receive, worker, sender, ownership } = fixture;
  await answerContact(fixture);
  await failDelivery(fixture);

  await receive("Alô?");
  await worker.run(conversationId);

  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "reply_undelivered",
    waiting: true,
  });
  expect(sender.sent).toHaveLength(1);
});

test("a dashboard reply Meta reports as failed hands off and alerts nobody again", async () => {
  const fixture = await setup();
  const { scope, conversationId, controls, replies, ownership } = fixture;
  await replies.sendReply(scope, { conversationId, text: "Já vejo para você" });
  await controls.resolve(scope, conversationId);

  await failDelivery(fixture);

  expect(await ownership()).toEqual({ owner: "bot", handoffReason: null, waiting: false });
  expect(await handoffAlerts(fixture)).toEqual([]);
});

test("a Member's app reply filed while the failed Bot reply awaited its wamid keeps app_reply", async () => {
  const fixture = await setup();
  fixture.sender.beforeAnswering(async (wamid) => {
    await appEcho(fixture);
    await failDelivery(fixture, wamid);
  });

  await answerContact(fixture);

  expect(await fixture.ownership()).toEqual({
    owner: "team",
    handoffReason: "app_reply",
    waiting: true,
  });
  expect(await handoffAlerts(fixture)).toEqual([]);
});

test("an unavailability notice Meta could not deliver is sent by the next outage", async () => {
  const fixture = await setup();
  const { sender, receive } = fixture;
  await failModel(fixture);
  await failDelivery(fixture);

  await receive("Alô?");
  await failModel(fixture);

  expect(sender.sent.map(({ text }) => text)).toEqual([unavailableNotice, unavailableNotice]);
});

test("an earlier reply's late failure does not send a delivered unavailability notice again", async () => {
  const fixture = await setup();
  const { sender, receive } = fixture;
  await answerContact(fixture);
  await receive("E a barba?");
  await failModel(fixture);
  await failDelivery(fixture, "wamid.OUT1");

  await receive("Alô?");
  await failModel(fixture);

  expect(sender.sent.map(({ text }) => text)).toEqual(["O corte custa R$ 80.", unavailableNotice]);
});

test("a Member's Handoff records that Member, and a Member's no-op Handoff records nothing", async () => {
  const { scope, conversationId, controls, replies } = await setup();
  const attendant = await addAttendant(scope.tenantId);

  await controls.takeOver(attendant, conversationId);
  await controls.takeOver(scope, conversationId);
  await replies.sendReply(scope, { conversationId, text: "Já vejo para você" });

  expect(await handoffEvents(conversationId)).toEqual([
    {
      tenantId: scope.tenantId,
      reason: "claimed",
      actor: "member",
      memberId: attendant.memberId,
    },
  ]);
});

test("a Handoff event commits or rolls back with the change of hands", async () => {
  const { route, clock, conversationId, ownership } = await setup();
  const [pending] = await db
    .insert(message)
    .values({
      tenantId: route.tenantId,
      conversationId,
      direction: "outbound",
      origin: "bot",
      status: "pending",
      type: "text",
      text: "O corte custa R$ 80.",
      sentAt: clock.now(),
      createdAt: clock.now(),
    })
    .returning({ id: message.id });
  // A Member's app reply filed while the Bot's reply awaited its wamid.
  await db.insert(message).values({
    tenantId: route.tenantId,
    conversationId,
    wamid: "wamid.APP1",
    direction: "outbound",
    origin: "app",
    status: "sent",
    type: "text",
    text: "Oi, aqui é da equipe",
    sentAt: clock.now(),
    echoUnresolved: true,
  });
  // Storing the wamid hands off as app_reply; the caller's next write fails.
  const acknowledge = (fail: boolean) =>
    db.transaction(async (tx) => {
      await recordSentWamid(tx, route, pending!.id, "wamid.OUT1");
      if (fail) throw new Error("reply usage write failed");
    });

  await expect(acknowledge(true)).rejects.toThrow("reply usage write failed");
  expect(await ownership()).toEqual({
    owner: "bot",
    handoffReason: null,
    waiting: false,
  });
  expect(await handoffEvents(conversationId)).toEqual([]);

  await acknowledge(false);
  expect(await ownership()).toEqual({
    owner: "team",
    handoffReason: "app_reply",
    waiting: true,
  });
  expect(await handoffEvents(conversationId)).toEqual([
    {
      tenantId: route.tenantId,
      reason: "app_reply",
      actor: "member",
      memberId: null,
    },
  ]);
});

test("Handoff events are deleted with their Conversation", async () => {
  const { scope, conversationId, controls } = await setup();
  await controls.takeOver(scope, conversationId);
  expect(await handoffEvents(conversationId)).toHaveLength(1);

  await db.delete(conversation).where(eq(conversation.id, conversationId));

  expect(await handoffEvents(conversationId)).toEqual([]);
});

test("a Handoff of a Conversation back with the Bot but still waiting takes the new reason", async () => {
  const { scope, clock, conversationId, controls, model, worker, receive } = await setup();
  await controls.takeOver(scope, conversationId);
  await controls.returnToBot(scope, conversationId);
  const returnedAt = clock.now();
  await receive("E a barba?");
  model.script({
    toolCalls: [{ id: "handoff", name: "handoff", input: { reason: "handoff_topic" } }],
  });

  await worker.run(conversationId);

  expect(await ownershipColumns(conversationId)).toEqual({
    owner: "team",
    handoffReason: "handoff_topic",
    waiting: true,
    resumeOnContactMessage: false,
    returnedByMemberAt: returnedAt,
  });
});

test("a Handoff of a team-owned Conversation keeps its reason, and only a Member's stops the return on the Contact's message", async () => {
  const fixture = await setup();
  const { scope, route, notifier, conversationId, controls } = fixture;
  await failModel(fixture);
  const awaitingContact = {
    owner: "team",
    handoffReason: "bot_unavailable",
    waiting: true,
    resumeOnContactMessage: true,
    returnedByMemberAt: null,
  } as const;

  expect(await handOffAndNotify(db, notifier, route, conversationId, "allowance_exhausted")).toBe(
    false,
  );
  expect(await ownershipColumns(conversationId)).toEqual(awaitingContact);

  await controls.takeOver(scope, conversationId);
  expect(await ownershipColumns(conversationId)).toEqual({
    ...awaitingContact,
    resumeOnContactMessage: false,
  });
});

test.each([
  [
    "Devolver ao Bot",
    ({ scope, controls, conversationId }: Fixture) => controls.returnToBot(scope, conversationId),
  ],
  [
    "a bulk Devolver ao Bot",
    ({ scope, controls, conversationId }: Fixture) =>
      controls.bulkReturnToBot(scope, [conversationId]),
  ],
] as const)(
  "%s keeps the reason and the waiting item, and settles the backlog",
  async (_command, act) => {
    const fixture = await setup();
    const { scope, clock, conversationId, controls, receive } = fixture;
    await controls.takeOver(scope, conversationId);
    await receive("Alguém aí?");
    clock.advance(1000);

    await act(fixture);

    expect(await ownershipColumns(conversationId)).toEqual({
      owner: "bot",
      handoffReason: "claimed",
      waiting: true,
      resumeOnContactMessage: false,
      returnedByMemberAt: clock.now(),
    });
    expect(await unansweredTexts(conversationId)).toEqual([]);
  },
);

test("Devolver ao Bot after an unacted Bot indisponível Handoff stops its return on the Contact's message", async () => {
  const fixture = await setup();
  const { scope, clock, conversationId, controls } = fixture;
  await failModel(fixture);
  clock.advance(1000);

  await controls.returnToBot(scope, conversationId);

  expect(await ownershipColumns(conversationId)).toEqual({
    owner: "bot",
    handoffReason: "bot_unavailable",
    waiting: true,
    resumeOnContactMessage: false,
    returnedByMemberAt: clock.now(),
  });
});

test("Resolvida clears the reason and the waiting item, and settles the backlog", async () => {
  const { scope, clock, conversationId, controls, receive } = await setup();
  await controls.takeOver(scope, conversationId);
  await receive("Alguém aí?");
  clock.advance(1000);

  await controls.resolve(scope, conversationId);

  expect(await ownershipColumns(conversationId)).toEqual({
    owner: "bot",
    handoffReason: null,
    waiting: false,
    resumeOnContactMessage: false,
    returnedByMemberAt: clock.now(),
  });
  expect(await unansweredTexts(conversationId)).toEqual([]);
});

test("the Contact's message after an unacted Bot indisponível Handoff leaves the backlog to the Bot", async () => {
  const fixture = await setup();
  const { conversationId, receive } = fixture;
  await failModel(fixture);

  await receive("Alô?");

  expect(await ownershipColumns(conversationId)).toEqual({
    owner: "bot",
    handoffReason: "bot_unavailable",
    waiting: true,
    resumeOnContactMessage: false,
    returnedByMemberAt: null,
  });
  expect(await unansweredTexts(conversationId)).toEqual(["Alô?"]);
});

test("the sweep's quiet-window return keeps the reason and the waiting item, and settles the backlog", async () => {
  const { scope, clock, notifier, conversationId, controls, receive } = await setup();
  await controls.takeOver(scope, conversationId);
  await receive("Alguém aí?");
  clock.advance(dayMs);

  await returnQuietHandoffs({ db, clock, notifier });

  expect(await ownershipColumns(conversationId)).toEqual({
    owner: "bot",
    handoffReason: "claimed",
    waiting: true,
    resumeOnContactMessage: false,
    returnedByMemberAt: null,
  });
  expect(await unansweredTexts(conversationId)).toEqual([]);
});

test("each return to the Bot records what returned it and the Member who did", async () => {
  const fixture = await setup();
  const { scope, clock, notifier, conversationId, controls, receive } = fixture;
  const attendant = await addAttendant(scope.tenantId);

  await controls.takeOver(scope, conversationId);
  await controls.returnToBot(attendant, conversationId);
  await controls.takeOver(scope, conversationId);
  await controls.resolve(scope, conversationId);
  await receive("Ainda preciso de ajuda");
  await failModel(fixture);
  await receive("Alô?");
  await controls.takeOver(scope, conversationId);
  clock.advance(dayMs);
  await returnQuietHandoffs({ db, clock, notifier });

  expect(await botReturnEvents(conversationId)).toEqual([
    { tenantId: scope.tenantId, trigger: "returned", memberId: attendant.memberId },
    { tenantId: scope.tenantId, trigger: "resolved", memberId: scope.memberId },
    { tenantId: scope.tenantId, trigger: "contact_message", memberId: null },
    { tenantId: scope.tenantId, trigger: "quiet", memberId: null },
  ]);
});

test("a return of a Conversation already with the Bot records nothing", async () => {
  const { scope, conversationId, controls } = await setup();

  await controls.returnToBot(scope, conversationId);
  await controls.takeOver(scope, conversationId);
  await controls.returnToBot(scope, conversationId);
  // Back with the Bot but still waiting: "Resolvida" changes no hands.
  await controls.resolve(scope, conversationId);

  expect(await botReturnEvents(conversationId)).toEqual([
    { tenantId: scope.tenantId, trigger: "returned", memberId: scope.memberId },
  ]);
});

test("a bulk return records one event per Conversation that changed hands", async () => {
  const { scope, conversationId, controls, receive } = await setup();
  const other = await receive("Oi", "5511999990002");
  await controls.takeOver(scope, conversationId);

  await controls.bulkReturnToBot(scope, [conversationId, other]);

  expect(await botReturnEvents(conversationId)).toHaveLength(1);
  expect(await botReturnEvents(other)).toEqual([]);
});

test("return events are deleted with their Conversation", async () => {
  const { scope, conversationId, controls } = await setup();
  await controls.takeOver(scope, conversationId);
  await controls.returnToBot(scope, conversationId);
  expect(await botReturnEvents(conversationId)).toHaveLength(1);

  await db.delete(conversation).where(eq(conversation.id, conversationId));

  expect(await botReturnEvents(conversationId)).toEqual([]);
});
