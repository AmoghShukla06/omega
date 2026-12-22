// The deployment data erase's bridge lifecycle through a REAL protected Studio worker process (the host `omega dev` and
// `omega serve` use: StudioWorkerHost + dist/worker/worker-main.js) with a Node fake-agent child that the worker spawns, plus
// real Studio HTTP and SQLite. The host Postgres erase is a stand-in helper (the interpreter named by
// OMEGA_BRIDGE_POSTGRES_PYTHON, a Node script with a shebang): it records whether the child was still alive when the erase
// step began, and can be held, so the erase is genuinely in flight. The child is a deterministic stand-in, NOT LangGraph or
// Python proof; the unit coverage for the route itself is in deployment-erase-lifecycle.test.ts.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE, allowBridgeStarts, startBridgeProcess, stopAllBridgeProcesses
} from "@omega/studio-adapter-bridge";
import { StudioClient } from "@omega/studio-protocol";
import { resetHostLaunchEnvironmentForTest } from "./boundary/host-launch-environment.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { StudioWorkerHost } from "./worker/host.js";

const FAKE = fileURLToPath(new URL("../../studio-adapter-bridge/test/fake-bridge.mjs", import.meta.url));
const WORKER = fileURLToPath(new URL("../dist/worker/worker-main.js", import.meta.url));
const NAMES = [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  resetHostLaunchEnvironmentForTest();
  allowBridgeStarts(); allowBridgeStarts();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await stopAllBridgeProcesses();
});

