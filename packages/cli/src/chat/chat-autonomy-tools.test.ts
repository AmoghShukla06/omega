import { describe, expect, it } from "vitest";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolDefinition, ToolResult } from "@omega/core";
import { createChatAutonomyTools } from "./chat-autonomy-tools.js";
import { createSocietyLaneTree, createSocietyLaneTreeHooks } from "./society-lane-tree.js";
import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";
import { delegatedToolCallBudget } from "./delegated-tool-call-budget.js";
import { CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL } from "./background-task-origin.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import type { BackgroundTaskToolStartSpec } from "./background-task-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "./task-tree-tool.js";
import { CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL } from "./task-tree-receipts-tool.js";
import { renderToolResultCard, toToolResultRecord } from "./stream-records.js";
import { runChatCommandTurnRuntime } from "../chat-command/run-turn.js";
import { EMPTY_BRAIN_RECALL, type BrainContribution, type SocietyBrain } from "../society/brain.js";
import type { SocietyTree } from "../society/contract.js";
import { SOCIETY_ELASTIC_WHOLE_TASK_NOTE, type ElasticMemberRunnerInput } from "../society/elastic-turn.js";
import type { ElasticMemberToolEvent, SocietyMemberToolEvent } from "../society/tool-member-runner.js";
import { SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP, SOCIETY_PLAN_SUBSTITUTED_NOTE } from "../society/society-turn.js";

function fakeModel(responseText: string): ModelProvider {
  return {
    id: "fake-autonomy-planner",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      return { content: responseText };
    },
  };
}

/**
 * The society's planner is the chat model unless one is set: answer its planning request with a two-lane plan,
 * so the society runs a plan (a model that answers it with prose gets the runtime's fallback lanes, a partial
 * run the turn reports as `planSubstituted`).
 */
function withSocietyPlan(provider: ModelProvider): ModelProvider {
  return {
    ...provider,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if ((request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner")) {
        await provider.generate(request); // the wrapped model still sees (and may record) the planning prompt
        return { content: JSON.stringify({ mode: "society", subtasks: [
          { id: "research", objective: "Gather the task-tree evidence", role: "explore", dependsOn: [], successCriterion: "evidence gathered" },
          { id: "integrate", objective: "Join the evidence into one answer", role: "package", dependsOn: ["research"], successCriterion: "one answer" },
        ], chainReason: "The answer joins the gathered evidence, so it waits for it." }) };
      }
      return provider.generate(request);
    },
  };
}

function recordingModel(
  id: string,
  responseText: string,
  calls: string[],
): ModelProvider {
  return {
    id,
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      calls.push(id);
      return { content: responseText };
    },
  };
}

const TREE_RESPONSE = JSON.stringify({
  mode: "tree",
  rationale: "One read-only lane can inspect the existing seams.",
  nodes: [
    {
      id: "inspect",
      title: "Inspect seams",
      objective: "Inspect reusable chat seams.",
      role: "researcher",
      dependsOn: [],
      successCriteria: ["Reusable seams are identified."],
      expectedEvidence: ["file references"],
    },
    {
      id: "integrate",
      title: "Integrate findings",
      objective: "Integrate the inspection result into the main turn.",
      role: "integrator",
      dependsOn: ["inspect"],
      successCriteria: ["The main turn waits for inspection receipts."],
      expectedEvidence: ["background task receipt"],
    },
  ],
});

const TASK_TREE_TOOL_ACCESS_TASK = "Wire classic task-tree elastic tools.";

const INSPECT_NODE = {
  id: "inspect",
  title: "Inspect seams",
  objective: "Inspect reusable chat seams.",
  role: "researcher",
  lane: "researcher",
  dependsOn: [],
  successCriteria: ["Reusable seams are identified."],
  expectedEvidence: ["file references"],
};

const INTEGRATE_NODE = {
  id: "integrate",
  title: "Integrate findings",
  objective: "Integrate the inspection result into the main turn.",
  role: "integrator",
  lane: "society",
  dependsOn: ["inspect"],
  successCriteria: ["The main turn waits for inspection receipts."],
  expectedEvidence: ["background task receipt"],
};

const TOOL_ACCESS_DISPATCH = {
  ok: true,
  protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  mode: "tree",
  task: TASK_TREE_TOOL_ACCESS_TASK,
  rationale: "One background lane feeds a society integration lane.",
  startedCount: 1,
  nodes: [INSPECT_NODE, INTEGRATE_NODE],
} satisfies JsonObject;

const INSPECT_ORIGIN = {
  protocol: CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL,
  source: "dispatch_task_tree",
  rootTask: TASK_TREE_TOOL_ACCESS_TASK,
  planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  node: INSPECT_NODE,
} as const;

const DONE_INSPECT_TASK: ChatBackgroundTask = {
  id: "bg-inspect",
  target: "researcher",
  task: INSPECT_NODE.objective,
  status: "done",
  startedAt: "2026-06-29T00:00:00.000Z",
  completedAt: "2026-06-29T00:00:01.000Z",
  carriedTurns: 0,
  promise: Promise.resolve(),
  result: "inspection artifact",
  artifact: {
    id: "artifact-bg-inspect",
    taskId: "bg-inspect",
    agent: "researcher",
    scope: "read-only",
    task: INSPECT_NODE.objective,
    result: "inspection artifact",
    createdAt: "2026-06-29T00:00:01.000Z",
    carriedTurns: 0,
    origin: INSPECT_ORIGIN,
  },
  origin: INSPECT_ORIGIN,
};

