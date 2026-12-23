// C-ENV, C-FD and the REQUIRED-DISCLOSURE-r2 (+ADDENDUM-1) drift guards: the worker environment equals the parent's
// minus exactly Omega's managed platform credentials and the Node.js variables that could load other code, with
// NODE_OPTIONS rebuilt from permitted tokens or absent; the fork is process.execPath with an explicit execArgv and
// fresh stdio pipes. Synthetic values only; reports carry names and digests, never raw values.
import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioWorkerHost } from "./host.js";
import { spawnStudioWorker } from "./spawn.js";
import { spawnChild } from "../../e2e/run-child.js";

interface FixtureReport {
  readonly pid: number;
  readonly execPath: string;
  readonly execArgv: readonly string[];
  readonly nodeOptions: string | null;
  readonly envDigests: Readonly<Record<string, string>>;
  readonly planted: string | null;
  readonly descriptors: Readonly<Record<string, string>> | null;
  readonly events: readonly { readonly name: string; readonly detail?: unknown }[];
}
type SpawnOptions = Parameters<typeof spawnStudioWorker>[0];

const fixture = fileURLToPath(new URL("./caller-guard-launch.fixture.mjs", import.meta.url));
const builtHost = fileURLToPath(new URL("../../dist/worker/host.js", import.meta.url));
/** Node's own IPC plumbing, which fork sets for every IPC child; not a Studio-chosen variable. */
const NODE_IPC_PLUMBING = new Set(["NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE"]);
const REMOVED_NODE = ["NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "NODE_COMPILE_CACHE"] as const;
const roots: string[] = [];
const children: ChildProcess[] = [];
const hosts: StudioWorkerHost[] = [];
const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-cg-envfd-")));
  roots.push(root);
  return root;
}
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
function hostContext(): { readonly generationId: string; readonly signal: AbortSignal; readonly sessionRevision: number } {
  return { generationId: "1", signal: new AbortController().signal, sessionRevision: 0 };
}
function plantModule(root: string): string {
  const dir = path.join(root, "planted");
  mkdirSync(path.join(dir, "caller-guard-planted-module"), { recursive: true });
  writeFileSync(path.join(dir, "caller-guard-planted-module", "index.js"), "module.exports = \"planted\";\n");
  return dir;
}

/** One variable of every class (REQUIRED-DISCLOSURE-r2-ADDENDUM-1). */
function everyClass(root: string): Record<string, string> {
  const kept: Record<string, string> = {
    HOME: root, TMPDIR: root, CALLER_GUARD_REPORT_DIR: root, KI09_FAKE_USER: "KI09_FAKE_USER_VALUE",
    OPENAI_API_KEY: "KI09_FAKE_PROVIDER_KEY", FI_API_KEY: "KI09_FAKE_USER_FI_KEY", NODE_ENV: "test",
    OMEGA_MANAGED: "KI09_FAKE_NEAR_PREFIX", X_OMEGA_MANAGED_BEARER: "KI09_FAKE_NOT_PREFIX"
  };
  // A lower-case spelling is an ordinary variable on POSIX (Node ignores it) and the same slot on Windows.
  if (process.platform !== "win32") kept.node_path = "KI09_FAKE_LOWER_CASE_USER";
  return {
    ...kept,
    OMEGA_MANAGED_BEARER: "KI09_FAKE_PLATFORM_A", OMEGA_MANAGED_ACCOUNT_BEARER: "KI09_FAKE_PLATFORM_B", OMEGA_MANAGED_KI09_FAKE: "KI09_FAKE_PLATFORM_C",
    Omega_Managed_Bearer: "KI09_FAKE_PLATFORM_D",
    NODE_PATH: plantModule(root), NODE_REPL_EXTERNAL_MODULE: path.join(root, "repl.cjs"), NODE_COMPILE_CACHE: path.join(root, "compile-cache"),
    NODE_OPTIONS: "--max-old-space-size=64  --no-warnings"
  };
}
const REMOVED = (name: string): boolean => {
  const upper = name.toUpperCase();
  if (upper.startsWith("OMEGA_MANAGED_")) return true;
  return (REMOVED_NODE as readonly string[]).includes(process.platform === "win32" ? upper : name) || (process.platform === "win32" ? upper : name) === "NODE_OPTIONS";
};
/** The SAME removal assertion for ON and OFF: the worker keeps every other variable and none of the removed ones. */
function exactSetViolations(report: FixtureReport, parent: Readonly<Record<string, string>>, rebuiltNodeOptions: string | undefined): string[] {
  const expected = new Map(Object.entries(parent).filter(([name]) => !REMOVED(name)));
  if (rebuiltNodeOptions !== undefined) expected.set("NODE_OPTIONS", rebuiltNodeOptions);
  const actual = Object.entries(report.envDigests).filter(([name]) => !NODE_IPC_PLUMBING.has(name));
  const violations: string[] = [];
  for (const [name, valueDigest] of actual) {
    const want = expected.get(name);
    if (want === undefined) violations.push(`unexpected ${name}`);
    else if (digest(want) !== valueDigest) violations.push(`changed ${name}`);
  }
  for (const name of expected.keys()) if (!actual.some(([present]) => present === name)) violations.push(`missing ${name}`);
  return violations.sort();
}
function report(root: string, pid: number): FixtureReport {
  return JSON.parse(readFileSync(path.join(root, `worker-${pid}.json`), "utf8")) as FixtureReport;
}
async function spawnFixture(root: string, env: NodeJS.ProcessEnv, extra: Readonly<Record<string, unknown>> = {}) {
  const worker = await spawnStudioWorker({
    entry: fixture, target: { kind: "project", path: root }, typescript: { loader: "none", execArgv: [] }, timeoutMs: 10_000, env, ...hostContext(), ...extra
  } as unknown as SpawnOptions, () => undefined);
  children.push(worker.child);
  return worker;
}

