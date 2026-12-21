// Adversarial: a deployment stop written to the shared control row must survive a restart of any server (the stopper, a
// peer, both), keep refusing new work on every server until it is lifted, and let work in again once it is lifted, even when
// the lift happened while a server was down. Servers share one SQLite file (so they also share its local stop file, which a
// case removes to stand in for a server on another host). B (revision 2) is elected generation 2 before any stop; a
// restarted B is a new incarnation of B's runtime that registers and is re-elected (same revision: allowed while stopped).
// A (revision 1) drains. Revision overlap is on for every case. No provider is called: the model only ends by a cancel.
import { mkdtemp, rm } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { readDeploymentControl } from "./store/revision-control.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const DEPLOYMENT = "restart-deployment";
const SWEEP_MS = 20;
/** The stated bound for "within one sweep interval" on a loaded host. */
const WITHIN_SWEEP_MS = 2_000;
const CASE_MS = 30_000;
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
function fixture() {
  const model = functionModel({ id: "restart-gated", respond: () => new Promise<string>(() => undefined) });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { workflow: gated, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
}
function once(close: () => void | Promise<void>): () => Promise<void> {
  let done: Promise<void> | undefined;
  return () => (done ??= Promise.resolve().then(close));
}

const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.resolve(here, "../../../node_modules/.bin/tsx");
/**
 * A Studio server in a child process on the shared file, elected as `runtime`, with one run in flight: killed with SIGKILL,
 * it leaves that run "running" under its incarnation, as a crash does. Only the function model is loaded; no provider is called.
 */
async function crashingServer(dir: string, location: string, runtime: RuntimeIdentity): Promise<{ readonly runId: string; kill(): Promise<void> }> {
  const script = path.join(dir, "crashing-server.mts");
  writeFileSync(script, `
import { pathToFileURL } from "node:url";
const [location, given, studio, core] = process.argv.slice(2);
process.env.OMEGA_DEPLOY_REVISION_OVERLAP = "1";
const { startStudioServer } = await import(pathToFileURL(studio + "/server.ts").href);
const { StudioDevStore } = await import(pathToFileURL(studio + "/store/dev-store.ts").href);
const { StudioClient } = await import(pathToFileURL(studio + "/../../studio-protocol/dist/index.js").href);
const { OmegaRuntime, ProviderRegistry } = await import(pathToFileURL(core + "/index.js").href);
const { functionModel } = await import(pathToFileURL(core + "/testing.js").href);
const runtime = JSON.parse(given);
const model = functionModel({ id: "restart-gated", respond: () => new Promise(() => undefined) });
const workflow = { id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }] };
const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: runtime.revision } });
store.revisionOwnership.register(runtime, 300_000);
store.revisionOwnership.activate(runtime, Number(store.sqlite.prepare("SELECT generation FROM studio_admission WHERE deployment_id = ?").get(runtime.deploymentId)?.generation ?? 0), 1);
const handle = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
  agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } }, devStore: store, runtime, revisionDigest: "sha256:code", orphanSweepIntervalMs: 20 });
const { id } = await new StudioClient({ baseUrl: handle.url, token: handle.token }).run({ input: "work" }, { background: true });
for (;;) { if (store.index.get(id)?.status === "running") break; await new Promise((resolve) => setTimeout(resolve, 10)); }
process.stdout.write(JSON.stringify({ runId: id }) + "\\n");
setInterval(() => undefined, 1_000_000);
`);
  const child: ChildProcess = spawn(tsx, [script, location, JSON.stringify(runtime), here, path.resolve(here, "../../core/dist")], { stdio: ["ignore", "pipe", "pipe"] });
  const killed = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await killed; } });
  let out = "", err = "";
  child.stderr!.on("data", (chunk: Buffer) => { err += chunk.toString(); });
  const runId = await new Promise<string>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString(); const line = out.split("\n").find((item) => item.startsWith("{")); if (line !== undefined) resolve((JSON.parse(line) as { runId: string }).runId); });
    child.once("exit", (code) => reject(new Error(`crashing server exited (${String(code)}): ${err.slice(-2000)}`)));
  });
  return { runId, kill: async () => { child.kill("SIGKILL"); await killed; } };
}
interface Server { readonly store: StudioDevStore; readonly handle: StudioServerHandle; readonly client: StudioClient; readonly runtime: RuntimeIdentity; close(): Promise<void> }

