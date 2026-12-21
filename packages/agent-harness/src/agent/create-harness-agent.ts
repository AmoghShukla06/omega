// The composition root — one concern: profile + provider → a HarnessAgentHandle whose `runTask`
// is the pure AgentRunner contract. THIS is the "one agent entry with every organ active" the
// TUI / managed offering / benchmark suite all share (adoption seams in docs/ADOPTION.md).
//
// Per-task construction discipline (audited):
//   - FRESH toolkit + organs + app per task: organ state (tool-skill mastery, curiosity novelty,
//     context-manager episodes) and the live ToolRegistry must never leak across bench attempts
//     (anti-leak), and toolForgeEngine mutates its registry at construction time.
//   - Workdir confinement is the SANDBOX: `sandboxFactory` returns a local sandbox rooted at the
//     task workdir (or the adapter's injected sandbox, e.g. TB2's container-exec) — every
//     file/shell tool resolves paths through it.
//   - memory/learning: fresh in-memory per task by default (the runtime's own defaults); a profile
//     persistDir swaps in the durable unified mind (a deliberate cross-task-memory ablation arm).
//   - Status mapping is mechanical, never narrated: graded outcomes stay the bench's job; here we
//     only report HOW the loop ended (completed / budget_exhausted / canceled / failed).

import { readActionFollowThrough } from "../action-follow-through-policy.js";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  COMMAND_OUTPUT_SPILL_DIR,
  CompositeTraceSink,
  commandOutputDirOf,
  LocalSandbox,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, OmegaFinalResponseRequiredError,
  OmegaRunLimitExceededError,
  OmegaSpendBudgetExceededError,
  SandboxExecutedVerificationInconclusiveError,
  agent,
  composePreActionAuthorizers,
  createModelPreWriteAuthorizer,
  createPolicyCompletenessVerifier,
  createRunCappedModelProvider,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  spendBudgetLedgerForProvider,
  createLocalUnifiedMind,
  createSandbox,
  createSocietyPhaseTiming,
  createTrajectClientFromEnv,
  createTrajectDB,
  createTrajectDBTraceSink,
  isSandboxExecutedVerificationInconclusiveError, keepInternalCallsOnGenerate,
  type ModelProvider, type ModelProviderPhysicalMapper,
  type ModelRequest,
  type OmegaModelPrice,
  type OmegaSpendBudgetLedger,
  type OmegaSpendBudgetPolicy,
  type RunOutput,
  type Sandbox,
  type SandboxExecutedVerificationAttempt,
  type SandboxExecutedVerificationAttemptOptions,
  type SandboxTempDirectoryMode,
  type ToolDefinition,
  type TraceEvent,
  type TraceSink,
  type TrajectDB,
  type TrajectSurface
} from "@omega/core";
import { HarnessSdkError } from "@omega/core/harness-os-sdk";
import type { AgentRunner, AgentTaskCheckReceipt, AgentTaskCompletionCheck, AgentTaskCompletionVerdict, AgentTaskInput, AgentTaskResult, AgentTaskStatus, AgentUsage } from "./contract.js";
import { fullProfile, harnessSocietyDeclaration, resolveCostOptions, type HarnessProfile } from "./profiles.js";
import { DEFAULT_MODEL_SPEC, resolveModelProvider } from "./provider.js";
import { buildHarnessToolkit, harnessProfileRunsBackgroundJobs, narrowTools } from "./toolkit.js";
import { compactToolDefinitions } from "./compact-tools.js";
import { deferRarelyUsedTools, withToolSearchRequests } from "./defer-tools.js";
import { createPythonSessionController } from "./python-session.js";
import {
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE,
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED,
  assertDeclaredExecutedVerificationIsolationPolicy,
  createHarnessRuntimeComposition,
  declaredExecutedVerificationIsolationPolicy,
  type HarnessExecutedVerificationIdentity,
  type HarnessRuntimeCompositionProvenance
} from "./runtime-composition.js";
import {
  benchBrowserOriginPolicy,
  type BenchSurfaceComposition
} from "./bench-surface-attestation.js";
import { composeBenchAttempt } from "./bench-attempt-composition.js";
import type {
  SurfaceBrowserOriginPolicy,
  SurfaceParityValue
} from "./surface-parity-attestation.js";
import { buildGovernance } from "./governance.js";
import { JsonlFileTraceSink } from "./trace.js";
import { runSocietyTask } from "./society.js";
import { runVerifiedSocietyTask } from "./verified-society.js"; import { attachCarriedGoalStack, recordIgnoredGoalStackSnapshot, tryResolveCarriedGoalStack } from "./carry-goal-stack.js";
import { taskHistory } from "./task-history.js";
import { createDeadlineWrapup } from "./deadline-wrapup.js";
import { createVerifyGate } from "./verify-gate.js";
import { createWriteGuard, mergeWriteGuardReports, type WriteGuardReport } from "./write-guard.js";

const DEFAULT_INSTRUCTIONS =
  "You are Omega, a rigorous autonomous agent. Solve the given task END-TO-END using your tools: " +
  "inspect before acting, verify every claim by execution or direct observation, and state the final " +
  "answer plainly. Never claim success you have not verified. When the task asks for a specific " +
  "output format, produce exactly that format.";

/** A host-owned verifier sandbox that can stage a disposable, isolated execution attempt. */
export interface ExecutedVerifierSandbox extends Sandbox {
  beginExecutedVerificationAttempt(
    options?: SandboxExecutedVerificationAttemptOptions
  ): Promise<SandboxExecutedVerificationAttempt>;
}

export interface CreateHarnessAgentOptions {
  /** Which components run, and their cost caps. Default: `fullProfile()`. */
  readonly profile?: HarnessProfile;
  /**
   * Model spec ("vertex:gemini-3.5-flash" default, "echo" offline, or any "vendor:model" — openai,
   * anthropic/claude, azure, google/gemini, groq, openrouter, xai/grok, deepseek, mistral, cohere,
   * sap-ai-core, watsonx, or a models.dev catalog id core routes). Run `agent-harness models` to see the
   * hand-routed vendors and whether their variables are set.
   */
  readonly model?: string;
  /** Explicit API key for `model`'s vendor, overriding its env var (ignored for "vertex"/"echo"). */
  readonly apiKey?: string;
  /** Injected provider (tests / pre-built). Takes precedence over `model`. */
  readonly provider?: ModelProvider;
  /** System-prompt override. */
  readonly instructions?: string;
  /** Extra capability tools registered on every task (browser, MCP, …). */
  readonly extraTools?: readonly ToolDefinition[];
  /** Additional in-process trace sinks for every task; metadata.traceFile is still written when set. */
  readonly traceSinks?: readonly TraceSink[];
  /**
   * Per-task sandbox. A bench that runs tasks in containers returns a container sandbox here, so
   * every tool runs inside the task's container.
   * Absent: a local sandbox rooted at the task workdir.
   */
  readonly sandboxFor?: (task: AgentTaskInput, workdir: string) => Sandbox;
  /**
   * Explicit sandbox choice for task execution (required unless `sandboxFor` or
   * `dedicatedTaskContainer: true` is provided, so commands never run on the host silently).
   * - `"container"`: runs task commands inside a Docker container sandbox (default image `alpine:3.19`, overridable via `sandboxContainerImage`).
   * - `"local"`: explicitly authorizes running task commands directly on the local host.
   */
  readonly sandboxKind?: "local" | "container";
  /** Container image used when `sandboxKind: "container"` is selected without `sandboxFor`. Default: `"alpine:3.19"`. */
  readonly sandboxContainerImage?: string;
  /**
   * Set only when this process runs inside a container created for one task and destroyed after it
   * (installed-agent harnesses). Allows python_session to use the default or injected local sandbox.
   * Does not allow sandbox mode "none". Default: false.
   */
  readonly dedicatedTaskContainer?: boolean;
  /**
   * Optional host-owned sandbox for executed-spec verification. Unlike `sandboxFor`, this sandbox
   * must create a disposable isolated attempt via `beginExecutedVerificationAttempt`; there is no
   * local in-place fallback for verifier commands. Managed hosts use this to give the verifier a
   * separate execution principal while preserving the task's logical workspace.
   */
  readonly executedVerifierSandboxFor?: (
    task: AgentTaskInput,
    workdir: string
  ) => ExecutedVerifierSandbox | Promise<ExecutedVerifierSandbox>;
  /**
   * Optional RESTATEMENT of the policy the profile already declares in
   * `organs.adversarialVerify.isolationUnavailable`. The declaration is the authority: a value that
   * contradicts it throws rather than overriding it.
   */
  readonly executedVerificationIsolationPolicy?: "abstain" | "block";
  /**
   * Per-task extra tools — the bench seam for adapters that register task-specific tools (e.g. the
   * toolcall bench's recording stubs). Merged after `extraTools`. The runner runs attempts serially,
   * so an adapter may bind per-attempt state (a call recorder) into the returned definitions.
   */
  readonly extraToolsFor?: (task: AgentTaskInput) => readonly ToolDefinition[];
  /** Root for ephemeral task workdirs when a task carries none. Default: os tmpdir. */
  readonly workdirRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Positive authoritative prices for paid providers used by a hard spend profile. */
  readonly modelPriceTable?: Readonly<Record<string, OmegaModelPrice>>;
  /**
   * The navigation policy the host configured on any browser tools it injected through
   * `extraTools`/`extraToolsFor`, for the run record's surface attestation.
   *
   * The harness cannot derive this: it holds `ToolDefinition`s, and `allowedOrigins: undefined`
   * (open web) is indistinguishable from `Object.freeze([])` (every navigation denied) at that layer
   * — the audit's §1 Browser row is exactly this fork. Absent ⇒ the record says `no-browser` when the
   * harness composed the whole inventory itself, and `unknown` naming the injected tools otherwise.
   * It affects the RECORD only; it configures nothing.
   */
  readonly browserOriginPolicy?: SurfaceParityValue<SurfaceBrowserOriginPolicy>;
  /**
   * Core's `actionFollowThrough` run option, passed to every run of a task (the repair run too). Absent keeps core's
   * default, on as `{ maxContinuations: 1 }`; `false` turns it off. When on, a text-only answer to the user's reply to an
   * agent question that proposed an offered mutating tool is sent back once with a follow-through note, one extra model call.
   * A task-check repair is a runtime continuation, not a user reply. A profile spend budget (`governance.spendBudget`)
   * skips the send-back, as core skips it under any hard spend budget; core's room, tool-slot and decline rules apply.
   * Read once at creation: a value that is not an object or `false` throws `TypeError`, and a `maxContinuations` that is
   * not a nonnegative safe integer throws `RangeError`.
   */
  readonly actionFollowThrough?: import("@omega/core").ActionFollowThroughPolicy | false;
  /** Optional `TrajectDB` store to capture immutable Step-t checkpoints for every task turn (fail-open). */
  readonly trajectDb?: TrajectDB;
  /** Surface tag stamped on captured `TrajectDB` trajectories (default: `"harness"`). */
  readonly trajectSurface?: TrajectSurface;
  /** Optional host-chosen local skills directories (`<dir>/<skill>/SKILL.md`), loaded per task as guidance only. */
  readonly skills?: OmegaAgentSkillsOptions;
}