describe("C-ENV: the worker environment is the parent's minus exactly the named removals", () => {
  it("C-ENV exact set at fork: only managed credentials and Node code-loading variables are removed; NODE_OPTIONS is rebuilt", async () => {
    const root = scratch();
    const parent = everyClass(root);
    const before = JSON.stringify(parent);
    const worker = await spawnFixture(root, parent);
    const seen = (worker.project as unknown as { readonly report: FixtureReport }).report;
    expect(exactSetViolations(seen, parent, "--max-old-space-size=64 --no-warnings")).toEqual([]);
    expect(JSON.stringify(parent), "the caller's env object is never mutated").toBe(before);
  }, 20_000);

  it("C-ENV exact set across session overrides and restart; a managed name given as a session value is refused, never delivered", async () => {
    const root = scratch();
    const parent = everyClass(root);
    const host = await StudioWorkerHost.start({
      target: { kind: "project", path: root }, root, workerEntry: fixture, typescript: { loader: "none", execArgv: [] }, env: parent, graceMs: 0
    });
    hosts.push(host);
    await host.applySessionEnv({ OPENAI_API_KEY: "KI09_FAKE_SESSION_KEY", KI09_FAKE_USER: null, ANTHROPIC_API_KEY: "KI09_FAKE_SESSION_KEY_2" });
    const live = host.info().pid!;
    await expect(host.applySessionEnv({ OMEGA_MANAGED_BEARER: "KI09_FAKE_PLATFORM_SESSION" })).rejects.toMatchObject({ kind: "StudioBoundaryRefusal" });
    const delivered = report(root, live).events.filter((item) => item.name === "env").map((item) => (item.detail as { readonly names: readonly string[] }).names);
    expect(delivered.flat()).not.toContain("OMEGA_MANAGED_BEARER");
    await host.reload(["entry.mjs"]);
    const overridden: Record<string, string> = { ...parent, OPENAI_API_KEY: "KI09_FAKE_SESSION_KEY", ANTHROPIC_API_KEY: "KI09_FAKE_SESSION_KEY_2" };
    delete overridden.KI09_FAKE_USER;
    expect(exactSetViolations(report(root, host.info().pid!), overridden, "--max-old-space-size=64 --no-warnings")).toEqual([]);
  }, 30_000);

  it("C-ENV OFF control: a launcher without the denylist exposes the synthetic removed names and the SAME assertion fails", async () => {
    const root = scratch();
    const parent = everyClass(root);
    const withoutStartup: Record<string, string> = Object.fromEntries(Object.entries(parent).filter(([name]) => name !== "NODE_OPTIONS"));
    const child = fork(fixture, [], { execPath: process.execPath, execArgv: [], env: withoutStartup, stdio: ["pipe", "pipe", "pipe", "ipc"] });
    children.push(child);
    await new Promise<void>((resolve) => { child.on("message", () => resolve()); child.once("exit", () => resolve()); });
    const violations = exactSetViolations(report(root, child.pid!), withoutStartup, undefined);
    expect(violations).toContain("unexpected OMEGA_MANAGED_BEARER");
    expect(violations).toContain("unexpected NODE_PATH");
  }, 20_000);
});

