import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSandbox,
  OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type SandboxRunCommand
} from "@omega/core";
import {
  alphaParityExecutionAttestationToJson,
  alphaParityOfficialGraderHandoffToJson,
  assertAlphaParityExecutionAttestation,
  assertAlphaParityOfficialGraderHandoff,
  assertAlphaParityReleaseAttemptExecutionAttestation,
  assertAlphaParityReleaseAttemptOfficialGraderHandoff,
  assertAlphaParityReceipt,
  claimAlphaParityReleaseAttempt,
  createAlphaParityOfficialGraderHandoffRecorder,
  createAlphaParityReleaseAttempt,
  createAlphaParityReleaseAgent,
  createAlphaParityReleaseRecorder,
  isAlphaParityExecutionAttestation,
  isAlphaParityOfficialGraderHandoff,
  isAlphaParityReceipt,
  OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_AUTHORITY,
  OMEGA_ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
  type AlphaParityOfficialHarborRuntimeReference
} from "./alpha-parity-receipt.js";
import * as alphaParityReceiptModule from "./alpha-parity-receipt.js";
import {
  createHarnessAgent,
  type ExecutedVerifierSandbox
} from "./create-harness-agent.js";
import { alphaParityProfile } from "./profiles.js";
import { createAlphaParityRuntimeComposition } from "./runtime-composition.js";

const CLAIMED_IMPLEMENTATION_ID = "caller-declared-alpha-verifier/v1";
const CLAIMED_IMAGE_ID = `sha256:${"a".repeat(64)}`;
const CLAIMED_CONTAINER_ID = "b".repeat(64);
const TASK_RUNTIME_IMAGE_ID = `sha256:${"f".repeat(64)}`;
const TASK_RUNTIME_CONTAINER_ID = "c".repeat(64);
const TASK_RUNTIME_REPOSITORY_DIGEST = `registry.example/terminal-bench-task@sha256:${"d".repeat(64)}`;
const TASK_RUNTIME_LEASE_ID = "omega-terminal-bench-task-lease";
const TASK_RUNTIME_NONCE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MECHANISM = "Run `cat` with input `unchanged`; it must output `unchanged`.";
const tempRoots: string[] = [];

