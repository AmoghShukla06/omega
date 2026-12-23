/**
 * The launcher abstraction, the bubblewrap launcher's argv, its probe on this machine, and the per-platform choice.
 * Executable discovery and the bwrap spawn are faked with vi.mock in this file only; the module has no seam that
 * selects a launcher. The Docker probe is mocked here; the Docker launcher has its own tests.
 */
import * as childProcess from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChildProcessInterpreterHost } from "./orchestration-script-host.js";
import { probeBwrapOrchestrationLauncher, type OrchestrationLauncher, type OrchestrationLaunchSpec } from "./orchestration-script-launcher.js";
import { ORCHESTRATION_CHILD_OS_LIMITS, resolveOrchestrationScriptLimits } from "./orchestration-script-limits.js";
import { buildScriptTool, fixtureSandbox } from "./orchestration-script-sbux2.test-helper.js";

const IMAGE = "node@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e";
const APPARMOR_USERNS_SETTING = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const BWRAP_FIXTURE_EXECUTABLES = new Set(["/usr/bin/bwrap", "/usr/bin/prlimit", "/usr/bin/env", "/usr/bin/ldd"]);

const fake = vi.hoisted(() => ({
  hidden: new Set<string>(),
  bwrapProbe: undefined as { appArmor: string | Error; stdout: string } | undefined,
  allowUserNamespaces: false,
  failBwrap: false,
  spawns: [] as { file: string; args: readonly string[] }[],
  docker: { ok: false, message: "docker (mocked) is not installed" } as { ok: true; launcher: unknown } | { ok: false; message: string },
  dockerCalls: 0,
  workspaceRoot: undefined as string | undefined
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fixturePath = <T>(file: T): T | string =>
    fake.bwrapProbe !== undefined && typeof file === "string" && BWRAP_FIXTURE_EXECUTABLES.has(file) ? process.execPath : file;
  const realExecPath = actual.realpathSync(process.execPath);
  const statSync = ((file: Parameters<typeof actual.statSync>[0], ...rest: unknown[]) => {
    if (fake.hidden.has(path.basename(String(file)))) throw Object.assign(new Error(`ENOENT: hidden by the test, stat '${String(file)}'`), { code: "ENOENT" });
    const resolved = fixturePath(file);
    const stat = (actual.statSync as (...args: unknown[]) => unknown)(resolved, ...rest);
    if (fake.bwrapProbe !== undefined && stat != null && typeof stat === "object"
      && (resolved === process.execPath || resolved === realExecPath)) {
      const s = stat as import("node:fs").Stats;
      return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { uid: 0, mode: (s.mode & ~0o022) | 0o100 });
    }
    return stat;
  }) as typeof actual.statSync;
  const accessSync: typeof actual.accessSync = (file, mode) => actual.accessSync(fixturePath(file), mode);
  const realpathSync = Object.assign(
    ((file: Parameters<typeof actual.realpathSync>[0], ...rest: unknown[]) =>
      (actual.realpathSync as (...args: unknown[]) => unknown)(fixturePath(file), ...rest)) as typeof actual.realpathSync,
    { native: actual.realpathSync.native }
  );
  const readFileSync = ((file: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
    if (file === APPARMOR_USERNS_SETTING) {
      if (fake.bwrapProbe !== undefined) {
        if (fake.bwrapProbe.appArmor instanceof Error) throw fake.bwrapProbe.appArmor;
        return fake.bwrapProbe.appArmor;
      }
      if (fake.allowUserNamespaces) return "0\n";
    }
    return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.readFileSync;
  const fs = { ...actual, accessSync, statSync, realpathSync, readFileSync };
  return { ...fs, default: fs };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFile = (file: string, ...args: unknown[]) => {
    const callback = args[2];
    if (fake.bwrapProbe !== undefined && file === "/usr/bin/ldd" && typeof callback === "function") {
      queueMicrotask(() => callback(null, "statically linked\n", ""));
      return;
    }
    return Reflect.apply(actual.execFile, undefined, [file, ...args]);
  };
  const spawn = ((file: string, args: readonly string[], options: import("node:child_process").SpawnOptions) => {
    fake.spawns.push({ file, args: [...args] });
    if (fake.bwrapProbe !== undefined && file === "/usr/bin/bwrap") {
      return actual.spawn(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(fake.bwrapProbe.stdout)});`], options);
    }
    if (fake.failBwrap && path.basename(file) === "bwrap") {
      const message = "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted";
      return actual.spawn(process.execPath, ["-e", `process.stderr.write(${JSON.stringify(`${message}\n`)}); process.exit(1);`], options);
    }
    return actual.spawn(file, [...args], options);
  }) as typeof actual.spawn;
  const childProcess = { ...actual, execFile, spawn };
  return { ...childProcess, default: childProcess };
});

vi.mock("./orchestration-script-launcher-docker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./orchestration-script-launcher-docker.js")>()),
  probeDockerOrchestrationLauncher: async (options: { readonly workspaceRoot?: string }) => {
    fake.dockerCalls += 1;
    fake.workspaceRoot = options.workspaceRoot;
    return fake.docker;
  }
}));

const load = () => import("./orchestration-script-launcher.js");

const fakeDocker: OrchestrationLauncher = {
  kind: "docker",
  enforcement: { cpuSeconds: "fake", addressSpaceBytes: "fake", openFiles: "fake", processes: "fake", memoryBytes: "fake" },
  command: () => ({ file: "/usr/bin/docker", args: [], env: {} })
};

const CHILD_FLAGS = [
  "--permission",
  "--disallow-code-generation-from-strings",
  "--disable-proto=throw",
  "--experimental-vm-modules",
  "--frozen-intrinsics",
  "--jitless",
  "--max-old-space-size=96"
] as const;

const SPEC: OrchestrationLaunchSpec = { nodeArgs: CHILD_FLAGS, bootstrapSource: "/* bootstrap constant */", limits: ORCHESTRATION_CHILD_OS_LIMITS };
const REPO = path.resolve(import.meta.dirname, "../../../..");
const READ_WRITE_OPS = ["--bind", "--bind-try", "--dev-bind", "--dev-bind-try", "--bind-fd", "--tmpfs", "--setenv", "--share-net", "--file", "--bind-data"];
const systemHas = (name: string): boolean => ["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin", "/sbin"].some((dir) => existsSync(path.join(dir, name)));
const userNamespacesRestricted = (): boolean => {
  try {
    return readFileSync(APPARMOR_USERNS_SETTING, "utf8").trim() === "1";
  } catch {
    return false;
  }
};

let platform: PropertyDescriptor | undefined;
beforeEach(() => {
  platform = Object.getOwnPropertyDescriptor(process, "platform");
  fake.hidden.clear();
  fake.bwrapProbe = undefined;
  fake.allowUserNamespaces = false;
  fake.failBwrap = false;
  fake.spawns.length = 0;
  fake.docker = { ok: false, message: "docker (mocked) is not installed" };
  fake.dockerCalls = 0;
  fake.workspaceRoot = undefined;
});
afterEach(() => {
  if (platform !== undefined) Object.defineProperty(process, "platform", platform);
});

describe("findOrchestrationExecutable", () => {
  it("searches the fixed system dirs only", async () => {
    const { findOrchestrationExecutable, ORCHESTRATION_SYSTEM_EXECUTABLE_DIRS } = await load();
    expect(ORCHESTRATION_SYSTEM_EXECUTABLE_DIRS).toEqual(["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin", "/sbin"]);
    const sh = findOrchestrationExecutable("sh");
    expect(sh === "/usr/bin/sh" || sh === "/bin/sh").toBe(true);
    expect(findOrchestrationExecutable("../bin/sh")).toBeUndefined();
    expect(findOrchestrationExecutable("/bin/sh")).toBeUndefined();
    expect(findOrchestrationExecutable("")).toBeUndefined();
    const node = findOrchestrationExecutable("node");
    if (node !== undefined) expect(["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin", "/sbin"]).toContain(path.dirname(node));
  });

  it("does not find a hidden executable", async () => {
    const { findOrchestrationExecutable } = await load();
    fake.hidden.add("sh");
    expect(findOrchestrationExecutable("sh")).toBeUndefined();
  });
});

describe("bubblewrap launcher argv", () => {
  it("is exactly the C6 flags, read-only file binds, the seccomp fd, prlimit and env -i inside the sandbox, then node -e bootstrap", async () => {
    const { bwrapOrchestrationLauncher, orchestrationBwrapSeccompProgram } = await load();
    const launcher = bwrapOrchestrationLauncher({
      bwrap: "/usr/bin/bwrap",
      node: "/opt/node/bin/node",
      prlimit: "/usr/bin/prlimit",
      binds: [
        { source: "/usr/bin/prlimit", target: "/usr/bin/prlimit" },
        { source: "/usr/bin/env", target: "/omega/env" },
        { source: "/usr/lib/x86_64-linux-gnu/libc.so.6", target: "/lib/x86_64-linux-gnu/libc.so.6" },
        { source: "/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2", target: "/lib64/ld-linux-x86-64.so.2" },
        { source: "/etc/ld.so.cache", target: "/etc/ld.so.cache" }
      ]
    });
    const command = launcher.command({ nodeArgs: ["--permission", "--jitless"], bootstrapSource: "BOOT", limits: { cpuSeconds: 60, addressSpaceBytes: 536870912, openFiles: 32, processes: 7, memoryBytes: 268435456 } });
    expect(launcher.kind).toBe("bwrap");
    expect(command.file).toBe("/usr/bin/bwrap");
    expect(command.env).toEqual({});
    expect(command.args).toEqual([
      "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--as-pid-1", "--clearenv", "--cap-drop", "ALL",
      "--ro-bind", "/usr/bin/prlimit", "/usr/bin/prlimit",
      "--ro-bind", "/usr/bin/env", "/omega/env",
      "--ro-bind", "/usr/lib/x86_64-linux-gnu/libc.so.6", "/lib/x86_64-linux-gnu/libc.so.6",
      "--ro-bind", "/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2", "/lib64/ld-linux-x86-64.so.2",
      "--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache",
      "--ro-bind", "/opt/node/bin/node", "/omega/node",
      "--proc", "/proc", "--dev", "/dev", "--remount-ro", "/dev", "--remount-ro", "/", "--chdir", "/",
      "--seccomp", "3",
      "--", "/usr/bin/prlimit", "--cpu=60", "--as=536870912", "--nofile=32", "--nproc=7", "--core=0", "--",
      "/omega/env", "-i", "/omega/node", "--permission", "--jitless", "-e", "BOOT"
    ]);
    expect(Object.keys(launcher.enforcement).sort()).toEqual(["addressSpaceBytes", "cpuSeconds", "memoryBytes", "openFiles", "processes"]);
    expect(launcher.enforcement.processes).toMatch(/seccomp/u);
    expect(command.extraInput?.fd).toBe(3);
    expect(Buffer.from(command.extraInput?.bytes ?? [])).toEqual(orchestrationBwrapSeccompProgram(process.arch));
    const arm = bwrapOrchestrationLauncher({ bwrap: "/usr/bin/bwrap", node: "/opt/node", prlimit: "/usr/bin/prlimit", binds: [] }, "arm64").command(SPEC);
    expect(Buffer.from(arm.extraInput?.bytes ?? [])).toEqual(orchestrationBwrapSeccompProgram("arm64"));
    expect(() => bwrapOrchestrationLauncher({ bwrap: "/usr/bin/bwrap", node: "/opt/node", prlimit: "/usr/bin/prlimit", binds: [] }, "ia32").command(SPEC)).toThrow(/x64 and arm64/u);
  });

  it("refuses a limit that is not a positive integer and a node arg that is not a flag", async () => {
    const { bwrapOrchestrationLauncher } = await load();
    const launcher = bwrapOrchestrationLauncher({ bwrap: "/usr/bin/bwrap", node: "/opt/node", prlimit: "/usr/bin/prlimit", binds: [] });
    expect(() => launcher.command({ ...SPEC, limits: { ...SPEC.limits, processes: 0 } })).toThrow(/processes must be a positive integer/u);
    expect(() => launcher.command({ ...SPEC, limits: { ...SPEC.limits, cpuSeconds: 1.5 } })).toThrow(/cpuSeconds/u);
    expect(() => launcher.command({ ...SPEC, nodeArgs: ["-e", "1"] })).toThrow(/flags only/u);
    expect(() => launcher.command({ ...SPEC, nodeArgs: ["--eval=1"] })).toThrow(/flags only/u);
    expect(() => launcher.command({ ...SPEC, nodeArgs: ["--"] })).toThrow(/flags only/u);
  });

  it("parses ldd output into the resolved library paths", async () => {
    const { parseOrchestrationLddOutput } = await load();
    const output = [
      "\tlinux-vdso.so.1 (0x00007ffc8a5f1000)",
      "\tlibdl.so.2 => /lib/x86_64-linux-gnu/libdl.so.2 (0x00007cfe9ab8c000)",
      "\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007cfe9a400000)",
      "\t/lib64/ld-linux-x86-64.so.2 (0x00007cfe9aba0000)",
      ""
    ].join("\n");
    expect(parseOrchestrationLddOutput(output)).toEqual(["/lib/x86_64-linux-gnu/libdl.so.2", "/lib/x86_64-linux-gnu/libc.so.6", "/lib64/ld-linux-x86-64.so.2"]);
    expect(() => parseOrchestrationLddOutput("\tlibfoo.so.1 => not found\n")).toThrow(/missing/u);
    expect(() => parseOrchestrationLddOutput("\tlibfoo.so.1 => /lib/../etc/passwd (0x1)\n")).toThrow(/not normal/u);
    expect(() => parseOrchestrationLddOutput("something else\n")).toThrow(/not a library/u);
  });

  it("parses ldd mappings with spaces in absolute library paths", async () => {
    const { parseOrchestrationLddOutput } = await load();
    expect(parseOrchestrationLddOutput("\tlibc.so.6 => /opt/Node Runtime/lib/libc.so.6 (0x1234)\n"))
      .toEqual(["/opt/Node Runtime/lib/libc.so.6"]);
    expect(parseOrchestrationLddOutput("\tlibc.so.6 => /opt/Node (0x1234) Runtime/lib/libc.so.6 (0x5678)\n"))
      .toEqual(["/opt/Node (0x1234) Runtime/lib/libc.so.6"]);
  });

  it.each([
    "libc.so.6 => opt/Node Runtime/lib/libc.so.6 (0x1234)",
    "libc.so.6 => /opt/Node Runtime/lib/libc.so.6",
    "libc.so.6 => /opt/Node Runtime/lib/libc.so.6 (0xzzzz)",
    "libc.so.6 => /opt/Node Runtime/lib/libc.so.6 (0x1234) unexpected",
    "libc.so.6 => /opt/Node\tRuntime/lib/libc.so.6 (0x1234)"
  ])("rejects malformed ldd mapping %j", async (line) => {
    const { parseOrchestrationLddOutput } = await load();
    expect(() => parseOrchestrationLddOutput(`\t${line}\n`)).toThrow(/not a library/u);
  });

  it.runIf(process.platform === "linux" && systemHas("bwrap") && systemHas("prlimit") && systemHas("ldd"))(
    "binds only regular files read-only on this machine: no $HOME, repo, cwd or temp dir, and prlimit values from the limits",
    async () => {
      const { resolveOrchestrationBwrapLayout, bwrapOrchestrationLauncher, ORCHESTRATION_BWRAP_NODE_PATH } = await load();
      const resolved = await resolveOrchestrationBwrapLayout();
      if (!resolved.ok) throw new Error(resolved.message);
      const command = bwrapOrchestrationLauncher(resolved.layout).command(SPEC);
      const args = command.args;
      const split = args.indexOf("--");
      const outer = args.slice(0, split);
      const inner = args.slice(split + 1);
      for (const flag of ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"]) expect(outer).toContain(flag);
      for (const op of READ_WRITE_OPS) expect(outer).not.toContain(op);
      expect(outer.filter((arg) => arg.startsWith("--") && !["--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--as-pid-1", "--clearenv", "--cap-drop", "--ro-bind", "--proc", "--dev", "--remount-ro", "--chdir", "--seccomp"].includes(arg))).toEqual([]);
      expect(outer.slice(-2)).toEqual(["--seccomp", "3"]);
      expect(command.extraInput?.fd).toBe(3);
      const sources: string[] = [];
      const targets: string[] = [];
      outer.forEach((arg, index) => {
        if (arg !== "--ro-bind") return;
        sources.push(outer[index + 1] ?? "");
        targets.push(outer[index + 2] ?? "");
      });
      expect(sources.length).toBeGreaterThan(2);
      const home = homedir();
      const realNode = resolved.layout.node;
      for (const source of sources) {
        expect(statSync(source).isFile(), source).toBe(true);
        for (const dir of [home, REPO, process.cwd(), tmpdir(), "/tmp", "/var/tmp"]) expect(source === dir || (source.startsWith(`${dir}/`) && source !== realNode), `${source} under ${dir}`).toBe(false);
      }
      for (const target of targets) expect(target === home || target.startsWith(`${home}/`) || target.startsWith(`${REPO}/`) || target.startsWith("/tmp")).toBe(false);
      expect(targets).toContain(ORCHESTRATION_BWRAP_NODE_PATH);
      expect(path.basename(sources[targets.indexOf("/omega/env")] ?? "")).toBe("env");
      expect(inner).toEqual([
        resolved.layout.prlimit,
        `--cpu=${ORCHESTRATION_CHILD_OS_LIMITS.cpuSeconds}`,
        `--as=${ORCHESTRATION_CHILD_OS_LIMITS.addressSpaceBytes}`,
        `--nofile=${ORCHESTRATION_CHILD_OS_LIMITS.openFiles}`,
        `--nproc=${ORCHESTRATION_CHILD_OS_LIMITS.processes}`,
        "--core=0",
        "--",
        "/omega/env",
        "-i",
        ORCHESTRATION_BWRAP_NODE_PATH,
        ...CHILD_FLAGS,
        "-e",
        SPEC.bootstrapSource
      ]);
      expect(command.env).toEqual({});
      expect(args.filter((arg) => arg === SPEC.bootstrapSource)).toHaveLength(1);
      expect(bwrapOrchestrationLauncher(resolved.layout).command(SPEC)).toEqual(command);
    }
  );

  const bwrapUserNamespaceAllowed = process.platform === "linux" && !userNamespacesRestricted() && systemHas("prlimit") && systemHas("ldd") &&
    ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap", "/usr/sbin/bwrap", "/sbin/bwrap"].some((bwrap) =>
      existsSync(bwrap) && childProcess.spawnSync(bwrap, ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "/bin/true"], {
        env: {}, stdio: "ignore", timeout: 20_000
      }).status === 0
    );

  it.runIf(bwrapUserNamespaceAllowed)("passes its real probe with no environment even when bubblewrap adds PWD", async () => {
    const { probeBwrapOrchestrationLauncher } = await load();
    const probe = await probeBwrapOrchestrationLauncher();
    expect(probe.ok, probe.ok ? "" : probe.message).toBe(true);
  }, 20_000);

  it.runIf(process.platform === "linux" && systemHas("bwrap") && systemHas("prlimit") && systemHas("ldd") && userNamespacesRestricted())(
    "fails its real probe where AppArmor restricts unprivileged user namespaces (this VM)",
    async () => {
      const { probeBwrapOrchestrationLauncher } = await load();
      const started = performance.now();
      const probe = await probeBwrapOrchestrationLauncher();
      const elapsedMs = Math.round(performance.now() - started);
      expect(probe.ok).toBe(false);
      if (probe.ok) return;
      expect(probe.message).toContain("kernel.apparmor_restrict_unprivileged_userns=1");
      expect(fake.spawns).toEqual([]);
      console.info(`bwrap probe on this machine: ${probe.message} (${elapsedMs} ms)`);
    },
    20_000
  );
});

/** A launcher that runs node with no OS layer and an empty env; `extraFlags` stand in for a layer that refuses reads. */
const plainNodeLauncher = (extraFlags: readonly string[], seen: OrchestrationLaunchSpec[]): OrchestrationLauncher => ({
  kind: "bwrap",
  enforcement: { cpuSeconds: "test", addressSpaceBytes: "test", openFiles: "test", processes: "test", memoryBytes: "test" },
  command: (spec) => {
    seen.push(spec);
    return { file: process.execPath, args: [...extraFlags, ...spec.nodeArgs, "-e", spec.bootstrapSource], env: {} };
  }
});

describe("probeOrchestrationLauncher", () => {
  it("fails a launcher whose child has an empty env but can read the host home directory it is sent over stdin", async () => {
    const { probeOrchestrationLauncher } = await load();
    const seen: OrchestrationLaunchSpec[] = [];
    const probe = await probeOrchestrationLauncher(plainNodeLauncher([], seen));
    expect(probe.ok).toBe(false);
    if (probe.ok) return;
    expect(probe.message).toMatch(/"home":"read"/u);
    expect(seen).toHaveLength(1);
  }, 20_000);

  it("passes a launcher whose layer refuses the home read, with permissive node flags and the home path off argv", async () => {
    const { probeOrchestrationLauncher } = await load();
    const seen: OrchestrationLaunchSpec[] = [];
    const launcher = plainNodeLauncher(["--permission"], seen);
    const probe = await probeOrchestrationLauncher(launcher);
    expect(probe).toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    const spec = seen[0];
    if (spec === undefined) return;
    expect(spec.nodeArgs).not.toContain("--permission");
    expect(spec.nodeArgs.some((flag) => flag.startsWith("--allow-"))).toBe(false);
    const home = realpathSync(homedir());
    const argv = launcher.command(spec).args;
    expect(argv.some((arg) => arg.includes(home))).toBe(false);
    expect(spec.bootstrapSource).not.toContain(home);
  }, 20_000);
});

describe("resolveOrchestrationLauncher", () => {
  const fixture = async (appArmor: string | Error) => {
    const launcher = await load();
    Object.defineProperty(process, "platform", { value: "linux" });
    fake.bwrapProbe = { appArmor, stdout: launcher.ORCHESTRATION_LAUNCHER_PROBE_OUTPUT };
    fake.docker = { ok: true, launcher: fakeDocker };
    return launcher.resolveOrchestrationLauncher;
  };
  const appArmorReadError = (code: string): Error => Object.assign(new Error(`${code}: ${APPARMOR_USERNS_SETTING}`), { code });

  it.each(["EACCES", "EIO"])("skips bubblewrap when the AppArmor setting is unreadable (%s)", async (code) => {
    const resolveOrchestrationLauncher = await fixture(appArmorReadError(code));
    expect(await resolveOrchestrationLauncher()).toMatchObject({ ok: true, launcher: { kind: "docker" } });
    expect(fake.spawns).toEqual([]);
    expect(fake.dockerCalls).toBe(1);
  });

  it("gives the container CLI's check the folder the script tool works in", async () => {
    await fixture(appArmorReadError("EACCES"));
    fake.docker = { ok: false, message: "Docker is unavailable in this fixture" };
    const tool = buildScriptTool({ host: createChildProcessInterpreterHost(), permissionMode: () => "full-access" });
    const context = { sandbox: fixtureSandbox("/work/project"), runId: "run", input: {} };
    await Promise.resolve(tool.execute({ script: "return 42;" }, context as never)).catch(() => undefined);
    expect(fake).toMatchObject({ dockerCalls: 1, workspaceRoot: "/work/project" });
  });

  it("names the unreadable AppArmor setting when Docker is also unavailable", async () => {
    await fixture(appArmorReadError("EACCES"));
    fake.docker = { ok: false, message: "Docker is unavailable in this fixture" };
    const host = createChildProcessInterpreterHost();
    const outcome = host.open({ script: "return 42;", args: null, limits: resolveOrchestrationScriptLimits({}), roster: [] })
      .then((session) => { session.dispose(); });
    await expect(outcome).rejects.toMatchObject({
      code: "sandbox_unavailable",
      message: expect.stringMatching(/cannot read kernel\.apparmor_restrict_unprivileged_userns.*Docker/u)
    });
    expect(fake.spawns).toEqual([]);
  });

  it("selects Docker without probing bubblewrap when AppArmor restricts user namespaces", async () => {
    const resolveOrchestrationLauncher = await fixture("1\n");
    expect(await resolveOrchestrationLauncher()).toMatchObject({ ok: true, launcher: { kind: "docker" } });
    expect(fake.spawns).toEqual([]);
    expect(fake.dockerCalls).toBe(1);
  });

  it("probes bubblewrap when the AppArmor setting is absent (ENOENT)", async () => {
    const resolveOrchestrationLauncher = await fixture(appArmorReadError("ENOENT"));
    expect(await resolveOrchestrationLauncher()).toMatchObject({ ok: true, launcher: { kind: "bwrap" } });
    expect(fake.spawns.map(({ file }) => file)).toEqual(["/usr/bin/bwrap"]);
    expect(fake.dockerCalls).toBe(0);
  }, 20_000);

  it.runIf(process.platform === "linux" && userNamespacesRestricted())(
    "ITEM 6: reports the real AppArmor host restriction without starting an unconfined child",
    async () => {
      // The Docker probe is unavailable in this fixture; the bwrap path reads the actual host state.
      const host = createChildProcessInterpreterHost();
      const setting = /kernel\.apparmor_restrict_unprivileged_userns/u;
      const probe = await probeBwrapOrchestrationLauncher();
      const outcome = await host.open({
        script: "return 42;", args: null, limits: resolveOrchestrationScriptLimits({}), roster: []
      }).then((session) => {
        session.dispose();
        return { code: "unexpected_session" };
      }, (error: unknown) => error);
      expect.soft(probe).toMatchObject({ ok: false, message: expect.stringMatching(setting) });
      expect.soft(outcome).toMatchObject({ code: "sandbox_unavailable" });
      expect.soft(outcome instanceof Error ? outcome.message : String(outcome)).toMatch(setting);
      expect(fake.spawns.filter(({ file, args }) => path.basename(file) !== "bwrap" || !args.includes("--unshare-all"))).toEqual([]);
    }
  );

  it("falls to docker when the bwrap probe fails, after probing the full confined bwrap command", async () => {
    const { resolveOrchestrationLauncher } = await load();
    Object.defineProperty(process, "platform", { value: "linux" });
    fake.allowUserNamespaces = true;
    fake.failBwrap = true;
    fake.docker = { ok: true, launcher: fakeDocker };
    const choice = await resolveOrchestrationLauncher();
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    expect(choice.launcher).toBe(fakeDocker);
    expect(choice.tried).toHaveLength(2);
    expect(choice.tried[0]).toMatch(/^bwrap: /u);
    expect(choice.tried[1]).toBe("docker: probe passed");
    expect(fake.dockerCalls).toBe(1);
    if (systemHas("bwrap") && systemHas("prlimit") && systemHas("ldd")) {
      expect(choice.tried[0]).toMatch(/RTM_NEWADDR/u);
      const bwrapSpawns = fake.spawns.filter((call) => path.basename(call.file) === "bwrap");
      expect(bwrapSpawns).toHaveLength(1);
      for (const flag of ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"]) expect(bwrapSpawns[0]?.args).toContain(flag);
    }
  }, 20_000);

  it("refuses on linux when bwrap is hidden and docker is unavailable, naming what to install", async () => {
    const { resolveOrchestrationLauncher } = await load();
    Object.defineProperty(process, "platform", { value: "linux" });
    fake.allowUserNamespaces = true;
    fake.hidden.add("bwrap");
    fake.docker = { ok: false, message: `docker is not installed; run docker pull ${IMAGE}` };
    const choice = await resolveOrchestrationLauncher();
    expect(choice.ok).toBe(false);
    if (choice.ok) return;
    expect(choice.message).toContain("Install bubblewrap (bwrap) and util-linux prlimit");
    expect(choice.message).toContain(`docker pull ${IMAGE}`);
    expect(choice.tried).toEqual([
      "bwrap: bubblewrap (bwrap) is not installed in /usr/bin, /bin, /usr/local/bin, /usr/sbin, /sbin",
      `docker/podman: docker is not installed; run docker pull ${IMAGE}`
    ]);
    expect(fake.spawns).toEqual([]);
    expect(fake.dockerCalls).toBe(1);
  });

  it("refuses a docker probe result that is not a docker launcher", async () => {
    const { resolveOrchestrationLauncher } = await load();
    Object.defineProperty(process, "platform", { value: "linux" });
    fake.hidden.add("bwrap");
    fake.docker = { ok: true, launcher: { ...fakeDocker, kind: "sandbox-exec" } };
    const choice = await resolveOrchestrationLauncher();
    expect(choice.ok).toBe(false);
  });

  it("refuses on darwin with the option (b) message and spawns nothing", async () => {
    const { resolveOrchestrationLauncher } = await load();
    Object.defineProperty(process, "platform", { value: "darwin" });
    fake.docker = { ok: true, launcher: fakeDocker };
    const choice = await resolveOrchestrationLauncher();
    expect(choice).toEqual({ ok: false, message: "orchestration scripts need a runtime-proven macOS sandbox; not available in this build", tried: [] });
    expect(fake.spawns).toEqual([]);
    expect(fake.dockerCalls).toBe(0);
  });

  it("refuses on win32 and other platforms and spawns nothing", async () => {
    const { resolveOrchestrationLauncher } = await load();
    fake.docker = { ok: true, launcher: fakeDocker };
    for (const value of ["win32", "freebsd"]) {
      Object.defineProperty(process, "platform", { value });
      const choice = await resolveOrchestrationLauncher();
      expect(choice.ok).toBe(false);
    }
    expect(fake.spawns).toEqual([]);
    expect(fake.dockerCalls).toBe(0);
  });
});

describe("spawnOrchestrationLaunch", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const emptyDir = (): string => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-launcher-test-"));
    dirs.push(dir);
    return dir;
  };
  const run = (child: childProcess.ChildProcessWithoutNullStreams): Promise<string> => new Promise((resolve, reject) => {
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    child.on("error", reject);
    child.on("close", () => resolve(out));
    child.stdin.end();
  });

  it.runIf(process.platform === "linux")("gives the child fds 0-2 only and the command env only", async () => {
    const { spawnOrchestrationLaunch } = await load();
    const fds = await run(spawnOrchestrationLaunch({ file: "/bin/sh", args: ["-c", "ls /proc/$$/fd"], env: {} }, emptyDir()));
    expect(fds.trim().split("\n")).toEqual(["0", "1", "2"]);
    const env = await run(spawnOrchestrationLaunch({ file: process.execPath, args: ["-e", "process.stdout.write(JSON.stringify(process.env))"], env: {} }, emptyDir()));
    expect(JSON.parse(env)).toEqual({});
  });

  it.runIf(process.platform === "linux")("writes extraInput to fd 3 and ends it, and a child that does not read it is not an error", async () => {
    const { spawnOrchestrationLaunch } = await load();
    const bytes = Buffer.from([0, 1, 2, 0xfe, 0xff, 0x41]);
    const out = await run(spawnOrchestrationLaunch({ file: "/bin/sh", args: ["-c", "ls /proc/$$/fd | tr '\\n' ' '; echo; od -An -v -tx1 <&3 | tr -d ' \\n'"], env: {}, extraInput: { fd: 3, bytes } }, emptyDir()));
    const [fds, hex] = out.split("\n");
    expect(fds?.trim().split(" ")).toEqual(["0", "1", "2", "3"]);
    expect(hex).toBe(bytes.toString("hex"));
    const large = Buffer.alloc(1024 * 1024, 7);
    const child = spawnOrchestrationLaunch({ file: "/bin/true", args: [], env: {}, extraInput: { fd: 3, bytes: large } }, emptyDir());
    await run(child);
    expect(child.exitCode).toBe(0);
  });

  it("refuses a relative file, a cwd that is not empty and a cwd that is not 0700, spawning nothing", async () => {
    const { spawnOrchestrationLaunch } = await load();
    expect(() => spawnOrchestrationLaunch({ file: "sh", args: [], env: {} }, emptyDir())).toThrow(/not absolute/u);
    const full = emptyDir();
    writeFileSync(path.join(full, "x"), "x");
    expect(() => spawnOrchestrationLaunch({ file: "/bin/sh", args: [], env: {} }, full)).toThrow(/not empty/u);
    const open = emptyDir();
    chmodSync(open, 0o755);
    expect(() => spawnOrchestrationLaunch({ file: "/bin/sh", args: [], env: {} }, open)).toThrow(/0700/u);
    const extraInput = { fd: 4, bytes: Buffer.from("x") } as unknown as { fd: 3; bytes: Buffer };
    expect(() => spawnOrchestrationLaunch({ file: "/bin/sh", args: [], env: {}, extraInput }, emptyDir())).toThrow(/extra launch fd must be 3/u);
    expect(fake.spawns).toEqual([]);
  });
});

/**
 * RLIMIT_NPROC as the bwrap launcher sets it: prlimit inside a fresh user namespace, where the count starts at 0.
 * `unshare --user` stands in for bwrap here, because this VM lets an unprivileged process create a user namespace
 * but not configure its network, which bwrap needs.
 */
describe.runIf(process.platform === "linux" && systemHas("unshare") && systemHas("prlimit"))("RLIMIT_NPROC in a fresh user namespace", () => {
  const unshare = ["/usr/bin/unshare", "/bin/unshare"].find((file) => existsSync(file)) ?? "/usr/bin/unshare";
  const prlimit = ["/usr/bin/prlimit", "/bin/prlimit"].find((file) => existsSync(file)) ?? "/usr/bin/prlimit";
  const probeSource =
    'const { spawnSync } = require("node:child_process");' +
    'const r = spawnSync("/bin/true");' +
    'process.stdout.write(JSON.stringify({ tasks: require("node:fs").readdirSync("/proc/self/task").length, spawn: r.error ? r.error.code : "spawned" }) + "\\n");';
  const runUnderNproc = (nproc: number, outerPrlimit = false, timeoutMs = 8000): { readonly status: number | null; readonly signal: string | null; readonly stdout: string } => {
    const nodeArgs = [...CHILD_FLAGS.filter((flag) => flag !== "--permission"), "-e", probeSource];
    const args = outerPrlimit
      ? [prlimit, `--nproc=${nproc}`, "--", unshare, "--user", "--", process.execPath, ...nodeArgs]
      : [unshare, "--user", "--", prlimit, `--nproc=${nproc}`, "--", process.execPath, ...nodeArgs];
    const result = childProcess.spawnSync(args[0] ?? "", args.slice(1), { env: {}, input: "", encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" });
    return { status: result.status, signal: result.signal, stdout: result.stdout };
  };
  const userNamespaceAllowed = childProcess.spawnSync(unshare, ["--user", "--", "/bin/true"], { env: {} }).status === 0;

  it.runIf(userNamespaceAllowed)("the smallest RLIMIT_NPROC node starts with is measured and is at most the configured value", () => {
    let smallest: number | undefined;
    for (let nproc = ORCHESTRATION_CHILD_OS_LIMITS.processes; nproc >= 1 && runUnderNproc(nproc, false, 4000).status === 0; nproc -= 1) smallest = nproc;
    console.info(`smallest RLIMIT_NPROC node starts with in a fresh user namespace: ${String(smallest)}`);
    expect(smallest).toBeDefined();
    expect(smallest).toBeLessThanOrEqual(ORCHESTRATION_CHILD_OS_LIMITS.processes);
  }, 60_000);

  it.runIf(userNamespaceAllowed)("an RLIMIT_NPROC set outside the namespace counts the user's tasks there, which is why prlimit runs inside", () => {
    const result = runUnderNproc(ORCHESTRATION_CHILD_OS_LIMITS.processes, true);
    expect(result.status).not.toBe(0);
  }, 20_000);
});

/** One `struct sock_filter`. */
interface BpfInstruction {
  readonly code: number;
  readonly jt: number;
  readonly jf: number;
  readonly k: number;
}

const decodeBpf = (bytes: Uint8Array): BpfInstruction[] => {
  const buffer = Buffer.from(bytes);
  expect(buffer.length % 8).toBe(0);
  const out: BpfInstruction[] = [];
  for (let at = 0; at < buffer.length; at += 8) out.push({ code: buffer.readUInt16LE(at), jt: buffer.readUInt8(at + 2), jf: buffer.readUInt8(at + 3), k: buffer.readUInt32LE(at + 4) });
  return out;
};

const hex = (value: number): string => `0x${value.toString(16).padStart(8, "0")}`;
const RET_NAMES: Readonly<Record<number, string>> = { 0x8000_0000: "KILL_PROCESS", 0x7fff_0000: "ALLOW", 0x0005_0001: "ERRNO(EPERM)", 0x0005_0026: "ERRNO(ENOSYS)" };
const DATA_NAMES: Readonly<Record<number, string>> = { 0: "nr", 4: "arch", 16: "args[0] low 32", 24: "args[1] low 32", 32: "args[2] low 32" };

/** A listing of a seccomp program, one line per instruction, with the call name of each compared number. */
const disassembleBpf = (bytes: Uint8Array, names: ReadonlyMap<number, string>): string[] =>
  decodeBpf(bytes).map((insn, pc) => {
    const at = String(pc).padStart(3, "0");
    const target = (offset: number): string => String(pc + 1 + offset).padStart(3, "0");
    switch (insn.code) {
      case 0x20:
        return `${at}: ld  [${insn.k}]                      ; ${DATA_NAMES[insn.k] ?? "?"}`;
      case 0x54:
        return `${at}: and #${hex(insn.k)}`;
      case 0x15:
      case 0x35: {
        const op = insn.code === 0x15 ? "jeq" : "jge";
        const name = names.get(insn.k);
        return `${at}: ${op} #${hex(insn.k)} jt ${target(insn.jt)} jf ${target(insn.jf)}${name !== undefined ? `  ; ${name}` : ""}`;
      }
      case 0x06:
        return `${at}: ret #${hex(insn.k)}                ; ${RET_NAMES[insn.k] ?? "?"}`;
      default:
        return `${at}: unknown code ${insn.code}`;
    }
  });

/** Runs a classic BPF seccomp program the way the kernel does, on one call. Only the opcodes the generator uses. */
const runBpf = (bytes: Uint8Array, data: { readonly nr: number; readonly arch: number; readonly arg0: number; readonly arg1?: number; readonly arg2?: number }): number => {
  const program = decodeBpf(bytes);
  let acc = 0;
  for (let pc = 0; pc < program.length; pc += 1) {
    const insn = program[pc];
    if (insn === undefined) break;
    switch (insn.code) {
      case 0x20:
        acc = insn.k === 0 ? data.nr : insn.k === 4 ? data.arch : insn.k === 16 ? data.arg0 >>> 0 : insn.k === 20 ? Math.floor(data.arg0 / 2 ** 32) >>> 0 : insn.k === 24 ? (data.arg1 ?? 0) >>> 0 : insn.k === 32 ? (data.arg2 ?? 0) >>> 0 : Number.NaN;
        break;
      case 0x54:
        acc = (acc & insn.k) >>> 0;
        break;
      case 0x15:
        pc += acc === insn.k ? insn.jt : insn.jf;
        break;
      case 0x35:
        pc += acc >= insn.k ? insn.jt : insn.jf;
        break;
      case 0x06:
        return insn.k;
      default:
        throw new Error(`unknown BPF code ${insn.code} at ${pc}`);
    }
  }
  throw new Error("the program fell off its end");
};

const KILL = 0x8000_0000;
const ALLOW = 0x7fff_0000;
const ERRNO_EPERM = 0x0005_0001;
const ERRNO_ENOSYS = 0x0005_0026;
const ARCHES = { x64: { audit: 0xc000_003e, clone: 56, clone3: 435, allowed: { read: 0, write: 1, mmap: 9, execve: 59, futex: 202, getpid: 39, prlimit64: 302, getrandom: 318 } }, arm64: { audit: 0xc000_00b7, clone: 220, clone3: 435, allowed: { read: 63, write: 64, mmap: 222, execve: 221, futex: 98, getpid: 172, prlimit64: 261, getrandom: 278 } } } as const;
const CLONE_VM = 0x100;
const CLONE_FS = 0x200;
const CLONE_FILES = 0x400;
const CLONE_SIGHAND = 0x800;
const CLONE_THREAD = 0x1_0000;
const CLONE_SYSVSEM = 0x4_0000;
const CLONE_SETTLS = 0x8_0000;
const CLONE_PARENT_SETTID = 0x10_0000;
const CLONE_CHILD_CLEARTID = 0x20_0000;
const CLONE_CHILD_SETTID = 0x100_0000;
const CLONE_NEWUSER = 0x1000_0000;
const CLONE_NEWNET = 0x4000_0000;
const CLONE_VFORK = 0x4000;
const SIGCHLD = 17;
/** The flags glibc's pthread_create passes to clone. */
const PTHREAD_CLONE_FLAGS = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM | CLONE_SETTLS | CLONE_PARENT_SETTID | CLONE_CHILD_CLEARTID;

/** Linux syscall numbers for the Docker deny inventory, including the explicit credential and scheduler cases. */
const DOCKER_DENY_SYSCALLS = [
  ["accept", 43, 202],   ["accept4", 288, 242],   ["acct", 163, 89],
  ["add_key", 248, 217],   ["bind", 49, 200],   ["bpf", 321, 280],
  ["capset", 126, 91],   ["chmod", 90, undefined],   ["chown", 92, undefined],
  ["chroot", 161, 51],   ["clone3", 435, 435],   ["connect", 42, 203],
  ["delete_module", 176, 106],   ["execveat", 322, 281],   ["fanotify_init", 300, 262],
  ["fchmod", 91, 52],   ["fchmodat", 268, 53],   ["fchown", 93, 55],
  ["fchownat", 260, 54],   ["finit_module", 313, 273],   ["fork", 57, undefined],
  ["fsconfig", 431, 431],   ["fsetxattr", 190, 7],   ["fsmount", 432, 432],
  ["fsopen", 430, 430],   ["fspick", 433, 433],   ["ftruncate", 77, 46],
  ["getpeername", 52, 205],   ["getsockname", 51, 204],   ["getsockopt", 55, 209],
  ["init_module", 175, 105],   ["inotify_init1", 294, 26],   ["io_uring_enter", 426, 426],
  ["io_uring_register", 427, 427],   ["io_uring_setup", 425, 425],   ["kcmp", 312, 272],
  ["kexec_file_load", 320, 294],   ["kexec_load", 246, 104],   ["keyctl", 250, 219],
  ["lchown", 94, undefined],   ["link", 86, undefined],   ["linkat", 265, 37],
  ["listen", 50, 201],   ["lsetxattr", 189, 6],   ["memfd_create", 319, 279],
  ["memfd_secret", 447, 447],   ["mkdir", 83, undefined],   ["mkdirat", 258, 34],
  ["mknod", 133, undefined],   ["mknodat", 259, 33],   ["modify_ldt", 154, undefined],
  ["mount", 165, 40],   ["mount_setattr", 442, 442],   ["move_mount", 429, 429],
  ["msgctl", 71, 187],   ["msgget", 68, 186],   ["msgrcv", 70, 188],
  ["msgsnd", 69, 189],   ["name_to_handle_at", 303, 264],   ["open_by_handle_at", 304, 265],
  ["open_tree", 428, 428],   ["perf_event_open", 298, 241],   ["personality", 135, 92],
  ["pidfd_getfd", 438, 438],   ["pidfd_open", 434, 434],   ["pidfd_send_signal", 424, 424],
  ["pivot_root", 155, 41],   ["process_vm_readv", 310, 270],   ["process_vm_writev", 311, 271],
  ["ptrace", 101, 117],   ["reboot", 169, 142],   ["recvfrom", 45, 207],
  ["recvmmsg", 299, 243],   ["recvmsg", 47, 212],   ["rename", 82, undefined],
  ["renameat", 264, 38],   ["renameat2", 316, 276],   ["request_key", 249, 218],
  ["rmdir", 84, undefined],   ["sched_setaffinity", 203, 122],   ["sched_setattr", 314, 274],
  ["sched_setparam", 142, 118],   ["sched_setscheduler", 144, 119],   ["sendmmsg", 307, 269],
  ["sendmsg", 46, 211],   ["sendto", 44, 206],   ["setfsgid", 123, 152],
  ["setfsuid", 122, 151],   ["setgid", 106, 144],   ["setgroups", 116, 159],
  ["setns", 308, 268],   ["setpriority", 141, 140],   ["setregid", 114, 143],
  ["setresgid", 119, 149],   ["setresuid", 117, 147],   ["setreuid", 113, 145],
  ["setsockopt", 54, 208],   ["setuid", 105, 146],   ["setxattr", 188, 5],
  ["shutdown", 48, 210],   ["socket", 41, 198],   ["socketcall", undefined, undefined],
  ["socketpair", 53, 199],   ["swapoff", 168, 225],   ["swapon", 167, 224],
  ["symlink", 88, undefined],   ["symlinkat", 266, 36],   ["syslog", 103, 116],
  ["truncate", 76, 45],   ["umount2", 166, 39],   ["unlink", 87, undefined],
  ["unlinkat", 263, 35],   ["unshare", 272, 97],   ["userfaultfd", 323, 282],
  ["vfork", 58, undefined],   ["wait4", 61, 260],   ["waitid", 247, 95]
] as const;

describe("the bwrap seccomp program", () => {
  it.each(["x64", "arm64"] as const)("on %s: denies every named Docker denial on the native ABI", async (arch) => {
    const { orchestrationBwrapSeccompProgram } = await load();
    const { ORCHESTRATION_SECCOMP_DENIED } = await import("./orchestration-script-launcher-docker.js");
    const requiredDenials = [
      "modify_ldt", "personality", "setuid", "setgid", "setreuid", "setregid", "setresuid", "setresgid",
      "setfsuid", "setfsgid", "setgroups", "capset", "sched_setattr", "sched_setparam", "sched_setscheduler", "sched_setaffinity"
    ];
    expect(ORCHESTRATION_SECCOMP_DENIED).toEqual(expect.arrayContaining(requiredDenials));
    expect(new Set(DOCKER_DENY_SYSCALLS.map(([name]) => name))).toEqual(new Set(ORCHESTRATION_SECCOMP_DENIED));
    const program = orchestrationBwrapSeccompProgram(arch);
    const incorrect = DOCKER_DENY_SYSCALLS.flatMap(([name, x64, arm64]) => {
      const nr = arch === "x64" ? x64 : arm64;
      if (nr === undefined) return [];
      const expected = name === "clone3" ? ERRNO_ENOSYS : ERRNO_EPERM;
      return runBpf(program, { nr, arch: ARCHES[arch].audit, arg0: 3 }) === expected ? [] : [name];
    });
    expect(incorrect).toEqual([]);

    const call = (nr: number, arg0: number, arg1 = 1, arg2 = 3): number => runBpf(program, { nr, arch: ARCHES[arch].audit, arg0, arg1, arg2 });
    const [getsockname, getsockopt] = arch === "x64" ? [51, 55] : [204, 209];
    for (const fd of [0, 1, 2]) {
      expect(call(getsockname, fd)).toBe(ALLOW);
      expect(call(getsockopt, fd)).toBe(ALLOW);
      expect(call(getsockopt, fd, 1, 4)).toBe(ERRNO_EPERM); // SO_ERROR
      expect(call(getsockopt, fd, 0, 3)).toBe(ERRNO_EPERM); // not SOL_SOCKET
    }
    for (const fd of [-1, 3, 10]) {
      expect(call(getsockname, fd)).toBe(ERRNO_EPERM);
      expect(call(getsockopt, fd)).toBe(ERRNO_EPERM);
    }
  });
  for (const arch of ["x64", "arm64"] as const) {
    it(`on ${arch}: kills another ABI, allows threads, refuses process creation, sockets and the listed calls, allows only the allow-list`, async () => {
      const { orchestrationBwrapSeccompProgram, ORCHESTRATION_BWRAP_SECCOMP_EPERM, ORCHESTRATION_BWRAP_SECCOMP_ALLOW, ORCHESTRATION_SECCOMP_AUDIT_ARCH } = await load();
      const program = orchestrationBwrapSeccompProgram(arch);
      const info = ARCHES[arch];
      expect(ORCHESTRATION_SECCOMP_AUDIT_ARCH[arch]).toBe(info.audit);
      const call = (nr: number, arg0 = 0, audit: number = info.audit): number => runBpf(program, { nr, arch: audit, arg0 });
      // Another ABI: i386 (0x40000003), aarch32 (0x40000028), the other 64-bit arch, and x32 numbers on x86_64.
      for (const audit of [0x4000_0003, 0x4000_0028, arch === "x64" ? 0xc000_00b7 : 0xc000_003e]) expect(call(info.allowed.read, 0, audit)).toBe(KILL);
      if (arch === "x64") for (const nr of [0x4000_0000, 0x4000_0000 + 56, 0x4000_0000 + 41, 0xffff_ffff]) expect(call(nr)).toBe(KILL);
      // clone: a thread is allowed; a process, a vfork, or a thread with a namespace flag is refused.
      expect(call(info.clone, PTHREAD_CLONE_FLAGS)).toBe(ALLOW);
      expect(call(info.clone, PTHREAD_CLONE_FLAGS + 2 ** 32)).toBe(ALLOW);
      expect(call(info.clone, CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID | SIGCHLD)).toBe(ERRNO_EPERM);
      expect(call(info.clone, CLONE_VM | CLONE_VFORK | SIGCHLD)).toBe(ERRNO_EPERM);
      expect(call(info.clone, PTHREAD_CLONE_FLAGS | CLONE_NEWUSER)).toBe(ERRNO_EPERM);
      expect(call(info.clone, PTHREAD_CLONE_FLAGS | CLONE_NEWNET)).toBe(ERRNO_EPERM);
      expect(call(info.clone, 0)).toBe(ERRNO_EPERM);
      expect(call(info.clone3)).toBe(ERRNO_ENOSYS);
      const listed = ORCHESTRATION_BWRAP_SECCOMP_EPERM.flatMap(([name, x64, arm64]) => {
        const nr = arch === "x64" ? x64 : arm64;
        return nr === undefined ? [] : [[name, nr] as const];
      });
      for (const [name, nr] of listed) expect(call(nr), name).toBe(ERRNO_EPERM);
      expect(listed.map(([name]) => name)).toEqual(expect.arrayContaining(["socket", "socketpair", "unshare", "setns", "mount", "ptrace", "bpf", "keyctl", "add_key", "request_key", "userfaultfd", "perf_event_open", "io_uring_setup", "execveat"]));
      if (arch === "x64") expect(listed.map(([name]) => name)).toEqual(expect.arrayContaining(["fork", "vfork"]));
      else expect(listed.map(([name]) => name)).not.toContain("fork");
      const numbers = listed.map(([, nr]) => nr);
      expect(new Set(numbers).size).toBe(numbers.length);
      for (const [name, nr] of Object.entries(info.allowed)) expect(call(nr), name).toBe(ALLOW);
      const [getsockname, getsockopt] = arch === "x64" ? [51, 55] : [204, 209];
      const allowed = new Set(ORCHESTRATION_BWRAP_SECCOMP_ALLOW.flatMap(([, x64, arm64]) => {
        const nr = arch === "x64" ? x64 : arm64;
        return nr === undefined ? [] : [nr];
      }));
      for (const nr of numbers) expect(allowed.has(nr), `nr ${nr}`).toBe(false);
      // Default deny: every call outside the allow-list and the four calls with their own rules fails with EPERM.
      const ownRules = new Set([info.clone, info.clone3, getsockname, getsockopt]);
      for (let nr = 0; nr < 600; nr += 1) if (!ownRules.has(nr)) expect(call(nr), `nr ${nr}`).toBe(allowed.has(nr) ? ALLOW : ERRNO_EPERM);
    });
  }

  /** Numbers from this VM's kernel headers: asm/unistd_64.h (x86_64) and asm-generic/unistd.h (aarch64). */
  const MEMORY_OUTSIDE_RLIMIT_AS = {
    x64: { memfd_create: 319, memfd_secret: 447, shmget: 29, shmat: 30, shmctl: 31, mq_open: 240, mq_unlink: 241, mq_timedsend: 242, mq_timedreceive: 243, mq_notify: 244, mq_getsetattr: 245 },
    arm64: { memfd_create: 279, memfd_secret: 447, shmget: 194, shmat: 196, shmctl: 195, mq_open: 180, mq_unlink: 181, mq_timedsend: 182, mq_timedreceive: 183, mq_notify: 184, mq_getsetattr: 185 }
  } as const;
  for (const arch of ["x64", "arm64"] as const) {
    it(`on ${arch}: refuses memfd, SysV shared memory and POSIX message queues, which hold memory RLIMIT_AS does not count`, async () => {
      const { orchestrationBwrapSeccompProgram, ORCHESTRATION_BWRAP_SECCOMP_EPERM } = await load();
      const program = orchestrationBwrapSeccompProgram(arch);
      for (const [name, nr] of Object.entries(MEMORY_OUTSIDE_RLIMIT_AS[arch])) {
        expect(runBpf(program, { nr, arch: ARCHES[arch].audit, arg0: 0 }), name).toBe(ERRNO_EPERM);
        const listed = ORCHESTRATION_BWRAP_SECCOMP_EPERM.find(([listedName]) => listedName === name);
        expect(listed, name).toBeDefined();
        expect(arch === "x64" ? listed?.[1] : listed?.[2], name).toBe(nr);
      }
    });
  }

  it("denies only calls the Docker profile also leaves out, and covers its process, socket, namespace and kernel-surface denials", async () => {
    const { ORCHESTRATION_BWRAP_SECCOMP_EPERM } = await load();
    const { ORCHESTRATION_SECCOMP_DENIED, ORCHESTRATION_SECCOMP_ALLOWED } = await import("./orchestration-script-launcher-docker.js");
    const names = ORCHESTRATION_BWRAP_SECCOMP_EPERM.map(([name]) => name);
    for (const name of names) expect(ORCHESTRATION_SECCOMP_ALLOWED, name).not.toContain(name);
    // Docker's default seccomp action refuses these calls without listing them as explicit denials.
    expect(names.filter((name) => !ORCHESTRATION_SECCOMP_DENIED.includes(name)).sort()).toEqual([
      "mq_getsetattr", "mq_notify", "mq_open", "mq_timedreceive", "mq_timedsend", "mq_unlink", "open_tree_attr", "semctl", "semget", "semop", "semtimedop", "shmat", "shmctl", "shmdt", "shmget"
    ]);
    for (const name of ["fork", "vfork", "execveat", "socket", "socketpair", "unshare", "setns", "mount", "umount2", "pivot_root", "chroot", "ptrace", "process_vm_readv", "process_vm_writev", "bpf", "perf_event_open", "keyctl", "add_key", "request_key", "userfaultfd", "io_uring_setup", "io_uring_enter", "io_uring_register"]) {
      expect(names, name).toContain(name);
    }
  });

  it("is listed for the record", async () => {
    const { orchestrationBwrapSeccompProgram, ORCHESTRATION_BWRAP_SECCOMP_EPERM, ORCHESTRATION_BWRAP_SECCOMP_ALLOW } = await load();
    for (const arch of ["x64", "arm64"] as const) {
      const names = new Map<number, string>([[ARCHES[arch].clone, "clone"], [ARCHES[arch].clone3, "clone3"], [ARCHES[arch].audit, `AUDIT_ARCH ${arch}`], [0x4000_0000, "x32 bit"]]);
      for (const [name, x64, arm64] of [...ORCHESTRATION_BWRAP_SECCOMP_EPERM, ...ORCHESTRATION_BWRAP_SECCOMP_ALLOW]) {
        const nr = arch === "x64" ? x64 : arm64;
        if (nr !== undefined) names.set(nr, name);
      }
      names.set(arch === "x64" ? 51 : 204, "getsockname (stdio only)");
      names.set(arch === "x64" ? 55 : 209, "getsockopt (stdio socket type only)");
      names.set(0x0001_0000, "CLONE_THREAD");
      const listingNames = [...names.values()];
      for (const name of ["memfd_create", "memfd_secret", "shmget", "shmat", "shmctl", "mq_open", "mq_unlink"]) expect(listingNames, `${arch} ${name}`).toContain(name);
      const listing = disassembleBpf(orchestrationBwrapSeccompProgram(arch), names);
      expect(listing.some((line) => line.includes("unknown"))).toBe(false);
      console.info(`bwrap seccomp program, ${arch} (${listing.length} instructions):\n${listing.join("\n")}`);
    }
  });
});

/**
 * The bwrap seccomp program on this kernel, without bwrap: a python3 harness sets PR_SET_NO_NEW_PRIVS and
 * PR_SET_SECCOMP(SECCOMP_MODE_FILTER) with the generated bytes, as bwrap does before its exec, then execs node. The
 * same harness without a filter is the control.
 */
const python3 = ["/usr/bin/python3", "/bin/python3"].find((file) => existsSync(file));
const SECCOMP_HARNESS = [
  "import ctypes, os, sys",
  "path, node = sys.argv[1], sys.argv[2]",
  "if path:",
  "    data = open(path, 'rb').read()",
  "    class Prog(ctypes.Structure):",
  "        _fields_ = [('len', ctypes.c_ushort), ('filter', ctypes.c_void_p)]",
  "    buf = ctypes.create_string_buffer(data, len(data))",
  "    prog = Prog(len(data) // 8, ctypes.addressof(buf))",
  "    libc = ctypes.CDLL(None, use_errno=True)",
  "    libc.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]",
  "    if libc.prctl(38, 1, 0, 0, 0) != 0: sys.exit('PR_SET_NO_NEW_PRIVS failed: %d' % ctypes.get_errno())",
  "    if libc.prctl(22, 2, ctypes.addressof(prog), 0, 0) != 0: sys.exit('PR_SET_SECCOMP failed: %d' % ctypes.get_errno())",
  "os.execv(node, [node] + sys.argv[3:])"
].join("\n");

/**
 * The same filter set-up, then the calls that hold memory RLIMIT_AS does not count, made from python3 because node
 * has no binding for them: memfd_create, shmget, shmat, shmctl and mq_open through their glibc wrappers, and
 * memfd_secret and mq_unlink as raw calls with the numbers in argv[2] and argv[3] (memfd_secret has no wrapper, and
 * glibc's mq_unlink reports EPERM as EACCES). Each result is "ok" or the errno name; what the control creates it
 * removes.
 */
const SECCOMP_MEMORY_HARNESS = [
  ...SECCOMP_HARNESS.split("\n").slice(0, -1).map((line) => (line === "path, node = sys.argv[1], sys.argv[2]" ? "path, secret_nr, unlink_nr = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])" : line)),
  "import errno, json",
  "lib = ctypes.CDLL(None, use_errno=True)",
  "out = {}",
  "err = lambda: errno.errorcode.get(ctypes.get_errno(), str(ctypes.get_errno()))",
  "try:",
  "    os.close(os.memfd_create('omega-seccomp-test', 0)); out['memfd_create'] = 'ok'",
  "except OSError as e:",
  "    out['memfd_create'] = errno.errorcode.get(e.errno, str(e.errno))",
  "lib.syscall.restype = ctypes.c_long",
  "fd = lib.syscall(ctypes.c_long(secret_nr), ctypes.c_ulong(0))",
  "out['memfd_secret'] = err() if fd < 0 else 'ok'",
  "if fd >= 0: os.close(fd)",
  "lib.shmget.argtypes = [ctypes.c_int, ctypes.c_size_t, ctypes.c_int]",
  "shmid = lib.shmget(0, 1 << 20, 0o1600)",
  "out['shmget'] = err() if shmid < 0 else 'ok'",
  "lib.shmat.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]",
  "lib.shmat.restype = ctypes.c_void_p",
  "addr = lib.shmat(max(shmid, 0), None, 0)",
  "attached = addr is not None and addr != ctypes.c_void_p(-1).value",
  "out['shmat'] = 'ok' if attached else err()",
  "if attached:",
  "    lib.shmdt.argtypes = [ctypes.c_void_p]; lib.shmdt(addr)",
  "lib.shmctl.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]",
  "out['shmctl'] = 'ok' if lib.shmctl(max(shmid, 0), 0, None) == 0 else err()",
  "name = ('/omega-seccomp-test-%d' % os.getpid()).encode()",
  "lib.mq_open.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p]",
  "mq = lib.mq_open(name, os.O_CREAT | os.O_RDWR, 0o600, None)",
  "out['mq_open'] = err() if mq < 0 else 'ok'",
  "if mq >= 0: os.close(mq)",
  "out['mq_unlink'] = 'ok' if lib.syscall(ctypes.c_long(unlink_nr), ctypes.c_char_p(name[1:])) == 0 else err()",
  "print(json.dumps(out, sort_keys=True))"
].join("\n");

describe.runIf(process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64") && python3 !== undefined)("the bwrap seccomp program on this kernel", () => {
  const unshare = ["/usr/bin/unshare", "/bin/unshare"].find((file) => existsSync(file));
  const prlimit = ["/usr/bin/prlimit", "/bin/prlimit"].find((file) => existsSync(file));
  let dir = "";
  let filter = "";
  beforeEach(async () => {
    const { orchestrationBwrapSeccompProgram } = await load();
    dir = mkdtempSync(path.join(tmpdir(), "omega-seccomp-test-"));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    filter = path.join(dir, "filter.bpf");
    writeFileSync(filter, orchestrationBwrapSeccompProgram(), { mode: 0o600 });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Runs node under the harness, optionally behind `unshare --user` and `prlimit --nproc`. */
  const runNode = (
    options: { readonly filtered: boolean; readonly nodeArgs: readonly string[]; readonly source: string; readonly nproc?: number }
  ): { readonly status: number | null; readonly signal: string | null; readonly stdout: string; readonly stderr: string } => {
    const inner = [python3 ?? "", "-I", "-c", SECCOMP_HARNESS, options.filtered ? filter : "", process.execPath, ...options.nodeArgs, "-e", options.source];
    const args = options.nproc === undefined ? inner : [unshare ?? "", "--user", "--", prlimit ?? "", `--nproc=${options.nproc}`, "--", ...inner];
    const result = childProcess.spawnSync(args[0] ?? "", args.slice(1), { env: {}, cwd: dir, input: "", encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL" });
    return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr };
  };

  const VM_SOURCE =
    'const vm = require("node:vm");' +
    'const sum = vm.runInNewContext("let s = 0; for (let i = 0; i < 1000; i += 1) s += i; s", {}, { timeout: 2000 });' +
    'let timeout = "none"; try { vm.runInNewContext("for (;;) {}", {}, { timeout: 50 }); } catch (error) { timeout = error.code; }' +
    'process.stdout.write(JSON.stringify({ sum, timeout }) + "\\n");';
  const ESCAPE_SOURCE =
    'const { spawnSync } = require("node:child_process");' +
    'const out = { tasks: require("node:fs").readdirSync("/proc/self/task").length, spawn: (r => r.error ? r.error.code : "spawned")(spawnSync("/bin/true", { stdio: "ignore" })) };' +
    'const done = () => { if (out.tcp !== undefined && out.udp !== undefined) process.stdout.write(JSON.stringify(out) + "\\n"); };' +
    'const tcp = require("node:net").createConnection({ host: "127.0.0.1", port: 9 });' +
    'tcp.on("error", (error) => { out.tcp = error.code; done(); }); tcp.on("connect", () => { out.tcp = "connected"; tcp.destroy(); done(); });' +
    'const udp = require("node:dgram").createSocket("udp4");' +
    'udp.on("error", (error) => { out.udp = error.code; done(); }); udp.bind(0, "127.0.0.1", () => { out.udp = "bound"; udp.close(); done(); });';
  /** The child flags without --permission, which would refuse child_process before the kernel sees a call. */
  const ESCAPE_FLAGS = CHILD_FLAGS.filter((flag) => flag !== "--permission");
  type Escape = { tasks: number; spawn: string; tcp: string; udp: string };

  it("node starts with the full child flags and runs vm code with a timeout (the watchdog thread)", () => {
    const result = runNode({ filtered: true, nodeArgs: CHILD_FLAGS, source: VM_SOURCE });
    expect(result.stderr.split("\n").filter((line) => line.length > 0 && !/ExperimentalWarning|--trace-warnings|disabling flag --expose_wasm/u.test(line))).toEqual([]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ sum: 499500, timeout: "ERR_SCRIPT_EXECUTION_TIMEOUT" });
  }, 20_000);

  it("refuses spawn, TCP and UDP under the filter, and the same harness without it can spawn (control)", () => {
    const filtered = runNode({ filtered: true, nodeArgs: ESCAPE_FLAGS, source: ESCAPE_SOURCE });
    expect(filtered.status, filtered.stderr).toBe(0);
    const report = JSON.parse(filtered.stdout) as Escape;
    expect(["EPERM", "ENOSYS", "EAGAIN"]).toContain(report.spawn);
    expect(report.tcp).toBe("EPERM");
    expect(report.udp).toBe("EPERM");
    const control = runNode({ filtered: false, nodeArgs: ESCAPE_FLAGS, source: ESCAPE_SOURCE });
    expect(control.status, control.stderr).toBe(0);
    const open = JSON.parse(control.stdout) as Escape;
    expect(open.spawn).toBe("spawned");
    expect(open.tcp).not.toBe("EPERM");
    expect(open.udp).toBe("bound");
    console.info(`seccomp filtered: ${JSON.stringify(report)}; control: ${JSON.stringify(open)}`);
  }, 30_000);

  it("refuses memfd_create, memfd_secret, shmget, shmat, shmctl, mq_open and mq_unlink with EPERM, and the control creates a memfd, a segment and a queue", () => {
    // memfd_secret is 447 on both architectures; mq_unlink is 241 on x86_64 and 181 on aarch64 (kernel headers).
    const run = (filtered: boolean): Record<string, string> => {
      const result = childProcess.spawnSync(python3 ?? "", ["-I", "-c", SECCOMP_MEMORY_HARNESS, filtered ? filter : "", "447", process.arch === "x64" ? "241" : "181"], { env: {}, cwd: dir, input: "", encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL" });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as Record<string, string>;
    };
    const filtered = run(true);
    expect(filtered).toEqual({ memfd_create: "EPERM", memfd_secret: "EPERM", mq_open: "EPERM", mq_unlink: "EPERM", shmat: "EPERM", shmctl: "EPERM", shmget: "EPERM" });
    const control = run(false);
    expect(control).toMatchObject({ memfd_create: "ok", shmget: "ok", shmat: "ok", shmctl: "ok", mq_open: "ok", mq_unlink: "ok" });
    console.info(`seccomp filtered: ${JSON.stringify(filtered)}; control: ${JSON.stringify(control)}`);
  }, 20_000);

  const userNamespaceAllowed =
    unshare !== undefined && prlimit !== undefined && childProcess.spawnSync(unshare, ["--user", "--", "/bin/true"], { env: {} }).status === 0;

  it.runIf(userNamespaceAllowed)(
    `under RLIMIT_NPROC=${ORCHESTRATION_CHILD_OS_LIMITS.processes} in a fresh user namespace node starts, runs a vm timeout and cannot spawn, connect or bind`,
    () => {
      const nproc = ORCHESTRATION_CHILD_OS_LIMITS.processes;
      const vm = runNode({ filtered: true, nodeArgs: CHILD_FLAGS, source: VM_SOURCE, nproc });
      expect(vm.status, vm.stderr).toBe(0);
      expect(JSON.parse(vm.stdout)).toEqual({ sum: 499500, timeout: "ERR_SCRIPT_EXECUTION_TIMEOUT" });
      const filtered = runNode({ filtered: true, nodeArgs: ESCAPE_FLAGS, source: ESCAPE_SOURCE, nproc });
      expect(filtered.status, filtered.stderr).toBe(0);
      const report = JSON.parse(filtered.stdout) as Escape;
      expect(["EPERM", "ENOSYS", "EAGAIN"]).toContain(report.spawn);
      expect(report.tcp).toBe("EPERM");
      expect(report.udp).toBe("EPERM");
      expect(report.tasks).toBeLessThanOrEqual(nproc);
      const control = runNode({ filtered: false, nodeArgs: ESCAPE_FLAGS, source: ESCAPE_SOURCE, nproc });
      const open = control.status === 0 ? (JSON.parse(control.stdout) as Escape) : undefined;
      console.info(`RLIMIT_NPROC=${nproc} in a user namespace, filtered: ${JSON.stringify(report)}; without the filter: ${open !== undefined ? JSON.stringify(open) : `exit ${String(control.status)}`}`);
    },
    40_000
  );
});

describe("the bwrap seccomp program denies by default", () => {
  /** Calls neither backend lists, from this VM's kernel headers; the Docker profile refuses them by its default action. */
  const UNLISTED = {
    x64: { splice: 275, tee: 276, vmsplice: 278, mbind: 237, set_mempolicy: 238, move_pages: 279, vhangup: 153, lookup_dcookie: 212, uselib: 134 },
    arm64: { splice: 76, tee: 77, vmsplice: 75, mbind: 235, set_mempolicy: 237, move_pages: 239, vhangup: 58, lookup_dcookie: 18 }
  } as const;

  it("allows exactly the calls the Docker launcher's profile allows", async () => {
    const { ORCHESTRATION_BWRAP_SECCOMP_ALLOW } = await load();
    const { ORCHESTRATION_SECCOMP_ALLOWED } = await import("./orchestration-script-launcher-docker.js");
    expect(ORCHESTRATION_BWRAP_SECCOMP_ALLOW.map(([name]) => name)).toEqual([...ORCHESTRATION_SECCOMP_ALLOWED]);
    for (const arch of ["x64", "arm64"] as const) {
      const numbers = ORCHESTRATION_BWRAP_SECCOMP_ALLOW.flatMap(([, x64, arm64]) => (arch === "x64" ? x64 : arm64) ?? []);
      expect(new Set(numbers).size, arch).toBe(numbers.length);
    }
  });

  for (const arch of ["x64", "arm64"] as const) {
    it(`on ${arch}: refuses calls that neither backend lists with EPERM`, async () => {
      const { orchestrationBwrapSeccompProgram } = await load();
      const program = orchestrationBwrapSeccompProgram(arch);
      for (const [name, nr] of Object.entries(UNLISTED[arch])) {
        expect(runBpf(program, { nr, arch: ARCHES[arch].audit, arg0: 0 }), name).toBe(ERRNO_EPERM);
      }
    });
  }
});
