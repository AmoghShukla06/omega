// An ask_agent call in words (ask-words.ts): how the ask itself went, from the outcome the server stamped on the call
// (`call.ask`, protocol calls.ts), never from the tool call's own ok. A refused, not-sent, timed-out or failed ask is
// told as such and has no success tone; an answer names who answered.
import { describe, expect, it } from "vitest";
import type { StudioAskOutcome } from "@omega/studio-protocol/client";
import { askOutcomeLook, askOutcomeWords } from "./ask-words.js";

const ask = (extra: Partial<StudioAskOutcome>): StudioAskOutcome => ({
  status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: null, limit: null, runId: null, open: false, ...extra
});
const PAYROLL = { agentId: "payroll", agentName: "Payroll" };

describe("askOutcomeWords", () => {
  it("an answer names who answered", () => {
    expect(askOutcomeWords(ask({ status: "done", runId: "run_travel_1", sent: 1, limit: 2 }))).toBe("Answered by Travel Desk");
  });

  it("a refusal names who refused and says the ask was not sent", () => {
    expect(askOutcomeWords(ask({ status: "refused", code: "ask_refused_by_target", ...PAYROLL }))).toBe("Refused by policy · Payroll did not receive the question");
  });

  it("the ask limit: not sent, with the count when the result has one", () => {
    expect(askOutcomeWords(ask({ status: "not_sent", code: "ask_run_limit", sent: 2, limit: 2 }))).toBe("Not sent · ask limit 2 of 2");
    expect(askOutcomeWords(ask({ status: "not_sent", code: "ask_run_limit" }))).toBe("Not sent · ask limit");
  });

  it("the depth and concurrency limits: not sent, with why", () => {
    expect(askOutcomeWords(ask({ status: "not_sent", code: "ask_depth_limit" }))).toBe("Not sent · ask depth limit");
    expect(askOutcomeWords(ask({ status: "not_sent", code: "ask_concurrency_limit" }))).toBe("Not sent · too many asks at once");
  });

  it("an answer can be collected after the wait ends; a stopped timeout asks for a fresh question", () => {
    expect(askOutcomeWords(ask({ status: "timed_out", code: "ask_timeout", open: true, sent: 1, limit: 2 }))).toBe("Stopped waiting · answer can be collected later");
    expect(askOutcomeLook(ask({ status: "timed_out", code: "ask_timeout", open: false })))
      .toMatchObject({ word: "Timed out · stopped · resend the question", tone: "warning" });
  });

  it("a timeout a later call collected says how long the ask waited (its own call's duration) and which call collected it, and when", () => {
    // afterMs is the time from the asking call's start to its collection; the wait itself is the asking call's durationMs.
    const collected = ask({ status: "timed_out", code: "ask_timeout", open: false, sent: 1, limit: 2, collectedBy: { callId: "call-4", afterMs: 5_600 } });
    expect(askOutcomeWords(collected, 3_000)).toBe("Timed out after 3.0 s · collected by call-4, 5.6 s after the ask");
    expect(askOutcomeWords({ ...collected, collectedBy: { callId: "call-7", afterMs: 2_450 } }, 2_000)).toBe("Timed out after 2.0 s · collected by call-7, 2.5 s after the ask");
    expect(askOutcomeWords({ ...collected, collectedBy: { callId: "call-4", afterMs: 90_000 } }, 30_000)).toBe("Timed out after 30.0 s · collected by call-4, 1 min 30 s after the ask");
    // No duration on the call: say it timed out and when it was collected, never the collection time as the wait.
    expect(askOutcomeWords(collected)).toBe("Timed out · collected by call-4, 5.6 s after the ask");
    expect(askOutcomeWords(collected, null)).toBe("Timed out · collected by call-4, 5.6 s after the ask");
    // A stray open flag beside a collector: the collector wins, the ask is settled.
    expect(askOutcomeWords({ ...collected, open: true }, 3_000)).toBe("Timed out after 3.0 s · collected by call-4, 5.6 s after the ask");
  });

  it("a handle: the answer can be collected later", () => {
    expect(askOutcomeWords(ask({ status: "open", open: true }))).toBe("Asked Travel Desk · answer can be collected later");
  });

  it("a handle a later call collected reads collected, in the collected timeout's words", () => {
    const collected = ask({ status: "open", open: false, runId: "run_travel_1", collectedBy: { callId: "call-2", afterMs: 9_300 } });
    expect(askOutcomeWords(collected)).toBe("Asked Travel Desk · collected by call-2, 9.3 s after the ask");
    expect(askOutcomeWords(collected, 1_000)).toBe("Asked Travel Desk · collected by call-2, 9.3 s after the ask");
    // A stray open flag beside a collector: the collector wins.
    expect(askOutcomeWords({ ...collected, open: true })).toBe("Asked Travel Desk · collected by call-2, 9.3 s after the ask");
    const look = askOutcomeLook(collected);
    expect(look.word).toBe("Asked Travel Desk · collected by call-2, 9.3 s after the ask");
    expect(look.tone).toBe("muted");
    expect(look.icon).not.toBe("check");
  });

  it("a failure: no answer from the asked agent, with its code", () => {
    expect(askOutcomeWords(ask({ status: "failed", code: "ask_target_failed" }))).toBe("No answer from Travel Desk · ask_target_failed");
  });

  it("without a name it names the agent by id", () => {
    expect(askOutcomeWords(ask({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: null }))).toBe("Refused by policy · payroll did not receive the question");
  });
});

