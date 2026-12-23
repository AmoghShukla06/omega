import { spawnSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, type LocalSandboxPolicy } from "./index.js";
import * as mountModule from "./sandbox-linux-mount-confinement.js";

/**
 * A host socket re-created while a confined command runs must stay unreachable: a socket in a dedicated per-daemon directory
 * (`/run/dbus`, `/run/user/<uid>/gnupg`) is hidden by an empty read-only tmpfs over that directory instead of a `/dev/null` bind
 * over the socket (a bind is dropped when the host unlinks its mount point); the caller's supplementary groups are cleared through
 * the setuid id-map helpers, or a command is refused when a group of the caller can reach a group-writable host socket; the
 * remaining limit is stated. Evidence classes, kept apart:
 *  - deterministic: the allowlist matcher, plan, argv, script text, report and doc lines;
 *  - simulation: the real setup script under `sh` with STUB `mount` and `setpriv` (no kernel; a stub mounts nothing);
 *  - live: a real user, mount and PID namespace, skipped (and named as skipped) where unprivileged user namespaces are refused.
 * The module is reached through a namespace import, so this file runs against a base without the new exports (the RED check).
 */
const LINUX = process.platform === "linux";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const DOCS = path.join(REPO, "docs/public-docs");
type Loose = Record<string, unknown>;
const mount = mountModule as unknown as Loose;
type Mechanism = "tmpfs-parent" | "bind" | "refused";
type Plan = {
  readOnly: string[]; hidden: string[]; sockets?: string[]; skipped: { path: string; reason: string }[]; identities?: Record<string, string>;
  socketParents?: string[]; socketMechanisms?: Record<string, Mechanism>; groupIsolation?: string; groupRefusal?: string;
};
const plan = (input: Loose): Plan => (mount.planLinuxMountConfinement as (input: Loose) => Plan)(input);
type Wrapped = { command: string; args: string[] };
const linuxMountCommand = mount.linuxMountCommand as (network: unknown, plan: unknown, tools: unknown, command: string, args: string[], options: Loose) => Wrapped;
type Facts = { parentUid?: number; symlinked: boolean; ownerHomes: string[] };
const dedicated = (parent: string, uid: number, facts: Facts): boolean => {
  const matcher = mount.isLinuxMountDedicatedSocketParent as ((parent: string, uid: number, facts: Facts) => boolean) | undefined;
  expect(typeof matcher, "isLinuxMountDedicatedSocketParent is exported").toBe("function");
  return matcher!(parent, uid, facts);
};
const setSeam = (dirs: string[] | undefined): void => {
  const seam = mount.setLinuxMountDedicatedSocketParentsForTests as ((dirs: string[] | undefined) => void) | undefined;
  expect(typeof seam, "setLinuxMountDedicatedSocketParentsForTests is exported").toBe("function");
  seam!(dirs);
};
const setGroupProbe = (probe: { helpers: boolean; gids: number[]; uid: number } | undefined): void => {
  const seam = mount.setLinuxGroupIsolationProbeForTests as ((probe: unknown) => void) | undefined;
  expect(typeof seam, "setLinuxGroupIsolationProbeForTests is exported").toBe("function");
  seam!(probe);
};
const MY_UID = process.getuid?.() ?? 0;
const MY_GID = process.getgid?.() ?? 0;
const OTHER_UID = MY_UID + 7919;
const GROUP_REFUSAL_PATTERN = /groups can reach a host socket that a restart would expose/u;

