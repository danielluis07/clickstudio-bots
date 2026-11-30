import { describe, expect, test } from "bun:test";
import { createAnthropic } from "@ai-sdk/anthropic";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { Model, ModelRequest } from "@/modules/bot";
import { createAiSdkModel, defaultBotModelId } from "@/platform/ai-sdk-model";
import { describeError } from "@/platform/diagnostics";
import { RetryableError } from "@/platform/retryable";

type Generated = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

const usage = {
  inputTokens: { total: 9_100, noCache: 60, cacheRead: 9_000, cacheWrite: 40 },
  outputTokens: { total: 20, text: 20, reasoning: undefined },
};

const generated = (content: Generated["content"]): Generated => ({
  content,
  finishReason: { unified: "stop", raw: undefined },
  usage,
  warnings: [],
});

const request: ModelRequest = {
  tools: [
    {
      name: "handoff",
      description: "Pass to the team.",
      inputSchema: { type: "object", properties: { reason: { type: "string" } } },
    },
  ],
  instructions: "Behaviour",
  knowledgeBase: "# Knowledge base",
  contact: "",
  currentTime: "",
  messages: [
    { role: "user", text: "Quanto custa?" },
    {
      role: "assistant",
      text: "Um momento.",
      toolCalls: [{ id: "call-1", name: "handoff", input: "not json" }],
    },
    { role: "tool", results: [{ callId: "call-1", name: "handoff", error: "Invalid input" }] },
  ],
};