describe("chat autonomy tools", () => {
  it("keeps background, dispatch, and inspection tools behind one runtime attachment point", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const waits: number[] = [];
    const autonomy = createChatAutonomyTools({ provider: fakeModel(TREE_RESPONSE) });
    const tools = new Map(autonomy.tools.map((tool) => [tool.name, tool]));

    expect([...tools.keys()]).toEqual([
      "start_background_task",
      "request_background_merge",
      "dispatch_task_tree",
      "run_task_tree",
      "task_tree_receipts",
      "inspect_task_tree",
      "drive_task_tree",
      "continue_task_tree",
      "advance_task_tree",
      "run_task_tree_society",
      "run_task_tree_direct",
      "run_task_tree_elastic",
      "inspect_background_tasks",
      "continue_background_task",
    ]);

    await expect(tools.get("start_background_task")?.execute({ task: "Inspect seams" }, {} as never)).resolves.toMatchObject({
      ok: false,
      reason: "background_runtime_not_ready",
    });
    await expect(tools.get("request_background_merge")?.execute({ id: "bg-1" }, {} as never)).resolves.toMatchObject({
      ok: false,
      reason: "background_runtime_not_ready",
    });

    autonomy.attachBackgroundRuntime({
      getBackgroundTasks: () => [],
      waitForRunningBackgroundTasks: async (maxMs) => {
        waits.push(maxMs);
      },
      prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async (spec) => {
        starts.push(spec);
        return {
          ok: true,
          id: `bg-${starts.length}`,
          agent: spec.agentId,
          task: spec.task,
          status: "running",
        };
      },
      recordTaskTreeNodeArtifact: async () => ({
        ok: true,
        taskId: "bg-node-artifact",
        artifactId: "artifact-bg-node-artifact",
        inspectCommand: "/task bg-node-artifact",
      }),
    });

    await expect(tools.get("start_background_task")?.execute({ agent: "researcher", task: "Inspect seams" }, {} as never)).resolves.toMatchObject({
      ok: true,
      id: "bg-1",
    });

    await expect(tools.get("inspect_background_tasks")?.execute({ waitMs: 200 }, {} as never)).resolves.toMatchObject({
      ok: true,
      mode: "list",
      counts: { total: 0 },
    });
    expect(waits).toEqual([200]);

    await expect(tools.get("task_tree_receipts")?.execute({}, {} as never)).resolves.toMatchObject({
      ok: true,
      mode: "list",
      count: 0,
    });

    const dispatch = await tools.get("dispatch_task_tree")?.execute({ task: "Wire chat autonomy." }, {} as never) as JsonObject | undefined;
    expect(dispatch).toMatchObject({
      ok: true,
      mode: "tree",
      startedCount: 1,
      executionCapabilities: {
        taskTreeCoreReady: true,
        threeLaneToolsReady: true,
        advanceToolReady: true,
        routes: {
          background: { available: true },
          direct: { available: true },
          elastic: { available: true },
          society: { available: true },
        },
      },
    });
    expect(starts.map((start) => start.agentId)).toEqual(["researcher", "researcher"]);
    expect(starts[1]?.origin).toMatchObject({
      source: "dispatch_task_tree",
      node: { id: "inspect", lane: "researcher" },
    });

    autonomy.attachTaskTreeReceipts(() => [{
      id: "receipt-1",
      protocol: CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL,
      tool: "dispatch_task_tree",
      createdAt: "2026-06-29T00:00:00.000Z",
      turn: 1,
      runId: "run-1",
      task: "Wire chat autonomy.",
      nodeCount: 2,
      receipt: dispatch!,
    }]);
    await expect(tools.get("inspect_task_tree")?.execute({ latest: true }, {} as never)).resolves.toMatchObject({
      ok: true,
      mode: "status",
      counts: { total: 2, ready: 1, waiting: 1 },
      readyBackgroundNodes: [{ id: "inspect" }],
    });
    await expect(tools.get("advance_task_tree")?.execute({ latest: true, route: "background" }, {} as never)).resolves.toMatchObject({
      ok: true,
      phase: "background",
      result: { startedCount: 1 },
    });
    await expect(tools.get("continue_task_tree")?.execute({}, {} as never)).resolves.toMatchObject({
      ok: true,
      selector: { latest: true },
      startedCount: 1,
    });
    expect(starts.map((start) => start.agentId)).toEqual(["researcher", "researcher", "researcher", "researcher"]);
  });

  it("uses the current provider when task-tree tools execute after a provider switch", async () => {
    const calls: string[] = [];
    const firstProvider = recordingModel("provider-a", TREE_RESPONSE, calls);
    const secondProvider = recordingModel("provider-b", TREE_RESPONSE, calls);
    let currentProvider = firstProvider;
    const autonomy = createChatAutonomyTools({
      provider: firstProvider,
      getProvider: () => currentProvider,
    });
    const tools = new Map(autonomy.tools.map((tool) => [tool.name, tool]));
    autonomy.attachBackgroundRuntime({
      getBackgroundTasks: () => [],
      waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async (spec) => ({
        ok: true,
        id: "bg-switched",
        agent: spec.agentId,
        task: spec.task,
        status: "running",
      }),
      recordTaskTreeNodeArtifact: async () => ({
        ok: true,
        taskId: "bg-node-artifact",
        artifactId: "artifact-bg-node-artifact",
        inspectCommand: "/task bg-node-artifact",
      }),
    });

    currentProvider = secondProvider;
    await expect(tools.get("dispatch_task_tree")?.execute({ task: "Use switched provider." }, {} as never)).resolves.toMatchObject({
      ok: true,
      mode: "tree",
    });

    expect(calls).toEqual(["provider-b"]);
  });

  it("passes the tool-capable elastic member runner into task-tree elastic tools", async () => {
    const memberInputs: ElasticMemberRunnerInput[] = [];
    const toolEvents: ElasticMemberToolEvent[] = [];
    const elasticTrees: SocietyTree[] = [];
    const contributions: BrainContribution[] = [];
    const brain: SocietyBrain = {
      dir: "test-task-tree-brain",
      shared: true,
      async recall() {
        return {
          ...EMPTY_BRAIN_RECALL,
          insights: ["UNIQUE_TASK_TREE_BRAIN_77 reuse the organism task-tree integration plan"],
          decompositions: [{ goal: "prior task-tree organism work", subtasks: ["inspect", "integrate"] }],
          toolNames: ["prior_task_tree_helper"],
        };
      },
      async contribute(contribution) {
        contributions.push(contribution);
        return { written: true };
      },
    };
    const provider: ModelProvider = {
      id: "tool-hook-provider",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        if (request.agent.id === "elastic-decomposer") {
          return { content: JSON.stringify(["search shared marker", "summarize safety"]) };
        }
        if (request.agent.id === "elastic-joiner") {
          return { content: "joined task-tree tool evidence" };
        }
        return { content: "fallback" };
      },
    };
    const autonomy = createChatAutonomyTools({
      provider,
      getElasticBrain: () => brain,
      getElasticSessionId: () => "task-tree-elastic-session",
      getElasticVerifyNode: () => async () => ({ ok: true, reason: "execution passed (bash, exit 0)" }),
      createElasticMemberRunner: (hooks) => async (input) => {
        memberInputs.push(input);
        const result: ToolResult = {
          id: `member-search-${input.unit.id}`,
          name: "file_search",
          ok: true,
          content: { marker: input.unit.id },
        };
        await hooks?.onToolResult?.({
          unitId: input.unit.id,
          subtask: input.unit.subtask,
          result,
        });
        return {
          text: `member ${input.unit.id} used file_search`,
          toolResults: [result],
        };
      },
      onElasticMemberToolResult: (event) => {
        toolEvents.push(event);
      },
      // The elastic route must feed the live tree UI (checklist / SocietyActivityPanel) just like
      // the society-delegate route — regression guard for the "receipts but no tree" bug.
      onSocietyTree: (tree) => {
        elasticTrees.push(tree);
      },
    });
    const tools = new Map(autonomy.tools.map((tool) => [tool.name, tool]));
    autonomy.attachBackgroundRuntime({
      getBackgroundTasks: () => [DONE_INSPECT_TASK],
      waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async () => ({
        ok: true,
        taskId: "bg-elastic",
        artifactId: "artifact-bg-elastic",
        inspectCommand: "/task bg-elastic",
      }),
    });

    const result = await tools.get("run_task_tree_elastic")?.execute({
      dispatch: TOOL_ACCESS_DISPATCH,
      nodeId: "integrate",
      maxMembers: 2,
      maxConcurrent: 2,
    }, {} as never) as JsonObject | undefined;

    expect(result).toMatchObject({
      ok: true,
      protocol: "omega-chat-task-elastic/v0",
      mode: "elastic",
      executes: true,
      node: { id: "integrate" },
      elasticResult: { text: "joined task-tree tool evidence" },
      nodeArtifact: { artifactId: "artifact-bg-elastic" },
    });
    expect(memberInputs).toHaveLength(2);
    // Elastic route now populates the tree UI (was starved → user saw only the raw receipt).
    expect(elasticTrees.length).toBeGreaterThan(0);
    expect(memberInputs.every((input) => input.priorKnowledge?.includes("UNIQUE_TASK_TREE_BRAIN_77") === true)).toBe(true);
    expect(memberInputs.every((input) => input.priorKnowledge?.includes("prior_task_tree_helper") === true)).toBe(true);
    expect(toolEvents.map((event) => event.result.name)).toEqual(["file_search", "file_search"]);
    expect(toolEvents.map((event) => event.subtask)).toEqual(expect.arrayContaining([
      "search shared marker",
      "summarize safety",
    ]));
    expect(contributions).toHaveLength(1);
    expect(contributions[0]).toMatchObject({
      artifact: "joined task-tree tool evidence",
      executionVerified: true,
      provenance: { source: "elastic-society-chat", sessionId: "task-tree-elastic-session" },
      decomposition: ["search shared marker", "summarize safety"],
    });
    expect(contributions[0]?.goal).toContain(TASK_TREE_TOOL_ACCESS_TASK);
    // The tool's result carries what became of the answer at the brain.
    expect((result?.["elasticResult"] as JsonObject)["brainContribution"]).toEqual({ written: true });
    // Control for lead ruling 262: the decomposer's own units ran, so no planSubstituted, and the text above (exact)
    // has no note.
    expect(result?.["elasticResult"]).not.toHaveProperty("planSubstituted");
  });

  it("runs task-tree society nodes through the shared chat society brain loop", async () => {
    const seen: string[] = [];
    const contributions: BrainContribution[] = [];
    const trees: SocietyTree[] = [];
    const societyToolEvents: SocietyMemberToolEvent[] = [];
    const societyWorkerPrompts: string[] = [];
    const brain: SocietyBrain = {
      dir: "test-task-tree-society-brain",
      shared: true,
      async recall() {
        return {
          ...EMPTY_BRAIN_RECALL,
          insights: ["UNIQUE_TASK_TREE_SOCIETY_BRAIN_88 reuse the fixed society integration pattern"],
          decompositions: [{ goal: "prior fixed society task tree", subtasks: ["researcher", "integrator"] }],
          toolNames: ["fixed_society_helper"],
        };
      },
      async contribute(contribution) {
        contributions.push(contribution);
        return { written: true };
      },
    };
    const provider: ModelProvider = withSocietyPlan({
      id: "society-brain-provider",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        seen.push(JSON.stringify(request.messages));
        if (request.agent.id === "society-synthesizer") {
          return { content: "fixed society joined task-tree evidence" };
        }
        return { content: "fixed society member used recalled task-tree context" };
      },
    });
    const autonomy = createChatAutonomyTools({
      provider,
      getSocietyBrain: () => brain,
      getSocietySessionId: () => "task-tree-society-session",
      getSocietyVerifyNode: () => async () => ({ ok: true, reason: "execution passed (bash, exit 0)" }),
      createSocietyMemberRunner: (hooks) => async (input) => {
        societyWorkerPrompts.push([
          input.objective,
          input.meshInbox,
          input.context.dependencyContext,
          input.context.recalledMemory,
        ].join("\n"));
        await hooks?.onToolResult?.({
          memberId: input.assignee,
          subtaskId: input.subtaskId,
          objective: input.objective,
          result: {
            id: "fixed-society-search",
            name: "file_search",
            ok: true,
            content: { hits: 1, files: 1 },
          },
        });
        return "fixed society member used recalled task-tree context";
      },
      onSocietyMemberToolResult: (event) => {
        societyToolEvents.push(event);
      },
      onSocietyTree: (tree) => {
        trees.push(tree);
      },
    });
    const tools = new Map(autonomy.tools.map((tool) => [tool.name, tool]));
    autonomy.attachBackgroundRuntime({
      getBackgroundTasks: () => [DONE_INSPECT_TASK],
      waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async () => ({
        ok: true,
        taskId: "bg-society",
        artifactId: "artifact-bg-society",
        inspectCommand: "/task bg-society",
      }),
    });

    const result = await tools.get("run_task_tree_society")?.execute({
      dispatch: TOOL_ACCESS_DISPATCH,
      nodeId: "integrate",
      depth: 0,
      roles: ["researcher", "integrator"],
    }, {} as never) as JsonObject | undefined;

    expect(result).toMatchObject({
      ok: true,
      protocol: "omega-chat-task-society/v0",
      mode: "society",
      executes: true,
      node: { id: "integrate" },
      delegateResult: {
        ok: true,
        protocol: "omega-chat-task-society-run/v0",
        text: expect.any(String),
        tree: { totalAgents: expect.any(Number) },
      },
      nodeArtifact: { artifactId: "artifact-bg-society" },
    });
    const prompts = seen.join(" ");
    expect(prompts).toContain("UNIQUE_TASK_TREE_SOCIETY_BRAIN_88");
    expect(prompts).toContain("fixed_society_helper");
    expect(societyWorkerPrompts.join(" ")).toContain("SHARED BRAIN PRIORS");
    expect(societyWorkerPrompts.join(" ")).toContain("UNIQUE_TASK_TREE_SOCIETY_BRAIN_88");
    expect(societyToolEvents.map((event) => event.result.name)).toContain("file_search");
    expect(societyToolEvents[0]).toMatchObject({
      memberId: expect.any(String),
      subtaskId: expect.any(String),
      objective: expect.any(String),
    });
    expect(trees.length).toBeGreaterThan(0);
    // The settled tree's `final` is the SYNTHESIZED one-answer join, not a raw member artifact:
    // society-turn.ts keeps `tree.final === result.text` ("callers settle on text"), pinned by
    // society-turn.test.ts. With 2 roles the parts are merged by the society-synthesizer agent,
    // so the tree settles on its output. (This assertion expected the member text at c987b894 and
    // has been red since introduction — verified red at c987b894 and at HEAD via worktree runs.)
    expect(trees.at(-1)?.final).toBe("fixed society joined task-tree evidence");
    expect(contributions).toHaveLength(1);
    expect(contributions[0]).toMatchObject({
      executionVerified: true,
      provenance: { source: "society-chat", sessionId: "task-tree-society-session" },
    });
    expect(contributions[0]?.goal).toContain(TASK_TREE_TOOL_ACCESS_TASK);
  });

  it("the society receipt, and its line-mode card, say an answer the execution check did not run is unverified, and why", async () => {
    const reason = "not run: this host cannot confine python/node; the answer is unverified";
    const provider: ModelProvider = {
      id: "society-unverified-provider",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return { content: "Answer:\n```python\nprint(6 * 7)\n```" };
      },
    };
    const autonomy = createChatAutonomyTools({
      provider,
      // The verdict the chat's own verifier gives a python block on a host that cannot confine it.
      getSocietyVerifyNode: () => async () => ({ ok: true, verified: false, reason }),
    });
    const tools = new Map(autonomy.tools.map((tool) => [tool.name, tool]));
    autonomy.attachBackgroundRuntime({
      getBackgroundTasks: () => [DONE_INSPECT_TASK],
      waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async () => ({ ok: true, taskId: "bg-society", artifactId: "artifact-bg-society", inspectCommand: "/task bg-society" }),
    });

    const result = await tools.get("run_task_tree_society")?.execute({
      dispatch: TOOL_ACCESS_DISPATCH,
      nodeId: "integrate",
      depth: 0,
      roles: ["integrator"],
    }, {} as never) as JsonObject;

    // Not failed: the answer is a deliverable, and the receipt says it was not checked.
    expect(result).toMatchObject({
      ok: true,
      node: { id: "integrate" },
      delegateResult: { ok: true, deliverable: true, verification: { verified: false, reason } },
    });
    expect(renderToolResultCard({ id: "society-1", name: "run_task_tree_society", ok: true, content: result }))
      .toBe(`\n  │ ↳ society node integrate\n  │   unverified — ${reason}\n  └─\n`);
    expect(toToolResultRecord({ id: "society-1", name: "run_task_tree_society", ok: true, content: result }).summary)
      .toBe(`society node integrate · unverified — ${reason}`);
    // A receipt without the field keeps the one-line card.
    const { verification: _verification, ...checked } = result.delegateResult as JsonObject;
    expect(renderToolResultCard({ id: "society-2", name: "run_task_tree_society", ok: true, content: { ...result, delegateResult: checked } }))
      .toBe("\n  │ ↳ society node integrate\n  └─\n");
  });

  it("requests governed background merge review through the shared pending-merge coordinator", async () => {
    const pending: unknown[] = [];
    const autonomy = createChatAutonomyTools({
      provider: fakeModel(TREE_RESPONSE),
      mergeCoordinator: {
        getEditStackSize: () => 3,
        setPendingBackgroundMerge: (merge) => {
          pending.push(merge);
        },
      },
    });
    const tools = new Map(autonomy.tools.map((tool) => [tool.name, tool]));
    autonomy.attachBackgroundRuntime({
      getBackgroundTasks: () => [],
      waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({
        taskId: id,
        artifactId: `artifact-${id}`,
        prompt: `Review artifact ${id}`,
      }),
      startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async () => ({
        ok: true,
        taskId: "unused",
        artifactId: "artifact-unused",
        inspectCommand: "/task unused",
      }),
    });

    await expect(tools.get("request_background_merge")?.execute({ id: "bg-merge" }, {} as never)).resolves.toMatchObject({
      ok: true,
      protocol: "omega-chat-background-merge-request/v0",
      mode: "main_governed_turn",
      taskId: "bg-merge",
      artifactId: "artifact-bg-merge",
      mergeCommand: "/merge-task bg-merge",
      mergePrompt: "Review artifact bg-merge",
    });
    expect(pending).toEqual([
      {
        taskId: "bg-merge",
        artifactId: "artifact-bg-merge",
        editStackStart: 3,
      },
    ]);
  });

  it("records ROUTED society fan-out into the same local lane tree the delegate tool writes to", async () => {
    // Route parity, end to end: chat-autonomy-tools → society-turn → run-society → engine. Without this
    // chain the routed fan-out would record lanes nowhere while the tool-invoked route recorded them —
    // the exact split already fixed once for onSocietyTree.
    const laneTree = createSocietyLaneTree();
    const autonomy = createChatAutonomyTools({
      provider: withSocietyPlan(fakeModel("society answer")),
      getSocietyTaskTreeHooks: () => createSocietyLaneTreeHooks(laneTree),
      createSocietyMemberRunner: () => async () => "routed society member artifact",
    });
    const tools = new Map(autonomy.tools.map((tool) => [tool.name, tool]));
    autonomy.attachBackgroundRuntime({
      // The society node depends on the inspect lane, so that lane must already be DONE or the tool
      // defers on dependencies and never reaches the society at all.
      getBackgroundTasks: () => [DONE_INSPECT_TASK],
      waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async () => ({
        ok: true,
        taskId: "bg-lane",
        artifactId: "artifact-bg-lane",
        inspectCommand: "/task bg-lane",
      }),
    });

    const result = await tools.get("run_task_tree_society")?.execute({
      dispatch: TOOL_ACCESS_DISPATCH,
      nodeId: "integrate",
      depth: 0,
      roles: ["researcher", "integrator"],
    }, {} as never) as JsonObject | undefined;
    expect(result).toMatchObject({ ok: true, mode: "society" });

    const summary = laneTree.summary();
    expect(summary.nodes).toBeGreaterThanOrEqual(1);
    expect(summary.members).toBeGreaterThanOrEqual(1);
    // Every lane settled, and the routed run recorded a real parent-child shape.
    expect(summary.running).toBe(0);
    expect(summary.degraded).toBe(false);
    expect(laneTree.rows().some((row) => row.lane.kind === "member" && row.indent > 0)).toBe(true);
  });

  it("says planSubstituted when the society's planner gave no usable plan (the fallback lanes ran), and teaches the brain nothing", async () => {
    // The chat model answers the planner with prose, so the team runs the runtime's own fallback lanes.
    const contributions: BrainContribution[] = [];
    const brain: SocietyBrain = {
      dir: "test-substituted-society-brain",
      shared: true,
      async recall() { return EMPTY_BRAIN_RECALL; },
      async contribute(contribution) { contributions.push(contribution); return { written: true }; },
    };
    const autonomy = createChatAutonomyTools({
      provider: fakeModel("society answer"),
      getSocietyBrain: () => brain,
      getSocietySessionId: () => "task-tree-substituted-session",
      createSocietyMemberRunner: () => async () => "fallback lane artifact",
    });
    const tools = new Map(autonomy.tools.map((tool) => [tool.name, tool]));
    autonomy.attachBackgroundRuntime({
      getBackgroundTasks: () => [DONE_INSPECT_TASK],
      waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async () => ({
        ok: true,
        taskId: "bg-lane",
        artifactId: "artifact-bg-lane",
        inspectCommand: "/task bg-lane",
      }),
    });
    const result = await tools.get("run_task_tree_society")?.execute({
      dispatch: TOOL_ACCESS_DISPATCH,
      nodeId: "integrate",
      depth: 0,
      roles: ["researcher", "integrator"],
    }, {} as never) as JsonObject | undefined;
    // The society's own result is the node's delegateResult: it carries planSubstituted, and its text the note.
    expect(result).toMatchObject({ mode: "society", delegateResult: { protocol: "omega-chat-task-society-run/v0", planSubstituted: true } });
    expect(String((result?.["delegateResult"] as JsonObject)["text"])).toContain(SOCIETY_PLAN_SUBSTITUTED_NOTE);
    // Lead ruling 213 (b): the fallback lanes' answer is never offered to the brain, and the skip says why.
    expect(contributions).toEqual([]);
    expect((result?.["delegateResult"] as JsonObject)["brainContribution"]).toEqual({
      written: false,
      reason: SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP,
    });
  });

  for (const [name, decomposerReply] of [
    ["prose, no JSON array", "I would rather not split this request."],
    ["a throw", new Error("decomposer unavailable")],
  ] as const) it(`the task-tree elastic tool (line mode's elastic route) teaches the brain nothing when the decomposer gave ${name}, says why, and says the request was not split`, async () => {
    // The decomposer gives no units, so the elastic engine runs its own whole-task unit (SOC-A-b verify HIGH-2: at
    // 98b438adc that answer was saved as a verified solution with the decomposition "Complete the entire task
    // end-to-end."). The wiring is chat-command.ts's (line mode): one shared brain, session and verifier for both teams.
    const contributions: BrainContribution[] = [];
    const recorded: JsonObject[] = [];
    const memberUnits: string[] = [];
    const brain: SocietyBrain = {
      dir: "test-elastic-no-units-brain",
      shared: true,
      async recall() { return EMPTY_BRAIN_RECALL; },
      async contribute(contribution) { contributions.push(contribution); return { written: true }; },
    };
    const autonomy = createChatAutonomyTools({
      provider: {
        id: "no-units-provider",
        supports: ["text"],
        async generate(request: ModelRequest): Promise<ModelResponse> {
          if (request.agent.id === "elastic-decomposer") {
            if (decomposerReply instanceof Error) throw decomposerReply;
            return { content: decomposerReply };
          }
          return { content: "unused" };
        },
      },
      getSocietyBrain: () => brain,
      getSocietySessionId: () => "task-tree-elastic-no-units",
      getSocietyVerifyNode: () => async () => ({ ok: true, reason: "execution passed (bash, exit 0)" }),
      getElasticBrain: () => brain,
      getElasticSessionId: () => "task-tree-elastic-no-units",
      getElasticVerifyNode: () => async () => ({ ok: true, reason: "execution passed (bash, exit 0)" }),
      createElasticMemberRunner: () => async (input) => {
        memberUnits.push(input.unit.subtask);
        return { text: "the whole-task member's integrated answer for this node", toolResults: [] };
      },
    });
    const tools = new Map(autonomy.tools.map((tool) => [tool.name, tool]));
    autonomy.attachBackgroundRuntime({
      getBackgroundTasks: () => [DONE_INSPECT_TASK],
      waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async (artifact) => {
        recorded.push(artifact.result as JsonObject);
        return {
        ok: true,
        taskId: "bg-elastic-no-units",
        artifactId: "artifact-bg-elastic-no-units",
        inspectCommand: "/task bg-elastic-no-units",
        };
      },
    });
    const result = await tools.get("run_task_tree_elastic")?.execute({
      dispatch: TOOL_ACCESS_DISPATCH,
      nodeId: "integrate",
    }, {} as never) as JsonObject | undefined;
    // The answer is still the node's result, and the brain is not offered it.
    expect(memberUnits).toEqual(["Complete the entire task end-to-end."]);
    expect(contributions).toEqual([]);
    expect((result?.["elasticResult"] as JsonObject)["brainContribution"]).toEqual({
      written: false,
      reason: SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP,
    });
    // Lead ruling 262: the result says planSubstituted, and the answer ends with the note (at 27a917be5, neither).
    expect(result).toMatchObject({
      ok: true,
      mode: "elastic",
      elasticResult: {
        text: `the whole-task member's integrated answer for this node\n\n${SOCIETY_ELASTIC_WHOLE_TASK_NOTE}`,
        deliverable: true,
        planSubstituted: true,
      },
    });
    // The node artifact records the same result.
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ planSubstituted: true });
  });
});


