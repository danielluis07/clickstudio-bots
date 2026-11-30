import { detailsRequest, missingRequired } from "@/modules/bot/capture";
import { configuredLinkReply } from "@/modules/bot/links";
import {
  contextWindow,
  defaultContextLimits,
  replayContext,
  type ContextLimits,
} from "@/modules/bot/context";
import type {
  Model,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  ModelToolOutput,
  ModelToolRefusal,
  ModelUsage,
} from "@/modules/bot/model";
import {
  renderContactDetails,
  renderCurrentTime,
  renderInstructions,
  renderKnowledgeBase,
} from "@/modules/bot/prompt";
import type {
  BotRepository,
  BotTurn,
  ContextWindow,
  PendingHandoff,
} from "@/modules/bot/repository";
import { fitsWhatsApp, shorterReplyRequest } from "@/modules/bot/reply-length";
import {
  checkToolCalls,
  handoffReply,
  linkToolName,
  modelTools,
  type HandoffReason,
  type ModelHandoffReason,
} from "@/modules/bot/tools";
import type { Clock } from "@/platform/clock";
import { logError } from "@/platform/diagnostics";
import { RetryableError } from "@/platform/retryable";

// Counts, never content: what a Bot turn's Model requests cost.
export type TurnTokens = ModelUsage & {
  // Requests that returned tool results to the model.
  toolRoundTrips: number;
  // Responses that stopped at the output limit, so their text was not used.
  cutOffReplies: number;
  // Complete responses whose text was too long to send.
  overlongReplies: number;
};

// A Handoff's reply tells the Contact the team will answer; with a mixed
// question it also carries the answerable part. An answer that asks for
// missing required Contact details carries the Handoff it put off, for the
// caller to keep until the next turn. Every outcome that called the Model
// carries its tokens, including a Handoff after a provider error.
export type TurnOutcome =
  | { kind: "answer"; reply: string; pendingHandoff?: ModelHandoffReason; tokens: TurnTokens }
  | { kind: "handoff"; reason: HandoffReason; reply: string; tokens: TurnTokens }
  | { kind: "nothing_to_answer" };

type Decision =
  | { kind: "answer"; reply: string; pendingHandoff?: ModelHandoffReason }
  | { kind: "handoff"; reason: HandoffReason; reply: string };

export type TurnDecision = Decision | { kind: "nothing_to_answer" };

// What a turn has used before its first Model request, or without any.
export const noTokens: Readonly<TurnTokens> = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  toolRoundTrips: 0,
  cutOffReplies: 0,
  overlongReplies: 0,
};

// Separates what a turn decided from what it cost, for callers that show or
// store the decision without production cost data.
export const splitTokens = (
  outcome: TurnOutcome,
): { decision: TurnDecision; tokens: TurnTokens } => {
  if (outcome.kind === "nothing_to_answer") return { decision: outcome, tokens: { ...noTokens } };
  if (outcome.kind === "answer") {
    const { tokens, ...decision } = outcome;
    return { decision, tokens };
  }
  const { kind, reason, reply, tokens } = outcome;
  return { decision: { kind, reason, reply }, tokens };
};

const tokenKeys = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

// A transient Model failure the caller retries, with what the turn's earlier
// Model requests already cost, so a retried turn's tokens are still recorded.
// Its `cause` is the adapter's `RetryableError`.
export class RetryableTurnError extends RetryableError {
  constructor(
    readonly tokens: TurnTokens,
    options: { cause: RetryableError },
  ) {
    super("Transient Model failure; retry the Bot turn", options);
  }
}

// The Handoff a details request put off, if it still binds. One older than the
// context window does not: a Contact who comes back later with something else
// is answered afresh.
export const bindingHandoff = (pending: PendingHandoff | null, { since }: ContextWindow) =>
  pending && pending.askedAt >= since ? pending.reason : null;

const handoff = (reason: HandoffReason, answered = ""): Decision => ({
  kind: "handoff",
  reason,
  reply: handoffReply(reason, answered),
});

// Model calls beyond a turn's first: corrections, for refused calls or for a
// reply that cannot be sent, and continuations, after a capture without a reply.
const correctionsPerTurn = 1;
const continuationsPerTurn = 1;

// The most Model calls one turn makes. The job's time limit allows for them.
export const modelCallsPerTurn = 1 + correctionsPerTurn + continuationsPerTurn;