const created: string[] = [];
const servers: NetServer[] = [];
const sandboxes: LocalSandbox[] = [];
const envNames: string[] = [];
// Other programs' and other test files' directories in /tmp are left out of the socket search.
(mount.setLinuxSocketCensusTmpPrefixForTests as ((prefix: string) => void) | undefined)?.("omega-sockgrp-");
afterEach(async () => {
  (mount.setLinuxMountProbeForTests as (probe: unknown) => void)(undefined);
  (mount.setLinuxProcNetUnixPathForTests as ((file: unknown) => void) | undefined)?.(undefined);
  (mount.setLinuxMountDedicatedSocketParentsForTests as ((dirs: unknown) => void) | undefined)?.(undefined);
  (mount.setLinuxGroupIsolationProbeForTests as ((probe: unknown) => void) | undefined)?.(undefined);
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
/** Like `scratch`, but not in /tmp: for a directory that nobody may enter for a while. */
async function apart(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(homedir(), prefix)));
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
  const bin = await scratch(`omega-sockgrp-${name}-`);
  const file = path.join(bin, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
  return file;
}
/** Runs the setup script as `unshare` would after making the namespaces, with stub mount/setpriv (both log) and a stand-in mountinfo. */
async function runScript(thePlan: Loose, mountinfoPaths: string[], tools: { stat?: string; beforeSetpriv?: string } = {}): Promise<{ status: number | null; stdout: string; stderr: string; calls: string[] }> {
  const dir = await scratch("omega-sockgrp-run-");
  const log = path.join(dir, "calls.log");
  await writeFile(log, "");
  const mountinfo = path.join(dir, "mountinfo");
  writeFileSync(mountinfo, [...mountinfoPaths, "/proc"].map((entry) => `36 25 0:30 / ${entry} ro,relatime - tmpfs tmpfs rw`).join("\n") + "\n");
  const stubMount = await stub("mount", `echo "mount $*" >> '${log}'\nexit 0`);
  const stubSetpriv = await stub("setpriv", `echo "setpriv $*" >> '${log}'\n${tools.beforeSetpriv ?? ":"}\nwhile [ $# -gt 0 ]; do case "$1" in --) shift; break;; -*) shift;; *) break;; esac; done\nexec "$@"`);
  const wrapped = linuxMountCommand(undefined, thePlan, { mount: stubMount, setpriv: stubSetpriv, shell: "/bin/sh", stat: tools.stat ?? "/usr/bin/stat" }, "/bin/echo", ["ran"], { unshare: "/bin/true", mountinfo });
  const script = wrapped.args.slice(wrapped.args.indexOf("--") + 1);
  const result = spawnSync(script[0]!, script.slice(1), { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls: (await readFile(log, "utf8")).trim().split("\n").filter(Boolean) };
}
const FAKE_TOOLS = { ok: true, mount: "/bin/false", setpriv: "/bin/false", shell: "/bin/sh", stat: "/usr/bin/stat", unshare: "/bin/false" };
type Report = { enforced: boolean; groupIsolation?: string; socketMechanisms?: { path: string; mechanism: Mechanism }[]; hiddenPaths: string[] };
function reportOf(sandbox: LocalSandbox): Report {
  return (sandbox.describeConfinement().shell as unknown as { mountNamespace: Report }).mountNamespace;
}

// ---------------------------------------------------------------------------------------------------------------------
// Ruling 1: the allowlist of dedicated per-daemon directories, and its matcher
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("dedicated-parent allowlist: exactly /run/dbus and /run/user/<uid>/gnupg, owner-checked (ruling 1)", () => {
  const ok = (parentUid: number): Facts => ({ parentUid, symlinked: false, ownerHomes: ["/home/alice"] });

  it("the in-code allowlist is exactly /run/dbus and /run/user/<uid>/gnupg", () => {
    expect(mount.LINUX_MOUNT_DEDICATED_SOCKET_PARENTS).toEqual(["/run/dbus", "/run/user/<uid>/gnupg"]);
  });

  it("matches /run/dbus and /run/user/<uid>/gnupg when the directory's owner is the socket's owner", () => {
    expect(dedicated("/run/dbus", 0, ok(0))).toBe(true);
    expect(dedicated("/run/user/1000/gnupg", 1000, ok(1000))).toBe(true);
  });

  it("never matches /, /run, /var/run, /tmp, /dev, /home or /run/user/<uid>, even when the owner matches", () => {
    for (const parent of ["/", "/run", "/var/run", "/tmp", "/dev", "/home", "/run/user/1000", "/run/user"]) {
      expect(dedicated(parent, 1000, ok(1000)), parent).toBe(false);
    }
  });

  it("never matches a directory outside the allowlist, even when the owner matches", () => {
    for (const parent of ["/run/docker", "/run/user/1000/gnupg/d.abc", "/run/dbus/sub", "/var/run/dbus", "/run/user/1000/bus", "/srv/gnupg", "/run/user/1001/gnupg"]) {
      expect(dedicated(parent, 1000, ok(1000)), parent).toBe(false);
    }
  });

  it("does not match the socket owner's home directory", () => {
    expect(dedicated("/run/user/1000/gnupg", 1000, { parentUid: 1000, symlinked: false, ownerHomes: ["/run/user/1000/gnupg"] })).toBe(false);
    expect(dedicated("/run/dbus", 0, { parentUid: 0, symlinked: false, ownerHomes: ["/run/dbus"] })).toBe(false);
  });

  it("does not match when the directory's owner is not the socket's owner, or cannot be read", () => {
    expect(dedicated("/run/dbus", 0, ok(102))).toBe(false);
    expect(dedicated("/run/user/1000/gnupg", 1000, ok(0))).toBe(false);
    expect(dedicated("/run/dbus", 0, { symlinked: false, ownerHomes: [] })).toBe(false);
  });

  it("does not match when the directory or an ancestor is a symlink", () => {
    expect(dedicated("/run/dbus", 0, { parentUid: 0, symlinked: true, ownerHomes: [] })).toBe(false);
    expect(dedicated("/run/user/1000/gnupg", 1000, { parentUid: 1000, symlinked: true, ownerHomes: [] })).toBe(false);
  });

  it("the planner refuses a symlinked parent or ancestor of a seam-dedicated fixture directory (real filesystem)", async () => {
    const base = await scratch("omega-sockgrp-link-");
    const real = path.join(base, "real");
    await mkdir(real);
    await symlink(real, path.join(base, "alias"));
    const facts = (mount.linuxMountSocketParentFacts as ((parent: string, uid: number) => Facts) | undefined);
    expect(typeof facts).toBe("function");
    expect(facts!(path.join(base, "alias"), MY_UID).symlinked).toBe(true);
    expect(facts!(real, MY_UID).symlinked).toBe(false);
    await mkdir(path.join(real, "inner"));
    expect(facts!(path.join(base, "alias", "inner"), MY_UID).symlinked).toBe(true);
  });

  it("the test seam adds a directory but never a never-list one, nor the owner's home", async () => {
    setSeam(["/tmp", "/run", homedir()]);
    expect(dedicated("/tmp", MY_UID, ok(MY_UID))).toBe(false);
    expect(dedicated("/run", 0, ok(0))).toBe(false);
    expect(dedicated(homedir(), MY_UID, { parentUid: MY_UID, symlinked: false, ownerHomes: [homedir()] })).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Rulings 1 and 3: the planner picks tmpfs-parent or bind per socket and reports it; the script mounts the tmpfs
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("planner: tmpfs over a dedicated parent, a /dev/null bind otherwise, reported per socket (rulings 1 and 3)", () => {
  it("plans a tmpfs over a seam-dedicated directory for its socket and a bind for a socket elsewhere, and reports each", async () => {
    const dedicatedDir = await scratch("omega-sockgrp-ded-");
    const otherDir = await scratch("omega-sockgrp-other-");
    const inDedicated = path.join(dedicatedDir, "S.gpg-agent"), elsewhere = path.join(otherDir, "app.sock");
    await listen(inDedicated);
    await listen(elsewhere);
    setSeam([dedicatedDir]);
    const result = plan({ root: await scratch("omega-sockgrp-root-"), hostSocketPaths: [inDedicated, elsewhere] });
    expect(result.socketParents).toEqual([dedicatedDir]);
    expect(result.socketMechanisms).toEqual({ [inDedicated]: "tmpfs-parent", [elsewhere]: "bind" });
    expect(result.sockets).toEqual(expect.arrayContaining([inDedicated, elsewhere]));
  });

  it("without the seam a fixture directory is not dedicated: its socket keeps the bind", async () => {
    const dir = await scratch("omega-sockgrp-plain-");
    const socketPath = path.join(dir, "S.gpg-agent");
    await listen(socketPath);
    const result = plan({ root: await scratch("omega-sockgrp-root-"), hostSocketPaths: [socketPath] });
    expect(result.socketMechanisms).toEqual({ [socketPath]: "bind" });
    expect(result.socketParents ?? []).toEqual([]);
  });

  it("the argv passes the dedicated parent in its own group, after the read-only paths and hidden stores", async () => {
    const dir = await scratch("omega-sockgrp-argv-");
    const socketPath = path.join(dir, "S.dirmngr");
    await listen(socketPath);
    const wrapped = linuxMountCommand(undefined, { readOnly: [], hidden: [socketPath], sockets: [socketPath], socketParents: [dir], socketMechanisms: { [socketPath]: "tmpfs-parent" }, skipped: [] },
      { mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", stat: "/usr/bin/stat" }, "/bin/true", [], { unshare: "/usr/bin/unshare" });
    const at = wrapped.args.indexOf(dir);
    expect(at).toBeGreaterThan(0);
    // npar nro nhide nsp nsock, then the parent's entry
    expect(wrapped.args.slice(at - 5, at)).toEqual(["1", "0", "0", "1", "1"]);
  });

  it("the setup script mounts an empty read-only tmpfs over the dedicated parent and binds no /dev/null over its socket (stub mount)", async () => {
    const dedicatedDir = await scratch("omega-sockgrp-ded-");
    const otherDir = await scratch("omega-sockgrp-other-");
    const inDedicated = path.join(dedicatedDir, "S.gpg-agent"), elsewhere = path.join(otherDir, "app.sock");
    staleSocket(inDedicated); // a stub mounts nothing: with no listener the probe still finds nothing there
    await listen(elsewhere);
    const thePlan = { readOnly: [], hidden: [inDedicated, elsewhere], sockets: [inDedicated, elsewhere], socketParents: [dedicatedDir], socketMechanisms: { [inDedicated]: "tmpfs-parent", [elsewhere]: "bind" }, skipped: [] };
    const result = await runScript(thePlan, [dedicatedDir]);
    expect(result.calls).toContain(`mount -t tmpfs -o ro,nosuid,nodev,noexec,mode=0555,size=4k tmpfs ${dedicatedDir}`);
    expect(result.calls.filter((call) => call.includes("/dev/null") && call.includes(inDedicated))).toEqual([]);
    expect(result.calls).toContain(`mount --bind -- /dev/null ${elsewhere}`);
  });

  const parentPlan = (parent: string): Loose => {
    const socketPath = path.join(parent, "S.gpg-agent");
    return { readOnly: [], hidden: [socketPath], sockets: [socketPath], socketParents: [parent], socketMechanisms: { [socketPath]: "tmpfs-parent" }, skipped: [] };
  };
  // What root sees of another user's /run/user/<uid> from its own user namespace. A test run by root could enter the folder.
  it.skipIf(MY_UID === 0).each([
    ["GNU", "stat: cannot statx '$p': Permission denied"],
    ["busybox", "stat: can't stat '$p': Permission denied"],
    ["Rust", "stat: cannot stat '$p': Permission denied (os error 13)"],
    ["another language", "stat: '$p': Keine Berechtigung"]
  ])("the setup script goes on without a dedicated parent it may not enter, whatever stat calls it: %s (stub mount and stat)", async (_name, words) => {
    const closed = path.join(await apart(".omega-sockgrp-closed-"), "closed");
    await mkdir(path.join(closed, "deep", "gnupg"), { recursive: true });
    await mkdir(path.join(closed, "gnupg"));
    const stat = await stub("stat", `for p in "$@"; do :; done\ncase "$p" in '${closed}'/*) echo "${words}" >&2; exit 1;; esac\nexec /usr/bin/stat "$@"`);
    await chmod(closed, 0o000);
    try {
      for (const parent of [path.join(closed, "gnupg"), path.join(closed, "deep", "gnupg")]) {
        const result = await runScript(parentPlan(parent), [parent], { stat });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe("ran\n");
        expect(result.calls.filter((call) => call.includes("tmpfs"))).toEqual([]);
      }
    } finally {
      await chmod(closed, 0o700);
    }
  });
  it("the setup script refuses a dedicated parent that is gone or no directory now, also when its name or stat says Permission denied (stub mount)", async () => {
    const base = await scratch("omega-sockgrp-gone-");
    await mkdir(path.join(base, "Permission denied"));
    await writeFile(path.join(base, "file"), "");
    const denies = await stub("stat", `for p in "$@"; do :; done\ncase "$p" in '${base}'/*) echo "stat: cannot statx '$p': Permission denied" >&2; exit 1;; esac\nexec /usr/bin/stat "$@"`);
    for (const name of ["gone", "gone/deep/gnupg", "file", "file/gnupg", "Permission denied/gnupg", "a: Permission denied", "a: Permission denied (os error 13)", "a\nstat: b: Permission denied"]) {
      for (const stat of [undefined, denies]) {
        const parent = path.join(base, name);
        const result = await runScript(parentPlan(parent), [], { stat });
        expect(result.status, name).toBe(125);
        expect(result.stderr).toContain(`socket directory is gone: ${parent}`);
        expect(result.stdout).toBe("");
      }
    }
  });
  it.skipIf(MY_UID === 0)("the connect check still refuses a socket in a dedicated parent the script may not enter but the command can (stub mount)", async () => {
    const closed = path.join(await apart(".omega-sockgrp-probe-"), "closed"), parent = path.join(closed, "gnupg");
    await mkdir(parent, { recursive: true });
    await listen(path.join(parent, "S.gpg-agent"));
    await chmod(closed, 0o000);
    try {
      expect((await runScript(parentPlan(parent), [parent])).status).toBe(0);
      // Stands in for a command that drops the group the folder shuts out.
      const result = await runScript(parentPlan(parent), [parent], { beforeSetpriv: `chmod 700 '${closed}'` });
      expect(result.status).toBe(125);
      expect(result.stderr).toContain(`host socket still reachable: ${path.join(parent, "S.gpg-agent")}`);
      expect(result.stdout).toBe("");
    } finally {
      await chmod(closed, 0o700);
    }
  });
  it("the setup script exits 125 when the dedicated parent is a symlink by the time it is mounted (stub mount)", async () => {
    const base = await scratch("omega-sockgrp-swap-");
    const real = path.join(base, "real");
    await mkdir(real);
    staleSocket(path.join(real, "S.gpg-agent"));
    await symlink(real, path.join(base, "alias"));
    const parent = path.join(base, "alias");
    const socketPath = path.join(parent, "S.gpg-agent");
    const result = await runScript({ readOnly: [], hidden: [socketPath], sockets: [socketPath], socketParents: [parent], socketMechanisms: { [socketPath]: "tmpfs-parent" }, skipped: [] }, [parent]);
    expect(result.status).toBe(125);
    expect(result.stdout).toBe("");
    expect(result.calls.some((call) => call.includes("tmpfs") && call.endsWith(parent))).toBe(false);
    expect(result.stderr).toMatch(/socket directory is, or is under, a symlink now/u);
  });

  it("the setup script mounts the dedicated parent's tmpfs after the read-only binds, so a protected path that is that directory or holds it cannot cover it (stub mount)", async () => {
    const base = await scratch("omega-sockgrp-order-");
    const dir = path.join(base, "gnupg");
    await mkdir(dir);
    const socketPath = path.join(dir, "S.gpg-agent");
    staleSocket(socketPath);
    const thePlan = { readOnly: [base, dir], hidden: [socketPath], sockets: [socketPath], socketParents: [dir], socketMechanisms: { [socketPath]: "tmpfs-parent" }, skipped: [] };
    const result = await runScript(thePlan, [base, dir]);
    expect(result.status, result.stderr).toBe(0);
    const tmpfsAt = result.calls.indexOf(`mount -t tmpfs -o ro,nosuid,nodev,noexec,mode=0555,size=4k tmpfs ${dir}`);
    const callIndex = (call: string): number => { expect(result.calls).toContain(call); return result.calls.indexOf(call); };
    expect(tmpfsAt).toBeGreaterThan(callIndex(`mount -o remount,bind,ro -- ${base}`));
    expect(tmpfsAt).toBeGreaterThan(callIndex(`mount -o remount,bind,ro -- ${dir}`));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Ruling 2: supplementary groups
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("supplementary groups: helpers clear them, otherwise a risky group refuses (ruling 2)", () => {
  async function groupWritableFixture(): Promise<{ socketPath: string; gid: number }> {
    const dir = await scratch("omega-sockgrp-gw-");
    const socketPath = path.join(dir, "docker.sock");
    await listen(socketPath);
    await chmod(socketPath, 0o660);
    return { socketPath, gid: statSync(socketPath).gid };
  }

  it("detects the helpers only with newuidmap, newgidmap, --map-auto and a /etc/subuid and /etc/subgid entry for the user (by name or uid)", () => {
    const present = mount.linuxGroupHelpersPresent as ((input: Loose) => boolean) | undefined;
    expect(typeof present).toBe("function");
    const all = { user: "agent", uid: 1000, newuidmap: true, newgidmap: true, mapAuto: true, subuid: "agent:100000:65536\n", subgid: "1000:100000:65536\n" };
    expect(present!(all)).toBe(true);
    expect(present!({ ...all, newuidmap: false })).toBe(false);
    expect(present!({ ...all, newgidmap: false })).toBe(false);
    expect(present!({ ...all, mapAuto: false })).toBe(false);
    expect(present!({ ...all, subuid: "other:100000:65536\n" })).toBe(false);
    expect(present!({ ...all, subgid: "" })).toBe(false);
    expect(present!({ ...all, subuid: undefined })).toBe(false);
    expect(present!({ ...all, subgid: "agent:100000:0\n" })).toBe(false);
  });

  it("the helpers trial counts only when the groups inside really are just the mapped primary (an exit 0 alone is not enough)", () => {
    const cleared = mount.linuxGroupTrialCleared as ((result: { status: number | null; stdout?: string | null }) => boolean) | undefined;
    expect(typeof cleared).toBe("function");
    // The trial runs `id -G` after `setpriv --clear-groups` under `--map-root-user`: the primary is 0 and nothing else may follow.
    expect(cleared!({ status: 0, stdout: "0\n" })).toBe(true);
    // A stub whose clear-groups exits 0 but leaves a supplementary group: the plan must fall back.
    expect(cleared!({ status: 0, stdout: "0 27\n" })).toBe(false);
    expect(cleared!({ status: 0, stdout: "0 65534\n" })).toBe(false);
    expect(cleared!({ status: 0, stdout: "1000\n" })).toBe(false);
    expect(cleared!({ status: 0, stdout: "" })).toBe(false);
    expect(cleared!({ status: 1, stdout: "0\n" })).toBe(false);
    expect(cleared!({ status: null, stdout: "0\n" })).toBe(false);
  });

  it("a fake helpers probe gives \"helpers\", and nothing is refused even with a risky group", async () => {
    const { socketPath, gid } = await groupWritableFixture();
    const result = plan({ root: await scratch("omega-sockgrp-root-"), hostSocketPaths: [socketPath], groupIsolation: { helpers: true, gids: [gid], uid: OTHER_UID } });
    expect(result.groupIsolation).toBe("helpers");
    expect(result.groupRefusal).toBeUndefined();
    expect(result.socketMechanisms?.[socketPath]).toBe("bind");
  });

  it("with \"helpers\" the wrapper maps ids through the helpers (--map-auto --map-root-user) and the command and probe run under setpriv --clear-groups (stub setpriv)", async () => {
    const dir = await scratch("omega-sockgrp-helpers-");
    const socketPath = path.join(dir, "app.sock");
    staleSocket(socketPath);
    // A stub mounts nothing: a tmpfs-parent socket with no listener gets through the setup to the probe and the command.
    const thePlan = { readOnly: [], hidden: [socketPath], sockets: [socketPath], socketParents: [dir], socketMechanisms: { [socketPath]: "tmpfs-parent" }, groupIsolation: "helpers", skipped: [] };
    const wrapped = linuxMountCommand(undefined, thePlan, { mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", stat: "/usr/bin/stat" }, "/bin/true", [], { unshare: "/usr/bin/unshare" });
    const flags = wrapped.args.slice(0, wrapped.args.indexOf("--"));
    expect(flags).toEqual(expect.arrayContaining(["--user", "--map-auto", "--map-root-user", "--mount"]));
    expect(flags.filter((flag) => flag === "--map-auto")).toHaveLength(1);
    const network = linuxMountCommand({ executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] }, thePlan, { mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", stat: "/usr/bin/stat" }, "/bin/true", [], {});
    expect(network.args.slice(0, network.args.indexOf("--"))).toEqual(expect.arrayContaining(["--map-auto", "--map-root-user", "--net"]));
    const result = await runScript(thePlan, [dir]);
    const execs = result.calls.filter((call) => call.startsWith("setpriv ") && !call.includes("net_admin"));
    expect(execs.length).toBeGreaterThanOrEqual(2); // the socket probe and the command
    for (const call of execs) expect(call).toMatch(/^setpriv --clear-groups --no-new-privs --inh-caps=-all --bounding-set=-all -- /u);
    expect(result.stdout).toBe("ran\n");
  });

  it("without helpers the wrapper keeps --map-root-user alone and the exec carries no --clear-groups (it would fail with setgroups denied)", async () => {
    const thePlan = { readOnly: [], hidden: [], sockets: [], groupIsolation: "no-risky-groups", skipped: [] };
    const wrapped = linuxMountCommand(undefined, { ...thePlan, readOnly: ["/w/.git"] }, { mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", stat: "/usr/bin/stat" }, "/bin/true", [], { unshare: "/usr/bin/unshare" });
    expect(wrapped.args.slice(0, wrapped.args.indexOf("--"))).not.toContain("--map-auto");
    const dir = await scratch("omega-sockgrp-plainexec-");
    await mkdir(path.join(dir, "gitdir"));
    const result = await runScript({ ...thePlan, readOnly: [path.join(dir, "gitdir")] }, [path.join(dir, "gitdir")]);
    // The script has a --clear-groups branch, and it is not taken without the helpers.
    expect(String(mount.LINUX_MOUNT_SETUP_SCRIPT)).toContain("--clear-groups");
    expect(result.calls.filter((call) => call.startsWith("setpriv ") && call.includes("--clear-groups"))).toEqual([]);
    expect(result.stdout).toBe("ran\n");
  });

  it("\"required\", no helpers and a group-writable census socket whose gid is in the faked groups gives \"refused-groups\", a value-free refusal and mechanism \"refused\"", async () => {
    const { socketPath, gid } = await groupWritableFixture();
    const census = path.dirname(socketPath);
    const result = plan({ root: await scratch("omega-sockgrp-root-"), confineShell: "required", socketCensusRoots: [census], groupIsolation: { helpers: false, gids: [4242, gid], uid: OTHER_UID } });
    expect(result.groupIsolation).toBe("refused-groups");
    expect(result.groupRefusal).toMatch(GROUP_REFUSAL_PATTERN);
    expect(result.groupRefusal).toBe(mount.LINUX_MOUNT_GROUP_REFUSAL);
    for (const value of [String(gid), "4242", socketPath, census, "docker.sock"]) expect(result.groupRefusal).not.toContain(value);
    expect(result.socketMechanisms?.[socketPath]).toBe("refused");
  });

  it("no helpers and no such socket gives \"no-risky-groups\" (gid not held, no group write, or the caller's own socket)", async () => {
    const { socketPath, gid } = await groupWritableFixture();
    const root = await scratch("omega-sockgrp-root-");
    expect(plan({ root, hostSocketPaths: [socketPath], groupIsolation: { helpers: false, gids: [gid + 1], uid: OTHER_UID } }).groupIsolation).toBe("no-risky-groups");
    // The caller's own socket: the kernel checks the owner bits, never the group bits, for the owner (the stated limit covers it).
    expect(plan({ root, hostSocketPaths: [socketPath], groupIsolation: { helpers: false, gids: [gid], uid: MY_UID } }).groupIsolation).toBe("no-risky-groups");
    await chmod(socketPath, 0o600);
    expect(plan({ root, hostSocketPaths: [socketPath], groupIsolation: { helpers: false, gids: [gid], uid: OTHER_UID } }).groupIsolation).toBe("no-risky-groups");
  });

  it("LocalSandbox under \"required\" refuses a command before spawn with a value-free reason, and its report says \"refused-groups\"", async () => {
    const { socketPath, gid } = await groupWritableFixture();
    (mount.setLinuxMountProbeForTests as (probe: unknown) => void)(FAKE_TOOLS);
    setGroupProbe({ helpers: false, gids: [gid], uid: OTHER_UID });
    const table = path.join(await scratch("omega-sockgrp-unix-"), "unix");
    await writeFile(table, "Num       RefCount Protocol Flags    Type St Inode Path\n");
    (mount.setLinuxProcNetUnixPathForTests as (file: unknown) => void)(table);
    const root = await scratch("omega-sockgrp-root-");
    await mkdir(path.join(root, ".git"));
    const sentinel = path.join(await scratch("omega-sockgrp-sentinel-"), "ran");
    const sandbox = new LocalSandbox({ mode: "local", root, network: "full", confineShell: "required", tempDirectory: "shared", antiLeak: { forbiddenPaths: [".git"] } });
    sandboxes.push(sandbox);
    const report = reportOf(sandbox);
    expect(report.groupIsolation).toBe("refused-groups");
    expect(report.socketMechanisms).toEqual(expect.arrayContaining([{ path: socketPath, mechanism: "refused" }]));
    const outcome = await sandbox.run({ command: "/usr/bin/touch", args: [sentinel] }).then((result) => ({ result }), (error: unknown) => ({ error }));
    expect("error" in outcome).toBe(true);
    const said = String(((outcome as { error: Error }).error).message);
    // On Linux "required" has no shell mechanism and refuses before the namespace; where the namespace is reached, the group refusal stops it.
    expect(said).toMatch(new RegExp(`${GROUP_REFUSAL_PATTERN.source}|No supported OS confinement mechanism|shell confinement`, "u"));
    for (const value of [String(gid), socketPath]) expect(said).not.toContain(value);
    await expect(readFile(sentinel)).rejects.toThrow();
  });

  it("LocalSandbox reports \"helpers\" with a fake helpers probe and \"no-risky-groups\" without a risky socket, value-free", async () => {
    (mount.setLinuxMountProbeForTests as (probe: unknown) => void)(FAKE_TOOLS);
    setGroupProbe({ helpers: true, gids: [MY_GID], uid: MY_UID });
    const sandbox = new LocalSandbox({ mode: "local", root: await scratch("omega-sockgrp-root-"), confineShell: "auto" });
    sandboxes.push(sandbox);
    expect(reportOf(sandbox).groupIsolation).toBe("helpers");
    setGroupProbe({ helpers: false, gids: [987654], uid: MY_UID });
    expect(reportOf(sandbox).groupIsolation).toBe("no-risky-groups");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Ruling 4: the seam is reachable from a test import only
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("the dedicated-parent test seam is unreachable from env, CLI and config (ruling 4)", () => {
  async function fixture(): Promise<{ dir: string; socketPath: string }> {
    const dir = await scratch("omega-sockgrp-seam-");
    const socketPath = path.join(dir, "S.gpg-agent");
    await listen(socketPath);
    return { dir, socketPath };
  }

  it("an environment variable named like the seam changes nothing: the fixture socket keeps the bind", async () => {
    const { dir, socketPath } = await fixture();
    for (const name of ["setLinuxMountDedicatedSocketParentsForTests", "LINUX_MOUNT_DEDICATED_SOCKET_PARENTS", "OMEGA_LINUX_MOUNT_DEDICATED_SOCKET_PARENTS", "OMEGA_SANDBOX_DEDICATED_SOCKET_PARENTS"]) {
      process.env[name] = dir;
      envNames.push(name);
    }
    const result = plan({ root: await scratch("omega-sockgrp-root-"), hostSocketPaths: [socketPath] });
    expect(result.socketMechanisms).toEqual({ [socketPath]: "bind" });
    setSeam([dir]);
    expect(plan({ root: await scratch("omega-sockgrp-root-"), hostSocketPaths: [socketPath] }).socketMechanisms).toEqual({ [socketPath]: "tmpfs-parent" });
  });

  it("a sandbox policy key named like the seam changes nothing (config)", async () => {
    const { dir, socketPath } = await fixture();
    (mount.setLinuxMountProbeForTests as (probe: unknown) => void)(FAKE_TOOLS);
    setGroupProbe({ helpers: true, gids: [MY_GID], uid: MY_UID });
    const policy = { mode: "local", root: await scratch("omega-sockgrp-root-"), confineShell: "auto", tempDirectory: "shared", dedicatedSocketParents: [dir], setLinuxMountDedicatedSocketParentsForTests: [dir], linuxMountDedicatedSocketParents: [dir] } as unknown as LocalSandboxPolicy;
    const sandbox = new LocalSandbox(policy);
    sandboxes.push(sandbox);
    expect(reportOf(sandbox).socketMechanisms).toEqual(expect.arrayContaining([{ path: socketPath, mechanism: "bind" }]));
  });

  it("no CLI source and no production module other than the mount module names the seam (CLI)", async () => {
    expect(typeof mount.setLinuxMountDedicatedSocketParentsForTests).toBe("function");
    const offenders: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "dist") await walk(full); continue; }
        if (!/\.(ts|mts|js|mjs)$/u.test(entry.name) || /\.test\./u.test(entry.name)) continue;
        if (full.endsWith(path.join("core", "src", "sandbox-linux-mount-confinement.ts"))) continue;
        if (/DedicatedSocketParentsForTests|dedicatedSocketParentsForTests/u.test(await readFile(full, "utf8"))) offenders.push(path.relative(REPO, full));
      }
    };
    await walk(path.join(REPO, "packages", "cli", "src"));
    await walk(path.join(REPO, "packages", "core", "src"));
    expect(offenders).toEqual([]);
    const source = await readFile(path.join(HERE, "sandbox-linux-mount-confinement.ts"), "utf8");
    // The seam's list is only ever set by the exported hook: no environment read in the module touches it.
    expect(source).not.toMatch(/process\.env\[?[^\n]*DEDICATED/u);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Ruling 5: the docs state the remaining limit and the host prerequisite
// ---------------------------------------------------------------------------------------------------------------------
const DEDICATED_LINE = "A socket in `/run/dbus` or `/run/user/<uid>/gnupg` (a directory owned by the socket's owner, with no symlink on the way) is hidden by an empty read-only tmpfs over that directory instead of a bind over the socket, so a socket the host re-creates there while a command runs stays hidden.";
const LIMIT_LINE = "What stays open: a socket owned by the confined user's own uid, in a directory that is not one of those, that the host re-creates while a command runs can be reached by that command.";
const GROUPS_LINE = "Supplementary groups: where `newuidmap` and `newgidmap` are installed and `/etc/subuid` and `/etc/subgid` have an entry for the user, the command runs with its supplementary groups cleared (`setpriv --clear-groups`).";
describe.runIf(LINUX)("docs: the stated limit and the host prerequisite (ruling 5)", () => {
  for (const page of ["components/sandbox-options.md", "help/known-issues.md"]) {
    it(`${page} carries the dedicated-parent, stated-limit and supplementary-groups lines`, () => {
      const text = readFileSync(path.join(DOCS, page), "utf8");
      for (const line of [DEDICATED_LINE, LIMIT_LINE, GROUPS_LINE]) expect(text, line.slice(0, 40)).toContain(line);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Live: a real kernel. Needs unprivileged user namespaces (Ubuntu 24.04: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0).
// ---------------------------------------------------------------------------------------------------------------------
const liveMount = LINUX && mountModule.probeLinuxMountConfinement().ok === true;
const runtimeAbstract = liveMount && (mount.hostLinuxAbstractRuntimeSocketRefusal as () => string | undefined)() !== undefined;
const realGroupProbe = liveMount ? (mount.probeLinuxGroupIsolation as (() => { helpers: boolean; gids: number[]; uid: number }) | undefined)?.() : undefined;
const liveHelpers = realGroupProbe?.helpers === true;
/** A host socket a supplementary (or primary) group of the caller can write, not owned by the caller: the L4 situation. */
function riskyHostSocket(): string | undefined {
  if (realGroupProbe === undefined) return undefined;
  const found = spawnSync("/usr/bin/find", ["/run", "/var/run", "/tmp", "-type", "s"], { encoding: "utf8", timeout: 20_000 }).stdout.split("\n").filter(Boolean);
  return found.find((socketPath) => {
    try {
      const info = statSync(socketPath);
      return (info.mode & 0o020) !== 0 && info.uid !== realGroupProbe.uid && realGroupProbe.gids.includes(info.gid);
    } catch { return false; }
  });
}
const liveRisky = liveMount && !liveHelpers ? riskyHostSocket() : undefined;
const LIVE_NAMES = {
  l1: "live L1: a socket in a seam-dedicated directory, closed, unlinked and re-listened by the host during the command, stays BLOCKED inside",
  l2: "live L2: a socket in a non-dedicated directory owned by the caller is planned as a bind (the stated limit: report and docs, not reachability)",
  l3: "live L3: with groupIsolation \"helpers\", id -G inside prints only the primary gid",
  l4: "live L4: a caller whose group owns a group-writable host socket, with no helpers, runs under \"auto\" with groupIsolation \"exposed-groups\""
} as const;
if (!liveMount) for (const name of Object.values(LIVE_NAMES)) process.stdout.write(`SKIPPED (no unprivileged user namespace on this host): ${name}\n`);
else {
  if (!liveHelpers) process.stdout.write(`SKIPPED (newuidmap/newgidmap with /etc/subuid and /etc/subgid entries are not usable on this host): ${LIVE_NAMES.l3}\n`);
  if (liveRisky === undefined) process.stdout.write(`SKIPPED (no group-writable host socket in the caller's groups${liveHelpers ? ", or the helpers are present" : ""}): ${LIVE_NAMES.l4}\n`);
}

async function liveSandbox(policy: Partial<LocalSandboxPolicy> = {}): Promise<{ sandbox: LocalSandbox; root: string }> {
  const root = await scratch("omega-sockgrp-live-");
  await mkdir(path.join(root, ".git"));
  await writeFile(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto", tempDirectory: "shared", antiLeak: { forbiddenPaths: [".git"] }, network: runtimeAbstract ? "none" : "full", ...policy });
  sandboxes.push(sandbox);
  return { sandbox, root };
}
/**
 * Inside: connect, write `<root>/first`, wait for `<root>/again` (the host re-creates the socket in between), connect again, and
 * print both outcomes. Outside: the host closes, unlinks and re-listens on the same path once `first` appears.
 */
const RECONNECT = [
  "const net = require('net'); const fs = require('fs'); const [target, root] = process.argv.slice(1);",
  "const once = () => new Promise((resolve) => { const s = net.connect(target); s.on('connect', () => { s.destroy(); resolve('CONNECTED'); }); s.on('error', (e) => resolve('BLOCKED ' + e.code)); });",
  "(async () => { const a = await once(); fs.writeFileSync(root + '/first', a);",
  "  for (let i = 0; i < 200 && !fs.existsSync(root + '/again'); i += 1) await new Promise((r) => setTimeout(r, 50));",
  "  const b = await once(); process.stdout.write(a + '|' + b); })();"
].join("\n");
async function recreateDuring(sandbox: LocalSandbox, root: string, socketPath: string, server: NetServer): Promise<string> {
  const running = sandbox.run({ command: process.execPath, args: ["-e", RECONNECT, socketPath, root], timeoutMs: 20_000 });
  for (let i = 0; i < 300; i += 1) {
    try { await readFile(path.join(root, "first")); break; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await unlink(socketPath).catch(() => undefined);
  await listen(socketPath);
  expect(spawnSync(process.execPath, ["-e", `require('net').connect(${JSON.stringify(socketPath)}).on('connect', () => { process.stdout.write('CONNECTED'); process.exit(0); }).on('error', () => process.exit(0))`], { encoding: "utf8" }).stdout).toBe("CONNECTED");
  await writeFile(path.join(root, "again"), "");
  const result = await running;
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout;
}

describe.skipIf(!liveMount)("live: re-created host sockets and supplementary groups on a real kernel", () => {
  it(LIVE_NAMES.l1, async () => {
    const dir = await scratch("omega-sockgrp-l1-");
    const socketPath = path.join(dir, "S.gpg-agent");
    const server = await listen(socketPath);
    setSeam([dir]);
    const { sandbox, root } = await liveSandbox();
    expect(reportOf(sandbox).socketMechanisms).toEqual(expect.arrayContaining([{ path: socketPath, mechanism: "tmpfs-parent" }]));
    const outcome = await recreateDuring(sandbox, root, socketPath, server);
    const [first, second] = outcome.split("|");
    expect(first).toMatch(/^BLOCKED /u);
    expect(second).toMatch(/^BLOCKED /u);
  }, 60_000);

  it(LIVE_NAMES.l2, async () => {
    const dir = await scratch("omega-sockgrp-l2-");
    const socketPath = path.join(dir, "app.sock");
    const server = await listen(socketPath);
    const { sandbox, root } = await liveSandbox();
    expect(reportOf(sandbox).socketMechanisms).toEqual(expect.arrayContaining([{ path: socketPath, mechanism: "bind" }]));
    const outcome = await recreateDuring(sandbox, root, socketPath, server);
    expect(outcome.split("|")[0]).toMatch(/^BLOCKED /u);
    // The second connect is the stated limit (a bind is dropped when the host unlinks its mount point): recorded, not asserted.
    process.stdout.write(`L2 (stated limit) after the host re-created the socket: ${outcome.split("|")[1] ?? "(no output)"}\n`);
    for (const page of ["components/sandbox-options.md", "help/known-issues.md"]) expect(readFileSync(path.join(DOCS, page), "utf8")).toContain(LIMIT_LINE);
  }, 60_000);

  it.skipIf(!liveHelpers)(LIVE_NAMES.l3, async () => {
    const { sandbox } = await liveSandbox();
    expect(reportOf(sandbox).groupIsolation).toBe("helpers");
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", 'echo "$(id -G)|$(id -g)"'] });
    expect(result.exitCode, result.stderr).toBe(0);
    const [all, primary] = result.stdout.trim().split("|");
    expect(all!.trim().split(/\s+/u)).toEqual([primary]);
  });

  it.skipIf(liveRisky === undefined)(LIVE_NAMES.l4, async () => {
    const { sandbox } = await liveSandbox();
    expect(reportOf(sandbox).groupIsolation).toBe("exposed-groups");
    const result = await sandbox.run({ command: "/bin/true" });
    expect(result.exitCode, result.stderr).toBe(0);
  });
});