const {
  consumedOfficialHarborRuntimeReferences,
  execFileSyncMock,
  hostIssuedOfficialHarborRuntimeReferences,
  observedExecutionAcceptances
} = vi.hoisted(() => ({
  consumedOfficialHarborRuntimeReferences: new WeakSet<object>(),
  execFileSyncMock: vi.fn(),
  hostIssuedOfficialHarborRuntimeReferences: new WeakSet<object>(),
  observedExecutionAcceptances: new WeakMap<object, unknown>()
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: execFileSyncMock,
}));
vi.mock("@omega/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/core")>()),
  getObservedExecutedSpecAcceptance: (output: object) => observedExecutionAcceptances.get(output)
}));
vi.mock("@omega/bench", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/bench")>()),
  consumeTerminalBenchOfficialHarborRuntimeReference: (
    reference: unknown,
    expected: { readonly taskId: string; readonly taskBindingSha256: string }
  ) => {
    if (
      reference === null ||
      typeof reference !== "object" ||
      !hostIssuedOfficialHarborRuntimeReferences.has(reference)
    ) {
      throw new Error(
        "Official Harbor runtime reference was not issued by a live host capability in this process."
      );
    }
    if (consumedOfficialHarborRuntimeReferences.has(reference)) {
      throw new Error("Official Harbor runtime reference is single-use for completion handoff.");
    }
    const runtime = reference as {
      readonly taskId?: unknown;
      readonly taskBindingSha256?: unknown;
    };
    if (
      runtime.taskId !== expected.taskId ||
      runtime.taskBindingSha256 !== expected.taskBindingSha256
    ) {
      throw new Error("Official Harbor runtime reference belongs to another release task.");
    }
    consumedOfficialHarborRuntimeReferences.add(reference);
    return reference;
  }
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  execFileSyncMock.mockReset();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function terminalBenchReleaseDockerFixture(): {
  readonly privateDocker: string;
  readonly pathDocker: string;
  readonly imageInspection: string;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-alpha-release-docker-")));
  tempRoots.push(root);
  const runDir = join(root, "campaign");
  const privateDir = join(runDir, ".private");
  const privateBin = join(runDir, ".private", "process-environment", "bin");
  const toolchainBin = join(root, "toolchain-bin");
  mkdirSync(privateBin, { recursive: true, mode: 0o700 });
  mkdirSync(toolchainBin, { recursive: true, mode: 0o700 });
  for (const directory of [root, runDir, privateDir]) chmodSync(directory, 0o700);
  const privateDocker = join(privateBin, "docker");
  const pathDocker = join(toolchainBin, "docker");
  const bytes = Buffer.from("#!/bin/sh\nexit 0\n", "utf8");
  for (const docker of [privateDocker, pathDocker]) {
    writeFileSync(docker, bytes, { mode: 0o500 });
    chmodSync(docker, 0o500);
  }
  const dockerSha256 = createHash("sha256").update(bytes).digest("hex");
  const dockerfileSha256 = "c".repeat(64);
  for (const [name, value] of Object.entries({
    PATH: toolchainBin,
    OMEGA_TERMINAL_BENCH_RELEASE_OUTPUT_BOUNDARY: JSON.stringify({
      kind: "omega-terminal-bench-release-output-boundary/v1",
      releaseRoot: root,
      runDir,
      privateDir,
      rootIdentity: releaseOutputDirectoryIdentity(root),
      runIdentity: releaseOutputDirectoryIdentity(runDir),
      privateIdentity: releaseOutputDirectoryIdentity(privateDir),
    }),
    TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
    TUI_SIM_RELEASE_TASK_ID: "terminal-bench-2-1-test",
    TUI_SIM_RELEASE_TASK_BINDING_SHA256: "d".repeat(64),
    OMEGA_TUI_SIM_HARD_ISOLATION: "1",
    OMEGA_TUI_SIM_SANDBOX_IMAGE: CLAIMED_IMAGE_ID,
    OMEGA_TUI_SIM_SANDBOX_IMAGE_ID: CLAIMED_IMAGE_ID,
    OMEGA_TUI_SIM_SANDBOX_RUNTIME_KIND: "model-sandbox",
    OMEGA_TUI_SIM_SANDBOX_WORKSPACE_ROOT: "/workspace",
    TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID: CLAIMED_IMAGE_ID,
    TUI_SIM_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256: dockerfileSha256,
    OMEGA_TUI_SIM_SANDBOX_DOCKERFILE_SHA256: dockerfileSha256,
    TUI_SIM_RELEASE_DOCKER_BIN: privateDocker,
    TUI_SIM_RELEASE_DOCKER_BIN_SHA256: dockerSha256,
  })) {
    vi.stubEnv(name, value);
  }
  const imageInspection = JSON.stringify({
    Id: CLAIMED_IMAGE_ID,
    Architecture: "amd64",
    Config: {
      Labels: {
        "org.opencontainers.image.omega.model-sandbox.dockerfile-sha256": dockerfileSha256,
        "org.opencontainers.image.omega.model-sandbox.platform": "linux/amd64",
      },
    },
  });
  execFileSyncMock.mockReturnValue(imageInspection);
  return { privateDocker, pathDocker, imageInspection };
}

function terminalBenchTaskRuntimeFixture() {
  const fixture = terminalBenchReleaseDockerFixture();
  const taskId = "terminal-bench-2-1-test";
  const taskBindingSha256 = "d".repeat(64);
  const taskRuntimeBindingSha256 = createHash("sha256").update([
    "omega-terminal-bench-release-task-runtime/v1",
    taskId,
    taskBindingSha256,
    TASK_RUNTIME_REPOSITORY_DIGEST,
    TASK_RUNTIME_IMAGE_ID,
    "/app"
  ].join("\0"), "utf8").digest("hex");
  const containerBindingSha256 = createHash("sha256").update([
    "omega-terminal-bench-release-task-container/v1",
    taskRuntimeBindingSha256,
    TASK_RUNTIME_CONTAINER_ID,
    TASK_RUNTIME_LEASE_ID,
    TASK_RUNTIME_NONCE,
    "bridge"
  ].join("\0"), "utf8").digest("hex");
  for (const [name, value] of Object.entries({
    OMEGA_TUI_SIM_SANDBOX_IMAGE: TASK_RUNTIME_IMAGE_ID,
    OMEGA_TUI_SIM_SANDBOX_IMAGE_ID: TASK_RUNTIME_IMAGE_ID,
    OMEGA_TUI_SIM_SANDBOX_RUNTIME_KIND: "terminal-bench-task-runtime",
    OMEGA_TUI_SIM_SANDBOX_REPOSITORY_DIGEST: TASK_RUNTIME_REPOSITORY_DIGEST,
    OMEGA_TUI_SIM_SANDBOX_WORKSPACE_ROOT: "/app",
    OMEGA_TUI_SIM_SANDBOX_TASK_RUNTIME_BINDING_SHA256: taskRuntimeBindingSha256,
    OMEGA_TUI_SIM_SANDBOX_CONTAINER_ID: TASK_RUNTIME_CONTAINER_ID,
    OMEGA_TUI_SIM_SANDBOX_CONTAINER_LEASE_ID: TASK_RUNTIME_LEASE_ID,
    OMEGA_TUI_SIM_SANDBOX_CONTAINER_NONCE: TASK_RUNTIME_NONCE,
    OMEGA_TUI_SIM_SANDBOX_CONTAINER_NETWORK: "bridge",
    OMEGA_TUI_SIM_SANDBOX_CONTAINER_BINDING_SHA256: containerBindingSha256,
    TUI_SIM_RELEASE_TASK_RUNTIME_IMAGE_ID: TASK_RUNTIME_IMAGE_ID,
    TUI_SIM_RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST: TASK_RUNTIME_REPOSITORY_DIGEST,
    TUI_SIM_RELEASE_TASK_RUNTIME_WORKSPACE_ROOT: "/app",
    TUI_SIM_RELEASE_TASK_RUNTIME_BINDING_SHA256: taskRuntimeBindingSha256,
    TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_ID: TASK_RUNTIME_CONTAINER_ID,
    TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID: TASK_RUNTIME_LEASE_ID,
    TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_NONCE: TASK_RUNTIME_NONCE,
    TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_NETWORK: "bridge",
    TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256: containerBindingSha256,
  })) {
    vi.stubEnv(name, value);
  }
  return { fixture, taskRuntimeBindingSha256, containerBindingSha256 };
}

function releaseOutputDirectoryIdentity(directory: string): {
  readonly dev: string;
  readonly ino: string;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
} {
  const metadata = lstatSync(directory);
  return {
    dev: String(metadata.dev),
    ino: String(metadata.ino),
    uid: metadata.uid,
    gid: metadata.gid,
    mode: metadata.mode & 0o7777,
  };
}

interface ReceiptFixtureOptions {
  readonly cleanupFails?: boolean;
  readonly emptyVerificationEvidence?: boolean;
}

interface ReceiptFixture {
  readonly run: () => ReturnType<ReturnType<typeof createHarnessAgent>["runTask"]>;
  readonly cleanupCalls: () => number;
}

function receiptFixture(options: ReceiptFixtureOptions = {}): ReceiptFixture {
  const workdir = mkdtempSync(join(tmpdir(), "harness-alpha-receipt-"));
  tempRoots.push(workdir);
  let cleanupCalls = 0;
  const provider: ModelProvider = receiptProvider(options.emptyVerificationEvidence === true);
  const host: ExecutedVerifierSandbox = {
    mode: "docker",
    async run(): Promise<never> {
      throw new Error("the verifier host itself is not an executable attempt");
    },
    async readFile(): Promise<never> {
      throw new Error("the verifier host itself is not an attempt filesystem");
    },
    async writeFile(): Promise<never> {
      throw new Error("the verifier host itself is not an attempt filesystem");
    },
    async listFiles(): Promise<never> {
      throw new Error("the verifier host itself is not an attempt filesystem");
    },
    async beginExecutedVerificationAttempt() {
      const attemptRoot = mkdtempSync(join(tmpdir(), "harness-alpha-receipt-attempt-"));
      tempRoots.push(attemptRoot);
      const workspaceRoot = join(attemptRoot, "workspace");
      cpSync(workdir, workspaceRoot, { recursive: true });
      const attemptSandbox = createSandbox({ mode: "local", root: workspaceRoot });
      return {
        workspaceRoot,
        // This is deliberately OCI-shaped caller data. The public generic factory is not branded,
        // and the recorder ignores this structural claim entirely.
        isolation: {
          implementationId: CLAIMED_IMPLEMENTATION_ID,
          imageId: CLAIMED_IMAGE_ID,
          containerId: CLAIMED_CONTAINER_ID,
          cleanupIdentity: CLAIMED_CONTAINER_ID,
          verified: true,
          cleanedUp: true
        },
        sandbox: {
          mode: "docker" as const,
          run: (command: SandboxRunCommand) => attemptSandbox.run(command),
          readFile: (path: string) => attemptSandbox.readFile(path),
          writeFile: (path: string, contents: string) => attemptSandbox.writeFile(path, contents),
          listFiles: (path: string) => attemptSandbox.listFiles(path)
        },
        async dispose() {
          cleanupCalls += 1;
          if (options.cleanupFails) throw new Error("test cleanup failed");
          rmSync(attemptRoot, { recursive: true, force: true });
        }
      };
    }
  };
  const handle = createHarnessAgent({
    profile: alphaParityProfile(),
    provider,
    executedVerifierSandboxFor: () => host,
    sandboxKind: "local"
  });

  return {
    run: () => handle.runTask({ taskId: "alpha-receipt-task", goal: MECHANISM, workdir }),
    cleanupCalls: () => cleanupCalls
  };
}

function receiptProvider(emptyVerificationEvidence: boolean): ModelProvider {
  return {
    id: `alpha-receipt-provider:${emptyVerificationEvidence ? "empty" : "verified"}`,
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const extraction = request.messages.some(
        (message) => typeof message.content === "string" &&
          message.content.includes("verification-contract extractor")
      );
      if (!extraction) return { content: "completed" };
      return emptyVerificationEvidence
        ? {
            content: JSON.stringify({
              deliverables: [],
              statedCheck: null,
              properties: [],
              requiredMechanisms: [],
              mechanismGroundings: [],
              sizeLimits: []
            })
          }
        : {
            content: JSON.stringify({
              deliverables: [],
              statedCheck: null,
              properties: [{
                kind: "io_example",
                driver: "cat",
                input: "unchanged",
                expectedOutput: "unchanged"
              }],
              requiredMechanisms: [MECHANISM],
              mechanismGroundings: [{ mechanism: MECHANISM, check: { kind: "property", index: 0 } }],
              sizeLimits: []
            })
          };
    }
  };
}

