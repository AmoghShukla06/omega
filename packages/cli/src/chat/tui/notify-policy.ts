/**
 * W1-04 — turn-completion notification policy (task-loop G9 / long-tasks GAP2 v1).
 *
 * Pure decision: given what a turn actually did (elapsed time, tool calls) or a pending approval,
 * decide whether to ping the terminal and with exactly what copy. The policy never writes escape
 * sequences itself — the caller feeds the decision to `notifyTerminal` (notify.ts), whose builders
 * sanitize every payload. Preview/headline text is additionally flattened to one line here through
 * the SAME sanitizer rule (`replaceControlCharsWithSpaces`), so a multi-line reply reads as one
 * OSC-9 message instead of dying at the first newline.
 *
 * Defaults (DESIGN.md P1): a turn notifies when it ran ≥10s or used ≥1 tool; approvals always
 * notify and keep priority (bell + "● Omega — action required" title — same copy as the live
 * approval site). Completion/failure never ring the bell: the bell is reserved for blocked-on-you.
 * A title set from a decision goes stale the moment the user returns, so the caller resets the
 * title on the next input (`resetTerminalTitle`, notify.ts).
 *
 * W2-15 extends the same policy with three more event kinds — lane-settled (a background lane
 * finished/failed), schedule-fired (a scheduled task's prompt just ran), merge-pending (done lane
 * work parked in a worktree, waiting for /merge-task review) — and per-event toggles. Remote lanes
 * add lane-stalled for a quota or rate-limit stop. The toggles
 * are DATA passed in by the caller (persisted by notify-sinks.ts); an event whose toggle is off
 * decides to nothing. Every kind defaults ON; a lane the operator cancelled stays silent (a cancel
 * is operator-initiated — they are at the keyboard).
 */
import { APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText, replaceControlCharsWithSpaces, sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import { knownTurnFailureHeadline } from "../turn-failure-headlines.js";

/** Every notify-worthy event kind, in the order `/notifications` lists the toggles. */
export const NOTIFY_EVENT_KINDS = [
  "turn-complete",
  "turn-failed",
  "approval",
  "lane-settled",
  "lane-stalled",
  "schedule-fired",
  "merge-pending"
] as const;

export type NotifyEventKind = (typeof NOTIFY_EVENT_KINDS)[number];

/** Per-event on/off switches. Missing keys mean ON — the toggles only ever narrow delivery. */
export type NotifyEventToggles = Readonly<Partial<Record<NotifyEventKind, boolean>>>;

/** An event kind is enabled unless its toggle is explicitly false. Pure. */
export function notifyEventEnabled(kind: NotifyEventKind, toggles?: NotifyEventToggles): boolean {
  return toggles?.[kind] !== false;
}

/** A turn ran "long" (walk-away territory) at or past this elapsed time. */
export const LONG_TURN_NOTIFY_MS = 10_000;

/** Notification text is clipped to this many characters (first-80-chars rule from the design). */
export const NOTIFY_PREVIEW_CHARS = 80;

export type TuiNotifyEvent =
  | {
      readonly kind: "turn-complete";
      readonly elapsedMs: number;
      readonly toolCalls: number;
      /** This turn's settled reply text ("" when the turn produced none) — clipped to a preview. */
      readonly replyPreview: string;
    }
  | {
      readonly kind: "turn-failed";
      readonly elapsedMs: number;
      readonly toolCalls: number;
      /** Classified one-line cause (see `turnFailureHeadline`), never the raw provider dump. */
      readonly headline: string;
    }
  | {
      readonly kind: "approval";
      readonly command: string;
      /** Original request provenance survives clipped or sanitized command previews. */
      readonly hasHiddenControlCharacters?: boolean;
    }
  | {
      /** A background lane changed state (done/waiting/failed; a cancelled or parked lane never notifies). */
      readonly kind: "lane-settled";
      readonly laneId: string;
      readonly status: "done" | "waiting" | "failed" | "cancelled";
      /** The lane's task text — clipped to a preview. */
      readonly task: string;
    }
  | {
      /** A live background lane crossed the no-progress threshold. */
      readonly kind: "lane-stalled";
      readonly laneId: string;
      readonly stalledForMs: number;
      /** The lane's task text — clipped to a preview. */
      readonly task: string;
    }
  | {
      /** A remote lane stopped on provider quota or rate limit. */
      readonly kind: "lane-stalled";
      readonly laneId: string;
      readonly task: string;
    }
  | {
      /** W2-15 — a scheduled task fired (its prompt is running as a real turn). */
      readonly kind: "schedule-fired";
      readonly taskId: string;
      readonly prompt: string;
    }
  | {
      /** W2-15 — done lane work is parked in its worktree awaiting `/merge-task <id>` review. */
      readonly kind: "merge-pending";
      readonly taskId: string;
    };

/** What to emit — shaped to feed `notifyTerminal` (notify.ts) directly. */
export interface TuiNotifyDecision {
  readonly message: string;
  readonly title?: string;
  readonly bell: boolean;
}

/**
 * Decide whether an event warrants a terminal notification, and with what copy.
 * Returns undefined for a quick, tool-less turn (the user never left), a cancelled lane
 * (operator-initiated), or any event whose W2-15 toggle is off.
 */
export function decideTurnNotification(
  event: TuiNotifyEvent,
  toggles?: NotifyEventToggles
): TuiNotifyDecision | undefined {
  if (!notifyEventEnabled(event.kind, toggles)) {
    return undefined;
  }
  if (event.kind === "approval") {
    // Priority + bell, unchanged from the K7 approval notification (live-controller's confirm site).
    return {
      message: `${event.hasHiddenControlCharacters === true || hasHiddenApprovalText(event.command) ? `${APPROVAL_HIDDEN_TEXT_WARNING} · ` : ""}Omega needs approval: ${sanitizeExternalTerminalText(event.command)}`,
      title: "● Omega — action required",
      bell: true
    };
  }
  if (event.kind === "lane-settled") {
    if (event.status === "cancelled" || event.status === "waiting") {
      return undefined; // the operator cancelled it or it parked for a reply — no notification needed
    }
    const preview = oneLinePreview(event.task);
    return {
      message: `Omega — background ${oneLinePreview(event.laneId)} ${event.status}${preview.length > 0 ? `: ${preview}` : ""}`,
      bell: false
    };
  }
  if (event.kind === "lane-stalled") {
    const preview = oneLinePreview(event.task);
    return {
      message: `Omega — background ${oneLinePreview(event.laneId)} ${"stalledForMs" in event ? `stalled after ${formatNotifyElapsed(event.stalledForMs)}` : "quota-stalled"}${preview.length > 0 ? `: ${preview}` : ""}`,
      bell: false
    };
  }
  if (event.kind === "schedule-fired") {
    const preview = oneLinePreview(event.prompt);
    return {
      message: preview.length > 0 ? `Omega — schedule fired: ${preview}` : "Omega — schedule fired",
      bell: false
    };
  }
  if (event.kind === "merge-pending") {
    // Copy is true: merge-pending is only raised for done work in a worktree, and `/merge-task <id>`
    // is the real review command (background-lane-surface.ts).
    const id = oneLinePreview(event.taskId);
    return {
      message: `Omega — merge pending: ${id} finished in its worktree — review with /merge-task ${id}`,
      bell: false
    };
  }
  if (event.elapsedMs < LONG_TURN_NOTIFY_MS && event.toolCalls < 1) {
    return undefined;
  }
  if (event.kind === "turn-complete") {
    const preview = oneLinePreview(event.replyPreview);
    return {
      message: preview.length > 0 ? `Omega — finished: ${preview}` : "Omega — finished",
      title: "✶ Omega — done",
      bell: false
    };
  }
  const headline = oneLinePreview(event.headline);
  return {
    // No title on failure: the transcript owns the full classified error + fix; the OSC-9 line
    // just pulls you back. (Design P1 shows failure as message-only.)
    message: headline.length > 0 ? `Omega — turn failed: ${headline}` : "Omega — turn failed",
    bell: false
  };
}

/**
 * The one-line cause for a failure notification, derived from the transcript's decorated error.
 * Only an exact fixed classified headline supplies a cause. Unclassified failures use the existing
 * generic notification; raw details, the action and the TUI code never belong in the notification.
 */
export function turnFailureHeadline(decoratedError: string): string {
  const headline = knownTurnFailureHeadline(decoratedError.split("\n")[0] ?? "");
  return headline?.replace(/^Message failed:\s*/, "").trim() ?? "";
}

/** Flatten to one clean line (shared sanitizer rule) and clip to the first 80 chars (+ "…"). */
function formatNotifyElapsed(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1_000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3_600)}h ${String(Math.floor((seconds % 3_600) / 60)).padStart(2, "0")}m`;
}

function oneLinePreview(text: string): string {
  const flat = replaceControlCharsWithSpaces(text).replace(/ {2,}/g, " ").trim();
  if (flat.length <= NOTIFY_PREVIEW_CHARS) {
    return flat;
  }
  return `${flat.slice(0, NOTIFY_PREVIEW_CHARS).trimEnd()}…`;
}
