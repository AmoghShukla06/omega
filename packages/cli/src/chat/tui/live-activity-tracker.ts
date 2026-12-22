/**
 * live-activity-tracker — the timestamps behind the live activity line, recorded where events
 * arrive (the App's controller handlers), not where they render. The line ticks on its own clock and
 * reads {@link LiveActivityTracker.snapshot}, so "no data for 34s" is measured from the last real
 * event even when nothing re-renders in between.
 *
 * It also decides how a busy period ended (done ✓, failed ✗ with the reason, interrupted ■) from what
 * the controller already says: the closing label, and the classified failure copy it posts
 * (`[TUI-TURN-001]`). No controller change is needed, so every controller (live, remote workspace,
 * managed, demo) gets the same treatment.
 *
 * Mutable by design and React-free: the App keeps one instance in a ref.
 */
import type { TuiToolState } from "./types.js";
import { reasoningStatusPhrase } from "./reasoning-status.js";
import {
  appendedChars,
  isStatusNotice,
  parseFailoverNotice,
  TURN_LIMIT_NOTICE,
  turnFailureReason,
  type FailoverNotice,
  type TurnSettle,
} from "./live-activity.js";

/** A period shorter than this with no tool and no output settles silently (a quick `/status`). */
export const SETTLE_REPORT_MIN_MS = 2_000;

export interface LiveActivitySnapshot {
  readonly busy: boolean;
  readonly busySince: number;
  readonly lastDataAt: number;
  readonly labelSince: number;
  readonly outputChars: number;
  readonly failover?: FailoverNotice & { readonly at: number };
  /** The newest reasoning summary seen this period (see `LiveActivityInput.reasoningLabel`). */
  readonly reasoningLabel?: string;
  /** The newest status label that names the work (one-off notices skipped; see `isStatusNotice`). */
  readonly phaseLabel: string;
  readonly statusNotice?: { readonly text: string; readonly at: number };
}

export interface LiveActivityTracker {
  /**
   * A status frame. A rising busy edge starts a period, a falling one ends it and returns how it
   * ended (undefined when there is nothing worth reporting). A changed label counts as activity.
   */
  status(
    patch: { readonly busy?: boolean; readonly statusLabel?: string },
    now: number,
  ): TurnSettle | undefined;
  /** Streamed answer text. */
  delta(text: string, now: number): void;
  /** The reasoning text so far (the controller re-sends the whole window each time). */
  thinking(text: string, now: number): void;
  /** A tool row changed state. */
  tool(tool: { readonly id: string; readonly state: TuiToolState }, now: number): void;
  /** A transcript message: a failure or a failover the controller announced. */
  message(role: string, text: string, now: number): void;
  /** Anything else that proves the turn is alive (an approval answered). */
  touch(now: number): void;
  /** When the oldest of these running tools started; undefined when none of them is known. */
  oldestToolSince(runningIds: Iterable<string>): number | undefined;
  snapshot(): LiveActivitySnapshot;
}

