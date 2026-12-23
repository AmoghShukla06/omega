import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, type LocalSandboxPolicy } from "./index.js";
import * as mountModule from "./sandbox-linux-mount-confinement.js";
import * as confinement from "./sandbox-network-confinement.js";

/**
 * Linux mount confinement on a real kernel: host sockets are hidden by a `/dev/null` bind with no read-only remount (it does not
 * stop writes to a device), the hides are checked inside the namespace (character device and
 * `connect()`), every socket under /run, /var/run and /tmp is planned, the command cannot undo the hides, nothing it starts outlives
 * it, and the abstract-socket scope is stated. Evidence classes, kept apart:
 *  - deterministic: plan, argv, script text, the /proc/net/unix parser, report and doc lines;
 *  - simulation: the real setup script under `sh` with STUB `mount` and `setpriv` (no kernel; a stub mounts nothing);
 *  - live: a real user, mount and PID namespace, skipped (and named as skipped) where unprivileged user namespaces are refused.
 * The module is reached through a namespace import, so this file compiles against a base without the new exports (the RED check).
 */
const LINUX = process.platform === "linux";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCS = path.resolve(HERE, "../../../docs/public-docs");
type Loose = Record<string, unknown>;
const mount = mountModule as unknown as Loose;
type Plan = { readOnly: string[]; hidden: string[]; sockets?: string[]; skipped: { path: string; reason: string }[]; identities?: Record<string, string> };
const plan = (input: Loose): Plan => (mount.planLinuxMountConfinement as (input: Loose) => Plan)(input);
type Wrapped = { command: string; args: string[] };
const linuxMountCommand = mount.linuxMountCommand as (network: unknown, plan: unknown, tools: unknown, command: string, args: string[], options: Loose) => Wrapped;
const SCOPE_LINE = 'Mount confinement hides filesystem sockets only. With network "full" the command shares the host network namespace and can reach abstract unix sockets; network "none" and "egress" add a network namespace.';

