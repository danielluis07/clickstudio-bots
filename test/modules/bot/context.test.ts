import { expect, test } from "bun:test";
import { exceedsTurnInput, liveTurnContext, turnInputLimits } from "@/modules/bot";
import type { BotTurnMessage, BotTurnSnapshot } from "@/modules/conversations";

const contextOf = (snapshot: Pick<BotTurnSnapshot, "current" | "history">, now: Date) =>
  liveTurnContext({ ...snapshot, expiredIds: new Set() }, now);

const at = (minute: number) => new Date(`2026-10-22T12:${String(minute).padStart(2, "0")}:00Z`);

const row = (id: string, minute: number, fields: Partial<BotTurnMessage> = {}): BotTurnMessage => ({
  id,
  wamid: null,
  direction: "inbound",
  origin: "contact",
  authorName: null,
  status: null,
  failureCode: null,
  type: "text",
  text: id,
  sentAt: at(minute),
  imported: false,
  editedAt: null,
  revokedAt: null,
  ...fields,
});

test("a burst of unanswered messages becomes one Contact message", () => {
  const current = [row("Oi", 1), row("Quanto custa?", 2)];
  const context = contextOf({ current, history: current }, at(3));
  expect(context).toEqual([{ author: "contact", text: "Oi\n\nQuanto custa?", sentAt: at(3) }]);
});

test("earlier messages replay before the burst, with their authors", () => {
  const history = [
    row("Bom dia", 1),
    row("Olá!", 2, { direction: "outbound", origin: "bot" }),
    row("Já te respondo", 3, { direction: "outbound", origin: "dashboard" }),
    row("E o preço?", 4),
  ];
  const context = contextOf({ current: [history[3]!], history }, at(5));
  expect(context?.map(({ author, text }) => [author, text])).toEqual([
    ["contact", "Bom dia"],
    ["bot", "Olá!"],
    ["member", "Já te respondo"],
    ["contact", "E o preço?"],
  ]);
});

test("the burst follows a reply sent while it was written", () => {
  const current = [row("Pergunta", 1)];
  const history = [...current, row("Resposta", 2, { direction: "outbound", origin: "bot" })];
  const context = contextOf({ current, history }, at(1));
  expect(context?.map(({ text }) => text)).toEqual(["Resposta", "Pergunta"]);
  expect(context?.at(-1)?.sentAt).toEqual(at(2));
});

test("a caption is context, never evidence of the attachment", () => {
  const current = [row("Foto", 1, { type: "image", text: "Esse corte?" })];
  expect(contextOf({ current, history: current }, at(2))?.at(-1)?.text).toBe(
    "[Unsupported image attachment; caption only]\nEsse corte?",
  );
});

test("revoked messages are left out, and nothing is left to answer without text", () => {
  const revoked = row("Apagada", 1, { text: null, revokedAt: at(2) });
  const media = row("Áudio", 2, { type: "audio", text: null });
  expect(contextOf({ current: [revoked, media], history: [revoked, media] }, at(3))).toBe(null);
  const answer = row("Oi", 3);
  expect(
    contextOf({ current: [answer], history: [revoked, answer] }, at(4))?.map(({ text }) => text),
  ).toEqual(["Oi"]);
});

test("earlier media without a caption replays as a placeholder, with its author", () => {
  const answer = row("E o preço?", 6);
  const history = [
    row("Oi", 1),
    row("Áudio", 2, { type: "audio", text: null }),
    row("Foto", 3, { type: "image", text: " " }),
    row("Foto da equipe", 4, {
      type: "image",
      text: null,
      direction: "outbound",
      origin: "app",
    }),
    row("Local", 5, { type: "unsupported", text: null }),
    answer,
  ];
  expect(
    contextOf({ current: [answer], history }, at(7))?.map(({ author, text }) => [author, text]),
  ).toEqual([
    ["contact", "Oi"],
    ["contact", "[Unsupported audio attachment; no caption]"],
    ["contact", "[Unsupported image attachment; no caption]"],
    ["member", "[Unsupported image attachment; no caption]"],
    ["contact", "[Unsupported attachment; no caption]"],
    ["contact", "E o preço?"],
  ]);
});

test("an earlier message with no text is left out, as is revoked media", () => {
  const answer = row("Oi", 5);
  const history = [
    row("Vazia", 1, { text: "" }),
    row("Em branco", 2, { text: " \n" }),
    row("Resposta em branco", 3, { text: " ", direction: "outbound", origin: "dashboard" }),
    row("Áudio apagado", 4, { type: "audio", text: null, revokedAt: at(4) }),
    answer,
  ];
  expect(contextOf({ current: [answer], history }, at(6))?.map(({ text }) => text)).toEqual(["Oi"]);
});

test("unanswered media without a caption adds nothing to the burst it came with", () => {
  const current = [row("Áudio", 1, { type: "audio", text: null }), row("Quanto custa?", 2)];
  expect(contextOf({ current, history: current }, at(3))?.map(({ text }) => text)).toEqual([
    "Quanto custa?",
  ]);
});

test("a blank unanswered message leaves nothing to answer", () => {
  const current = [row("Em branco", 1, { text: " \n" })];
  expect(contextOf({ current, history: current }, at(2))).toBe(null);
});

test("only the messages too old to answer are marked as such", () => {
  const current = [row("E a barba?", 3)];
  const history = [
    row("Quanto custa?", 1),
    row("R$ 80", 2, { direction: "outbound", origin: "bot" }),
    ...current,
  ];
  const context = liveTurnContext(
    { current, history, expiredIds: new Set(["Quanto custa?"]) },
    at(4),
  );
  expect(context?.map(({ text, expired }) => [text, expired])).toEqual([
    ["Quanto custa?", true],
    ["R$ 80", undefined],
    ["E a barba?", undefined],
  ]);
});

const { maxMessages, maxCharacters } = turnInputLimits;

test("a turn answers up to the limit of messages, and no more", () => {
  const burst = (count: number) =>
    Array.from({ length: count }, (_, index) => row(`Pergunta ${index}`, index));
  expect(exceedsTurnInput({ current: burst(maxMessages) })).toBe(false);
  expect(exceedsTurnInput({ current: burst(maxMessages + 1) })).toBe(true);
});

test("a turn answers up to the limit of characters, in one message or many", () => {
  const text = (length: number) => row("Longa", 1, { text: "a".repeat(length) });
  expect(exceedsTurnInput({ current: [text(maxCharacters)] })).toBe(false);
  expect(exceedsTurnInput({ current: [text(maxCharacters + 1)] })).toBe(true);
  // The blank line between two messages counts too.
  expect(exceedsTurnInput({ current: [text(maxCharacters - 3), text(1)] })).toBe(false);
  expect(exceedsTurnInput({ current: [text(maxCharacters - 2), text(1)] })).toBe(true);
});

test("a long caption counts toward the limit", () => {
  const current = [row("Foto", 1, { type: "image", text: "a".repeat(maxCharacters) })];
  expect(exceedsTurnInput({ current })).toBe(true);
});

test("messages with nothing to answer do not count toward the limit", () => {
  const current = Array.from({ length: maxMessages + 1 }, (_, index) =>
    index % 2
      ? row("Apagada", index, { text: null, revokedAt: at(index) })
      : row("Áudio", index, { type: "audio", text: null }),
  );
  expect(exceedsTurnInput({ current: [...current, row("Oi", 59)] })).toBe(false);
});