export function createLiveActivityTracker(now: number = Date.now()): LiveActivityTracker {
  let busy = false;
  let busySince = now;
  let lastDataAt = now;
  let label = "";
  let labelSince = now;
  let firstLabel = "";
  let outputChars = 0;
  let thinkingSeen = "";
  let failureReason: string | undefined;
  let hitTurnLimit = false;
  let failover: (FailoverNotice & { at: number }) | undefined;
  let reasoningLabel: string | undefined;
  let phaseLabel = "";
  let statusNotice: { text: string; at: number } | undefined;
  const toolStarts = new Map<string, number>();
  const toolIds = new Set<string>();

  const begin = (at: number, startLabel: string): void => {
    busy = true;
    busySince = at;
    lastDataAt = at;
    firstLabel = startLabel;
    outputChars = 0;
    thinkingSeen = "";
    failureReason = undefined;
    hitTurnLimit = false;
    failover = undefined;
    reasoningLabel = undefined;
    statusNotice = undefined;
    toolStarts.clear();
    toolIds.clear();
  };

  const end = (at: number, closingLabel: string): TurnSettle | undefined => {
    busy = false;
    const elapsedMs = Math.max(0, at - busySince);
    const tools = toolIds.size;
    toolStarts.clear();
    const closing = closingLabel.trim().toLowerCase();
    if (closing === "interrupted") return { outcome: "interrupted", elapsedMs, tools, outputChars };
    if (failureReason !== undefined || closing === "failed" || closing === "error") {
      return {
        outcome: "failed",
        elapsedMs,
        tools,
        outputChars,
        ...(failureReason !== undefined ? { reason: failureReason } : {}),
      };
    }
    if (hitTurnLimit)
      return { outcome: "interrupted", elapsedMs, tools, outputChars, reason: "turn limit" };
    // Booting the session is not a turn, and a blink-fast command has nothing to report.
    if (/^(?:starting|compacting\b)/iu.test(firstLabel.trim())) return undefined;
    if (tools === 0 && outputChars === 0 && elapsedMs < SETTLE_REPORT_MIN_MS) return undefined;
    return { outcome: "done", elapsedMs, tools, outputChars };
  };

  /**
   * Work after a failure notice means the turn went on (a failover re-ran it): the notice did not end
   * it, so it must not decide the outcome.
   */
  const progressed = (at: number): void => {
    lastDataAt = at;
    failureReason = undefined;
  };

  return {
    status(patch, at) {
      const nextLabel = patch.statusLabel;
      if (nextLabel !== undefined && isStatusNotice(nextLabel)) {
        if (statusNotice?.text !== nextLabel) statusNotice = { text: nextLabel, at };
      } else if (nextLabel !== undefined && nextLabel !== label) {
        label = nextLabel;
        phaseLabel = nextLabel;
        labelSince = at;
        lastDataAt = at;
      }
      if (patch.busy === true && !busy) {
        begin(at, label);
        labelSince = at;
        return undefined;
      }
      if (patch.busy === false && busy) {
        return end(at, label);
      }
      return undefined;
    },
    delta(text, at) {
      if (text.length === 0) return;
      outputChars += text.length;
      progressed(at);
    },
    thinking(text, at) {
      const added = appendedChars(thinkingSeen, text);
      thinkingSeen = text;
      const phrase = reasoningStatusPhrase(text);
      if (phrase.length > 0) reasoningLabel = phrase;
      if (added > 0) {
        outputChars += added;
        progressed(at);
      }
    },
    tool(tool, at) {
      progressed(at);
      toolIds.add(tool.id);
      if (tool.state === "running" || tool.state === "queued") {
        if (!toolStarts.has(tool.id) && tool.state === "running") toolStarts.set(tool.id, at);
      } else {
        toolStarts.delete(tool.id);
      }
    },
    message(role, text, at) {
      lastDataAt = at;
      if (role !== "system") return;
      if (busy && text === TURN_LIMIT_NOTICE) hitTurnLimit = true;
      const reason = turnFailureReason(text);
      if (reason !== undefined && busy) failureReason = reason;
      const switched = parseFailoverNotice(text);
      if (switched !== undefined) {
        failover = { ...switched, at };
        failureReason = undefined;
      }
    },
    touch(at) {
      lastDataAt = at;
    },
    oldestToolSince(runningIds) {
      let oldest: number | undefined;
      for (const id of runningIds) {
        const started = toolStarts.get(id);
        if (started !== undefined && (oldest === undefined || started < oldest)) oldest = started;
      }
      return oldest;
    },
    snapshot() {
      return {
        busy,
        busySince,
        lastDataAt,
        labelSince,
        outputChars,
        ...(failover !== undefined ? { failover } : {}),
        ...(reasoningLabel !== undefined ? { reasoningLabel } : {}),
        phaseLabel,
        ...(statusNotice !== undefined ? { statusNotice } : {}),
      };
    },
  };
}
