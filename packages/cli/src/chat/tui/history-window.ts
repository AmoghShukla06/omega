import type { Message } from "@omega/core";
import { COMPACT_SUMMARY_HEADER } from "../auto-compaction.js";
import { withCaveatsForModel } from "../answer-caveat.js";
import { opensTranscriptTurn } from "../transcript-turns.js";

/** Keep enough recent turns for conversational continuity without retaining an unbounded prompt. */
export const MAX_LIVE_HISTORY_MESSAGES = 64;

/**
 * Return the number of oldest history entries that can be discarded from a model-context view while
 * keeping a turn boundary. The shared history is never trimmed: it is also the durable transcript and
 * the source for /history, /export, /fork, and resume.
 */
export function liveHistoryTrimStart(
  history: readonly Message[],
  maxMessages = MAX_LIVE_HISTORY_MESSAGES,
): number {
  const limit = Math.max(2, Math.floor(maxMessages));
  if (history.length <= limit) return 0;
  const candidate = history.length - limit;
  const boundary = history.findIndex(
    (message, index) => index >= candidate && opensTranscriptTurn(message),
  );
  if (boundary >= 0) return boundary;
  // A long assistant reply can extend past the candidate with no later user row. Walk back to its
  // opening turn instead of cutting that exchange in half; synthetic steer rows are not boundaries.
  for (let index = candidate; index >= 0; index -= 1) {
    if (opensTranscriptTurn(history[index]!)) return index;
  }
  // Histories made only of system/tool rows have no conversational boundary; keep the requested tail.
  return candidate;
}

/**
 * Build the bounded history sent to the model without mutating the transcript shared by persistence
 * and slash commands. A compacted summary is retained even when it falls before the recent window;
 * otherwise a long session could silently lose the context that auto-compaction intentionally saved.
 */
export function liveHistoryContext(
  history: readonly Message[],
  maxMessages = MAX_LIVE_HISTORY_MESSAGES,
): Message[] {
  const start = liveHistoryTrimStart(history, maxMessages);
  if (start === 0) return withCaveatsForModel(history);
  const summary = [...history.slice(0, start)]
    .reverse()
    .find(
      (message) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.trimStart().startsWith(COMPACT_SUMMARY_HEADER),
    );
  return withCaveatsForModel([...(summary === undefined ? [] : [summary]), ...history.slice(start)]);
}
