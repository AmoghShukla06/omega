// A run stops at its abort, and a society member stops at its deadline, through createHarnessAgent's own composed
// runner. The provider is a slow fake that, like a real one, rejects a call when the request's signal fires.
// The society case observes the member's run around the composed runner (it wraps `runSocietyTask`'s runner to
// note when the member's signal fired and what the run returned); it never replaces it. Core does not report a
// timed-out member's own result, so this is the only place its status can be read.

import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

const observed = vi.hoisted(() => {
  interface MemberObservation {
    readonly taskId: string;
    deadlineAtMs: number | undefined;
    endedAtMs?: number;
    result?: AgentTaskResult;
  }
  const members: MemberObservation[] = [];
  const watch = <A extends unknown[]>(run: (task: AgentTaskInput, ...rest: A) => Promise<AgentTaskResult>) =>
    async (task: AgentTaskInput, ...rest: A): Promise<AgentTaskResult> => {
      const member: MemberObservation = { taskId: task.taskId, deadlineAtMs: task.signal?.aborted === true ? Date.now() : undefined };
      members.push(member);
      task.signal?.addEventListener("abort", () => { member.deadlineAtMs ??= Date.now(); }, { once: true });
      const result = await run(task, ...rest);
      member.endedAtMs = Date.now();
      member.result = result;
      return result;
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
/** A stopped run must end, and start no model call, later than this after its signal fires. */
const STOP_BOUND_MS = 1_000;
/** Room for every turn of a run that is never stopped (lean's own cap is 24). */
const MAX_TURNS = TURNS + 10;

interface ModelCall {
  readonly agentId: string;
  readonly startedAtMs: number;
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

/** One agent turn: a file write each turn until the run's last turn, which answers. */
async function slowAgentTurn(request: ModelRequest): Promise<ModelResponse> {
  await sleepUnlessAborted(STEP_MS, request.signal);
  const step = request.messages.filter((message) => message.role === "tool").length + 1;
  if (step >= TURNS) return { content: `Finished after ${step} steps.` };
  return {
    content: "",
    toolCalls: [{ id: `c${step}`, name: "file_write", arguments: { path: `step-${step}.txt`, content: String(step) } }]
  };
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

describe("a run stops at its abort, through createHarnessAgent's composed runner", () => {
  it("a single run whose signal fires mid-run ends within the bound, canceled, and starts no model call after it", async () => {
    const controller = new AbortController();
    const calls: ModelCall[] = [];
    let abortAtMs: number | undefined;
    const provider: ModelProvider = {
      id: "slow-single",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        calls.push({ agentId: request.agent.id, startedAtMs: Date.now() });
        if (calls.length === 2) {
          setTimeout(() => {
            abortAtMs = Date.now();
            controller.abort(new Error("bench timeout"));
          }, STEP_MS / 2);
        }
        return slowAgentTurn(request);
      }
    };
    const handle = createHarnessAgent({ profile: leanProfile({ id: "lean-stop", maxTurns: MAX_TURNS }), provider, sandboxKind: "local" });
    const result = await handle.runTask({
      taskId: "single-abort",
      goal: "Write the step files.",
      workdir: mkdtempSync(join(tmpdir(), "harness-stop-")),
      signal: controller.signal
    });

    expect(abortAtMs).toBeDefined();
    const stopMs = result.endedAtMs - abortAtMs!;
    const lateCalls = calls.filter((call) => call.startedAtMs > abortAtMs! + STOP_BOUND_MS).length;
    console.log(JSON.stringify({ case: "single-run-abort", boundMs: STOP_BOUND_MS, stopMs, modelCalls: calls.length, lateCalls, status: result.status }));
    expect(result.status).toBe("canceled");
    expect(stopMs).toBeLessThanOrEqual(STOP_BOUND_MS);
    expect(lateCalls).toBe(0);
  }, 30_000);

  it("a society member with a short perSubtaskMs ends within the bound after its deadline, canceled and not abandoned", async () => {
    observed.members.length = 0;
    const profile = leanProfile({ id: "lean-society-stop", maxTurns: MAX_TURNS, society: { maxWallClockMs: 60_000, perSubtaskMs: 500 } });
    const memberAgentId = `harness-${profile.id}`;
    const memberCalls: ModelCall[] = [];
    const provider: ModelProvider = {
      id: "slow-society",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        // The society planner's system prompt (core's society-goal-planner.ts).
        if (requestText(request).includes("You are the planner for a society of agents")) return { content: SOCIETY_PLAN };
        if (request.agent.id !== memberAgentId) return { content: "ok" };
        memberCalls.push({ agentId: request.agent.id, startedAtMs: Date.now() });
        return slowAgentTurn(request);
      }
    };
    const handle = createHarnessAgent({ profile, provider, sandboxKind: "local" });
    const result = await handle.runTask({
      taskId: "society-member-deadline",
      goal: "Build a parser and review it",
      workdir: mkdtempSync(join(tmpdir(), "harness-stop-"))
    });

    // "check" depends on "build", so only the build member runs.
    expect(observed.members).toHaveLength(1);
    const member = observed.members[0]!;
    expect(member.deadlineAtMs).toBeDefined();
    expect(member.endedAtMs).toBeDefined();
    const deadlineAtMs = member.deadlineAtMs!;
    const stopMs = member.endedAtMs! - deadlineAtMs;
    const lateCalls = memberCalls.filter((call) => call.startedAtMs > deadlineAtMs + STOP_BOUND_MS).length;
    const subtasks = (result.transcriptRef as { society: { subtaskExecution?: readonly { subtaskId: string; failReason?: string }[] } | null })
      .society?.subtaskExecution ?? [];
    const failReason = subtasks.find((subtask) => subtask.subtaskId === "build")?.failReason ?? "";
    console.log(JSON.stringify({
      case: "society-member-deadline",
      boundMs: STOP_BOUND_MS,
      stopMs,
      memberModelCalls: memberCalls.length,
      lateCalls,
      memberStatus: member.result?.status,
      failReason
    }));
    expect(stopMs).toBeLessThanOrEqual(STOP_BOUND_MS);
    expect(lateCalls).toBe(0);
    expect(failReason).toMatch(/timed out/);
    expect(failReason).not.toMatch(/abandoned/);
    expect(member.result?.status).toBe("canceled");
  }, 30_000);

  it("a run whose signal never fires makes every call and completes, as before", async () => {
    const controller = new AbortController();
    let calls = 0;
    const provider: ModelProvider = {
      id: "slow-unaborted",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        calls += 1;
        return slowAgentTurn(request);
      }
    };
    const handle = createHarnessAgent({ profile: leanProfile({ id: "lean-no-abort", maxTurns: MAX_TURNS, verifyGate: "off" }), provider, sandboxKind: "local" }); // the verify gate would add one call after the writes; this test counts calls
    const result = await handle.runTask({
      taskId: "never-aborted",
      goal: "Write the step files.",
      workdir: mkdtempSync(join(tmpdir(), "harness-stop-")),
      signal: controller.signal
    });
    expect(result.status).toBe("completed");
    expect(calls).toBe(TURNS);
    expect(result.turns).toBe(TURNS);
    expect(result.toolCalls).toBe(TURNS - 1);
    expect(result.output).toBe(`Finished after ${TURNS} steps.`);
  }, 30_000);
});
