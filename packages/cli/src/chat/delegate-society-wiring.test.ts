/**
 * delegate-society-wiring.test — proves chat's direct `delegate_to_society` is COOPERATIVE:
 *
 *  (a) MEMBERS ACT — the constructed tool passes a workerExecutor built from
 *      `createToolCapableSocietyMemberRunner`: an injected fake ToolCapableMemberRuntime records
 *      each member run and the READ-ONLY tool set the member agent was given.
 *  (b) LIVE TREE — engine stream events are folded into `SocietyTree` snapshots delivered to an
 *      injected onSocietyTree collector (agents seated, tool calls counted, final answer stamped).
 *  (c) FALLBACK + MESH — unwired execution stays text-only (previous behavior) yet still runs the
 *      mesh; attach-later binding flips the SAME tool instance cooperative on the next call.
 *
 * Deterministic: mock emergence/decomposition, recorded worker, injected clock/idGen. No network.
 */
import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  createRecordedWorkerProvider,
  DELEGATE_SOCIETY_TOOL_NAME,
  withBuiltInToolIdentity,
  type AgentSpec,
  type JsonValue,
  type ModelProvider,
  type RunInput,
  type RunOutput,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import type { SocietyTree } from "../society/contract.js";
import type { SocietyMemberToolEvent, ToolCapableMemberRuntime } from "../society/tool-member-runner.js";
import {
  createCooperativeDelegateSocietyTool,
  createDelegateSocietyWiring,
  resolveDelegateSocietyMaxConcurrentSubtasks,
} from "./delegate-society-wiring.js";
import { createSocietyLaneTree, createSocietyLaneTreeHooks } from "./society-lane-tree.js";
import { DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE, isTaskTreeOrchestrationRequest } from "./approval-orchestration.js";

import { runAsBackgroundLane } from "./reduced-run-stop.js";
import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";

const CTX = {} as unknown as ToolExecutionContext;

/** The controller identity a lane is stamped with, so it traces to its turn across a `/resume`. */
const LANE_ORIGIN = { sessionId: "sess-lanes", durableRunRecordId: "rec-1", controllerRunId: "tui-controller-1" };

/** Success-criteria tokens of COMPOSITE_TASK must appear in member artifacts (engine success gate). */
const COMPOSITE_TASK = "build auth module";

function makeDecomposition(): ModelProvider {
  return createMockDecompositionProvider([
    { id: "subtask-1", objective: "research the problem", role: "researcher", dependsOn: [], successCriterion: "research done" },
    { id: "subtask-2", objective: "implement the solution", role: "implementer", dependsOn: [], successCriterion: "implementation done" },
  ]);
}

function makeWorker(): ModelProvider {
  return createRecordedWorkerProvider([
    { subtaskId: "subtask-1", response: "TEXT-ONLY build auth module — research artifact" },
    { subtaskId: "subtask-2", response: "TEXT-ONLY build auth module — implementation artifact" },
  ]);
}

interface RecordedMemberRun {
  readonly agentTools: readonly string[];
  readonly input: RunInput;
}

function makeFakeMemberRuntime(runs: RecordedMemberRun[]): ToolCapableMemberRuntime {
  return {
    async run(agent, input, options): Promise<RunOutput> {
      runs.push({ agentTools: agent.tools ?? [], input });
      const toolResult: ToolResult = { id: `tr-${runs.length}`, name: "file_search", ok: true, content: { hits: 1 } };
      await options?.onToolResult?.(toolResult);
      return {
        id: `run-${runs.length}`,
        agentId: agent.id,
        sessionId: input.sessionId ?? "s",
        content: "MEMBER-RAN build auth module — grounded artifact",
        messages: [],
        toolResults: [toolResult],
        learningItems: [],
        memoriesWritten: [],
        traceId: `trace-${runs.length}`,
      };
    },
  };
}

const READ_ONLY_TOOL = {
  name: "file_search",
  description: "read-only search",
  inputSchema: { type: "object" },
  // Omega's own file_search carries the built-in identity; a member takes no bare read-only claim.
  annotations: withBuiltInToolIdentity("file_search", { readOnly: true }),
  execute: async () => ({}) as JsonValue,
} as ToolDefinition;

const WRITE_TOOL = {
  name: "file_write",
  description: "mutating write",
  inputSchema: { type: "object" },
  annotations: { readOnly: false },
  execute: async () => ({}) as JsonValue,
} as ToolDefinition;

const BASE_AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "base",
  model: "recorded-worker-provider",
  tools: [READ_ONLY_TOOL.name, WRITE_TOOL.name],
};

function makeClock(startMs = 1_700_000_000_000): () => number {
  let tick = 0;
  return () => startMs + (tick += 1);
}

