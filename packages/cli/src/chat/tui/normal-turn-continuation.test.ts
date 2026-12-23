import { describe, expect, it } from "vitest";
import {
  NORMAL_TURN_CONTINUATION_ENV,
  NORMAL_TURN_GOAL_MET_MARKER,
  NORMAL_TURN_GOAL_OPEN_MARKER,
  assessNormalTurnContinuation,
  formatNormalTurnContinuationStop,
  normalTurnContinuationEnabled,
  normalTurnContinuationGoalMet,
  normalTurnContinuationInstruction,
  settleNormalTurnContinuation,
  stripNormalTurnContinuationMarker,
} from "./normal-turn-continuation.js";

describe("normal-turn continuation", () => {
  it("does not continue a finished answer that uses everyday progress words", () => {
    for (const answer of [
      "Fixed it; no remaining failures, steps 1 and 2 are done.",
      "All remaining tests pass.",
      "Done. We still have the old fixture around, but nothing else changed.",
      "There is no remaining work and no unfinished step.",
      "Finished step 3 of 3: the release notes are written.",
    ]) {
      expect(assessNormalTurnContinuation("Fix the failing test.", answer)).toEqual({
        shouldContinue: false,
      });
    }
    expect(
      assessNormalTurnContinuation(
        "Fix the failing test.",
        "Step 2 of 3 is done; the last step is next.",
      ),
    ).toMatchObject({ shouldContinue: true, reason: "unfinished-steps" });
  });

  it("reports cap reached when the pass ends with the open marker, and a failed pass as failed", () => {
    const open = `I updated the parser.\n${NORMAL_TURN_GOAL_OPEN_MARKER}`;
    expect(normalTurnContinuationGoalMet(open)).toBe(false);
    expect(settleNormalTurnContinuation({ answer: open, pass: 1, cap: 1, failed: false })).toEqual({
      answer: "I updated the parser.",
      receipt: "stopped: cap reached, /continue to go on (1/1).",
    });
    expect(
      settleNormalTurnContinuation({
        answer: "The parser is fixed.",
        pass: 1,
        cap: 1,
        failed: true,
      }).receipt,
    ).toContain("continuation pass failed");
  });

  it("recognizes an answer that explicitly stops before a requested step", () => {
    expect(
      assessNormalTurnContinuation(
        "Implement the migration and run the tests.",
        "The migration is applied, but step 2 remains unfinished: the tests still need to run.",
      ),
    ).toMatchObject({ shouldContinue: true, reason: "unfinished-steps" });
  });

  it("recognizes an open todo without treating a completed answer as unfinished", () => {
    expect(
      assessNormalTurnContinuation("Fix the parser bug.", "TODO:\n- [ ] add the regression test"),
    ).toMatchObject({ shouldContinue: true, reason: "open-todo" });
    expect(
      assessNormalTurnContinuation(
        "Fix the parser bug.",
        "The parser bug is fixed and the regression test passes.",
      ),
    ).toEqual({ shouldContinue: false });
  });

  it("does not turn a request for an explanation or plan into hidden work", () => {
    expect(
      assessNormalTurnContinuation(
        "Explain how the migration works.",
        "Next steps:\n1. Read the migration\n2. Compare the schema",
      ),
    ).toEqual({ shouldContinue: false });
    expect(
      assessNormalTurnContinuation(
        "Plan the migration.",
        "Plan:\n1. Read the schema\n2. Write the migration",
      ),
    ).toEqual({ shouldContinue: false });
  });

  it("lets the operator disable the default behavior through config or environment", () => {
    expect(normalTurnContinuationEnabled({ autoContinue: false }, {})).toBe(false);
    expect(
      normalTurnContinuationEnabled(
        { autoContinue: true },
        { [NORMAL_TURN_CONTINUATION_ENV]: "0" },
      ),
    ).toBe(false);
    expect(
      normalTurnContinuationEnabled(
        { autoContinue: false },
        { [NORMAL_TURN_CONTINUATION_ENV]: "1" },
      ),
    ).toBe(true);
    expect(normalTurnContinuationEnabled(undefined, {})).toBe(true);
  });

  it("gives the continuation a bounded instruction and removes its terminal marker", () => {
    const instruction = normalTurnContinuationInstruction({
      task: "Implement the migration.",
      candidate: "The migration is applied, but the test remains unfinished.",
      assessment: {
        shouldContinue: true,
        reason: "unfinished-steps",
        hint: "Run the remaining test.",
      },
      pass: 1,
      cap: 1,
    });
    expect(instruction).toContain("bounded continuation pass 1 of 1");
    expect(instruction).toContain(NORMAL_TURN_GOAL_MET_MARKER);
    expect(stripNormalTurnContinuationMarker(`All done.\n${NORMAL_TURN_GOAL_MET_MARKER}`)).toBe(
      "All done.",
    );
    expect(normalTurnContinuationGoalMet(`All done.\n${NORMAL_TURN_GOAL_MET_MARKER}`)).toBe(true);
    expect(formatNormalTurnContinuationStop({ pass: 1, cap: 1, goalMet: false })).toContain(
      "cap reached",
    );
  });
});
