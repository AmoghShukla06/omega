import childProcess, { spawn as builtinSpawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EchoModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";

const browserProviderMocks = vi.hoisted(() => ({
  createOmegaBrowserTools: vi.fn(() => []),
  chromiumExecutableAvailable: vi.fn(() => true)
}));

vi.mock("@omega/browser-tools-provider", () => browserProviderMocks);

import { createChatToolRuntime } from "./tool-runtime.js";

const TEST_IMAGE_ID = `sha256:${"a".repeat(64)}`;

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

describe("benchmark browser discovery", () => {
  afterEach(() => {
    browserProviderMocks.createOmegaBrowserTools.mockClear();
    browserProviderMocks.chromiumExecutableAvailable.mockReset().mockReturnValue(true);
  });

  it("forwards a screenshot-free default to the isolated headless browser", async () => withDockerConstructionFixture(async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-benchmark-browser-options-"));
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    const origins = ["https://example.test"];
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: {
        env: {
          OMEGA_TUI_SIM_HARD_ISOLATION: "1",
          OMEGA_TUI_SIM_SANDBOX_IMAGE: TEST_IMAGE_ID,
          OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["browser_open"]),
          OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: JSON.stringify(origins),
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
      hardIsolationPreflight: async () => ({
        imageId: TEST_IMAGE_ID,
        securityVerified: true
      }),
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] })
    });

    try {
      expect(browserProviderMocks.createOmegaBrowserTools).toHaveBeenCalledWith({
        headless: true,
        screenshot: false,
        allowedOrigins: origins
      });
    } finally {
      await runtime.dispose();
    }
  }));

  it("omits isolated browser tools when Chromium is unavailable", async () => withDockerConstructionFixture(async () => {
    browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(false);
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-benchmark-browser-unavailable-"));
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    const origins = ["https://example.test"];
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: {
        env: {
          OMEGA_TUI_SIM_HARD_ISOLATION: "1",
          OMEGA_TUI_SIM_SANDBOX_IMAGE: TEST_IMAGE_ID,
          OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["browser_open"]),
          OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: JSON.stringify(origins),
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
      hardIsolationPreflight: async () => ({
        imageId: TEST_IMAGE_ID,
        securityVerified: true
      }),
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] })
    });

    try {
      expect(browserProviderMocks.chromiumExecutableAvailable).toHaveBeenCalled();
      expect(browserProviderMocks.createOmegaBrowserTools).not.toHaveBeenCalled();
      expect(runtime.baseTools.some((tool) => tool.name.startsWith("browser_"))).toBe(false);
      expect(runtime.platformNotes).toContain(
        "browser: unavailable (no Playwright Chromium or supported system Chrome/Chromium/Edge executable; run `npx -y playwright@1.65.1 install chromium`; `omega doctor` shows what is missing)"
      );
    } finally {
      await runtime.dispose();
    }
  }));
});
