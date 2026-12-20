/**
 * The per-session serial gate of background lanes.
 *
 * Background lanes of one chat session reach the model provider one at a time. A lane attempt takes
 * the gate before `runtime.run` starts, so its input checks, context and repair-policy resolution,
 * memory recall and first model call all run inside it, and it hands the gate on when that first
 * call has left the provider (`onModelResponse`) or the attempt settles, whichever comes first.
 * The order is first come, first served, and it does not depend on how many awaits sit between the
 * start of a run and its provider call, with or without a policy store.
 *
 * After its first call a lane runs side by side with the others: its tool work and later model calls
 * are not gated. The main chat turn never takes this gate, so a turn that waits on its own lane
 * cannot deadlock on it.
 */

import { BACKGROUND_LANE_FIRST_MODEL_CALL_TIMEOUT_MS } from "./background-lane-lease.js";

export interface BackgroundLaneGate {
  /**
   * Runs `attempt` once the gate is this lane's. `leftProvider` hands the gate on; call it when the
   * attempt's first model call has returned. It never throws and may be called any number of times.
   * The gate is handed on anyway when `attempt` settles. When `signal` aborts while the lane waits,
   * the lane leaves the queue and the returned promise rejects with the signal's reason, without
   * running `attempt`.
   */
  readonly throughFirstModelCall: <T>(signal: AbortSignal, attempt: (leftProvider: () => void) => Promise<T>) => Promise<T>;
  /** Lanes waiting for the gate, not counting the one holding it. */
  readonly waiting: () => number;
}

export interface BackgroundLaneGateOptions {
  /** Release the queue if the first provider call has not returned by this deadline. */
  readonly firstModelCallTimeoutMs?: number;
}

interface Waiter {
  readonly grant: () => void;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The background lane was aborted while it waited for its session's turn.", "AbortError");
}

/** One gate per chat session: `createChatBackgroundRuntime` makes one for its lanes. */
export function createBackgroundLaneGate(options: BackgroundLaneGateOptions = {}): BackgroundLaneGate {
  const firstModelCallTimeoutMs = options.firstModelCallTimeoutMs ?? BACKGROUND_LANE_FIRST_MODEL_CALL_TIMEOUT_MS;
  let held = false;
  const queue: Waiter[] = [];

  const handOn = (): void => {
    const next = queue.shift();
    if (next === undefined) {
      held = false;
      return;
    }
    next.grant(); // the gate stays held, now by the next lane
  };

  const acquire = (signal: AbortSignal): Promise<() => void> =>
    new Promise<() => void>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortReason(signal));
        return;
      }
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        handOn();
      };
      if (!held) {
        held = true;
        resolve(release);
        return;
      }
      const onAbort = (): void => {
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        reject(abortReason(signal));
      };
      const waiter: Waiter = {
        grant: () => {
          signal.removeEventListener("abort", onAbort);
          resolve(release);
        }
      };
      queue.push(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });

  return {
    async throughFirstModelCall(signal, attempt) {
      const release = await acquire(signal);
      const timeout = firstModelCallTimeoutMs > 0
        ? setTimeout(release, firstModelCallTimeoutMs)
        : undefined;
      timeout?.unref?.();
      try {
        return await attempt(release);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        release();
      }
    },
    waiting: () => queue.length
  };
}