describe("askOutcomeLook", () => {
  it("only an answer has the success tone", () => {
    expect(askOutcomeLook(ask({ status: "done" }))).toMatchObject({ word: "Answered by Travel Desk", tone: "success" });
    for (const outcome of [
      ask({ status: "refused", code: "ask_refused_by_target" }), ask({ status: "not_sent", code: "ask_run_limit", sent: 2, limit: 2 }),
      ask({ status: "timed_out", code: "ask_timeout", open: true }), ask({ status: "timed_out", code: "ask_timeout" }),
      ask({ status: "failed", code: "ask_target_failed" }), ask({ status: "open", open: true })
    ]) {
      const look = askOutcomeLook(outcome);
      expect(look.word).toBe(askOutcomeWords(outcome));
      expect(look.tone, outcome.status).not.toBe("success");
      expect(look.icon, outcome.status).not.toBe("check");
    }
    expect(askOutcomeLook(ask({ status: "failed", code: "ask_target_failed" })).tone).toBe("error");
  });

  it("a collected timeout is settled: not the open look, not the success look", () => {
    const collected = ask({ status: "timed_out", code: "ask_timeout", open: false, collectedBy: { callId: "call-4", afterMs: 3_000 } });
    const look = askOutcomeLook(collected);
    expect(look.word).toBe("Timed out · collected by call-4, 3.0 s after the ask");
    expect(askOutcomeLook(collected, 2_000).word).toBe("Timed out after 2.0 s · collected by call-4, 3.0 s after the ask");
    expect(look.icon).toBe("stop");
    expect(look.tone).toBe("muted");
    expect(askOutcomeLook({ ...collected, open: true })).toEqual(look);
  });
});

describe("a status poll of an open ask", () => {
  const HANDLE = ask({ status: "open", open: true, runId: "run_desk_1" });
  it("reads as a check on the ask, not as another ask", () => {
    expect(askOutcomeWords(HANDLE, null, "ask_agent_result")).toBe("Checked on the ask to Travel Desk · still working");
    expect(askOutcomeLook(HANDLE, null, "ask_agent_result").word).toBe("Checked on the ask to Travel Desk · still working");
  });
  it("reads collected once a later call collected the ask", () => {
    expect(askOutcomeWords({ ...HANDLE, open: false, collectedBy: { callId: "h-collect", afterMs: 6_400 } }, null, "ask_agent_result"))
      .toBe("Checked on the ask to Travel Desk · collected by h-collect, 6.4 s after the ask");
  });
  it.each([
    ["ask_agent", "Asked Travel Desk"],
    ["ask_agent_result", "Checked on the ask to Travel Desk"]
  ])("a stopped %s asks for a fresh question", (toolName, label) => {
    expect(askOutcomeLook({ ...HANDLE, open: false }, null, toolName))
      .toMatchObject({ word: `${label} · stopped · resend the question`, tone: "warning" });
  });

  it("the asking call keeps its words", () => {
    expect(askOutcomeWords(HANDLE, null, "ask_agent")).toBe("Asked Travel Desk · answer can be collected later");
    expect(askOutcomeWords(HANDLE)).toBe("Asked Travel Desk · answer can be collected later");
  });
});