export interface HarnessAgentHandle {
  /** The pure agent↔bench contract — also exactly what the TUI/managed adoption seam calls. */
  readonly runTask: AgentRunner;
  readonly profile: HarnessProfile;
  readonly modelId: string;
  /** Proves this runner was assembled by the package-owned composition factory. */
  readonly composition: HarnessRuntimeCompositionProvenance;
  /** Optional `TrajectDB` store wired into this agent handle for live Step-t capture & time-travel. */
  readonly trajectDb?: TrajectDB;
}

export function createHarnessAgent(options: CreateHarnessAgentOptions = {}): HarnessAgentHandle {
  const actionFollowThrough = readActionFollowThrough(options);
  const hasOwnSandboxKind = Object.hasOwn(options, "sandboxKind");
  const sandboxKind = hasOwnSandboxKind ? options.sandboxKind : undefined;
  if (sandboxKind !== undefined && sandboxKind !== "local" && sandboxKind !== "container") {
    throw new HarnessSdkError(
      "invalid_config",
      'createHarnessAgent option sandboxKind must be "local" or "container".'
    );
  }
  const hasExplicitSandbox =
    sandboxKind !== undefined ||
    options.sandboxFor !== undefined ||
    options.dedicatedTaskContainer === true;
  if (!hasExplicitSandbox) {
    throw new HarnessSdkError(
      "invalid_config",
      'createHarnessAgent requires an explicit sandbox choice (no silent local host execution). Add `sandboxKind: "container"` for isolated Docker execution, `sandboxKind: "local"` to explicitly allow running commands on this host, or provide `sandboxFor`.'
    );
  }
  const requestedProfile = options.profile ?? fullProfile();
  const executedVerificationIdentity = resolveExecutedVerificationIdentity(requestedProfile, options);
  const composition = createHarnessRuntimeComposition({
    profile: requestedProfile,
    executedVerificationIdentity
  });
  const profile = composition.profile;
  const provider = options.provider ?? resolveModelProvider(options.model ?? DEFAULT_MODEL_SPEC, {
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}), ...longHorizonModelIdleOptions(options.model ?? DEFAULT_MODEL_SPEC, profile.id)
  });
  const modelId = provider.id;
  const resolvedTrajectDb: TrajectDB | undefined =
    options.trajectDb ??
    (() => {
      const remoteClient = createTrajectClientFromEnv(options.env ?? process.env);
      return remoteClient !== undefined ? createTrajectDB({ remoteClient }) : undefined;
    })();
  const baseInstructions = (options.instructions ?? DEFAULT_INSTRUCTIONS) + (profile.pythonSession === undefined ? "" :
    "\nUse python_session for persistent Python globals and reusable helpers across cells, including task-check repair. " +
    "Use sh(cmd), bg(cmd), poll(handle), wait(handle, timeout), kill(handle), and output(handle, offset, limit). " +
    "Use Python filesystem APIs when separate file tools are absent. Inspect bounded output and wait for relevant jobs before completing; reset loses Python state. " +
    "Python and standalone shell tools share files, not globals or their current working directory.");
  const instructions = composition.composeInstructions(baseInstructions);

  // Durable mind is a PROFILE choice (cross-task memory ablation); default stays fresh per task.
  const mind = profile.memory.persistDir !== undefined ? createLocalUnifiedMind(profile.memory.persistDir) : undefined;

  const taskBudget = (task: AgentTaskInput): { provider: ModelProvider; ledger?: OmegaSpendBudgetLedger } => {
    const configured = profile.governance.spendBudget;
    if (configured === undefined) {
      return { provider };
    }
    const sharedLedger = spendBudgetLedgerForProvider(provider);
    const priceTable = options.modelPriceTable ?? sharedLedger?.policy.priceTable;
    const policy: OmegaSpendBudgetPolicy = {
      ...(configured.maxRunTokens !== undefined ? { maxRunTokens: configured.maxRunTokens } : {}),
      ...(configured.maxRunUsd !== undefined ? { maxRunUsd: configured.maxRunUsd } : {}),
      ...(priceTable !== undefined ? { priceTable } : {}),
      mode: "block"
    };
    const ledger = createSpendBudgetLedger({ id: `harness-task:${task.taskId}`, policy });
    // A swarm reviewer has its own token cap, but its provider is already charging the attempt's USD ledger.
    const applyCap = sharedLedger === undefined
      ? createSpendBudgetedModelProvider : createRunCappedModelProvider;
    return { provider: applyCap(provider, ledger, task.signal === undefined ? {} : { signal: task.signal }), ledger };
  };

  const runSingleWithProvider = async (
    task: AgentTaskInput,
    taskProvider: ModelProvider,
    taskLedger?: OmegaSpendBudgetLedger,
    tempDirectory?: SandboxTempDirectoryMode,
    // Tools for this run only, such as a society member's ask_member (society.ts).
    memberTools: readonly ToolDefinition[] = [],
    // A flat-society member run: its usage is every call of its own run, its organs' (a skeptic's) included (`meterRunCalls`), never the shared ledger's running total.
    ownUsage = false,
    // What a run with no `verifyGate` of its own (task or profile) gets: the single-agent default is on; a society member and a verified-society node pass "off".
    gateDefault: "strict" | "off" = "strict"
  ): Promise<AgentTaskResult> => {
    const wrapUp = createDeadlineWrapup(task);
    const startedAtMs = Date.now();
    const taskOwnsSandboxLifetime = profile.pythonSession !== undefined;
    if (taskOwnsSandboxLifetime && options.sandboxFor === undefined && options.dedicatedTaskContainer !== true) {
      return failedSetupResult(task, startedAtMs, "python_session needs a persistent task sandbox; provide sandboxFor (local/none execution is unsupported)");
    }
    const workdir = task.workdir ?? mkdtempSync(join(options.workdirRoot ?? tmpdir(), "omega-harness-"));
    mkdirSync(workdir, { recursive: true });
    const sandbox = options.sandboxFor?.(task, workdir) ?? (sandboxKind === "container" && options.dedicatedTaskContainer !== true
      ? createSandbox({ mode: "docker", image: options.sandboxContainerImage ?? "alpine:3.19", root: workdir })
      : tempDirectory !== undefined
        ? new LocalSandbox({ mode: "local", root: workdir, inheritEnv: true, tempDirectory })
        : createSandbox({ mode: "local", root: workdir, inheritEnv: true }));
    let pythonSession: ReturnType<typeof createPythonSessionController> | undefined;
    let executedVerifierSandbox: ExecutedVerifierSandbox | undefined;
    // The task, not either internal run, owns session cleanup (including setup failures).
    try {
    if (taskOwnsSandboxLifetime && (sandbox.mode === "none" || (sandbox.mode === "local" && options.dedicatedTaskContainer !== true))) {
      return failedSetupResult(task, startedAtMs, "python_session needs a persistent task sandbox; local/none execution is unsupported");
    }
    const executedVerifierSandboxFor = options.executedVerifierSandboxFor;
    const runMeter = ownUsage ? meterRunCalls(taskProvider) : undefined; // The organs below and the run are given its provider.
    // Correlation accepts only caller-owned data properties, never inherited values or accessors.
    const meta = task.metadata;
    const ownMeta = (name: string): unknown => {
      if (meta === null || typeof meta !== "object") return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(meta, name);
      return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
    };
    const societyId = ownMeta("societyId"), societyRunId = ownMeta("societyRunId");
    const seedTraceFile = ownMeta("traceFile");
    // Seed the workspace through the sandbox so seeded paths and tool path-confinement agree.
    const seedTrace = task.seedFiles?.length && typeof seedTraceFile === "string" && typeof societyId === "string" && typeof societyRunId === "string"
      ? createSocietyPhaseTiming(new JsonlFileTraceSink(seedTraceFile), societyId, societyRunId) : undefined;
    const endSeed = seedTrace?.start("seed");
    try {
      for (const file of task.seedFiles ?? []) {
        await sandbox.writeFile(file.path, file.contents);
      }
      endSeed?.("success");
    } catch {
      endSeed?.("failure");
      const cleanupFailed = !taskOwnsSandboxLifetime && await disposeUnclaimedSandboxes(sandbox);
      return failedSetupResult(
        task,
        startedAtMs,
        cleanupFailed ? "workspace seeding and sandbox cleanup failed" : "workspace seeding failed"
      );
    }

    // Fresh per task: toolkit, narrowing, governance, organs (anti-leak + registry-mutation safety).
    // A composition error (e.g. allowedTools naming an unknown tool) resolves to a failed result —
    // the AgentRunner contract is "resolve with evidence", never "throw at the harness".
    let tools: readonly ToolDefinition[];
    let resolvedSkills: ResolvedSkills | undefined;
    const writeGuard = profile.writeGuard === true ? createWriteGuard() : undefined; // Fresh per task; opt-in (off unless `writeGuard: true`).
    let governance: ReturnType<typeof buildGovernance>;
    let organs: ReturnType<typeof composition.buildOrgans>;
    // Names of tools the HOST injected, as opposed to the ones this module composed. The surface
    // record uses the distinction to decide whether "no browser was reachable" is a fact or a guess.
    let hostSuppliedToolNames: readonly string[] = [];
    try {
      if (profile.pythonSession !== undefined) {
        pythonSession = createPythonSessionController({
          sandbox, allowLocalSandbox: options.dedicatedTaskContainer === true,
          ...(task.signal !== undefined ? { signal: task.signal } : {})
        });
      }
      if (options.skills !== undefined) {
        resolvedSkills = await loadSkills(options.skills);
      }
      const taskExtraTools = [...(options.extraTools ?? []), ...(options.extraToolsFor?.(task) ?? []), ...(resolvedSkills?.tools ?? []), ...memberTools];
      hostSuppliedToolNames = taskExtraTools.map((tool) => tool.name);
      const toolkit = buildHarnessToolkit({
        webSearch: profile.webSearch,
        // deny-high needs approval-gated tools; full-access strips the gates (see toolkit.ts).
        fullAccess: profile.governance.approval === "auto-approve",
        ...(pythonSession !== undefined && profile.pythonSession !== undefined
          ? { pythonSession: { mode: profile.pythonSession.mode, tool: pythonSession.tool } } : {}),
        ...(profile.toolOutputChars !== undefined ? { toolOutputChars: profile.toolOutputChars } : {}), ...(harnessProfileRunsBackgroundJobs(profile.id) ? { backgroundJobs: true } : {}),
        ...(taskExtraTools.length > 0 ? { extraTools: taskExtraTools } : {}),
        ...(options.env !== undefined ? { env: options.env } : {})
      });
      tools = task.allowedTools !== undefined ? narrowTools(toolkit.tools, task.allowedTools) : toolkit.tools;
      if (profile.compactToolDefinitions === true) tools = compactToolDefinitions(tools);
      if (resolveCostOptions(profile).toolLoading === "deferred") tools = deferRarelyUsedTools(tools, hostSuppliedToolNames);
      // The syscall ledger lives in a SIBLING of the workdir, outside the sandbox root: inside it, the
      // agent's own file_write could replace the ledger with an empty chain that still verifies. (File
      // tools only: an unconfined local shell still sees the host filesystem.)
      governance = buildGovernance({ config: profile.governance, profileId: profile.id, tools, auditDir: `${resolve(workdir)}.audit` });
      if (profile.preWriteVerify !== undefined && profile.preWriteVerify !== false) {
        const preWriteCfg = profile.preWriteVerify === true ? {} : profile.preWriteVerify;
        const preWriteAuth = createModelPreWriteAuthorizer({
          provider: runMeter?.provider ?? taskProvider,
          model: modelId,
          ...(preWriteCfg.maxBlocksPerCallSignature !== undefined ? { maxBlocksPerCallSignature: preWriteCfg.maxBlocksPerCallSignature } : {}),
          ...(preWriteCfg.maxBlocksPerRun !== undefined ? { maxBlocksPerRun: preWriteCfg.maxBlocksPerRun } : {}),
          ...(preWriteCfg.maxOutputTokens !== undefined ? { maxOutputTokens: preWriteCfg.maxOutputTokens } : {})
        });
        governance = {
          ...governance,
          preActionAuthorizer: governance.preActionAuthorizer !== undefined
            ? composePreActionAuthorizers(governance.preActionAuthorizer, preWriteAuth)
            : preWriteAuth
        };
      }
      const rawOrgans = composition.buildOrgans({
        provider: runMeter?.provider ?? taskProvider,
        ...(options.env !== undefined ? { env: options.env } : {})
      });
      const suppressUnrequestedForge = profile.strictAllowedTools === true && task.allowedTools !== undefined && !task.allowedTools.includes("forge_tool");
      if (suppressUnrequestedForge && "toolForgeEngine" in rawOrgans) {
        delete (rawOrgans as { toolForgeEngine?: unknown }).toolForgeEngine;
      }
      const policyCompletenessWiring = profile.policyCompleteness !== undefined && profile.policyCompleteness !== false
        ? (() => {
            const pcCfg = profile.policyCompleteness === true ? {} : profile.policyCompleteness;
            return {
              adversarialVerify: {
                verifier: createPolicyCompletenessVerifier({
                  provider: runMeter?.provider ?? taskProvider,
                  model: modelId,
                  systemInstructions: instructions,
                  ...(pcCfg.maxOutputTokens !== undefined ? { maxOutputTokens: pcCfg.maxOutputTokens } : {})
                }),
                maxRetries: pcCfg.maxRetries ?? 1,
                exhaustion: "deliver_refuted" as const,
                continueOnRefutation: false as const
              }
            };
          })()
        : {};
      organs = {
        ...rawOrgans,
        ...policyCompletenessWiring,
        ...(resolveCostOptions(profile).compactTurnHints ? { compactTurnHints: true } : {})
      };
    } catch (error) {
      const cleanupFailed = !taskOwnsSandboxLifetime && await disposeUnclaimedSandboxes(sandbox);
      const endedAtMs = Date.now();
      return {
        taskId: task.taskId,
        status: "failed",
        output: "",
        turns: 0,
        toolCalls: 0,
        toolsUsed: [],
        toolFailures: 0,
        artifacts: [],
        startedAtMs,
        endedAtMs,
        error: cleanupFailed
          ? "composition and sandbox cleanup failed"
          : `composition failed: ${error instanceof Error ? error.message : String(error)}`
      };
    }

    const traceFile = typeof task.metadata?.["traceFile"] === "string" ? (task.metadata["traceFile"] as string) : undefined;
    const maxTurns = task.maxTurns ?? profile.maxTurns;
    const failOnOutputTruncation = maxTurns === Number.MAX_SAFE_INTEGER;

    if (profileUsesExecutedSpec(profile)) {
      try {
        if (executedVerifierSandboxFor === undefined) {
          if (executedVerificationIdentity.isolationUnavailable === "block") {
            throw new SandboxExecutedVerificationInconclusiveError("isolated-verifier-unavailable");
          }
        } else {
          executedVerifierSandbox = await executedVerifierSandboxFor(task, workdir);
          if (
            executedVerifierSandbox === undefined ||
            typeof executedVerifierSandbox.beginExecutedVerificationAttempt !== "function"
          ) {
            throw new SandboxExecutedVerificationInconclusiveError(
              "isolated-verifier-capability-missing"
            );
          }
        }
      } catch (error) {
        const inconclusive = isSandboxExecutedVerificationInconclusiveError(error);
        if (inconclusive && executedVerificationIdentity.isolationUnavailable !== "block") {
          await disposeUnclaimedSandboxes(taskOwnsSandboxLifetime && executedVerifierSandbox === sandbox ? undefined : executedVerifierSandbox);
          executedVerifierSandbox = undefined;
        } else {
          const cleanupFailed = !taskOwnsSandboxLifetime && await disposeUnclaimedSandboxes(executedVerifierSandbox, sandbox);
          if (cleanupFailed) {
            return failedSetupResult(
              task,
              startedAtMs,
              "executed verifier preflight and sandbox cleanup failed"
            );
          }
          return inconclusive
            ? executedVerificationPreflightResult(task, workdir, startedAtMs, error)
            : failedPreflightResult(task, workdir, startedAtMs, error);
        }
      }
    }

    const harnessAgent = agent({
      id: `harness-${profile.id}`,
      name: "Omega Harness Agent",
      instructions,
      model: modelId,
      tools: [...tools],
      ...(resolvedSkills !== undefined ? { skills: [...resolvedSkills.use] } : {})
    });
    // A profile with web search off leaves out the provider's own web_search server tool, which a provider on its own API sends by
    // default, and is refused on a route that searches on every request. It adds no deniedTools entry; web_fetch is unchanged.
    if (!profile.webSearch) Object.defineProperty(harnessAgent.spec, NO_WEB_SEARCH_SERVER_TOOL, { value: true, enumerable: true, configurable: true, writable: true });

    const fileSink = traceFile === undefined ? undefined : new JsonlFileTraceSink(traceFile);
    const societyPartId = ownMeta("subtaskId"), societyMemberId = ownMeta("societyMember"), societyAttempt = ownMeta("societyAttempt");
    const correlation: TraceEvent["data"] = typeof societyId === "string" && typeof societyRunId === "string" && typeof societyPartId === "string" && typeof societyMemberId === "string" && typeof societyAttempt === "number"
      ? { societyId, societyRunId, societyPartId, societyMemberId, societyAttempt } : {};
    // Annotate the existing run/model/tool events, retaining their runtime ids; never copy arbitrary task metadata.
    const correlatedFileSink: TraceSink | undefined = fileSink === undefined || Object.keys(correlation).length === 0 ? fileSink : { record(event: TraceEvent): void {
      try { fileSink.record({ ...event, data: { ...event.data, ...correlation } }); } catch { /* observers cannot fail a run */ }
    } };
    const trajectSink: TraceSink | undefined =
      resolvedTrajectDb !== undefined
        ? createTrajectDBTraceSink(resolvedTrajectDb, {
            agentId: profile.id || "omega-harness",
            surface: options.trajectSurface ?? "harness"
          })
        : undefined;
    const traceSinks: readonly TraceSink[] = [
      ...(correlatedFileSink === undefined ? [] : [correlatedFileSink]),
      ...(trajectSink === undefined ? [] : [trajectSink]),
      ...(options.traceSinks ?? [])
    ];
    const traceSink = traceSinks.length > 1 ? new CompositeTraceSink(traceSinks) : traceSinks[0]; const carriedCheck = tryResolveCarriedGoalStack(profile, task); if (!carriedCheck.ok) { const cleanupFailed = !taskOwnsSandboxLifetime && await disposeUnclaimedSandboxes(executedVerifierSandbox, sandbox); return failedSetupResult(task, startedAtMs, cleanupFailed ? "composition and sandbox cleanup failed" : `composition failed: ${carriedCheck.message}`); } const carriedGoalStack = carriedCheck.value; if (carriedGoalStack !== undefined) { organs = attachCarriedGoalStack(organs, runMeter?.provider ?? taskProvider, carriedGoalStack.stack); recordIgnoredGoalStackSnapshot(traceSink, carriedGoalStack, task); }

    let out: RunOutput | undefined;
    // The strict verify gate (default on for a single-agent run): discovery reads the task workdir and nothing else.
    // "off" builds no gate, reads nothing and passes nothing to core, in the first run and in the repair run.
    const verifyGateSetting = task.verifyGate ?? profile.verifyGate ?? gateDefault;
    if (verifyGateSetting !== "strict" && verifyGateSetting !== "off") {
      throw new TypeError(`verifyGate must be "strict" or "off" when set; got ${JSON.stringify(verifyGateSetting)}`);
    }
    const verifyGate = verifyGateSetting === "strict" ? withVerifyGateBudget(createVerifyGate(workdir), profile.verifyGateMaxNudges) : undefined;
    // Core fills it as the deadline acts, so a run that rejects still reports it. Only a task with a deadline has one.
    const deadlineCounters = task.deadline !== undefined ? { deadlineNudgeFired: 0 } : undefined;
    const progress: { checkpoint?: Pick<RunOutput, "id" | "agentId" | "sessionId" | "traceId" | "messages"> } = {};
    const completedToolResults: RunOutput["toolResults"] = [];
    let completedTurns = 0;
    let thrown: unknown;
    let executedVerifierSandboxClaimed = false;
    let surface: BenchSurfaceComposition | undefined; // Absent only when composition itself threw — there is then no assembly to describe.
    const spent = responseUsageTally(), check = taskCheckFor(task, workdir, maxTurns, executedVerifierSandbox === undefined && !(options.sandboxFor !== undefined && !taskOwnsSandboxLifetime && typeof sandbox.dispose === "function"), failOnOutputTruncation); // The usage of every model reply this run receives (`responseUsageTally`); the task's completion check (`taskCheckFor`).
    try {
      // The verifier identity of THIS attempt, not the profile's declaration: an executed-spec
      // profile under an `abstain` posture reaches here with no isolated attempt available, and the
      // record must not claim a verifier the run did not have (AUDIT-2026-07-25.md §3, the managed
      // always-accepting no-op).
      const attemptExecutedVerification: HarnessExecutedVerificationIdentity =
        executedVerificationIdentity.isolationUnavailable === "not-applicable"
          ? executedVerificationIdentity
          : {
              isolationUnavailable: executedVerificationIdentity.isolationUnavailable,
              verifierImplementationId:
                executedVerifierSandbox === undefined
                  ? OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
                  : OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED
            };

      // ONE act (AUDIT-2026-07-25.md §4 invariant 1): the controller and the composition record are
      // produced together by the shared `assembleSurface` seam, not by a hand-written `createOmega`
      // call followed by a second, forgettable observation. `composeBenchAttempt` falls back to the
      // pre-migration assembly for the facts the binding cannot carry
      // (`benchSurfaceBindingGaps`) — a benchmark attempt must never change what it DOES because a
      // record could not be built.
      // A const keeps the narrowing inside the factory below (the let is also assigned by cleanup closures).
      const verifierForAttempt = executedVerifierSandbox;
      const wrapSearch = (given: ModelProvider): ModelProvider => resolveCostOptions(profile).toolLoading === "deferred" ? withToolSearchRequests(given, harnessAgent.spec.id) : given;
      const composed = composeBenchAttempt({
        executionId: task.taskId,
        profile,
        composition,
        executedVerification: attemptExecutedVerification,
        agentSpec: harnessAgent.spec,
        baseInstructions,
        tools,
        organs,
        governance,
        // Restore pending notices before request capture, with an idempotent provider fallback.
        ...(wrapUp !== undefined || writeGuard !== undefined
          ? { middleware: [
              ...(wrapUp !== undefined ? [wrapUp.middleware(harnessAgent.spec.id)] : []),
              // The guard checks each execution of these tools innermost (wrapToolExecution); the tools themselves are not wrapped.
              ...(writeGuard !== undefined ? [writeGuard.middleware(harnessAgent.spec.id, tools)] : [])
            ] }
          : {}),
        provider: wrapSearch(wrapUp?.wrapProvider(runMeter?.provider ?? taskProvider, harnessAgent.spec.id) ?? runMeter?.provider ?? taskProvider),
        sandboxFactory: () => sandbox,
        hostSuppliedSandboxFactory: options.sandboxFor !== undefined,
        ...(taskOwnsSandboxLifetime ? { taskOwnsSandboxLifetime: true } : {}),
        ...(verifierForAttempt !== undefined
          ? {
              isolatedVerifierFactory: (): Sandbox => {
                executedVerifierSandboxClaimed = true;
                return verifierForAttempt;
              }
            }
          : {}),
        isolatedVerifierAttemptSupported: verifierForAttempt !== undefined,
        // The cap the loop is actually given, which `task.maxTurns` may have overridden.
        maxTurns,
        ...(traceSink !== undefined ? { trace: traceSink } : {}),
        modelRoute: {
          providerId: taskProvider.id,
          agentModel: modelId,
          injectedProvider: options.provider !== undefined,
          requestedModelSpec: options.model ?? null,
          spendBudgeted: taskLedger !== undefined
        },
        memoryContext: {
          mode: profile.memory.persistDir === undefined ? "fresh-per-task" : "durable-cross-task",
          durableMindMounted: mind !== undefined
        },
        // The profile's society as harnessSocietyDeclaration (profiles.ts) states it, the record bench run also writes: a
        // "flat" one says how many members may work at the same time (1, the default, when unset), so two society runs
        // that differ only in it never share a composition. "off" and "verified" state the fields they always have, so
        // those compositions do not move.
        societyDeclaration: harnessSocietyDeclaration(profile),
        // Deliberately carries no workdir path: the per-attempt temp directory would make every
        // attempt's fingerprint unique (so no two runs could ever be compared) and would put host
        // paths in a record meant to be archived. `mode` is the real class of the injected sandbox.
        // `tempDirectory: "private"` is recorded for a sandbox the harness built with a private temp directory (core's
        // default since lead ruling 295, and every flat-society member's); a shared one records none, as archived attempts did.
        sandboxIdentity: {
          mode: sandbox.mode,
          hostSuppliedSandboxFactory: options.sandboxFor !== undefined,
          isolatedVerifierAttemptAvailable: executedVerifierSandbox !== undefined,
          ...(options.sandboxFor === undefined && harnessTempDirectory(sandbox) === "private" ? { tempDirectory: "private" } : {})
        },
        browserOriginPolicy:
          options.browserOriginPolicy ?? benchBrowserOriginPolicy(hostSuppliedToolNames),
        ...(mind !== undefined ? { memoryStore: mind.memory, learning: mind.learning } : {}),
        ...(resolvedSkills !== undefined ? { skills: resolvedSkills.registry } : {})
      });
      surface = composed.surface;

      // Dispatched on the harness's OWN spec, not `AssembledSurface.agentSpec`: the contract's
      // `surfaceBindingAgentSpec` SORTS tool names, and `agent.tools` order is model-visible
      // (runtime.ts:1443 → `ToolRegistry.list` maps over the requested names in order, tools.ts:45),
      // so dispatching the sorted spec would change the tool order in every model request. The two
      // specs differ in that ordering ALONE, and the composition identity hashes the inventory
      // sorted (execution-composition-attestation.ts:211-215), so the record is unaffected.
      //
      // The task's signal is passed to the run as `RunInput.signal`: core's runtime reads it when the
      // run starts and hands it to every model request, so a run stops at its abort or deadline.
      // A single run stops at the task's abort; a society member stops at its member signal, which
      // fires at the task's abort or at the member's own deadline. A signal that never fires changes
      // nothing.
      // A task's `requiredOutputs` become core's completion contract. Each model reply's usage is also counted here,
      // so a run core rejects (at its abort or deadline) still reports the usage of the calls it made.
      out = await checkedRun(check, (repair) => (verifyGate?.startRun(), composed.controller.run( // `checkedRun`: the task's completion check, and its one repair run
        harnessAgent.spec,
        {
          // The task's own history (earlier turns of a multi-turn task) reaches the run; a repair run carries the first run's
          // transcript instead, which starts from that history.
          input: repair?.input ?? task.goal,
          ...(repair !== undefined ? { history: repair.history, metadata: { omegaInputContinuation: "task_check" } } : taskHistory(task) !== undefined ? { history: [...taskHistory(task)!] } : {}),
          sessionId: (Object.hasOwn(task, "sessionId") ? task.sessionId : undefined) ?? task.taskId, // an own field, as society.ts reads it
          ...(task.signal !== undefined ? { signal: task.signal } : {})
        },
        {
          // Alpha parity uses MAX_SAFE_INTEGER as its no-cap sentinel. A task override can bound it.
          // A no-cap run cannot recover a capped draft, so it fails before the draft is published.
          continueOnOutputTruncation: maxTurns < Number.MAX_SAFE_INTEGER,
          ...(failOnOutputTruncation ? { failOnOutputTruncation: true } : {}),
          ...(profile.verifyBeforeFinish !== undefined ? { verifyBeforeFinish: profile.verifyBeforeFinish } : {}),
          ...(profile.completionAudit === true ? { completionAudit: true } : {}), // on the repair run too: both runs are audited the same way
          ...(profile.dedupeIdenticalMutations === true ? { dedupeIdenticalMutations: true } : {}),
          ...(profile.rawStringToolResults === true ? { rawStringToolResults: true } : {}),
          ...(profile.strictAllowedTools === true && task.allowedTools !== undefined && profile.carryGoalStack !== true && profile.completionAudit !== true ? { strictToolAllowlist: true } : {}),
          ...(actionFollowThrough !== undefined ? { actionFollowThrough } : {}),
          ...(verifyGate !== undefined ? { verifyGate } : {}),
          ...(verifyGateSetting === "off" ? { preFinishCheck: false } : {}),
          ...deadlineRunOptions(repair?.task ?? task), ...(deadlineCounters !== undefined ? { deadlineCounters: repair?.deadlineCounters ?? deadlineCounters } : {}),
          contextOverflowRefillFraction: resolveCostOptions(profile).contextOverflowRefillFraction,
          ...(resolveCostOptions(profile).cacheSafeOverflowTrim ? { cacheSafeOverflowTrim: true } : {}),
          ...(task.requiredOutputs !== undefined ? { completionContract: { requiredOutputs: task.requiredOutputs } } : {}),
          onToolResult: (result, context) => {
            completedToolResults.push(result); verifyGate?.observeToolResult(context.call, result); // the strict gate maps a background start's job id to its call
            return wrapUp?.();
          },
          onModelResponse: (response, context) => {
            wrapUp?.onModelResponse();
            spent.add(response.usage); repair?.spent.add(response.usage);
            completedTurns = Math.max(completedTurns, (repair?.turnBase ?? 0) + context.turn + 1);
          },
          onTurnCommitted: (turn, context) => {
            progress.checkpoint = {
              id: context.runId, agentId: context.agent.id, sessionId: context.sessionId,
              traceId: context.traceId, messages: [...turn.messages]
            };
          }
        }
      )), { task, toolResults: completedToolResults, transcript: () => progress.checkpoint?.messages, turns: () => completedTurns, spent: () => spent.usage, ...(deadlineCounters !== undefined ? { counters: deadlineCounters } : {}) });
    } catch (error) {
      thrown = error;
      // A transport failure must not erase earlier committed work. This is a partial transcript,
      // not a terminal answer or verifier reward; mapOutcome still reports the original failure.
      if (progress.checkpoint !== undefined) {
        out = {
          ...progress.checkpoint, content: "", toolResults: [...completedToolResults],
          learningItems: [], memoriesWritten: [],
          ...(spent.usage !== undefined ? { usage: spent.usage } : {}),
          metadata: { partial: true }
        };
      }
    } finally {
      // Core owns claimed verifier disposal unless this task owns the sandbox lifetime.
      // Unclaimed legacy verifiers are cleaned here; task-owned resources are cleaned below.
      if (!taskOwnsSandboxLifetime && executedVerifierSandbox !== undefined && !executedVerifierSandboxClaimed) {
        try {
          await executedVerifierSandbox.dispose?.();
        } catch {
          // Cleanup diagnostics stay on the trusted host side, matching core runtime semantics.
        }
      }
    }
    const endedAtMs = Date.now();
    // Remove the session's own files before listing task artifacts. The session is disposed exactly once:
    // clearing the handle keeps the finally block from disposing it again.
    if (taskOwnsSandboxLifetime && pythonSession !== undefined) {
      const session = pythonSession;
      pythonSession = undefined;
      try { await session.dispose(); } catch { /* sandbox disposal in finally is the containment boundary */ }
    }

    // Defence in depth: core already fails a capped draft under failOnOutputTruncation.
    const truncatedDraft = failOnOutputTruncation && out?.outputTruncation !== undefined;
    // The latest run's counters: a run that threw leaves them with the gate, one that returned carries them on its output.
    const gateReport = verifyGate?.rejectedReport() ?? out?.verifyGate;
    const { status, errorMessage, failureCode } = settledOutcome(mapOutcome(out, thrown ?? check?.repairError, task, maxTurns, truncatedDraft, failOnOutputTruncation), check, !truncatedDraft && typeof out?.content === "string" && out.content.length > 0);
    return {
      taskId: task.taskId,
      status,
      ...(deadlineCounters !== undefined ? { ...deadlineCounters } : {}),
      ...(gateReport !== undefined ? { verifyGate: gateReport } : {}),
      output: !truncatedDraft && typeof out?.content === "string" ? out.content : "",
      ...(isJsonObject(out?.metadata?.adversarialVerification)
        ? { verification: out.metadata.adversarialVerification }
        : {}), ...(check !== undefined && check.checks > 0 ? { taskCheck: taskCheckReceipt(check) } : {}),
      // Core's verdict, read as an own field and never recomputed from the receipt here.
      ...(out !== undefined && Object.hasOwn(out, "verificationVerdict") && out.verificationVerdict !== undefined
        ? { verificationVerdict: out.verificationVerdict }
        : {}),
      ...(isJsonObject(out?.metadata?.completionContract)
        ? { completionContract: out.metadata.completionContract }
        : {}),
      ...(isJsonObject(out?.metadata?.completionAudit)
        ? { completionAudit: out.metadata.completionAudit }
        : {}), ...(carriedGoalStack !== undefined ? { goalStack: carriedGoalStack.stack.snapshotState({ sessionId: carriedGoalStack.sessionId }) } : {}),
      // A thinking-only response consumes a turn but has no assistant message to count.
      turns: completedTurns,
      toolCalls: out?.toolResults.length ?? completedToolResults.length,
      toolsUsed: [...new Set((out?.toolResults ?? completedToolResults).map((r) => r.name))],
      toolFailures: (out?.toolResults ?? completedToolResults).filter((r) => r.ok === false).length,
      ...(out !== undefined && (out.contextRot !== undefined || out.reliabilitySignals !== undefined)
        ? {
            diagnostics: {
              rotSignals: (out.contextRot ?? []).map((s) => s.kind as string),
              reliabilityHalts: (out.reliabilitySignals ?? []).filter((s) => s.disposition === "fail_fast").length
            }
          }
        : {}),
      ...(usageOf(out, taskLedger, spent.usage, runMeter) !== undefined ? { usage: usageOf(out, taskLedger, spent.usage, runMeter) as AgentUsage } : {}),
      artifacts: listArtifacts(workdir, task, commandOutputDirOf(sandbox)),
      startedAtMs,
      endedAtMs,
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      ...(failureCode !== undefined ? { failureCode } : {}),
      ...(writeGuard !== undefined ? { writeGuard: writeGuard.report() } : {}),
      // The composition this number was measured on travels WITH the number.
      ...(surface !== undefined ? { surfaceParityAttestation: surface.surfaceParity } : {}),
      ...(surface?.executionComposition !== undefined
        ? { executionCompositionAttestation: surface.executionComposition }
        : {}),
      ...(out !== undefined ? { transcriptRef: out } : {})
    };
    } finally {
      if (resolvedTrajectDb !== undefined) {
        try {
          await resolvedTrajectDb.flushRemote(true);
        } catch {
          // Fail-open: remote TrajectDB flush errors never fail agent runs.
        }
      }
      if (taskOwnsSandboxLifetime) {
        try { await pythonSession?.dispose(); } catch { /* Match core's trusted-side cleanup semantics. */ }
        await disposeUnclaimedSandboxes(executedVerifierSandbox, sandbox);
      }
    }
  };

  const runSingle: AgentRunner = async (task) => {
    const scoped = taskBudget(task);
    return runSingleWithProvider(task, scoped.provider, scoped.ledger);
  };

  // Society mode keeps the same result contract and runner. Each flat-society member's composition
  // attestation records that its temp directory is private, and the society result lists them.
  // "verified" is a distinct proof-gated engine (verified-society.ts), not a config knob on the flat
  // one — routed here rather than inside society.ts to keep each engine a focused, one-concern module.
  const societyConfig = profile.society;
  // A society's result carries `writeGuard` as a single run's does (present only with `writeGuard: true`): the reports of
  // every member and node run it made, summed (mergeWriteGuardReports). `reports` collects them for one society task.
  const withWriteGuard = (societyRunner: (reports: WriteGuardReport[]) => Promise<AgentTaskResult>): Promise<AgentTaskResult> => {
    const reports: WriteGuardReport[] = [];
    return societyRunner(reports).then((result) =>
      profile.writeGuard === true ? { ...result, writeGuard: mergeWriteGuardReports(reports) } : result);
  };
  const reportedTo = (reports: WriteGuardReport[]) => (result: AgentTaskResult): AgentTaskResult => {
    if (result.writeGuard !== undefined) reports.push(result.writeGuard);
    return result;
  };
  const runTask: AgentRunner =
    societyConfig === false
      ? runSingle
      : societyConfig.mode === "verified"
        ? async (task) => withWriteGuard((reports) => {
            const scoped = taskBudget(task);
            return runVerifiedSocietyTask(task, {
              runner: (nodeTask) => runSingleWithProvider(nodeTask, scoped.provider, scoped.ledger, undefined, [], false, "off").then(reportedTo(reports)),
              provider: scoped.provider,
              ...(scoped.ledger !== undefined ? { spendLedger: scoped.ledger } : {}),
              ...(societyConfig.verifiedMaxDepth !== undefined ? { maxDepth: societyConfig.verifiedMaxDepth } : {})
            });
          })
        : async (task) => withWriteGuard((reports) => {
            const scoped = taskBudget(task);
            // `maxModelCalls`: one count of every call the society and its members make, refusing a call past it.
            const team = societyConfig.maxModelCalls === undefined ? undefined : teamCallLimit(scoped.provider, societyConfig.maxModelCalls);
            const teamProvider = team?.provider ?? scoped.provider;
            // A task with no workdir gets ONE task folder, made as a single run makes its own, that its members share (above a width of 1, in core's copies).
            const taskFolder = task.workdir !== undefined || options.sandboxFor !== undefined ? undefined : mkdtempSync(join(options.workdirRoot ?? tmpdir(), "omega-harness-"));
            return runSocietyTask(taskFolder === undefined ? task : { ...task, workdir: taskFolder }, {
              // Members at the same time each work in core's copy of the task's workdir (seeded first); each runs in
              // a local sandbox of its own, whose private temp directory keeps same-named $TMPDIR files apart; a sandbox
              // from `sandboxFor` stays the host's to configure, and may be one container: its members run one at a time.
              runner: (memberTask) => runSingleWithProvider(memberTask, teamProvider, scoped.ledger, "private", [], true, "off").then(reportedTo(reports)),
              memberRunner: (memberTask, memberTools) => runSingleWithProvider(memberTask, teamProvider, scoped.ledger, "private", memberTools, true, "off").then(reportedTo(reports)),
              provider: teamProvider,
              ...(scoped.ledger !== undefined ? { spendLedger: scoped.ledger } : {}),
              ...(team !== undefined ? { modelCalls: team.calls, modelCallRefused: team.refused } : {}),
              config: societyConfig,
              // The result's `societyOwnUsage`, and the turns a member's share is taken from when the task sets none.
              societyOwnUsage: true,
              defaultMaxTurns: profile.maxTurns,
              ...(options.sandboxFor !== undefined ? { membersShareWorkspace: true } : {}), ...(taskFolder !== undefined && options.workdirRoot === undefined ? { taskFolderMadeByRun: true } : {})
            });
          });

  return {
    runTask: refusingInvalidTurnLimit(runTask),
    profile,
    modelId,
    composition: composition.provenance,
    ...(resolvedTrajectDb !== undefined ? { trajectDb: resolvedTrajectDb } : {})
  };
}

