import { beforeEach, describe, expect, test } from "bun:test";
import type { ChannelRoute } from "@/modules/channels";
import { createBotCore, type BotTurn, type CaptureSettings } from "@/modules/bot";
import { createTestBotRepository, type TestBotRepository } from "@/test/support/bot";
import { createTestClock } from "@/test/support/clock";
import { createTestModel, type TestModel } from "@/test/support/model";

const turn: BotTurn = {
  scope: { channelId: "channel-a", tenantId: "tenant-a" } as ChannelRoute,
  conversationId: "conversation-a",
};
const clock = createTestClock(new Date("2026-03-10T12:00:00.000Z"));
const limit = 4_096;
let model: TestModel;
let repository: TestBotRepository;

beforeEach(() => {
  model = createTestModel();
  repository = createTestBotRepository();
  repository.messages = [
    { author: "contact", text: "Quais são os serviços?", sentAt: clock.now() },
  ];
});

const respond = async () => {
  const outcome = await createBotCore({ model, repository, clock }).respond(turn);
  if (outcome.kind === "nothing_to_answer") throw new Error("Nothing to answer");
  expect(outcome.reply.length).toBeLessThanOrEqual(limit);
  return outcome;
};

const short = "Corte, barba e sobrancelha.";
const cutOff = { text: "Temos corte, barba e", cutOff: true };
const overlong = { text: "a".repeat(limit + 1) };
const unavailable = "No momento não consigo responder, vou chamar alguém da equipe.";
const handoffCall = (reason = "no_answer") => ({
  id: "handoff",
  name: "handoff",
  input: { reason },
});
const captureCall = (input: unknown) => ({ id: "capture", name: "capture_contact_details", input });
const capture: CaptureSettings = {
  enabled: true,
  fields: { name: "required", email: "off", city: "off", need: "off" },
};

describe("a plain answer that cannot be sent", () => {
  test.each([
    ["cut off", cutOff, { cutOffReplies: 1, overlongReplies: 0 }],
    ["overlong", overlong, { cutOffReplies: 0, overlongReplies: 1 }],
  ])("%s is asked for once more, shorter", async (_case, first, counts) => {
    model.script(first, { text: short });

    expect(await respond()).toMatchObject({ kind: "answer", reply: short, tokens: counts });
    expect(model.requests[1].messages.slice(-2)).toEqual([
      { role: "assistant", text: first.text },
      { role: "user", text: expect.stringContaining("not from the Contact") },
    ]);
    expect(model.requests[1].instructions).toBe(model.requests[0].instructions);
  });

  test.each([
    ["cut off", cutOff, { cutOffReplies: 2, overlongReplies: 0 }],
    ["overlong", overlong, { cutOffReplies: 0, overlongReplies: 2 }],
  ])("%s twice hands off", async (_case, response, counts) => {
    model.script(response, response);

    expect(await respond()).toMatchObject({
      kind: "handoff",
      reason: "bot_unavailable",
      reply: unavailable,
      tokens: counts,
    });
    expect(model.requests).toHaveLength(2);
  });

  test("a cut-off response with no text is asked for again too", async () => {
    model.script({ cutOff: true }, { text: short });
    expect(await respond()).toMatchObject({ kind: "answer", reply: short });
  });

  test("the retry is shared with refused tool calls", async () => {
    model.script({ toolCalls: [handoffCall("invented")] }, cutOff);
    expect(await respond()).toMatchObject({ reason: "bot_unavailable", reply: unavailable });
    expect(model.requests).toHaveLength(2);
  });

  test("a tool call cut off midway is refused, with the request to be shorter", async () => {
    model.script(
      { ...cutOff, toolCalls: [{ id: "handoff", name: "handoff", input: '{"rea' }] },
      { text: short },
    );
    expect(await respond()).toMatchObject({ reply: short, tokens: { cutOffReplies: 1 } });
    expect(model.requests[1].messages.slice(-2).map(({ role }) => role)).toEqual(["tool", "user"]);
  });

  test("details captured beside it are kept", async () => {
    repository.capture = capture;
    model.script({ ...cutOff, toolCalls: [captureCall({ name: "Ana" })] }, { text: short });

    expect(await respond()).toMatchObject({ kind: "answer", reply: short });
    expect(repository.captured).toEqual([{ name: "Ana" }]);
    expect(model.requests[1].messages.at(-2)).toEqual({
      role: "tool",
      results: [{ callId: "capture", name: "capture_contact_details", output: "Saved." }],
    });
  });

  test("a link selected in a cut-off response is not sent until it is selected again", async () => {
    const link = {
      id: "00000000-0000-4000-8000-000000000001",
      label: "Agendamento",
      url: "https://booking.example/agendar",
    };
    repository.links = { enabled: true, links: [link] };
    const call = { id: "link", name: "send_configured_link", input: { linkId: link.id } };
    model.script({ ...cutOff, toolCalls: [call] }, { toolCalls: [call, handoffCall()] });

    const outcome = await respond();
    expect(outcome.kind).toBe("handoff");
    expect(outcome.reply).toContain(link.url);
    expect(model.requests[1].messages.at(-2)).toMatchObject({
      results: [{ output: expect.stringContaining("Not sent") }],
    });
  });
});

