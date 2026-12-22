// W7 trace honesty, end to end at the API: the BUILT `omega dev` CLI as a real OS process on a copy of the Studio
// fixture project, with its real worker and SQLite dev store. The trace must never claim a state the run is not
// in, and says what the page's header says: while write_file waits for a person (the run index still says running)
// the run, its step and the call say waiting, nothing running; a run whose omega dev was killed (no end recorded)
// says Interrupted, not Running; a Continue (a new attempt,
// under a new workflow run id) that succeeds closes the run as succeeded; a W6 approval run resumed twice says
// succeeded with its earlier waits past. `support-tools` uses a function model (deterministic); `approval-pair` has
// no model. The fake detector: each check reads the trace route and the trace file the same omega dev wrote.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getRunTrace, type StudioRunTrace } from "@omega/studio-protocol";
import { listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { cli, fixtureCopy, killDevs, poll, removeTempDirs, startDev, tempDir, type Dev } from "./dev-cli.js";

const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };

beforeAll(() => { if (!existsSync(cli)) throw new Error(`This e2e drives the built CLI; build it first: ${cli} is missing`); });
afterEach(() => { killDevs(); });
afterAll(async () => { await removeTempDirs(); });

const rows = (trace: StudioRunTrace) => trace.spans.map((span) => [span.kind, span.name, span.status]);
const statusesOf = (trace: StudioRunTrace, name: string) => trace.spans.filter((span) => span.kind === "step" && span.name === name).map((span) => span.status);
/** The trace file's events: each names its attempt and its workflow run id. */
function traceFile(project: string, runId: string): Array<{ kind: string; data: { attempt?: string; workflowRunId?: string } }> {
  return JSON.parse(readFileSync(path.join(project, ".omega", "studio", "traces", `${runId}.json`), "utf8"));
}

async function pendingOf(dev: Dev, runId: string) {
  const list = await poll(() => listInterrupts(dev.client, { runId }), (answer) => answer.interrupts.some((item) => item.status === "pending"),
    "a pending interrupt");
  return list.interrupts.filter((item) => item.status === "pending");
}