function profileUsesExecutedSpec(profile: HarnessProfile): boolean {
  return declaredExecutedVerificationIsolationPolicy(profile) !== undefined;
}

function resolveExecutedVerificationIdentity(
  profile: HarnessProfile,
  options: CreateHarnessAgentOptions
): HarnessExecutedVerificationIdentity {
  // The profile DECLARES the posture (see `ExecutedSpecAdversarialVerifyConfig.isolationUnavailable`).
  // This used to read `profile.id === ALPHA_PARITY_PROFILE_ID ? "block" : ... ?? "abstain"`, so any
  // profile that was not literally named `alpha-parity-v1` fell open to `abstain`.
  const isolationUnavailable = assertDeclaredExecutedVerificationIsolationPolicy(
    profile,
    options.executedVerificationIsolationPolicy
  );
  if (isolationUnavailable === undefined) {
    return { isolationUnavailable: "not-applicable", verifierImplementationId: "not-applicable" };
  }
  const hasVerifierHost = options.executedVerifierSandboxFor !== undefined;
  const implementationId = !hasVerifierHost
    ? OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
    : OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED;
  return { isolationUnavailable, verifierImplementationId: implementationId };
}

function executedVerificationPreflightResult(
  task: AgentTaskInput,
  workdir: string,
  startedAtMs: number,
  error: { readonly reason: string; readonly message?: string }
): AgentTaskResult {
  return {
    taskId: task.taskId,
    status: "failed",
    output: "",
    turns: 0,
    toolCalls: 0,
    toolsUsed: [],
    toolFailures: 0,
    artifacts: listArtifacts(workdir, task),
    startedAtMs,
    endedAtMs: Date.now(),
    error: error.message ?? "isolated executed verification is inconclusive",
    preflight: {
      stage: "executed_verification",
      status: "inconclusive",
      code: "omega-agent-harness-executed-verification-preflight/v1",
      reason: error.reason
    }
  };
}

