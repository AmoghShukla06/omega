import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type LocalSandboxPolicy } from "./index.js";
import * as mountModule from "./sandbox-linux-mount-confinement.js";

/**
 * Without the setuid id-map helpers, a caller whose group can write a host socket runs confined commands under `"auto"` and the
 * default (groupIsolation `exposed-groups`) while a host-side watchdog kills the command when such a socket is re-created; `"required"`
 * stays fail-closed (`refused-groups`). Evidence classes, kept apart:
 *  - deterministic: the plan, the report, the warning, the seam and the doc lines;
 *  - simulation: LocalSandbox with a stub `unshare` (no namespace is made) and a FAKE watcher factory (no inotify);
 *  - live: a real user, mount and PID namespace and real inotify, skipped (and named as skipped) where unprivileged user namespaces are refused.
 * The module is reached through a namespace import, so this file runs against a base without the new exports (the RED check).
 */
const LINUX = process.platform === "linux";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const DOCS = path.join(REPO, "docs/public-docs");
type Loose = Record<string, unknown>;
const mount = mountModule as unknown as Loose;
type Plan = {
  readOnly: string[]; hidden: string[]; sockets?: string[]; socketMechanisms?: Record<string, string>;
  groupIsolation?: string; groupRefusal?: string; groupExposure?: string; groupExposedSockets?: string[];
};
const plan = (input: Loose): Plan => (mount.planLinuxMountConfinement as (input: Loose) => Plan)(input);
type Probe = { helpers: boolean; gids: number[]; uid: number };
const setGroupProbe = (probe: Probe | undefined): void => (mount.setLinuxGroupIsolationProbeForTests as (probe: unknown) => void)(probe);
type Listener = (event: string, filename: string | null) => void;
type WatcherFactory = (directory: string, listener: Listener) => { close(): void };
const setWatcherFactory = (factory: WatcherFactory | undefined): void => {
  const seam = mount.setLinuxMountSocketWatcherFactoryForTests as ((factory: unknown) => void) | undefined;
  expect(typeof seam, "setLinuxMountSocketWatcherFactoryForTests is exported").toBe("function");
  seam!(factory);
};
const setReachableSeam = (paths: string[] | undefined): void => {
  const seam = mount.setLinuxMountGroupReachableSocketsForTests as ((paths: unknown) => void) | undefined;
  expect(typeof seam, "setLinuxMountGroupReachableSocketsForTests is exported").toBe("function");
  seam!(paths);
};
const MY_UID = process.getuid?.() ?? 0;
const OTHER_UID = MY_UID + 7919;
const EXPOSURE_CODE = "OMEGA_SANDBOX_LINUX_GROUPS_EXPOSED";

const created: string[] = [];
const servers: NetServer[] = [];
const sandboxes: LocalSandbox[] = [];
const envNames: string[] = [];
// Other programs' and other test files' directories in /tmp are left out of the socket search.
(mount.setLinuxSocketCensusTmpPrefixForTests as ((prefix: string) => void) | undefined)?.("omega-sockwd-");
afterEach(async () => {
  (mount.setLinuxMountProbeForTests as (probe: unknown) => void)(undefined);
  (mount.setLinuxProcNetUnixPathForTests as ((file: unknown) => void) | undefined)?.(undefined);
  (mount.setLinuxGroupIsolationProbeForTests as ((probe: unknown) => void) | undefined)?.(undefined);
  (mount.setLinuxMountSocketWatcherFactoryForTests as ((factory: unknown) => void) | undefined)?.(undefined);
  (mount.setLinuxMountGroupReachableSocketsForTests as ((paths: unknown) => void) | undefined)?.(undefined);
  vi.restoreAllMocks();
  for (const name of envNames.splice(0)) delete process.env[name];
  for (const sandbox of sandboxes.splice(0)) await sandbox.dispose?.();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => resolve()); server.unref(); });
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function scratch(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  created.push(directory);
  return directory;
}
async function listen(socketPath: string): Promise<NetServer> {
  const server = createNetServer((socket) => { socket.on("error", () => {}); socket.end("hi"); });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return server;
}
/** A group-writable socket whose gid is the caller's primary gid: with a faked caller uid it is "risky" (group write, gid held, not owned). */
async function riskyFixture(): Promise<{ dir: string; socketPath: string; gid: number }> {
  const dir = await scratch("omega-sockwd-gw-");
  const socketPath = path.join(dir, "docker.sock");
  await listen(socketPath);
  await chmod(socketPath, 0o660);
  return { dir, socketPath, gid: statSync(socketPath).gid };
}
/**
 * A stub `unshare` that ignores its arguments: it records its own pid and a background child's in `<dir>/pids`, then exits 0
 * (`<dir>/mode` = `exit`), sleeps 3 s and exits 0 (`short`), or waits on a 30 s sleep (anything else). No namespace is made.
 */
