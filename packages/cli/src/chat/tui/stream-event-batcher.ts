/**
 * Coalesce the high-frequency controller events of a streaming turn into one App render per frame.
 *
 * Measured in the Ink test renderer: 200 provider chunks arriving in separate macrotasks (the way
 * socket reads deliver them) cost 200 full App renders — each chunk was a text delta plus, on a
 * reasoning model, a thinking frame and a status-label frame. The App is a large component, so a fast
 * model spent its render budget re-running it per token.
 *
 * Three event kinds are buffered, each with exact reducer semantics:
 *  - text deltas CONCATENATE (the reducer appends them);
 *  - thinking frames carry the whole reasoning text so far, so the LATEST wins;
 *  - label-only status patches merge key-wise in the reducer, so the LATEST label wins.
 * Everything else must call `flush()` first: the pending events are then dispatched synchronously,
 * before the ordering-sensitive event (an assistant message that replaces the live stream, a
 * streamEnd that folds it, a settle frame that drains the queue). Order across kinds inside one
 * flush does not matter — they touch disjoint state.
 */
import type { TuiThinking } from "./types.js";

/** ~60 fps frame-paced coalescing so tokens stream smoothly without full-app thrashing. */
export const STREAM_EVENT_BATCH_MS = 16;

export interface StreamEventBatcherSinks {
  readonly delta: (text: string) => void;
  readonly thinking: (thinking: TuiThinking) => void;
  readonly statusLabel: (label: string) => void;
}

export interface StreamEventBatcher {
  readonly delta: (text: string) => void;
  readonly thinking: (thinking: TuiThinking) => void;
  readonly statusLabel: (label: string) => void;
  /** Dispatch everything pending now. Call before any event whose order matters. */
  readonly flush: () => void;
  /** Drop pending work and the timer (unmount). */
  readonly dispose: () => void;
}

export interface StreamEventBatcherOptions {
  readonly intervalMs?: number;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export function createStreamEventBatcher(
  sinks: StreamEventBatcherSinks,
  options: StreamEventBatcherOptions = {},
): StreamEventBatcher {
  const intervalMs = options.intervalMs ?? STREAM_EVENT_BATCH_MS;
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let text = "";
  let thinking: TuiThinking | undefined;
  let label: string | undefined;
  let timer: unknown;

  const flush = (): void => {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
    const pendingText = text;
    const pendingThinking = thinking;
    const pendingLabel = label;
    text = "";
    thinking = undefined;
    label = undefined;
    if (pendingThinking !== undefined) sinks.thinking(pendingThinking);
    if (pendingLabel !== undefined) sinks.statusLabel(pendingLabel);
    if (pendingText.length > 0) sinks.delta(pendingText);
  };

  const schedule = (): void => {
    if (timer === undefined) {
      timer = setTimer(() => {
        timer = undefined;
        flush();
      }, intervalMs);
    }
  };

  return {
    delta: (next) => {
      if (next.length === 0) return;
      text += next;
      schedule();
    },
    thinking: (next) => {
      thinking = next;
      schedule();
    },
    statusLabel: (next) => {
      label = next;
      schedule();
    },
    flush,
    dispose: () => {
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
      text = "";
      thinking = undefined;
      label = undefined;
    },
  };
}

/** A status patch that is ONLY a label change (the per-token reasoning phrase) — safe to coalesce. */
export function isLabelOnlyStatusPatch(status: object): status is { readonly statusLabel: string } {
  const keys = Object.keys(status);
  return keys.length === 1 && keys[0] === "statusLabel" && typeof (status as { statusLabel?: unknown }).statusLabel === "string";
}
