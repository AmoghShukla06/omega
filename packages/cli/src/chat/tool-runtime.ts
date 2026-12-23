import {
  DockerSandbox,
  LocalSandbox,
  createSlackTools,
  createToolSearchTool,
  type JsonObject,
  type McpClient,
  type McpElicitationOptions,
  type ModelProvider,
  type SandboxCommandInspection,
  type SandboxCommandResult,
  type SandboxExecutedVerificationAttempt,
  type SandboxExecutedVerificationAttemptOptions,
  type SandboxFactory,
  type SandboxRunCommand,
  type SearchableTool,
  type ToolDefinition
} from "@omega/core";
import {
  TerminalBenchDockerExecSandbox,
  terminalBenchBridgeIntegrityPolicyFromEnv,
  type TerminalBenchBridgeIntegrityPolicy
} from "@omega/bench";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  browserUnavailableNote,
  discoverPlatformAgentTools,
  type PlatformAgentTools
} from "../agent-platform-tools.js";
import { chatTools } from "./agent-runtime.js"; import { chatBenchmarkHardIsolationRequested } from "./sandbox-start-line.js";
import { createChatBrowserProfile } from "./browser-profile.js";
import { flushWorkspaceInventories } from "./context-files.js";
import { CHAT_TOOL_SEARCH_OPTIONS, searchableChatTool } from "./tool-surface.js";
import type { ChatDelegateSocietyWiring } from "./delegate-society-wiring.js";
import { createDefaultWebSearchTool } from "./web-search-providers.js";
import { createDefaultWebFetchPort, createWebFetchManyTool, createWebFetchTool } from "@omega/core";
import { createServeSpeechProvider } from "../serve-speech-provider.js";
import { createVideoTranscriptTool } from "./video-transcript-tool.js";
import { loadChatConfig, type ChatConfig } from "./config.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { getMcpSecret } from "./mcp-secrets.js";
import {
  loadChatMcpTools,
  type ChatMcpBridgeDiagnostic,
  type ChatMcpBridgeResult
} from "./mcp-bridge.js";
import type { McpFailureHintSurface } from "./mcp-failure-hints.js";
import type { AskPluginUnconfined } from "./plugin-confinement.js";
import { mergePluginMcpServers, pluginMcpSkipNotes } from "./plugin-mcp-servers.js";
import { createReadRootSandbox } from "./read-root-sandbox.js";
import { chatSandboxPolicy, resolveChatSecretEnvNames } from "./sandbox-policy.js";
import { browserVisibilityNote, interactiveBrowserVisible } from "./browser-visibility.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import type { ChatExecutedVerifierSandboxFactory } from "./omega-runtime.js";
import { resolveTerminalBenchReleasePolicy } from "../terminal-bench-release-policy.js";
import { withChatExplorationBudget } from "./exploration-budget.js";
import { createWorkspaceBrowserDownloadAcceptor } from "./browser-upload-attachments.js";
import { webFetchUserAgentFromEnv } from "./web-fetch-settings.js";

export interface ChatToolRuntime {
  /** The browser origin policy this runtime's browser tools were built with: one object, captured at creation. */
  readonly browserOriginPolicy: ChatBrowserOriginPolicy;
  readonly tools: ToolDefinition[];
  readonly baseTools: ToolDefinition[];
  readonly mcpToolNames: ReadonlySet<string>;
  readonly mcpNotes: readonly string[];
  readonly mcpDiagnostics: readonly ChatMcpBridgeDiagnostic[];
  readonly platformNotes: readonly string[];
  readonly sandboxFactory: SandboxFactory;
  /** Present only for hard-isolated benchmark chat, where the sandbox can stage disposable verifier attempts. */
  readonly executedVerifierSandboxFactory?: ChatExecutedVerifierSandboxFactory;
  /** True only when this runtime constructed the Docker, network-disabled hard-isolation sandbox. */
  readonly hardIsolationProven: boolean;
  /** The constructed default for terminal_exec and shell tools, captured for release evidence. */
  readonly terminalToolTimeoutMs: 0 | 60_000;
  readonly mentionSandbox: LocalSandbox;
  /** Rebuild provider-sensitive built-ins after a live model switch; callers merge these by tool name. */
  readonly rebuildToolsForProvider: (provider: ModelProvider) => readonly ToolDefinition[];
  /** Point the registered built-ins at the set the session now uses (a rebuild's tools, or the startup ones again). */
  readonly useBaseToolsFrom: (tools: readonly ToolDefinition[]) => void;
  /** Add a named secret to this session's shell environment after `/secret` stores it. */
  readonly addChatSecret?: (name: string, value: string) => void;
  /** Extend the live `tool_search` index when a caller appends late-bound tools after startup. */
  readonly addSearchableTools: (tools: readonly ToolDefinition[]) => void;
  /** Remove provider-gated names from the live `tool_search` index after a capability downgrade. */
  readonly removeSearchableTools: (names: readonly string[]) => void;
  /** True when this surface launched a browser the human can SEE (and therefore take over). */
  readonly browserVisible: boolean;
  /**
   * The live browser-tools provider, when one was attached. This is the take-over handle:
   * `lockAgentInput()` / `unlockAgentInput()` / `agentInputLocked()`, the tab API, `canScreencast()`
   * and `close()` are all already public on it — they were simply unreachable because the CLI
   * constructed the provider and threw it away.
   */
  readonly browserProvider?: ChatBrowserProviderHandle;
  /** Persistent profile controls, when a named profile is configured. */
  readonly browserProfile?: import("../agent-platform-tools.js").PlatformBrowserProfile;
  /** Tear down what this runtime owns: MCP clients, the browser, the session sandbox's temp directory unless kept. Repeatable. */
  readonly dispose: (options?: { readonly keepSessionSandbox?: boolean }) => Promise<void>;
}

/**
 * The subset of the browser-tools provider the chat surface uses. Structural, so `@omega/cli` does not
 * take a hard type dependency on the optional `@omega/browser-tools-provider` package.
 */
export interface ChatBrowserProviderHandle {
  close(): Promise<void>;
  lockAgentInput(): void;
  unlockAgentInput(): void;
  isAgentInputLocked(): boolean;
}

export interface CreateChatToolRuntimeOptions {
  readonly provider: ModelProvider;
  readonly config: ChatConfig;
  /**
   * The resolved browser origin policy, when the caller already holds one. Absent: resolved once from `config`. Either way the
   * object is returned as `ChatToolRuntime.browserOriginPolicy` so the TUI binding and the lanes attest the very policy the tools got.
   */
  readonly browserOriginPolicy?: ChatBrowserOriginPolicy;
  readonly workspaceRoot: string;
  /** Session-only plugin roots from --plugin-dir; never merged into the persistent registry. */
  readonly pluginDirectories?: readonly string[];
  readonly io: Pick<ChatCommandIo, "env" | "fetch" | "mcpClientFactory" | "stdout" | "isTty" | "confirm" | "profile">;
  readonly json: boolean;
  readonly isTty: boolean;
  /** Opt in to rejecting non-essential cookies when web_fetch falls back to the browser. */
  readonly browserDismissConsent?: boolean;
  /** Where a consequential browser call (submit, pay, send, delete, a password or card form) is put to the person: the surface's confirmation prompt, read when asked. Absent or `undefined`: the call is refused. */
  readonly browserConfirm?: () => ((request: ChatConfirmRequest) => Promise<boolean>) | undefined;
  readonly loadMcpTools?: typeof loadChatMcpTools;
  /** Interactive MCP form answers; omitted by line/headless surfaces, which fail closed. */
  readonly elicitation?: McpElicitationOptions;
  /** Asks the person at this chat before a plugin's server runs without limits; absent where nobody can answer. */
  readonly askPluginUnconfined?: AskPluginUnconfined;
  /**
   * REVIEW-33 — which chat surface prints the MCP failure hints. The TUI (default) advertises its
   * real `/mcp key`//`/mcp reconnect` commands; line mode passes "line" to get shell/restart fixes.
   */
  readonly mcpHintSurface?: McpFailureHintSurface;
  readonly discoverPlatformTools?: () => Promise<PlatformAgentTools>;
  readonly buildBaseTools?: (provider: ModelProvider) => ToolDefinition[];
  /** Session spend reservation for orchestration tools constructed by the default base builder. */
  readonly getSessionSpend?: () => Pick<import("./turn-cost.js").ChatSessionSpend, "reserve"> | undefined;
  /**
   * Cooperative wiring for the direct `delegate_to_society` tool. It is threaded only through the
   * default base-tool builder; an explicitly supplied builder remains authoritative.
   */
  readonly delegateSociety?: ChatDelegateSocietyWiring;
  readonly getExtraReadDirs?: () => readonly string[];
  readonly getExtraWritableDirs?: () => readonly string[];
  readonly beforeStatusWrite?: () => void;
  /** Extra tools to merge into the base set (e.g. the agent-callable schedule tool wired to the live scheduler). */
  readonly extraTools?: readonly ToolDefinition[];
  readonly benchmarkIdentity?: {
    readonly solo: boolean;
    readonly sharedBrain: boolean;
    readonly brainDir?: string;
    readonly sessionId?: string;
    readonly projectId?: string;
  };
  /** Test seam for the completed Docker/image/security preflight; production uses the Docker CLI. */
  readonly hardIsolationPreflight?: HardIsolationPreflight;
}

const BENCHMARK_HARD_ISOLATION = "OMEGA_TUI_SIM_HARD_ISOLATION";
const BENCHMARK_SANDBOX_IMAGE = "OMEGA_TUI_SIM_SANDBOX_IMAGE";
const BENCHMARK_SANDBOX_IMAGE_ID = "OMEGA_TUI_SIM_SANDBOX_IMAGE_ID";
const BENCHMARK_SANDBOX_DOCKERFILE_SHA256 = "OMEGA_TUI_SIM_SANDBOX_DOCKERFILE_SHA256";
const BENCHMARK_SANDBOX_RUNTIME_KIND = "OMEGA_TUI_SIM_SANDBOX_RUNTIME_KIND";
const BENCHMARK_SANDBOX_REPOSITORY_DIGEST = "OMEGA_TUI_SIM_SANDBOX_REPOSITORY_DIGEST";
const BENCHMARK_SANDBOX_WORKSPACE_ROOT = "OMEGA_TUI_SIM_SANDBOX_WORKSPACE_ROOT";
const BENCHMARK_SANDBOX_TASK_RUNTIME_BINDING_SHA256 = "OMEGA_TUI_SIM_SANDBOX_TASK_RUNTIME_BINDING_SHA256";
const BENCHMARK_SANDBOX_CONTAINER_ID = "OMEGA_TUI_SIM_SANDBOX_CONTAINER_ID";
const BENCHMARK_SANDBOX_CONTAINER_LEASE_ID = "OMEGA_TUI_SIM_SANDBOX_CONTAINER_LEASE_ID";
const BENCHMARK_SANDBOX_CONTAINER_NONCE = "OMEGA_TUI_SIM_SANDBOX_CONTAINER_NONCE";
const BENCHMARK_SANDBOX_CONTAINER_NETWORK = "OMEGA_TUI_SIM_SANDBOX_CONTAINER_NETWORK";
const BENCHMARK_SANDBOX_CONTAINER_BINDING_SHA256 = "OMEGA_TUI_SIM_SANDBOX_CONTAINER_BINDING_SHA256";
const BENCHMARK_ALLOWED_TOOLS = "OMEGA_TUI_SIM_ALLOWED_TOOLS";
const BENCHMARK_BROWSER_ORIGINS = "OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS";
const BENCHMARK_SANDBOX_ENV = "OMEGA_TUI_SIM_SANDBOX_ENV";
const BENCHMARK_ISOLATION_RECEIPT = "OMEGA_TUI_SIM_ISOLATION_RECEIPT";
const BENCHMARK_SHARED_BRAIN_DIR = "OMEGA_TUI_SIM_SHARED_BRAIN_DIR";
const RELEASE_TASK_ID = "TUI_SIM_RELEASE_TASK_ID";
const RELEASE_TASK_BINDING_SHA256 = "TUI_SIM_RELEASE_TASK_BINDING_SHA256";

