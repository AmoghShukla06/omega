import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOmega,
  FileWorkflowRunStore,
  InMemoryMemoryStore,
  workflowRunApprovalRequests,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse,
  type ToolDefinition
} from "@omega/core";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

// SUB-4: a saved workflow runs as a background lane on AgentWorkflowRunner, with the CLI's file run
// store, parks on approvals, and /workflow-approve resumes it under a claim. The background runtime is
// an in-memory fake of startExternalLane (the contract in design section 3); providers are scripted.
const loadLane = () => import("./saved-workflow-lane.js");
const loadWorkflows = () => import("./saved-workflows.js");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function dir(prefix: string, files: Record<string, string> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  return root;
}

class ScriptedProvider implements ModelProvider {
  readonly id = "scripted-fixture";
  readonly supports = ["text"] as const;
  calls = 0;
  firstResponse?: ModelResponse;
  async generate(): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1 && this.firstResponse !== undefined) return this.firstResponse;
    return { content: `Drafted fixture notes ${this.calls}` };
  }
}

const SIMPLE = {
  id: "fixture-notes",
  name: "Fixture notes",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "draft", kind: "agent", label: "Draft", config: { input: "Write notes for {{input}}" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.draft.content" } }
  ],
  edges: [
    { id: "input-draft", source: "input", target: "draft" },
    { id: "draft-final", source: "draft", target: "final" }
  ]
};

const APPROVAL = {
  id: "fixture-release",
  name: "Fixture release",
  entryNodeIds: ["input"],
  nodes: [
    { id: "input", kind: "input" },
    { id: "draft", kind: "agent", label: "Draft", config: { input: "Notes for {{input}}" } },
    { id: "approve", kind: "approval", label: "Sign-off", config: { approvalId: "release-approval", reason: "Approve the release.", inputFrom: "nodes.draft.content" } },
    { id: "publish", kind: "output", config: { input: { action: "publish", because: "{{nodes.approve.reason}}" } } },
    { id: "hold", kind: "output", config: { input: { action: "hold", because: "{{nodes.approve.reason}}" } } }
  ],
  edges: [
    { id: "input-draft", source: "input", target: "draft" },
    { id: "draft-approval", source: "draft", target: "approve" },
    { id: "approved", source: "approve", target: "publish", kind: "branch", condition: { path: "output.approved", equals: true } },
    { id: "otherwise", source: "approve", target: "hold", kind: "fallback" }
  ]
};

const FOREIGN_AGENT = {
  ...SIMPLE,
  id: "fixture-foreign",
  nodes: SIMPLE.nodes.map((node) => node.id === "draft" ? { ...node, config: { ...node.config, agentId: "fixture-writer" } } : node)
};

interface FakeTask {
  id: string;
  target: string;
  task: string;
  status: string;
  startedAt: string;
  carriedTurns: number;
  promise: Promise<void>;
  result?: string;
  error?: string;
  workflowRun?: any;
  controller: AbortController;
}

/** In-memory fake of W1's startExternalLane / getBackgroundTasks seam. */
function fakeBackgroundRuntime() {
  const tasks: FakeTask[] = [];
  const notes: string[] = [];
  let checkpoints = 0;
  let seq = 0;
  const runtime = {
    getBackgroundTasks: () => tasks as any[],
    startExternalLane: async (spec: any) => {
      const id = `bg-${++seq}`;
      const controller = new AbortController();
      const task: FakeTask = {
        id, target: spec.target, task: spec.task, status: "running", startedAt: new Date().toISOString(), carriedTurns: 0,
        workflowRun: spec.workflowRun, controller, promise: Promise.resolve()
      };
      tasks.push(task);
      task.promise = Promise.resolve().then(() => spec.run({
        taskId: id,
        signal: controller.signal,
        update: (patch: any) => { if (patch.workflowRun !== undefined) task.workflowRun = patch.workflowRun; },
        checkpoint: async () => { checkpoints += 1; },
        notify: (text: string) => { notes.push(text); }
      })).then((outcome: any) => {
        if (task.status === "cancelled") return;
        task.status = outcome.status;
        task.result = outcome.result;
        task.error = outcome.error;
        if (outcome.workflowRun !== undefined) task.workflowRun = outcome.workflowRun;
      }, (error: unknown) => {
        task.status = controller.signal.aborted ? "cancelled" : "failed";
        task.error = error instanceof Error ? error.message : String(error);
      });
      return { ok: true as const, id };
    },
    relaunchExternalLane: async () => ({ ok: false as const, reason: "not_supported_in_fake" }),
    registerExternalLaneResumer: () => undefined
  };
  return { runtime, tasks, notes, checkpoints: () => checkpoints };
}