async function deployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-restart-"));
  // A closed server's trace writer can still be finishing a file in the sidecars folder: retry the removal on ENOTEMPTY.
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const location = path.join(dir, "studio.sqlite");
  const stopFile = `${location}.deployment-stop.json`;
  /** One store and server on the shared file; `before` runs on the store before the server starts (lease setup). */
  const serve = async (runtime: RuntimeIdentity, before?: (store: StudioDevStore) => void, sweepMs = SWEEP_MS): Promise<Server> => {
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: runtime.revision } });
    const closeStore = once(() => store.close());
    cleanups.push(closeStore);
    before?.(store);
    const handle = await startStudioServer({ fixture: fixture(), devStore: store, runtime, revisionDigest: "sha256:code", orphanSweepIntervalMs: sweepMs });
    const closeServer = once(() => handle.close());
    cleanups.push(closeServer);
    const close = once(async () => { await closeServer(); await closeStore(); });
    return { store, handle, client: new StudioClient({ baseUrl: handle.url, token: handle.token }), runtime, close };
  };
  const generation = (store: StudioDevStore) => Number(store.sqlite.prepare("SELECT generation FROM studio_admission WHERE deployment_id = ?").get(DEPLOYMENT)?.generation ?? 0);
  const a = await serve(one, (store) => {
    store.revisionOwnership.register(one, 300_000);
    expect(store.revisionOwnership.activate(one, 0, 1)).toBe(1);
  });
  const b = await serve(two);
  const electB = () => { b.store.revisionOwnership.register(two, 300_000); expect(b.store.revisionOwnership.activate(two, 1, 1)).toBe(2); };
  /** Closes a server and its store, then starts a new incarnation of its runtime on the same file. `elect` re-elects it. */
  const restart = async (server: Server, incarnation: string, options: { readonly elect?: boolean; readonly sweepMs?: number; readonly beforeStart?: () => void | Promise<void> } = {}) => {
    await server.close();
    await options.beforeStart?.();
    const runtime: RuntimeIdentity = { ...server.runtime, incarnation };
    return await serve(runtime, (store) => {
      store.revisionOwnership.register(runtime, 300_000);
      if (options.elect === true) store.revisionOwnership.activate(runtime, generation(store), 1);
    }, options.sweepMs);
  };
  return { dir, location, stopFile, a, b, electB, restart, serve, generation };
}
async function running(server: Server): Promise<string> {
  const { id: runId } = await server.client.run({ input: "work" }, { background: true });
  await vi.waitFor(() => expect(server.store.index.get(runId)?.status).toBe("running"), { timeout: 4_000, interval: 10 });
  return runId;
}
const post = (server: Server, route: string, body: Record<string, unknown> = {}) => server.client.send("POST", `/studio/v1/deployment/${route}`, body);
const getStop = (server: Server) => server.client.send("GET", "/studio/v1/deployment/stop") as Promise<{ stopped: Record<string, unknown> | null; version?: number }>;
const control = (server: Server) => readDeploymentControl(server.store.sqlite, DEPLOYMENT);
/** What a new delayed run meets: "queued" when admitted, else the refusal code. */
const admission = (server: Server, input = "probe") => server.client.run({ input, afterSeconds: 3600 }, { background: true })
  .then((run) => run.status as string, (error: unknown) => String((error as { code?: unknown }).code ?? error));
