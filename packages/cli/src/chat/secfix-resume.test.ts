import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega,
  FileWorkflowRunStore,
  InMemoryMemoryStore,
  type AgentWorkflow,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatBackgroundTask } from "./background-tasks.js";
import {
  createSavedWorkflowControlSlashCommands,
  createSavedWorkflowDecisionRegistry,
  createSavedWorkflowSlashCommand,
  SAVED_WORKFLOW_SCAN_MAX_DEPTH,
  savedWorkflowRunStorePath,
  type SavedWorkflowSlashInput,
} from "./saved-workflow-lane.js";

const workflow: AgentWorkflow = {
  id: "fixture-release",
  name: "Fixture release",
  entryNodeIds: ["sign-off"],
  outputNodeId: "publish",
  nodes: [
    {
      id: "sign-off",
      kind: "approval",
      config: { approvalId: "release", reason: "Publish fixture?" },
    },
    { id: "publish", kind: "output", label: "Publish", config: { input: "fixture published" } },
  ],
  edges: [{ id: "publish-after-approval", source: "sign-off", target: "publish" }],
};

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function parkWorkflow() {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-secfix-workflow-resume-"));
  cleanup.push(() => rm(workspaceRoot, { recursive: true, force: true }));
  const controller = new AbortController();
  const decisions = createSavedWorkflowDecisionRegistry();
  const app = createOmega({ providers: [], memory: new InMemoryMemoryStore(), tools: [] });
  const output: string[] = [];
  const task: ChatBackgroundTask = {
    id: "bg-fixture",
    target: "workflow",
    task: "/fixture-release",
    status: "running",
    startedAt: new Date().toISOString(),
    carriedTurns: 0,
    promise: Promise.resolve(),
  };
  const input: SavedWorkflowSlashInput = {
    workspaceRoot,
    env: { OMEGA_HOME: workspaceRoot, OMEGA_APPROVER: "fixture-approver" },
    io: {
      stdout: {
        write: (chunk: string) => {
          output.push(chunk);
          return true;
        },
      },
    },
    json: true,
    getRuntime: () => app.runtime,
    getAgentSpec: () => ({
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "fixture",
      model: "unused",
      tools: [],
    }),
    getTools: () => [],
    getSessionId: () => "fixture-session",
    projectId: "fixture-project",
    backgroundRuntime: {
      getBackgroundTasks: () => [task],
      startExternalLane: async (spec) => {
        task.promise = spec
          .run({
            taskId: task.id,
            signal: controller.signal,
            update: (patch) => Object.assign(task, patch),
            checkpoint: async () => undefined,
            notify: () => undefined,
          })
          .then(
            (outcome) => {
              task.status = outcome.status;
            },
            (error: unknown) => {
              if (!controller.signal.aborted) throw error;
            },
          );
        return { ok: true, id: task.id };
      },
    },
  };
  const ctx = { pendingTurnInput: undefined };
  const workflowPath = path.join(workspaceRoot, "fixture-release.workflow.json");
  await writeFile(workflowPath, JSON.stringify(workflow));
  const start = createSavedWorkflowSlashCommand(
    {
      command: "/fixture-release",
      name: "fixture-release",
      summary: "Fixture release",
      scope: "user",
      path: workflowPath,
      workflow,
    },
    input,
    decisions,
  );
  const [approve] = createSavedWorkflowControlSlashCommands(input, decisions);
  await start.run("/fixture-release", ctx);
  cleanup.push(async () => {
    controller.abort();
    await task.promise;
  });
  await expect.poll(() => decisions.parked(task.id)).toBe(true);
  const storePath = savedWorkflowRunStorePath(workspaceRoot);
  const store = new FileWorkflowRunStore(storePath);
  const record = await store.get(task.workflowRun!.runId!);
  expect(record?.status).toBe("waiting");
  return {
    task,
    store,
    record: record!,
    decisions,
    storeText: () => readFile(storePath, "utf8"),
    approve: async () => {
      await approve!.run(`/workflow-approve ${task.id} --reason fixture-approved`, ctx);
      return JSON.parse(output.at(-1)!);
    },
  };
}

function overDepth() {
  let payload = {};
  for (let depth = 0; depth <= SAVED_WORKFLOW_SCAN_MAX_DEPTH; depth += 1)
    payload = { inner: payload };
  return payload;
}

const edits: [string, (definition: AgentWorkflow) => AgentWorkflow, string][] = [
  [
    "a changed node label",
    (definition) => ({
      ...definition,
      nodes: definition.nodes.map((node) =>
        node.id === "publish" ? { ...node, label: "Edited" } : node,
      ),
    }),
    "workflow_changed",
  ],
  [
    "a newly added tool marker",
    (definition) => ({
      ...definition,
      metadata: { fixture: { kind: "tool", id: "blocked" } },
    }),
    "tool_step:blocked",
  ],
  [
    "a definition beyond the scan depth limit",
    (definition) => ({
      ...definition,
      metadata: { fixture: overDepth() },
    }),
    "workflow_scan_limit:depth",
  ],
];

describe("saved workflow approval resume safety", () => {
  it.each(edits)(
    "refuses %s before claiming or deciding the stored run",
    async (_case, edit, reason) => {
      const f = await parkWorkflow();
      await f.store.save({ ...f.record, workflow: edit(f.record.workflow) });
      const before = await f.storeText();

      expect(await f.approve()).toMatchObject({
        workflowApprove: { ok: false, id: f.task.id, reason },
      });
      expect(await f.storeText()).toBe(before);
      expect(f.task.workflowRun?.phase).toBe("waiting");
      await expect.poll(() => f.decisions.parked(f.task.id)).toBe(true);
    },
  );

  it("checks the definition supplied by the store at claim time", async () => {
    const f = await parkWorkflow();
    const saveIf = FileWorkflowRunStore.prototype.saveIf;
    let modifiedText: string | undefined;
    const intercept = vi
      .spyOn(FileWorkflowRunStore.prototype, "saveIf")
      .mockImplementationOnce(async function (this: FileWorkflowRunStore, id, build) {
        await f.store.save({
          ...f.record,
          workflow: { ...f.record.workflow, name: "Edited before claim" },
        });
        modifiedText = await f.storeText();
        return saveIf.call(this, id, build);
      });
    try {
      expect(await f.approve()).toMatchObject({
        workflowApprove: { ok: false, reason: "workflow_changed" },
      });
      expect(await f.storeText()).toBe(modifiedText);
    } finally {
      intercept.mockRestore();
    }
  });

  it("resumes a parked run with its original workflow definition", async () => {
    const f = await parkWorkflow();

    expect(await f.approve()).toMatchObject({
      workflowApprove: { ok: true, id: f.task.id, approved: true },
    });
    await f.task.promise;
    expect(await f.store.get(f.record.id)).toMatchObject({
      status: "succeeded",
      run: { output: "fixture published" },
      metadata: { approvalId: "release", approved: true },
    });
    expect(f.task.status).toBe("done");
  });
});
