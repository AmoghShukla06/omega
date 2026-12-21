import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, SandboxEgressProxy, parseSandboxEgressAllowlist, type LocalSandboxPolicy } from "./index.js";
import * as mountModule from "./sandbox-linux-mount-confinement.js";
import * as confinement from "./sandbox-network-confinement.js";
import * as proxyModule from "./sandbox-egress-proxy.js";

/**
 * Linux confinement line `fisbx-linux4`, on the pre-flip head 333ec548: fi-security's P2 (the sockets under
 * `$XDG_RUNTIME_DIR` and `$SSH_AUTH_SOCK` stay reachable), the doc corrections, and the P3s (a fixed minimal wrapper
 * environment, a cap on concurrent CONNECT ids, the documented rename race, `"required"`). Evidence classes, kept apart:
 *  - deterministic: plan, argv, environment, frame and document text;
 *  - simulation: the real SETUP script and the real bridge under `sh`/`node` with STUB `mount`, `setpriv`, `unshare`
 *    programs (they model what they are told; no kernel is involved).
 * Live namespace blocks are not added here: this host's kernel refuses unprivileged user namespaces, and the live blocks of the
 * earlier rounds stay SKIPPED by name. The modules are reached through namespace imports, so the file compiles and fails by name
 * against a base without the new exports (the RED check).
 */
const LINUX = process.platform === "linux";
const HERE = path.dirname(fileURLToPath(import.meta.url));
type Loose = Record<string, unknown>;
const mount = mountModule as unknown as Loose;
const net = confinement as unknown as Loose;
const proxyExports = proxyModule as unknown as Loose;

const created: string[] = [];
const servers: NetServer[] = [];
const sandboxes: LocalSandbox[] = [];
afterEach(async () => {
  (mount.setLinuxMountProbeForTests as (probe: unknown) => void)(undefined);
  (net.setSandboxEgressNamespaceProbeForTests as ((probe: unknown) => void) | undefined)?.(undefined);
  for (const sandbox of sandboxes.splice(0)) await sandbox.dispose?.();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => resolve()); server.unref(); });
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function scratch(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  created.push(directory);
  return directory;
}
async function listenOn(socketPath: string): Promise<void> {
  await mkdir(path.dirname(socketPath), { recursive: true });
  const server = createNetServer();
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
}
async function stubProgram(name: string, body: string): Promise<string> {
  const bin = await scratch(`omega-r4-${name}-`);
  const fake = path.join(bin, name);
  await writeFile(fake, `#!/bin/sh\n${body}\n`);
  await chmod(fake, 0o755);
  return fake;
}
/** Parses its options like util-linux's `setpriv`, optionally records the names of the variables it started with, runs the program. */
async function strictSetpriv(envLog?: string): Promise<string> {
  const record = envLog === undefined ? "" : `env -0 | sed -z 's/=.*//' | tr '\\0' ' ' >> '${envLog}'\necho >> '${envLog}'\n`;
  return stubProgram("setpriv", `${record}while [ $# -gt 0 ]; do\n  case "$1" in\n    --) shift; break;;\n    -*) shift;;\n    *) break;;\n  esac\ndone\nexec "$@"`);
}
/**
 * A stand-in `stat` for a stub `mount` that binds nothing: the socket check (`%F %t:%T`) answers what a real `/dev/null` bind would
 * show, every other call is the real `stat`. With the probe swapped for `/bin/true` (`simulateSocketProbe`), the socket branch is simulated, not run.
 */
/**
 * The setup script always runs this process's own Node as the socket probe; a test that stubs `mount` (so nothing is really hidden)
 * swaps that one argument for `/bin/true` in its own copy of the argv, so the socket branch is simulated, not run.
 */