type BenchmarkSandboxRuntimeKind = "model-sandbox" | "terminal-bench-task-runtime";

interface RequestedBenchmarkIsolationConfig {
  /** Generic model image by default; exact Terminal-Bench tasks use their immutable task image. */
  readonly runtimeKind: BenchmarkSandboxRuntimeKind;
  /** Mutable request from the benchmark environment. It is never passed to Docker execution. */
  readonly image: string;
  /** Immutable model-sandbox ID emitted by the trusted harness before the TUI starts. */
  readonly expectedImageId?: string;
  /** Full hash of the committed model-sandbox Dockerfile bound into the OCI image label. */
  readonly expectedDockerfileSha256?: string;
  /** Container path to which the trusted host workspace is mounted. */
  readonly containerWorkspaceRoot: "/workspace" | "/app";
  /** Exact task-image OCI repository digest, only for Terminal-Bench task runtimes. */
  readonly repositoryDigest?: string;
  /** Exact Terminal-Bench task identity, only for task runtimes. */
  readonly taskId?: string;
  /** Trusted task binding supplied by the exact release harness. */
  readonly taskBindingSha256?: string;
  /** Binding across task identity, task image, and container workspace target. */
  readonly taskRuntimeBindingSha256?: string;
  /** Immutable identity of the already-provisioned task lease used by the official grader. */
  readonly containerId?: string;
  readonly containerLeaseId?: string;
  readonly containerNonce?: string;
  readonly containerNetwork?: "none" | "bridge";
  /** Binding across the task runtime and its persistent, nonce-owned lease. */
  readonly containerBindingSha256?: string;
  readonly allowedTools: readonly string[];
  readonly browserOrigins: readonly string[];
  readonly sandboxEnv: Readonly<Record<string, string>>;
  readonly receiptPath: string;
  readonly sharedBrainDir?: string;
}

interface BenchmarkIsolationConfig extends RequestedBenchmarkIsolationConfig {
  /** Immutable Docker image ID verified during preflight, never the mutable environment input. */
  readonly imageId: string;
  /** Exact release only: absolute Docker CLI path and hash captured by the trusted gate. */
  readonly dockerExecutable?: string;
  readonly dockerExecutableSha256?: string;
  readonly dockerExecutableDevice?: string;
  readonly dockerExecutableInode?: string;
}

export interface DockerHardIsolationPreflight {
  /** The immutable local Docker image ID, e.g. sha256:<64 lowercase hex>. */
  readonly imageId: string;
  /** Docker accepted the network/capability/read-only security posture for this exact image ID. */
  readonly securityVerified: true;
}

export type HardIsolationPreflight = (options: {
  readonly requestedImage: string;
  readonly workspaceRoot: string;
  readonly expectedImageId?: string;
  readonly expectedDockerfileSha256?: string;
  readonly runtimeKind?: BenchmarkSandboxRuntimeKind;
  readonly expectedRepositoryDigest?: string;
  readonly containerWorkspaceRoot?: "/workspace" | "/app";
  readonly expectedContainerId?: string;
  readonly expectedContainerLeaseId?: string;
  readonly expectedContainerNonce?: string;
  readonly expectedContainerNetwork?: "none" | "bridge";
  readonly expectedTaskId?: string;
}) => Promise<DockerHardIsolationPreflight>;

export type DockerHardIsolationPreflightRunner = (args: readonly string[]) => Promise<string>;

const DOCKER_IMAGE_ID = /^sha256:[a-f0-9]{64}$/u;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const REPOSITORY_DIGEST = /^[^\s@]+@sha256:[a-f0-9]{64}$/u;
const DOCKER_CONTAINER_ID = /^[a-f0-9]{64}$/u;
const DOCKER_CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const RELEASE_NONCE = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const MODEL_SANDBOX_DOCKERFILE_LABEL = "org.opencontainers.image.omega.model-sandbox.dockerfile-sha256";
const RELEASE_DOCKER_ROUTED_TOOL_NAMES = new Set(["shell", "terminal_exec"]);
const runDockerCli = promisify(execFile);
const RELEASE_DOCKER_BIN_ENV = "TUI_SIM_RELEASE_DOCKER_BIN";
const RELEASE_DOCKER_BIN_SHA256_ENV = "TUI_SIM_RELEASE_DOCKER_BIN_SHA256";

interface PinnedDockerExecutable {
  readonly executable: string;
  readonly sha256: string;
  readonly device: string;
  readonly inode: string;
}

