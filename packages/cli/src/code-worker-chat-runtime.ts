import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  LocalSandbox,
  ProviderRegistry,
  RuntimeContextManager,
  RuntimeCuriosity,
  RuntimePressure,
  RuntimeToolSkill,
  ToolRegistry,
  createEmbodimentProfile,
  createEmbodiedToolLoop,
  createRelevanceJudgeFromProvider,
  createChunkerFromProvider,
  createMetacognitionFromProvider,
  createBriefSynthesizerFromProvider,
  createLocalUnifiedMind,
  createContextRotDetector,
  createModelAdversarialVerifier,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  createRetryingModelProvider,
  createCanonicalAgentController,
  createId,
  isTransientModelError,
  isRefusedModelRequest,
  knownSurfaceFact,
  resolveModelTransportRetryPolicy,
  unknownSurfaceFact,
  OMEGA_MODEL_RETRY_PROTOCOL,
  OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
  appendCompletionInstructions,
  traceEvent,
  defaultMemoryWriteConflictPolicy,
  failureMemoryFromToolResult,
  recordOperationalLesson,
  projectModelRequestForProviderToolResultMedia,
  type AgentSpec,
  type OmegaSpendBudgetPolicy,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelTransportRetryPolicy,
  type RunInput,
  type RunOutput,
  type SandboxFactory,
  type SurfaceParityAttestation,
  type ToolApprovalDecision, type ToolApprovalHandler, type RuntimeContext,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolResult,
  type TraceEvent,
  teeWithDefaultTraceEgress
} from "@omega/core";
import { directoryTrustAutoApprovalGate } from "./chat/directory-trust.js"; import { forgeCallsByName, reducedRunStopFor } from "./chat/reduced-run-stop.js"; import { omegaToolCallEnv } from "./chat/tool-call-ancestry.js";
import {
  firstApprovalRequirement, RE_DECIDE_WITH_OMEGA_CHAT, reducedForgeApprovalRequirement, reducedNetworkApprovalRequirement, reducedTrustSessionNotice,
  unattendedReducedTrustDecision, type ForgeToolMembership
} from "./chat/unattended-trust-gate.js";
import {
  buildGovernance,
  assertAlphaParityReceipt,
  assertAlphaParityOfficialGraderHandoff,
  createAlphaParityOfficialGraderHandoffRecorder,
  createAlphaParityReleaseAttempt,
  createAlphaParityReleaseAgent,
  createAlphaParityRuntimeComposition,
  type AgentTaskResult,
  type AlphaParityOfficialGraderHandoff,
  type AlphaRuntimeCompositionReference
} from "@omega/agent-harness/agent";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  claimTerminalBenchOfficialHarborRuntimeCapability,
  registerTerminalTools,
  TerminalBenchDockerExecSandbox,
  type TerminalBenchOfficialHarborRuntimeCapability,
} from "@omega/bench";
import type { OmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import {
  registerCodeWorkerSupervisorTool,
  type PreparedCodeWorkerMailboxBridge
} from "./code-worker-mailbox-bridge.js";
import type { DelegatedWorkMailboxWorkerControlResponderProfile } from "./delegated-work-mailbox-control.js";
import { buildEmbodimentProfile } from "./code-worker-embodiment.js";
import { codeWorkerSpendPolicy, readCodeWorkerSpendFlags } from "./code-worker-spend-argv.js";
import {
  attestCodeWorkerSurface,
  codeWorkerChatOrganProfileId,
  codeWorkerSandboxRestrictions
} from "./code-worker-surface-attestation.js";
import { brownoutReason, isVendorBrownout } from "./chat/durable-turn.js";
import { chatForgeGovernedRequested } from "./chat/forge-governed-wiring.js";
import { defaultCodeWorkerApprovalTerminal, retainCodeWorkerAnswerReader } from "./code-worker-answer-reader.js";
import { buildCodeWorkerToolForge } from "./code-worker-tool-forge.js";
import type { CodeWorkerApprovalTerminal } from "./code-worker-forged-tool-approval.js";
import {
  resolveTerminalBenchReleasePolicy
} from "./terminal-bench-release-policy.js";
import { verifiedCodeWorkerReleaseProviderRoute } from "./code-worker-provider-setup.js";
import {
  TuiReleaseRuntimeObservationLedger,
  instrumentTuiReleaseProviderOperations,
  type TuiReleaseRuntimeObservation,
} from "./chat/tui/release-runtime-observation.js";
import { writeTuiAgentParityEvidence } from "./chat/tui/agent-parity-evidence.js";

export const DEFAULT_CODE_WORKER_COMMAND_APPROVAL_POLICY = {
  autoApproveMaxRisk: "moderate",
  requireApprovalFor: ["git push", "rm -rf", "sudo", "curl *|*sh", "wget *|*sh"]
} as const;

const MAX_NODE_TIMEOUT_MS = 2_147_483_647;

export interface RunCodeWorkerChatRuntimeInput {
  readonly args: readonly string[];
  readonly task: string;
  readonly sandboxRoot: string;
  readonly provider: ModelProvider;
  readonly agent: AgentSpec;
  readonly profile?: OmegaTerminalWorkerProfile;
  readonly mailboxBridgeRunSessionId?: string;
  readonly preparedMailboxBridge?: PreparedCodeWorkerMailboxBridge;
  readonly workerControlResponder?: DelegatedWorkMailboxWorkerControlResponderProfile;
  readonly signal?: AbortSignal;
  /** Injectable only for deterministic policy tests and command-level environment isolation. */
  readonly env?: NodeJS.ProcessEnv;
  readonly sandboxFactory?: SandboxFactory;
  /** Required for alpha attestation when the selected sandbox is supplied through an opaque factory. */
  readonly sandboxKind?: string;
  /**
   * Execution-bound authority for an official Terminal-Bench alpha run. This permits only the
   * typed source-dependency abstention to defer to Harbor's independent grader.
   */
  readonly officialGraderAuthority?: typeof OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY;
  /** Package-issued, single-use authority for the exact live Harbor task container. */
  readonly officialHarborRuntimeCapability?: TerminalBenchOfficialHarborRuntimeCapability;
  /**
   * Where the --forge-governed approval prompt reads and writes (it asks only when both are TTYs). Defaults to
   * `process.stdin` and `process.stdout`; injectable for tests.
   */
  readonly terminal?: CodeWorkerApprovalTerminal;
}

export interface RunCodeWorkerChatRuntimeResult {
  readonly output: RunOutput;
  readonly traceEvents: readonly TraceEvent[];
  /** Runtime-only evidence from a completed harness task. Never populated by static composition. */
  readonly agentTaskResult?: Pick<
    AgentTaskResult,
    | "status"
    | "alphaParityReceipt"
    | "alphaParityExecutionAttestation"
    | "alphaParityOfficialGraderHandoff"
  >;
  /** Static comparison metadata only; it cannot be archived as a run proof. */
  readonly alphaParityCompositionReference?: AlphaRuntimeCompositionReference;
  /** Direct physical provider and terminal-tool receipts from the same strict harness run. */
  readonly runtimeObservation?: TuiReleaseRuntimeObservation;
  /** Effective loop limits, captured before the run begins rather than read from mutable environment later. */
  readonly runtimeLimits: CodeWorkerChatRuntimeLimits;
  /**
   * This run's surface parity attestation, sealed against the canonical controller before dispatch
   * (`code-worker-surface-attestation.ts`). Present on the default run path; the strict-release and
   * alpha-parity paths carry their own parity evidence instead.
   */
  readonly surfaceParity?: SurfaceParityAttestation;
}

export interface CodeWorkerChatRuntimeLimits {
  readonly maxTurns?: number;
  readonly unboundedTurns: boolean;
  readonly releaseGate: boolean;
  readonly providerOperationDeadline: "none" | "300000ms";
  readonly terminalToolTimeoutMs: 0 | 60_000;
  readonly progressWatchdog: "none";
  readonly continuationCap: "none";
}

export class CodeWorkerChatRuntimeError extends Error {
  readonly traceEvents: readonly TraceEvent[];
  readonly toolResults: readonly ToolResult[];
  readonly agentTaskResult: Pick<
    AgentTaskResult,
    | "status"
    | "alphaParityReceipt"
    | "alphaParityExecutionAttestation"
    | "alphaParityOfficialGraderHandoff"
  > | undefined;
  readonly cause: unknown;
  /**
   * The surface parity attestation sealed BEFORE the run — composition evidence, valid even when
   * the run itself failed. Absent only when construction failed before the controller existed.
   */
  readonly surfaceParity: SurfaceParityAttestation | undefined;

  constructor(
    error: unknown,
    traceEvents: readonly TraceEvent[],
    toolResults: readonly ToolResult[],
    agentTaskResult?: Pick<
      AgentTaskResult,
      | "status"
      | "alphaParityReceipt"
      | "alphaParityExecutionAttestation"
      | "alphaParityOfficialGraderHandoff"
    >,
    surfaceParity?: SurfaceParityAttestation
  ) {
    super(error instanceof Error ? error.message : String(error));
    this.name = "CodeWorkerChatRuntimeError";
    this.cause = error;
    this.traceEvents = traceEvents;
    this.toolResults = toolResults;
    this.agentTaskResult = agentTaskResult;
    this.surfaceParity = surfaceParity;
  }
}

/**
 * The feeling-of-knowing monitor's spec for a code-worker lane: the lane's model with a one-line
 * judge role, never the lane's own system prompt (the monitor needs the goal and recent episodes,
 * which the context manager hands it in a bounded payload).
 */
export function codeWorkerMetacognitionJudge(agent: AgentSpec): AgentSpec {
  return {
    id: `${agent.id}-metacognition`,
    name: `${agent.name} metacognition monitor`,
    instructions: "Assess the agent's calibrated confidence (feeling-of-knowing) for the current goal.",
    model: agent.model
  };
}

export async function runCodeWorkerChatRuntime(input: RunCodeWorkerChatRuntimeInput): Promise<RunCodeWorkerChatRuntimeResult> {
  const officialGraderAuthority = terminalBenchOfficialGraderAuthority(input);
  const runtimeLimits = resolveCodeWorkerChatRuntimeLimits(input);
  const hostReleaseLimits = resolveCodeWorkerChatRuntimeLimits({ args: input.args, env: process.env });
  if (hostReleaseLimits.releaseGate) {
    if (input.officialHarborRuntimeCapability !== undefined) {
      return runStrictOfficialHarborCodeWorkerChatRuntime(input, hostReleaseLimits);
    }
    return runStrictReleaseCodeWorkerChatRuntime(input, hostReleaseLimits);
  }
  if (input.officialHarborRuntimeCapability !== undefined) {
    throw new Error("Official Harbor runtime authority requires the host release gate.");
  }
  if (runtimeLimits.releaseGate) {
    throw new Error("Terminal-Bench release authority must come from the host process environment.");
  }
  if (input.args.includes("--alpha-parity")) {
    return runAlphaParityCodeWorkerChatRuntime(input, runtimeLimits, officialGraderAuthority);
  }

  // The governed approver can attach the reader during setup, before the runtime runs a tool.
  const terminal = chatForgeGovernedRequested(input.args, process.env)
    ? (input.terminal ?? defaultCodeWorkerApprovalTerminal())
    : undefined;
  const releaseReader = terminal?.stdin.isTTY === true && terminal.stdout.isTTY === true
    ? retainCodeWorkerAnswerReader(terminal.stdin)
    : undefined;
  try {
    return await runDefaultCodeWorkerChatRuntime(input, runtimeLimits);
  } finally {
    releaseReader?.();
  }
}

async function runDefaultCodeWorkerChatRuntime(
  input: RunCodeWorkerChatRuntimeInput,
  runtimeLimits: CodeWorkerChatRuntimeLimits
): Promise<RunCodeWorkerChatRuntimeResult> {
  const trace = new InMemoryTraceSink();
  const partialToolResults: ToolResult[] = [];
  // DEFAULT-OFF embodiment: undefined unless --embodiment is in args.
  const profile = buildEmbodimentProfile(input.args);
  // When embodiment is active, enable per-turn memory writes so the brain
  // (profile.memoryStoreAdapter) ACCUMULATES episodic memory of this run. The
  // runtime's assembleContextPack already RECALLS memory into later turns, and
  // the finally-block persist() carries it to future runs — closing the
  // write -> recall -> persist loop the "getting better over time" signal needs.
  // Default-OFF: when profile is undefined the agent spec is untouched.
  // Unified local mind (DEFAULT-OFF): when OMEGA_CODE_WORKER_MIND_DIR is set, the agent's memory + learning
  // are durable + SHARED across runs (one file-backed mind on this machine) instead of the in-memory
  // fallback that died at process exit — so a lesson learned on run N reaches run N+1. Unset ⇒ unchanged.
  // (Computed up here so the fail-closed memory-governance default can key off a durable shared mind.)
  // ── FULL-EMBODIMENT BY DEFAULT ──────────────────────────────────────────
  // Every organ is CONSTRUCTED by default; the agent engages each BY NEED (each organ self-gates —
  // curiosity on fixation, pressure on a failure regime, forge on a recurring gap, context-rot on bad
  // tool output, deep-context above its token threshold). So the agent the user runs is the WHOLE agent,
  // not a bare loop. `--minimal` disables all organs; `--no-<organ>` disables one. Tests + ablation pass
  // `--minimal` to keep the bare, byte-identical runtime.
  const minimal = input.args.includes("--minimal");
  const organOn = (name: string): boolean => !minimal && !input.args.includes(`--no-${name}`);
  const spendBudget = codeWorkerSpendBudget(input, organOn("spend"));
  const hardSpendLedger = spendBudget !== undefined && (spendBudget.mode ?? "block") === "block"
    ? createSpendBudgetLedger({
        id: `code-worker:${input.mailboxBridgeRunSessionId ?? "local"}`,
        policy: spendBudget
      })
    : undefined;
  const taskProvider = hardSpendLedger !== undefined
    ? createSpendBudgetedModelProvider(input.provider, hardSpendLedger, {
        ...(input.signal !== undefined ? { signal: input.signal } : {})
      })
    : input.provider;
  // Transient-fault resilience (always on, not an organ): a `fetch failed`/429/5xx blip retries in-place
  // with backoff instead of throwing → the process exiting → the harness collapsing a 40-turn run into a
  // 3-turn recovery (the observed chess-best-move failure). --no-model-retry disables (e.g. for tests).
  const transportPolicy = codeWorkerTransportRetryPolicy(input);
  const provider = codeWorkerModelProvider(input, trace, transportPolicy, taskProvider);
  // Durable shared mind (memory + governance + provenance + durable learning). It writes to DISK, so it
  // engages via OMEGA_CODE_WORKER_MIND_DIR (set by the TB/chat entrypoints) rather than silently writing
  // ~/.omega on every invocation (incl. tests/CI). `--mind-dir <path>` also sets it. The in-process
  // organs below are the ones that default-ON. --no-memory / --minimal forces ephemeral even if a dir is given.
  const mindDir = organOn("memory") ? process.env.OMEGA_CODE_WORKER_MIND_DIR : undefined;
  const mind = mindDir !== undefined && mindDir.length > 0 ? createLocalUnifiedMind(mindDir) : undefined;
  // Fail-closed memory governance ("learns safely") — DEFAULT-ON whenever a durable SHARED mind is
  // active: every memory write passes the runtime write-gate, and a write into a store that already
  // carries an unreviewed high-risk contradiction (or a dangling conflict link) is rejected fail-closed.
  // Scoped to the shared-mind case (where poisoning actually matters and persists); ephemeral in-memory
  // runs stay byte-identical. Disable with OMEGA_MEMORY_GOVERNANCE=off; an explicit
  // input.agent.memoryConflictPolicy is always respected as-is.
  const memoryGovernanceOn =
    mind !== undefined &&
    process.env.OMEGA_MEMORY_GOVERNANCE !== "off" &&
    input.agent.memoryConflictPolicy === undefined;
  const governanceOverlay = memoryGovernanceOn
    ? { memoryConflictPolicy: defaultMemoryWriteConflictPolicy() }
    : {};
  const baseAgent = profile === undefined
    ? input.agent
    : {
        ...input.agent,
        memory: {
          enabled: true,
          scopes: input.agent.memory?.scopes ?? ["agent", "workspace", "session"],
          writeUserMessages: true,
          writeAssistantMessages: true,
          tags: [...(input.agent.memory?.tags ?? []), "embodiment"]
        }
      };
  const agent = { ...baseAgent, ...governanceOverlay };
  // DEEP-EMBODIMENT (DEFAULT-OFF, gated on --deep-embodiment): wire the in-session
  // self-improvement organs into the LIVE agent runtime so it LEARNS and FORGES while solving:
  //   - embodiment (core EmbodimentAgentProfile): beforeTurn recalls lessons from EARLIER turns
  //     of THIS run + afterTurn distills the turn into episodic memory (in-session, not just cross-run).
  //   - toolForge (EmbodiedToolLoop): on a tool failing repeatedly in-run, the runtime raises a
  //     governed forge proposal + surfaces it to the next turn.
  // Absent the flag, both are undefined ⇒ the runtime construction is byte-identical to today.
  const deepEmbodiment = organOn("embodiment");
  const coreEmbodiment = deepEmbodiment ? createEmbodimentProfile({ enabled: true }) : undefined;
  const toolForge = deepEmbodiment ? createEmbodiedToolLoop([]) : undefined;
  // DEEP-CONTEXT (DEFAULT-OFF, gated on --deep-context): the brain-inspired context manager for
  // LONG-RUNNING / loop-prone TB tasks. Per turn the runtime bounds the working set (ingest gate)
  // and runs the metacognitive monitor; when the agent FIXATES on one command (stuck rule) or
  // STALLS without progress, it compacts the abandoned attempt into a brief and reseeds from a
  // clean slate (the sandbox/files survive) — the lever for the "looping_no_progress" failure
  // mode. Bounded by maxFreshStarts so it can't loop forever. Absent the flag, contextManager is
  // undefined ⇒ the runtime construction is byte-identical to today.
  // Deep-context ON by default but LEAN: the structural fixation/stall fresh-start engages only above
  // engageMinTokens (short tasks act, not reshape). Model-backed ports (per-turn judging — the timeout
  // risk) stay OPT-IN via --deep-ports so the default never adds per-turn model calls.
  const deepContext = organOn("deep-context");
  // DEEP PORTS (activation): when --deep-context is on, construct the MODEL-BACKED ports from the
  // agent's own provider so the context manager runs its REAL machinery (goal-relevance ingest gate via
  // the relevance judge, semantic chunking, calibrated feeling-of-knowing via metacognition, fresh-start
  // brief synthesis) instead of the structural/proxy fallback. `--lean-ports` keeps the lighter
  // structural path (no per-turn model judging) for a cheaper run. These adapters make real model calls.
  const deepPorts = deepContext && input.args.includes("--deep-ports");
  // ORGANIZED CONTEXT COMPACTION (DEFAULT-OFF, gated on --context-compaction OR env
  // OMEGA_TB_CONTEXT_COMPACTION): the lever that makes the deep-context manager's "compact"
  // decision actually REWRITE the persistent transcript into a well-organized bounded shape —
  // [system prompt] + [a model-written PROGRESS SUMMARY of older turns] + [the last N raw turns] —
  // instead of the historical no-op (where the transcript grew unbounded and only the per-turn
  // assemble bounded what was SENT). The env var is the lever the TB2 bridge uses without editing
  // the bridge. Absent the flag AND env ⇒ summarizer undefined ⇒ "compact" stays a no-op
  // (byte-identical). The summarizer is dependency-injected + fail-soft: any error/empty summary
  // degrades to NO compaction (never blunt truncation), so a summarizer blip never crashes the solve.
  const contextCompactionOn =
    deepContext && (input.args.includes("--context-compaction") || envFlagOn(process.env.OMEGA_TB_CONTEXT_COMPACTION));
  const compactionKeepRecent = numberArg(input.args, "--context-compaction-keep-recent");
  const transcriptSummarizer = contextCompactionOn
    ? async (sumInput: { goal: string; transcript: string }): Promise<string> => {
        // Cap the rendered older-turn span so the summary call itself cannot overflow the window;
        // keep the head (early decisions) + the tail (most-recent elided turns) on overflow.
        const maxInputChars = numberArg(input.args, "--context-compaction-input-chars") ?? 120_000;
        const raw = sumInput.transcript;
        const transcript =
          raw.length > maxInputChars
            ? `${raw.slice(0, Math.floor(maxInputChars * 0.25))}\n...[older turns elided]...\n${raw.slice(-Math.floor(maxInputChars * 0.75))}`
            : raw;
        const prompt =
          "You are compacting a coding agent's working transcript so its context stays bounded and well-organized.\n\n" +
          `GOAL:\n${sumInput.goal}\n\n` +
          `OLDER TRANSCRIPT TURNS (these will be REPLACED by your summary):\n${transcript}\n\n` +
          "Write a concise PROGRESS SUMMARY (<= 400 words, terse bullet points) carrying ONLY what a continuing agent needs: " +
          "what was DONE, what was LEARNED/discovered, what was VERIFIED (and how), key file paths / identifiers / commands, " +
          "the current state, and the open next steps. Do NOT restate the goal or add pleasantries.";
        const resp = await provider.generate({
          agent: input.agent,
          messages: [{ role: "user", content: prompt }],
          tools: [],
          modalities: ["text"]
        });
        return typeof resp.content === "string" ? resp.content : JSON.stringify(resp.content); // core RuntimeContextManager fences the adopted summary as untrusted data
      }
    : undefined;
  const contextManager = deepContext
    ? new RuntimeContextManager({
        thresholds: {
          compactAtTokenFraction: numberArg(input.args, "--context-compact-fraction") ?? 0.7,
          consolidateAtEpisodicPressure: 1_000_000, // off: no episodic-pressure signal is wired here
          stuckRepeatCount: numberArg(input.args, "--context-stuck-repeats") ?? 3,
          stallTurns: numberArg(input.args, "--context-stall-turns") ?? 6,
          maxFreshStarts: numberArg(input.args, "--context-max-fresh-starts") ?? 2
        },
        windowMax: numberArg(input.args, "--context-window-max") ?? 180_000,
        // OVERFLOW GATE (the wall-clock lever, default 12k tokens): the deep ingest gate +
        // metacognition model-call only engage once the live transcript reaches this size. Below
        // it, assemble passes through repair-only and reviewTurn skips the per-turn confidence
        // call — so a short-horizon task (most TB tasks: a few k tokens) spends its 900s budget
        // ACTING, not reshaping every turn from turn 1 (the validation jobs/2026-06-14__15-36-33
        // failure: 20–40 turns of real work but 0 verified deliverables, timed out). Pass
        // `--context-engage-min-tokens 0` to force the old always-on behavior.
        engageMinTokens: numberArg(input.args, "--context-engage-min-tokens") ?? 12_000,
        ...(transcriptSummarizer !== undefined ? { transcriptSummarizer } : {}),
        ...(compactionKeepRecent !== undefined ? { compactionKeepRecent } : {}),
        ...(deepPorts
          ? {
              ports: {
                relevanceJudge: createRelevanceJudgeFromProvider(provider, input.agent),
                chunker: createChunkerFromProvider(provider, input.agent)
              },
              // The monitor gets its own one-line judge spec: handing it `input.agent` made every
              // feeling-of-knowing request carry this lane's whole system prompt. When it is
              // consulted (trouble signals only, time-boxed) is core policy — see
              // metacognition-gate.ts — so this lane inherits the chat runtime's behaviour.
              metacognition: createMetacognitionFromProvider(provider, codeWorkerMetacognitionJudge(input.agent)),
              briefSynthesizer: createBriefSynthesizerFromProvider(provider, input.agent)
            }
          : {})
      })
    : undefined;
  // CURIOSITY (DEFAULT-OFF, gated on --curiosity): the intrinsic-curiosity organ. When the agent
  // fixates (repeats an action without new progress), curiosity surfaces a transient "try a different
  // approach" exploration hint into the next turn — the human-like "I'm not learning here, explore"
  // signal. Absent the flag, undefined ⇒ runtime construction byte-identical.
  const curiosity = organOn("curiosity") ? new RuntimeCuriosity({ baseSeed: 1 }) : undefined;
  // TOOL-SKILL (DEFAULT-OFF, gated on --tool-skill): compounding per-tool mastery. Before each turn it
  // recalls a "tool X tends to fail on … do …" / "tool Y is reliable" hint; after each tool call it
  // updates the per-tool Beta posterior. Absent the flag, undefined ⇒ byte-identical.
  const toolSkill = organOn("tool-skill") ? new RuntimeToolSkill() : undefined;
  // PRESSURE (DEFAULT-OFF, gated on --pressure): the psychology-grounded pressure organ. After each
  // turn it runs the four-quadrant policy and, for the corrective regimes, injects a regime-specific
  // "[PRESSURE] …" hint into the next turn — freeze (repeated identical failure) ⇒ "change the class
  // of action", threat ⇒ "decompose to a winnable sub-goal + forge", choke ⇒ "compress context".
  // This is NOT monotone escalation. Absent the flag, undefined ⇒ byte-identical.
  const pressure = organOn("pressure") ? new RuntimePressure({ recentWindow: 5 }) : undefined;
  // FORGE ENGINE (on unless --no-forge-tools or --minimal): the runtime registers `forge_tool` and `improve_tool`, which
  // write or repair a tool's code, test it, and adopt it as a callable tool the same run. Forged code can read files and
  // reach the network (forge-sandbox.ts) and declares nothing, and this worker has nobody to ask: in a directory that is
  // REDUCED at start the forge is not built; after a reduced decision recorded mid-run the forge's tools stop the run.
  const forgeOn = codeWorkerForgeOn(organOn("forge-tools"), input);
  const { forge: toolForgeEngine, approveTool: forgedToolApprover, approvalRequired: forgeApprovalRequired } = forgeOn
    ? buildCodeWorkerToolForge({ args: input.args, env: process.env, provider, agent: input.agent, mindDir, stderr: process.stderr, approval: input })
    : { forge: undefined, approveTool: undefined, approvalRequired: undefined };
  // Context-rot defense ON by default (was wired only in `omega chat`): inspects each tool result and,
  // on emptiness/shape-mismatch ("rotten" output the agent would otherwise build on), halts for review.
  // Non-interactive disposition. --minimal / --no-context-rot disables.
  // Adversarial verify (the confident-wrong fix) ON by default: before accepting a terminal "done", an
  // independent skeptic (the same provider, a fresh skeptical prompt) tries to refute the solution; on a
  // concrete flaw the agent is bounced back to fix it. --no-adversarial-verify / --minimal disables.
  // Saved/resumed interactive sessions are human-curated turns — auto-bouncing the agent with a verify
  // refutation before the human sees the answer is wrong there. Autonomous runs (default TB uses
  // --no-save-interactive-session) keep verify on. --no-adversarial-verify / --minimal also disables.
  const savedInteractiveSession =
    input.args.includes("--save-interactive-session") || input.args.includes("--resume-interactive-session");
  // EXECUTED VERIFY (DEFAULT-OFF, opt-in via --executed-verify): declare the generic core mode. OmegaRuntime
  // binds it to the routed provider and the sandbox instance for this run; this surface owns no verifier,
  // hidden agent, sandbox recreation, or retry loop.
  const adversarialVerify = input.args.includes("--executed-verify") && !savedInteractiveSession
    ? {
        mode: "executed_spec" as const,
        maxRetries: numberArg(input.args, "--executed-verify-retries") ?? 8
      }
    : organOn("adversarial-verify") && !savedInteractiveSession
      ? {
          verifier: createModelAdversarialVerifier({
            generate: async (prompt: string): Promise<string> => {
              const resp = await provider.generate({
                agent: input.agent,
                messages: [{ role: "user", content: prompt }],
                tools: [],
                modalities: ["text"]
              });
              return typeof resp.content === "string" ? resp.content : JSON.stringify(resp.content);
            }
          }),
          maxRetries: numberArg(input.args, "--adversarial-verify-retries") ?? 2, exhaustion: "deliver_refuted" as const // refuted: delivered with its receipt (L06-M3)
        }
      : undefined;
  const rotDetector = organOn("context-rot")
    ? createContextRotDetector({
        // Terminal-agent config (the default non-interactive disposition `halt_needs_review` KILLED
        // healthy runs): empty command output (mkdir/cd/write/cp/export…) is NORMAL in a terminal, so
        // do NOT flag it as rot; and SURFACE genuine rot as a logged signal the agent can react to
        // (`continue_logged`) rather than HALTING the autonomous run after one empty-output command.
        flagEmptyResults: false,
        dispositions: { empty_result_consumed: "continue_logged", shape_mismatch: "continue_logged" }
      })
    : undefined;
  // SPEND BUDGET (DEFAULT-OFF, gated on --spend-max-tokens / --spend-max-usd): a hard pre-inference
  // ceiling on what THIS run may cost. Before each model call the runtime estimates the call and,
  // fail-closed, refuses to fire one that would cross the ceiling (the enterprise "don't let the agent
  // burn the budget" control). `--spend-warn` downgrades block→warn (let it run, just trace). Tokens
  // are always enforceable; USD uses a built-in route price or the explicit positive input/output
  // per-million flags parsed before provider construction. Unknown paid routes fail closed.
  // ONE organ wiring record, spread into the runtime options AND read by the attestation below, so
  // the recorded posture cannot drift from what executes. Absent organ ⇒ absent key ⇒ options
  // byte-identical to the previous inline spreads.
  const organWiring = {
    ...(adversarialVerify !== undefined ? { adversarialVerify } : {}),
    ...(rotDetector !== undefined ? { rotDetector } : {}),
    ...(coreEmbodiment !== undefined ? { embodiment: coreEmbodiment } : {}),
    ...(toolForge !== undefined ? { toolForge } : {}),
    ...(toolForgeEngine !== undefined ? { toolForgeEngine } : {}),
    ...(contextManager !== undefined ? { contextManager } : {}),
    ...(curiosity !== undefined ? { curiosity } : {}),
    ...(toolSkill !== undefined ? { toolSkill } : {}),
    ...(pressure !== undefined ? { pressure } : {})
  };
  const runtimeMemory = profile !== undefined
    ? profile.memoryStoreAdapter
    : (mind?.memory ?? new InMemoryMemoryStore());
  // ONE canonical controller where a raw `new OmegaRuntime` stood: the options are forwarded
  // VERBATIM (`createCanonicalAgentController` constructs the runtime itself and derives the
  // resolved-runtime manifest from it), so behaviour is unchanged and this assembly can attest
  // through the same core attestor as every other surface. In the unbounded branch `maxTurns` is
  // pinned to the unbounded value: the property is inert whenever `unboundedTurns` is set
  // (runtime.ts:1421,1546), but the receipt would otherwise claim the runtime default 8 for a run
  // the loop leaves unbounded.
  const controller = createCanonicalAgentController({
    transportPolicy,
    runtimeOptions: {
      providers: new ProviderRegistry().register(provider),
      tools: codeWorkerChatToolRegistry(input),
      memory: runtimeMemory,
      // A key a user pastes or a tool prints must not be stored in plaintext memory or reach the
      // model's next turn unmasked (red-team F3): refuse secret memory writes, mask tool results.
      memoryWriteGate: true,
      redactToolResultSecrets: true,
      // --forge-governed: its approver and its approvalRequired compose with the reduced-directory handler below (port 4b).
      ...(mind !== undefined ? { learning: mind.learning } : {}),
      trace: teeWithDefaultTraceEgress(trace),
      ...(runtimeLimits.unboundedTurns
        ? { unboundedTurns: true, maxTurns: Number.MAX_SAFE_INTEGER }
        : { maxTurns: runtimeLimits.maxTurns! }),
      sandboxFactory: input.sandboxFactory ?? (() => new LocalSandbox(codeWorkerChatSandboxPolicy(input))),
      // In a REDUCED directory (trust read per call) `terminal.exec`, which reaches the network, and the forge's tools go to a handler that stops the run there and names the way out. Nobody here can ask.
      approvalRequired: firstApprovalRequirement(codeWorkerReducedApprovalRequirement(input, toolForgeEngine), forgeApprovalRequired),
      approveTool: codeWorkerReducedApproveTool(input, toolForgeEngine, forgedToolApprover),
      ...(spendBudget !== undefined ? { spendBudget } : {}),
      ...organWiring
    },
    organProfileId: codeWorkerChatOrganProfileId(organWiring), approvalMode: "deny", // the handler above only refuses
    budgetMode: spendBudget !== undefined
      ? (spendBudget.mode ?? "block")
      : (runtimeLimits.unboundedTurns ? "unbounded" : "bounded")
  });
  // AUDIT §4 invariant 1: assembling implies measuring. This run attests BEFORE dispatch, with the
  // sandbox restrictions stated KNOWN only when this surface built the sandbox from its own policy —
  // an injected factory's policy belongs to the caller and is reported `unknown`, never guessed.
  const attestedCodeWorkerSurface = attestCodeWorkerSurface({
    controller,
    agent: input.agent,
    executionId: createId("code-worker-chat"),
    provider,
    memory: runtimeMemory,
    organs: organWiring as Readonly<Record<string, unknown>>,
    adversarialVerify,
    sandboxRestrictions: input.sandboxFactory === undefined
      ? (() => {
          const policy = codeWorkerChatSandboxPolicy(input);
          return knownSurfaceFact(
            codeWorkerSandboxRestrictions({
              inheritEnv: policy.inheritEnv, confineShell: policy.confineShell,
              ...(policy.commandApproval !== undefined
                ? { requireApprovalFor: policy.commandApproval.requireApprovalFor }
                : {})
            })
          );
        })()
      : unknownSurfaceFact(
          "this run's sandbox factory was injected by the caller (the sandboxFactory option), so " +
            "what the sandbox refuses belongs to the caller's own policy and cannot be restated here"
        ),
    sandboxKind: input.sandboxKind ?? "local",
    sandboxRoot: input.sandboxRoot,
    unifiedMind: mind !== undefined
  });
  const surfaceParity = attestedCodeWorkerSurface.attestation;
  const runtime = controller.runtime;
  try {
    const output = await runtime.run(agent, codeWorkerChatRuntimeRunInput(input.args, input), {
      onToolResult: (result) => {
        partialToolResults.push(result);
        // Chain embodiment learning when enabled (no-op when profile is undefined).
        if (profile !== undefined) {
          profile.onToolResult(result);
          // Write a STRUCTURED failure/success lesson into the brain so cross-run
          // recall surfaces actionable "command X failed: error Y -> avoid" memory
          // rather than relying only on raw conversation messages. Fire-and-forget:
          // a lesson write must never block or throw the agent loop.
          const lesson = failureMemoryFromToolResult(result);
          if (lesson !== undefined) {
            // D4: already agent-scoped here, but it still wrote at the distiller's raw importance with no
            // dedupe and no expiry. `recordOperationalLesson` applies the demotion, the fingerprint dedupe
            // and the TTL uniformly, so both lesson writers behave identically.
            Promise.resolve(
              recordOperationalLesson(profile.memoryStoreAdapter, {
                content: lesson.content,
                tags: [...lesson.tags],
                importance: lesson.importance,
                ...(lesson.metadata !== undefined ? { metadata: lesson.metadata } : {}),
                agentId: agent.id
              })
            ).catch(() => undefined);
          }
        }
      }
    });
    return { output, traceEvents: trace.events, runtimeLimits, surfaceParity };
  } catch (error) {
    throw new CodeWorkerChatRuntimeError(error, trace.events, partialToolResults, undefined, surfaceParity);
  } finally {
    // Persist the IN-RUN embodiment state (memory writes + tool-usage stats
    // accumulated during this run) so the NEXT run hydrates from it. This is the
    // single authoritative writer; the command level no longer persists, so this
    // in-run state is never clobbered by a stale pre-run instance. No-op (and
    // fail-silent) when embodiment is off / persist throws.
    await profile?.persist().catch(() => undefined);
  }
}

async function runAlphaParityCodeWorkerChatRuntime(
  input: RunCodeWorkerChatRuntimeInput,
  runtimeLimits: CodeWorkerChatRuntimeLimits,
  officialGraderAuthority: typeof OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY | undefined
): Promise<RunCodeWorkerChatRuntimeResult> {
  const composition = createAlphaParityRuntimeComposition();
  const profile = composition.profile;
  // Alpha parity has its own established normal turn policy. Only the validated release capability
  // may replace it with the runtime's explicit unbounded mode.
  const effectiveRuntimeLimits: CodeWorkerChatRuntimeLimits = runtimeLimits.releaseGate
    ? runtimeLimits
    : { ...runtimeLimits, maxTurns: profile.maxTurns, unboundedTurns: false };
  // Transport retries are part of the shared provider boundary, not a second agent/controller run.
  // Keep strict parity on the same resilience path as the normal code worker while preserving one
  // canonical controller, one trace, and one parity receipt.
  const trace = new InMemoryTraceSink();
  const transportPolicy = codeWorkerTransportRetryPolicy(input);
  const provider = codeWorkerModelProvider(input, trace, transportPolicy);
  const partialToolResults: ToolResult[] = [];
  const tools = codeWorkerChatToolRegistry(input);
  const toolDefinitions = tools.list();
  const alphaAgent = agentWithAlphaParityProfile(
    input.agent,
    toolDefinitions,
    profile.completionInstructions
  );
  // GATE-CMP-019 — THE FIFTH ASSEMBLY, and an HONEST account of what wiring it buys.
  //
  // `omega code-worker chat` roots its sandbox at the OPERATOR'S OWN DIRECTORY
  // (`code-worker-command.ts`: `--sandbox-root` ?? `--cwd` ?? `io.cwd` ?? `process.cwd()`) and every
  // worker profile in `agent-harness/src/agent/profiles.ts` declares `governance.approval:
  // "auto-approve"`. It supplies its handler through `buildGovernance` rather than as a literal
  // `approveTool:` property, which is why the round-4 census could not see it. Keyed below to
  // `input.sandboxRoot` — the directory the operator chose, never a derived sandbox, per the
  // `directoryTrustAutoApprovalGate` docstring.
  //
  // By their own policy NO tool this lane mounts reaches a gate: the Terminal-Bench tools
  // (`bench/src/terminal-tools.ts`) declare `approval: { mode: "never" }`. In a REDUCED directory
  // `approvalRequired` (audit F-L02-01, build fix 3) sends every tool that reaches the network here
  // anyway: `terminal.exec` declares `openWorld`, so the run stops there, and the worker runs no command in a
  // directory that is reduced or undecided. The file tools stay local and keep their own policy, and a trusted
  // directory keeps the tools' own policies.
  //
  // What remains, reported rather than patched here: tools whose annotation reads "execute only inside the configured
  // benchmark sandbox" run against the operator's own directory, governed by the sandbox root + denylist + anti-leak alone.
  if (!directoryTrustAutoApprovalGate({ workspaceRoot: input.sandboxRoot, env: input.env ?? process.env })()) process.stderr.write(codeWorkerReducedNotice(input, false));
  const codeWorkerTrustGate = directoryTrustAutoApprovalGate({
    workspaceRoot: input.sandboxRoot,
    env: input.env ?? process.env
  });
  const builtGovernance = buildGovernance({
    config: profile.governance,
    profileId: profile.id,
    tools: toolDefinitions
  });
  const governance = {
    ...builtGovernance,
    approvalRequired: reducedNetworkApprovalRequirement(codeWorkerTrustGate),
    approveTool: async (request: ToolApprovalRequest, context?: unknown): Promise<ToolApprovalDecision> => {
      const withheld = unattendedReducedTrustDecision({
        request,
        trustAllowsAutoApprovals: codeWorkerTrustGate(),
        hint: RE_DECIDE_WITH_OMEGA_CHAT
      });
      const reducedStop = codeWorkerReducedRunStop(request, withheld, input);
      if (reducedStop !== undefined) return reducedStop;
      const escalation = codeWorkerCommandEscalation(request);
      if (escalation !== undefined) {
        return { approved: false, reason: `Denied: command requires interactive approval (${escalation}); ${CODE_WORKER_NOBODY_CAN_ANSWER}.` };
      }
      return (builtGovernance.approveTool as (r: ToolApprovalRequest, c?: unknown) => Promise<ToolApprovalDecision>)(request, context);
    }
  };
  const organs = composition.buildOrgans({
    provider,
    env: input.env ?? process.env,
  });
  if (
    officialGraderAuthority !== undefined &&
    organs.adversarialVerify?.mode !== "executed_spec"
  ) {
    throw new Error("Terminal-Bench official grader authority requires the canonical executed-spec verifier.");
  }
  const runtimeOrgans = officialGraderAuthority === undefined
    ? organs
    : {
        ...organs,
        adversarialVerify: {
          ...organs.adversarialVerify!,
          officialGraderAuthority
        }
      };
  const sandboxKind = input.sandboxFactory === undefined
    ? "local"
    : requiredAlphaSandboxKind(input.sandboxKind);
  const controller = createCanonicalAgentController({
    organProfileId: profile.id,
    budgetMode: "unbounded",
    transportPolicy,
    approvalMode: profile.governance.approval,
    runtimeOptions: {
      providers: new ProviderRegistry().register(provider),
      tools,
      memory: new InMemoryMemoryStore(),
      trace: teeWithDefaultTraceEgress(trace),
      ...(effectiveRuntimeLimits.unboundedTurns
        ? { maxTurns: profile.maxTurns, unboundedTurns: true }
        : { maxTurns: effectiveRuntimeLimits.maxTurns! }),
      toolConcurrency: profile.toolConcurrency,
      sandboxFactory: input.sandboxFactory ?? (() => new LocalSandbox(codeWorkerChatSandboxPolicy(input))),
      approvalRiskThreshold: "high",
      ...governance,
      ...runtimeOrgans
    },
    resolvedRuntime: composition.createResolvedRuntimeManifest({
      runtimeOrgans,
      approvalMode: profile.governance.approval,
      riskThreshold: "high",
      memoryMode: "fresh-in-memory",
      durability: "ephemeral",
      sandboxKind,
      policyMode: profile.governance.preActionDeny
        ? profile.governance.syscallAudit ? "pre-action+syscall" : "pre-action"
        : profile.governance.syscallAudit ? "syscall" : "none",
      budgetMode: "unbounded"
    })
  });
  try {
    const output = await controller.run(alphaAgent, codeWorkerChatRuntimeRunInput(input.args, input), {
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      onToolResult: (result) => {
        partialToolResults.push(result);
      }
    });
    return {
      output,
      traceEvents: trace.events,
      alphaParityCompositionReference: composition.reference,
      runtimeLimits: effectiveRuntimeLimits,
    };
  } catch (error) {
    throw new CodeWorkerChatRuntimeError(error, trace.events, partialToolResults);
  }
}

async function runStrictOfficialHarborCodeWorkerChatRuntime(
  input: RunCodeWorkerChatRuntimeInput,
  runtimeLimits: CodeWorkerChatRuntimeLimits,
): Promise<RunCodeWorkerChatRuntimeResult> {
  if (
    input.officialHarborRuntimeCapability === undefined ||
    input.sandboxFactory !== undefined ||
    input.sandboxKind !== undefined ||
    input.officialGraderAuthority !== undefined
  ) {
    throw new Error(
      "Official Harbor release requires only its package-issued runtime capability; generic sandbox or grader authority injection is forbidden.",
    );
  }
  const route = verifiedCodeWorkerReleaseProviderRoute(input.provider);
  if (route === undefined) {
    throw new Error(
      "Official Harbor release requires the real OAuth provider constructed by codeWorkerProviderFromArgs.",
    );
  }
  if (input.agent.model !== input.provider.id) {
    throw new Error(
      "Official Harbor release requires the code-worker agent to remain bound to its configured provider.",
    );
  }
  const env = process.env;
  const taskId = requiredStrictReleaseEnvironmentValue(
    env.TUI_SIM_RELEASE_TASK_ID,
    "release task id",
  );
  const taskBindingSha256 = requiredStrictReleaseSha256(
    env.TUI_SIM_RELEASE_TASK_BINDING_SHA256,
    "release task binding",
  );
  const runtimeLease = claimTerminalBenchOfficialHarborRuntimeCapability(
    input.officialHarborRuntimeCapability,
    { taskId, taskBindingSha256 },
  );
  const releaseAttempt = createAlphaParityReleaseAttempt("terminal-bench-v2");
  const composition = createAlphaParityRuntimeComposition();
  const handoffRecorder = createAlphaParityOfficialGraderHandoffRecorder({
    releaseAttempt,
    composition: composition.reference,
    officialHarborRuntime: runtimeLease.reference,
  });
  const mainAgentId = input.agent.id;
  const ledger = new TuiReleaseRuntimeObservationLedger({
    route: () => route,
    mainAgentId,
    testOnly: false,
    releaseAttempt,
  });
  ledger.beginBenchmarkTrial();
  const runtimeRunIndex = ledger.beginRuntimeRun();
  const trace = new InMemoryTraceSink();
  const partialToolResults: ToolResult[] = [];
  let completedHandoff: AlphaParityOfficialGraderHandoff | undefined;

  try {
    const physicallyObservedProvider = instrumentTuiReleaseProviderOperations(
      releasePhysicalProvider(input.provider, route.providerId),
      ledger,
    );
    const configuredObservedProvider = releaseConfiguredProvider(
      physicallyObservedProvider,
      input.provider.id,
    );
    const provider = releaseObservedProvider(
      codeWorkerModelProvider(
        input,
        trace,
        codeWorkerTransportRetryPolicy(input),
        configuredObservedProvider,
      ),
      ledger,
      runtimeRunIndex,
      mainAgentId,
    );
    const toolDefinitions = instrumentStrictReleaseTerminalTools(
      codeWorkerChatToolRegistry({ ...input, env }).list(),
      ledger,
      runtimeRunIndex,
    );
    const tools = new ToolRegistry();
    for (const definition of toolDefinitions) tools.register(definition);
    const alphaAgent = agentWithAlphaParityProfile(
      input.agent,
      toolDefinitions,
      composition.profile.completionInstructions,
    );
    const governance = buildGovernance({
      config: composition.profile.governance,
      profileId: composition.profile.id,
      tools: toolDefinitions,
    });
    const organs = composition.buildOrgans({ provider, env });
    if (organs.adversarialVerify?.mode !== "executed_spec") {
      throw new Error("Official Harbor release requires the canonical executed-spec verifier.");
    }
    const runtimeOrgans = {
      ...organs,
      adversarialVerify: {
        ...organs.adversarialVerify,
        officialGraderAuthority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
      },
    };
    const sandbox = new TerminalBenchDockerExecSandbox({
      containerName: runtimeLease.reference.containerId,
      dockerExecutable: runtimeLease.dockerExecutable.path,
      initialCwd: "/app",
      fallbackCwd: "/app",
      verificationRequiresSourceServices: true,
      timeoutMs: 300_000,
      maxOutputBytes: 32 * 1024 * 1024,
    });
    const controller = createCanonicalAgentController({
      organProfileId: composition.profile.id,
      budgetMode: "unbounded",
      transportPolicy: codeWorkerTransportRetryPolicy(input),
      approvalMode: composition.profile.governance.approval,
      runtimeOptions: {
        providers: new ProviderRegistry().register(provider),
        tools,
        memory: new InMemoryMemoryStore(),
        trace: teeWithDefaultTraceEgress(trace),
        maxTurns: composition.profile.maxTurns,
        unboundedTurns: true,
        toolConcurrency: composition.profile.toolConcurrency,
        sandboxFactory: () => sandbox,
        approvalRiskThreshold: "high",
        ...governance,
        ...runtimeOrgans,
      },
      resolvedRuntime: composition.createResolvedRuntimeManifest({
        runtimeOrgans,
        approvalMode: composition.profile.governance.approval,
        riskThreshold: "high",
        memoryMode: "fresh-in-memory",
        durability: "ephemeral",
        sandboxKind: "terminal-bench-official-harbor",
        policyMode: composition.profile.governance.preActionDeny
          ? composition.profile.governance.syscallAudit ? "pre-action+syscall" : "pre-action"
          : composition.profile.governance.syscallAudit ? "syscall" : "none",
        budgetMode: "unbounded",
      }),
    });
    const output = await controller.run(
      alphaAgent,
      codeWorkerChatRuntimeRunInput(input.args, input),
      {
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        onToolResult: (result) => {
          partialToolResults.push(result);
        },
      },
    );
    const handoff = handoffRecorder.recordCompletedRun(output);
    if (handoff === undefined) {
      throw new CodeWorkerChatRuntimeError(
        `Official Harbor release completed without an exact pending-grader handoff [${handoffRecorder.getLastFailureCode() ?? "unknown"}].`,
        trace.events,
        partialToolResults,
      );
    }
    assertAlphaParityOfficialGraderHandoff(handoff);
    completedHandoff = handoff;
    ledger.bindCompletedOfficialGraderHandoff(handoff);
    const runtimeObservation = ledger.snapshot();
    const taskResult = Object.freeze({
      status: "completed" as const,
      alphaParityOfficialGraderHandoff: handoff,
    });
    return {
      output,
      traceEvents: trace.events,
      agentTaskResult: taskResult,
      alphaParityCompositionReference: composition.reference,
      runtimeObservation,
      runtimeLimits,
    };
  } catch (error) {
    if (error instanceof CodeWorkerChatRuntimeError) throw error;
    throw new CodeWorkerChatRuntimeError(
      error,
      trace.events,
      partialToolResults,
      completedHandoff === undefined
        ? undefined
        : {
            status: "completed",
            alphaParityOfficialGraderHandoff: completedHandoff,
          },
    );
  }
}

async function runStrictReleaseCodeWorkerChatRuntime(
  input: RunCodeWorkerChatRuntimeInput,
  runtimeLimits: CodeWorkerChatRuntimeLimits,
): Promise<RunCodeWorkerChatRuntimeResult> {
  if (input.sandboxFactory !== undefined || input.sandboxKind !== undefined) {
    throw new Error("Terminal-Bench release code-worker rejects injected sandboxes; it requires the verified Docker path.");
  }
  const env = process.env;
  const route = verifiedCodeWorkerReleaseProviderRoute(input.provider);
  if (route === undefined) {
    throw new Error(
      "Terminal-Bench release code-worker requires the real OAuth provider constructed by codeWorkerProviderFromArgs.",
    );
  }

  const releaseAttempt = createAlphaParityReleaseAttempt("terminal-bench-v2");
  const mainAgentId = `harness-${createAlphaParityRuntimeComposition().profile.id}`;
  const ledger = new TuiReleaseRuntimeObservationLedger({
    route: () => route,
    mainAgentId,
    testOnly: false,
    releaseAttempt,
  });
  ledger.beginBenchmarkTrial();
  const runtimeRunIndex = ledger.beginRuntimeRun();
  const traceDirectory = mkdtempSync(path.join(tmpdir(), "omega-code-worker-release-trace-"));
  const traceFile = path.join(traceDirectory, "trace.jsonl");
  const trace = new InMemoryTraceSink();
  const toolResults: ToolResult[] = [];

  try {
    const physicallyObservedProvider = instrumentTuiReleaseProviderOperations(
      releasePhysicalProvider(input.provider, route.providerId),
      ledger,
    );
    const provider = releaseObservedProvider(
      codeWorkerModelProvider(input, trace, codeWorkerTransportRetryPolicy(input), physicallyObservedProvider),
      ledger,
      runtimeRunIndex,
      mainAgentId,
    );
    const toolDefinitions = instrumentStrictReleaseTerminalTools(
      codeWorkerChatToolRegistry({ ...input, env }).list(),
      ledger,
      runtimeRunIndex,
    );
    const harness = createAlphaParityReleaseAgent({
      releaseAttempt,
      provider,
      instructions: input.agent.instructions,
      extraTools: toolDefinitions,
    });
    const taskResult = await harness.runTask({
      taskId: harness.release.taskId,
      goal: input.task,
      workdir: input.sandboxRoot,
      allowedTools: toolDefinitions.map((tool) => tool.name),
      ...(input.mailboxBridgeRunSessionId !== undefined ? { sessionId: input.mailboxBridgeRunSessionId } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      metadata: {
        traceFile,
        releaseTaskBindingSha256: harness.release.taskBindingSha256,
      },
    });
    const traceEvents = readCodeWorkerHarnessTrace(traceFile, trace.events);
    const output = taskResult.transcriptRef;
    if (taskResult.status !== "completed" || output === undefined || !isCodeWorkerRunOutput(output)) {
      throw new CodeWorkerChatRuntimeError(
        taskResult.error ?? "Terminal-Bench release code-worker harness did not complete.",
        traceEvents,
        toolResults,
      );
    }
    if (taskResult.alphaParityReceipt === undefined) {
      const message = taskResult.alphaParityExecutionAttestation === undefined
        ? "Terminal-Bench release code-worker completed without runtime-issued alpha execution evidence."
        : "Terminal-Bench release code-worker does not support unverified execution attestations; use the exact TUI release route with its independent official grader.";
      throw new CodeWorkerChatRuntimeError(
        message,
        traceEvents,
        toolResults,
        taskResult,
      );
    }
    // The gate-facing result cannot be constructed from an archive or cast object. Validate the
    // exact in-process capability before any caller can serialize or consume it.
    assertAlphaParityReceipt(taskResult.alphaParityReceipt);
    ledger.bindCompletedReceipt(taskResult.alphaParityReceipt);
    const runtimeObservation = ledger.snapshot();
    if (!writeTuiAgentParityEvidence({
      taskResult,
      runtime: {
        hardIsolationProven: true,
        providerOperationDeadline: runtimeLimits.providerOperationDeadline,
        terminalToolTimeoutMs: runtimeLimits.terminalToolTimeoutMs,
        runtimeTurnMode: runtimeLimits.unboundedTurns ? "explicit-unbounded" : "numeric-sentinel",
      },
      observation: runtimeObservation,
      env,
    })) {
      throw new CodeWorkerChatRuntimeError(
        "Terminal-Bench release code-worker did not emit canonical runtime evidence.",
        traceEvents,
        toolResults,
        taskResult,
      );
    }
    return {
      output,
      traceEvents,
      agentTaskResult: taskResult,
      runtimeObservation,
      runtimeLimits,
    };
  } catch (error) {
    if (error instanceof CodeWorkerChatRuntimeError) throw error;
    throw new CodeWorkerChatRuntimeError(error, readCodeWorkerHarnessTrace(traceFile, trace.events), toolResults);
  } finally {
    rmSync(traceDirectory, { recursive: true, force: true });
  }
}

function requiredStrictReleaseEnvironmentValue(
  value: string | undefined,
  label: string,
): string {
  if (
    value === undefined ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/u.test(value)
  ) {
    throw new Error(`Official Harbor release requires a valid ${label}.`);
  }
  return value;
}

function requiredStrictReleaseSha256(
  value: string | undefined,
  label: string,
): string {
  if (value === undefined || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new Error(`Official Harbor release requires a valid ${label} SHA-256.`);
  }
  return value;
}

function releaseObservedProvider(
  provider: ModelProvider,
  ledger: TuiReleaseRuntimeObservationLedger,
  runtimeRunIndex: number,
  mainAgentId: string,
): ModelProvider {
  let nextTurnIndex = 0;
  const recordCompletedTurn = (agentId: string): void => {
    if (agentId !== mainAgentId) return;
    ledger.recordCompletedModelTurn(runtimeRunIndex, nextTurnIndex);
    nextTurnIndex += 1;
  };
  return {
    id: provider.id,
    get supports() { return provider.supports; },
    get toolResultMedia() { return provider.toolResultMedia; },
    async generate(request) {
      const response = await provider.generate(projectModelRequestForProviderToolResultMedia(provider, request));
      recordCompletedTurn(request.agent.id);
      return response;
    },
    ...(provider.stream === undefined
      ? {}
      : {
          async *stream(request) {
            let completed = false;
            const physicalRequest = projectModelRequestForProviderToolResultMedia(provider, request);
            for await (const event of provider.stream!(physicalRequest)) {
              if (event.kind === "model.stream.completed") completed = true;
              yield event;
            }
            if (completed) recordCompletedTurn(request.agent.id);
          },
        }),
  };
}

/** Preserve the actual transport while binding the ledger to the verified physical release route. */
function releasePhysicalProvider(provider: ModelProvider, physicalProviderId: string): ModelProvider {
  return {
    id: physicalProviderId,
    get supports() { return provider.supports; },
    get toolResultMedia() { return provider.toolResultMedia; },
    generate: (request) => provider.generate(projectModelRequestForProviderToolResultMedia(provider, request)),
    ...(provider.stream === undefined
      ? {}
      : {
          async *stream(request) {
            const physicalRequest = projectModelRequestForProviderToolResultMedia(provider, request);
            yield* provider.stream!(physicalRequest);
          }
        }),
  };
}

/** Keep physical receipts canonical while preserving the provider ID referenced by the agent spec. */
function releaseConfiguredProvider(provider: ModelProvider, configuredProviderId: string): ModelProvider {
  return {
    id: configuredProviderId,
    get supports() { return provider.supports; },
    get toolResultMedia() { return provider.toolResultMedia; },
    generate: (request) => provider.generate(projectModelRequestForProviderToolResultMedia(provider, request)),
    ...(provider.stream === undefined
      ? {}
      : {
          async *stream(request) {
            const physicalRequest = projectModelRequestForProviderToolResultMedia(provider, request);
            yield* provider.stream!(physicalRequest);
          }
        }),
  };
}

function instrumentStrictReleaseTerminalTools(
  tools: readonly ToolDefinition[],
  ledger: TuiReleaseRuntimeObservationLedger,
  runtimeRunIndex: number,
): ToolDefinition[] {
  return tools.map((tool) => {
    if (!tool.name.startsWith("terminal.")) return tool;
    return {
      ...tool,
      async execute(input, context) {
        const callId = typeof (input as Record<string, unknown>).callId === "string"
          ? (input as Record<string, unknown>).callId as string
          : undefined;
        if (callId === undefined || callId.length === 0) {
          throw new Error("Terminal-Bench release terminal operation is missing its runtime tool-call ID.");
        }
        ledger.recordToolPlan(runtimeRunIndex, [{ id: callId, name: tool.name, arguments: input }]);
        try {
          const result = await tool.execute(input, context);
          ledger.recordCompletedTool(runtimeRunIndex, { id: callId, name: tool.name, ok: true });
          return result;
        } catch (error) {
          ledger.recordCompletedTool(runtimeRunIndex, { id: callId, name: tool.name, ok: false });
          throw error;
        }
      },
    };
  });
}

function readCodeWorkerHarnessTrace(
  traceFile: string,
  fallback: readonly TraceEvent[],
): readonly TraceEvent[] {
  try {
    const records = splitLiteral(readFileSync(traceFile, "utf8"), "\n")
      // A literal separator, split without consulting String.prototype[Symbol.split].
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as TraceEvent);
    return records.length > 0 ? records : fallback;
  } catch {
    return fallback;
  }
}

function isCodeWorkerRunOutput(value: unknown): value is RunOutput {
  return value !== null && typeof value === "object" &&
    typeof (value as { readonly id?: unknown }).id === "string" &&
    Array.isArray((value as { readonly toolResults?: unknown }).toolResults);
}

/** The code-worker turn limit without --max-turns; `omega code-worker --help` prints it. */
export const DEFAULT_CODE_WORKER_MAX_TURNS = 1_000;

/**
 * This is deliberately not a generic environment bypass. The exact Terminal-Bench child-process
 * capability is required before replacing the normal 1,000-turn code-worker cap with the runtime's
 * explicit unbounded mode. The current code-worker surface has no progress watchdog or
 * continuation cap; recording that fact makes it auditable with the applied limits.
 */
export function resolveCodeWorkerChatRuntimeLimits(
  input: Pick<RunCodeWorkerChatRuntimeInput, "args" | "env">
): CodeWorkerChatRuntimeLimits {
  const releasePolicy = resolveTerminalBenchReleasePolicy(input.env ?? process.env);
  if (releasePolicy.releaseGate && input.args.includes("--max-turns")) {
    throw new Error("Terminal-Bench release mode prohibits --max-turns; its run must remain unbounded.");
  }
  return {
    ...(releasePolicy.unboundedTurns
      ? { unboundedTurns: true }
      : { maxTurns: numberArg(input.args, "--max-turns") ?? DEFAULT_CODE_WORKER_MAX_TURNS, unboundedTurns: false }),
    releaseGate: releasePolicy.releaseGate,
    providerOperationDeadline: releasePolicy.providerOperationDeadline,
    terminalToolTimeoutMs: releasePolicy.terminalToolTimeoutMs,
    progressWatchdog: "none",
    continuationCap: "none"
  };
}

function codeWorkerModelProvider(
  input: Pick<RunCodeWorkerChatRuntimeInput, "args" | "provider">,
  trace: InMemoryTraceSink,
  transportPolicy: ModelTransportRetryPolicy,
  provider: ModelProvider = input.provider
): ModelProvider {
  return input.args.includes("--no-model-retry")
    ? provider
    : createRetryingModelProvider(provider, {
        ...transportPolicy,
        jitter: "full", resendStreamCutBeforeOutput: true, resendGatewayErrorStatus: true, connectionBackoff: {},
        // A provider-declared refusal or overload has no completion to replay. The generic transient
        // classifier recognizes HTTP failures, but it cannot override a typed transport veto: a request
        // marked non-retryable/non-replayable, aborted, or past the request phase may already have
        // reached the model and must never be replayed.
        isTransient: (error) => !hasCodeWorkerRetryVeto(error) && (
          isTransientModelError(error) || isSafeCodeWorkerTransportFailure(error)
        ),
        isAdditionalReplaySafe: (error) => isRefusedModelRequest(error) || isExplicitCodeWorkerProviderOverload(error),
        onRetry: ({ attempt, delayMs, error, resentAfterCut, cutCause }) => {
          recordCodeWorkerModelRetry(trace, input.provider.id, attempt, delayMs, error, resentAfterCut === true ? cutCause : undefined);
        }
      });
}

export function isExplicitCodeWorkerProviderOverload(error: unknown): boolean {
  return isTransientModelError(error)
    && isVendorBrownout(error)
    && brownoutReason(error) === "overloaded";
}

/**
 * Codex transport errors intentionally redact their low-level cause from the public message. When
 * the typed request failure explicitly proves replay safety, retain that signal even if the cause
 * chain is unavailable to the generic transient classifier. The shared wrapper still rejects an
 * explicit replaySafe:false and never replays a stream once model-visible output escaped.
 */
export function isSafeCodeWorkerTransportFailure(error: unknown): boolean {
  const graph = codeWorkerErrorGraph(error);
  if (graph.truncated || graph.entries.some(codeWorkerErrorEntryHasRetryVeto)) {
    return false;
  }
  return graph.entries.some((entry) =>
    errorStringField(entry, "code") === "CODEX_TRANSPORT_REQUEST_FAILED"
    && errorStringField(entry, "phase") === "request"
    && errorBooleanField(entry, "replaySafe") === true
    && errorBooleanField(entry, "retryable") !== false
  );
}

/** Typed transport safety signals veto every retry path, including generic HTTP transient handling. */
function hasCodeWorkerRetryVeto(error: unknown): boolean {
  const graph = codeWorkerErrorGraph(error);
  return graph.truncated || graph.entries.some(codeWorkerErrorEntryHasRetryVeto);
}

function codeWorkerErrorEntryHasRetryVeto(entry: unknown): boolean {
  const replaySafe = codeWorkerErrorField(entry, "replaySafe");
  const retryable = codeWorkerErrorField(entry, "retryable");
  const phase = codeWorkerErrorField(entry, "phase");
  const name = codeWorkerErrorField(entry, "name");
  const code = codeWorkerErrorField(entry, "code");
  return (
    replaySafe === UNREADABLE_CODE_WORKER_ERROR_FIELD ||
    retryable === UNREADABLE_CODE_WORKER_ERROR_FIELD ||
    phase === UNREADABLE_CODE_WORKER_ERROR_FIELD ||
    name === UNREADABLE_CODE_WORKER_ERROR_FIELD ||
    code === UNREADABLE_CODE_WORKER_ERROR_FIELD ||
    replaySafe === false ||
    retryable === false ||
    (typeof phase === "string" && phase !== "request") ||
    name === "AbortError" ||
    code === "ABORT_ERR"
  );
}

const CODE_WORKER_ERROR_GRAPH_MAX_DEPTH = 12;
const CODE_WORKER_ERROR_GRAPH_MAX_NODES = 64;
const UNREADABLE_CODE_WORKER_ERROR_FIELD = Symbol("unreadable-code-worker-error-field");

function codeWorkerErrorGraph(error: unknown): {
  readonly entries: readonly unknown[];
  readonly truncated: boolean;
} {
  const entries: unknown[] = [];
  const pending: Array<{ readonly entry: unknown; readonly depth: number }> = [{ entry: error, depth: 0 }];
  const scheduled = new WeakSet<object>();
  if (isCodeWorkerInspectable(error)) scheduled.add(error);
  let truncated = false;

  while (pending.length > 0 && !truncated) {
    if (entries.length >= CODE_WORKER_ERROR_GRAPH_MAX_NODES) {
      truncated = true;
      break;
    }
    const current = pending.pop()!;
    entries.push(current.entry);

    const enqueue = (entry: unknown): void => {
      if (entry === undefined) return;
      if (isCodeWorkerInspectable(entry)) {
        if (scheduled.has(entry)) return;
        scheduled.add(entry);
      }
      if (current.depth >= CODE_WORKER_ERROR_GRAPH_MAX_DEPTH) {
        truncated = true;
        return;
      }
      if (entries.length + pending.length >= CODE_WORKER_ERROR_GRAPH_MAX_NODES) {
        truncated = true;
        return;
      }
      pending.push({ entry, depth: current.depth + 1 });
    };

    const cause = codeWorkerErrorField(current.entry, "cause");
    if (cause === UNREADABLE_CODE_WORKER_ERROR_FIELD) {
      truncated = true;
      continue;
    } else {
      enqueue(cause);
    }
    if (truncated) continue;

    if (
      current.entry instanceof AggregateError ||
      errorStringField(current.entry, "name") === "AggregateError"
    ) {
      const aggregateErrors = codeWorkerErrorField(current.entry, "errors");
      if (!Array.isArray(aggregateErrors)) {
        truncated = true;
        continue;
      }
      try {
        for (const aggregateError of aggregateErrors) {
          enqueue(aggregateError);
          if (truncated) break;
        }
      } catch {
        truncated = true;
      }
    }
  }
  return { entries, truncated };
}

function codeWorkerErrorField(error: unknown, field: string): unknown {
  const record = objectRecord(error);
  if (record === undefined) return undefined;
  try {
    return record[field];
  } catch {
    return UNREADABLE_CODE_WORKER_ERROR_FIELD;
  }
}

function isCodeWorkerInspectable(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function errorStringField(error: unknown, field: string): string | undefined {
  const value = codeWorkerErrorField(error, field);
  return typeof value === "string" ? value : undefined;
}

function errorBooleanField(error: unknown, field: string): boolean | undefined {
  const value = codeWorkerErrorField(error, field);
  return typeof value === "boolean" ? value : undefined;
}

function codeWorkerTransportRetryPolicy(
  input: Pick<RunCodeWorkerChatRuntimeInput, "args">
): ModelTransportRetryPolicy {
  const maxRetries = input.args.includes("--no-model-retry") ? 0 : numberArg(input.args, "--model-retries");
  return resolveModelTransportRetryPolicy({ totalRetryBudgetMs: 600_000, ...(maxRetries === undefined ? {} : { maxRetries }) });
}

function recordCodeWorkerModelRetry(
  trace: InMemoryTraceSink,
  providerId: string,
  attempt: number,
  delayMs: number,
  error: unknown, cutCause?: string
): void {
  const anchor = [...trace.events].reverse().find((event) => event.kind === "model.requested")
    ?? trace.events.find((event) => event.kind === "run.started");
  if (anchor === undefined) {
    return;
  }
  const details = boundedModelErrorDetails(error);
  trace.record(traceEvent(anchor.traceId, anchor.runId, "model.retry", {
    protocol: OMEGA_MODEL_RETRY_PROTOCOL,
    providerId,
    attempt,
    delayMs,
    reason: details.message,
    ...(details.name !== undefined ? { errorName: details.name } : {}),
    ...(details.code !== undefined ? { errorCode: details.code } : {}),
    ...(details.causeName !== undefined ? { causeName: details.causeName } : {}),
    ...(details.causeCode !== undefined ? { causeCode: details.causeCode } : {}), ...(cutCause !== undefined ? { resent_after_cut: true, cut_cause: cutCause } : {})
  }));
}

function boundedModelErrorDetails(error: unknown): {
  readonly message: string;
  readonly name?: string;
  readonly code?: string;
  readonly causeName?: string;
  readonly causeCode?: string;
} {
  const record = objectRecord(error);
  const cause = objectRecord(record?.cause);
  const code = stringErrorField(record, "code");
  const causeCode = stringErrorField(cause, "code");
  return {
    message: boundedModelErrorText(error instanceof Error ? error.message : String(error), 240),
    ...(error instanceof Error ? { name: error.name } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(cause?.name !== undefined && typeof cause.name === "string" ? { causeName: boundedModelErrorText(cause.name, 80) } : {}),
    ...(causeCode !== undefined ? { causeCode } : {})
  };
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return isCodeWorkerInspectable(value) ? value as Record<string, unknown> : undefined;
}

function stringErrorField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  if (typeof value !== "string" && typeof value !== "number") {
    return undefined;
  }
  return boundedModelErrorText(String(value), 120);
}

function boundedModelErrorText(value: string, maxChars: number): string {
  const redacted =
    regExpReplace(value, /(authorization|bearer|api[-_ ]?key|access[-_ ]?token)(\s*[:=]\s*)[^\s,;]+/gi, "$1$2[redacted]")
    .trim();
  return redacted.length <= maxChars ? redacted : `${redacted.slice(0, maxChars)}...`;
}

function agentWithAlphaParityProfile(
  agent: AgentSpec,
  tools: readonly ToolDefinition[],
  completionInstructions?: string
): AgentSpec {
  return {
    ...agent,
    instructions: appendCompletionInstructions(agent.instructions, completionInstructions),
    tools: tools.map((tool) => tool.name)
  };
}

export function codeWorkerChatToolRegistry(input: RunCodeWorkerChatRuntimeInput) {
  const tools = registerTerminalTools(undefined, codeWorkerTerminalToolOptions(input.args, input.env));
  if (input.preparedMailboxBridge !== undefined) {
    registerCodeWorkerSupervisorTool(tools, {
      args: input.args,
      bridge: input.preparedMailboxBridge,
      sandboxRoot: input.sandboxRoot,
      ...(input.workerControlResponder !== undefined ? { responderProfile: input.workerControlResponder } : {})
    });
  }
  return tools;
}

export function codeWorkerTerminalToolOptions(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): {
  readonly maxStdoutChars?: number;
  readonly maxStderrChars?: number;
  readonly defaultTimeoutMs?: number;
} {
  const releasePolicy = resolveTerminalBenchReleasePolicy(env);
  if (releasePolicy.releaseGate && args.includes("--tool-timeout-ms")) {
    throw new Error("Terminal-Bench release mode prohibits --tool-timeout-ms; terminal tool deadlines are disabled by the validated gate.");
  }
  return cleanJsonObject({
    maxStdoutChars: numberArg(args, "--max-stdout-chars"),
    maxStderrChars: numberArg(args, "--max-stderr-chars"),
    defaultTimeoutMs: releasePolicy.releaseGate
      ? 0
      : nodeTimeoutArg(args, "--tool-timeout-ms") ?? releasePolicy.terminalToolTimeoutMs
  }) as {
    readonly maxStdoutChars?: number;
    readonly maxStderrChars?: number;
    readonly defaultTimeoutMs?: number;
  };
}

export function codeWorkerChatRuntimeRunInput(
  args: readonly string[],
  input: Pick<RunCodeWorkerChatRuntimeInput, "task" | "sandboxRoot" | "profile" | "mailboxBridgeRunSessionId" | "signal">
): RunInput {
  return {
    input: input.task,
    ...(input.mailboxBridgeRunSessionId !== undefined ? { sessionId: input.mailboxBridgeRunSessionId } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    workspaceId: valueAfter(args, "--workspace-id") ?? "local",
    metadata: cleanJsonObject({
      surface: "omega-code-worker-chat",
      sandboxRoot: input.sandboxRoot,
      ...(input.profile !== undefined ? { terminalWorkerProfileId: input.profile.profileId } : {}),
      ...(jsonObjectArg(args, "--metadata-json") ?? {})
    })
  };
}

export function codeWorkerChatSandboxPolicy(input: Pick<RunCodeWorkerChatRuntimeInput, "args" | "sandboxRoot" | "profile">) {
  return {
    mode: "local" as const,
    root: input.sandboxRoot, confineShell: resolveSurfaceShellConfinement(input.args), unattended: true, // default `auto` (audit L05-F18)
    inheritEnv: hasFlag(input.args, "--inherit-env"), env: { ...omegaToolCallEnv("omega code-worker") },
    ...(hasFlag(input.args, "--no-command-approval")
      ? {}
      : { commandApproval: operatorCommandApprovalPolicy(input.profile?.commandApprovalPolicy), commandApprover: refuseUnattendedCommand })
  };
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && value.length > 0 && !value.startsWith("--") ? value : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function requiredAlphaSandboxKind(value: string | undefined): string {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
    throw new TypeError("--alpha-parity with sandboxFactory requires an explicit normalized sandboxKind");
  }
  return value;
}

function terminalBenchOfficialGraderAuthority(
  input: Pick<
    RunCodeWorkerChatRuntimeInput,
    "args" | "env" | "officialGraderAuthority" | "sandboxFactory" | "sandboxKind"
  >
): typeof OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY | undefined {
  const authority = input.officialGraderAuthority;
  if (authority === undefined) {
    return undefined;
  }
  if (authority !== OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY) {
    throw new Error("Unrecognized Terminal-Bench official grader authority.");
  }
  const env = input.env ?? process.env;
  if (
    !input.args.includes("--alpha-parity") ||
    input.sandboxFactory === undefined ||
    input.sandboxKind !== "container" ||
    !envFlagOn(env.OMEGA_TB_OFFICIAL_RUN) ||
    typeof env.OMEGA_TB_HARBOR_TRIAL_NAME !== "string" ||
    env.OMEGA_TB_HARBOR_TRIAL_NAME.trim().length === 0
  ) {
    throw new Error(
      "Terminal-Bench official grader authority requires an official alpha run bound to a named Harbor trial and injected container sandbox."
    );
  }
  return authority;
}

/** True when an env var is set to a truthy value ("1"/"true"/"on"/"yes", case-insensitive). */
function envFlagOn(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return v === "1" || v === "true" || v === "on" || v === "yes";
}

function numberArg(args: readonly string[], flag: string): number | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected numeric value for ${flag} (the value given is not shown).`);
  }
  return parsed;
}

function nodeTimeoutArg(args: readonly string[], flag: string): number | undefined {
  const value = numberArg(args, flag);
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_NODE_TIMEOUT_MS) {
    throw new Error(`${flag} must be a positive safe integer no greater than ${MAX_NODE_TIMEOUT_MS} (the value given is not shown).`);
  }
  return value;
}

function codeWorkerSpendBudget(
  input: Pick<RunCodeWorkerChatRuntimeInput, "args" | "provider">,
  defaultEnabled: boolean
): OmegaSpendBudgetPolicy | undefined {
  // GATE-CMP-018 round 7 — this function names NO `--spend-*` flag any more, and that is the repair.
  // Rounds 4 and 5 fixed the two ENCODINGS; what stayed silent was a family member nobody reads. The
  // accepted set lived here as a `--spend-` PREFIX match in `code-worker-spend-argv.ts` while the read
  // set lived here as six string LITERALS, so `--spend-max-usdd 5`, `--spend-max-requests 3` and even
  // the bare `--spend- 5` were normalized, handed on, and read by nobody: measured at round 6's tip,
  // 6 model calls and an empty spend trace — byte-identical to passing no spend flag at all — against
  // 1 call and `model.spend_budget.blocked` for `--spend-max-tokens 11`. Both sets are now derived by
  // walking `CODE_WORKER_SPEND_FLAGS`, so they cannot drift, and an undeclared member is refused
  // before any inference instead of configuring nothing.
  return codeWorkerSpendPolicy(readCodeWorkerSpendFlags(input.args), {
    providerId: input.provider.id,
    defaultEnabled
  });
}

function jsonObjectArg(args: readonly string[], flag: string): JsonObject | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) return undefined;
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must be a JSON object.`);
  }
  return parsed;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    output[key] = raw as JsonValue;
  }
  return output as JsonObject;
}