function failedPreflightResult(
  task: AgentTaskInput,
  workdir: string,
  startedAtMs: number,
  error: unknown
): AgentTaskResult {
  return {
    taskId: task.taskId,
    status: "failed",
    output: "",
    turns: 0,
    toolCalls: 0,
    toolsUsed: [],
    toolFailures: 0,
    artifacts: listArtifacts(workdir, task),
    startedAtMs,
    endedAtMs: Date.now(),
    error: `executed verifier preflight failed: ${error instanceof Error ? error.message : String(error)}`
  };
}

async function disposeUnclaimedSandboxes(
  ...sandboxes: readonly (Sandbox | undefined)[]
): Promise<boolean> {
  let failed = false;
  const seen = new Set<Sandbox>();
  for (const sandbox of sandboxes) {
    if (sandbox === undefined || seen.has(sandbox)) continue;
    seen.add(sandbox);
    try {
      await sandbox.dispose?.();
    } catch {
      failed = true;
    }
  }
  return failed;
}

function failedSetupResult(
  task: AgentTaskInput,
  startedAtMs: number,
  error: string
): AgentTaskResult {
  return {
    taskId: task.taskId,
    status: "failed",
    output: "",
    turns: 0,
    toolCalls: 0,
    toolsUsed: [],
    toolFailures: 0,
    artifacts: [],
    startedAtMs,
    endedAtMs: Date.now(),
    error
  };
}

