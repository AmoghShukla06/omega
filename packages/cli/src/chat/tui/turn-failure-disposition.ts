/**
 * What a failed TUI turn does with the answer text it already streamed.
 *
 * Two different failures end a turn with a partial reply on screen, and they must not be treated
 * alike:
 *
 *  - The provider or transport failed mid-reply. The operator watched that text arrive, so it
 *    settles above the error card AND joins model history (with a cut-off marker) and the persisted
 *    transcript — the same contract Esc/Ctrl-C keeps (live-controller interrupt, findings 21/30).
 *    UI and model context must agree: a visible half-reply the model cannot see makes "your next
 *    message steers from here" false.
 *  - The HOST refused the draft (a final gate found it unfit: no executor evidence for an exact
 *    answer, computed labels not preserved, no accepted final answer). That draft must never settle
 *    as an answer, so the live text is discarded. Text already settled on screen before a tool call
 *    joins history marked withheld, so the model knows it was shown but not accepted.
 *
 * Either way, a turn that leaves no reply adds a no-reply marker (turnFailureHistoryRows).
 */
import { modelStreamStalledEnvelopeOf } from "@omega/core";
import { isStreamStallError, CLASSIFIED_TURN_FAILURE_HEADLINES, type TurnErrorContext } from "../auth-error-hint.js";
import { APPROVAL_CHOSE_DENY_MARK } from "../approval-decline-copy.js";
import { ORCHESTRATION_OUTCOME_TOOL_NAME } from "../orchestration-script-outcome.js";
import { formatTuiTurnError } from "./turn-error-copy.js";
import { safeTuiDetailText } from "./error-safety.js";
import {
  TURN_FAILED_CUT_OFF_MARKER,
  TURN_FAILED_NO_REPLY_MARKER,
  TURN_TOOL_LOOP_NO_REPLY_MARKER,
  TURN_TOOL_LOOP_SHOWN_MARKER,
  TURN_WITHHELD_DRAFT_MARKER,
  TURN_WITHHELD_NO_REPLY_MARKER,
} from "../turn-history-markers.js";
import type { Message } from "@omega/core";

export const HOST_REJECTED_ANSWER_HEADLINE =
  "Message failed: omega did not accept the draft answer, so it was withheld.";

/** OME-74 — the headline of the same withheld exact answer when the operator chose deny on this turn's script card. */
export const SCRIPT_DECLINED_ANSWER_HEADLINE =
  "Message stopped: you declined the script, so it did not run and no computed answer was given.";

/** A turn the tool-loop guard flagged or stopped, or the per-turn tool-call limit stopped, and the model then gave no text. */
export const TOOL_LOOP_NO_ANSWER_HEADLINE =
  "Message stopped: the model kept calling tools and gave no answer.";

const EXACT_ANSWER_WITHHELD_REASON = "An exact deterministic answer cannot settle without successful local-executor evidence.";

const TUI_TURN_CODE = "TUI-TURN-001";

/** Marker the model sees after a partial reply the failed turn left on screen. */
export { TURN_FAILED_CUT_OFF_MARKER } from "../turn-history-markers.js";

/** The host refused to settle this turn's draft answer. The message is the refusal reason. */
export class HostRejectedAnswerError extends Error {
  /** True when the operator chose deny on this turn's orchestration-script card; only the card's wording reads it. */
  readonly scriptDeclined: boolean;
  /** True when no draft existed: Omega stopped a tool loop and the model returned no text. */
  readonly toolLoopStopped: boolean;
  constructor(message: string, scriptDeclined = false, toolLoopStopped = false) {
    super(message);
    this.name = "HostRejectedAnswerError";
    this.scriptDeclined = scriptDeclined;
    this.toolLoopStopped = toolLoopStopped;
  }
}

/** The empty-answer failure of a turn whose tool loop Omega stopped (repetition guard or tool-call limit). */
export function toolLoopNoAnswerError(): HostRejectedAnswerError {
  return new HostRejectedAnswerError("Omega stopped the turn's tool calls and the model returned no answer.", false, true);
}

/** Turns (keyed by the turn's evidence ledger) in which the operator chose deny on an orchestration-script card. */
const scriptDeclinedTurns = new WeakSet<object>();

/** OME-74 — marks `turn` when `result` is the approval gate's record of an operator deny of a script card. */
export function noteScriptDeclined(turn: object, result: { readonly name: string; readonly error?: unknown }): void {
  if (result.name !== ORCHESTRATION_OUTCOME_TOOL_NAME || typeof result.error !== "string") return;
  if (/^Declined:\s/u.test(result.error) && result.error.includes(APPROVAL_CHOSE_DENY_MARK)) scriptDeclinedTurns.add(turn);
}

/**
 * The refusal of an exact answer with no local-executor evidence. The answer is withheld either way (the evidence rule
 * does not read the deny); a turn whose script card was declined only gets wording that says so.
 */
export function exactAnswerWithheldError(turn: object): HostRejectedAnswerError {
  return new HostRejectedAnswerError(EXACT_ANSWER_WITHHELD_REASON, scriptDeclinedTurns.has(turn));
}

