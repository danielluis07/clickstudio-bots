import type { Model, ModelMessage, ModelRequest, ModelResponse, ModelUsage } from "@/modules/bot";

type ScriptedResponse = Partial<Omit<ModelResponse, "usage">> & { usage?: Partial<ModelUsage> };
type Script = ScriptedResponse | Error | ((request: ModelRequest) => ScriptedResponse | Error);

export type TestModel = Model & {
  requests: ModelRequest[];
  // Queues the next responses in order. A function sees the request; an
  // Error is thrown as the provider would.
  script(...scripts: Script[]): void;
};

// The provider's API answers a blank text, or a message with no content, with a
// 400. An assistant message may carry only tool calls, with no text at all: the
// adapter leaves an empty text out, but sends whitespace.
const isEmpty = (entry: ModelMessage) => {
  if (entry.role === "tool") return entry.results.length === 0;
  if (entry.text.trim()) return false;
  return entry.role === "user" || entry.text !== "" || !entry.toolCalls?.length;
};

// A deterministic provider: answers only what a test scripted, and refuses an
// empty message as the real one does, with an error no retry can get past.
export const createTestModel = (): TestModel => {
  const requests: ModelRequest[] = [];
  const queue: Script[] = [];

  return {
    requests,
    script: (...scripts) => {
      queue.push(...scripts);
    },
    generate: async (request) => {
      requests.push(structuredClone(request));
      if (request.messages.some(isEmpty)) throw new Error("Empty message content");
      const script = queue.shift();
      if (!script) throw new Error("No scripted model response");
      const response = typeof script === "function" ? script(request) : script;
      if (response instanceof Error) throw response;
      return {
        text: response.text ?? "",
        toolCalls: response.toolCalls ?? [],
        cutOff: response.cutOff ?? false,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          ...response.usage,
        },
      };
    },
  };
};