/**
 * Whether `omega code-worker` builds its tool forge: the organ is on, and the directory is not running REDUCED.
 *
 * A forged tool runs model-written code that can read files and reach the network (forge-sandbox.ts), and this worker
 * has nobody to ask. So in a directory that is reduced when the run starts the forge is not built: neither control is
 * offered, and no stored forged tool is loaded. A reduced decision recorded later is caught per call: the forge's tools
 * stop the run from then on ({@link codeWorkerReducedApprovalRequirement}). In a reduced directory this prints
 * the session's one notice line, which names the command that trusts the directory, and says the forge is off.
 */
function codeWorkerForgeOn(organOn: boolean, input: Pick<RunCodeWorkerChatRuntimeInput, "sandboxRoot" | "env">): boolean {
  if (directoryTrustAutoApprovalGate({ workspaceRoot: input.sandboxRoot, env: input.env ?? process.env })()) return organOn;
  process.stderr.write(codeWorkerReducedNotice(input, organOn));
  return false;
}

/** The one line `omega code-worker` prints when it starts in a REDUCED directory. */
function codeWorkerReducedNotice(input: Pick<RunCodeWorkerChatRuntimeInput, "sandboxRoot">, forgeOrganOn: boolean): string {
  return reducedTrustSessionNotice({
    surface: "omega code-worker",
    directory: input.sandboxRoot,
    outcome: "stop",
    ...(forgeOrganOn ? { extra: "the tool forge is off, since a forged tool can read files and reach the network" } : {})
  });
}

