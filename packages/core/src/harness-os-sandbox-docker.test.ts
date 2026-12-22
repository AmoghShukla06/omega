/**
 * Tests for the container-isolated sandbox provider (Phase 6C).
 *
 * Two blocks, per DOCKER-ARCHITECTURE.md:
 *
 *  1. HOST-SIDE / NO-DAEMON - always run for real (no container needed): typed
 *     error taxonomy (incl. `daemon_unavailable` via a bogus binary that REALLY
 *     spawns and fails), path-escape, foreign-path destroy refusal + idempotency,
 *     env-allowlist projection (a non-allowlisted secret is structurally absent),
 *     the hardened `run` argv builder, and `collectArtifacts` symlink/`..` guards.
 *
 *  2. CONTAINER-RUN - real container actuation when the daemon can RUN one; else
 *     the whole block SKIPS and the reason (the real daemon error text) is logged.
 *     Availability is probed by an actual smoke container, NOT `docker version`.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createArtifactFs, type ArtifactFS } from "./harness-os-artifact-fs.js";
import { defineHarness } from "./harness-os-sdk.js";
import type { SandboxVerificationExecInput, SandboxWorkspace } from "./harness-os-sandbox.js";
import {
  inspectNamedContainerStopped,
  inspectOwnedWorkspaceContainer,
  removeInspectedContainerAndVerify,
  removeWorkspaceContainers,
  runContainer
} from "./harness-os/sandbox-docker/container-exec.js";
import {
  assertVerificationSourceBoundary,
  copyHostWorkspaceForVerification,
  createContainerWorkspaceRegistryRecord,
  destroyHostWorkspace,
  resolveContainerWorkspaceDeletionCapability
} from "./harness-os/sandbox-docker/workspace-fs.js";
import { verifyAgainstSpec } from "./spec-grounded-verify.js";
import {
  buildBrowserContainerRunArgs,
  buildCliEnv,
  buildRunArgs,
  buildServiceRunArgs,
  browserContainerName,
  ContainerServiceManager,
  ContainerSandboxError,
  createContainerSandboxProvider,
  isContainerRuntimeAvailable,
  isolationSummary,
  mapRuntimeFailure,
  projectEnvArgs,
  serviceContainerName,
  type ContainerSandboxProvider,
  type ResolvedContainerPolicy,
  type RunContainerResult
} from "./harness-os-sandbox-docker.js";

const BOGUS_BINARY = "/nonexistent/omega-container-runtime-bogus";
const DOCKER_BIN = process.env.OMEGA_TEST_DOCKER_BIN ?? "docker";
const IMAGE = process.env.OMEGA_TEST_DOCKER_IMAGE ?? "alpine:latest";
const TEST_DELETION_BASE = process.env.OMEGA_TEST_CONTAINER_DELETION_BASE;
const TEST_DELETION_MARKER = process.env.OMEGA_TEST_CONTAINER_DELETION_MARKER;
const TEST_DELETION_UID = Number(process.env.OMEGA_TEST_CONTAINER_DELETION_UID);
const HAS_TEST_DELETION_CAPABILITY =
  process.platform === "linux" &&
  Number.isSafeInteger(TEST_DELETION_UID) && TEST_DELETION_UID > 0 &&
  process.getuid?.() === TEST_DELETION_UID && process.geteuid?.() === TEST_DELETION_UID &&
  typeof TEST_DELETION_BASE === "string" && typeof TEST_DELETION_MARKER === "string";
const TEST_DELETION_CONFIG = HAS_TEST_DELETION_CAPABILITY
  ? {
      mode: "dedicated-uid" as const,
      expectedUid: TEST_DELETION_UID,
      deploymentMarkerPath: TEST_DELETION_MARKER as string
    }
  : undefined;
const HOST_DELETION_CONFIG = TEST_DELETION_CONFIG === undefined ? {} : { workspaceDeletion: TEST_DELETION_CONFIG };

const execFileP = promisify(execFile);

function securityOptionsAreRootless(value: string): boolean {
  return /(?:^|[\s,"'])(?:name=)?rootless(?:$|[\s,"'])/i.test(value);
}

async function nativeLinuxHostUser(): Promise<string | undefined> {
  if (process.platform !== "linux" || typeof process.getuid !== "function" || typeof process.getgid !== "function") {
    return undefined;
  }
  if (process.getuid() === 0) {
    return undefined;
  }
  try {
    const { stdout } = await execFileP(DOCKER_BIN, ["info", "--format", "{{json .SecurityOptions}}"]);
    if (securityOptionsAreRootless(stdout)) {
      return undefined;
    }
  } catch {
    // The real smoke probe still gates these tests. Unknown Linux runtimes use host ownership.
  }
  return `${process.getuid()}:${process.getgid()}`;
}

/** Is a container with this exact name currently RUNNING? */
async function containerRunning(name: string): Promise<boolean> {
  try {
    const { stdout } = await execFileP(DOCKER_BIN, ["ps", "--filter", `name=${name}`, "--format", "{{.Names}}"]);
    return stdout.split("\n").map((line) => line.trim()).filter(Boolean).includes(name);
  } catch {
    return false;
  }
}

/** Poll until the named container is no longer running (proves the kill actually reaped it). */
async function waitForContainerGone(name: string, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await containerRunning(name))) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return !(await containerRunning(name));
}

/** True only when the runtime confirms the exact named container is absent, not merely stopped. */
async function containerAbsent(name: string): Promise<boolean> {
  try {
    await execFileP(DOCKER_BIN, ["inspect", "--type", "container", name]);
    return false;
  } catch {
    return true;
  }
}

/** Wait for an exec container identified by its provider-owned workspace label. */
async function runningWorkspaceContainerName(workspaceId: string, timeoutMs = 8_000): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFileP(DOCKER_BIN, [
        "ps",
        "--filter",
        `label=omega.sandbox.workspace=${workspaceId}`,
        "--format",
        "{{.Names}}"
      ]);
      const name = stdout.split("\n").map((line) => line.trim()).find(Boolean);
      if (name !== undefined) return name;
    } catch {
      // The live availability probe gates this suite; retry the small startup window.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}

/** GET a URL until the body matches `expected` or attempts run out (the nc loop rebinds between hits). */
async function httpGetBodyRetry(url: string, expected: string, attempts: number): Promise<string> {
  let last = "";
  for (let i = 0; i < attempts; i += 1) {
    try {
      last = await new Promise<string>((resolve, reject) => {
        const req = http.get(url, { timeout: 4_000 }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => resolve(body));
        });
        req.once("timeout", () => {
          req.destroy();
          reject(new Error("timeout"));
        });
        req.once("error", reject);
      });
      if (last === expected) {
        return last;
      }
    } catch {
      // rebind window; retry
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return last;
}

/** A fully-resolved policy for exercising the pure builders without a provider. */
const SAMPLE_POLICY: ResolvedContainerPolicy = {
  binaryPath: "docker",
  image: "alpine:latest",
  network: "none",
  memory: "512m",
  cpus: "1",
  pidsLimit: 256,
  readOnlyRootfs: true,
  tmpfsSize: "64m",
  capDropAll: true,
  noNewPrivileges: true,
  user: "501:20"
};

describe("container test user selection", () => {
  it("recognizes rootless runtime security options", () => {
    expect(securityOptionsAreRootless('["name=seccomp,profile=builtin","name=rootless"]')).toBe(true);
    expect(securityOptionsAreRootless('["name=seccomp,profile=builtin"]')).toBe(false);
  });
});

describe("portable container name derivation", () => {
  it("keeps canonical service names stable and deterministic", () => {
    const expected = "omega-svc-workspace-1-web";
    expect(serviceContainerName("workspace-1", "web")).toBe(expected);
    expect(serviceContainerName("workspace-1", "web")).toBe(expected);
    expect(serviceContainerName("workspace/1", "web api"))
      .toBe("omega-svc-workspace-1-web-api-497774c308259a80");
  });

  it("deterministically bounds maximum-length browser and service IDs to 128 UTF-8 bytes", () => {
    const sessionId = "s".repeat(256);
    const browserName = browserContainerName(sessionId);
    const serviceName = serviceContainerName("w".repeat(256), "v".repeat(256));

    expect(browserContainerName(sessionId)).toBe(browserName);
    expect(serviceContainerName("w".repeat(256), "v".repeat(256))).toBe(serviceName);
    expect(Buffer.byteLength(browserName, "utf8")).toBeLessThanOrEqual(128);
    expect(Buffer.byteLength(serviceName, "utf8")).toBeLessThanOrEqual(128);
    expect(browserName).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u);
    expect(serviceName).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u);
  });

  it("distinguishes Unicode IDs that sanitize to the same Docker-safe prefix", () => {
    expect(browserContainerName("session-\u2602")).not.toBe(browserContainerName("session-\u2603"));
    expect(serviceContainerName("workspace", "service-\u2602"))
      .not.toBe(serviceContainerName("workspace", "service-\u2603"));
  });

  it("losslessly distinguishes unpaired surrogate code units in direct name derivation", () => {
    expect(browserContainerName("\ud800")).not.toBe(browserContainerName("\ud801"));
    expect(serviceContainerName("workspace", "\ud800"))
      .not.toBe(serviceContainerName("workspace", "\ud801"));
  });

  it("rejects unpaired-surrogate browser session IDs before invoking the runtime", async () => {
    const provider = createContainerSandboxProvider({ binaryPath: BOGUS_BINARY });
    for (const sessionId of ["\ud800", "\ud801", "\udc00"]) {
      await expect(provider.startBrowserSession({ sessionId })).rejects.toMatchObject({
        code: "invalid_service",
        message: "startBrowserSession requires a non-empty sessionId."
      });
    }
  });
});

function syntheticResult(overrides: Partial<RunContainerResult>): RunContainerResult {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    truncated: false,
    stdoutBytes: 0,
    stderrBytes: 0,
    spawnFailed: false,
    runtimeInvoked: true,
    ...overrides
  };
}

interface FakeBrowserContainerState {
  readonly id: string;
  readonly name: string;
  readonly labels: Record<string, string>;
}

interface FakeBrowserRuntimeOptions {
  readonly malformedInspections?: boolean;
  readonly corruptLaunchLabelAfterRun?: boolean;
  readonly failPorts?: boolean;
}

function createFakeBrowserRuntime(
  directory: string,
  initialContainer?: FakeBrowserContainerState,
  options: FakeBrowserRuntimeOptions = {}
): { readonly runtime: string; readonly statePath: string; readonly callsPath: string } {
  const runtime = path.join(directory, "fake-browser-runtime.mjs");
  const statePath = path.join(directory, "fake-browser-state.json");
  const callsPath = path.join(directory, "fake-browser-calls.jsonl");
  const networkStatePath = path.join(directory, "fake-browser-networks.json");
  writeFileSync(statePath, JSON.stringify({ container: initialContainer ?? null }), "utf8");
  writeFileSync(callsPath, "", "utf8");
  writeFileSync(networkStatePath, "[]", "utf8");
  writeFileSync(runtime, [
    "#!/usr/bin/env node",
    'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
    'if (process.argv[2] === "--version") { console.log("Docker version 29.1.3, build f52814d"); process.exit(0); }',
    `const statePath = ${JSON.stringify(statePath)};`,
    `const callsPath = ${JSON.stringify(callsPath)};`,
    `const networkStatePath = ${JSON.stringify(networkStatePath)};`,
    `const malformedInspections = ${JSON.stringify(options.malformedInspections === true)};`,
    `const corruptLaunchLabelAfterRun = ${JSON.stringify(options.corruptLaunchLabelAfterRun === true)};`,
    `const failPorts = ${JSON.stringify(options.failPorts === true)};`,
    "const args = process.argv.slice(2);",
    'appendFileSync(callsPath, `${JSON.stringify(args)}\\n`);',
    'const state = JSON.parse(readFileSync(statePath, "utf8"));',
    'const save = () => writeFileSync(statePath, JSON.stringify(state));',
    "const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };",
    "const labels = () => { const result = {}; for (let i = 0; i < args.length; i += 1) { if (args[i] !== \"--label\") continue; const [key, ...rest] = args[i + 1].split(\"=\"); result[key] = rest.join(\"=\"); } return result; };",
    "const networks = JSON.parse(readFileSync(networkStatePath, \"utf8\"));",
    "const saveNetworks = () => writeFileSync(networkStatePath, JSON.stringify(networks));",
    "const findNetwork = (target) => networks.find((network) => network.name === target || network.id === target);",
    "if (args[0] === \"network\") {",
    "  const target = args[args.length - 1];",
    "  if (args[1] === \"create\") {",
    "    if (findNetwork(target)) { process.stderr.write(\"network already exists\\n\"); process.exit(1); }",
    "    const id = target.slice(-64); networks.push({ id, name: target, labels: labels() }); saveNetworks(); process.stdout.write(`${id}\\n`); process.exit(0);",
    "  }",
    "  const network = findNetwork(target);",
    "  if (!network) { process.stderr.write(\"network not found\\n\"); process.exit(1); }",
    "  if (args[1] === \"inspect\") { process.stdout.write(JSON.stringify({ Id: network.id, Name: network.name, Labels: network.labels })); process.exit(0); }",
    "  if (args[1] === \"rm\") {",
    "    if (state.container) { process.stderr.write(\"network has active endpoints\\n\"); process.exit(1); }",
    "    networks.splice(networks.indexOf(network), 1); saveNetworks(); process.exit(0);",
    "  }",
    "  process.exit(42);",
    "}",
    "if (args[0] === \"exec\") {",
    "  if (args.length !== 6 || args[1] !== \"-i\" || args[2] !== \"-u\" || args[3] !== \"root\" || !state.container || args[4] !== state.container.id || args[5] !== \"/usr/local/lib/omega-browser-takeover/accept-cdp-token\") process.exit(1);",
    "  await new Promise((resolve) => { process.stdin.on(\"end\", resolve); process.stdin.resume(); });",
    "  process.exit(0);",
    "}",
    "const inspect = (container) => ({",
    '  Id: container.id, Name: `/${container.name}`, Image: `sha256:${"e".repeat(64)}`,',
    '  Created: "2026-01-01T00:00:00.000Z",',
    '  State: { Running: true, StartedAt: "2026-01-01T00:00:01.000Z", FinishedAt: "0001-01-01T00:00:00Z" },',
    '  HostConfig: { NetworkMode: "bridge", Memory: 2147483648, MemorySwap: 2147483648, NanoCpus: 0, PidsLimit: 1024, ReadonlyRootfs: false, CapDrop: null, SecurityOpt: ["no-new-privileges"], Tmpfs: null },',
    '  Config: { Labels: container.labels, User: "" }, Mounts: []',
    "});",
    'if (args[0] === "inspect") {',
    "  const target = args[args.length - 1];",
    "  if (state.container && (state.container.id === target || state.container.name === target)) {",
    "    process.stdout.write(JSON.stringify(malformedInspections ? [{ Id: state.container.id, Name: `/${state.container.name}` }] : [inspect(state.container)])); process.exit(0);",
    "  }",
    '  process.stderr.write("Error: No such container\\n"); process.exit(1);',
    "}",
    'if (args[0] === "run") {',
    '  const name = option("--name");',
    '  if (state.container && state.container.name === name) { process.stderr.write("Conflict: container name is already in use\\n"); process.exit(125); }',
    '  const id = "c".repeat(64); state.container = { id, name, labels: labels() };',
    '  if (corruptLaunchLabelAfterRun) state.container.labels["omega.sandbox.launch"] = "f".repeat(64); save();',
    '  const cidfile = option("--cidfile"); if (cidfile) writeFileSync(cidfile, `${id}\\n`, { mode: 0o600 });',
    '  process.stdout.write(`${id}\\n`); process.exit(0);',
    "}",
    'if (args[0] === "ps") {',
    '  const filters = []; for (let i = 0; i < args.length; i += 1) if (args[i] === "--filter" && args[i + 1]?.startsWith("label=")) filters.push(args[i + 1].slice(6));',
    '  const matches = state.container && filters.every((filter) => { const [key, ...rest] = filter.split("="); return state.container.labels[key] === rest.join("="); });',
    '  if (matches) process.stdout.write(`${state.container.id}\\n`); process.exit(0);',
    "}",
    'if (args[0] === "port") {',
    '  if (failPorts || !state.container || args[1] !== state.container.id) process.exit(1);',
    '  process.stdout.write(`127.0.0.1:${Number(args[2]) + 10000}\\n`); process.exit(0);',
    "}",
    'if (args[0] === "rm" && args[1] === "-f") {',
    '  if (state.container && (args[2] === state.container.id || args[2] === state.container.name)) { state.container = null; save(); process.exit(0); }',
    '  process.stderr.write("Error: No such container\\n"); process.exit(1);',
    "}",
    "process.exit(42);"
  ].join("\n"), "utf8");
  chmodSync(runtime, 0o755);
  return { runtime, statePath, callsPath };
}