describe("REQUIRED-DISCLOSURE-r2 drift guards", () => {
  it("drift: the worker NODE_OPTIONS holds only permitted tokens, or is absent", async () => {
    const root = scratch();
    const cases: readonly (readonly [string | undefined, string | null])[] = [
      ["--max-old-space-size=64  --no-warnings", "--max-old-space-size=64 --no-warnings"], [undefined, null], ["", null], ["   ", null]
    ];
    for (const [given, expected] of cases) {
      const env: NodeJS.ProcessEnv = { HOME: root, CALLER_GUARD_REPORT_DIR: root, ...(given === undefined ? {} : { NODE_OPTIONS: given }) };
      const worker = await spawnFixture(root, env);
      const seen = (worker.project as unknown as { readonly report: FixtureReport }).report;
      expect(seen.nodeOptions, `NODE_OPTIONS=${JSON.stringify(given)}`).toBe(expected);
      expect(Object.hasOwn(seen.envDigests, "NODE_OPTIONS")).toBe(expected !== null);
      worker.ipc.close(new Error("next case"));
      worker.child.kill("SIGKILL");
    }
  }, 30_000);

  it("drift: NODE_PATH, NODE_REPL_EXTERNAL_MODULE and NODE_COMPILE_CACHE are absent and a NODE_PATH-planted module is not resolvable", async () => {
    const root = scratch();
    const planted = plantModule(root);
    const worker = await spawnFixture(root, {
      HOME: root, CALLER_GUARD_REPORT_DIR: root, NODE_PATH: planted, NODE_REPL_EXTERNAL_MODULE: path.join(root, "repl.cjs"), NODE_COMPILE_CACHE: path.join(root, "cache")
    });
    const seen = (worker.project as unknown as { readonly report: FixtureReport }).report;
    for (const name of REMOVED_NODE) expect(Object.hasOwn(seen.envDigests, name), name).toBe(false);
    expect(seen.planted, "the worker resolves exactly as it would without NODE_PATH").toBeNull();
  }, 20_000);

  it("drift: the default host forks process.execPath with an explicit execArgv: empty, plus --inspect only when requested", async () => {
    expect(existsSync(builtHost), "build @omega/studio before this control").toBe(true);
    const root = scratch();
    const harness = path.join(root, "parent.mjs");
    writeFileSync(harness, [
      "import { readFileSync } from \"node:fs\";",
      "const [hostUrl, entry, root, inspect] = process.argv.slice(2);",
      "const { StudioWorkerHost } = await import(hostUrl);",
      "const host = await StudioWorkerHost.start({ target: { kind: \"project\", path: root }, root, workerEntry: entry,",
      "  typescript: { loader: \"none\", execArgv: [] }, env: { ...process.env }, ...(inspect === \"inspect\" ? { inspectPort: 0 } : {}) });",
      "const report = JSON.parse(readFileSync(`${root}/worker-${host.info().pid}.json`, \"utf8\"));",
      "await host.close();",
      "process.stdout.write(JSON.stringify({ execPath: report.execPath, execArgv: report.execArgv, parentExecPath: process.execPath }));"
    ].join("\n"));
    for (const [mode, expected] of [["plain", []], ["inspect", ["--inspect=127.0.0.1:0"]]] as const) {
      // The parent itself runs with a permitted flag of its own: the worker must not inherit it.
      const result = await spawnChild(process.execPath, ["--no-deprecation", harness, pathToFileURL(builtHost).href, fixture, root, mode], {
        env: { HOME: root, TMPDIR: root, CALLER_GUARD_REPORT_DIR: root }, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL"
      });
      expect(result.status, result.stderr).toBe(0);
      const seen = JSON.parse(result.stdout) as { readonly execPath: string; readonly execArgv: readonly string[]; readonly parentExecPath: string };
      expect(seen.execPath).toBe(seen.parentExecPath);
      expect(seen.execArgv).toEqual(expected);
    }
  }, 60_000);
});

