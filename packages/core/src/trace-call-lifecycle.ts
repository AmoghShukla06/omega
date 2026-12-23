/** Shared call pairing for the idle-flush guard and the GenAI span mapping. Pure: no I/O. */
import { callIdOf, isSameToolCall } from "./tool-call-pairing.js";
import type { JsonObject, TraceEvent } from "./types.js";

export function isRunTerminalEvent(event: TraceEvent): boolean {
  return event.kind === "run.finished" || event.kind === "run.failed" || event.kind === "run.cancelled";
}

export function closesModelCall(started: TraceEvent, event: TraceEvent): boolean {
  if (event.runId !== started.runId || event.timestamp < started.timestamp) return false;
  return isRunTerminalEvent(event) ||
    ((event.kind === "model.responded" || event.kind === "model.stream.failed") &&
      event.data.turn === started.data.turn);
}

/** A stream retraction supersedes earlier failures, just as collectModelStream resets its error. */
export function findModelCallEnd(started: TraceEvent, events: readonly TraceEvent[]): TraceEvent | undefined {
  return modelCallEndFrom(started, events, events.indexOf(started) + 1);
}

/** `findModelCallEnd`'s scan, starting at `from`. */
function modelCallEndFrom(started: TraceEvent, events: readonly TraceEvent[], from: number): TraceEvent | undefined {
  let failure: TraceEvent | undefined;
  for (let index = from; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.runId !== started.runId || event.timestamp < started.timestamp) continue;
    if (closesModelCall(started, event)) {
      if (event.kind !== "model.stream.failed") return failure ?? event;
      failure ??= event;
    } else if (event.kind === "model.stream.retracted" && event.data.turn === started.data.turn) {
      failure = undefined;
    }
  }
  return failure;
}

export function closesToolCall(started: TraceEvent, event: TraceEvent): boolean {
  if (event.runId !== started.runId || event.timestamp < started.timestamp) return false;
  return isRunTerminalEvent(event) ||
    (event.kind === "tool.finished" && isSameToolCall(started.data, event.data));
}

/** The end of each call started in one event list, as the scans over that whole list find it. */
export interface CallEndIndex {
  /** Same result as `findModelCallEnd(started, events)`. */
  modelCallEnd(started: TraceEvent): TraceEvent | undefined;
  /** Same result as `events.find((event) => closesToolCall(started, event))`, throws included. */
  toolCallEnd(started: TraceEvent): TraceEvent | undefined;
}

/**
 * Groups, in one pass over `events`, the events that can end a call, by run (and tool `callId`). A lookup
 * reads only its run's candidates, in list order, and keeps every check of `findModelCallEnd` and
 * `closesToolCall`: the groups only skip events those checks reject without reading their data.
 */
export function indexCallEnds(events: readonly TraceEvent[]): CallEndIndex {
  // First index of each event, as `events.indexOf` gives it.
  const positions = new Map<TraceEvent, number>();
  // Per run: the events findModelCallEnd's scan acts on. Per request: that list and where its scan starts.
  const modelEnds = new Map<string, TraceEvent[]>();
  const modelScans = new Map<TraceEvent, { readonly ends: readonly TraceEvent[]; readonly from: number }>();
  // Per run: every run terminal and tool.finished; those of them that can close a call with any call id
  // (terminals, and tool.finished without a call id); and per call id, the tool.finished events carrying it.
  const toolEnds = new Map<string, TraceEvent[]>();
  const anyCallEnds = new Map<string, TraceEvent[]>();
  const callIdEnds = new Map<string, Map<string, TraceEvent[]>>();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    const first = !positions.has(event);
    if (first) positions.set(event, index);
    const terminal = isRunTerminalEvent(event);
    if (terminal || event.kind === "model.responded" || event.kind === "model.stream.failed" ||
        event.kind === "model.stream.retracted") {
      listIn(modelEnds, event.runId).push(event);
    } else if (event.kind === "model.requested" && first) {
      const ends = listIn(modelEnds, event.runId);
      modelScans.set(event, { ends, from: ends.length });
    }
    if (terminal || event.kind === "tool.finished") {
      listIn(toolEnds, event.runId).push(event);
      const callId = terminal ? undefined : callIdOf((event.data as JsonObject | undefined)?.callId);
      if (callId === undefined) {
        listIn(anyCallEnds, event.runId).push(event);
      } else {
        let byCallId = callIdEnds.get(event.runId);
        if (byCallId === undefined) {
          byCallId = new Map();
          callIdEnds.set(event.runId, byCallId);
        }
        listIn(byCallId, callId).push(event);
      }
    }
  }
  return {
    modelCallEnd(started) {
      const scan = modelScans.get(started);
      return scan === undefined ? findModelCallEnd(started, events) : modelCallEndFrom(started, scan.ends, scan.from);
    },
    toolCallEnd(started) {
      const closes = (event: TraceEvent) => closesToolCall(started, event);
      const callId = callIdOf((started.data as JsonObject | undefined)?.callId);
      if (callId === undefined) return toolEnds.get(started.runId)?.find(closes);
      // Only events with this call id or none can close it. Both lists are in list order: walk them
      // together, in that order, and stop at the first that closes it, as the scan does.
      const sameId = callIdEnds.get(started.runId)?.get(callId) ?? [];
      const anyId = anyCallEnds.get(started.runId) ?? [];
      let sameAt = 0;
      let anyAt = 0;
      while (sameAt < sameId.length || anyAt < anyId.length) {
        const takeSame = anyAt >= anyId.length ||
          (sameAt < sameId.length && positions.get(sameId[sameAt]!)! < positions.get(anyId[anyAt]!)!);
        const candidate = takeSame ? sameId[sameAt++]! : anyId[anyAt++]!;
        if (closes(candidate)) return candidate;
      }
      return undefined;
    }
  };
}

function listIn(lists: Map<string, TraceEvent[]>, key: string): TraceEvent[] {
  let list = lists.get(key);
  if (list === undefined) {
    list = [];
    lists.set(key, list);
  }
  return list;
}

/**
 * Retain call starts until their own end arrives. Tool failures/denials use tool.finished (ok:false),
 * sometimes without a start; stream failures can be reported twice. Neither may close another call.
 * Non-streaming errors, aborts and failures during bookkeeping may only have a run-terminal event:
 * that event releases every call of its run, leaving calls of other runs in the trace alone.
 * A retraction restores a failed request from the buffered history without reopening completed runs.
 */
export function updateOpenCalls(openCalls: TraceEvent[], event: TraceEvent, events: readonly TraceEvent[]): void {
  if (isRunTerminalEvent(event)) {
    for (let index = openCalls.length - 1; index >= 0; index -= 1) {
      if (openCalls[index]!.runId === event.runId) openCalls.splice(index, 1);
    }
  } else if (event.kind === "model.requested" || event.kind === "tool.started") {
    openCalls.push(event);
  } else if (event.kind === "model.stream.retracted") {
    for (let index = events.indexOf(event) - 1; index >= 0; index -= 1) {
      const candidate = events[index]!;
      if (candidate.runId !== event.runId) continue;
      if (isRunTerminalEvent(candidate)) break;
      if (candidate.data.turn !== event.data.turn) continue;
      if (candidate.kind === "model.responded") break;
      if (candidate.kind === "model.requested") {
        if (!openCalls.includes(candidate)) openCalls.push(candidate);
        break;
      }
    }
  } else {
    const index = openCalls.findIndex((started) => started.kind === "model.requested"
      ? closesModelCall(started, event)
      : closesToolCall(started, event));
    if (index >= 0) openCalls.splice(index, 1);
  }
}
