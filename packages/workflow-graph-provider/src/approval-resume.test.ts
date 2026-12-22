import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow, type WorkflowRunStore } from "@omega/core";
import { createOmegaGraphWorkflowRuntimeHandler } from "./index.js";

const workflow: AgentWorkflow = {
  id: "approval-resume-serialization",
  name: "Approval Resume Serialization",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "gate", kind: "approval", config: { approvalId: "ship", reason: "Review release." } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.gate.approved" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-final", source: "gate", target: "final", condition: { path: "output.approved", exists: true } }
  ]
};

type GraphJob = Parameters<ReturnType<typeof createOmegaGraphWorkflowRuntimeHandler>>[0];
const job = (id: string, operation: "workflow_run" | "workflow_resume", extra: Partial<GraphJob> = {}): GraphJob => ({
  id, adapterId: "graph", operation, objective: "ship", input: "fixture", conversationId: "release", ...extra
});
const decision = (invocationId: string, approved = true) => ({ invocationId, approvalId: "ship", approved, approver: "reviewer" });
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

// Only one chosen operation pauses. All other store operations finish through resolved promises, so
// an event-loop turn drains any unblocked resume without depending on a wall-clock sleep.
function delayedStore(method: "saveIf" | "save" | "list" | "get") {
  const inner = new InMemoryWorkflowRunStore();
  const entered = deferred();
  const released = deferred();
  let armed = false;
  let failure: Error | undefined;
  const pause = async () => {
    if (!armed) return;
    armed = false;
    entered.resolve();
    await released.promise;
    if (failure !== undefined) throw failure;
  };
  const store: WorkflowRunStore = {
    save: async (record) => {
      if (method === "save") await pause();
      return inner.save(record);
    },
    get: async (id) => {
      if (method === "get") await pause();
      return inner.get(id);
    },
    list: async (status) => {
      // Capture the old answer before delaying it, to exercise the stale-resumer-check window too.
      const records = await inner.list(status);
      if (method === "list") await pause();
      return records;
    },
    ...(method !== "save" ? {
      saveIf: async (id, build) => {
        if (method === "saveIf") await pause();
        return inner.saveIf(id, build);
      }
    } satisfies Pick<WorkflowRunStore, "saveIf"> : {})
  };
  return {
    inner, store, entered: entered.promise,
    arm: () => { armed = true; },
    release: (error?: Error) => { failure = error; released.resolve(); }
  };
}

describe("graph approval and checkpoint consumption are serialized", () => {
  it.each([
    ["saveIf", true], ["saveIf", false], ["save", true], ["save", false], ["list", true]
  ] as const)("a delayed %s cannot strand an acknowledged decision (approved=%s)", async (method, approved) => {
    const delay = delayedStore(method);
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow, workflowStore: delay.store });
    const first = await handler(job("first", "workflow_run"));
    expect(first.status).toBe("waiting");
    delay.arm();
    const approval = handler.approve(decision("first", approved));
    await delay.entered;
    let settled = false;
    const resumed = handler(job("second", "workflow_resume", { parentInvocationId: "first" })).then((result) => {
      settled = true;
      return result;
    });
    const duplicate = handler(job("duplicate", "workflow_resume", { parentInvocationId: "first" }));
    let consumedBeforeCommit: boolean;
    try {
      await setImmediate();
      consumedBeforeCommit = settled;
    } finally {
      delay.release();
    }
    const [recorded, result, refused] = await Promise.all([approval, resumed, duplicate]);
    // Assert the externally useful result first: a success acknowledgement must not be orphaned on
    // the old wait. Rejection decisions have exactly the same ordering and durability guarantees.
    expect(result).toMatchObject({ status: "succeeded", output: String(approved) });
    expect(consumedBeforeCommit).toBe(false);
    expect(refused).toMatchObject({ status: "failed", output: expect.stringContaining("already resumed") });
    expect(recorded).toMatchObject({ approved, checkpointId: first.metadata?.terminalCheckpointId });
    const records = await delay.inner.list();
    expect(records.map((record) => record.status)).toEqual(["waiting", "succeeded"]);
    expect(records.map((record) => record.metadata?.approvalDecisions)).toEqual([[recorded], [recorded]]);
    await expect(handler.approve(decision("first"))).rejects.toThrow("already resumed");
  });

  it.each(["saveIf", "save"] as const)("releases a failed %s so a queued resume waits without applying the refused decision", async (method) => {
    const delay = delayedStore(method);
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow, workflowStore: delay.store });
    expect((await handler(job("first", "workflow_run"))).status).toBe("waiting");
    delay.arm();
    const approval = handler.approve(decision("first")).catch((error: unknown) => error);
    await delay.entered;
    const resumed = handler(job("second", "workflow_resume", { parentInvocationId: "first" }));
    delay.release(new Error("approval write refused"));
    expect(await approval).toEqual(new Error("approval write refused"));
    expect(await resumed).toMatchObject({ status: "waiting" });
    expect((await delay.inner.list()).map((record) => record.metadata?.approvalDecisions)).toEqual([undefined, undefined]);
    await handler.approve(decision("second"));
    expect(await handler(job("third", "workflow_resume"))).toMatchObject({ status: "succeeded", output: "true" });
  });

  it("refuses an approval arriving after resume reserves the checkpoint, even while the decision read is pending", async () => {
    const delay = delayedStore("get");
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow, workflowStore: delay.store });
    await handler(job("first", "workflow_run"));
    delay.arm();
    const resumed = handler(job("second", "workflow_resume", { parentInvocationId: "first" }));
    await delay.entered;
    const approval = handler.approve(decision("first")).catch((error: unknown) => error);
    try {
      await setImmediate();
    } finally {
      delay.release();
    }
    expect(await resumed).toMatchObject({ status: "waiting" });
    expect(await approval).toEqual(expect.objectContaining({ message: expect.stringContaining("already resumed") }));
    expect((await delay.inner.list()).map((record) => record.metadata?.approvalDecisions)).toEqual([undefined, undefined]);
  });

  it("releases the reservation after a failed decision read so the same checkpoint can be approved and retried", async () => {
    const delay = delayedStore("get");
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow, workflowStore: delay.store });
    await handler(job("first", "workflow_run"));
    delay.arm();
    const resumed = handler(job("second", "workflow_resume", { parentInvocationId: "first" }));
    await delay.entered;
    delay.release(new Error("decision read refused"));
    expect(await resumed).toMatchObject({ status: "failed", output: "decision read refused" });
    await handler.approve(decision("first"));
    expect(await handler(job("retry", "workflow_resume", { parentInvocationId: "first" }))).toMatchObject({ status: "succeeded", output: "true" });
  });

  it("does not block another checkpoint while an approval write is pending", async () => {
    const delay = delayedStore("saveIf");
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow, workflowStore: delay.store });
    await handler(job("first", "workflow_run"));
    await handler(job("other", "workflow_run", { conversationId: "other" }));
    delay.arm();
    const approval = handler.approve(decision("first"));
    await delay.entered;
    try {
      await handler.approve(decision("other"));
      expect(await handler(job("other-resume", "workflow_resume", { parentInvocationId: "other", conversationId: "other" })))
        .toMatchObject({ status: "succeeded", output: "true" });
    } finally {
      delay.release();
      await approval;
    }
    expect(await handler(job("second", "workflow_resume", { parentInvocationId: "first" }))).toMatchObject({ status: "succeeded", output: "true" });
  });
});
