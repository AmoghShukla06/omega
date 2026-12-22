// A stop written to the deployment's shared control row reaches every server bound to it: an emergency row cancels each
// server's own running runs on its sweep tick (with or without an enrollment), a restarted server reads the stop from the
// row, a peer that read the row can lift it, and a stop issued after that lift is published again. Two servers on one SQLite
// file stand in for two processes of one deployment (A holds generation 1 and drains, B is elected generation 2 before any
// stop, since a cutover is refused while stopped); the three-server cases add C (revision 3, elected generation 3 after B).
// Revision overlap is on for every case.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { readDeploymentControl, writeDeploymentControl } from "./store/revision-control.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const DEPLOYMENT = "reach-deployment";
const SWEEP_MS = 20;
/** Sweep interval plus a generous margin for a loaded test host. */
const WITHIN_SWEEP_MS = 2_000;
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const three: RuntimeIdentity = { ...one, revision: 3, runtimeId: "three", incarnation: "boot-1" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
/** A fixture whose model call does not answer by itself: only a cancel ends the run. No provider network call is made. */
function fixture() {
  const model = functionModel({ id: "reach-gated", respond: () => new Promise<string>(() => undefined) });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { workflow: gated, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
}
/** Runs a close once, whether the case closes it early or the shared cleanup does. */
function once(close: () => void | Promise<void>): () => Promise<void> {
  let done: Promise<void> | undefined;
  return () => (done ??= Promise.resolve().then(close));
}
async function servers() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-reach-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision } });
    const close = once(() => store.close());
    cleanups.push(close);
    return { store, close };
  };
  const serve = async (store: StudioDevStore, runtime: RuntimeIdentity) => {
    const handle = await startStudioServer({ fixture: fixture(), devStore: store, runtime, revisionDigest: "sha256:code", orphanSweepIntervalMs: SWEEP_MS });
    const close = once(() => handle.close());
    cleanups.push(close);
    return { client: new StudioClient({ baseUrl: handle.url, token: handle.token }), close };
  };
  const { store: storeA } = await open(1), openedB = await open(2), storeB = openedB.store;
  storeA.revisionOwnership.register(one, 300_000);
  expect(storeA.revisionOwnership.activate(one, 0, 1)).toBe(1);
  const a = (await serve(storeA, one)).client, servedB = await serve(storeB, two), b = servedB.client;
  /** B becomes the admitted runtime (generation 2); A drains. */
  const electB = () => { storeB.revisionOwnership.register(two, 300_000); expect(storeB.revisionOwnership.activate(two, 1, 1)).toBe(2); };
  /** Closes B's server and store, then starts a fresh store and server on the same file under a new incarnation of B. */
  const restartB = async (incarnation: string) => {
    await servedB.close();
    await openedB.close();
    const runtime: RuntimeIdentity = { ...two, incarnation };
    const { store } = await open(2);
    store.revisionOwnership.register(runtime, 300_000);
    return { store, client: (await serve(store, runtime)).client, runtime };
  };
  /** A third server (C, revision 3) on the same file; electC makes it the admitted runtime (generation 3) after B. */
  const addC = async () => {
    const { store } = await open(3);
    const client = (await serve(store, three)).client;
    const electC = () => { store.revisionOwnership.register(three, 300_000); expect(store.revisionOwnership.activate(three, 2, 1)).toBe(3); };
    return { storeC: store, c: client, electC };
  };
  return { location, storeA, storeB, a, b, electB, restartB, addC };
}
async function running(client: StudioClient, store: StudioDevStore): Promise<string> {
  const { id: runId } = await client.run({ input: "work" }, { background: true });
  await vi.waitFor(() => expect(store.index.get(runId)?.status).toBe("running"), { timeout: 4_000, interval: 10 });
  return runId;
}
const post = (client: StudioClient, route: string, body: Record<string, unknown> = {}) => client.send("POST", `/studio/v1/deployment/${route}`, body);
const getStop = (client: StudioClient) => client.send("GET", "/studio/v1/deployment/stop") as Promise<{ stopped: unknown; version?: number }>;
const control = (store: StudioDevStore) => readDeploymentControl(store.sqlite, DEPLOYMENT);
const delayed = (input: string) => ({ input, afterSeconds: 3600 });
const refused = { code: "deployment_stopped", status: 503 };
/**
 * What a new delayed run meets on a server: "queued" when admitted, or the refusal code. A draining server (A, once B is
 * elected) refuses new work by revision ownership; its deployment stop gate is checked first, so a code other than
 * deployment_stopped there means the stop lets it through.
 */
