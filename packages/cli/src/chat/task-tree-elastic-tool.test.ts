import { describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL, type ChatTaskPlanNode } from "./task-tree-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  OMEGA_CHAT_TASK_ELASTIC_PROTOCOL,
  createTaskTreeElasticTool,
} from "./task-tree-elastic-tool.js";
import type { TaskTreeNodeArtifactInput } from "./task-tree-node-artifacts.js";

const ROOT_TASK = "Wire all Omega organs into chat autonomy.";

const nodes: readonly ChatTaskPlanNode[] = [
  {
    id: "inspect",
    title: "Inspect seams",
    objective: "Inspect reusable memory, society, and tool seams.",
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: ["Reusable seams are identified."],
    expectedEvidence: ["file references"],
  },
  {
    id: "integrate",
    title: "Integrate results",
    objective: "Integrate lane results into the main turn.",
    role: "integrator",
    lane: "society",
    dependsOn: ["inspect"],
    successCriteria: ["No completion claim without evidence."],
    expectedEvidence: ["background receipts"],
  },
  {
    id: "answer",
    title: "Answer directly",
    objective: "Coordinate the direct answer from inspected evidence.",
    role: "owner",
    lane: "direct",
    dependsOn: ["inspect"],
    successCriteria: ["Direct coordination is receipt-visible."],
    expectedEvidence: ["direct answer artifact"],
  },
];

const dispatchReceipt: JsonObject = {
  ok: true,
  protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  mode: "tree",
  task: ROOT_TASK,
  rationale: "Research first, then integrate.",
  planningContext: {
    planningIntent: "organism_entry",
    complexitySignals: ["full Omega capability", "elastic society"],
    environmentSnapshot: [
      "Available Omega capability stack for this organism turn:",
      "- society/direct synthesis: direct coordinator, elastic fork-join, or delegated society execution. Tools: run_task_tree_direct, run_task_tree_elastic.",
      "- memory: recall and write durable context. Tools: recall, remember.",
    ].join("\n"),
    workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
  },
  nodes: nodes.map((node) => ({
    id: node.id,
    title: node.title,
    objective: node.objective,
    role: node.role,
    lane: node.lane,
    dependsOn: [...node.dependsOn],
    successCriteria: [...node.successCriteria],
    expectedEvidence: [...node.expectedEvidence],
  })),
};

function taskForNode(
  node: ChatTaskPlanNode,
  status: ChatBackgroundTask["status"],
  result: string,
  id = `bg-${node.id}`,
): ChatBackgroundTask {
  const origin = originForTaskPlanNode(ROOT_TASK, node);
  return {
    id,
    target: node.lane,
    task: node.objective,
    status,
    startedAt: "2026-06-29T00:00:00.000Z",
    carriedTurns: 1,
    promise: Promise.resolve(),
    result,
    origin,
    ...(status === "done" ? { completedAt: "2026-06-29T00:00:01.000Z" } : {}),
    ...(status === "done"
      ? {
          artifact: {
            id: `artifact-${id}`,
            taskId: id,
            agent: node.lane,
            scope: "read-only",
            task: node.objective,
            result,
            createdAt: "2026-06-29T00:00:01.000Z",
            carriedTurns: 1,
            origin,
          },
        }
      : {}),
  };
}