describe("task-tree elastic node with a member that could not do its part", () => {
  it("is not a completed node: its receipt and artifact are not deliverable, and the finished work is kept", async () => {
    const statuses: unknown[] = [];
    const autonomy = createChatAutonomyTools({
      provider: {
        id: "partial-provider",
        supports: ["text"],
        async generate(request: ModelRequest): Promise<ModelResponse> {
          return { content: request.agent.id === "elastic-decomposer" ? JSON.stringify(["read the plan", "read the tests"]) : "joined: the plan is sound" };
        },
      },
      createElasticMemberRunner: () => async (input) => (input.unit.id === "u1" ? '{"findings":[]}' : "the plan is sound"),
    });
    autonomy.attachBackgroundRuntime({
      getBackgroundTasks: () => [DONE_INSPECT_TASK],
      waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async (artifact) => {
        statuses.push(artifact.status);
        return { ok: true, taskId: "bg-elastic-partial", artifactId: "artifact-elastic-partial" };
      },
    });
    const result = await autonomy.tools.find((tool) => tool.name === "run_task_tree_elastic")!.execute({
      dispatch: TOOL_ACCESS_DISPATCH, nodeId: "integrate",
    }, {} as never) as JsonObject;
    expect(result).toMatchObject({ ok: false, reason: "node_result_not_deliverable", elasticResult: { deliverable: false } });
    expect((result["elasticResult"] as JsonObject)["text"]).toMatch(/^joined: the plan is sound\n\n_Partial result: 1 of 2 members .*u1 "read the tests" returned an empty result/u);
    expect(statuses).toEqual(["failed"]);
  });
});