export interface TurnFailureDisposition {
  /** What the error card does to the live stream (see TuiMessage.liveStream). */
  readonly liveStream: "fold" | "discard";
  /** Text to append to model history as the assistant's cut-off reply; empty = append nothing. */
  readonly salvagedReply: string;
}

/**
 * Decide the disposition. `streamedText` is the whole turn's streamed answer text (turnAcc);
 * `answerCommitted` is true once this turn already pushed its accepted answer to history (a later
 * failure must not append it twice); `streamHidden` is true while a candidate-resolution boundary
 * withheld the stream from the UI (that text was never shown, so it must not be recovered).
 */
export function turnFailureDisposition(input: {
  readonly error: unknown;
  readonly streamedText: string;
  readonly answerCommitted: boolean;
  readonly streamHidden: boolean;
}): TurnFailureDisposition {
  if (input.error instanceof HostRejectedAnswerError || input.streamHidden) {
    return { liveStream: "discard", salvagedReply: "" };
  }
  // The reducer folds only a non-blank live buffer; mirror its rule so a whitespace-only stream
  // never becomes a history row with no bubble on screen.
  if (input.answerCommitted || input.streamedText.trim().length === 0) {
    return { liveStream: "fold", salvagedReply: "" };
  }
  return { liveStream: "fold", salvagedReply: input.streamedText };
}

/**
 * The rows a failed turn adds to model history, so it says what the screen shows:
 * a salvaged partial with its cut-off marker; for a refused draft, only the text already settled on
 * screen before a tool call (`shownBeforeTool`), marked withheld (or, for a stopped tool loop, marked
 * stopped); otherwise a no-reply marker. An
 * answer already committed adds nothing.
 */
export function turnFailureHistoryRows(input: {
  readonly error: unknown;
  readonly disposition: TurnFailureDisposition;
  readonly answerCommitted: boolean;
  readonly shownBeforeTool: string;
}): Message[] {
  if (input.disposition.salvagedReply.length > 0) {
    return [
      { role: "assistant", content: input.disposition.salvagedReply },
      { role: "system", content: TURN_FAILED_CUT_OFF_MARKER },
    ];
  }
  if (input.answerCommitted) return [];
  if (!(input.error instanceof HostRejectedAnswerError)) {
    return [{ role: "system", content: TURN_FAILED_NO_REPLY_MARKER }];
  }
  // A stopped tool loop had no draft to withhold, so its rows say the loop was stopped, as its card does.
  const stopped = input.error.toolLoopStopped;
  return input.shownBeforeTool.trim().length > 0
    ? [
        { role: "assistant", content: input.shownBeforeTool },
        { role: "system", content: stopped ? TURN_TOOL_LOOP_SHOWN_MARKER : TURN_WITHHELD_DRAFT_MARKER },
      ]
    : [{ role: "system", content: stopped ? TURN_TOOL_LOOP_NO_REPLY_MARKER : TURN_WITHHELD_NO_REPLY_MARKER }];
}

/**
 * The error card for a failed turn. A host refusal says the draft was withheld and why, in the
 * card itself: the gate receipts that explain it are /verbose-only, so the card is the one place a
 * compact transcript learns the reason.
 */
export function formatTuiTurnFailure(error: unknown, timing?: { elapsedMs: number; retries: number }, context: TurnErrorContext = {}): string {
  if (error instanceof HostRejectedAnswerError && error.scriptDeclined) {
    return [
      SCRIPT_DECLINED_ANSWER_HEADLINE,
      "Why: an exact answer comes only from a script that ran, and you chose deny on the script card.",
      "To run it: ask again in the chat; the script card opens again, and tab then ⏎ runs it once.",
      `[${TUI_TURN_CODE}]`
    ].join("\n");
  }
  if (error instanceof HostRejectedAnswerError && error.toolLoopStopped) {
    return [
      TOOL_LOOP_NO_ANSWER_HEADLINE,
      "Why: it kept calling tools until Omega's limit stopped it, then returned no text.",
      "Fix: ask again more narrowly, or switch models with /model; /verbose shows the guard as it runs.",
      `[${TUI_TURN_CODE}]`
    ].join("\n");
  }
  if (error instanceof HostRejectedAnswerError) {
    return [
      HOST_REJECTED_ANSWER_HEADLINE,
      `Why: ${safeTuiDetailText(error.message)}`,
      "Fix: resend to try again; /verbose shows the final checks as they run.",
      `[${TUI_TURN_CODE}]`
    ].join("\n");
  }
  if (timing && (modelStreamStalledEnvelopeOf(error) || isStreamStallError(error instanceof Error ? error.message : typeof error === "string" ? error : ""))) {
    return [
      CLASSIFIED_TURN_FAILURE_HEADLINES.stalled,
      `Elapsed: ${(Math.max(0, timing.elapsedMs) / 1000).toFixed(1)}s · stream retries: ${timing.retries}`,
      "Use /retry to try again.",
      `[${TUI_TURN_CODE}]`
    ].join("\n");
  }
  return formatTuiTurnError(error, context);
}
