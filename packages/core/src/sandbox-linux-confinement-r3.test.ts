import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { Socket, createServer as createNetServer, type Server as NetServer } from "node:net";
import { constants as osConstants, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DockerSandbox,
  LocalSandbox,
  SandboxEgressProxy,
  createSandbox,
  parseSandboxEgressAllowlist,
  registerRemoteSandboxProvider,
  resetRemoteSandboxProvidersForTests,
  type LocalSandboxPolicy
} from "./index.js";
import * as mountModule from "./sandbox-linux-mount-confinement.js";
import * as confinement from "./sandbox-network-confinement.js";

/**
 * Linux confinement line `fisbx-linux3` (netlinux r3 + mount namespace): fi-security's N1 (P1), N2, N4, F6/Q1, Q3, Q4 and
 * the P3s on netlinux r2 (32b8528c) combined with the mount-namespace module (d934016f). Evidence classes, kept apart:
 *  - deterministic: argv, plan, gate, source text;
 *  - simulation: the real bridge or the real SETUP script under `sh`/`node` with STUB `setpriv`, `mount`, `ip` and `unshare`
 *    programs (they model the options and the capability sets they are told about; no kernel is involved);
 *  - live: a real user and mount namespace, skipped (and named as skipped) where this host forbids unprivileged user namespaces.
 * The modules are reached through namespace imports, so this file also compiles and fails by name against a base without the
 * new exports (that is the RED check).
 */
const LINUX = process.platform === "linux";
const HERE = path.dirname(fileURLToPath(import.meta.url));
type Loose = Record<string, unknown>;
const net = confinement as unknown as Loose;
const mount = mountModule as unknown as Loose;
const UNSHARE_ARGS = ["--user", "--map-root-user", "--net", "--pid", "--fork", "--kill-child", "--"] as const;
const BRIDGE_SOURCE = String(net.LINUX_EGRESS_BRIDGE_SOURCE);

const created: string[] = [];
const sandboxes: LocalSandbox[] = [];
const proxies: SandboxEgressProxy[] = [];
const servers: NetServer[] = [];
const openSockets = new Set<Socket>();
afterEach(async () => {
  (net.setSandboxEgressNamespaceProbeForTests as ((probe: unknown) => void) | undefined)?.(undefined);
  (mount.setLinuxMountProbeForTests as (probe: unknown) => void)(undefined);
  resetRemoteSandboxProvidersForTests();
  for (const sandbox of sandboxes.splice(0)) await sandbox.dispose?.();
  for (const proxy of proxies.splice(0)) await proxy.close();
  for (const socket of openSockets) socket.destroy();
  openSockets.clear();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => resolve()); server.unref(); });
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function scratch(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  created.push(directory);
  return directory;
}
async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const free = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return free;
}
async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true; } catch { return false; }
}

/**
 * A stand-in `setpriv` that parses its options the way util-linux does (leading dash words are options, `--` ends them, the
 * first other word is the program), logs one line per call, remembers the bounding set it was given in `STUB_BOUNDING`,
 * and runs the program. A dash-named command with no `--` before it is therefore taken for an option, as the real one does.
 */
