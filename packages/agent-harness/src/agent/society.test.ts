// Society wiring tests — verifies runSocietyTask passes the RIGHT options to core's runSociety.
// The underlying cull/breed mechanism itself (survival-pressure.ts + society-runtime.ts's
// applySurvivalSelectionAfterWave) is core's own, already covered by society-runtime.test.ts's
// "Apply real survival pressure across generations" test with these exact option shapes — this file
// verifies the harness's PASSTHROUGH is correct, not the mechanism core already proves works.

import { describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";

const runSocietyMock = vi.fn(async () => ({ mergedArtifact: "done", trace: { events: [] }, status: "completed" }));

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, runSociety: runSocietyMock };
});

// Imported AFTER the mock so society.ts picks up the mocked runSociety.
const { runSocietyTask, HARNESS_SOCIETY_MAX_WALL_CLOCK_MS, HARNESS_SOCIETY_PER_SUBTASK_MS } = await import("./society.js");
const { collectModelStream, createSpendBudgetLedger, generateViaStream } = await import("@omega/core");
// create-harness-agent.ts reaches runSociety through society.ts, so it too is imported after the mock.
const { createHarnessAgent } = await import("./create-harness-agent.js");
const { leanProfile } = await import("./profiles.js");

const runner: (task: AgentTaskInput) => Promise<AgentTaskResult> = async (task) => ({
  taskId: task.taskId,
  status: "completed",
  output: "member output",
  turns: 1,
  toolCalls: 0,
  toolsUsed: [],
  toolFailures: 0,
  artifacts: [],
  startedAtMs: 0,
  endedAtMs: 1
});

const provider = { id: "test-provider", supports: ["text"] as const, generate: vi.fn() };
const task: AgentTaskInput = { taskId: "t1", goal: "do the thing" };

describe("runSocietyTask — survivalPressure passthrough", () => {
  it("proves the custom member executor participates in the same task ledger", async () => {
    runSocietyMock.mockClear();
    const ledger = createSpendBudgetLedger({ id: "harness-society-ledger", policy: { maxRunTokens: 100 } });
    await runSocietyTask(task, { runner, provider, spendLedger: ledger, config: {} });
    const options = runSocietyMock.mock.calls[0]?.[3];
    expect(options.workerProvider).toBe(provider);
    expect(options.decompositionProvider).toBe(provider);
    expect(options.workerExecutorSpendLedgerId).toBe(ledger.id);
  });

  it("turns society learning and the capability plane off when config.survivalPressure is absent (the control arm)", async () => {
    runSocietyMock.mockClear();
    await runSocietyTask(task, { runner, provider, config: {} });
    const options = runSocietyMock.mock.calls[0]?.[3] as { societyLearning?: Record<string, unknown>; capabilityPlane?: Record<string, unknown> };
    expect(options.societyLearning).toEqual({ enabled: false });
    expect(options.capabilityPlane).toEqual({ enabled: false });
  });

  it("wires societyLearning.survivalPressure as a single-variable ablation when configured", async () => {
    runSocietyMock.mockClear();
    await runSocietyTask(task, {
      runner,
      provider,
      config: { survivalPressure: { carryingCapacity: 2 } }
    });
    const options = runSocietyMock.mock.calls[0]?.[3] as { societyLearning?: Record<string, unknown>; capabilityPlane?: Record<string, unknown> };
    expect(options.societyLearning).toEqual({
      enabled: true,
      applyRoleOptimization: false,
      applyToolNeed: false,
      applySpecialization: false,
      survivalPressure: { enabled: true, carryingCapacity: 2 }
    });
    // The capability plane is off in both arms, so the arms do not differ in it.
    expect(options.capabilityPlane).toEqual({ enabled: false });
  });
});

