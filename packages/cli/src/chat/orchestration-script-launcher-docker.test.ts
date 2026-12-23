/**
 * The docker launcher: its exact argv, env and seccomp profile, and (where docker and the pinned image are present)
 * runs of the real container with node flags that grant child_process and fs, so only the OS layer confines them.
 */
import * as childProcess from "node:child_process";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ORCHESTRATION_CHILD_WALL_CLOCK_MS } from "./orchestration-script-limits.js";
import {
  ORCHESTRATION_DOCKER_DEADLINE_LABEL,
  ORCHESTRATION_DOCKER_DEADLINE_MARGIN_MS,
  ORCHESTRATION_DOCKER_IMAGE,
  ORCHESTRATION_DOCKER_PROBE_INPUT,
  ORCHESTRATION_DOCKER_SEARCH_DIRS,
  ORCHESTRATION_SECCOMP_ALLOWED,
  ORCHESTRATION_SECCOMP_DENIED,
  dockerOrchestrationArgs,
  dockerOrchestrationClientEnv,
  dockerOrchestrationLauncher,
  dockerProbeReportProblem,
  expiredOrchestrationContainers,
  findDockerCli,
  orchestrationSeccompProfile,
  probeDockerOrchestrationLauncher,
  orchestrationDockerClockId
} from "./orchestration-script-launcher-docker.js";
import type { OrchestrationLaunchSpec, OrchestrationOsLimits } from "./orchestration-script-launcher.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  /** A faked CLI is in no search directory, so it cannot be started: it answers `--version` here. */
  const spawnSync = ((file: string, args: readonly string[], ...rest: unknown[]) =>
    fakeCli.files !== undefined && args[0] === "--version"
      ? { stdout: fakeCli.version }
      : Reflect.apply(actual.spawnSync, undefined, [file, args, ...rest])) as typeof actual.spawnSync;
  return { ...actual, spawnSync, spawn: vi.fn(actual.spawn) };
});