function expectNotRuntimeIssued(value: unknown): void {
  let thrown: unknown;
  try {
    assertAlphaParityReceipt(value);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toMatchObject({ code: "not_runtime_issued" });
}

function expectRuntimeAttestationRejected(value: unknown): void {
  let thrown: unknown;
  try {
    assertAlphaParityExecutionAttestation(value);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toMatchObject({ code: "not_runtime_issued" });
}

function runtimeObservedOutput(options: {
  readonly evidence?: readonly {
    readonly requirement: string;
    readonly status: "verified" | "failed" | "unverified";
    readonly checkId?: string;
    readonly checkKind?: string;
  }[];
  readonly runId?: string;
  readonly observedRunId?: string;
  readonly cleanupIdentity?: string;
  readonly verifierImageId?: string;
}): object {
  const output = Object.freeze({
    id: options.runId ?? "runtime-observed-run",
    traceId: "runtime-observed-trace",
    content: "completed"
  });
  const containerId = CLAIMED_CONTAINER_ID;
  const attemptNonce = "runtime-observed-attempt";
  const containerNonce = "runtime-observed-container";
  observedExecutionAcceptances.set(output, Object.freeze({
    runId: options.observedRunId ?? output.id,
    traceId: output.traceId,
    runStartedAtMs: 10,
    acceptedAtMs: 40,
    runCompletedAtMs: 50,
    requirementEvidence: options.evidence === undefined
      ? undefined as never
      : Object.freeze(options.evidence.map((evidence) => Object.freeze({ ...evidence }))),
    attempt: Object.freeze({
      startedAtMs: 20,
      operations: Object.freeze({ count: 1, commandCount: 1, failedCount: 0 }),
      docker: Object.freeze({
        implementationId: createAlphaParityRuntimeComposition().reference
          .executedVerification.verifierImplementationId,
        attemptNonce,
        completedAtMs: 30,
        containers: Object.freeze([Object.freeze({
          containerId,
          imageId: options.verifierImageId ?? CLAIMED_IMAGE_ID,
          attemptNonce,
          containerNonce,
          labels: Object.freeze({
            "com.futureagi.omega.executed-verifier": "true",
            "com.futureagi.omega.executed-verifier-attempt": attemptNonce,
            "com.futureagi.omega.executed-verifier-container": containerNonce
          }),
          workspaceBindHash: "e".repeat(64),
          cleanupIdentity: options.cleanupIdentity ?? containerId,
          cleanupCompletedAtMs: 30
        })])
      })
    })
  }));
  return output;
}

function terminalBenchRecorder() {
  terminalBenchReleaseDockerFixture();
  const releaseAttempt = createAlphaParityReleaseAttempt("terminal-bench-v2");
  const recorder = createAlphaParityReleaseRecorder({
    releaseAttempt,
    composition: createAlphaParityRuntimeComposition().reference,
  });
  return { releaseAttempt, recorder };
}

let officialHarborRuntimeSequence = 0;

function terminalBenchReleaseTaskEnvironment(): {
  readonly taskId: string;
  readonly taskBindingSha256: string;
} {
  const taskId = "terminal-bench-2-1-test";
  const taskBindingSha256 = "d".repeat(64);
  vi.stubEnv("TUI_SIM_RELEASE_TASK_ID", taskId);
  vi.stubEnv("TUI_SIM_RELEASE_TASK_BINDING_SHA256", taskBindingSha256);
  return { taskId, taskBindingSha256 };
}

function officialHarborRuntimeReference(overrides: Partial<
  AlphaParityOfficialHarborRuntimeReference
> = {}): AlphaParityOfficialHarborRuntimeReference {
  officialHarborRuntimeSequence += 1;
  const suffix = String(officialHarborRuntimeSequence);
  const body = {
    protocol: OMEGA_ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
    trialName: `official-alpha-trial-${suffix}`,
    taskId: "terminal-bench-2-1-test",
    taskBindingSha256: "d".repeat(64),
    containerId: createHash("sha256").update(`container:${suffix}`).digest("hex"),
    containerName: `harbor-main-${suffix}`,
    imageId: `sha256:${createHash("sha256").update(`image:${suffix}`).digest("hex")}`,
    composeProject: `harbor-project-${suffix}`,
    composeService: "main" as const,
    networkMode: `harbor-network-${suffix}`,
    dockerExecutableSha256: createHash("sha256").update(`docker:${suffix}`).digest("hex"),
    ...overrides
  };
  const runtimeBindingSha256 = overrides.runtimeBindingSha256 ?? createHash("sha256").update([
    OMEGA_ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
    body.trialName,
    body.taskId,
    body.taskBindingSha256,
    body.containerId,
    body.containerName,
    body.imageId,
    body.composeProject,
    body.composeService,
    body.networkMode,
    body.dockerExecutableSha256
  ].join("\0"), "utf8").digest("hex");
  return Object.freeze({ ...body, runtimeBindingSha256 });
}

function hostIssuedOfficialHarborRuntimeReference(overrides: Partial<
  AlphaParityOfficialHarborRuntimeReference
> = {}): AlphaParityOfficialHarborRuntimeReference {
  const reference = officialHarborRuntimeReference(overrides);
  hostIssuedOfficialHarborRuntimeReferences.add(reference);
  return reference;
}

function deferredOfficialGraderOutput(
  adversarialVerification: Readonly<Record<string, unknown>> = {
    status: "deferred_to_official_grader",
    authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
    executedVerificationStatus: "not-run",
    capability: "isolated_source_dependencies"
  },
  runId = `official-harbor-run-${officialHarborRuntimeSequence}`
): object {
  return Object.freeze({
    id: runId,
    traceId: `${runId}-trace`,
    content: "completed",
    metadata: Object.freeze({
      adversarialVerification: Object.freeze({ ...adversarialVerification })
    })
  });
}

function officialGraderHandoffRecorder(
  runtime = hostIssuedOfficialHarborRuntimeReference()
) {
  terminalBenchReleaseTaskEnvironment();
  const releaseAttempt = createAlphaParityReleaseAttempt("terminal-bench-v2");
  const recorder = createAlphaParityOfficialGraderHandoffRecorder({
    releaseAttempt,
    composition: createAlphaParityRuntimeComposition().reference,
    officialHarborRuntime: runtime
  });
  return { releaseAttempt, recorder, runtime };
}

function expectRuntimeHandoffRejected(value: unknown): void {
  let thrown: unknown;
  try {
    assertAlphaParityOfficialGraderHandoff(value);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toMatchObject({ code: "not_runtime_issued" });
}

describe("alpha parity runtime receipt", () => {
  it("does not expose the deleted recorder, issuer, or internal verifier factory", () => {
    expect(alphaParityReceiptModule).not.toHaveProperty("createAlphaParityRuntimeRecorder");
    expect(alphaParityReceiptModule).not.toHaveProperty("issueAlphaParityReceipt");
    expect(alphaParityReceiptModule).not.toHaveProperty("createInternalAlphaDockerVerifierSandboxFor");
    expect(existsSync(fileURLToPath(
      new URL("./internal-alpha-docker-verifier.ts", import.meta.url)
    ))).toBe(false);
  });

  it("rejects an unsupported package-owned smoke task before model or Docker work", async () => {
    let modelCalls = 0;
    const workdir = mkdtempSync(join(tmpdir(), "harness-alpha-smoke-preflight-"));
    tempRoots.push(workdir);
    const result = await createAlphaParityReleaseAgent({
      releaseAttempt: createAlphaParityReleaseAttempt("smoke"),
      provider: {
        id: "alpha-smoke-preflight-provider",
        supports: ["text"],
        async generate() {
          modelCalls += 1;
          return { content: "must not run" };
        }
      }
    }).runTask({
      taskId: "not-the-release-smoke-task",
      goal: MECHANISM,
      workdir,
      metadata: { benchId: "smoke" }
    });

    expect(result.status).toBe("failed");
    expect(result.preflight?.reason).toBe("release-task-shape-unsupported");
    expect(modelCalls).toBe(0);
  });

  it("rejects caller-supplied release trust material before Docker or model work", () => {
    let modelCalls = 0;
    const forgedEnvironment = {
      TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
      OMEGA_TUI_SIM_HARD_ISOLATION: "1",
      OMEGA_TUI_SIM_SANDBOX_IMAGE_ID: CLAIMED_IMAGE_ID,
      TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID: CLAIMED_IMAGE_ID,
      TUI_SIM_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256: "c".repeat(64),
      OMEGA_TUI_SIM_SANDBOX_DOCKERFILE_SHA256: "c".repeat(64),
      TUI_SIM_RELEASE_DOCKER_BIN: "/tmp/caller-controlled-docker",
      TUI_SIM_RELEASE_DOCKER_BIN_SHA256: "d".repeat(64),
    };

    expect(() => createAlphaParityReleaseAgent({
      releaseAttempt: createAlphaParityReleaseAttempt("smoke"),
      provider: {
        id: "forged-release-provider",
        supports: ["text"],
        async generate() {
          modelCalls += 1;
          return { content: "must not run" };
        },
      },
      env: forgedEnvironment,
    } as never)).toThrow("release authority cannot be supplied through caller environment");
    expect(modelCalls).toBe(0);
  });

  it("binds model-sandbox commands and verification to the gate-staged private Docker copy", () => {
    const fixture = terminalBenchReleaseDockerFixture();
    const recorder = createAlphaParityReleaseRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
    });

    expect(recorder.release.target).toBe("terminal-bench-v2");
    expect(execFileSyncMock).toHaveBeenCalledWith(
      fixture.privateDocker,
      ["image", "inspect", "--format", "{{json .}}", CLAIMED_IMAGE_ID],
      expect.any(Object),
    );
  });

  it("uses the persistent task lease while binding verification to the immutable task-runtime image", () => {
    const { fixture } = terminalBenchTaskRuntimeFixture();
    const recorder = createAlphaParityReleaseRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
    });
    const completion = recorder.recordCompletedRunCompletion(runtimeObservedOutput({
      verifierImageId: TASK_RUNTIME_IMAGE_ID,
      evidence: [{
        requirement: MECHANISM,
        status: "verified",
        checkId: "property:0",
        checkKind: "io_example"
      }]
    }) as never);

    expect(completion.kind).toBe("verified");
    if (completion.kind !== "verified") throw new Error("expected an alpha receipt");
    expect(completion.receipt.verifier.isolation.imageId).toBe(TASK_RUNTIME_IMAGE_ID);
    expect(completion.receipt.verifier.isolation.imageId).not.toBe(CLAIMED_IMAGE_ID);
    expect(execFileSyncMock).toHaveBeenCalledWith(
      fixture.privateDocker,
      ["image", "inspect", "--format", "{{json .}}", CLAIMED_IMAGE_ID],
      expect.any(Object),
    );
  });

  it("rejects the generic model image when verification is bound to a task-runtime image", () => {
    terminalBenchTaskRuntimeFixture();
    const recorder = createAlphaParityReleaseRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
    });

    expect(recorder.recordCompletedRunCompletion(runtimeObservedOutput({
      verifierImageId: CLAIMED_IMAGE_ID,
      evidence: [{
        requirement: MECHANISM,
        status: "verified",
        checkId: "property:0",
        checkKind: "io_example"
      }]
    }) as never)).toEqual({
      kind: "withheld",
      failureCode: "verifier_image_mismatch"
    });
    expect(recorder.getLastFailureCode()).toBe("verifier_image_mismatch");
  });

  it("fails closed when a task runtime omits or corrupts a required lease binding", () => {
    terminalBenchTaskRuntimeFixture();
    vi.stubEnv("OMEGA_TUI_SIM_SANDBOX_CONTAINER_BINDING_SHA256", "e".repeat(64));

    expect(() => createAlphaParityReleaseRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
    })).toThrow("complete gate-bound persistent task runtime");
  });

  it("fails closed when task commands have no separately bound model verifier", () => {
    terminalBenchTaskRuntimeFixture();
    vi.stubEnv("TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID", TASK_RUNTIME_IMAGE_ID);

    expect(() => createAlphaParityReleaseRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
    })).toThrow("rejected model sandbox provenance");
  });

  it("reports a stable fail-closed code when a completed output has no core observation", () => {
    terminalBenchReleaseDockerFixture();
    const recorder = createAlphaParityReleaseRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
    });
    const output = {
      id: "run-without-core-observation",
      traceId: "trace-without-core-observation",
      content: "completed"
    } as never;

    expect(recorder.recordCompletedRun(output)).toBeUndefined();
    expect(recorder.getLastFailureCode()).toBe("missing_core_observation");
    expect(recorder.recordCompletedRun(output)).toBeUndefined();
    expect(recorder.getLastFailureCode()).toBe("recorder_already_used");
  });

  it("rejects the PATH Docker binary as the alpha-parity release execution target", () => {
    const fixture = terminalBenchReleaseDockerFixture();
    vi.stubEnv("TUI_SIM_RELEASE_DOCKER_BIN", fixture.pathDocker);

    expect(() => createAlphaParityReleaseRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
    })).toThrow("gate-staged private Docker executable");
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it("rejects a private Docker permission change during image inspection", () => {
    const fixture = terminalBenchReleaseDockerFixture();
    execFileSyncMock.mockImplementation(() => {
      chmodSync(fixture.privateDocker, 0o700);
      return fixture.imageInspection;
    });

    expect(() => createAlphaParityReleaseRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
    })).toThrow("Docker executable changed after preflight");
  });

  it("does not mint an alpha receipt from a caller sandbox, copied local workspace, or OCI-looking claims", async () => {
    const fixture = receiptFixture();
    const first = await fixture.run();
    const second = await fixture.run();

    expect(first.status).toBe("completed");
    expect(second.status).toBe("completed");
    expect(first.alphaParityReceipt).toBeUndefined();
    expect(second.alphaParityReceipt).toBeUndefined();
    expect(fixture.cleanupCalls()).toBe(2);
  });

  it("fails before model work when a public verifier factory lacks an isolated-attempt capability", async () => {
    let modelCalls = 0;
    const result = await createHarnessAgent({
      profile: alphaParityProfile(),
      provider: {
        id: "alpha-receipt-missing-capability",
        supports: ["text"],
        async generate() {
          modelCalls += 1;
          return { content: "must not run" };
        }
      },
      executedVerifierSandboxFor: () => ({} as ExecutedVerifierSandbox),
      sandboxKind: "local"
    }).runTask({ taskId: "missing-capability", goal: MECHANISM });

    expect(result.preflight?.reason).toBe("isolated-verifier-capability-missing");
    expect(result.turns).toBe(0);
    expect(modelCalls).toBe(0);
  });

  it("does not accept static composition, JSON, copied records, or declared success booleans", () => {
    const composition = createAlphaParityRuntimeComposition().reference;
    const archive = JSON.parse(JSON.stringify({
      protocol: "omega-alpha-parity-receipt/v4",
      composition,
      completed: true,
      verified: true,
      cleanupCompleted: true
    }));
    const copiedWithBrand = Object.assign({}, archive, { [Symbol("alphaParityReceipt")]: true });
    const declared = {
      composition,
      implementationId: CLAIMED_IMPLEMENTATION_ID,
      imageId: CLAIMED_IMAGE_ID,
      containerId: CLAIMED_CONTAINER_ID,
      completed: true,
      verified: true,
      cleanupCompleted: true
    };

    expect(isAlphaParityReceipt(composition)).toBe(false);
    expect(isAlphaParityReceipt(archive)).toBe(false);
    expect(isAlphaParityReceipt(copiedWithBrand)).toBe(false);
    expect(isAlphaParityReceipt(declared)).toBe(false);
    expectNotRuntimeIssued(archive);
    expectNotRuntimeIssued(copiedWithBrand);
    expectNotRuntimeIssued(declared);
  });

  it("issues a branded execution attestation for an honest unverified verifier result", () => {
    const { releaseAttempt, recorder } = terminalBenchRecorder();
    const output = runtimeObservedOutput({
      evidence: [{ requirement: "Reference behavior is available only to the official grader.", status: "unverified" }]
    });

    const completion = recorder.recordCompletedRunCompletion(output as never);
    expect(completion.kind).toBe("executed-unverified");
    if (completion.kind !== "executed-unverified") throw new Error("expected an execution attestation");

    const attestation = completion.attestation;
    expect(recorder.getLastFailureCode()).toBeUndefined();
    expect(attestation.protocol).toBe("omega-alpha-parity-execution-attestation/v2");
    expect(attestation.verifier.outcome).toBe("completed");
    expect(attestation.verifier.result).toEqual({
      status: "unverified",
      withheldReason: "no_verified_public_requirement_evidence",
      requirementEvidence: [{
        requirement: "Reference behavior is available only to the official grader.",
        status: "unverified"
      }],
      requirementEvidenceHash: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    assertAlphaParityExecutionAttestation(attestation);
    expect(isAlphaParityExecutionAttestation(attestation)).toBe(true);
    expect(isAlphaParityReceipt(attestation)).toBe(false);
    claimAlphaParityReleaseAttempt(releaseAttempt, "observation");
    expect(assertAlphaParityReleaseAttemptExecutionAttestation(
      releaseAttempt,
      attestation
    )).toBe(attestation.release);
  });

  it("rejects archived and copied execution attestations as live runtime capabilities", () => {
    const { recorder } = terminalBenchRecorder();
    const completion = recorder.recordCompletedRunCompletion(runtimeObservedOutput({
      evidence: [{ requirement: "Only the official grader has the reference behavior.", status: "unverified" }]
    }) as never);
    if (completion.kind !== "executed-unverified") throw new Error("expected an execution attestation");

    const archived = JSON.parse(alphaParityExecutionAttestationToJson(completion.attestation));
    const copied = Object.assign({}, completion.attestation, {
      [Object.getOwnPropertySymbols(completion.attestation)[0]!]: true
    });
    expect(isAlphaParityExecutionAttestation(archived)).toBe(false);
    expect(isAlphaParityExecutionAttestation(copied)).toBe(false);
    expectRuntimeAttestationRejected(archived);
    expectRuntimeAttestationRejected(copied);
  });

  it("attests isolated execution without turning an empty public-evidence contract into verification", () => {
    const { recorder } = terminalBenchRecorder();

    const completion = recorder.recordCompletedRunCompletion(runtimeObservedOutput({ evidence: [] }) as never);
    expect(completion.kind).toBe("executed-unverified");
    if (completion.kind !== "executed-unverified") throw new Error("expected an execution attestation");
    expect(completion.attestation.verifier.result).toEqual({
      status: "unverified",
      withheldReason: "no_public_requirement_evidence",
      requirementEvidence: [],
      requirementEvidenceHash: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(recorder.getLastFailureCode()).toBeUndefined();
    assertAlphaParityExecutionAttestation(completion.attestation);
    expect(isAlphaParityReceipt(completion.attestation)).toBe(false);
  });

  it("withholds execution attestation when core omitted requirement evidence", () => {
    const { recorder } = terminalBenchRecorder();

    expect(recorder.recordCompletedRunCompletion(runtimeObservedOutput({}) as never)).toEqual({
      kind: "withheld",
      failureCode: "requirement_evidence_unverified"
    });
    expect(recorder.getLastFailureCode()).toBe("requirement_evidence_unverified");
  });

  it("withholds both identity-invalid and cleanup-invalid observations", () => {
    const identity = terminalBenchRecorder();
    const identityCompletion = identity.recorder.recordCompletedRunCompletion(runtimeObservedOutput({
      evidence: [],
      observedRunId: "different-runtime-observed-run"
    }) as never);
    expect(identityCompletion).toEqual({
      kind: "withheld",
      failureCode: "observation_identity_mismatch"
    });

    const cleanup = terminalBenchRecorder();
    const cleanupCompletion = cleanup.recorder.recordCompletedRunCompletion(runtimeObservedOutput({
      evidence: [],
      cleanupIdentity: "c".repeat(64)
    }) as never);
    expect(cleanupCompletion).toEqual({
      kind: "withheld",
      failureCode: "verifier_isolation_invalid"
    });
  });

  it("keeps v4 receipt issuance and the legacy recorder view unchanged", () => {
    const { recorder } = terminalBenchRecorder();
    const receipt = recorder.recordCompletedRun(runtimeObservedOutput({
      evidence: [{
        requirement: MECHANISM,
        status: "verified",
        checkId: "property:0",
        checkKind: "io_example"
      }]
    }) as never);

    expect(receipt).toBeDefined();
    assertAlphaParityReceipt(receipt);
    expect(receipt!.protocol).toBe("omega-alpha-parity-receipt/v4");
    expect(receipt!.verifier.result.status).toBe("verified");
    expect(recorder.getLastFailureCode()).toBeUndefined();
  });

  it("withholds a receipt when public cleanup fails or verified evidence is absent", async () => {
    const cleanupFailure = await receiptFixture({ cleanupFails: true }).run();
    const noEvidence = await receiptFixture({ emptyVerificationEvidence: true }).run();

    expect(cleanupFailure.status).toBe("failed");
    expect(cleanupFailure.alphaParityReceipt).toBeUndefined();
    expect(noEvidence.alphaParityReceipt).toBeUndefined();
  });
});

describe("official Harbor grader handoff", () => {
  it("issues a distinct pending handoff bound to the release, composition, run, and Harbor runtime", () => {
    vi.spyOn(Date, "now").mockReturnValueOnce(1_000).mockReturnValueOnce(2_000);
    const { releaseAttempt, recorder, runtime } = officialGraderHandoffRecorder();
    const output = deferredOfficialGraderOutput();

    const handoff = recorder.recordCompletedRun(output as never);
    expect(handoff).toBeDefined();
    assertAlphaParityOfficialGraderHandoff(handoff);
    expect(handoff).toMatchObject({
      protocol: "omega-alpha-parity-official-grader-handoff/v1",
      release: recorder.release,
      composition: createAlphaParityRuntimeComposition().reference,
      run: {
        runId: output.id,
        taskId: recorder.release.taskId,
        startedAtMs: 1_000,
        endedAtMs: 2_000,
        outcome: "completed"
      },
      deferral: {
        status: "deferred_to_official_grader",
        authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
        executedVerificationStatus: "not-run",
        capability: "isolated_source_dependencies"
      },
      officialGrader: {
        authority: OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_AUTHORITY,
        status: "pending",
        runtime
      }
    });
    expect(handoff!.handoffFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(isAlphaParityOfficialGraderHandoff(handoff)).toBe(true);
    expect(isAlphaParityReceipt(handoff)).toBe(false);
    expect(isAlphaParityExecutionAttestation(handoff)).toBe(false);
    expect(recorder.getLastFailureCode()).toBeUndefined();

    claimAlphaParityReleaseAttempt(releaseAttempt, "observation");
    expect(assertAlphaParityReleaseAttemptOfficialGraderHandoff(
      releaseAttempt,
      handoff!
    )).toBe(recorder.release);
  });

  it("serializes an archival record that cannot be revived or copied into a live handoff", () => {
    const { recorder } = officialGraderHandoffRecorder();
    const handoff = recorder.recordCompletedRun(deferredOfficialGraderOutput() as never);
    if (handoff === undefined) throw new Error("expected an official grader handoff");

    const archived = JSON.parse(alphaParityOfficialGraderHandoffToJson(handoff));
    const copied = Object.freeze({ ...handoff });
    const modified = Object.freeze({
      ...handoff,
      run: Object.freeze({ ...handoff.run, taskId: "another-task" })
    });

    expect(archived).toEqual({
      protocol: handoff.protocol,
      handoffFingerprint: handoff.handoffFingerprint,
      release: handoff.release,
      composition: handoff.composition,
      run: handoff.run,
      deferral: handoff.deferral,
      officialGrader: handoff.officialGrader
    });
    expect(isAlphaParityOfficialGraderHandoff(archived)).toBe(false);
    expect(isAlphaParityOfficialGraderHandoff(copied)).toBe(false);
    expect(isAlphaParityOfficialGraderHandoff(modified)).toBe(false);
    expectRuntimeHandoffRejected(archived);
    expectRuntimeHandoffRejected(copied);
    expectRuntimeHandoffRejected(modified);
  });

  it("issues only for the exact official-grader deferral tuple", () => {
    const invalidDeferrals: readonly Readonly<Record<string, unknown>>[] = [
      {
        status: "unavailable",
        authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
        executedVerificationStatus: "not-run",
        capability: "isolated_source_dependencies"
      },
      {
        status: "deferred_to_official_grader",
        authority: OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_AUTHORITY,
        executedVerificationStatus: "not-run",
        capability: "isolated_source_dependencies"
      },
      {
        status: "deferred_to_official_grader",
        authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
        executedVerificationStatus: "passed",
        capability: "isolated_source_dependencies"
      },
      {
        status: "deferred_to_official_grader",
        authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
        executedVerificationStatus: "not-run",
        capability: "isolated_attempt"
      },
      {
        status: "deferred_to_official_grader",
        authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
        executedVerificationStatus: "not-run",
        capability: "isolated_source_dependencies",
        verified: true
      }
    ];

    for (const invalidDeferral of invalidDeferrals) {
      const { recorder } = officialGraderHandoffRecorder();
      expect(recorder.recordCompletedRun(
        deferredOfficialGraderOutput(invalidDeferral) as never
      )).toBeUndefined();
      expect(recorder.getLastFailureCode()).toBe("invalid_official_grader_deferral");
    }
  });

  it("rejects mismatched, malformed, mutable, or replayed Harbor runtime references", () => {
    terminalBenchReleaseTaskEnvironment();
    const mismatchedTask = officialHarborRuntimeReference({ taskId: "another-task" });
    expect(() => createAlphaParityOfficialGraderHandoffRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
      officialHarborRuntime: mismatchedTask
    })).toThrow("another release task");

    const mismatchedBinding = officialHarborRuntimeReference({
      runtimeBindingSha256: "f".repeat(64)
    });
    expect(() => createAlphaParityOfficialGraderHandoffRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
      officialHarborRuntime: mismatchedBinding
    })).toThrow("mismatched Harbor runtime binding");

    const mutableRuntime = { ...officialHarborRuntimeReference() };
    expect(() => createAlphaParityOfficialGraderHandoffRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
      officialHarborRuntime: mutableRuntime
    })).toThrow("immutable exact Harbor runtime reference");

    const runtime = hostIssuedOfficialHarborRuntimeReference();
    createAlphaParityOfficialGraderHandoffRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
      officialHarborRuntime: runtime
    });
    expect(() => createAlphaParityOfficialGraderHandoffRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
      officialHarborRuntime: runtime
    })).toThrow("single-use for completion handoff");
  });

  it("rejects a manually manufactured frozen and hash-consistent Harbor runtime reference", () => {
    terminalBenchReleaseTaskEnvironment();
    const manufactured = officialHarborRuntimeReference();

    expect(() => createAlphaParityOfficialGraderHandoffRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: createAlphaParityRuntimeComposition().reference,
      officialHarborRuntime: manufactured
    })).toThrow("not issued by a live host capability");
  });

  it("rejects a noncanonical composition and any non-Terminal-Bench release attempt", () => {
    terminalBenchReleaseTaskEnvironment();
    const composition = createAlphaParityRuntimeComposition().reference;
    const alteredComposition = Object.freeze({
      ...composition,
      compositionFingerprint: "f".repeat(64)
    });
    expect(() => createAlphaParityOfficialGraderHandoffRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
      composition: alteredComposition,
      officialHarborRuntime: officialHarborRuntimeReference()
    })).toThrow("package-owned alpha composition");

    expect(() => createAlphaParityOfficialGraderHandoffRecorder({
      releaseAttempt: createAlphaParityReleaseAttempt("smoke"),
      composition,
      officialHarborRuntime: officialHarborRuntimeReference()
    })).toThrow("unused Terminal-Bench release attempt");
  });

  it("consumes the recorder and completed output exactly once", () => {
    const first = officialGraderHandoffRecorder();
    const output = deferredOfficialGraderOutput();
    expect(first.recorder.recordCompletedRun(output as never)).toBeDefined();
    expect(first.recorder.recordCompletedRun(
      deferredOfficialGraderOutput(undefined, "second-output") as never
    )).toBeUndefined();
    expect(first.recorder.getLastFailureCode()).toBe("recorder_already_used");

    const second = officialGraderHandoffRecorder();
    expect(second.recorder.recordCompletedRun(output as never)).toBeUndefined();
    expect(second.recorder.getLastFailureCode()).toBe("invalid_task_or_reused_output");
  });

  it("rejects a live handoff against any other release attempt", () => {
    const { recorder } = officialGraderHandoffRecorder();
    const handoff = recorder.recordCompletedRun(deferredOfficialGraderOutput() as never);
    if (handoff === undefined) throw new Error("expected an official grader handoff");

    terminalBenchReleaseTaskEnvironment();
    const otherAttempt = createAlphaParityReleaseAttempt("terminal-bench-v2");
    claimAlphaParityReleaseAttempt(otherAttempt, "observation");
    expect(() => assertAlphaParityReleaseAttemptOfficialGraderHandoff(
      otherAttempt,
      handoff
    )).toThrow("not bound to this release attempt");
  });
});