async function fixture(workflows: Record<string, unknown>, tools: ToolDefinition[] = [], options: { readonly trusted?: boolean; readonly approve?: boolean } = {}) {
  const home = dir("omega-swl-home-");
  const files = Object.fromEntries(Object.entries(workflows).map(([name, body]) => [`.omega/workflows/${name}.workflow.json`, JSON.stringify(body)]));
  const root = dir("omega-swl-ws-", files);
  const env = { OMEGA_HOME: home, OMEGA_APPROVER: "fixture-approver" } as NodeJS.ProcessEnv;
  // The operator trusted this workspace: an undecided directory runs reduced and admits no workspace workflow.
  if (options.trusted !== false) recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "fixture-trusted", env });
  const provider = new ScriptedProvider();
  const app = createOmega({
    providers: [provider], memory: new InMemoryMemoryStore(), tools,
    approveTool: () => ({ approved: options.approve === true })
  });
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: tools.map((tool) => tool.name) };
  const out: string[] = [];
  const background = fakeBackgroundRuntime();
  const lane = await loadLane();
  const { loadSavedWorkflows } = await loadWorkflows();
  const input = {
    workspaceRoot: root,
    env,
    io: { stdout: { write: (chunk: string) => { out.push(chunk); return true; } }, env } as any,
    json: false,
    getRuntime: () => app.runtime,
    getAgentSpec: () => agent,
    getTools: () => tools,
    getSessionId: () => "fixture-session",
    projectId: "fixture-project",
    backgroundRuntime: background.runtime as any
  };
  const decisions = lane.createSavedWorkflowDecisionRegistry();
  const loaded = loadSavedWorkflows(root, () => false, { env });
  const commands = new Map<string, any>();
  for (const descriptor of loaded.accepted) commands.set(descriptor.command, lane.createSavedWorkflowSlashCommand(descriptor, input, decisions));
  for (const command of lane.createSavedWorkflowControlSlashCommands(input, decisions)) commands.set(command.name, command);
  const run = async (line: string) => {
    const token = line.trim().split(/\s+/)[0]!;
    const command = commands.get(token);
    if (command === undefined) throw new Error(`no command ${token}`);
    out.length = 0;
    await command.run(line, { pendingTurnInput: undefined });
    return out.join("");
  };
  const storePath = path.join(root, ".omega", "workflow-runs.json");
  return { root, env, provider, background, decisions, run, storePath, commands, loaded };
}

