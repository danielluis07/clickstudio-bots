import type { ModelMessage } from "@/modules/bot/model";
import type { ContextMessage, ContextWindow } from "@/modules/bot/repository";
import type { BotTurnMessage, BotTurnSnapshot } from "@/modules/conversations";
import { daysBefore } from "@/platform/time";

const attachmentLabel = ({ type }: BotTurnMessage) =>
  type === "unsupported" ? "Unsupported attachment" : `Unsupported ${type} attachment`;

// A caption is text context, never evidence of what an attachment contains.
// Empty when the message has no text, or only whitespace.
const messageText = (row: BotTurnMessage) => {
  if (!row.text?.trim()) return "";
  return row.type === "text" ? row.text : `[${attachmentLabel(row)}; caption only]\n${row.text}`;
};

// In the replay, media without a caption still shows that something was sent.
const replayedText = (row: BotTurnMessage) =>
  messageText(row) || (row.type === "text" ? "" : `[${attachmentLabel(row)}; no caption]`);

// How much one turn answers. A longer burst goes to the team instead: leaving
// part of it out would mark a question answered that the Model never saw (#302).
export const turnInputLimits = { maxMessages: 20, maxCharacters: 8_000 };

// The texts a turn must answer, oldest first. Revoked messages and media
// without a caption leave nothing to answer.
const unansweredTexts = ({ current }: Pick<BotTurnSnapshot, "current">) =>
  current
    .filter((row) => !row.revokedAt)
    .map(messageText)
    .filter(Boolean);

const joinTexts = (texts: string[]) => texts.join("\n\n");

// Whether a turn's unanswered messages are too many, or too long, to answer.
export const exceedsTurnInput = (snapshot: Pick<BotTurnSnapshot, "current">) => {
  const texts = unansweredTexts(snapshot);
  return (
    texts.length > turnInputLimits.maxMessages ||
    joinTexts(texts).length > turnInputLimits.maxCharacters
  );
};

// What a live Bot turn replays, ending with the Contact's unanswered messages
// as one Contact message, or null when none of them has text to answer.
export const liveTurnContext = (
  snapshot: Pick<BotTurnSnapshot, "current" | "expiredIds" | "history">,
  now: Date,
): ContextMessage[] | null => {
  // A burst is one Contact turn. Group every unanswered text so the core's
  // bounded historical replay cannot silently discard any current question.
  const currentText = joinTexts(unansweredTexts(snapshot));
  if (!currentText) return null;
  const currentIds = new Set(snapshot.current.map(({ id }) => id));
  // A Contact may write while the previous reply is being generated. Its
  // unanswered text follows that reply logically, even if sentAt is earlier.
  const replay = snapshot.history
    .filter((row) => !currentIds.has(row.id) && !row.revokedAt)
    .map((row): ContextMessage => ({
      author: row.origin === "contact" ? "contact" : row.origin === "bot" ? "bot" : "member",
      text: replayedText(row),
      sentAt: row.sentAt,
      ...(snapshot.expiredIds.has(row.id) ? { expired: true } : {}),
    }))
    // The provider refuses an empty message, which would fail the whole turn.
    .filter(({ text }) => text);
  const turnAt = new Date(
    Math.max(now.getTime(), ...snapshot.history.map((row) => row.sentAt.getTime())),
  );
  return [...replay, { author: "contact", text: currentText, sentAt: turnAt }];
};

// How much of the Conversation a turn replays, the messages it answers
// included. The caps bound cost; the evaluation tunes them. One message may be
// very long, so a count alone bounds nothing.
export type ContextLimits = {
  maxMessages: number;
  maxAgeDays: number;
  maxCharacters: number;
};

export const defaultContextLimits: ContextLimits = {
  maxMessages: 20,
  maxAgeDays: 7,
  maxCharacters: 16_000,
};

// Marks a Member's reply, so the model tells it apart from its own.
export const memberLabel = "[Team member]";

// Marks a Contact message too old to answer. The provider joins consecutive
// Contact messages into one, and nothing else tells an old question from a new.
export const expiredLabel = "[Earlier message]";

export const contextWindow = (now: Date, limits: ContextLimits): ContextWindow => ({
  since: daysBefore(now, limits.maxAgeDays),
  limit: limits.maxMessages,
});

// Only author and text cross to the model: never phone numbers or other
// Contact identifiers, whatever else an adapter returned.
const toModelMessage = ({ author, text, expired }: ContextMessage): ModelMessage =>
  author === "contact"
    ? { role: "user", text: expired ? `${expiredLabel} ${text}` : text }
    : { role: "assistant", text: author === "member" ? `${memberLabel} ${text}` : text };

// The latest messages that fit, whole and with none missing between them. The
// last one, which awaits the answer, always stays.
const withinCharacters = (messages: ContextMessage[], maxCharacters: number) => {
  let total = 0;
  const lastLeftOut = messages.findLastIndex(({ text }, index) => {
    total += text.length;
    return total > maxCharacters && index < messages.length - 1;
  });
  return messages.slice(lastLeftOut + 1);
};

// The capped replay, from its first Contact message on, or null when no
// Contact message awaits an answer. The caps apply here too, so an adapter
// that returns more cannot widen them.
export const replayContext = (
  messages: ContextMessage[],
  window: ContextWindow,
  maxCharacters: number,
) => {
  const latest = messages
    .filter(({ sentAt }) => sentAt >= window.since)
    .toSorted((a, b) => a.sentAt.getTime() - b.sentAt.getTime())
    .slice(-window.limit);
  const recent = withinCharacters(latest, maxCharacters);
  if (recent.at(-1)?.author !== "contact") return null;
  return recent.slice(recent.findIndex(({ author }) => author === "contact")).map(toModelMessage);
};
