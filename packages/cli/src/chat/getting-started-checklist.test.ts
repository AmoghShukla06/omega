import { describe, expect, it } from "vitest";
import { gettingStartedChecklist } from "./getting-started-checklist.js";

describe("getting-started checklist", () => {
  it("shows model progress without claiming future work is complete", () => {
    const checklist = gettingStartedChecklist(true);

    expect(checklist.map((item) => item.label)).toEqual([
      "Connect a model",
      "Run work with a team",
      "Finish and review the unit",
      "Keep lessons for the next project",
    ]);
    expect(checklist.map((item) => item.complete)).toEqual([true, false, false, false]);
    expect(checklist.map((item) => item.command)).toEqual([
      "/login",
      "/workflow · /delegate",
      "/review · /handoff",
      "/memory · /correct",
    ]);
  });

  it("keeps every item pending when setup has no model", () => {
    expect(gettingStartedChecklist(false).every((item) => !item.complete)).toBe(true);
  });
});