/**
 * The default path's `approvalRequired`: in a REDUCED directory, a tool that reaches the network (`terminal.exec`) and
 * the forge's controls and tools (when the run built a forge) go to {@link codeWorkerReducedApproveTool}. Trust is read
 * on every call, for both: after a reduced decision recorded mid-run, the next `terminal.exec` or forge tool stops the run.
 */
function codeWorkerReducedApprovalRequirement(
  input: Pick<RunCodeWorkerChatRuntimeInput, "sandboxRoot" | "env">,
  forge: ForgeToolMembership | undefined
): ReturnType<typeof firstApprovalRequirement> {
  const trust = directoryTrustAutoApprovalGate({ workspaceRoot: input.sandboxRoot, env: input.env ?? process.env });
  return firstApprovalRequirement(reducedNetworkApprovalRequirement(trust), reducedForgeApprovalRequirement(trust, forge));
}

/**
 * The default path's approval handler. It never approves. In a REDUCED directory, `terminal.exec`, a tool that reaches
 * the network and the forge's tools stop the run ({@link ReducedDirectoryRunStopped}, which names the command that trusts
 * the directory): nobody can answer, and a refused call used to let the run go on and end as a success. Anything
 * else is refused, in a reduced directory with the shared unattended reason, otherwise with the runtime's own
 * no-handler refusal, so a trusted directory refuses exactly what it refused when no handler was wired.
 */