async function strictSetpriv(log?: string): Promise<string> {
  const bin = await scratch("omega-r3-setpriv-");
  const fake = path.join(bin, "setpriv");
  const record = log === undefined ? "" : `printf '%s\\n' "setpriv $*" >> '${log}'\n`;
  await writeFile(fake, `#!/bin/sh\n${record}while [ $# -gt 0 ]; do\n  case "$1" in\n    --) shift; break;;\n    --bounding-set=*) STUB_BOUNDING="\${1#*=}"; shift;;\n    -*) shift;;\n    *) break;;\n  esac\ndone\nexport STUB_BOUNDING\nexec "$@"\n`);
  await chmod(fake, 0o755);
  return fake;
}
async function stubUnshare(): Promise<string> {
  const bin = await scratch("omega-r3-unshare-");
  const fake = path.join(bin, "unshare");
  await writeFile(fake, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
  await chmod(fake, 0o755);
  return fake;
}
async function stubProgram(name: string, body: string): Promise<string> {
  const bin = await scratch(`omega-r3-${name}-`);
  const fake = path.join(bin, name);
  await writeFile(fake, `#!/bin/sh\n${body}\n`);
  await chmod(fake, 0o755);
  return fake;
}

/** A LocalSandbox whose network namespace is simulated by the stubs (so the bridge, wrapper and channel really run). */
async function egressSandbox(policy: Partial<LocalSandboxPolicy>, options: { setpriv?: string; ip?: string } = {}): Promise<LocalSandbox> {
  (net.setSandboxEgressNamespaceProbeForTests as (probe: unknown) => void)({
    ok: true, executable: await stubUnshare(), args: UNSHARE_ARGS, ip: options.ip ?? "/bin/true", port: await freePort(),
    setpriv: options.setpriv ?? await strictSetpriv()
  });
  const sandbox = new LocalSandbox({ mode: "local", root: await scratch("omega-r3-root-"), ...policy });
  sandboxes.push(sandbox);
  return sandbox;
}

// ---------------------------------------------------------------------------------------------------------------------
// N1 (P1): a command word is never parsed as a setpriv option
// ---------------------------------------------------------------------------------------------------------------------
const REFUSAL = 'Sandbox command is refused: a command name must not begin with "-".';

describe("N1 (P1): a dash-named command is refused at the gate on every platform, and never reaches setpriv", () => {
  for (const word of ["--nnp", "--reset-env", "-x"]) {
    it(`LocalSandbox refuses command ${word} with a denied program in args, before spawn, and the program never runs`, async () => {
      const sentinel = path.join(await scratch("omega-r3-sentinel-"), "ran");
      const sandbox = await egressSandbox({ network: "egress", egressAllowlist: ["127.0.0.1/32"], commandDenylist: ["touch"] });
      await expect(sandbox.run({ command: word, args: ["touch", sentinel] })).rejects.toThrow(REFUSAL);
      expect(await exists(sentinel)).toBe(false);
    });
  }

  it("LocalSandbox without a network namespace refuses the same word too (one shared check)", async () => {
    const sandbox = new LocalSandbox({ mode: "local", root: await scratch("omega-r3-root-") });
    await expect(sandbox.run({ command: "--nnp", args: ["true"] })).rejects.toThrow(REFUSAL);
    await expect(sandbox.inspectCommand({ command: "--nnp", args: ["true"] })).resolves.toMatchObject({ refusal: REFUSAL });
  });

  it("the refusal is fixed and value-free: it never repeats the command", async () => {
    const sandbox = new LocalSandbox({ mode: "local", root: await scratch("omega-r3-root-") });
    const error = await sandbox.run({ command: "--secret-looking-word", args: [] }).catch((caught: Error) => caught);
    expect((error as Error).message).toBe(REFUSAL);
    expect((error as Error).message).not.toContain("secret-looking-word");
  });

  it("DockerSandbox refuses it before any Docker work", async () => {
    const root = await scratch("omega-r3-docker-");
    const docker = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: process.execPath, commandDenylist: ["rm"] });
    await expect(docker.run({ command: "--nnp", args: ["rm", "x"] })).rejects.toThrow(REFUSAL);
  });

  it("a remote sandbox refuses it before the provider's machine is asked", async () => {
    const root = await scratch("omega-r3-remote-");
    let built = 0;
    registerRemoteSandboxProvider("r3", () => { built += 1; return new LocalSandbox({ mode: "local", root }); });
    const remote = createSandbox({ mode: "remote", provider: "r3", commandDenylist: ["rm"] });
    await expect(remote.run({ command: "--nnp", args: ["rm", "x"] })).rejects.toThrow(REFUSAL);
    expect(built).toBe(0);
  });

  it("the bridge puts `--` before the command, so setpriv cannot take it for an option (command --nnp does not run touch)", async () => {
    const sentinel = path.join(await scratch("omega-r3-sentinel-"), "ran");
    const child = spawn(process.execPath, ["-e", BRIDGE_SOURCE, "--", ...bridgeLeadingArgs(await strictSetpriv(), await freePort()), "--nnp", "touch", sentinel], { stdio: ["ignore", "pipe", "pipe", "pipe"] });
    child.stdio[3]!.on("error", () => undefined);
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(code).not.toBe(0);
    expect(await exists(sentinel)).toBe(false);
  });

  it("the mount wrapper puts `--` before the command, so setpriv cannot take it for an option (a regression guard: this holds at the combined base)", async () => {
    const sentinel = path.join(await scratch("omega-r3-sentinel-"), "ran");
    const wrapped = (mount.linuxMountCommand as LooseLinuxMount)(undefined, { readOnly: [], hidden: [], skipped: [] },
      { mount: "/bin/true", setpriv: await strictSetpriv(), shell: "/bin/sh", stat: "/usr/bin/stat" }, "--nnp", ["touch", sentinel], { unshare: "/bin/true" });
    const script = wrapped.args.slice(wrapped.args.indexOf("--") + 1);
    const result = spawnSync(script[0]!, script.slice(1), { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect(result.status).not.toBe(0);
    expect(await exists(sentinel)).toBe(false);
  });
});

type LooseLinuxMount = (network: unknown, plan: unknown, tools: unknown, command: string, args: string[], options: Loose) => { command: string; args: string[] };

/** The bridge's leading argv: `<port> <setpriv>` once the bridge no longer runs `ip` itself, `<ip> <port> <setpriv>` before. */
function bridgeLeadingArgs(setpriv: string, port: number): string[] {
  return /link", "set", "lo", "up"/u.test(BRIDGE_SOURCE) ? ["/bin/true", String(port), setpriv] : [String(port), setpriv];
}

// ---------------------------------------------------------------------------------------------------------------------
// N2 (P2): the bridge, pid 1 of the namespace, exits with 128+signo instead of signalling itself
// ---------------------------------------------------------------------------------------------------------------------
describe("N2: a signal exit ends the bridge with 128+signo, so the namespace and its egress end with it", () => {
  async function runBridge(program: string[]): Promise<{ code: number | null; signal: NodeJS.Signals | null; child: ReturnType<typeof spawn> }> {
    const child = spawn(process.execPath, ["-e", BRIDGE_SOURCE, "--", ...bridgeLeadingArgs(await strictSetpriv(), await freePort()), ...program], { stdio: ["ignore", "pipe", "pipe", "pipe"] });
    child.stdio[3]!.on("error", () => undefined);
    return await new Promise((resolve) => {
      let started = false;
      child.stdout!.on("data", (chunk: Buffer) => {
        if (!started && chunk.toString().includes("up")) { started = true; if (program.join(" ").includes("SIGTERM-ME")) child.kill("SIGTERM"); }
      });
      child.on("exit", (code, signal) => resolve({ code, signal, child }));
    });
  }

  it("a command that dies of a signal makes the bridge exit 128+signo (not die of that signal)", async () => {
    const result = await runBridge(["/bin/sh", "-c", "kill -KILL $$"]);
    expect(result.signal).toBeNull();
    expect(result.code).toBe(128 + osConstants.signals.SIGKILL);
  });

  it("a SIGTERM to the bridge reaches the command and ends the bridge with 128+SIGTERM", async () => {
    const result = await runBridge(["/bin/sh", "-c", "echo up; exec sleep 30 # SIGTERM-ME"]);
    expect(result.signal).toBeNull();
    expect(result.code).toBe(128 + osConstants.signals.SIGTERM);
  });

  // The bridge source with a pause right before or right after the line that starts the command, so a signal lands exactly there.
  it.each([
    ["before", "SIGTERM"], ["before", "SIGINT"], ["before", "SIGHUP"], ["after", "SIGTERM"], ["after", "SIGINT"], ["after", "SIGHUP"]
  ] as const)("a signal just %s the command starts (%s) ends the bridge with 128+signo and the command with it", async (where, signal) => {
    const lines = BRIDGE_SOURCE.split("\n");
    const at = lines.findIndex((line) => line.includes('child = spawn("/bin/sh"'));
    expect(at).toBeGreaterThan(0);
    lines.splice(where === "before" ? at : at + 1, 0, 'require("node:fs").writeSync(1, "at the start\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);');
    const ran = path.join(await scratch("omega-r3-signal-"), "ran");
    const child = spawn(process.execPath, ["-e", lines.join("\n"), "--", ...bridgeLeadingArgs(await strictSetpriv(), await freePort()), "/bin/sh", "-c", 'sleep 1; echo x > "$1"', "sh", ran], { stdio: ["ignore", "pipe", "pipe", "pipe"] });
    child.stdio[3]!.on("error", () => undefined);
    child.stdout!.once("data", () => child.kill(signal));
    const ended = await new Promise((resolve) => child.on("exit", (code, by) => resolve({ code, by })));
    expect(ended).toEqual({ code: 128 + osConstants.signals[signal], by: null });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await exists(ran)).toBe(false);
  });
  it("a command that exits normally keeps its own exit status", async () => {
    expect((await runBridge(["/bin/sh", "-c", "exit 7"])).code).toBe(7);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// N4 (P2): backpressure on the fd-3 channel, and a cap
// ---------------------------------------------------------------------------------------------------------------------
const FRAME_OPEN = 1, FRAME_DATA = 2;
function frame(type: number, id: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(9);
  header.writeUInt8(type, 0); header.writeUInt32BE(id, 1); header.writeUInt32BE(payload.length, 5);
  return Buffer.concat([header, payload]);
}
/** A loopback TCP server whose connections are accepted and then either never read (`stall`) or written to without end (`flood`). */
async function upstream(kind: "stall" | "flood"): Promise<{ port: number; sent: () => number }> {
  let sent = 0;
  const server = createNetServer((socket: Socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    socket.on("error", () => undefined);
    if (kind === "stall") { socket.pause(); return; }
    const chunk = Buffer.alloc(65536, 0x61);
    const pump = (): void => { while (socket.writable) { sent += chunk.length; if (!socket.write(chunk)) { socket.once("drain", pump); return; } } };
    pump();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, sent: () => sent };
}
const MIB = 1024 * 1024;

describe("N4: the channel has backpressure and a cap", () => {
  /** Serves a socketpair-like channel (a TCP loopback pair) with a proxy, returns the producer's end. */
  async function channelPair(allowedPort?: number): Promise<{ producer: Socket; proxy: SandboxEgressProxy }> {
    const proxy = new SandboxEgressProxy(
      parseSandboxEgressAllowlist(["127.0.0.1/32"]),
      allowedPort === undefined ? {} : { allowedPorts: [80, 443, allowedPort] }
    );
    proxies.push(proxy);
    const listener = createNetServer();
    servers.push(listener);
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const host = new Promise<Socket>((resolve) => listener.once("connection", resolve));
    const producer = await new Promise<Socket>((resolve) => { const socket = new Socket(); socket.connect((listener.address() as { port: number }).port, "127.0.0.1", () => resolve(socket)); });
    producer.on("error", () => undefined);
    const hostSide = await host;
    hostSide.on("error", () => undefined);
    openSockets.add(producer);
    openSockets.add(hostSide);
    (proxy as unknown as { serveChannel: (stream: unknown) => unknown }).serveChannel(hostSide);
    return { producer, proxy };
  }
  async function connectThrough(producer: Socket, port: number): Promise<void> {
    producer.write(frame(FRAME_OPEN, 1));
    producer.write(frame(FRAME_DATA, 1, Buffer.from(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: x\r\n\r\n`)));
    await new Promise<void>((resolve) => { producer.once("data", () => resolve()); });
  }

  it("a producer that writes faster than a stalled upstream reads is stopped: the host does not buffer without bound", async () => {
    const sink = await upstream("stall");
    const { producer } = await channelPair(sink.port);
    await connectThrough(producer, sink.port);
    const chunk = frame(FRAME_DATA, 1, Buffer.alloc(65536, 0x62));
    let written = 0;
    // Write until the channel pushes back; a host that buffers everything never does, so stop at 256 MiB.
    for (; written < 256 * MIB; written += chunk.length) {
      if (!producer.write(chunk)) {
        const drained = await Promise.race([new Promise<boolean>((resolve) => producer.once("drain", () => resolve(true))), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 400))]);
        if (!drained) break;
      }
    }
    expect(written).toBeLessThan(48 * MIB);
    producer.destroy();
  });

  it("an upstream that sends faster than the command reads is stopped: the host does not queue its reply without bound", async () => {
    const source = await upstream("flood");
    const { producer } = await channelPair(source.port);
    await connectThrough(producer, source.port);
    producer.pause(); // the command reads nothing
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(source.sent()).toBeLessThan(48 * MIB);
    producer.destroy();
  });

  it("closes the channel with a fixed, value-free error when a peer ignores the pause and the buffered bytes pass the cap", async () => {
    const sink = await upstream("stall");
    const proxy = new SandboxEgressProxy(parseSandboxEgressAllowlist(["127.0.0.1/32"]), { allowedPorts: [80, 443, sink.port] });
    proxies.push(proxy);
    const errors: Error[] = [];
    const fake = Object.assign(new EventEmitter(), {
      destroyed: false, writable: true,
      write: () => true, pause: () => undefined, resume: () => undefined, readableLength: 0, writableLength: 0,
      destroy(error?: Error) { if (error !== undefined) errors.push(error); this.destroyed = true; this.emit("close"); return this; }
    });
    (proxy as unknown as { serveChannel: (stream: unknown) => unknown }).serveChannel(fake);
    fake.emit("data", frame(FRAME_OPEN, 1));
    fake.emit("data", frame(FRAME_DATA, 1, Buffer.from(`CONNECT 127.0.0.1:${sink.port} HTTP/1.1\r\nHost: x\r\n\r\n`)));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const chunk = frame(FRAME_DATA, 1, Buffer.alloc(65536, 0x63));
    for (let sent = 0; sent < 512 && !fake.destroyed; sent += 1) fake.emit("data", chunk);
    expect(fake.destroyed).toBe(true);
    expect(errors.map((error) => error.message)).toEqual(["egress channel buffer limit exceeded"]);
  });

  it("the bridge pauses the channel while its local client reads nothing, so the producer is stopped too", async () => {
    const port = await freePort();
    const child = spawn(process.execPath, ["-e", BRIDGE_SOURCE, "--", ...bridgeLeadingArgs(await strictSetpriv(), port), "/bin/sleep", "20"], { stdio: ["ignore", "pipe", "pipe", "pipe"] });
    const channel = child.stdio[3] as unknown as Socket;
    channel.on("error", () => undefined);
    try {
      await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => reject(new Error("no open frame")), 5000); channel.once("data", () => { clearTimeout(timer); resolve(); });
        const client = new Socket(); client.on("error", () => undefined);
        const tryConnect = (attempt: number): void => { client.connect(port, "127.0.0.1"); client.once("error", () => { if (attempt < 40) setTimeout(() => tryConnect(attempt + 1), 100); }); };
        tryConnect(0); client.pause(); });
      const chunk = frame(FRAME_DATA, 1, Buffer.alloc(65536, 0x64));
      let written = 0;
      for (; written < 256 * MIB; written += chunk.length) {
        if (!channel.write(chunk)) {
          const drained = await Promise.race([new Promise<boolean>((resolve) => channel.once("drain", () => resolve(true))), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 400))]);
          if (!drained) break;
        }
      }
      expect(written).toBeLessThan(48 * MIB);
    } finally { child.kill("SIGKILL"); }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// F6 / Q1 (P2): NET_ADMIN only until lo is up, then nothing; the command gets none
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("F6/Q1: the bridge branch holds exactly CAP_NET_ADMIN until lo is up, then nothing; the command holds nothing", () => {
  const NET_ADMIN_BRANCH = ["--no-new-privs", "--inh-caps=-all,+net_admin", "--bounding-set=-all,+net_admin", "--"];
  const NONE_BRANCH = ["--no-new-privs", "--inh-caps=-all", "--bounding-set=-all", "--"];

  it("calls setpriv with exactly the NET_ADMIN set for `ip link set lo up`, then with no capability before the bridge and the command", async () => {
    const log = path.join(await scratch("omega-r3-log-"), "calls.log");
    const ip = await stubProgram("ip", `echo "ip $*" >> '${log}'`);
    const sandbox = await egressSandbox({ network: "egress", egressAllowlist: ["127.0.0.1/32"] }, { setpriv: await strictSetpriv(log), ip });
    const result = await sandbox.run({ command: process.execPath, args: ["-e", "process.stdout.write('ran')"] });
    expect(result.stdout).toBe("ran");
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls[0]).toBe(`setpriv ${[...NET_ADMIN_BRANCH, ip, "link", "set", "lo", "up"].join(" ")}`);
    expect(calls[1]).toBe("ip link set lo up");
    expect(calls[2]!.startsWith(`setpriv ${NONE_BRANCH.join(" ")} `)).toBe(true);
    expect(calls.filter((call) => /sys_admin/u.test(call))).toEqual([]);
    expect(calls.filter((call) => /net_admin/u.test(call))).toHaveLength(1);
  });

  it("in the NET_ADMIN branch umount, remount,rw and `mount -t tmpfs` fail (stub programs that model the capability sets)", async () => {
    const dir = await scratch("omega-r3-caps-");
    // A bounding set of "-all,+net_admin" has no sys_admin; the stub programs fail then, and succeed when no set was ever applied.
    // Models the kernel: a process may umount/remount/mount only while its bounding set still holds sys_admin. A set that starts
    // with -all holds only what it adds back; no set at all (full userns capabilities) holds everything.
    const gate = 'case "$STUB_BOUNDING" in "") exit 0;; -all*) case ",$STUB_BOUNDING," in *,+sys_admin,*) exit 0;; esac;; *) case ",$STUB_BOUNDING," in *,-sys_admin,*) ;; *) exit 0;; esac;; esac; exit 1';
    const umountStub = await stubProgram("umount", gate);
    const mountStub = await stubProgram("mount", gate);
    const results = path.join(dir, "results");
    const ip = await stubProgram("ip", `"${umountStub}" /x; echo "umount=$?" >> '${results}'; "${mountStub}" -o remount,rw /x; echo "remount=$?" >> '${results}'; "${mountStub}" -t tmpfs tmpfs /x; echo "tmpfs=$?" >> '${results}'`);
    const sandbox = await egressSandbox({ network: "egress", egressAllowlist: ["127.0.0.1/32"] }, { ip });
    await sandbox.run({ command: "/bin/true" });
    expect((await readFile(results, "utf8")).trim().split("\n")).toEqual(["umount=1", "remount=1", "tmpfs=1"]);
  });

  it("the mount-wrapper path uses the same two branches (no branch drops only sys_admin)", () => {
    const source = String(mount.LINUX_MOUNT_SETUP_SCRIPT);
    expect(source).not.toMatch(/sys_admin/u);
    expect(source).toContain("net_admin");
  });
});

// Live: needs unprivileged user namespaces; skipped (named as skipped) on this class of host.
const liveEgress = LINUX && confinement.probeSandboxEgressNamespace().ok === true && (mountModule.probeLinuxMountConfinement().ok === true);
describe.skipIf(!liveEgress)("live: capabilities of the command in the egress namespace", () => {
  it("holds no capability and has no-new-privs set; umount, remount,rw and `mount -t tmpfs` all fail", async () => {
    const root = await scratch("omega-r3-live-");
    const sandbox = new LocalSandbox({ mode: "local", root, network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    sandboxes.push(sandbox);
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", "grep -E '^(CapInh|CapPrm|CapEff|CapBnd|NoNewPrivs)' /proc/self/status; umount /proc 2>&1; echo u=$?; mount -o remount,rw / 2>&1; echo r=$?; mount -t tmpfs tmpfs /mnt 2>&1; echo t=$?"] });
    for (const line of result.stdout.split("\n").filter((entry) => /^Cap/u.test(entry))) expect(line).toMatch(/:\s0+$/u);
    expect(result.stdout).toContain("NoNewPrivs:\t1");
    expect(result.stdout).toMatch(/u=[1-9]/u);
    expect(result.stdout).toMatch(/r=[1-9]/u);
    expect(result.stdout).toMatch(/t=[1-9]/u);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Q3: the realpath -> mount race: dev/inode and read-only checks in the SETUP script
// ---------------------------------------------------------------------------------------------------------------------
describe("Q3: the SETUP script compares dev/inode before and after each mount and confirms read-only via mountinfo (stub mount)", () => {
  async function harness(mountBody: string): Promise<{ run: (extra?: { mountinfo?: string[]; identity?: string }) => ReturnType<typeof spawnSync>; target: string; dir: string }> {
    const dir = await scratch("omega-r3-q3-");
    const target = path.join(dir, "gitdir");
    await mkdir(target);
    const mountStub = await stubProgram("mount", mountBody.replaceAll("$TARGET", target));
    const setpriv = await strictSetpriv();
    const run = (extra: { mountinfo?: string[]; identity?: string } = {}): ReturnType<typeof spawnSync> => {
      const mountinfo = path.join(dir, "mountinfo");
      const lines = extra.mountinfo ?? [`36 25 0:30 / ${target} ro,relatime - ext4 /dev/sda1 rw`];
      writeFileSync(mountinfo, `${lines.join("\n")}\n`);
      const plan = { readOnly: [target], hidden: [], skipped: [], ...(extra.identity === undefined ? {} : { identities: { [target]: extra.identity } }) };
      const wrapped = (mount.linuxMountCommand as LooseLinuxMount)(undefined, plan, { mount: mountStub, setpriv, shell: "/bin/sh", stat: "/usr/bin/stat" }, "/bin/echo", ["ran"], { unshare: "/bin/true", mountinfo });
      const script = wrapped.args.slice(wrapped.args.indexOf("--") + 1);
      return spawnSync(script[0]!, script.slice(1), { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    };
    return { run, target, dir };
  }

  it("runs the command when the target keeps its dev and inode and mountinfo shows it read-only", async () => {
    const h = await harness("exit 0");
    const result = h.run();
    expect(result.stdout).toBe("ran\n");
    expect(result.status).toBe(0);
  });

  it("exits 125 and never runs the command when a bind leaves a different inode at the target (swapped during the mount)", async () => {
    const h = await harness('case "$1" in --bind) mv "$TARGET" "$TARGET.old" && mkdir "$TARGET";; esac');
    const result = h.run();
    expect(result.status).toBe(125);
    expect(result.stdout).toBe("");
  });

  it("exits 125 when the target is not the inode the plan recorded (swapped between plan and mount)", async () => {
    const h = await harness("exit 0");
    const result = h.run({ identity: "1:1" });
    expect(result.status).toBe(125);
    expect(result.stdout).toBe("");
  });

  it("exits 125 when mountinfo does not show the target read-only after the remount", async () => {
    const h = await harness("exit 0");
    const result = h.run({ mountinfo: [`36 25 0:30 / ${path.join("/", "elsewhere")} ro,relatime - ext4 /dev/sda1 rw`] });
    expect(result.status).toBe(125);
    expect(result.stdout).toBe("");
    const writable = await harness("exit 0");
    const second = writable.run({ mountinfo: [`36 25 0:30 / ${writable.target} rw,relatime - ext4 /dev/sda1 rw`] });
    expect(second.status).toBe(125);
    expect(second.stdout).toBe("");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Q4: the host Unix sockets are hidden by the same mechanism
// ---------------------------------------------------------------------------------------------------------------------
describe("Q4: host Unix sockets are hidden with the mount namespace", () => {
  it("names docker.sock (both paths), the systemd-resolved socket, nscd and the D-Bus system socket", () => {
    expect(mount.LINUX_MOUNT_HOST_SOCKET_PATHS).toEqual(expect.arrayContaining([
      "/run/docker.sock", "/var/run/docker.sock", "/run/systemd/resolve/io.systemd.Resolve", "/var/run/nscd/socket", "/run/dbus/system_bus_socket"
    ]));
  });

  it("plans a socket that exists for hiding (at its real path) and leaves an absent one out", async () => {
    const dir = await scratch("omega-r3-sock-");
    const socketPath = path.join(dir, "docker.sock");
    const server = createNetServer();
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const root = await scratch("omega-r3-root-");
    const plan = (mount.planLinuxMountConfinement as (input: Loose) => { hidden: string[] })({ root, hostSocketPaths: [socketPath, path.join(dir, "absent.sock")] });
    expect(plan.hidden).toEqual([await realpath(socketPath)]);
  });

  it("a hidden socket is covered by /dev/null and not remounted read-only (stub mount)", async () => {
    const dir = await scratch("omega-r3-sockstub-");
    const socketPath = path.join(dir, "docker.sock");
    const server = createNetServer();
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const log = path.join(dir, "calls.log");
    const mountStub = await stubProgram("mount", `echo "mount $*" >> '${log}'`);
    const mountinfo = path.join(dir, "mountinfo");
    await writeFile(mountinfo, `36 25 0:6 / ${socketPath} ro,relatime - devtmpfs devtmpfs rw\n`);
    const wrapped = (mount.linuxMountCommand as LooseLinuxMount)(undefined, { readOnly: [], hidden: [socketPath], skipped: [] },
      { mount: mountStub, setpriv: await strictSetpriv(), shell: "/bin/sh", stat: "/usr/bin/stat" }, "/bin/echo", ["ran"], { unshare: "/bin/true", mountinfo });
    const script = wrapped.args.slice(wrapped.args.indexOf("--") + 1);
    spawnSync(script[0]!, script.slice(1), { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls).toContain(`mount --bind -- /dev/null ${socketPath}`);
    expect(calls).not.toContain(`mount -o remount,bind,ro -- ${socketPath}`);
  });

  it("a sandbox's plan hides every default host socket that exists on this host (and nothing that does not exist)", async () => {
    (mount.setLinuxMountProbeForTests as (probe: unknown) => void)({ ok: true, mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", stat: "/usr/bin/stat", unshare: "/usr/bin/unshare" });
    const sandbox = new LocalSandbox({ mode: "local", root: await scratch("omega-r3-root-"), confineShell: "auto" });
    const hidden = new Set(sandbox.describeConfinement().shell.mountNamespace?.hiddenPaths ?? []);
    for (const socket of mount.LINUX_MOUNT_HOST_SOCKET_PATHS as string[]) {
      const real = await realpath(socket).catch(() => undefined);
      if (real !== undefined) expect(hidden.has(real), socket).toBe(true);
    }
  });
});

const liveMount = LINUX && mountModule.probeLinuxMountConfinement().ok === true;
describe.skipIf(!liveMount)("live: a real mount namespace hides a Unix socket", () => {
  it("connect() to a fixture socket fails inside the namespace and works outside it", async () => {
    const dir = await scratch("omega-r3-livesock-");
    const socketPath = path.join(dir, "docker.sock");
    const server = createNetServer((socket) => socket.end("hi"));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const probeSource = `const s = require('net').connect(${JSON.stringify(socketPath)}); s.on('connect', () => { process.stdout.write('CONNECTED'); process.exit(0); }); s.on('error', (e) => { process.stdout.write('BLOCKED ' + e.code); process.exit(0); });`;
    const outside = spawnSync(process.execPath, ["-e", probeSource], { encoding: "utf8" });
    expect(outside.stdout).toBe("CONNECTED");
    const probe = mountModule.probeLinuxMountConfinement();
    if (!probe.ok) return;
    const wrapped = (mount.linuxMountCommand as LooseLinuxMount)(undefined, { readOnly: [], hidden: [socketPath], skipped: [] }, probe, process.execPath, ["-e", probeSource], { unshare: probe.unshare });
    const inside = spawnSync(wrapped.command, wrapped.args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect(inside.stdout).toMatch(/^BLOCKED /u);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// P3 (N3): the bridge's environment is scrubbed of code-running variables; the command keeps its own
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("N3: the bridge does not run code its command's environment names, and the command still gets that environment", () => {
  it("NODE_OPTIONS --require runs in the command, not in the bridge", async () => {
    const dir = await scratch("omega-r3-preload-");
    const log = path.join(dir, "preloaded.log");
    const preload = path.join(dir, "preload.cjs");
    await writeFile(preload, `require('node:fs').appendFileSync(${JSON.stringify(log)}, process.execArgv.join(' ').includes('net.createServer') ? 'bridge\\n' : 'command\\n');`);
    const sandbox = await egressSandbox({ network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    const options = `--require ${preload}`;
    const result = await sandbox.run({ command: process.execPath, env: { NODE_OPTIONS: options }, args: ["-e", "process.stdout.write(process.env.NODE_OPTIONS ?? 'unset')"] });
    expect(result.stdout).toBe(options);
    const lines = (await readFile(log, "utf8")).trim().split("\n");
    expect(lines).not.toContain("bridge");
    expect(lines).toContain("command");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// P3 (N6) is documented, not fixed; see the CHANGELOG and docs checks below
// ---------------------------------------------------------------------------------------------------------------------
describe("P3 docs: the overclaims are corrected and DNS exfiltration is named", () => {
  it("CHANGELOG no longer says 'nothing it started outlives it' or 'runs without capabilities'", async () => {
    const changelog = await readFile(path.resolve(HERE, "../../../CHANGELOG.md"), "utf8");
    expect(changelog).not.toMatch(/nothing it started outlives it/iu);
    expect(changelog).not.toMatch(/runs without capabilities/iu);
  });
  it("the sandbox docs name DNS exfiltration through the resolved and nscd sockets", async () => {
    const docs = await readFile(path.resolve(HERE, "../../../docs/public-docs/components/sandbox-options.md"), "utf8");
    expect(docs).toMatch(/DNS exfiltration/iu);
    expect(docs).toMatch(/resolved/iu);
    expect(docs).toMatch(/nscd/iu);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Review round: network none keeps its namespace; the wrapper never sees code-running variables; CLOSE un-stalls the channel
// ---------------------------------------------------------------------------------------------------------------------
describe.runIf(LINUX)("review fixes", () => {
  it("network none without a mount plan is exactly the plain namespace command (the network namespace is never dropped)", async () => {
    const log = path.join(await scratch("omega-r3-none-"), "argv.log");
    const unshare = await stubProgram("unshare", `printf '%s\\n' "$*" >> '${log}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"`);
    (await import("./sandbox-network-confinement.js") as unknown as { resetSandboxNetworkNamespaceProbeForTests?: () => void }).resetSandboxNetworkNamespaceProbeForTests?.();
    const plan = confinement.resolveSandboxNetworkConfinement({ network: "none", platform: "linux", probeNamespace: () => ({ ok: true, executable: unshare, args: ["--user", "--map-current-user", "--net", "--"] }) } as never);
    const sandbox = new LocalSandbox({ mode: "local", root: await scratch("omega-r3-root-"), network: "none", confineShell: "off" });
    (sandbox as unknown as { network: unknown }).network = plan;
    await sandbox.run({ command: "/bin/echo", args: ["x"] });
    expect(await readFile(log, "utf8")).toContain("--net");
  });

  // r4: the wrapper's environment is a fixed minimal one, not a scrub; `sandbox-linux-confinement-r4.test.ts` covers it (and replaces the
  // two r3 tests of the denylist: "starts the wrapper without its code-running variables" and "scrubWrapperEnvironment ...").

  it("under the bridge the command's LD_PRELOAD never reaches sh or setpriv (fd 3 is closed and no-new-privs set before it applies)", async () => {
    const dir = await scratch("omega-r3-ldorder-");
    const log = path.join(dir, "setpriv-env.log");
    const setpriv = await scratchSetprivRecordingEnv(log);
    const sandbox = await egressSandbox({ network: "egress", egressAllowlist: ["127.0.0.1/32"] }, { setpriv });
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", 'printf "%s" "$LD_PRELOAD"'], env: { LD_PRELOAD: "/nonexistent-preload.so" } });
    expect(result.stdout).toBe("/nonexistent-preload.so");
    expect((await readFile(log, "utf8")).split("\n").filter((line) => line.includes("LD_PRELOAD=/nonexistent"))).toEqual([]);
  });

  it("a CLOSE frame for a stalled connection lets the channel resume", async () => {
    const sink = await upstream("stall");
    const proxy = new SandboxEgressProxy(parseSandboxEgressAllowlist(["127.0.0.1/32"]), { allowedPorts: [80, 443, sink.port] });
    proxies.push(proxy);
    let paused = 0, resumed = 0;
    const fake = Object.assign(new EventEmitter(), {
      destroyed: false, writable: true, readableLength: 0, writableLength: 0,
      write: () => true, pause: () => { paused += 1; }, resume: () => { resumed += 1; },
      destroy() { this.destroyed = true; this.emit("close"); return this; }
    });
    (proxy as unknown as { serveChannel: (stream: unknown) => unknown }).serveChannel(fake);
    fake.emit("data", frame(FRAME_OPEN, 1));
    fake.emit("data", frame(FRAME_DATA, 1, Buffer.from(`CONNECT 127.0.0.1:${sink.port} HTTP/1.1\r\nHost: x\r\n\r\n`)));
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (let sent = 0; sent < 200 && paused === 0; sent += 1) fake.emit("data", frame(FRAME_DATA, 1, Buffer.alloc(65536, 0x65)));
    expect(paused).toBeGreaterThan(0);
    const before = resumed;
    fake.emit("data", frame(3, 1));
    expect(resumed).toBeGreaterThan(before);
  });
});

async function scratchSetprivRecordingEnv(log: string): Promise<string> {
  const bin = await scratch("omega-r3-setpriv-env-");
  const fake = path.join(bin, "setpriv");
  await writeFile(fake, `#!/bin/sh\nenv | grep '^LD_PRELOAD=' >> '${log}'\nwhile [ $# -gt 0 ]; do\n  case "$1" in\n    --) shift; break;;\n    -*) shift;;\n    *) break;;\n  esac\ndone\nexec "$@"\n`);
  await chmod(fake, 0o755);
  return fake;
}