async function stubUnshare(): Promise<{ unshare: string; dir: string }> {
  const dir = await scratch("omega-sockwd-stub-");
  const file = path.join(dir, "unshare");
  await writeFile(file, [
    "#!/bin/sh",
    `mode=$(cat '${dir}/mode' 2>/dev/null)`,
    'if [ "$mode" = exit ]; then echo "$$" > ' + `'${dir}/pids'; exit 0; fi`,
    'if [ "$mode" = short ]; then /bin/sleep 3 & echo "$$ $!" > ' + `'${dir}/pids.tmp'; mv '${dir}/pids.tmp' '${dir}/pids'; wait; exit 0; fi`,
    "/bin/sleep 30 &",
    `echo "$$ $!" > '${dir}/pids.tmp'; mv '${dir}/pids.tmp' '${dir}/pids'`,
    "wait"
  ].join("\n") + "\n");
  await chmod(file, 0o755);
  return { unshare: file, dir };
}
const FAKE_TOOLS = { ok: true, mount: "/bin/false", setpriv: "/bin/false", shell: "/bin/sh", stat: "/usr/bin/stat", unshare: "/bin/false" };
type Report = { enforced: boolean; groupIsolation?: string; socketMechanisms?: { path: string; mechanism: string }[] };
function reportOf(sandbox: LocalSandbox): Report | undefined {
  return (sandbox.describeConfinement().shell as unknown as { mountNamespace?: Report }).mountNamespace;
}
async function emptyUnixTable(): Promise<void> {
  const table = path.join(await scratch("omega-sockwd-unix-"), "unix");
  await writeFile(table, "Num       RefCount Protocol Flags    Type St Inode Path\n");
  (mount.setLinuxProcNetUnixPathForTests as (file: unknown) => void)(table);
}
async function workspace(): Promise<string> {
  const root = await scratch("omega-sockwd-root-");
  await mkdir(path.join(root, ".git"));
  return root;
}
/** A recording fake watcher factory: every watch it opened, its listener, and whether it was closed. */
function fakeWatchers(options: { throwOnSetup?: boolean } = {}): { opened: { directory: string; listener: Listener; closed: boolean }[]; factory: WatcherFactory } {
  const opened: { directory: string; listener: Listener; closed: boolean }[] = [];
  const factory: WatcherFactory = (directory, listener) => {
    if (options.throwOnSetup === true) throw Object.assign(new Error(`ENOSPC: inotify watch limit reached on ${directory}`), { code: "ENOSPC" });
    const entry = { directory, listener, closed: false };
    opened.push(entry);
    return { close: () => { entry.closed = true; } };
  };
  return { opened, factory };
}
async function waitFor(file: string, ms = 5_000): Promise<string> {
  for (let waited = 0; waited < ms; waited += 25) {
    try { return await readFile(file, "utf8"); } catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
  }
  throw new Error(`timed out waiting for ${file}`);
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function allGone(pids: number[], ms = 3_000): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 25) {
    if (pids.every((pid) => !alive(pid))) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return pids.every((pid) => !alive(pid));
}
/**
 * An "exposed-groups" LocalSandbox: fake mount tools with a stub unshare, the fixture socket marked group-reachable through the seam
 * (and no other socket: the faked caller holds no gid of any), no abstract runtime.
 */
async function exposedSandbox(policy: Partial<LocalSandboxPolicy> = {}): Promise<{ sandbox: LocalSandbox; stub: { unshare: string; dir: string }; fixture: { dir: string; socketPath: string; gid: number } }> {
  const fixture = await riskyFixture();
  const stub = await stubUnshare();
  (mount.setLinuxMountProbeForTests as (probe: unknown) => void)({ ...FAKE_TOOLS, unshare: stub.unshare });
  setGroupProbe({ helpers: false, gids: [987654], uid: MY_UID });
  setReachableSeam([fixture.socketPath]);
  await emptyUnixTable();
  const sandbox = new LocalSandbox({ mode: "local", root: await workspace(), network: "full", confineShell: "auto", tempDirectory: "shared", antiLeak: { forbiddenPaths: [".git"] }, ...policy } as LocalSandboxPolicy);
  sandboxes.push(sandbox);
  return { sandbox, stub, fixture };
}
type Result = { exitCode: number; stdout: string; stderr: string; timedOut: boolean; cancelled?: boolean; confinementKill?: string };

