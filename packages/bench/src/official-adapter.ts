import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  TerminalBenchOfficialLauncher,
  TerminalBenchOfficialRunIntegrity,
  TerminalBenchOfficialRunKind,
  TerminalBenchOfficialRunManifest,
  TerminalBenchOfficialRunner,
  TerminalBenchOfficialRunOptions,
  TerminalBenchOfficialVerifierIsolation,
  TerminalBenchOfficialVerifierIsolationOptions
} from "./types.js";
import { terminalBenchAttemptStrategyIdsEnv } from "./attempt-strategies.js";

const legacyLeaderboardDatasetName = "terminal-bench-core";
const legacyLeaderboardDatasetVersion = "0.1.1";
const currentLeaderboardDatasetName = "terminal-bench";
const currentLeaderboardDatasetVersion = "2.0";
export const OMEGA_TERMINAL_BENCH_AGENT_IMPORT_PATH = "omega_tb_agent:OmegaTerminalBenchAgent";
export const OMEGA_HARBOR_VERIFIER_ISOLATION_PROTOCOL =
  "omega-harbor-namespace-isolated-verifier/v1" as const;
export const OMEGA_HARBOR_VERIFIER_AUTHORITY_PROTOCOL =
  "omega-harbor-private-verifier-authority/v1" as const;
export const OMEGA_HARBOR_VERIFIER_REQUIRED_VERSION = "0.15.0" as const;
export const OMEGA_HARBOR_VERIFIER_IMPORT_PATH =
  "omega_harbor_isolated_verifier:OmegaHarborNamespaceIsolatedVerifier" as const;
export const OMEGA_HARBOR_VERIFIER_PREFLIGHT_PLUGIN_IMPORT_PATH =
  "omega_harbor_isolated_verifier:OmegaHarborIsolationPreflightPlugin" as const;
export const OMEGA_HARBOR_VERIFIER_DEFAULT_HELPER_IMAGE =
  "python@sha256:9d7f287598e1a5a978c015ee176d8216435aaf335ed69ac3c38dd1bbb10e8d64";
export const OMEGA_HARBOR_VERIFIER_DEFAULT_HELPER_IMAGE_DIGEST =
  "sha256:9d7f287598e1a5a978c015ee176d8216435aaf335ed69ac3c38dd1bbb10e8d64";
export const OMEGA_HARBOR_VERIFIER_DEFAULT_HELPER_IMAGE_ID =
  "sha256:9d7f287598e1a5a978c015ee176d8216435aaf335ed69ac3c38dd1bbb10e8d64";
const OMEGA_TERMINAL_BENCH_OFFICIAL_MANIFEST_IDENTITY_PROTOCOL =
  "omega-terminal-bench-official-manifest-identity/v1" as const;
const OMEGA_HARBOR_VERIFIER_MODULE_FILE_NAME =
  "omega_harbor_isolated_verifier.py";

interface NormalizedDataset {
  readonly dataset?: string;
  readonly datasetName?: string;
  readonly datasetVersion?: string;
}

export interface TerminalBenchOmegaOfficialRunOptions extends Omit<TerminalBenchOfficialRunOptions, "agent" | "agentImportPath"> {
  /**
   * Host path added to PYTHONPATH for loading `omega_tb_agent.py`.
   * Usually `<omegaRepo>/examples/terminal-bench`.
   */
  readonly omegaAgentPythonPath?: string;
  /**
   * Optional subset/order of Omega attempt strategy ids used by pass@k runs.
   * Defaults to the five built-in profiles.
   */
  readonly attemptStrategyIds?: readonly string[];
  /** Optional redacted strategy feedback hint passed to the Omega bridge prompt. */
  readonly omegaAttemptFeedbackHint?: string;
  /**
   * Optional OpenAI-compatible gateway base URL passed to the Omega bridge as
   * non-secret agent kwargs. Operators can still override with explicit
   * agentKwargs, while legacy OMEGA_TB_* agentEnv entries are mirrored.
   */
  readonly omegaBaseUrl?: string;
  /**
   * Optional credential env var name used by the Omega bridge. This records only
   * the env var reference, never the resolved secret value.
   */
  readonly omegaApiKeyEnv?: string;
  /** Optional override for the native code-worker run artifact path. */
  readonly omegaCodeWorkerOut?: string;
  /** Optional override for the native code-worker trace artifact path. */
  readonly omegaCodeWorkerTraceOut?: string;
  /** Optional native code-worker attempt timeout in milliseconds used by the bridge. */
  readonly omegaCodeWorkerAttemptTimeoutMs?: string;
  /** Optional transient native code-worker process retry count used by the bridge. */
  readonly omegaCodeWorkerProcessRetryCount?: string;
  /** Optional override for the delegated-work ledger path used by the bridge. */
  readonly omegaDelegatedWorkStore?: string;
  /** Optional override for the mailbox ledger path used by the bridge. */
  readonly omegaMailboxStore?: string;
}

export function createTerminalBenchOmegaOfficialRunManifest(
  options: TerminalBenchOmegaOfficialRunOptions
): TerminalBenchOfficialRunManifest {
  const runnerEnv = [
    ...(options.runnerEnv ?? []),
    ...(options.omegaAgentPythonPath !== undefined ? [`PYTHONPATH=${options.omegaAgentPythonPath}`] : [])
  ];
  const agentKwargs = requireStandardAlphaParityKwarg(
    appendOmegaBridgeKwargsIfMissing(options.agentKwargs ?? [], options)
  );
  return createTerminalBenchOfficialRunManifest({
    runner: "harbor",
    dataset: "terminal-bench@2.0",
    nAttempts: 5,
    ...options,
    agentImportPath: OMEGA_TERMINAL_BENCH_AGENT_IMPORT_PATH,
    agentKwargs,
    runnerEnv
  });
}

