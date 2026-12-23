import { describe, expect, it } from "vitest";
import type { JsonObject, JsonValue } from "@omega/core";
import {
  OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  type ChatTaskPlanNode,
} from "./task-tree-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import type {
  ChatBackgroundTask,
  ChatBackgroundWorktreeArtifact,
} from "./background-tasks.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  OMEGA_CHAT_TASK_SOCIETY_PROTOCOL,
  createTaskTreeSocietyTool,
} from "./task-tree-society-tool.js";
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
    id: "implement",
    title: "Implement bridge",
    objective: "Implement the reusable integration bridge.",
    role: "coder",
    lane: "coder",
    dependsOn: ["inspect"],
    successCriteria: ["Bridge is wired."],
    expectedEvidence: ["tests and diff"],
  },
  {
    id: "integrate",
    title: "Integrate results",
    objective: "Integrate lane results into the main turn.",
    role: "integrator",
    lane: "society",
    dependsOn: ["inspect", "implement"],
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
  rationale: "Split inspection from implementation.",
  planningContext: {
    planningIntent: "organism_entry",
    complexitySignals: ["full Omega capability", "society integration"],
    environmentSnapshot: [
      "Available Omega capability stack for this organism turn:",
      "- society/direct synthesis: direct coordinator, elastic fork-join, or delegated society execution. Tools: run_task_tree_direct, run_task_tree_elastic, delegate_to_society.",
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
  worktree?: ChatBackgroundWorktreeArtifact,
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
    ...(worktree !== undefined ? { worktree } : {}),
    ...(status === "done" ? { completedAt: "2026-06-29T00:00:01.000Z" } : {}),
    ...(status === "done" ? {
      artifact: {
        id: `artifact-${id}`,
        taskId: id,
        agent: node.lane,
        scope: node.lane === "coder" ? "all" : "read-only",
        task: node.objective,
        result,
        createdAt: "2026-06-29T00:00:01.000Z",
        carriedTurns: 1,
        origin,
        ...(worktree !== undefined ? { worktree } : {}),
      },
    } : {}),
  };
}

function worktreeForTask(id: string): ChatBackgroundWorktreeArtifact {
  return {
    path: `/tmp/${id}`,
    branch: `omega/${id}`,
    baseRef: "HEAD",
    createdAt: "2026-06-29T00:00:00.000Z",
  };
}

describe("task-tree society tool", () => {
  it("runs a ready society node through delegated society with completed dependency evidence", async () => {
    const delegateCalls: Array<{ task: string; depth?: number; roles?: readonly string[]; parallelTeams?: readonly string[] }> = [];
    const artifactRecords: TaskTreeNodeArtifactInput[] = [];
    const waits: number[] = [];
    const tool = createTaskTreeSocietyTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "Found reusable memory and tool seams."),
        taskForNode(nodes[1]!, "done", "Implemented bridge; tests pass.", "bg-implement", worktreeForTask("bg-implement")),
      ],
      waitForRunningTasks: async (maxMs) => {
        waits.push(maxMs);
      },
      delegate: (input): JsonValue => {
        delegateCalls.push({
          task: input.task,
          ...(input.depth !== undefined ? { depth: input.depth } : {}),
          ...(input.roles !== undefined ? { roles: input.roles } : {}),
          ...(input.parallelTeams !== undefined ? { parallelTeams: input.parallelTeams } : {}),
        });
        return {
          ok: true,
          deliverable: true,
          text: "society integrated the lane evidence",
          summary: "society integrated the lane evidence",
          mergedArtifact: "integrated artifact",
          totalNodes: 2,
        };
      },
      recordArtifact: (input) => {
        artifactRecords.push(input);
        return { ok: true, taskId: "bg-society", artifactId: "artifact-bg-society", inspectCommand: "/task bg-society" };
      },
    });

    expect(tool.annotations).toMatchObject({
      readOnly: false,
      risk: "medium",
      approval: { mode: "on-risk" },
    });

    const out = await tool.execute({
      dispatch: dispatchReceipt,
      nodeId: "integrate",
      waitMs: 9999,
      depth: 3,
      roles: ["manager", "critic", "integrator"],
      parallelTeams: [
        "memory bridge review",
        "tool safety review",
        "organism evidence review",
        "fourth named team",
        "fifth named team",
      ],
    }, {} as never) as Record<string, unknown>;

    expect(waits).toEqual([2000]);
    expect(delegateCalls).toHaveLength(1);
    expect(delegateCalls[0]?.depth).toBe(3);
    expect(delegateCalls[0]?.roles).toEqual(["manager", "critic", "integrator"]);
    expect(delegateCalls[0]?.parallelTeams).toEqual([
      "memory bridge review",
      "tool safety review",
      "organism evidence review",
      "fourth named team",
      "fifth named team",
    ]);
    expect(delegateCalls[0]?.task).toContain("Task-tree node integrate");
    expect(delegateCalls[0]?.task).toContain("Planning context:");
    expect(delegateCalls[0]?.task).toContain("planning intent: organism_entry");
    expect(delegateCalls[0]?.task).toContain("full Omega capability, society integration");
    expect(delegateCalls[0]?.task).toContain("run_task_tree_direct, run_task_tree_elastic, delegate_to_society");
    expect(delegateCalls[0]?.task).toContain("workstream contract:");
    expect(delegateCalls[0]?.task).toContain("no benchmark modules");
    expect(delegateCalls[0]?.task).toContain("Found reusable memory and tool seams.");
    expect(delegateCalls[0]?.task).toContain("Implemented bridge; tests pass.");
    expect(delegateCalls[0]?.task).toContain("/merge-task bg-implement");
    expect(delegateCalls[0]?.task).toContain("merge review: required");

    expect(out).toMatchObject({
      ok: true,
      protocol: OMEGA_CHAT_TASK_SOCIETY_PROTOCOL,
      mode: "society",
      task: ROOT_TASK,
      executes: true,
      verified: false,
      parallelTeams: [
        "memory bridge review",
        "tool safety review",
        "organism evidence review",
        "fourth named team",
        "fifth named team",
      ],
      planningContext: {
        planningIntent: "organism_entry",
        workstreamContract: {
          protocol: "omega-chat-organism-workstream-contract/v0",
        },
      },
      node: { id: "integrate", role: "integrator", lane: "society" },
      delegateResult: {
        ok: true,
        mergedArtifact: "integrated artifact",
      },
      nodeArtifact: {
        taskId: "bg-society",
        artifactId: "artifact-bg-society",
      },
      dependencyEvidence: expect.arrayContaining([
        expect.objectContaining({
          nodeId: "implement",
          mergeRequired: true,
          mergeReviewed: false,
        }),
      ]),
    });
    expect(JSON.stringify(out.nextActions)).toContain("workstream contract");
    expect(JSON.stringify(out.nextActions)).toContain("roadmap-workstream+benchmark-workstream");
    expect(JSON.stringify(out.nextActions)).toContain("no benchmark modules");
    expect(artifactRecords).toHaveLength(1);
    expect(artifactRecords[0]).toMatchObject({
      source: "task_tree_society",
      rootTask: ROOT_TASK,
      node: { id: "integrate" },
    });
  });

  it("fails closed when a ready delegated society node cannot record durable artifact evidence", async () => {
    const delegateCalls: string[] = [];
    const tool = createTaskTreeSocietyTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "Found reusable memory and tool seams."),
        taskForNode(nodes[1]!, "done", "Implemented bridge; tests pass.", "bg-implement", worktreeForTask("bg-implement")),
      ],
      delegate: (input): JsonValue => {
        delegateCalls.push(input.task);
        return {
          ok: true,
          summary: "society integrated the lane evidence",
          mergedArtifact: "integrated artifact",
        };
      },
    });

    const out = await tool.execute({
      dispatch: dispatchReceipt,
      nodeId: "integrate",
    }, {} as never) as Record<string, unknown>;

    expect(delegateCalls).toHaveLength(1);
    expect(out).toMatchObject({
      ok: false,
      protocol: OMEGA_CHAT_TASK_SOCIETY_PROTOCOL,
      mode: "society",
      executes: true,
      node: { id: "integrate", lane: "society" },
      delegateResult: {
        ok: true,
        mergedArtifact: "integrated artifact",
      },
      nodeArtifact: {
        ok: false,
        reason: "artifact_recorder_not_attached",
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("Task-tree node artifact was not recorded");
  });

  it("defers society nodes until background dependencies are done", async () => {
    const delegateCalls: string[] = [];
    const tool = createTaskTreeSocietyTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "research done"),
        taskForNode(nodes[1]!, "running", "implementation running"),
      ],
      delegate: (input) => {
        delegateCalls.push(input.task);
        return { ok: true };
      },
    });

    const out = await tool.execute({ dispatch: dispatchReceipt, nodeId: "integrate" }, {} as never) as Record<string, unknown>;
    expect(delegateCalls).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      executes: false,
    });
    expect(out.deferred).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "integrate", reason: "waiting_on_dependencies" }),
    ]));
  });

  it("does not run direct coordinator nodes through delegated society", async () => {
    const delegateCalls: string[] = [];
    const tool = createTaskTreeSocietyTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "research done")],
      delegate: (input) => {
        delegateCalls.push(input.task);
        return { ok: true };
      },
    });

    const out = await tool.execute({ dispatch: dispatchReceipt, nodeId: "answer" }, {} as never) as Record<string, unknown>;

    expect(delegateCalls).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      executes: false,
    });
    expect(out.deferred).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "answer", reason: "not_society_lane" }),
    ]));
  });

  it("does not rerun a society node that already has task-tree evidence", async () => {
    const delegateCalls: string[] = [];
    const tool = createTaskTreeSocietyTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "research done"),
        taskForNode(nodes[1]!, "done", "implementation done"),
        taskForNode(nodes[2]!, "done", "society already integrated", "bg-integrate"),
      ],
      delegate: (input) => {
        delegateCalls.push(input.task);
        return { ok: true };
      },
    });

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as Record<string, unknown>;
    expect(delegateCalls).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      executes: false,
    });
    expect(out.deferred).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "integrate", reason: "already_done" }),
    ]));
  });

  it("fails closed when runtime or dispatch receipt is unavailable", async () => {
    const tool = createTaskTreeSocietyTool({
      getTasks: () => undefined,
      delegate: () => ({ ok: true }),
    });

    await expect(tool.execute({ dispatch: dispatchReceipt }, {} as never)).resolves.toMatchObject({
      ok: false,
      reason: "background_runtime_not_ready",
    });
    await expect(tool.execute({ dispatch: { ok: true, mode: "single" } }, {} as never)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("dispatch_task_tree"),
    });
  });
});