describe("fixed task-tree society shared admission and cancellation", () => {
  async function run(autonomy: ReturnType<typeof createChatAutonomyTools>): Promise<JsonObject> {
    autonomy.attachBackgroundRuntime({
      getBackgroundTasks: () => [DONE_INSPECT_TASK],
      waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async () => ({ ok: true, taskId: "bg-fixed", artifactId: "artifact-fixed" }),
    });
    return await autonomy.tools.find((tool) => tool.name === "run_task_tree_society")!.execute({
      dispatch: TOOL_ACCESS_DISPATCH, nodeId: "integrate", depth: 0, roles: ["researcher", "integrator"],
    }, {} as never) as JsonObject;
  }

  it("refuses a fixed route before model or member work when only the parent's 8-call reserve remains", async () => {
    const turn = createTurnToolCallBudget(32);
    expect(turn.claim(24).admitted).toBe(24);
    let providerCalls = 0;
    let membersCreated = 0;
    const autonomy = createChatAutonomyTools({
      provider: { id: "must-not-run", supports: ["text"], generate: async () => { providerCalls++; return { content: "unused" }; } },
      getElasticToolCallBudget: () => delegatedToolCallBudget(turn),
      createSocietyMemberRunner: () => { membersCreated++; return async () => "unused"; },
    });
    const result = await run(autonomy);
    expect(result.delegateResult).toMatchObject({ ok: false, deliverable: false, deferredReason: "tool_budget_exhausted" });
    expect(providerCalls).toBe(0);
    expect(membersCreated).toBe(0);
    expect(turn.claim(0).remaining).toBe(8);
  });

  it("captures one ledger across a turn switch and stops member dispatch when its allowance is spent", async () => {
    const oldTurn = createTurnToolCallBudget(32);
    oldTurn.claim(4);
    const nextTurn = createTurnToolCallBudget(32);
    let activeTurn = oldTurn;
    let captures = 0;
    let memberCalls = 0;
    const autonomy = createChatAutonomyTools({
      provider: fakeModel("decomposition fallback"),
      getElasticToolCallBudget: () => { captures++; return delegatedToolCallBudget(activeTurn); },
      createSocietyMemberRunner: (hooks) => async () => {
        memberCalls++;
        activeTurn = nextTurn;
        expect(hooks?.toolCallBudget?.claim(100).admitted).toBe(20);
        return "Raw evidence gathered; synthesis and verification are still incomplete.";
      },
    });
    await run(autonomy);
    expect(captures).toBe(1);
    expect(memberCalls).toBe(1);
    expect(oldTurn.claim(0).remaining).toBe(8);
    expect(nextTurn.claim(0).remaining).toBe(32);
  });

  it("forwards foreground cancellation to an in-flight fixed-route member", async () => {
    const controller = new AbortController();
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
    let memberSignal: AbortSignal | undefined;
    const autonomy = createChatAutonomyTools({
      provider: fakeModel("decomposition fallback"),
      getElasticRunSignal: () => controller.signal,
      createSocietyMemberRunner: () => async (input) => {
        memberSignal = input.signal;
        resolveStarted();
        return new Promise<string>((resolve) => input.signal?.addEventListener("abort", () => resolve(""), { once: true }));
      },
    });
    const pending = run(autonomy);
    await started;
    controller.abort();
    await pending.catch(() => undefined);
    expect(memberSignal?.aborted).toBe(true);
  });
});