function requireStandardAlphaParityKwarg(entries: readonly string[]): string[] {
  const parityEntries = entries.filter((entry) => agentKwargKey(entry) === "omega_agent_parity");
  if (parityEntries.length === 0) {
    return [...entries, "omega_agent_parity=1"];
  }
  if (parityEntries.length !== 1 || agentKwargValue(parityEntries[0]!) !== "1") {
    throw new Error("The standard Omega Terminal-Bench launch requires exactly one omega_agent_parity=1 agent kwarg.");
  }
  return [...entries];
}

function agentKwargKey(entry: string): string {
  return entry.slice(0, entry.indexOf("=")).trim();
}

function agentKwargValue(entry: string): string | undefined {
  const separator = entry.indexOf("=");
  return separator < 1 ? undefined : entry.slice(separator + 1).trim();
}

function appendOmegaBridgeKwargsIfMissing(
  entries: readonly string[],
  options: TerminalBenchOmegaOfficialRunOptions
): string[] {
  let next = [...entries];
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_attempt_strategies", "OMEGA_TB_ATTEMPT_STRATEGIES");
  next = appendAgentKwargIfMissing(
    next,
    "omega_attempt_strategies",
    terminalBenchAttemptStrategyIdsEnv(options.attemptStrategyIds)
  );
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_attempt_feedback_hint", "OMEGA_TB_ATTEMPT_FEEDBACK_HINT");
  next = appendOptionalAgentKwarg(next, "omega_attempt_feedback_hint", options.omegaAttemptFeedbackHint);
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_base_url", "OMEGA_TB_BASE_URL");
  next = appendOptionalAgentKwarg(next, "omega_base_url", options.omegaBaseUrl);
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_api_key_env", "OMEGA_TB_API_KEY_ENV");
  next = appendOptionalAgentKwarg(next, "omega_api_key_env", options.omegaApiKeyEnv);
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_code_worker_out", "OMEGA_TB_CODE_WORKER_OUT");
  next = appendOptionalAgentKwarg(next, "omega_code_worker_out", options.omegaCodeWorkerOut);
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_code_worker_trace_out", "OMEGA_TB_CODE_WORKER_TRACE_OUT");
  next = appendOptionalAgentKwarg(next, "omega_code_worker_trace_out", options.omegaCodeWorkerTraceOut);
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_code_worker_attempt_timeout_ms", "OMEGA_TB_CODE_WORKER_ATTEMPT_TIMEOUT_MS");
  next = appendOptionalAgentKwarg(next, "omega_code_worker_attempt_timeout_ms", options.omegaCodeWorkerAttemptTimeoutMs);
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_code_worker_process_retry_count", "OMEGA_TB_CODE_WORKER_PROCESS_RETRY_COUNT");
  next = appendOptionalAgentKwarg(next, "omega_code_worker_process_retry_count", options.omegaCodeWorkerProcessRetryCount);
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_timeout_recovery_max_turns", "OMEGA_TB_TIMEOUT_RECOVERY_MAX_TURNS");
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_timeout_recovery_attempt_timeout_ms", "OMEGA_TB_TIMEOUT_RECOVERY_ATTEMPT_TIMEOUT_MS");
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_verification_retry_attempt_timeout_ms", "OMEGA_TB_VERIFICATION_RETRY_ATTEMPT_TIMEOUT_MS");
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_delegated_work_store", "OMEGA_TB_DELEGATED_WORK_STORE");
  next = appendOptionalAgentKwarg(next, "omega_delegated_work_store", options.omegaDelegatedWorkStore);
  next = appendAgentKwargFromEnvIfMissing(next, options.agentEnv ?? [], "omega_mailbox_store", "OMEGA_TB_MAILBOX_STORE");
  next = appendOptionalAgentKwarg(next, "omega_mailbox_store", options.omegaMailboxStore);
  return next;
}

