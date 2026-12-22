// The run panel's line while a turn works says where its asks stand (askProgressWords, ask-words.ts): the ask that is
// waiting for its agent, with its wait (the call's `askWait`, stamped when it started), else the asks whose answers can be collected later,
// else "no asks open" (a refused, not-sent, answered or collected ask is settled: its row says how); and how many asks
// were sent of the limit, "(limit reached)" at it. A refused or not-sent ask, or a call with no outcome that threw, did
// not run or waits for approval, is not counted as sent. Words only from the calls' own fields (tool name, arguments'
// agent, `ask`, `askWait`), not from result text.
import { describe, expect, it } from "vitest";
import type { StudioAskOutcome, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { groupLine } from "../story/StepsGroup.js";
import type { StepRow } from "../story/step-rows.js";
import { askProgressWords } from "./ask-words.js";

const outcome = (extra: Partial<StudioAskOutcome>): StudioAskOutcome => ({
  status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: null, limit: null, runId: null, open: false, ...extra
});
const call = (callId: string, extra: Partial<StudioNodeToolCall> & { askWait?: { timeoutMs: number | null; limit: number | null } } = {}): StudioNodeToolCall => ({
  callId, toolName: "ask_agent", source: "model", tag: "writes", status: "running", startedAt: "2026-11-25T10:00:00.000Z", durationMs: null, progress: [], error: null,
  arguments: { agent: "travel-desk", request: "Find Rowan Vale's past Lisbon trips." }, ...extra
} as StudioNodeToolCall);
const names = (id: string) => ({ "travel-desk": "Travel Desk", payroll: "Payroll" })[id];
const WAIT = { timeoutMs: 3_000, limit: 2 };

describe("askProgressWords", () => {
  it("an ask waiting for its agent, with its wait and the count of the limit", () => {
    expect(askProgressWords([call("a1", { askWait: WAIT })], names)).toBe("asked Travel Desk: waiting (3.0 s limit) · 1 of 2 asks sent");
  });

  it("an ask whose wait ended can be collected later", () => {
    const open = call("a1", { status: "succeeded", durationMs: 3_000, askWait: WAIT, ask: outcome({ status: "timed_out", code: "ask_timeout", open: true, sent: 1, limit: 2 }) } as never);
    expect(askProgressWords([open], names)).toBe("asked Travel Desk: stopped waiting, answer can be collected later · 1 of 2 asks sent");
  });

  it("a timed-out ask a later call collected is settled: no asks open", () => {
    const collected = call("call-1", { status: "succeeded", durationMs: 3_000, askWait: WAIT, ask: outcome({ status: "timed_out", code: "ask_timeout", open: false, sent: 1, limit: 2,
      collectedBy: { callId: "call-4", afterMs: 3_000 } }) } as never);
    expect(askProgressWords([collected], names)).toBe("no asks open · 1 of 2 asks sent");
    // Even with a stray open flag beside the collector, the ask is settled.
    const stray = { ...collected, ask: { ...collected.ask!, open: true } };
    expect(askProgressWords([stray], names)).toBe("no asks open · 1 of 2 asks sent");
  });

  it("a refused ask is not counted as sent; the waiting one is said", () => {
    const refused = call("a1", { status: "succeeded", arguments: { agent: "payroll", request: "Allowance?" }, askWait: WAIT,
      ask: outcome({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", sent: 0, limit: 2 }) } as never);
    expect(askProgressWords([refused, call("a2", { askWait: WAIT })], names)).toBe("asked Travel Desk: waiting (3.0 s limit) · 1 of 2 asks sent");
  });

  it("an answered ask and no ask pending: no asks open", () => {
    const answered = call("a1", { status: "succeeded", askWait: WAIT, ask: outcome({ status: "done", runId: "run_t1", sent: 1, limit: 2 }) } as never);
    expect(askProgressWords([answered], names)).toBe("no asks open · 1 of 2 asks sent");
  });

  it("a turn whose only ask was refused has no ask open: its row says the refusal", () => {
    const refused = call("a1", { status: "succeeded", arguments: { agent: "payroll", request: "Allowance?" }, askWait: WAIT,
      ask: outcome({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", sent: 0, limit: 2 }) } as never);
    expect(askProgressWords([refused], names)).toBe("no asks open · 0 of 2 asks sent");
  });

  it("an ask that was not sent leaves no ask open, and the limit is reached", () => {
    const limited = call("a3", { status: "succeeded", arguments: { agent: "archive-search", request: "Older trips?" }, askWait: WAIT,
      ask: outcome({ status: "not_sent", code: "ask_run_limit", agentId: "archive-search", agentName: "Archive Search", sent: 2, limit: 2 }) } as never);
    const answered = call("a1", { status: "succeeded", askWait: WAIT, ask: outcome({ status: "done", runId: "run_t1", sent: 1, limit: 2 }) } as never);
    expect(askProgressWords([answered, limited], names)).toBe("no asks open · 2 of 2 asks sent (limit reached)");
  });

  it("a refusal that an answered ask came after: no asks open", () => {
    const refused = call("a1", { status: "succeeded", arguments: { agent: "payroll", request: "Allowance?" }, askWait: WAIT,
      ask: outcome({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", sent: 0, limit: 2 }) } as never);
    const answered = call("a2", { status: "succeeded", askWait: WAIT, ask: outcome({ status: "done", runId: "run_t1", sent: 1, limit: 2 }) } as never);
    expect(askProgressWords([refused, answered], names)).toBe("no asks open · 1 of 2 asks sent");
  });

  it("an ask_agent call that threw is not counted as sent", () => {
    const threw = call("a1", { status: "failed", durationMs: 4, askWait: WAIT, error: "The ask tool failed." } as never);
    expect(askProgressWords([threw], names)).toBe("no asks open · 0 of 2 asks sent");
  });

  it("an ask_agent call that did not run, or waits for a person's approval, is not counted as sent", () => {
    const notRun = call("a1", { status: "not-run", askWait: WAIT } as never);
    const held = call("a2", { status: "waiting", askWait: WAIT } as never);
    expect(askProgressWords([notRun, held], names)).toBe("no asks open · 0 of 2 asks sent");
  });

  it("without a wait, a limit or the arguments it says what it knows", () => {
    expect(askProgressWords([call("a1", { arguments: undefined } as never)], names)).toBe("asked an agent: waiting · 1 ask sent");
    expect(askProgressWords([call("a1", { arguments: { agent: "archive-search" } })], names)).toBe("asked archive-search: waiting · 1 ask sent");
  });

  it("no ask call: nothing to say", () => {
    expect(askProgressWords([call("t1", { toolName: "lookup_order", arguments: { order_id: "A-1001" } })], names)).toBeUndefined();
    expect(askProgressWords([], names)).toBeUndefined();
  });
});

describe("the run panel's line while the turn works", () => {
  const one: StepRow[] = [{ kind: "step", key: "s1", nodeId: "planner", occurrence: 1, status: "running" } as unknown as StepRow];
  it("says the asks in place of the step count", () => {
    expect(groupLine("Trip Planner", one, undefined, true, undefined, false, 0, "asked Travel Desk: waiting (3.0 s limit) · 1 of 2 asks sent"))
      .toBe("Trip Planner is working on it · asked Travel Desk: waiting (3.0 s limit) · 1 of 2 asks sent");
  });
  it("reads as before without asks, and once the turn ended", () => {
    expect(groupLine("Trip Planner", one, undefined, true)).toBe("Trip Planner is working on it · 1 step so far");
    expect(groupLine("Trip Planner", one, undefined, false, undefined, false, 0, "1 of 2 asks sent")).toBe("Trip Planner worked on it · 1 step");
  });
});

describe("step 5: the line says no asks open, which asks can be collected later, and when the ask limit is reached", () => {
  const collect = (callId: string, extra: Partial<StudioNodeToolCall> = {}) =>
    call(callId, { toolName: "ask_agent_result", status: "succeeded", arguments: { askId: "ask_1" }, ...extra } as never);

  it("step 5: after the collect and at the limit: no asks open · 2 of 2 asks sent (limit reached)", () => {
    const calls = [
      call("ask-1", { status: "succeeded", durationMs: 3_000, askWait: WAIT, ask: outcome({ status: "timed_out", code: "ask_timeout", open: false, sent: 1, limit: 2,
        collectedBy: { callId: "collect-1", afterMs: 9_300 } }) } as never),
      call("ask-2", { status: "succeeded", arguments: { agent: "payroll", request: "Allowance?" }, askWait: WAIT,
        ask: outcome({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", sent: 1, limit: 2 }) } as never),
      call("ask-3", { status: "succeeded", askWait: WAIT, ask: outcome({ status: "done", runId: "run_t3", sent: 2, limit: 2 }) } as never),
      collect("collect-1", { ask: outcome({ status: "done", runId: "run_t1", sent: 2, limit: 2 }) }),
      call("ask-5", { status: "succeeded", askWait: WAIT, ask: outcome({ status: "not_sent", code: "ask_run_limit", sent: 2, limit: 2 }) } as never)
    ];
    expect(askProgressWords(calls, names)).toBe("no asks open · 2 of 2 asks sent (limit reached)");
  });

  it("step 5: an ask can be collected later at the limit: asked Travel Desk: stopped waiting, answer can be collected later · 2 of 2 asks sent (limit reached)", () => {
    const calls = [
      call("ask-1", { status: "succeeded", durationMs: 3_000, askWait: WAIT, ask: outcome({ status: "timed_out", code: "ask_timeout", open: true, sent: 1, limit: 2 }) } as never),
      call("ask-3", { status: "succeeded", askWait: WAIT, ask: outcome({ status: "done", runId: "run_t3", sent: 2, limit: 2 }) } as never)
    ];
    expect(askProgressWords(calls, names)).toBe("asked Travel Desk: stopped waiting, answer can be collected later · 2 of 2 asks sent (limit reached)");
  });

  it("step 5: two asks can be collected later: Answers from 2 asks can be collected later · 2 of 4 asks sent", () => {
    const wait4 = { timeoutMs: 3_000, limit: 4 };
    const calls = [
      call("ask-1", { status: "succeeded", durationMs: 3_000, askWait: wait4, ask: outcome({ status: "timed_out", code: "ask_timeout", open: true, sent: 1, limit: 4 }) } as never),
      call("ask-2", { status: "succeeded", durationMs: 3_000, askWait: wait4, ask: outcome({ status: "timed_out", code: "ask_timeout", open: true, sent: 2, limit: 4 }) } as never)
    ];
    expect(askProgressWords(calls, names)).toBe("Answers from 2 asks can be collected later · 2 of 4 asks sent");
    expect(askProgressWords(calls, names, true)).toBe("Answers from 2 asks (ask-1, ask-2) can be collected later · 2 of 4 asks sent");
  });

  it("step 5: an answered ask with no limit known: no asks open · 1 ask sent", () => {
    const answered = call("ask-1", { status: "succeeded", ask: outcome({ status: "done", runId: "run_t1" }) } as never);
    expect(askProgressWords([answered], names)).toBe("no asks open · 1 ask sent");
  });
});