function codeWorkerReducedApproveTool(
  input: Pick<RunCodeWorkerChatRuntimeInput, "sandboxRoot" | "env">,
  forge?: ForgeToolMembership, governed?: ToolApprovalHandler // --forge-governed's approver, asked when trust withholds nothing
): (request: ToolApprovalRequest, context?: unknown) => Promise<ToolApprovalDecision> {
  const trust = directoryTrustAutoApprovalGate({ workspaceRoot: input.sandboxRoot, env: input.env ?? process.env });
  const isForgeCall = forgeCallsByName(forge);
  return async (request, context) => {
    const stop = reducedRunStopFor(request, {
      trustAllowsAutoApprovals: trust,
      directory: input.sandboxRoot,
      why: CODE_WORKER_NOBODY_CAN_ANSWER,
      ...(isForgeCall !== undefined ? { isForgeCall } : {})
    });
    if (stop !== undefined) throw stop;
    const withheld = unattendedReducedTrustDecision({ request, trustAllowsAutoApprovals: trust(), hint: RE_DECIDE_WITH_OMEGA_CHAT });
    return withheld !== undefined && !withheld.approved
      ? withheld
      : governed !== undefined ? governed(request, context as RuntimeContext) : { approved: false, reason: "Tool approval is required, but no approval handler is configured." };
  };
}