function jsonStringArray(env: NodeJS.ProcessEnv, key: string): readonly string[] {
  const raw = env[key];
  if (raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${key} must be a JSON string array in benchmark isolation mode.`);
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string" || entry.length === 0)) {
    throw new Error(`${key} must be a JSON string array in benchmark isolation mode.`);
  }
  return parsed;
}

function jsonStringRecord(env: NodeJS.ProcessEnv, key: string): Readonly<Record<string, string>> {
  const raw = env[key];
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${key} must be a JSON object of string values in benchmark isolation mode.`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${key} must be a JSON object of string values in benchmark isolation mode.`);
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.some(([name, value]) => !/^[A-Z_][A-Z0-9_]*$/u.test(name) || typeof value !== "string")) {
    throw new Error(`${key} may contain only valid environment names with string values.`);
  }
  return Object.fromEntries(entries) as Readonly<Record<string, string>>;
}

function optionalTrimmedEnvironmentValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

function taskRuntimeBindingSha256(
  taskId: string,
  taskBindingSha256: string,
  repositoryDigest: string,
  imageId: string,
  workspaceRoot: string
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
  taskRuntimeBinding: string,
  containerId: string,
  leaseId: string,
  nonce: string,
  network: string
): string {
  return createHash("sha256").update([
    "omega-terminal-bench-release-task-container/v1",
    taskRuntimeBinding,
    containerId,
    leaseId,
    nonce,
    network,
  ].join("\0"), "utf8").digest("hex");
}

function benchmarkIsolationConfig(
  env: NodeJS.ProcessEnv,
  workspaceRoot: string
): RequestedBenchmarkIsolationConfig | undefined {
  if (!chatBenchmarkHardIsolationRequested(env)) return undefined;
  const runtimeKindValue = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_RUNTIME_KIND) ?? "model-sandbox";
  if (runtimeKindValue !== "model-sandbox" && runtimeKindValue !== "terminal-bench-task-runtime") {
    throw new Error(`${BENCHMARK_SANDBOX_RUNTIME_KIND} must be model-sandbox or terminal-bench-task-runtime.`);
  }
  const runtimeKind: BenchmarkSandboxRuntimeKind = runtimeKindValue;
  const image = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_IMAGE);
  const expectedImageId = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_IMAGE_ID);
  const expectedDockerfileSha256 = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_DOCKERFILE_SHA256);
  const receiptPath = optionalTrimmedEnvironmentValue(env, BENCHMARK_ISOLATION_RECEIPT);
  const containerWorkspaceRoot = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_WORKSPACE_ROOT)
    ?? (runtimeKind === "terminal-bench-task-runtime" ? "/app" : "/workspace");
  const allowedTools = jsonStringArray(env, BENCHMARK_ALLOWED_TOOLS);
  if (!image) throw new Error(`${BENCHMARK_SANDBOX_IMAGE} is required in benchmark isolation mode.`);
  if (!receiptPath) throw new Error(`${BENCHMARK_ISOLATION_RECEIPT} is required in benchmark isolation mode.`);
  if (allowedTools.length === 0) {
    throw new Error(`${BENCHMARK_ALLOWED_TOOLS} cannot be empty in benchmark isolation mode.`);
  }
  const root = path.resolve(workspaceRoot);
  const receipt = path.resolve(receiptPath);
  if (receipt === root || receipt.startsWith(`${root}${path.sep}`)) {
    throw new Error("The benchmark isolation receipt must remain outside the model workspace.");
  }
  const sharedBrainValue = env[BENCHMARK_SHARED_BRAIN_DIR]?.trim();
  let sharedBrainDir: string | undefined;
  if (sharedBrainValue) {
    try {
      sharedBrainDir = realpathSync(path.resolve(sharedBrainValue));
    } catch {
      throw new Error(`${BENCHMARK_SHARED_BRAIN_DIR} must identify an existing directory.`);
    }
    if (!statSync(sharedBrainDir).isDirectory()) {
      throw new Error(`${BENCHMARK_SHARED_BRAIN_DIR} must identify an existing directory.`);
    }
  }
  if (sharedBrainDir === root || sharedBrainDir?.startsWith(`${root}${path.sep}`)) {
    throw new Error(`${BENCHMARK_SHARED_BRAIN_DIR} must remain outside the model workspace.`);
  }
  if (runtimeKind === "model-sandbox") {
    if (containerWorkspaceRoot !== "/workspace") {
      throw new Error(`${BENCHMARK_SANDBOX_WORKSPACE_ROOT} must be /workspace for model-sandbox isolation.`);
    }
    return {
      runtimeKind,
      image,
      ...(expectedImageId !== undefined ? { expectedImageId } : {}),
      ...(expectedDockerfileSha256 !== undefined ? { expectedDockerfileSha256 } : {}),
      containerWorkspaceRoot,
      receiptPath: receipt,
      allowedTools,
      browserOrigins: jsonStringArray(env, BENCHMARK_BROWSER_ORIGINS),
      sandboxEnv: jsonStringRecord(env, BENCHMARK_SANDBOX_ENV),
      ...(sharedBrainDir !== undefined ? { sharedBrainDir } : {})
    };
  }

  const repositoryDigest = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_REPOSITORY_DIGEST);
  const taskId = optionalTrimmedEnvironmentValue(env, RELEASE_TASK_ID);
  const taskBindingSha256 = optionalTrimmedEnvironmentValue(env, RELEASE_TASK_BINDING_SHA256);
  const taskRuntimeBinding = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_TASK_RUNTIME_BINDING_SHA256);
  const containerId = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_CONTAINER_ID);
  const containerLeaseId = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_CONTAINER_LEASE_ID);
  const containerNonce = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_CONTAINER_NONCE);
  const containerNetwork = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_CONTAINER_NETWORK);
  const containerBinding = optionalTrimmedEnvironmentValue(env, BENCHMARK_SANDBOX_CONTAINER_BINDING_SHA256);
  if (
    expectedDockerfileSha256 !== undefined ||
    expectedImageId === undefined || !DOCKER_IMAGE_ID.test(expectedImageId) || image !== expectedImageId ||
    repositoryDigest === undefined || !REPOSITORY_DIGEST.test(repositoryDigest) ||
    containerWorkspaceRoot !== "/app" ||
    taskId === undefined ||
    taskBindingSha256 === undefined || !SHA256_HEX.test(taskBindingSha256) ||
    taskRuntimeBinding === undefined || !SHA256_HEX.test(taskRuntimeBinding) ||
    containerId === undefined || !DOCKER_CONTAINER_ID.test(containerId) ||
    containerLeaseId === undefined || !DOCKER_CONTAINER_NAME.test(containerLeaseId) ||
    containerNonce === undefined || !RELEASE_NONCE.test(containerNonce) ||
    (containerNetwork !== "none" && containerNetwork !== "bridge") ||
    containerBinding === undefined || !SHA256_HEX.test(containerBinding)
  ) {
    throw new Error(
      "Terminal-Bench task-runtime isolation requires the exact immutable image ID, repository digest, /app workspace, task identity, task-runtime binding, and persistent task-container lease."
    );
  }
  const computedTaskRuntimeBinding = taskRuntimeBindingSha256(
    taskId,
    taskBindingSha256,
    repositoryDigest,
    expectedImageId,
    containerWorkspaceRoot
  );
  if (computedTaskRuntimeBinding !== taskRuntimeBinding) {
    throw new Error("Terminal-Bench task-runtime isolation rejected a mismatched task-runtime binding.");
  }
  const computedContainerBinding = taskContainerBindingSha256(
    taskRuntimeBinding,
    containerId,
    containerLeaseId,
    containerNonce,
    containerNetwork
  );
  if (computedContainerBinding !== containerBinding) {
    throw new Error("Terminal-Bench task-runtime isolation rejected a mismatched persistent-container binding.");
  }
  return {
    runtimeKind,
    image,
    expectedImageId,
    containerWorkspaceRoot,
    repositoryDigest,
    taskId,
    taskBindingSha256,
    taskRuntimeBindingSha256: taskRuntimeBinding,
    containerId,
    containerLeaseId,
    containerNonce,
    containerNetwork,
    containerBindingSha256: containerBinding,
    receiptPath: receipt,
    allowedTools,
    browserOrigins: jsonStringArray(env, BENCHMARK_BROWSER_ORIGINS),
    sandboxEnv: jsonStringRecord(env, BENCHMARK_SANDBOX_ENV),
    ...(sharedBrainDir !== undefined ? { sharedBrainDir } : {})
  };
}

function requiredDockerSecurityPosture(hostConfig: unknown): void {
  if (hostConfig === null || typeof hostConfig !== "object" || Array.isArray(hostConfig)) {
    throw new Error("Docker hard-isolation preflight could not inspect its security configuration.");
  }
  const config = hostConfig as Record<string, unknown>;
  const capDrop = config.CapDrop;
  const securityOpt = config.SecurityOpt;
  const tmpfs = config.Tmpfs;
  const expectedTmpfs = typeof tmpfs === "object" && tmpfs !== null && !Array.isArray(tmpfs)
    ? (tmpfs as Record<string, unknown>)["/tmp"]
    : undefined;
  if (
    config.ReadonlyRootfs !== true ||
    config.NetworkMode !== "none" ||
    !Array.isArray(capDrop) || !capDrop.includes("ALL") ||
    !Array.isArray(securityOpt) || !securityOpt.includes("no-new-privileges") ||
    config.PidsLimit !== 256 ||
    expectedTmpfs !== "rw,nosuid,nodev,size=256m"
  ) {
    throw new Error("Docker hard-isolation preflight rejected an incomplete security posture.");
  }
}

function requiredTerminalBenchLeasePosture(
  inspected: unknown,
  expected: {
    readonly imageId: string;
    readonly containerId: string;
    readonly leaseId: string;
    readonly nonce: string;
    readonly taskId: string;
    readonly network: "none" | "bridge";
    readonly workspaceRoot: string;
  }
): void {
  if (inspected === null || typeof inspected !== "object" || Array.isArray(inspected)) {
    throw new Error("Terminal-Bench release task lease inspection was malformed.");
  }
  const value = inspected as Record<string, unknown>;
  const state = value["State"] as Record<string, unknown> | undefined;
  const config = value["Config"] as Record<string, unknown> | undefined;
  const hostConfig = value["HostConfig"] as Record<string, unknown> | undefined;
  const labels = config?.["Labels"] as Record<string, unknown> | undefined;
  const mounts = value["Mounts"];
  const securityOpt = hostConfig?.["SecurityOpt"];
  if (
    value["Id"] !== expected.containerId ||
    value["Image"] !== expected.imageId ||
    value["Name"] !== `/${expected.leaseId}` ||
    state?.["Running"] !== true ||
    config?.["WorkingDir"] !== "/app" ||
    labels?.["omega.tui-sim.terminal-bench.factory"] !== "docker-lease-v1" ||
    labels?.["omega.tui-sim.terminal-bench.task-id"] !== expected.taskId ||
    labels?.["omega.tui-sim.terminal-bench.lease-id"] !== expected.leaseId ||
    labels?.["omega.tui-sim.terminal-bench.nonce"] !== expected.nonce ||
    hostConfig?.["NetworkMode"] !== expected.network ||
    hostConfig?.["ReadonlyRootfs"] !== false ||
    hostConfig?.["Privileged"] === true ||
    hostConfig?.["PidsLimit"] !== 2048 ||
    !Array.isArray(securityOpt) || !securityOpt.includes("no-new-privileges") ||
    !Array.isArray(mounts)
  ) {
    throw new Error("Terminal-Bench release task lease no longer matches its immutable ownership and runtime contract.");
  }
  const workspaceMounts = mounts.filter((entry) => {
    const mount = entry as Record<string, unknown>;
    return mount["Destination"] === "/app";
  });
  if (workspaceMounts.length !== 1) {
    throw new Error("Terminal-Bench release task lease must have exactly one /app workspace mount.");
  }
  const workspaceMount = workspaceMounts[0] as Record<string, unknown>;
  let mountedSource: string;
  try {
    mountedSource = realpathSync(path.resolve(String(workspaceMount["Source"] ?? "")));
  } catch {
    throw new Error("Terminal-Bench release task lease workspace mount source is unavailable.");
  }
  if (
    workspaceMount["Type"] !== "bind" ||
    workspaceMount["RW"] !== true ||
    mountedSource !== realpathSync(path.resolve(expected.workspaceRoot))
  ) {
    throw new Error("Terminal-Bench release task lease /app mount does not match the selected writable workspace.");
  }
  for (const entry of mounts) {
    const mount = entry as Record<string, unknown>;
    const source = String(mount["Source"] ?? "");
    const destination = String(mount["Destination"] ?? "");
    if (destination !== "/app" || source === "/var/run/docker.sock") {
      throw new Error("Terminal-Bench release task lease exposed an unapproved container mount.");
    }
  }
}

async function assertTerminalBenchLeaseRuntime(
  config: BenchmarkIsolationConfig,
  workspaceRoot: string,
  runDocker: DockerHardIsolationPreflightRunner
): Promise<void> {
  if (
    config.runtimeKind !== "terminal-bench-task-runtime" ||
    config.containerId === undefined ||
    config.containerLeaseId === undefined ||
    config.containerNonce === undefined ||
    config.containerNetwork === undefined ||
    config.taskId === undefined
  ) {
    throw new Error("Terminal-Bench release task lease binding is incomplete.");
  }
  let inspected: unknown;
  try {
    inspected = JSON.parse(await runDocker([
      "container", "inspect", "--format", "{{json .}}", config.containerId,
    ]));
  } catch {
    throw new Error("Terminal-Bench release task lease could not be inspected.");
  }
  requiredTerminalBenchLeasePosture(inspected, {
    imageId: config.imageId,
    containerId: config.containerId,
    leaseId: config.containerLeaseId,
    nonce: config.containerNonce,
    taskId: config.taskId,
    network: config.containerNetwork,
    workspaceRoot,
  });
}

function assertPinnedDockerExecutable(pin: PinnedDockerExecutable): void {
  let metadata: ReturnType<typeof lstatSync>;
  let actualSha256: string;
  try {
    metadata = lstatSync(pin.executable, { bigint: true });
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.dev.toString() !== pin.device ||
      metadata.ino.toString() !== pin.inode
    ) {
      throw new Error("identity changed");
    }
    actualSha256 = createHash("sha256").update(readFileSync(pin.executable)).digest("hex");
  } catch {
    throw new Error("Terminal-Bench release mode could not read the gate-pinned Docker executable.");
  }
  if (actualSha256 !== pin.sha256) {
    throw new Error("Terminal-Bench release mode detected a changed Docker executable.");
  }
}

function dockerHardIsolationRunner(
  executable: string,
  pin?: PinnedDockerExecutable,
): DockerHardIsolationPreflightRunner {
  return async (args: readonly string[]): Promise<string> => {
    if (pin !== undefined) assertPinnedDockerExecutable(pin);
    try {
      const { stdout } = await runDockerCli(executable, [...args], {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      return stdout;
    } catch {
      throw new Error("Docker hard-isolation preflight could not reach a usable Docker daemon.");
    }
  };
}

const defaultDockerHardIsolationRunner = dockerHardIsolationRunner("docker");

function releasePinnedDockerExecutable(env: NodeJS.ProcessEnv): PinnedDockerExecutable {
  const executable = env[RELEASE_DOCKER_BIN_ENV]?.trim();
  const expectedSha256 = env[RELEASE_DOCKER_BIN_SHA256_ENV]?.trim();
  if (
    executable === undefined ||
    !path.isAbsolute(executable) ||
    path.resolve(executable) !== executable ||
    expectedSha256 === undefined ||
    !SHA256_HEX.test(expectedSha256)
  ) {
    throw new Error("Terminal-Bench release mode requires the gate-pinned absolute Docker executable for TUI hard-isolation preflight.");
  }
  let metadata: ReturnType<typeof lstatSync>;
  try {
    metadata = lstatSync(executable, { bigint: true });
  } catch {
    throw new Error("Terminal-Bench release mode could not inspect the gate-pinned Docker executable.");
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("Terminal-Bench release mode requires a regular non-symlink Docker executable.");
  }
  const pin = {
    executable,
    sha256: expectedSha256,
    device: metadata.dev.toString(),
    inode: metadata.ino.toString(),
  };
  assertPinnedDockerExecutable(pin);
  return pin;
}

function defaultHardIsolationPreflightForRuntime(
  releaseDocker: PinnedDockerExecutable | undefined,
): HardIsolationPreflight {
  if (releaseDocker === undefined) return preflightDockerHardIsolation;
  const runner = dockerHardIsolationRunner(releaseDocker.executable, releaseDocker);
  return (options) => preflightDockerHardIsolation(options, runner);
}

/**
 * Resolve a mutable image request once, then prove the exact runtime boundary. Generic model
 * isolation uses a disposable read-only container; Terminal-Bench verifies the already-provisioned,
 * nonce-owned task lease that the official grader will later inspect.
 */
export async function preflightDockerHardIsolation(
  options: {
    readonly requestedImage: string;
    readonly workspaceRoot: string;
    readonly expectedImageId?: string;
    readonly expectedDockerfileSha256?: string;
    readonly runtimeKind?: BenchmarkSandboxRuntimeKind;
    readonly expectedRepositoryDigest?: string;
    readonly containerWorkspaceRoot?: "/workspace" | "/app";
    readonly expectedContainerId?: string;
    readonly expectedContainerLeaseId?: string;
    readonly expectedContainerNonce?: string;
    readonly expectedContainerNetwork?: "none" | "bridge";
    readonly expectedTaskId?: string;
  },
  runDocker: DockerHardIsolationPreflightRunner = defaultDockerHardIsolationRunner,
): Promise<DockerHardIsolationPreflight> {
  const runtimeKind = options.runtimeKind ?? "model-sandbox";
  const containerWorkspaceRoot = options.containerWorkspaceRoot
    ?? (runtimeKind === "terminal-bench-task-runtime" ? "/app" : "/workspace");
  if (
    (runtimeKind === "model-sandbox" && containerWorkspaceRoot !== "/workspace") ||
    (runtimeKind === "terminal-bench-task-runtime" && (
      containerWorkspaceRoot !== "/app" ||
      options.expectedImageId === undefined ||
      !DOCKER_IMAGE_ID.test(options.expectedImageId) ||
      options.requestedImage !== options.expectedImageId ||
      options.expectedDockerfileSha256 !== undefined ||
      options.expectedRepositoryDigest === undefined ||
      !REPOSITORY_DIGEST.test(options.expectedRepositoryDigest) ||
      options.expectedContainerId === undefined ||
      !DOCKER_CONTAINER_ID.test(options.expectedContainerId) ||
      options.expectedContainerLeaseId === undefined ||
      !DOCKER_CONTAINER_NAME.test(options.expectedContainerLeaseId) ||
      options.expectedContainerNonce === undefined ||
      !RELEASE_NONCE.test(options.expectedContainerNonce) ||
      (options.expectedContainerNetwork !== "none" && options.expectedContainerNetwork !== "bridge") ||
      options.expectedTaskId === undefined ||
      options.expectedTaskId.length === 0
    ))
  ) {
    throw new Error("Docker hard-isolation preflight rejected an invalid sandbox runtime contract.");
  }
  const serverVersion = (await runDocker(["version", "--format", "{{.Server.Version}}"])) .trim();
  if (serverVersion.length === 0) {
    throw new Error("Docker hard-isolation preflight could not establish a Docker server version.");
  }
  let imageInspection: unknown;
  try {
    imageInspection = JSON.parse(await runDocker([
      "image", "inspect", "--format", "{{json .}}", options.requestedImage,
    ]));
  } catch {
    throw new Error("Docker hard-isolation preflight could not inspect the requested image.");
  }
  const imageId = typeof (imageInspection as { Id?: unknown })?.Id === "string"
    ? (imageInspection as { Id: string }).Id
    : undefined;
  if (imageId === undefined || !DOCKER_IMAGE_ID.test(imageId)) {
    throw new Error("Docker hard-isolation preflight requires an immutable sha256 image ID.");
  }
  if (options.expectedImageId !== undefined && imageId !== options.expectedImageId) {
    throw new Error("Docker hard-isolation preflight rejected an image that does not match the harness-bound immutable image ID.");
  }
  if (options.expectedDockerfileSha256 !== undefined) {
    const labels = (imageInspection as { Config?: { Labels?: unknown } })?.Config?.Labels;
    const dockerfileHash = labels !== null && typeof labels === "object" && !Array.isArray(labels)
      ? (labels as Record<string, unknown>)[MODEL_SANDBOX_DOCKERFILE_LABEL]
      : undefined;
    if (dockerfileHash !== options.expectedDockerfileSha256) {
      throw new Error("Docker hard-isolation preflight rejected image provenance that is not bound to the committed model-sandbox Dockerfile.");
    }
  }
  if (runtimeKind === "terminal-bench-task-runtime") {
    const architecture = (imageInspection as { Architecture?: unknown })?.Architecture;
    if (architecture !== "amd64") {
      throw new Error("Docker hard-isolation preflight requires an amd64 Terminal-Bench task image.");
    }
    const repositoryDigests = (imageInspection as { RepoDigests?: unknown })?.RepoDigests;
    if (
      !Array.isArray(repositoryDigests) ||
      !repositoryDigests.some((entry) => entry === options.expectedRepositoryDigest)
    ) {
      throw new Error("Docker hard-isolation preflight rejected a Terminal-Bench task image without the harness-bound repository digest.");
    }
    let containerInspection: unknown;
    try {
      containerInspection = JSON.parse(await runDocker([
        "container", "inspect", "--format", "{{json .}}", options.expectedContainerId!,
      ]));
    } catch {
      throw new Error("Docker hard-isolation preflight could not inspect the harness-bound Terminal-Bench task lease.");
    }
    requiredTerminalBenchLeasePosture(containerInspection, {
      imageId,
      containerId: options.expectedContainerId!,
      leaseId: options.expectedContainerLeaseId!,
      nonce: options.expectedContainerNonce!,
      taskId: options.expectedTaskId!,
      network: options.expectedContainerNetwork!,
      workspaceRoot: options.workspaceRoot,
    });
    return { imageId, securityVerified: true };
  }

  const workspaceRoot = path.resolve(options.workspaceRoot);
  const name = `omega-tui-isolation-preflight-${randomUUID()}`;
  let containerId: string | undefined;
  let failure: unknown;
  try {
    const createArgs = [
      "create",
      "--name", name,
      "--init",
      "--read-only",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--pids-limit", "256",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m",
      "--network", "none",
      "--env", "HOME=/tmp",
      "-v", `${workspaceRoot}:${containerWorkspaceRoot}`,
      "-w", containerWorkspaceRoot,
      imageId,
      "true",
    ];
    if (typeof process.getuid === "function" && typeof process.getgid === "function") {
      createArgs.splice(createArgs.indexOf("--env"), 0, "--user", `${process.getuid()}:${process.getgid()}`);
    }
    containerId = (await runDocker(createArgs)).trim();
    if (!/^[a-f0-9]{64}$/u.test(containerId)) {
      throw new Error("Docker hard-isolation preflight did not return an immutable container ID.");
    }
    let hostConfig: unknown;
    try {
      hostConfig = JSON.parse(await runDocker(["inspect", "--format", "{{json .HostConfig}}", containerId]));
    } catch {
      throw new Error("Docker hard-isolation preflight could not inspect its created container.");
    }
    requiredDockerSecurityPosture(hostConfig);
  } catch (error) {
    failure = error;
  }
  if (containerId !== undefined) {
    try {
      await runDocker(["rm", "-f", containerId]);
    } catch (cleanupError) {
      throw new AggregateError(
        failure === undefined ? [cleanupError] : [failure, cleanupError],
        "Docker hard-isolation preflight could not clean up its verification container."
      );
    }
  }
  if (failure !== undefined) {
    throw failure;
  }
  return { imageId, securityVerified: true };
}

async function verifiedBenchmarkIsolationConfig(
  requested: RequestedBenchmarkIsolationConfig,
  workspaceRoot: string,
  preflight: HardIsolationPreflight,
  releaseDocker?: PinnedDockerExecutable,
): Promise<BenchmarkIsolationConfig> {
  const verified = await preflight({
    requestedImage: requested.image,
    workspaceRoot,
    ...(requested.expectedImageId !== undefined ? { expectedImageId: requested.expectedImageId } : {}),
    ...(requested.expectedDockerfileSha256 !== undefined
      ? { expectedDockerfileSha256: requested.expectedDockerfileSha256 }
      : {}),
    runtimeKind: requested.runtimeKind,
    ...(requested.repositoryDigest !== undefined
      ? { expectedRepositoryDigest: requested.repositoryDigest }
      : {}),
    containerWorkspaceRoot: requested.containerWorkspaceRoot,
    ...(requested.containerId !== undefined ? { expectedContainerId: requested.containerId } : {}),
    ...(requested.containerLeaseId !== undefined ? { expectedContainerLeaseId: requested.containerLeaseId } : {}),
    ...(requested.containerNonce !== undefined ? { expectedContainerNonce: requested.containerNonce } : {}),
    ...(requested.containerNetwork !== undefined ? { expectedContainerNetwork: requested.containerNetwork } : {}),
    ...(requested.taskId !== undefined ? { expectedTaskId: requested.taskId } : {}),
  });
  if (verified.securityVerified !== true || !DOCKER_IMAGE_ID.test(verified.imageId)) {
    throw new Error("Docker hard-isolation preflight did not establish an immutable image security boundary.");
  }
  if (requested.expectedImageId !== undefined && verified.imageId !== requested.expectedImageId) {
    throw new Error("Docker hard-isolation preflight did not retain the harness-bound immutable image ID.");
  }
  return {
    ...requested,
    image: verified.imageId,
    imageId: verified.imageId,
    ...(releaseDocker !== undefined
      ? {
          dockerExecutable: releaseDocker.executable,
          dockerExecutableSha256: releaseDocker.sha256,
          dockerExecutableDevice: releaseDocker.device,
          dockerExecutableInode: releaseDocker.inode,
        }
      : {}),
  };
}

function releaseToolScopeIsDockerRouted(toolName: string): boolean {
  return RELEASE_DOCKER_ROUTED_TOOL_NAMES.has(toolName);
}

function toolNameAllowed(name: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) =>
    pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern
  );
}

/**
 * The origin policy the isolated browser enforces, which is what the surface attestation states. Only the run's allowed-origin list reaches
 * `createOmegaBrowserTools`: `*` allows any origin, an empty list mounts no browser, and the config's deny list and IP-literal block do not apply.
 */
function enforcedBenchmarkBrowserOriginPolicy(config: BenchmarkIsolationConfig): ChatBrowserOriginPolicy {
  return {
    allowedOrigins: config.browserOrigins.includes("*") ? null : [...config.browserOrigins],
    deniedOrigins: [],
    blockIpLiterals: false
  };
}

async function discoverBenchmarkPlatformTools(
  config: BenchmarkIsolationConfig,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch | undefined
): Promise<PlatformAgentTools> {
  const platform = await discoverPlatformAgentTools({
    // The isolated run's environment, not the host's: search keys come only from what the run was given.
    env,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
    enableBrowser: false
  });
  if (config.browserOrigins.length === 0) return platform;

  try {
    const mod = await import("@omega/browser-tools-provider");
    const browserTools = mod.createOmegaBrowserTools({
      headless: true,
      // Benchmark research is headless and text-first. Visual tasks opt in per call with
      // includeScreenshot: true, which overrides this provider default.
      screenshot: false,
      ...(config.browserOrigins.includes("*") ? {} : { allowedOrigins: config.browserOrigins })
    });
    return {
      tools: [...platform.tools, ...browserTools],
      // GATE-CT-008 — visibility is resolved elsewhere (interactiveBrowserVisible) and is not in
      // scope here, so this note names the engine without asserting a mode it cannot know.
      notes: [...platform.notes, `browser: enabled (Chromium, ${browserTools.length} tools)`]
    };
  } catch (error) {
    return { tools: [...platform.tools], notes: [...platform.notes, browserUnavailableNote(error)] };
  }
}

function rootHardIsolatedCommandTool(tool: ToolDefinition): ToolDefinition {
  if (tool.name !== "shell" && tool.name !== "terminal_exec") return tool;
  const schemaProperties = tool.inputSchema.properties;
  const properties: JsonObject =
    typeof schemaProperties === "object" && schemaProperties !== null && !Array.isArray(schemaProperties)
      ? { ...(schemaProperties as JsonObject) }
      : {};
  delete properties["cwd"];
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties
    },
    async execute(input, context) {
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return tool.execute(input, context);
      }
      const rootedInput = { ...(input as JsonObject) };
      delete rootedInput["cwd"];
      const sandbox = new Proxy(context.sandbox, {
        get(target, property, receiver) {
          if (property === "run") {
            return (command: SandboxRunCommand): Promise<SandboxCommandResult> => {
              const shellCommand = path.basename(command.command).replace(/\.(?:exe|cmd|bat)$/iu, "");
              const isPosixShell = shellCommand === "bash" || shellCommand === "zsh";
              const executionCommand = isPosixShell ? shellCommand : command.command;
              const args = isPosixShell && command.args?.[0] === "-lc"
                ? ["-c", ...command.args.slice(1)]
                : command.args;
              return target.run({
                ...command,
                command: executionCommand,
                ...(args !== undefined ? { args } : {})
              });
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
      const output = await tool.execute(rootedInput, { ...context, sandbox });
      if (typeof output !== "object" || output === null || Array.isArray(output)) return output;
      const evidence = (output as Record<string, unknown>)["evidence"];
      if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) return output;
      const commandLine = (evidence as Record<string, unknown>)["commandLine"];
      if (!Array.isArray(commandLine) || typeof commandLine[0] !== "string" || commandLine[1] !== "-lc") return output;
      const evidenceShell = path.basename(commandLine[0]).replace(/\.(?:exe|cmd|bat)$/iu, "");
      if (evidenceShell !== "bash" && evidenceShell !== "zsh") return output;
      return {
        ...output,
        evidence: { ...evidence, commandLine: [evidenceShell, "-c", ...commandLine.slice(2)] }
      } as JsonObject;
    }
  };
}

export function filterBenchmarkIsolationTools(
  tools: readonly ToolDefinition[],
  env: NodeJS.ProcessEnv | undefined
): ToolDefinition[] {
  const source = env ?? process.env;
  if (source[BENCHMARK_HARD_ISOLATION] !== "1") return [...tools];
  const allowed = jsonStringArray(source, BENCHMARK_ALLOWED_TOOLS);
  if (allowed.length === 0) {
    throw new Error(`${BENCHMARK_ALLOWED_TOOLS} cannot be empty in benchmark isolation mode.`);
  }
  return tools.filter((tool) => toolNameAllowed(tool.name, allowed));
}

class BenchmarkIsolationSandbox extends LocalSandbox {
  /** Shell commands are resolved inside the benchmark image, not against the host running the TUI. */
  readonly shellExecutionTarget = "sandbox" as const;
  private readonly executionSandbox: DockerSandbox | TerminalBenchDockerExecSandbox;
  /**
   * Terminal-Bench agent commands must remain attached to the harness-owned
   * lease, but verification cannot clone that writable lease. This separate
   * sandbox reconstructs an attempt from the release-bound immutable task
   * image and stages only a point-in-time candidate workspace snapshot.
   */
  private readonly verificationSandbox: DockerSandbox | undefined;
  private readonly dockerPin: PinnedDockerExecutable | undefined;
  private readonly leaseRuntime: BenchmarkIsolationConfig | undefined;
  private readonly leaseWorkspaceRoot: string;
  private readonly leaseDockerRunner: DockerHardIsolationPreflightRunner | undefined;

  constructor(
    config: BenchmarkIsolationConfig,
    workspaceRoot: string,
    taskIntegrityPolicy?: TerminalBenchBridgeIntegrityPolicy
  ) {
    const policy = chatSandboxPolicy(workspaceRoot);
    const antiLeak = {
      ...policy.antiLeak,
      readOnlyPaths: [...(policy.antiLeak?.readOnlyPaths ?? []), ".swebench-env"],
      forbiddenCommandTokens: [
        ...(policy.antiLeak?.forbiddenCommandTokens ?? []),
        ".swebench-env"
      ]
    };
    super({ ...policy, antiLeak });
    const configuredDockerIdentityFields = [
      config.dockerExecutable,
      config.dockerExecutableSha256,
      config.dockerExecutableDevice,
      config.dockerExecutableInode,
    ].filter((value) => value !== undefined).length;
    if (configuredDockerIdentityFields !== 0 && configuredDockerIdentityFields !== 4) {
      throw new Error("Benchmark isolation Docker executable identity is incomplete.");
    }
    this.dockerPin = config.dockerExecutable === undefined
      ? undefined
      : {
          executable: config.dockerExecutable,
          sha256: config.dockerExecutableSha256!,
          device: config.dockerExecutableDevice!,
          inode: config.dockerExecutableInode!,
        };
    if (this.dockerPin !== undefined) assertPinnedDockerExecutable(this.dockerPin);
    this.leaseWorkspaceRoot = workspaceRoot;
    if (config.runtimeKind === "terminal-bench-task-runtime") {
      if (config.containerId === undefined) {
        throw new Error("Terminal-Bench release task runtime is missing its persistent container ID.");
      }
      this.leaseRuntime = config;
      this.leaseDockerRunner = this.dockerPin === undefined
        ? defaultDockerHardIsolationRunner
        : dockerHardIsolationRunner(this.dockerPin.executable, this.dockerPin);
      this.executionSandbox = new TerminalBenchDockerExecSandbox({
        containerName: config.containerId,
        initialCwd: "/app",
        fallbackCwd: "/app",
        integrityPolicy: taskIntegrityPolicy ?? terminalBenchBridgeIntegrityPolicyFromEnv(),
        discoverReadOnlyAssets: false,
        ...(this.dockerPin !== undefined ? { dockerExecutable: this.dockerPin.executable } : {}),
      });
      this.verificationSandbox = new DockerSandbox({
        ...policy,
        mode: "docker",
        image: config.imageId,
        root: workspaceRoot,
        containerWorkspaceRoot: "/app",
        network: "none",
        inheritEnv: false,
        env: { ...config.sandboxEnv },
        antiLeak,
        ...(this.dockerPin !== undefined
          ? {
              dockerExecutable: {
                path: this.dockerPin.executable,
                sha256: this.dockerPin.sha256,
                fileIdentity: {
                  device: this.dockerPin.device,
                  inode: this.dockerPin.inode,
                },
              },
            }
          : {}),
      });
    } else {
      this.leaseRuntime = undefined;
      this.leaseDockerRunner = undefined;
      this.verificationSandbox = undefined;
      this.executionSandbox = new DockerSandbox({
        ...policy,
        mode: "docker",
        image: config.image,
        root: workspaceRoot,
        containerWorkspaceRoot: config.containerWorkspaceRoot,
        ...(this.dockerPin !== undefined
          ? {
              dockerExecutable: {
                path: this.dockerPin.executable,
                sha256: this.dockerPin.sha256,
                fileIdentity: {
                  device: this.dockerPin.device,
                  inode: this.dockerPin.inode,
                },
              },
            }
          : {}),
        network: "none",
        inheritEnv: false,
        env: { ...config.sandboxEnv },
        antiLeak
      } as ConstructorParameters<typeof DockerSandbox>[0] & {
        readonly containerWorkspaceRoot: "/workspace" | "/app";
      });
    }
  }

  /**
   * Commands run in the benchmark container ({@link run}), never on this host, so the host sandbox's
   * shell-line guard — the host denylist, the host workspace's protected paths — does not describe
   * them. Inheriting LocalSandbox's inspection made the chat gate refuse `rm build.log` and prompt for
   * `source venv/bin/activate` although the container would run them, and unattended bench runs turn
   * a prompt into a denial. The gate keeps the decisions it made before the guard existed (the risk
   * classifier and its safety net); the container is this mode's isolation.
   */
  override async inspectCommand(_command: SandboxRunCommand): Promise<SandboxCommandInspection> {
    return { unresolved: [] };
  }

  override async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    if (this.dockerPin !== undefined) assertPinnedDockerExecutable(this.dockerPin);
    await this.assertLeaseRuntime();
    try {
      return await this.executionSandbox.run(
        this.leaseRuntime === undefined
          ? command
          : { ...command, env: { ...this.leaseRuntime.sandboxEnv, ...command.env } }
      );
    } finally {
      await this.assertLeaseRuntime();
      if (this.dockerPin !== undefined) assertPinnedDockerExecutable(this.dockerPin);
    }
  }

  async beginExecutedVerificationAttempt(
    options?: SandboxExecutedVerificationAttemptOptions
  ): Promise<SandboxExecutedVerificationAttempt> {
    if (this.dockerPin !== undefined) assertPinnedDockerExecutable(this.dockerPin);
    await this.assertLeaseRuntime();
    try {
      // A Terminal-Bench lease is writable by the task and is owned by the
      // harness, so it is deliberately never used as verifier source state.
      // The exact image ID was checked against the repository digest and task
      // binding before this object was constructed.
      const verifierSource = this.leaseRuntime === undefined
        ? this.executionSandbox
        : this.verificationSandbox;
      if (verifierSource === undefined) {
        throw new Error("Terminal-Bench verification source was not reconstructed from the immutable task image.");
      }
      return await verifierSource.beginExecutedVerificationAttempt(options);
    } finally {
      await this.assertLeaseRuntime();
      if (this.dockerPin !== undefined) assertPinnedDockerExecutable(this.dockerPin);
    }
  }

  private async assertLeaseRuntime(): Promise<void> {
    if (this.leaseRuntime !== undefined && this.leaseDockerRunner !== undefined) {
      await assertTerminalBenchLeaseRuntime(
        this.leaseRuntime,
        this.leaseWorkspaceRoot,
        this.leaseDockerRunner
      );
    }
  }
}

function writeBenchmarkIsolationReceipt(
  config: BenchmarkIsolationConfig,
  workspaceRoot: string,
  tools: readonly ToolDefinition[],
  identity: NonNullable<CreateChatToolRuntimeOptions["benchmarkIdentity"]>
): void {
  const value = {
    kind: "omega-tui-sim-hard-isolation/v1",
    commandIsolation: config.runtimeKind === "terminal-bench-task-runtime" ? "docker-exec" : "docker",
    // Never attest the mutable tag supplied by the environment. Docker execution receives this
    // exact ID only after the preflight container accepted the required security posture.
    image: config.imageId,
    imageId: config.imageId,
    runtimeKind: config.runtimeKind,
    workspaceMountRoot: config.containerWorkspaceRoot,
    ...(config.runtimeKind === "model-sandbox" && config.expectedDockerfileSha256 !== undefined
      ? { modelSandboxDockerfileSha256: config.expectedDockerfileSha256 }
      : {}),
    ...(config.runtimeKind === "terminal-bench-task-runtime"
      ? {
          repositoryDigest: config.repositoryDigest,
          taskRuntimeBindingSha256: config.taskRuntimeBindingSha256,
          containerId: config.containerId,
          containerLeaseId: config.containerLeaseId,
          containerNonce: config.containerNonce,
          containerBindingSha256: config.containerBindingSha256,
          persistentContainer: true,
          writableRootFilesystem: true,
        }
      : {}),
    ...(config.dockerExecutable !== undefined
      ? {
          dockerExecutable: config.dockerExecutable,
          dockerExecutableSha256: config.dockerExecutableSha256,
        }
      : {}),
    network: config.runtimeKind === "terminal-bench-task-runtime" ? config.containerNetwork : "none",
    workspaceRoot: path.resolve(workspaceRoot),
    inheritedHostEnvironment: false,
    extraReadRoots: false,
    mcpServers: false,
    solo: identity.solo,
    sharedBrain: identity.sharedBrain,
    sharedBrainDirectoryAuthorized: identity.sharedBrain && config.sharedBrainDir !== undefined,
    sessionId: identity.sessionId,
    projectId: identity.projectId,
    browserOrigins: config.browserOrigins,
    toolNames: tools.map((tool) => tool.name).sort()
  };
  mkdirSync(path.dirname(config.receiptPath), { recursive: true, mode: 0o700 });
  const temporary = `${config.receiptPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, config.receiptPath);
}

/** Close every bridged MCP client, each capped so one wedged server cannot hold session exit. */
async function closeMcpClients(clients: Set<McpClient>): Promise<void> {
  const open = [...clients];
  clients.clear();
  await Promise.all(open.map((client) => Promise.race([
    Promise.resolve(client.close?.()).catch(() => undefined),
    new Promise<void>((resolve) => { setTimeout(resolve, 3_000).unref(); })
  ])));
}

export async function createChatToolRuntime(options: CreateChatToolRuntimeOptions): Promise<ChatToolRuntime> {
  const runtimeEnv = options.io.env ?? process.env;
  const chatSecretEnvNames = options.sandboxPolicyOptions?.secretEnv ?? resolveChatSecretEnvNames(runtimeEnv);
  const chatSecretEnv: Record<string, string> = {};
  for (const name of chatSecretEnvNames) {
    const value = runtimeEnv[name] ?? getMcpSecret(name, runtimeEnv);
    if (value !== undefined && value !== "") {
      chatSecretEnv[name] = value;
      registerHeldSecretValues([value]);
    }
  }
  const browserOriginPolicy = options.browserOriginPolicy ?? browserOriginPolicyFromConfig(options.config);
  const browserCdpEndpoint = browserCdpEndpointFromConfig(options.config, runtimeEnv);
  const terminalBenchReleasePolicy = resolveTerminalBenchReleasePolicy(runtimeEnv);
  const releaseDocker = terminalBenchReleasePolicy.releaseGate
    ? releasePinnedDockerExecutable(runtimeEnv)
    : undefined;
  if (terminalBenchReleasePolicy.releaseGate && options.buildBaseTools !== undefined) {
    throw new Error("Terminal-Bench release mode requires the standard terminal tool registry.");
  }
  const requestedBenchmarkIsolation = benchmarkIsolationConfig(runtimeEnv, options.workspaceRoot);
  if (terminalBenchReleasePolicy.releaseGate && requestedBenchmarkIsolation === undefined) {
    throw new Error("Terminal-Bench release mode requires a preflighted Docker hard-isolation sandbox.");
  }
  if (terminalBenchReleasePolicy.releaseGate && requestedBenchmarkIsolation!.runtimeKind === "model-sandbox" && (
    requestedBenchmarkIsolation!.expectedImageId === undefined ||
    !DOCKER_IMAGE_ID.test(requestedBenchmarkIsolation!.expectedImageId) ||
    requestedBenchmarkIsolation!.image !== requestedBenchmarkIsolation!.expectedImageId ||
    requestedBenchmarkIsolation!.expectedDockerfileSha256 === undefined ||
    !SHA256_HEX.test(requestedBenchmarkIsolation!.expectedDockerfileSha256)
  )) {
    throw new Error("Terminal-Bench release mode requires a harness-bound immutable model-sandbox image ID and committed Dockerfile hash.");
  }
  if (terminalBenchReleasePolicy.releaseGate && requestedBenchmarkIsolation!.runtimeKind === "terminal-bench-task-runtime" && (
    requestedBenchmarkIsolation!.expectedImageId === undefined ||
    !DOCKER_IMAGE_ID.test(requestedBenchmarkIsolation!.expectedImageId) ||
    requestedBenchmarkIsolation!.image !== requestedBenchmarkIsolation!.expectedImageId ||
    requestedBenchmarkIsolation!.expectedDockerfileSha256 !== undefined ||
    requestedBenchmarkIsolation!.repositoryDigest === undefined ||
    !REPOSITORY_DIGEST.test(requestedBenchmarkIsolation!.repositoryDigest) ||
    requestedBenchmarkIsolation!.containerWorkspaceRoot !== "/app" ||
    requestedBenchmarkIsolation!.taskId === undefined ||
    requestedBenchmarkIsolation!.taskBindingSha256 === undefined ||
    !SHA256_HEX.test(requestedBenchmarkIsolation!.taskBindingSha256) ||
    requestedBenchmarkIsolation!.taskRuntimeBindingSha256 === undefined ||
    !SHA256_HEX.test(requestedBenchmarkIsolation!.taskRuntimeBindingSha256) ||
    requestedBenchmarkIsolation!.containerId === undefined ||
    !DOCKER_CONTAINER_ID.test(requestedBenchmarkIsolation!.containerId) ||
    requestedBenchmarkIsolation!.containerLeaseId === undefined ||
    !DOCKER_CONTAINER_NAME.test(requestedBenchmarkIsolation!.containerLeaseId) ||
    requestedBenchmarkIsolation!.containerNonce === undefined ||
    !RELEASE_NONCE.test(requestedBenchmarkIsolation!.containerNonce) ||
    (requestedBenchmarkIsolation!.containerNetwork !== "none" && requestedBenchmarkIsolation!.containerNetwork !== "bridge") ||
    requestedBenchmarkIsolation!.containerBindingSha256 === undefined ||
    !SHA256_HEX.test(requestedBenchmarkIsolation!.containerBindingSha256)
  )) {
    throw new Error("Terminal-Bench release mode requires a harness-bound immutable task runtime and persistent task-container lease.");
  }
  if (
    terminalBenchReleasePolicy.releaseGate &&
    requestedBenchmarkIsolation!.allowedTools.some((toolName) => !releaseToolScopeIsDockerRouted(toolName))
  ) {
    throw new Error(
      "Terminal-Bench release mode permits only Docker-routed shell and terminal_exec tools; host-executed tools are unsupported."
    );
  }
  const benchmarkIdentity = options.benchmarkIdentity;
  let identityBrainDir: string | undefined;
  if (benchmarkIdentity?.brainDir !== undefined) {
    try {
      identityBrainDir = realpathSync(path.resolve(benchmarkIdentity.brainDir));
    } catch {
      identityBrainDir = undefined;
    }
  }
  const isolatedSoloIdentity = benchmarkIdentity?.solo === true && benchmarkIdentity.sharedBrain === false;
  const isolatedSharedBrainIdentity = benchmarkIdentity?.solo === false &&
    benchmarkIdentity.sharedBrain === true &&
    requestedBenchmarkIsolation?.sharedBrainDir !== undefined &&
    identityBrainDir === requestedBenchmarkIsolation.sharedBrainDir;
  if (requestedBenchmarkIsolation !== undefined && (
    (!isolatedSoloIdentity && !isolatedSharedBrainIdentity) ||
    !benchmarkIdentity?.sessionId ||
    !benchmarkIdentity.projectId
  )) {
    throw new Error(
      "Benchmark isolation requires an explicit session/project identity and either --solo or an authorized shared-brain directory."
    );
  }
  const benchmarkIsolation = requestedBenchmarkIsolation === undefined
    ? undefined
    : await verifiedBenchmarkIsolationConfig(
      requestedBenchmarkIsolation,
      options.workspaceRoot,
      options.hardIsolationPreflight ?? defaultHardIsolationPreflightForRuntime(releaseDocker),
      releaseDocker,
    );
  const loadMcpTools = options.loadMcpTools ?? loadChatMcpTools;
  // DEFECT C — interactive chat gets a browser the human can SEE and TAKE OVER; benchmarks are
  // untouched (they take the other branch, which hardcodes headless, and the predicate refuses anyway).
  const browserVisible = interactiveBrowserVisible({
    isTty: options.isTty,
    json: options.json,
    benchmarkIsolated: benchmarkIsolation !== undefined,
    env: runtimeEnv,
    platform: process.platform,
  });
  const discoverPlatformTools = options.discoverPlatformTools ?? (() => benchmarkIsolation === undefined
    ? discoverPlatformAgentTools({
      env: runtimeEnv,
      // The same transport the default web_search and web_fetch use, so a keyed search port stays on it too.
      ...(options.io.fetch === undefined ? {} : { fetchImpl: options.io.fetch }),
      browserHeadless: !browserVisible,
      ...(browserCdpEndpoint !== undefined ? { browserCdpEndpoint } : {}),
      ...browserPolicyOptions(browserOriginPolicy),
      ...(options.config.browser?.profile !== undefined
        ? (() => {
            const profile = createChatBrowserProfile(options.config.browser.profile, runtimeEnv, options.workspaceRoot);
            return profile === undefined ? {} : { browserProfile: profile };
          })()
        : {}),
      acceptDownloadAttachment: createWorkspaceBrowserDownloadAcceptor(options.workspaceRoot),
      browserConfirmConsequential: browserConsequentialConfirmer(() => options.browserConfirm?.())
    })
    : discoverBenchmarkPlatformTools(benchmarkIsolation, runtimeEnv, options.io.fetch));
  const buildBaseTools = options.buildBaseTools
    ?? ((provider: ModelProvider) => chatTools(provider, {
      defaultTimeoutMs: terminalBenchReleasePolicy.terminalToolTimeoutMs, backgroundJobs: benchmarkIsolation === undefined && !terminalBenchReleasePolicy.releaseGate,
      ...(options.getSessionSpend !== undefined ? { getSessionSpend: options.getSessionSpend } : {}),
      ...(options.delegateSociety !== undefined ? { delegateSociety: options.delegateSociety } : {})
    }));

  // Installed `omega plugins` contribute their declared MCP servers here, alongside the operator's own.
  // Same bridge, same supervisor, same approval gate — a plugin gets no privileged path. Benchmark
  // isolation contributes NOTHING (identical to configured servers): an isolated run must not inherit
  // whatever happens to be installed on the machine.
  const pluginServers = benchmarkIsolation === undefined
    ? mergePluginMcpServers(options.config.mcpServers ?? [], { env: runtimeEnv, ...(options.pluginDirectories !== undefined ? { pluginDirectories: options.pluginDirectories } : {}) })
    : undefined;
  // Every client the startup bridge opens, kept so `dispose()` can stop the stdio children.
  const openMcpClients = new Set<McpClient>();
  const mcp: ChatMcpBridgeResult = await loadMcpTools(
    pluginServers?.servers ?? [],
    options.io,
    {
      hintSurface: options.mcpHintSurface ?? "interactive",
      onClient: (client) => { openMcpClients.add(client); },
      ...(options.elicitation !== undefined ? { elicitation: options.elicitation } : {}),
      ...(options.askPluginUnconfined !== undefined ? { askPluginUnconfined: options.askPluginUnconfined } : {}),
      ...(options.config.mcpDeferLoading !== undefined ? { deferLoading: options.config.mcpDeferLoading } : {})
    }
  );
  if (pluginServers !== undefined) mcp.notes.push(...pluginMcpSkipNotes(pluginServers.plugins, options.io.profile));
  // Browser, web search, platform tools, MCP, and late-bound status tools execute outside the
  // command sandbox. Exact release mode omits them instead of inheriting Docker containment claims.
  const platform = terminalBenchReleasePolicy.releaseGate
    ? { tools: [], notes: [] }
    : await discoverPlatformTools();
  // The native Slack connector is available in local chat when the operator supplies the official
  // bot token. Keep the token in the environment closure; it is never part of a tool definition,
  // note, or model-visible value. Benchmark-isolated chat must not inherit host credentials.
  const slackToken = runtimeEnv.SLACK_BOT_TOKEN;
  const slackConfigured = typeof slackToken === "string" && slackToken.trim() !== "";
  const slackTools = benchmarkIsolation === undefined && slackConfigured
    ? createSlackTools({
      getToken: () => slackToken,
      ...(options.io.fetch === undefined ? {} : { fetch: options.io.fetch })
    })
    : [];
  const platformNotes = slackConfigured && benchmarkIsolation === undefined
    ? [...platform.notes, "slack: enabled (SLACK_BOT_TOKEN)"]
    : [...platform.notes];
  if (options.isTty && !options.json && platformNotes.length > 0) {
    options.beforeStatusWrite?.();
    options.io.stdout?.write(`tools: ${platformNotes.join("; ")}\n`);
  }

  // The runtime registers the startup built-ins once, and its registry refuses a second tool of the same name. A live
  // model switch rebuilds them for the new route (their output caps scale with its context window), so each startup
  // built-in runs the latest rebuild's executor: the registered tools follow the switch, inside the same wrappers.
  // The switch takes effect when the caller applies the rebuilt set (`useBaseToolsFrom`), so a rebind that fails, or a
  // failover rolled back to the earlier set, leaves the registered tools on the route the session is really on.
  const latestBaseTools = new Map<string, ToolDefinition>();
  const builtFrom = new WeakMap<ToolDefinition, ToolDefinition>();
  const followRebuilds = (tools: readonly ToolDefinition[]): ToolDefinition[] => tools.map((tool) => {
    latestBaseTools.set(tool.name, tool);
    return { ...tool, execute: (input, context) => (latestBaseTools.get(tool.name) ?? tool).execute(input, context) };
  });
  const recordBuiltFrom = (provided: readonly ToolDefinition[], built: readonly ToolDefinition[]): void => {
    const byName = new Map(built.map((tool) => [tool.name, tool] as const));
    for (const tool of provided) {
      const source = byName.get(tool.name);
      if (source !== undefined) builtFrom.set(tool, source);
    }
  };
  const useBaseToolsFrom = (tools: readonly ToolDefinition[]): void => {
    for (const tool of tools) {
      const source = builtFrom.get(tool);
      if (source !== undefined) latestBaseTools.set(source.name, source);
    }
  };
  const rebuildToolsForProvider = (provider: ModelProvider): readonly ToolDefinition[] => {
    const rebuilt = buildBaseTools(provider);
    const provided = withChatExplorationBudget(filterBenchmarkIsolationTools(rebuilt, runtimeEnv)
      .map((tool) => benchmarkIsolation === undefined ? tool : rootHardIsolatedCommandTool(tool)));
    recordBuiltFrom(provided, rebuilt);
    return provided;
  };
  const startupBaseTools = buildBaseTools(options.provider);
  const baseTools = withChatExplorationBudget(filterBenchmarkIsolationTools(
    [
      ...followRebuilds(startupBaseTools),
      ...mcp.tools,
      ...platform.tools,
      ...slackTools,
      ...(terminalBenchReleasePolicy.releaseGate ? [] : (options.extraTools ?? []))
    ],
    runtimeEnv
  ).map((tool) => benchmarkIsolation === undefined ? tool : rootHardIsolatedCommandTool(tool)));
  recordBuiltFrom(baseTools, startupBaseTools);
  // Phase X: ensure a default `web_search` is ALWAYS available (DuckDuckGo keyless out-of-box; a keyed provider when keyed).
  // Dedup-safe: agent-platform-tools already pushes a web_search when a provider's key is set, so only
  // fill the gap — exactly one web_search, working with no key.
  const benchmarkAllowsDefaultWebSearch = benchmarkIsolation !== undefined &&
    toolNameAllowed("web_search", benchmarkIsolation.allowedTools);
  if (
    (benchmarkIsolation === undefined || benchmarkAllowsDefaultWebSearch) &&
    !baseTools.some((tool) => tool.name === "web_search")
  ) {
    baseTools.push(createDefaultWebSearchTool({
      env: runtimeEnv,
      // Keep the search and fetch halves of the default web toolkit on the same trusted
      // embedding/test transport. Dropping this adapter made an injected offline transport apply
      // to web_fetch while web_search still escaped to the host network.
      ...(options.io.fetch === undefined ? {} : { fetchImpl: options.io.fetch }),
    }));
  }
  // The READING half of foraging. web_search returns links and snippets; a snippet says "check
  // current conditions", never the temperature — so without this the agent finds the page it needs
  // and has no way to open it. Registered on the same terms as search: keyless, only when the
  // benchmark isolation policy names it (an unallowed web_fetch must not leak into baseTools or the
  // tool_search index), and never replacing a web_fetch a surface already supplied.
  const benchmarkAllowsDefaultWebFetch = benchmarkIsolation !== undefined &&
    toolNameAllowed("web_fetch", benchmarkIsolation.allowedTools);
  if (
    (benchmarkIsolation === undefined || benchmarkAllowsDefaultWebFetch) &&
    !baseTools.some((tool) => tool.name === "web_fetch")
  ) {
    // Production deliberately stays on the DNS-pinned native transport. An explicit host adapter
    // is a trusted embedding/test seam and must be forwarded; silently discarding it made the TUI
    // attempt real network traffic even when its caller supplied a controlled fetch implementation.
    const browserOpen = platform.browserProvider?.open === undefined
      ? undefined
      : async (url: string, browserOptions?: { readonly maxChars?: number; readonly signal?: AbortSignal; readonly hintKind?: "javascript-shell" | "consent-wall" | "anti-bot-challenge" }) => {
        const result = await platform.browserProvider!.open!({
          url,
          includeScreenshot: false,
          ...(browserOptions?.maxChars !== undefined ? { maxTextChars: browserOptions.maxChars } : {}),
          ...(browserOptions?.hintKind === "consent-wall" && options.browserDismissConsent === true ? { dismissConsent: true } : {}),
        }, browserOptions?.signal);
        const rawText = typeof result["textPreview"] === "string" ? String(result["textPreview"]) : "";
        const maxChars = browserOptions?.maxChars ?? 8_000;
        const openedUrl = Object.hasOwn(result, "url") && typeof result["url"] === "string" ? String(result["url"]) : url;
        const title = typeof result["title"] === "string" ? String(result["title"]) : openedUrl;
        return {
          url: openedUrl,
          title,
          text: rawText.slice(0, maxChars),
          truncated: rawText.length > maxChars,
          retrievalPath: "browser" as const,
        };
      };
    const resolvedFetch = createDefaultWebFetchPort({
      env: runtimeEnv,
      ...(options.config.fetchProvider === undefined ? {} : { preferred: options.config.fetchProvider }),
      ...(options.io.fetch === undefined ? {} : { fetchImpl: options.io.fetch }),
      ...(browserOpen !== undefined ? { browserOpen } : {}),
      ...(options.config.webFetch?.allowCidrs !== undefined ? { allowCidrs: options.config.webFetch.allowCidrs } : {}),
      userAgent: webFetchUserAgentFromEnv(runtimeEnv),
    });
    // The default native reader needs no note; a chosen provider, or a fallback from one, does.
    if (resolvedFetch.requested === true || resolvedFetch.fallback === true) platformNotes.push(resolvedFetch.note);
    // gate web_fetch workspace artifact writes through chat's write-approval policy so
    // remote response bodies never land in `.omega-artifacts/web-fetch/` without explicit consent.
    const approveArtifactWrite = async (info: { readonly path: string; readonly bytes: number; readonly contentType?: string; readonly url: string }): Promise<boolean> => {
      const confirmFn = options.browserConfirm?.() ?? options.io.confirm;
      if (confirmFn === undefined) return false;
      try {
        return (await confirmFn({
          command: `write fetched response (${info.bytes} bytes) from ${info.url} to ${info.path}`,
          risk: "high",
          factor: "web_fetch_artifact_write"
        })) === true;
      } catch {
        return false;
      }
    };
    baseTools.push(createWebFetchTool(resolvedFetch.port, { approveArtifactWrite }));
    // The isolation policy names the capability (`web_fetch`); its bounded collection shape is the
    // same governed reader, not a separate egress authority.
    if (!baseTools.some((tool) => tool.name === "web_fetch_many")) {
      baseTools.push(createWebFetchManyTool(resolvedFetch.port, { approveArtifactWrite }));
    }
  }
  // Transcript retrieval is deferred on the normal chat surface, but remains registered so a pasted
  // YouTube/audio URL can load it through tool_search routing. Audio uses the same configured speech
  // provider as the serve/realtime path; YouTube captions do not require speech credentials.
  const benchmarkAllowsVideoTranscript = benchmarkIsolation !== undefined &&
    toolNameAllowed("video_transcript", benchmarkIsolation.allowedTools);
  if (
    (benchmarkIsolation === undefined || benchmarkAllowsVideoTranscript) &&
    !baseTools.some((tool) => tool.name === "video_transcript")
  ) {
    let speech: ReturnType<typeof createServeSpeechProvider>;
    try {
      speech = createServeSpeechProvider([], runtimeEnv, {
        ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {})
      });
    } catch {
      // A malformed optional speech configuration should leave YouTube captions usable.
      speech = undefined;
    }
    baseTools.push(createVideoTranscriptTool({
      ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {}),
      ...(speech !== undefined ? { speech: speech.provider } : {})
    }));
  }
  // Each entry carries its input schema: `tool_search` returns full definitions, which is how the
  // model discovers and then calls a tool the default core surface withholds (`tool-surface.ts`).
  const searchableTools: SearchableTool[] = baseTools.map(searchableChatTool);
  const searchableToolNames = new Set(searchableTools.map((tool) => tool.name));
  let receiptTools: ToolDefinition[] = [];
  const addSearchableTools = (lateTools: readonly ToolDefinition[]): void => {
    if (terminalBenchReleasePolicy.releaseGate) {
      // Exact release has no host-side tool_search surface, so late host tools cannot become
      // model-visible or alter the hard-isolation receipt after preflight.
      return;
    }
    let receiptChanged = false;
    for (const tool of filterBenchmarkIsolationTools(lateTools, runtimeEnv)) {
      if (searchableToolNames.has(tool.name)) {
        continue;
      }
      searchableToolNames.add(tool.name);
      searchableTools.push(searchableChatTool(tool));
      if (benchmarkIsolation !== undefined) {
        receiptTools.push(tool);
        receiptChanged = true;
      }
    }
    if (receiptChanged && benchmarkIsolation !== undefined) {
      writeBenchmarkIsolationReceipt(benchmarkIsolation, options.workspaceRoot, receiptTools, benchmarkIdentity!);
    }
  };
  const removeSearchableTools = (names: readonly string[]): void => {
    const removed = new Set(names);
    for (let index = searchableTools.length - 1; index >= 0; index -= 1) {
      if (removed.has(searchableTools[index]!.name)) searchableTools.splice(index, 1);
    }
    for (const name of removed) searchableToolNames.delete(name);
  };
  const tools = terminalBenchReleasePolicy.releaseGate
    ? [...baseTools]
    : filterBenchmarkIsolationTools([
      ...baseTools,
      createToolSearchTool(searchableTools, CHAT_TOOL_SEARCH_OPTIONS)
    ], runtimeEnv);
  for (const tool of tools) {
    searchableToolNames.add(tool.name);
  }
  receiptTools = [...tools];
  const mcpToolNames = new Set(mcp.tools.map((mcpTool) => mcpTool.name));
  // `setup.sandboxRoots` from the loaded config: a project config's roots are in it only when the directory was trusted
  // at load (config.ts leaves them out otherwise). Whenever the directory is not trusted at the moment of the read, a
  // fresh load (which leaves them out) answers instead, so the repo's own roots do not outlive the decision that let
  // them in, however the load and this read interleave with a decision recorded by another process.
  let untrustedSandboxRoots: readonly string[] | undefined;
  const configuredSandboxRoots = (): readonly string[] => {
    if (directoryTrustAllowsRelaxations({ workspaceRoot: options.workspaceRoot, env: runtimeEnv })) return options.config.setup?.sandboxRoots ?? [];
    untrustedSandboxRoots ??= loadChatConfig(options.workspaceRoot, runtimeEnv).setup?.sandboxRoots ?? [];
    return untrustedSandboxRoots;
  };
  const getExtraReadDirs = (): readonly string[] => [
    ...(benchmarkIsolation === undefined ? configuredSandboxRoots() : []),
    ...(benchmarkIsolation === undefined ? (options.getExtraReadDirs?.() ?? []) : [])
  ];
  const getExtraWritableDirs = (): readonly string[] => benchmarkIsolation === undefined
    ? (options.getExtraWritableDirs?.() ?? [])
    : [];
  const createSandbox = (): LocalSandbox => benchmarkIsolation === undefined
    ? createReadRootSandbox({ primaryRoot: options.workspaceRoot, getExtraReadDirs, getExtraWritableDirs, policyOptions: { env: runtimeEnv, secretEnv: chatSecretEnvNames, ...(options.sandboxPolicyOptions ?? {}) }, chatSecretEnv, ...(options.fullAccess === true && directoryTrustAllowsRelaxations({ workspaceRoot: options.workspaceRoot, env: runtimeEnv }) && isIsolatedLinuxContainer() ? { containerFullAccess: true } : {}) })
    : new BenchmarkIsolationSandbox(
        benchmarkIsolation,
        options.workspaceRoot,
        terminalBenchBridgeIntegrityPolicyFromEnv(runtimeEnv)
      );
  // One sandbox for the whole chat session (lead ruling 19:4x): every turn the runtime runs, a `!` command and the
  // verifier use it, so its private temp directory is made by the session's first command, shared by its turns,
  // and deleted by `dispose()` when the session ends. A benchmark sandbox runs its commands in Docker and makes
  // no host temp directory, so it stays one per run.
  let lastShellReadinessFailure: ChatShellReadinessFailure | undefined;
  const classifyShellRefusal = (error: unknown): ChatShellReadinessFailure | undefined => {
    const message = error instanceof Error ? error.message : String(error);
    if (!/sandbox command is refused|socket census|mount namespace.*refused|sandbox confinement/iu.test(message)) {
      return undefined;
    }
    const hint = /socket census/iu.test(message)
      ? "Clean stale files under /tmp, /run, or /var/run (inspect with `omega doctor sandbox`), then retry a shell command."
      : "Inspect host sandbox posture with `omega doctor sandbox` and retry once confinement is available.";
    return { reason: message, recordedAt: new Date().toISOString(), hint };
  };
  const instrumentSandbox = <T extends LocalSandbox>(sandbox: T): T => {
    const baseRun = sandbox.run.bind(sandbox);
    sandbox.run = (async (commandInput) => {
      try {
        const result = await baseRun(commandInput);
        lastShellReadinessFailure = undefined;
        return result;
      } catch (error) {
        const refusal = classifyShellRefusal(error);
        if (refusal !== undefined) {
          lastShellReadinessFailure = refusal;
        }
        throw error;
      }
    }) as T["run"];
    return sandbox;
  };
  const mentionSandbox = instrumentSandbox(createSandbox());
  const sandboxFactory: SandboxFactory = () => benchmarkIsolation === undefined ? mentionSandbox : instrumentSandbox(createSandbox());
  const executedVerifierSandboxFactory: ChatExecutedVerifierSandboxFactory | undefined = benchmarkIsolation === undefined
    ? undefined
    : () => new BenchmarkIsolationSandbox(
        benchmarkIsolation,
        options.workspaceRoot,
        terminalBenchBridgeIntegrityPolicyFromEnv(runtimeEnv)
      );

  if (benchmarkIsolation !== undefined) {
    writeBenchmarkIsolationReceipt(benchmarkIsolation, options.workspaceRoot, receiptTools, benchmarkIdentity!);
  }

  return {
    browserOriginPolicy: benchmarkIsolation === undefined
      ? browserOriginPolicy
      : enforcedBenchmarkBrowserOriginPolicy(benchmarkIsolation),
    tools,
    baseTools,
    mcpToolNames,
    mcpNotes: mcp.notes,
    mcpDiagnostics: mcp.diagnostics,
    pluginMcpServers: pluginServers?.plugins.servers ?? [],
    getShellReadinessFailure: () => lastShellReadinessFailure,
    mcpSmartRouting: mcp.smartRouting ?? computeMcpSmartRoutingPlan({
      mcpTools: mcp.tools,
      servers: pluginServers?.servers ?? [],
      ...(options.config.mcpDeferLoading !== undefined ? { configDeferLoading: options.config.mcpDeferLoading } : {})
    }),
    platformNotes,
    sandboxFactory,
    ...(executedVerifierSandboxFactory !== undefined ? { executedVerifierSandboxFactory } : {}),
    hardIsolationProven: benchmarkIsolation !== undefined,
    terminalToolTimeoutMs: terminalBenchReleasePolicy.terminalToolTimeoutMs,
    mentionSandbox,
    rebuildToolsForProvider,
    useBaseToolsFrom,
    ...(benchmarkIsolation === undefined ? {
      addChatSecret: (name: string, value: string) => {
        const setter = (mentionSandbox as LocalSandbox & { setChatSecret?: (name: string, value: string) => void }).setChatSecret;
        if (setter === undefined) throw new Error("chat secret injection is unavailable in this sandbox");
        setter.call(mentionSandbox, name, value);
      }
    } : {}),
    addSearchableTools,
    removeSearchableTools,
    browserVisible,
    // DEFECT C — the provider HANDLE, kept instead of discarded. Without it `close()`, `lockAgentInput()`
    // and the tab/screencast API were unreachable from the CLI: no browser to take over, and no handle
    // with which to take it over.
    ...(platform.browserProvider !== undefined ? { browserProvider: platform.browserProvider } : {}),
    ...(platform.browserProfile !== undefined ? { browserProfile: platform.browserProfile } : {}),
    ...(platform.uploadAttachments !== undefined ? { uploadAttachments: platform.uploadAttachments } : {}),
    ...(platform.downloadAttachments !== undefined ? { downloadAttachments: platform.downloadAttachments } : {}),
    async dispose(disposeOptions) {
      // First: the TUI stops waiting for teardown after a few seconds, and a hung close must not keep the files.
      platform.uploadAttachments?.clear();
      // Persist cookies/local storage before closing the owned browser. CDP attachments are never
      // snapshotted: Chrome remains the source of truth and its existing profile is shared by design.
      if (platform.browserProfile !== undefined) await platform.browserProfile.save().catch(() => false);
      platform.downloadAttachments?.clear();
      await closeMcpClients(openMcpClients);
      await platform.browserProvider?.close().catch(() => undefined);
      // Give the background inventory a short chance to persist, but never let a large workspace
      // scan hold up teardown. The scan is cancelled on timeout and will be retried next session.
      await flushWorkspaceInventories(mentionSandbox, { timeoutMs: 2_000 });
      // The session's temp directory goes with the session. The sandbox stays usable: a later command gets a new one.
      if (benchmarkIsolation === undefined && disposeOptions?.keepSessionSandbox !== true) await mentionSandbox.dispose();
    }
  };
}

