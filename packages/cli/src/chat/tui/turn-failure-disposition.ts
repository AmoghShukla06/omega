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
 *    as an answer, so the live text is discarded and history is left alone.
 */
import { modelStreamStalledEnvelopeOf } from "@omega/core";
import { isStreamStallError, CLASSIFIED_TURN_FAILURE_HEADLINES } from "../auth-error-hint.js";
import { APPROVAL_CHOSE_DENY_MARK } from "../approval-decline-copy.js";
import { ORCHESTRATION_OUTCOME_TOOL_NAME } from "../orchestration-script-outcome.js";
import { formatTuiTurnError } from "./turn-error-copy.js";
import { isTurnRetryWindowExpiredError } from "./turn-retry.js";
import { safeTuiDetailText } from "./error-safety.js";

export const HOST_REJECTED_ANSWER_HEADLINE =
  "Message failed: omega did not accept the draft answer, so it was withheld.";

/** the headline of the same withheld exact answer when the operator chose deny on this turn's script card. */
export const SCRIPT_DECLINED_ANSWER_HEADLINE =
  "Message stopped: you declined the script, so it did not run and no computed answer was given.";

const EXACT_ANSWER_WITHHELD_REASON = "An exact deterministic answer cannot settle without successful local-executor evidence.";

const TUI_TURN_CODE = "TUI-TURN-001";

/** Marker the model sees after a partial reply the failed turn left on screen. */
export const TURN_FAILED_CUT_OFF_MARKER =
  "[the assistant reply above was cut off — the turn failed before it finished]";

/** The host refused to settle this turn's draft answer. The message is the refusal reason. */
export class HostRejectedAnswerError extends Error {
  /** True when the operator chose deny on this turn's orchestration-script card; only the card's wording reads it. */
  readonly scriptDeclined: boolean;
  constructor(message: string, scriptDeclined = false) {
    super(message);
    this.name = "HostRejectedAnswerError";
    this.scriptDeclined = scriptDeclined;
  }
}

/** Turns (keyed by the turn's evidence ledger) in which the operator chose deny on an orchestration-script card. */
const scriptDeclinedTurns = new WeakSet<object>();

/** marks `turn` when `result` is the approval gate's record of an operator deny of a script card. */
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
 * The error card for a failed turn. A host refusal says the draft was withheld and why, in the
 * card itself: the gate receipts that explain it are /verbose-only, so the card is the one place a
 * compact transcript learns the reason.
 */
export function formatTuiTurnFailure(error: unknown, timing?: { elapsedMs: number; retries: number }): string {
  if (error instanceof HostRejectedAnswerError && error.scriptDeclined) {
    return [
      SCRIPT_DECLINED_ANSWER_HEADLINE,
      "Why: an exact answer comes only from a script that ran, and you chose deny on the script card.",
      "To run it: ask again in the chat; the script card opens again, and tab then ⏎ runs it once.",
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
  if (isTurnRetryWindowExpiredError(error)) {
    return [
      "Message failed: the provider stayed unavailable.",
      `Waited ${(error.elapsedMs / 1000).toFixed(1)}s in the bounded retry window before giving up.`,
      "Use /retry to try again, or switch models with /model.",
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
  return formatTuiTurnError(error);
}
