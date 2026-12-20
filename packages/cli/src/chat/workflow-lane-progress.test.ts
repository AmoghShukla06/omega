import type { AgentWorkflowStreamEvent } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import type { ChatBackgroundWorkflowRunRef } from "./background-workflow-ref.js";

vi.mock("@omega/core", () => {
  throw new Error("Workflow lane progress must not load the core runtime");
});

const load = () => import("./workflow-lane-progress.js");

const NODES = [
  { id: "collect", kind: "input" as const, label: "Collect notes" },
  { id: "draft", kind: "agent" as const, label: "Draft summary" },
  { id: "sample-approval", kind: "approval" as const },
  { id: "publish", kind: "output" as const },
];

function event(kind: AgentWorkflowStreamEvent["kind"], extra: Partial<AgentWorkflowStreamEvent> = {}): AgentWorkflowStreamEvent {
  return {
    kind,
    timestamp: "2026-01-02T00:00:01.000Z",
    workflowId: "sample-flow",
    workflowRunId: "wfrun-sample-1",
    traceId: "trace-sample-1",
    ...extra,
  };
}

function ref(overrides: Partial<ChatBackgroundWorkflowRunRef> = {}): ChatBackgroundWorkflowRunRef {
  return {
    protocol: "omega-chat-background-workflow-run/v1",
    command: "/sample-flow",
    workflowId: "sample-flow",
    workflowPath: "/tmp/sample/.omega/workflows/sample-flow.workflow.json",
    scope: "workspace",
    storePath: "/tmp/sample/.omega/workflow-runs.json",
    runId: "wfrun-sample-1",
    phase: "running",
    ...overrides,
  };
}