/** Mechanical loop-outcome mapping (audited semantics — see module header). */
function mapOutcome(
  out: RunOutput | undefined,
  thrown: unknown,
  task: AgentTaskInput,
  maxTurns: number,
  truncatedDraft: boolean,
  failOnOutputTruncation = false
): { status: AgentTaskStatus; errorMessage?: string; failureCode?: string } {
  // Abort wins over every other reading: whether the runtime threw or the loop limped to an empty
  // terminal state, a caller-aborted attempt is CANCELED (the bench timeout), never a budget verdict.
  if (task.signal?.aborted === true) {
    return { status: "canceled", errorMessage: `aborted: ${abortReason(task.signal)}`, failureCode: "aborted" };
  }
  if (thrown !== undefined) {
    if (thrown instanceof OmegaSpendBudgetExceededError) {
      // teamCallLimit's refusal is the only spend-budget error that is a model-call cap.
      return { status: "budget_exhausted", errorMessage: thrown.message,
        failureCode: thrown.message.startsWith("Team model-call limit") ? "model_call_limit" : "spend_budget" };
    }
    if (failOnOutputTruncation && thrown instanceof OmegaFinalResponseRequiredError && thrown.reason === "output_truncated") {
      return { status: "failed", errorMessage: "output truncated before a terminal answer", failureCode: "no_terminal_answer" };
    }
    if (thrown instanceof OmegaFinalResponseRequiredError &&
        (thrown.turn >= maxTurns || (thrown.reason === "output_truncated" && thrown.turn === maxTurns - 1))) {
      return { status: "budget_exhausted", errorMessage: thrown.message, failureCode: "turn_budget" };
    }
    return { status: "failed", errorMessage: thrown instanceof Error ? thrown.message : String(thrown),
      failureCode: failureCodeOfThrown(thrown) };
  }
  if (out === undefined) return { status: "failed", errorMessage: "runtime returned no output", failureCode: "no_terminal_answer" };
  if (truncatedDraft) return { status: "failed", errorMessage: "output truncated before a terminal answer", failureCode: "no_terminal_answer" };
  const content = typeof out.content === "string" ? out.content : "";
  if (content.length > 0 && out.decline?.kind !== "content_blocked") return { status: "completed" };
  // The provider can decline even the extra turn-limit finalization request.
  if (out.decline !== undefined) return { status: "failed", errorMessage: `provider declined: ${out.decline.providerReason}`, failureCode: "provider_declined" };
  if (out.stopReason === "turn_limit") {
    return { status: "budget_exhausted", errorMessage: `turn budget exhausted (${maxTurns} turns, no terminal answer)`, failureCode: "turn_budget" };
  }
  return { status: "failed", errorMessage: "loop ended without a terminal answer", failureCode: "no_terminal_answer" };
}