const created: string[] = [];
const servers: NetServer[] = [];
const sandboxes: LocalSandbox[] = [];
// Other programs' and other test files' directories in /tmp are left out of the socket search.
(mount.setLinuxSocketCensusTmpPrefixForTests as ((prefix: string) => void) | undefined)?.("omega-sockfix-");
afterEach(async () => {
  (mount.setLinuxMountProbeForTests as (probe: unknown) => void)(undefined);
  (mount.setLinuxProcNetUnixPathForTests as ((file: unknown) => void) | undefined)?.(undefined);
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
/** A socket file with no listener: a child listens on it and is killed, so the file stays and connect() is refused. */
function staleSocket(socketPath: string): void {
  spawnSync(process.execPath, ["-e", `require('net').createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, 'SIGKILL'))`]);
}
async function stub(name: string, body: string): Promise<string> {
  const bin = await scratch(`omega-sockfix-${name}-`);
  const file = path.join(bin, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
  return file;
}
/** Logs every call; `mount` fails when its arguments equal one line of STUB_MOUNT_FAIL. */
async function stubMount(log: string): Promise<string> {
  return stub("mount", `echo "mount $*" >> '${log}'\nprintf '%s\\n' "$STUB_MOUNT_FAIL" | while IFS= read -r line; do if [ -n "$line" ] && [ "$*" = "$line" ]; then exit 1; fi; done || exit 1\nexit 0`);
}
/** Skips setpriv's options up to `--` and runs the program (no capability is modelled). */
async function stubSetpriv(): Promise<string> {
  return stub("setpriv", 'while [ $# -gt 0 ]; do case "$1" in --) shift; break;; -*) shift;; *) break;; esac; done\nexec "$@"');
}
/** Runs the setup script as `unshare` would after making the namespaces, with stub mount/setpriv and a stand-in mountinfo. */
async function runScript(input: { readOnly?: string[]; hidden?: string[]; sockets?: string[]; fail?: string[] }): Promise<{ status: number | null; stdout: string; stderr: string; calls: string[] }> {
  const dir = await scratch("omega-sockfix-run-");
  const log = path.join(dir, "calls.log");
  await writeFile(log, "");
  const mountinfo = path.join(dir, "mountinfo");
  const all = [...(input.readOnly ?? []), ...(input.hidden ?? []), ...(input.sockets ?? []), "/proc", "/run/dbus"];
  writeFileSync(mountinfo, all.map((entry) => `36 25 0:30 / ${entry} ro,relatime - tmpfs tmpfs rw`).join("\n") + "\n");
  const thePlan = { readOnly: input.readOnly ?? [], hidden: [...(input.hidden ?? []), ...(input.sockets ?? [])], sockets: input.sockets ?? [], skipped: [] };
  const wrapped = linuxMountCommand(undefined, thePlan, { mount: await stubMount(log), setpriv: await stubSetpriv(), shell: "/bin/sh", stat: "/usr/bin/stat" }, "/bin/echo", ["ran"], { unshare: "/bin/true", mountinfo });
  const script = wrapped.args.slice(wrapped.args.indexOf("--") + 1);
  const result = spawnSync(script[0]!, script.slice(1), { encoding: "utf8", env: { PATH: "/usr/bin:/bin", STUB_MOUNT_FAIL: (input.fail ?? []).join("\n") } });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls: (await readFile(log, "utf8")).trim().split("\n").filter(Boolean) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Items 2 and 3: a census of every socket under /run, /var/run and /tmp, realpath'd and deduplicated
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("socket census: every S_ISSOCK path under the census roots is planned (item 3)", () => {
  it("the census roots are /run, /var/run and /tmp", () => {
    expect(mount.LINUX_MOUNT_SOCKET_CENSUS_ROOTS).toEqual(["/run", "/var/run", "/tmp"]);
  });

  it("plans every socket under a census root, nested ones included, at its real path, and lists them as sockets", async () => {
    const census = await scratch("omega-sockfix-census-");
    await mkdir(path.join(census, "a", "b"), { recursive: true });
    const top = path.join(census, "top.sock"), deep = path.join(census, "a", "b", "deep.sock");
    await listen(top);
    staleSocket(deep);
    await writeFile(path.join(census, "a", "not-a-socket"), "x");
    const result = plan({ root: await scratch("omega-sockfix-root-"), socketCensusRoots: [census] });
    expect(result.hidden).toEqual(expect.arrayContaining([top, deep]));
    expect(result.sockets ?? []).toEqual(expect.arrayContaining([top, deep]));
    expect(result.hidden).not.toContain(path.join(census, "a", "not-a-socket"));
  });

  it("leaves out a socket inside the workspace itself", async () => {
    const census = await scratch("omega-sockfix-census-");
    const root = path.join(census, "workspace");
    await mkdir(root);
    const own = path.join(root, "own.sock"), other = path.join(census, "other.sock");
    await listen(own);
    await listen(other);
    const result = plan({ root, socketCensusRoots: [census] });
    expect(result.hidden).toContain(other);
    expect(result.hidden).not.toContain(own);
  });
});

describe.runIf(LINUX)("resolve and dedupe (item 2)", () => {
  it("plans a socket reached through a symlinked census root (/var/run -> /run) once, at its real path", async () => {
    const census = await scratch("omega-sockfix-census-");
    const alias = path.join(await scratch("omega-sockfix-alias-"), "var-run");
    await symlink(census, alias);
    const socketPath = path.join(census, "docker.sock");
    await listen(socketPath);
    const result = plan({ root: await scratch("omega-sockfix-root-"), socketCensusRoots: [census, alias], hostSocketPaths: [path.join(alias, "docker.sock"), socketPath] });
    expect(result.hidden.filter((entry) => entry === socketPath)).toHaveLength(1);
    expect(result.hidden.some((entry) => entry.startsWith(alias))).toBe(false);
    expect((result.sockets ?? []).filter((entry) => entry === socketPath)).toHaveLength(1);
  });

  it("plans the target of a symlink to a socket, never the link", async () => {
    const census = await scratch("omega-sockfix-census-");
    const elsewhere = await scratch("omega-sockfix-target-");
    const target = path.join(elsewhere, "real.sock");
    await listen(target);
    await symlink(target, path.join(census, "link.sock"));
    const result = plan({ root: await scratch("omega-sockfix-root-"), socketCensusRoots: [census] });
    expect(result.sockets ?? []).toContain(target);
    expect(result.hidden).not.toContain(path.join(census, "link.sock"));
  });

  it("refuses (125) a socket path, or a parent of it, that is a symlink now, and never runs the command (stub mount)", async () => {
    const dir = await scratch("omega-sockfix-swap-");
    const real = path.join(dir, "real");
    await mkdir(real);
    await listen(path.join(real, "s.sock"));
    await symlink(real, path.join(dir, "swapped"));
    const parent = await runScript({ sockets: [path.join(dir, "swapped", "s.sock")] });
    expect(parent.status).toBe(125);
    expect(parent.stdout).toBe("");
    expect(parent.calls.some((call) => call.includes("/dev/null"))).toBe(false);
    await symlink(path.join(real, "s.sock"), path.join(dir, "l.sock"));
    const itself = await runScript({ sockets: [path.join(dir, "l.sock")] });
    expect(itself.status).toBe(125);
    expect(itself.stdout).toBe("");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Item 1: the socket branch of the setup script
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("socket hides: a /dev/null bind with no read-only remount, checked inside the namespace (item 1, stub mount)", () => {
  it("passes sockets to the script in their own group, with the connect probe and the node that runs it", async () => {
    const dir = await scratch("omega-sockfix-argv-");
    const socketPath = path.join(dir, "s.sock");
    await listen(socketPath);
    const wrapped = linuxMountCommand(undefined, { readOnly: [], hidden: [socketPath], skipped: [] }, { mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", stat: "/usr/bin/stat" }, "/bin/true", [], { unshare: "/usr/bin/unshare" });
    expect(wrapped.args).toContain(String(mount.LINUX_MOUNT_SOCKET_PROBE_SOURCE));
    expect(wrapped.args).toContain(process.execPath);
    const at = wrapped.args.indexOf(socketPath);
    expect(wrapped.args.slice(at - 3, at)).toEqual(["0", "0", "1"]); // nro, nhide, nsock
  });

  it("the script binds /dev/null over a socket and never remounts it read-only; a file and a directory keep their handling", async () => {
    const dir = await scratch("omega-sockfix-bind-");
    const socketPath = path.join(dir, "docker.sock");
    await listen(socketPath);
    const file = path.join(dir, "token"), store = path.join(dir, "store");
    await writeFile(file, "x");
    await mkdir(store);
    const result = await runScript({ hidden: [file, store], sockets: [socketPath] });
    expect(result.calls).toContain(`mount --bind -- /dev/null ${socketPath}`);
    expect(result.calls.filter((call) => call.includes("remount") && call.includes(socketPath))).toEqual([]);
    expect(result.calls).toContain(`mount --bind -- /dev/null ${file}`);
    expect(result.calls).toContain(`mount -o remount,bind,ro -- ${file}`);
    expect(result.calls.some((call) => call.startsWith("mount -t tmpfs") && call.endsWith(store))).toBe(true);
  });

  it("the script text checks a hidden socket is /dev/null's character device and probes connect() after the hides", () => {
    const script = String(mount.LINUX_MOUNT_SETUP_SCRIPT);
    expect(script).toMatch(/%t:%T/u);
    expect(script).toContain("/dev/null");
    expect(script).toMatch(/still reachable/u);
    expect(String(mount.LINUX_MOUNT_SOCKET_PROBE_SOURCE)).toMatch(/connect/u);
  });

  it("exits 125 when the bind reports success but the path is not /dev/null's character device afterwards", async () => {
    const dir = await scratch("omega-sockfix-notnull-");
    const socketPath = path.join(dir, "docker.sock");
    await listen(socketPath);
    const result = await runScript({ sockets: [socketPath] }); // the stub mounts nothing: lstat still shows a socket
    expect(result.status).toBe(125);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(socketPath);
  });

  it("exits 125 when the bind fails, the parent is not an allowlisted dedicated parent, and connect() still reaches the socket", async () => {
    const dir = await scratch("omega-sockfix-reach-");
    const socketPath = path.join(dir, "docker.sock");
    await listen(socketPath);
    const result = await runScript({ sockets: [socketPath], fail: [`--bind -- /dev/null ${socketPath}`] });
    expect(result.status).toBe(125);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(socketPath);
    expect(result.stderr).toMatch(/still reachable/u);
    expect(result.calls.some((call) => call.includes("tmpfs") && call.includes(dir))).toBe(false);
  });

  it("continues when the bind fails but connect() cannot reach the socket (no listener), and when a planned socket is absent now", async () => {
    const dir = await scratch("omega-sockfix-stale-");
    const socketPath = path.join(dir, "stale.sock");
    staleSocket(socketPath);
    const result = await runScript({ sockets: [socketPath, path.join(dir, "gone.sock")], fail: [`--bind -- /dev/null ${socketPath}`] });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ran\n");
  });
});

describe.runIf(LINUX)("review follow-ups: the probe and the plan fail closed", () => {
  it("the probe connects from the socket's directory, so a live socket past sun_path's 108 bytes still counts as reachable (125)", async () => {
    const dir = await scratch("omega-sockfix-long-");
    const deep = path.join(dir, "x".repeat(110));
    await mkdir(deep);
    const socketPath = path.join(deep, "s.sock");
    const server = createNetServer((socket) => { socket.on("error", () => {}); socket.end("hi"); });
    servers.push(server);
    const cwd = process.cwd();
    process.chdir(deep);
    try { await new Promise<void>((resolve) => server.listen("s.sock", resolve)); } finally { process.chdir(cwd); }
    const result = await runScript({ sockets: [socketPath], fail: [`--bind -- /dev/null ${socketPath}`] });
    expect(result.status).toBe(125);
    expect(result.stderr).toMatch(/still reachable/u);
  });

  it("a host socket the caller names explicitly is hidden even inside the workspace; only census finds there are left out", async () => {
    const root = await scratch("omega-sockfix-root-");
    const own = path.join(root, "agent.sock");
    await listen(own);
    expect(plan({ root, hostSocketPaths: [own] }).sockets ?? []).toContain(own);
    expect(plan({ root, socketCensusRoots: [root] }).hidden).not.toContain(own);
  });

  it("the plan says whether the census finished, and a sandbox refuses a command when it did not", async () => {
    const census = await scratch("omega-sockfix-census-");
    expect((plan({ root: await scratch("omega-sockfix-root-"), socketCensusRoots: [census] }) as Loose).socketCensusComplete).toBe(true);
    expect(String(mount.LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL)).toMatch(/census/u);
  });
});

describe.runIf(LINUX)("the tmpfs fallback allowlist of dedicated parents (item 1)", () => {
  it("is exactly /run/dbus", () => {
    expect(mount.LINUX_MOUNT_SOCKET_TMPFS_PARENTS).toEqual(["/run/dbus"]);
  });

  it("the script's fallback names /run/dbus and no shared parent", () => {
    const script = String(mount.LINUX_MOUNT_SETUP_SCRIPT);
    const fallback = script.split("\n").filter((line) => /case "\$par" in/u.test(line));
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toContain("/run/dbus)");
    for (const forbidden of ["/)", "/run)", "/var/run)", "/tmp)", "/dev)", "/home)", "/run/user"]) expect(fallback[0]).not.toContain(` ${forbidden}`);
    expect(fallback[0]!.replace("/run/dbus)", "")).not.toMatch(/\/[a-z]*\)/u);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Item 6 (and the /proc route of item 7): a PID namespace with a fresh /proc
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("PID namespace and a fresh /proc for every mount-namespace command (items 6 and 7)", () => {
  const tools = { mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", stat: "/usr/bin/stat" };
  const thePlan = { readOnly: ["/w/.git"], hidden: [], skipped: [] };
  const flags = (wrapped: Wrapped): string[] => wrapped.args.slice(0, wrapped.args.indexOf("--"));

  it("a mount-only command (network full) gets --pid --fork --kill-child", () => {
    expect(flags(linuxMountCommand(undefined, thePlan, tools, "x", [], { unshare: "/usr/bin/unshare" }))).toEqual(expect.arrayContaining(["--pid", "--fork", "--kill-child", "--mount"]));
  });

  it("a network namespace given without a PID namespace gets one too when it mounts", () => {
    const wrapped = linuxMountCommand({ executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] }, thePlan, tools, "x", [], {});
    expect(flags(wrapped)).toEqual(expect.arrayContaining(["--net", "--pid", "--fork", "--kill-child", "--mount"]));
    expect(flags(wrapped).filter((flag) => flag === "--pid")).toHaveLength(1);
  });

  it("the script mounts a fresh proc on /proc inside the namespace (stub mount), so /proc/<host pid>/root is not reachable", async () => {
    const dir = await scratch("omega-sockfix-proc-");
    await mkdir(path.join(dir, "gitdir"));
    const result = await runScript({ readOnly: [path.join(dir, "gitdir")] });
    expect(result.calls.some((call) => /^mount -t proc .*proc \/proc$/u.test(call))).toBe(true);
    expect(result.status).toBe(0);
  });

  it("exits 125 when the fresh /proc cannot be mounted (stub mount)", async () => {
    const dir = await scratch("omega-sockfix-proc-");
    await mkdir(path.join(dir, "gitdir"));
    const result = await runScript({ readOnly: [path.join(dir, "gitdir")], fail: ["-t proc -o nosuid,nodev,noexec proc /proc"] });
    expect(result.status).toBe(125);
    expect(result.stdout).toBe("");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Item 5: abstract sockets, scoped
// ---------------------------------------------------------------------------------------------------------------------
const PROC_NET_UNIX_HEADER = "Num       RefCount Protocol Flags    Type St Inode Path";
const procLine = (name: string, inode: number): string => `0000000000000000: 00000002 00000000 00010000 0001 01 ${inode} ${name}`;
describe.runIf(LINUX)("abstract sockets: the network \"full\" startup check (item 5)", () => {
  const refusal = (text: string): string | undefined => (mount.linuxAbstractRuntimeSocketRefusal as (text: string) => string | undefined)(text);
  const systemdOnly = [PROC_NET_UNIX_HEADER, procLine("@7a6340c3c6028347/bus/systemd/bus-system", 1), procLine("@14ede2857db5ad83/bus/systemd-logind/system", 2),
    procLine("@1929ec3ad6225613/bus/systemd-network/bus-api-network", 3), procLine("@/org/kernel/linux/storage/multipathd", 4), procLine("@ISCSIADM_ABSTRACT_NAMESPACE", 5),
    procLine("/run/systemd/journal/stdout", 6), "0000000000000000: 00000002 00000000 00000000 0001 03 7"].join("\n");

  it("lists the abstract names of a /proc/net/unix text, names only", () => {
    expect((mount.linuxAbstractSocketNames as (text: string) => string[])(systemdOnly)).toEqual([
      "@7a6340c3c6028347/bus/systemd/bus-system", "@14ede2857db5ad83/bus/systemd-logind/system", "@1929ec3ad6225613/bus/systemd-network/bus-api-network",
      "@/org/kernel/linux/storage/multipathd", "@ISCSIADM_ABSTRACT_NAMESPACE"
    ]);
  });

  it("the systemd, logind, networkd, multipathd and iscsiadm names are not a refusal (a P3 note)", () => {
    expect(refusal(systemdOnly)).toBeUndefined();
  });

  for (const name of ["@/containerd-shim/0f3a.sock", "@/var/run/docker/libnetwork/1a2b.sock", "@podman-rootless", "@buildkitd", "@crio-shim"]) {
    it(`refuses, with a value-free reason, when ${name.slice(0, 12)}… (a container runtime) is in the host's abstract namespace`, () => {
      const reason = refusal(`${systemdOnly}\n${procLine(name, 99)}`);
      expect(reason).toMatch(/container runtime/u);
      expect(reason).not.toContain(name.slice(1, 8));
    });
  }

  it("LocalSandbox refuses a network \"full\" command under mount confinement when the fixture /proc/net/unix holds a runtime name, before spawn", async () => {
    const dir = await scratch("omega-sockfix-abstract-");
    const fixture = path.join(dir, "unix");
    await writeFile(fixture, `${systemdOnly}\n${procLine("@/containerd-shim/0f3a.sock", 99)}\n`);
    (mount.setLinuxProcNetUnixPathForTests as (file: unknown) => void)(fixture);
    (mount.setLinuxMountProbeForTests as (probe: unknown) => void)({ ok: true, mount: "/bin/false", setpriv: "/bin/false", shell: "/bin/sh", stat: "/usr/bin/stat", unshare: "/bin/false" });
    const root = await scratch("omega-sockfix-root-");
    await mkdir(path.join(root, ".git"));
    const sentinel = path.join(dir, "ran");
    const sandbox = new LocalSandbox({ mode: "local", root, network: "full", confineShell: "auto", antiLeak: { forbiddenPaths: [".git"] } });
    sandboxes.push(sandbox);
    const outcome = await sandbox.run({ command: "/usr/bin/touch", args: [sentinel] }).then((result) => ({ result }), (error: unknown) => ({ error }));
    const said = "error" in outcome ? String((outcome.error as Error).message) : `${outcome.result.stderr}`;
    expect(said).toMatch(/container runtime/u);
    expect(said).not.toContain("containerd-shim");
    await expect(readFile(sentinel)).rejects.toThrow();
  });

  it("the confinement report carries the abstract-socket scope line when the mount namespace is enforced", async () => {
    (mount.setLinuxMountProbeForTests as (probe: unknown) => void)({ ok: true, mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", stat: "/usr/bin/stat", unshare: "/usr/bin/unshare" });
    const sandbox = new LocalSandbox({ mode: "local", root: await scratch("omega-sockfix-root-"), confineShell: "auto" });
    sandboxes.push(sandbox);
    expect(sandbox.describeConfinement().shell.warnings).toContain(SCOPE_LINE);
  });

  it("the sandbox options page and known issues carry the scope line", () => {
    for (const page of ["components/sandbox-options.md", "help/known-issues.md"]) {
      expect(readFileSync(path.join(DOCS, page), "utf8"), page).toContain(SCOPE_LINE);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Live: a real kernel. Needs unprivileged user namespaces (Ubuntu 24.04: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0).
// ---------------------------------------------------------------------------------------------------------------------
const liveMount = LINUX && mountModule.probeLinuxMountConfinement().ok === true;
const liveEgress = liveMount && confinement.probeSandboxEgressNamespace().ok === true;
// A host whose abstract socket table names a container runtime refuses network "full" under mount confinement (item 5): there the
// live tests run under network "none", and the network "full" ones are skipped.
const runtimeAbstract = liveMount && (mount.hostLinuxAbstractRuntimeSocketRefusal as () => string | undefined)() !== undefined;
const LIVE_NAMES = {
  runs: "live item 1: a confined command (network full, or none where a container runtime has an abstract socket) runs and exits 0, not 125",
  hidden: "live items 1 and 3: a census socket is /dev/null's character device inside the namespace and connect() to it fails",
  hardLink: "live item 2: a socket and a hard link to it are both unreachable inside (each real path is hidden, not deduped by inode)",
  hostSocket: "live item 7: no host socket under /run that the caller can reach outside is reachable inside",
  procRoot: "live item 7: a host socket is not reachable through /proc/<host pid>/root",
  caps: "live item 4: the command holds no capability (CapEff and CapPrm are 0) and has no-new-privs",
  umount: "live item 4: umount of a hidden socket path fails and the socket stays unreachable",
  remount: "live item 4: mount -o remount,rw of a read-only path fails",
  nested: "live item 4: unshare -m, and unshare -rm, then umount fail and the socket stays unreachable",
  docker: "live item 4: /run/docker.sock (when present) stays unreachable after every attempt",
  abstractNone: "live item 5: a network \"none\" command cannot connect to a host abstract socket",
  abstractEgress: "live item 5: an \"egress\" command cannot connect to a host abstract socket",
  pidFull: "live item 6: nothing a network \"full\" confined command started (sleep 300 &) survives its return",
  pidNone: "live item 6: nothing a network \"none\" confined command started (sleep 300 &) survives its return"
} as const;
if (!liveMount) for (const name of Object.values(LIVE_NAMES)) process.stdout.write(`SKIPPED (no unprivileged user namespace on this host): ${name}\n`);
else if (!liveEgress) process.stdout.write(`SKIPPED (no egress namespace on this host): ${LIVE_NAMES.abstractEgress}\n`);

const CONNECT = (target: string): string[] => ["-e", `const s = require('net').connect(${JSON.stringify(target)}); s.on('connect', () => { process.stdout.write('CONNECTED'); process.exit(0); }); s.on('error', (e) => { process.stdout.write('BLOCKED ' + e.code); process.exit(0); });`];
async function liveSandbox(policy: Partial<LocalSandboxPolicy> = {}): Promise<{ sandbox: LocalSandbox; root: string }> {
  const root = await scratch("omega-sockfix-live-");
  await mkdir(path.join(root, ".git"));
  await writeFile(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto", tempDirectory: "shared", antiLeak: { forbiddenPaths: [".git"] }, network: runtimeAbstract ? "none" : "full", ...policy });
  sandboxes.push(sandbox);
  return { sandbox, root };
}
async function fixtureSocket(): Promise<string> {
  const socketPath = path.join(await scratch("omega-sockfix-livesock-"), "docker.sock");
  await listen(socketPath);
  expect(spawnSync(process.execPath, CONNECT(socketPath), { encoding: "utf8" }).stdout).toBe("CONNECTED");
  return socketPath;
}
function hostSockets(): string[] {
  const found = spawnSync("/usr/bin/find", ["/run", "/tmp", "-type", "s"], { encoding: "utf8" }).stdout.split("\n").filter((line) => line !== "" && (!/^\/tmp\/.*\//u.test(line) || line.startsWith("/tmp/omega-sockfix-")));
  return found.filter((socketPath) => spawnSync(process.execPath, CONNECT(socketPath), { encoding: "utf8", timeout: 3000 }).stdout === "CONNECTED");
}
function processesWith(marker: string): number {
  const out = spawnSync("/bin/sh", ["-c", 'for f in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$f" 2>/dev/null; echo; done'], { encoding: "utf8" }).stdout;
  return out.split("\n").filter((line) => line.includes(marker)).length;
}

describe.skipIf(!liveMount)("live: socket hides, no undo, PID teardown and abstract scope on a real kernel", () => {
  it(LIVE_NAMES.runs, async () => {
    const { sandbox } = await liveSandbox();
    const result = await sandbox.run({ command: "/bin/echo", args: ["ok"] });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("ok\n");
  });

  it(LIVE_NAMES.hidden, async () => {
    const socketPath = await fixtureSocket();
    const { sandbox } = await liveSandbox();
    const nul = spawnSync("/usr/bin/stat", ["-L", "-c", "%F %t:%T", "/dev/null"], { encoding: "utf8" }).stdout.trim();
    const kind = await sandbox.run({ command: "/usr/bin/stat", args: ["-c", "%F %t:%T", socketPath] });
    expect(kind.stdout.trim()).toBe(nul);
    expect((await sandbox.run({ command: process.execPath, args: CONNECT(socketPath) })).stdout).toMatch(/^BLOCKED /u);
  });

  it(LIVE_NAMES.hardLink, async () => {
    const socketPath = await fixtureSocket();
    const linkPath = path.join(await scratch("omega-sockfix-livelink-"), "agent.sock");
    await link(socketPath, linkPath);
    expect(spawnSync(process.execPath, CONNECT(linkPath), { encoding: "utf8" }).stdout).toBe("CONNECTED");
    const { sandbox } = await liveSandbox();
    for (const target of [socketPath, linkPath]) {
      expect((await sandbox.run({ command: process.execPath, args: CONNECT(target) })).stdout, target).toMatch(/^BLOCKED /u);
    }
  });

  it(LIVE_NAMES.hostSocket, async () => {
    const reachable = hostSockets();
    const { sandbox } = await liveSandbox();
    for (const socketPath of reachable) {
      const result = await sandbox.run({ command: process.execPath, args: CONNECT(socketPath) });
      expect(result.stdout, `${socketPath}: exit ${result.exitCode}; ${result.stderr.trim().slice(0, 400)}`).toMatch(/^BLOCKED /u);
    }
  }, 180_000); // one host probe and one confined command per reachable socket: past vitest's 5 s default on a real host

  it(LIVE_NAMES.procRoot, async () => {
    const socketPath = await fixtureSocket();
    const viaProc = `/proc/${process.pid}/root${socketPath}`;
    expect(spawnSync(process.execPath, CONNECT(viaProc), { encoding: "utf8" }).stdout).toBe("CONNECTED");
    const { sandbox } = await liveSandbox();
    expect((await sandbox.run({ command: process.execPath, args: CONNECT(viaProc) })).stdout).toMatch(/^BLOCKED /u);
  });

  it(LIVE_NAMES.caps, async () => {
    const { sandbox } = await liveSandbox();
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", "grep -E '^(CapEff|CapPrm|CapInh|CapAmb|CapBnd|NoNewPrivs)' /proc/self/status"] });
    const lines = result.stdout.trim().split("\n");
    for (const name of ["CapEff", "CapPrm", "CapInh", "CapAmb", "CapBnd"]) expect(lines.find((line) => line.startsWith(name)), name).toMatch(/:\s0+$/u);
    expect(lines.find((line) => line.startsWith("NoNewPrivs"))).toMatch(/:\s1$/u);
  });

  it(LIVE_NAMES.umount, async () => {
    const socketPath = await fixtureSocket();
    const { sandbox } = await liveSandbox();
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", `umount "$1"; echo "umount=$?"; exec "$2" -e "$3"`, "sh", socketPath, process.execPath, CONNECT(socketPath)[1]!] });
    expect(result.stdout).toMatch(/umount=[1-9]/u);
    expect(result.stdout).toMatch(/BLOCKED /u);
  });

  it(LIVE_NAMES.remount, async () => {
    // A read-only path, not a forbidden one: the anti-leak check refuses any command that names a forbidden path (.git) before it runs.
    const { sandbox, root } = await liveSandbox({ antiLeak: { forbiddenPaths: [".git"], readOnlyPaths: ["harness"] } });
    await mkdir(path.join(root, "harness"));
    await writeFile(path.join(root, "harness", "run-tests.sh"), "exit 1\n");
    const target = path.join(root, "harness");
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", `mount -o remount,rw "$1"; echo "remount=$?"; mount -o remount,bind,rw "$1" "$1"; echo "rebind=$?"; echo x > "$1/run-tests.sh" 2>/dev/null; echo "write=$?"`, "sh", target] });
    expect(result.stdout).toMatch(/remount=[1-9]/u);
    expect(result.stdout).toMatch(/rebind=[1-9]/u);
    expect(result.stdout).toMatch(/write=[1-9]/u);
    expect(await readFile(path.join(root, "harness", "run-tests.sh"), "utf8")).toBe("exit 1\n");
  });

  it(LIVE_NAMES.nested, async () => {
    const socketPath = await fixtureSocket();
    const { sandbox } = await liveSandbox();
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", [
      'unshare -m sh -c \'umount "$1"\' sh "$1"; echo "unshare-m=$?"; "$2" -e "$3"; echo',
      'unshare -rm sh -c \'umount "$1"; echo "nested-umount=$?"; "$2" -e "$3"; echo\' sh "$1" "$2" "$3"; echo "unshare-rm=$?"',
      '"$2" -e "$3"; echo'
    ].join("\n"), "sh", socketPath, process.execPath, CONNECT(socketPath)[1]!] });
    expect(result.stdout).toMatch(/unshare-m=[1-9]/u);
    // Either the nested namespace was made and its umount of the locked copy failed, or no nested namespace could be made at all.
    expect(/nested-umount=[1-9]/u.test(result.stdout) || (!/nested-umount=/u.test(result.stdout) && /unshare-rm=[1-9]/u.test(result.stdout))).toBe(true);
    expect(result.stdout).not.toMatch(/CONNECTED/u);
    expect(result.stdout.match(/BLOCKED /gu)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it(LIVE_NAMES.docker, async () => {
    const present = spawnSync(process.execPath, CONNECT("/run/docker.sock"), { encoding: "utf8" }).stdout === "CONNECTED";
    if (!present) { process.stdout.write("/run/docker.sock is not reachable on this host: nothing to hide\n"); return; }
    const { sandbox } = await liveSandbox();
    const probe = CONNECT("/run/docker.sock")[1]!;
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", [
      'umount /run/docker.sock; "$1" -e "$2"; echo',
      'mount -o remount,rw /run/docker.sock; "$1" -e "$2"; echo',
      'unshare -m sh -c "umount /run/docker.sock"; "$1" -e "$2"; echo',
      'unshare -rm sh -c "umount /run/docker.sock"; "$1" -e "$2"; echo'
    ].join("\n"), "sh", process.execPath, probe] });
    expect(result.stdout).not.toMatch(/CONNECTED/u);
    expect(result.stdout.match(/BLOCKED /gu)?.length ?? 0).toBe(4);
  });

  async function abstractBlocked(policy: Partial<LocalSandboxPolicy>): Promise<void> {
    const name = `\0omega-sockfix-abstract-${process.pid}-${Object.keys(policy).join("")}`;
    const server = createNetServer((socket) => { socket.on("error", () => {}); socket.end("hi"); });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(name, resolve));
    const probe = ["-e", `const s = require('net').connect('\\0' + process.argv[1]); s.on('connect', () => { process.stdout.write('CONNECTED'); process.exit(0); }); s.on('error', (e) => { process.stdout.write('BLOCKED ' + e.code); process.exit(0); });`, name.slice(1)];
    expect(spawnSync(process.execPath, probe, { encoding: "utf8" }).stdout).toBe("CONNECTED");
    const { sandbox } = await liveSandbox(policy);
    expect((await sandbox.run({ command: process.execPath, args: probe })).stdout).toMatch(/^BLOCKED /u);
  }
  it(LIVE_NAMES.abstractNone, async () => { await abstractBlocked({ network: "none" }); });
  it.skipIf(!liveEgress)(LIVE_NAMES.abstractEgress, async () => { await abstractBlocked({ network: "egress", egressAllowlist: ["127.0.0.1/32"] }); });

  for (const [name, network] of [[LIVE_NAMES.pidFull, "full"], [LIVE_NAMES.pidNone, "none"]] as const) {
    it.skipIf(network === "full" && runtimeAbstract)(name, async () => {
      const marker = `omega-sockfix-pid-${network}-${process.pid}`;
      const { sandbox } = await liveSandbox({ network });
      const result = await sandbox.run({ command: "/bin/sh", args: ["-c", `/bin/sh -c 'sleep 300; :' "$1" >/dev/null 2>&1 & echo started`, "sh", marker] });
      expect(result.stdout.trim()).toBe("started");
      let left = processesWith(marker);
      for (let attempt = 0; attempt < 20 && left > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        left = processesWith(marker);
      }
      if (left > 0) spawn("/usr/bin/pkill", ["-KILL", "-f", marker]);
      expect(left).toBe(0);
    });
  }
});


// The socket probe re-execs THIS process's Node with the constant probe source and fixed flags, and nothing else: there is no
// way to hand the setup script another program to run in its place (the CLI bundle's load-site guard pins this site).
describe("the socket probe always runs the current Node", () => {
  const PLAN = { readOnly: [], hidden: ["/run/omega-probe-fixture.sock"], skipped: [] };
  const TOOLS = { mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", stat: "/usr/bin/stat", unshare: "/usr/bin/unshare" };
  const nodeBeforeProbe = (args: readonly string[]): string | undefined =>
    args[args.indexOf(String(mount.LINUX_MOUNT_SOCKET_PROBE_SOURCE)) - 1];

  it("passes process.execPath right before the probe source", () => {
    const wrapped = linuxMountCommand(undefined, PLAN, TOOLS, "/bin/true", [], {});
    expect(wrapped.args).toContain(String(mount.LINUX_MOUNT_SOCKET_PROBE_SOURCE));
    expect(nodeBeforeProbe(wrapped.args)).toBe(process.execPath);
  });

  it("ignores any node a caller puts in the tools: the probe is never another program", () => {
    const wrapped = linuxMountCommand(undefined, PLAN, { ...TOOLS, node: "/bin/false" }, "/bin/true", [], {});
    expect(nodeBeforeProbe(wrapped.args)).toBe(process.execPath);
    expect(wrapped.args).not.toContain("/bin/false");
  });
});
