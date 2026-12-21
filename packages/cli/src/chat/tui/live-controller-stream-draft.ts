/**
 * Live-region bookkeeping for the runtime's provisional stream contract.
 *
 * The live TUI opts into `streamReadOnlyVerificationTurns` (core runtime.ts): a verifier turn whose executed tools
 * are all non-mutating streams its draft live with `provisional: true` instead of being held until the verdict.
 * Mutating evidence and output-stage checks keep the runtime hold unchanged; a held turn publishes only its
 * accepted projection, which is not provisional. The contract obliges the host to honor `model.stream.retracted`:
 * a draft the runtime withdraws (a refuted candidate, a repair or context retry, a tool-bearing preamble, a replaced
 * canonical response) must leave the live region and the controller's live/recovery trace.
 *
 * This tracker remembers where the current provisional draft began in the turn accumulator, so the controller can
 * cut exactly that draft. Two boundaries are deliberately NOT withdrawn here:
 *   - text the controller already settled into its own assistant block (UXC-8 narration before a tool card);
 *   - a draft withdrawn because the run FAILED: the turn-failure path owns that partial and settles it with an
 *     explicit cut-off marker (adversarial findings 21/30), so it is never presented as an answer.
 * An interrupt emits no retraction at all (the runtime keeps the painted partial), so Esc salvage is unaffected.
 *
 * A HELD stream (mutating evidence, such as a web_fetch cache write, a background lane or a refused forge call, or an
 * output-stage check) is different: the runtime publishes it only when the verifier VERIFIED the answer. When the
 * verifier abstained (a conversational or no-claimed-effect turn) the runtime discards the held draft with
 * `model.stream.retracted` (reason `verification_not_passed`) and delivers the accepted answer in the run's output
 * only, so nothing of the answer ever reached the live region. {@link ProvisionalStreamDraft.withheldAnswer} names
 * that case so the controller can present the accepted text once the run returned, as the stream would have.
 */

/** The runtime's retraction reason for a run that failed (core runtime.ts, read-only verification draft `fail`). */
export const RUN_FAILED_RETRACTION_REASON = "run_failed";

/** The runtime's retraction reason for a draft discarded because the verifier did not pass it (core runtime.ts). */
export const VERIFICATION_NOT_PASSED_RETRACTION_REASON = "verification_not_passed";

/**
 * The runtime's retraction reason when it sends a model call again after its stream was cut mid-answer (core
 * runtime.ts `emitRuntimeStreamCutRetracted`, under the run's `modelRetry.resendStreamCutAfterOutput`). The cut
 * attempt's text is replaced by the resend's, so the host withdraws it instead of showing both.
 */
export const STREAM_CUT_AFTER_OUTPUT_REASON = "stream_cut_after_output";

/** A retraction reason is runtime metadata; keep only a short identifier-shaped token, never free text. */
export function streamRetractionReason(metadata: unknown): string | undefined {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return undefined;
  if (!Object.hasOwn(metadata, "reason")) return undefined;
  const reason = (metadata as { readonly reason?: unknown }).reason;
  return typeof reason === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(reason) ? reason : undefined;
}

/** Plain copy for the runtime's retraction reasons a user can act on; every other reason gets the generic line. */
const WITHDRAWAL_NOTICES: Readonly<Record<string, string>> = {
  output_truncation: "Reply hit the output limit and was withdrawn. Asking the model to finish more briefly.",
  output_limit: "Reply hit the output limit and was withdrawn.",
};

/** The line shown when a provisional draft is withdrawn. Never the raw reason code. */
export function streamWithdrawalNotice(reason: string | undefined): string {
  return (reason !== undefined && Object.hasOwn(WITHDRAWAL_NOTICES, reason) ? WITHDRAWAL_NOTICES[reason] : undefined)
    ?? "Draft reply withdrawn.";
}

export interface ProvisionalStreamWithdrawal {
  /** Keep `turnAcc.slice(0, keepLength)`; everything after it belonged to the withdrawn draft. */
  readonly keepLength: number;
  /** Whether any of the withdrawn draft reached the live region (a hidden high-risk draft never did). */
  readonly painted: boolean;
}

