import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  createBotCore,
  disabledCapture,
  modelCallsPerTurn,
  sendRetryDelaysMs,
  type BotTurn,
} from "@/modules/bot";
import type { ChannelRoute } from "@/modules/channels";
import { botLeaseMs } from "@/modules/conversations";
import { modelTimeoutMs } from "@/platform/ai-sdk-model";
import { credentialCheckTimeoutMs, metaTimeoutMs } from "@/platform/whatsapp";
import { createTestBotRepository } from "@/test/support/bot";
import { createTestClock } from "@/test/support/clock";
import { createTestModel } from "@/test/support/model";

// Read as Next.js reads it: importing the route would build the real services.
const readMaxDurationMs = () => {
  const route = readFileSync(
    new URL("../../../app/api/jobs/run-bot-turn/route.ts", import.meta.url),
    "utf8",
  );
  const seconds = route.match(/^export const maxDuration = (\d+);\r?$/m)?.[1];
  if (!seconds) throw new Error("run-bot-turn must export a literal maxDuration");
  return Number(seconds) * 1_000;
};

test("the slowest turn fits in its job's time limit, which fits in the Bot lease", () => {
  const modelMs = modelCallsPerTurn * modelTimeoutMs;
  const sendMs = (sendRetryDelaysMs.length + 1) * metaTimeoutMs + credentialCheckTimeoutMs;
  const waitsMs = sendRetryDelaysMs.reduce((total, delay) => total + delay, 0);
  expect(modelMs + sendMs + waitsMs).toBeLessThan(readMaxDurationMs());
  expect(readMaxDurationMs()).toBeLessThan(botLeaseMs);
});

const responses = {
  capture: {
    toolCalls: [{ id: "call-1", name: "capture_contact_details", input: { name: "Ana" } }],
  },
  refused: { toolCalls: [{ id: "call-1", name: "unknown_tool", input: {} }] },
  cutOff: { text: "O corte custa", cutOff: true },
};

test("no order of responses that ask for another Model call exceeds the calls counted", async () => {
  const clock = createTestClock(new Date("2026-03-10T12:00:00.000Z"));
  const turn: BotTurn = {
    scope: { channelId: "channel-a", tenantId: "tenant-a" } as ChannelRoute,
    conversationId: "conversation-a",
  };
  // One response more than the calls allowed, in every order.
  const sequences = Array.from({ length: modelCallsPerTurn + 1 }).reduce<
    (keyof typeof responses)[][]
  >(
    (found) =>
      found.flatMap((sequence) =>
        (["capture", "refused", "cutOff"] as const).map((kind) => [...sequence, kind]),
      ),
    [[]],
  );
  const calls: number[] = [];
  for (const sequence of sequences) {
    const model = createTestModel();
    model.script(...sequence.map((kind) => responses[kind]));
    const repository = createTestBotRepository();
    repository.capture = {
      ...disabledCapture,
      enabled: true,
      fields: { ...disabledCapture.fields, name: "optional" },
    };
    repository.messages = [
      { author: "contact", text: "Sou a Ana", sentAt: new Date(clock.now().getTime() - 60_000) },
    ];
    await createBotCore({ model, repository, clock }).respond(turn);
    calls.push(model.requests.length);
  }
  expect(Math.max(...calls)).toBe(modelCallsPerTurn);
});