describe("AI SDK model", () => {
  test("sends tools, then instructions, then the Knowledge base as the cached prefix", async () => {
    const provider = new MockLanguageModelV4({
      doGenerate: async () => generated([{ type: "text", text: "Oi" }]),
    });
    const model: Model = createAiSdkModel({ model: provider });

    await model.generate(request);

    const [call] = provider.doGenerateCalls;
    expect(call.tools).toEqual([
      {
        type: "function",
        name: "handoff",
        description: "Pass to the team.",
        inputSchema: request.tools[0].inputSchema,
      },
    ]);
    expect(call.prompt.slice(0, 2)).toEqual([
      { role: "system", content: "Behaviour" },
      {
        role: "system",
        content: "# Knowledge base",
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      },
    ]);
    expect(call.prompt.slice(2)).toMatchObject([
      { role: "user", content: [{ type: "text", text: "Quanto custa?" }] },
      {
        role: "assistant",
        // An unparsed input is replayed as an empty object, which providers accept.
        content: [
          { type: "text", text: "Um momento." },
          { type: "tool-call", toolCallId: "call-1", toolName: "handoff", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "handoff",
            output: { type: "error-text", value: "Invalid input" },
          },
        ],
      },
    ]);
  });

  test("sends Contact details, then the current time, after the cached breakpoint, and tool outputs as text", async () => {
    const provider = new MockLanguageModelV4({
      doGenerate: async () => generated([{ type: "text", text: "Oi, Ana" }]),
    });

    await createAiSdkModel({ model: provider }).generate({
      ...request,
      contact: "# Contact details",
      currentTime: "# Current date and time",
      messages: [
        { role: "user", text: "Sou a Ana" },
        {
          role: "assistant",
          text: "",
          toolCalls: [{ id: "call-1", name: "capture_contact_details", input: { name: "Ana" } }],
        },
        {
          role: "tool",
          results: [{ callId: "call-1", name: "capture_contact_details", output: "Saved." }],
        },
      ],
    });

    const [call] = provider.doGenerateCalls;
    expect(call.prompt[1]).toMatchObject({ role: "system", content: "# Knowledge base" });
    expect(call.prompt[2]).toEqual({ role: "system", content: "# Contact details" });
    expect(call.prompt[3]).toEqual({ role: "system", content: "# Current date and time" });
    expect(call.prompt.at(-1)).toMatchObject({
      role: "tool",
      content: [{ type: "tool-result", output: { type: "text", value: "Saved." } }],
    });
  });

  // Why a message too old to answer carries its own mark (#302).
  test("Anthropic gets consecutive Contact messages as one, each with its own text", async () => {
    let body = "";
    const provider = createAnthropic({
      apiKey: "synthetic",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        body = String(init?.body);
        return new Response("{}", { status: 400 });
      }) as unknown as typeof fetch,
    });
    const model: Model = createAiSdkModel({ model: provider(defaultBotModelId) });

    await model
      .generate({
        ...request,
        messages: [
          { role: "user", text: "[Earlier message] Quanto custa?" },
          { role: "user", text: "Vocês fazem barba?" },
        ],
      })
      .catch(() => {});

    expect(JSON.parse(body).messages).toMatchObject([
      {
        role: "user",
        content: [
          { type: "text", text: "[Earlier message] Quanto custa?" },
          { type: "text", text: "Vocês fazem barba?" },
        ],
      },
    ]);
  });

  test("returns text, every tool call as sent, and token usage split by cache", async () => {
    const provider = new MockLanguageModelV4({
      doGenerate: async () =>
        generated([
          { type: "text", text: "O corte custa R$ 80." },
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "handoff",
            input: JSON.stringify({ reason: "no_answer", tenantId: "x" }),
          },
          { type: "tool-call", toolCallId: "call-2", toolName: "send_payment", input: "{}" },
          { type: "tool-call", toolCallId: "call-3", toolName: "handoff", input: "not json" },
        ]),
    });

    expect(await createAiSdkModel({ model: provider }).generate(request)).toEqual({
      text: "O corte custa R$ 80.",
      toolCalls: [
        { id: "call-1", name: "handoff", input: { reason: "no_answer", tenantId: "x" } },
        { id: "call-2", name: "send_payment", input: {} },
        { id: "call-3", name: "handoff", input: "not json" },
      ],
      cutOff: false,
      usage: { inputTokens: 60, outputTokens: 20, cacheReadTokens: 9_000, cacheWriteTokens: 40 },
    });
  });

  test.each([
    ["length", true],
    ["stop", false],
    ["tool-calls", false],
  ] as const)("a response that finished with %s reports cutOff %p", async (unified, cutOff) => {
    const provider = new MockLanguageModelV4({
      doGenerate: async () => ({
        ...generated([{ type: "text", text: "O corte custa" }]),
        finishReason: { unified, raw: undefined },
      }),
    });

    expect(await createAiSdkModel({ model: provider }).generate(request)).toMatchObject({ cutOff });
  });

  test("a provider error rejects after one attempt", async () => {
    const provider = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error("529 overloaded");
      },
    });

    await expect(createAiSdkModel({ model: provider }).generate(request)).rejects.toThrow(
      "529 overloaded",
    );
    expect(provider.doGenerateCalls).toHaveLength(1);
  });

  test("a slow provider rejects at the timeout, as retryable", async () => {
    const provider = new MockLanguageModelV4({
      doGenerate: ({ abortSignal }) =>
        new Promise((_, reject) => {
          abortSignal?.addEventListener("abort", () => reject(abortSignal.reason));
        }),
    });

    await expect(
      createAiSdkModel({ model: provider, timeoutMs: 20 }).generate(request),
    ).rejects.toBeInstanceOf(RetryableError);
  });

  test("a rate limit or provider outage is retryable; a refused request is not", async () => {
    const failing = (statusCode: number) =>
      createAiSdkModel({
        model: new MockLanguageModelV4({
          doGenerate: async () => {
            throw new APICallError({ message: "", url: "", requestBodyValues: {}, statusCode });
          },
        }),
      }).generate(request);

    for (const statusCode of [429, 500, 503, 529]) {
      const error = await failing(statusCode).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(RetryableError);
      // The provider's status still reaches the error record.
      expect(describeError(error)).toMatchObject({
        errorClass: "RetryableError",
        causeClass: "AI_APICallError",
        providerStatus: statusCode,
      });
    }
    for (const statusCode of [400, 401, 404]) {
      const error = await failing(statusCode).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(APICallError);
      expect(error).not.toBeInstanceOf(RetryableError);
    }
  });
});
