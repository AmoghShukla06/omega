import { describe, expect, it } from "vitest";
import {
  guardTaskTreeTurnFinalAnswer,
  looksLikeReasoningScratchpad,
  presentSocietyFinalAnswer,
  societyWorkingNotesFinalAnswer,
  stripTaskTreeStatusPreamble,
  unsettledTaskTreeFinalAnswer,
} from "./final-answer.js";

// The exact leak shape from the live audit (2026-08-05, case 2e, deepseek-v3.2): the elastic run engaged,
// one lane completed, and the turn's final assistant message was raw mid-deliberation reasoning.
const LEAKED_CASE_2E =
  "I can see from the workflow status that no settled workflow route receipt exists yet, but I know the " +
  "background task for colors is complete. Let me continue the task tree manually by starting the next " +
  "dependent node.\n\nActually, looking back at the original run_task_tree response: \"capabilities\" " +
  "node depends on \"step-1\", so it should be ready now that step-1 is complete.";

// The assembled answer from case 2f — a genuine final answer must NEVER trip the detector.
const ASSEMBLED_CASE_2F =
  "The blue eagle and red lion stand together as symbols of strength and vision.";

// The residual defect from the re-audit (2026-08-05, re-case 1, deepseek-v3.2): the answer came back
// CORRECT but prefixed by the main model's one-line status preamble — the model short-circuits the
// still-open task tree and speaks for it ("…background tasks are still running… I'll provide the
// result now") instead of the join synthesizing. The user must never see the narration.
const REAUDIT_PREAMBLE_COLON =
  "I see the background tasks are still running… I'll provide the result now: " +
  "A blue tiger and a red eagle stand together.";
const REAUDIT_PREAMBLE_PARAGRAPH =
  "I see the background tasks are still running. I'll provide the result now.\n\n" +
  "A blue tiger and a red eagle stand together.";
const REAUDIT_PREAMBLE_IMPERSONAL =
  "The background tasks are still running, but here are the results: " +
  "A blue tiger and a red eagle stand together.";
const REAUDIT_ANSWER = "A blue tiger and a red eagle stand together.";

describe("looksLikeReasoningScratchpad", () => {
  it("flags the leaked case-2e mid-deliberation text", () => {
    expect(looksLikeReasoningScratchpad(LEAKED_CASE_2E)).toBe(true);
  });

  it("flags two or more first-person deliberation markers even without process vocabulary", () => {
    expect(looksLikeReasoningScratchpad("Let me think about this. Actually, I should reconsider.")).toBe(true);
  });

  it("flags one deliberation marker plus task-tree/workflow process narration", () => {
    expect(looksLikeReasoningScratchpad("Let me check what the task tree reports next.")).toBe(true);
  });

  it("does NOT flag the assembled case-2f answer", () => {
    expect(looksLikeReasoningScratchpad(ASSEMBLED_CASE_2F)).toBe(false);
  });

  it("does NOT flag topical prose about task trees with no first-person deliberation", () => {
    // Process vocabulary alone is not a leak — an answer can legitimately BE about the task tree.
    expect(looksLikeReasoningScratchpad("The task tree has three nodes; dependencies order them.")).toBe(false);
  });

  it("does NOT flag plain answers or empty text", () => {
    expect(looksLikeReasoningScratchpad("Azure and crimson; eagle and lion.")).toBe(false);
    expect(looksLikeReasoningScratchpad("")).toBe(false);
  });
});

describe("guardTaskTreeTurnFinalAnswer", () => {
  const unsettled = { expected: true, engaged: true, driveComplete: false } as const;

  it("replaces a leaked scratchpad final message on an unsettled task-tree turn with an honest close", () => {
    const guarded = guardTaskTreeTurnFinalAnswer(LEAKED_CASE_2E, unsettled);
    expect(guarded).toBe(unsettledTaskTreeFinalAnswer());
    expect(guarded).not.toContain("Let me");
    expect(guarded).toContain("couldn't assemble a final answer");
  });

  it("replaces an EMPTY final message on an unsettled task-tree turn (never silent)", () => {
    expect(guardTaskTreeTurnFinalAnswer("", unsettled)).toBe(unsettledTaskTreeFinalAnswer());
  });

  it("passes a genuine answer through even when the tree never settled", () => {
    expect(guardTaskTreeTurnFinalAnswer(ASSEMBLED_CASE_2F, unsettled)).toBe(ASSEMBLED_CASE_2F);
  });

  it("passes everything through when the drive completed", () => {
    const settled = { expected: true, engaged: true, driveComplete: true } as const;
    expect(guardTaskTreeTurnFinalAnswer(LEAKED_CASE_2E, settled)).toBe(LEAKED_CASE_2E);
  });

  it("passes everything through when no task tree was expected or engaged (plain turns)", () => {
    const plain = { expected: false, engaged: false } as const;
    expect(guardTaskTreeTurnFinalAnswer(LEAKED_CASE_2E, plain)).toBe(LEAKED_CASE_2E);
  });

  it("strips a colon-joined status preamble and keeps the substantive answer (re-audit re-case 1)", () => {
    expect(guardTaskTreeTurnFinalAnswer(REAUDIT_PREAMBLE_COLON, unsettled)).toBe(REAUDIT_ANSWER);
  });

  it("strips a paragraph status preamble and keeps the substantive answer", () => {
    expect(guardTaskTreeTurnFinalAnswer(REAUDIT_PREAMBLE_PARAGRAPH, unsettled)).toBe(REAUDIT_ANSWER);
  });

  it("strips an impersonal status preamble ('here are the results') and keeps the answer", () => {
    expect(guardTaskTreeTurnFinalAnswer(REAUDIT_PREAMBLE_IMPERSONAL, unsettled)).toBe(REAUDIT_ANSWER);
  });

  it("never leaves process narration in the user-visible answer", () => {
    for (const content of [REAUDIT_PREAMBLE_COLON, REAUDIT_PREAMBLE_PARAGRAPH, REAUDIT_PREAMBLE_IMPERSONAL]) {
      const guarded = guardTaskTreeTurnFinalAnswer(content, unsettled);
      expect(guarded).not.toMatch(/background task/iu);
      expect(guarded).not.toMatch(/provide the result/iu);
    }
  });

  it("closes honestly when the status preamble is ALL there is (no lanes, no answer)", () => {
    const preambleOnly = "I see the background tasks are still running… I'll provide the result now.";
    expect(guardTaskTreeTurnFinalAnswer(preambleOnly, unsettled)).toBe(unsettledTaskTreeFinalAnswer());
  });

  it("still closes honestly when the text behind the preamble is scratchpad", () => {
    const preambleThenScratchpad =
      "I see the background tasks are still running. Let me continue the task tree manually. " +
      "Actually, I should check the node's dependencies first.";
    expect(guardTaskTreeTurnFinalAnswer(preambleThenScratchpad, unsettled)).toBe(unsettledTaskTreeFinalAnswer());
  });

  it("passes a status preamble through untouched when the drive completed", () => {
    const settled = { expected: true, engaged: true, driveComplete: true } as const;
    expect(guardTaskTreeTurnFinalAnswer(REAUDIT_PREAMBLE_COLON, settled)).toBe(REAUDIT_PREAMBLE_COLON);
  });

  it("does NOT strip topical prose about task trees (false-positive discipline)", () => {
    const topical = "The task tree has three nodes; dependencies order them.";
    expect(guardTaskTreeTurnFinalAnswer(topical, unsettled)).toBe(topical);
  });

  it("leaves normal answers unchanged on an unsettled turn", () => {
    expect(guardTaskTreeTurnFinalAnswer(ASSEMBLED_CASE_2F, unsettled)).toBe(ASSEMBLED_CASE_2F);
  });
});