const admission = (client: StudioClient, input: string) => client.run(delayed(input), { background: true })
  .then((run) => run.status as string, (error: unknown) => String((error as { code?: unknown }).code ?? error));

describe("shared-row stop reaches every server (SQLite)", () => {
  it("an emergency stop cancels the runs of both servers within one sweep interval", async () => {
    const { storeA, storeB, a, b, electB } = await servers();
    const runA = await running(a, storeA);
    electB();
    const runB = await running(b, storeB);
    await post(a, "stop", { reason: "incident", cancelInFlight: true });
    const answered = Date.now();
    expect(control(storeB)).toMatchObject({ mode: "emergency" });
    await vi.waitFor(() => expect(storeB.index.get(runB)?.status).toBe("cancelled"), { timeout: WITHIN_SWEEP_MS, interval: 5 });
    expect(Date.now() - answered).toBeLessThanOrEqual(SWEEP_MS + WITHIN_SWEEP_MS);
    await vi.waitFor(() => expect(storeA.index.get(runA)?.status).toBe("cancelled"), { timeout: WITHIN_SWEEP_MS, interval: 5 });
  });

  it("a row write with no enrollment cancels a peer's running run within one sweep interval", async () => {
    const { storeB, b, electB } = await servers();
    electB();
    const runB = await running(b, storeB);
    const expectedVersion = control(storeB)?.version ?? 0;
    // Straight to the row with B's lease: nothing is enrolled in the shared cancellation ledger.
    expect(writeDeploymentControl(storeB.sqlite, { deploymentId: DEPLOYMENT, runtime: two, expectedVersion, mode: "emergency", actor: "operator", reason: "row only" }))
      .toEqual({ written: true, version: expectedVersion + 1 });
    expect(storeB.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_stop_cancellations").get()?.n).toBe(0);
    await vi.waitFor(() => expect(storeB.index.get(runB)?.status).toBe("cancelled"), { timeout: WITHIN_SWEEP_MS, interval: 5 });
  });

  it("every server refuses new runs while stopped and a restarted server still refuses", async () => {
    const { location, storeA, a, b, electB, restartB } = await servers();
    electB();
    await post(a, "stop", { reason: "incident", cancelInFlight: true });
    expect(control(storeA)).toMatchObject({ mode: "emergency" });
    await expect(a.run({ input: "on a" }, { background: true })).rejects.toMatchObject(refused);
    await expect(b.run({ input: "on b" }, { background: true })).rejects.toMatchObject(refused);
    // Both servers share one SQLite path, so they also share its local stop file. A process on another host has no such
    // file: removing it leaves the shared row as the one carrier of the stop for the restarted server.
    await rm(`${location}.deployment-stop.json`, { force: true });
    const restarted = await restartB("boot-3");
    await expect(restarted.client.run({ input: "after restart" }, { background: true })).rejects.toMatchObject(refused);
    const row = control(restarted.store)!;
    expect((await getStop(restarted.client)).stopped).toEqual({
      at: new Date(row.changedAt).toISOString(), by: row.actor, reason: "incident", cancelInFlight: true
    });
  });

  it("a stop lifted from the peer allows runs on every server", async () => {
    const { storeA, a, b, electB } = await servers();
    electB();
    await post(a, "stop", { reason: "maintenance" });
    expect(control(storeA)).toMatchObject({ mode: "stopped" });
    const seen = await getStop(b);
    expect(seen.stopped).not.toBeNull();
    expect(await post(b, "resume", { version: seen.version })).toMatchObject({ stopped: null });
    expect(control(storeA)).toMatchObject({ mode: "running" });
    // B holds the admission and queues; A drains, so its own stop is lifted and only revision ownership refuses it.
    expect(await admission(b, "on b")).toBe("queued");
    expect(await admission(a, "on a")).not.toBe("deployment_stopped");
    expect((await getStop(a)).stopped).toBeNull();
  });

  it("a stop after a peer's lift is published to the shared row again", async () => {
    const { storeA, a, b, electB } = await servers();
    electB();
    await post(a, "stop", { reason: "first" });
    await post(b, "resume", { version: (await getStop(b)).version });
    expect(control(storeA)).toMatchObject({ mode: "running" });
    const lifted = control(storeA)!.version;
    await post(a, "stop", { reason: "second" });
    expect(control(storeA)).toMatchObject({ mode: "stopped", version: lifted + 1 });
    await expect(b.run(delayed("on b"), { background: true })).rejects.toMatchObject(refused);
  });

  it("a queued run on a peer does not start after a stop", async () => {
    const { storeB, a, b, electB } = await servers();
    electB();
    const { id: runId, status: accepted } = await b.run({ input: "later", afterSeconds: 1 }, { background: true });
    expect(accepted).toBe("queued");
    await post(a, "stop", { reason: "maintenance" });
    // Past the due time and a few sweeps: the run has not started on B (it stays queued, or ends cancelled).
    const deadline = Date.now() + 1_000 + 20 * SWEEP_MS + 500;
    while (Date.now() < deadline) {
      expect(["queued", "cancelled"]).toContain(storeB.index.get(runId)?.status);
      await new Promise((resolve) => setTimeout(resolve, SWEEP_MS));
    }
    expect(["queued", "cancelled"]).toContain(storeB.index.get(runId)?.status);
  });

  it("three servers: an emergency stop from one cancels the runs of all three within one sweep interval", async () => {
    const { storeA, storeB, a, b, electB, addC } = await servers();
    const { storeC, c, electC } = await addC();
    const runA = await running(a, storeA);
    electB();
    const runB = await running(b, storeB);
    electC();
    const runC = await running(c, storeC);
    // B, draining, writes the stop; A (draining) and C (admitted) only read it from the row.
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const answered = Date.now();
    expect(control(storeC)).toMatchObject({ mode: "emergency" });
    await vi.waitFor(() => {
      expect(storeA.index.get(runA)?.status).toBe("cancelled");
      expect(storeB.index.get(runB)?.status).toBe("cancelled");
      expect(storeC.index.get(runC)?.status).toBe("cancelled");
    }, { timeout: WITHIN_SWEEP_MS, interval: 5 });
    expect(Date.now() - answered).toBeLessThanOrEqual(SWEEP_MS + WITHIN_SWEEP_MS);
  });

  it("three servers: all refuse while stopped and a lift from a third server allows runs on every server", async () => {
    const { storeA, a, b, electB, addC } = await servers();
    const { c, electC } = await addC();
    electB();
    electC();
    await post(a, "stop", { reason: "maintenance" });
    expect(control(storeA)).toMatchObject({ mode: "stopped" });
    for (const client of [a, b, c]) expect(await admission(client, "refused")).toBe("deployment_stopped");
    // C neither wrote the stop nor holds a local one of its own: it reads the row and lifts it.
    const seen = await getStop(c);
    expect(seen.stopped).toMatchObject({ reason: "maintenance", cancelInFlight: false });
    expect(await post(c, "resume", { version: seen.version })).toMatchObject({ stopped: null });
    expect(control(storeA)).toMatchObject({ mode: "running" });
    // C holds the admission and queues; A and B drain, so only revision ownership refuses them.
    expect(await admission(c, "on c")).toBe("queued");
    for (const client of [a, b]) expect(await admission(client, "draining")).not.toBe("deployment_stopped");
    for (const client of [a, b, c]) expect((await getStop(client)).stopped).toBeNull();
  });

  it("(control) the writer's own resume allows runs on every server", async () => {
    const { storeA, a, b, electB } = await servers();
    electB();
    await post(a, "stop", { reason: "maintenance" });
    expect(await post(a, "resume")).toMatchObject({ stopped: null });
    expect(control(storeA)).toMatchObject({ mode: "running" });
    // B holds the admission and queues; A drains, so its own stop is lifted and only revision ownership refuses it.
    expect(await admission(b, "on b")).toBe("queued");
    expect(await admission(a, "on a")).not.toBe("deployment_stopped");
    expect((await getStop(a)).stopped).toBeNull();
  });
});