/** Why nobody can answer `omega code-worker`, in a stop's message. */
const CODE_WORKER_NOBODY_CAN_ANSWER = "omega code-worker has no way to ask";

/**
 * `--alpha-parity`: a call the REDUCED directory withheld that is a command or a network tool stops the run
 * ({@link ReducedDirectoryRunStopped}); anything else returns `withheld` (`undefined`: the profile's own handler decides).
 */
function codeWorkerReducedRunStop(
  request: ToolApprovalRequest,
  withheld: ToolApprovalDecision | undefined,
  input: Pick<RunCodeWorkerChatRuntimeInput, "sandboxRoot">
): ToolApprovalDecision | undefined {
  const stop = withheld !== undefined && !withheld.approved
    ? reducedRunStopFor(request, { trustAllowsAutoApprovals: () => false, directory: input.sandboxRoot, why: CODE_WORKER_NOBODY_CAN_ANSWER })
    : undefined;
  if (stop !== undefined) throw stop;
  return withheld;
}

// `--confine-shell` (audit L05-F18). Imported last (imports are hoisted) so the lines above keep the numbers the docs cite.
import { resolveSurfaceShellConfinement } from "./shell-confinement-flag.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpReplace, splitLiteral } from "./own-fields.js";

/**
 * The code worker's `commandApprover`: no. Without one, the sandbox would put a `requires_approval` command to the
 * run's `approveTool`, which a worker profile's `auto-approve` governance answers yes; the worker has no way to ask a
 * person, and it attests its `requireApprovalFor` patterns as refusals (`codeWorkerSandboxRestrictions`).
 */
