/**
 * `omega society run --token-budget <n>` and `--cost-budget-usd <usd>`: one budget for the whole run, on every route.
 *
 * The run's model is wrapped once, before a route runs, so every call of the run counts against it: the roles call,
 * the planning, the members, their peer check-ins, and the merge and join calls. When a call answers:
 *
 * - its tokens are its reported `totalTokens`, else its input, output and reasoning tokens, whatever the model's price.
 *   A call that reports no usage counts about four characters a token over its prompt and answer, unless its model is
 *   free (`billing: "free"`), whose calls count 0. The echo model reports no usage at all, so `omega society run`
 *   refuses `--token-budget` on it ({@link societyRunModelReportsNoUsage}).
 * - its cost is the USD the call reports (`usage.costUsd`), else the call priced as `omega chat` prices a turn
 *   ({@link priceChatTurn}): by the provider's id, the route it declares and the call's whole usage, so cached input,
 *   cache writes and reasoning tokens are charged as the route's vendor lists them, and a route is never priced at
 *   another vendor's price. A free model costs 0, so a cost budget on it is honoured and never reached. A call with
 *   no price of its own (a subscription login, the gateway, a model the list does not price) could not be counted, so
 *   `omega society run` refuses `--cost-budget-usd` there ({@link societyRunModelUnpricedReason}).
 *
 * Once the tokens reach `--token-budget`, or the cost reaches `--cost-budget-usd`, the budget is spent and the run
 * stops:
 *
 * - every call still running is aborted with a {@link SocietyRunBudgetSpentError}, and an answer it gives after
 *   that is neither used nor counted;
 * - every later call is refused with that error before it reaches the model;
 * - {@link SocietyRunBudget.blockReason} returns the stop, so the society tree dispatches no further work.
 *
 * The call that spends the budget finishes and is counted, so the counted calls go past the budget by that one call. A
 * call is counted when it settles, on `generate` and on `stream` alike, so a call that settles in the same macrotask as
 * the one that spends the budget is counted before the stop or refused: the route's usage counts the same calls as the
 * stop.
 *
 * The stop does not bound what a provider bills. The calls still running at the stop were already sent: aborting them
 * stops the run from waiting for them, not the provider from serving them, and providers bill an aborted request's
 * prompt (and often what they generated). On a route that runs its members at once, a run can therefore be billed for
 * up to one call per call in flight past its budget, not one call in all. Those calls are not counted in the stop or in
 * the route's usage (ruling 524, SAME-CALLS); {@link SocietyRunBudget.inFlightAtStop} reports them apart, with their
 * prompts' estimated input tokens, so the report can say how far the bill may go past the budget.
 */
