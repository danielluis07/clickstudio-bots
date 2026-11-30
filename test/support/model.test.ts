import { expect, test } from "bun:test";
import type { ModelMessage, ModelRequest } from "@/modules/bot";
import { RetryableError } from "@/platform/retryable";
import { createTestModel } from "@/test/support/model";

const request = (...messages: ModelMessage[]): ModelRequest => ({
  tools: [],
  instructions: "Behaviour",
  knowledgeBase: "# Knowledge base",
  contact: "",
  currentTime: "",
  messages,
});

const question: ModelMessage = { role: "user", text: "Quanto custa?" };

test.each<[string, ModelMessage]>([
  ["an empty Contact message", { role: "user", text: "" }],
  ["a whitespace-only Contact message", { role: "user", text: " \n" }],
  ["an empty assistant message", { role: "assistant", text: "" }],
  [
    "an assistant message with an empty list of calls",
    { role: "assistant", text: "", toolCalls: [] },
  ],
  [
    "a whitespace-only text beside tool calls",
    { role: "assistant", text: " \n", toolCalls: [{ id: "call-1", name: "handoff", input: {} }] },
  ],
  ["a tool message without results", { role: "tool", results: [] }],
])("the test Model refuses %s, as the provider would", async (_name, message) => {
  const model = createTestModel();
  model.script({ text: "R$ 80." });

  const refusal = await model.generate(request(message, question)).catch((error: unknown) => error);

  expect(refusal).toBeInstanceOf(Error);
  expect(refusal).not.toBeInstanceOf(RetryableError);
  // A refused request produced nothing: the scripted answer is still queued.
  expect(await model.generate(request(question))).toMatchObject({ text: "R$ 80." });
});

test("the test Model accepts an assistant message that only calls tools", async () => {
  const model = createTestModel();
  model.script({ text: "R$ 80." });

  const call = { id: "call-1", name: "handoff", input: {} };
  expect(
    await model.generate(
      request(
        question,
        { role: "assistant", text: "", toolCalls: [call] },
        { role: "tool", results: [{ callId: call.id, name: call.name, output: "" }] },
      ),
    ),
  ).toMatchObject({ text: "R$ 80." });
});
