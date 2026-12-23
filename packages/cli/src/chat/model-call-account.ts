import { AsyncLocalStorage } from "node:async_hooks";
import type { ModelProvider, ModelUsage } from "@omega/core";
import { mergeGatewayRunTallies } from "./gateway-billed-cost.js";

/**
 * One request a provider answered with usage: the unit the chat's totals, `/cost` and `--max-budget-usd` all count.
 * An attempt that reported usage and then failed (and may have been sent again) is a call of its own.
 */
export interface ModelCallRecord {
  /** The call's own reading, with `totalTokens` filled in as core sums it when the provider sent none. */
  readonly usage: ModelUsage;
  /** False when the attempt failed or was stopped after it reported usage. */
  readonly completed: boolean;
  /** The provider, model and route that served the call: what it is priced by. */
  readonly providerId: string;
  readonly model: string;
  readonly route?: ModelProvider["route"];
  /** The model the provider says answered, when it says so. Shown, never priced by. */
  readonly servedModel?: string;
  /** True when another provider than the chat's active one served the call (a failover, a delegate, a verifier). */
  readonly otherProvider?: true;
  /** The agent the request was made for, `other` when the request names none. */
  readonly agentId: string;
}

const openAccount = new AsyncLocalStorage<ModelCallAccount>();

/**
 * Counts the model calls made while {@link run} is on the async stack. Each call belongs to the innermost account open
 * when it was sent and to no other, so work that counts its own calls (a society, a background lane, `/btw`) opens an
 * account and its calls never reach the turn that started it.
 *
 * Totals come from the calls alone. The same usage is also delivered by a run's output, by the error of a failed run
 * and by `onModelResponse`; those are copies of these calls and are not added.
 */
export class ModelCallAccount {
  readonly #calls: ModelCallRecord[] = [];
  readonly #parent = openAccount.getStore();
  readonly #onCall: ((call: ModelCallRecord) => void) | undefined;
  readonly #onNestedCall: ((call: ModelCallRecord) => void) | undefined;
  #closed = false;

  /**
   * @param onCall - Told each call counted here, as it finishes.
   * @param onNestedCall - Told each call an account opened inside this one counted. Those are not in this total.
   */
  constructor(
    onCall?: (call: ModelCallRecord) => void,
    onNestedCall?: (call: ModelCallRecord) => void,
  ) {
    this.#onCall = onCall;
    this.#onNestedCall = onNestedCall;
  }

  /** The account a call sent now belongs to, `undefined` outside every account. */
  static current(): ModelCallAccount | undefined {
    return openAccount.getStore();
  }

  /** Runs `work` with this account open. */
  run<T>(work: () => T): T {
    return openAccount.run(this, work);
  }

  /** Reads the stream `open` returns with this account open at every step (a generator runs in its reader's scope). */
  async *read<T>(open: () => AsyncIterable<T>): AsyncGenerator<T> {
    yield* readWithin((step) => this.run(step), open);
  }

  /** Counts a finished call. False once {@link close} was called: the caller books the late call elsewhere. */
  count(call: ModelCallRecord): boolean {
    if (this.#closed) return false;
    this.#calls.push(call);
    this.#onCall?.(call);
    for (let outer = this.#parent; outer !== undefined; outer = outer.#parent) {
      if (!outer.#closed) outer.#onNestedCall?.(call);
    }
    return true;
  }

  /** The calls counted here so far, in the order they finished. */
  get calls(): readonly ModelCallRecord[] {
    return this.#calls;
  }

  /** The sum of the calls counted here, `undefined` when there are none. */
  usage(): ModelUsage | undefined {
    return sumCallUsage(this.#calls);
  }

  /** Stops counting: the total was settled, and a call that finishes later must not be lost in it. */
  close(): void {
    this.#closed = true;
  }
}

/** `open()`'s stream with every step taken through `within`, so async scopes reach the generator's body. */
export async function* readWithin<T>(
  within: <R>(step: () => R) => R,
  open: () => AsyncIterable<T>,
): AsyncGenerator<T> {
  const iterator = within(() => open()[Symbol.asyncIterator]());
  let ended = false;
  try {
    for (;;) {
      const next = await within(() => iterator.next());
      if (next.done === true) {
        ended = true;
        return;
      }
      yield next.value;
    }
  } catch (error) {
    ended = true;
    throw error;
  } finally {
    if (!ended) await within(() => iterator.return?.());
  }
}

const USAGE_FIELDS = [
  "inputTokens",
  "outputTokens",
  "reasoningTokens",
  "totalTokens",
  "cacheReadInputTokens",
  "cacheWriteInputTokens",
  "cacheWrite1hInputTokens",
  "compactionOutputTokens",
  "providerReportedCost",
  "costUsd",
] as const;

/** The usage fields `value` itself carries, `undefined` when it carries none. */
export function reportedUsage(value: unknown): ModelUsage | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const usage: Record<string, number> = {};
  for (const field of USAGE_FIELDS) {
    const count = Object.hasOwn(value, field)
      ? (value as Record<string, unknown>)[field]
      : undefined;
    if (typeof count === "number" && Number.isFinite(count)) usage[field] = count;
  }
  return Object.keys(usage).length > 0 ? (usage as ModelUsage) : undefined;
}

/** `usage` with the total core gives a call whose provider reports none: input, output and reasoning tokens. */
export function withCallTotal(usage: ModelUsage): ModelUsage {
  if (usage.totalTokens !== undefined) return usage;
  const { inputTokens, outputTokens, reasoningTokens } = usage;
  if (inputTokens === undefined && outputTokens === undefined && reasoningTokens === undefined) {
    return usage;
  }
  return {
    ...usage,
    totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0) + (reasoningTokens ?? 0),
  };
}

/** The sum of `calls`; a field no call reported stays absent. The gateway's billed costs stay with the sum. */
export function sumCallUsage(
  calls: readonly Pick<ModelCallRecord, "usage">[],
): ModelUsage | undefined {
  if (calls.length <= 1) return calls[0]?.usage;
  const parts = calls.flatMap(({ usage }) => callsByUsage.get(usage) ?? [{ usage, terms: {} }]);
  const sum: Record<string, number> = {};
  for (const { usage } of calls) {
    for (const field of USAGE_FIELDS) {
      const count = usage[field];
      if (typeof count === "number") sum[field] = (sum[field] ?? 0) + count;
    }
  }
  mergeGatewayRunTallies(sum, ...calls.map((call) => call.usage));
  callsByUsage.set(sum, parts);
  return sum as ModelUsage;
}

/** What prices one call beside its model and route. */
export interface ModelCallTerms {
  /** The service tier that served the call, else the one it asked for. */
  readonly serviceTier?: string;
}

/** One call behind a usage object: its own token counts and terms. */
export interface PricedModelCall {
  readonly usage: ModelUsage;
  readonly terms: ModelCallTerms;
}

/**
 * The calls each usage object stands for. A call's rate depends on its own prompt length and tier, so a sum cannot be
 * priced from its totals. Keyed by the object, as the gateway's billed costs are: a copy of a usage has no calls.
 */
const callsByUsage = new WeakMap<object, readonly PricedModelCall[]>();

/** Records that `usage` is one call's, billed on `terms`. */
export function markCallUsage(usage: ModelUsage, terms: ModelCallTerms): void {
  callsByUsage.set(usage, [{ usage, terms }]);
}

/** The calls `usage` stands for, `undefined` when nobody recorded them. */
export function callsOfUsage(usage: object): readonly PricedModelCall[] | undefined {
  return callsByUsage.get(usage);
}