export interface ProvisionalStreamDraft {
  /**
   * Record one non-empty text delta BEFORE it is appended to the turn accumulator. A non-provisional delta is an
   * accepted publication (a held turn's release, an ungated stream): it ends any provisional draft.
   */
  noteDelta(accumulatedLength: number, provisional: boolean, painted: boolean): void;
  /** A run or turn boundary: nothing painted before it can be withdrawn by a later retraction. */
  reset(): void;
  /**
   * The runtime retracted its latest draft. Returns the cut, or `undefined` when nothing of a provisional draft is
   * left to withdraw (the draft was held and never published, the run failed, or it was already settled).
   */
  withdraw(reason: string | undefined, accumulatedLength: number, settledLength: number): ProvisionalStreamWithdrawal | undefined;
  /**
   * Record a retraction AFTER {@link withdraw} cut the accumulator to `accumulatedLength`. Only the verifier's
   * `verification_not_passed` discard matters here: it is the one the runtime follows with a delivered answer when
   * the verifier abstained. Any other reason (a failed run, a retry, a tool-bearing preamble) is ignored.
   */
  noteRetraction(reason: string | undefined, accumulatedLength: number): void;
  /**
   * For a run that RETURNED an accepted answer: that text when the runtime's last `verification_not_passed` discard
   * left no later delta behind it (`accumulatedLength` has not grown past the cut), so the answer never reached the
   * live region; otherwise `undefined` (it streamed, or nothing was discarded, or the answer is blank). Call before
   * {@link reset}.
   */
  withheldAnswer(accumulatedLength: number, acceptedText: string): string | undefined;
}

export function createProvisionalStreamDraft(): ProvisionalStreamDraft {
  let start: number | undefined;
  let painted = false;
  let discardedAt: number | undefined;
  return {
    noteDelta(accumulatedLength, provisional, deltaPainted) {
      if (!provisional) {
        start = undefined;
        painted = false;
        return;
      }
      if (start === undefined) {
        start = Math.max(0, accumulatedLength);
        painted = false;
      }
      if (deltaPainted) painted = true;
    },
    reset() {
      start = undefined;
      painted = false;
      discardedAt = undefined;
    },
    withdraw(reason, accumulatedLength, settledLength) {
      const draftStart = start;
      const draftPainted = painted;
      start = undefined;
      painted = false;
      if (draftStart === undefined || reason === RUN_FAILED_RETRACTION_REASON) return undefined;
      const keepLength = Math.min(accumulatedLength, Math.max(draftStart, settledLength, 0));
      return { keepLength, painted: draftPainted };
    },
    noteRetraction(reason, accumulatedLength) {
      if (reason !== VERIFICATION_NOT_PASSED_RETRACTION_REASON) return;
      discardedAt = Math.max(0, accumulatedLength);
    },
    withheldAnswer(accumulatedLength, acceptedText) {
      if (discardedAt === undefined || accumulatedLength > discardedAt) return undefined;
      return acceptedText.trim().length > 0 ? acceptedText : undefined;
    },
  };
}

/**
 * The live answer text of the current model call, provisional or not, which the runtime may replace once when it
 * resends that call after a mid-answer stream cut ({@link STREAM_CUT_AFTER_OUTPUT_REASON}). The draft is anchored to
 * one model call: text of an earlier call of the run (narration before a tool card) is never part of it.
 */
export interface ReplaceableStreamDraft {
  /** Record one non-empty text delta of model call `call` BEFORE it is appended to the turn accumulator. */
  noteDelta(call: number | undefined, accumulatedLength: number, painted: boolean): void;
  /** A run boundary: nothing painted before it can be replaced. */
  reset(): void;
  /**
   * The runtime retracted the cut attempt of the current call. Returns the cut, or `undefined` for any other
   * reason or when the attempt streamed no text.
   */
  withdraw(reason: string | undefined, accumulatedLength: number, settledLength: number): ProvisionalStreamWithdrawal | undefined;
}

export function createReplaceableStreamDraft(): ReplaceableStreamDraft {
  let start: number | undefined;
  let startCall: number | undefined;
  let painted = false;
  return {
    noteDelta(call, accumulatedLength, deltaPainted) {
      if (start === undefined || call !== startCall) {
        start = Math.max(0, accumulatedLength);
        startCall = call;
        painted = false;
      }
      if (deltaPainted) painted = true;
    },
    reset() {
      start = undefined;
      startCall = undefined;
      painted = false;
    },
    withdraw(reason, accumulatedLength, settledLength) {
      if (reason !== STREAM_CUT_AFTER_OUTPUT_REASON || start === undefined) return undefined;
      const keepLength = Math.min(accumulatedLength, Math.max(start, settledLength, 0));
      const withdrawal = { keepLength, painted };
      start = undefined;
      painted = false;
      return withdrawal;
    },
  };
}