import {
  EchoModelProvider,
  estimateRequestTokens, keepInternalCallsOnGenerate,
  modelProviderDeclaration, modelRequestServiceTier,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type ContentPart,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import type { ModelCallTerms } from "../chat/model-call-account.js"; import { formatSessionUsd, priceChatTurn, type TurnUsageTokens } from "../chat/turn-cost.js";

/** The flags that set a society run's budget. */
export type SocietyRunBudgetFlag = "--token-budget" | "--cost-budget-usd";

/** A run's budget: a token limit, a USD limit, or both. */
export interface SocietyRunBudgetLimits {
  readonly tokens?: number;
  readonly costUsd?: number;
}

/** Normalize the two CLI cap flags into the single limit object used by every society route. */
export function societyRunBudgetFromFlags(input: {
  readonly tokenBudget?: number;
  readonly costBudgetUsd?: number;
}): SocietyRunBudgetLimits | undefined {
  if (input.tokenBudget === undefined && input.costBudgetUsd === undefined) return undefined;
  return {
    ...(input.tokenBudget !== undefined ? { tokens: input.tokenBudget } : {}),
    ...(input.costBudgetUsd !== undefined ? { costUsd: input.costBudgetUsd } : {}),
  };
}

/** Which budget stopped the run: its flag, what the run had used when it stopped, and the limit. */
export interface SocietyRunBudgetStop {
  readonly flag: SocietyRunBudgetFlag;
  readonly used: number;
  readonly limit: number;
}

/**
 * What `terminatedBy` and the Terminated line say when a budget stopped the run. USD is printed by the chat's
 * {@link formatSessionUsd}: from one cent up with 2 decimals; under one cent rounded to 2 significant digits, trailing
 * zeros dropped; never "$0.00" for a real amount.
 */
export function societyRunBudgetStopText(stop: SocietyRunBudgetStop): string {
  return stop.flag === "--token-budget"
    ? `stopped at the token budget: ${stop.used} of ${stop.limit} tokens used (--token-budget)`
    : `stopped at the cost budget: ${formatSessionUsd(stop.used)} of ${formatSessionUsd(stop.limit)} used (--cost-budget-usd)`;
}

/** The reason a call still running at the stop is aborted with, and what a call after the stop is refused with. */
export class SocietyRunBudgetSpentError extends Error {
  readonly stop: SocietyRunBudgetStop;

  constructor(stop: SocietyRunBudgetStop) {
    super(`Society run ${societyRunBudgetStopText(stop)}. No further model call starts.`);
    this.name = "SocietyRunBudgetSpentError";
    this.stop = stop;
  }
}

/**
 * Why a cost budget could not price the calls of `provider` (run as `--model`'s `modelId`), or `undefined` when it
 * can: the model is free (it costs 0, so the budget is honoured and never reached), or {@link priceChatTurn}, the one
 * function `omega chat` prices a turn with, gives its calls a USD figure. Its reason otherwise, as `/cost` says it: a
 * subscription login is billed by the plan, the gateway's cost of a call is not known per call, and a model the
 * vendor list does not price on that route has no price.
 */
export function societyRunModelUnpricedReason(provider: ModelProvider, modelId: string): string | undefined {
  if (provider.billing === "free") return undefined;
  return priceChatTurn({ providerId: provider.id, usage: { inputTokens: 1, outputTokens: 1 }, model: modelId, route: provider.route })
    ?.unpricedReason;
}

/** True when a cost budget can price the calls of `modelId` on `provider` ({@link societyRunModelUnpricedReason}). */
export function societyRunModelPriced(provider: ModelProvider, modelId: string): boolean {
  return societyRunModelUnpricedReason(provider, modelId) === undefined;
}

/**
 * True when no call of `provider` reports its token usage, so a token budget could never be measured on it: the echo
 * model, which answers with no usage (core's `EchoModelProvider`) and, being free, is not estimated either. A model
 * that bills is estimated when a call reports no usage (`callTokens`), and a free model that reports usage is counted.
 */
export function societyRunModelReportsNoUsage(provider: ModelProvider): boolean {
  return provider.billing === "free" && (provider instanceof EchoModelProvider || provider.id === "echo");
}

/**
 * The calls still running when the budget was spent: stopped, and in neither the stop nor the route's usage, but already
 * sent, so a provider may bill them.
 */
export interface SocietyRunBudgetInFlight {
  /** How many calls were running (sent, not yet settled) at the stop. */
  readonly calls: number;
  /**
   * Their prompts' estimated input tokens (core's `estimateRequestTokens`, the estimate a call that reports no usage
   * is counted by): a rough size of the prompts a provider that bills an aborted request's prompt charges for, not a
   * bound on it; a free model's calls count 0. What the provider generated for them before it saw the abort is not known.
   */
  readonly estimatedInputTokens: number;
}

export interface SocietyRunBudget {
  readonly limits: SocietyRunBudgetLimits;
  /** `provider`, with every call counted against the budget and stopped by it. */
  wrap(provider: ModelProvider): ModelProvider;
  /** The stop, once the budget is spent. */
  stopped(): SocietyRunBudgetStop | undefined;
  /** The stop's text once the budget is spent, else undefined: the society tree's work-block reason. */
  blockReason(): string | undefined;
  /** Once the budget is spent, the calls that were still running at the stop ({@link SocietyRunBudgetInFlight}). */
  inFlightAtStop(): SocietyRunBudgetInFlight | undefined;
}

function textOf(content: string | ContentPart[] | undefined): string {
  if (content === undefined) return "";
  return typeof content === "string" ? content : JSON.stringify(content);
}

/**
 * A finished call's tokens, and the usage it is priced by: its reported usage, whole (cached input, cache writes and
 * reasoning tokens included), else an estimate for a model that bills (core's society-token-budget rule).
 */
function callTokens(provider: ModelProvider, request: ModelRequest, response: ModelResponse): { total: number; usage: TurnUsageTokens } {
  const usage = response.usage;
  if (usage !== undefined) {
    const total = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0);
    if (total > 0) return { total, usage };
  }
  if (provider.billing === "free") return { total: 0, usage: {} };
  const input = estimateRequestTokens(request.messages ?? [], 0, request.tools ?? []).inputTokens;
  const output = Math.ceil(textOf(response.content).length / 4);
  return { total: input + output, usage: { inputTokens: input, outputTokens: output } };
}

/** The service tier the answer names, else the one the request asked for: what the call is billed at. */
function callTerms(provider: ModelProvider, request: ModelRequest, response: ModelResponse): ModelCallTerms {
  const raw: unknown = response.raw;
  const named: unknown = raw !== null && typeof raw === "object" && Object.hasOwn(raw, "service_tier") ? (raw as Record<string, unknown>).service_tier : undefined;
  const serviceTier = typeof named === "string" ? named : modelRequestServiceTier(provider, request);
  return serviceTier === undefined ? {} : { serviceTier };
}

/**
 * A budget over `limits` for a run whose `--model` names `modelId`. A call is priced by the provider that made it (its
 * id and the route it declares, which every wrapper forwards); `modelId` is the chat's `--model` to
 * {@link priceChatTurn}, read only for a provider that names no vendor.
 */