/** The file each container CLI name resolves to in every search directory; while set, a name left out is not installed. */
const fakeCli = vi.hoisted(() => ({
  files: undefined as { readonly docker?: string; readonly podman?: string } | undefined,
  version: "Docker version 29.1.3, build f52814d"
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const redirect = <T,>(file: T): T | string => {
    if (fakeCli.files === undefined || typeof file !== "string") return file;
    for (const name of ["docker", "podman"] as const) {
      if (ORCHESTRATION_DOCKER_SEARCH_DIRS.some((dir) => path.join(dir, name) === file)) return fakeCli.files[name] ?? "/nonexistent/container-cli";
    }
    return file;
  };
  return {
    ...actual,
    rmSync: vi.fn(actual.rmSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    statSync: (file: Parameters<typeof actual.statSync>[0]) => actual.statSync(redirect(file)),
    accessSync: (file: Parameters<typeof actual.accessSync>[0], mode?: number) => actual.accessSync(redirect(file), mode)
  };
});

const LIMITS: OrchestrationOsLimits = { cpuSeconds: 60, addressSpaceBytes: 512 * 1024 * 1024, openFiles: 32, processes: 16, memoryBytes: 256 * 1024 * 1024 };
const BOOTSTRAP = "process.stdin.pipe(process.stdout)";
const SPEC: OrchestrationLaunchSpec = { nodeArgs: ["--permission", "--jitless", "--max-old-space-size=96"], bootstrapSource: BOOTSTRAP, limits: LIMITS };

afterEach(() => {
  vi.mocked(childProcess.spawn).mockClear();
});

describe.runIf(process.platform !== "win32")("container CLI discovery", () => {
  const found = (name: string): string => path.join(ORCHESTRATION_DOCKER_SEARCH_DIRS[0]!, name);
  let dir: string;
  const cli = (name: string, mode = 0o755): string => {
    const file = path.join(dir, name);
    writeFileSync(file, "");
    chmodSync(file, mode);
    return file;
  };
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-container-cli-"));
    vi.stubEnv("OMEGA_CONTAINER_RUNTIME", undefined);
  });
  afterEach(() => {
    fakeCli.files = undefined;
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("prefers Docker, and uses Podman where no Docker CLI is installed", () => {
    fakeCli.files = { docker: cli("docker"), podman: cli("podman") };
    expect(findDockerCli()).toBe(found("docker"));
    fakeCli.files = { podman: cli("podman") };
    expect(findDockerCli()).toBe(found("podman"));
    fakeCli.files = {};
    expect(findDockerCli()).toBeUndefined();
  });

  it.each([0o775, 0o757])("rejects a writable Docker CLI with mode %i, and does not use Podman instead", (mode) => {
    fakeCli.files = { docker: cli("docker", mode), podman: cli("podman") };
    expect(findDockerCli()).toBeUndefined();
    vi.stubEnv("OMEGA_CONTAINER_RUNTIME", "podman");
    expect(findDockerCli()).toBe(found("podman"));
  });

  it.each([0o775, 0o757])("rejects a writable Podman CLI with mode %i", (mode) => {
    fakeCli.files = { podman: cli("podman", mode) };
    expect(findDockerCli()).toBeUndefined();
    vi.stubEnv("OMEGA_CONTAINER_RUNTIME", "podman");
    expect(findDockerCli()).toBeUndefined();
  });

  it("names the ownership rule when no CLI is usable", async () => {
    fakeCli.files = { docker: cli("docker", 0o777), podman: cli("podman") };
    expect(await probeDockerOrchestrationLauncher()).toMatchObject({ ok: false, message: expect.stringContaining("writable only by its owner") });
  });
});

describe.runIf(process.platform !== "win32")("a home folder in the chat's folder", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-container-home-"));
    mkdirSync(path.join(root, "home"));
    vi.stubEnv("OMEGA_CONTAINER_RUNTIME", undefined);
  });
  afterEach(() => {
    fakeCli.files = undefined;
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const probe = async (name: "docker" | "podman", home: string, version = "Docker version 29.1.3, build f52814d") => {
    fakeCli.version = version;
    const file = path.join(root, name);
    writeFileSync(file, "");
    chmodSync(file, 0o755);
    fakeCli.files = { [name]: file };
    vi.stubEnv("HOME", home);
    vi.mocked(childProcess.spawn).mockClear();
    return await probeDockerOrchestrationLauncher({ workspaceRoot: root });
  };

  it.each(["podman", "docker"] as const)("stops Podman, which reads its settings there, before it is started as %s", async (name) => {
    expect(await probe(name, path.join(root, "home"), "podman version 4.9.3")).toMatchObject({ ok: false, message: expect.stringContaining("Podman is refused: it reads its settings") });
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it("stops neither Podman with another home nor Docker", async () => {
    const other = mkdtempSync(path.join(tmpdir(), "omega-container-home-other-"));
    try {
      for (const [name, home] of [["podman", other], ["docker", path.join(root, "home")]] as const) {
        const result = await probe(name, home);
        expect(result.ok ? "" : result.message, name).not.toContain("is refused");
        expect(childProcess.spawn, name).toHaveBeenCalled();
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("docker launcher argv", () => {
  it("builds the exact docker run argv", () => {
    expect(dockerOrchestrationArgs(SPEC, "/tmp/p/seccomp.json", "omega-orchestration-x", 1_700_000_000_000)).toEqual([
      "run", "--rm", "-i",
      "--name", "omega-orchestration-x",
      "--label", "omega.orchestration=1",
      "--label", "omega.orchestration.deadline=1700000000000",
      ...(orchestrationDockerClockId() === undefined ? [] : ["--label", `omega.orchestration.clock=${orchestrationDockerClockId()!}`]),
      "--hostname", "omega-orchestration",
      "--dns", "127.0.0.1",
      "--dns-search", ".",
      "--pull", "never",
      "--network", "none",
      "--read-only",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--security-opt", "seccomp=/tmp/p/seccomp.json",
      "--pids-limit", "16",
      "--memory", "268435456",
      "--memory-swap", "268435456",
      "--cpus", "1",
      "--ulimit", "nofile=32:32",
      "--ulimit", "nproc=256:256",
      "--ulimit", "cpu=60:60",
      "--ulimit", "core=0:0",
      "--ulimit", "msgqueue=0:0",
      "--user", "65534:65534",
      "--ipc", "none",
      "--log-driver", "none",
      "--workdir", "/",
      "--entrypoint", "/usr/bin/env",
      ORCHESTRATION_DOCKER_IMAGE,
      "-i", "/usr/bin/prlimit", "--as=536870912", "--",
      "/usr/local/bin/node", "--permission", "--jitless", "--max-old-space-size=96",
      "-e", BOOTSTRAP
    ]);
  });

  it("labels the container with a monotonic deadline of the run wall clock plus a margin by default", () => {
    expect(ORCHESTRATION_DOCKER_DEADLINE_LABEL).toBe("omega.orchestration.deadline");
    expect(ORCHESTRATION_DOCKER_DEADLINE_MARGIN_MS).toBeGreaterThan(0);
    expect(ORCHESTRATION_DOCKER_DEADLINE_MARGIN_MS).toBeLessThanOrEqual(5 * 60_000);
    // Read the monotonic clock independently of the helper under test.
    const monotonicMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);
    const before = monotonicMs();
    const args = dockerOrchestrationArgs(SPEC, "/p", "n");
    const after = monotonicMs();
    const label = args.find((arg) => arg.startsWith("omega.orchestration.deadline="))!;
    const deadline = Number(label.slice("omega.orchestration.deadline=".length));
    expect(deadline).toBeGreaterThanOrEqual(before + ORCHESTRATION_CHILD_WALL_CLOCK_MS + ORCHESTRATION_DOCKER_DEADLINE_MARGIN_MS);
    expect(deadline).toBeLessThanOrEqual(after + ORCHESTRATION_CHILD_WALL_CLOCK_MS + ORCHESTRATION_DOCKER_DEADLINE_MARGIN_MS);
    expect(() => dockerOrchestrationArgs(SPEC, "/p", "n", Number.NaN)).toThrow(RangeError);
  });

  it("picks the containers whose deadline has passed or is malformed and skips ids that are not hex", () => {
    const now = 1_700_000_000_000;
    const ps = [
      "aaaaaaaaaaaa 1699999999999",
      "bbbbbbbbbbbb 1700000000001",
      "cccccccccccc ",
      "dddddddddddd soon",
      "eeeeeeeeeeee 1e20",
      "--force 1",
      "ffffffffffff 1700000000000",
      "",
      "012345678901 -5"
    ].join("\n");
    expect(expiredOrchestrationContainers(ps, now)).toEqual(["aaaaaaaaaaaa", "cccccccccccc", "dddddddddddd", "eeeeeeeeeeee", "ffffffffffff", "012345678901"]);
    expect(expiredOrchestrationContainers("", now)).toEqual([]);
  });

  it("pins the image by digest and grants no privilege, mount or host socket", () => {
    expect(ORCHESTRATION_DOCKER_IMAGE).toMatch(/^node@sha256:[0-9a-f]{64}$/u);
    const args = dockerOrchestrationArgs(SPEC, "/tmp/p/seccomp.json", "n");
    for (const forbidden of ["--privileged", "-v", "--volume", "--mount", "--tmpfs", "--device", "--cap-add", "--env", "-e=", "--env-file", "--init", "--pid", "--userns", "--net", "--network=host", "--uts", "--add-host"]) {
      expect(args.slice(0, args.indexOf(ORCHESTRATION_DOCKER_IMAGE))).not.toContain(forbidden);
    }
    expect(args.join(" ")).not.toMatch(/docker\.sock|unconfined|--privileged/u);
    expect(args.filter((arg) => arg === "-e")).toHaveLength(1);
    expect(args.at(-2)).toBe("-e");
  });

  it("runs a Podman launch as nobody too, never as the host user", () => {
    const command = dockerOrchestrationLauncher("/usr/bin/podman").command(SPEC);
    try {
      const options = command.args.slice(0, command.args.indexOf(ORCHESTRATION_DOCKER_IMAGE));
      expect(options.join(" ")).toContain("--user 65534:65534");
      expect(options.some((arg) => arg.startsWith("--userns"))).toBe(false);
    } finally {
      command.cleanup?.();
    }
    const report = { env: 0, uid: 1000, gid: 1000, input: ORCHESTRATION_DOCKER_PROBE_INPUT, spawn: "EPERM", tmp: "EROFS", tcp: "EPERM" };
    expect(dockerProbeReportProblem(JSON.stringify(report))).toMatch(/runs as 1000:1000, expected 65534:65534/u);
  });

  it("refuses a limit that is not a positive integer", () => {
    expect(() => dockerOrchestrationArgs({ ...SPEC, limits: { ...LIMITS, processes: 0 } }, "/p", "n")).toThrow(RangeError);
    expect(() => dockerOrchestrationArgs({ ...SPEC, limits: { ...LIMITS, memoryBytes: 1.5 } }, "/p", "n")).toThrow(RangeError);
  });

  it("gives the docker CLI a constant PATH and only the client variables", () => {
    expect(dockerOrchestrationClientEnv({ PATH: "/evil", HOME: "/home/u", DOCKER_HOST: "unix:///run/d.sock", SECRET: "x", DOCKER_CONTEXT: "" })).toEqual({
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: "/home/u",
      DOCKER_HOST: "unix:///run/d.sock"
    });
  });

  it("writes the profile to a 0600 file in a 0700 dir and removes it and the container on cleanup", () => {
    const launcher = dockerOrchestrationLauncher("/usr/bin/docker");
    expect(launcher.kind).toBe("docker");
    expect(Object.keys(launcher.enforcement).sort()).toEqual(["addressSpaceBytes", "cpuSeconds", "memoryBytes", "openFiles", "processes"]);
    const command = launcher.command(SPEC);
    expect(command.file).toBe("/usr/bin/docker");
    expect(Object.keys(command.env).every((key) => ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"].includes(key))).toBe(true);
    const seccomp = command.args.find((arg) => arg.startsWith("seccomp="))!.slice("seccomp=".length);
    const name = command.args[command.args.indexOf("--name") + 1]!;
    expect(name).toMatch(/^omega-orchestration-[0-9a-f]{24}$/u);
    expect(statSync(seccomp).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(seccomp)).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(seccomp, "utf8"))).toEqual(orchestrationSeccompProfile());
    vi.mocked(childProcess.spawn).mockImplementationOnce((() => ({ on: () => undefined, unref: () => undefined })) as never);
    command.cleanup!();
    command.cleanup!();
    expect(existsSync(path.dirname(seccomp))).toBe(false);
    expect(childProcess.spawn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(childProcess.spawn).mock.calls[0]?.slice(0, 2)).toEqual(["/usr/bin/docker", ["rm", "--force", name]]);
  });

  it("ISO-PREPARE-CLEANUP: reports the setup error if profile cleanup also fails", () => {
    const launcher = dockerOrchestrationLauncher("/usr/bin/docker");
    let profileDir: string | undefined;
    vi.mocked(writeFileSync).mockImplementationOnce((file) => {
      profileDir = path.dirname(String(file));
      throw Object.assign(new Error("fixture: cannot write seccomp profile"), { code: "ENOSPC" });
    });
    vi.mocked(rmSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("fixture: cannot remove seccomp directory"), { code: "EACCES" });
    });
    try {
      expect(() => launcher.command(SPEC)).toThrow(/cannot write seccomp profile/u);
      expect(rmSync).toHaveBeenCalledWith(profileDir, { recursive: true, force: true });
      expect(childProcess.spawn).not.toHaveBeenCalled();
    } finally {
      if (profileDir !== undefined) rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it("attempts container removal if deleting its seccomp profile directory fails", () => {
    const command = dockerOrchestrationLauncher("/usr/bin/docker").command(SPEC);
    const dir = path.dirname(command.args.find((arg) => arg.startsWith("seccomp="))!.slice("seccomp=".length));
    const name = command.args[command.args.indexOf("--name") + 1]!;
    vi.mocked(rmSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("cannot remove profile directory"), { code: "EACCES" });
    });
    vi.mocked(childProcess.spawn).mockImplementation((() => ({ on: () => undefined, unref: () => undefined })) as never);
    try {
      // The host treats cleanup as best-effort, including filesystem failures.
      try { command.cleanup!(); } catch { /* Check the cleanup command independently. */ }
      command.cleanup!();
      expect(childProcess.spawn).toHaveBeenCalledExactlyOnceWith("/usr/bin/docker", ["rm", "--force", name], expect.any(Object));
    } finally {
      vi.mocked(childProcess.spawn).mockReset();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("docker launcher seccomp profile", () => {
  it("denies by default and allows threads but not processes", () => {
    const profile = orchestrationSeccompProfile("x64")!;
    expect(profile.defaultAction).toBe("SCMP_ACT_ERRNO");
    expect(profile.defaultErrnoRet).toBe(1);
    expect(profile.architectures).toEqual(["SCMP_ARCH_X86_64"]);
    expect(profile.syscalls).toEqual([
      { names: ORCHESTRATION_SECCOMP_ALLOWED, action: "SCMP_ACT_ALLOW" },
      { names: ["clone"], action: "SCMP_ACT_ALLOW", args: [{ index: 0, value: 0x7e030000, valueTwo: 0x10000, op: "SCMP_CMP_MASKED_EQ" }] },
      { names: ["clone3"], action: "SCMP_ACT_ERRNO", errnoRet: 38 }
    ]);
    expect(orchestrationSeccompProfile("arm64")!.architectures).toEqual(["SCMP_ARCH_AARCH64"]);
    expect(orchestrationSeccompProfile("ia32")).toBeUndefined();
  });

  it("allows none of the process, socket, namespace, mount, ptrace, bpf or keyring calls", () => {
    const allowed = new Set(ORCHESTRATION_SECCOMP_ALLOWED);
    expect(ORCHESTRATION_SECCOMP_DENIED.filter((name) => allowed.has(name))).toEqual([]);
    expect(allowed.has("clone")).toBe(false);
    expect(allowed.has("clone3")).toBe(false);
    expect(new Set(ORCHESTRATION_SECCOMP_ALLOWED).size).toBe(ORCHESTRATION_SECCOMP_ALLOWED.length);
  });
});

describe("docker probe report", () => {
  const good = { env: 0, uid: 65534, gid: 65534, input: ORCHESTRATION_DOCKER_PROBE_INPUT, spawn: "EPERM", tmp: "EROFS", tcp: "EPERM" };
  it("accepts a confined report and names what is wrong with the others", () => {
    expect(dockerProbeReportProblem(`warning\n${JSON.stringify(good)}\n`)).toBeUndefined();
    expect(dockerProbeReportProblem("")).toMatch(/no report/u);
    expect(dockerProbeReportProblem(JSON.stringify({ ...good, env: 2 }))).toMatch(/2 env variables/u);
    expect(dockerProbeReportProblem(JSON.stringify({ ...good, uid: 0 }))).toMatch(/runs as 0:65534/u);
    expect(dockerProbeReportProblem(JSON.stringify({ ...good, spawn: "ran" }))).toMatch(/start a process/u);
    expect(dockerProbeReportProblem(JSON.stringify({ ...good, tmp: "written" }))).toMatch(/write \/tmp/u);
    expect(dockerProbeReportProblem(JSON.stringify({ ...good, tcp: "connected" }))).toMatch(/TCP/u);
    expect(dockerProbeReportProblem(JSON.stringify({ ...good, input: "" }))).toMatch(/stdin/u);
  });
});

const dockerPath = findDockerCli();
const imagePresent = dockerPath !== undefined
  && spawnSync(dockerPath, ["image", "inspect", "--format", "{{.Id}}", ORCHESTRATION_DOCKER_IMAGE], { env: dockerOrchestrationClientEnv(), stdio: "ignore" }).status === 0;

interface Ran {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly firstOutputMs: number | undefined;
  readonly totalMs: number;
}

function runConfined(spec: OrchestrationLaunchSpec, stdin: string, timeoutMs = 60_000): Promise<Ran> {
  const command = dockerOrchestrationLauncher(dockerPath!).command(spec);
  const started = performance.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let firstOutputMs: number | undefined;
    const child = childProcess.spawn(command.file, command.args, { env: command.env, cwd: "/", stdio: ["pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      firstOutputMs ??= performance.now() - started;
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      command.cleanup?.();
      resolve({ code, signal, stdout, stderr, firstOutputMs, totalMs: performance.now() - started });
    });
    child.stdin.end(stdin);
  });
}

/** Node flags that grant fs and child_process, so the container alone has to deny them. */
const PERMISSIVE = ["--permission", "--allow-fs-read=*", "--allow-fs-write=*", "--allow-child-process", "--allow-worker", "--jitless", "--max-old-space-size=96"];

const REPORT_SOURCE = String.raw`
const fs = require("fs");
const cp = require("child_process");
const net = require("net");
const dgram = require("dgram");
const code = (fn) => { try { const r = fn(); return r && r.error ? String(r.error.code) : "ok"; } catch (e) { return String(e.code || e.name); } };
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", async () => {
  const out = { input, env: process.env, uid: process.getuid(), gid: process.getgid() };
  out.spawnSync = code(() => cp.spawnSync("/usr/local/bin/node", ["-e", "0"]));
  out.execSh = code(() => cp.execFileSync("/bin/sh", ["-c", "true"]));
  out.fork = await new Promise((resolve) => { try { const c = cp.fork("/dev/null"); c.on("error", (e) => resolve(String(e.code))); c.on("spawn", () => resolve("ok")); } catch (e) { resolve(String(e.code)); } });
  out.writeTmp = code(() => fs.writeFileSync("/tmp/x", "1"));
  out.writeRoot = code(() => fs.writeFileSync("/x", "1"));
  out.mkdirDev = code(() => fs.mkdirSync("/dev/x"));
  out.writeDev = code(() => fs.writeFileSync("/dev/x", "1"));
  out.createMqueue = code(() => fs.closeSync(fs.openSync("/dev/mqueue/x", "w")));
  out.home = code(() => fs.readdirSync(${JSON.stringify(homedir())}));
  out.limits = fs.readFileSync("/proc/self/limits", "utf8").split("\n").filter((l) => /cpu time|processes|open files|address space/.test(l)).map((l) => l.replace(/\s+/g, " ").trim());
  out.pidsMax = fs.readFileSync("/sys/fs/cgroup/pids.max", "utf8").trim();
  out.memoryMax = fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
  const connect = (target) => new Promise((resolve) => { const s = net.connect(target); s.on("error", (e) => resolve(String(e.code))); s.on("connect", () => { s.destroy(); resolve("connected"); }); });
  out.tcp = await connect({ host: "127.0.0.1", port: 9 });
  out.unix = await connect({ path: "/var/run/docker.sock" });
  out.udp = await new Promise((resolve) => { const s = dgram.createSocket("udp4"); s.on("error", (e) => resolve(String(e.code))); s.send("x", 9, "127.0.0.1", (e) => resolve(e ? String(e.code) : "sent")); });
  out.worker = await new Promise((resolve) => { const { Worker } = require("worker_threads"); const w = new Worker("require('worker_threads').parentPort.postMessage(1)", { eval: true }); w.on("message", () => { w.terminate(); resolve("ok"); }); w.on("error", (e) => resolve(String(e.code || e.message))); });
  process.stdout.write(JSON.stringify(out) + "\n");
});
`;

describe.skipIf(!imagePresent)("docker launcher on this machine (needs docker and the pinned image)", () => {
  it("passes its probe", async () => {
    const started = performance.now();
    const probe = await probeDockerOrchestrationLauncher();
    console.info(`docker probe: ${Math.round(performance.now() - started)} ms`);
    expect(probe).toMatchObject({ ok: true });
    if (probe.ok) expect(probe.launcher.kind).toBe("docker");
  }, 90_000);

  it("starts node with an empty env and denies spawn, fork, sockets, writes and $HOME", async () => {
    const stdin = "it's $(id) `id`\nline two";
    const ran = await runConfined({ nodeArgs: PERMISSIVE, bootstrapSource: REPORT_SOURCE, limits: LIMITS }, stdin);
    console.info(`docker confined run: first output ${Math.round(ran.firstOutputMs ?? -1)} ms, total ${Math.round(ran.totalMs)} ms`);
    expect(ran.code, ran.stderr).toBe(0);
    const out = JSON.parse(ran.stdout.trim()) as Record<string, unknown>;
    expect(out).toMatchObject({
      input: stdin,
      env: {},
      uid: 65534,
      gid: 65534,
      spawnSync: "EPERM",
      execSh: "EPERM",
      fork: "EPERM",
      writeTmp: "EROFS",
      writeRoot: "EROFS",
      home: "ENOENT",
      tcp: "EPERM",
      unix: "EPERM",
      udp: "EPERM",
      worker: "ok",
      pidsMax: "16",
      memoryMax: String(256 * 1024 * 1024)
    });
    expect(out.mkdirDev).toBe("EPERM");
    expect(out.writeDev).toBe("EACCES");
    expect(out.createMqueue).not.toBe("ok");
    expect(out.limits).toEqual([
      "Max cpu time 60 60 seconds",
      "Max processes 256 256 processes",
      "Max open files 32 32 files",
      "Max address space 536870912 536870912 bytes"
    ]);
  }, 90_000);

  it("runs with the child's flags and the smallest pids limit node needs", async () => {
    const ran = await runConfined({
      nodeArgs: ["--permission", "--disallow-code-generation-from-strings", "--disable-proto=throw", "--experimental-vm-modules", "--frozen-intrinsics", "--jitless", "--max-old-space-size=96"],
      bootstrapSource: "let s='';process.stdin.on('data',(c)=>{s+=c});process.stdin.on('end',()=>{const a=[];for(let i=0;i<2000;i++){a.push(new Array(1e4).fill(i));if(a.length>20)a.shift()}process.stdout.write(JSON.stringify({s,fs:process.permission.has('fs.read'),cp:process.permission.has('child')})+'\\n')})",
      limits: { ...LIMITS, processes: 6 }
    }, "ok");
    expect(ran.code, ran.stderr).toBe(0);
    expect(JSON.parse(ran.stdout.trim())).toEqual({ s: "ok", fs: false, cp: false });
  }, 90_000);

  it("stops a busy loop at the CPU limit and off-heap growth at the memory limits", async () => {
    const cpu = await runConfined({ nodeArgs: ["--jitless"], bootstrapSource: "process.stdin.on('end',()=>{for(;;){}});process.stdin.resume()", limits: { ...LIMITS, cpuSeconds: 1 } }, "");
    expect(cpu.code).not.toBe(0);
    expect(cpu.totalMs).toBeLessThan(30_000);
    const memory = await runConfined({
      nodeArgs: ["--jitless", "--max-old-space-size=96"],
      bootstrapSource: "process.stdin.on('end',()=>{const keep=[];try{for(let i=0;i<64;i++){const b=Buffer.alloc(16*1024*1024,1);keep.push(b)}process.stdout.write('grew\\n')}catch(e){process.stdout.write(e.name+'\\n')}});process.stdin.resume()",
      limits: LIMITS
    }, "");
    console.info(`cpu limit: exit ${String(cpu.code)} after ${Math.round(cpu.totalMs)} ms; off-heap growth: exit ${String(memory.code)}, ${memory.stdout.trim()}`);
    expect(memory.stdout).not.toContain("grew");
  }, 90_000);

  it("removes a running container on cleanup after the docker CLI is killed", async () => {
    const command = dockerOrchestrationLauncher(dockerPath!).command({ nodeArgs: ["--jitless"], bootstrapSource: "setInterval(()=>{},1000);process.stdout.write('up\\n')", limits: LIMITS });
    const name = command.args[command.args.indexOf("--name") + 1]!;
    const child = childProcess.spawn(command.file, command.args, { env: command.env, stdio: ["pipe", "pipe", "pipe"] });
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("close", resolve));
    const running = (): string => spawnSync(dockerPath!, ["ps", "-q", "--filter", `name=^${name}$`], { env: command.env, encoding: "utf8" }).stdout.trim();
    expect(running()).not.toBe("");
    command.cleanup!();
    const deadline = Date.now() + 20_000;
    while (running() !== "" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250));
    expect(running()).toBe("");
  }, 60_000);

  it("gives the container its own hostname and none of the host's DNS search domains", async () => {
    const hostSearch = readFileSync("/etc/resolv.conf", "utf8").split("\n").filter((line) => /^\s*search\s/u.test(line)).flatMap((line) => line.trim().split(/\s+/u).slice(1));
    const ran = await runConfined({
      nodeArgs: ["--jitless"],
      bootstrapSource: "process.stdin.on('end',()=>{const fs=require('fs');process.stdout.write(JSON.stringify({host:require('os').hostname(),resolv:fs.readFileSync('/etc/resolv.conf','utf8'),hosts:fs.readFileSync('/etc/hosts','utf8')})+'\\n')});process.stdin.resume()",
      limits: LIMITS
    }, "");
    expect(ran.code, ran.stderr).toBe(0);
    const out = JSON.parse(ran.stdout.trim()) as { host: string; resolv: string; hosts: string };
    console.info(`container resolv.conf:\n${out.resolv}`);
    expect(out.host).toBe("omega-orchestration");
    const lines = out.resolv.split("\n").map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith("#"));
    expect(lines.filter((line) => line.startsWith("nameserver"))).toEqual(["nameserver 127.0.0.1"]);
    for (const domain of hostSearch) expect(out.resolv).not.toContain(domain);
    expect(out.hosts).not.toMatch(/\b[0-9a-f]{12}\b/u);
  }, 90_000);

  it("removes a container left by a hard-killed parent once its deadline passes, on the next probe", async () => {
    const env = dockerOrchestrationClientEnv();
    const dir = mkdtempSync(path.join(tmpdir(), "omega-orchestration-sweep-test-"));
    const seccomp = path.join(dir, "seccomp.json");
    writeFileSync(seccomp, JSON.stringify(orchestrationSeccompProfile()), { mode: 0o600 });
    const suffix = `${process.pid}-${Date.now()}`;
    const expiredName = `omega-orchestration-sweep-expired-${suffix}`;
    const liveName = `omega-orchestration-sweep-live-${suffix}`;
    const stubborn: OrchestrationLaunchSpec = {
      nodeArgs: ["--jitless"],
      bootstrapSource: "process.stdin.on('end',()=>{});process.on('SIGTERM',()=>{});setInterval(()=>{},1e9);process.stdout.write('up\\n')",
      limits: LIMITS
    };
    const exists = (name: string): boolean => spawnSync(dockerPath!, ["ps", "-aq", "--filter", `name=^${name}$`], { env, encoding: "utf8" }).stdout.trim() !== "";
    const launchAndKill = async (name: string, deadlineMs: number): Promise<void> => {
      const child = childProcess.spawn(dockerPath!, dockerOrchestrationArgs(stubborn, seccomp, name, deadlineMs), { env, stdio: ["pipe", "pipe", "pipe"] });
      await new Promise<void>((resolve, reject) => {
        child.stdout.once("data", () => resolve());
        child.once("close", (code) => reject(new Error(`docker run exited ${String(code)}`)));
      });
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("close", resolve));
    };
    try {
      // Deadlines on the monotonic clock, read independently of the helper the sweep uses.
      const monotonicMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);
      await launchAndKill(expiredName, monotonicMs() + 1);
      await launchAndKill(liveName, monotonicMs() + 10 * 60_000);
      expect(exists(expiredName)).toBe(true);
      expect(exists(liveName)).toBe(true);
      const probe = await probeDockerOrchestrationLauncher();
      expect(probe).toMatchObject({ ok: true });
      expect(exists(expiredName)).toBe(false);
      expect(exists(liveName)).toBe(true);
    } finally {
      spawnSync(dockerPath!, ["rm", "--force", expiredName, liveName], { env, stdio: "ignore" });
      rmSync(dir, { recursive: true, force: true });
    }
    expect(exists(liveName)).toBe(false);
  }, 120_000);

  it("passes its probe when the sweep's docker ps fails or hangs", async () => {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    for (const stand of [["/bin/false"], ["/bin/sh", "-c", "exec sleep 120"]] as const) {
      vi.mocked(childProcess.spawn).mockImplementation(((file: string, args: readonly string[], options: childProcess.SpawnOptions) =>
        args[0] === "ps" ? actual.spawn(stand[0], stand.slice(1), options) : actual.spawn(file, args, options)) as never);
      try {
        const started = performance.now();
        const probe = await probeDockerOrchestrationLauncher();
        const ms = performance.now() - started;
        console.info(`probe with ${stand.join(" ")} as docker ps: ${Math.round(ms)} ms`);
        expect(probe).toMatchObject({ ok: true });
        expect(ms).toBeLessThan(30_000);
        expect(vi.mocked(childProcess.spawn).mock.calls.some((call) => (call[1] as readonly string[])[0] === "ps")).toBe(true);
      } finally {
        vi.mocked(childProcess.spawn).mockImplementation(actual.spawn as never);
        vi.mocked(childProcess.spawn).mockClear();
      }
    }
  }, 120_000);
});