// ---------------------------------------------------------------------------------------------------------------------
// LocalSandbox: the one-time warning comes first in this file (one per process, and each test file is its own process context)
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("LocalSandbox: \"auto\" runs with exposed groups and warns once, value-free (ruling 2)", () => {
  it("\"auto\" with a risky group and no helpers runs, reports \"exposed-groups\" and logs one value-free warning for two commands", async () => {
    const warn = vi.spyOn(process, "emitWarning");
    const { sandbox, stub, fixture } = await exposedSandbox();
    await writeFile(path.join(stub.dir, "mode"), "exit");
    setWatcherFactory(fakeWatchers().factory);
    expect(reportOf(sandbox)?.groupIsolation).toBe("exposed-groups");
    const first = await sandbox.run({ command: "/bin/true" }) as Result;
    const second = await sandbox.run({ command: "/bin/true" }) as Result;
    expect(first.exitCode, first.stderr).toBe(0);
    expect(second.exitCode, second.stderr).toBe(0);
    expect(first.confinementKill).toBeUndefined();
    const ours = warn.mock.calls.filter((call) => JSON.stringify(call).includes(EXPOSURE_CODE));
    expect(ours).toHaveLength(1);
    const said = JSON.stringify(ours[0]);
    expect(said).toContain(String(mount.LINUX_MOUNT_GROUP_EXPOSURE_WARNING).slice(0, 40));
    for (const value of [String(fixture.gid), fixture.socketPath, fixture.dir, "docker.sock", "docker"]) expect(said).not.toContain(value);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Ruling 1 and 2: the planner
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("planner: exposed-groups for the default and \"auto\", refused-groups for \"required\" (rulings 1 and 2)", () => {
  it("confineShell unset with protected paths gives \"exposed-groups\", a value-free exposure note, the hidden socket to watch and no refusal", async () => {
    const { socketPath, gid } = await riskyFixture();
    const root = await workspace();
    const result = plan({ root, protectedPaths: [".git"], hostSocketPaths: [socketPath], groupIsolation: { helpers: false, gids: [4242, gid], uid: OTHER_UID } });
    expect(result.groupIsolation).toBe("exposed-groups");
    expect(result.groupRefusal).toBeUndefined();
    expect(result.groupExposedSockets).toEqual([socketPath]);
    expect(result.groupExposure).toBe(mount.LINUX_MOUNT_GROUP_EXPOSURE_WARNING);
    for (const value of [String(gid), "4242", socketPath, path.dirname(socketPath), "docker.sock"]) expect(result.groupExposure).not.toContain(value);
    // Still hidden at the start: a bind, never "refused".
    expect(result.socketMechanisms?.[socketPath]).toBe("bind");
  });

  it("\"auto\" gives \"exposed-groups\" and \"required\" gives \"refused-groups\" with the value-free refusal", async () => {
    const { socketPath, gid } = await riskyFixture();
    const root = await workspace();
    const probe = { helpers: false, gids: [gid], uid: OTHER_UID };
    const auto = plan({ root, confineShell: "auto", protectedPaths: [".git"], hostSocketPaths: [socketPath], groupIsolation: probe });
    expect(auto.groupIsolation).toBe("exposed-groups");
    expect(auto.groupExposedSockets).toEqual([socketPath]);
    const required = plan({ root, confineShell: "required", protectedPaths: [".git"], hostSocketPaths: [socketPath], groupIsolation: probe });
    expect(required.groupIsolation).toBe("refused-groups");
    expect(required.groupRefusal).toBe(mount.LINUX_MOUNT_GROUP_REFUSAL);
    expect(required.groupExposedSockets ?? []).toEqual([]);
    expect(required.socketMechanisms?.[socketPath]).toBe("refused");
    // Helpers or no risky socket: nothing exposed, nothing to watch, in every mode.
    for (const confineShell of [undefined, "auto", "required"]) {
      const helpers = plan({ root, ...(confineShell === undefined ? {} : { confineShell }), hostSocketPaths: [socketPath], groupIsolation: { ...probe, helpers: true } });
      expect(helpers.groupIsolation).toBe("helpers");
      expect(helpers.groupExposedSockets ?? []).toEqual([]);
      const none = plan({ root, ...(confineShell === undefined ? {} : { confineShell }), hostSocketPaths: [socketPath], groupIsolation: { ...probe, gids: [gid + 1] } });
      expect(none.groupIsolation).toBe("no-risky-groups");
      expect(none.groupExposedSockets ?? []).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Ruling 1 and 2: LocalSandbox
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("LocalSandbox: \"required\" refuses while \"auto\" and the default run (rulings 1 and 2)", () => {
  it("\"required\" refuses before spawn and reports \"refused-groups\"; \"auto\" runs and reports \"exposed-groups\"; the default runs (Linux mount confinement stays off by default)", async () => {
    const fixture = await riskyFixture();
    const stub = await stubUnshare();
    await writeFile(path.join(stub.dir, "mode"), "exit");
    (mount.setLinuxMountProbeForTests as (probe: unknown) => void)({ ...FAKE_TOOLS, unshare: stub.unshare });
    setGroupProbe({ helpers: false, gids: [fixture.gid], uid: OTHER_UID });
    await emptyUnixTable();
    const sentinel = path.join(await scratch("omega-sockwd-sentinel-"), "ran");
    const required = new LocalSandbox({ mode: "local", root: await workspace(), network: "full", confineShell: "required", tempDirectory: "shared", antiLeak: { forbiddenPaths: [".git"] } });
    sandboxes.push(required);
    expect(reportOf(required)?.groupIsolation).toBe("refused-groups");
    const refused = await required.run({ command: "/usr/bin/touch", args: [sentinel] }).then((result) => ({ result }), (error: unknown) => ({ error }));
    expect("error" in refused).toBe(true);
    const said = String((refused as { error: Error }).error.message);
    // On Linux "required" has no shell mechanism and refuses before the namespace; where the namespace is reached, the group refusal stops it.
    expect(said).toMatch(/groups can reach a host socket that a restart would expose|No supported OS confinement mechanism|shell confinement/u);
    for (const value of [String(fixture.gid), fixture.socketPath]) expect(said).not.toContain(value);
    expect(existsSync(sentinel)).toBe(false);
    expect(existsSync(path.join(stub.dir, "pids"))).toBe(false);

    setWatcherFactory(fakeWatchers().factory);
    // Only the fixture is group-reachable for "auto" (through the seam), so no other test's socket in /tmp is watched.
    setGroupProbe({ helpers: false, gids: [987654], uid: MY_UID });
    setReachableSeam([fixture.socketPath]);
    const auto = new LocalSandbox({ mode: "local", root: await workspace(), network: "full", confineShell: "auto", tempDirectory: "shared", antiLeak: { forbiddenPaths: [".git"] } });
    sandboxes.push(auto);
    expect(reportOf(auto)?.groupIsolation).toBe("exposed-groups");
    const ran = await auto.run({ command: "/usr/bin/touch", args: [sentinel] }) as Result;
    expect(ran.exitCode, ran.stderr).toBe(0);
    // The stub unshare stands for the wrapper: it ran (the real command is not run by the stub).
    expect(existsSync(path.join(stub.dir, "pids"))).toBe(true);

    // With Linux mount confinement on by default, protected paths turn it on: the default runs watched, like "auto".
    const byDefault = new LocalSandbox({ mode: "local", root: await workspace(), network: "full", tempDirectory: "shared", antiLeak: { forbiddenPaths: [".git"] } });
    sandboxes.push(byDefault);
    expect(reportOf(byDefault)?.groupIsolation).toBe("exposed-groups");
    expect(((await byDefault.run({ command: "/usr/bin/touch", args: [sentinel] })) as Result).exitCode).toBe(0);
    // Only the exact value "off" turns it off: the command then runs as itself, with no mount namespace.
    const off = new LocalSandbox({ mode: "local", root: await workspace(), network: "full", confineShell: "off", antiLeak: { forbiddenPaths: [".git"] } });
    sandboxes.push(off);
    expect(reportOf(off)).toBeUndefined();
    const plain = await off.run({ command: "/usr/bin/touch", args: [sentinel] }) as Result;
    expect(plain.exitCode, plain.stderr).toBe(0);
    expect(existsSync(sentinel)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Ruling 3: the watchdog (fake watcher factory, stub unshare)
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("watchdog: a re-created hidden socket kills the confined tree (ruling 3)", () => {
  it("an event naming a watched hidden socket SIGKILLs the process tree, reports \"hidden-socket-recreated\" and no success", async () => {
    const { sandbox, stub, fixture } = await exposedSandbox();
    const watchers = fakeWatchers();
    setWatcherFactory(watchers.factory);
    const running = sandbox.run({ command: "/bin/true", timeoutMs: 20_000 }) as Promise<Result>;
    const pids = (await waitFor(path.join(stub.dir, "pids"))).trim().split(/\s+/u).map(Number);
    expect(pids.every(alive)).toBe(true);
    const watch = watchers.opened.find((entry) => entry.directory === fixture.dir);
    expect(watch, "the fixture socket's parent directory is watched").toBeDefined();
    const at = Date.now();
    watch!.listener("rename", path.basename(fixture.socketPath));
    const result = await running;
    expect(Date.now() - at).toBeLessThan(1_000);
    expect(result.confinementKill).toBe("hidden-socket-recreated");
    expect(result.exitCode).not.toBe(0);
    expect(result.timedOut).toBe(false);
    expect(await allGone(pids)).toBe(true);
    for (const value of [fixture.socketPath, fixture.dir, String(fixture.gid)]) expect(result.stderr).not.toContain(value);
    expect(watchers.opened.every((entry) => entry.closed)).toBe(true);
  });

  it("an attribute change on the watched name (\"change\") kills it too", async () => {
    const { sandbox, stub, fixture } = await exposedSandbox();
    const watchers = fakeWatchers();
    setWatcherFactory(watchers.factory);
    const running = sandbox.run({ command: "/bin/true", timeoutMs: 20_000 }) as Promise<Result>;
    await waitFor(path.join(stub.dir, "pids"));
    watchers.opened.find((entry) => entry.directory === fixture.dir)!.listener("change", path.basename(fixture.socketPath));
    const result = await running;
    expect(result.confinementKill).toBe("hidden-socket-recreated");
    expect(result.exitCode).not.toBe(0);
  });

  it("an event for an unrelated name in the watched directory does nothing", async () => {
    const { sandbox, stub, fixture } = await exposedSandbox();
    await writeFile(path.join(stub.dir, "mode"), "short");
    const watchers = fakeWatchers();
    setWatcherFactory(watchers.factory);
    const running = sandbox.run({ command: "/bin/true", timeoutMs: 20_000 }) as Promise<Result>;
    const pids = (await waitFor(path.join(stub.dir, "pids"))).trim().split(/\s+/u).map(Number);
    const watch = watchers.opened.find((entry) => entry.directory === fixture.dir)!;
    await writeFile(path.join(fixture.dir, "other.sock"), "");
    watch.listener("rename", "other.sock");
    watch.listener("change", "other.sock");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(pids.every(alive)).toBe(true);
    const result = await running;
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.confinementKill).toBeUndefined();
    expect(watchers.opened.every((entry) => entry.closed)).toBe(true);
  });

  it("a watcher that throws on setup refuses the command before spawn, value-free", async () => {
    const { sandbox, stub, fixture } = await exposedSandbox();
    setWatcherFactory(fakeWatchers({ throwOnSetup: true }).factory);
    const outcome = await sandbox.run({ command: "/bin/true" }).then((result) => ({ result }), (error: unknown) => ({ error }));
    expect("error" in outcome).toBe(true);
    const said = String((outcome as { error: Error }).error.message);
    expect(said).toBe(mount.LINUX_MOUNT_SOCKET_WATCH_REFUSAL);
    for (const value of [fixture.socketPath, fixture.dir, String(fixture.gid), "ENOSPC"]) expect(said).not.toContain(value);
    expect(existsSync(path.join(stub.dir, "pids"))).toBe(false);
  });

  it("watchers are closed after exit, timeout and abort", async () => {
    const { sandbox, stub } = await exposedSandbox();
    // exit
    await writeFile(path.join(stub.dir, "mode"), "exit");
    const onExit = fakeWatchers();
    setWatcherFactory(onExit.factory);
    expect(((await sandbox.run({ command: "/bin/true" })) as Result).exitCode).toBe(0);
    expect(onExit.opened.length).toBeGreaterThan(0);
    expect(onExit.opened.every((entry) => entry.closed)).toBe(true);
    // timeout
    await rm(path.join(stub.dir, "mode"));
    await rm(path.join(stub.dir, "pids"), { force: true });
    const onTimeout = fakeWatchers();
    setWatcherFactory(onTimeout.factory);
    const timed = await sandbox.run({ command: "/bin/true", timeoutMs: 400 }) as Result;
    expect(timed.timedOut).toBe(true);
    expect(onTimeout.opened.length).toBeGreaterThan(0);
    expect(onTimeout.opened.every((entry) => entry.closed)).toBe(true);
    // abort
    await rm(path.join(stub.dir, "pids"), { force: true });
    const onAbort = fakeWatchers();
    setWatcherFactory(onAbort.factory);
    const controller = new AbortController();
    const running = sandbox.run({ command: "/bin/true", signal: controller.signal, timeoutMs: 20_000 }) as Promise<Result>;
    await waitFor(path.join(stub.dir, "pids"));
    controller.abort();
    const aborted = await running;
    expect(aborted.cancelled).toBe(true);
    expect(onAbort.opened.length).toBeGreaterThan(0);
    expect(onAbort.opened.every((entry) => entry.closed)).toBe(true);
  });

  it("no watcher is set with \"helpers\", \"no-risky-groups\" or confinement off", async () => {
    const { sandbox, stub, fixture } = await exposedSandbox();
    await writeFile(path.join(stub.dir, "mode"), "exit");
    const watchers = fakeWatchers();
    setWatcherFactory(watchers.factory);
    setGroupProbe({ helpers: true, gids: [fixture.gid], uid: OTHER_UID });
    expect(reportOf(sandbox)?.groupIsolation).toBe("helpers");
    expect(((await sandbox.run({ command: "/bin/true" })) as Result).exitCode).toBe(0);
    setReachableSeam(undefined);
    setGroupProbe({ helpers: false, gids: [987654], uid: MY_UID });
    expect(reportOf(sandbox)?.groupIsolation).toBe("no-risky-groups");
    expect(((await sandbox.run({ command: "/bin/true" })) as Result).exitCode).toBe(0);
    setReachableSeam([fixture.socketPath]);
    const off = new LocalSandbox({ mode: "local", root: await workspace(), network: "full", confineShell: "off", antiLeak: { forbiddenPaths: [".git"] } });
    sandboxes.push(off);
    expect(((await off.run({ command: "/bin/true" })) as Result).exitCode).toBe(0);
    expect(watchers.opened).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Ruling 3: the watchdog over the REAL fs.watch (inotify on this host; no namespace needed)
// ---------------------------------------------------------------------------------------------------------------------
type Watchdog = { readonly tripped: string | undefined; onTrip(listener: (reason: string) => void): void; close(): void };
const watchdogOf = (sockets: string[]): Watchdog => {
  const make = mount.watchLinuxMountExposedSockets as ((sockets: string[]) => Watchdog) | undefined;
  expect(typeof make, "watchLinuxMountExposedSockets is exported").toBe("function");
  return make!(sockets);
};
async function trippedWithin(watchdog: Watchdog, ms = 2_000): Promise<string | undefined> {
  for (let waited = 0; waited < ms && watchdog.tripped === undefined; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  return watchdog.tripped;
}
describe.runIf(LINUX)("watchdog over the real fs.watch: which events trip it (ruling 3)", () => {
  async function socketIn(): Promise<{ dir: string; socketPath: string; server: NetServer }> {
    const dir = await scratch("omega-sockwd-inotify-");
    const socketPath = path.join(dir, "docker.sock");
    return { dir, socketPath, server: await listen(socketPath) };
  }

  it("unlink, re-create, chmod and a move-in of the watched name each trip \"hidden-socket-recreated\"; another name does not", async () => {
    const { dir, socketPath, server } = await socketIn();
    const quiet = watchdogOf([socketPath]);
    await writeFile(path.join(dir, "other.sock"), "");
    await chmod(path.join(dir, "other.sock"), 0o600);
    expect(await trippedWithin(quiet, 300)).toBeUndefined();
    quiet.close();

    const onUnlink = watchdogOf([socketPath]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlink(socketPath).catch(() => undefined);
    expect(await trippedWithin(onUnlink)).toBe("hidden-socket-recreated");
    onUnlink.close();

    const onCreate = watchdogOf([socketPath]);
    await listen(socketPath);
    expect(await trippedWithin(onCreate)).toBe("hidden-socket-recreated");
    onCreate.close();

    const onChmod = watchdogOf([socketPath]);
    await chmod(socketPath, 0o660);
    expect(await trippedWithin(onChmod)).toBe("hidden-socket-recreated");
    onChmod.close();

    const elsewhere = await scratch("omega-sockwd-inotify-src-");
    await writeFile(path.join(elsewhere, "staged"), "");
    const { rename } = await import("node:fs/promises");
    const gone = path.join(dir, "docker.sock");
    for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlink(gone).catch(() => undefined);
    const onMoveIn = watchdogOf([socketPath]);
    await rename(path.join(elsewhere, "staged"), socketPath);
    expect(await trippedWithin(onMoveIn)).toBe("hidden-socket-recreated");
    onMoveIn.close();
  });

  it("the watched directory moved away trips \"socket-watch-failed\"; after close no event trips it; a gone directory refuses at setup", async () => {
    const { dir, socketPath } = await socketIn();
    const closed = watchdogOf([socketPath]);
    closed.close();
    await chmod(socketPath, 0o660);
    expect(await trippedWithin(closed, 300)).toBeUndefined();

    const { rename } = await import("node:fs/promises");
    for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlink(socketPath).catch(() => undefined);
    const moved = watchdogOf([socketPath]);
    await rename(dir, `${dir}-moved`);
    created.push(`${dir}-moved`);
    expect(await trippedWithin(moved)).toBe("socket-watch-failed");
    moved.close();

    expect(() => watchdogOf([path.join(dir, "docker.sock")])).toThrow(String(mount.LINUX_MOUNT_SOCKET_WATCH_REFUSAL));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Ruling 4: the group-reachable test seam is reachable from a test import only
// ---------------------------------------------------------------------------------------------------------------------
const SEAM_NAMES = ["setLinuxMountGroupReachableSocketsForTests", "LINUX_MOUNT_GROUP_REACHABLE_SOCKETS", "OMEGA_LINUX_MOUNT_GROUP_REACHABLE_SOCKETS", "OMEGA_SANDBOX_GROUP_REACHABLE_SOCKETS", "setLinuxMountSocketWatcherFactoryForTests"];
describe.runIf(LINUX)("the group-reachable seam is unreachable from env, CLI and config (ruling 4)", () => {
  async function ownSocket(): Promise<string> {
    const dir = await scratch("omega-sockwd-seam-");
    const socketPath = path.join(dir, "app.sock");
    await listen(socketPath);
    await chmod(socketPath, 0o660);
    return socketPath;
  }

  it("an environment variable named like the seam changes nothing: the caller's own socket is not group-reachable", async () => {
    const socketPath = await ownSocket();
    for (const name of SEAM_NAMES) { process.env[name] = socketPath; envNames.push(name); }
    const probe = { helpers: false, gids: [statSync(socketPath).gid], uid: MY_UID };
    const root = await workspace();
    expect(plan({ root, hostSocketPaths: [socketPath], groupIsolation: probe }).groupIsolation).toBe("no-risky-groups");
    setReachableSeam([socketPath]);
    const seamed = plan({ root, hostSocketPaths: [socketPath], groupIsolation: probe });
    expect(seamed.groupIsolation).toBe("exposed-groups");
    expect(seamed.groupExposedSockets).toEqual([socketPath]);
  });

  it("a sandbox policy key named like the seam changes nothing (config)", async () => {
    const socketPath = await ownSocket();
    (mount.setLinuxMountProbeForTests as (probe: unknown) => void)(FAKE_TOOLS);
    setGroupProbe({ helpers: false, gids: [statSync(socketPath).gid], uid: MY_UID });
    const policy = { mode: "local", root: await workspace(), confineShell: "auto", tempDirectory: "shared", groupReachableSockets: [socketPath], setLinuxMountGroupReachableSocketsForTests: [socketPath], linuxMountGroupReachableSockets: [socketPath], socketWatcherFactory: () => ({ close() {} }) } as unknown as LocalSandboxPolicy;
    const sandbox = new LocalSandbox(policy);
    sandboxes.push(sandbox);
    expect(reportOf(sandbox)?.groupIsolation).toBe("no-risky-groups");
    // Only the exported hook marks it.
    setReachableSeam([socketPath]);
    expect(reportOf(sandbox)?.groupIsolation).toBe("exposed-groups");
  });

  it("no CLI source and no production module other than the mount module names either seam (CLI)", async () => {
    expect(typeof mount.setLinuxMountGroupReachableSocketsForTests).toBe("function");
    expect(typeof mount.setLinuxMountSocketWatcherFactoryForTests).toBe("function");
    const offenders: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "dist") await walk(full); continue; }
        if (!/\.(ts|mts|js|mjs)$/u.test(entry.name) || /\.test\./u.test(entry.name)) continue;
        if (full.endsWith(path.join("core", "src", "sandbox-linux-mount-confinement.ts"))) continue;
        if (/GroupReachableSocketsForTests|groupReachableSocketsForTests|SocketWatcherFactoryForTests|socketWatcherFactoryForTests/u.test(await readFile(full, "utf8"))) offenders.push(path.relative(REPO, full));
      }
    };
    await walk(path.join(REPO, "packages", "cli", "src"));
    await walk(path.join(REPO, "packages", "core", "src"));
    expect(offenders).toEqual([]);
    const source = await readFile(path.join(HERE, "sandbox-linux-mount-confinement.ts"), "utf8");
    expect(source).not.toMatch(/process\.env\[?[^\n]*(REACHABLE|WATCHER)/u);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Docs
// ---------------------------------------------------------------------------------------------------------------------
const EXPOSED_LINE = "Without those helpers, an agent user in a group that owns a group-writable host socket (for example `docker`) runs confined commands under `confineShell` `\"auto\"` with `groupIsolation` `\"exposed-groups\"`, and a one-time warning says so: a socket reachable through the user's groups can be reached by a command if the host re-creates it during that command, for example a docker daemon restart.";
const WATCHDOG_LINE = "While such a command runs, the host watches the directory of each of those sockets (inotify, through `fs.watch`) and, when one of them is created, moved in, removed or has its attributes changed, kills the command and everything in its PID namespace with `SIGKILL`; the result then carries `confinementKill: \"hidden-socket-recreated\"` and a non-zero exit code, and a command whose watch cannot be set up is refused.";
const REQUIRED_LINE = "`confineShell: \"required\"` stays fail closed: such a user is refused (`groupIsolation` `\"refused-groups\"`).";
describe.runIf(LINUX)("docs: the exposed-groups window, the watchdog and \"required\"", () => {
  for (const page of ["components/sandbox-options.md", "help/known-issues.md"]) {
    it(`${page} carries the exposed-groups, watchdog and required lines, and no longer says every command is refused`, () => {
      const text = readFileSync(path.join(DOCS, page), "utf8");
      for (const line of [EXPOSED_LINE, WATCHDOG_LINE, REQUIRED_LINE]) expect(text, line.slice(0, 50)).toContain(line);
      expect(text).not.toContain("cannot run confined commands: each one is refused");
      expect(text).toContain("`groupIsolation` (`helpers`, `refused-groups`, `exposed-groups` or `no-risky-groups`)");
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Live: a real kernel and real inotify. Needs unprivileged user namespaces.
// ---------------------------------------------------------------------------------------------------------------------
const liveMount = LINUX && mountModule.probeLinuxMountConfinement().ok === true;
const runtimeAbstract = liveMount && (mount.hostLinuxAbstractRuntimeSocketRefusal as () => string | undefined)() !== undefined;
const realGroupProbe = liveMount ? (mount.probeLinuxGroupIsolation as () => Probe)() : undefined;
function riskyHostSocket(): string | undefined {
  if (realGroupProbe === undefined || realGroupProbe.helpers) return undefined;
  const found = spawnSync("/usr/bin/find", ["/run", "/var/run", "/tmp", "-type", "s"], { encoding: "utf8", timeout: 20_000 }).stdout.split("\n").filter(Boolean);
  return found.find((socketPath) => {
    try {
      const info = statSync(socketPath);
      return (info.mode & 0o020) !== 0 && info.uid !== realGroupProbe.uid && realGroupProbe.gids.includes(info.gid);
    } catch { return false; }
  });
}
const liveRisky = liveMount ? riskyHostSocket() : undefined;
const LIVE_NAMES = {
  w1: "live W1: under \"exposed-groups\" (seam), a hidden socket the host closes, unlinks and re-listens at 2 s kills the command before its second connect",
  w2: "live W2: \"required\" with a real risky group on the host is refused"
} as const;
if (!liveMount) for (const name of Object.values(LIVE_NAMES)) process.stdout.write(`SKIPPED (no unprivileged user namespace on this host): ${name}\n`);
else if (liveRisky === undefined) process.stdout.write(`SKIPPED (no group-writable host socket in the caller's groups, or the helpers are present): ${LIVE_NAMES.w2}\n`);

/**
 * Inside: connect (BLOCKED), print it and write `<root>/first`, sleep 4 s (the host re-creates the socket at 2 s, once `first` is
 * there), connect again and print that.
 */
const RECONNECT = [
  "const net = require('net'); const fs = require('fs'); const [target, root] = process.argv.slice(1);",
  "const once = () => new Promise((resolve) => { const s = net.connect(target); s.on('connect', () => { s.destroy(); resolve('CONNECTED'); }); s.on('error', (e) => resolve('BLOCKED ' + e.code)); });",
  "(async () => { process.stdout.write((await once()) + '|'); fs.writeFileSync(root + '/first', ''); await new Promise((r) => setTimeout(r, 4000)); process.stdout.write(await once()); })();"
].join("\n");

describe.skipIf(!liveMount)("live: the re-create watchdog on a real kernel", () => {
  it(LIVE_NAMES.w1, async () => {
    const dir = await scratch("omega-sockwd-w1-");
    const socketPath = path.join(dir, "app.sock");
    const server = await listen(socketPath);
    setReachableSeam([socketPath]);
    setGroupProbe({ helpers: false, gids: realGroupProbe!.gids, uid: realGroupProbe!.uid });
    const root = await workspace();
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto", tempDirectory: "shared", antiLeak: { forbiddenPaths: [".git"] }, network: runtimeAbstract ? "none" : "full" });
    sandboxes.push(sandbox);
    expect(reportOf(sandbox)?.groupIsolation).toBe("exposed-groups");
    const started = Date.now();
    const running = (sandbox.run({ command: process.execPath, args: ["-e", RECONNECT, socketPath, root], timeoutMs: 20_000 }) as Promise<Result>).then((result) => ({ result, at: Date.now() }));
    // At 2 s, and not before the command's first connect is done.
    await waitFor(path.join(root, "first"), 15_000);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 2_000 - (Date.now() - started))));
    const closingAt = Date.now();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlink(socketPath).catch(() => undefined);
    await listen(socketPath);
    const recreatedAt = Date.now();
    const { result, at } = await running;
    // The watchdog trips on the unlink already (fs.watch cannot tell it from a create), so the kill can come before the re-listen.
    process.stdout.write(`W1: host re-create to kill: ${at - recreatedAt} ms; host close/unlink start to kill: ${at - closingAt} ms (stdout ${JSON.stringify(result.stdout)})\n`);
    expect(result.confinementKill).toBe("hidden-socket-recreated");
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toMatch(/^BLOCKED /u);
    expect(result.stdout).not.toContain("CONNECTED");
  }, 60_000);

  it.skipIf(liveRisky === undefined)(LIVE_NAMES.w2, async () => {
    const root = await workspace();
    const sentinel = path.join(root, "ran");
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "required", antiLeak: { forbiddenPaths: [".git"] }, network: runtimeAbstract ? "none" : "full" });
    sandboxes.push(sandbox);
    expect(reportOf(sandbox)?.groupIsolation).toBe("refused-groups");
    const outcome = await sandbox.run({ command: "/usr/bin/touch", args: [sentinel] }).then((result) => ({ result }), (error: unknown) => ({ error }));
    expect("error" in outcome).toBe(true);
    const said = String((outcome as { error: Error }).error.message);
    expect(said).not.toContain(liveRisky!);
    for (const gid of realGroupProbe!.gids) expect(said).not.toMatch(new RegExp(`\\b${gid}\\b`, "u"));
    expect(existsSync(sentinel)).toBe(false);
  });
});
