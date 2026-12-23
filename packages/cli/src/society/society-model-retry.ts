/**
 * A society's model calls are retried like any other model call. The line-mode chat's own loop asks again at the turn
 * level, so its provider carries no per-call retry; a society cannot ask a turn again, and a rate limit would cost it a
 * team's plan or a member's part. The chat therefore sends the calls made inside `withSocietyModelRetry` (a society
 * turn: its planning, its members and its synthesis) through a retrying copy of its provider, and every other call as
 * before. The policy is the CLI's own (`wrapCliModelRetry`): 429s and refused calls, as many times as the chat's
 * `--max-retries` or saved `maxRetries` says (six without either, never with 0), honoring Retry-After;
 * `OMEGA_MODEL_RETRY=off` turns it off. A cancel ends a wait at once.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import type { ModelProvider } from "@omega/core";

import { wrapCliModelRetry } from "../backend-provider.js";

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
  maxRetries?: number,
): () => ModelProvider | undefined {
  let retrying: ModelProvider | undefined;
  return () =>
    insideSociety.getStore() === true
      ? (retrying ??= wrapCliModelRetry(provider, env, maxRetries))
      : undefined;
}
