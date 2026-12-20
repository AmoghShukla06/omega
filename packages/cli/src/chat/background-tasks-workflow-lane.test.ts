import { describe, expect, it, vi } from "vitest";
import { formatBackgroundArtifact, formatBackgroundTasks, type ChatBackgroundTask } from "./background-tasks.js";
import { createBackgroundExecutionRecorder } from "./background-execution-receipt.js";
import { taskSnapshot } from "./status-formatters.js";

const workflowRun = {
  protocol: "omega-chat-background-workflow-run/v1" as const,
  command: "/release-notes",
  workflowId: "release-notes",
  workflowPath: "/tmp/fixture/.omega/workflows/release-notes.workflow.json",
  scope: "workspace" as const,
  storePath: "/tmp/fixture/.omega/workflow-runs.json",
  runId: "run-1",
  phase: "waiting" as const,
  approvals: [{ approvalId: "release-approval", nodeId: "approve" }],
  progress: { steps: [{ nodeId: "draft", state: "done" as const }, { nodeId: "approve", state: "waiting" as const }], supersteps: 1, updatedAt: "2026-11-26T00:00:00.000Z" },
};

function agentLane(overrides: Partial<ChatBackgroundTask> = {}): ChatBackgroundTask {
  return {
    id: "bg-4", target: "coder", task: "Inspect fixture.", status: "running",
    startedAt: "2026-11-26T00:00:00.000Z", carriedTurns: 0, promise: Promise.resolve(), ...overrides,
  };
}

function lane(overrides: Partial<ChatBackgroundTask> = {}): ChatBackgroundTask {
  return agentLane({ target: "workflow", task: "/release-notes v1.2", workflowRun, ...overrides });
}