function refuseUnattendedCommand(): boolean {
  return false;
}

/**
 * The worker profile is a file a project can ship, so its policy never opts in to the run's approval gate: `ask` is
 * an operator choice made in code (`LocalSandbox` policy), and is dropped here. Without a profile, the default policy.
 */
function operatorCommandApprovalPolicy(fromProfile: typeof DEFAULT_CODE_WORKER_COMMAND_APPROVAL_POLICY | NonNullable<RunCodeWorkerChatRuntimeInput["profile"]>["commandApprovalPolicy"] | undefined) {
  if (fromProfile === undefined) return DEFAULT_CODE_WORKER_COMMAND_APPROVAL_POLICY;
  const { ask: _ask, ...rest } = fromProfile as { ask?: unknown };
  return rest as typeof fromProfile;
}

import { builtInToolCallName as codeWorkerBuiltInToolCallName, terminalExecArgumentsNeedShell as codeWorkerTerminalExecNeedsShell } from "@omega/core";
import { SHELL_LIKE_TOOL_NAMES as CODE_WORKER_SHELL_TOOLS, SHELL_LINE_ESCALATIONS as CODE_WORKER_SHELL_LINE_ESCALATIONS, terminalCommandEscalation } from "./chat/approval-gate.js";
import { commandLineFromArgs as codeWorkerCommandLineFromArgs } from "./chat/utils.js";

function codeWorkerCommandEscalation(request: ToolApprovalRequest) {
  const builtIn = codeWorkerBuiltInToolCallName(request) ?? "";
  const command = codeWorkerCommandLineFromArgs(request.arguments);
  if (command.length === 0 || (!CODE_WORKER_SHELL_TOOLS.has(builtIn) && builtIn !== "")) return undefined;
  const rawArgs = request.arguments as Record<string, unknown> | undefined;
  const stdin = rawArgs !== undefined && typeof rawArgs["stdin"] === "string" ? rawArgs["stdin"] : undefined;
  const cwd = rawArgs !== undefined && typeof rawArgs["cwd"] === "string" ? rawArgs["cwd"] : undefined;
  const structured = builtIn === "terminal_exec" && !codeWorkerTerminalExecNeedsShell(request.arguments);
  return terminalCommandEscalation(command, {
    ...(structured ? { escalateFileWrites: true } : CODE_WORKER_SHELL_LINE_ESCALATIONS),
    ...(stdin !== undefined ? { stdin } : {}),
    ...(cwd !== undefined ? { cwd } : {})
  });
}
