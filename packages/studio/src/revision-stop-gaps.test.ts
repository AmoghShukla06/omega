// Paths that start a run on a peer after one server wrote a stop to the deployment's shared control row. Each case states
// the property the stop promises ("no new run starts on any server while the row says stopped") and fails while the gap is
// open. No provider is called: the model is a function model that only a cancel ends.
//
// 1. (SQLite) A request admitted before the peer's stop keeps its admission lease: assertRunning returns early under a
//    lease that is not revoked (deployment-stop.ts:203), and only the stopping process's own drain revokes leases
//    (deployment-stop.ts:254). A run whose body arrives after the peer's stop is created and keeps running.
// 2. (Postgres) A delayed run accepted on B before A's stop starts when it falls due, because B's scheduler refuses only on
//    the mode B last observed (deployment-stop.ts:208, schedule.ts:413), and with the production sweep interval (30 s,
//    schedule.ts:553) nothing on B reads the row in between.
// 3. (SQLite and Postgres) A stop whose writer went down before a peer lifted it comes back when the writer restarts: the
//    stop file still holds it, bindShared records the lifted row's version as the local stop's (deployment-stop.ts:98), so
//    observe never clears it (deployment-stop.ts:139), and the restarted server refuses while the row says running.
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { openPostgresRevisionLedger } from "./store/revision-ledger.js";
import { readDeploymentControl } from "./store/revision-control.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";
import { dropPostgresStudioRunStoreSchema } from "./runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "./runs/run-store-url.js";

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const DEPLOYMENT = "gaps-deployment";
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
function fixture() {
  const model = functionModel({ id: "gaps-gated", respond: () => new Promise<string>(() => undefined) });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { workflow: gated, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
}
function once(close: () => void | Promise<void>): () => Promise<void> {
  let done: Promise<void> | undefined;
  return () => (done ??= Promise.resolve().then(close));
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A POST whose headers (and so its admission) go now and whose body is sent later by `finish`. */
function slowRun(handle: StudioServerHandle, body: string) {
  let resolve!: (value: { status: number; body: string }) => void, reject!: (error: unknown) => void;
  const answered = new Promise<{ status: number; body: string }>((ok, fail) => { resolve = ok; reject = fail; });
  const req = httpRequest(`${handle.url}/studio/v1/runs`, {
    method: "POST",
    headers: { authorization: `Bearer ${handle.token}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), prefer: "respond-async" }
  }, (res) => {
    let text = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => { text += chunk; });
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
  });
  req.on("error", reject);
  req.flushHeaders();
  req.write(body.slice(0, 1));
  return { answered, finish: () => { req.end(body.slice(1)); } };
}

/** Two servers on one SQLite file: A elected (generation 1), then B (generation 2); `restartB` reopens B under a new incarnation. */
async function sqliteDeployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-gaps-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision } });
    const close = once(() => store.close());
    cleanups.push(close);
    return { store, close };
  };
  const serve = async (store: StudioDevStore, runtime: RuntimeIdentity) => {
    const handle = await startStudioServer({ fixture: fixture(), devStore: store, runtime, revisionDigest: "sha256:code", orphanSweepIntervalMs: 20 });
    const close = once(() => handle.close());
    cleanups.push(close);
    return { handle, client: new StudioClient({ baseUrl: handle.url, token: handle.token }), close };
  };
  const { store: storeA } = await open(1), openedB = await open(2), storeB = openedB.store;
  storeA.revisionOwnership.register(one, 300_000);
  expect(storeA.revisionOwnership.activate(one, 0, 1)).toBe(1);
  const servedA = await serve(storeA, one), servedB = await serve(storeB, two);
  storeB.revisionOwnership.register(two, 300_000);
  expect(storeB.revisionOwnership.activate(two, 1, 1)).toBe(2);
  /** Closes B's server and store; `restartB` then opens a fresh store and server on the same file under a new incarnation. */
  const closeB = async () => { await servedB.close(); await openedB.close(); };
  const restartB = async (incarnation: string) => {
    await closeB();
    const runtime: RuntimeIdentity = { ...two, incarnation };
    const { store } = await open(2);
    store.revisionOwnership.register(runtime, 300_000);
    return { store, client: (await serve(store, runtime)).client };
  };
  return { storeA, storeB, handleB: servedB.handle, a: servedA.client, b: servedB.client, closeB, restartB };
}
const codeOf = (promise: Promise<unknown>) => promise.then(() => "admitted", (error: unknown) => String((error as { code?: unknown }).code ?? error));

describe("shared-row stop gaps (SQLite)", () => {
  it("a run admitted on a peer before the stop, whose body arrives after it, does not start", async () => {
    const { storeB, handleB, a, b } = await sqliteDeployment();
    // B admits the request on its headers; its body is still on the way.
    const slow = slowRun(handleB, JSON.stringify({ input: "admitted before the stop" }));
    await pause(300);
    await a.send("POST", "/studio/v1/deployment/stop", { reason: "maintenance" });
    const row = readDeploymentControl(storeB.sqlite, DEPLOYMENT)!;
    expect(row.mode).toBe("stopped");
    // The stop has reached B: a fresh request there is refused.
    await expect(b.run({ input: "fresh" }, { background: true })).rejects.toMatchObject({ code: "deployment_stopped", status: 503 });

    slow.finish();
    const answer = await slow.answered;
    const started = answer.status < 300 ? (JSON.parse(answer.body) as { id: string }).id : undefined;
    const run = started === undefined ? undefined : storeB.index.get(started);
    // The property: nothing starts on B after the row says stopped. Today the run is accepted (202), created after the stop, and executes.
    expect({ status: answer.status, runStatus: run?.status, createdAfterStop: run === undefined ? undefined : Date.parse(run.createdAt) >= row.changedAt })
      .toEqual({ status: 503, runStatus: undefined, createdAfterStop: undefined });
  }, 20_000);

  it("a stop lifted by a peer while its writer was down is lifted on the writer when it restarts", async () => {
    const { storeA, a, b, closeB, restartB } = await sqliteDeployment();
    // B (the admitted runtime) stops: the stop file on this SQLite path and the shared row both hold it. Then B goes down.
    await b.send("POST", "/studio/v1/deployment/stop", { reason: "maintenance" });
    await closeB();
    // A reads the shared stop and lifts it while B is down.
    const seen = (await a.send("GET", "/studio/v1/deployment/stop")) as { stopped: unknown; version?: number };
    expect(seen.stopped).not.toBeNull();
    expect(await a.send("POST", "/studio/v1/deployment/resume", { version: seen.version })).toMatchObject({ stopped: null });
    expect(readDeploymentControl(storeA.sqlite, DEPLOYMENT)).toMatchObject({ mode: "running" });
    const restarted = await restartB("boot-3");
    const state = (await restarted.client.send("GET", "/studio/v1/deployment/stop")) as { stopped: unknown };
    const refusal = await codeOf(restarted.client.run({ input: "after the lift" }, { background: true }));
    // The property: the row says running, so the restarted B reports no stop and does not refuse for one. Today the stop file
    // (shared by every server on this SQLite path, and never cleared by A's lift) brings the stop back.
    expect({ stopped: state.stopped, refusedAsStopped: refusal === "deployment_stopped" }).toEqual({ stopped: null, refusedAsStopped: false });
  }, 20_000);
});

const url = process.env.OMEGA_TEST_POSTGRES_URL;
let serial = 0;
type Ledger = Awaited<ReturnType<typeof openPostgresRevisionLedger>>;
/** A fresh schema with A elected (generation 1) and B elected after it (generation 2); servers on it keep their own SQLite file. */
async function postgresDeployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  serial += 1;
  const schema = `omega_stop_gaps_${String(process.pid)}_${String(serial)}`;
  await dropPostgresStudioRunStoreSchema(url!, schema);
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-gaps-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const serve = async (name: string, runtime: RuntimeIdentity, before?: (ledger: Ledger) => Promise<void>) => {
    const external = await openStudioRunStoreUrl(url!, { schema });
    const ledger = await openPostgresRevisionLedger(url!, { schema });
    const store = await StudioDevStore.open({
      location: path.join(dir, `${name}.sqlite`), runs: external.runs,
      runStore: {
        index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
        writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, chatStarts: external.store.chatStarts,
        graphs: external.store.graphs, lineage: external.store.lineage, forks: external.store.forks, interrupts: external.store.interrupts,
        deletion: external.store.deletion, crons: (cronOptions) => external.store.crons(cronOptions), policies: external.store.policies,
        retention: external.store.retention, evaluations: external.store.evaluations, close: () => external.close(), revisionLedger: ledger
      }
    });
    await before?.(ledger);
    // No sweep interval given: the production default (ORPHAN_QUEUE_SWEEP_MS, 30 s).
    const handle = await startStudioServer({ fixture: fixture(), devStore: store, runtime, revisionDigest: "sha256:code" });
    const close = once(async () => { await handle.close(); store.close(); await Promise.allSettled([external.close(), ledger.close()]); });
    cleanups.push(close);
    return { store, ledger, client: new StudioClient({ baseUrl: handle.url, token: handle.token }), close };
  };
  const a = await serve("a", one, async (ledger) => { await ledger.ownership.register(one, 300_000); expect(await ledger.ownership.activate(one, 0, 1)).toBe(1); });
  const b = await serve("b", two);
  await b.ledger.ownership.register(two, 300_000);
  expect(await b.ledger.ownership.activate(two, 1, 1)).toBe(2);
  return { a, b, serve };
}

describe.skipIf(url === undefined || url === "")("shared-row stop gaps (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("a delayed run accepted on a peer does not start after the stop at the production sweep interval", async () => {
    const { a, b } = await postgresDeployment();
    const { id: runId, status: accepted } = await b.client.run({ input: "later", afterSeconds: 1 }, { background: true });
    expect(accepted).toBe("queued");
    await a.client.send("POST", "/studio/v1/deployment/stop", { reason: "maintenance" });
    expect(await b.ledger.readDeploymentControl(DEPLOYMENT)).toMatchObject({ mode: "stopped" });
    // Past the due time, well inside one production sweep interval; nothing is sent to B meanwhile.
    await pause(3_000);
    const status = (await b.store.runStore.index.get(runId))?.status;
    // The property: the run stays queued (or ends cancelled) while the row says stopped. Today B starts it.
    expect(["queued", "cancelled"]).toContain(status);
  }, 40_000);

  it("a stop lifted by a peer while its writer was down is lifted on the writer when it restarts", async () => {
    const { a, b, serve } = await postgresDeployment();
    // B (the admitted runtime) stops: its own stop file and the shared row both hold it.
    await b.client.send("POST", "/studio/v1/deployment/stop", { reason: "maintenance" });
    await b.close();
    // A reads the shared stop and lifts it while B is down.
    const seen = (await a.client.send("GET", "/studio/v1/deployment/stop")) as { stopped: unknown; version?: number };
    expect(seen.stopped).not.toBeNull();
    expect(await a.client.send("POST", "/studio/v1/deployment/resume", { version: seen.version })).toMatchObject({ stopped: null });
    expect(await a.ledger.readDeploymentControl(DEPLOYMENT)).toMatchObject({ mode: "running" });
    // B restarts on its own SQLite file (its stop file with it) under a new incarnation.
    const again: RuntimeIdentity = { ...two, incarnation: "boot-2-again" };
    const restarted = await serve("b", again, async (ledger) => { await ledger.ownership.register(again, 300_000); });
    const state = (await restarted.client.send("GET", "/studio/v1/deployment/stop")) as { stopped: unknown };
    const refusal = await codeOf(restarted.client.run({ input: "after the lift" }, { background: true }));
    // The property: the row says running, so the restarted B reports no stop and does not refuse for one. Today it keeps its local stop.
    expect({ stopped: state.stopped, refusedAsStopped: refusal === "deployment_stopped" }).toEqual({ stopped: null, refusedAsStopped: false });
  }, 40_000);
});