async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("saved workflow lanes", { timeout: 120_000 }, () => {
  it("/<name> starts a background lane on the workflow runner and saves the run to .omega/workflow-runs.json", async () => {
    const f = await fixture({ "fixture-notes": SIMPLE });
    const receipt = await f.run("/fixture-notes v1.2");
    expect(receipt).toContain("bg-1");
    const task = f.background.tasks[0]!;
    expect(task).toMatchObject({ target: "workflow", task: "/fixture-notes v1.2" });
    expect(task.workflowRun).toMatchObject({ protocol: "omega-chat-background-workflow-run/v1", command: "/fixture-notes", workflowId: "fixture-notes", scope: "workspace", storePath: f.storePath });
    await task.promise;
    expect(task.status).toBe("done");
    expect(task.result).toContain("Drafted fixture notes 1");
    expect(f.provider.calls).toBe(1);
    expect(task.workflowRun.phase).toBe("succeeded");
    expect(typeof task.workflowRun.runId).toBe("string");
    expect(existsSync(f.storePath)).toBe(true);
    const record = await new FileWorkflowRunStore(f.storePath).get(task.workflowRun.runId);
    expect(record?.status).toBe("succeeded");
    expect(record?.input.input).toBe("v1.2");
    expect(record?.input.metadata).toMatchObject({ source: "omega-chat", chatTaskId: "bg-1" });
    expect(record?.input).not.toHaveProperty("signal");
    expect(record?.metadata).toMatchObject({ source: "omega-chat" });
  });

  it("reloads an edited workflow file without restarting chat", async () => {
    const f = await fixture({ "fixture-notes": SIMPLE });
    writeFileSync(join(f.root, ".omega", "workflows", "fixture-notes.workflow.json"), JSON.stringify({ ...SIMPLE, id: "fixture-notes-edited", name: "Edited notes" }));
    await f.run("/fixture-notes");
    const task = f.background.tasks[0]!;
    expect(task.workflowRun).toMatchObject({ workflowId: "fixture-notes-edited" });
    await task.promise;
    const record = await new FileWorkflowRunStore(f.storePath).get(task.workflowRun.runId);
    expect(record?.workflow.id).toBe("fixture-notes-edited");
  });

  it("displays a selected agent step's answer without replacing the stored workflow output", async () => {
    const f = await fixture({ "fixture-notes": { ...SIMPLE, outputNodeId: "draft" } });
    await f.run("/fixture-notes");
    const task = f.background.tasks[0]!;
    await task.promise;
    expect(task.result).toBe("Drafted fixture notes 1");
    const record = await new FileWorkflowRunStore(f.storePath).get(task.workflowRun.runId);
    expect(record?.run.output).toMatchObject({ content: "Drafted fixture notes 1", toolResults: [] });
  });

  it("preserves structured output from a non-agent step that has a content field", async () => {
    const output = { content: "summary", status: "accepted" };
    const workflow = {
      ...SIMPLE,
      nodes: SIMPLE.nodes.map((node) => node.id === "final" ? { ...node, config: { input: output } } : node)
    };
    const f = await fixture({ "fixture-notes": workflow });
    await f.run("/fixture-notes");
    const task = f.background.tasks[0]!;
    await task.promise;
    expect(task.result).toBe(JSON.stringify(output));
  });

  it("attributes an approval-denied tool to its workflow step and points to the task receipt", async () => {
    const f = await fixture({ "fixture-notes": SIMPLE }, [{
      name: "terminal_exec", description: "Inert approval fixture", inputSchema: { type: "object" },
      annotations: { approval: { mode: "always" } },
      execute: () => { throw new Error("A denied fixture tool must not execute"); }
    }]);
    f.provider.firstResponse = { content: "", toolCalls: [{ id: "deny-one", name: "terminal_exec", arguments: {} }] };
    await f.run("/fixture-notes");
    const task = f.background.tasks[0]!;
    await task.promise;
    expect(task.status).toBe("done");
    expect(task.workflowRun.executionReceipt.tools).toEqual([{ name: "terminal_exec", ok: false, reason: "approval" }]);
    expect(f.background.notes).toContain("  bg-1 /fixture-notes: step Draft done (1 attempt) (2/3 steps) · 1 tool denied: terminal_exec (approval) · /task bg-1 for details\n");
    expect(f.background.notes.filter((note) => note.includes("tool denied"))).toHaveLength(1);
    const { formatBackgroundArtifact } = await import("./background-tasks.js");
    expect(formatBackgroundArtifact(task as any, false)).toContain("terminal_exec (approval)");
  });

  it("a parked workflow notice names the approval ID and the step ID", async () => {
    const f = await fixture({ "fixture-release": APPROVAL });
    await f.run("/fixture-release v2");
    await until(() => f.decisions.parked("bg-1"), "the lane to park");
    const task = f.background.tasks[0]!;
    expect(task.status).toBe("running");
    expect(task.workflowRun).toMatchObject({ phase: "waiting", approvals: [expect.objectContaining({ approvalId: "release-approval", nodeId: "approve" })] });
    expect(f.background.checkpoints()).toBeGreaterThan(0);
    task.controller.abort();
    await task.promise;
    expect(f.background.notes).toContain(
      "  bg-1 /fixture-release is waiting for approval release-approval (step approve) — /workflow-approve bg-1 [--reject --reason <why>]\n"
    );
  });

  it("/workflow-approve names the pending approval in an unknown-ID refusal", async () => {
    const f = await fixture({ "fixture-release": APPROVAL });
    await f.run("/fixture-release v2");
    await until(() => f.decisions.parked("bg-1"), "the lane to park");
    const task = f.background.tasks[0]!;
    try {
      const text = await f.run("/workflow-approve bg-1 --approval missing");
      expect(text).toContain("bg-1 is not waiting for approval missing; it waits for release-approval (step approve).");
      expect(JSON.parse(await f.run("/workflow-approve bg-1 --approval missing --json"))).toMatchObject({
        workflowApprove: { reason: "unknown_approval", approvals: ["release-approval"] }
      });
      expect(f.decisions.parked("bg-1")).toBe(true);
    } finally {
      task.controller.abort();
      await task.promise;
    }
  });

  it("/workflow-approve <id> resumes the parked run under a claim and settles the lane", async () => {
    const f = await fixture({ "fixture-release": APPROVAL });
    await f.run("/fixture-release v2");
    await until(() => f.decisions.parked("bg-1"), "the lane to park");
    const task = f.background.tasks[0]!;
    const receipt = await f.run("/workflow-approve bg-1 --reason ship it");
    expect(receipt).toContain("decision accepted");
    expect(task.workflowRun.phase).not.toBe("waiting");
    await task.promise;
    expect(task.status).toBe("done");
    expect(task.workflowRun.phase).toBe("succeeded");
    const record = await new FileWorkflowRunStore(f.storePath).get(task.workflowRun.runId);
    expect(record?.status).toBe("succeeded");
    expect(record?.input.metadata?.workflowApprovals).toMatchObject({
      "release-approval": { approved: true, reason: "ship it", approvedBy: "fixture-approver" }
    });
    expect(record?.metadata).toMatchObject({ approvalId: "release-approval", approved: true });
    expect(record?.metadata?.workflowRunClaim).toBeUndefined();
    expect(record?.run.output).toMatchObject({ action: "publish", because: "ship it" });
  });

  it("includes the approval selector in the notice for multiple pending approvals", async () => {
    const f = await fixture({ "fixture-release": {
      ...APPROVAL,
      nodes: [...APPROVAL.nodes, { id: "docs", kind: "approval", config: { approvalId: "docs-signoff" } }],
      edges: [...APPROVAL.edges, { id: "draft-docs", source: "draft", target: "docs" }]
    } });
    await f.run("/fixture-release v2");
    const task = f.background.tasks[0]!;
    try {
      await until(() => f.decisions.parked("bg-1"), "both approvals to park");
      expect(task.workflowRun.approvals).toHaveLength(2);
      expect(f.background.notes.join("\n")).toContain("— /workflow-approve bg-1 --approval <id> [--reject --reason <why>]");
    } finally {
      task.controller.abort();
      await task.promise;
    }
  });

  it.each(["edited", "missing", "invalid"])("refuses approval when the source file is %s", async (change) => {
    const f = await fixture({ "fixture-release": APPROVAL });
    await f.run("/fixture-release v2");
    await until(() => f.decisions.parked("bg-1"), "the lane to park");
    const task = f.background.tasks[0]!;
    const file = f.loaded.accepted[0]!.path;
    const store = new FileWorkflowRunStore(f.storePath);
    const before = await store.get(task.workflowRun.runId);
    try {
      if (change === "missing") rmSync(file);
      else writeFileSync(file, change === "invalid" ? "{" : JSON.stringify({ ...APPROVAL, name: "Edited release" }));

      const receipt = await f.run("/workflow-approve bg-1");
      expect(receipt).toContain("Workflow resume refused for bg-1 — release-approval (step approve):");
      expect(receipt).toContain("file changed since launch");
      expect(receipt).toContain("/fixture-release");
      expect(receipt).toContain("Nothing was decided");
      await until(() => f.decisions.parked("bg-1"), "the lane to park again");
      expect(task.workflowRun.phase).toBe("waiting");
      expect(await store.get(task.workflowRun.runId)).toEqual(before);

      const json = JSON.parse(await f.run("/workflow-approve bg-1 --reject --reason fixture --json"));
      expect(json).toMatchObject({ workflowApprove: { ok: false, reason: "workflow_file_changed", detail: expect.stringContaining("/fixture-release") } });
      expect(await store.get(task.workflowRun.runId)).toEqual(before);
    } finally {
      task.controller.abort();
      await task.promise;
    }
  });

  it("compares normalized definitions rather than JSON formatting or object key order", async () => {
    const f = await fixture({ "fixture-release": APPROVAL });
    await f.run("/fixture-release v2");
    await until(() => f.decisions.parked("bg-1"), "the lane to park");
    const task = f.background.tasks[0]!;
    const reordered = Object.fromEntries(Object.entries(APPROVAL).reverse());
    writeFileSync(f.loaded.accepted[0]!.path, JSON.stringify(reordered, null, 2));

    expect(await f.run("/workflow-approve bg-1")).toContain("decision accepted");
    await task.promise;
    expect(task.status).toBe("done");
  });

  it("/workflow-approve <id> --reject without --reason decides nothing", async () => {
    const f = await fixture({ "fixture-release": APPROVAL });
    await f.run("/fixture-release v2");
    await until(() => f.decisions.parked("bg-1"), "the lane to park");
    const task = f.background.tasks[0]!;
    const before = await new FileWorkflowRunStore(f.storePath).get(task.workflowRun.runId);
    expect(await f.run("/workflow-approve bg-1 --reject")).toContain("Add a reason to reject");
    expect(JSON.parse(await f.run("/workflow-approve bg-1 --reject --json"))).toEqual({
      workflowApprove: { protocol: "omega-chat-saved-workflow/v1", ok: false, id: "bg-1", reason: "missing_reason" }
    });
    expect(f.decisions.parked("bg-1")).toBe(true);
    const after = await new FileWorkflowRunStore(f.storePath).get(task.workflowRun.runId);
    expect(after?.status).toBe("waiting");
    expect(after?.updatedAt).toBe(before?.updatedAt);
    // A rejection with a reason takes the fallback branch.
    await f.run("/workflow-approve bg-1 --reject --reason not ready");
    await task.promise;
    const decided = await new FileWorkflowRunStore(f.storePath).get(task.workflowRun.runId);
    expect(decided?.run.output).toMatchObject({ action: "hold", because: "not ready" });
  });

  it("/workflow-approve on an unknown task reports not_found with the saved-workflow protocol", async () => {
    const f = await fixture({ "fixture-release": APPROVAL });
    expect(JSON.parse(await f.run("/workflow-approve bg-1 --json"))).toEqual({
      workflowApprove: { protocol: "omega-chat-saved-workflow/v1", ok: false, id: "bg-1", reason: "not_found" }
    });
  });

  it("a chat-started run is visible to workflowRunApprovalRequests from the CLI store", async () => {
    const f = await fixture({ "fixture-release": APPROVAL });
    await f.run("/fixture-release v3");
    await until(() => f.decisions.parked("bg-1"), "the lane to park");
    const task = f.background.tasks[0]!;
    const records = await new FileWorkflowRunStore(f.storePath).list();
    expect(records).toHaveLength(1);
    expect(records[0]!.id).toBe(task.workflowRun.runId);
    expect(workflowRunApprovalRequests(records[0]!).map((request) => request.approvalId)).toEqual(["release-approval"]);
    task.controller.abort();
    await task.promise;
    expect(task.status).toBe("cancelled");
    // The cancelled lane leaves the stored run waiting, resumable from the CLI.
    expect((await new FileWorkflowRunStore(f.storePath).get(task.workflowRun.runId))?.status).toBe("waiting");
    for (const status of ["cancelled", "stale"]) {
      task.status = status;
      const refusal = await f.run("/workflow-approve bg-1");
      expect.soft(refusal).toContain(`${status}, so no lane here is waiting for the decision. The stored run is waiting for approval release-approval (step approve):`);
      expect.soft(refusal).toContain(`omega workflow approve ${task.workflowRun.runId} --run-store ${f.storePath}`);
    }
  });

  it("an agent step naming an agent other than the chat agent is refused with unknown_agent", async () => {
    const f = await fixture({ "fixture-foreign": FOREIGN_AGENT });
    const receipt = await f.run("/fixture-foreign");
    expect(receipt).toContain("unknown_agent:fixture-writer");
    expect(f.background.tasks).toHaveLength(0);
    expect(f.provider.calls).toBe(0);
  });

  it("runs a saved workflow tool step through the normal approval gate", async () => {
    const toolStep = {
      ...SIMPLE,
      id: "fixture-tool",
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "tool", label: "Run", config: { tool: "fixture_shell", arguments: { command: "echo fixture" } } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.draft" } }
      ]
    };
    let executions = 0;
    const shell: ToolDefinition = {
      name: "fixture_shell", description: "Fixture shell", inputSchema: { type: "object" },
      annotations: { approval: { mode: "always" } },
      execute: () => { executions += 1; return "fixture output"; }
    };
    const f = await fixture({ "fixture-tool": toolStep }, [shell], { approve: true });
    await f.run("/fixture-tool");
    const task = f.background.tasks[0]!;
    await task.promise;
    expect(task.status).toBe("done");
    expect(task.result).toBe("fixture output");
    expect(executions).toBe(1);
  });

  it("does not execute a refused saved workflow tool step", async () => {
    const toolStep = {
      ...SIMPLE,
      id: "fixture-tool-refused",
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "tool", label: "Run", config: { tool: "fixture_shell", arguments: { command: "echo fixture" } } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.draft.content" } }
      ]
    };
    let executions = 0;
    const shell: ToolDefinition = {
      name: "fixture_shell", description: "Fixture shell", inputSchema: { type: "object" },
      annotations: { approval: { mode: "always" } },
      execute: () => { executions += 1; return "must not run"; }
    };
    const f = await fixture({ "fixture-tool-refused": toolStep }, [shell]);
    await f.run("/fixture-tool-refused");
    const task = f.background.tasks[0]!;
    await task.promise;
    expect(task.status).toBe("failed");
    expect(task.error).toContain("Tool approval is required");
    expect(executions).toBe(0);
  });

  it("allows a tool step nested inside a node's config", async () => {
    const { savedWorkflowStartRefusal } = await loadLane();
    const nested = {
      ...SIMPLE,
      nodes: [
        { id: "input", kind: "input" },
        { id: "draft", kind: "map", config: { workflow: { nodes: [{ id: "inner", kind: "tool", config: { tool: "fixture_shell" } }] } } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.draft" } }
      ]
    };
    const refusal = savedWorkflowStartRefusal(
      { command: "/fixture-nested", name: "fixture-nested", summary: "", scope: "user", path: "/tmp/fixture-nested.workflow.json", workflow: nested as never },
      { workspaceRoot: "/tmp", env: {}, getAgentSpec: () => ({ id: "fixture-chat" }) } as never
    );
    expect(refusal).toBeUndefined();
  });
});