function simulateSocketProbe(args: readonly string[]): string[] {
  const at = args.indexOf(String(mount.LINUX_MOUNT_SOCKET_PROBE_SOURCE));
  return at > 0 ? args.map((arg, index) => (index === at - 1 ? "/bin/true" : arg)) : [...args];
}
async function boundNullStat(): Promise<string> {
  return stubProgram("stat", 'for a in "$@"; do [ "$a" = "%F %t:%T" ] && exec /usr/bin/stat -L -c "%F %t:%T" -- /dev/null; done\nexec /usr/bin/stat "$@"');
}
async function stubUnshare(): Promise<string> {
  return stubProgram("unshare", 'while [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"');
}
type LinuxWrapped = { command: string; args: string[]; env?: NodeJS.ProcessEnv };
const linuxMountCommand = mount.linuxMountCommand as (network: unknown, plan: unknown, tools: unknown, command: string, args: string[], options: Loose) => LinuxWrapped;
const planLinuxMountConfinement = mount.planLinuxMountConfinement as (input: Loose) => { readOnly: string[]; hidden: string[]; skipped: { path: string; reason: string }[] };

// ---------------------------------------------------------------------------------------------------------------------
// P2: the sockets under $XDG_RUNTIME_DIR and the one $SSH_AUTH_SOCK names are hidden by the same mechanism
// ---------------------------------------------------------------------------------------------------------------------
const RUNTIME_SOCKETS = [
  { name: "systemd/private", relative: "systemd/private" },
  { name: "the session bus", relative: "bus" },
  { name: "rootless docker", relative: "docker.sock" },
  { name: "podman", relative: "podman/podman.sock" },
  { name: "the gpg agent", relative: "gnupg/S.gpg-agent" },
  { name: "the gpg agent's ssh socket", relative: "gnupg/S.gpg-agent.ssh" },
  { name: "dirmngr", relative: "gnupg/S.dirmngr" }
] as const;

async function runtimeFixture(): Promise<{ runtime: string; root: string; sockets: Record<string, string> }> {
  const runtime = await scratch("omega-r4-xdg-");
  const root = await scratch("omega-r4-root-");
  const sockets: Record<string, string> = {};
  for (const entry of RUNTIME_SOCKETS) {
    sockets[entry.relative] = path.join(runtime, entry.relative);
    await listenOn(sockets[entry.relative]!);
  }
  return { runtime, root, sockets };
}
function planWith(root: string, environments: NodeJS.ProcessEnv[], uid = 4242): ReturnType<typeof planLinuxMountConfinement> {
  return planLinuxMountConfinement({ root, runtimeSockets: { environments, uid } });
}