describe("task-tree elastic tool", () => {
  it("runs a ready society node through elastic fork-join with dependency evidence", async () => {
    const elasticCalls: Array<{ text: string; maxMembers?: number; maxConcurrent?: number }> = [];
    const artifactRecords: TaskTreeNodeArtifactInput[] = [];
    const waits: number[] = [];
    const tool = createTaskTreeElasticTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "Found reusable memory and tool seams.")],
      waitForRunningTasks: async (maxMs) => {
        waits.push(maxMs);
      },
      runElastic: (input) => {
        elasticCalls.push(input);
        return {
          deliverable: true,
          text: "elastic integrated artifact",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
      recordArtifact: (input) => {
        artifactRecords.push(input);
        return {
          ok: true,
          taskId: "bg-elastic",
          artifactId: "artifact-bg-elastic",
          inspectCommand: "/task bg-elastic",
        };
      },
    });

    expect(tool.annotations).toMatchObject({
      readOnly: false,
      risk: "medium",
      approval: { mode: "on-risk" },
    });

    const out = (await tool.execute(
      {
        dispatch: dispatchReceipt,
        nodeId: "integrate",
        waitMs: 9999,
        maxMembers: 99,
        maxConcurrent: 99,
      },
      {} as never,
    )) as Record<string, unknown>;

    expect(waits).toEqual([2000]);
    expect(elasticCalls).toHaveLength(1);
    // Any member count; how many work at once is the host's width (6 unless the host raised it), never the model's.
    expect(elasticCalls[0]?.maxMembers).toBe(99);
    expect(elasticCalls[0]?.maxConcurrent).toBe(6);
    expect(elasticCalls[0]?.text).toContain("Task-tree node integrate");
    expect(elasticCalls[0]?.text).toContain("Planning context:");
    expect(elasticCalls[0]?.text).toContain("planning intent: organism_entry");
    expect(elasticCalls[0]?.text).toContain("full Omega capability, elastic society");
    expect(elasticCalls[0]?.text).toContain("run_task_tree_direct, run_task_tree_elastic");
    expect(elasticCalls[0]?.text).toContain("workstream contract:");
    expect(elasticCalls[0]?.text).toContain("no benchmark modules");
    expect(elasticCalls[0]?.text).toContain("Found reusable memory and tool seams.");
    expect(out).toMatchObject({
      ok: true,
      protocol: OMEGA_CHAT_TASK_ELASTIC_PROTOCOL,
      mode: "elastic",
      executes: true,
      verified: false,
      planningContext: {
        planningIntent: "organism_entry",
        workstreamContract: {
          protocol: "omega-chat-organism-workstream-contract/v0",
        },
      },
      node: { id: "integrate", lane: "society" },
      elasticResult: {
        text: "elastic integrated artifact",
        usage: { totalTokens: 15 },
      },
      nodeArtifact: {
        taskId: "bg-elastic",
        artifactId: "artifact-bg-elastic",
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("workstream contract");
    expect(JSON.stringify(out.nextActions)).toContain("roadmap-workstream+benchmark-workstream");
    expect(JSON.stringify(out.nextActions)).toContain("no benchmark modules");
    expect(artifactRecords).toHaveLength(1);
    expect(artifactRecords[0]).toMatchObject({
      source: "task_tree_elastic",
      rootTask: ROOT_TASK,
      node: { id: "integrate" },
    });
  });

  it("fails closed when a ready elastic society node cannot record durable artifact evidence", async () => {
    const elasticCalls: string[] = [];
    const tool = createTaskTreeElasticTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "Found reusable memory and tool seams.")],
      runElastic: (input) => {
        elasticCalls.push(input.text);
        return {
          text: "elastic integrated artifact",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    });

    const out = (await tool.execute(
      {
        dispatch: dispatchReceipt,
        nodeId: "integrate",
      },
      {} as never,
    )) as Record<string, unknown>;

    expect(elasticCalls).toHaveLength(1);
    expect(out).toMatchObject({
      ok: false,
      protocol: OMEGA_CHAT_TASK_ELASTIC_PROTOCOL,
      mode: "elastic",
      executes: true,
      node: { id: "integrate", lane: "society" },
      elasticResult: { text: "elastic integrated artifact" },
      nodeArtifact: {
        ok: false,
        reason: "artifact_recorder_not_attached",
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("Task-tree node artifact was not recorded");
  });

  it("defers elastic execution until dependencies are done", async () => {
    const elasticCalls: string[] = [];
    const tool = createTaskTreeElasticTool({
      getTasks: () => [taskForNode(nodes[0]!, "running", "still running")],
      runElastic: (input) => {
        elasticCalls.push(input.text);
        return { text: "unexpected" };
      },
    });

    const out = (await tool.execute(
      { dispatch: dispatchReceipt, nodeId: "integrate" },
      {} as never,
    )) as Record<string, unknown>;
    expect(elasticCalls).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      executes: false,
    });
    expect(out.deferred).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "integrate", reason: "waiting_on_dependencies" }),
      ]),
    );
  });

  it("does not run direct coordinator nodes through elastic society", async () => {
    const elasticCalls: string[] = [];
    const tool = createTaskTreeElasticTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "research done")],
      runElastic: (input) => {
        elasticCalls.push(input.text);
        return { text: "unexpected" };
      },
    });

    const out = (await tool.execute(
      { dispatch: dispatchReceipt, nodeId: "answer" },
      {} as never,
    )) as Record<string, unknown>;

    expect(elasticCalls).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      executes: false,
    });
    expect(out.deferred).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "answer", reason: "not_society_lane" }),
      ]),
    );
  });

  it("does not rerun an elastic node that already has task-tree evidence", async () => {
    const elasticCalls: string[] = [];
    const tool = createTaskTreeElasticTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "research done"),
        taskForNode(nodes[1]!, "done", "elastic already integrated", "bg-integrate"),
      ],
      runElastic: (input) => {
        elasticCalls.push(input.text);
        return { text: "unexpected" };
      },
    });

    const out = (await tool.execute({ dispatch: dispatchReceipt }, {} as never)) as Record<
      string,
      unknown
    >;
    expect(elasticCalls).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      executes: false,
    });
    expect(out.deferred).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "integrate", reason: "already_done" }),
      ]),
    );
  });

  it("fails closed when runtime or dispatch receipt is unavailable", async () => {
    const tool = createTaskTreeElasticTool({
      getTasks: () => undefined,
      runElastic: () => ({ text: "unexpected" }),
    });

    await expect(tool.execute({ dispatch: dispatchReceipt }, {} as never)).resolves.toMatchObject({
      ok: false,
      reason: "background_runtime_not_ready",
    });
    await expect(
      tool.execute({ dispatch: { ok: true, mode: "single" } }, {} as never),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("dispatch_task_tree"),
    });
  });
});

describe("a model's elastic width on every task-tree route", () => {
  it("run, drive, advance and elastic cap maxConcurrent 10000 at the host's width (6 unless raised); members stay as asked", async () => {
    const { parseTaskTreeRunInput } = await import("./task-tree-run/input.js");
    const { parseTaskTreeDriveInput } = await import("./task-tree-drive/input.js");
    const { parseTaskTreeAdvanceInput } = await import("./task-tree-advance/input.js");
    const { parseTaskTreeElasticInput } = await import("./task-tree-elastic/input.js");
    const ask = { maxMembers: 10_000, maxConcurrent: 10_000 };
    for (const parsed of [
      parseTaskTreeRunInput({ task: ROOT_TASK, ...ask }),
      parseTaskTreeDriveInput({ dispatch: dispatchReceipt, ...ask }),
      parseTaskTreeAdvanceInput({ dispatch: dispatchReceipt, ...ask }),
      parseTaskTreeElasticInput({ dispatch: dispatchReceipt, ...ask }),
    ]) {
      expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.request).toMatchObject({ maxMembers: 10_000, maxConcurrent: 6 });
    }
  });
});