describe("workflow lane progress", () => {
  it("reduceWorkflowLaneProgress marks steps running, done, failed and waiting from stream events", async () => {
    const { initialWorkflowLaneProgress, reduceWorkflowLaneProgress } = await load();
    const initial = initialWorkflowLaneProgress({ nodes: NODES }, () => "2026-01-02T00:00:00.000Z");
    expect(initial).toEqual({
      steps: [
        { nodeId: "collect", kind: "input", label: "Collect notes", state: "pending" },
        { nodeId: "draft", kind: "agent", label: "Draft summary", state: "pending" },
        { nodeId: "sample-approval", kind: "approval", state: "pending" },
        { nodeId: "publish", kind: "output", state: "pending" },
      ],
      supersteps: 0,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });

    let progress = reduceWorkflowLaneProgress(initial, event("workflow.superstep.started", { superstep: 1 }));
    expect(progress.supersteps).toBe(1);
    progress = reduceWorkflowLaneProgress(progress, event("workflow.step.started", { nodeId: "collect", attempt: 1 }));
    expect(progress.steps[0]?.state).toBe("running");
    progress = reduceWorkflowLaneProgress(progress, event("workflow.step.finished", { nodeId: "collect" }));
    expect(progress.steps[0]?.state).toBe("done");
    progress = reduceWorkflowLaneProgress(progress, event("workflow.step.started", { nodeId: "draft", attempt: 1 }));
    progress = reduceWorkflowLaneProgress(progress, event("workflow.step.retrying", { nodeId: "draft", attempt: 2 }));
    expect(progress.steps[1]).toMatchObject({ state: "retrying", attempts: 2 });
    progress = reduceWorkflowLaneProgress(progress, event("workflow.step.failed", { nodeId: "draft", attempt: 2 }));
    expect(progress.steps[1]).toMatchObject({ state: "failed", attempts: 2 });
    progress = reduceWorkflowLaneProgress(progress, event("workflow.step.waiting", { nodeId: "sample-approval" }));
    expect(progress.steps[2]?.state).toBe("waiting_for_input");
    expect(progress.updatedAt).toBe("2026-01-02T00:00:01.000Z");

    // A forwarded child event belongs to a nested run and leaves this run's rows alone.
    const child = reduceWorkflowLaneProgress(progress, event("workflow.step.finished", { nodeId: "publish", path: ["nested"] }));
    expect(child.steps[3]?.state).toBe("pending");
    // A finished step event whose result says skipped is shown as skipped.
    const skipped = reduceWorkflowLaneProgress(progress, event("workflow.step.finished", {
      nodeId: "publish",
      step: { nodeId: "publish", kind: "output", status: "skipped", superstep: 2, startedAt: "x", endedAt: "x", input: null },
    }));
    expect(skipped.steps[3]?.state).toBe("skipped");
    // Model stream chatter does not churn the progress object.
    expect(reduceWorkflowLaneProgress(progress, event("workflow.model.stream", { nodeId: "draft" }))).toBe(progress);
    // An unseen node id (for example a Send instance) is appended.
    const extra = reduceWorkflowLaneProgress(progress, event("workflow.step.started", { nodeId: "draft#2", nodeKind: "agent" }));
    expect(extra.steps.at(-1)).toMatchObject({ nodeId: "draft#2", kind: "agent", state: "running" });
  });

  it("normalizes timeout and failed-before-start workflow failures with reason codes", async () => {
    const { initialWorkflowLaneProgress, reduceWorkflowLaneProgress } = await load();
    const initial = initialWorkflowLaneProgress({ nodes: NODES }, () => "2026-01-02T00:00:00.000Z");
    const timedOut = reduceWorkflowLaneProgress(initial, event("workflow.step.failed", {
      nodeId: "collect",
      metadata: { reasonCode: "deadline_exceeded" },
    }));
    expect(timedOut.steps[0]).toMatchObject({ state: "timed_out", reasonCode: "deadline_exceeded" });
    const early = reduceWorkflowLaneProgress(initial, event("workflow.step.failed", {
      nodeId: "draft",
      metadata: { reasonCode: "before_start" },
    }));
    expect(early.steps[1]).toMatchObject({ state: "failed_early", reasonCode: "before_start" });
  });

  it("formatWorkflowLaneProgress prints one row per step under a done/total header", async () => {
    const { formatWorkflowLaneProgress } = await load();
    const text = formatWorkflowLaneProgress(ref({
      phase: "waiting",
      approvals: [{ approvalId: "approval-sample-1", nodeId: "sample-approval", reason: "sign off" }],
      progress: {
        steps: [
          { nodeId: "collect", kind: "input", label: "Collect notes", state: "done", attempts: 1 },
          { nodeId: "draft", kind: "agent", label: "Draft summary", state: "done", attempts: 2 },
          { nodeId: "sample-approval", kind: "approval", state: "waiting" },
          { nodeId: "publish", kind: "output", state: "pending" },
        ],
        supersteps: 3,
        updatedAt: "2026-01-02T00:00:01.000Z",
      },
    }), { indent: "  " });
    const lines = text.split("\n");
    expect(lines[0]).toContain("/sample-flow");
    expect(lines[0]).toContain("2/4 steps");
    expect(lines[0]).toContain("waiting");
    expect(lines.every((line) => line.startsWith("  "))).toBe(true);
    const stepRows = lines.filter((line) => /^\s+\S+ (Collect notes|Draft summary|sample-approval|publish) /.test(line));
    expect(stepRows).toHaveLength(4);
    expect(text).toContain("Collect notes [input] done (1 attempt)");
    expect(text).toContain("Draft summary [agent] done (2 attempts)");
    expect(text).toContain("sample-approval [approval] waiting_for_input");
    expect(text).toContain("approval-sample-1");
    expect(text).toContain("wfrun-sample-1");

    const bare = formatWorkflowLaneProgress(ref());
    expect(bare.split("\n")[0]).toContain("/sample-flow");
    expect(bare).toContain("running");
  });

  it("formatWorkflowLaneStepNotice names the lane, the step and its state", async () => {
    const { formatWorkflowLaneStepNotice } = await load();
    const progressRef = ref({
      progress: {
        steps: [
          { nodeId: "collect", kind: "input", state: "done" },
          { nodeId: "draft", kind: "agent", label: "Draft summary", state: "failed" },
        ],
        supersteps: 2,
        updatedAt: "2026-01-02T00:00:01.000Z",
      },
    });
    const notice = formatWorkflowLaneStepNotice({
      taskId: "bg-4",
      ref: progressRef,
      step: { nodeId: "draft", kind: "agent", label: "Draft summary", state: "failed" },
    });
    expect(notice).toContain("bg-4");
    expect(notice).toContain("/sample-flow");
    expect(notice).toContain("Draft summary");
    expect(notice).toContain("failed");
    expect(notice).toContain("1/2");
    expect(notice).not.toContain("\n");
    expect(formatWorkflowLaneStepNotice({ taskId: "bg-4", ref: { ...progressRef, phase: "succeeded" } })).toContain("succeeded");
  });
});
