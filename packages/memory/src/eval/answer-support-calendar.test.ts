import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hasAnswerSubjectSupport, hasJointAnswerSubjectSupport } from "./answer-support-gate.js";
// Namespace import: the calendar-weak gate is read through the module so the suite loads before it exists.
import * as gate from "./answer-support-gate.js";

// option 1 (answerSupportCalendarWeak) at the gate level. Synthetic memories only.
const single = (question: string, memories: readonly string[]): boolean =>
  Reflect.apply(Reflect.get(gate, "hasCalendarWeakAnswerSubjectSupport") as (...args: unknown[]) => boolean, undefined, [question, memories]);
const joint = (question: string, memories: readonly string[]): boolean =>
  Reflect.apply(Reflect.get(gate, "hasCalendarWeakJointAnswerSubjectSupport") as (...args: unknown[]) => boolean, undefined, [question, memories]);

describe("calendar names as weak cues (answerSupportCalendarWeak)", () => {
  it("CAL_RED_MONTH: a month name is not a required anchor beside a name", () => {
    const memories = ["Morgan visited the aquarium."];
    expect(hasAnswerSubjectSupport("What did Morgan do in March?", memories)).toBe(false);
    expect(single("What did Morgan do in March?", memories)).toBe(true);
  });

  it("CAL_RED_WEEKDAY_AND_SHORT_FORMS: weekday names and short forms, with or without a dot", () => {
    const memories = ["Morgan repaired the bike."];
    for (const question of ["What did Morgan fix on Friday?", "What did Morgan fix on Fri.?", "What did Morgan fix on Fri?",
      "Did Morgan fix anything in Jan.?", "Did Morgan fix anything in Sept?", "What did Morgan fix on Tues?"]) {
      expect(hasAnswerSubjectSupport(question, memories), question).toBe(false);
      expect(single(question, memories), question).toBe(true);
    }
  });

  it("CAL_RED_WEAK_CUE: a calendar name alone is a weak content cue, short names included", () => {
    // "may" is scaffolding at BASE, so a capitalized May is neither an anchor nor a cue there.
    expect(hasAnswerSubjectSupport("What did I plant in May?", ["I planted tulips in may."])).toBe(false);
    expect(single("What did I plant in May?", ["I planted tulips in may."])).toBe(true);
    expect(single("What did I plant in may?", ["I planted tulips in may."])).toBe(false);
    expect(hasAnswerSubjectSupport("Which chores happen on Monday?", ["The chores rota sits on the fridge."])).toBe(false);
    expect(single("Which chores happen on Monday?", ["The chores rota sits on the fridge."])).toBe(true);
  });

  it("CAL_GUARD_NO_SUPPORT: a missing name still fails, and a weak calendar cue alone needs a matching word", () => {
    expect(single("What did Zilta do in March?", ["Morgan visited the aquarium in March."])).toBe(false);
    expect(single("What did I plant in May?", ["The garden shed is green."])).toBe(false);
    expect(joint("Did Zilta and Morgan meet in March?", ["Morgan visited the aquarium in March."])).toBe(false);
  });

  it("CAL_GUARD_MODAL_MAY: a sentence-initial modal May is not a calendar cue", () => {
    expect(hasAnswerSubjectSupport("May I know what I ate?", ["It may rain."])).toBe(false);
    expect(single("May I know what I ate?", ["It may rain."])).toBe(false);
    expect(single("Thanks. May I see the plan?", ["It may rain."])).toBe(false);
    expect(single("What did I plant in May?", ["It may rain."])).toBe(true);
  });

  it("CAL_GUARD_MULTIWORD_RUN: a calendar word opening a capitalized run stays part of that anchor", () => {
    expect(single("Who won March Madness?", ["Morgan won the chess final in March."])).toBe(false);
    expect(single("Who won March Madness?", ["Morgan won March Madness."])).toBe(true);
    expect(single("Where is Sunday River?", ["Sunday brunch was at the river."])).toBe(false);
  });

  it("CAL_GUARD_QUOTED: a quoted calendar word is a title, not a weak cue", () => {
    expect(single("Who wrote 'May'?", ["Morgan wrote a poem."])).toBe(false);
    expect(single("Who wrote 'May'?", ["Morgan wrote the poem May."])).toBe(true);
  });

  it("CAL_RED_JOINT: the joint form spreads the remaining anchors over memories", () => {
    const memories = ["Morgan booked the hall.", "Ari brought the cake."];
    expect(hasJointAnswerSubjectSupport("Did Morgan and Ari meet in June?", memories)).toBe(false);
    expect(joint("Did Morgan and Ari meet in June?", memories)).toBe(true);
  });

  it("CAL_OFF_BYTES: the default gate verdicts for one fixture hash to the BASE value", () => {
    const memories = ["Morgan visited the aquarium in March.", "Ari repaired the bike on Friday.", "Morgan won March Madness.", "I planted tulips in May."];
    const questions = ["What did Morgan do in March?", "What did Ari fix on Fri.?", "Who won March Madness?", "What did I plant in May?",
      "What did Zilta do in March?", "Did Morgan and Ari meet in June?", "Which chores happen on Monday?", "Who wrote 'May'?"];
    const verdicts = questions.flatMap((question) => [hasAnswerSubjectSupport(question, memories),
      hasJointAnswerSubjectSupport(question, memories), ...memories.map((memory) => hasAnswerSubjectSupport(question, [memory]))]);
    expect(createHash("sha256").update(JSON.stringify(verdicts)).digest("hex")).toBe("a8f89f0498f5d0fed3744e40e38a60b9cb57d5e78af58e18c432bfc523adfcba");
  });
});
