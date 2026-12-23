import childProcess, { spawn as builtinSpawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DockerSandbox,
  EchoModelProvider,
  LocalSandbox,
  type Sandbox,
  type ModelProvider,
  type SandboxRunCommand,
  type ToolDefinition,
  type ToolExecutionContext
} from "@omega/core";
import { TerminalBenchDockerExecSandbox } from "@omega/bench";
import { createChatAutonomyTools } from "./chat-autonomy-tools.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createChatToolRuntime, preflightDockerHardIsolation } from "./tool-runtime.js";
import type { ChatConfirmRequest } from "./types.js";

// The cases that run the real platform discovery (no `discoverPlatformTools` override) import the
// browser provider; a stub with no Chromium keeps them from building a browser.
const browserProviderMocks = vi.hoisted(() => ({
  createOmegaBrowserTools: vi.fn((_options?: unknown) => [] as unknown[]),
  createOmegaPlaywrightBrowserToolsProvider: vi.fn((_options?: unknown) => ({
    close: vi.fn(async () => undefined),
    lockAgentInput: vi.fn(),
    unlockAgentInput: vi.fn(),
    isAgentInputLocked: vi.fn(() => false)
  })),
  createBrowserToolsForProvider: vi.fn((_provider: unknown, _options?: unknown) => [] as unknown[]),
  chromiumExecutableAvailable: vi.fn(() => false)
}));

vi.mock("@omega/browser-tools-provider", () => browserProviderMocks);

beforeEach(() => vi.stubEnv("OMEGA_SHELL", "bash"));
afterEach(() => vi.unstubAllEnvs());

const TEST_DOCKER_IMAGE_ID = `sha256:${"a".repeat(64)}`;
const TEST_DOCKERFILE_SHA256 = "c".repeat(64);
const TEST_TASK_REPOSITORY_DIGEST = `registry.example.test/omega/terminal-bench-task@sha256:${"b".repeat(64)}`;
const TEST_TASK_ID = "terminal-bench-2-cobol-modernization";
const TEST_TASK_BINDING_SHA256 = "d".repeat(64);
const TEST_TASK_CONTAINER_ID = "e".repeat(64);
const TEST_TASK_LEASE_ID = "omega-tb21-cobol-modernization-test";
const TEST_TASK_NONCE = "12345678-1234-4123-8123-123456789abc";
const TEST_TASK_NETWORK = "bridge";
const preflightedDockerIsolation = async () => ({
  imageId: TEST_DOCKER_IMAGE_ID,
  securityVerified: true as const,
});

function taskRuntimeBindingSha256(
  taskId = TEST_TASK_ID,
  taskBindingSha256 = TEST_TASK_BINDING_SHA256,
  repositoryDigest = TEST_TASK_REPOSITORY_DIGEST,
  imageId = TEST_DOCKER_IMAGE_ID,
  workspaceRoot = "/app"
): string {
  return createHash("sha256").update([
    "omega-terminal-bench-release-task-runtime/v1",
    taskId,
    taskBindingSha256,
    repositoryDigest,
    imageId,
    workspaceRoot,
  ].join("\0"), "utf8").digest("hex");
}

function taskContainerBindingSha256(
  runtimeBinding = taskRuntimeBindingSha256(),
  containerId = TEST_TASK_CONTAINER_ID,
  leaseId = TEST_TASK_LEASE_ID,
  nonce = TEST_TASK_NONCE,
  network = TEST_TASK_NETWORK
): string {
  return createHash("sha256").update([
    "omega-terminal-bench-release-task-container/v1",
    runtimeBinding,
    containerId,
    leaseId,
    nonce,
    network,
  ].join("\0"), "utf8").digest("hex");
}

type DockerConstructionGuard = { directory: string; attempts: string[] };
let dockerConstructionGuard: DockerConstructionGuard | undefined;

// Inspecting this function outside a fixture is safe: it starts no process.
function recordDockerSpawnAttempt(command: string): boolean {
  const guard = dockerConstructionGuard;
  if (guard === undefined) return false;
  const relative = path.relative(guard.directory, path.resolve(command));
  const insideFixture = !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
  if (!insideFixture && !/^docker(\.(exe|cmd|bat|com))?$/i.test(path.basename(command))) return false;
  guard.attempts.push(command);
  return true;
}

// These mocked wiring cases need real constructor validation, not a Docker daemon.
// Patch the native binding as well: @omega/core loads sandbox's named spawn from dist.
// Ordinary (non-concurrent) tests in the forks pool keep this guard test-scoped.
async function withDockerConstructionFixture(run: () => Promise<void>): Promise<void> {
  if (dockerConstructionGuard !== undefined) throw new Error("Docker construction fixtures cannot overlap");
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "omega-chat-docker-construction-")));
  const executable = path.join(directory, "docker");
  const originalPath = process.env.PATH;
  const originalPathExt = process.env.PATHEXT;
  const originalSpawn = childProcess.spawn;
  const guard: DockerConstructionGuard = { directory, attempts: [] };
  try {
    await writeFile(executable, "#!/bin/sh\nexit 97\n", "utf8");
    await chmod(executable, 0o700);
    if (process.platform === "win32") {
      await writeFile(path.join(directory, "docker.cmd"), "@echo off\r\nexit /b 97\r\n", "utf8");
      // Resolver selection must not depend on the host's PATHEXT list.
      process.env.PATHEXT = `.CMD;${originalPathExt ?? ".COM;.EXE;.BAT"}`;
    }
    process.env.PATH = originalPath === undefined ? directory : `${directory}${path.delimiter}${originalPath}`;
    dockerConstructionGuard = guard;
    childProcess.spawn = ((...args: Parameters<typeof childProcess.spawn>) => {
      if (recordDockerSpawnAttempt(args[0])) {
        throw new Error(`Docker spawn refused in construction-only fixture: ${args[0]}`);
      }
      return Reflect.apply(originalSpawn, childProcess, args);
    }) as typeof childProcess.spawn;
    syncBuiltinESMExports();
    try {
      await run();
    } finally {
      // The callback may catch a launch error. An attempted spawn still fails the fixture.
      if (guard.attempts.length > 0) {
        throw new Error(`Docker spawn refused in construction-only fixture: ${guard.attempts.join(", ")}`);
      }
    }
  } finally {
    dockerConstructionGuard = undefined;
    childProcess.spawn = originalSpawn;
    try {
      syncBuiltinESMExports();
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalPathExt === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = originalPathExt;
      try {
        expect(childProcess.spawn).toBe(originalSpawn);
        expect(process.env.PATH).toBe(originalPath);
        expect(process.env.PATHEXT).toBe(originalPathExt);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
}

async function constructionControlRuntime(root: string) {
  const workspaceRoot = path.join(root, "workspace");
  await mkdir(workspaceRoot);
  return createChatToolRuntime({
    provider: new EchoModelProvider(),
    config: {},
    workspaceRoot,
    io: { env: {
      OMEGA_TUI_SIM_HARD_ISOLATION: "1",
      OMEGA_TUI_SIM_SANDBOX_IMAGE: `sha256:${"a".repeat(64)}`,
      OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["shell"]),
      OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
      OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
      OMEGA_TUI_SIM_ISOLATION_RECEIPT: path.join(root, "receipt.json")
    } },
    json: true,
    isTty: false,
    benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "guard-control", projectId: "guard-control" },
    hardIsolationPreflight: async () => ({ imageId: `sha256:${"a".repeat(64)}`, securityVerified: true }),
    buildBaseTools: () => [],
    loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
    discoverPlatformTools: async () => ({ tools: [], notes: [] })
  });
}

function expectConstructionGuardRestored(originalPath: string | undefined, originalPathExt: string | undefined) {
  expect(dockerConstructionGuard).toBeUndefined();
  // Exercise the guard decision outside its scope without actually launching Docker.
  expect(recordDockerSpawnAttempt("docker")).toBe(false);
  expect(process.env.PATH).toBe(originalPath);
  expect(process.env.PATHEXT).toBe(originalPathExt);
}

