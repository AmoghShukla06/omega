/**
 * The provisional stream tracker (live-controller-stream-draft.ts): what the live TUI cuts when the runtime retracts a
 * provisional draft, and when it presents an accepted answer the runtime's held stream never delivered.
 */
import { describe, expect, it } from "vitest";
import {
  RUN_FAILED_RETRACTION_REASON,
  STREAM_CUT_AFTER_OUTPUT_REASON,
  VERIFICATION_NOT_PASSED_RETRACTION_REASON,
  createProvisionalStreamDraft,
  createReplaceableStreamDraft,
  streamRetractionReason,
  streamWithdrawalNotice,
} from "./live-controller-stream-draft.js";

describe("streamWithdrawalNotice", () => {
  it("names an output-limit withdrawal in plain words", () => {
    expect(streamWithdrawalNotice("output_truncation")).toBe(
      "Reply hit the output limit and was withdrawn. Asking the model to finish more briefly."
    );
    expect(streamWithdrawalNotice("output_limit")).toBe("Reply hit the output limit and was withdrawn.");
  });

  it("never shows a raw reason code", () => {
    for (const reason of ["verification_not_passed", "completion_contract_unmet", "toString", undefined]) {
      expect(streamWithdrawalNotice(reason)).toBe("Draft reply withdrawn.");
    }
  });
});

describe("streamRetractionReason", () => {
  it("keeps only an identifier-shaped own string token", () => {
    expect(streamRetractionReason({ reason: "verification_not_passed", turn: 2 })).toBe("verification_not_passed");
    expect(streamRetractionReason({ reason: "Free text with spaces" })).toBeUndefined();
    expect(streamRetractionReason({ reason: 7 })).toBeUndefined();
    expect(streamRetractionReason({})).toBeUndefined();
    expect(streamRetractionReason(["reason"])).toBeUndefined();
    expect(streamRetractionReason(null)).toBeUndefined();
    expect(streamRetractionReason(Object.create({ reason: "inherited_reason" }))).toBeUndefined();
  });
});

describe("provisional draft withdrawal", () => {
  it("cuts from where the provisional draft began, and reports whether any of it was painted", () => {
    const draft = createProvisionalStreamDraft();
    draft.noteDelta(10, true, true);
    draft.noteDelta(14, true, true);
    expect(draft.withdraw("canonical_response_changed", 20, 0)).toEqual({ keepLength: 10, painted: true });
    // The draft is gone: a second retraction has nothing left to cut.
    expect(draft.withdraw("canonical_response_changed", 20, 0)).toBeUndefined();
  });

  it("never cuts text the controller already settled as its own block", () => {
    const draft = createProvisionalStreamDraft();
    draft.noteDelta(4, true, true);
    expect(draft.withdraw("verification_not_passed", 30, 12)).toEqual({ keepLength: 12, painted: true });
  });

  it("leaves a failed run's partial to the turn-failure path", () => {
    const draft = createProvisionalStreamDraft();
    draft.noteDelta(0, true, true);
    expect(draft.withdraw(RUN_FAILED_RETRACTION_REASON, 9, 0)).toBeUndefined();
  });

  it("treats a non-provisional delta as an accepted publication that nothing can withdraw", () => {
    const draft = createProvisionalStreamDraft();
    draft.noteDelta(0, true, true);
    draft.noteDelta(5, false, true);
    expect(draft.withdraw("verification_not_passed", 9, 0)).toBeUndefined();
  });
});

describe("replaceable draft after a mid-answer stream cut", () => {
  it("withdraws the cut attempt's painted text once, then anchors the resend afresh", () => {
    const draft = createReplaceableStreamDraft();
    draft.noteDelta(1, 0, true);
    draft.noteDelta(1, 5, true);
    expect(draft.withdraw(STREAM_CUT_AFTER_OUTPUT_REASON, 10, 0)).toEqual({ keepLength: 0, painted: true });
    // Nothing of the cut attempt is left to withdraw.
    expect(draft.withdraw(STREAM_CUT_AFTER_OUTPUT_REASON, 10, 0)).toBeUndefined();
    draft.noteDelta(1, 0, true);
    expect(draft.withdraw(STREAM_CUT_AFTER_OUTPUT_REASON, 7, 0)).toEqual({ keepLength: 0, painted: true });
  });

  it("withdraws only the current model call, never an earlier call's narration or settled text", () => {
    const draft = createReplaceableStreamDraft();
    draft.noteDelta(1, 0, true);
    draft.noteDelta(2, 12, false);
    expect(draft.withdraw(STREAM_CUT_AFTER_OUTPUT_REASON, 20, 0)).toEqual({ keepLength: 12, painted: false });
    draft.noteDelta(3, 20, true);
    expect(draft.withdraw(STREAM_CUT_AFTER_OUTPUT_REASON, 30, 24)).toEqual({ keepLength: 24, painted: true });
  });

  it("ignores every other retraction reason", () => {
    const draft = createReplaceableStreamDraft();
    draft.noteDelta(1, 0, true);
    expect(draft.withdraw(RUN_FAILED_RETRACTION_REASON, 8, 0)).toBeUndefined();
    expect(draft.withdraw("canonical_response_changed", 8, 0)).toBeUndefined();
    expect(draft.withdraw(undefined, 8, 0)).toBeUndefined();
    draft.reset();
    expect(draft.withdraw(STREAM_CUT_AFTER_OUTPUT_REASON, 8, 0)).toBeUndefined();
  });
});

describe("withheld accepted answer", () => {
  it("is the accepted text when the verifier's discard left nothing of it on screen", () => {
    const draft = createProvisionalStreamDraft();
    draft.noteRetraction(VERIFICATION_NOT_PASSED_RETRACTION_REASON, 31);
    expect(draft.withheldAnswer(31, "FINAL ANSWER: verified from two sources")).toBe("FINAL ANSWER: verified from two sources");
  });

  it("is absent when no held stream was discarded (it streamed live or was released)", () => {
    const draft = createProvisionalStreamDraft();
    expect(draft.withheldAnswer(0, "streamed live")).toBeUndefined();
  });

  it("is absent once any later delta reached the accumulator", () => {
    const draft = createProvisionalStreamDraft();
    draft.noteRetraction(VERIFICATION_NOT_PASSED_RETRACTION_REASON, 12);
    expect(draft.withheldAnswer(40, "the repaired answer streamed after the discard")).toBeUndefined();
  });

  it("ignores every other retraction reason", () => {
    const draft = createProvisionalStreamDraft();
    for (const reason of [RUN_FAILED_RETRACTION_REASON, "model_retry", "turn_abandoned", "canonical_response_changed", undefined]) {
      draft.noteRetraction(reason, 0);
    }
    expect(draft.withheldAnswer(0, "an answer")).toBeUndefined();
  });

  it("is absent for a blank answer", () => {
    const draft = createProvisionalStreamDraft();
    draft.noteRetraction(VERIFICATION_NOT_PASSED_RETRACTION_REASON, 0);
    expect(draft.withheldAnswer(0, " \n\t")).toBeUndefined();
  });

  it("does not outlive the run: reset clears the discard", () => {
    const draft = createProvisionalStreamDraft();
    draft.noteRetraction(VERIFICATION_NOT_PASSED_RETRACTION_REASON, 0);
    draft.reset();
    expect(draft.withheldAnswer(0, "the next run's answer")).toBeUndefined();
  });
});
