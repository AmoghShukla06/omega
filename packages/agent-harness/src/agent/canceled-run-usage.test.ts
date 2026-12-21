// A canceled run still reports the usage it spent, through createHarnessAgent's own composed runner. The provider is
// a slow fake that reports usage on every reply and, like a real one, rejects a call when the request's signal fires.
// A run canceled after N model calls reports those N calls' usage in its result, and a configured spend ledger
// (whose snapshot is the result's usage when one is configured) sees the same. A society member canceled at its
// deadline reports its usage in its member row and to the society. The society cases observe the member's run around
// the composed runner (they wrap `runSocietyTask`'s runner to read what the run returned); they never replace it.

import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "@omega/core";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, type HarnessProfile } from "./profiles.js";

const observed = vi.hoisted(() => {
  const members: { readonly taskId: string; result?: AgentTaskResult }[] = [];
  const watch = <A extends unknown[]>(run: (task: AgentTaskInput, ...rest: A) => Promise<AgentTaskResult>) =>
    async (task: AgentTaskInput, ...rest: A): Promise<AgentTaskResult> => {
      const member: { readonly taskId: string; result?: AgentTaskResult } = { taskId: task.taskId };
      members.push(member);
      member.result = await run(task, ...rest);
      return member.result;
    };
  return { members, watch };
});

vi.mock("./society.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./society.js")>();
  return {
    ...actual,
    runSocietyTask: (task: Parameters<typeof actual.runSocietyTask>[0], options: Parameters<typeof actual.runSocietyTask>[1]) =>
      actual.runSocietyTask(task, {
        ...options,
        runner: observed.watch(options.runner),
        ...(options.memberRunner !== undefined ? { memberRunner: observed.watch(options.memberRunner) } : {})
      })
  };
});

/** Each model call takes this long. */
const STEP_MS = 100;
/** A run that is never stopped makes this many model calls: one tool call per turn, then its answer. */
const TURNS = 30;
/** Room for every turn of a run that is never stopped (lean's own cap is 24). */
const MAX_TURNS = TURNS + 10;
/** What every model reply reports. */
const CALL_USAGE = { inputTokens: 7, outputTokens: 3, totalTokens: 10 } as const;
/** A token cap no test reaches: the ledger only records. */
const LEDGER_TOKENS = 10_000_000;

function usageOfCalls(calls: number): { inputTokens: number; outputTokens: number; totalTokens: number } {
  return {
    inputTokens: CALL_USAGE.inputTokens * calls,
    outputTokens: CALL_USAGE.outputTokens * calls,
    totalTokens: CALL_USAGE.totalTokens * calls
  };
}

function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** One agent turn that reports its usage: a call to `tool` each turn until the run's last turn, which answers. */
async function slowAgentTurn(request: ModelRequest, tool: string): Promise<ModelResponse> {
  await sleepUnlessAborted(STEP_MS, request.signal);
  const step = request.messages.filter((message) => message.role === "tool").length + 1;
  if (step >= TURNS) return { content: `Finished after ${step} steps.`, usage: { ...CALL_USAGE } };
  const args = tool === "file_write" ? { path: `step-${step}.txt`, content: String(step) } : { step };
  return { content: "", toolCalls: [{ id: `c${step}`, name: tool, arguments: args }], usage: { ...CALL_USAGE } };
}

/** Provider fields a hard spend ledger needs (as in create-harness-agent.test.ts): free, with a fixed input estimate. */
const LEDGER_READY = {
  billing: "free",
  honorsMaxOutputTokens: true,
  hardBudget: { estimateInputTokens: () => CALL_USAGE.inputTokens }
} as const;

function withLedger(profile: HarnessProfile): HarnessProfile {
  return { ...profile, governance: { ...profile.governance, spendBudget: { maxRunTokens: LEDGER_TOKENS } } };
}

const SOCIETY_PLAN = JSON.stringify({
  mode: "society",
  rationale: "split build and review",
  subtasks: [
    { id: "build", objective: "Implement the parser", role: "implement", dependsOn: [], successCriterion: "parser written" },
    { id: "check", objective: "Review the parser for flaws", role: "review", dependsOn: ["build"], successCriterion: "review done" }
  ]
});

function requestText(request: ModelRequest): string {
  return request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
}

