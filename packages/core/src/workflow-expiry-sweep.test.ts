import { describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  InMemoryWorkflowRunStore,
  claimWaitingWorkflowRun,
  createOmega,
  defineWorkflow,
  expireDueWorkflowRuns,
  expireWorkflowRunWaits,
  inputStep,
  outputStep,
  waitStep,
  workflowRunDisplayStatus,
  workflowRunExpiryMark,
  type WorkflowRunStore
} from "./index.js";

const flow = defineWorkflow({
  name: "Reply or move on",
  steps: [
    inputStep(),
    waitStep("reply", { resumeKey: "customer-reply", expiresAfterMs: 1000, onExpire: { value: "no reply" } }),
    outputStep("final", { input: { answer: "{{nodes.reply.value}}", expired: "{{nodes.reply.expired}}" } })
  ]
});
const forever = defineWorkflow({ name: "Forever", steps: [inputStep(), waitStep("reply"), outputStep("final")] });
const quick = defineWorkflow({
  name: "Reply or move on quickly",
  steps: [
    inputStep(),
    waitStep("reply", { resumeKey: "customer-reply", expiresAfterMs: 20, onExpire: { value: "no reply" } }),
    outputStep("final", { input: { answer: "{{nodes.reply.value}}", expired: "{{nodes.reply.expired}}" } })
  ]
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function park(store: InMemoryWorkflowRunStore, workflow: typeof flow, input: string) {
  const app = createOmega();
  const run = await app.runWorkflow(workflow, input);
  return store.save({ workflow: workflow.workflow, input: { input }, run });
}

describe("expireWorkflowRunWaits", () => {
  it("marks a waiting run past its deadline expired, without resuming it", async () => {
    const store = new InMemoryWorkflowRunStore();
    const expiring = await park(store, flow, "T-1");
    const open = await park(store, forever, "T-2");
    const early = await expireWorkflowRunWaits(store, new Date(Date.now()));
    expect(early).toEqual([]);
    const later = new Date(Date.now() + 5000);
    expect(await expireWorkflowRunWaits(store, later)).toEqual([expiring.id]);
    const stored = (await store.get(expiring.id))!;
    expect(stored.status).toBe("waiting");
    expect(stored.run.steps.length).toBe(expiring.run.steps.length);
    expect(stored.run.checkpoints.length).toBe(expiring.run.checkpoints.length);
    const mark = workflowRunExpiryMark(stored);
    expect(mark).toMatchObject({ status: "expired" });
    expect(mark?.reason).toContain("expired");
    expect(workflowRunDisplayStatus(stored)).toBe("expired");
    expect(workflowRunDisplayStatus((await store.get(open.id))!)).toBe("waiting");
    expect(await expireWorkflowRunWaits(store, later)).toEqual([]);
  });

  it("leaves a claimed run alone", async () => {
    const store = new InMemoryWorkflowRunStore();
    const expiring = await park(store, flow, "T-3");
    await claimWaitingWorkflowRun(store, expiring.id, { source: "test" });
    expect(await expireWorkflowRunWaits(store, new Date(Date.now() + 5000))).toEqual([]);
  });

  it("keeps resume an explicit step: it takes onExpire and the run is no longer shown expired", async () => {
    // The runner reads the real clock on resume, so this run's deadline is short and the test waits past it.
    const store = new InMemoryWorkflowRunStore();
    const expiring = await park(store, quick, "T-4");
    await pause(30);
    expect(await expireWorkflowRunWaits(store)).toEqual([expiring.id]);
    const stored = (await store.get(expiring.id))!;
    expect(workflowRunDisplayStatus(stored)).toBe("expired");
    const app = createOmega();
    const late = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(quick.workflow, { input: "T-4" }, { checkpoint: stored.run.checkpoints.at(-1)! });
    expect(late.output).toEqual({ answer: "no reply", expired: true });
    const resumed = await store.save({ workflow: quick.workflow, input: { input: "T-4" }, run: late, createdAt: stored.createdAt, ...(stored.metadata !== undefined ? { metadata: stored.metadata } : {}) });
    expect(resumed.status).toBe("succeeded");
    expect(workflowRunExpiryMark(resumed)).toBeUndefined();
    expect(workflowRunDisplayStatus(resumed)).toBe("succeeded");
  });

  it("writes nothing to a store without saveIf, so it can never overwrite a concurrent resume", async () => {
    const inner = new InMemoryWorkflowRunStore();
    const expiring = await park(inner, flow, "T-6");
    const plain: WorkflowRunStore = { save: (input) => inner.save(input), get: (id) => inner.get(id), list: (status) => inner.list(status) };
    expect(await expireWorkflowRunWaits(plain, new Date(Date.now() + 5000))).toEqual([]);
    expect(workflowRunExpiryMark((await inner.get(expiring.id))!)).toBeUndefined();
  });

  it("ignores a stale mark whose deadline no longer matches the run", async () => {
    const store = new InMemoryWorkflowRunStore();
    const expiring = await park(store, flow, "T-5");
    await expireWorkflowRunWaits(store, new Date(Date.now() + 5000));
    const stored = (await store.get(expiring.id))!;
    const stale = { ...stored, metadata: { expiry: { ...workflowRunExpiryMark(stored)!, expiresAt: "2000-01-01T00:00:00.000Z" } } };
    expect(workflowRunDisplayStatus(stale)).toBe("waiting");
  });
});

describe("expireDueWorkflowRuns paging and streaming", () => {
  it("resumes all due runs across multiple pages without dropping shifted offsets or buffering all pages first", async () => {
    const store = new InMemoryWorkflowRunStore();
    const parkedPast = createOmega();
    const pastClock = { now: () => Date.now() - 60_000 };
    const dueIds: string[] = [];
    const notDueIds: string[] = [];

    // Seed 260 waiting runs spanning > 1 page (pageSize = 200): mix of due and not-due runs.
    for (let i = 0; i < 260; i += 1) {
      if (i % 5 === 0) {
        const rec = await park(store, flow, `future-${i}`);
        notDueIds.push(rec.id);
      } else {
        const run = await parkedPast.runWorkflow(quick, `due-${i}`, pastClock);
        const saved = await store.save({ workflow: quick.workflow, input: { input: `due-${i}` }, run });
        dueIds.push(saved.id);
      }
    }

    const events: string[] = [];
    const origPage = store.listWaitingExpiryCandidates.bind(store);
    vi.spyOn(store, "listWaitingExpiryCandidates").mockImplementation(async (opts) => {
      events.push(`page:${opts?.offset ?? 0}`);
      return origPage(opts);
    });
    const listSpy = vi.spyOn(store, "list");

    const runner = new AgentWorkflowRunner({ runtime: parkedPast.runtime });
    const result = await expireDueWorkflowRuns(
      store,
      async (record, checkpoint) => {
        events.push(`resume:${record.id}`);
        return runner.resume(record.workflow, record.input, { checkpoint, runId: record.id });
      },
      { at: new Date() }
    );

    expect(listSpy).not.toHaveBeenCalled();
    expect(result.skipped).toEqual([]);
    expect(result.resumed).toHaveLength(dueIds.length);
    for (const id of dueIds) {
      expect((await store.get(id))?.status).toBe("succeeded");
    }
    for (const id of notDueIds) {
      expect((await store.get(id))?.status).toBe("waiting");
    }
    // Streaming invariant: page 0 runs are resumed BEFORE page 2 (second page) is fetched!
    const firstResumeIdx = events.findIndex((e) => e.startsWith("resume:"));
    const secondPageIdx = events.findIndex((e, idx) => idx > 0 && e.startsWith("page:"));
    expect(firstResumeIdx).toBeGreaterThan(-1);
    expect(secondPageIdx).toBeGreaterThan(firstResumeIdx);
  });
});
