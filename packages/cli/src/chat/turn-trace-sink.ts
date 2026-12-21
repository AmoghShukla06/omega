/**
 * OMEGA-QA-046 — the per-turn trace `/why` attributes.
 *
 * One concern: slicing one turn's events out of the session-long runtime trace.
 *
 * `/why` needs two things: the turn's `RunOutput` and a trace sink holding THAT turn's events. Line
 * mode builds both (chat-command.ts slices the shared sink after every run). The Ink TUI declared
 * `lastRunOutput` and `lastTraceSink`, read them, and reset them — but never assigned either, so
 * `/why` answered `no trace available: run a turn first` after every completed turn, including turns
 * the operator had just watched render. It was repeating an instruction the operator had followed.
 *
 * Slicing from a start index (rather than draining) keeps the session trace intact for the RSI pass
 * that reads the same window, and keeps this additive: nothing about the turn itself changes.
 */

import { InMemoryTraceSink } from "@omega/core";

/**
 * Bounded event cap for interactive chat trace sinks (`liveRuntimeTrace`, `sharedTraceSink`,
 * and per-turn `/why` slices). Retains dozens of recent turns for `/why` and RSI without
 * allowing long 200+ turn TUI sessions to grow unboundedly in memory.
 */
export const CHAT_TRACE_SINK_MAX_EVENTS = 500;

export interface PerTurnTraceSliceOptions {
  /** Last event object already present in `source.events` right before the turn started. */
  readonly anchor?: unknown;
  /** The turn's trace ID (`RunOutput.traceId`), used when earlier events were evicted from the bounded sink. */
  readonly traceId?: string;
}

/**
 * A fresh sink holding the events recorded since `startIndex` (or since `anchor` / matching `traceId`
 * after bounded-sink eviction). Returns a sink even when the window is empty: a completed turn IS
 * attributable from its `RunOutput` alone, and returning `undefined` there is what made `/why` claim
 * no turn had been run.
 */
export function perTurnTraceSink(
  source: { readonly events: readonly unknown[] } | undefined,
  startIndex: number,
  options?: PerTurnTraceSliceOptions
): InMemoryTraceSink {
  const sink = new InMemoryTraceSink({ maxEvents: CHAT_TRACE_SINK_MAX_EVENTS });
  if (source === undefined) {
    return sink;
  }
  let slice: readonly unknown[];
  const anchor = options?.anchor;
  const traceId = options?.traceId;
  if (anchor !== undefined) {
    const anchorIndex = source.events.lastIndexOf(anchor);
    if (anchorIndex >= 0) {
      slice = source.events.slice(anchorIndex + 1);
    } else if (typeof traceId === "string" && traceId.length > 0) {
      slice = source.events.filter((event) => (event as { readonly traceId?: unknown })?.traceId === traceId);
    } else {
      slice = source.events;
    }
  } else {
    const from = Number.isSafeInteger(startIndex) && startIndex > 0 ? startIndex : 0;
    if (from >= source.events.length && typeof traceId === "string" && traceId.length > 0) {
      slice = source.events.filter((event) => (event as { readonly traceId?: unknown })?.traceId === traceId);
    } else {
      slice = source.events.slice(from);
    }
  }
  const bounded = slice.length > CHAT_TRACE_SINK_MAX_EVENTS
    ? slice.slice(slice.length - CHAT_TRACE_SINK_MAX_EVENTS)
    : slice;
  for (const event of bounded) {
    sink.record(event as Parameters<InMemoryTraceSink["record"]>[0]);
  }
  return sink;
}