describe("construction-only Docker spawn guard", () => {
  it("rejects a caught real Docker transport attempt before the original spawn and restores state", async () => {
    const originalPath = process.env.PATH;
    const originalPathExt = process.env.PATHEXT;
    const originalSpawn = childProcess.spawn;
    const downstreamSpawn = vi.spyOn(childProcess, "spawn");
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-guard-negative-"));
    let fixtureCommand = "";
    let recordedGuard: DockerConstructionGuard | undefined;
    try {
      const failure: unknown = await withDockerConstructionFixture(async () => {
        recordedGuard = dockerConstructionGuard;
        fixtureCommand = path.join(recordedGuard!.directory, process.platform === "win32" ? "docker.cmd" : "docker");
        let runtime: Awaited<ReturnType<typeof constructionControlRuntime>> | undefined;
        try {
          runtime = await constructionControlRuntime(root);
          const sandbox = await runtime.sandboxFactory({} as never, {} as never, {} as never);
          // No spy on run: this traverses core's real transport and built ESM spawn import.
          await sandbox.run({ command: "true" });
        } catch {
          // Deliberately swallow every transport/construction error; only the guard can fail the helper.
        } finally {
          await runtime?.dispose();
        }
      }).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain(`Docker spawn refused in construction-only fixture: ${fixtureCommand}`);
      expect(recordedGuard!.attempts.length).toBeGreaterThan(0);
      expect([...new Set(recordedGuard!.attempts)]).toEqual([fixtureCommand]);
      const recordedAttempts = [...recordedGuard!.attempts];
      expect(downstreamSpawn).not.toHaveBeenCalled();
      expect(childProcess.spawn).toBe(downstreamSpawn);
      expectConstructionGuardRestored(originalPath, originalPathExt);
      expect(recordedGuard?.attempts).toEqual(recordedAttempts);
    } finally {
      downstreamSpawn.mockRestore();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    }
    expect(childProcess.spawn).toBe(originalSpawn);
    expect(builtinSpawn).toBe(originalSpawn);
  });

  it("allows sandbox construction without transport and restores state", async () => {
    const originalPath = process.env.PATH;
    const originalPathExt = process.env.PATHEXT;
    const originalSpawn = childProcess.spawn;
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-guard-construction-"));
    try {
      await expect(withDockerConstructionFixture(async () => {
        const runtime = await constructionControlRuntime(root);
        try {
          const sandbox = await runtime.sandboxFactory({} as never, {} as never, {} as never);
          expect(sandbox).toBeDefined();
          expect(dockerConstructionGuard?.attempts).toEqual([]);
        } finally {
          await runtime.dispose();
        }
      })).resolves.toBeUndefined();
      expectConstructionGuardRestored(originalPath, originalPathExt);
      expect(childProcess.spawn).toBe(originalSpawn);
      expect(builtinSpawn).toBe(originalSpawn);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("passes a non-Docker spawn through as-is with exit zero and restores state", async () => {
    const originalPath = process.env.PATH;
    const originalPathExt = process.env.PATHEXT;
    const originalSpawn = childProcess.spawn;
    const downstreamSpawn = vi.spyOn(childProcess, "spawn");
    try {
      await withDockerConstructionFixture(async () => {
        const args = ["-e", "process.exit(0)"];
        const options = { stdio: "ignore" as const };
        const child = childProcess.spawn(process.execPath, args, options);
        expect(downstreamSpawn).toHaveBeenCalledExactlyOnceWith(process.execPath, args, options);
        expect(downstreamSpawn.mock.results[0]?.value).toBe(child);
        await expect(new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", resolve);
        })).resolves.toBe(0);
        expect(dockerConstructionGuard?.attempts).toEqual([]);
      });
      expectConstructionGuardRestored(originalPath, originalPathExt);
      expect(childProcess.spawn).toBe(downstreamSpawn);
    } finally {
      downstreamSpawn.mockRestore();
      syncBuiltinESMExports();
    }
    expect(childProcess.spawn).toBe(originalSpawn);
    expect(builtinSpawn).toBe(originalSpawn);
  });

  it("restores the guard, native spawn and environment when the callback throws", async () => {
    const originalPath = process.env.PATH;
    const originalPathExt = process.env.PATHEXT;
    const originalSpawn = childProcess.spawn;
    const failure = new Error("construction callback failed");
    await expect(withDockerConstructionFixture(async () => { throw failure; })).rejects.toBe(failure);
    expectConstructionGuardRestored(originalPath, originalPathExt);
    expect(childProcess.spawn).toBe(originalSpawn);
    expect(builtinSpawn).toBe(originalSpawn);
  });

  it("refuses Docker basename variants and every fixture-directory command before spawning", async () => {
    const originalPath = process.env.PATH;
    const originalPathExt = process.env.PATHEXT;
    const downstreamSpawn = vi.spyOn(childProcess, "spawn");
    let recordedGuard: DockerConstructionGuard | undefined;
    let commands: string[] = [];
    try {
      await expect(withDockerConstructionFixture(async () => {
        recordedGuard = dockerConstructionGuard;
        commands = ["docker", "DOCKER.EXE", "docker.cmd", "Docker.BAT", "docker.com", path.join(recordedGuard!.directory, "not-docker")];
        for (const command of commands) {
          expect(() => childProcess.spawn(command, [])).toThrow(`Docker spawn refused in construction-only fixture: ${command}`);
        }
        expect(recordDockerSpawnAttempt(path.join(recordedGuard!.directory + "-sibling", "not-docker"))).toBe(false);
      })).rejects.toThrow("Docker spawn refused in construction-only fixture:");
      expect(recordedGuard?.attempts).toEqual(commands);
      expect(downstreamSpawn).not.toHaveBeenCalled();
      expectConstructionGuardRestored(originalPath, originalPathExt);
      expect(recordedGuard?.attempts).toEqual(commands);
    } finally {
      downstreamSpawn.mockRestore();
      syncBuiltinESMExports();
    }
  });
});

async function pinnedDockerEnv(root: string): Promise<NodeJS.ProcessEnv> {
  const executable = path.join(root, "pinned-docker");
  await writeFile(executable, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(executable, 0o755);
  return {
    TUI_SIM_RELEASE_DOCKER_BIN: executable,
    TUI_SIM_RELEASE_DOCKER_BIN_SHA256: createHash("sha256").update(await readFile(executable)).digest("hex"),
  };
}

async function exactTaskRuntimeEnv(root: string, receiptPath: string): Promise<NodeJS.ProcessEnv> {
  return {
    ...(await pinnedDockerEnv(root)),
    TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
    OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
    OMEGA_TB_MAX_TURNS: "unbounded",
    OMEGA_TB_TOOL_TIMEOUT_MS: "0",
    OMEGA_TUI_SIM_HARD_ISOLATION: "1",
    OMEGA_TUI_SIM_SANDBOX_RUNTIME_KIND: "terminal-bench-task-runtime",
    OMEGA_TUI_SIM_SANDBOX_IMAGE: TEST_DOCKER_IMAGE_ID,
    OMEGA_TUI_SIM_SANDBOX_IMAGE_ID: TEST_DOCKER_IMAGE_ID,
    OMEGA_TUI_SIM_SANDBOX_REPOSITORY_DIGEST: TEST_TASK_REPOSITORY_DIGEST,
    OMEGA_TUI_SIM_SANDBOX_WORKSPACE_ROOT: "/app",
    OMEGA_TUI_SIM_SANDBOX_TASK_RUNTIME_BINDING_SHA256: taskRuntimeBindingSha256(),
    OMEGA_TUI_SIM_SANDBOX_CONTAINER_ID: TEST_TASK_CONTAINER_ID,
    OMEGA_TUI_SIM_SANDBOX_CONTAINER_LEASE_ID: TEST_TASK_LEASE_ID,
    OMEGA_TUI_SIM_SANDBOX_CONTAINER_NONCE: TEST_TASK_NONCE,
    OMEGA_TUI_SIM_SANDBOX_CONTAINER_NETWORK: TEST_TASK_NETWORK,
    OMEGA_TUI_SIM_SANDBOX_CONTAINER_BINDING_SHA256: taskContainerBindingSha256(),
    TUI_SIM_RELEASE_TASK_ID: TEST_TASK_ID,
    TUI_SIM_RELEASE_TASK_BINDING_SHA256: TEST_TASK_BINDING_SHA256,
    OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["shell", "terminal_exec"]),
    OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
    OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
    OMEGA_TUI_SIM_ISOLATION_RECEIPT: receiptPath,
  };
}

function taskLeaseInspection(workspaceRoot: string): Record<string, unknown> {
  return {
    Id: TEST_TASK_CONTAINER_ID,
    Image: TEST_DOCKER_IMAGE_ID,
    Name: `/${TEST_TASK_LEASE_ID}`,
    State: { Running: true },
    Config: {
      WorkingDir: "/app",
      Labels: {
        "omega.tui-sim.terminal-bench.factory": "docker-lease-v1",
        "omega.tui-sim.terminal-bench.task-id": TEST_TASK_ID,
        "omega.tui-sim.terminal-bench.lease-id": TEST_TASK_LEASE_ID,
        "omega.tui-sim.terminal-bench.nonce": TEST_TASK_NONCE,
      },
    },
    HostConfig: {
      NetworkMode: TEST_TASK_NETWORK,
      ReadonlyRootfs: false,
      Privileged: false,
      PidsLimit: 2048,
      SecurityOpt: ["no-new-privileges"],
    },
    Mounts: [{
      Type: "bind",
      Source: path.resolve(workspaceRoot),
      Destination: "/app",
      RW: true,
    }],
  };
}

async function configureTaskDockerExecutable(
  env: NodeJS.ProcessEnv,
  workspaceRoot: string
): Promise<void> {
  const executable = env.TUI_SIM_RELEASE_DOCKER_BIN!;
  const source = [
    "#!/usr/bin/env node",
    `const inspection = ${JSON.stringify(taskLeaseInspection(workspaceRoot))};`,
    "const args = process.argv.slice(2);",
    "if (args[0] === 'container' && args[1] === 'inspect') { process.stdout.write(JSON.stringify(inspection)); process.exit(0); }",
    "process.stderr.write('unexpected fake Docker call: ' + args.join(' '));",
    "process.exit(2);",
    "",
  ].join("\n");
  await writeFile(executable, source, "utf8");
  await chmod(executable, 0o755);
  env.TUI_SIM_RELEASE_DOCKER_BIN_SHA256 = createHash("sha256").update(await readFile(executable)).digest("hex");
}

function tool(name: string, description = `${name} tool`): ToolDefinition {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    async execute() {
      return { ok: true };
    }
  } as ToolDefinition;
}