describe("workflow lane rows", () => {
  it("formatBackgroundTasks appends the workflow chip and the approve command for a waiting lane", () => {
    const text = formatBackgroundTasks([lane()], false);
    expect(text.split("\n")).toContain("      workflow: waiting for approval: release-approval (step approve)");
    expect(text).toContain("approve : /workflow-approve bg-4 [--reject --reason <why>]");
    const stale = formatBackgroundTasks([lane({ status: "stale" })], false);
    expect(stale).toContain("omega workflow approve run-1 --run-store /tmp/fixture/.omega/workflow-runs.json");
  });

  it("shows a parked reply lane with the resume --value command", () => {
    const task = lane({
      status: "waiting",
      workflowRun: { ...workflowRun, approvals: [], resumeKeys: ["customer-reply"] }
    });
    for (const text of [formatBackgroundTasks([task], false), formatBackgroundArtifact(task, false)]) {
      expect(text).toContain("waiting for input");
      expect(text).toContain("reply   : omega workflow resume run-1 --run-store /tmp/fixture/.omega/workflow-runs.json --value <reply>");
      expect(text).not.toContain("omega workflow approve run-1");
    }
    expect(formatBackgroundTasks([task], false)).toContain("bg-4   waiting");
  });

  it("includes the approval selector in both task views for multiple approvals", () => {
    const task = lane({ workflowRun: { ...workflowRun, approvals: [...workflowRun.approvals, { approvalId: "docs-signoff", nodeId: "docs" }] } });
    for (const text of [formatBackgroundTasks([task], false), formatBackgroundArtifact(task, false)]) {
      expect.soft(text).toContain("approve : /workflow-approve bg-4 --approval <id> [--reject --reason <why>]");
    }
    const detached = { ...task, status: "stale" as const };
    for (const text of [formatBackgroundTasks([detached], false), formatBackgroundArtifact(detached, false)]) {
      expect.soft(text).toContain("approve : omega workflow approve run-1 --run-store /tmp/fixture/.omega/workflow-runs.json --approval <id>");
    }
  });

  it("lists a completed workflow output without implying an artifact is coming", () => {
    const text = formatBackgroundTasks([lane({ status: "done", result: "Fixture output", workflowRun: { ...workflowRun, phase: "succeeded" } })], false);
    expect(text).toContain("result  : Fixture output\n      artifact: none (workflow lane; output above)");
    expect(text).not.toContain("artifact: pending");
    expect(formatBackgroundTasks([agentLane({ status: "done" })], false)).toContain("artifact: pending");
  });

  it("taskSnapshot reports transcript size and the workflow ref only when present", () => {
    const plain = taskSnapshot({ id: "bg-1", target: "researcher", task: "t", status: "done", startedAt: "x", carriedTurns: 0 });
    expect(plain).not.toHaveProperty("transcriptMessages");
    expect(plain).not.toHaveProperty("workflowRun");
    const snapshot = taskSnapshot({ ...lane(), transcript: { messages: [{}, {}, {}] } });
    expect(snapshot).toMatchObject({ transcriptMessages: 3, workflowRun: { runId: "run-1", phase: "waiting" } });
    expect(JSON.stringify(snapshot)).not.toContain("messages");
  });

  it("formatBackgroundArtifact shows the workflow progress for a workflow lane", () => {
    const text = formatBackgroundArtifact(lane(), false);
    expect(text).toContain("workflow /release-notes (release-notes)");
    expect(text).toContain("/workflow-approve bg-4");
    expect(JSON.parse(formatBackgroundArtifact(lane(), true))).toMatchObject({ task: { id: "bg-4", workflowRun: { runId: "run-1" } } });
  });

  it("shows the same approval label in the artifact chip and approval detail", () => {
    const lines = formatBackgroundArtifact(lane(), false).split("\n");
    expect.soft(lines).toContain("    workflow: waiting for approval: release-approval (step approve)");
    expect.soft(lines).toContain("      approval release-approval (step approve)");
  });

  it("masks raw approval IDs and terminal controls at the task display boundary", () => {
    const rawId = "fixture private approval id";
    const nodeId = "ap\u001b[2Jprove\nmore";
    vi.stubEnv("OMEGA_API_KEY", rawId);
    try {
      const task = lane({ workflowRun: { ...workflowRun, approvals: [{ approvalId: rawId, nodeId }] } });
      for (const text of [formatBackgroundTasks([task], false), formatBackgroundArtifact(task, false)]) {
        expect(text).toContain("[redacted] (step approve\\u000amore)");
        expect(text).not.toContain(rawId);
        expect(text).not.toContain("\u001b");
      }
      expect(JSON.parse(formatBackgroundArtifact(task, true)).task.workflowRun.approvals).toEqual([{ approvalId: rawId, nodeId }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("omits the step suffix from task views when the approval ID equals the step ID", () => {
    const task = lane({ workflowRun: { ...workflowRun, approvals: [{ approvalId: "approve", nodeId: "approve" }] } });
    expect(formatBackgroundTasks([task], false).split("\n")).toContain("      workflow: waiting for approval: approve");
    const lines = formatBackgroundArtifact(task, false).split("\n");
    expect.soft(lines).toContain("    workflow: waiting for approval: approve");
    expect.soft(lines).toContain("      approval approve");
    expect(lines.join("\n")).not.toContain("(step approve)");
  });
});


describe("background lane inspection", () => {
  it("shows a released checkout rather than its artifact's snapshot path", () => {
    const worktree = { path: "/fixture/archive/checkout", branch: "fixture-branch", baseRef: "abc", createdAt: "x", diffStat: "fixture edit" };
    const task = agentLane({ status: "done", artifact: {
      id: "artifact-4", taskId: "bg-4", agent: "coder", scope: "all", task: "fixture", result: "fixture result", createdAt: "x", carriedTurns: 0, worktree,
    } });
    const released = formatBackgroundArtifact(task, false);
    expect(released).toContain("worktree: released");
    expect(released).not.toContain(worktree.path);
    expect(released).toContain("fixture edit");
    const live = formatBackgroundArtifact({ ...task, worktree: { ...worktree, path: "/fixture/live/checkout" } }, false);
    expect(live).toContain("/fixture/live/checkout");
    expect(live).not.toContain(worktree.path);
    expect(live).not.toContain("worktree: released");
  });

  it("summarizes execution receipts and separates attempts in /task", () => {
    const first = createBackgroundExecutionRecorder({ availableTools: ["read_fixture"], knownTools: ["read_fixture"] });
    first.observe({ name: "read_fixture", id: "c1", ok: true, content: "private fixture output" });
    first.settle();
    const second = createBackgroundExecutionRecorder({ availableTools: ["read_fixture"], knownTools: ["read_fixture"], prior: first.snapshot() });
    second.noteSteerDelivered(1);
    const task = agentLane({ executionReceipt: second.snapshot() });
    expect(formatBackgroundTasks([task], false)).toContain("execution: 2 attempts");
    const detail = formatBackgroundArtifact(task, false);
    expect(detail).toContain("attempt 1 (start): settled · 1 tool result");
    expect(detail).toContain("attempt 2 (continue): in progress · 0 tool results · 1 steer");
    expect(detail).not.toContain("private fixture output");
    expect(JSON.parse(formatBackgroundArtifact(task, true))).toMatchObject({ task: { executionReceipt: { attempts: [{ ordinal: 1 }, { ordinal: 2 }] } } });
    expect(formatBackgroundArtifact({ ...task, executionReceipt: first.snapshot() }, false)).toContain("attempt 1 (start): settled · 1 tool result");
  });
});