describe("runSocietyTask — society clocks sized for agent-loop members", () => {
  it("passes harness clocks, not core's one-call defaults (60 s run, 180 s subtask)", async () => {
    runSocietyMock.mockClear();
    await runSocietyTask(task, { runner, provider, config: {} });
    const options = runSocietyMock.mock.calls[0]?.[3] as { termination?: Record<string, unknown> };
    expect(options.termination).toEqual({
      maxWallClockMs: HARNESS_SOCIETY_MAX_WALL_CLOCK_MS,
      perSubtaskMs: HARNESS_SOCIETY_PER_SUBTASK_MS
    });
    expect(HARNESS_SOCIETY_MAX_WALL_CLOCK_MS).toBeGreaterThan(60_000);
    expect(HARNESS_SOCIETY_PER_SUBTASK_MS).toBeGreaterThan(180_000);
  });

  it("defaults a member's deadline to the run clock, also when a profile sets only the run clock", async () => {
    // Core gives a member min(perSubtaskMs, remaining run time). With equal clocks a member's deadline comes only
    // when the run's does, so core never dispatches a second member beside one that timed out and still runs.
    expect(HARNESS_SOCIETY_PER_SUBTASK_MS).toBe(HARNESS_SOCIETY_MAX_WALL_CLOCK_MS);
    runSocietyMock.mockClear();
    await runSocietyTask(task, { runner, provider, config: { maxWallClockMs: 5_000 } });
    const options = runSocietyMock.mock.calls[0]?.[3] as { termination?: Record<string, unknown> };
    expect(options.termination).toEqual({ maxWallClockMs: 5_000, perSubtaskMs: 5_000 });
  });

  it("rethrows a society failure that is not this task's abort", async () => {
    runSocietyMock.mockRejectedValueOnce(new Error("decomposition exploded"));
    await expect(runSocietyTask(task, { runner, provider, config: {} })).rejects.toThrow(/decomposition exploded/);
    const controller = new AbortController();
    runSocietyMock.mockRejectedValueOnce(new Error("decomposition exploded"));
    await expect(runSocietyTask({ ...task, signal: controller.signal }, { runner, provider, config: {} })).rejects.toThrow(/decomposition exploded/);
  });

  it("an aborted task with no recoverable snapshot still resolves canceled", async () => {
    const controller = new AbortController();
    controller.abort(new Error("bench timeout"));
    runSocietyMock.mockRejectedValueOnce(Object.assign(new Error("bench timeout"), { name: "AbortError" }));
    const result = await runSocietyTask({ ...task, signal: controller.signal }, { runner, provider, config: {} });
    expect(result.status).toBe("canceled");
    expect(result.output).toBe("");
    expect(result.error).toBe("society aborted: bench timeout");
  });

  it("lets the profile override both clocks", async () => {
    runSocietyMock.mockClear();
    await runSocietyTask(task, { runner, provider, config: { maxWallClockMs: 5_000, perSubtaskMs: 2_000 } });
    const options = runSocietyMock.mock.calls[0]?.[3] as { termination?: Record<string, unknown> };
    expect(options.termination).toEqual({ maxWallClockMs: 5_000, perSubtaskMs: 2_000 });
  });

  it("threads the task's AbortSignal into the society", async () => {
    runSocietyMock.mockClear();
    const controller = new AbortController();
    await runSocietyTask({ ...task, signal: controller.signal }, { runner, provider, config: {} });
    const options = runSocietyMock.mock.calls[0]?.[3] as { signal?: AbortSignal };
    expect(options.signal).toBe(controller.signal);
  });
});

