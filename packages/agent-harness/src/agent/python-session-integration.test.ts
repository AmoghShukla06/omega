import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { toolUnavailable, type ModelProvider, type ModelRequest, type RuntimeMiddleware, type Sandbox, type ToolDefinition } from "@omega/core";
import * as profiles from "./profiles.js";
import type { AgentTaskInput } from "./contract.js";
import type { BenchAttemptComposition } from "./bench-attempt-composition.js";

const roots: string[] = [];
let mocked = false;
afterEach(() => {
  vi.restoreAllMocks();
  if (mocked) vi.doUnmock("./python-session.js");
  mocked = false;
  vi.resetModules();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function profile() {
  const factory = (profiles as unknown as { pythonSessionProfile?: () => profiles.HarnessProfile }).pythonSessionProfile;
  expect(typeof factory).toBe("function"); // RED on BASE before resolving the new controller module.
  return { ...factory!(), organs: profiles.leanProfile().organs, webSearch: false, toolConcurrency: 1 };
}

function fakeSandbox(mode: Sandbox["mode"] = "docker") {
  const files = new Map<string, string>();
  const events: string[] = [];
  let disposed = false;
  const sandbox: Sandbox = {
    mode,
    run: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })),
    readFile: vi.fn(async (path: string) => {
      if (disposed) throw new Error("sandbox already disposed");
      return files.get(path) ?? "";
    }),
    writeFile: vi.fn(async (path: string, content: string) => {
      if (disposed) throw new Error("sandbox already disposed");
      files.set(path, content);
    }),
    listFiles: vi.fn(async () => [...files.keys()]),
    dispose: vi.fn(async () => { events.push("sandbox"); disposed = true; })
  };
  return { sandbox, files, events, disposed: () => disposed };
}

type SessionRecord = { sandbox: Sandbox; signal?: AbortSignal; uses: number; disposed: boolean; dispose: ReturnType<typeof vi.fn> };

/** P3 tests the wiring with the fixed P2 interface, not P2's transport/bootstrap implementation. */
async function prepare(middleware?: readonly RuntimeMiddleware[]) {
  const configured = profile();
  vi.resetModules();
  const fixture = fakeSandbox();
  const sessions: SessionRecord[] = [];
  const create = vi.fn((options: { sandbox: Sandbox; signal?: AbortSignal }) => {
    const record: SessionRecord = {
      ...options, uses: 0, disposed: false,
      dispose: vi.fn(async () => { fixture.events.push("controller"); record.disposed = true; })
    };
    sessions.push(record);
    const tool: ToolDefinition = {
      name: "python_session", description: "A fake persistent session for task-lifetime tests.",
      inputSchema: { type: "object", properties: { op: { type: "string" }, code: { type: "string" } }, required: ["op"] },
      annotations: { risk: "high", destructive: true },
      async execute() {
        expect(record.disposed).toBe(false);
        expect(fixture.disposed()).toBe(false);
        record.uses += 1;
        // A later run must use the SAME controller and see the SAME sandbox state.
        const previous = await options.sandbox.readFile("session-state");
        await options.sandbox.writeFile("session-state", `${previous}x`);
        return { ok: true, previous };
      }
    };
    return { tool, dispose: record.dispose };
  });
  vi.doMock("./python-session.js", () => ({ createPythonSessionController: create }));
  mocked = true;
  const composition = await import("./bench-attempt-composition.js");
  const compose = composition.composeBenchAttempt;
  const assemblies: BenchAttemptComposition[] = [];
  const composeSpy = vi.spyOn(composition, "composeBenchAttempt").mockImplementation((input) => {
    const assembled = compose({ ...input, ...(middleware !== undefined ? { taskMiddleware: middleware } : {}) });
    assemblies.push(assembled);
    return assembled;
  });
  const { createHarnessAgent } = await import("./create-harness-agent.js");
  const workdir = mkdtempSync(join(tmpdir(), "python-session-wiring-"));
  roots.push(workdir);
  const task: AgentTaskInput = { taskId: "session-task", goal: "Complete the task.", workdir, maxTurns: 6 };
  const provider: ModelProvider = { id: "session-script", supports: ["text"], generate: vi.fn(async () => ({ content: "Done." })) };
  return { ...fixture, sessions, create, configured, createHarnessAgent, task, provider, assemblies, compose, composeSpy };
}