describe("saved workflow lanes in an undecided directory", { timeout: 120_000 }, () => {
  it("an undecided directory registers no /<name> command and starts no lane, and /workflow-approve stays", async () => {
    const f = await fixture({ "fixture-notes": SIMPLE }, [], { trusted: false });
    expect(f.loaded.accepted).toEqual([]);
    expect(f.loaded.notes).toContainEqual(expect.objectContaining({ reason: "directory_reduced" }));
    expect(f.commands.has("/fixture-notes")).toBe(false);
    expect(f.commands.has("/workflow-approve")).toBe(true);
    await expect(f.run("/fixture-notes v1.2")).rejects.toThrow("no command /fixture-notes");
    expect(f.background.tasks).toEqual([]);
    expect(existsSync(f.storePath)).toBe(false);
  });
});

describe("saved workflow lanes on the chat background runtime", { timeout: 120_000 }, () => {
  it("a saved workflow lane parks, is approved, settles done and persists its workflowRun ref", async () => {
    const { createChatBackgroundRuntime } = await import("./background-runtime.js");
    const { browserOriginPolicyFromConfig } = await import("./browser-origin-policy.js");
    const { restoreBackgroundTaskRecords } = await import("./session-controls.js");
    const { InMemoryDurableRunStore } = await import("@omega/core");
    const lane = await loadLane();
    const { loadSavedWorkflows } = await loadWorkflows();
    const home = dir("omega-swl-home-");
    const root = dir("omega-swl-ws-", { ".omega/workflows/fixture-release.workflow.json": JSON.stringify(APPROVAL) });
    const env = { OMEGA_HOME: home, OMEGA_APPROVER: "fixture-approver" } as NodeJS.ProcessEnv;
    // The operator trusted this workspace: an undecided directory runs reduced and admits no workspace workflow.
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "fixture-trusted", env });
    const provider = new ScriptedProvider();
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory, tools: [] });
    const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [] };
    const sessionStore = new InMemoryDurableRunStore();
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "fixture-session", workspaceId: "fixture-project" },
      metadata: { chatSessionId: "fixture-session", projectId: "fixture-project" }
    });
    const out: string[] = [];
    const io = { stdout: { write: (chunk: string) => { out.push(chunk); return true; } }, env } as any;
    const background = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app, provider, memory, tools: [], io, isTty: false, json: false,
      sessionStore, sessionRecord, sessionId: "fixture-session", projectId: "fixture-project", workspaceRoot: root,
      getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => []
    } as any);
    const input = {
      workspaceRoot: root, env, io, json: false,
      getRuntime: () => app.runtime, getAgentSpec: () => agent, getTools: () => [],
      getSessionId: () => "fixture-session", projectId: "fixture-project", backgroundRuntime: background
    };
    const decisions = lane.createSavedWorkflowDecisionRegistry();
    const [descriptor] = loadSavedWorkflows(root, () => false, { env }).accepted;
    const start = lane.createSavedWorkflowSlashCommand(descriptor!, input, decisions);
    const [approve] = lane.createSavedWorkflowControlSlashCommands(input, decisions);
    await start.run("/fixture-release v4", { pendingTurnInput: undefined } as any);
    const id = background.getBackgroundTasks()[0]!.id;
    await until(() => decisions.parked(id), "the lane to park");
    expect(background.getBackgroundTasks()[0]).toMatchObject({ status: "running", target: "workflow", workflowRun: { phase: "waiting" } });
    await approve!.run(`/workflow-approve ${id} --reason fixture ok`, { pendingTurnInput: undefined } as any);
    await background.getBackgroundTasks()[0]!.promise;
    const task = background.getBackgroundTasks()[0]!;
    expect(task.status).toBe("done");
    expect(task.workflowRun).toMatchObject({ phase: "succeeded", command: "/fixture-release" });
    await background.checkpointBackgroundTasks();
    const persisted = (await sessionStore.list()).find((candidate) => candidate.id === sessionRecord.id);
    const restored = persisted === undefined ? [] : restoreBackgroundTaskRecords(persisted);
    expect(restored.find((candidate) => candidate.id === id)?.workflowRun).toMatchObject({ phase: "succeeded", runId: task.workflowRun!.runId });
    expect(out.join("")).toContain("waiting for approval release-approval");
    await background.shutdown();
  });
});