describe("runSocietyTask — a peer-review round only where the owner can revise from the reply", () => {
  it("passes maxPeerRounds only with a revision executor wired, and labels a round it does not run", async () => {
    runSocietyMock.mockClear();
    const withheld = await runSocietyTask(task, { runner, provider, config: { maxPeerRounds: 1 } });
    const withheldOptions = runSocietyMock.mock.calls[0]?.[3] as Record<string, unknown> | undefined;
    expect(withheldOptions).not.toHaveProperty("maxPeerRounds");
    expect(withheldOptions).not.toHaveProperty("peerReviewExecutorRevision");
    expect((withheld.transcriptRef as { peerReview?: unknown }).peerReview).toEqual({
      type: "society-peer-review-not-run",
      reason: "noRevisionExecutor",
      maxPeerRounds: 1
    });

    runSocietyMock.mockClear();
    const wired = await runSocietyTask(task, { runner, provider, config: { maxPeerRounds: 1 }, peerReviewExecutorRevision: true });
    const wiredOptions = runSocietyMock.mock.calls[0]?.[3] as Record<string, unknown> | undefined;
    expect(wiredOptions).toMatchObject({ maxPeerRounds: 1, peerReviewExecutorRevision: true });
    expect(wired.transcriptRef).not.toHaveProperty("peerReview");
  });
});

describe("runSocietyTask — members working at the same time (maxConcurrentSubtasks)", () => {
  it("passes society.maxConcurrentSubtasks to runSociety, and leaves core's default (1) alone when it is unset", async () => {
    runSocietyMock.mockClear();
    await runSocietyTask(task, { runner, provider, config: { maxConcurrentSubtasks: 3 } });
    expect(runSocietyMock.mock.calls[0]?.[3]).toMatchObject({ maxConcurrentSubtasks: 3 });
    runSocietyMock.mockClear();
    await runSocietyTask(task, { runner, provider, config: {} });
    expect(runSocietyMock.mock.calls[0]?.[3]).not.toHaveProperty("maxConcurrentSubtasks");
  });

  it("createHarnessAgent hands a society profile's maxConcurrentSubtasks to runSociety", async () => {
    runSocietyMock.mockClear();
    const handle = createHarnessAgent({ profile: { ...leanProfile(), id: "society-parallel", society: { maxConcurrentSubtasks: 2 } }, provider, sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "parallel", goal: "do the thing" });
    expect(result.status).toBe("completed");
    expect(runSocietyMock.mock.calls[0]?.[3]).toMatchObject({ maxConcurrentSubtasks: 2 });
  });
});

describe("runSocietyTask — the society's call meter over a generate-only layer", () => {
  it("keeps an internal call on the layer's generate, while the meter's own stream() still streams for a main turn", async () => {
    const request: ModelRequest = { agent: { id: "society", name: "Society", instructions: "", model: "layered" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] };
    const layered = () => {
      const calls: ("generate" | "stream")[] = [];
      let layerCalls = 0;
      const transport: ModelProvider = {
        id: "layered",
        supports: ["text"],
        async generate() { calls.push("generate"); return { content: "answer" }; },
        async *stream() {
          calls.push("stream");
          yield { kind: "model.stream.completed" as const, response: { content: "answer" } };
        }
      };
      // A caller's layer that replaces only generate and inherits stream.
      const layer = Object.create(transport, {
        generate: { value: (input: ModelRequest) => { layerCalls += 1; return transport.generate(input); } }
      }) as ModelProvider;
      return { layer, calls, layerCalls: () => layerCalls };
    };
    // The meter runSocietyTask hands runSociety as its worker provider when the result reports the society's own usage.
    const meterOver = async (layer: ModelProvider): Promise<ModelProvider> => {
      runSocietyMock.mockClear();
      await runSocietyTask(task, { runner, provider: layer, societyOwnUsage: true, config: {} });
      const meter = (runSocietyMock.mock.calls[0]?.[3] as { workerProvider: ModelProvider }).workerProvider;
      expect(meter).not.toBe(layer);
      return meter;
    };

    const internal = layered();
    const wrapped = await meterOver(internal.layer);
    expect(wrapped.stream).toBeTypeOf("function");
    expect((await generateViaStream(wrapped, request)).content).toBe("answer");
    expect(internal.calls).toEqual(["generate"]);
    expect(internal.layerCalls()).toBe(1);

    const main = layered();
    const streamed = await meterOver(main.layer);
    expect((await collectModelStream(streamed.stream!(request))).content).toBe("answer");
    expect(main.calls).toEqual(["stream"]);
    expect(main.layerCalls()).toBe(0);
  });
});