// Decides one Bot reply for a Conversation: a grounded answer or a Handoff.
// It sends nothing; the caller delivers the reply.
export const createBotCore = ({
  model,
  repository,
  clock,
  context = defaultContextLimits,
}: {
  model: Model;
  repository: BotRepository;
  clock: Clock;
  context?: ContextLimits;
}) => ({
  // It never checks whether a reply may be sent now; live turns ask the reply
  // gate. With `retryTransient`, a transient Model failure rejects with a
  // `RetryableTurnError` for the caller to retry the whole turn, instead of
  // handing off.
  async respond(
    turn: BotTurn,
    { retryTransient = false }: { retryTransient?: boolean } = {},
  ): Promise<TurnOutcome> {
    const now = clock.now();
    const window = contextWindow(now, context);
    const [{ behaviour, knowledgeBase, capture, links }, details, recent, pending] =
      await Promise.all([
        repository.getConfiguration(turn),
        repository.getContactDetails(turn),
        repository.listRecentMessages(turn, window),
        repository.getPendingHandoff(turn),
      ]);
    const messages = replayContext(recent, window, context.maxCharacters);
    if (!messages) return { kind: "nothing_to_answer" };
    const pendingHandoff = bindingHandoff(pending, window);
    const request: ModelRequest = {
      tools: modelTools(capture, links),
      instructions: renderInstructions(behaviour, capture, links),
      knowledgeBase: renderKnowledgeBase(knowledgeBase),
      contact: renderContactDetails(capture, details),
      currentTime: renderCurrentTime(now),
      messages,
    };
    const usage: TurnTokens = { ...noTokens };
    const generate = async (messages: ModelMessage[]) => {
      const response = await model.generate({ ...request, messages });
      for (const key of tokenKeys) usage[key] += response.usage[key];
      if (response.cutOff) usage.cutOffReplies += 1;
      return response;
    };

    const decide = async (): Promise<Decision> => {
      let messages = request.messages;
      // Both are bounded, so the job's time limit still holds.
      let corrections = 0;
      let continuations = 0;
      // The Contact's details as saved, with what this turn captured.
      const known = { ...details };
      // The model sees its own calls and their results before it continues.
      const roundTrip = (
        response: ModelResponse,
        results: (ModelToolRefusal | ModelToolOutput)[],
      ) => {
        usage.toolRoundTrips += 1;
        messages = [
          ...messages,
          // Trimmed: the provider refuses a text of whitespace alone.
          { role: "assistant", text: response.text.trim(), toolCalls: response.toolCalls },
          { role: "tool", results },
        ];
      };
      const askShorter = () => {
        messages = [...messages, { role: "user", text: shorterReplyRequest }];
      };
      // The answer is left out when it does not fit with the notice: the
      // notice alone is complete, and the team answers the rest.
      const withNotice = (answered: string, compose: (answered: string) => string) => {
        const full = compose(answered);
        if (fitsWhatsApp(full)) return full;
        usage.overlongReplies += 1;
        return compose("");
      };
      const handOff = (reason: ModelHandoffReason, answered: string): Decision => ({
        kind: "handoff",
        reason,
        reply: withNotice(answered, (text) => handoffReply(reason, text)),
      });
      for (;;) {
        const response = await generate(messages);
        const checked = checkToolCalls(response.toolCalls, capture, links);
        if (!checked.valid) {
          // A refused response's text is never sent, even beside a valid answer.
          if (corrections >= correctionsPerTurn) return handoff("bot_unavailable");
          // A correction: the model sees why its calls were refused.
          corrections += 1;
          roundTrip(response, checked.errors);
          if (response.cutOff) askShorter();
          continue;
        }
        if (checked.captured) {
          await repository.saveContactDetails(turn, checked.captured);
          Object.assign(known, checked.captured);
        }
        // Text that was cut off is never used, not even before a notice: what
        // is missing may change what came before it.
        const text = response.cutOff ? "" : response.text.trim();
        const reply = checked.links.length ? configuredLinkReply(checked.links) : text;
        // Required details are asked for once. The Contact has now answered
        // the request, so the Handoff it put off goes ahead with whatever they
        // gave, whether or not the model hands off again.
        if (pendingHandoff) return handOff(pendingHandoff, reply);
        if (checked.handoff) {
          const { reason } = checked.handoff;
          const missing = missingRequired(capture, known);
          if (missing.length)
            return {
              kind: "answer",
              reply: withNotice(reply, (text) => detailsRequest(missing, text)),
              pendingHandoff: reason,
            };
          return handOff(reason, reply);
        }
        const overlong = !fitsWhatsApp(reply);
        if (overlong) usage.overlongReplies += 1;
        // Cut off, it may also have lost a Handoff, even beside a valid link.
        if (response.cutOff || overlong) {
          if (corrections >= correctionsPerTurn) return handoff("bot_unavailable");
          corrections += 1;
          if (response.toolCalls.length)
            roundTrip(
              response,
              response.toolCalls.map(({ id, name }) => ({
                callId: id,
                name,
                output: name === linkToolName ? "Not sent. Call again to send it." : "Saved.",
              })),
            );
          else if (response.text.trim())
            messages = [...messages, { role: "assistant", text: response.text.trim() }];
          askShorter();
          continue;
        }
        if (reply) return { kind: "answer", reply };
        // A capture alone gets one chance to write the reply it left out.
        if (!checked.captured || continuations >= continuationsPerTurn)
          return handoff("bot_unavailable");
        continuations += 1;
        roundTrip(
          response,
          response.toolCalls.map((call) => ({
            callId: call.id,
            name: call.name,
            output: "Saved.",
          })),
        );
      }
    };

    const ids = { tenantId: turn.scope.tenantId, conversationId: turn.conversationId };
    // A timeout or provider error never falls back to another provider. It is
    // expected, so it is logged with the provider's status but does not alert.
    const decision = await decide().catch((error: unknown) => {
      logError("bot_decision_failed", error, ids);
      if (retryTransient && error instanceof RetryableError)
        throw new RetryableTurnError({ ...usage }, { cause: error });
      return handoff("bot_unavailable");
    });
    return { ...decision, tokens: usage };
  },
});

export type BotCore = ReturnType<typeof createBotCore>;