// Declared last (interfaces merge, imports are hoisted) so the line numbers the docs cite above are unchanged.
import type { ChatUploadAttachmentStore } from "./browser-upload-attachments.js";
import { computeMcpSmartRoutingPlan, type McpSmartRoutingPlan } from "./mcp-tool-selection.js";
import type { ChatShellReadinessFailure } from "./status-formatters.js";
import type { ChatMcpServerConfig } from "./config.js";

export interface ChatToolRuntime {
  /**
   * This session's browser upload store, when the browser is attached with uploads on: the chat surface adds the
   * files the user attaches, and `browser_upload_file` resolves their ids from it. Cleared by `dispose`.
   */
  readonly uploadAttachments?: ChatUploadAttachmentStore;
  /** Bounded browser downloads held by a custom platform discovery sink. Cleared by `dispose`. */
  readonly downloadAttachments?: ChatUploadAttachmentStore;
  /** Omega MCP v3.1 progressive deferLoading / tool_search routing plan for bridged MCP tools. */
  readonly mcpSmartRouting?: McpSmartRoutingPlan;
  /** MCP servers contributed by installed `omega plugins` packages (each tagged with `pluginId`). */
  readonly pluginMcpServers?: readonly ChatMcpServerConfig[];
  /** Most recent fail-closed sandbox shell readiness refusal in this session; cleared after a successful shell command. */
  readonly getShellReadinessFailure?: () => ChatShellReadinessFailure | undefined;
}

// Imported last (imports are hoisted) so the lines above keep their numbers.
import { browserConsequentialConfirmer } from "./browser-approval-posture.js";
import { browserCdpEndpointFromConfig, browserOriginPolicyFromConfig, browserPolicyOptions, type ChatBrowserOriginPolicy } from "./browser-origin-policy.js";
import { isIsolatedLinuxContainer } from "./sandbox-policy.js";

export interface CreateChatToolRuntimeOptions {
  /** True only when the operator explicitly requested full-access (`--dangerously-allow-all-tools`). */
  readonly fullAccess?: boolean;
  /** Optional sandbox policy overrides (network policy, egress allowlist, shell confinement). */
  readonly sandboxPolicyOptions?: import("./sandbox-policy.js").ChatSandboxPolicyOptions;
}
