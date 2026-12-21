import { describe, expect, it } from "vitest";
import {
  exactAnswerWithheldError,
  formatTuiTurnFailure,
  HostRejectedAnswerError,
  noteScriptDeclined,
  SCRIPT_DECLINED_ANSWER_HEADLINE,
  toolLoopNoAnswerError,
  turnFailureDisposition,
  turnFailureHistoryRows,
} from "./turn-failure-disposition.js";
import {
  TURN_FAILED_CUT_OFF_MARKER,
  TURN_FAILED_NO_REPLY_MARKER,
  TURN_TOOL_LOOP_NO_REPLY_MARKER,
  TURN_TOOL_LOOP_SHOWN_MARKER,
  TURN_WITHHELD_DRAFT_MARKER,
  TURN_WITHHELD_NO_REPLY_MARKER,
  isTurnHistoryMarker,
} from "../turn-history-markers.js";
import { approvalDeclineReason } from "../approval-decline-copy.js";
import { turnFailureHeadline } from "./notify-policy.js";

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
  it("a stopped tool loop with no answer says the model kept calling tools, not that a draft was withheld", () => {
    const error = toolLoopNoAnswerError();
    const card = formatTuiTurnFailure(error);
    expect(card.split("\n")).toEqual([
      "Message stopped: the model kept calling tools and gave no answer.",
      "Why: it kept calling tools until Omega's limit stopped it, then returned no text.",
      "Fix: ask again more narrowly, or switch models with /model; /verbose shows the guard as it runs.",
      "[TUI-TURN-001]",
    ]);
    expect(card).not.toMatch(/draft|withheld|resend/u);
    expect(turnFailureHeadline(card)).toBe("Message stopped: the model kept calling tools and gave no answer.");
    expect(turnFailureDisposition({ error, streamedText: "", answerCommitted: false, streamHidden: false }))
      .toEqual({ liveStream: "discard", salvagedReply: "" });
  });

  it("passes the credential source through to the classified provider copy", () => {
    const card = formatTuiTurnFailure(new Error("401 Unauthorized"), undefined, { credentialEnv: "OMEGA_MODEL_API_KEY" });
    expect(card.split("\n")[1]).toBe("Fix: check the key in OMEGA_MODEL_API_KEY, then restart omega; /login does not replace it.");
  });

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

  it("OME-74: after a deny of the script card the withheld answer says the script was declined and how to ask again", () => {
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

  it("OME-74: a no-answer decline, another tool's deny or a fresh turn keeps the withheld-draft card", () => {
    const noAnswer = {};
    noteScriptDeclined(noAnswer, { name: "run_orchestration_script", error: approvalDeclineReason("the orchestration script", "timed_out", "Declined.") });
    const otherTool = {};
    noteScriptDeclined(otherTool, { name: "shell", error: approvalDeclineReason("the shell command", "denied", "Declined.") });
    for (const turn of [noAnswer, otherTool, {}]) {
      expect(formatTuiTurnFailure(exactAnswerWithheldError(turn)).split("\n")[0]).toContain("withheld");
    }
  });

  it("any other failure keeps the classified turn-error copy", () => {
    const card = formatTuiTurnFailure(new Error("401 Unauthorized: invalid api key"));
    expect(card).toContain("rejected the current credential");
    expect(card).toContain("[TUI-TURN-001]");
  });
});

describe("turnFailureHistoryRows — model history says what the screen shows", () => {
  const rows = (error: unknown, streamedText: string, shownBeforeTool: string, answerCommitted = false) =>
    turnFailureHistoryRows({
      error,
      disposition: turnFailureDisposition({ error, streamedText, answerCommitted, streamHidden: false }),
      answerCommitted,
      shownBeforeTool,
    });

  it("a provider failure keeps the partial with a cut-off marker", () => {
    expect(rows(new Error("socket hang up"), "half a reply", "")).toEqual([
      { role: "assistant", content: "half a reply" },
      { role: "system", content: TURN_FAILED_CUT_OFF_MARKER },
    ]);
  });

  it("a failure before any text leaves a no-reply marker", () => {
    expect(rows(new Error("503"), "", "")).toEqual([{ role: "system", content: TURN_FAILED_NO_REPLY_MARKER }]);
  });

  it("a refused draft keeps only the text settled on screen before a tool call, marked withheld", () => {
    const refused = new HostRejectedAnswerError("Omega runtime completed without an accepted final answer.");
    expect(rows(refused, "I received 400 lines.\n\nmore draft never shown", "I received 400 lines.\n\n")).toEqual([
      { role: "assistant", content: "I received 400 lines.\n\n" },
      { role: "system", content: TURN_WITHHELD_DRAFT_MARKER },
    ]);
  });

  it("a refused draft with nothing shown leaves a withheld no-reply marker", () => {
    const refused = new HostRejectedAnswerError("no accepted final answer");
    expect(rows(refused, "never shown", "")).toEqual([{ role: "system", content: TURN_WITHHELD_NO_REPLY_MARKER }]);
  });

  it("a stopped tool loop says in history what its card says: stopped, with no draft withheld", () => {
    const error = toolLoopNoAnswerError();
    const card = formatTuiTurnFailure(error);
    expect(card).toContain("kept calling tools and gave no answer");
    expect(card).not.toMatch(/withheld|draft/u);
    const none = rows(error, "", "");
    expect(none).toEqual([{ role: "system", content: TURN_TOOL_LOOP_NO_REPLY_MARKER }]);
    expect(isTurnHistoryMarker(none[0]!)).toBe(true);
    const shown = rows(error, "Let me look.\n\n", "Let me look.\n\n");
    expect(shown).toEqual([
      { role: "assistant", content: "Let me look.\n\n" },
      { role: "system", content: TURN_TOOL_LOOP_SHOWN_MARKER },
    ]);
    expect(isTurnHistoryMarker(shown[1]!)).toBe(true);
    for (const row of [...none, ...shown]) expect(String(row.content)).not.toMatch(/withheld|draft/u);
  });

  it("an answer already committed adds nothing", () => {
    expect(rows(new Error("late failure"), "answer", "", true)).toEqual([]);
    expect(rows(new HostRejectedAnswerError("x"), "answer", "answer", true)).toEqual([]);
  });
});