export function createTerminalBenchOfficialRunManifest(
  options: TerminalBenchOfficialRunOptions
): TerminalBenchOfficialRunManifest {
  const runner = normalizeRunner(options.runner);
  const launcher = normalizeLauncher(options.launcher);
  if (runner !== "harbor" && launcher !== "direct") {
    throw new Error("Only current official runs support runner launchers.");
  }
  const harborPackage = launcher === "uvx" ? optionalText(options.harborPackage, "harborPackage") ?? "harbor" : undefined;
  const executable =
    runner === "harbor"
      ? requiredText(options.harborExecutable ?? (launcher === "uvx" ? "uvx" : "harbor"), "harborExecutable")
      : requiredText(options.tbExecutable ?? "tb", "tbExecutable");
  const agent = optionalText(options.agent, "agent");
  const agentImportPath = optionalText(options.agentImportPath, "agentImportPath");
  const model = optionalText(options.model, "model");
  if (agent !== undefined && agentImportPath !== undefined) {
    throw new Error("Terminal-Bench official runs cannot specify both agent and agentImportPath.");
  }
  if (agent === undefined && agentImportPath === undefined) {
    throw new Error("Terminal-Bench official runs require either agent or agentImportPath.");
  }
  if (model === undefined && agent !== "oracle") {
    throw new Error("Terminal-Bench official runs require model unless agent is oracle.");
  }

  const dataset = normalizeDataset(options, runner);
  const datasetPath = optionalText(options.datasetPath, "datasetPath");
  const datasetConfig = optionalText(options.datasetConfig, "datasetConfig");
  const registryUrl = optionalText(options.registryUrl, "registryUrl");
  const localRegistryPath = optionalText(options.localRegistryPath, "localRegistryPath");
  const outputPath = optionalText(options.outputPath, "outputPath");
  const runId = optionalText(options.runId, "runId");
  const requestedJobName = optionalText(options.jobName, "jobName");
  const jobName = runner === "harbor" ? requestedJobName ?? runId : requestedJobName;
  const taskIds = uniqueTextList(options.taskIds ?? [], "taskIds");
  const excludeTaskIds = uniqueTextList(options.excludeTaskIds ?? [], "excludeTaskIds");
  const nTasks = positiveInteger(options.nTasks, "nTasks");
  const nConcurrent = positiveInteger(options.nConcurrent, "nConcurrent");
  const nAttempts = positiveInteger(options.nAttempts, "nAttempts");
  const globalTimeoutMultiplier = positiveNumber(options.globalTimeoutMultiplier, "globalTimeoutMultiplier");
  const globalAgentTimeoutSec = positiveNumber(options.globalAgentTimeoutSec, "globalAgentTimeoutSec");
  const globalTestTimeoutSec = positiveNumber(options.globalTestTimeoutSec, "globalTestTimeoutSec");
  const agentKwargs = uniqueTextList(options.agentKwargs ?? [], "agentKwargs");
  const agentEnv = uniqueTextList(options.agentEnv ?? [], "agentEnv");
  const verifierEnv = uniqueTextList(options.verifierEnv ?? [], "verifierEnv");
  const verifierIsolation = runner === "harbor" && (
    options.verifierIsolation !== undefined ||
    agentKwargs.some((entry) =>
      agentKwargKey(entry) === "omega_agent_parity" &&
      agentKwargValue(entry) === "1"
    )
  )
    ? createTerminalBenchOfficialVerifierIsolation(options.verifierIsolation)
    : undefined;
  const runnerEnv = verifierIsolation === undefined
    ? uniqueTextList(options.runnerEnv ?? [], "runnerEnv")
    : runnerEnvWithPythonModule(
        uniqueTextList(options.runnerEnv ?? [], "runnerEnv"),
        path.dirname(verifierIsolation.modulePath)
      );
  const mcpConfigs = uniqueTextList(options.mcpConfigs ?? [], "mcpConfigs");
  const skills = uniqueTextList(options.skills ?? [], "skills");
  const shareOrgs = uniqueTextList(options.shareOrgs ?? [], "shareOrgs");
  const shareUsers = uniqueTextList(options.shareUsers ?? [], "shareUsers");
  const extraArgs = textList(options.extraArgs ?? [], "extraArgs");
  if (verifierIsolation !== undefined) {
    assertNoVerifierIsolationOverrides(extraArgs);
  }

  const args: string[] = [];
  if (runner === "harbor" && launcher === "uvx") {
    args.push(harborPackage!);
  }
  args.push("run");
  if (runner === "harbor") {
    args.push("--yes");
    if (datasetConfig !== undefined) {
      throw new Error("Current official runs do not support datasetConfig; use datasetPath or registry settings.");
    }
    if (options.livestream === true) {
      throw new Error("Current official runs do not support livestream; pass the runner-native flag through extraArgs if required.");
    }
    if (globalAgentTimeoutSec !== undefined || globalTestTimeoutSec !== undefined) {
      throw new Error("Current official runs only support timeout multipliers through this adapter.");
    }
    // Harbor accepts one dataset source. Keep name/version metadata for a
    // source-locked local corpus, but launch that corpus through --path only.
    appendOption(args, "-d", datasetPath === undefined ? dataset.dataset : undefined);
    appendOption(args, "-p", datasetPath);
    appendOption(args, "--registry-url", registryUrl);
    appendOption(args, "--registry-path", localRegistryPath);
    appendOption(args, "--jobs-dir", outputPath);
    appendOption(args, "--job-name", jobName);
    if (options.uploadResults === true || options.uploadPublic === true || shareOrgs.length > 0 || shareUsers.length > 0) {
      args.push("--upload");
    }
    if (options.uploadPublic === true) {
      args.push("--public");
    }
    appendRepeatedOption(args, "--share-org", shareOrgs);
    appendRepeatedOption(args, "--share-user", shareUsers);
    appendRepeatedOption(args, "--include-task-name", taskIds);
    appendOption(args, "--n-tasks", nTasks?.toString());
    appendRepeatedOption(args, "--exclude-task-name", excludeTaskIds);
    if (options.noRebuild === true) {
      args.push("--no-force-build");
    }
    appendOption(args, "--model", model);
    appendOption(args, "--agent", agent);
    // Harbor's current CLI has a separate custom-agent import-path option.
    // Keeping it distinct from a named/ACP agent preserves the exact official
    // invocation and lets the manifest evidence identify the loaded class.
    appendOption(args, "--agent-import-path", agentImportPath);
    appendOption(args, "--n-concurrent", nConcurrent?.toString());
    appendOption(args, "-k", nAttempts?.toString());
    appendRepeatedOption(args, "--agent-kwarg", agentKwargs);
    appendRepeatedOption(args, "--agent-env", agentEnv);
    appendRepeatedOption(args, "--verifier-env", verifierEnv);
    if (verifierIsolation !== undefined) {
      appendOption(args, "--plugin", verifierIsolation.preflightPluginImportPath);
      appendRepeatedOption(
        args,
        "--plugin-kwarg",
        verifierIsolationKwargs(verifierIsolation)
      );
      appendOption(args, "--verifier-import-path", verifierIsolation.verifierImportPath);
      appendRepeatedOption(
        args,
        "--verifier-kwarg",
        verifierIsolationKwargs(verifierIsolation)
      );
    }
    appendRepeatedOption(args, "--mcp-config", mcpConfigs);
    appendRepeatedOption(args, "--skill", skills);
    appendOption(args, "--timeout-multiplier", globalTimeoutMultiplier?.toString());
  } else {
    appendOption(args, "--dataset", dataset.dataset);
    appendOption(args, "--dataset-path", datasetPath);
    appendOption(args, "--dataset-config", datasetConfig);
    appendOption(args, "--registry-url", registryUrl);
    appendOption(args, "--local-registry-path", localRegistryPath);
    appendOption(args, "--output-path", outputPath);
    appendOption(args, "--run-id", runId);
    if (options.uploadResults === true) {
      args.push("--upload-results");
    }
    appendRepeatedOption(args, "--task-id", taskIds);
    appendOption(args, "--n-tasks", nTasks?.toString());
    appendRepeatedOption(args, "--exclude-task-id", excludeTaskIds);
    if (options.noRebuild === true) {
      args.push("--no-rebuild");
    }
    appendOption(args, "--model", model);
    appendOption(args, "--agent", agent);
    appendOption(args, "--agent-import-path", agentImportPath);
    if (options.livestream === true) {
      args.push("--livestream");
    }
    appendOption(args, "--n-concurrent", nConcurrent?.toString());
    appendOption(args, "--n-attempts", nAttempts?.toString());
    appendRepeatedOption(args, "--agent-kwarg", agentKwargs);
    appendOption(args, "--global-timeout-multiplier", globalTimeoutMultiplier?.toString());
    appendOption(args, "--global-agent-timeout-sec", globalAgentTimeoutSec?.toString());
    appendOption(args, "--global-test-timeout-sec", globalTestTimeoutSec?.toString());
  }
  args.push(...extraArgs);

  const command = [executable, ...args] as const;
  const taskFiltering = taskIds.length > 0 || excludeTaskIds.length > 0 || nTasks !== undefined;
  const datasetPinned = dataset.datasetName !== undefined && dataset.datasetVersion !== undefined && dataset.datasetVersion !== "head";
  const runKind = officialRunKind({
    runner,
    dataset,
    taskFiltering,
    ...(datasetPath !== undefined ? { datasetPath } : {})
  });
  const timeoutOverrides =
    globalTimeoutMultiplier !== undefined ||
    globalAgentTimeoutSec !== undefined ||
    globalTestTimeoutSec !== undefined;
  const leaderboardCompatible =
    runKind === "leaderboard" &&
    model !== undefined &&
    extraArgs.length === 0 &&
    timeoutOverrides === false &&
    datasetConfig === undefined &&
    registryUrl === undefined &&
    localRegistryPath === undefined &&
    (runner !== "harbor" || nAttempts === 5);
  const integrity: TerminalBenchOfficialRunIntegrity = {
    usesOfficialHarness: true,
    officialCommand: runner === "harbor" ? "harbor run" : "tb run",
    sourceReference:
      runner === "harbor"
        ? datasetPath !== undefined
          ? `Terminal-Bench ${dataset.datasetVersion ?? "current"} source-locked local dataset and current Harbor runner documentation`
          : `Terminal-Bench ${dataset.datasetVersion ?? "current"} public leaderboard command and current Harbor runner documentation`
        : "harbor-framework/terminal-bench legacy runner",
    requiresDocker: true,
    requiresUv: true,
    leaderboardCompatible,
    runKind,
    taskFiltering,
    datasetPinned,
    modelDeclared: model !== undefined,
    antiLeakNotes: [
      "Plan uses the official Terminal-Bench harness command instead of reading task solutions.",
      "Subset and local runs are marked non-leaderboard when task filters, local paths, custom registries, or extra args are present.",
      "Current leaderboard-compatible plans require pass@5 attempts and no timeout or registry overrides.",
      "Exact task instructions should stay in benchmark-private repair/regression artifacts unless reviewed for task-scoped replay."
    ]
  };

  return {
    id: terminalBenchOfficialRunManifestId({
      command,
      runnerEnv,
      ...(verifierIsolation !== undefined ? { verifierIsolation } : {})
    }),
    runner,
    launcher,
    executable,
    ...(harborPackage !== undefined ? { harborPackage } : {}),
    command,
    args,
    displayCommand: command.map(shellQuote).join(" "),
    ...dataset,
    ...(datasetPath !== undefined ? { datasetPath } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(agentImportPath !== undefined ? { agentImportPath } : {}),
    ...(model !== undefined ? { model } : {}),
    taskIds,
    excludeTaskIds,
    ...(nTasks !== undefined ? { nTasks } : {}),
    ...(nConcurrent !== undefined ? { nConcurrent } : {}),
    ...(nAttempts !== undefined ? { nAttempts } : {}),
    ...(outputPath !== undefined ? { outputPath } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(jobName !== undefined ? { jobName } : {}),
    uploadResults: options.uploadResults === true || options.uploadPublic === true || shareOrgs.length > 0 || shareUsers.length > 0,
    ...(options.uploadPublic === true ? { uploadPublic: true } : {}),
    ...(agentKwargs.length > 0 ? { agentKwargs } : {}),
    ...(agentEnv.length > 0 ? { agentEnv } : {}),
    ...(verifierEnv.length > 0 ? { verifierEnv } : {}),
    ...(verifierIsolation !== undefined ? { verifierIsolation } : {}),
    ...(runnerEnv.length > 0 ? { runnerEnv } : {}),
    ...(mcpConfigs.length > 0 ? { mcpConfigs } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(shareOrgs.length > 0 ? { shareOrgs } : {}),
    ...(shareUsers.length > 0 ? { shareUsers } : {}),
    integrity
  };
}

export function createTerminalBenchOfficialVerifierIsolation(
  options: TerminalBenchOfficialVerifierIsolationOptions = {}
): TerminalBenchOfficialVerifierIsolation {
  const modulePath = canonicalVerifierModulePath(options.modulePath);
  const moduleSha256 = createHash("sha256")
    .update(readFileSync(modulePath))
    .digest("hex");
  const helperImage = requiredText(
    options.helperImage ?? OMEGA_HARBOR_VERIFIER_DEFAULT_HELPER_IMAGE,
    "verifierIsolation.helperImage"
  );
  const helperImageDigest = requiredPrefixedSha256(
    options.helperImageDigest ?? OMEGA_HARBOR_VERIFIER_DEFAULT_HELPER_IMAGE_DIGEST,
    "verifierIsolation.helperImageDigest"
  );
  const helperImageId = requiredPrefixedSha256(
    options.helperImageId ?? OMEGA_HARBOR_VERIFIER_DEFAULT_HELPER_IMAGE_ID,
    "verifierIsolation.helperImageId"
  );
  if (!helperImage.includes("@sha256:") || helperImage.slice(helperImage.lastIndexOf("@") + 1) !== helperImageDigest) {
    throw new Error(
      "verifierIsolation.helperImage must be an immutable @sha256 reference matching helperImageDigest."
    );
  }
  const isolationPolicyId = createHash("sha256")
    .update(JSON.stringify({
      authorityProtocol: OMEGA_HARBOR_VERIFIER_AUTHORITY_PROTOCOL,
      helperImage,
      helperImageDigest,
      helperImageId,
      isolationProtocol: OMEGA_HARBOR_VERIFIER_ISOLATION_PROTOCOL,
      moduleSha256,
      requiredHarborVersion: OMEGA_HARBOR_VERIFIER_REQUIRED_VERSION
    }))
    .digest("hex");
  return {
    protocol: OMEGA_HARBOR_VERIFIER_ISOLATION_PROTOCOL,
    authorityProtocol: OMEGA_HARBOR_VERIFIER_AUTHORITY_PROTOCOL,
    topology: "live-root-private-mount-namespace",
    requiredHarborVersion: OMEGA_HARBOR_VERIFIER_REQUIRED_VERSION,
    verifierImportPath: OMEGA_HARBOR_VERIFIER_IMPORT_PATH,
    preflightPluginImportPath: OMEGA_HARBOR_VERIFIER_PREFLIGHT_PLUGIN_IMPORT_PATH,
    modulePath,
    moduleSha256,
    helperImage,
    helperImageDigest,
    helperImageId,
    isolationPolicyId,
    authorityStorage: "host-private-job-sibling",
    sourceDatasetMutation: false,
    targetContainerRestart: false,
    nativeSeparateMode: false
  };
}

export function terminalBenchOfficialVerifierIsolationKwargs(
  isolation: TerminalBenchOfficialVerifierIsolation
): readonly string[] {
  return verifierIsolationKwargs(isolation);
}

function verifierIsolationKwargs(
  isolation: TerminalBenchOfficialVerifierIsolation
): string[] {
  return [
    `isolation_protocol=${isolation.protocol}`,
    `authority_protocol=${isolation.authorityProtocol}`,
    `required_harbor_version=${isolation.requiredHarborVersion}`,
    `helper_image=${isolation.helperImage}`,
    `helper_image_digest=${isolation.helperImageDigest}`,
    `helper_image_id=${isolation.helperImageId}`,
    `module_sha256=${isolation.moduleSha256}`,
    `isolation_policy_id=${isolation.isolationPolicyId}`
  ];
}

function canonicalVerifierModulePath(requested: string | undefined): string {
  const candidate = requested === undefined
    ? findOmegaHarborVerifierModulePath()
    : path.resolve(requested);
  if (candidate === undefined) {
    throw new Error(
      `Omega Harbor verifier module not found: ${OMEGA_HARBOR_VERIFIER_MODULE_FILE_NAME}. Running Omega's Harbor adapter (--omega-agent) requires a source checkout build: clone the Omega repository and run \`pnpm install --frozen-lockfile && pnpm build\` (or pass --omega-harbor-verifier-module <path> and --omega-agent-dir <dir>). For the standalone Harbor adapter (omega_agent:OmegaAgent), see integrations/harbor/README.md.`
    );
  }
  try {
    const canonical = realpathSync(candidate);
    if (!statSync(canonical).isFile()) {
      throw new Error("not a file");
    }
    return canonical;
  } catch {
    throw new Error(
      `Omega Harbor verifier module must be an existing regular file: ${candidate}`
    );
  }
}

function findOmegaHarborVerifierModulePath(): string | undefined {
  const starts = Array.from(new Set([
    process.cwd(),
    path.dirname(fileURLToPath(import.meta.url))
  ]));
  for (const start of starts) {
    let cursor = path.resolve(start);
    for (;;) {
      for (const rel of [
        ["harbor-verifier", OMEGA_HARBOR_VERIFIER_MODULE_FILE_NAME],
        ["examples", "terminal-bench", OMEGA_HARBOR_VERIFIER_MODULE_FILE_NAME]
      ]) {
        const candidate = path.join(cursor, ...rel);
        try {
          if (statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {
          // Continue walking toward the repository root.
        }
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        break;
      }
      cursor = parent;
    }
  }
  return undefined;
}

function runnerEnvWithPythonModule(
  entries: readonly string[],
  moduleDir: string
): string[] {
  const pythonPathEntries = entries.filter((entry) => envAssignmentKey(entry) === "PYTHONPATH");
  if (pythonPathEntries.length > 1) {
    throw new Error("runnerEnv may contain at most one PYTHONPATH assignment.");
  }
  if (pythonPathEntries.length === 0) {
    return [...entries, `PYTHONPATH=${moduleDir}`];
  }
  return entries.map((entry) => {
    if (envAssignmentKey(entry) !== "PYTHONPATH") {
      return entry;
    }
    const current = entry.slice(entry.indexOf("=") + 1);
    const segments = current.split(path.delimiter);
    return segments.includes(moduleDir)
      ? entry
      : `PYTHONPATH=${[current, moduleDir].filter(Boolean).join(path.delimiter)}`;
  });
}

function envAssignmentKey(entry: string): string {
  const separator = entry.indexOf("=");
  return separator < 1 ? "" : entry.slice(0, separator).trim();
}

function assertNoVerifierIsolationOverrides(extraArgs: readonly string[]): void {
  const reserved = [
    "--plugin",
    "--plugin-kwarg",
    "--verifier-import-path",
    "--verifier-kwarg",
    "--disable-verification",
    "--enable-verification"
  ];
  const conflict = extraArgs.find((value) =>
    reserved.some((flag) => value === flag || value.startsWith(`${flag}=`))
  );
  if (conflict !== undefined) {
    throw new Error(
      `Official isolated verification rejects runner override ${conflict}.`
    );
  }
}

function requiredPrefixedSha256(value: string, label: string): string {
  const normalized = requiredText(value, label).toLowerCase();
  if (!/^sha256:[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`${label} must be a lowercase sha256: digest.`);
  }
  return normalized;
}

function normalizeRunner(runner: TerminalBenchOfficialRunner | undefined): TerminalBenchOfficialRunner {
  if (runner === undefined) {
    return "tb";
  }
  if (runner !== "tb" && runner !== "harbor") {
    throw new Error(`Unsupported official runner: ${runner}`);
  }
  return runner;
}

function normalizeLauncher(launcher: TerminalBenchOfficialLauncher | undefined): TerminalBenchOfficialLauncher {
  if (launcher === undefined) {
    return "direct";
  }
  if (launcher !== "direct" && launcher !== "uvx") {
    throw new Error(`Unsupported official runner launcher: ${launcher}`);
  }
  return launcher;
}

function normalizeDataset(options: TerminalBenchOfficialRunOptions, runner: TerminalBenchOfficialRunner): NormalizedDataset {
  const dataset = optionalText(options.dataset, "dataset");
  const datasetName = optionalText(options.datasetName, "datasetName");
  const datasetVersion = optionalText(options.datasetVersion, "datasetVersion");
  if (dataset !== undefined && (datasetName !== undefined || datasetVersion !== undefined)) {
    throw new Error("Use either dataset or datasetName/datasetVersion, not both.");
  }
  if (dataset === undefined && datasetVersion !== undefined && datasetName === undefined) {
    throw new Error("datasetVersion requires datasetName.");
  }
  if (dataset !== undefined) {
    const parsed = parseDataset(dataset);
    return {
      dataset,
      datasetName: parsed.name,
      ...(parsed.version !== undefined ? { datasetVersion: parsed.version } : {})
    };
  }
  if (datasetName !== undefined) {
    const separator = runner === "harbor" ? "@" : "==";
    const normalized = datasetVersion !== undefined ? `${datasetName}${separator}${datasetVersion}` : datasetName;
    return {
      dataset: normalized,
      datasetName,
      ...(datasetVersion !== undefined ? { datasetVersion } : {})
    };
  }
  return {};
}

function parseDataset(dataset: string): { readonly name: string; readonly version?: string } {
  const equalityParts = dataset.split("==");
  if (equalityParts.length > 2) {
    throw new Error(`Invalid Terminal-Bench dataset format: ${dataset}`);
  }
  if (equalityParts.length === 2) {
    const [name, version] = equalityParts;
    if (name === undefined || !name.trim()) {
      throw new Error(`Invalid Terminal-Bench dataset format: ${dataset}`);
    }
    const cleanName = name.trim();
    const cleanVersion = version?.trim();
    return {
      name: cleanName,
      ...(cleanVersion ? { version: cleanVersion } : {})
    };
  }
  const atIndex = dataset.lastIndexOf("@");
  const name = atIndex > 0 ? dataset.slice(0, atIndex) : dataset;
  const version = atIndex > 0 ? dataset.slice(atIndex + 1) : undefined;
  if (!name.trim()) {
    throw new Error(`Invalid Terminal-Bench dataset format: ${dataset}`);
  }
  const cleanName = name.trim();
  const cleanVersion = version?.trim();
  return {
    name: cleanName,
    ...(cleanVersion ? { version: cleanVersion } : {})
  };
}

function officialRunKind(input: {
  readonly runner: TerminalBenchOfficialRunner;
  readonly dataset: NormalizedDataset;
  readonly datasetPath?: string;
  readonly taskFiltering: boolean;
}): TerminalBenchOfficialRunKind {
  if (input.datasetPath !== undefined) {
    return "local-dataset";
  }
  if (
    input.runner === "tb" &&
    input.dataset.datasetName === legacyLeaderboardDatasetName &&
    input.dataset.datasetVersion === legacyLeaderboardDatasetVersion
  ) {
    return input.taskFiltering ? "public-subset" : "leaderboard";
  }
  if (
    input.runner === "harbor" &&
    input.dataset.datasetName === currentLeaderboardDatasetName &&
    input.dataset.datasetVersion === currentLeaderboardDatasetVersion
  ) {
    return input.taskFiltering ? "public-subset" : "leaderboard";
  }
  if (input.dataset.datasetName !== undefined) {
    return "custom";
  }
  return "local-dataset";
}

function appendOption(args: string[], flag: string, value: string | undefined): void {
  if (value !== undefined) {
    args.push(flag, value);
  }
}

function appendRepeatedOption(args: string[], flag: string, values: readonly string[]): void {
  for (const value of values) {
    args.push(flag, value);
  }
}

function optionalText(value: string | undefined, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requiredText(value, label);
}

function requiredText(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} cannot be empty.`);
  }
  return trimmed;
}

function textList(values: readonly string[], label: string): string[] {
  return values.map((value, index) => requiredText(value, `${label}[${index}]`));
}

function uniqueTextList(values: readonly string[], label: string): string[] {
  return Array.from(new Set(textList(values, label)));
}

function appendAgentKwargIfMissing(entries: readonly string[], key: string, value: string): string[] {
  const cleanValue = requiredText(value, key);
  const prefix = `${key}=`;
  const existing = entries.some((entry) => entry.startsWith(prefix));
  return existing ? [...entries] : [...entries, `${key}=${cleanValue}`];
}

function appendOptionalAgentKwarg(entries: readonly string[], key: string, value: string | undefined): string[] {
  const cleanValue = optionalText(value, key);
  return cleanValue === undefined ? [...entries] : appendAgentKwargIfMissing(entries, key, cleanValue);
}

function appendAgentKwargFromEnvIfMissing(
  entries: readonly string[],
  envEntries: readonly string[],
  key: string,
  envKey: string
): string[] {
  if (entries.some((entry) => entry.startsWith(`${key}=`))) {
    return [...entries];
  }
  const value = envValue(envEntries, envKey);
  return value === undefined ? [...entries] : appendAgentKwargIfMissing(entries, key, value);
}

function envValue(entries: readonly string[], key: string): string | undefined {
  const prefix = `${key}=`;
  const entry = entries.find((candidate) => candidate.startsWith(prefix));
  if (entry === undefined) {
    return undefined;
  }
  return requiredText(entry.slice(prefix.length), key);
}

function positiveInteger(value: number | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

function positiveNumber(value: number | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return value;
}

export function terminalBenchOfficialRunManifestId(input: {
  readonly command: readonly string[];
  readonly runnerEnv?: readonly string[];
  readonly launchCwd?: string;
  readonly launcherExecutableSha256?: string;
  readonly verifierIsolation?: TerminalBenchOfficialVerifierIsolation;
}): string {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({
      protocol: OMEGA_TERMINAL_BENCH_OFFICIAL_MANIFEST_IDENTITY_PROTOCOL,
      command: input.command,
      runnerEnv: input.runnerEnv ?? [],
      launchCwd: input.launchCwd ?? null,
      launcherExecutableSha256: input.launcherExecutableSha256 ?? null,
      verifierIsolation: input.verifierIsolation ?? null
    }))
    .digest("hex");
  return `tb_official_${fingerprint.slice(0, 16)}`;
}

export interface TerminalBenchOfficialExecutableResolutionOptions {
  /** Working directory inherited by the runner process. */
  readonly cwd?: string;
  /** Inherited PATH before manifest.runnerEnv is applied. */
  readonly executableSearchPath?: string;
  /** Runner assignments; the last PATH assignment wins, matching execution. */
  readonly runnerEnv?: readonly string[];
}

/** Resolves the runner once so persisted launch identity never depends on a later PATH lookup. */
export function resolveTerminalBenchOfficialExecutable(
  executable: string,
  options: TerminalBenchOfficialExecutableResolutionOptions = {}
): string {
  const requested = requiredText(executable, "executable");
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const candidates = path.isAbsolute(requested)
    ? executablePathVariants(requested)
    : requested.includes("/") || requested.includes("\\")
      ? executablePathVariants(path.resolve(cwd, requested))
      : executableSearchCandidates(requested, cwd, effectiveExecutableSearchPath(options));

  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) {
        continue;
      }
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      // Keep searching. Failure is reported without allowing execution-time PATH fallback.
    }
  }
  throw new Error(`Official campaign executable could not be resolved to an executable file: ${requested}`);
}

/** Returns the content digest used to bind a resolved official launcher. */
export function terminalBenchOfficialExecutableSha256(executable: string): string {
  const resolved = resolveTerminalBenchOfficialExecutable(executable);
  return createHash("sha256").update(readFileSync(resolved)).digest("hex");
}

export interface TerminalBenchOfficialLaunchIdentityVerificationOptions {
  /** Actual cwd that will be passed to the launcher. Defaults to process.cwd(). */
  readonly cwd?: string;
}

/**
 * Fail closed immediately before spawning an official runner. It verifies the
 * persisted manifest identity, exact cwd, and current launcher bytes.
 */
export function assertTerminalBenchOfficialLaunchIdentityBeforeLaunch(
  manifest: TerminalBenchOfficialRunManifest,
  options: TerminalBenchOfficialLaunchIdentityVerificationOptions = {}
): void {
  const launchCwd = canonicalExistingDirectory(manifest.launchCwd, "manifest.launchCwd");
  const actualCwd = canonicalExistingDirectory(options.cwd ?? process.cwd(), "launch cwd");
  if (actualCwd !== launchCwd) {
    throw new Error(`Official launch cwd drift detected: expected ${launchCwd}, received ${actualCwd}.`);
  }
  if (!isSha256(manifest.launcherExecutableSha256)) {
    throw new Error("Official launch manifest is missing a SHA-256 launcher executable binding.");
  }
  if (!path.isAbsolute(manifest.executable) || path.normalize(manifest.executable) !== manifest.executable) {
    throw new Error("Official launch manifest executable must be canonical and absolute.");
  }
  let executable: string;
  try {
    executable = resolveTerminalBenchOfficialExecutable(manifest.executable, { cwd: launchCwd });
  } catch (error) {
    throw new Error(`Official launch executable cannot be verified: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (executable !== manifest.executable) {
    throw new Error("Official launch executable path drift detected.");
  }
  const actualDigest = createHash("sha256").update(readFileSync(executable)).digest("hex");
  if (actualDigest !== manifest.launcherExecutableSha256) {
    throw new Error("Official launch executable SHA-256 digest mismatch.");
  }
  if (manifest.verifierIsolation !== undefined) {
    const isolation = createTerminalBenchOfficialVerifierIsolation({
      modulePath: manifest.verifierIsolation.modulePath,
      helperImage: manifest.verifierIsolation.helperImage,
      helperImageDigest: manifest.verifierIsolation.helperImageDigest,
      helperImageId: manifest.verifierIsolation.helperImageId
    });
    if (JSON.stringify(isolation) !== JSON.stringify(manifest.verifierIsolation)) {
      throw new Error(
        "Official launch isolated-verifier module or policy binding drift detected."
      );
    }
  }
  if (!sameStringList(manifest.command, [manifest.executable, ...manifest.args])) {
    throw new Error("Official launch manifest command does not match executable plus args.");
  }
  if (manifest.id !== terminalBenchOfficialRunManifestId(manifest)) {
    throw new Error("Official launch manifest id does not match its bound launch identity.");
  }
}

function canonicalExistingDirectory(value: string | undefined, label: string): string {
  if (value === undefined || !path.isAbsolute(value)) {
    throw new Error(`Official ${label} must be an absolute existing directory.`);
  }
  try {
    const canonical = realpathSync(value);
    if (!statSync(canonical).isDirectory()) {
      throw new Error("not a directory");
    }
    return canonical;
  } catch {
    throw new Error(`Official ${label} must be an absolute existing directory.`);
  }
}

function isSha256(value: string | undefined): value is string {
  return value !== undefined && /^[0-9a-f]{64}$/.test(value);
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function effectiveExecutableSearchPath(
  options: TerminalBenchOfficialExecutableResolutionOptions
): string {
  let runnerPath: string | undefined;
  for (const entry of options.runnerEnv ?? []) {
    const separator = entry.indexOf("=");
    const key = entry.slice(0, separator).trim();
    const pathKey = process.platform === "win32" ? key.toUpperCase() === "PATH" : key === "PATH";
    if (separator > 0 && pathKey) {
      runnerPath = entry.slice(separator + 1);
    }
  }
  const searchPath = runnerPath ?? options.executableSearchPath ?? process.env.PATH;
  if (searchPath === undefined) {
    throw new Error("Official campaign executable resolution requires PATH or an absolute executable.");
  }
  return searchPath;
}

function executableSearchCandidates(executable: string, cwd: string, searchPath: string): string[] {
  return searchPath
    .split(path.delimiter)
    .flatMap((directory) => executablePathVariants(path.resolve(cwd, directory || ".", executable)));
}

function executablePathVariants(candidate: string): string[] {
  if (process.platform !== "win32" || path.extname(candidate).length > 0) {
    return [candidate];
  }
  const extensions = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter((extension) => extension.length > 0);
  return [
    candidate,
    ...extensions.map((extension) => `${candidate}${extension.toLowerCase()}`),
    ...extensions.map((extension) => `${candidate}${extension.toUpperCase()}`)
  ];
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}