async function executeShell(toolDefinition: ToolDefinition): Promise<{
  readonly invocation: SandboxRunCommand;
  readonly commandLine: readonly string[];
}> {
  let invocation: SandboxRunCommand | undefined;
  const sandbox: Sandbox = {
    mode: "local",
    async run(command) {
      invocation = command;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
    async readFile() { throw new Error("not used"); },
    async writeFile() { throw new Error("not used"); },
    async listFiles() { throw new Error("not used"); },
    async deleteFile() { throw new Error("not used"); }
  };
  const output = await toolDefinition.execute(
    { command: "true" },
    { sandbox } as never
  ) as unknown as { evidence: { commandLine: string[] } };
  if (invocation === undefined) throw new Error("shell tool did not invoke the sandbox");
  return { invocation, commandLine: output.evidence.commandLine };
}

describe("chat tool runtime", () => {
  it("mounts the native Slack tools from the configured bot token", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-slack-"));
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.headers).toMatchObject({ authorization: "Bearer xoxb-fixture-token" });
      return new Response(JSON.stringify({ ok: true, channels: [], response_metadata: { next_cursor: "" } }), { status: 200 });
    });
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: { env: { SLACK_BOT_TOKEN: "xoxb-fixture-token" }, fetch: fetchImpl as typeof fetch },
      json: true,
      isTty: false,
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });

    try {
      expect(runtime.baseTools.filter((tool) => tool.name.startsWith("slack_")).map((tool) => tool.name)).toEqual([
        "slack_list_channels", "slack_channel_history", "slack_thread_replies", "slack_user_info",
        "slack_search_messages", "slack_post_message", "slack_reply_in_thread", "slack_add_reaction"
      ]);
      expect(runtime.platformNotes).toContain("slack: enabled (SLACK_BOT_TOKEN)");
      await expect(runtime.baseTools.find((tool) => tool.name === "slack_list_channels")!.execute({}, {} as never)).resolves.toEqual({
        channels: [], nextCursor: null
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.dispose();
    }
  });

  it("rejects a tag that resolves to a foreign image before Docker can create a preflight container", async () => {
    const calls: string[][] = [];
    const foreignImageId = `sha256:${"b".repeat(64)}`;
    await expect(preflightDockerHardIsolation({
      requestedImage: "omega-tui-sim-model-sandbox-amd64:poisoned-tag",
      workspaceRoot: process.cwd(),
      expectedImageId: TEST_DOCKER_IMAGE_ID,
      expectedDockerfileSha256: TEST_DOCKERFILE_SHA256,
    }, async (args) => {
      calls.push([...args]);
      if (args[0] === "version") return "26.0";
      if (args[0] === "image") {
        return JSON.stringify({
          Id: foreignImageId,
          Architecture: "amd64",
          Config: { Labels: { "org.opencontainers.image.omega.model-sandbox.dockerfile-sha256": TEST_DOCKERFILE_SHA256 } },
        });
      }
      throw new Error(`unexpected Docker invocation: ${args.join(" ")}`);
    })).rejects.toThrow("harness-bound immutable image ID");
    expect(calls.some((args) => args[0] === "create")).toBe(false);
  });

  it("preflights an exact task runtime at /app and attests its repository digest", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-task-runtime-preflight-"));
    const calls: string[][] = [];
    await expect(preflightDockerHardIsolation({
      requestedImage: TEST_DOCKER_IMAGE_ID,
      workspaceRoot,
      expectedImageId: TEST_DOCKER_IMAGE_ID,
      runtimeKind: "terminal-bench-task-runtime",
      expectedRepositoryDigest: TEST_TASK_REPOSITORY_DIGEST,
      containerWorkspaceRoot: "/app",
      expectedContainerId: TEST_TASK_CONTAINER_ID,
      expectedContainerLeaseId: TEST_TASK_LEASE_ID,
      expectedContainerNonce: TEST_TASK_NONCE,
      expectedContainerNetwork: TEST_TASK_NETWORK,
      expectedTaskId: TEST_TASK_ID,
    }, async (args) => {
      calls.push([...args]);
      if (args[0] === "version") return "26.0";
      if (args[0] === "image") {
        return JSON.stringify({
          Id: TEST_DOCKER_IMAGE_ID,
          Architecture: "amd64",
          RepoDigests: [TEST_TASK_REPOSITORY_DIGEST],
        });
      }
      if (args[0] === "container") return JSON.stringify(taskLeaseInspection(workspaceRoot));
      throw new Error(`unexpected Docker invocation: ${args.join(" ")}`);
    })).resolves.toEqual({ imageId: TEST_DOCKER_IMAGE_ID, securityVerified: true });

    expect(calls).toContainEqual([
      "container", "inspect", "--format", "{{json .}}", TEST_TASK_CONTAINER_ID,
    ]);
    expect(calls.some((args) => args[0] === "create")).toBe(false);
  });

  it("rejects a replaced, relabelled, or remounted persistent task lease", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-task-lease-tamper-"));
    const baseline = taskLeaseInspection(workspaceRoot);
    const variants = [
      { ...baseline, Id: "f".repeat(64) },
      { ...baseline, State: { Running: false } },
      { ...baseline, HostConfig: { ...(baseline.HostConfig as object), NetworkMode: "none" } },
      {
        ...baseline,
        Config: {
          ...(baseline.Config as object),
          Labels: {
            ...((baseline.Config as { Labels: object }).Labels),
            "omega.tui-sim.terminal-bench.nonce": "ffffffff-ffff-4fff-8fff-ffffffffffff",
          },
        },
      },
      {
        ...baseline,
        Mounts: [{
          Type: "bind",
          Source: path.resolve(workspaceRoot, "foreign"),
          Destination: "/app",
          RW: true,
        }],
      },
    ];
    for (const inspection of variants) {
      await expect(preflightDockerHardIsolation({
        requestedImage: TEST_DOCKER_IMAGE_ID,
        workspaceRoot,
        expectedImageId: TEST_DOCKER_IMAGE_ID,
        runtimeKind: "terminal-bench-task-runtime",
        expectedRepositoryDigest: TEST_TASK_REPOSITORY_DIGEST,
        containerWorkspaceRoot: "/app",
        expectedContainerId: TEST_TASK_CONTAINER_ID,
        expectedContainerLeaseId: TEST_TASK_LEASE_ID,
        expectedContainerNonce: TEST_TASK_NONCE,
        expectedContainerNetwork: TEST_TASK_NETWORK,
        expectedTaskId: TEST_TASK_ID,
      }, async (args) => {
        if (args[0] === "version") return "26.0";
        if (args[0] === "image") return JSON.stringify({
          Id: TEST_DOCKER_IMAGE_ID,
          Architecture: "amd64",
          RepoDigests: [TEST_TASK_REPOSITORY_DIGEST],
        });
        if (args[0] === "container") return JSON.stringify(inspection);
        throw new Error(`unexpected Docker invocation: ${args.join(" ")}`);
      })).rejects.toThrow(/task lease|workspace mount/u);
    }
  });

  it("rejects a task-runtime image whose repository digest is absent or foreign", async () => {
    for (const repoDigests of [undefined, [`registry.example.test/foreign@sha256:${"f".repeat(64)}`]]) {
      const calls: string[][] = [];
      await expect(preflightDockerHardIsolation({
        requestedImage: TEST_DOCKER_IMAGE_ID,
        workspaceRoot: process.cwd(),
        expectedImageId: TEST_DOCKER_IMAGE_ID,
        runtimeKind: "terminal-bench-task-runtime",
        expectedRepositoryDigest: TEST_TASK_REPOSITORY_DIGEST,
        containerWorkspaceRoot: "/app",
        expectedContainerId: TEST_TASK_CONTAINER_ID,
        expectedContainerLeaseId: TEST_TASK_LEASE_ID,
        expectedContainerNonce: TEST_TASK_NONCE,
        expectedContainerNetwork: TEST_TASK_NETWORK,
        expectedTaskId: TEST_TASK_ID,
      }, async (args) => {
        calls.push([...args]);
        if (args[0] === "version") return "26.0";
        if (args[0] === "image") return JSON.stringify({
          Id: TEST_DOCKER_IMAGE_ID,
          Architecture: "amd64",
          ...(repoDigests === undefined ? {} : { RepoDigests: repoDigests }),
        });
        throw new Error(`unexpected Docker invocation: ${args.join(" ")}`);
      })).rejects.toThrow("repository digest");
      expect(calls.some((args) => args[0] === "create")).toBe(false);
    }
  });

  it("rejects a non-amd64 task-runtime image before Docker can create a preflight container", async () => {
    const calls: string[][] = [];
    await expect(preflightDockerHardIsolation({
      requestedImage: TEST_DOCKER_IMAGE_ID,
      workspaceRoot: process.cwd(),
      expectedImageId: TEST_DOCKER_IMAGE_ID,
      runtimeKind: "terminal-bench-task-runtime",
      expectedRepositoryDigest: TEST_TASK_REPOSITORY_DIGEST,
      containerWorkspaceRoot: "/app",
      expectedContainerId: TEST_TASK_CONTAINER_ID,
      expectedContainerLeaseId: TEST_TASK_LEASE_ID,
      expectedContainerNonce: TEST_TASK_NONCE,
      expectedContainerNetwork: TEST_TASK_NETWORK,
      expectedTaskId: TEST_TASK_ID,
    }, async (args) => {
      calls.push([...args]);
      if (args[0] === "version") return "26.0";
      if (args[0] === "image") return JSON.stringify({
        Id: TEST_DOCKER_IMAGE_ID,
        Architecture: "arm64",
        RepoDigests: [TEST_TASK_REPOSITORY_DIGEST],
      });
      throw new Error(`unexpected Docker invocation: ${args.join(" ")}`);
    })).rejects.toThrow("amd64 Terminal-Bench task image");
    expect(calls.some((args) => args[0] === "create")).toBe(false);
  });

  it("does not write an isolation receipt when Docker preflight is unavailable or its result is forged", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-preflight-refusal-"));
    const workspaceRoot = path.join(root, "workspace");
    const receipt = path.join(root, "receipt.json");
    await mkdir(workspaceRoot);
    const env: NodeJS.ProcessEnv = {
      TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
      OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
      OMEGA_TB_MAX_TURNS: "unbounded",
      OMEGA_TB_TOOL_TIMEOUT_MS: "0",
      OMEGA_TUI_SIM_HARD_ISOLATION: "1",
      OMEGA_TUI_SIM_SANDBOX_IMAGE: TEST_DOCKER_IMAGE_ID,
      OMEGA_TUI_SIM_SANDBOX_IMAGE_ID: TEST_DOCKER_IMAGE_ID,
      OMEGA_TUI_SIM_SANDBOX_DOCKERFILE_SHA256: TEST_DOCKERFILE_SHA256,
      OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["shell", "terminal_exec"]),
      OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
      OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
      OMEGA_TUI_SIM_ISOLATION_RECEIPT: receipt,
    };
    await expect(createChatToolRuntime({
      provider: new EchoModelProvider(), config: {}, workspaceRoot, io: { env }, json: true, isTty: false,
      benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "s", projectId: "p" },
    })).rejects.toThrow("gate-pinned absolute Docker executable");
    await expect(readFile(receipt, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    Object.assign(env, await pinnedDockerEnv(root));
    await expect(createChatToolRuntime({
      provider: new EchoModelProvider(), config: {}, workspaceRoot, io: { env }, json: true, isTty: false,
      benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "s", projectId: "p" },
      hardIsolationPreflight: async () => { throw new Error("Docker daemon unavailable"); },
    })).rejects.toThrow("Docker daemon unavailable");
    await expect(readFile(receipt, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    await expect(createChatToolRuntime({
      provider: new EchoModelProvider(), config: {}, workspaceRoot, io: { env }, json: true, isTty: false,
      benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "s", projectId: "p" },
      hardIsolationPreflight: async () => ({ imageId: `sha256:${"d".repeat(64)}`, securityVerified: true as const }),
    })).rejects.toThrow("did not retain the harness-bound immutable image ID");
    await expect(readFile(receipt, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a mismatched exact task-runtime binding before Docker preflight", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-task-runtime-binding-"));
    const workspaceRoot = path.join(root, "workspace");
    const receiptPath = path.join(root, "receipt.json");
    await mkdir(workspaceRoot);
    const env = await exactTaskRuntimeEnv(root, receiptPath);
    env.OMEGA_TUI_SIM_SANDBOX_TASK_RUNTIME_BINDING_SHA256 = "e".repeat(64);
    let preflightCalled = false;
    await expect(createChatToolRuntime({
      provider: new EchoModelProvider(), config: {}, workspaceRoot, io: { env }, json: true, isTty: false,
      benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "s", projectId: "p" },
      hardIsolationPreflight: async () => { preflightCalled = true; return preflightedDockerIsolation(); },
    })).rejects.toThrow("mismatched task-runtime binding");
    expect(preflightCalled).toBe(false);
    await expect(readFile(receiptPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an exact task runtime that does not mount its workspace at /app", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-task-runtime-workspace-"));
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    const env = await exactTaskRuntimeEnv(root, path.join(root, "receipt.json"));
    env.OMEGA_TUI_SIM_SANDBOX_WORKSPACE_ROOT = "/workspace";
    await expect(createChatToolRuntime({
      provider: new EchoModelProvider(), config: {}, workspaceRoot, io: { env }, json: true, isTty: false,
      benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "s", projectId: "p" },
      hardIsolationPreflight: preflightedDockerIsolation,
    })).rejects.toThrow("requires the exact immutable image ID, repository digest, /app workspace");
  });

  it("rejects host-executed tools in exact release before tool discovery or preflight", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-host-tool-refusal-"));
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    let preflightCalled = false;
    let discovered = false;
    const releaseDocker = await pinnedDockerEnv(root);
    await expect(createChatToolRuntime({
      provider: new EchoModelProvider(), config: {}, workspaceRoot,
      io: {
        env: {
          ...releaseDocker,
          TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
          OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
          OMEGA_TB_MAX_TURNS: "unbounded",
          OMEGA_TB_TOOL_TIMEOUT_MS: "0",
          OMEGA_TUI_SIM_HARD_ISOLATION: "1",
          OMEGA_TUI_SIM_SANDBOX_IMAGE: TEST_DOCKER_IMAGE_ID,
          OMEGA_TUI_SIM_SANDBOX_IMAGE_ID: TEST_DOCKER_IMAGE_ID,
          OMEGA_TUI_SIM_SANDBOX_DOCKERFILE_SHA256: TEST_DOCKERFILE_SHA256,
          OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["terminal_exec", "web_search"]),
          OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
          OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
          OMEGA_TUI_SIM_ISOLATION_RECEIPT: path.join(root, "receipt.json"),
        },
      },
      json: true, isTty: false,
      benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "s", projectId: "p" },
      hardIsolationPreflight: async () => { preflightCalled = true; return preflightedDockerIsolation(); },
      discoverPlatformTools: async () => { discovered = true; return { tools: [], notes: [] }; },
    })).rejects.toThrow("only Docker-routed shell and terminal_exec");
    expect(preflightCalled).toBe(false);
    expect(discovered).toBe(false);
  });

  it("constructs TUI terminal and shell tools with a zero default timeout only in the validated release mode", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-release-tool-timeout-"));
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    const releaseDocker = await pinnedDockerEnv(root);
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: {
        env: {
          ...releaseDocker,
          TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
          OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
          OMEGA_TB_MAX_TURNS: "unbounded",
          OMEGA_TB_TOOL_TIMEOUT_MS: "0",
          OMEGA_TUI_SIM_HARD_ISOLATION: "1",
          OMEGA_TUI_SIM_SANDBOX_IMAGE: TEST_DOCKER_IMAGE_ID,
          OMEGA_TUI_SIM_SANDBOX_IMAGE_ID: TEST_DOCKER_IMAGE_ID,
          OMEGA_TUI_SIM_SANDBOX_DOCKERFILE_SHA256: TEST_DOCKERFILE_SHA256,
          OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["shell", "terminal_exec"]),
          OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
          OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
          OMEGA_TUI_SIM_ISOLATION_RECEIPT: path.join(root, "isolation-receipt.json"),
        }
      },
      json: true,
      isTty: false,
      benchmarkIdentity: {
        solo: true,
        sharedBrain: false,
        sessionId: "benchmark-session",
        projectId: "benchmark-project",
      },
      hardIsolationPreflight: preflightedDockerIsolation,
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });
    const shell = runtime.baseTools.find((entry) => entry.name === "shell")!;
    const execution = await executeShell(shell);

    expect(runtime.terminalToolTimeoutMs).toBe(0);
    expect(execution.invocation.timeoutMs).toBe(0);
  });

  it("binds the actual Docker sandbox to the gate-pinned absolute executable and rejects later replacement", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-pinned-docker-runtime-"));
    const workspaceRoot = path.join(root, "workspace");
    const receiptPath = path.join(root, "isolation-receipt.json");
    await mkdir(workspaceRoot);
    const releaseDocker = await pinnedDockerEnv(root);
    const pinnedExecutable = releaseDocker.TUI_SIM_RELEASE_DOCKER_BIN!;
    const seenExecutables: string[] = [];
    const dockerRun = vi.spyOn(DockerSandbox.prototype, "run").mockImplementation(async function (
      this: DockerSandbox,
    ) {
      const policy = (this as unknown as {
        policy: { dockerExecutable?: string | { path: string } };
      }).policy;
      seenExecutables.push(
        typeof policy.dockerExecutable === "string"
          ? policy.dockerExecutable
          : policy.dockerExecutable?.path ?? "docker"
      );
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    });
    try {
      const runtime = await createChatToolRuntime({
        provider: new EchoModelProvider(),
        config: {},
        workspaceRoot,
        io: {
          env: {
            ...releaseDocker,
            PATH: path.join(root, "attacker-controlled-path"),
            TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
            OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
            OMEGA_TB_MAX_TURNS: "unbounded",
            OMEGA_TB_TOOL_TIMEOUT_MS: "0",
            OMEGA_TUI_SIM_HARD_ISOLATION: "1",
            OMEGA_TUI_SIM_SANDBOX_IMAGE: TEST_DOCKER_IMAGE_ID,
            OMEGA_TUI_SIM_SANDBOX_IMAGE_ID: TEST_DOCKER_IMAGE_ID,
            OMEGA_TUI_SIM_SANDBOX_DOCKERFILE_SHA256: TEST_DOCKERFILE_SHA256,
            OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["shell", "terminal_exec"]),
            OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
            OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
            OMEGA_TUI_SIM_ISOLATION_RECEIPT: receiptPath,
          },
        },
        json: true,
        isTty: false,
        benchmarkIdentity: {
          solo: true,
          sharedBrain: false,
          sessionId: "pinned-docker-session",
          projectId: "pinned-docker-project",
        },
        hardIsolationPreflight: preflightedDockerIsolation,
        loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
        discoverPlatformTools: async () => ({ tools: [], notes: [] }),
      });
      const sandbox = await runtime.sandboxFactory({} as never, {} as never, {} as never);
      await sandbox.run({ command: "true" });
      expect(seenExecutables).toEqual([pinnedExecutable]);
      expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({
        dockerExecutable: pinnedExecutable,
        dockerExecutableSha256: releaseDocker.TUI_SIM_RELEASE_DOCKER_BIN_SHA256,
      });

      await writeFile(pinnedExecutable, "#!/bin/sh\nexit 99\n", "utf8");
      await expect(sandbox.run({ command: "true" })).rejects.toThrow("changed Docker executable");
      expect(seenExecutables).toHaveLength(1);
    } finally {
      dockerRun.mockRestore();
    }
  });

  it("routes exact task-runtime commands through a Docker workspace mounted at /app", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-task-runtime-routing-"));
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    const env = await exactTaskRuntimeEnv(root, path.join(root, "receipt.json"));
    await configureTaskDockerExecutable(env, workspaceRoot);
    const seenContainers: string[] = [];
    const dockerRun = vi.spyOn(TerminalBenchDockerExecSandbox.prototype, "run").mockImplementation(async function (
      this: TerminalBenchDockerExecSandbox,
    ) {
      seenContainers.push(this.containerName);
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    });
    try {
      const runtime = await createChatToolRuntime({
        provider: new EchoModelProvider(),
        config: {},
        workspaceRoot,
        io: { env },
        json: true,
        isTty: false,
        benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "s", projectId: "p" },
        hardIsolationPreflight: preflightedDockerIsolation,
        loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
        discoverPlatformTools: async () => ({ tools: [], notes: [] }),
      });
      const sandbox = await runtime.sandboxFactory({} as never, {} as never, {} as never);
      await sandbox.run({ command: "true" });

      expect(seenContainers).toEqual([TEST_TASK_CONTAINER_ID]);
      const receipt = JSON.parse(await readFile(env.OMEGA_TUI_SIM_ISOLATION_RECEIPT!, "utf8"));
      expect(receipt).toMatchObject({
        kind: "omega-tui-sim-hard-isolation/v1",
        runtimeKind: "terminal-bench-task-runtime",
        workspaceMountRoot: "/app",
        repositoryDigest: TEST_TASK_REPOSITORY_DIGEST,
        taskRuntimeBindingSha256: taskRuntimeBindingSha256(),
        commandIsolation: "docker-exec",
        containerId: TEST_TASK_CONTAINER_ID,
        containerLeaseId: TEST_TASK_LEASE_ID,
        containerNonce: TEST_TASK_NONCE,
        containerBindingSha256: taskContainerBindingSha256(),
        persistentContainer: true,
        writableRootFilesystem: true,
        network: TEST_TASK_NETWORK,
      });
      expect(receipt).not.toHaveProperty("modelSandboxDockerfileSha256");
    } finally {
      dockerRun.mockRestore();
    }
  });

  it("reconstructs Terminal-Bench verification from the immutable task image instead of the writable lease", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-task-runtime-verifier-"));
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    const env = await exactTaskRuntimeEnv(root, path.join(root, "receipt.json"));
    await configureTaskDockerExecutable(env, workspaceRoot);
    const attemptSandbox: Sandbox = {
      mode: "docker",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
    };
    const attempt = {
      sandbox: attemptSandbox,
      workspaceRoot: "/app",
      async dispose() {},
    };
    const verifierSources: Array<{ policy?: Record<string, unknown> }> = [];
    const beginVerifier = vi.spyOn(DockerSandbox.prototype, "beginExecutedVerificationAttempt").mockImplementation(
      async function (this: DockerSandbox) {
        verifierSources.push(this as unknown as { policy?: Record<string, unknown> });
        return attempt;
      }
    );
    const beginLeaseVerifier = vi.spyOn(TerminalBenchDockerExecSandbox.prototype, "beginExecutedVerificationAttempt")
      .mockRejectedValue(new Error("attached writable lease must never become a verifier source"));

    try {
      const runtime = await createChatToolRuntime({
        provider: new EchoModelProvider(),
        config: {},
        workspaceRoot,
        io: { env },
        json: true,
        isTty: false,
        benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "s", projectId: "p" },
        hardIsolationPreflight: preflightedDockerIsolation,
        loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
        discoverPlatformTools: async () => ({ tools: [], notes: [] }),
      });

      const sandbox = await runtime.executedVerifierSandboxFactory!({} as never, {} as never, {} as never);
      await expect(sandbox.beginExecutedVerificationAttempt!()).resolves.toBe(attempt);

      expect(beginLeaseVerifier).not.toHaveBeenCalled();
      expect(verifierSources).toHaveLength(1);
      expect(verifierSources[0]?.policy).toMatchObject({
        image: TEST_DOCKER_IMAGE_ID,
        root: workspaceRoot,
        containerWorkspaceRoot: "/app",
        network: "none",
        inheritEnv: false,
      });
    } finally {
      beginLeaseVerifier.mockRestore();
      beginVerifier.mockRestore();
    }
  });

  it("uses bash -c only for hard-isolated benchmark base tools", async () => withDockerConstructionFixture(async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-shell-mode-"));
    const isolatedWorkspace = path.join(root, "isolated-workspace");
    const normalWorkspace = path.join(root, "normal-workspace");
    await mkdir(isolatedWorkspace);
    await mkdir(normalWorkspace);
    await mkdir(path.join(isolatedWorkspace, ".swebench-env"));
    const isolated = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot: isolatedWorkspace,
      io: {
        env: {
          OMEGA_TUI_SIM_HARD_ISOLATION: "1",
          OMEGA_TUI_SIM_SANDBOX_IMAGE: "omega-test-sandbox:latest",
          OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["shell"]),
          OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
          OMEGA_TUI_SIM_SANDBOX_ENV: JSON.stringify({
            PATH: "/workspace/.swebench-env/bin:/usr/local/bin:/usr/bin:/bin"
          }),
          OMEGA_TUI_SIM_ISOLATION_RECEIPT: path.join(root, "isolation-receipt.json")
        }
      },
      json: true,
      isTty: false,
      benchmarkIdentity: {
        solo: true,
        sharedBrain: false,
        sessionId: "benchmark-session",
        projectId: "benchmark-project"
      },
      hardIsolationPreflight: preflightedDockerIsolation,
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });
    const normal = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot: normalWorkspace,
      io: { env: {} },
      json: true,
      isTty: false,
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });

    const isolatedShell = isolated.baseTools.find((entry) => entry.name === "shell")!;
    const normalShell = normal.baseTools.find((entry) => entry.name === "shell")!;
    const isolatedExecution = await executeShell(isolatedShell);
    const normalExecution = await executeShell(normalShell);

    expect(isolatedExecution.invocation.args).toEqual(["-c", "true"]);
    expect(isolatedExecution.invocation.cwd).toBe(".");
    expect(isolatedExecution.commandLine).toEqual(["bash", "-c", "true"]);
    expect(isolatedShell.inputSchema.properties).not.toHaveProperty("cwd");
    expect(normalShell.inputSchema.properties).toHaveProperty("cwd");
    expect(normalExecution.invocation.args).toEqual(["-lc", "true"]);
    expect(normalExecution.commandLine).toEqual(["bash", "-lc", "true"]);

    const isolatedSandbox = await isolated.sandboxFactory({} as never, {} as never, {} as never);
    expect(isolated.executedVerifierSandboxFactory).toBeTypeOf("function");
    expect(normal.executedVerifierSandboxFactory).toBeUndefined();
    await expect(isolatedSandbox.run({
      command: "bash",
      args: ["-c", "rm -rf .swebench-env"]
    })).rejects.toThrow("protected token: .swebench-env");
    await expect(isolatedSandbox.writeFile(".swebench-env/python", "changed")).rejects.toThrow("read-only path");
  }));

  it("delegates executed verification attempts to the benchmark Docker sandbox", async () => withDockerConstructionFixture(async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-verification-attempt-"));
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    const attemptSandbox: Sandbox = {
      mode: "local",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; }
    };
    let disposed = false;
    const attempt = {
      sandbox: attemptSandbox,
      workspaceRoot: "/workspace",
      async dispose() { disposed = true; }
    };
    const beginAttempt = vi.spyOn(DockerSandbox.prototype, "beginExecutedVerificationAttempt").mockResolvedValue(attempt);

    try {
      const runtime = await createChatToolRuntime({
        provider: new EchoModelProvider(),
        config: {},
        workspaceRoot,
        io: {
          env: {
            OMEGA_TUI_SIM_HARD_ISOLATION: "1",
            OMEGA_TUI_SIM_SANDBOX_IMAGE: "omega-test-sandbox:latest",
            OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["file_read"]),
            OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
            OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
            OMEGA_TUI_SIM_ISOLATION_RECEIPT: path.join(root, "isolation-receipt.json")
          }
        },
        json: true,
        isTty: false,
        benchmarkIdentity: {
          solo: true,
          sharedBrain: false,
          sessionId: "benchmark-session",
          projectId: "benchmark-project"
        },
        hardIsolationPreflight: preflightedDockerIsolation,
        buildBaseTools: () => [tool("file_read")],
        loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
        discoverPlatformTools: async () => ({ tools: [], notes: [] })
      });

      expect(runtime.executedVerifierSandboxFactory).toBeTypeOf("function");
      const sandbox = await runtime.executedVerifierSandboxFactory!({} as never, {} as never, {} as never);
      expect(sandbox.beginExecutedVerificationAttempt).toBeTypeOf("function");
      const result = await sandbox.beginExecutedVerificationAttempt!();

      expect(beginAttempt).toHaveBeenCalledTimes(1);
      expect(result).toBe(attempt);
      await result.dispose();
      expect(disposed).toBe(true);
    } finally {
      beginAttempt.mockRestore();
    }
  }));

  it("fail-closes benchmark isolation to an explicit tool set and isolated identity", async () => withDockerConstructionFixture(async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-benchmark-tools-"));
    const workspaceRoot = path.join(root, "workspace");
    const extraRoot = path.join(root, "extra-root");
    const receiptPath = path.join(root, "isolation-receipt.json");
    await mkdir(workspaceRoot);
    await mkdir(extraRoot);
    await writeFile(path.join(extraRoot, "outside.txt"), "outside");
    let bridgedServerCount = -1;
    const env = {
      OMEGA_TUI_SIM_HARD_ISOLATION: "1",
      OMEGA_TUI_SIM_SANDBOX_IMAGE: "omega-test-sandbox:latest",
      OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["file_read", "tool_search", "society_status"]),
      OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
      OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
      OMEGA_TUI_SIM_ISOLATION_RECEIPT: receiptPath
    } as NodeJS.ProcessEnv;

    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {
        mcpServers: [{ name: "must-not-load", command: "false" }],
        setup: { sandboxRoots: [extraRoot] }
      },
      workspaceRoot,
      io: { env },
      json: false,
      isTty: false,
      benchmarkIdentity: {
        solo: true,
        sharedBrain: false,
        sessionId: "benchmark-session",
        projectId: "benchmark-project"
      },
      hardIsolationPreflight: preflightedDockerIsolation,
      buildBaseTools: () => [tool("file_read"), tool("terminal_exec")],
      extraTools: [tool("remember")],
      loadMcpTools: async (servers) => {
        bridgedServerCount = servers.length;
        return { tools: [tool("mcp_secret")], notes: [], diagnostics: [] };
      },
      discoverPlatformTools: async () => ({ tools: [tool("browser_open")], notes: [] }),
      getExtraReadDirs: () => [extraRoot]
    });

    expect(runtime.tools.map((entry) => entry.name)).toEqual(["file_read", "tool_search"]);
    expect(bridgedServerCount).toBe(0);
    await expect(runtime.mentionSandbox.readFile(path.join(extraRoot, "outside.txt"))).rejects.toThrow("escapes root");
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    expect(receipt).toMatchObject({
      kind: "omega-tui-sim-hard-isolation/v1",
      commandIsolation: "docker",
      network: "none",
      inheritedHostEnvironment: false,
      extraReadRoots: false,
      mcpServers: false,
      solo: true,
      sharedBrain: false,
      sharedBrainDirectoryAuthorized: false,
      sessionId: "benchmark-session",
      projectId: "benchmark-project",
      toolNames: ["file_read", "tool_search"]
    });
    runtime.addSearchableTools([tool("society_status"), tool("not_allowed")]);
    const updatedReceipt = JSON.parse(await readFile(receiptPath, "utf8"));
    expect(updatedReceipt.toolNames).toEqual(["file_read", "society_status", "tool_search"]);
    runtime.addSearchableTools(runtime.tools);
    const deduplicatedReceipt = JSON.parse(await readFile(receiptPath, "utf8"));
    expect(deduplicatedReceipt.toolNames).toEqual(["file_read", "society_status", "tool_search"]);
  }));

  /**
   * Second review, major: BenchmarkIsolationSandbox runs commands in the container (its `run` goes to
   * Docker), but it inherited LocalSandbox's shell-line inspection, so the chat gate and the `!` quick
   * shell judged container commands by the HOST denylist and protected paths: `rm build.log` was
   * refused and `source venv/bin/activate && pytest` prompted — a denial in unattended bench runs.
   */
  it("benchmark isolation keeps the gate's pre-guard decisions: the host guard does not judge container commands", async () => withDockerConstructionFixture(async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-benchmark-inspect-"));
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    await writeFile(path.join(workspaceRoot, ".env"), "host-secret\n");
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: {
        env: {
          OMEGA_TUI_SIM_HARD_ISOLATION: "1",
          OMEGA_TUI_SIM_SANDBOX_IMAGE: "omega-test-sandbox:latest",
          OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["terminal_exec"]),
          OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
          OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
          OMEGA_TUI_SIM_ISOLATION_RECEIPT: path.join(root, "receipt.json")
        } as NodeJS.ProcessEnv
      },
      json: false,
      isTty: false,
      benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "benchmark-session", projectId: "benchmark-project" },
      hardIsolationPreflight: preflightedDockerIsolation,
      buildBaseTools: () => [tool("terminal_exec")]
    });
    const sandbox = runtime.mentionSandbox as { inspectCommand?: (command: { command: string; args?: string[] }) => Promise<unknown> };
    expect(typeof sandbox.inspectCommand).toBe("function");
    for (const line of ["rm build.log", "make clean && rm -f out.o", "find /app -name '*.pyc' -delete", "cat .env", "source venv/bin/activate && pytest", "x=1; echo $x"]) {
      expect(await sandbox.inspectCommand!({ command: "bash", args: ["-lc", line] }), line).toEqual({ unresolved: [] });
    }
    // A plain host LocalSandbox with the same chat policy still judges them: the override is the point.
    // (Without kernel confinement `rm` is refused; under it `rm` is asked instead — either way the host
    // guard objects, which is what the container override skips.)
    const host = new LocalSandbox(chatSandboxPolicy(workspaceRoot, { confineShell: "off" }));
    expect((await host.inspectCommand({ command: "bash", args: ["-lc", "rm build.log"] })).refusal).toBe("Sandbox command is denied by policy: rm");
    expect((await host.inspectCommand({ command: "bash", args: ["-lc", "cat .env"] })).refusal).toMatch(/protected path: \.env/u);
  }));

  it("mounts bounded web research tools under benchmark isolation only when the allowlist names them", async () => withDockerConstructionFixture(async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-benchmark-web-research-"));
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    const makeEnv = (allowedTools: readonly string[], receiptPath: string) => ({
      OMEGA_TUI_SIM_HARD_ISOLATION: "1",
      OMEGA_TUI_SIM_SANDBOX_IMAGE: "omega-test-sandbox:latest",
      OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(allowedTools),
      OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: JSON.stringify(["*"]),
      OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
      OMEGA_TUI_SIM_ISOLATION_RECEIPT: receiptPath
    }) as NodeJS.ProcessEnv;
    const openWebPolicyTools = [
      "file_read", "terminal_exec", "shell", "tool_search",
      "browser_open", "browser_navigate", "web_search", "web_fetch", "web_fetch_many"
    ];

    // The open-web lane policy names both tools: the keyless defaults register (Brave when
    // OMEGA_BRAVE_API_KEY is set, DuckDuckGo otherwise — no key in this env) and land on the
    // isolation receipt.
    const allowed = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: { env: makeEnv(openWebPolicyTools, path.join(root, "receipt-allowed.json")) },
      json: true,
      isTty: false,
      benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "s", projectId: "p" },
      hardIsolationPreflight: preflightedDockerIsolation,
      buildBaseTools: () => [tool("file_read"), tool("terminal_exec"), tool("shell")],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [tool("browser_open"), tool("browser_navigate")], notes: [] })
    });
    expect(allowed.tools.map((entry) => entry.name)).toEqual([
      "file_read", "terminal_exec", "shell", "browser_open", "browser_navigate", "web_search", "web_fetch", "web_fetch_many", "tool_search"
    ]);
    const allowedBaseNames = allowed.baseTools.map((entry) => entry.name);
    expect(allowedBaseNames).toContain("web_search");
    expect(allowedBaseNames).toContain("web_fetch");
    expect(allowedBaseNames).toContain("web_fetch_many");
    const allowedReceipt = JSON.parse(await readFile(path.join(root, "receipt-allowed.json"), "utf8"));
    expect(allowedReceipt.toolNames).toContain("web_search");
    expect(allowedReceipt.toolNames).toContain("web_fetch");
    expect(allowedReceipt.toolNames).toContain("web_fetch_many");

    // A policy that does NOT name them: neither tool registers — not in the live tools and not
    // in baseTools, so the tool_search index cannot leak an unallowed capability either.
    const denied = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: { env: makeEnv(["file_read", "tool_search"], path.join(root, "receipt-denied.json")) },
      json: true,
      isTty: false,
      benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "s", projectId: "p" },
      hardIsolationPreflight: preflightedDockerIsolation,
      buildBaseTools: () => [tool("file_read")],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });
    expect(denied.tools.map((entry) => entry.name)).toEqual(["file_read", "tool_search"]);
    expect(denied.baseTools.map((entry) => entry.name)).toEqual(["file_read"]);
  }));

  it("permits a non-solo identity only for one explicitly authorized shared-brain directory", async () => withDockerConstructionFixture(async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-benchmark-shared-brain-"));
    const workspaceRoot = path.join(root, "workspace");
    const sharedBrainDir = path.join(root, "private-society-brain");
    const receiptPath = path.join(root, "isolation-receipt.json");
    await mkdir(workspaceRoot);
    await mkdir(sharedBrainDir);
    const env = {
      OMEGA_TUI_SIM_HARD_ISOLATION: "1",
      OMEGA_TUI_SIM_SANDBOX_IMAGE: "omega-test-sandbox:latest",
      OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["society_status", "delegate_to_society"]),
      OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
      OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
      OMEGA_TUI_SIM_ISOLATION_RECEIPT: receiptPath,
      OMEGA_TUI_SIM_SHARED_BRAIN_DIR: sharedBrainDir
    } as NodeJS.ProcessEnv;

    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: { env },
      json: false,
      isTty: false,
      benchmarkIdentity: {
        solo: false,
        sharedBrain: true,
        brainDir: sharedBrainDir,
        sessionId: "society-session",
        projectId: "society-project"
      },
      hardIsolationPreflight: preflightedDockerIsolation,
      buildBaseTools: () => [tool("society_status"), tool("delegate_to_society"), tool("terminal_exec")],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });

    expect(runtime.tools.map((entry) => entry.name)).toEqual(["society_status", "delegate_to_society"]);
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    expect(receipt).toMatchObject({
      solo: false,
      sharedBrain: true,
      sharedBrainDirectoryAuthorized: true,
      sessionId: "society-session",
      projectId: "society-project",
      toolNames: ["delegate_to_society", "society_status"]
    });
  }));

  it("refuses benchmark isolation without an explicit solo session and project", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-benchmark-identity-"));
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    const env = {
      OMEGA_TUI_SIM_HARD_ISOLATION: "1",
      OMEGA_TUI_SIM_SANDBOX_IMAGE: "omega-test-sandbox:latest",
      OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["file_read"]),
      OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
      OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
      OMEGA_TUI_SIM_ISOLATION_RECEIPT: path.join(root, "receipt.json")
    } as NodeJS.ProcessEnv;

    await expect(createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: { env },
      json: false,
      isTty: false,
      buildBaseTools: () => [tool("file_read")],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    })).rejects.toThrow("requires an explicit session/project identity");
  });

  it("assembles base, MCP, platform, and tool_search tools", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-"));
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {
        mcpServers: [{ name: "docs", command: "omega-docs" }]
      },
      workspaceRoot,
      io: { env: {} },
      json: true,
      isTty: false,
      buildBaseTools: () => [tool("terminal_exec"), tool("file_read")],
      loadMcpTools: async (servers) => ({
        tools: [tool(`${servers[0]?.name ?? "mcp"}_search`)],
        notes: ["  + 1 tool from MCP server 'docs' (gated)"],
        diagnostics: [{
          name: "docs",
          transport: "stdio",
          trusted: false,
          status: "imported",
          toolCount: 1,
          toolNames: ["docs_search"],
          note: "  + 1 tool from MCP server 'docs' (gated)",
          startupImport: {
            protocol: "omega-chat-mcp-startup-import/v0",
            phase: "startup-tool-import",
            attempted: true,
            imported: true,
            toolNamePrefix: "docs_",
            liveConnectionAttempted: true,
            networkAttempted: false,
            stdioProcessMayStart: true,
            serverAutoStart: true,
            secretValuesPrinted: false,
            configMutation: false,
            modelTurn: false,
            chatToolAdmission: "imported-governed-tools"
          }
        }]
      }),
      discoverPlatformTools: async () => ({
        tools: [tool("web_search")],
        notes: ["web_search: enabled (Brave)"]
      })
    });

    // `web_fetch` joins the keyless web defaults AFTER `web_search` (70436c82): search finds a page
    // and fetch reads it — shipping search alone left the agent able to find an answer it could not
    // open. Same admission as the local-surface toolkit invariant (333053a9); the assembly order
    // this test guards — base, MCP, platform, then tool_search — is unchanged.
    expect(runtime.tools.map((entry) => entry.name)).toEqual([
      "terminal_exec",
      "file_read",
      "docs_search",
      "web_search",
      "web_fetch",
      "web_fetch_many",
      "video_transcript",
      "tool_search"
    ]);
    expect(runtime.baseTools.map((entry) => entry.name)).toEqual([
      "terminal_exec",
      "file_read",
      "docs_search",
      "web_search",
      "web_fetch",
      "web_fetch_many",
      "video_transcript"
    ]);
    expect(runtime.mcpToolNames.has("docs_search")).toBe(true);
    expect(runtime.mcpNotes).toEqual(["  + 1 tool from MCP server 'docs' (gated)"]);
    expect(runtime.mcpDiagnostics).toEqual([
      expect.objectContaining({ name: "docs", status: "imported", toolNames: ["docs_search"] })
    ]);
    expect(runtime.platformNotes).toEqual(["web_search: enabled (Brave)"]);
  });

  it("forwards an explicitly injected fetch adapter to the default web_fetch tool", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-web-fetch-"));
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(
      "<html><head><title>Fixture page</title></head><body>controlled response</body></html>",
      { status: 200, headers: { "content-type": "text/html" } },
    ));
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: { env: { OMEGA_WEB_FETCH_USER_AGENT: "Mozilla/5.0 (compatible; Fixture/1.0)" }, fetch: fetchImpl as typeof fetch, confirm: async () => true },
      json: true,
      isTty: false,
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });
    const webFetch = runtime.baseTools.find((entry) => entry.name === "web_fetch")!;
    const sandbox = await runtime.sandboxFactory({} as never, {} as never, {} as never);

    const result = await webFetch.execute(
      { url: "https://fixture.example/data" },
      { sandbox } as never,
    );

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      headers: expect.objectContaining({ "user-agent": "Mozilla/5.0 (compatible; Fixture/1.0)" })
    });
    expect(result).toMatchObject({
      ok: true,
      title: "Fixture page",
      text: "Fixture page controlled response",
      artifact: {
        saved: true,
        complete: true,
      },
    });
  });

  // The real platform discovery, with no `discoverPlatformTools` override. A key on the host's
  // process.env and a global fetch that throws make both regressions fail offline: reading
  // process.env instead of io.env picks Brave, and dropping io.fetch reaches the global fetch.
  async function realDiscoveryRuntime(env: Record<string, string>) {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-search-key-"));
    const hosts: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const host = new URL(input instanceof Request ? input.url : String(input)).host;
      hosts.push(host);
      // DuckDuckGo's HTML endpoint gets a real results page: keyless search reads a page with no result link
      // as "did not run", and these tests are about which provider is chosen, not search failure.
      if (host === "html.duckduckgo.com") {
        return new Response(
          '<div class="result"><h2 class="result__title"><a rel="nofollow" class="result__a" href="https://example.com/t">T</a></h2><a class="result__snippet" href="https://example.com/t">c</a></div>',
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      return new Response(
        JSON.stringify({ results: [{ title: "T", url: "https://example.com/t", content: "c" }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: { env, fetch: fetchImpl as typeof fetch },
      json: true,
      isTty: false,
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] })
    });
    return { runtime, hosts };
  }

  it("hands the config's browser policy to the interactive chat's browser provider", async () => {
    browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(true);
    browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mockClear();
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-browser-policy-"));
    try {
      const configured = await createChatToolRuntime({
        provider: new EchoModelProvider(),
        config: { browser: { allowedOrigins: ["https://docs.example.test"], deniedOrigins: ["https://ads.example.test", "*.tracker.test"], blockIpLiterals: true } },
        workspaceRoot,
        io: { env: {} },
        json: true,
        isTty: false,
        buildBaseTools: () => [],
        loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] })
      });
      try {
        expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mock.calls.at(-1)?.[0]).toMatchObject({
          allowedOrigins: ["https://docs.example.test"],
          deniedOrigins: ["https://ads.example.test", "*.tracker.test"],
          blockIpLiterals: true
        });
      } finally {
        await configured.dispose();
      }
      browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mockClear();
      const plain = await createChatToolRuntime({
        provider: new EchoModelProvider(),
        config: {},
        workspaceRoot,
        io: { env: {} },
        json: true,
        isTty: false,
        buildBaseTools: () => [],
        loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] })
      });
      try {
        const options = browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mock.calls.at(-1)?.[0] as Record<string, unknown>;
        expect(options).not.toHaveProperty("allowedOrigins");
        expect(options).not.toHaveProperty("deniedOrigins");
        expect(options).not.toHaveProperty("blockIpLiterals");
      } finally {
        await plain.dispose();
      }
    } finally {
      browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(false);
    }
  });

  it("returns the one browser policy object its browser provider was built with: the one it was handed, else one resolved from config", async () => {
    browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(true);
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-browser-policy-shared-"));
    const make = (extra: Record<string, unknown>) => createChatToolRuntime({
      provider: new EchoModelProvider(),
      workspaceRoot,
      io: { env: {} },
      json: true,
      isTty: false,
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      config: { browser: { deniedOrigins: ["https://ads.example.test"] } },
      ...extra
    } as Parameters<typeof createChatToolRuntime>[0]);
    try {
      const handed = { allowedOrigins: null, deniedOrigins: ["https://other.example.test"], blockIpLiterals: true };
      browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mockClear();
      const withHanded = await make({ browserOriginPolicy: handed });
      try {
        expect(withHanded.browserOriginPolicy).toBe(handed);
        // The tools enforce the object that is attested, not the config beside it.
        expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mock.calls.at(-1)?.[0]).toMatchObject({ deniedOrigins: ["https://other.example.test"], blockIpLiterals: true });
      } finally {
        await withHanded.dispose();
      }
      const fromConfig = await make({});
      try {
        expect(fromConfig.browserOriginPolicy).toEqual({ allowedOrigins: null, deniedOrigins: ["https://ads.example.test"], blockIpLiterals: false });
        expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mock.calls.at(-1)?.[0]).toMatchObject({ deniedOrigins: ["https://ads.example.test"] });
      } finally {
        await fromConfig.dispose();
      }
    } finally {
      browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(false);
    }
  });

  it("builds the keyed web_search from io.env and sends it through io.fetch", async () => {
    vi.stubEnv("BRAVE_API_KEY", "host-key");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("the global fetch must not be used"); }));
    try {
      const { runtime, hosts } = await realDiscoveryRuntime({ TAVILY_API_KEY: "k" });
      try {
        const searches = runtime.baseTools.filter((entry) => entry.name === "web_search");
        expect(searches).toHaveLength(1);
        expect(runtime.platformNotes).toContain("web_search: enabled (Tavily Search, from TAVILY_API_KEY)");
        const out = await searches[0]!.execute({ query: "node" }, {} as never);
        expect(out).toMatchObject({ ok: true, backend: "tavily-search" });
        expect(hosts).toEqual(["api.tavily.com"]);
      } finally {
        await runtime.dispose();
      }
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("follows OMEGA_SEARCH_PROVIDER: a named provider without its key gets DuckDuckGo, not the Parallel key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("the global fetch must not be used"); }));
    try {
      const { runtime, hosts } = await realDiscoveryRuntime({ OMEGA_SEARCH_PROVIDER: "exa", PARALLEL_API_KEY: "k" });
      try {
        const searches = runtime.baseTools.filter((entry) => entry.name === "web_search");
        expect(searches).toHaveLength(1);
        expect(runtime.platformNotes).toContain("web_search: using duckduckgo (keyless) — set EXA_API_KEY for Exa Search.");
        const out = await searches[0]!.execute({ query: "node" }, {} as never);
        expect(out).toMatchObject({ backend: "duckduckgo-instant-answer" });
        expect(hosts.length).toBeGreaterThan(0);
        expect(hosts.every((host) => host.endsWith("duckduckgo.com"))).toBe(true);
      } finally {
        await runtime.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lets late-bound tools join the live tool_search index", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-late-search-"));
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: {},
      json: true,
      isTty: false,
      buildBaseTools: () => [tool("file_read", "Read files from the workspace")],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });
    const search = runtime.tools.find((entry) => entry.name === "tool_search")!;

    expect(await search.execute({ query: "bananazebra" }, {} as never)).toMatchObject({
      ok: true,
      count: 0
    });

    runtime.addSearchableTools([
      tool("remember", "Persist bananazebra user and project memory facts"),
      tool("recall", "Recall bananazebra user and project memory facts")
    ]);
    runtime.addSearchableTools([tool("remember", "Duplicate should not be indexed twice")]);

    const out = await search.execute({ query: "bananazebra", limit: 10 }, {} as never) as unknown as {
      readonly count: number;
      readonly results: readonly { readonly name: string }[];
    };
    expect(out.count).toBe(2);
    expect(out.results.map((entry) => entry.name)).toEqual(["remember", "recall"]);

    runtime.removeSearchableTools(["remember"]);
    const afterRemoval = await search.execute({ query: "bananazebra", limit: 10 }, {} as never) as unknown as {
      readonly count: number;
      readonly results: readonly { readonly name: string }[];
    };
    expect(afterRemoval.count).toBe(1);
    expect(afterRemoval.results.map((entry) => entry.name)).toEqual(["recall"]);
  });

  it("indexes autonomy task-tree tools in tool_search at startup", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-autonomy-search-"));
    const provider = new EchoModelProvider();
    const autonomyTools = createChatAutonomyTools({ provider });
    const runtime = await createChatToolRuntime({
      provider,
      config: {},
      workspaceRoot,
      io: {},
      json: true,
      isTty: false,
      buildBaseTools: () => [tool("file_read", "Read files from the workspace")],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] }),
      extraTools: autonomyTools.tools
    });
    const search = runtime.tools.find((entry) => entry.name === "tool_search")!;
    const baseToolNames = runtime.baseTools.map((entry) => entry.name);

    expect(baseToolNames).toContain("run_task_tree");
    expect(baseToolNames).toContain("drive_task_tree");

    const runOut = await search.execute({
      query: "one-call complex Omega chat task background lanes bounded task-tree driver",
      limit: 20
    }, {} as never) as unknown as {
      readonly results: readonly { readonly name: string }[];
    };
    expect(runOut.results.map((entry) => entry.name)).toContain("run_task_tree");

    const driveOut = await search.execute({
      query: "prior dispatch_task_tree receipt bounded sequence governed steps whole-tree status",
      limit: 20
    }, {} as never) as unknown as {
      readonly results: readonly { readonly name: string }[];
    };
    expect(driveOut.results.map((entry) => entry.name)).toContain("drive_task_tree");
  });

  describe("the browser's consequential-call approver and the upload store, through the real platform discovery", () => {
    const browserRuntime = async (options: { readonly json: boolean; readonly isTty: boolean; readonly browserConfirm?: () => ((request: ChatConfirmRequest) => Promise<boolean>) | undefined }) => {
      browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(true);
      const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-"));
      const runtime = await createChatToolRuntime({
        provider: new EchoModelProvider(),
        config: {},
        workspaceRoot,
        io: { stdout: { write: () => true } as unknown as NodeJS.WriteStream },
        json: options.json,
        isTty: options.isTty,
        env: {},
        buildBaseTools: () => [],
        loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
        ...(options.browserConfirm !== undefined ? { browserConfirm: options.browserConfirm } : {})
      } as never);
      const providerOptions = browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      return { runtime, workspaceRoot, providerOptions, confirm: providerOptions["confirmConsequential"] as (request: { tool: string; reason: string; origin?: string }) => Promise<boolean> };
    };
    const consequential = { tool: "browser_click", reason: 'submit control; name matches "pay"', origin: "https://shop.example" };

    it("asks through the surface's confirmation, read when asked, and refuses while the surface has none", async () => {
      let channel: ((request: ChatConfirmRequest) => Promise<boolean>) | undefined;
      const { runtime, confirm } = await browserRuntime({ json: false, isTty: true, browserConfirm: () => channel });
      try {
        expect(typeof confirm).toBe("function");
        await expect(confirm(consequential)).resolves.toBe(false);
        const asked: ChatConfirmRequest[] = [];
        channel = async (card) => { asked.push(card); return true; };
        await expect(confirm(consequential)).resolves.toBe(true);
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({ risk: "high", factor: "browser_consequential" });
        expect(asked[0]!.command).toContain("browser_click");
      } finally {
        await runtime.dispose();
      }
    });

    it("refuses a consequential call when the host gave no confirmation channel at all", async () => {
      const { runtime, confirm } = await browserRuntime({ json: false, isTty: false });
      try {
        expect(typeof confirm).toBe("function");
        await expect(confirm(consequential)).resolves.toBe(false);
      } finally {
        await runtime.dispose();
      }
    });

    it("hands approved browser downloads to a bounded workspace artifact", async () => {
      const { runtime, workspaceRoot, providerOptions } = await browserRuntime({ json: true, isTty: true });
      try {
        const accept = providerOptions["acceptDownloadAttachment"] as (file: { name: string; mimeType?: string; bytes: Uint8Array; pageUrl: string }, sessionId: string | undefined) => string | undefined;
        const relative = accept({ name: "recording.webm", mimeType: "video/webm", bytes: new Uint8Array([4, 5]), pageUrl: "https://example.test" }, undefined)!;
        expect(relative).toMatch(/^\.omega-artifacts\/browser-downloads\//u);
        expect(new Uint8Array(await readFile(path.join(workspaceRoot, relative)))).toEqual(new Uint8Array([4, 5]));
      } finally {
        await runtime.dispose();
      }
    });

    it("line-mode and --json chat hold an upload store that nothing fills: every id is refused", async () => {
      for (const mode of [{ json: false, isTty: true }, { json: true, isTty: true }, { json: false, isTty: false }]) {
        const { runtime, providerOptions } = await browserRuntime(mode);
        try {
          expect(runtime.uploadAttachments, JSON.stringify(mode)).toBeDefined();
          expect(runtime.uploadAttachments!.size).toBe(0);
          const resolve = providerOptions["resolveUploadAttachment"] as (id: string, sessionId: string | undefined) => unknown;
          expect(await resolve("att-00000000-0000-0000-0000-000000000000", undefined)).toBeUndefined();
        } finally {
          await runtime.dispose();
        }
      }
    });
  });

  it("prints platform discovery notes only for interactive non-JSON sessions", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-"));
    const writes: string[] = [];
    await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: {
        env: {},
        stdout: {
          write: (chunk: string) => {
            writes.push(chunk);
            return true;
          }
        } as NodeJS.WriteStream
      },
      json: false,
      isTty: true,
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({
        tools: [],
        notes: ["browser: unavailable (missing binary)"]
      })
    });

    await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: {
        env: {},
        stdout: {
          write: (chunk: string) => {
            writes.push(chunk);
            return true;
          }
        } as NodeJS.WriteStream
      },
      json: true,
      isTty: true,
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({
        tools: [],
        notes: ["web_search: enabled (Brave)"]
      })
    });

    expect(writes).toEqual(["tools: browser: unavailable (missing binary)\n"]);
  });

  it("creates chat sandboxes rooted to the workspace", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-"));
    await writeFile(path.join(workspaceRoot, "allowed.txt"), "ok");
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: {},
      json: true,
      isTty: false,
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });

    const sandbox = await runtime.sandboxFactory({} as never, {} as never, {} as never);
    await expect(runtime.mentionSandbox.readFile("allowed.txt")).resolves.toBe("ok");
    await expect(sandbox.readFile("allowed.txt")).resolves.toBe("ok");
  });

  it("applies extra read roots in-process without broadening writes or execution", async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-read-roots-"));
    const workspaceRoot = path.join(temp, "workspace");
    const extraRoot = path.join(temp, "reference");
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(extraRoot, { recursive: true });
    await writeFile(path.join(workspaceRoot, "allowed.txt"), "workspace", "utf8");
    await writeFile(path.join(extraRoot, "reference.txt"), "reference", "utf8");

    const extraReadDirs: string[] = [];
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: {},
      json: true,
      isTty: false,
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] }),
      getExtraReadDirs: () => extraReadDirs
    });

    const sandbox = await runtime.sandboxFactory({} as never, {} as never, {} as never);
    const extraFile = path.join(extraRoot, "reference.txt");
    await expect(sandbox.readFile("allowed.txt")).resolves.toBe("workspace");
    await expect(sandbox.readFile(extraFile)).rejects.toThrow("escapes root");

    extraReadDirs.push(extraRoot);

    await expect(sandbox.readFile(extraFile)).resolves.toBe("reference");
    await expect(runtime.mentionSandbox.readFile(extraFile)).resolves.toBe("reference");
    await expect(sandbox.listFiles(extraRoot)).resolves.toEqual(["reference.txt"]);
    await expect(sandbox.writeFile(extraFile, "denied")).rejects.toThrow("escapes root");
    expect(sandbox.deleteFile).toBeDefined();
    await expect(sandbox.deleteFile!(extraFile)).rejects.toThrow("escapes root");
    await expect(sandbox.run({ command: process.execPath, args: ["-e", ""], cwd: extraRoot })).rejects.toThrow("escapes root");
  });

  it("applies setup sandbox roots as active read roots", async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-config-roots-"));
    const workspaceRoot = path.join(temp, "workspace");
    const extraRoot = path.join(temp, "reference");
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(extraRoot, { recursive: true });
    await writeFile(path.join(extraRoot, "reference.txt"), "reference", "utf8");
    // The operator trusted this workspace, in a throwaway Omega home: an undecided directory's setup roots are not read roots.
    const env = { ...process.env, OMEGA_HOME: path.join(temp, "omega-home") };
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "fixture-trusted", env });

    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: { setup: { sandboxRoots: ["../reference"] } },
      workspaceRoot,
      io: { env },
      json: true,
      isTty: false,
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });

    const sandbox = await runtime.sandboxFactory({} as never, {} as never, {} as never);
    await expect(sandbox.readFile("../reference/reference.txt")).resolves.toBe("reference");
    await expect(runtime.mentionSandbox.readFile(path.join(extraRoot, "reference.txt"))).resolves.toBe("reference");
    await expect(sandbox.writeFile("../reference/reference.txt", "denied")).rejects.toThrow("escapes root");
  });

  it("in an undecided directory a project config's setup sandbox roots are not read roots", async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "omega-chat-tools-config-roots-undecided-"));
    const workspaceRoot = path.join(temp, "workspace");
    const extraRoot = path.join(temp, "reference");
    await mkdir(path.join(workspaceRoot, ".omega"), { recursive: true });
    await mkdir(extraRoot, { recursive: true });
    await writeFile(path.join(extraRoot, "reference.txt"), "reference", "utf8");
    await writeFile(path.join(workspaceRoot, ".omega", "chat.config.json"), JSON.stringify({ setup: { sandboxRoots: ["../reference"] } }), "utf8");
    const env = { ...process.env, OMEGA_HOME: path.join(temp, "omega-home") };

    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: { setup: { sandboxRoots: ["../reference"] } },
      workspaceRoot,
      io: { env },
      json: true,
      isTty: false,
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });

    const sandbox = await runtime.sandboxFactory({} as never, {} as never, {} as never);
    await expect(sandbox.readFile("../reference/reference.txt")).rejects.toThrow("escapes root");
  });
});