const pending = (server: Server) => Number(server.store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_stop_cancellations WHERE state = 'pending'").get()?.n ?? 0);

describe("a shared-row stop across restarts (SQLite)", () => {
  it("the stopper restarted after an emergency stop refuses, reports the stop, and resumes from the restarted incarnation", async () => {
    const { a, b, electB, restart } = await deployment();
    electB();
    const run = await running(b);
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    await vi.waitFor(() => expect(b.store.index.get(run)?.status).toBe("cancelled"), { timeout: WITHIN_SWEEP_MS, interval: 5 });
    const restarted = await restart(b, "boot-3", { elect: true });
    expect(await admission(restarted)).toBe("deployment_stopped");
    expect(await admission(a)).toBe("deployment_stopped");
    const row = control(restarted)!;
    expect(row).toMatchObject({ mode: "emergency" });
    // The restarted stopper reports its own persisted stop: same actor, reason and mode as the row; its `at` is the local
    // clock at the stop, a few milliseconds before the row's changed_at (a peer reports the row's).
    const reported = (await getStop(restarted)).stopped!;
    expect(reported).toMatchObject({ by: row.actor, reason: "incident", cancelInFlight: true });
    expect(Math.abs(Date.parse(String(reported.at)) - row.changedAt)).toBeLessThan(1_000);
    expect(await post(restarted, "resume")).toMatchObject({ stopped: null });
    expect(control(restarted)).toMatchObject({ mode: "running" });
    expect(await admission(restarted)).toBe("queued");
    expect(await admission(a)).not.toBe("deployment_stopped");
    expect((await getStop(a)).stopped).toBeNull();
  }, CASE_MS);

  it("a restarted stopper with no local stop file refuses on its first request, before any sweep tick", async () => {
    const { stopFile, a, b, electB, restart } = await deployment();
    electB();
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    // An hour-long sweep interval: only the startup read (and the admission's own read) can carry the stop.
    const restarted = await restart(b, "boot-3", { elect: true, sweepMs: 3_600_000, beforeStart: () => rm(stopFile, { force: true }) });
    expect(await admission(restarted)).toBe("deployment_stopped");
    const seen = await getStop(restarted);
    expect(seen.stopped).toMatchObject({ reason: "incident", cancelInFlight: true });
    expect(await admission(a)).toBe("deployment_stopped");
    // The stop file is gone, so the restarted stopper does not know the row version as its own: the resume names the GET's.
    expect(await post(restarted, "resume", { version: seen.version })).toMatchObject({ stopped: null });
    expect(await admission(restarted)).toBe("queued");
  }, CASE_MS);

  it("a peer restarted while stopped: the runs of its old incarnation end and every obligation settles", async () => {
    const { a, b, electB, restart } = await deployment();
    electB();
    const run = await running(b);
    await b.close();
    const left = a.store.index.get(run)?.status;
    // A stops while B is down; then B comes back as a new incarnation.
    await post(a, "stop", { reason: "incident", cancelInFlight: true });
    const restarted = await restart(b, "boot-3", { elect: true });
    await vi.waitFor(() => {
      expect(["cancelled", "interrupted", "failed"], `left by close: ${String(left)}`).toContain(restarted.store.index.get(run)?.status);
      expect(pending(restarted)).toBe(0);
    }, { timeout: WITHIN_SWEEP_MS, interval: 10 });
    expect(await admission(restarted)).toBe("deployment_stopped");
  }, CASE_MS);

  it("a peer that crashed with a run in flight: after a stop and its restart, the run of its old incarnation ends", async () => {
    const { dir, location, a, b, restart } = await deployment();
    await b.close();
    // B's process runs (elected, generation 2) and crashes with one run executing.
    const crashed = await crashingServer(dir, location, two);
    await crashed.kill();
    expect(a.store.index.get(crashed.runId)?.status).toBe("running");
    const answered = Date.now();
    const stopped = await post(a, "stop", { reason: "incident", cancelInFlight: true });
    const took = Date.now() - answered;
    // B comes back as a new incarnation and is re-elected.
    const restarted = await restart(b, "boot-3", { elect: true });
    expect(await admission(restarted)).toBe("deployment_stopped");
    await vi.waitFor(() => {
      expect(["cancelled", "interrupted", "failed"], `stop answered in ${String(took)} ms: ${JSON.stringify(stopped)}`).toContain(restarted.store.index.get(crashed.runId)?.status);
      expect(pending(restarted)).toBe(0);
    }, { timeout: WITHIN_SWEEP_MS, interval: 10 });
  }, CASE_MS);

  it("a stop lifted by a peer while the stopper was down lets the restarted stopper admit work", async () => {
    const { stopFile, a, b, electB, restart } = await deployment();
    electB();
    await post(b, "stop", { reason: "maintenance" });
    await b.close();
    // While B is down, A reads the shared stop and lifts it.
    const seen = await getStop(a);
    expect(seen.stopped).toMatchObject({ reason: "maintenance" });
    expect(await post(a, "resume", { version: seen.version })).toMatchObject({ stopped: null });
    expect(control(a)).toMatchObject({ mode: "running" });
    // B's stop is still in the local stop file: the lift was written by A, which had no local stop to clear.
    expect((JSON.parse(readFileSync(stopFile, "utf8")) as { stopped: unknown }).stopped).toMatchObject({ reason: "maintenance" });
    const restarted = await restart(b, "boot-3", { elect: true });
    expect(control(restarted)).toMatchObject({ mode: "running" });
    // The row says running: the restarted server follows the row, not a local stop the lift is newer than.
    expect(await admission(restarted)).toBe("queued");
    expect((await getStop(restarted)).stopped).toBeNull();
  }, CASE_MS);

  it("an emergency stop lifted by a peer while the stopper was down: the restarted stopper admits and cancels nothing", async () => {
    const { a, b, electB, restart } = await deployment();
    electB();
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    await b.close();
    expect(await post(a, "resume", { version: (await getStop(a)).version })).toMatchObject({ stopped: null });
    const restarted = await restart(b, "boot-3", { elect: true });
    expect(control(restarted)).toMatchObject({ mode: "running" });
    expect(await admission(restarted)).toBe("queued");
  }, CASE_MS);

  it("a server first started after a peer lifted the stop admits work", async () => {
    const { a, b, electB, serve } = await deployment();
    electB();
    await post(b, "stop", { reason: "maintenance" });
    await b.close();
    expect(await post(a, "resume", { version: (await getStop(a)).version })).toMatchObject({ stopped: null });
    // A third runtime (revision 3) starts on the lifted deployment and is elected: nothing has stopped it since.
    const three: RuntimeIdentity = { ...one, revision: 3, runtimeId: "three", incarnation: "boot-c" };
    const c = await serve(three, (store) => {
      store.revisionOwnership.register(three, 300_000);
      store.revisionOwnership.activate(three, Number(store.sqlite.prepare("SELECT generation FROM studio_admission WHERE deployment_id = ?").get(DEPLOYMENT)?.generation), 1);
    });
    expect(control(c)).toMatchObject({ mode: "running" });
    expect(await admission(c)).toBe("queued");
    expect((await getStop(c)).stopped).toBeNull();
  }, CASE_MS);

  it("a later peer stop is honoured by a restarted server holding a stale local stop, and its lift admits again", async () => {
    const { a, b, electB, restart } = await deployment();
    electB();
    await post(b, "stop", { reason: "first" });
    await b.close();
    await post(a, "resume", { version: (await getStop(a)).version });
    const restarted = await restart(b, "boot-3", { elect: true });
    await post(a, "stop", { reason: "second" });
    expect(control(restarted)).toMatchObject({ mode: "stopped", reason: "second" });
    expect(await admission(restarted)).toBe("deployment_stopped");
    await post(a, "resume");
    expect(control(restarted)).toMatchObject({ mode: "running" });
    expect(await admission(restarted)).toBe("queued");
  }, CASE_MS);

  it("both servers restarted while stopped refuse and report the stop, and a resume from a restarted server admits", async () => {
    const { stopFile, a, b, electB, restart } = await deployment();
    electB();
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const a2 = await restart(a, "boot-1b", { beforeStart: () => rm(stopFile, { force: true }) });
    const b2 = await restart(b, "boot-3", { elect: true });
    for (const server of [a2, b2]) {
      expect(await admission(server)).toBe("deployment_stopped");
      expect((await getStop(server)).stopped).toMatchObject({ reason: "incident", cancelInFlight: true });
    }
    // b2 restarted on the stop file a2 removed: the stop is a row it did not write in this file, so the resume names the GET's version.
    expect(await post(b2, "resume", { version: (await getStop(b2)).version })).toMatchObject({ stopped: null });
    expect(await admission(b2)).toBe("queued");
    expect(await admission(a2)).not.toBe("deployment_stopped");
    expect((await getStop(a2)).stopped).toBeNull();
  }, CASE_MS);

  it("a restart during a stop that waits on an outstanding lease: an acknowledged stop holds on the restarted server", async () => {
    const { a, b, electB, restart } = await deployment();
    electB();
    // An admission lease that is held until the case releases it: the stop drains (bounded) before it takes effect.
    let release: (() => void) | undefined;
    const held = b.handle.deploymentStop.withAdmission(() => new Promise<void>((resolve) => { release = resolve; }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"), { timeout: 3_000, interval: 2 });
    const stopping = post(b, "stop", { reason: "maintenance" }).then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // While B drains, B already refuses; A must not admit work B has acknowledged a stop for. The row is not written yet.
    expect(await admission(b)).toBe("deployment_stopped");
    const closing = b.close();
    release!();
    await held;
    await closing;
    const outcome = await stopping;
    const restarted = await restart(b, "boot-3", { elect: true });
    const row = control(restarted);
    if (outcome.ok) {
      expect(row).toMatchObject({ mode: "stopped" });
      expect(await admission(restarted)).toBe("deployment_stopped");
      expect(await admission(a)).toBe("deployment_stopped");
    } else {
      // Unacknowledged: either outcome is allowed, but the row and the restarted server must agree.
      expect(await admission(restarted)).toBe((row?.mode ?? "running") === "running" ? "queued" : "deployment_stopped");
    }
  }, CASE_MS);

  it("a restart during an emergency stop that waits on a peer's settlement: the stop holds and the peer's run ends", async () => {
    const { a, b, electB, restart } = await deployment();
    const runA = await running(a);
    electB();
    const runB = await running(b);
    const stopping = post(b, "stop", { reason: "incident", cancelInFlight: true }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(control(b)).toMatchObject({ mode: "emergency" }), { timeout: 2_000, interval: 2 });
    const restarted = await restart(b, "boot-3", { elect: true });
    await stopping;
    await vi.waitFor(() => {
      expect(restarted.store.index.get(runA)?.status).toBe("cancelled");
      expect(["cancelled", "interrupted", "failed"]).toContain(restarted.store.index.get(runB)?.status);
    }, { timeout: WITHIN_SWEEP_MS, interval: 10 });
    expect(await admission(restarted)).toBe("deployment_stopped");
    expect(await admission(a)).toBe("deployment_stopped");
    await vi.waitFor(() => expect(pending(restarted)).toBe(0), { timeout: WITHIN_SWEEP_MS, interval: 10 });
  }, CASE_MS);
});