/** A value-free code for a thrown error: the typed run limits by their code, anything else by constructor name only. */
function failureCodeOfThrown(thrown: unknown): string {
  if (thrown instanceof OmegaRunLimitExceededError) {
    if (thrown.code === "OMEGA_TURN_LIMIT") return "turn_budget";
    if (thrown.code === "OMEGA_MODEL_CALL_LIMIT") return "model_call_limit";
  }
  // The runtime's own refusal to accept a turn that produced no final response (empty, thinking-only, malformed).
  if (thrown instanceof OmegaFinalResponseRequiredError) return "no_terminal_answer";
  const name = thrown instanceof Error ? thrown.constructor?.name : undefined;
  return `runtime_error:${typeof name === "string" && /^[A-Za-z0-9_$]{1,80}$/.test(name) ? name : "unknown"}`;
}

function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function usageOf(out: RunOutput | undefined, ledger?: OmegaSpendBudgetLedger, spent?: RunOutput["usage"], runMeter?: { readonly usage: () => RunOutput["usage"] }): AgentUsage | undefined {
  if (ledger !== undefined && runMeter === undefined) {
    const spend = ledger.snapshot();
    return {
      inputTokens: spend.inputTokens,
      outputTokens: spend.outputTokens,
      totalTokens: spend.totalTokens,
      costUsd: spend.usd
    };
  }
  // A flat-society member run: the sum its meter took of every call of the run, its organs' (a skeptic's) included. No meter,
  // or no usage reported through it: core's own total for the run when it returned one; a run core rejected: the replies it received.
  const usage = runMeter?.usage() ?? (out !== undefined ? out.usage : spent);
  if (usage === undefined) return undefined;
  const inputTokens = usage.inputTokens ?? 0;
  // Internal reasoning tokens are generated and billed at the output rate; AgentUsage has no separate
  // reasoning dimension, so they report as output rather than vanishing from the run's totals.
  const outputTokens = (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0);
  return {
    inputTokens,
    outputTokens,
    totalTokens: usage.totalTokens ?? inputTokens + outputTokens,
    ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {})
  };
}

/**
 * Shallow post-run workspace listing (relative paths only) — evidence of what the agent left behind. Command output
 * the tools saved because it was too long to show (`toolOutputDir`, a root-relative folder) is their scratch, not the
 * agent's work, so it is not listed.
 */
function listArtifacts(workdir: string, task: AgentTaskInput, toolOutputDir = COMMAND_OUTPUT_SPILL_DIR): { path: string }[] {
  const seeded = new Set((task.seedFiles ?? []).map((f) => f.path));
  const out: { path: string }[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(join(workdir, dir), { withFileTypes: true });
    } catch {
      return; // workdir may be container-side (TB2) or already disposed — no listing is honest
    }
    for (const entry of entries) {
      if (out.length >= 200) return;
      const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      if (rel === toolOutputDir) continue;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (!seeded.has(rel)) out.push({ path: rel });
    }
  };
  walk(".", "");
  return out;
}

function abortReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason.message;
  return typeof reason === "string" ? reason : "signal aborted";
}

/** The temp-directory mode of a sandbox the harness built (a `LocalSandbox`), as the sandbox itself reports it. */
function harnessTempDirectory(sandbox: Sandbox): SandboxTempDirectoryMode | undefined {
  return sandbox instanceof LocalSandbox ? sandbox.describeTempDirectory().mode : undefined;
}

/**
 * A task whose `maxTurns` is set but is not a positive safe integer resolves `failed` with the reason, before
 * any workspace, sandbox or model call. 0 and a negative number ended `budget_exhausted` with no model call,
 * and NaN or a fraction ran as they came (audit L01-F5).
 */
function refusingInvalidTurnLimit(runTask: AgentRunner): AgentRunner {
  return async (task) => {
    const value: unknown = task.maxTurns;
    if (value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value > 0)) return runTask(task);
    const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
    return failedSetupResult(task, Date.now(), `maxTurns must be a positive safe integer, got ${shown}.`);
  };
}

/**
 * The usage of every model reply a run receives, summed as core sums `RunOutput.usage` (runtime.ts:2025-2035). A run
 * core rejects at its abort or deadline returns no output, so its result reads its usage here. Only replies of the
 * run's own loop reach this hook (`onModelResponse`); model calls an organ makes (memory selection, an injected skeptic,
 * a pre-write check) do not, so with those organs on, a rejected run reports less than core's own total would be.
 */