describe("P2: the sockets under $XDG_RUNTIME_DIR are planned for hiding, at their real paths", () => {
  for (const entry of RUNTIME_SOCKETS) {
    it(`hides ${entry.name} ($XDG_RUNTIME_DIR/${entry.relative})`, async () => {
      const { runtime, root, sockets } = await runtimeFixture();
      const plan = planWith(root, [{ XDG_RUNTIME_DIR: runtime }]);
      expect(plan.hidden).toContain(sockets[entry.relative]);
    });
  }

  it("every one of them is covered by /dev/null in the SETUP script, with no read-only remount (stub mount, stat and probe), each by name", async () => {
    const { runtime, root, sockets } = await runtimeFixture();
    const plan = planWith(root, [{ XDG_RUNTIME_DIR: runtime }]);
    const dir = await scratch("omega-r4-setup-");
    const log = path.join(dir, "calls.log");
    const mountinfo = path.join(dir, "mountinfo");
    await writeFile(mountinfo, plan.hidden.map((hidden) => `36 25 0:6 / ${hidden} ro,relatime - devtmpfs devtmpfs rw`).join("\n") + "\n");
    const mountStub = await stubProgram("mount", `echo "mount $*" >> '${log}'`);
    const wrapped = linuxMountCommand(undefined, { readOnly: [], hidden: plan.hidden, skipped: [], identities: (plan as Loose).identities }, { mount: mountStub, setpriv: await strictSetpriv(), shell: "/bin/sh", stat: await boundNullStat() }, "/bin/echo", ["ran"], { unshare: "/bin/true", mountinfo });
    const script = simulateSocketProbe(wrapped.args.slice(wrapped.args.indexOf("--") + 1));
    const result = spawnSync(script[0]!, script.slice(1), { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect(result.status).toBe(0);
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    for (const entry of RUNTIME_SOCKETS) {
      expect(calls, entry.name).toContain(`mount --bind -- /dev/null ${sockets[entry.relative]}`);
      expect(calls, entry.name).not.toContain(`mount -o remount,bind,ro -- ${sockets[entry.relative]} ${sockets[entry.relative]}`);
    }
  });

  it("hides the socket $SSH_AUTH_SOCK names even when it is outside the runtime directory, through realpath", async () => {
    const outside = await scratch("omega-r4-agent-");
    const real = path.join(outside, "agent.123");
    await listenOn(real);
    const link = path.join(outside, "agent-link");
    await symlink(real, link);
    const root = await scratch("omega-r4-root-");
    const plan = planWith(root, [{ SSH_AUTH_SOCK: link }]);
    expect(plan.hidden).toContain(real);
    expect(plan.hidden).not.toContain(link);
  });

  it("hides the $SSH_AUTH_SOCK socket under the runtime directory too (once)", async () => {
    const { runtime, root } = await runtimeFixture();
    const agent = path.join(runtime, "keyring", "ssh");
    await listenOn(agent);
    const plan = planWith(root, [{ XDG_RUNTIME_DIR: runtime, SSH_AUTH_SOCK: agent }]);
    expect(plan.hidden.filter((entry) => entry === agent)).toHaveLength(1);
  });

  it("covers the SETUP script for $SSH_AUTH_SOCK as well (stub mount)", async () => {
    const outside = await scratch("omega-r4-agent-");
    const agent = path.join(outside, "agent.9");
    await listenOn(agent);
    const plan = planWith(await scratch("omega-r4-root-"), [{ SSH_AUTH_SOCK: agent }]);
    const dir = await scratch("omega-r4-setup-");
    const log = path.join(dir, "calls.log");
    const mountinfo = path.join(dir, "mountinfo");
    await writeFile(mountinfo, `36 25 0:6 / ${agent} ro,relatime - devtmpfs devtmpfs rw\n`);
    const mountStub = await stubProgram("mount", `echo "mount $*" >> '${log}'`);
    const wrapped = linuxMountCommand(undefined, { readOnly: [], hidden: plan.hidden, skipped: [], identities: (plan as Loose).identities }, { mount: mountStub, setpriv: await strictSetpriv(), shell: "/bin/sh", stat: await boundNullStat() }, "/bin/echo", ["ran"], { unshare: "/bin/true", mountinfo });
    const script = simulateSocketProbe(wrapped.args.slice(wrapped.args.indexOf("--") + 1));
    spawnSync(script[0]!, script.slice(1), { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect((await readFile(log, "utf8")).trim().split("\n")).toContain(`mount --bind -- /dev/null ${agent}`);
  });

  it("reads the variables from every environment given (the host's and the command's)", async () => {
    const { runtime, root, sockets } = await runtimeFixture();
    const agent = path.join(await scratch("omega-r4-agent-"), "a.sock");
    await listenOn(agent);
    const plan = planWith(root, [{ XDG_RUNTIME_DIR: runtime }, { SSH_AUTH_SOCK: agent }]);
    expect(plan.hidden).toEqual(expect.arrayContaining([sockets["systemd/private"]!, agent]));
  });

  it("hides only gnupg/S.* sockets: not a regular file named S.*, not the other files in the directory", async () => {
    const { runtime, root, sockets } = await runtimeFixture();
    await writeFile(path.join(runtime, "gnupg", "S.notasocket"), "x");
    await writeFile(path.join(runtime, "gnupg", "pubring.kbx"), "x");
    const plan = planWith(root, [{ XDG_RUNTIME_DIR: runtime }]);
    expect(plan.hidden).toEqual(expect.arrayContaining([sockets["gnupg/S.gpg-agent"]!, sockets["gnupg/S.dirmngr"]!]));
    expect(plan.hidden.some((entry) => entry.endsWith("S.notasocket") || entry.endsWith("pubring.kbx"))).toBe(false);
  });

  it("reports each named path that is absent as skipped, and plans nothing for it", async () => {
    const runtime = await scratch("omega-r4-xdg-empty-");
    const plan = planWith(await scratch("omega-r4-root-"), [{ XDG_RUNTIME_DIR: runtime, SSH_AUTH_SOCK: path.join(runtime, "no-agent") }]);
    expect(plan.hidden).toEqual([]);
    const skipped = plan.skipped.map((entry) => entry.path);
    for (const relative of ["systemd/private", "bus", "docker.sock", "podman/podman.sock"]) expect(skipped, relative).toContain(path.join(runtime, relative));
    expect(skipped.some((entry) => entry.startsWith(path.join(runtime, "gnupg")))).toBe(true);
    expect(skipped).toContain(path.join(runtime, "no-agent"));
    for (const entry of plan.skipped) expect(entry.reason).toMatch(/does not exist|not a socket/u);
  });

  it("skips a $SSH_AUTH_SOCK that is relative or not a socket, with the reason", async () => {
    const dir = await scratch("omega-r4-notsock-");
    await writeFile(path.join(dir, "plain"), "x");
    const root = await scratch("omega-r4-root-");
    const plain = planWith(root, [{ SSH_AUTH_SOCK: path.join(dir, "plain") }]);
    expect(plain.hidden).toEqual([]);
    expect(plain.skipped.find((entry) => entry.path === path.join(dir, "plain"))?.reason).toMatch(/not a socket/u);
    const relative = planWith(root, [{ SSH_AUTH_SOCK: "relative/agent" }]);
    expect(relative.hidden).toEqual([]);
    expect(relative.skipped.find((entry) => entry.path === "relative/agent")?.reason).toMatch(/absolute/u);
  });

  it("falls back to /run/user/<uid> only when no environment names XDG_RUNTIME_DIR", async () => {
    const root = await scratch("omega-r4-root-");
    const fallback = planWith(root, [{}], 4242);
    expect(fallback.skipped.map((entry) => entry.path)).toContain("/run/user/4242/systemd/private");
    const named = planWith(root, [{ XDG_RUNTIME_DIR: await scratch("omega-r4-xdg-") }], 4242);
    expect(named.skipped.map((entry) => entry.path).some((entry) => entry.startsWith("/run/user/4242"))).toBe(false);
  });

  it("plans nothing from the runtime directory when the plan is not given the option (existing callers are unchanged)", async () => {
    const { runtime, root } = await runtimeFixture();
    const previous = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = runtime;
    try {
      expect(planLinuxMountConfinement({ root }).hidden).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = previous;
    }
  });
});

describe.runIf(LINUX)("P2: a sandbox resolves the sockets at spawn, from the environment of the command", () => {
  it("the wrapped command binds /dev/null over each socket, and the report lists them as hidden", async () => {
    const { runtime, sockets } = await runtimeFixture();
    const agent = path.join(await scratch("omega-r4-agent-"), "agent.sock");
    await listenOn(agent);
    (mount.setLinuxMountProbeForTests as (probe: unknown) => void)({ ok: true, mount: "/bin/true", setpriv: await strictSetpriv(), shell: "/bin/sh", stat: "/usr/bin/stat", unshare: await stubUnshare() });
    const sandbox = new LocalSandbox({ mode: "local", root: await scratch("omega-r4-root-"), network: "full", confineShell: "auto" });
    sandboxes.push(sandbox);
    const confine = (sandbox as unknown as { confineCommand: (...a: unknown[]) => LinuxWrapped }).confineCommand.bind(sandbox);
    const wrapped = confine({ active: false, requested: "off" }, undefined, "/bin/echo", ["x"], { XDG_RUNTIME_DIR: runtime, SSH_AUTH_SOCK: agent, PATH: "/bin" });
    for (const relative of Object.keys(sockets)) expect(wrapped.args, relative).toContain(sockets[relative]);
    expect(wrapped.args).toContain(agent);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// P3: a FIXED MINIMAL wrapper environment; the command's own environment is handed back after the capability drop
// ---------------------------------------------------------------------------------------------------------------------
const COMMAND_ENV_NAME = "OMEGA_SANDBOX_COMMAND_ENV";
const FIXED_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const HOSTILE_ENV = {
  HOME: "/home/fixture", FIXTURE_SECRET: "s3cr3t value 'quoted' \"double\" $dollar `tick` \\back",
  MULTI: "line one\nline two", EMPTY: "", NODE_OPTIONS: "--max-old-space-size=64", LD_PRELOAD: "/nonexistent-preload.so",
  BASH_ENV: "/nonexistent-bash-env", PATH: "/custom/bin:/usr/bin:/bin"
};

async function confinedSandbox(): Promise<{ confine: (command: string, args: string[], env: NodeJS.ProcessEnv) => LinuxWrapped; setprivLog: string }> {
  const setprivLog = path.join(await scratch("omega-r4-envlog-"), "names.log");
  (mount.setLinuxMountProbeForTests as (probe: unknown) => void)({ ok: true, mount: await stubProgram("mount", "exit 0"), setpriv: await strictSetpriv(setprivLog), shell: "/bin/sh", stat: await boundNullStat(), unshare: await stubUnshare() });
  const root = await scratch("omega-r4-root-");
  await mkdir(path.join(root, ".git"));
  const sandbox = new LocalSandbox({ mode: "local", root, network: "full", antiLeak: { forbiddenPaths: [".git"] }, confineShell: "auto" });
  sandboxes.push(sandbox);
  const confine = (sandbox as unknown as { confineCommand: (...a: unknown[]) => LinuxWrapped }).confineCommand.bind(sandbox);
  return { confine: (command, args, env) => confine({ active: false, requested: "off" }, undefined, command, args, env), setprivLog };
}
/** Runs a wrapped command with a stand-in mountinfo that lists every absolute argument as a read-only mount (the stub mount mounts nothing). */
async function runWrapped(wrapped: LinuxWrapped): Promise<ReturnType<typeof spawnSync>> {
  const mountinfo = path.join(await scratch("omega-r4-mountinfo-"), "mountinfo");
  await writeFile(mountinfo, wrapped.args.filter((arg) => arg.startsWith("/") && arg !== "/proc/self/mountinfo").map((arg) => `36 25 0:6 / ${arg} ro,relatime - tmpfs tmpfs rw`).join("\n") + "\n");
  const args = simulateSocketProbe(wrapped.args).map((arg) => (arg === "/proc/self/mountinfo" ? mountinfo : arg));
  return spawnSync(wrapped.command, args, { encoding: "utf8", env: wrapped.env });
}
function parseEnvDump(output: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of output.split("\0")) {
    if (entry === "") continue;
    const at = entry.indexOf("=");
    result[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return result;
}

describe.runIf(LINUX)("P3: the wrapper starts with a fixed minimal environment (an allowlist, not a denylist)", () => {
  it("the wrapper's environment is PATH (fixed directories), LANG=C and the one variable that carries the command's environment", async () => {
    const { confine } = await confinedSandbox();
    const wrapped = confine("/bin/echo", ["x"], HOSTILE_ENV);
    expect(Object.keys(wrapped.env ?? {}).sort()).toEqual(["LANG", "OMEGA_SANDBOX_COMMAND_ENV", "PATH"]);
    expect(wrapped.env?.PATH).toBe(FIXED_PATH);
    expect(wrapped.env?.LANG).toBe("C");
  });

  it("an environment with nothing in it gives exactly PATH and LANG", async () => {
    const { confine } = await confinedSandbox();
    expect(Object.keys(confine("/bin/echo", ["x"], {}).env ?? {}).sort()).toEqual(["LANG", "PATH"]);
  });

  it("no value of the command's environment is in argv (argv is world-readable in /proc)", async () => {
    const { confine } = await confinedSandbox();
    const wrapped = confine("/bin/echo", ["x"], HOSTILE_ENV);
    const argv = wrapped.args.join("\n");
    for (const value of ["s3cr3t", "nonexistent-preload", "max-old-space-size", "/home/fixture", "/custom/bin"]) expect(argv, value).not.toContain(value);
    expect(wrapped.args).not.toContain("/usr/bin/env");
  });

  it("the command gets exactly the environment it was given (values with quotes, newlines and a custom PATH), and nothing else", async () => {
    const { confine, setprivLog } = await confinedSandbox();
    const wrapped = confine("/usr/bin/env", ["-0"], HOSTILE_ENV);
    const result = await runWrapped(wrapped);
    expect(result.status, String(result.stderr)).toBe(0);
    expect(parseEnvDump(String(result.stdout))).toEqual(HOSTILE_ENV);
    // What the capability-holding steps started with: only the fixed names (and the shell's own PWD).
    const names = (await readFile(setprivLog, "utf8")).split("\n").join(" ").split(/\s+/u).filter(Boolean);
    for (const name of names) expect(["PATH", "LANG", "PWD", "_OMEGA_SBX_REAP_ID", COMMAND_ENV_NAME, "STUB_BOUNDING", "_", "SHLVL"], name).toContain(name);
    expect(names).not.toContain("LD_PRELOAD");
    expect(names).not.toContain("NODE_OPTIONS");
    expect(names).not.toContain("FIXTURE_SECRET");
  });

  it("the command does not get a PATH or LANG it was not given", async () => {
    const { confine } = await confinedSandbox();
    const wrapped = confine("/usr/bin/env", ["-0"], { ONLY: "this" });
    const result = await runWrapped(wrapped);
    expect(result.status, String(result.stderr)).toBe(0);
    expect(parseEnvDump(String(result.stdout))).toEqual({ ONLY: "this" });
  });

  it("a variable name that is not a shell name is refused with a fixed message that does not print the value", async () => {
    const { confine } = await confinedSandbox();
    expect(() => confine("/bin/echo", ["x"], { "BAD-NAME": "s3cr3t-value" })).toThrow(/environment variable name/u);
    try { confine("/bin/echo", ["x"], { "BAD-NAME": "s3cr3t-value" }); } catch (error) { expect(String((error as Error).message)).not.toContain("s3cr3t-value"); }
  });

  it("an environment too large to pass is refused with a fixed message (fail closed)", async () => {
    const { confine } = await confinedSandbox();
    expect(() => confine("/bin/echo", ["x"], { BIG: "x".repeat(120 * 1024) })).toThrow(/too large/u);
  });

  it("a command name that holds = needs no refusal any more (there is no env utility to read it as an assignment)", async () => {
    const { confine } = await confinedSandbox();
    expect(() => confine("./a=b", [], { NODE_OPTIONS: "--x" })).not.toThrow();
  });

  it("the denylist helpers are gone", () => {
    expect(net.scrubWrapperEnvironment).toBeUndefined();
    expect(net.scrubEgressBridgeEnvironment).toBeUndefined();
  });

  it("under the egress bridge the command still gets its own environment, and the setpriv the bridge starts sees only the fixed names", async () => {
    const dir = await scratch("omega-r4-bridge-");
    const log = path.join(dir, "names.log");
    const setpriv = await strictSetpriv(log);
    const port = await new Promise<number>((resolve) => { const probe = createNetServer(); probe.listen(0, "127.0.0.1", () => { const free = (probe.address() as { port: number }).port; probe.close(() => resolve(free)); }); });
    (net.setSandboxEgressNamespaceProbeForTests as (probe: unknown) => void)({
      ok: true, executable: await stubUnshare(), args: ["--user", "--map-root-user", "--net", "--pid", "--fork", "--kill-child", "--"], ip: "/bin/true", port, setpriv
    });
    const sandbox = new LocalSandbox({ mode: "local", root: await scratch("omega-r4-root-"), network: "egress", egressAllowlist: ["127.0.0.1/32"] } as Partial<LocalSandboxPolicy> as LocalSandboxPolicy);
    sandboxes.push(sandbox);
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", 'printf "%s|%s" "$FIXTURE_SECRET" "$LD_PRELOAD"'], env: { FIXTURE_SECRET: "a 'b' \"c\" $d", LD_PRELOAD: "/nonexistent-preload.so" } });
    expect(result.stdout).toBe("a 'b' \"c\" $d|/nonexistent-preload.so");
    const names = (await readFile(log, "utf8")).split("\n").join(" ").split(/\s+/u).filter(Boolean);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(["PATH", "LANG", "PWD", "_OMEGA_SBX_REAP_ID", COMMAND_ENV_NAME, "STUB_BOUNDING", "_", "SHLVL"], name).toContain(name);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// P3: a cap on concurrent CONNECT ids per channel, fail closed
// ---------------------------------------------------------------------------------------------------------------------
function frame(type: number, id: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(9);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(id, 1);
  header.writeUInt32BE(payload.length, 5);
  return Buffer.concat([header, payload]);
}
function fakeChannel(): { stream: EventEmitter & Record<string, unknown>; frames: { type: number; id: number }[] } {
  const frames: { type: number; id: number }[] = [];
  const stream = Object.assign(new EventEmitter(), {
    destroyed: false, writable: true, readableLength: 0, writableLength: 0,
    write: (chunk: Buffer) => { frames.push({ type: chunk.readUInt8(0), id: chunk.readUInt32BE(1) }); return true; },
    pause: () => undefined, resume: () => undefined,
    destroy() { this.destroyed = true; this.emit("close"); return this; }
  });
  return { stream, frames };
}

describe("P3: concurrent CONNECT ids per channel have a fixed limit that fails closed", () => {
  it("exports the limit (a positive integer)", () => {
    const limit = proxyExports.LINUX_EGRESS_CHANNEL_MAX_CONNECTIONS;
    expect(Number.isInteger(limit) && (limit as number) > 0).toBe(true);
  });

  it("refuses the OPEN past the limit with a CLOSE for that id, creates no connection for it, and accepts again once one closes", () => {
    const limit = proxyExports.LINUX_EGRESS_CHANNEL_MAX_CONNECTIONS as number;
    const proxy = new SandboxEgressProxy(parseSandboxEgressAllowlist(["127.0.0.1/32"]));
    const { stream, frames } = fakeChannel();
    (proxy as unknown as { serveChannel: (s: unknown) => void }).serveChannel(stream);
    for (let id = 1; id <= limit; id += 1) stream.emit("data", frame(1, id));
    expect(frames.filter((entry) => entry.type === 3)).toEqual([]);
    stream.emit("data", frame(1, limit + 1));
    expect(frames.filter((entry) => entry.type === 3)).toEqual([{ type: 3, id: limit + 1 }]);
    // Data for the refused id is ignored; the stream is still open.
    stream.emit("data", frame(2, limit + 1, Buffer.from("CONNECT 127.0.0.1:9 HTTP/1.1\r\n\r\n")));
    expect(stream.destroyed).toBe(false);
    // A close of an accepted id frees a slot.
    stream.emit("data", frame(3, 1));
    frames.length = 0;
    stream.emit("data", frame(1, limit + 2));
    expect(frames.filter((entry) => entry.type === 3 && entry.id === limit + 2)).toEqual([]);
    void proxy.close();
  });

  it("a second OPEN for an id that is still open closes the whole channel (a protocol violation)", () => {
    const proxy = new SandboxEgressProxy(parseSandboxEgressAllowlist(["127.0.0.1/32"]));
    const { stream } = fakeChannel();
    (proxy as unknown as { serveChannel: (s: unknown) => void }).serveChannel(stream);
    stream.emit("data", frame(1, 7));
    expect(stream.destroyed).toBe(false);
    stream.emit("data", frame(1, 7));
    expect(stream.destroyed).toBe(true);
    void proxy.close();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Docs: condition 1 (what changes for everyone), P2 (named sockets, what stays open), P3 ("required", the race)
// ---------------------------------------------------------------------------------------------------------------------
async function doc(relative: string): Promise<string> {
  return readFile(path.resolve(HERE, "../../..", relative), "utf8");
}
const OPTIONS = "docs/public-docs/components/sandbox-options.md";
const ISSUES = "docs/public-docs/help/known-issues.md";

describe("docs: condition 1, what changes for everyone on a default configuration", () => {
  it("the mount-namespace paragraph no longer says nothing changes unless you ask", async () => {
    expect(await doc(OPTIONS)).not.toMatch(/nothing changes unless you ask/iu);
    expect(await doc("CHANGELOG.md")).not.toMatch(/nothing changes unless you ask/iu);
    expect(await doc(ISSUES)).not.toMatch(/nothing changes unless you ask/iu);
  });

  it("the options page lists the changes that do apply to everyone", async () => {
    const options = await doc(OPTIONS);
    const at = options.indexOf("**Linux mount namespace.**");
    expect(at).toBeGreaterThan(0);
    const paragraph = options.slice(at, options.indexOf("\n", at));
    expect(paragraph).toMatch(/for everyone|whatever `confineShell` is/iu);
    expect(paragraph).toMatch(/begins? with `-`|begin with `-`/u);
    expect(paragraph).toMatch(/every platform|all platforms/iu);
    expect(paragraph).toMatch(/128\+signal|128\+signo/u);
    expect(paragraph).toMatch(/8 MiB/u);
    expect(paragraph).toMatch(/\/usr\/bin\/env/u);
    expect(paragraph).toMatch(/minimal environment/iu);
  });

  it("the CHANGELOG names the same changes", async () => {
    const changelog = await doc("CHANGELOG.md");
    expect(changelog).toMatch(/fixed minimal environment/iu);
    expect(changelog).toMatch(/\/run\/user/u);
  });
});

describe("docs: P3 \"required\" does not enable the Linux namespace", () => {
  it("states that only \"auto\" reaches the namespace and that \"required\" is refused on Linux", async () => {
    const options = await doc(OPTIONS);
    const at = options.indexOf("**Linux mount namespace.**");
    const paragraph = options.slice(at, options.indexOf("\n", at));
    expect(paragraph).toMatch(/`confineShell` (?:set to|is) `"auto"`/u);
    expect(paragraph).toMatch(/`"required"` does not enable it on Linux/u);
    expect(await doc(ISSUES)).toMatch(/`"required"` does not enable it on Linux|`"required"` does not enable the mount namespace/u);
    expect(await doc(ISSUES)).not.toMatch(/`"auto"` or `"required"`, (?:its default|unprivileged)/u);
  });
});

describe("docs: P2 names the sockets that are hidden and the ones that stay open", () => {
  it("the options page names every hidden socket", async () => {
    const options = await doc(OPTIONS);
    for (const word of ["$XDG_RUNTIME_DIR/systemd/private", "$XDG_RUNTIME_DIR/bus", "$XDG_RUNTIME_DIR/docker.sock", "$XDG_RUNTIME_DIR/podman/podman.sock", "$XDG_RUNTIME_DIR/gnupg/S.*", "$SSH_AUTH_SOCK"]) {
      expect(options, word).toContain(word);
    }
  });

  it("known issues names them, and names what is still OPEN", async () => {
    const issues = await doc(ISSUES);
    for (const word of ["systemd/private", "podman.sock", "SSH_AUTH_SOCK", "gnupg"]) expect(issues, word).toContain(word);
    expect(issues).toMatch(/OPEN:[^\n]*(other sockets|any other socket)/u);
  });
});

describe("docs: P3 the mount-only rename race and the channel cap are written down", () => {
  it("the options page documents the race and the cap", async () => {
    const options = await doc(OPTIONS);
    expect(options).toMatch(/rename/u);
    expect(options).toMatch(/put back|put-back/u);
    expect(options).toMatch(/at most 128 concurrent connections/u);
  });
});