function makeIdGen(): () => string {
  let seq = 0;
  return () => `coop-${++seq}`;
}

function asRecord(value: JsonValue): Record<string, JsonValue> {
  expect(typeof value === "object" && value !== null && !Array.isArray(value)).toBe(true);
  return value as Record<string, JsonValue>;
}

function makeTool(wiring?: ReturnType<typeof createDelegateSocietyWiring>): ToolDefinition {
  return createCooperativeDelegateSocietyTool({
    provider: makeWorker(),
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: makeDecomposition(),
    ...(wiring !== undefined ? { wiring } : {}),
    clock: makeClock(),
    idGen: makeIdGen(),
  });
}

describe("cooperative delegate_to_society wiring", () => {
  it("reserves parent finalization capacity in the actual delegate tool binding", async () => {
    const wiring = createDelegateSocietyWiring();
    const turn = createTurnToolCallBudget(32);
    turn.claim(2); // root status and delegation
    const runs: RecordedMemberRun[] = [];
    const memberRuntime = makeFakeMemberRuntime(runs);
    wiring.attachMemberBinding({
      runtime: {
        async run(agent, input, options) {
          expect(options?.toolCallBudget).toBeDefined();
          options!.toolCallBudget!.claim(32);
          return memberRuntime.run(agent, input, options);
        },
      },
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "reserved-delegate",
      workspaceId: "workspace",
      toolCallBudget: turn,
    });
    await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(turn.snapshot()).toMatchObject({ admitted: 24, remaining: 8 });
    expect(turn.claim(9)).toEqual({ admitted: 8, remaining: 0 });
    expect(turn.snapshot().admitted).toBe(32);
  });

  it("runs members through the read-only tool-capable runner once a member binding is attached", async () => {
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL, WRITE_TOOL],
      sessionId: "sess-1",
      workspaceId: "ws-1",
    });
    const tool = makeTool(wiring);
    expect(tool.name).toBe(DELEGATE_SOCIETY_TOOL_NAME);

    const result = asRecord(await tool.execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(true);
    // Both decomposed subtasks executed through the injected runtime — members ACT, not just talk.
    expect(runs.length).toBeGreaterThanOrEqual(2);
    // The runner scoped the member agent to READ-ONLY tools: the write tool never reaches a member.
    for (const run of runs) {
      expect(run.agentTools).toContain(READ_ONLY_TOOL.name);
      expect(run.agentTools).not.toContain(WRITE_TOOL.name);
    }
    // The member artifact (produced via the fake runtime) rolled up into the merged answer.
    expect(String(result["mergedArtifact"])).toContain("MEMBER-RAN");
    // Mesh is enabled for the direct tool — the result carries the bus stats.
    expect(result["mesh"]).toBeDefined();
  });

  it("allows a background lane to delegate one bounded society while keeping members read-only", async () => {
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL, WRITE_TOOL],
      sessionId: "sess-nested",
      workspaceId: "ws-nested",
    });

    const result = asRecord(await runAsBackgroundLane(() => makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX)));
    expect(result["ok"]).toBe(true);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    for (const run of runs) {
      expect(run.agentTools).toEqual([READ_ONLY_TOOL.name]);
    }
  });

  it("streams live SocietyTree snapshots (agents, member tool calls, final) to the attached sink", async () => {
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-2",
      workspaceId: "ws-2",
    });
    const trees: SocietyTree[] = [];
    wiring.attachSocietyTreeSink((tree) => trees.push(tree));
    const memberToolEvents: SocietyMemberToolEvent[] = [];
    wiring.attachMemberToolResultSink((event) => memberToolEvents.push(event));

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(true);

    expect(trees.length).toBeGreaterThan(0);
    const last = trees[trees.length - 1]!;
    expect(last.rootId).toBeDefined();
    // Both subtasks actually ran through the runner; the engine may seat them on ONE member
    // (contract-net can award both to the same candidate), so assert runs, not distinct rows.
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(last.totalAgents).toBeGreaterThanOrEqual(1);
    // Each fake member run reported one tool call → agent.tool events folded into the tree count.
    expect(last.totalTools).toBeGreaterThanOrEqual(2);
    // The final merged artifact was stamped onto the tree at completion.
    expect(last.final).toContain("MEMBER-RAN");
    // Every member finished — no row left dangling as "running".
    for (const node of last.nodes.values()) {
      for (const agent of node.agents) expect(agent.status).not.toBe("running");
    }
    // The external member-tool sink received the same per-member tool results.
    expect(memberToolEvents.length).toBeGreaterThanOrEqual(2);
    expect(memberToolEvents[0]!.result.name).toBe("file_search");
  });

  it("falls back to text-only members when unwired, and binds attach-later on the SAME tool instance", async () => {
    const wiring = createDelegateSocietyWiring();
    const tool = makeTool(wiring);

    // Before attachment: previous behavior — the recorded worker provider answers, no runner runs.
    const before = asRecord(await tool.execute({ task: COMPOSITE_TASK }, CTX));
    expect(before["ok"]).toBe(true);
    expect(String(before["mergedArtifact"])).toContain("TEXT-ONLY");

    // Attach after construction (the omega runtime exists only later) — next call is cooperative.
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-3",
      workspaceId: "ws-3",
    });
    const after = asRecord(await tool.execute({ task: COMPOSITE_TASK }, CTX));
    expect(after["ok"]).toBe(true);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(String(after["mergedArtifact"])).toContain("MEMBER-RAN");
  });

  it("keeps the parallel-wave bound on the shared core fan-out contract: default 4, env-override, fail-closed", () => {
    // The width is single-sourced from core `fan-out-limits.ts` — the SAME contract the managed
    // agent loop and os-daemon derive from — so the TUI can never promise a width the product
    // cannot run. An operator override widens within the shared ceiling; an invalid one is a loud
    // error naming the knob, never a silent clamp.
    expect(resolveDelegateSocietyMaxConcurrentSubtasks({})).toBe(4);
    expect(resolveDelegateSocietyMaxConcurrentSubtasks({ OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "1" })).toBe(1);
    expect(resolveDelegateSocietyMaxConcurrentSubtasks({ OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "16" })).toBe(16);
    expect(resolveDelegateSocietyMaxConcurrentSubtasks({ OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "32" })).toBe(32);
    expect(() => resolveDelegateSocietyMaxConcurrentSubtasks({ OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "33" }))
      .toThrowError(/OMEGA_SOCIETY_FAN_OUT_CONCURRENCY/u);
    expect(() => resolveDelegateSocietyMaxConcurrentSubtasks({ OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "wide" }))
      .toThrowError(RangeError);
  });

  it("gates a CONVERSATIONAL task: returns the gate error without running any society machinery", async () => {
    // DEFECT A: the tool stays MOUNTED (name/schema attestations key on it) but a conversational
    // turn must never start a society — the SAME floor the routed fan-out applies.
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-gate",
      workspaceId: "ws-gate",
    });
    const trees: SocietyTree[] = [];
    wiring.attachSocietyTreeSink((tree) => trees.push(tree));
    const tool = makeTool(wiring);
    expect(tool.name).toBe(DELEGATE_SOCIETY_TOOL_NAME); // still mounted — only execution is gated

    const result = asRecord(await tool.execute({ task: "What happened?" }, CTX));
    expect(result["ok"]).toBe(false);
    expect(String(result["error"])).toContain("conversational turn");
    // No member ever ran, and no tree stream was emitted — the society machinery never engaged.
    expect(runs).toHaveLength(0);
    expect(trees).toHaveLength(0);
  });

  it("forwards the attached interrupt signal into the engine — an aborted turn aborts the whole society", async () => {
    // Esc/Ctrl-C on the turn must cancel the delegated society (all member lanes), not just detach
    // the UI. The wiring carries the turn's signal per execution; the engine aborts before any member runs.
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-abort",
      workspaceId: "ws-abort",
    });
    const trees: SocietyTree[] = [];
    wiring.attachSocietyTreeSink((tree) => trees.push(tree));
    const controller = new AbortController();
    controller.abort(); // the turn was interrupted before this execution reached the engine
    wiring.attachSignal(() => controller.signal);

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(false);
    expect(String(result["error"] ?? result["message"] ?? "")).toMatch(/abort/i);
    // No member ever ran and no live tree was emitted — the society machinery aborted at the door.
    expect(runs).toHaveLength(0);
    expect(trees).toHaveLength(0);
  });

  it("lets a genuinely DECOMPOSABLE task through the gate and runs the society as before", async () => {
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-work",
      workspaceId: "ws-work",
    });

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(true);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(String(result["mergedArtifact"])).toContain("MEMBER-RAN");
  });

  it("an unattached signal leaves the previous behavior unchanged (society runs to completion)", async () => {
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-nosig",
      workspaceId: "ws-nosig",
    });

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(true);
    expect(runs.length).toBeGreaterThanOrEqual(2);
  });

  it("records the run's node and member lanes into the attached LOCAL lane tree", async () => {
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-lanes",
      workspaceId: "ws-lanes",
    });
    const laneTree = createSocietyLaneTree();
    wiring.attachTaskTreeHooks(() => createSocietyLaneTreeHooks(laneTree, () => LANE_ORIGIN));

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));
    expect(result["ok"]).toBe(true);

    const summary = laneTree.summary();
    expect(summary.nodes).toBeGreaterThanOrEqual(1);
    expect(summary.members).toBeGreaterThanOrEqual(2);
    // Every lane the engine opened also settled, and nothing was swallowed.
    expect(summary.running).toBe(0);
    expect(summary.succeeded).toBe(summary.total);
    expect(summary.degraded).toBe(false);
    // Members hang off a node lane, not off nothing — this is a TREE, not a flat list.
    const rows = laneTree.rows();
    expect(rows[0]?.indent).toBe(0);
    expect(rows.some((row) => row.lane.kind === "member" && row.indent > 0)).toBe(true);
    // Lanes carry the turn identity, so they still trace to their turn after a /resume.
    expect(laneTree.lanes().every((lane) => lane.origin?.controllerRunId === LANE_ORIGIN.controllerRunId)).toBe(true);
  });

  it("terminalizes lanes as canceled when the turn aborts mid-run, with no unhandled rejection", async () => {
    // Esc mid-society: the engine's abort path fires afterNode with outcome "canceled". The hooks must
    // record that terminal state rather than leaving lanes forever "running" — and must not throw while
    // doing it, which on the abort path would convert a clean cancel into an unhandled rejection.
    const wiring = createDelegateSocietyWiring();
    const controller = new AbortController();
    const runs: RecordedMemberRun[] = [];
    const runtime = makeFakeMemberRuntime(runs);
    wiring.attachMemberBinding({
      // Abort once the first member is already in flight, so node lanes are open when the abort lands.
      runtime: { run: async (agent, input, options) => { controller.abort(); return runtime.run(agent, input, options); } },
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-cancel",
      workspaceId: "ws-cancel",
    });
    wiring.attachSignal(() => controller.signal);
    const laneTree = createSocietyLaneTree();
    wiring.attachTaskTreeHooks(() => createSocietyLaneTreeHooks(laneTree));

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => { rejections.push(reason); };
    process.on("unhandledRejection", onRejection);
    try {
      await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("unhandledRejection", onRejection);
    }

    expect(rejections).toHaveLength(0);
    const summary = laneTree.summary();
    expect(summary.total).toBeGreaterThan(0);
    // Esc terminalizes the tree: no lane is left dangling in "running".
    expect(summary.running).toBe(0);
    expect(summary.canceled).toBeGreaterThan(0);
    expect(summary.degraded).toBe(false);
  });

  it("FAILS OPEN: a lane store that throws degrades the tree but never the delegation", async () => {
    // The INVERSION vs. the managed adapter. Core documents these hooks as fail-closed — a throwing
    // beforeNode rejects the whole tree run. A local convenience view must not inherit that power, or a
    // bookkeeping bug would kill delegations that work today.
    const wiring = createDelegateSocietyWiring();
    const runs: RecordedMemberRun[] = [];
    wiring.attachMemberBinding({
      runtime: makeFakeMemberRuntime(runs),
      baseAgent: BASE_AGENT,
      tools: [READ_ONLY_TOOL],
      sessionId: "sess-failopen",
      workspaceId: "ws-failopen",
    });
    const exploding = {
      ...createSocietyLaneTree(),
      openNode() { throw new Error("lane store exploded"); },
      openMemberTask() { throw new Error("lane store exploded"); },
      settleNode() { throw new Error("lane store exploded"); },
      settleMemberTask() { throw new Error("lane store exploded"); },
    };
    wiring.attachTaskTreeHooks(() => createSocietyLaneTreeHooks(exploding));

    const result = asRecord(await makeTool(wiring).execute({ task: COMPOSITE_TASK }, CTX));

    // The delegation is byte-for-byte the one that runs with no lane tree attached at all.
    expect(result["ok"]).toBe(true);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(String(result["mergedArtifact"])).toContain("MEMBER-RAN");
    // The tree says it is under-reporting rather than pretending it recorded everything.
    expect(exploding.summary().degraded).toBe(true);
    expect(exploding.degradedReason()).toContain("lane store exploded");
  });
});

describe("cooperative delegate_to_society approval identity", () => {
  it("asks at the default threshold and carries the provenance chat's orchestration card recognises", () => {
    const tool = makeTool();
    expect(tool.annotations?.risk).toBe("high");
    expect(tool.annotations?.provenance).toEqual({ kind: "local", source: DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE });
    expect(isTaskTreeOrchestrationRequest({
      id: "a", toolName: tool.name, callId: "c", arguments: { task: "audit" }, reason: "risk",
      ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
    })).toBe(true);
  });
});
