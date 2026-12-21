import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega,
  FileWorkflowRunStore,
  InMemoryMemoryStore,
  type AgentWorkflow,
} from "@omega/core";
import { expect, it, vi } from "vitest";
import {
  createLaneFixture,
  readFixtureTool,
  ScriptedProvider,
} from "./lane-runtime-fixture.test-helper.js";
import {
  createSavedWorkflowControlSlashCommands,
  createSavedWorkflowDecisionRegistry,
  createSavedWorkflowSlashCommand,
  type SavedWorkflowSlashInput,
} from "./saved-workflow-lane.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { loadSavedWorkflows, SAVED_WORKFLOWS_DIR } from "./saved-workflows.js";

const workflow: AgentWorkflow = {
  id: "fixture-release",
  name: "Fixture release",
  entryNodeIds: ["review"],
  outputNodeId: "publish",
  nodes: [
    {
      id: "review",
      kind: "approval",
      config: { approvalId: "release", reason: "Review fixture notes?" },
    },
    { id: "publish", kind: "output", config: { input: "Launch-time fixture output" } },
  ],
  edges: [{ id: "review-publish", source: "review", target: "publish" }],
};

it("does not silently accept approval after the parked workflow's file gains a tool step", async () => {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-parked-file-edit-"));
  const provider = new ScriptedProvider([]);
  const editedStep = vi.fn();
  const tool = readFixtureTool(editedStep);
  const app = createOmega({
    providers: [provider],
    memory: new InMemoryMemoryStore(),
    tools: [tool],
  });
  const { runtime } = await createLaneFixture({ provider, tools: [tool], workspaceRoot });
  try {
    const env = {
      OMEGA_HOME: path.join(workspaceRoot, "home"),
      OMEGA_APPROVER: "fixture-approver",
    };
    // The operator trusted this workspace: an undecided directory runs reduced and admits no workspace workflow.
    recordDirectoryTrustDecision({
      workspaceRoot,
      decision: "trusted",
      sessionId: "fixture-trusted",
      env,
    });
    const dir = path.join(workspaceRoot, SAVED_WORKFLOWS_DIR);
    const file = path.join(dir, "fixture-release.workflow.json");
    await mkdir(dir, { recursive: true });
    await writeFile(file, JSON.stringify(workflow));
    const [descriptor] = loadSavedWorkflows(workspaceRoot, () => false, { env }).accepted;
    expect(descriptor).toMatchObject({ command: "/fixture-release", path: file });

    const output: string[] = [];
    const input: SavedWorkflowSlashInput = {
      workspaceRoot,
      env,
      io: {
        stdout: {
          write: (chunk: string) => {
            output.push(chunk);
            return true;
          },
        },
      },
      json: false,
      getRuntime: () => app.runtime,
      getAgentSpec: () => ({
        id: "omega-chat",
        name: "Chat",
        instructions: "Fixture.",
        model: provider.id,
        tools: [tool.name],
      }),
      getTools: () => [tool],
      getSessionId: () => "fixture-session",
      projectId: "fixture-project",
      backgroundRuntime: runtime,
    };
    const decisions = createSavedWorkflowDecisionRegistry();
    const start = createSavedWorkflowSlashCommand(descriptor!, input, decisions);
    const [approve] = createSavedWorkflowControlSlashCommands(input, decisions);
    const ctx = { pendingTurnInput: undefined };
    await start.run("/fixture-release", ctx);
    await expect.poll(() => decisions.parked("bg-1")).toBe(true);
    const task = runtime.tasks[0]!;
    expect(task.workflowRun).toMatchObject({
      phase: "waiting",
      approvals: [{ approvalId: "release", nodeId: "review" }],
    });
    const { runId, storePath } = task.workflowRun!;
    const store = new FileWorkflowRunStore(storePath);
    const parkedRecord = await store.get(runId!);
    expect(parkedRecord).toMatchObject({ status: "waiting" });

    const addedNode = {
      id: "read-added-to-file",
      kind: "tool",
      config: { tool: tool.name, arguments: {} },
    } as const;
    const edited: AgentWorkflow = {
      ...workflow,
      nodes: [...workflow.nodes, addedNode],
      edges: [
        { id: "review-added", source: "review", target: addedNode.id },
        { id: "added-publish", source: addedNode.id, target: "publish" },
      ],
    };
    // Edit only the real file. The loaded descriptor and parked run store are left alone.
    await writeFile(file, JSON.stringify(edited));
    expect(
      loadSavedWorkflows(workspaceRoot, () => false, { env }).accepted[0]?.workflow.nodes,
    ).toContainEqual(addedNode);
    output.length = 0;
    await approve!.run("/workflow-approve bg-1 --reason fixture approved --json", ctx);
    expect(JSON.parse(output.join(""))).toMatchObject({
      workflowApprove: {
        ok: false,
        reason: "workflow_file_changed",
        detail: expect.stringContaining("/fixture-release"),
      },
    });
    await expect.poll(() => decisions.parked("bg-1")).toBe(true);
    expect(task.workflowRun?.phase).toBe("waiting");
    expect(await store.get(runId!)).toEqual(parkedRecord);
    expect(editedStep).not.toHaveBeenCalled();
  } finally {
    await runtime.shutdown();
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});