describe("official Harbor runtime reference field validation", () => {
  // Each override breaks exactly one field; the runtime binding hash is recomputed from the broken
  // field unless the case says otherwise, so the named field check (not the hash) must be what fires.
  const cases: ReadonlyArray<readonly [string, Partial<AlphaParityOfficialHarborRuntimeReference>, string]> = [
    ["wrong protocol", { protocol: "other/v1" as never }, "official Harbor runtime protocol"],
    ["trialName with spaces", { trialName: "bad trial" }, "officialHarborRuntime.trialName"],
    ["empty taskId", { taskId: "" }, "officialHarborRuntime.taskId"],
    ["non-hex taskBindingSha256", { taskBindingSha256: "xyz" }, "officialHarborRuntime.taskBindingSha256"],
    ["short containerId", { containerId: "abc123" }, "full Harbor container ID"],
    ["uppercase containerId", { containerId: "A".repeat(64) }, "full Harbor container ID"],
    ["containerName starting with dash", { containerName: "-x" }, "officialHarborRuntime.containerName"],
    ["image without sha256 prefix", { imageId: "f".repeat(64) }, "immutable Harbor image ID"],
    ["image tag instead of digest", { imageId: "python:3.11" }, "immutable Harbor image ID"],
    ["composeProject with shell chars", { composeProject: "a;b" }, "officialHarborRuntime.composeProject"],
    ["compose service not main", { composeService: "sidecar" as never }, "Compose service main"],
    ["empty networkMode", { networkMode: "" }, "officialHarborRuntime.networkMode"],
    ["host network", { networkMode: "host" }, "host-networked Harbor runtime"],
    ["bad docker sha", { dockerExecutableSha256: "nope" }, "officialHarborRuntime.dockerExecutableSha256"],
    ["bad binding sha", { runtimeBindingSha256: "nope" }, "officialHarborRuntime.runtimeBindingSha256"]
  ];

  for (const [label, overrides, message] of cases) {
    it(`refuses: ${label}`, () => {
      terminalBenchReleaseTaskEnvironment();
      expect(() => createAlphaParityOfficialGraderHandoffRecorder({
        releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
        composition: createAlphaParityRuntimeComposition().reference,
        officialHarborRuntime: officialHarborRuntimeReference(overrides)
      })).toThrow(message);
    });
  }

  it("refuses a reference carrying an extra or missing key, even when frozen", () => {
    terminalBenchReleaseTaskEnvironment();
    const base = officialHarborRuntimeReference();
    const withExtra = Object.freeze({ ...base, extra: "x" });
    const { networkMode: _drop, ...withoutNetwork } = base;
    for (const bad of [withExtra, Object.freeze(withoutNetwork), null, "str"]) {
      expect(() => createAlphaParityOfficialGraderHandoffRecorder({
        releaseAttempt: createAlphaParityReleaseAttempt("terminal-bench-v2"),
        composition: createAlphaParityRuntimeComposition().reference,
        officialHarborRuntime: bad as never
      })).toThrow("immutable exact Harbor runtime reference");
    }
  });

  it("a forged or never-issued value is not accepted by any assert/is predicate", () => {
    for (const forged of [null, undefined, 7, "x", {}, Object.freeze({ protocol: "omega-alpha-parity-receipt/v4" })]) {
      expect(isAlphaParityReceipt(forged)).toBe(false);
      expect(isAlphaParityExecutionAttestation(forged)).toBe(false);
      expect(isAlphaParityOfficialGraderHandoff(forged)).toBe(false);
      expect(() => assertAlphaParityReceipt(forged)).toThrow(expect.objectContaining({ code: "not_runtime_issued" }));
      expect(() => assertAlphaParityExecutionAttestation(forged)).toThrow(expect.objectContaining({ code: "not_runtime_issued" }));
      expect(() => assertAlphaParityOfficialGraderHandoff(forged)).toThrow(expect.objectContaining({ code: "not_runtime_issued" }));
    }
  });
});
