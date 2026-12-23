/**
 * What the screen says while a society's model calls wait to be sent again. A society has no working row of its own to
 * name a wait in (that row belongs to the lead, and is not on screen while a society runs), so without this a rate-limited
 * society looks exactly like a busy one, for up to a minute per wait.
 *
 * Any number of calls wait at once: the screen gets one summary, with the wait that ends first. An aborted call leaves
 * its wait without a resume, so its signal takes it out. Updates are rate-limited like the society's tree, because a
 * provider that refuses forty calls refuses them within milliseconds.
 */
import type { ModelRequest, ModelRetryOptions } from "@omega/core";
import { turnRetryReason } from "./turn-retry.js";
import { SOCIETY_TREE_THROTTLE_MS } from "./society-tree-throttle.js";

/** The society calls waiting now: how many, why the next one waits, and when it is sent. */
export interface SocietyRetryWait {
  readonly calls: number;
  readonly reason: string;
  readonly nextAtMs: number;
}

/** The retry callbacks of a society's calls; `show` gets the current wait, or undefined once no call waits. */
export function createSocietyRetryWait(
  show: (wait: SocietyRetryWait | undefined) => void,
): Required<Pick<ModelRetryOptions, "onRetry" | "onRetryResume">> {
  const waiting = new Map<
    ModelRequest,
    { readonly reason: string; readonly nextAtMs: number; readonly forget: () => void }
  >();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const summary = (): SocietyRetryWait | undefined => {
    const next = [...waiting.values()].sort((a, b) => a.nextAtMs - b.nextAtMs)[0];
    return next === undefined
      ? undefined
      : { calls: waiting.size, reason: next.reason, nextAtMs: next.nextAtMs };
  };
  const update = (): void => {
    if (waiting.size === 0) {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      show(undefined);
      return;
    }
    timer ??= setTimeout(() => {
      timer = undefined;
      show(summary());
    }, SOCIETY_TREE_THROTTLE_MS);
  };
  const end = (request: ModelRequest): void => {
    const entry = waiting.get(request);
    if (entry === undefined) return;
    waiting.delete(request);
    request.signal?.removeEventListener("abort", entry.forget);
    update();
  };
  return {
    onRetry({ delayMs, error, request }) {
      if (request.signal?.aborted === true) return;
      end(request);
      const forget = (): void => end(request);
      waiting.set(request, {
        reason: turnRetryReason(error),
        nextAtMs: Date.now() + delayMs,
        forget,
      });
      request.signal?.addEventListener("abort", forget, { once: true });
      update();
    },
    onRetryResume: ({ request }) => end(request),
  };
}