const IGNORED_TARGET = (target: string): boolean => target.startsWith("anon_inode:") || ["/dev/null", "/dev/urandom", "/dev/random"].includes(target) || /^\/proc\/\d+\/fd$/.test(target);
function ownDescriptors(): Record<string, string> {
  const found: Record<string, string> = {};
  for (const fd of readdirSync("/proc/self/fd")) { try { found[fd] = readlinkSync(`/proc/self/fd/${fd}`); } catch { /* listing handle */ } }
  return found;
}
/** The SAME no-forbidden-inherited-descriptor assertion for the safe launcher and the faulty one. */
function descriptorViolations(child: Readonly<Record<string, string>>, parent: Readonly<Record<string, string>>, sentinels: readonly string[], baseline: Readonly<Record<string, string>> = {}): string[] {
  const violations: string[] = [];
  for (const fd of ["0", "1", "2"]) {
    const target = child[fd];
    if (target === undefined || !/^(pipe|socket):\[\d+\]$/.test(target) || target === parent[fd]) violations.push(`fd${fd} is not a fresh pipe`);
  }
  const baselineTargets = new Set(Object.values(baseline));
  const parentTargets = new Set(Object.values(parent).filter((target) => !IGNORED_TARGET(target) && !baselineTargets.has(target)));
  for (const [fd, target] of Object.entries(child)) {
    if (IGNORED_TARGET(target)) continue;
    if (sentinels.includes(target) || parentTargets.has(target)) violations.push(`fd${fd} inherited from the parent`);
  }
  return violations;
}

describe.skipIf(process.platform !== "linux")("C-FD: only fresh stdio pipes and the fd3 IPC channel reach the default worker", () => {
  async function sentinels(root: string): Promise<{ readonly file: string; readonly fd: number; readonly server: Server }> {
    const file = path.join(root, "synthetic-credential-sentinel");
    writeFileSync(file, "");
    const fd = openSync(file, "r");
    cleanups.push(() => closeSync(fd));
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => { server.close(); });
    return { file, fd, server };
  }

  it("C-FD the safe launcher gives fresh fd0-2 pipes and fd3 IPC, inherits no parent handle, and its pipes and IPC work", async () => {
    const root = scratch();
    const baseline = ownDescriptors();
    const { file } = await sentinels(root);
    const parent = ownDescriptors();
    const worker = await spawnFixture(root, { HOME: root, CALLER_GUARD_REPORT_DIR: root, CALLER_GUARD_STDOUT: "1" });
    expect(worker.child.stdout, "stdout is a fresh pipe Studio forwards, not the parent's").not.toBeNull();
    const seen = (worker.project as unknown as { readonly report: FixtureReport }).report;
    // Node's own internal descriptors (event loop, wakeups) and pre-existing runner FDs are not Studio-leaked handles; sentinels and newly opened parent handles are refused.
    expect(descriptorViolations(seen.descriptors!, parent, [file], baseline)).toEqual([]);
    let printed = "";
    worker.child.stdout?.on("data", (chunk: Buffer) => { printed += chunk.toString("utf8"); });
    expect(await worker.ipc.call("shutdown", {})).toEqual({ errors: [] });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(printed, "the fresh stdout pipe carries the worker's output to the parent").toContain("caller-guard-fixture stdout");
  }, 20_000);

  it("C-FD OFF control: a faulty launcher that passes one sentinel descriptor fails the SAME assertion", async () => {
    const root = scratch();
    const { file, fd } = await sentinels(root);
    const parent = ownDescriptors();
    const child = fork(fixture, [], { execPath: process.execPath, execArgv: [], env: { HOME: root, CALLER_GUARD_REPORT_DIR: root }, stdio: ["pipe", "pipe", "pipe", "ipc", fd] });
    children.push(child);
    await new Promise<void>((resolve) => { child.on("message", () => resolve()); child.once("exit", () => resolve()); });
    const seen = report(root, child.pid!);
    expect(descriptorViolations(seen.descriptors!, parent, [file])).toContain("fd4 inherited from the parent");
  }, 20_000);
});