export function createSocietyRunBudget(limits: SocietyRunBudgetLimits, modelId: string): SocietyRunBudget {
  const controller = new AbortController();
  let tokens = 0;
  let costUsd = 0;
  let stop: SocietyRunBudgetStop | undefined;
  let inFlight: SocietyRunBudgetInFlight | undefined;
  /** Every call sent and not yet settled, by its physical request, with the provider it was sent to. */
  const running = new Map<ModelRequest, ModelProvider>();

  const snapshotInFlight = (): SocietyRunBudgetInFlight => {
    let estimatedInputTokens = 0;
    for (const [request, provider] of running) {
      if (provider.billing !== "free") estimatedInputTokens += estimateRequestTokens(request.messages ?? [], 0, request.tools ?? []).inputTokens;
    }
    return { calls: running.size, estimatedInputTokens };
  };

  const count = (provider: ModelProvider, request: ModelRequest, response: ModelResponse): void => {
    running.delete(request);
    const call = callTokens(provider, request, response);
    tokens += call.total;
    costUsd += response.usage?.costUsd
      ?? (provider.billing === "free" ? 0
        : priceChatTurn({ providerId: provider.id, usage: call.usage, model: modelId, route: provider.route, call: callTerms(provider, request, response) })?.usd ?? 0);
    if (stop !== undefined) return;
    if (limits.tokens !== undefined && tokens >= limits.tokens) stop = { flag: "--token-budget", used: tokens, limit: limits.tokens };
    else if (limits.costUsd !== undefined && costUsd >= limits.costUsd) stop = { flag: "--cost-budget-usd", used: costUsd, limit: limits.costUsd };
    if (stop === undefined) return;
    // Taken before the abort settles anything: every call still in `running` was sent and is now stopped uncounted.
    inFlight = snapshotInFlight();
    controller.abort(new SocietyRunBudgetSpentError(stop));
  };

  const refuseIfStopped = (): void => {
    if (controller.signal.aborted) throw controller.signal.reason;
  };
  const callSignal = (request: ModelRequest): AbortSignal =>
    request.signal === undefined ? controller.signal : AbortSignal.any([request.signal, controller.signal]);

  /** `work`, rejected with the stop as soon as the budget is spent; `onAnswer` runs only for an answer before it. */
  const beforeStop = <T>(work: Promise<T>, onAnswer: (value: T) => void): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const signal = controller.signal;
      const onStop = (): void => reject(signal.reason);
      if (signal.aborted) onStop();
      else signal.addEventListener("abort", onStop, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener("abort", onStop);
          if (signal.aborted) return;
          onAnswer(value);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onStop);
          reject(signal.aborted ? signal.reason : error);
        }
      );
    });

  async function* budgetedStream(inner: ModelProvider, request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    refuseIfStopped();
    const physical: ModelRequest = { ...request, signal: callSignal(request) };
    running.set(physical, inner);
    let streamed = "";
    let iterator: AsyncIterator<ModelStreamEvent> | undefined;
    try {
      iterator = inner.stream!(physical)[Symbol.asyncIterator]();
      for (;;) {
        // Counted as the step settles, as generate counts its answer: a stop another call makes before this generator
        // resumes cannot leave a finished call uncounted while its answer is still passed on.
        const next = await beforeStop(iterator!.next(), (step) => {
          if (step.done === true) count(inner, physical, { content: streamed });
          else if (step.value.kind === "model.stream.completed") count(inner, physical, step.value.response ?? { content: streamed });
        });
        if (next.done === true) return;
        const event = next.value;
        if (event.kind === "model.stream.completed") {
          yield event;
          return;
        }
        if (event.kind === "model.stream.delta") streamed += textOf(event.content);
        yield event;
      }
    } finally {
      running.delete(physical);
      void Promise.resolve(iterator?.return?.()).catch(() => undefined);
    }
  }

  return {
    limits,
    wrap(inner: ModelProvider): ModelProvider {
      return keepInternalCallsOnGenerate(inner, {
        id: inner.id,
        get supports() { return inner.supports; },
        get toolResultMedia() { return inner.toolResultMedia; },
        ...(inner.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: inner.honorsMaxOutputTokens } : {}),
        ...(inner.hardBudget !== undefined ? { hardBudget: inner.hardBudget } : {}),
        ...modelProviderDeclaration(inner),
        ...(inner.billing !== undefined ? { billing: inner.billing } : {}),
        ...(inner.smokeContract !== undefined ? { smokeContract: inner.smokeContract } : {}),
        ...(inner[OMEGA_MODEL_PROVIDER_SPEND_BINDING] !== undefined
          ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: inner[OMEGA_MODEL_PROVIDER_SPEND_BINDING] }
          : {}),
        async generate(request: ModelRequest): Promise<ModelResponse> {
          refuseIfStopped();
          const physical: ModelRequest = { ...request, signal: callSignal(request) };
          running.set(physical, inner);
          try {
            return await beforeStop(inner.generate(physical), (response) => count(inner, physical, response));
          } finally {
            running.delete(physical);
          }
        },
        ...(inner.stream !== undefined ? { stream: (request: ModelRequest) => budgetedStream(inner, request) } : {})
      });
    },
    stopped: () => stop,
    blockReason: () => (stop !== undefined ? societyRunBudgetStopText(stop) : undefined),
    inFlightAtStop: () => inFlight
  };
}