describe("a canceled run reports the usage it spent, through createHarnessAgent's composed runner", () => {
  it("a single run canceled during a model call reports the usage of the calls that completed before it", async () => {
    const controller = new AbortController();
    let started = 0;
    let completed = 0;
    const provider: ModelProvider = {
      id: "slow-usage-single",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        started += 1;
        // The third call is canceled halfway through, as a bench timeout cancels a run.
        if (started === 3) setTimeout(() => controller.abort(new Error("bench timeout")), STEP_MS / 2);
        const response = await slowAgentTurn(request, "file_write");
        completed += 1;
        return response;
      }
    };
    const result = await createHarnessAgent({ profile: leanProfile({ id: "lean-usage", maxTurns: MAX_TURNS }), provider, sandboxKind: "local" }).runTask({
      taskId: "single-abort-usage",
      goal: "Write the step files.",
      workdir: mkdtempSync(join(tmpdir(), "harness-usage-")),
      signal: controller.signal
    });

    console.log(JSON.stringify({ case: "single-run-abort-usage", started, completed, status: result.status, usage: result.usage ?? null }));
    expect(result.status).toBe("canceled");
    expect(completed).toBe(2);
    expect(result.usage).toEqual(usageOfCalls(completed));
  }, 30_000);

  it("a run canceled after N model calls reports those N calls' usage, and its spend ledger sees the same", async () => {
    const CALLS = 3;
    const run = async (ledger: boolean) => {
      const controller = new AbortController();
      let calls = 0;
      let steps = 0;
      // The run is canceled while its Nth tool call runs, so no model call is in flight and the N calls are all it spent.
      const recordStep: ToolDefinition = {
        name: "record_step",
        description: "Records that one step is done.",
        inputSchema: { type: "object", properties: { step: { type: "number" } }, required: ["step"] },
        execute: () => {
          steps += 1;
          if (steps === CALLS) controller.abort(new Error("bench timeout"));
          return "recorded";
        }
      };
      const provider: ModelProvider = {
        id: "slow-usage-between-calls",
        supports: ["text"],
        ...(ledger ? LEDGER_READY : {}),
        async generate(request: ModelRequest): Promise<ModelResponse> {
          calls += 1;
          return slowAgentTurn(request, "record_step");
        }
      };
      const profile = leanProfile({ id: ledger ? "lean-usage-ledger" : "lean-usage-no-ledger", maxTurns: MAX_TURNS });
      const result = await createHarnessAgent({ profile: ledger ? withLedger(profile) : profile, provider, extraTools: [recordStep], sandboxKind: "local" }).runTask({
        taskId: ledger ? "between-calls-ledger" : "between-calls",
        goal: "Record the steps.",
        workdir: mkdtempSync(join(tmpdir(), "harness-usage-")),
        signal: controller.signal
      });
      console.log(JSON.stringify({ case: "run-canceled-after-n-calls", ledger, calls, steps, status: result.status, usage: result.usage ?? null }));
      return { result, calls };
    };

    const plain = await run(false);
    expect(plain.result.status).toBe("canceled");
    expect(plain.calls).toBe(CALLS);
    expect(plain.result.usage).toEqual(usageOfCalls(CALLS));

    // With a ledger the result's usage is the ledger's own snapshot (free provider: no cost).
    const ledgered = await run(true);
    expect(ledgered.result.status).toBe("canceled");
    expect(ledgered.calls).toBe(CALLS);
    expect(ledgered.result.usage).toEqual({ ...usageOfCalls(CALLS), costUsd: 0 });
  }, 30_000);

  const societyMemberCase = async (ledger: boolean) => {
    observed.members.length = 0;
    const profile = leanProfile({
      id: ledger ? "lean-society-usage-ledger" : "lean-society-usage",
      maxTurns: MAX_TURNS,
      society: { maxWallClockMs: 60_000, perSubtaskMs: 500 }
    });
    const memberAgentId = `harness-${profile.id}`;
    let memberCompleted = 0;
    const provider: ModelProvider = {
      id: "slow-usage-society",
      supports: ["text"],
      ...(ledger ? LEDGER_READY : {}),
      async generate(request: ModelRequest): Promise<ModelResponse> {
        // The society planner's system prompt (core's society-goal-planner.ts). The society's own calls report no usage.
        if (requestText(request).includes("You are the planner for a society of agents")) return { content: SOCIETY_PLAN };
        if (request.agent.id !== memberAgentId) return { content: "ok" };
        const response = await slowAgentTurn(request, "file_write");
        memberCompleted += 1;
        return response;
      }
    };
    const result = await createHarnessAgent({ profile: ledger ? withLedger(profile) : profile, provider, sandboxKind: "local" }).runTask({
      taskId: ledger ? "society-member-usage-ledger" : "society-member-usage",
      goal: "Build a parser and review it",
      workdir: mkdtempSync(join(tmpdir(), "harness-usage-"))
    });
    // "check" depends on "build", so only the build member runs.
    expect(observed.members).toHaveLength(1);
    const member = observed.members[0]!.result;
    console.log(JSON.stringify({
      case: "society-member-deadline-usage",
      ledger,
      memberCompleted,
      memberStatus: member?.status,
      memberUsage: member?.usage ?? null,
      societyUsage: result.usage ?? null
    }));
    expect(member?.status).toBe("canceled");
    expect(memberCompleted).toBeGreaterThan(0);
    return { result, member: member!, memberCompleted };
  };

  it("a society member canceled at its deadline reports its usage in its member row and to the society", async () => {
    const { result, member, memberCompleted } = await societyMemberCase(false);
    expect(member.usage).toEqual(usageOfCalls(memberCompleted));
    expect(result.usage).toEqual(usageOfCalls(memberCompleted));
  }, 30_000);

  it("a society's spend ledger sees a member's spend when the member is canceled at its deadline", async () => {
    // The member's deadline fires during a model call; the ledger keeps a conservative hold for that call and charges
    // the planner's reply (which reports no usage) at its estimate, so it holds at least the member's completed calls.
    const { result, member, memberCompleted } = await societyMemberCase(true);
    const spent = usageOfCalls(memberCompleted);
    expect(member.usage).toBeDefined();
    expect(result.usage?.inputTokens).toBeGreaterThanOrEqual(spent.inputTokens);
    expect(result.usage?.outputTokens).toBeGreaterThanOrEqual(spent.outputTokens);
    expect(result.usage?.totalTokens).toBeGreaterThanOrEqual(spent.totalTokens);
  }, 30_000);
});
