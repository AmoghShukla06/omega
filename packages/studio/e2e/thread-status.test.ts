// A thread's status while a tool call waits for a person, end to end at the API: the BUILT `omega dev` CLI as a real OS
// process on a copy of the Studio fixture project, with its real worker (which runs `support-tools` and its
// destructive write_file) and its real SQLite dev store. `support-tools` uses a function model (deterministic) from
// @omega/core/testing. The run index says running while write_file waits; every thread read says what the page's
// header says for its runs (studioShownThread over the thread's runs), the status filter lists exactly the threads
// that say it, and delete stays refused while the run's attempt is live. Fake detector: writes.log has exactly the
// writes the approvals allowed.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { StudioClientError, studioShownThread, type StudioInterrupt, type StudioThread, type StudioThreadStatus } from "@omega/studio-protocol";
import { listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { cli, fixtureCopy, killDevs, poll, removeTempDirs, startDev, tempDir, type Dev } from "./dev-cli.js";

const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };
const NOTE2 = { note: "Second note.", file: "ticket-43.txt" };

beforeAll(() => { if (!existsSync(cli)) throw new Error(`This e2e drives the built CLI; build it first: ${cli} is missing`); });
afterEach(() => { killDevs(); });
afterAll(async () => { await removeTempDirs(); });

async function devWithOutbox(name: string): Promise<{ dev: Dev; outbox: string }> {
  const project = await fixtureCopy(name);
  const outbox = path.join(await tempDir(`${name}-outbox`), "outbox");
  return { dev: await startDev(project, [], { OMEGA_STUDIO_FIXTURE_OUT: outbox }), outbox };
}

const writes = (outbox: string) => existsSync(path.join(outbox, "writes.log"))
  ? readFileSync(path.join(outbox, "writes.log"), "utf8").split("\n").filter(Boolean)
  : [];

async function toolWait(dev: Dev, runId: string, except?: string): Promise<StudioInterrupt> {
  const list = await poll(() => listInterrupts(dev.client, { runId }),
    (answer) => answer.interrupts.some((item) => item.kind === "tool" && item.id !== except), "write_file waiting for a person");
  return list.interrupts.find((item) => item.kind === "tool" && item.id !== except)!;
}

/** The thread as read and as listed, its status the rule over its runs, and the status filters that list it. */
async function threadSays(dev: Dev, threadId: string): Promise<{ thread: StudioThread; filters: StudioThreadStatus[] }> {
  const thread = await dev.client.getThread(threadId);
  expect(thread.status, JSON.stringify(thread.runs)).toBe(studioShownThread(thread.runs).status);
  const listed = (await dev.client.listThreads({ entry: "support-tools" })).threads.find((item) => item.id === threadId);
  expect(listed?.status).toBe(thread.status);
  const filters: StudioThreadStatus[] = [];
  for (const status of ["idle", "busy", "waiting", "paused", "interrupted", "error"] as const) {
    if ((await dev.client.listThreads({ entry: "support-tools", status })).threads.some((item) => item.id === threadId)) filters.push(status);
  }
  return { thread, filters };
}

const refusal = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as StudioClientError);

