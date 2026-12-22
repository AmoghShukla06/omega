import { describe, expect, it } from "vitest";
import {
  exactAnswerWithheldError,
  formatTuiTurnFailure,
  HostRejectedAnswerError,
  noteScriptDeclined,
  SCRIPT_DECLINED_ANSWER_HEADLINE,
  turnFailureDisposition,
} from "./turn-failure-disposition.js";
import { approvalDeclineReason } from "../approval-decline-copy.js";
import { turnFailureHeadline } from "./notify-policy.js";
import { TurnRetryWindowExpiredError } from "./turn-retry.js";

describe("turnFailureDisposition", () => {
  const base = { answerCommitted: false, streamHidden: false } as const;

  it("a provider failure folds the partial reply and salvages it into history", () => {
    expect(turnFailureDisposition({ ...base, error: new Error("socket hang up"), streamedText: "half a reply" }))
      .toEqual({ liveStream: "fold", salvagedReply: "half a reply" });
  });

  it("a host refusal discards the draft and salvages nothing", () => {
    expect(turnFailureDisposition({
      ...base,
      error: new HostRejectedAnswerError("Omega runtime completed without an accepted final answer."),
      streamedText: "a draft the host refused",
    })).toEqual({ liveStream: "discard", salvagedReply: "" });
  });

  it("text the UI never showed (candidate-resolution boundary) is discarded, never recovered", () => {
    expect(turnFailureDisposition({ ...base, error: new Error("boom"), streamedText: "hidden", streamHidden: true }))
      .toEqual({ liveStream: "discard", salvagedReply: "" });
  });

  it("an answer already committed to history is not appended a second time", () => {
    expect(turnFailureDisposition({ ...base, error: new Error("late persist failure"), streamedText: "the answer", answerCommitted: true }))
      .toEqual({ liveStream: "fold", salvagedReply: "" });
  });

  it("a whitespace-only stream adds no history row (the reducer folds no bubble for it either)", () => {
    expect(turnFailureDisposition({ ...base, error: new Error("boom"), streamedText: "  \n" }))
      .toEqual({ liveStream: "fold", salvagedReply: "" });
  });
});

describe("formatTuiTurnFailure", () => {
  it("names a host refusal as a withheld draft, with the reason and one next step", () => {
    const card = formatTuiTurnFailure(
      new HostRejectedAnswerError("An exact deterministic answer cannot settle without successful local-executor evidence."),
    );
    const lines = card.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain("withheld");
    expect(lines[1]).toBe("Why: An exact deterministic answer cannot settle without successful local-executor evidence.");
    expect(card).toContain("[TUI-TURN-001]");
    expect(card).not.toContain("HostRejectedAnswerError");
    // The OSC-9 headline strips the shared prefix exactly as it does for every other turn failure.
    expect(turnFailureHeadline(card)).toBe("omega did not accept the draft answer, so it was withheld.");
  });

  it("after a deny of the script card the withheld answer says the script was declined and how to ask again", () => {
    const turn = {};
    noteScriptDeclined(turn, { name: "run_orchestration_script", error: approvalDeclineReason("the orchestration script (sha256 0123456789ab)", "denied", "Declined.") });
    const error = exactAnswerWithheldError(turn);
    expect(error).toBeInstanceOf(HostRejectedAnswerError);
    expect(turnFailureDisposition({ error, streamedText: "draft 42", answerCommitted: false, streamHidden: false }))
      .toEqual({ liveStream: "discard", salvagedReply: "" });
    const card = formatTuiTurnFailure(error);
    const lines = card.split("\n");
    expect(lines[0]).toBe(SCRIPT_DECLINED_ANSWER_HEADLINE);
    expect(card).toMatch(/ask again/u);
    expect(card).not.toMatch(/withheld|local-executor|resend/u);
    expect(lines.at(-1)).toBe("[TUI-TURN-001]");
    expect(turnFailureHeadline(card)).toBe(SCRIPT_DECLINED_ANSWER_HEADLINE);
  });

  it("a no-answer decline, another tool's deny or a fresh turn keeps the withheld-draft card", () => {
    const noAnswer = {};
    noteScriptDeclined(noAnswer, { name: "run_orchestration_script", error: approvalDeclineReason("the orchestration script", "timed_out", "Declined.") });
    const otherTool = {};
    noteScriptDeclined(otherTool, { name: "shell", error: approvalDeclineReason("the shell command", "denied", "Declined.") });
    for (const turn of [noAnswer, otherTool, {}]) {
      expect(formatTuiTurnFailure(exactAnswerWithheldError(turn)).split("\n")[0]).toContain("withheld");
    }
  });

  it("reports the elapsed bounded retry window instead of hiding it as generic provider detail", () => {
    const card = formatTuiTurnFailure(new TurnRetryWindowExpiredError(12_500, new Error("503")));
    expect(card).toContain("provider stayed unavailable");
    expect(card).toContain("Waited 12.5s in the bounded retry window");
    expect(card).toContain("switch models with /model");
    expect(card).toContain("[TUI-TURN-001]");
  });

  it("any other failure keeps the classified turn-error copy", () => {
    const card = formatTuiTurnFailure(new Error("401 Unauthorized: invalid api key"));
    expect(card).toContain("rejected the current credential");
    expect(card).toContain("[TUI-TURN-001]");
  });
});