function responseUsageTally(): { add(usage: RunOutput["usage"]): void; readonly usage: RunOutput["usage"] } {
  const sum: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number; totalTokens?: number; costUsd?: number } = {};
  return {
    add(usage) {
      if (usage === undefined) return;
      if (usage.inputTokens !== undefined) sum.inputTokens = (sum.inputTokens ?? 0) + usage.inputTokens;
      if (usage.outputTokens !== undefined) sum.outputTokens = (sum.outputTokens ?? 0) + usage.outputTokens;
      if (usage.reasoningTokens !== undefined) sum.reasoningTokens = (sum.reasoningTokens ?? 0) + usage.reasoningTokens;
      const reported = usage.inputTokens !== undefined || usage.outputTokens !== undefined || usage.reasoningTokens !== undefined;
      const callTotal = usage.totalTokens ?? (reported ? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0) : undefined);
      if (callTotal !== undefined) sum.totalTokens = (sum.totalTokens ?? 0) + callTotal;
      if (usage.costUsd !== undefined) sum.costUsd = (sum.costUsd ?? 0) + usage.costUsd;
    },
    get usage() {
      return Object.keys(sum).length > 0 ? { ...sum } : undefined;
    }
  };
}

/**
 * A society's team-wide model-call limit (`SocietyConfig.maxModelCalls`): `provider`, counting every call the team sends through
 * it and refusing one once `limit` have been sent, before it is sent, with the spend budget's own error (the member that asked
 * ends `budget_exhausted`; `refused` then says so). A refused call is not counted. Other properties read through, as model-call-labels.ts layers.
 */
function teamCallLimit(provider: ModelProvider, limit: number): { readonly provider: ModelProvider; readonly calls: () => number; readonly refused: () => boolean } {
  let calls = 0, refused = false;
  const admit = (): void => {
    if (calls >= limit) {
      refused = true;
      throw new OmegaSpendBudgetExceededError({ status: "block", reason: `Team model-call limit ${limit} reached: call refused before it was sent.` });
    }
    calls += 1;
  };
  async function* admitted(request: ModelRequest) {
    admit();
    yield* provider.stream!(request);
  }
  const limited = keepInternalCallsOnGenerate(provider, Object.create(provider, {
    generate: {
      value: async (request: ModelRequest) => {
        admit();
        return provider.generate(request);
      }
    },
    ...(provider.stream !== undefined ? { stream: { value: admitted } } : {})
  }) as ModelProvider);
  return { provider: limited, calls: () => calls, refused: () => refused };
}

/**
 * A flat-society member run's meter: a layer over `provider` that sums the usage of every reply sent through it, as
 * `responseUsageTally` sums them: the run's own loop and each organ that calls the model (a skeptic reviewing the answer)
 * alike. Layered as society.ts's `meterSocietyCalls`: every other property is read through to `provider`, so core sees
 * the same id, declarations and spend-ledger binding. Over a composite (retry, failover) whose physical map a spend
 * budget or a review projection may follow, the meter declares that map too, as createInternalReviewModelProvider
 * (core's metacognition-port.ts) does: the provider rebuilt through it is metered again, into the same sum, and the
 * meter it replaces is not called. Over any other provider it declares none: no map is followed through it, as none
 * was through `provider`. It only reads replies: no request it passes on and no charge changes.
 */