/** The stand-in host helper: the erase step. It writes erase-record.json (was the child alive?) and, when asked, waits for release. */
const HELPER = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const dir = path.dirname(process.argv[1]);
const action = process.argv[5];
if (action !== "erase") { process.stdout.write(JSON.stringify({ ok: false, verb: action, code: "provision_failed" }) + "\\n"); process.exit(7); }
let alive = false;
try { process.kill(Number(fs.readFileSync(path.join(dir, "child.pid"), "utf8")), 0); alive = true; } catch { alive = false; }
fs.appendFileSync(path.join(dir, "erase-record.jsonl"), JSON.stringify({ alive }) + "\\n");
fs.writeFileSync(path.join(dir, "helper-started"), "1");
const end = Date.now() + 40000;
(function wait() {
  if (!fs.existsSync(path.join(dir, "hold")) || fs.existsSync(path.join(dir, "release")) || Date.now() > end) { process.stdout.write(JSON.stringify({ ok: true, verb: "erase", existed: true }) + "\\n"); return; }
  setTimeout(wait, 20);
})();
`;

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms: number, label: string): Promise<void> {
  const end = Date.now() + ms;
  while (!predicate()) { if (Date.now() > end) throw new Error(`timed out waiting: ${label}`); await sleep(20); }
}
/** The pid of the process whose command line carries the marker: the child the worker spawned. */
function pidOf(marker: string): number | undefined {
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try { if (readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").includes(marker)) return Number(name); } catch { /* gone */ }
  }
  return undefined;
}

async function serve(options: { hold?: boolean } = {}) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-erase-worker-")));
  const tools = path.join(root, "tools"); mkdirSync(tools);
  const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  const marker = `erase-e2e-${path.basename(root)}`;
  copyFileSync(FAKE, path.join(root, "agent.mjs"));
  const entry = { id: "echo", label: "Echo", state: "native", streams: ["message"] };
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: {
    command: [process.execPath, "agent.mjs", "--entries", JSON.stringify([entry]), "--marker", marker]
  } }));
  const helper = path.join(tools, "helper.js");
  writeFileSync(helper, HELPER); chmodSync(helper, 0o755);
  const adminFile = path.join(tools, "admin.uri"), keyFile = path.join(tools, "key");
  writeFileSync(adminFile, "postgresql://stand-in", { mode: 0o600 }); writeFileSync(keyFile, "k".repeat(40), { mode: 0o600 });
  if (options.hold === true) writeFileSync(path.join(tools, "hold"), "1");
  // The host's erase configuration lives in this (the Studio host) process only: the worker's own environment names none of it.
  Object.assign(process.env, { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: adminFile, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: keyFile, [BRIDGE_POSTGRES_PYTHON_VARIABLE]: helper });
  resetHostLaunchEnvironmentForTest();
  cleanups.push(() => {
    for (const name of NAMES) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    vi.unstubAllEnvs();
  });
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root, startupMode: "serve", workerEntry: WORKER,
    typescript: { loader: "none", execArgv: [] }, env: { PATH: path.dirname(process.execPath), HOME: root, TMPDIR: root, LANG: "C", LC_ALL: "C" } });
  cleanups.push(() => host.close());
  expect(host.project.entries[0]?.loadError, "worker/child startup is setup, never a product RED").toBeUndefined();
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => { devStore.close(); });
  const server = await startStudioServer({ dev: host, devStore, identity: { mode: "serve", deployment: { name: "dep-a", revision: 1 }, authHandlers: false } });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const childPid = pidOf(marker);
  expect(childPid, "the worker spawned the agent child").toBeDefined();
  writeFileSync(path.join(tools, "child.pid"), String(childPid));
  const erase = () => fetch(`${server.url}/studio/v1/deployments/dep-a/data`, { method: "DELETE", headers: { authorization: `Bearer ${server.token}` } });
  const records = (): Array<{ alive: boolean }> => existsSync(path.join(tools, "erase-record.jsonl"))
    ? readFileSync(path.join(tools, "erase-record.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const standIn = (name: string, command?: string) => startBridgeProcess({
    command: { argv: [process.execPath, "-e", command ?? "setInterval(()=>{},1000)"], cwd: root, env: [] }, root, dataDir: path.join(root, name), environment: {}, output: () => undefined
  });
  return { client, host, erase, childPid: childPid!, records, tools, root, devStore, standIn };
}

describe("deployment data erase over a real Studio worker process", () => {
  it("WORKER-IPC-ERASE-E2E: the worker's child is gone BEFORE the host erase step; starts are refused meanwhile and work again after", async () => {
    const f = await serve({ hold: true });
    const lifecycle = vi.spyOn(f.host, "bridgeLifecycle");
    const a = await f.client.createThread({ entryId: "echo" }), b = await f.client.createThread({ entryId: "echo" });
    expect(alive(f.childPid)).toBe(true);
    const answer = f.erase();
    // The erase is in flight: the stand-in host helper is running (and held), so the worker's stop already completed.
    await until(() => existsSync(path.join(f.tools, "helper-started")), 30_000, "the host erase step to begin");
    expect(f.records()).toEqual([{ alive: false }]);
    await until(() => !alive(f.childPid), 5_000, "the worker's child to be gone");
    expect(lifecycle.mock.calls.map((call) => call[0])).toEqual(["stop"]);
    // A bridge start here, while the erase runs, is refused.
    await expect(f.standIn("during")).rejects.toThrow(/refused/);
    writeFileSync(path.join(f.tools, "release"), "1");
    const done = await answer;
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ deploymentId: "dep-a", threadsDeleted: 2, threadsKept: 0, bridgePostgres: "erased" });
    // The refusal was lifted here and in the worker (allow sent over IPC), and the records are gone.
    expect(lifecycle.mock.calls.map((call) => call[0])).toEqual(["stop", "allow"]);
    expect(await lifecycle.mock.results[1]!.value).toBe(0);
    expect((await f.standIn("after")).exit()).toBeUndefined();
    for (const thread of [a, b]) await expect(f.client.getThread(thread.id)).rejects.toMatchObject({ code: "thread_not_found" });
  }, 120_000);

  it("WORKER-IPC-NOT-READY-FAILS-CLOSED: a worker that is reloading answers the fixed erase_incomplete, erases nothing, and the refusal is lifted", async () => {
    const f = await serve();
    const thread = await f.client.createThread({ entryId: "echo" });
    const reloading = f.host.reload(["agent.mjs"]);
    let answer: Response;
    try { answer = await f.erase(); } finally { await reloading.catch(() => undefined); }
    expect(answer.status).toBe(500);
    expect(await answer.json()).toEqual({ error: { code: "erase_incomplete", message: "erase_incomplete: bridge_postgres", details: { store: "bridge_postgres" } } });
    // Nothing was erased: the host erase step never ran and the thread is kept.
    expect(f.records()).toEqual([]);
    expect((await f.client.getThread(thread.id)).id).toBe(thread.id);
    // The in-process refusal was lifted.
    expect((await f.standIn("after-not-ready")).exit()).toBeUndefined();
  }, 120_000);

  it("WORKER-IPC-STOP-FAILURE-KEEPS-RECORDS: a failed stop leaves the child and the records, still lifts the refusal, and a retry completes", async () => {
    const f = await serve();
    const lifecycle = vi.spyOn(f.host, "bridgeLifecycle");
    lifecycle.mockImplementationOnce(async () => { throw new Error("ipc down"); });
    const thread = await f.client.createThread({ entryId: "echo" });
    const failed = await f.erase();
    expect(failed.status).toBe(500);
    expect((await failed.json() as { error: { code: string; details: unknown } }).error).toMatchObject({ code: "erase_incomplete", details: { store: "bridge_postgres" } });
    // The worker was never told to stop: its child lives, the host erase step never ran, the thread is kept, and "allow" was still sent.
    expect(alive(f.childPid)).toBe(true);
    expect(f.records()).toEqual([]);
    expect((await f.client.getThread(thread.id)).id).toBe(thread.id);
    expect(lifecycle.mock.calls.map((call) => call[0])).toEqual(["stop", "allow"]);
    expect((await f.standIn("after-failed-stop")).exit()).toBeUndefined();
    // The retry runs the real stop through the worker, then the host erase, then deletes the thread.
    const retried = await f.erase();
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ deploymentId: "dep-a", threadsDeleted: 1, threadsKept: 0, bridgePostgres: "erased" });
    expect(f.records()).toEqual([{ alive: false }]);
    await until(() => !alive(f.childPid), 5_000, "the worker's child to be gone after the retry");
    await expect(f.client.getThread(thread.id)).rejects.toMatchObject({ code: "thread_not_found" });
  }, 120_000);
});
