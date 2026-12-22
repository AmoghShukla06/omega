/**
 * The stream-cut resend allowances (`ModelRetryOptions.resendStreamCutBeforeOutput`): one per call chain, one per run.
 *
 * A stream whose only request was answered and whose socket then closed before any model output may be sent again, up
 * to {@link STREAM_CUT_RESENDS_PER_CALL} times per call chain and only while the call has produced no model output: a
 * retrying provider, a model router, a provider failover and a fallback chain all run their stream inside the caller's
 * chain when there is one, so nested retry layers and every route of a router share one count. A call that starts
 * outside any chain opens its own.
 *
 * A run holds a second count across all of its calls (`ModelRetryOptions.resendStreamCutRunBudget`): the runtime runs
 * each model stream of a run inside that run's count ({@link withStreamCutResendRun}), keyed on the run's invocation
 * context object, so the count goes with that object when the run is gone. A call made outside a run has only the
 * per-call limit.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ModelProvider, ModelRequest } from "./types.js";

/** @internal The most stream-cut resends one call chain may send (fi-security's condition 3). */
export const STREAM_CUT_RESENDS_PER_CALL = 3;

/** @internal The default of `ModelRetryOptions.resendStreamCutRunBudget`: stream-cut resends one run may send. */
export const DEFAULT_STREAM_CUT_RESEND_RUN_BUDGET = 10;

/** @internal The stream-cut resend allowance of one call chain. */
export interface StreamCutResendChain {
  /** Stream-cut resends a layer of this chain has sent. */
  resends: number;
  /** True once an attempt of this chain produced model output: the chain sends no more stream-cut resends. */
  output: boolean;
}

/** @internal The stream-cut resend count of one run, across every call of the run. */
export interface StreamCutResendRun {
  /** Stream-cut resends sent in this run. */
  resends: number;
  /** True once the run's budget event was emitted: a run names its spent budget once. */
  budgetReported: boolean;
}

const chains = new AsyncLocalStorage<StreamCutResendChain>();

/** @internal The chain the current stream runs in, if any. */
export function streamCutResendChain(): StreamCutResendChain | undefined {
  return chains.getStore();
}

/**
 * @internal Runs the stream `open` makes inside the caller's chain, or a new chain when the caller has none. The chain
 * is entered on creation and on every pull and close, because a generator body runs in the context of whoever pulls it.
 */
export function withStreamCutResendChain<T>(open: () => AsyncIterable<T>): AsyncIterableIterator<T> {
  const chain = chains.getStore() ?? { resends: 0, output: false };
  return enterOnEveryPull(open, <R>(work: () => R): R => chains.run(chain, work));
}

/** Creates the iterator `open` makes inside `run`, and runs every pull and close of it inside `run` too. */
function enterOnEveryPull<T>(open: () => AsyncIterable<T>, run: <R>(work: () => R) => R): AsyncIterableIterator<T> {
  const iterator = run(() => open()[Symbol.asyncIterator]());
  const wrapped: AsyncIterableIterator<T> = {
    next: (...args: [] | [unknown]) => run(() => iterator.next(...args)),
    return: (value?: unknown) => run(() => iterator.return?.(value) ?? Promise.resolve({ done: true as const, value: value as T })),
    throw: (error?: unknown) => run(() => iterator.throw?.(error) ?? Promise.reject(error)),
    [Symbol.asyncIterator]: () => wrapped
  };
  return wrapped;
}

/**
 * @internal Makes a composite provider's `stream` (a model router, a provider failover) run inside the caller's chain,
 * or a new one, so every route under it shares one stream-cut resend count. Returns the same provider.
 */
export function streamInCutResendChain<P extends ModelProvider>(provider: P): P {
  const stream = provider.stream;
  if (typeof stream === "function") provider.stream = (request: ModelRequest) => withStreamCutResendChain(() => stream.call(provider, request));
  return provider;
}

const runs = new AsyncLocalStorage<StreamCutResendRun>();
const runCounts = new WeakMap<object, StreamCutResendRun>();

/** @internal The stream-cut resend count of the run the current model call belongs to, if any. */
export function streamCutResendRun(): StreamCutResendRun | undefined {
  return runs.getStore();
}

/**
 * @internal Runs the model stream `open` makes for a call of `run` (the run's invocation context object) inside that
 * run's stream-cut resend count, on creation and on every pull and close. Every call made with the same object shares
 * one count, created on its first call, whatever async context makes the call; a child run has its own object and its
 * own count. The count is held only through that object: it is released with the run, with nothing to drop at run end.
 */
export function withStreamCutResendRun<T>(run: object, open: () => AsyncIterable<T>): AsyncIterableIterator<T> {
  let count = runCounts.get(run);
  if (count === undefined) runCounts.set(run, count = { resends: 0, budgetReported: false });
  const runCount = count; const gatewayCount = gatewayErrorResendRunCount(run);
  return enterOnEveryPull(open, <R>(work: () => R): R => runs.run(runCount, () => inGatewayErrorResendRun(gatewayCount, work)));
}
// The run's gateway-status resend count (`resendGatewayErrorRunBudget`) is entered with its stream-cut count, apart from it.
import { gatewayErrorResendRunCount, inGatewayErrorResendRun } from "./model-gateway-error-resend.js";
