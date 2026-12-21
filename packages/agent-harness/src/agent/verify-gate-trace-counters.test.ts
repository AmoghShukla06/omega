// The trace-side counters agree with a run's own result counters. Synthetic traces and a scripted provider; no network.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryTraceSink, type JsonObject, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { deriveVerifyGateCounters, type VerifyGateTraceEvent } from "./verify-gate-trace-counters.js";

const continued = (runId: string, turn: number, count: number): VerifyGateTraceEvent => ({ kind: "model.verify_before_finish.continued", runId, data: { turn, count } });
const other = (runId: string, kind: string): VerifyGateTraceEvent => ({ kind, runId, data: {} });

describe("deriveVerifyGateCounters on synthetic traces", () => {
  it("an empty trace has no nudge", () => {
    expect(deriveVerifyGateCounters([])).toEqual({ nudges: 0 });
  });
  it("counts the events that send the model back and ignores every other kind", () => {
    expect(deriveVerifyGateCounters([other("a", "run.started"), continued("a", 2, 1), other("a", "model.responded"), other("a", "run.finished")])).toEqual({ nudges: 1 });
  });
  it("reads the running count, so a resumed run that was nudged before still reports it", () => {
    expect(deriveVerifyGateCounters([other("b", "run.started"), other("b", "run.finished")])).toEqual({ nudges: 0 });
    expect(deriveVerifyGateCounters([continued("b", 5, 1)])).toEqual({ nudges: 1 });
  });
  it("counts events when an event carries no usable count", () => {
    expect(deriveVerifyGateCounters([{ kind: "model.verify_before_finish.continued", runId: "a" }, { kind: "model.verify_before_finish.continued", runId: "a", data: { count: "x" } }])).toEqual({ nudges: 2 });
  });
  it("keeps runs apart when asked for one", () => {
    const events = [continued("first", 2, 1), other("repair", "run.started"), other("repair", "run.finished")];
    expect(deriveVerifyGateCounters(events)).toEqual({ nudges: 1 });
    expect(deriveVerifyGateCounters(events, "repair")).toEqual({ nudges: 0 });
    expect(deriveVerifyGateCounters(events, "first")).toEqual({ nudges: 1 });
  });
  it("does not read anything but the kind, the run id and the count", () => {
    expect(deriveVerifyGateCounters([{ kind: "model.verify_before_finish.continued", runId: "a", data: { turn: 1, count: 1, text: "ignored" } }])).toEqual({ nudges: 1 });
  });
});

const roots: string[] = [];
function workspace(): string {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "trace-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "p", scripts: { test: "node t.js" } }));
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

type Step = ModelResponse | Error | (() => ModelResponse);
const done: ModelResponse = { content: "Finished." };
const call = (name: string, args: JsonObject, id: string): ModelResponse => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
const write = (id = "w1"): ModelResponse => call("file_write", { path: "answer.txt", content: "42\n" }, id);
const sh = (command: string, id = "s1"): ModelResponse => call("shell", { command }, id);

async function runStrict(script: readonly Step[], extra: Partial<AgentTaskInput> = {}): Promise<{ result: AgentTaskResult; events: readonly VerifyGateTraceEvent[] }> {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "gate-trace-script", supports: ["text"],
    async generate(request) {
      requests.push({ ...request, messages: [...request.messages] });
      const step = script[Math.min(requests.length - 1, script.length - 1)]!;
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step() : step;
    }
  };
  const trace = new InMemoryTraceSink();
  const result = await createHarnessAgent({ profile: { ...leanProfile(), webSearch: false, toolConcurrency: 1 }, provider, traceSinks: [trace], sandboxKind: "local" })
    .runTask({ taskId: "trace", goal: "Write answer.txt.", workdir: workspace(), maxTurns: 12, allowedTools: ["file_write", "shell"], verifyGate: "strict", ...extra });
  return { result, events: trace.events };
}
/** The run the result's counters belong to: the last one the trace started. */
const lastRun = (events: readonly VerifyGateTraceEvent[]): string | undefined => events.filter((event) => event.kind === "run.started").at(-1)?.runId;

describe("the trace-side nudges agree with the result's counters", () => {
  it("a completed run", async () => {
    const { result, events } = await runStrict([write(), sh("ls"), done, done]);
    expect(result.status).toBe("completed");
    expect(deriveVerifyGateCounters(events, lastRun(events)).nudges).toBe(result.verifyGate?.nudges);
    expect(result.verifyGate?.nudges).toBe(1);
  });
  it("a run that returns without an answer at its deadline", async () => {
    let clock = 0;
    const { result, events } = await runStrict([write(), sh("ls"), done, () => { clock = 200_000; return write("w2"); }, done], { deadline: { inMs: 100_000, now: () => clock } });
    expect(result.status).not.toBe("completed");
    expect(deriveVerifyGateCounters(events, lastRun(events)).nudges).toBe(result.verifyGate?.nudges);
    expect(result.verifyGate?.nudges).toBe(1);
  });
  it("a run stopped at its turn limit", async () => {
    const { result, events } = await runStrict([write(), sh("ls"), done, write("w2"), sh("ls", "s2")], { maxTurns: 6 });
    expect(result.failureCode).toBe("turn_budget");
    expect(deriveVerifyGateCounters(events, lastRun(events)).nudges).toBe(result.verifyGate?.nudges);
    expect(result.verifyGate?.nudges).toBe(1);
  });
  it("a run whose model call throws", async () => {
    const { result, events } = await runStrict([write(), sh("ls"), done, new Error("provider failed")]);
    expect(result.status).toBe("failed");
    expect(deriveVerifyGateCounters(events, lastRun(events)).nudges).toBe(result.verifyGate?.nudges);
    expect(result.verifyGate?.nudges).toBe(1);
  });
  it("a run whose completion check still fails after the repair run: the repair run's events", async () => {
    const { result, events } = await runStrict([write(), sh("ls"), done, done, done], { completionCheck: () => ({ passed: false, reason: "wrong" }) });
    expect(result.failureCode).toBe("task_check_failed");
    expect(new Set(events.filter((event) => event.kind === "run.started").map((event) => event.runId)).size).toBe(2);
    expect(deriveVerifyGateCounters(events, lastRun(events)).nudges).toBe(result.verifyGate?.nudges);
    expect(result.verifyGate?.nudges).toBe(0);
    // Over both runs the trace shows the first run's nudge as well.
    expect(deriveVerifyGateCounters(events).nudges).toBe(1);
  });
});
