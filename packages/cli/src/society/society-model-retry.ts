/**
 * A society's model calls are retried like any other model call. The line-mode chat's own loop asks again at the turn
 * level, so its provider carries no per-call retry; a society cannot ask a turn again, and a rate limit would cost it a
 * team's plan or a member's part. The chat therefore sends the calls made inside `withSocietyModelRetry` (a society
 * turn: its planning, its members and its synthesis) through a retrying copy of its provider, and every other call as
 * before. The policy is the CLI's own (`wrapCliModelRetry`): 429s and refused calls, as many times as the chat's
 * `--max-retries` or saved `maxRetries` says (six without either, never with 0), honoring Retry-After;
 * `OMEGA_MODEL_RETRY=off` turns it off. A cancel ends a wait at once.
 *
 * The full-screen chat's provider already sends a refused call again, so there `retrySocietyCalls` gives the calls made
 * inside a society the same count, and tells the screen when one waits.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import {
  createRetryingModelProvider,
  isRetryingModelProvider,
  type ModelProvider,
  type ModelRetryOptions,
} from "@omega/core";

import { wrapCliModelRetry } from "../backend-provider.js";

/** How many times a society's refused call is sent again when the user set no count: nothing above it asks again. */
export const SOCIETY_MODEL_RETRIES = 6;

const insideSociety = new AsyncLocalStorage<true>();

/** Runs `work` (a society turn) with its model calls retried, on a provider that asks `societyCallProvider`. */
export function withSocietyModelRetry<T>(work: () => T): T {
  return insideSociety.run(true, work);
}

/**
 * Which provider a call goes to: the retrying copy inside `withSocietyModelRetry`, else undefined (the provider itself).
 * `maxRetries` is the count the user set, if any.
 */
export function societyCallProvider(
  provider: ModelProvider,
  env: NodeJS.ProcessEnv,
  maxRetries: number = SOCIETY_MODEL_RETRIES,
): () => ModelProvider | undefined {
  let retrying: ModelProvider | undefined;
  return () =>
    insideSociety.getStore() === true
      ? (retrying ??= wrapCliModelRetry(provider, env, maxRetries))
      : undefined;
}

/**
 * For a chat whose provider already sends a refused call again: `provider` itself, with its calls inside
 * `withSocietyModelRetry` sent again up to `maxRetries` times. What may be sent again stays the provider's own rule; only
 * the count and the callbacks differ, and the two never add up. A provider that does not retry (`--max-retries 0`) is
 * left as it is.
 */
export function retrySocietyCalls(
  provider: ModelProvider,
  options: Pick<ModelRetryOptions, "onRetry" | "onRetryResume"> & {
    readonly maxRetries?: number | undefined;
  },
): ModelProvider {
  if (!isRetryingModelProvider(provider)) return provider;
  const { maxRetries = SOCIETY_MODEL_RETRIES, ...callbacks } = options;
  const society = createRetryingModelProvider(provider, { ...callbacks, maxRetries });
  const { generate, stream } = provider;
  provider.generate = (request) =>
    insideSociety.getStore() === true
      ? society.generate(request)
      : generate.call(provider, request);
  if (stream !== undefined && society.stream !== undefined) {
    const societyStream = society.stream;
    provider.stream = (request) =>
      insideSociety.getStore() === true
        ? societyStream.call(society, request)
        : stream.call(provider, request);
  }
  return provider;
}