describe("task-tree cards that nest a fixed-society result", () => {
  const reason = "not run: this host cannot confine python/node; the answer is unverified";
  // The verdict the chat's own verifier gives a python block on a host that cannot confine it, and one for a check that ran.
  const NOT_RUN = { ok: true, verified: false, reason } as const;
  const RAN = { ok: true, reason: "execution passed (python, exit 0)" } as const;
  const SOCIETY_FIRST_PLAN = JSON.stringify({
    mode: "tree",
    rationale: "A society lane integrates first; a coder lane publishes after it.",
    nodes: [
      {
        id: "integrate",
        title: "Integrate findings",
        objective: "Integrate the findings.",
        role: "integrator",
        dependsOn: [],
        successCriteria: ["The findings are integrated."],
        expectedEvidence: ["society artifact"],
      },
      {
        id: "publish",
        title: "Publish result",
        objective: "Prepare the integrated result for review.",
        role: "coder",
        dependsOn: ["integrate"],
        successCriteria: ["A reviewable result exists."],
        expectedEvidence: ["publish diff"],
      },
    ],
  });

  function taskTreeTools(verdict: typeof NOT_RUN | typeof RAN): ReadonlyMap<string, ToolDefinition> {
    const provider: ModelProvider = {
      id: "task-tree-society-check-provider",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        // The planner gets the plan; every society member answers with a python block.
        return { content: request.agent.id === "omega-chat-task-planner" ? SOCIETY_FIRST_PLAN : "Answer:\n```python\nprint(6 * 7)\n```" };
      },
    };
    const autonomy = createChatAutonomyTools({ provider, getSocietyVerifyNode: () => async () => verdict });
    autonomy.attachBackgroundRuntime({
      getBackgroundTasks: () => [DONE_INSPECT_TASK],
      waitForRunningBackgroundTasks: async () => {},
      prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async () => ({ ok: true, taskId: "bg-society", artifactId: "artifact-bg-society", inspectCommand: "/task bg-society" }),
    });
    return new Map(autonomy.tools.map((tool) => [tool.name, tool]));
  }

  /** What line-mode `omega chat` (or `--json`) writes for one tool result. */
  async function lineModeOutput(result: ToolResult, json: boolean): Promise<string> {
    let written = "";
    await runChatCommandTurnRuntime({
      io: { stdout: { write: (chunk: string) => { written += chunk; return true; } } },
      activity: { refresh: () => undefined, set: () => undefined, start: () => undefined, stop: () => undefined },
      controller: new AbortController(),
      json,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 0,
      sleep: async () => undefined,
      run: async (hooks) => {
        hooks.onToolResult(result);
        return {
          id: "run-1", agentId: "agent-chat", sessionId: "session-1", content: "done", messages: [],
          toolResults: [result], learningItems: [], memoriesWritten: [], traceId: "trace-1",
        };
      },
    });
    return written;
  }

  /**
   * Runs one task-tree tool twice, once with a nested society check that did not run and once with one that ran, and
   * checks the line-mode card, the record summary and the `--json` output of both. Returns the two receipts.
   */
  async function expectUnverifiedLine(name: string, input: JsonObject): Promise<{ readonly notRun: JsonObject; readonly ran: JsonObject }> {
    const notRun = await taskTreeTools(NOT_RUN).get(name)?.execute(input, {} as never) as JsonObject;
    const ran = await taskTreeTools(RAN).get(name)?.execute(input, {} as never) as JsonObject;
    const notRunJson = JSON.stringify(notRun);
    const notRunResult: ToolResult = { id: `${name}-1`, name, ok: true, content: notRun };
    const ranResult: ToolResult = { id: `${name}-2`, name, ok: true, content: ran };

    // A nested result whose check ran prints nothing extra: the one-line card and summary.
    const ranCard = renderToolResultCard(ranResult);
    const ranSummary = toToolResultRecord(ranResult).summary;
    expect(ranCard).toMatch(/^\n {2}│ ↳ [^\n]+\n {2}└─\n$/);
    expect(ranCard).not.toContain("unverified");
    expect(ranSummary).not.toContain("unverified");
    // One whose check did not run adds the run_task_tree_society card's line, and the summary its note.
    expect(renderToolResultCard(notRunResult)).toBe(ranCard.replace(/\n {2}└─\n$/, `\n  │   unverified — ${reason}\n  └─\n`));
    expect(toToolResultRecord(notRunResult).summary).toBe(`${ranSummary} · unverified — ${reason}`);
    // Line mode prints that card; --json prints no card, and the tool's JSON is what the tool returned.
    expect(await lineModeOutput(notRunResult, false)).toBe(renderToolResultCard(notRunResult));
    expect(await lineModeOutput(notRunResult, true)).toBe("");
    expect(await lineModeOutput(ranResult, true)).toBe("");
    expect(Object.keys(toToolResultRecord(notRunResult))).toEqual(["id", "name", "ok", "summary"]);
    expect(JSON.stringify(notRun)).toBe(notRunJson);
    return { notRun, ran };
  }

  it("advance_task_tree: its line-mode card says a society node's answer the check did not run is unverified, and why", async () => {
    const { notRun, ran } = await expectUnverifiedLine("advance_task_tree", {
      dispatch: TOOL_ACCESS_DISPATCH, route: "society", nodeId: "integrate", depth: 0, roles: ["integrator"],
    });
    expect(notRun).toMatchObject({
      ok: true,
      phase: "society",
      result: { node: { id: "integrate" }, delegateResult: { ok: true, deliverable: true, verification: { verified: false, reason } } },
    });
    expect((ran.result as JsonObject).delegateResult).not.toHaveProperty("verification");
    expect(renderToolResultCard({ id: "advance-1", name: "advance_task_tree", ok: true, content: notRun }))
      .toBe(`\n  │ ↳ advance society\n  │   unverified — ${reason}\n  └─\n`);
    expect(toToolResultRecord({ id: "advance-1", name: "advance_task_tree", ok: true, content: notRun }).summary)
      .toBe(`advance society · unverified — ${reason}`);
  });

  it("drive_task_tree: its line-mode card says it once for the society steps whose check did not run", async () => {
    const { notRun, ran } = await expectUnverifiedLine("drive_task_tree", {
      dispatch: TOOL_ACCESS_DISPATCH, route: "society", nodeId: "integrate", maxSteps: 2, depth: 0, roles: ["integrator"],
    });
    const nested = { phase: "society", result: { result: { delegateResult: { verification: { verified: false, reason } } } } };
    expect(notRun).toMatchObject({ ok: true, stepCount: 2, steps: [nested, nested] });
    for (const step of ran.steps as JsonObject[]) {
      expect(((step.result as JsonObject).result as JsonObject).delegateResult).not.toHaveProperty("verification");
    }
    // Two steps with the same reason: one line.
    expect(renderToolResultCard({ id: "drive-1", name: "drive_task_tree", ok: true, content: notRun }).split("unverified — ")).toHaveLength(2);
  });

  it("run_task_tree: its line-mode card says it for the society node its drive ran", async () => {
    const { notRun, ran } = await expectUnverifiedLine("run_task_tree", {
      task: "Integrate the findings, then publish them.", route: "society", maxSteps: 1, depth: 0, roles: ["integrator"],
    });
    expect(notRun).toMatchObject({
      ok: true,
      phase: "drive",
      drive: {
        stepCount: 1,
        steps: [{ phase: "society", result: { result: { node: { id: "integrate" }, delegateResult: { verification: { verified: false, reason } } } } }],
      },
    });
    const ranSteps = (ran.drive as JsonObject).steps as JsonObject[];
    expect(((ranSteps[0]?.result as JsonObject).result as JsonObject).delegateResult).not.toHaveProperty("verification");
  });
});