function meterRunCalls(provider: ModelProvider, tally = responseUsageTally()): { readonly provider: ModelProvider; readonly usage: () => RunOutput["usage"] } {
  async function* tallied(events: ReturnType<NonNullable<ModelProvider["stream"]>>) {
    for await (const event of events) {
      if (event.kind === "model.stream.completed") tally.add(event.response?.usage);
      yield event;
    }
  }
  const mapPhysical = physicalMapOf(provider);
  const metered = keepInternalCallsOnGenerate(provider, Object.create(provider, {
    ...(mapPhysical !== undefined
      ? { [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: { value: (map: ModelProviderPhysicalMapper) => meterRunCalls(mapPhysical(map), tally).provider } }
      : {}),
    generate: {
      value: async (request: ModelRequest) => {
        const response = await provider.generate(request);
        tally.add(response.usage);
        return response;
      }
    },
    ...(provider.stream !== undefined ? { stream: { value: (request: ModelRequest) => tallied(provider.stream!(request)) } } : {})
  }) as ModelProvider);
  return { provider: metered, usage: () => tally.usage };
}

/**
 * `provider`'s physical map when the layer that declares it is reached through layers that override neither `generate`
 * nor `stream`, the rule core follows a map by (model-provider-physical-map.ts); undefined when there is none, or when
 * such a layer (the team's call limit) sits above it and is itself the physical provider.
 */
function physicalMapOf(provider: ModelProvider): ((map: ModelProviderPhysicalMapper) => ModelProvider) | undefined {
  for (let layer: object | null = provider; layer !== null; layer = Object.getPrototypeOf(layer) as object | null) {
    if (Object.hasOwn(layer, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP)) return provider[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP];
    if (Object.hasOwn(layer, "generate") || Object.hasOwn(layer, "stream")) return undefined;
  }
  return undefined;
}

// Imported last so the lines above keep the numbers the docs cite: the 900 s model-call idle limit this file's own
// provider resolution passes on long-horizon profiles (an injected provider keeps its own).
import { longHorizonModelIdleOptions } from "./long-horizon-model-idle.js";
import type { OmegaAgentSkillsOptions } from "../agents/extension-types.js";
import { loadSkills, type ResolvedSkills } from "../agents/skills.js";

/** The agent-spec marker core reads for "no provider web_search" (core agent-tool-allowlist.ts NO_WEB_SEARCH_SERVER_TOOL; a registry symbol, not an export). */
const NO_WEB_SEARCH_SERVER_TOOL = Symbol.for("omega.agent.noWebSearchServerTool");

/** Core's deadline options from the task, each only when the task sets it. */
function deadlineRunOptions(task: AgentTaskInput): Pick<AgentTaskInput, "deadline" | "deadlineFinishNudge"> {
  return {
    ...(task.deadline !== undefined ? { deadline: task.deadline } : {}),
    ...(task.deadlineFinishNudge !== undefined ? { deadlineFinishNudge: task.deadlineFinishNudge } : {})
  };
}

// ── A task's own completion check (`AgentTaskInput.completionCheck`) ──────────────────────────────────────────────────────
//
// The check judges the run's answer, and also an empty final reply: core's OmegaFinalResponseRequiredError ("empty_response")
// before the turn limit, which ends the run failed whatever the agent wrote before it. It is given the answer ("" for an empty
// reply), the task's workdir and the task's signal. A check that does not pass sends the agent back ONCE: a second run on the
// same controller, with the same run options, whose history is the first run's transcript (its output's messages or, when it
// threw, the transcript core committed last) and whose input is one message carrying the check's reason. The check then
// judges that run's answer, and its verdict on the run that ended the attempt decides the outcome (`settledOutcome`). A check
// that throws, or returns anything but `passed: true`, has not passed. Every answer core's mapping would complete is
// judged (a refusal with text too); a canceled or budget-exhausted run, a content-blocked reply and a capped draft the run
// fails on are not. No repair run is made when the first run had an isolated verifier attempt (it claimed the one the host
// gave), when core disposes a host sandbox (`sandboxFor`) after the first run, when an empty reply left no committed
// transcript, when the task was aborted, or when the task's `deadline` has passed; the first verdict then decides. The
// repair run keeps the first run's deadline (as an absolute time; its 90% mark falls in the time left) and counts
// its own deadline figures, which are added to the first run's (the finish message counts once). A harness-built local
// sandbox stays usable after core disposes it; the repair run's commands get a new private $TMPDIR. The attempt's evidence
// keeps both runs: their tool results (collected as they settle, so an empty final reply does not lose them), turns and
// usage (every field core reports, cache tokens included), and, when the repair run ends in an empty final reply the check
// judged, or in an error the check could not judge, the first run's answer and transcript; such an error is the attempt's
// outcome when it is a cancel, a budget stop or a failure, and the check's failed verdict otherwise.

/** What the repair run's one message starts with; the check's reason follows it. */
const TASK_CHECK_REPAIR = "[TASK-CHECK] The task's completion check did not pass";
/** The result's `failureCode` when the task's check decided a failed attempt. */
const TASK_CHECK_FAILED_CODE = "task_check_failed";

/** One attempt's check: what it judges with, and what it has said so far. */
interface TaskCheckState {
  readonly check: AgentTaskCompletionCheck;
  readonly workdir: string;
  readonly maxTurns: number;
  readonly signal: AbortSignal;
  readonly repairable: boolean;
  /** The run fails on a capped draft (`failOnOutputTruncation`), so such a draft is not judged. */
  readonly failsOnTruncation: boolean;
  checks: number;
  repairs: number;
  verdict: AgentTaskCompletionVerdict | undefined;
  /** The last verdict judged the run that ended the attempt (false while a repair run has not been judged). */
  judgedLast: boolean;
  /** What the repair run threw when the check could not judge it and the first run's output was kept (`checkedRun`). */
  repairError: unknown;
}

/** A run's deadline figures (`AgentTaskResult.deadlineNudgeFired`), as core fills them. */
interface DeadlineCounts {
  deadlineNudgeFired: number;
}

/** What the repair run is started with: its input and history, the turns and usage already counted, and the task it runs. */
interface TaskCheckRepair {
  readonly input: string;
  readonly history: RunOutput["messages"];
  /** The turns the first run took, so the attempt's turn count goes on from them. */
  readonly turnBase: number;
  /** The model replies of the repair run alone. */
  readonly spent: ReturnType<typeof responseUsageTally>;
  /** The task, with its `deadline` at the absolute time the first run's deadline falls on. */
  readonly task: AgentTaskInput;
  /** The repair run's own deadline figures (core sets them to 0 when a run starts), when the task has a deadline. */
  readonly deadlineCounters?: DeadlineCounts;
}

/** What the attempt has seen as its runs went: the task, the tool results as they settled, the last transcript, the turns and the usage. */
interface TaskCheckEvidence {
  readonly task: AgentTaskInput;
  readonly toolResults: readonly RunOutput["toolResults"][number][];
  readonly transcript: () => RunOutput["messages"] | undefined;
  readonly turns: () => number;
  /** The usage of every model reply so far (`responseUsageTally`): the first run's, when it threw before a repair run. */
  readonly spent: () => RunOutput["usage"];
  /** The attempt's deadline figures, when the task has a deadline; the repair run's are added to them. */
  readonly counters?: DeadlineCounts;
}

/** One way a run ends: its output, or what it threw. */
type TaskRunEnding = { readonly out: RunOutput } | { readonly error: unknown };

function taskCheckFor(task: AgentTaskInput, workdir: string, maxTurns: number, repairable: boolean, failsOnTruncation: boolean): TaskCheckState | undefined {
  if (task.completionCheck === undefined) return undefined;
  return {
    check: task.completionCheck,
    workdir,
    maxTurns,
    signal: task.signal ?? new AbortController().signal,
    repairable,
    failsOnTruncation,
    checks: 0,
    repairs: 0,
    verdict: undefined,
    judgedLast: false,
    repairError: undefined
  };
}

/** A run's answer as the result's `output` reads it. */
function taskAnswerOf(out: RunOutput): string {
  return typeof out.content === "string" ? out.content : "";
}

/** The run ended in an answer the check may judge: an output with text, or an empty final reply before the turn limit. */
function taskCheckJudges(state: TaskCheckState, ended: TaskRunEnding): boolean {
  if (state.signal.aborted) return false;
  if ("out" in ended) {
    // What `mapOutcome` completes: text, unless the provider blocked the content; a capped draft the run fails on is not.
    return taskAnswerOf(ended.out).length > 0 && ended.out.decline?.kind !== "content_blocked" && !(state.failsOnTruncation && ended.out.outputTruncation !== undefined);
  }
  return ended.error instanceof OmegaFinalResponseRequiredError && ended.error.reason === "empty_response" && ended.error.turn < state.maxTurns;
}

async function askTaskCheck(state: TaskCheckState, answer: string): Promise<void> {
  state.checks += 1;
  let verdict: AgentTaskCompletionVerdict;
  try {
    const result: unknown = await state.check({ answer, workdir: state.workdir, signal: state.signal });
    const reason = isJsonObject(result) && typeof result.reason === "string" && result.reason.length > 0 ? result.reason : undefined;
    verdict = isJsonObject(result) && result.passed === true ? { passed: true } : { passed: false, ...(reason !== undefined ? { reason } : {}) };
  } catch (error) {
    verdict = { passed: false, reason: `the check threw: ${error instanceof Error ? error.message : String(error)}` };
  }
  state.verdict = verdict;
  state.judgedLast = true;
}

/** The run's output, or what it threw. */
function taskRunOutput(ended: TaskRunEnding): RunOutput {
  if ("error" in ended) throw ended.error;
  return ended.out;
}

/** The task with its `deadline` as the absolute time the first run's falls on, and whether that time has passed. */
function repairDeadline(task: AgentTaskInput, firstStartedAtMs: number): { readonly task: AgentTaskInput; readonly passed: boolean } {
  const deadline = task.deadline;
  if (deadline === undefined) return { task, passed: false };
  const now = deadline.now ?? Date.now;
  const at = deadline.at !== undefined ? deadline.at : firstStartedAtMs + deadline.inMs;
  return { task: { ...task, deadline: { at, ...(deadline.now !== undefined ? { now: deadline.now } : {}) } }, passed: now() >= at };
}

/**
 * The attempt's run under the task's check: the first run, the check on its ending, and the one repair run when it did not
 * pass. Without a check it is the first run's own ending. A repair run's output carries both runs' tool results and usage,
 * and its messages hold both transcripts.
 */
async function checkedRun(
  state: TaskCheckState | undefined,
  run: (repair?: TaskCheckRepair) => Promise<RunOutput>,
  seen: TaskCheckEvidence
): Promise<RunOutput> {
  if (state === undefined) return run();
  const firstStartedAtMs = (seen.task.deadline?.now ?? Date.now)(); // On the deadline's own clock, which `repairDeadline` reads.
  let first: TaskRunEnding;
  try {
    first = { out: await run() };
  } catch (error) {
    first = { error };
  }
  if (!taskCheckJudges(state, first)) return taskRunOutput(first);
  await askTaskCheck(state, "out" in first ? taskAnswerOf(first.out) : "");
  const history = "out" in first ? first.out.messages : seen.transcript(), verdict = state.verdict, deadline = repairDeadline(seen.task, firstStartedAtMs);
  if (verdict === undefined || verdict.passed || !state.repairable || history === undefined || state.signal.aborted || deadline.passed) return taskRunOutput(first);
  // The first run's tool results: its output's, or, when it threw, those that settled before the repair run.
  const settledBefore = seen.toolResults.length, firstResults = "out" in first ? first.out.toolResults : seen.toolResults.slice(0, settledBefore);
  const firstUsage = "out" in first ? first.out.usage : seen.spent();
  state.repairs += 1;
  state.judgedLast = false;
  // The run's own system prompt is first in its transcript, and the repair run starts with its own.
  const carried = history[0]?.role === "system" ? history.slice(1) : [...history];
  const repair: TaskCheckRepair = {
    input: `${TASK_CHECK_REPAIR}${verdict.reason !== undefined ? `: ${verdict.reason}` : "."}\nContinue the task so that the check passes, then give your final answer.`,
    history: carried,
    turnBase: seen.turns(),
    spent: responseUsageTally(),
    task: deadline.task,
    ...(seen.counters !== undefined ? { deadlineCounters: { deadlineNudgeFired: 0 } } : {})
  };
  // The transcript core committed before the repair run: one the repair run commits replaces it (`seen.transcript`).
  const transcriptBefore = seen.transcript();
  let repaired: TaskRunEnding;
  try {
    repaired = { out: await run(repair) };
  } catch (error) {
    repaired = { error };
  }
  if (seen.counters !== undefined && repair.deadlineCounters !== undefined) {
    seen.counters.deadlineNudgeFired = Math.max(seen.counters.deadlineNudgeFired, repair.deadlineCounters.deadlineNudgeFired);
  }
  if (taskCheckJudges(state, repaired)) await askTaskCheck(state, "out" in repaired ? taskAnswerOf(repaired.out) : "");
  if ("error" in repaired) {
    // The repair run threw. When the first run returned output, the attempt keeps its answer and evidence, with the repair
    // run's tool results and replies added, and its transcript is the one the repair run committed last: the first run's,
    // the check's message and the repair run's turns (the first run's alone when the repair run committed none). The
    // check's verdict decides when it judged that ending (an empty final reply); otherwise the error is the attempt's
    // outcome (`repairError`, which `mapOutcome` reads). With no first output the error stands as the attempt's.
    if (!("out" in first)) throw repaired.error;
    if (!state.judgedLast) state.repairError = repaired.error;
    const usage = summedUsage(firstUsage, repair.spent.usage), after = seen.transcript();
    const repairTranscript = after !== undefined && after !== transcriptBefore ? after : undefined;
    return {
      ...first.out,
      ...(repairTranscript !== undefined ? { messages: [...repairTranscript] } : {}),
      toolResults: [...first.out.toolResults, ...seen.toolResults.slice(settledBefore)],
      ...(usage !== undefined ? { usage } : {})
    };
  }
  const usage = summedUsage(firstUsage, repaired.out.usage);
  return {
    ...repaired.out,
    toolResults: [...firstResults, ...repaired.out.toolResults],
    ...(usage !== undefined ? { usage } : {})
  };
}

/** Two runs' usage summed field by field: every count core reports (cache tokens too), each only when either run has it. */
function summedUsage(first: RunOutput["usage"], second: RunOutput["usage"]): RunOutput["usage"] {
  if (first === undefined || second === undefined) return first ?? second;
  const sum: Record<string, number> = {};
  for (const usage of [first, second]) {
    for (const [field, value] of Object.entries(usage)) if (typeof value === "number") sum[field] = (sum[field] ?? 0) + value;
  }
  return sum as RunOutput["usage"];
}

/**
 * The attempt's status after core's mapping (`mapOutcome`). A canceled or budget-exhausted attempt keeps it. When the task's
 * check judged the run that ended the attempt, its verdict decides: passed is completed, also over a model skeptic's
 * `refuted` receipt, which stays on the result; not passed is failed, with one sentence that gives the check's reason and
 * what to do next, and `failureCode` `task_check_failed`. Otherwise the mapping stands.
 */
function settledOutcome(
  mapped: { status: AgentTaskStatus; errorMessage?: string; failureCode?: string },
  state: TaskCheckState | undefined,
  answerKept: boolean
): { status: AgentTaskStatus; errorMessage?: string; failureCode?: string } {
  if (mapped.status === "canceled" || mapped.status === "budget_exhausted") return mapped;
  if (state?.verdict === undefined) return mapped;
  // The repair run ended in a way the check did not judge: an outcome core's mapping calls completed does not stand over the
  // failed verdict that sent the agent back.
  if (!state.judgedLast && mapped.status !== "completed") return mapped;
  if (state.judgedLast && state.verdict.passed) return { status: "completed" };
  const head = state.repairs > 0
    ? `The task's completion check did not pass after the agent was sent back once${state.verdict.reason !== undefined ? " with its reason" : ""}`
    : "The task's completion check did not pass";
  const reason = state.verdict.reason !== undefined ? `: ${asSentence(state.verdict.reason)}` : ", and it gave no reason.";
  const next = answerKept ? "The answer is kept in output; fix what the check reports, then run the task again." : "Fix what the check reports, then run the task again.";
  return { status: "failed", errorMessage: `${head}${reason} ${next}`, failureCode: TASK_CHECK_FAILED_CODE };
}

/** The result's `taskCheck`: how often the check ran, whether the agent was sent back, and the last verdict. */
function taskCheckReceipt(state: TaskCheckState): AgentTaskCheckReceipt {
  return {
    status: state.verdict?.passed === true ? "passed" : "failed",
    checks: state.checks,
    repairs: state.repairs,
    ...(state.verdict?.passed === false && state.verdict.reason !== undefined ? { reason: state.verdict.reason } : {})
  };
}

/** Text that ends as a sentence: with its own closing mark, or a full stop. */
function asSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * The gate with the profile's reminder budget (`HarnessProfile.verifyGateMaxNudges`) set as the core policy's
 * `maxNudges`; a profile without a budget gets the gate as built, so core keeps its single reminder. Core checks the range.
 */
function withVerifyGateBudget<T extends object>(gate: T, maxNudges: number | undefined): T {
  return maxNudges === undefined ? gate : Object.assign(gate, { maxNudges });
}
