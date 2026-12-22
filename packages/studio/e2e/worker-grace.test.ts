// Reload timing with a real worker process (the built worker entry) behind an in-process server, on a copy
// of the Studio fixture project: `slow-steps` uses a function model (deterministic) that answers after 1.2 s
// per step. With `restart`, a run still going when the grace period ends is cut and becomes interrupted (and
// Continue finishes it in the next worker); with `defer`, the reload waits for it. A worker that keeps exiting,
// and a project that stops loading, are told apart. Nothing else is faked.
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { signInGuardInstalled, signInGuardNodeOption } from "../../../scripts/lib/no-sign-in-guard.mjs";
import { StudioClient, type StudioReloadMode } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../src/server.js";
import { StudioDevStore } from "../src/store/dev-store.js";
import { StudioWorkerHost } from "../src/worker/host.js";
import { linkStudioModules, withoutWorkerStartupEnv } from "./project-node-modules.js";

// Core's vitest setup appends its sign-in guard preload (--import) to this process's NODE_OPTIONS, and B2's launch
// checks the parent's own NODE_OPTIONS: Studio must refuse every preload (ledger L06), never filter it. These tests
// start the real worker in-process, so remove ONLY that exact test-owned suffix for this file and restore it after.
let guardedNodeOptions: string | undefined;
beforeAll(() => {
  guardedNodeOptions = process.env.NODE_OPTIONS;
  expect(signInGuardInstalled()).toBe(true);
  const guard: string = signInGuardNodeOption();
  if (guardedNodeOptions === guard) delete process.env.NODE_OPTIONS;
  else if (guardedNodeOptions?.endsWith(` ${guard}`)) process.env.NODE_OPTIONS = guardedNodeOptions.slice(0, -guard.length - 1);
  else throw new Error("SETUP_FAILURE: expected the exact test sign-in guard preload suffix");
});
afterAll(() => {
  if (guardedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = guardedNodeOptions;
});

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const workerEntry = path.join(repo, "packages", "studio", "dist", "worker", "worker-main.js");
const fixture = path.join(repo, "packages", "studio", "fixtures", "studio-fixture");
const TOKEN = "studio_worker_grace_test_token_000000000000";
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(() => { if (!existsSync(workerEntry)) throw new Error(`Build @omega/studio first: ${workerEntry} is missing`); });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(reload: StudioReloadMode, graceMs: number): Promise<{ host: StudioWorkerHost; server: StudioServerHandle; client: StudioClient }> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-studio-w4-grace-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, "project");
  cpSync(fixture, project, { recursive: true });
  // The node_modules layout G1 admits, and this process's env without the runner's NODE_OPTIONS (a vitest heap size),
  // which is no worker startup G1 admits (project-node-modules.ts).
  linkStudioModules(project);
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: project }, root: project, reload, graceMs, workerEntry, env: withoutWorkerStartupEnv(process.env)
  });
  cleanups.push(() => host.close());
  const devStore = await StudioDevStore.open({ location: ":memory:" });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ dev: host, devStore, token: TOKEN });
  cleanups.push(() => server.close());
  return { host, server, client: new StudioClient({ baseUrl: server.url, token: TOKEN }) };
}

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("worker reload timing (real worker process; slow-steps uses a function model (deterministic))", () => {
  it("restart: a run past the grace period is cut and interrupted; requests wait for the new worker; Continue finishes the run there", async () => {
    const { host, client } = await serve("restart", 400);
    const first = host.info().pid;
    const started = await client.run({ entry: "slow-steps", input: "go" }, { background: true });
    await poll(() => client.getRun(started.id), (run) => run.checkpoints.length > 0, "the first checkpoint");
    const reload = host.reload(["entries/slow-steps.ts"]);
    // Started during the reload: it waits for the new worker and runs there.
    const queued = client.run({ entry: "router", input: { question: "During the reload?" } });
    await reload;
    expect(host.info()).toMatchObject({ state: "ready", generation: 2 });
    expect(host.info().pid).not.toBe(first);
    const cut = await poll(() => client.getRun(started.id), (run) => run.status !== "running", "the cut run");
    expect(cut.status).toBe("interrupted");
    expect((await queued).status).toBe("succeeded");
    const done = await client.continueRun(started.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps.map((step) => step.nodeId)).toEqual(["input", "step1", "step2", "final"]);
    expect(host.recentEvents().map((record) => record.event.kind)).toEqual(["studio.worker.reloading", "studio.worker.reloaded"]);
    expect(host.recentEvents()[0]!.event).toMatchObject({ inFlight: 1, graceMs: 400 });
  }, 60_000);

  it("defer: the reload waits for the in-flight run, which finishes in the old worker", async () => {
    const { host, client } = await serve("defer", 10);
    const first = host.info().pid;
    const started = await client.run({ entry: "slow-steps", input: "go" }, { background: true });
    await poll(() => client.getRun(started.id), (run) => run.checkpoints.length > 0, "the first checkpoint");
    const reload = host.reload(["entries/slow-steps.ts"]);
    expect(host.info()).toMatchObject({ state: "reloading", pid: first });
    await reload;
    const done = await client.getRun(started.id);
    expect(done.status).toBe("succeeded");
    expect(host.info().pid).not.toBe(first);
    expect(host.recentEvents()[0]!.event).toMatchObject({ kind: "studio.worker.reloading", inFlight: 1, graceMs: null });
  }, 60_000);

  it("a worker that keeps exiting on its own is not started again (failed, with the reason) until a file changes", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-studio-w4-crashloop-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, "entries"));
    const entry = { id: "flaky", kind: "workflow", module: "./entries/flaky.mjs", export: "workflow" };
    writeFileSync(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [entry] }));
    const graph = "export const workflow = { id: 'flaky', name: 'Flaky', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n";
    // The module loads, then its process exits 100 ms later: every worker that loads it dies on its own.
    writeFileSync(path.join(dir, "entries", "flaky.mjs"), `setTimeout(() => process.exit(3), 100);\n${graph}`);
    const host = await StudioWorkerHost.start({ target: { kind: "project", path: dir }, root: dir, workerEntry });
    cleanups.push(() => host.close());
    await poll(async () => host.info(), (info) => info.state === "failed", "the crash loop to stop");
    const crashes = "the worker exited on its own 3 times within 30 s, so it was not started again";
    expect(host.info()).toMatchObject({ problem: crashes, failure: "crashes" });
    const kinds = host.recentEvents().map((record) => record.event.kind);
    expect(kinds.filter((kind) => kind === "studio.worker.exited")).toHaveLength(3);
    expect(kinds.at(-1)).toBe("studio.worker.failed");
    expect(host.recentEvents().at(-1)!.event).toMatchObject({ kind: "studio.worker.failed", failure: "crashes", problem: crashes });
    // A request that needs a worker is told the real reason: the project loaded; the worker kept exiting.
    const devStore = await StudioDevStore.open({ location: ":memory:" });
    cleanups.push(() => devStore.close());
    const server = await startStudioServer({ dev: host, devStore, token: TOKEN });
    cleanups.push(() => server.close());
    const refused = await new StudioClient({ baseUrl: server.url, token: TOKEN }).run({ entry: "flaky", input: {} }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ status: 503, code: "worker_unavailable" });
    expect((refused as Error).message).toBe(`Studio's worker is not running: ${crashes}. Fix what made it exit and save; Studio starts it again on its own.`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(host.info()).toMatchObject({ state: "failed", pid: null });
    writeFileSync(path.join(dir, "entries", "flaky.mjs"), graph);
    await host.reload(["entries/flaky.mjs"]);
    expect(host.info()).toMatchObject({ state: "ready", problem: null, failure: null });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(host.info().state).toBe("ready");
  }, 60_000);

  it("production serve starts a worker that kept exiting again by itself, waiting longer each time", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-studio-serve-retry-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, "entries"));
    const entry = { id: "flaky", kind: "workflow", module: "./entries/flaky.mjs", export: "workflow" };
    writeFileSync(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [entry] }));
    const graph = "export const workflow = { id: 'flaky', name: 'Flaky', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n";
    const healed = path.join(dir, "healed");
    // Every worker dies 100 ms after it loads this module, until the outside cause (a missing file here) is gone.
    writeFileSync(path.join(dir, "entries", "flaky.mjs"),
      `import { existsSync } from "node:fs";\nif (!existsSync(${JSON.stringify(healed)})) setTimeout(() => process.exit(3), 100);\n${graph}`);
    const host = await StudioWorkerHost.start({
      target: { kind: "project", path: dir }, root: dir, reload: "off", startupMode: "serve", serveRetryMs: 300, workerEntry, env: withoutWorkerStartupEnv(process.env)
    });
    cleanups.push(() => host.close());
    const waits = (): string[] => host.recentEvents().flatMap(({ event }) => event.kind === "studio.worker.failed" ? [event.problem] : []);
    await poll(async () => waits(), (seen) => seen.length >= 2, "two waits");
    expect(waits().slice(0, 2)).toEqual([0.3, 0.6].map((wait) => `the worker exited on its own 3 times within 30 s (the next start is after ${wait} s)`));
    writeFileSync(healed, "");
    await poll(async () => host.info(), (info) => info.state === "ready", "the worker to run again");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(host.info()).toMatchObject({ state: "ready", problem: null, failure: null });
  }, 60_000);

  it("a reload whose project does not load is failure `load`, and says the project did not load; the next good save recovers", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-studio-w4-loadfail-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, "entries"));
    const manifest = JSON.stringify({ entries: [{ id: "plain", kind: "workflow", module: "./entries/plain.mjs", export: "workflow" }] });
    writeFileSync(path.join(dir, "omega.studio.json"), manifest);
    writeFileSync(path.join(dir, "entries", "plain.mjs"),
      "export const workflow = { id: 'plain', name: 'Plain', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n");
    const host = await StudioWorkerHost.start({ target: { kind: "project", path: dir }, root: dir, workerEntry });
    cleanups.push(() => host.close());
    expect(host.info()).toMatchObject({ state: "ready", failure: null });
    writeFileSync(path.join(dir, "omega.studio.json"), "{ not json");
    await host.reload(["omega.studio.json"]);
    expect(host.info()).toMatchObject({ state: "failed", failure: "load" });
    expect(host.recentEvents().at(-1)!.event).toMatchObject({ kind: "studio.worker.failed", failure: "load" });
    const devStore = await StudioDevStore.open({ location: ":memory:" });
    cleanups.push(() => devStore.close());
    const server = await startStudioServer({ dev: host, devStore, token: TOKEN });
    cleanups.push(() => server.close());
    const refused = await new StudioClient({ baseUrl: server.url, token: TOKEN }).run({ entry: "plain", input: {} }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ status: 503, code: "worker_unavailable" });
    expect((refused as Error).message).toMatch(/^Studio's worker could not load the project: .+\. Fix it and save; Studio reloads on its own\.$/);
    writeFileSync(path.join(dir, "omega.studio.json"), manifest);
    await host.reload(["omega.studio.json"]);
    expect(host.info()).toMatchObject({ state: "ready", problem: null, failure: null });
  }, 60_000);
});