describe("stripTaskTreeStatusPreamble", () => {
  it("returns the content unchanged when there is no status preamble", () => {
    expect(stripTaskTreeStatusPreamble(ASSEMBLED_CASE_2F)).toBe(ASSEMBLED_CASE_2F);
    expect(stripTaskTreeStatusPreamble("The task tree has three nodes; dependencies order them."))
      .toBe("The task tree has three nodes; dependencies order them.");
  });

  it("strips only the preamble sentences, not the answer behind them", () => {
    expect(stripTaskTreeStatusPreamble(REAUDIT_PREAMBLE_COLON)).toBe(REAUDIT_ANSWER);
    expect(stripTaskTreeStatusPreamble(REAUDIT_PREAMBLE_PARAGRAPH)).toBe(REAUDIT_ANSWER);
    expect(stripTaskTreeStatusPreamble(REAUDIT_PREAMBLE_IMPERSONAL)).toBe(REAUDIT_ANSWER);
  });

  it("returns empty when the preamble is the whole message", () => {
    expect(stripTaskTreeStatusPreamble("I see the background tasks are still running… I'll provide the result now."))
      .toBe("");
  });
});

describe("presentSocietyFinalAnswer", () => {
  it("replaces leaked case-2e scratchpad with the working-notes receipt", () => {
    const presented = presentSocietyFinalAnswer(LEAKED_CASE_2E);
    expect(presented).toBe(societyWorkingNotesFinalAnswer());
    expect(presented).not.toContain("Let me");
    expect(presented).not.toContain("workflow status");
  });

  it("strips a status preamble and keeps the assembled answer", () => {
    expect(presentSocietyFinalAnswer(REAUDIT_PREAMBLE_COLON)).toBe(REAUDIT_ANSWER);
  });

  it("passes a genuine assembled answer through", () => {
    expect(presentSocietyFinalAnswer(ASSEMBLED_CASE_2F)).toBe(ASSEMBLED_CASE_2F);
  });

  it("leaves empty input empty so the caller can take its no-final path", () => {
    expect(presentSocietyFinalAnswer("")).toBe("");
    expect(presentSocietyFinalAnswer("   ")).toBe("");
  });
});

describe("a long answer's status lines", () => {
  it("are taken off with the blanks around them", () => {
    const status = "The task tree is still running.";
    expect(stripTaskTreeStatusPreamble(`  \n${status}\n\n ${status} The answer is 4.  `)).toBe("The answer is 4.  ");
    expect(stripTaskTreeStatusPreamble(` ${status} `)).toBe("");
    expect(stripTaskTreeStatusPreamble(" The answer is 4.")).toBe(" The answer is 4.");
  });

  it("are looked for in step with the length of the answer", () => {
    const long = `${" ".repeat(200_000)}x`;
    costsLessThanReading(long, 500, () => expect(stripTaskTreeStatusPreamble(long) === long).toBe(true));
  });
});

/** Runs `work` and expects it to take less time than reading `text` one character at a time, `passes` times over. */
function costsLessThanReading(text: string, passes: number, work: () => unknown): void {
  let seen = 0;
  const readFrom = performance.now();
  for (let pass = 0; pass < passes; pass += 1) for (let at = 0; at < text.length; at += 1) seen += text.charCodeAt(at);
  const reading = performance.now() - readFrom;
  expect(seen).toBeGreaterThan(0);
  const workFrom = performance.now();
  work();
  expect(performance.now() - workFrom).toBeLessThan(reading);
}