describe("a thread's status while write_file waits (built CLI, real worker; function model (deterministic))", () => {
  it("one run waits: the run index says running, the thread says waiting and only the Waiting filter lists it; delete is refused; " +
    "approved, it is idle", async () => {
    const { dev, outbox } = await devWithOutbox("thread-status-one");
    const thread = await dev.client.createThread({ entryId: "support-tools" });
    const run = await dev.client.runOnThread(thread.id, { input: NOTE }, { background: true });
    const waiting = await toolWait(dev, run.id);
    // The run read shows the person-facing wait (waiting); the index rows below still say running, with toolCallWaiting.
    expect((await dev.client.getRun(run.id)).status).toBe("waiting");
    expect((await dev.client.listRuns()).runs.find((item) => item.id === run.id)?.status).toBe("running");
    const asked = await threadSays(dev, thread.id);
    expect(asked.thread).toMatchObject({ status: "waiting", runs: [{ id: run.id, status: "running", toolCallWaiting: true }] });
    expect(asked.filters).toEqual(["waiting"]);
    expect(await refusal(dev.client.deleteThread(thread.id))).toMatchObject({ status: 409, code: "thread_busy" });
    expect((await resolveInterrupt(dev.client, waiting.id, { decision: "approve" })).run.status).toBe("succeeded");
    const done = await threadSays(dev, thread.id);
    expect(done.thread).toMatchObject({ status: "idle", runs: [{ id: run.id, status: "succeeded", toolCallWaiting: false }] });
    expect(done.filters).toEqual(["idle"]);
    expect(writes(outbox)).toEqual([NOTE.file]);
  }, 90_000);

  it("two runs: the older waits while the newest is approved and done; the thread says waiting (nothing runs), not Running and not " +
    "Done; rejected, it is idle with one write", async () => {
    const { dev, outbox } = await devWithOutbox("thread-status-two");
    const thread = await dev.client.createThread({ entryId: "support-tools" });
    const first = await dev.client.runOnThread(thread.id, { input: NOTE }, { background: true });
    const firstWait = await toolWait(dev, first.id);
    const second = await dev.client.runOnThread(thread.id, { input: NOTE2 }, { background: true });
    const secondWait = await toolWait(dev, second.id);
    const both = await threadSays(dev, thread.id);
    expect(both.thread.runs.map((item) => item.toolCallWaiting)).toEqual([true, true]);
    expect(both.filters).toEqual(["waiting"]);
    expect((await resolveInterrupt(dev.client, secondWait.id, { decision: "approve" })).run.status).toBe("succeeded");
    const older = await threadSays(dev, thread.id);
    expect(older.thread).toMatchObject({
      status: "waiting", lastRunId: second.id, lastRunStatus: "succeeded",
      runs: [{ id: first.id, status: "running", toolCallWaiting: true }, { id: second.id, status: "succeeded", toolCallWaiting: false }]
    });
    expect(older.filters).toEqual(["waiting"]);
    expect(await refusal(dev.client.deleteThread(thread.id))).toMatchObject({ status: 409, code: "thread_busy" });
    expect((await resolveInterrupt(dev.client, firstWait.id, { decision: "reject", reason: "not this file" })).run.status).toBe("succeeded");
    expect((await threadSays(dev, thread.id)).filters).toEqual(["idle"]);
    expect(writes(outbox)).toEqual([NOTE2.file]);
  }, 90_000);

  it("Continue of an older run: its worker dies while it waits (Interrupted), a newer run on the thread is done, then Continue asks " +
    "again and the thread says waiting, not Running", async () => {
    const { dev, outbox } = await devWithOutbox("thread-status-continue");
    const thread = await dev.client.createThread({ entryId: "support-tools" });
    const worker = (await dev.client.info()).worker!;
    const first = await dev.client.runOnThread(thread.id, { input: NOTE }, { background: true });
    await toolWait(dev, first.id);
    process.kill(worker.pid!, "SIGKILL");
    const interrupted = await poll(() => dev.client.getRun(first.id), (run) => run.status === "interrupted", "interrupted");
    expect((await threadSays(dev, thread.id)).filters).toEqual(["interrupted"]);
    await poll(() => dev.client.info(), (info) => info.worker?.state === "ready" && info.worker.pid !== worker.pid, "the next worker");
    const second = await dev.client.runOnThread(thread.id, { input: NOTE2 }, { background: true });
    const secondWait = await toolWait(dev, second.id);
    expect((await threadSays(dev, thread.id)).filters).toEqual(["waiting"]);
    expect((await resolveInterrupt(dev.client, secondWait.id, { decision: "approve" })).run.status).toBe("succeeded");
    expect((await threadSays(dev, thread.id)).thread).toMatchObject({ status: "idle", lastRunId: second.id });
    await dev.client.continueRun(first.id, { checkpointId: interrupted.lastCheckpointId! }, { background: true });
    const again = await toolWait(dev, first.id);
    const continued = await threadSays(dev, thread.id);
    expect(continued.thread).toMatchObject({
      status: "waiting", lastRunId: second.id, lastRunStatus: "succeeded",
      runs: [{ id: first.id, status: "running", toolCallWaiting: true }, { id: second.id, status: "succeeded", toolCallWaiting: false }]
    });
    expect(continued.filters).toEqual(["waiting"]);
    expect((await resolveInterrupt(dev.client, again.id, { decision: "approve" })).run.status).toBe("succeeded");
    expect((await threadSays(dev, thread.id)).filters).toEqual(["idle"]);
    expect(writes(outbox)).toEqual([NOTE2.file, NOTE.file]);
  }, 120_000);
});