describe("built-ins after a live model switch", () => {
  it("a startup built-in held by the runtime registry runs the latest rebuild for the new route", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-chat-rebuild-"));
    try {
      const startup = new EchoModelProvider();
      const runtime = await createChatToolRuntime({
        provider: startup,
        config: {},
        workspaceRoot,
        io: { env: { HOME: workspaceRoot, OMEGA_HOME: workspaceRoot } },
        json: true,
        isTty: false,
        buildBaseTools: (provider) => [{ ...tool("cap_probe"), async execute() { return { route: provider.id }; } }],
        loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
        discoverPlatformTools: async () => ({ tools: [], notes: [] })
      });
      // The runtime registered this instance at startup and keeps it across a model switch.
      const registered = runtime.tools.find((entry) => entry.name === "cap_probe")!;
      const context = {} as ToolExecutionContext;
      await expect(registered.execute({}, context)).resolves.toEqual({ route: startup.id });
      const small = { ...startup, id: "small-local" } as unknown as ModelProvider;
      const rebuilt = runtime.rebuildToolsForProvider(small);
      expect(rebuilt.map((entry) => entry.name)).toContain("cap_probe");
      // Rebuilding alone changes nothing: a rebind can still fail before it applies.
      await expect(registered.execute({}, context)).resolves.toEqual({ route: startup.id });
      runtime.useBaseToolsFrom(rebuilt);
      await expect(registered.execute({}, context)).resolves.toEqual({ route: "small-local" });
      // A failover rolled back to the startup set puts the registered tool back on the startup route.
      runtime.useBaseToolsFrom(runtime.tools);
      await expect(registered.execute({}, context)).resolves.toEqual({ route: startup.id });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});
