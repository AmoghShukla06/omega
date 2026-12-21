import { describe, expect, it, vi } from "vitest";
import type { ChatBackgroundExternalLaneContext } from "./background-runtime.js";
import { createLaneFixture, ScriptedProvider, settle } from "./lane-runtime-fixture.test-helper.js";

const ref = (phase: "running" | "waiting" | "succeeded" | "failed" = "running") => ({
  protocol: "omega-chat-background-workflow-run/v1" as const,
  command: "/release-notes",
  workflowId: "release-notes",
  workflowPath: "/tmp/fixture/.omega/workflows/release-notes.workflow.json",
  scope: "workspace" as const,
  storePath: "/tmp/fixture/.omega/workflow-runs.json",
  phase,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("external background lanes", () => {
  it("startExternalLane lists a running task and settles it done with the outcome result", async () => {
    const fixture = await createLaneFixture({ provider: new ScriptedProvider([]) });
    const gate = deferred<void>();
    const started = await fixture.runtime.startExternalLane({
      target: "workflow",
      task: "/release-notes v1.2",
      workflowRun: ref(),
      run: async () => {
        await gate.promise;
        return { status: "done", result: "release notes drafted", workflowRun: ref("succeeded") };
      },
    });
    expect(started).toEqual({ ok: true, id: "bg-1" });
    expect(fixture.runtime.tasks[0]).toMatchObject({ id: "bg-1", target: "workflow", task: "/release-notes v1.2", status: "running" });
    gate.resolve();
    await settle(fixture.runtime);
    expect(fixture.runtime.tasks[0]).toMatchObject({ status: "done", result: "release notes drafted", workflowRun: { phase: "succeeded" } });
    const [durable] = await fixture.durableTasks();
    expect(durable).toMatchObject({ status: "done", result: "release notes drafted" });
  });

  it("cancelBackgroundTask aborts an external lane's signal and keeps it cancelled", async () => {
    const fixture = await createLaneFixture({ provider: new ScriptedProvider([]) });
    let signal: AbortSignal | undefined;
    await fixture.runtime.startExternalLane({
      target: "workflow",
      task: "/release-notes",
      workflowRun: ref(),
      run: (ctx) => new Promise((_resolve, reject) => {
        signal = ctx.signal;
        ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await fixture.runtime.cancelBackgroundTask("bg-1", false);
    expect(signal?.aborted).toBe(true);
    await settle(fixture.runtime);
    expect(fixture.runtime.tasks[0]?.status).toBe("cancelled");
    const [durable] = await fixture.durableTasks();
    expect(durable?.status).toBe("cancelled");
  });

  it("cancelBackgroundTask all aborts every running external lane and returns a summary", async () => {
    const fixture = await createLaneFixture({ provider: new ScriptedProvider([]) });
    const signals: AbortSignal[] = [];
    const run = (ctx: ChatBackgroundExternalLaneContext) => new Promise<never>((_resolve, reject) => {
      signals.push(ctx.signal);
      ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    await fixture.runtime.startExternalLane({ target: "workflow", task: "/release-notes one", workflowRun: ref(), run });
    await fixture.runtime.startExternalLane({ target: "workflow", task: "/release-notes two", workflowRun: ref(), run });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const receipt = await fixture.runtime.cancelBackgroundTask("all", true);

    expect(JSON.parse(receipt)).toMatchObject({
      cancelTask: {
        protocol: "omega-chat-background-lane/v0",
        ok: true,
        scope: "all",
        count: 2,
        cancelled: [
          { id: "bg-1", previousStatus: "running" },
          { id: "bg-2", previousStatus: "running" }
        ]
      }
    });
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await settle(fixture.runtime);
    expect(fixture.runtime.tasks.map((task) => task.status)).toEqual(["cancelled", "cancelled"]);
  });

  it("an external lane's workflowRun ref is persisted and restored", async () => {
    const fixture = await createLaneFixture({ provider: new ScriptedProvider([]) });
    const parked = deferred<void>();
    const hold = deferred<void>();
    await fixture.runtime.startExternalLane({
      target: "workflow",
      task: "/release-notes",
      workflowRun: ref(),
      run: async (ctx) => {
        ctx.update({ workflowRun: { ...ref("waiting"), runId: "run-1", approvals: [{ approvalId: "release-approval", nodeId: "approve" }] } });
        await ctx.checkpoint();
        parked.resolve();
        await hold.promise;
        return { status: "done" };
      },
    });
    await parked.promise;
    const [durable] = await fixture.durableTasks();
    expect(durable).toMatchObject({ status: "running", workflowRun: { phase: "waiting", runId: "run-1", approvals: [{ approvalId: "release-approval" }] } });
    const restored = await createLaneFixture({
      provider: new ScriptedProvider([]), sessionStore: fixture.sessionStore, sessionRecord: await fixture.durable(),
    });
    expect(restored.runtime.tasks[0]).toMatchObject({ status: "stale", target: "workflow", workflowRun: { phase: "waiting", runId: "run-1" } });
    hold.resolve();
    await settle(fixture.runtime);
  });

  it("resumeBackgroundTask on a stale external lane delegates to the registered resumer", async () => {
    const first = await createLaneFixture({ provider: new ScriptedProvider([]) });
    const hold = deferred<void>();
    await first.runtime.startExternalLane({
      target: "workflow", task: "/release-notes", workflowRun: ref(),
      run: async (ctx) => { await ctx.checkpoint(); await hold.promise; return { status: "done" }; },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const restored = await createLaneFixture({
      provider: new ScriptedProvider([]), sessionStore: first.sessionStore, sessionRecord: await first.durable(),
    });
    hold.resolve();
    const seen: string[] = [];
    restored.runtime.registerExternalLaneResumer("workflow", (task) => {
      seen.push(task.id);
      return { target: "workflow", task: task.task, ...(task.workflowRun !== undefined ? { workflowRun: task.workflowRun } : {}), run: async () => ({ status: "done" as const, result: "resumed run" }) };
    });
    const receipt = await restored.runtime.resumeBackgroundTask("bg-1", false);
    expect(seen).toEqual(["bg-1"]);
    expect(receipt).toContain("bg-1");
    await settle(restored.runtime);
    expect(restored.runtime.tasks[0]).toMatchObject({ id: "bg-1", status: "done", result: "resumed run" });
    expect(restored.runtime.tasks).toHaveLength(1);
  });

  it("ctx.notify writes to the runtime io, and to stderr under --json", async () => {
    const human = await createLaneFixture({ provider: new ScriptedProvider([]) });
    let notify: ChatBackgroundExternalLaneContext["notify"] | undefined;
    await human.runtime.startExternalLane({
      target: "workflow", task: "/release-notes", workflowRun: ref(),
      run: async (ctx) => { notify = ctx.notify; ctx.notify("step draft done\n"); return { status: "done" }; },
    });
    await settle(human.runtime);
    expect(notify).toBeDefined();
    expect(human.stdout.join("")).toContain("step draft done");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const json = await createLaneFixture({ provider: new ScriptedProvider([]), json: true });
      await json.runtime.startExternalLane({
        target: "workflow", task: "/release-notes", workflowRun: ref(),
        run: async (ctx) => { ctx.notify("json step note\n"); return { status: "done" }; },
      });
      await settle(json.runtime);
      expect(json.stdout.join("")).not.toContain("json step note");
      expect(stderr.mock.calls.map((call) => String(call[0])).join("")).toContain("json step note");
    } finally {
      stderr.mockRestore();
    }
  });
});