// The dynamic imports below load @omega/core cold (tens of seconds on a loaded machine); warm them outside any test timeout.
beforeAll(async () => { await Promise.all([import("./bench-attempt-composition.js"), import("./create-harness-agent.js")]); }, 120_000);

// Each test takes 3.7-5.0 s under full-suite load (rig, n2d-highmem-32) vs 0.9-1.4 s alone; no inner time limit exists here (maxTurns: 6 bounds turns only), so 30 s is the bound.
describe("task-owned Python session wiring", { timeout: 30_000 }, () => {
  const NOTICE_PREFIX = "Time budget notice:";
  const CLOCK_START = 1_800_000_000_000;
  const hasNotice = (request: ModelRequest) =>
    request.messages.some((message) => message.role === "user" && typeof message.content === "string" && message.content.startsWith(NOTICE_PREFIX));

  /** Runs a two-request task whose first tool call moves the clock past 85% of a 100s budget (when budgeted). */
  async function runWithClock(f: Awaited<ReturnType<typeof prepare>>, budgeted: boolean, log: string[], perRequest: string[][]) {
    let now = CLOCK_START;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "middleware-order", supports: ["text"],
      async generate(request) {
        requests.push(request);
        perRequest.push(log.splice(0));
        return requests.length === 1
          ? { content: "", toolCalls: [{ id: "slow-step", name: "slow_step", arguments: {} }] }
          : { content: "Done." };
      }
    };
    const slow: ToolDefinition = {
      name: "slow_step", description: "Takes most of the time budget.", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true, approval: { mode: "never" } },
      execute: () => { now = CLOCK_START + 90_000; return "Step complete."; }
    };
    const handle = f.createHarnessAgent({ profile: { ...f.configured, writeGuard: false }, provider, sandboxFor: () => f.sandbox, extraTools: [slow] });
    const result = await handle.runTask({
      ...f.task, ...(budgeted ? { wallClockBudgetMs: 100_000 } : {}), allowedTools: ["slow_step", "python_session"]
    });
    return { result, requests };
  }

  it("runs task middleware before the time-budget notice with the write guard off", async () => {
    const log: string[] = [];
    const taskSawNotice: boolean[] = [];
    const beforeModel = vi.fn((request: ModelRequest) => { log.push("task-observer"); taskSawNotice.push(hasNotice(request)); return undefined; });
    const f = await prepare([{ name: "task-observer", beforeModel }]);
    const compose = f.compose;
    f.composeSpy.mockImplementation((input) => {
      const wrapped = input.middleware?.map((entry): RuntimeMiddleware => ({
        ...entry,
        beforeModel: (request, context) => { log.push(entry.name); return entry.beforeModel?.(request, context); }
      }));
      const assembled = compose({ ...input, taskMiddleware: [{ name: "task-observer", beforeModel }], ...(wrapped !== undefined ? { middleware: wrapped } : {}) });
      f.assemblies.push(assembled);
      return assembled;
    });
    const perRequest: string[][] = [];
    const run = await runWithClock(f, true, log, perRequest);
    expect(run.result.status).toBe("completed");
    expect(perRequest).toEqual([["task-observer", "deadline-wrapup"], ["task-observer", "deadline-wrapup"]]);
    expect(hasNotice(run.requests[1]!)).toBe(true);
    expect(f.assemblies[0]?.gaps.some((gap) => /middleware/i.test(gap.member))).toBe(true);
    // Observed, not asserted: whether the task hook's own view of request 2 already held the notice.
    console.info(`task hook saw the notice on each request: ${JSON.stringify(taskSawNotice)}`);
  });

  it("runs only the task middleware when the harness adds no middleware", async () => {
    const log: string[] = [];
    const beforeModel = vi.fn(() => { log.push("task-observer"); return undefined; });
    const f = await prepare([{ name: "task-observer", beforeModel }]);
    const perRequest: string[][] = [];
    const run = await runWithClock(f, false, log, perRequest);
    expect(run.result.status).toBe("completed");
    expect(beforeModel).toHaveBeenCalledTimes(2);
    expect(perRequest).toEqual([["task-observer"], ["task-observer"]]);
    expect(run.requests.some(hasNotice)).toBe(false);
  });

  // Core next has no task-check repair loop (AgentTaskInput.completionCheck), so one run with two cells shows the
  // session persisting across calls; the repair-spanning case returns with that feature.
  it("shares one controller and live sandbox across the task's cells and disposes each once", async () => {
    const f = await prepare();
    const abort = new AbortController();
    let turns = 0;
    const requests: ModelRequest[] = [];
    const aliveAtSecondCell: boolean[] = [];
    const provider: ModelProvider = {
      id: "session-cells", supports: ["text"],
      async generate(request) {
        requests.push(request);
        turns += 1;
        if (turns === 2) aliveAtSecondCell.push(!f.disposed() && f.sessions[0]?.disposed === false);
        if (turns === 1 || turns === 2) return {
          content: "", toolCalls: [{ id: `cell-${turns}`, name: "python_session", arguments: { op: "exec", code: turns === 1 ? "x = 1" : "x += 1" } }]
        };
        return { content: "Answer." };
      }
    };
    const handle = f.createHarnessAgent({ profile: f.configured, provider, sandboxFor: () => f.sandbox });
    const result = await handle.runTask({ ...f.task, signal: abort.signal, allowedTools: ["python_session"] });
    expect(result.status).toBe("completed");
    expect(aliveAtSecondCell).toEqual([true]);
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.sessions[0]).toMatchObject({ sandbox: f.sandbox, signal: abort.signal, uses: 2, disposed: true });
    expect(f.sessions[0]?.dispose).toHaveBeenCalledTimes(1);
    expect(f.sandbox.dispose).toHaveBeenCalledTimes(1);
    expect(f.events).toEqual(["controller", "sandbox"]);
    expect(f.assemblies[0]?.path).toBe("unmigrated-direct-assembly");
    expect(f.assemblies[0]?.gaps.some((gap) => /task.*lifetime|task-owned/i.test(gap.reason))).toBe(true);
    expect(requests[0]?.messages.some((message) => typeof message.content === "string" && /python_session.*persistent/i.test(message.content))).toBe(true);
  });

  for (const mode of ["local", "none"] as const) {
    it(`refuses ${mode} execution before tools or provider calls`, async () => {
      const f = await prepare();
      const unsupported = fakeSandbox(mode);
      const result = await f.createHarnessAgent({ profile: f.configured, provider: f.provider, sandboxFor: () => unsupported.sandbox }).runTask(f.task);
      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/python_session needs a persistent task sandbox/i);
      expect(f.create).not.toHaveBeenCalled();
      expect(f.provider.generate).not.toHaveBeenCalled();
      expect(unsupported.sandbox.run).not.toHaveBeenCalled();
      expect(unsupported.sandbox.dispose).toHaveBeenCalledTimes(1);
    });
  }

  it("refuses a missing injected sandbox instead of falling back to local", async () => {
    const f = await prepare();
    const result = await f.createHarnessAgent({ profile: f.configured, provider: f.provider, sandboxKind: "local" }).runTask(f.task);
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/python_session needs a persistent task sandbox/i);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.provider.generate).not.toHaveBeenCalled();
  });

  it("cleans a task-owned sandbox exactly once after seeding failure", async () => {
    const f = await prepare();
    vi.mocked(f.sandbox.writeFile).mockRejectedValueOnce(new Error("seed failed"));
    const result = await f.createHarnessAgent({ profile: f.configured, provider: f.provider, sandboxFor: () => f.sandbox })
      .runTask({ ...f.task, seedFiles: [{ path: "input.txt", contents: "seed" }] });
    expect(result.status).toBe("failed");
    expect(f.sandbox.dispose).toHaveBeenCalledTimes(1);
    expect(f.provider.generate).not.toHaveBeenCalled();
    for (const session of f.sessions) expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  it("cleans controller then sandbox exactly once after tool composition failure", async () => {
    const f = await prepare();
    const result = await f.createHarnessAgent({ profile: f.configured, provider: f.provider, sandboxFor: () => f.sandbox })
      .runTask({ ...f.task, allowedTools: ["not-a-tool"] });
    expect(result.status).toBe("failed");
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.events).toEqual(["controller", "sandbox"]);
    expect(f.sessions[0]?.dispose).toHaveBeenCalledTimes(1);
    expect(f.sandbox.dispose).toHaveBeenCalledTimes(1);
  });

  it("cleans controller and sandbox when the task is already aborted", async () => {
    const f = await prepare();
    const abort = new AbortController();
    abort.abort();
    const result = await f.createHarnessAgent({ profile: f.configured, provider: f.provider, sandboxFor: () => f.sandbox })
      .runTask({ ...f.task, signal: abort.signal });
    expect(result.status).toBe("canceled");
    expect(f.sessions[0]?.dispose).toHaveBeenCalledTimes(1);
    expect(f.sandbox.dispose).toHaveBeenCalledTimes(1);
    expect(f.provider.generate).not.toHaveBeenCalled();
  });

  it("still disposes the sandbox once when controller cleanup rejects", async () => {
    const f = await prepare();
    const provider: ModelProvider = {
      id: "cleanup-failure", supports: ["text"],
      async generate() {
        f.sessions[0]?.dispose.mockRejectedValueOnce(new Error("controller cleanup failed"));
        return { content: "Done." };
      }
    };
    const result = await f.createHarnessAgent({ profile: f.configured, provider, sandboxFor: () => f.sandbox }).runTask(f.task);
    expect(result.status).toBe("completed");
    expect(f.sessions[0]?.dispose).toHaveBeenCalledTimes(1);
    expect(f.sandbox.dispose).toHaveBeenCalledTimes(1);
  });

  it("creates a fresh controller for each task attempt", async () => {
    const f = await prepare();
    const second = fakeSandbox();
    let attempts = 0;
    const handle = f.createHarnessAgent({ profile: f.configured, provider: f.provider, sandboxFor: () => ++attempts === 1 ? f.sandbox : second.sandbox });
    await handle.runTask(f.task);
    await handle.runTask({ ...f.task, taskId: "another-task" });
    expect(f.create).toHaveBeenCalledTimes(2);
    expect(f.sessions.map((session) => session.sandbox)).toEqual([f.sandbox, second.sandbox]);
    for (const session of f.sessions) expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(f.sandbox.dispose).toHaveBeenCalledTimes(1);
    expect(second.sandbox.dispose).toHaveBeenCalledTimes(1);
  });

  it("task ownership alone declares a gap and selects direct assembly", async () => {
    const f = await prepare();
    f.composeSpy.mockImplementationOnce((input) => {
      const assembled = f.compose({ ...input, hostSuppliedSandboxFactory: false });
      f.assemblies.push(assembled);
      return assembled;
    });
    await f.createHarnessAgent({ profile: f.configured, provider: f.provider, sandboxFor: () => f.sandbox }).runTask(f.task);
    expect(f.assemblies[0]?.path).toBe("unmigrated-direct-assembly");
    expect(f.assemblies[0]?.gaps.map((gap) => gap.member)).toEqual(["OmegaRuntimeOptions.disposeSandboxAfterRun"]);
    expect(f.assemblies[0]?.controller.runtime.disposeSandboxAfterRun).toBe(false);
    expect(f.sandbox.dispose).toHaveBeenCalledTimes(1);
  });

  it("cleans the sandbox when controller construction throws", async () => {
    const f = await prepare();
    f.create.mockImplementationOnce(() => { throw new Error("controller setup failed"); });
    const result = await f.createHarnessAgent({ profile: f.configured, provider: f.provider, sandboxFor: () => f.sandbox }).runTask(f.task);
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/controller setup failed/);
    expect(f.sandbox.dispose).toHaveBeenCalledTimes(1);
    expect(f.provider.generate).not.toHaveBeenCalled();
  });

  it("cleans session resources when runtime assembly throws", async () => {
    const f = await prepare();
    f.composeSpy.mockImplementationOnce(() => { throw new Error("assembly failed"); });
    const result = await f.createHarnessAgent({ profile: f.configured, provider: f.provider, sandboxFor: () => f.sandbox }).runTask(f.task);
    expect(result.status).toBe("failed");
    expect(f.events).toEqual(["controller", "sandbox"]);
    expect(f.sandbox.dispose).toHaveBeenCalledTimes(1);
  });

  it("task cleanup also owns a claimed isolated verifier when per-run disposal is disabled", async () => {
    const f = await prepare();
    const verifier = { ...fakeSandbox().sandbox, beginExecutedVerificationAttempt: vi.fn(async () => { throw new Error("not reached"); }) };
    const provider: ModelProvider = {
      id: "throwing-session-model", supports: ["text"],
      async generate() { throw new Error("model failed"); }
    };
    const configured = {
      ...f.configured,
      organs: { ...f.configured.organs, adversarialVerify: { mode: "executed_spec" as const, maxRetries: 1, onError: "block" as const, isolationUnavailable: "block" as const } }
    };
    const result = await f.createHarnessAgent({ profile: configured, provider, sandboxFor: () => f.sandbox, executedVerifierSandboxFor: () => verifier }).runTask(f.task);
    expect(result.status).toBe("failed");
    expect(f.assemblies[0]?.controller.runtime.disposeSandboxAfterRun).toBe(false);
    expect(verifier.dispose).toHaveBeenCalledTimes(1);
    expect(f.sessions[0]?.dispose).toHaveBeenCalledTimes(1);
    expect(f.sandbox.dispose).toHaveBeenCalledTimes(1);
  });

  // Core next has no unavailable-tool withdrawal middleware, so only the task middleware composes here.
  it("composes task middleware on the direct path", async () => {
    const beforeModel = vi.fn(() => undefined);
    const f = await prepare([{ name: "task-observer", beforeModel }]);
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "middleware-composition", supports: ["text"],
      async generate(request) {
        requests.push(request);
        return requests.length === 1
          ? { content: "", toolCalls: [{ id: "unavailable", name: "offline_tool", arguments: {} }] }
          : { content: "Done." };
      }
    };
    const offline: ToolDefinition = {
      name: "offline_tool", description: "Unavailable fixture", inputSchema: { type: "object", properties: {} },
      execute: () => toolUnavailable("fixture unavailable")
    };
    const result = await f.createHarnessAgent({ profile: f.configured, provider, sandboxFor: () => f.sandbox, extraTools: [offline] })
      .runTask({ ...f.task, allowedTools: ["offline_tool", "python_session"] });
    expect(result.status).toBe("completed");
    expect(beforeModel).toHaveBeenCalledTimes(2);
    expect(requests[0]?.tools.map((tool) => tool.name)).toContain("offline_tool");
    expect(f.assemblies[0]?.gaps.some((gap) => /middleware/i.test(gap.member))).toBe(true);
  });

  it("keeps task middleware when the write guard adds its own", async () => {
    const beforeModel = vi.fn(() => undefined);
    const f = await prepare([{ name: "task-observer", beforeModel }]);
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "middleware-composition", supports: ["text"],
      async generate(request) {
        requests.push(request);
        return requests.length === 1
          ? { content: "", toolCalls: [{ id: "unavailable", name: "offline_tool", arguments: {} }] }
          : { content: "Done." };
      }
    };
    const offline: ToolDefinition = {
      name: "offline_tool", description: "Unavailable fixture", inputSchema: { type: "object", properties: {} },
      execute: () => toolUnavailable("fixture unavailable")
    };
    const result = await f.createHarnessAgent({ profile: { ...f.configured, writeGuard: true }, provider, sandboxFor: () => f.sandbox, extraTools: [offline] })
      .runTask({ ...f.task, allowedTools: ["offline_tool", "python_session"] });
    expect(result.status).toBe("completed");
    expect(beforeModel).toHaveBeenCalledTimes(2);
    expect(requests[0]?.tools.map((tool) => tool.name)).toContain("offline_tool");
    expect(f.assemblies[0]?.gaps.some((gap) => /middleware/i.test(gap.member))).toBe(true);
  });
});