function fakeBrowserCalls(callsPath: string): readonly string[][] {
  return readFileSync(callsPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

describe("container sandbox portable release guards", () => {
  it.skipIf(process.platform !== "win32")("fails before allocation when POSIX ownership proof is unavailable", async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-csbx-no-capability-"));
    try {
      const provider = createContainerSandboxProvider({ baseDir, binaryPath: BOGUS_BINARY });
      await expect(provider.createWorkspace()).rejects.toMatchObject({ code: "invalid_config" });
      expect(existsSync(baseDir)).toBe(true);
      expect((await provider.isAvailable()).reason).toBe("invalid_config");
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("starts and stops browser takeover only by a verified full immutable ID", async () => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-browser-id-lifecycle-")));
    const fake = createFakeBrowserRuntime(scratch);
    const provider = createContainerSandboxProvider({
      baseDir: path.join(scratch, "private-base"),
      binaryPath: fake.runtime
    });
    try {
      const handle = await provider.startBrowserSession({ sessionId: "immutable-session", image: "fake-browser:test" });
      expect(handle.containerId).toBe("c".repeat(64));
      expect(handle.ownershipNonce).toMatch(/^[a-f0-9]{64}$/u);
      expect(handle.launchNonce).toMatch(/^[a-f0-9]{64}$/u);
      expect(handle.ownershipNonce).not.toBe(handle.launchNonce);
      expect(handle.novncPort).toBe(16080);
      expect(handle.cdpPort).toBe(19222);
      expect(Object.isFrozen(handle)).toBe(true);

      const restartedProvider = createContainerSandboxProvider({
        baseDir: path.join(scratch, "private-base"),
        binaryPath: fake.runtime
      });
      await restartedProvider.stopBrowserSession(handle);

      const calls = fakeBrowserCalls(fake.callsPath);
      const run = calls.find((call) => call[0] === "run");
      expect(run).toBeDefined();
      expect(run).toContain(`omega.sandbox.provider=${handle.providerId}`);
      expect(run).toContain(`omega.sandbox.ownership=${handle.ownershipNonce}`);
      expect(run).toContain(`omega.sandbox.launch=${handle.launchNonce}`);
      expect(calls.filter((call) => call[0] === "port").every((call) => call[1] === handle.containerId)).toBe(true);
      expect(calls.filter((call) => call[0] === "rm")).toEqual([["rm", "-f", handle.containerId]]);
      expect(calls.some((call) => call[0] === "rm" && call[2] === handle.containerName)).toBe(false);
      expect(JSON.parse(readFileSync(fake.statePath, "utf8"))).toEqual({ container: null });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("accepts an exact 256-byte browser session without leaking its bounded container", async () => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-browser-max-session-")));
    const fake = createFakeBrowserRuntime(scratch);
    const provider = createContainerSandboxProvider({
      baseDir: path.join(scratch, "private-base"),
      binaryPath: fake.runtime
    });
    const sessionId = "m".repeat(256);
    try {
      expect(Buffer.byteLength(sessionId, "utf8")).toBe(256);
      const handle = await provider.startBrowserSession({ sessionId, image: "fake-browser:test" });
      expect(handle.containerName).toBe(browserContainerName(sessionId));
      expect(Buffer.byteLength(handle.containerName, "utf8")).toBeLessThanOrEqual(128);
      await provider.stopBrowserSession(handle);
      expect(JSON.parse(readFileSync(fake.statePath, "utf8"))).toEqual({ container: null });
      expect(fakeBrowserCalls(fake.callsPath).filter((call) => call[0] === "rm"))
        .toEqual([["rm", "-f", handle.containerId]]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  // The missing-port case starts 40 fake CLI processes and waits through six seconds of polling.
  it.skipIf(process.platform === "win32").each([
    { name: "inspection", options: { malformedInspections: true }, code: "service_start_failed" },
    { name: "labels", options: { corruptLaunchLabelAfterRun: true }, code: "service_start_failed" },
    { name: "ports", options: { failPorts: true }, code: "service_unreachable" }
  ] satisfies ReadonlyArray<{
    readonly name: string;
    readonly options: FakeBrowserRuntimeOptions;
    readonly code: string;
  }>)("reaps the launch-proven full ID after post-cidfile validation failures ($name)", async (scenario) => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), `omega-browser-${scenario.name}-failure-`)));
    const fake = createFakeBrowserRuntime(scratch, undefined, scenario.options);
    const provider = createContainerSandboxProvider({
      baseDir: path.join(scratch, "private-base"),
      binaryPath: fake.runtime
    });
    try {
      await expect(provider.startBrowserSession({
        sessionId: `post-cidfile-${scenario.name}`,
        image: "fake-browser:test"
      })).rejects.toMatchObject({ code: scenario.code });
      const removals = fakeBrowserCalls(fake.callsPath).filter((call) => call[0] === "rm");
      expect(removals, scenario.name).toEqual([["rm", "-f", "c".repeat(64)]]);
      expect(removals.some((call) => call[2]?.startsWith("omega-bt-")), scenario.name).toBe(false);
      expect(JSON.parse(readFileSync(fake.statePath, "utf8")), scenario.name).toEqual({ container: null });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }, 60_000);

  it.skipIf(process.platform === "win32")("resolves the legacy browser name only through a retained immutable record", async () => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-browser-legacy-name-")));
    const fake = createFakeBrowserRuntime(scratch);
    const provider = createContainerSandboxProvider({
      baseDir: path.join(scratch, "private-base"),
      binaryPath: fake.runtime
    });
    try {
      const handle = await provider.startBrowserSession({ sessionId: "legacy-name", image: "fake-browser:test" });
      await provider.stopBrowserSession(handle.containerName);
      const removals = fakeBrowserCalls(fake.callsPath).filter((call) => call[0] === "rm");
      expect(removals).toEqual([["rm", "-f", handle.containerId]]);
      expect(removals[0]?.[2]).not.toBe(handle.containerName);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("fails closed on a browser name collision and preserves the unrelated container", async () => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-browser-name-collision-")));
    const sessionId = "collision-session";
    const foreign: FakeBrowserContainerState = {
      id: "d".repeat(64),
      name: browserContainerName(sessionId),
      labels: { "user.container": "preserve" }
    };
    const fake = createFakeBrowserRuntime(scratch, foreign, { malformedInspections: true });
    const provider = createContainerSandboxProvider({
      baseDir: path.join(scratch, "private-base"),
      binaryPath: fake.runtime
    });
    try {
      await expect(provider.startBrowserSession({ sessionId, image: "fake-browser:test" }))
        .rejects.toMatchObject({ code: "duplicate_service" });
      expect(JSON.parse(readFileSync(fake.statePath, "utf8"))).toEqual({ container: foreign });
      const calls = fakeBrowserCalls(fake.callsPath);
      expect(calls.some((call) => call[0] === "run")).toBe(false);
      expect(calls.some((call) => call[0] === "rm")).toBe(false);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("refuses browser removal after its launch labels no longer match", async () => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-browser-label-mismatch-")));
    const fake = createFakeBrowserRuntime(scratch);
    const provider = createContainerSandboxProvider({
      baseDir: path.join(scratch, "private-base"),
      binaryPath: fake.runtime
    });
    try {
      const handle = await provider.startBrowserSession({ sessionId: "label-mismatch", image: "fake-browser:test" });
      const state = JSON.parse(readFileSync(fake.statePath, "utf8")) as { container: FakeBrowserContainerState };
      state.container.labels["omega.sandbox.launch"] = "f".repeat(64);
      writeFileSync(fake.statePath, JSON.stringify(state), "utf8");

      await expect(provider.stopBrowserSession(handle)).rejects.toMatchObject({ code: "unsafe_destroy" });
      expect(JSON.parse(readFileSync(fake.statePath, "utf8"))).toEqual(state);
      expect(fakeBrowserCalls(fake.callsPath).some((call) => call[0] === "rm")).toBe(false);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("refuses browser removal when the retained immutable ID is absent", async () => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-browser-id-absent-")));
    const fake = createFakeBrowserRuntime(scratch);
    const provider = createContainerSandboxProvider({
      baseDir: path.join(scratch, "private-base"),
      binaryPath: fake.runtime
    });
    try {
      const handle = await provider.startBrowserSession({ sessionId: "id-absent", image: "fake-browser:test" });
      writeFileSync(fake.statePath, JSON.stringify({ container: null }), "utf8");
      await expect(provider.stopBrowserSession(handle)).rejects.toMatchObject({ code: "unsafe_destroy" });
      expect(fakeBrowserCalls(fake.callsPath).some((call) => call[0] === "rm")).toBe(false);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("guards browser start and stop as unsupported on Windows before invoking Docker", async () => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-browser-windows-guard-")));
    const fake = createFakeBrowserRuntime(scratch);
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
    try {
      const provider = createContainerSandboxProvider({
        baseDir: path.join(scratch, "private-base"),
        binaryPath: fake.runtime
      });
      await expect(provider.startBrowserSession({ sessionId: "windows-start" }))
        .rejects.toMatchObject({ code: "invalid_config" });
      await expect(provider.stopBrowserSession("windows-stop"))
        .rejects.toMatchObject({ code: "invalid_config" });
      expect(fakeBrowserCalls(fake.callsPath)).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("cancellation signals only an immutable label- and bind-verified launch ID", async () => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-csbx-cancel-id-")));
    const rootDir = realpathSync(mkdtempSync(path.join(scratch, "workspace-")));
    const runtime = path.join(scratch, "cancel-runtime.sh");
    const cidFile = path.join(scratch, "container-id");
    const signals = path.join(scratch, "signals.log");
    const id = "d".repeat(64);
    const launchNonce = "e".repeat(64);
    const ownership = {
      workspaceId: "cancel-workspace",
      workspaceRoot: rootDir,
      providerId: "cancel-provider",
      ownershipNonce: "f".repeat(64),
      device: lstatSync(rootDir).dev.toString(),
      inode: lstatSync(rootDir).ino.toString(),
      launchNonce
    };
    const inspection = JSON.stringify([{
      Id: id,
      Config: { Labels: {
        "omega.sandbox": "1",
        "omega.sandbox.workspace": ownership.workspaceId,
        "omega.sandbox.provider": ownership.providerId,
        "omega.sandbox.ownership": ownership.ownershipNonce,
        "omega.sandbox.launch": launchNonce
      } },
      Mounts: [{ Type: "bind", Source: rootDir, Destination: "/workspace", RW: true }]
    }]);
    writeFileSync(runtime, [
      "#!/bin/sh",
      'if [ "$1" = "run" ]; then',
      "  trap 'exit 0' TERM",
      `  printf '%s\\n' ${JSON.stringify(id)} > ${JSON.stringify(cidFile)}`,
      "  while :; do sleep 1; done",
      "fi",
      'if [ "$1" = "inspect" ]; then',
      `  printf '%s\\n' ${JSON.stringify(inspection)}`,
      "  exit 0",
      "fi",
      'if [ "$1" = "kill" ]; then',
      `  printf '%s\\n' \"$*\" >> ${JSON.stringify(signals)}`,
      "  exit 0",
      "fi",
      "exit 42"
    ].join("\n"), "utf8");
    chmodSync(runtime, 0o755);

    try {
      const controller = new AbortController();
      const running = runContainer({
        binaryPath: runtime,
        args: ["run"],
        cliEnv: {},
        containerName: "mutable-generated-name",
        timeoutMs: 10_000,
        maxOutputBytes: 4_096,
        containerIdFile: cidFile,
        terminationOwnership: ownership,
        signal: controller.signal
      });
      for (let attempt = 0; attempt < 50 && !existsSync(cidFile); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(existsSync(cidFile)).toBe(true);
      controller.abort(new Error("test cancellation"));

      const result = await running;
      expect(result.cancelled).toBe(true);
      expect(result.containerId).toBe(id);
      const calls = readFileSync(signals, "utf8");
      expect(calls).toContain(`kill --signal SIGTERM ${id}`);
      expect(calls).toContain(`kill --signal SIGKILL ${id}`);
      expect(calls).not.toContain("mutable-generated-name");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "linux")("rejects caller-authored dedicated-uid text on unsupported operating systems", async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-csbx-unsupported-capability-"));
    try {
      const provider = createContainerSandboxProvider({
        baseDir,
        binaryPath: BOGUS_BINARY,
        workspaceDeletion: {
          mode: "dedicated-uid",
          expectedUid: process.getuid?.() ?? 501,
          deploymentMarkerPath: path.join(baseDir, "caller-marker.json")
        }
      });
      await expect(provider.createWorkspace()).rejects.toMatchObject({ code: "invalid_config" });
      expect((await provider.isAvailable()).reason).toBe("invalid_config");
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("requires provider and nonce labels before removing a full workspace container ID", async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-csbx-label-proof-"));
    const rootDir = realpathSync(mkdtempSync(path.join(baseDir, "workspace-")));
    const runtime = path.join(baseDir, "runtime.sh");
    const removed = path.join(baseDir, "removed");
    const id = "d".repeat(64);
    const workspace: SandboxWorkspace = {
      id: "csbx-label-proof",
      rootDir,
      providerId: "provider-proof",
      createdAt: new Date().toISOString(),
      recoveryToken: "e".repeat(64)
    };
    const ownership = await createContainerWorkspaceRegistryRecord(workspace);
    const inspection = JSON.stringify([{
      Id: id,
      Config: { Labels: { "omega.sandbox": "1", "omega.sandbox.workspace": workspace.id } },
      Mounts: [{ Type: "bind", Source: rootDir, Destination: "/workspace", RW: true }]
    }]);
    writeFileSync(runtime, [
      "#!/bin/sh",
      `if [ "$1" = "ps" ]; then printf '%s\\n' ${JSON.stringify(id)}; exit 0; fi`,
      `if [ "$1" = "inspect" ]; then printf '%s\\n' ${JSON.stringify(inspection)}; exit 0; fi`,
      `if [ "$1" = "rm" ]; then : > ${JSON.stringify(removed)}; exit 0; fi`,
      "exit 0"
    ].join("\n"), "utf8");
    chmodSync(runtime, 0o755);
    try {
      await expect(removeWorkspaceContainers(runtime, {}, {
        workspaceId: ownership.id,
        workspaceRoot: ownership.rootDir,
        providerId: ownership.runtimeProviderId,
        ownershipNonce: ownership.ownershipNonce,
        device: ownership.device,
        inode: ownership.inode
      })).rejects.toThrow(/exact provider ownership/u);
      expect(existsSync(removed)).toBe(false);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("rejects a textually matching bind after its workspace inode is replaced during inspection", async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-csbx-bind-race-"));
    const rootDir = realpathSync(mkdtempSync(path.join(baseDir, "workspace-")));
    const heldRoot = `${rootDir}.held`;
    const runtime = path.join(baseDir, "runtime.sh");
    const id = "f".repeat(64);
    const workspace: SandboxWorkspace = {
      id: "csbx-bind-race",
      rootDir,
      providerId: "provider-bind-race",
      createdAt: new Date().toISOString(),
      recoveryToken: "a".repeat(64)
    };
    const registry = await createContainerWorkspaceRegistryRecord(workspace);
    const inspection = JSON.stringify([{
      Id: id,
      Config: { Labels: {
        "omega.sandbox": "1",
        "omega.sandbox.workspace": workspace.id,
        "omega.sandbox.provider": workspace.providerId,
        "omega.sandbox.ownership": workspace.recoveryToken
      } },
      Mounts: [{ Type: "bind", Source: rootDir, Destination: "/workspace", RW: true }]
    }]);
    writeFileSync(runtime, [
      "#!/bin/sh",
      'if [ "$1" = "inspect" ]; then',
      `  mv ${JSON.stringify(rootDir)} ${JSON.stringify(heldRoot)}`,
      `  mkdir ${JSON.stringify(rootDir)}`,
      `  printf '%s\\n' ${JSON.stringify(inspection)}`,
      "  exit 0",
      "fi",
      "exit 42"
    ].join("\n"), "utf8");
    chmodSync(runtime, 0o755);
    try {
      await expect(inspectOwnedWorkspaceContainer(runtime, {}, id, {
        workspaceId: registry.id,
        workspaceRoot: registry.rootDir,
        providerId: registry.runtimeProviderId,
        ownershipNonce: registry.ownershipNonce,
        device: registry.device,
        inode: registry.inode
      })).resolves.toBe("mismatch");
      expect(lstatSync(rootDir).ino).not.toBe(Number(registry.inode));
      expect(lstatSync(heldRoot).ino).toBe(Number(registry.inode));
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("stops a service by immutable ID and never removes a later same-name container", async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-csbx-service-id-"));
    const rootDir = realpathSync(mkdtempSync(path.join(baseDir, "workspace-")));
    const runtime = path.join(baseDir, "runtime.sh");
    const state = path.join(baseDir, "old-removed");
    const foreignRemoved = path.join(baseDir, "foreign-removed");
    const calls = path.join(baseDir, "calls.log");
    const oldId = "a".repeat(64);
    const workspace: SandboxWorkspace = {
      id: "csbx-service-id",
      rootDir,
      providerId: "provider-service",
      createdAt: new Date().toISOString(),
      recoveryToken: "b".repeat(64)
    };
    const registry = await createContainerWorkspaceRegistryRecord(workspace);
    const ownership = {
      workspaceId: registry.id,
      workspaceRoot: registry.rootDir,
      providerId: registry.runtimeProviderId,
      ownershipNonce: registry.ownershipNonce,
      device: registry.device,
      inode: registry.inode
    };
    const inspection = JSON.stringify([{
      Id: oldId,
      Config: { Labels: {
        "omega.sandbox": "1",
        "omega.sandbox.workspace": workspace.id,
        "omega.sandbox.provider": workspace.providerId,
        "omega.sandbox.ownership": workspace.recoveryToken
      } },
      Mounts: [{ Type: "bind", Source: rootDir, Destination: "/workspace", RW: true }]
    }]);
    writeFileSync(runtime, [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`,
      `if [ "$1" = "logs" ]; then exit 0; fi`,
      `if [ "$1" = "inspect" ] && [ "$4" = "${oldId}" ]; then`,
      `  if [ -f ${JSON.stringify(state)} ]; then printf 'Error: No such object\\n' >&2; exit 1; fi`,
      `  printf '%s\\n' ${JSON.stringify(inspection)}`,
      "  exit 0",
      "fi",
      `if [ "$1" = "rm" ]; then`,
      `  if [ "$3" = "${oldId}" ]; then : > ${JSON.stringify(state)}; else : > ${JSON.stringify(foreignRemoved)}; fi`,
      "  exit 0",
      "fi",
      `if [ "$1" = "stop" ]; then exit 0; fi`,
      "exit 41"
    ].join("\n"), "utf8");
    chmodSync(runtime, 0o755);
    const manager = new ContainerServiceManager(runtime, SAMPLE_POLICY, "container");
    const internal = manager as unknown as {
      readonly byWorkspace: Map<string, Map<string, unknown>>;
    };
    internal.byWorkspace.set(workspace.id, new Map([["web", {
      record: {
        id: "web",
        workspaceId: workspace.id,
        status: "running",
        providerKind: "container",
        ports: [],
        startedAt: new Date().toISOString(),
        containerRef: "omega-reused-service-name"
      },
      containerName: "omega-reused-service-name",
      containerId: oldId,
      ownership
    }]]));
    try {
      await expect(manager.stopService(workspace, "web")).resolves.toMatchObject({ status: "killed" });
      const invoked = readFileSync(calls, "utf8");
      expect(invoked).toContain(`rm -f ${oldId}`);
      expect(invoked).not.toContain("rm -f omega-reused-service-name");
      expect(existsSync(foreignRemoved)).toBe(false);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("reaps a failed service launch only after its fresh launch label proves the exact immutable ID", async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-csbx-service-failed-launch-"));
    const rootDir = realpathSync(mkdtempSync(path.join(baseDir, "workspace-")));
    const runtime = path.join(baseDir, "runtime.sh");
    const removed = path.join(baseDir, "removed");
    const launch = path.join(baseDir, "launch");
    const calls = path.join(baseDir, "calls.log");
    const containerId = "c".repeat(64);
    const workspace: SandboxWorkspace = {
      id: "csbx-failed-launch",
      rootDir,
      providerId: "provider-service",
      createdAt: new Date().toISOString(),
      recoveryToken: "d".repeat(64)
    };
    const registry = await createContainerWorkspaceRegistryRecord(workspace);
    const containerName = serviceContainerName(workspace.id, "web");
    writeFileSync(runtime, [
      "#!/bin/sh",
      `id=${JSON.stringify(containerId)}`,
      `name=${JSON.stringify(containerName)}`,
      `root=${JSON.stringify(rootDir)}`,
      `launch_file=${JSON.stringify(launch)}`,
      `removed=${JSON.stringify(removed)}`,
      `calls=${JSON.stringify(calls)}`,
      "printf '%s\\n' \"$*\" >> \"$calls\"",
      'if [ "$1" = "run" ]; then',
      '  for arg in "$@"; do case "$arg" in omega.sandbox.launch=*) printf "%s" "${arg#omega.sandbox.launch=}" > "$launch_file";; esac; done',
      '  printf "launch failed\\n" >&2',
      "  exit 125",
      "fi",
      'if [ "$1" = "inspect" ]; then',
      '  if [ -f "$removed" ]; then printf "Error: No such object\\n" >&2; exit 1; fi',
      '  [ "$4" = "$name" ] || exit 41',
      '  launch_nonce=$(cat "$launch_file")',
      `  printf '[{"Id":"%s","Name":"/%s","Image":"sha256:${"e".repeat(64)}","Created":"2026-01-01T00:00:00.000Z","State":{"StartedAt":"2026-01-01T00:00:01.000Z","FinishedAt":"2026-01-01T00:00:02.000Z","Running":false},"HostConfig":{"NetworkMode":"bridge","Memory":0,"MemorySwap":0,"NanoCpus":0,"PidsLimit":0,"ReadonlyRootfs":true,"CapDrop":[],"SecurityOpt":[],"Tmpfs":{}},"Config":{"User":"","Labels":{"omega.sandbox":"1","omega.sandbox.workspace":"${workspace.id}","omega.sandbox.provider":"${workspace.providerId}","omega.sandbox.ownership":"${workspace.recoveryToken}","omega.sandbox.launch":"%s"}},"Mounts":[{"Type":"bind","Source":"%s","Destination":"/workspace","RW":true}]}]\\n' "$id" "$name" "$launch_nonce" "$root"`,
      "  exit 0",
      "fi",
      'if [ "$1" = "rm" ]; then [ "$3" = "$id" ] || exit 42; : > "$removed"; exit 0; fi',
      "exit 43"
    ].join("\n"), "utf8");
    chmodSync(runtime, 0o755);
    const manager = new ContainerServiceManager(runtime, SAMPLE_POLICY, "container");
    try {
      await expect(manager.startService(workspace, registry, rootDir, {
        id: "web",
        command: "sh",
        ports: [{ containerPort: 8080 }]
      })).rejects.toMatchObject({ code: "service_start_failed" });
      const invoked = readFileSync(calls, "utf8");
      expect(existsSync(removed)).toBe(true);
      expect(invoked).toContain(`rm -f ${containerId}`);
      expect(invoked).not.toContain(`rm -f ${containerName}`);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("does not remove a same-name service replacement after a failed launch", async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-csbx-service-name-replacement-"));
    const rootDir = realpathSync(mkdtempSync(path.join(baseDir, "workspace-")));
    const runtime = path.join(baseDir, "runtime.sh");
    const removed = path.join(baseDir, "replacement-removed");
    const containerId = "f".repeat(64);
    const workspace: SandboxWorkspace = {
      id: "csbx-name-replacement",
      rootDir,
      providerId: "provider-service",
      createdAt: new Date().toISOString(),
      recoveryToken: "a".repeat(64)
    };
    const registry = await createContainerWorkspaceRegistryRecord(workspace);
    const containerName = serviceContainerName(workspace.id, "web");
    const replacement = JSON.stringify([{
      Id: containerId,
      Name: `/${containerName}`,
      Image: `sha256:${"b".repeat(64)}`,
      Created: "2026-01-01T00:00:00.000Z",
      State: { StartedAt: "2026-01-01T00:00:01.000Z", FinishedAt: "2026-01-01T00:00:02.000Z", Running: false },
      HostConfig: {
        NetworkMode: "bridge", Memory: 0, MemorySwap: 0, NanoCpus: 0, PidsLimit: 0,
        ReadonlyRootfs: true, CapDrop: [], SecurityOpt: [], Tmpfs: {}
      },
      Config: { User: "", Labels: {
        "omega.sandbox": "1",
        "omega.sandbox.workspace": workspace.id,
        "omega.sandbox.provider": workspace.providerId,
        "omega.sandbox.ownership": workspace.recoveryToken
      } },
      Mounts: [{ Type: "bind", Source: rootDir, Destination: "/workspace", RW: true }]
    }]);
    writeFileSync(runtime, [
      "#!/bin/sh",
      'if [ "$1" = "run" ]; then printf "name already in use\\n" >&2; exit 125; fi',
      `if [ "$1" = "inspect" ] && [ "$4" = ${JSON.stringify(containerName)} ]; then printf '%s\\n' ${JSON.stringify(replacement)}; exit 0; fi`,
      `if [ "$1" = "rm" ]; then : > ${JSON.stringify(removed)}; exit 0; fi`,
      "exit 41"
    ].join("\n"), "utf8");
    chmodSync(runtime, 0o755);
    const manager = new ContainerServiceManager(runtime, SAMPLE_POLICY, "container");
    try {
      await expect(manager.startService(workspace, registry, rootDir, {
        id: "web",
        command: "sh",
        ports: [{ containerPort: 8080 }]
      })).rejects.toMatchObject({ code: "unsafe_destroy" });
      expect(existsSync(removed)).toBe(false);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("rejects live same-device bind and tmpfs boundaries when mount privileges are available", async (context) => {
    const baseDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-csbx-live-mount-")));
    const sourceRoot = realpathSync(mkdtempSync(path.join(baseDir, "source-")));
    const targetRoot = realpathSync(mkdtempSync(path.join(baseDir, "target-")));
    const bindSource = path.join(baseDir, "bind-source");
    const bindMount = path.join(sourceRoot, "bind-mount");
    const tmpfsMount = path.join(sourceRoot, "tmpfs-mount");
    mkdirSync(bindSource);
    mkdirSync(bindMount);
    mkdirSync(tmpfsMount);
    const source: SandboxWorkspace = {
      id: "csbx-live-mount-source",
      rootDir: sourceRoot,
      providerId: "provider-live-mount",
      createdAt: new Date().toISOString(),
      recoveryToken: "1".repeat(64)
    };
    const target: SandboxWorkspace = {
      id: "csbx-live-mount-target",
      rootDir: targetRoot,
      providerId: "provider-live-mount",
      createdAt: new Date().toISOString(),
      recoveryToken: "2".repeat(64)
    };
    const sourceIdentity = await createContainerWorkspaceRegistryRecord(source);
    const targetIdentity = await createContainerWorkspaceRegistryRecord(target);
    try {
      try {
        await execFileP("mount", ["--bind", bindSource, bindMount]);
      } catch (error) {
        context.skip(`mount capability unavailable: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      writeFileSync(path.join(bindMount, "bound.txt"), "bound", "utf8");
      expect(lstatSync(bindSource).dev).toBe(lstatSync(sourceRoot).dev);
      await expect(copyHostWorkspaceForVerification(source, target, {}, {
        sourceIdentity,
        targetIdentity
      })).rejects.toMatchObject({ code: "invalid_workspace" });
      await execFileP("umount", [bindMount]);

      await execFileP("mount", ["-t", "tmpfs", "tmpfs", tmpfsMount]);
      writeFileSync(path.join(tmpfsMount, "mounted.txt"), "mounted", "utf8");
      await expect(copyHostWorkspaceForVerification(source, target, {}, {
        sourceIdentity,
        targetIdentity
      })).rejects.toMatchObject({ code: "invalid_workspace" });
    } finally {
      await execFileP("umount", [bindMount]).catch(() => undefined);
      await execFileP("umount", [tmpfsMount]).catch(() => undefined);
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("rejects a workspace root replaced by a same-device bind mount", async (context) => {
    const baseDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-csbx-root-mount-")));
    const rootDir = realpathSync(mkdtempSync(path.join(baseDir, "workspace-")));
    const bindSource = mkdtempSync(path.join(baseDir, "bind-source-"));
    const workspace: SandboxWorkspace = {
      id: "csbx-root-mount",
      rootDir,
      providerId: "provider-root-mount",
      createdAt: new Date().toISOString(),
      recoveryToken: "3".repeat(64)
    };
    try {
      try {
        await execFileP("mount", ["--bind", bindSource, rootDir]);
      } catch (error) {
        context.skip(`mount capability unavailable: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      expect(lstatSync(bindSource).dev).toBe(lstatSync(rootDir).dev);
      await expect(createContainerWorkspaceRegistryRecord(workspace)).rejects.toMatchObject({ code: "invalid_workspace" });
    } finally {
      await execFileP("umount", [rootDir]).catch(() => undefined);
      await rm(baseDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Block 1: host-side / no-daemon. These always run for real.
// ---------------------------------------------------------------------------
describe.skipIf(!HAS_TEST_DELETION_CAPABILITY)("ContainerSandboxProvider host-side guards (Linux capability)", () => {
  let baseDir: string;
  let artifactRoot: string;
  let artifactFs: ArtifactFS;
  const workspaces: Array<{ provider: ContainerSandboxProvider; workspace: SandboxWorkspace }> = [];

  beforeEach(async () => {
    baseDir = realpathSync(mkdtempSync(path.join(TEST_DELETION_BASE as string, "omega-csbx-host-base-")));
    artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-csbx-artifacts-"));
    artifactFs = createArtifactFs({ root: artifactRoot });
  });

  afterEach(async () => {
    for (const { provider, workspace } of workspaces.splice(0)) {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
    }
    await rm(baseDir, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  function trackedBogusProvider(): ContainerSandboxProvider {
    return createContainerSandboxProvider({ baseDir, binaryPath: BOGUS_BINARY, ...HOST_DELETION_CONFIG });
  }

  function trackedCleanRuntimeProvider(): ContainerSandboxProvider {
    const runtime = path.join(baseDir, `clean-container-runtime-${Math.random().toString(36).slice(2)}.sh`);
    writeFileSync(runtime, "#!/bin/sh\nif [ \"$1\" = \"ps\" ]; then exit 0; fi\nexit 0\n", "utf8");
    chmodSync(runtime, 0o755);
    return createContainerSandboxProvider({ baseDir, binaryPath: runtime, ...HOST_DELETION_CONFIG });
  }

  it("proves the live dedicated uid, canonical 0700 base, and root-owned deployment marker", async () => {
    const capability = await resolveContainerWorkspaceDeletionCapability(baseDir, TEST_DELETION_CONFIG);
    const baseInfo = lstatSync(baseDir);
    const markerInfo = lstatSync(TEST_DELETION_MARKER as string);
    expect(process.getuid?.()).toBe(TEST_DELETION_UID);
    expect(process.geteuid?.()).toBe(TEST_DELETION_UID);
    expect(capability.expectedUid).toBe(TEST_DELETION_UID);
    expect(capability.baseDir).toBe(baseDir);
    expect(baseInfo.uid).toBe(TEST_DELETION_UID);
    expect(baseInfo.mode & 0o7777).toBe(0o700);
    expect(markerInfo.uid).toBe(0);
    expect(markerInfo.isFile()).toBe(true);
    expect(markerInfo.mode & 0o022).toBe(0);
  });

  async function freshWorkspace(provider: ContainerSandboxProvider): Promise<SandboxWorkspace> {
    const workspace = await provider.createWorkspace({ prefix: "test" });
    workspaces.push({ provider, workspace });
    return workspace;
  }

  it("maps a bogus runtime binary to a typed daemon_unavailable error (real spawn failure)", async () => {
    const provider = trackedBogusProvider();
    const workspace = await freshWorkspace(provider);
    await expect(provider.exec(workspace, { command: "echo", args: ["hi"] })).rejects.toMatchObject({
      name: "ContainerSandboxError",
      code: "daemon_unavailable"
    });
  });

  it("isContainerRuntimeAvailable reports unavailable with a typed reason for a bogus binary", async () => {
    const probe = await isContainerRuntimeAvailable({ binaryPath: BOGUS_BINARY, image: IMAGE, timeoutMs: 5_000 });
    expect(probe.available).toBe(false);
    expect(probe.reason).toBe("daemon_unavailable");
    expect(probe.binaryPath).toBe(BOGUS_BINARY);
    expect(typeof probe.detail).toBe("string");
  });

  it("throws invalid_command on an empty command", async () => {
    const provider = trackedBogusProvider();
    const workspace = await freshWorkspace(provider);
    await expect(provider.exec(workspace, { command: "   " })).rejects.toMatchObject({ code: "invalid_command" });
  });

  it("throws invalid_workspace when the rootDir does not exist", async () => {
    const provider = trackedBogusProvider();
    const ghost: SandboxWorkspace = {
      id: "csbx-ghost",
      rootDir: path.join(baseDir, "does-not-exist"),
      providerId: "p",
      createdAt: new Date().toISOString()
    };
    await expect(provider.exec(ghost, { command: "echo" })).rejects.toMatchObject({ code: "invalid_workspace" });
  });

  it("throws path_escape when cwd escapes the workspace root", async () => {
    const provider = trackedBogusProvider();
    const workspace = await freshWorkspace(provider);
    await expect(provider.exec(workspace, { command: "echo", cwd: "../escape" })).rejects.toMatchObject({
      code: "path_escape"
    });
  });

  it("destroyWorkspace refuses a path this provider did not create, and is idempotent", async () => {
    const provider = trackedCleanRuntimeProvider();
    const foreignRoot = mkdtempSync(path.join(os.tmpdir(), "omega-csbx-foreign-"));
    try {
      const foreign: SandboxWorkspace = {
        id: "csbx-foreign",
        rootDir: foreignRoot,
        providerId: "p",
        createdAt: new Date().toISOString()
      };
      await expect(provider.destroyWorkspace(foreign)).rejects.toMatchObject({ code: "unsafe_destroy" });

      const workspace = await provider.createWorkspace({ baseDir, prefix: "destroyme" });
      const liveRegistry = (provider as unknown as { readonly created: ReadonlyMap<string, unknown> }).created;
      expect(liveRegistry.size).toBe(1);
      await provider.destroyWorkspace(workspace);
      expect(liveRegistry.size).toBe(0);
      // Second destroy of the same (now-gone) workspace is a no-op, not an error.
      await expect(provider.destroyWorkspace(workspace)).resolves.toBeUndefined();
      // Object-identity tombstones permit only the original handle; a copied replay is unregistered and unsafe.
      mkdirSync(workspace.rootDir);
      const replacementProof = path.join(workspace.rootDir, "replacement.txt");
      writeFileSync(replacementProof, "replacement survives stale replay", "utf8");
      await expect(provider.destroyWorkspace({ ...workspace })).rejects.toMatchObject({ code: "unsafe_destroy" });
      await expect(provider.destroyWorkspace(workspace)).resolves.toBeUndefined();
      expect(readFileSync(replacementProof, "utf8")).toBe("replacement survives stale replay");
    } finally {
      await rm(foreignRoot, { recursive: true, force: true });
    }
  });

  it("fails closed on workspace deletion without an explicit dedicated-uid boundary", async () => {
    const provider = trackedCleanRuntimeProvider();
    const workspace = await freshWorkspace(provider);
    const ownership = await createContainerWorkspaceRegistryRecord(workspace);

    await expect(destroyHostWorkspace({ ownership, baseDir })).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(existsSync(workspace.rootDir)).toBe(true);
  });

  it("rejects an empty or unregistered workspace ID before selecting runtime cleanup", async () => {
    const provider = trackedCleanRuntimeProvider();
    const workspace = await freshWorkspace(provider);
    const proof = path.join(workspace.rootDir, "must-not-delete.txt");
    writeFileSync(proof, "still owned", "utf8");

    await expect(provider.destroyWorkspace({ ...workspace, id: "" })).rejects.toMatchObject({ code: "unsafe_destroy" });
    await expect(provider.destroyWorkspace({ ...workspace })).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(readFileSync(proof, "utf8")).toBe("still owned");
  });

  it("rejects cross-workspace root and nonce substitution without touching either owned workspace", async () => {
    const provider = trackedCleanRuntimeProvider();
    const first = await freshWorkspace(provider);
    const second = await freshWorkspace(provider);
    const firstProof = path.join(first.rootDir, "first.txt");
    const secondProof = path.join(second.rootDir, "second.txt");
    writeFileSync(firstProof, "first", "utf8");
    writeFileSync(secondProof, "second", "utf8");

    await expect(provider.destroyWorkspace({ ...first, rootDir: second.rootDir })).rejects.toMatchObject({ code: "unsafe_destroy" });
    await expect(provider.destroyWorkspace({ ...first, recoveryToken: second.recoveryToken })).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(readFileSync(firstProof, "utf8")).toBe("first");
    expect(readFileSync(secondProof, "utf8")).toBe("second");
  });

  it("fences an old provider epoch after durable restart adoption", async () => {
    const originalProvider = trackedCleanRuntimeProvider();
    const workspace = await freshWorkspace(originalProvider);
    const replacementProvider = trackedCleanRuntimeProvider();
    const adopted = await replacementProvider.adoptWorkspace(workspace, {
      approvedBaseDir: baseDir,
      ownershipScope: "container"
    });
    await expect(originalProvider.exec(workspace, { command: "true" })).rejects.toMatchObject({
      code: "invalid_workspace"
    });
    await replacementProvider.destroyWorkspace(adopted);
    workspaces.splice(workspaces.findIndex((entry) => entry.workspace === workspace), 1);
  });

  it("recovers cleanup after a crash between atomic detach and descriptor-relative removal", async () => {
    const originalProvider = trackedCleanRuntimeProvider();
    const workspace = await freshWorkspace(originalProvider);
    writeFileSync(path.join(workspace.rootDir, "evidence.txt"), "detached", "utf8");
    const record = (originalProvider as unknown as {
      readonly created: ReadonlyMap<string, {
        readonly runtimeProviderId: string;
        readonly ownershipNonce: string;
      }>;
    }).created.get(workspace.id)!;
    const suffix = createHash("sha256").update(record.runtimeProviderId).digest("hex").slice(0, 32);
    const trashRoot = path.join(baseDir, `.omega-csbx-trash-${suffix}`);
    const trashPath = path.join(trashRoot, `${workspace.id}-${record.ownershipNonce}`);
    mkdirSync(trashRoot, { mode: 0o700 });
    renameSync(workspace.rootDir, trashPath);

    const recoveringProvider = trackedCleanRuntimeProvider();
    await recoveringProvider.recoverWorkspaceCleanup(workspace, {
      approvedBaseDir: baseDir,
      ownershipScope: "container"
    });
    expect(existsSync(workspace.rootDir)).toBe(false);
    expect(existsSync(trashPath)).toBe(false);
    workspaces.splice(workspaces.findIndex((entry) => entry.workspace === workspace), 1);
  });

  it("restart recovery refuses an original trash tree when its public root was replaced", async () => {
    const originalProvider = trackedCleanRuntimeProvider();
    const workspace = await freshWorkspace(originalProvider);
    const originalProof = path.join(workspace.rootDir, "original.txt");
    writeFileSync(originalProof, "original", "utf8");
    const record = (originalProvider as unknown as {
      readonly created: ReadonlyMap<string, {
        readonly runtimeProviderId: string;
        readonly ownershipNonce: string;
      }>;
    }).created.get(workspace.id)!;
    const suffix = createHash("sha256").update(record.runtimeProviderId).digest("hex").slice(0, 32);
    const trashRoot = path.join(baseDir, `.omega-csbx-trash-${suffix}`);
    const trashPath = path.join(trashRoot, `${workspace.id}-${record.ownershipNonce}`);
    mkdirSync(trashRoot, { mode: 0o700 });
    renameSync(workspace.rootDir, trashPath);
    mkdirSync(workspace.rootDir);
    const replacementProof = path.join(workspace.rootDir, "replacement.txt");
    writeFileSync(replacementProof, "foreign replacement", "utf8");

    const recoveringProvider = trackedCleanRuntimeProvider();
    await expect(recoveringProvider.recoverWorkspaceCleanup(workspace, {
      approvedBaseDir: baseDir,
      ownershipScope: "container"
    })).rejects.toMatchObject({ code: "invalid_workspace" });

    expect(readFileSync(replacementProof, "utf8")).toBe("foreign replacement");
    expect(readFileSync(path.join(trashPath, "original.txt"), "utf8")).toBe("original");
  });

  it("retries a failed cross-process cleanup with durable proof without accepting a copied live handle", async () => {
    const originalProvider = trackedCleanRuntimeProvider();
    const workspace = await freshWorkspace(originalProvider);
    const runtime = path.join(baseDir, `recovery-retry-${Math.random().toString(36).slice(2)}.sh`);
    const writeRuntime = (psExit: number): void => {
      writeFileSync(runtime, `#!/bin/sh\nif [ "$1" = "ps" ]; then exit ${psExit}; fi\nexit 0\n`, "utf8");
      chmodSync(runtime, 0o755);
    };
    writeRuntime(42);
    const recoveringProvider = createContainerSandboxProvider({
      baseDir,
      binaryPath: runtime,
      ...HOST_DELETION_CONFIG
    });
    const recovery = {
      approvedBaseDir: baseDir,
      ownershipScope: "container"
    };

    await expect(recoveringProvider.recoverWorkspaceCleanup(workspace, recovery)).rejects.toBeInstanceOf(AggregateError);
    expect(existsSync(workspace.rootDir)).toBe(true);
    writeRuntime(0);
    await expect(recoveringProvider.recoverWorkspaceCleanup(workspace, recovery)).resolves.toBeUndefined();
    expect(existsSync(workspace.rootDir)).toBe(false);
    workspaces.splice(workspaces.findIndex((entry) => entry.workspace === workspace), 1);
  });

  it("never recursively removes a replacement created after the exact root is atomically detached", async () => {
    const provider = trackedCleanRuntimeProvider();
    const workspace = await freshWorkspace(provider);
    const ownership = await createContainerWorkspaceRegistryRecord(workspace);
    const replacementProof = path.join(workspace.rootDir, "replacement.txt");
    const deletionCapability = await resolveContainerWorkspaceDeletionCapability(baseDir, TEST_DELETION_CONFIG);

    await expect(destroyHostWorkspace({
      ownership,
      baseDir,
      deletionCapability,
      hooks: {
        afterMoveToTrash: () => {
          mkdirSync(workspace.rootDir);
          writeFileSync(replacementProof, "replacement survives", "utf8");
        }
      }
    })).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(readFileSync(replacementProof, "utf8")).toBe("replacement survives");
    expect(ownership.state).toBe("active");
  });

  it("refuses a foreign empty trash destination installed after the first occupancy check", async () => {
    const provider = trackedCleanRuntimeProvider();
    const workspace = await freshWorkspace(provider);
    const ownership = await createContainerWorkspaceRegistryRecord(workspace);
    const deletionCapability = await resolveContainerWorkspaceDeletionCapability(baseDir, TEST_DELETION_CONFIG);
    const suffix = createHash("sha256").update(ownership.runtimeProviderId).digest("hex").slice(0, 32);
    const trashPath = path.join(baseDir, `.omega-csbx-trash-${suffix}`, `${ownership.id}-${ownership.ownershipNonce}`);
    let foreignInode: number | undefined;

    await expect(destroyHostWorkspace({
      ownership,
      baseDir,
      deletionCapability,
      hooks: {
        beforeFinalIdentityCheck: () => {
          mkdirSync(trashPath);
          foreignInode = lstatSync(trashPath).ino;
        }
      }
    })).rejects.toMatchObject({ code: "unsafe_destroy" });

    expect(foreignInode).toBeDefined();
    expect(lstatSync(trashPath).ino).toBe(foreignInode);
    expect(existsSync(workspace.rootDir)).toBe(true);
    expect(ownership.state).toBe("active");
  });

  it("fails closed when the validated trash entry is swapped before recursive removal", async () => {
    const provider = trackedCleanRuntimeProvider();
    const workspace = await freshWorkspace(provider);
    const ownership = await createContainerWorkspaceRegistryRecord(workspace);
    writeFileSync(path.join(workspace.rootDir, "original.txt"), "original survives", "utf8");
    let heldOriginal: string | undefined;
    let replacementProof: string | undefined;
    const deletionCapability = await resolveContainerWorkspaceDeletionCapability(baseDir, TEST_DELETION_CONFIG);

    await expect(destroyHostWorkspace({
      ownership,
      baseDir,
      deletionCapability,
      hooks: {
        beforeRecursiveRemoval: (trashPath) => {
          heldOriginal = `${trashPath}.held`;
          renameSync(trashPath, heldOriginal);
          mkdirSync(trashPath);
          replacementProof = path.join(trashPath, "foreign.txt");
          writeFileSync(replacementProof, "foreign survives", "utf8");
        }
      }
    })).rejects.toMatchObject({ code: "unsafe_destroy" });

    expect(replacementProof).toBeDefined();
    expect(readFileSync(replacementProof!, "utf8")).toBe("foreign survives");
    expect(heldOriginal).toBeDefined();
    expect(readFileSync(path.join(heldOriginal!, "original.txt"), "utf8")).toBe("original survives");
    expect(ownership.state).toBe("active");
  });

  it.skipIf(process.platform === "win32")("revalidates the registered inode after slow runtime cleanup and preserves a substituted root", async () => {
    const runtime = path.join(baseDir, "slow-cleanup-runtime.sh");
    const cleanupStarted = path.join(baseDir, "cleanup-started");
    const allowCleanup = path.join(baseDir, "allow-cleanup");
    writeFileSync(runtime, [
      "#!/bin/sh",
      'if [ "$1" = "ps" ]; then',
      `  : > ${JSON.stringify(cleanupStarted)}`,
      `  while [ ! -f ${JSON.stringify(allowCleanup)} ]; do sleep 0.02; done`,
      "  exit 0",
      "fi",
      "exit 0"
    ].join("\n"), "utf8");
    chmodSync(runtime, 0o755);
    const provider = createContainerSandboxProvider({ baseDir, binaryPath: runtime, ...HOST_DELETION_CONFIG });
    const workspace = await provider.createWorkspace({ prefix: "replacement-race" });
    workspaces.push({ provider, workspace });
    const originalProof = path.join(workspace.rootDir, "original.txt");
    const heldRoot = `${workspace.rootDir}.held`;
    writeFileSync(originalProof, "original survives", "utf8");

    const destroying = provider.destroyWorkspace(workspace);
    const deadline = Date.now() + 5_000;
    while (!existsSync(cleanupStarted) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(cleanupStarted)).toBe(true);
    renameSync(workspace.rootDir, heldRoot);
    mkdirSync(workspace.rootDir);
    const replacementProof = path.join(workspace.rootDir, "replacement.txt");
    writeFileSync(replacementProof, "replacement survives", "utf8");
    writeFileSync(allowCleanup, "continue", "utf8");

    await expect(destroying).rejects.toBeInstanceOf(AggregateError);
    expect(readFileSync(replacementProof, "utf8")).toBe("replacement survives");
    expect(readFileSync(path.join(heldRoot, "original.txt"), "utf8")).toBe("original survives");

    await rm(workspace.rootDir, { recursive: true, force: true });
    renameSync(heldRoot, workspace.rootDir);
    writeFileSync(runtime, '#!/bin/sh\nif [ "$1" = "ps" ]; then exit 0; fi\nexit 0\n', "utf8");
    await provider.destroyWorkspace(workspace);
    workspaces.splice(workspaces.findIndex((entry) => entry.workspace === workspace), 1);
  });

  it("closes exec and service admission before destroy waits for an already-admitted service start", async () => {
    const provider = trackedCleanRuntimeProvider();
    const workspace = await freshWorkspace(provider);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const serviceManager = (provider as unknown as {
      readonly serviceManager: {
        startService(...args: unknown[]): Promise<unknown>;
        stopAll(workspace: SandboxWorkspace): Promise<void>;
      };
    }).serviceManager;
    const startService = vi.spyOn(serviceManager, "startService").mockImplementation(async () => {
      entered();
      await gate;
      return {
        id: "held",
        workspaceId: workspace.id,
        status: "running",
        providerKind: "container",
        ports: [],
        startedAt: new Date().toISOString()
      };
    });
    const stopAll = vi.spyOn(serviceManager, "stopAll").mockResolvedValue(undefined);
    try {
      const starting = provider.startService(workspace, {
        id: "held",
        command: "sh",
        ports: [{ containerPort: 8080 }]
      });
      await started;
      const destroying = provider.destroyWorkspace(workspace);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(stopAll).not.toHaveBeenCalled();
      await expect(provider.exec(workspace, { command: "true" })).rejects.toMatchObject({ code: "invalid_workspace" });
      await expect(provider.startService(workspace, {
        id: "late",
        command: "sh",
        ports: [{ containerPort: 8081 }]
      })).rejects.toMatchObject({ code: "invalid_workspace" });

      release();
      await starting;
      await destroying;
      expect(stopAll).toHaveBeenCalledTimes(1);
      workspaces.splice(workspaces.findIndex((entry) => entry.workspace === workspace), 1);
    } finally {
      startService.mockRestore();
      stopAll.mockRestore();
      release();
    }
  });

  it("fails closed when descriptor-relative verifier staging is unavailable", async () => {
    if (process.platform === "linux") return;
    const provider = trackedBogusProvider();
    const source = await freshWorkspace(provider);
    const target = await freshWorkspace(provider);
    const sourceIdentity = await createContainerWorkspaceRegistryRecord(source);
    const targetIdentity = await createContainerWorkspaceRegistryRecord(target);
    await expect(copyHostWorkspaceForVerification(source, target, {}, {
      sourceIdentity,
      targetIdentity
    })).rejects.toMatchObject({ code: "invalid_workspace" });
  });

  it("portably rejects injected device and same-device mount boundary identities", () => {
    const stable = {
      rootDevice: "41",
      rootMountId: "9001",
      entryDevice: "41",
      entryMountId: "9001",
      relativePath: "nested"
    };
    expect(() => assertVerificationSourceBoundary(stable)).not.toThrow();
    expect(() => assertVerificationSourceBoundary({ ...stable, entryDevice: "42" })).toThrow(/mount boundary/u);
    expect(() => assertVerificationSourceBoundary({ ...stable, entryMountId: "9002" })).toThrow(/mount boundary/u);
  });

  it.skipIf(process.platform !== "linux")("rejects an injected same-device mount identity during descriptor-relative staging", async () => {
    const provider = trackedBogusProvider();
    const source = await freshWorkspace(provider);
    const target = await freshWorkspace(provider);
    mkdirSync(path.join(source.rootDir, "nested"));
    writeFileSync(path.join(source.rootDir, "nested", "inside.txt"), "must not copy", "utf8");
    const sourceIdentity = await createContainerWorkspaceRegistryRecord(source);
    const targetIdentity = await createContainerWorkspaceRegistryRecord(target);

    await expect(copyHostWorkspaceForVerification(source, target, {}, {
      sourceIdentity,
      targetIdentity,
      readMountId: async (_fd, relativePath) => relativePath === "nested" ? "injected-bind-mount" : "source-mount"
    })).rejects.toMatchObject({ code: "invalid_workspace" });
    expect(existsSync(path.join(target.rootDir, "nested", "inside.txt"))).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("rejects hardlinked regular files during descriptor-relative staging", async () => {
    const provider = trackedBogusProvider();
    const source = await freshWorkspace(provider);
    const target = await freshWorkspace(provider);
    const first = path.join(source.rootDir, "first.txt");
    writeFileSync(first, "shared inode", "utf8");
    linkSync(first, path.join(source.rootDir, "second.txt"));
    const sourceIdentity = await createContainerWorkspaceRegistryRecord(source);
    const targetIdentity = await createContainerWorkspaceRegistryRecord(target);

    await expect(copyHostWorkspaceForVerification(source, target, {}, {
      sourceIdentity,
      targetIdentity
    })).rejects.toMatchObject({ code: "invalid_workspace" });
  });

  it.skipIf(process.platform !== "linux")("rejects an entry swapped to a symlink between no-follow lstat and open", async () => {
    const provider = trackedBogusProvider();
    const source = await freshWorkspace(provider);
    const target = await freshWorkspace(provider);
    const victim = path.join(source.rootDir, "victim.txt");
    const held = path.join(source.rootDir, "victim.original");
    const outside = path.join(baseDir, "outside-race-secret.txt");
    writeFileSync(victim, "safe", "utf8");
    writeFileSync(outside, "outside secret", "utf8");
    const sourceIdentity = await createContainerWorkspaceRegistryRecord(source);
    const targetIdentity = await createContainerWorkspaceRegistryRecord(target);

    await expect(copyHostWorkspaceForVerification(source, target, {}, {
      sourceIdentity,
      targetIdentity,
      beforeOpenEntry: (relativePath) => {
        if (relativePath !== "victim.txt") return;
        renameSync(victim, held);
        symlinkSync(outside, victim);
      }
    })).rejects.toMatchObject({ code: "invalid_workspace" });
    expect(existsSync(path.join(target.rootDir, "victim.txt"))).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("rejects a pathname replacement injected after a descriptor copy", async () => {
    const provider = trackedBogusProvider();
    const source = await freshWorkspace(provider);
    const target = await freshWorkspace(provider);
    const victim = path.join(source.rootDir, "victim.txt");
    const held = path.join(source.rootDir, "victim.original");
    writeFileSync(victim, "stable bytes", "utf8");
    const sourceIdentity = await createContainerWorkspaceRegistryRecord(source);
    const targetIdentity = await createContainerWorkspaceRegistryRecord(target);

    await expect(copyHostWorkspaceForVerification(source, target, {}, {
      sourceIdentity,
      targetIdentity,
      afterCopyEntry: (relativePath) => {
        if (relativePath !== "victim.txt") return;
        renameSync(victim, held);
        writeFileSync(victim, "replacement", "utf8");
      }
    })).rejects.toMatchObject({ code: "invalid_workspace" });
  });

  it.skipIf(process.platform !== "linux" || process.getuid?.() !== 0)("rejects real tmpfs and same-device bind mounts when mount privileges are available", async (context) => {
    const provider = trackedBogusProvider();
    const source = await freshWorkspace(provider);
    const target = await freshWorkspace(provider);
    const tmpfsMount = path.join(source.rootDir, "tmpfs-mount");
    const bindMount = path.join(source.rootDir, "bind-mount");
    const bindSource = path.join(baseDir, "bind-source");
    mkdirSync(tmpfsMount);
    mkdirSync(bindMount);
    mkdirSync(bindSource);
    try {
      try {
        await execFileP("mount", ["--bind", bindSource, bindMount]);
      } catch (error) {
        context.skip(`mount capability unavailable: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      writeFileSync(path.join(bindMount, "bind.txt"), "bound", "utf8");
      expect(lstatSync(bindSource).dev).toBe(lstatSync(source.rootDir).dev);
      const sourceIdentity = await createContainerWorkspaceRegistryRecord(source);
      const targetIdentity = await createContainerWorkspaceRegistryRecord(target);
      await expect(copyHostWorkspaceForVerification(source, target, {}, {
        sourceIdentity,
        targetIdentity
      })).rejects.toMatchObject({ code: "invalid_workspace" });
      await execFileP("umount", [bindMount]);

      await execFileP("mount", ["-t", "tmpfs", "tmpfs", tmpfsMount]);
      writeFileSync(path.join(tmpfsMount, "tmpfs.txt"), "mounted", "utf8");
      await expect(copyHostWorkspaceForVerification(source, target, {}, {
        sourceIdentity,
        targetIdentity
      })).rejects.toMatchObject({ code: "invalid_workspace" });
    } finally {
      await execFileP("umount", [bindMount]).catch(() => undefined);
      await execFileP("umount", [tmpfsMount]).catch(() => undefined);
    }
  });

  it.skipIf(process.platform === "win32")("retains a workspace and aggregates cleanup failures until the labelled container reaper confirms removal", async () => {
    const runtime = path.join(baseDir, "failing-container-runtime.sh");
    const containerId = "1".repeat(64);
    const writeRuntime = (body: string): void => {
      writeFileSync(runtime, `#!/bin/sh\n${body}\n`, "utf8");
      chmodSync(runtime, 0o755);
    };
    writeRuntime('if [ "$1" = "ps" ]; then exit 0; fi\nexit 0');
    const provider = createContainerSandboxProvider({ baseDir, binaryPath: runtime, ...HOST_DELETION_CONFIG });
    const workspace = await provider.createWorkspace({ prefix: "cleanup-retry" });
    workspaces.push({ provider, workspace });
    const inspection = JSON.stringify([{
      Id: containerId,
      Config: { Labels: {
        "omega.sandbox": "1",
        "omega.sandbox.workspace": workspace.id,
        "omega.sandbox.provider": workspace.providerId,
        "omega.sandbox.ownership": workspace.recoveryToken
      } },
      Mounts: [{ Type: "bind", Source: workspace.rootDir, Destination: "/workspace", RW: true }]
    }]);
    writeRuntime([
      'if [ "$1" = "ps" ]; then',
      `  printf '%s\\n' ${JSON.stringify(containerId)}`,
      "  exit 0",
      "fi",
      `if [ "$1" = "inspect" ]; then printf '%s\\n' ${JSON.stringify(inspection)}; exit 0; fi`,
      'if [ "$1" = "rm" ]; then exit 42; fi',
      "exit 0"
    ].join("\n"));
    const proof = path.join(workspace.rootDir, "retry-evidence.txt");
    writeFileSync(proof, "retain this until removal is confirmed", "utf8");
    const serviceCleanupFailure = new Error("managed service cleanup failed");
    const serviceManager = (provider as unknown as {
      readonly serviceManager: { stopAll(workspace: SandboxWorkspace): Promise<void> };
    }).serviceManager;
    const stopAll = vi.spyOn(serviceManager, "stopAll").mockRejectedValueOnce(serviceCleanupFailure);

    try {
      const failure = await provider.destroyWorkspace(workspace).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toHaveLength(2);
      expect((failure as AggregateError).errors[0]).toBe(serviceCleanupFailure);
      expect(existsSync(workspace.rootDir)).toBe(true);
      expect(readFileSync(proof, "utf8")).toBe("retain this until removal is confirmed");

      // The same provider still owns the clone. Once the runtime confirms no labelled containers remain,
      // a retry may remove it; no ownership entry was discarded by the failed attempt.
      stopAll.mockRestore();
      writeRuntime('if [ "$1" = "ps" ]; then exit 0; fi\nexit 0');
      await expect(provider.destroyWorkspace(workspace)).resolves.toBeUndefined();
      expect(existsSync(workspace.rootDir)).toBe(false);
    } finally {
      stopAll.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")("rejects abbreviated workspace container IDs and retains the registered root", async () => {
    const runtime = path.join(baseDir, "short-id-runtime.sh");
    writeFileSync(runtime, '#!/bin/sh\nif [ "$1" = "ps" ]; then printf "aaaaaaaaaaaa\\n"; exit 0; fi\nexit 0\n', "utf8");
    chmodSync(runtime, 0o755);
    const provider = createContainerSandboxProvider({ baseDir, binaryPath: runtime, ...HOST_DELETION_CONFIG });
    const workspace = await provider.createWorkspace({ prefix: "short-id" });
    workspaces.push({ provider, workspace });
    const proof = path.join(workspace.rootDir, "proof.txt");
    writeFileSync(proof, "retain", "utf8");

    await expect(provider.destroyWorkspace(workspace)).rejects.toBeInstanceOf(AggregateError);
    expect(readFileSync(proof, "utf8")).toBe("retain");

    writeFileSync(runtime, '#!/bin/sh\nif [ "$1" = "ps" ]; then exit 0; fi\nexit 0\n', "utf8");
    await provider.destroyWorkspace(workspace);
  });

  it.skipIf(process.platform === "win32")("requires a provider ownership nonce before invoking the workspace reaper", async () => {
    const runtime = path.join(baseDir, "invalid-reaper-ownership-runtime.sh");
    const invoked = path.join(baseDir, "invalid-reaper-ownership-invoked");
    writeFileSync(runtime, `#!/bin/sh\n: > ${JSON.stringify(invoked)}\nexit 0\n`, "utf8");
    chmodSync(runtime, 0o755);
    const provider = trackedCleanRuntimeProvider();
    const workspace = await freshWorkspace(provider);
    const ownership = await createContainerWorkspaceRegistryRecord(workspace);

    await expect(removeWorkspaceContainers(runtime, {}, {
      workspaceId: ownership.id,
      workspaceRoot: ownership.rootDir,
      providerId: ownership.providerId,
      ownershipNonce: "f".repeat(63),
      device: ownership.device,
      inode: ownership.inode
    })).rejects.toThrow(/exact provider ownership/u);
    expect(existsSync(invoked)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("refuses a label-matched container whose inspected bind mount is not provider-owned", async () => {
    const runtime = path.join(baseDir, "wrong-ownership-runtime.sh");
    const removed = path.join(baseDir, "wrong-ownership-removed");
    const containerId = "c".repeat(64);
    writeFileSync(runtime, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(runtime, 0o755);
    const provider = createContainerSandboxProvider({ baseDir, binaryPath: runtime, ...HOST_DELETION_CONFIG });
    const workspace = await provider.createWorkspace({ prefix: "wrong-ownership" });
    workspaces.push({ provider, workspace });
    const inspection = JSON.stringify([{
      Id: containerId,
      Config: { Labels: {
        "omega.sandbox": "1",
        "omega.sandbox.workspace": workspace.id,
        "omega.sandbox.provider": workspace.providerId,
        "omega.sandbox.ownership": workspace.recoveryToken
      } },
      Mounts: [{ Type: "bind", Source: path.join(baseDir, "foreign"), Destination: "/workspace", RW: true }]
    }]);
    writeFileSync(runtime, [
      "#!/bin/sh",
      `if [ "$1" = "ps" ]; then printf '%s\\n' ${JSON.stringify(containerId)}; exit 0; fi`,
      `if [ "$1" = "inspect" ]; then printf '%s\\n' ${JSON.stringify(inspection)}; exit 0; fi`,
      `if [ "$1" = "rm" ]; then : > ${JSON.stringify(removed)}; exit 0; fi`,
      "exit 0"
    ].join("\n"), "utf8");

    await expect(provider.destroyWorkspace(workspace)).rejects.toBeInstanceOf(AggregateError);
    expect(existsSync(workspace.rootDir)).toBe(true);
    expect(existsSync(removed)).toBe(false);

    writeFileSync(runtime, '#!/bin/sh\nif [ "$1" = "ps" ]; then exit 0; fi\nexit 0\n', "utf8");
    await provider.destroyWorkspace(workspace);
  });

  it.skipIf(process.platform === "win32")("removes an inspected container by immutable ID and leaves a reused name alone", async () => {
    const runtime = path.join(baseDir, "name-reuse-runtime.sh");
    const oldId = "a".repeat(64);
    const log = path.join(baseDir, "name-reuse.log");
    const replacement = path.join(baseDir, "name-reuse-replacement.txt");
    const inspection = JSON.stringify([{
      Id: oldId,
      Name: "/omega-name-reuse",
      Image: `sha256:${"b".repeat(64)}`,
      Created: "2026-01-01T00:00:00.000Z",
      State: { StartedAt: "2026-01-01T00:00:01.000Z", FinishedAt: "2026-01-01T00:00:02.000Z", Running: false },
      HostConfig: {
        NetworkMode: "none", Memory: 0, MemorySwap: 0, NanoCpus: 0, PidsLimit: 0,
        ReadonlyRootfs: true, CapDrop: [], SecurityOpt: [], Tmpfs: {}
      },
      Config: { User: "" }
    }]);
    writeFileSync(runtime, [
      "#!/bin/sh",
      `old_id=${oldId}`,
      `log=${log}`,
      `replacement=${replacement}`,
      "printf '%s\\n' \"$*\" >> \"$log\"",
      'if [ "$1" = "inspect" ] && [ "$4" = "omega-name-reuse" ]; then',
      `  printf '%s\\n' '${inspection}'`,
      "  exit 0",
      "fi",
      'if [ "$1" = "rm" ]; then',
      '  [ "$3" = "$old_id" ] || exit 41',
      '  printf replacement > "$replacement"',
      "  exit 0",
      "fi",
      'if [ "$1" = "inspect" ] && [ "$4" = "$old_id" ]; then',
      '  printf "Error: No such object: %s\\n" "$old_id" >&2',
      "  exit 1",
      "fi",
      "exit 42"
    ].join("\n"), "utf8");
    chmodSync(runtime, 0o755);

    const found = await inspectNamedContainerStopped(runtime, {}, "omega-name-reuse");
    expect(found.status).toBe("found");
    if (found.status !== "found") return;
    await expect(removeInspectedContainerAndVerify(runtime, {}, found.container)).resolves.toBe(true);
    expect(readFileSync(replacement, "utf8")).toBe("replacement");
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain(`rm -f ${oldId}`);
    expect(calls).toContain(`inspect --type container ${oldId}`);
    expect(calls).not.toContain("rm -f omega-name-reuse");
  });

  it.skipIf(process.platform !== "linux")("opens a disposable verifier boundary without dereferencing nested symlink escapes or falling back locally", async () => {
    const provider = trackedBogusProvider();
    const source = await freshWorkspace(provider);
    const destroyWorkspace = vi.spyOn(provider, "destroyWorkspace").mockResolvedValueOnce(undefined);
    const external = path.join(baseDir, "outside-source.txt");
    const nested = path.join(source.rootDir, "nested");
    writeFileSync(external, "must stay outside the clone", "utf8");
    mkdirSync(nested);
    writeFileSync(path.join(nested, "inside.txt"), "inside", "utf8");
    symlinkSync("inside.txt", path.join(nested, "inside-link"));
    symlinkSync(external, path.join(nested, "outside-link"));
    const attempt = await provider.beginIsolatedVerificationAttempt(source);
    const target = attempt.workspace;
    expect(attempt.workspaceRoot).toBe("/workspace");
    expect(target.rootDir).not.toBe(source.rootDir);

    const copiedNested = path.join(target.rootDir, "nested");
    expect(lstatSync(path.join(copiedNested, "inside-link")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(copiedNested, "inside-link"))).toBe("inside.txt");
    expect(lstatSync(path.join(copiedNested, "outside-link")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(copiedNested, "outside-link"))).toBe(external);

    writeFileSync(path.join(copiedNested, "inside.txt"), "verifier mutation", "utf8");
    expect(readFileSync(path.join(nested, "inside.txt"), "utf8")).toBe("inside");

    await expect(attempt.exec({
      command: "pwd",
      envPassthrough: ["OMEGA_TEST_HOST_SECRET"],
      secretKeys: ["OMEGA_TEST_HOST_SECRET"],
      network: "bridge",
      extraRunArgs: ["--privileged"],
      onStdoutChunk: () => undefined,
      onExecOutput: () => undefined,
      broker: () => undefined
    } as unknown as SandboxVerificationExecInput)).rejects.toMatchObject({ code: "invalid_config" });
    await expect(attempt.exec({ command: "pwd", cwd: source.rootDir })).rejects.toMatchObject({ code: "path_escape" });
    await expect(attempt.exec({ command: "pwd" })).rejects.toMatchObject({ code: "daemon_unavailable" });

    const dispose = attempt.dispose();
    expect(attempt.dispose()).toBe(dispose);
    await dispose;
    await expect(attempt.exec({ command: "pwd" })).rejects.toThrow("disposed");
    destroyWorkspace.mockRestore();
  });

  it("preserves a cancelled staging failure when clone cleanup also fails", async () => {
    const provider = trackedBogusProvider();
    const source = await freshWorkspace(provider);
    const controller = new AbortController();
    const primary = new Error("staging cancelled");
    const cleanup = new Error("clone cleanup failed");
    let clone: SandboxWorkspace | undefined;
    const originalCreateWorkspace = provider.createWorkspace.bind(provider);
    const createWorkspace = vi.spyOn(provider, "createWorkspace").mockImplementation(async (spec) => {
      const created = await originalCreateWorkspace(spec);
      clone = created;
      controller.abort(primary);
      return created;
    });
    const destroyWorkspace = vi.spyOn(provider, "destroyWorkspace").mockRejectedValueOnce(cleanup);

    try {
      const failure = await provider.beginIsolatedVerificationAttempt(source, { signal: controller.signal }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      const errors = (failure as AggregateError).errors;
      expect(errors).toEqual([primary, cleanup]);
    } finally {
      createWorkspace.mockRestore();
      destroyWorkspace.mockRestore();
      if (clone !== undefined) {
        await provider.destroyWorkspace(clone).catch(() => undefined);
      }
    }
  });

  it.skipIf(process.platform !== "linux")("surfaces verifier disposal cleanup failures and still closes the attempt", async () => {
    const provider = trackedBogusProvider();
    const source = await freshWorkspace(provider);
    const attempt = await provider.beginIsolatedVerificationAttempt(source);
    const cleanup = new Error("verifier cleanup failed");
    const destroyWorkspace = vi.spyOn(provider, "destroyWorkspace").mockRejectedValueOnce(cleanup);

    try {
      const dispose = attempt.dispose();
      expect(attempt.dispose()).toBe(dispose);
      await expect(dispose).rejects.toBe(cleanup);
      await expect(attempt.exec({ command: "pwd" })).rejects.toThrow("disposal is in progress");
      destroyWorkspace.mockResolvedValueOnce(undefined);
      await expect(attempt.dispose()).resolves.toBeUndefined();
      await expect(attempt.exec({ command: "pwd" })).rejects.toThrow("disposed");
    } finally {
      destroyWorkspace.mockRestore();
      await provider.destroyWorkspace(attempt.workspace).catch(() => undefined);
    }
  });

  it("projects env as an allowlist: a non-allowlisted host secret is structurally absent", () => {
    const secret = `omega-secret-${Math.random().toString(36).slice(2)}`;
    process.env.OMEGA_TEST_HOST_SECRET = secret;
    try {
      const { args, cliEnvKeys } = projectEnvArgs({ env: { FOO: "bar" }, envPassthrough: ["OMEGA_TEST_HOST_SECRET"] });
      // Explicit key=value is projected; the allowlisted passthrough key is named (value off-argv).
      expect(args).toEqual(["--env", "FOO=bar", "--env", "OMEGA_TEST_HOST_SECRET"]);
      expect(cliEnvKeys).toEqual(["OMEGA_TEST_HOST_SECRET"]);
      // The secret VALUE never appears in the projected argv.
      expect(args.join(" ")).not.toContain(secret);

      // A run with NO passthrough: the secret is absent from both the argv and the CLI env.
      const none = projectEnvArgs({ env: {} });
      expect(none.args).toEqual([]);
      expect(none.cliEnvKeys).toEqual([]);
      const cliEnv = buildCliEnv(none.cliEnvKeys);
      expect(cliEnv.OMEGA_TEST_HOST_SECRET).toBeUndefined();
      // buildCliEnv only forwards named keys; the secret is present iff allowlisted.
      expect(buildCliEnv(["OMEGA_TEST_HOST_SECRET"]).OMEGA_TEST_HOST_SECRET).toBe(secret);
    } finally {
      delete process.env.OMEGA_TEST_HOST_SECRET;
    }
  });

  it("buildRunArgs emits the hardened security defaults", () => {
    const argv = buildRunArgs(SAMPLE_POLICY, {
      containerName: "omega-sbx-x-1",
      workspaceId: "csbx-x",
      providerId: "provider-x",
      ownershipNonce: "a".repeat(64),
      launchNonce: "c".repeat(64),
      workspaceHostRoot: "/host/ws",
      containerWorkdir: "/workspace",
      network: "none",
      envArgs: ["--env", "FOO=bar"],
      command: "sh",
      commandArgs: ["-c", "echo hi"]
    });
    const line = argv.join(" ");
    expect(argv[0]).toBe("run");
    expect(line).toContain("--rm");
    expect(line).toContain("--network none");
    expect(line).toContain("--memory 512m");
    expect(line).toContain("--memory-swap 512m");
    expect(line).toContain("--cpus 1");
    expect(line).toContain("--pids-limit 256");
    expect(line).toContain("--read-only");
    expect(line).toContain("--tmpfs /tmp:rw,size=64m");
    expect(line).toContain("--cap-drop ALL");
    expect(line).toContain("--security-opt no-new-privileges");
    expect(line).toContain("--user 501:20");
    expect(line).toContain("--label omega.sandbox.provider=provider-x");
    expect(line).toContain(`--label omega.sandbox.ownership=${"a".repeat(64)}`);
    expect(line).toContain(`--label omega.sandbox.launch=${"c".repeat(64)}`);
    expect(line).toContain("-v /host/ws:/workspace");
    expect(line).toContain("-w /workspace");
    // The image precedes the in-container command.
    expect(argv.indexOf("alpine:latest")).toBeLessThan(argv.indexOf("sh"));
    expect(argv.slice(-3)).toEqual(["sh", "-c", "echo hi"]);
  });

  it("buildRunArgs attaches stdin (-i) only when interactive is set (stdin without -i is silently discarded)", () => {
    const base = {
      containerName: "omega-sbx-x-1",
      workspaceId: "csbx-x",
      providerId: "provider-x",
      ownershipNonce: "a".repeat(64),
      launchNonce: "c".repeat(64),
      workspaceHostRoot: "/host/ws",
      containerWorkdir: "/workspace",
      network: "none" as const,
      envArgs: [],
      command: "cat",
      commandArgs: []
    };
    expect(buildRunArgs(SAMPLE_POLICY, base)).not.toContain("-i");
    const interactive = buildRunArgs(SAMPLE_POLICY, { ...base, interactive: true });
    expect(interactive).toContain("-i");
    // The flag must precede the image (it is a run flag, not an in-container arg).
    expect(interactive.indexOf("-i")).toBeLessThan(interactive.indexOf("alpine:latest"));
  });

  it("buildServiceRunArgs publishes ports LOOPBACK-ONLY, detached, without --rm", () => {
    const argv = buildServiceRunArgs(SAMPLE_POLICY, {
      containerName: "omega-svc-x-web",
      workspaceId: "csbx-x",
      providerId: "provider-x",
      ownershipNonce: "b".repeat(64),
      launchNonce: "d".repeat(64),
      serviceId: "web",
      workspaceHostRoot: "/host/ws",
      workdir: "/workspace",
      ports: [8080, 5173],
      envArgs: ["--env", "FOO=bar"],
      command: "sh",
      commandArgs: ["-c", "serve"]
    });
    const line = argv.join(" ");
    expect(argv[0]).toBe("run");
    // Persistent + detached: a service outlives the call and the manager owns removal (NO --rm).
    expect(line).toContain("run -d");
    expect(argv).not.toContain("--rm");
    // Publishing requires a network; bridge + a 127.0.0.1 publish keeps the binding loopback-only.
    expect(line).toContain("--network bridge");
    expect(line).toContain("-p 127.0.0.1::8080");
    expect(line).toContain("-p 127.0.0.1::5173");
    // The security-critical guarantee: NEVER published on 0.0.0.0.
    expect(line).not.toContain("0.0.0.0");
    // Same hardened isolation as exec, plus the service label for the destroy reaper.
    expect(line).toContain("--label omega.sandbox.service=web");
    expect(line).toContain(`--label omega.sandbox.launch=${"d".repeat(64)}`);
    expect(line).toContain("--cap-drop ALL");
    expect(line).toContain("--security-opt no-new-privileges");
    expect(line).toContain("--read-only");
    expect(line).toContain("-v /host/ws:/workspace");
    expect(argv.slice(-3)).toEqual(["sh", "-c", "serve"]);
  });

  it("buildServiceRunArgs propagates seccomp/AppArmor, honors isolated serviceNetwork, and refuses host/container networks", () => {
    const baseParams = {
      containerName: "omega-svc-sec",
      workspaceId: "csbx-sec",
      providerId: "provider-sec",
      ownershipNonce: "b".repeat(64),
      launchNonce: "d".repeat(64),
      serviceId: "api",
      workspaceHostRoot: "/host/ws",
      workdir: "/workspace",
      ports: [8080],
      envArgs: [],
      command: "sh",
      commandArgs: ["-c", "serve"]
    };
    const argv = buildServiceRunArgs(
      { ...SAMPLE_POLICY, seccompProfile: "/etc/omega/seccomp.json", apparmorProfile: "omega-sandbox" },
      { ...baseParams, serviceNetwork: "omega-svc-isolated" }
    );
    const line = argv.join(" ");
    expect(line).toContain("--network omega-svc-isolated");
    expect(line).toContain("--security-opt seccomp=/etc/omega/seccomp.json");
    expect(line).toContain("--security-opt apparmor=omega-sandbox");
    expect(() => buildServiceRunArgs(SAMPLE_POLICY, { ...baseParams, serviceNetwork: "host" })).toThrow(/invalid/i);
    expect(() => buildServiceRunArgs(SAMPLE_POLICY, { ...baseParams, serviceNetwork: "container:other" })).toThrow(/invalid/i);
  });

  it("buildBrowserContainerRunArgs publishes noVNC+CDP LOOPBACK-ONLY on a bridge network, detached, no --rm", () => {
    const argv = buildBrowserContainerRunArgs({
      containerName: "omega-bt-sess1",
      containerIdFile: "/private/browser.cid",
      sessionId: "sess1",
      providerId: "browser-provider",
      ownershipNonce: "a".repeat(64),
      launchNonce: "b".repeat(64),
      image: "omega-browser-takeover:dev",
      novncPort: 6080,
      cdpPort: 9222,
      memory: "2g",
      pidsLimit: 1024,
      shmSize: "1g",
      envArgs: ["--env", "START_URL=about:blank"]
    });
    const line = argv.join(" ");
    // Detached persistent object; the registry owns removal (NO --rm).
    expect(argv[0]).toBe("run");
    expect(line).toContain("run -d");
    expect(argv).not.toContain("--rm");
    // Egress REQUIRED to browse — the deliberate departure from the exec sandbox's `--network none`.
    expect(line).toContain("--network bridge");
    // BOTH ports published loopback-only; NEVER 0.0.0.0.
    expect(line).toContain("-p 127.0.0.1::6080");
    expect(line).toContain("-p 127.0.0.1::9222");
    expect(line).not.toContain("0.0.0.0");
    // Heavier, browser-shaped isolation knobs.
    expect(line).toContain("--shm-size 1g");
    expect(line).toContain("--memory 2g");
    expect(line).toContain("--memory-swap 2g");
    expect(line).toContain("--pids-limit 1024");
    expect(line).toContain("--security-opt no-new-privileges");
    // Reaping labels: session-scoped so `docker ps`/the destroy reaper can find it.
    expect(line).toContain("--label omega.sandbox.takeover=1");
    expect(line).toContain("--label omega.sandbox.takeover.session=sess1");
    expect(line).toContain("--label omega.sandbox.provider=browser-provider");
    expect(line).toContain(`--label omega.sandbox.ownership=${"a".repeat(64)}`);
    expect(line).toContain(`--label omega.sandbox.launch=${"b".repeat(64)}`);
    expect(line).toContain("--cidfile /private/browser.cid");
    // Env projected; the image (its own entrypoint) is the final arg — no bind mount, no command.
    expect(line).toContain("--env START_URL=about:blank");
    expect(argv[argv.length - 1]).toBe("omega-browser-takeover:dev");
    expect(line).not.toContain("/workspace");
    // A read-only rootfs would break headful Chromium's profile writes — must NOT be forced here.
    expect(argv).not.toContain("--read-only");
  });

  it("browserContainerName sanitizes to a docker-safe, session-scoped name", () => {
    expect(browserContainerName("sess1")).toBe("omega-bt-sess1");
    expect(browserContainerName("a/b:c d")).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
    expect(browserContainerName("a/b")).not.toBe(browserContainerName("a-b"));
    // A leading non-alphanumeric session id is still prefixed to a legal name.
    expect(browserContainerName("_weird")).toMatch(/^[a-zA-Z0-9]/);
    const maxSession = "x".repeat(256);
    const bounded = browserContainerName(maxSession);
    expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(128);
    expect(browserContainerName(maxSession)).toBe(bounded);
    expect(browserContainerName(`${"x".repeat(255)}y`)).not.toBe(bounded);
  });

  it("isolationSummary carries the container posture for evidence", () => {
    const summary = isolationSummary(SAMPLE_POLICY, "bridge");
    expect(summary).toMatchObject({
      provider: "container",
      image: "alpine:latest",
      network: "bridge",
      readOnlyRootfs: true,
      capDrop: "all",
      noNewPrivileges: true,
      workspaceMount: "/workspace",
      user: "501:20"
    });
  });

  it("mapRuntimeFailure distinguishes start failures from a non-zero container result", () => {
    expect(mapRuntimeFailure(syntheticResult({ spawnFailed: true }))).toBe("daemon_unavailable");
    expect(
      mapRuntimeFailure(syntheticResult({ exitCode: 125, stderr: "Cannot connect to the Docker daemon at unix://..." }))
    ).toBe("daemon_unavailable");
    expect(
      mapRuntimeFailure(syntheticResult({ exitCode: 125, stderr: "blob ...: input/output error" }))
    ).toBe("daemon_unavailable");
    expect(
      mapRuntimeFailure(syntheticResult({ exitCode: 125, stderr: "Unable to find image 'ghost:latest' locally ... not found" }))
    ).toBe("image_unavailable");
    expect(
      mapRuntimeFailure(syntheticResult({ exitCode: 125, stderr: "docker: Error response from daemon: something" }))
    ).toBe("container_start_failed");
    // A container that started and exited non-zero is a RESULT, not a start failure.
    expect(mapRuntimeFailure(syntheticResult({ exitCode: 7, stderr: "boom" }))).toBeUndefined();
    // A timeout is the killed container's result, never a start failure.
    expect(mapRuntimeFailure(syntheticResult({ exitCode: 137, timedOut: true, signal: "SIGKILL" }))).toBeUndefined();
  });

  it("collectArtifacts collects a seeded file and verifies it by hash", async () => {
    const provider = trackedCleanRuntimeProvider();
    const workspace = await provider.createWorkspace({ baseDir, prefix: "collect", files: { "out.txt": "hello-artifact" } });
    workspaces.push({ provider, workspace });
    const refs = await provider.collectArtifacts(workspace, ["out.txt"], artifactFs, { label: "nightly-report" });
    expect(refs).toHaveLength(1);
    expect(refs[0]!.metadata).toMatchObject({ relativePath: "out.txt", sourceLabel: "nightly-report" });
    expect(await artifactFs.getText(refs[0]!)).toBe("hello-artifact");
    expect((await artifactFs.verify(refs[0]!)).status).toBe("verified");
    // Immutable store survives workspace destruction.
    await provider.destroyWorkspace(workspace);
    expect((await artifactFs.verify(refs[0]!)).status).toBe("verified");
  });

  it("collectArtifacts rejects an in-workspace symlink that escapes the root", async () => {
    const provider = trackedBogusProvider();
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "omega-csbx-outside-"));
    const secretHostFile = path.join(outsideDir, "host-secret.txt");
    writeFileSync(secretHostFile, "SECRET-OUTSIDE-THE-WORKSPACE");
    try {
      const workspace = await provider.createWorkspace({ baseDir, prefix: "symlink" });
      workspaces.push({ provider, workspace });
      writeFileSync(path.join(workspace.rootDir, "real.txt"), "REAL-INSIDE");
      symlinkSync(secretHostFile, path.join(workspace.rootDir, "link.txt"));
      const refs = await provider.collectArtifacts(workspace, ["*.txt"], artifactFs);
      // Only real.txt is collected; the escaping symlink is rejected by the realpath guard.
      expect(refs).toHaveLength(1);
      const texts = await Promise.all(refs.map((ref) => artifactFs.getText(ref)));
      expect(texts).toEqual(["REAL-INSIDE"]);
      expect(texts.join("")).not.toContain("SECRET-OUTSIDE");
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")("ContainerSandboxProvider portable lifecycle defaults", () => {
  let parentDir: string;
  let baseDir: string;
  let runtime: string;

  beforeEach(() => {
    // macOS exposes /var as a symlink to /private/var. The capability takes a canonical base by design.
    parentDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-csbx-portable-parent-")));
    baseDir = path.join(parentDir, "auto-created-private-base");
    runtime = path.join(parentDir, "portable-clean-runtime.sh");
    writeFileSync(runtime, "#!/bin/sh\nif [ \"$1\" = \"ps\" ]; then exit 0; fi\nexit 0\n", "utf8");
    chmodSync(runtime, 0o755);
  });

  afterEach(async () => {
    await rm(parentDir, { recursive: true, force: true });
  });

  function provider(): ContainerSandboxProvider {
    // Deliberately omit workspaceDeletion: this is the public owner-private POSIX default.
    return createContainerSandboxProvider({ baseDir, binaryPath: runtime });
  }

  const recovery = (): { approvedBaseDir: string; ownershipScope: string } => ({
    approvedBaseDir: baseDir,
    ownershipScope: "portable-test"
  });

  it("auto-creates and proves an owner-private canonical portable base before lifecycle mutation", async () => {
    const sandbox = provider();
    const workspace = await sandbox.createWorkspace({ ownershipScope: "portable-test" });
    try {
      const capability = await resolveContainerWorkspaceDeletionCapability(baseDir, undefined);
      const info = lstatSync(baseDir);
      expect(capability.mode).toBe("portable");
      expect(capability.baseDir).toBe(realpathSync(baseDir));
      expect(capability.expectedUid).toBe(process.geteuid?.());
      expect(info.mode & 0o7777).toBe(0o700);
      expect(info.uid).toBe(process.geteuid?.());
      expect(workspace.rootDir.startsWith(`${baseDir}${path.sep}`)).toBe(true);
    } finally {
      await sandbox.destroyWorkspace(workspace).catch(() => undefined);
    }
  });

  it("rejects an existing non-private portable base without changing its mode", async () => {
    mkdirSync(baseDir, { mode: 0o755 });
    chmodSync(baseDir, 0o755);
    await expect(resolveContainerWorkspaceDeletionCapability(baseDir, undefined)).rejects.toMatchObject({
      code: "invalid_config"
    });
    expect(lstatSync(baseDir).mode & 0o7777).toBe(0o755);
  });

  it("keeps the old exact handle recoverable across prepared and committed adoption epochs", async () => {
    const original = provider();
    const workspace = await original.createWorkspace({ ownershipScope: "portable-test" });
    const firstRecovery = provider();
    let adopted: SandboxWorkspace | undefined;
    try {
      const prepared = await firstRecovery.prepareWorkspaceAdoption(workspace, recovery());
      expect(prepared.providerId).not.toBe(workspace.providerId);
      expect(prepared.recoveryToken).not.toBe(workspace.recoveryToken);
      await expect(original.exec(workspace, { command: "true" })).rejects.toMatchObject({ code: "invalid_workspace" });

      // Simulates a crash after prepare but before the manager can persist/commit its target handle.
      const afterPreparedCrash = provider();
      adopted = await afterPreparedCrash.adoptWorkspace(workspace, recovery());
      expect(adopted.recoveryToken).not.toBe(workspace.recoveryToken);
      await afterPreparedCrash.destroyWorkspace(adopted);
      adopted = undefined;
    } finally {
      if (adopted !== undefined) await firstRecovery.destroyWorkspace(adopted).catch(() => undefined);
      await original.destroyWorkspace(workspace).catch(() => undefined);
    }
  });

  it("keeps a persisted prepared target recoverable when the process crashes before provider commit", async () => {
    const original = provider();
    const workspace = await original.createWorkspace({ ownershipScope: "portable-test" });
    const preparingProvider = provider();
    let adopted: SandboxWorkspace | undefined;
    try {
      // This is the manager's durable state after prepare and before commit.
      const persistedTarget = await preparingProvider.prepareWorkspaceAdoption(workspace, recovery());
      const afterCommitWindowCrash = provider();
      adopted = await afterCommitWindowCrash.adoptWorkspace(persistedTarget, recovery());
      expect(adopted.providerId).not.toBe(persistedTarget.providerId);
      expect(adopted.recoveryToken).not.toBe(persistedTarget.recoveryToken);
      await afterCommitWindowCrash.destroyWorkspace(adopted);
      adopted = undefined;
    } finally {
      if (adopted !== undefined) await preparingProvider.destroyWorkspace(adopted).catch(() => undefined);
      await original.destroyWorkspace(workspace).catch(() => undefined);
    }
  });

  it("denies caller-supplied extraRunArgs by default on the main exec path (last-flag-wins escape)", async () => {
    const sandbox = provider();
    const workspace = await sandbox.createWorkspace({ ownershipScope: "portable-test" });
    try {
      // Raw runtime flags append AFTER the hardened isolation flags and the container runtime is
      // last-flag-wins, so `--privileged` / `--network host` would silently override confinement.
      // The refusal is typed and loud, and happens before the runtime is ever invoked.
      await expect(sandbox.exec(workspace, { command: "true", extraRunArgs: ["--privileged"] })).rejects.toMatchObject({
        code: "invalid_config"
      });
      await expect(
        sandbox.exec(workspace, { command: "true", extraRunArgs: ["--network", "host"] })
      ).rejects.toMatchObject({ code: "invalid_config" });
    } finally {
      await sandbox.destroyWorkspace(workspace).catch(() => undefined);
    }
  });

  it("allows old-handle cleanup after a prepared epoch when no manager can resume it", async () => {
    const original = provider();
    const workspace = await original.createWorkspace({ ownershipScope: "portable-test" });
    try {
      await provider().prepareWorkspaceAdoption(workspace, recovery());
      const cleanupRecovery = provider();
      await cleanupRecovery.recoverWorkspaceCleanup(workspace, recovery());
      expect(existsSync(workspace.rootDir)).toBe(false);
    } finally {
      await original.destroyWorkspace(workspace).catch(() => undefined);
    }
  });
});

// ---------------------------------------------------------------------------
// Block 2: real container actuation. Probed by a real smoke run; skips (with the
// real daemon error logged) when the runtime cannot run a container here.
// ---------------------------------------------------------------------------
const probe = await isContainerRuntimeAvailable({ binaryPath: DOCKER_BIN, image: IMAGE, timeoutMs: 25_000 });
if (!probe.available) {
  // eslint-disable-next-line no-console
  console.warn(
    `[sandbox-docker] container-run tests SKIPPED (no runnable daemon): reason=${probe.reason} detail=${probe.detail ?? ""}`
  );
}

// CI sets OMEGA_REQUIRE_LIVE_CONTAINER_TESTS=1 after preparing a runnable daemon and the Linux deletion
// capability, so the capability suites above and below cannot be skipped there without failing the job.
describe.runIf(process.env.OMEGA_REQUIRE_LIVE_CONTAINER_TESTS === "1")("required live container coverage", () => {
  it("has a runnable container runtime and the Linux workspace-deletion capability", () => {
    expect(probe.available, `container runtime probe: ${JSON.stringify(probe)}`).toBe(true);
    expect(
      HAS_TEST_DELETION_CAPABILITY,
      "Linux, OMEGA_TEST_CONTAINER_DELETION_BASE/_MARKER set, and OMEGA_TEST_CONTAINER_DELETION_UID equal to this uid"
    ).toBe(true);
  });
});

describe.skipIf(!probe.available || !HAS_TEST_DELETION_CAPABILITY)("ContainerSandboxProvider real container actuation", () => {
  let baseDir: string;
  let artifactRoot: string;
  let artifactFs: ArtifactFS;
  let provider: ContainerSandboxProvider;
  const workspaces: SandboxWorkspace[] = [];

  beforeEach(async () => {
    // The workspace baseDir MUST be a host path the runtime shares into its VM. On colima the
    // shared path is the home dir; `os.tmpdir()` (/var/folders on macOS) is NOT shared, so a
    // bind mount there would not reflect container writes back to the host. Use a home-based
    // base so `collectArtifacts` sees files the container produced. (Env override lets CI pick.)
    baseDir = realpathSync(mkdtempSync(path.join(TEST_DELETION_BASE as string, "omega-csbx-live-base-")));
    artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-csbx-run-artifacts-"));
    artifactFs = createArtifactFs({ root: artifactRoot });
    provider = createContainerSandboxProvider({
      baseDir,
      binaryPath: DOCKER_BIN,
      image: IMAGE,
      ...HOST_DELETION_CONFIG,
      user: await nativeLinuxHostUser()
    });
  });

  afterEach(async () => {
    for (const workspace of workspaces.splice(0)) {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
    }
    await rm(baseDir, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  }, 60_000);

  async function freshWorkspace(): Promise<SandboxWorkspace> {
    const workspace = await provider.createWorkspace({ prefix: "run" });
    workspaces.push(workspace);
    return workspace;
  }

  it("runs a real command in a container and collects a produced file by hash", async () => {
    const workspace = await freshWorkspace();
    const result = await provider.exec(workspace, { command: "sh", args: ["-c", "echo hello-from-container > out.txt"] });
    expect(result.exitCode).toBe(0);
    expect(result.evidence.cwd).toBe("/workspace");
    expect((result.evidence.metadata as Record<string, unknown>).image).toBe(IMAGE);

    const refs = await provider.collectArtifacts(workspace, ["out.txt"], artifactFs);
    expect(refs).toHaveLength(1);
    expect(await artifactFs.getText(refs[0]!)).toBe("hello-from-container\n");
    await provider.destroyWorkspace(workspace);
    expect((await artifactFs.verify(refs[0]!)).status).toBe("verified");
  }, 60_000);

  it("runs and cleans up a real default SDK container lifecycle with explicit deletion authority", async () => {
    const harness = await defineHarness({
      name: `container-sdk-${Date.now()}`,
      rootDir: artifactRoot,
      sandbox: "container",
      container: {
        baseDir,
        runtime: DOCKER_BIN,
        image: IMAGE,
        workspaceDeletion: TEST_DELETION_CONFIG!
      }
    }).start();
    try {
      const result = await harness.runGovernedCommand({
        command: "sh",
        args: ["-c", "printf sdk-lifecycle > sdk.txt"],
        collect: ["sdk.txt"]
      });
      expect(result.receipt.status).toBe("passed");
      expect(result.artifacts).toHaveLength(1);
    } finally {
      await harness.stop();
    }
  }, 120_000);

  it("emits two distinct, runtime-inspected OCI lifecycles and explicitly proves both containers absent", async () => {
    const workspace = await freshWorkspace();
    const results = await Promise.all([
      provider.exec(workspace, { command: "sh", args: ["-c", "printf first"] }),
      provider.exec(workspace, { command: "sh", args: ["-c", "printf second"] })
    ]);
    const lifecycles = results.map((result) => result.ociLifecycle);
    expect(lifecycles).toHaveLength(2);

    for (const lifecycle of lifecycles) {
      expect(lifecycle).toMatchObject({
        protocol: "omega-sandbox-oci-exec-lifecycle/v1",
        observationStatus: "observed",
        providerKind: "container",
        bootAttempted: true,
        bootSucceeded: true,
        removalConfirmed: true
      });
      if (lifecycle?.observationStatus !== "observed") {
        throw new Error("expected observed OCI lifecycle evidence");
      }
      expect(lifecycle.containerName).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
      expect(lifecycle.instanceId).toMatch(/^[a-f0-9]{64}$/);
      expect(lifecycle.imageDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(lifecycle.resourcePolicySha256).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(Date.parse(lifecycle.createdAt)).toBeLessThanOrEqual(Date.parse(lifecycle.startedAt));
      expect(Date.parse(lifecycle.startedAt)).toBeLessThanOrEqual(Date.parse(lifecycle.stoppedAt));
      expect(await containerAbsent(lifecycle.containerName)).toBe(true);
    }
    expect(new Set(lifecycles.map((lifecycle) => lifecycle?.observationStatus === "observed" ? lifecycle.instanceId : undefined)).size).toBe(2);
  }, 120_000);

  it("leaves a live replacement container alone after the inspected immutable ID loses its name", async () => {
    const name = `omega-name-reuse-live-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let replacementId: string | undefined;
    try {
      await execFileP(DOCKER_BIN, [
        "run",
        "--name",
        name,
        "--network",
        "none",
        "--read-only",
        "--pids-limit",
        "64",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--tmpfs",
        "/tmp:rw,size=16m",
        IMAGE,
        "sh",
        "-c",
        "exit 0"
      ]);
      const cliEnv = buildCliEnv([]);
      const inspection = await inspectNamedContainerStopped(DOCKER_BIN, cliEnv, name);
      expect(inspection.status).toBe("found");
      if (inspection.status !== "found") return;
      const oldId = inspection.container.id;
      await execFileP(DOCKER_BIN, ["rm", "-f", oldId]);
      const replacement = await execFileP(DOCKER_BIN, ["run", "-d", "--name", name, IMAGE, "sh", "-c", "sleep 30"]);
      replacementId = replacement.stdout.trim();
      expect(replacementId).toMatch(/^[a-f0-9]{64}$/i);

      // Docker may report an already-absent immutable ID as an idempotent successful remove.
      await expect(removeInspectedContainerAndVerify(DOCKER_BIN, cliEnv, inspection.container)).resolves.toBe(true);
      const current = await execFileP(DOCKER_BIN, ["inspect", "--type", "container", "--format", "{{.Id}}", name]);
      expect(current.stdout.trim()).toBe(replacementId);
    } finally {
      if (replacementId !== undefined) await execFileP(DOCKER_BIN, ["rm", "-f", replacementId]).catch(() => undefined);
      else await execFileP(DOCKER_BIN, ["rm", "-f", name]).catch(() => undefined);
    }
  }, 120_000);

  it("reaps a live workspace-labelled bind owner by full immutable ID before deleting its root", async () => {
    const workspace = await freshWorkspace();
    const name = `omega-workspace-reaper-live-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let leakedId: string | undefined;
    try {
      const launched = await execFileP(DOCKER_BIN, [
        "run",
        "-d",
        "--name",
        name,
        "--label",
        "omega.sandbox=1",
        "--label",
        `omega.sandbox.workspace=${workspace.id}`,
        "--label",
        `omega.sandbox.provider=${workspace.providerId}`,
        "--label",
        `omega.sandbox.ownership=${workspace.recoveryToken}`,
        "-v",
        `${workspace.rootDir}:/workspace`,
        IMAGE,
        "sh",
        "-c",
        "sleep 30"
      ]);
      leakedId = launched.stdout.trim();
      expect(leakedId).toMatch(/^[a-f0-9]{64}$/i);

      await provider.destroyWorkspace(workspace);
      workspaces.splice(workspaces.indexOf(workspace), 1);
      expect(existsSync(workspace.rootDir)).toBe(false);
      await expect(execFileP(DOCKER_BIN, ["inspect", "--type", "container", leakedId!])).rejects.toBeDefined();
      leakedId = undefined;
    } finally {
      if (leakedId !== undefined) await execFileP(DOCKER_BIN, ["rm", "-f", leakedId]).catch(() => undefined);
    }
  }, 120_000);

  it("streams the container's stdout/stderr through the live-output observer", async () => {
    const workspace = await freshWorkspace();
    const chunks: Array<{ stream: "stdout" | "stderr"; data: string }> = [];
    // Time-separated writes to both streams so at least the stdout arrives as its own observed chunk.
    const result = await provider.exec(
      workspace,
      { command: "sh", args: ["-c", "printf one; sleep 0.15; printf two 1>&2"] },
      (chunk) => chunks.push(chunk)
    );
    expect(result.exitCode).toBe(0);
    const observedStdout = chunks.filter((c) => c.stream === "stdout").map((c) => c.data).join("");
    const observedStderr = chunks.filter((c) => c.stream === "stderr").map((c) => c.data).join("");
    // The observed streams reassemble to exactly the captured container result.
    expect(observedStdout).toBe(result.stdout);
    expect(observedStderr).toBe(result.stderr);
    expect(result.stdout).toBe("one");
    expect(result.stderr).toBe("two");
  }, 60_000);

  it("pipes exec stdin into the container (regression: stdin was silently discarded without -i)", async () => {
    const workspace = await provider.createWorkspace({ label: "stdin-roundtrip" });
    workspaces.push(workspace);
    const result = await provider.exec(workspace, { command: "cat", stdin: "ROUNDTRIP_VIA_STDIN" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("ROUNDTRIP_VIA_STDIN");
  });

  it("proves the actual running exec container uses HostConfig.NetworkMode=none", async () => {
    const workspace = await freshWorkspace();
    const running = provider.exec(workspace, {
      command: "sh",
      args: ["-c", "sleep 4"]
    });
    const containerName = await runningWorkspaceContainerName(workspace.id);
    expect(containerName).toBeDefined();
    const { stdout } = await execFileP(DOCKER_BIN, [
      "inspect",
      "--type",
      "container",
      "--format",
      "{{.HostConfig.NetworkMode}}",
      containerName!
    ]);
    expect(stdout.trim()).toBe("none");
    await expect(running).resolves.toMatchObject({ exitCode: 0 });
  }, 60_000);

  it.skipIf(process.platform !== "linux")("runs verifier attempts in a separate no-network workspace with image Config.Env scrubbed", async () => {
    const imageSecret = `image-secret-${Math.random().toString(36).slice(2)}`;
    const verifierImage = `omega-csbx-verifier-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const imageDir = mkdtempSync(path.join(baseDir, "verifier-image-"));
    writeFileSync(
      path.join(imageDir, "Dockerfile"),
      `FROM ${IMAGE}\nENV OMEGA_VERIFIER_IMAGE_SECRET=${imageSecret}\n`,
      "utf8"
    );
    await execFileP(DOCKER_BIN, ["build", "--quiet", "--tag", verifierImage, imageDir]);
    const verifierProvider = createContainerSandboxProvider({
      baseDir,
      binaryPath: DOCKER_BIN,
      image: verifierImage,
      ...HOST_DELETION_CONFIG,
      // This is deliberately weaker than the verifier boundary; the attempt must still force `none`.
      network: "bridge",
      user: await nativeLinuxHostUser()
    });
    const source = await verifierProvider.createWorkspace({
      prefix: "verifier-source",
      files: { "source.txt": "solver-only", "out.txt": "spec-deliverable" }
    });
    // Keep the literal target under `/tmp`: Docker gives the verifier a private tmpfs there even on hosts
    // whose Node `os.tmpdir()` resolves to a platform-specific physical path.
    const hostOnly = path.posix.join("/tmp", `omega-csbx-verifier-host-only-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(hostOnly, "host-only", "utf8");
    symlinkSync(hostOnly, path.join(source.rootDir, "host-only-link"));

    try {
      const attempt = await verifierProvider.beginIsolatedVerificationAttempt(source);
      try {
        // This is a live containment proof: the clone preserves the hostile absolute host symlink, but the
        // provider-native write resolves it in the verifier container's `/tmp` tmpfs, never on the host.
        await attempt.writeFile("/workspace/host-only-link", "container-only");
        expect(readFileSync(hostOnly, "utf8")).toBe("host-only");
        const verifierRunning = attempt.exec({ command: "sh", args: ["-c", "sleep 4"] });
        const verifierContainerName = await runningWorkspaceContainerName(attempt.workspace.id);
        expect(verifierContainerName).toBeDefined();
        const verifierInspection = await execFileP(DOCKER_BIN, [
          "inspect",
          "--type",
          "container",
          "--format",
          "{{.HostConfig.NetworkMode}}",
          verifierContainerName!
        ]);
        expect(verifierInspection.stdout.trim()).toBe("none");
        await expect(verifierRunning).resolves.toMatchObject({ exitCode: 0 });
        const specResult = await verifyAgainstSpec({
          contract: {
            deliverables: ["/app/out.txt"],
            statedCheck: { command: "test -s /app/out.txt", expected: { kind: "exit_zero" } },
            properties: [],
            sizeLimits: []
          },
          workspaceRoot: attempt.workspaceRoot,
          exec: async (command, timeoutMs) => {
            const executed = await attempt.exec({
              command: "sh",
              args: ["-lc", command],
              ...(timeoutMs !== undefined ? { timeoutMs } : {})
            });
            return { stdout: executed.stdout, stderr: executed.stderr, exitCode: executed.exitCode };
          }
        });
        expect(specResult.passed).toBe(true);
        const result = await attempt.exec({
          command: "sh",
          args: [
            "-c",
            "test -f source.txt && printf verifier > verifier.txt; printf 'IMAGE_ENV=[%s]\\n' \"$OMEGA_VERIFIER_IMAGE_SECRET\"; pwd"
          ]
        });
        expect(result.exitCode).toBe(0);
        expect(result.evidence.cwd).toBe("/workspace");
        const metadata = result.evidence.metadata as Record<string, unknown>;
        expect((metadata.isolation as Record<string, unknown>).workspaceMount).toBe("/workspace");
        expect(result.stdout).toContain("IMAGE_ENV=[]");
        expect(result.stdout).not.toContain(imageSecret);
        expect(result.stdout).toContain("/workspace\n");
        expect(readFileSync(path.join(attempt.workspace.rootDir, "verifier.txt"), "utf8")).toBe("verifier");
        expect(() => readFileSync(path.join(source.rootDir, "verifier.txt"), "utf8")).toThrow();
      } finally {
        await attempt.dispose();
      }
    } finally {
      await verifierProvider.destroyWorkspace(source).catch(() => undefined);
      await execFileP(DOCKER_BIN, ["image", "rm", "-f", verifierImage]).catch(() => undefined);
      await rm(imageDir, { recursive: true, force: true });
      await rm(hostOnly, { force: true });
    }
  }, 120_000);

  it("does not leak a host secret into the container unless allowlisted", async () => {
    const secret = `container-secret-${Math.random().toString(36).slice(2)}`;
    process.env.OMEGA_TEST_CONTAINER_SECRET = secret;
    try {
      const workspace = await freshWorkspace();
      const scrubbed = await provider.exec(workspace, {
        command: "sh",
        args: ["-c", 'printf "[%s]" "$OMEGA_TEST_CONTAINER_SECRET"']
      });
      expect(scrubbed.stdout).toBe("[]");
      expect(scrubbed.stdout).not.toContain(secret);

      const allowed = await provider.exec(workspace, {
        command: "sh",
        args: ["-c", 'printf "[%s]" "$OMEGA_TEST_CONTAINER_SECRET"'],
        envPassthrough: ["OMEGA_TEST_CONTAINER_SECRET"]
      });
      expect(allowed.stdout).toBe(`[${secret}]`);
    } finally {
      delete process.env.OMEGA_TEST_CONTAINER_SECRET;
    }
  }, 120_000);

  it("kills the CONTAINER (not just the CLI) when a command runs past the timeout", async () => {
    const workspace = await freshWorkspace();
    const startedAt = Date.now();
    const result = await provider.exec(workspace, { command: "sh", args: ["-c", "sleep 60"], timeoutMs: 3_000 });
    const wallMs = Date.now() - startedAt;
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.signal).toBeDefined();
    // A 60s sleep killed at 3s must settle far under the sleep duration.
    expect(wallMs).toBeLessThan(30_000);
    // The differentiating claim vs. the old DockerSandbox: the CONTAINER is actually
    // reaped, not just the CLI child. Prove it via a real `docker ps` on the name.
    const containerName = (result.evidence.metadata as Record<string, unknown>).containerName as string;
    expect(typeof containerName).toBe("string");
    expect(await waitForContainerGone(containerName)).toBe(true);
  }, 60_000);

  it("treats a non-zero container exit as a result, not a thrown error", async () => {
    const workspace = await freshWorkspace();
    const result = await provider.exec(workspace, { command: "sh", args: ["-c", "exit 7"] });
    expect(result.exitCode).toBe(7);
    expect(result.timedOut).toBe(false);
  }, 60_000);

  it("mounts a read-only root fs with a writable /workspace and /tmp", async () => {
    const workspace = await freshWorkspace();
    const result = await provider.exec(workspace, {
      command: "sh",
      args: [
        "-c",
        "touch /workspace/ok && touch /tmp/ok && (touch /rootfile 2>/dev/null && echo ROOT_WRITABLE || echo ROOT_READONLY)"
      ]
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("ROOT_READONLY");
  }, 60_000);

  it("runs a PERSISTENT service container, publishes a loopback host port, serves a body, and stop reaps it", async () => {
    const workspace = await freshWorkspace();
    const body = "OMEGA_CONTAINER_SERVICE_BODY";
    const marker = "CSVC_UP";
    const inner = 8080;
    const response = `HTTP/1.1 200 OK\\r\\nContent-Length: ${body.length}\\r\\nConnection: close\\r\\n\\r\\n${body}`;
    const script = `echo ${marker}; while true; do printf '${response}' | nc -l -p ${inner}; done`;

    const record = await provider.startService(workspace, {
      id: "web",
      command: "sh",
      argv: ["-c", script],
      ports: [{ containerPort: inner, protocol: "http" }],
      healthPath: "/",
      readinessTimeoutMs: 20_000
    });

    expect(record.status).toBe("running");
    expect(typeof record.containerRef).toBe("string");
    const binding = record.ports[0]!;
    expect(binding.hostPort).toBeGreaterThan(0);
    expect(binding.host).toBe("127.0.0.1");
    expect(binding.url).toBe(`http://127.0.0.1:${binding.hostPort}`);

    // Runtime-level proof the publish is loopback-only (never 0.0.0.0): ask the daemon directly.
    const { stdout } = await execFileP(DOCKER_BIN, [
      "inspect",
      record.containerRef as string,
      "--format",
      "{{json .NetworkSettings.Ports}}"
    ]);
    expect(stdout).toContain('"HostIp":"127.0.0.1"');
    expect(stdout).not.toContain("0.0.0.0");

    // The published loopback port actually serves the fixed body.
    expect(await httpGetBodyRetry(binding.url!, body, 10)).toBe(body);

    // Captured logs carry the startup marker.
    const logs = await provider.serviceLogs(workspace, "web");
    expect(logs.stdout).toContain(marker);

    // Stop reaps the container (proved via docker ps on the name).
    const stopped = await provider.stopService(workspace, "web");
    expect(stopped.status === "killed" || stopped.status === "exited").toBe(true);
    expect(await waitForContainerGone(record.containerRef as string)).toBe(true);
  }, 120_000);

  it("leaves a replacement service container alone when its original name is reused before stop", async () => {
    const workspace = await freshWorkspace();
    const inner = 8080;
    const script = `while true; do printf 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi' | nc -l -p ${inner}; done`;
    const record = await provider.startService(workspace, {
      id: "name-reuse",
      command: "sh",
      argv: ["-c", script],
      ports: [{ containerPort: inner, protocol: "http" }],
      healthPath: "/",
      readinessTimeoutMs: 20_000
    });
    const originalName = record.containerRef as string;
    const heldName = `${originalName}-held`;
    let replacementId: string | undefined;
    try {
      await execFileP(DOCKER_BIN, ["rename", originalName, heldName]);
      const replacement = await execFileP(DOCKER_BIN, ["run", "-d", "--name", originalName, IMAGE, "sh", "-c", "sleep 30"]);
      replacementId = replacement.stdout.trim();
      expect(replacementId).toMatch(/^[a-f0-9]{64}$/iu);

      await expect(provider.stopService(workspace, "name-reuse")).resolves.toMatchObject({ status: "killed" });
      const current = await execFileP(DOCKER_BIN, ["inspect", "--type", "container", "--format", "{{.Id}}", originalName]);
      expect(current.stdout.trim()).toBe(replacementId);
    } finally {
      if (replacementId !== undefined) await execFileP(DOCKER_BIN, ["rm", "-f", replacementId]).catch(() => undefined);
      await execFileP(DOCKER_BIN, ["rm", "-f", heldName]).catch(() => undefined);
    }
  }, 120_000);

  it("destroying a workspace stops its service containers", async () => {
    const workspace = await freshWorkspace();
    const inner = 8080;
    const script = `echo UP; while true; do printf 'HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\nhi' | nc -l -p ${inner}; done`;
    const record = await provider.startService(workspace, {
      id: "doomed",
      command: "sh",
      argv: ["-c", script],
      ports: [{ containerPort: inner, protocol: "http" }],
      healthPath: "/",
      readinessTimeoutMs: 20_000
    });
    expect(record.status).toBe("running");
    const containerRef = record.containerRef as string;

    await provider.destroyWorkspace(workspace);
    workspaces.splice(0);
    expect(await waitForContainerGone(containerRef)).toBe(true);
  }, 120_000);
});
