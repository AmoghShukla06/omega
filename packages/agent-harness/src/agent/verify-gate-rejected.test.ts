// Deterministic evidence that a run the harness reports as not completed still carries the strict verify gate's six counters.
// A scripted provider, a temp workdir and the harness's own tools; no network. Every case sets `verifyGate: "strict"` explicitly.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

const roots: string[] = [];
function workspace(): string {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "rejected-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "p", scripts: { test: "node t.js" } }));
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

type Step = ModelResponse | Error | ((request: ModelRequest) => ModelResponse);
class ScriptedProvider implements ModelProvider {
  readonly id = "gate-rejected-script";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly script: readonly Step[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    const step = this.script[Math.min(this.requests.length - 1, this.script.length - 1)]!;
    if (step instanceof Error) throw step;
    return typeof step === "function" ? step(request) : step;
  }
}
const done: ModelResponse = { content: "Finished." };
const call = (name: string, args: JsonObject, id: string): ModelResponse => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
const write = (id = "w1"): ModelResponse => call("file_write", { path: "answer.txt", content: "42\n" }, id);
const sh = (command: string, id = "s1"): ModelResponse => call("shell", { command }, id);

async function runStrict(script: readonly Step[], extra: Partial<AgentTaskInput> = {}): Promise<{ result: AgentTaskResult; provider: ScriptedProvider }> {
  const provider = new ScriptedProvider(script);
  const result = await createHarnessAgent({ profile: { ...leanProfile(), webSearch: false, toolConcurrency: 1 }, provider, sandboxKind: "local" })
    .runTask({ taskId: "rejected", goal: "Write answer.txt.", workdir: workspace(), maxTurns: 12, allowedTools: ["file_write", "shell"], verifyGate: "strict", ...extra });
  return { result, provider };
}

describe("a rejected strict-gate run reports the gate's counters", () => {
  // Script: write, a command that is not a project check, a finish the gate sends back (one nudge, one evaluation), then a second change.
  const THROUGH_NUDGE_THEN_WRITE = [write(), sh("ls"), done] as const;

  it("deadline reached (the run returns without an answer): the clock passes the deadline after the second change, before any answer", async () => {
    let clock = 0;
    const advance: Step = () => {
      // The run's second write: from here the deadline has passed and no answer is in hand.
      clock = 200_000;
      return write("w2");
    };
    const { result } = await runStrict([...THROUGH_NUDGE_THEN_WRITE, advance, done], { deadline: { inMs: 100_000, now: () => clock } });
    expect(result.failureCode).toBe("no_terminal_answer");
    expect(result.status).not.toBe("completed");
    expect(result.verifyGate).toEqual({
      verifyGateEvaluations: 1, qualifyingChecks: 0, nudges: 1, overridden: 0, fallback: false, graderPathsAbsent: true
    });
  });

  it("cap reached (maxTurns): the turn budget ends the run after the nudge and a second change", async () => {
    // After the nudge the model only calls tools, so no answer is ever in hand when the turns run out.
    const { result } = await runStrict([write(), sh("ls"), done, write("w2"), sh("ls", "s2")], { maxTurns: 6 });
    expect(result.status).toBe("budget_exhausted");
    expect(result.failureCode).toBe("turn_budget");
    expect(result.verifyGate).toEqual({
      verifyGateEvaluations: 1, qualifyingChecks: 0, nudges: 1, overridden: 0, fallback: false, graderPathsAbsent: true
    });
  });

  it("thrown failure: the model call throws after the nudge", async () => {
    const { result } = await runStrict([...THROUGH_NUDGE_THEN_WRITE, new Error("provider failed")]);
    expect(result.status).toBe("failed");
    expect(result.verifyGate).toEqual({
      verifyGateEvaluations: 1, qualifyingChecks: 0, nudges: 1, overridden: 0, fallback: false, graderPathsAbsent: true
    });
  });

  it("a thrown failure before any finish attempt reports zero evaluations and no nudge", async () => {
    const { result } = await runStrict([write(), new Error("provider failed")]);
    expect(result.status).toBe("failed");
    expect(result.verifyGate).toEqual({
      verifyGateEvaluations: 0, qualifyingChecks: 0, nudges: 0, overridden: 0, fallback: false, graderPathsAbsent: true
    });
  });

  it("task_check_failed: a completion check that still fails after its repair run", async () => {
    // First run: write, ls, finish (nudged), finish again (allowed, overridden). The check fails, so the repair run
    // starts; it has its own run-level counters and finishes at once.
    const { result, provider } = await runStrict(
      [write(), sh("ls"), done, done, done],
      { completionCheck: () => ({ passed: false, reason: "the answer file is wrong" }) }
    );
    expect(result.failureCode).toBe("task_check_failed");
    expect(result.status).toBe("failed");
    expect(result.taskCheck?.repairs).toBe(1);
    expect(provider.requests.length).toBeGreaterThan(4);
    // The repair run's own counters: one finish attempt, nothing sent back, nothing overridden.
    expect(result.verifyGate).toEqual({
      verifyGateEvaluations: 1, qualifyingChecks: 0, nudges: 0, overridden: 0, fallback: false, graderPathsAbsent: true
    });
  });

  it("a repair run that throws: the result carries the repair run's counters, not the first run's", async () => {
    // First run: write, ls, finish (nudged), finish again (allowed): two evaluations, one nudge, one override. The check
    // fails; the repair run's first model call throws, so its own counters are all zero.
    const { result } = await runStrict(
      [write(), sh("ls"), done, done, new Error("provider failed")],
      { completionCheck: () => ({ passed: false, reason: "the answer file is wrong" }) }
    );
    expect(result.status).toBe("failed");
    expect(result.taskCheck?.repairs).toBe(1);
    expect(result.verifyGate).toEqual({
      verifyGateEvaluations: 0, qualifyingChecks: 0, nudges: 0, overridden: 0, fallback: false, graderPathsAbsent: true
    });
  });
});