describe("omega dev trace honesty (built CLI, real worker; function model (deterministic))", () => {
  it("fake-detector: while write_file waits the trace says waiting (run, step, call), nothing Running, though the index says running; " +
    "omega dev killed then: Interrupted (no span Running); after a restart, Continue waits again under the new attempt, and approve " +
    "closes the run span as succeeded, the killed attempt's step stays Interrupted, nothing says Running", async () => {
    const project = await fixtureCopy("trace-killed");
    const env = { OMEGA_STUDIO_FIXTURE_OUT: path.join(await tempDir("trace-killed-outbox"), "outbox") };
    let dev = await startDev(project, [], env);
    const started = await dev.client.run({ entry: "support-tools", input: NOTE }, { background: true });
    await pendingOf(dev, started.id);
    const live = await getRunTrace(dev.client, started.id);
    // The run read says waiting, like the trace; the run index row still says running.
    expect((await dev.client.getRun(started.id)).status).toBe("waiting");
    expect((await dev.client.listRuns()).runs.find((item) => item.id === started.id)?.status).toBe("running");
    expect(rows(live).filter(([, , status]) => status === "running")).toEqual([]);
    expect(rows(live).filter(([, , status]) => status === "waiting"))
      .toEqual([["run", started.id, "waiting"], ["step", "assist", "waiting"], ["tool", "write_file", "waiting"]]);
    const worker = (await dev.client.info()).worker!.pid!;
    dev.child.kill("SIGKILL");
    try { process.kill(worker, "SIGKILL"); } catch { /* already gone with its parent */ }
    await dev.exited;

    dev = await startDev(project, [], env);
    const interrupted = await poll(() => dev.client.getRun(started.id), (run) => run.status === "interrupted", "interrupted");
    const crashed = await getRunTrace(dev.client, started.id);
    expect(crashed.spans[0]).toMatchObject({ kind: "run", status: "interrupted", endedAt: null });
    expect(rows(crashed).filter(([, , status]) => status === "running")).toEqual([]);
    expect(statusesOf(crashed, "assist")).toEqual(["interrupted"]);

    await dev.client.continueRun(started.id, { checkpointId: interrupted.lastCheckpointId! }, { background: true });
    const [again] = await pendingOf(dev, started.id);
    const waitingAgain = await getRunTrace(dev.client, started.id);
    expect(waitingAgain.spans[0]).toMatchObject({ kind: "run", status: "waiting", endedAt: null });
    expect(statusesOf(waitingAgain, "assist")).toEqual(["interrupted", "waiting"]);
    expect(rows(waitingAgain).filter(([kind]) => kind === "tool")).toEqual([["tool", "write_file", "waiting"]]);
    expect(rows(waitingAgain).filter(([, , status]) => status === "running")).toEqual([]);
    const done = await resolveInterrupt(dev.client, again!.id, { decision: "approve" });
    expect(done.run.status).toBe("succeeded");
    const trace = await getRunTrace(dev.client, started.id);
    expect(trace.spans[0]).toMatchObject({ kind: "run", name: started.id, status: "succeeded" });
    expect(trace.spans[0]!.endedAt).not.toBeNull();
    expect(rows(trace).filter(([, , status]) => status === "running")).toEqual([]);
    expect(statusesOf(trace, "assist")).toEqual(["interrupted", "succeeded"]);
    expect(statusesOf(trace, "final")).toEqual(["succeeded"]);
    // Two attempts, each under its own workflow run id, both named in the file.
    const events = traceFile(project, started.id);
    expect(new Set(events.map((event) => event.data.attempt)).size).toBe(2);
    expect(new Set(events.map((event) => event.data.workflowRunId)).size).toBe(2);
  }, 120_000);

  it("fake-detector: a W6 approval run (approval-pair) resumed by each decision: while one decision waits the run and that step say " +
    "waiting and the answered waits say waited; once settled the run span says succeeded and nothing says running or waiting", async () => {
    const project = await fixtureCopy("trace-approvals");
    const dev = await startDev(project);
    const started = await dev.client.run({ entry: "approval-pair", input: {} }, { background: true });
    const first = await pendingOf(dev, started.id);
    expect(first.map((item) => item.nodeId).sort()).toEqual(["discount", "refund"]);
    const atFirst = await getRunTrace(dev.client, started.id);
    expect(atFirst.spans[0]).toMatchObject({ kind: "run", status: "waiting" });
    expect(statusesOf(atFirst, "refund")).toEqual(["waiting"]);

    await resolveInterrupt(dev.client, first.find((item) => item.nodeId === "discount")!.id, { decision: "approve" });
    await poll(() => dev.client.getRun(started.id), (run) => run.status === "waiting" && run.steps.some((step) => step.nodeId === "discount" &&
      step.status === "succeeded"), "the run waiting on refund alone");
    const between = await getRunTrace(dev.client, started.id);
    expect(between.spans[0]).toMatchObject({ kind: "run", status: "waiting" });
    expect(statusesOf(between, "refund")).toEqual(["waited", "waiting"]);
    expect(statusesOf(between, "discount")).toEqual(["waited", "succeeded"]);

    const [refund] = await pendingOf(dev, started.id);
    expect(refund!.nodeId).toBe("refund");
    await resolveInterrupt(dev.client, refund!.id, { decision: "approve" });
    await poll(() => dev.client.getRun(started.id), (run) => run.status === "succeeded", "the settled run");
    const trace = await getRunTrace(dev.client, started.id);
    expect(trace.spans[0]).toMatchObject({ kind: "run", status: "succeeded" });
    expect(trace.spans.filter((span) => span.status === "running" || span.status === "waiting")).toEqual([]);
    expect(statusesOf(trace, "refund")).toEqual(["waited", "waited", "succeeded"]);
    expect(statusesOf(trace, "settle")).toEqual(["succeeded"]);
    expect(new Set(traceFile(project, started.id).map((event) => event.data.workflowRunId)).size).toBe(3);
  }, 120_000);
});