describe("with an added notice", () => {
  // Fits alone, but not with any notice.
  const full = "a".repeat(limit);

  test.each([
    ["cut off", { ...cutOff }, 0],
    ["too long with it", { text: full }, 1],
  ])("an answer %s leaves only the Handoff notice", async (_case, response, overlongReplies) => {
    model.script({ ...response, toolCalls: [handoffCall()] });

    expect(await respond()).toMatchObject({
      kind: "handoff",
      reason: "no_answer",
      reply: "Não tenho essa informação, vou chamar alguém da equipe.",
      tokens: { overlongReplies },
    });
    expect(model.requests).toHaveLength(1);
  });

  test.each([
    ["cut off", { ...cutOff }],
    ["too long with it", { text: full }],
  ])("an answer %s leaves only the details request", async (_case, response) => {
    repository.capture = capture;
    model.script({ ...response, toolCalls: [handoffCall()] });

    expect(await respond()).toMatchObject({
      kind: "answer",
      reply: "Antes de chamar a equipe, me informe seu nome, por favor.",
      pendingHandoff: "no_answer",
    });
    expect(model.requests).toHaveLength(1);
  });

  test.each([
    ["cut off", { ...cutOff }],
    ["too long with it", { text: full }],
  ])("an answer %s leaves only the notice of a put-off Handoff", async (_case, response) => {
    repository.pendingHandoff = { reason: "contact_request", askedAt: clock.now() };
    model.script(response);

    expect(await respond()).toMatchObject({
      kind: "handoff",
      reply: "Certo, vou chamar alguém da equipe para continuar o atendimento.",
    });
    expect(model.requests).toHaveLength(1);
  });

  test("an answer that fits exactly with it is sent whole", async () => {
    const notice = "\n\nSobre o restante, vou chamar alguém da equipe.";
    const answered = "a".repeat(limit - notice.length);
    model.script({ text: answered, toolCalls: [handoffCall()] });
    expect((await respond()).reply).toBe(answered + notice);
  });
});

// UTF-16 units: never fewer than WhatsApp can count, whatever its character is.
describe("counts", () => {
  test.each([
    ["plain letters", "a", 1],
    ["a composed accent", "ã", 1],
    ["a decomposed accent", "ã", 2],
    ["an emoji", "😀", 2],
    ["an emoji with a skin tone", "👍🏽", 4],
    ["a joined emoji", "👩‍👧", 5],
  ])("%s", async (_case, character, units) => {
    expect(character).toHaveLength(units);
    const most = character.repeat(Math.floor(limit / units));
    model.script({ text: most });
    expect((await respond()).reply).toBe(most);

    model.script({ text: most + character }, { text: short });
    expect((await respond()).reply).toBe(short);
  });

  test("surrounding whitespace, which is not sent, does not count", async () => {
    model.script({ text: ` ${"a".repeat(limit)}\n` });
    expect((await respond()).kind).toBe("answer");
  });
});
