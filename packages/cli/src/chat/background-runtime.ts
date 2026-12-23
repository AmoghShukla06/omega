import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { hasControlPromptTransport, withConfirmSignal } from "./terminal-io.js";
import {
  LocalSandbox,
  createContextRotDetector,
  createOmega,
  policyFromSelection,
  resolveSelection,
  type AgentSpec,
  type DurableRunRecord,
  type DurableRunStore,
  type MemoryStore,
  type Message,
  type ModelProvider,
  type ModelStreamEvent,
  type OmegaApp,
  type OmegaPreActionAuthorizer,
  type OrgModelPolicy,
  type RunInput,
  type SurfaceParityAttestation,
  type ToolDefinition
} from "@omega/core";
import { ownField, setOwn } from "../own-fields.js";
import { chatApprovalRequirement, createUntrustedTurnReadTracker, makeChatApproveTool, trifectaEgressApprovalRequirement, withTrifectaEgressReason } from "./approval-gate.js"; import { chatNobodyCanAnswer, insideBackgroundLane, outsideBackgroundLane, reducedDirectoryRunStop, runAsBackgroundLane, stopReducedCallsNobodyCanAnswer } from "./reduced-run-stop.js";
import { enforceDeclinedWrites } from "./declined-write-gate.js";
import { directoryTrustAutoApprovalGate } from "./directory-trust.js";
import { attestBackgroundLaneSurface } from "./background-surface-attestation.js";
import { askingAsLane, type LaneApprovalScope, type LaneConfirm } from "./lane-approval-origin.js";
import { createBackgroundLaneAbortRegistry } from "./background-abort.js"; import { createBackgroundLaneGate } from "./background-lane-gate.js";
import {
  scriptLaneRetryHint,
  appendBackgroundMergeReceipt,
  BACKGROUND_LANE_PROTOCOL,
  buildBackgroundArtifactProvenance,
  backgroundTaskFromArtifact,
  backgroundTaskFromRecord,
  backgroundTaskToRecord,
  buildMergeBackgroundArtifactPrompt,
  findBackgroundTask,
  formatBackgroundArtifactOnlyWorkspaceNotice,
  formatBackgroundCancelUnavailable,
  formatBackgroundLaneClosed,
  formatBackgroundCancelled,
  formatBackgroundResumeUnavailable,
  formatBackgroundResumed,
  formatBackgroundStarted,
  formatBackgroundBestOfStarted,
  formatBackgroundUsage,
  formatWorktreeSweepFailureNote,
  formatWorktreeSweepReceipt,
  nextBackgroundTaskOrdinal,
  parseBackgroundCommand,
  type ChatBackgroundArtifact,
  type ChatBackgroundMergeEditDelta,
  type ChatBackgroundTask
} from "./background-tasks.js";
import {
  backgroundMergeEventNames,
  backgroundMergePathsOverlap,
  backgroundTaskSettlementEventNames,
  type ChatBackgroundMergedHandler,
  type ChatBackgroundTaskSettlementHandler,
  type ChatBackgroundTaskSettlementStatus,
} from "./background-task-events.js";
import {
  exportBackgroundWorktreePatch,
  prepareBackgroundWorktree,
  removeBackgroundWorktree,
  summarizeBackgroundWorktree
} from "./background-worktrees.js";
import { commitTaskTreeLaneBase, taskTreeLaneAgentId, taskTreeLaneBaseFor } from "./background-worktree-base.js";
import {
  createWorktreeSweepFsIo,
  resolveWorktreeSweepMaxAgeMs,
  runWorktreeSweep,
  type WorktreeSweepFsIo,
  type WorktreeSweepLaneRecord
} from "./worktree-sweep.js";
import { chatStyleFor } from "./theme.js";
import type { ChatBrowserAutonomy, ChatPermissionMode } from "./operator-state.js";
import type { ChatBrowserOriginPolicy } from "./browser-origin-policy.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  formatTaskTreeNodeArtifact,
  type TaskTreeNodeArtifactInput,
  type TaskTreeNodeArtifactResult
} from "./task-tree-node-artifacts.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { createLaneEnvironment } from "./lane-environment.js";
import {
  persistBackgroundArtifacts,
  persistBackgroundTaskRecords,
  restoreBackgroundArtifacts,
  restoreBackgroundTaskRecords
} from "./session-controls.js";
import {
  buildChatSubAgent,
  CHAT_SUBAGENTS,
  type ChatSubAgentDescriptor
} from "./subagents.js";
import { chatLaneTools } from "./tool-surface.js";
import { SCRIPT_NOT_APPROVED, ScriptPermissionApprovalRequiredError } from "./background-script-lane.js";
import { AGENT_DEFINITION_CHANGED, OrchestrationRosterChangedError, orchestrationAgentFingerprint, readApprovedOrchestrationRoster } from "./orchestration-script-journal.js";
import type {
  BackgroundTaskToolStartResult,
  BackgroundTaskToolStartSpec
} from "./background-task-tool.js";
import { resolveChatProviderGetter } from "./provider-ref.js";
import { DEFAULT_CHAT_MAX_RETRIES } from "./retry-policy.js";
import { runTurnWithRetry } from "./tui/turn-retry.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import {
  buildK1Display, createK1Identity, extendK1Display, isK1DisplayFor, k1OriginalRedactions,
  type K1DisplayInput, type K1FieldInput, type K1Part
} from "./decision-surface-envelope.js";
import { contentToText, writeOut } from "./utils.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { buildDeepResearchPrompt, writeDeepResearchBrief } from "./deep-research.js";
import type { TurnToolCallBudget } from "./turn-tool-call-budget.js";
import { backgroundToolCallBudget, backgroundToolCallAllowanceAvailable, type CapturedBackgroundToolCallBudget } from "./background-tool-call-budget.js";
import { createBackgroundExecutionRecorder } from "./background-execution-receipt.js";
import { dependencyBlocker, taskTreeEvidenceForRoot } from "./task-tree-society/evidence.js";
import { taskTreeBackgroundRetryEligible } from "./task-tree-background-retry.js";
import { backgroundObjectField } from "./background-own-fields.js";
import {
  diffSizeFromStat,
  rankBackgroundBestOfCandidates,
  runBackgroundVerification,
  type BackgroundBestOfAttemptSummary,
  type BackgroundBestOfMetadata
} from "./background-best-of-n.js";
import { captureLaneTranscript, laneTranscriptToHistory, legacyLaneTranscript } from "./lane-transcript.js";
import { ModelCallAccount } from "./model-call-account.js";
import { modelCallChild } from "./turn-cost.js";
import { createSteerRegistry, formatSteerRegisteredReceipt, type SteerTarget } from "./steer-delivery.js";
import type { ChatBackgroundWorkflowRunRef } from "./background-workflow-ref.js";
import type { ChatBackgroundTaskStatus } from "./background-tasks.js";

export interface ChatBackgroundRuntimeInput {
  readonly app: Pick<OmegaApp, "runtime">;
  readonly provider: ModelProvider;
  readonly getProvider?: () => ModelProvider;
  readonly memory: MemoryStore;
  readonly tools: readonly ToolDefinition[];
  readonly io: ChatCommandIo;
  /**
   * The session's approval channel for lanes, defaulting to `io`. An injected `confirm` opens the
   * surface's approval UI. Shared-runtime lanes may also use the scoped line transport.
   * An isolated gate without `confirm` fails closed; neither path opens a separate terminal reader.
   */
  readonly approvalIo?: ChatCommandIo;
  readonly isTty: boolean;
  readonly json: boolean;
  readonly sessionStore: DurableRunStore;
  readonly sessionRecord: DurableRunRecord;
  readonly sessionId: string;
  readonly projectId: string;
  /** The chat user (`--user`); absent names no user. */
  readonly userId?: string;
  readonly workspaceRoot: string;
  /** A project-owned test/verification command gates best-of-N coding attempts. */
  readonly verificationCommand?: string | undefined;
  readonly getAgentSpec: () => AgentSpec;
  readonly getHistory: () => readonly Message[];
  /** @deprecated Lane gates do not read the foreground session's command prefixes. */
  readonly approvedCommandPrefixes?: () => readonly string[];
  /** GATE-CT-018 — the chat conversation's declined write paths, carried into every lane it starts. */
  readonly declinedWritePaths?: string[];
  /** The session mode; a lane can use `auto-edit` only if it was active at launch. */
  readonly permissionMode?: () => ChatPermissionMode;
  readonly browserAutonomy?: () => ChatBrowserAutonomy;
  /** The origin policy the session's browser tools run with; each lane attests it. Required: an omission is a type error, never `unrestricted`. */
  readonly browserOriginPolicy: ChatBrowserOriginPolicy;
  readonly maxRetries?: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly preActionAuthorizer?: OmegaPreActionAuthorizer;
  /** Current outer-turn ledger. A lane captures this object once at launch. */
  readonly getToolCallBudget?: () => TurnToolCallBudget | undefined;
  /** Fixed roster used when a live roster getter is not supplied. */
  readonly subagents?: readonly ChatSubAgentDescriptor[];
  /** Reads the session roster for each launch, including the current workspace trust decision. */
  readonly getSubagents?: () => readonly ChatSubAgentDescriptor[];
  /** Session model ceiling applied to the effective model of a tool-started lane. */
  readonly orgPolicy?: OrgModelPolicy;
  /** Called after a lane has been assigned its worktree and entered the running state. */
  readonly onTaskStarted?: (task: ChatBackgroundTask) => void;
  readonly onTaskSettled?: ChatBackgroundTaskSettlementHandler;
  readonly onBackgroundMerged?: ChatBackgroundMergedHandler;
  /**
   * SOC-S2 — told the usage of each model response a lane's run gets (every attempt, also one that later fails or
   * is cancelled), so the chat's `/cost`, `/tokens` and budget sentinel count background and task-tree lanes.
   */
  readonly onLaneUsage?: (
    usage: { readonly inputTokens?: number; readonly outputTokens?: number } | undefined,
    child?: { readonly id: string; readonly model: string; readonly providerId?: string; readonly route?: ModelProvider["route"] }
  ) => void;
  /** W2-00 test seam: injected fs effects for the orphaned-worktree sweep (default: real `$TMPDIR` root). */
  readonly worktreeSweepFs?: WorktreeSweepFsIo;
}

export interface ChatBackgroundMergeRoute {
  readonly taskId: string;
  readonly artifactId: string;
  readonly prompt: string;
}

export interface ChatBackgroundMergeUnavailable {
  readonly id: string;
  readonly task?: ChatBackgroundTask;
}

export type ChatBackgroundFollowResult =
  | { readonly ok: true; readonly id: string; readonly status: ChatBackgroundTaskStatus }
  | { readonly ok: false; readonly id: string; readonly reason: "not_found" | "not_running" | "stopped" };

export interface ChatBackgroundRuntime {
  readonly tasks: readonly ChatBackgroundTask[];
  readonly getBackgroundTasks: () => readonly ChatBackgroundTask[];
  readonly waitForRunningBackgroundTasks: (maxMs: number) => Promise<void>;
  /** Bounded wait for one selected live lane; unrelated running lanes are never part of the wait. */
  readonly waitForBackgroundTask: (id: string, maxMs: number) => Promise<void>;
  /** Follow one running lane's visible model/tool stream without cancelling the lane. */
  readonly followBackgroundTask: (
    id: string,
    onOutput: (text: string) => void,
    signal?: AbortSignal,
  ) => Promise<ChatBackgroundFollowResult>;
  /**
   * Closes this runtime to new lane launches, aborts every live lane, releases registered
   * worktrees, and checkpoints the resulting terminal state. Safe to await more than once.
   */
  readonly shutdown: () => Promise<void>;
  /**
   * Process-exit detach: closes admission and aborts every in-flight lane TRANSPORT (the model
   * fetch dies with the signal, releasing the socket that would otherwise pin the event loop),
   * but deliberately does NOT cancel-and-checkpoint — task records stay "running" so the next
   * session restores them as resumable "stale", the same contract a crashed process leaves.
   * Synchronous and immediate: exit must never wait on a provider that ignores the abort.
   */
  readonly detachForExit: () => void;
  readonly startBackgroundTask: (args: string, commandJson: boolean) => Promise<void>;
  /** Starts the researcher lane with the deep-research contract and writes its brief to research/<slug>.md. */
  readonly startDeepResearchTask?: (question: string, commandJson: boolean) => Promise<void>;
  /**
   * GATE-CT-003 — these two RETURN their receipt instead of writing it. A synchronous command
   * receipt belongs to the command that produced it, and only its caller knows where that
   * command's output goes: in the TUI the slash dispatch reads a capture buffer, while this
   * runtime holds the raw process io. Writing here sent "No background task found for X" to a
   * stream the TUI never renders, and the screen fell through to `produced no output`.
   */
  readonly resumeBackgroundTask: (id: string, commandJson: boolean) => Promise<string>;
  readonly cancelBackgroundTask: (id: string, commandJson: boolean) => Promise<string>;
  readonly startBackgroundTaskFromTool: (spec: BackgroundTaskToolStartSpec) => Promise<BackgroundTaskToolStartResult>;
  readonly recordTaskTreeNodeArtifact: (artifact: TaskTreeNodeArtifactInput) => Promise<TaskTreeNodeArtifactResult>;
  readonly prepareMergeTask: (id: string) => ChatBackgroundMergeRoute | ChatBackgroundMergeUnavailable;
  readonly recordMergeReceipt: (input: ChatBackgroundMergeReceiptInput) => Promise<ChatBackgroundArtifact | undefined>;
  readonly checkpointBackgroundArtifacts: () => Promise<void>;
  readonly checkpointBackgroundTasks: () => Promise<void>;
  /**
   * Sends a follow-up to a lane. A running lane is steered: the message folds in at its next
   * tool-result boundary. A settled or stale lane is continued in place: the same task id runs again
   * with its own persisted transcript as history and the message as input, in the same worktree.
   */
  readonly continueBackgroundTask: (request: ChatBackgroundContinueRequest) => Promise<ChatBackgroundContinueResult>;
  /** Starts a lane whose body is not an agent run (a saved workflow). It is listed, cancelled and persisted like any lane. */
  readonly startExternalLane: (spec: ChatBackgroundExternalLaneSpec) => Promise<ChatBackgroundExternalLaneStart>;
  /** Runs an external lane body again on an existing, non-running task record. */
  readonly relaunchExternalLane: (id: string, spec: ChatBackgroundExternalLaneSpec) => Promise<ChatBackgroundExternalLaneStart>;
  /** `/resume-task` on a stale or failed external lane of `target` asks this resumer for the lane body. */
  readonly registerExternalLaneResumer: (target: string, resumer: ChatBackgroundExternalLaneResumer) => void;
}

/** Who sent a lane follow-up: the operator (slash command) or the main chat agent (tool call). */
export type ChatBackgroundMessageSource = "operator" | "chat-agent";

export interface ChatBackgroundContinueRequest {
  readonly id: string;
  readonly message: string;
  readonly source: ChatBackgroundMessageSource;
}

export type ChatBackgroundContinueRefusal =
  | "background_runtime_shutdown"
  | "cancelled"
  | "not_found"
  | "missing_message"
  | "unknown_agent"
  | "worktree_released"
  | "task_tree_lane"
  | "workflow_lane"
  | "script_lane"
  | "tool_budget_exhausted";

export type ChatBackgroundContinueResult =
  | {
      readonly ok: true;
      readonly mode: "steered";
      readonly id: string;
      readonly status: "running";
      readonly boundaryReachable: boolean;
      readonly receipt: string;
    }
  | {
      readonly ok: true;
      readonly mode: "continued";
      readonly id: string;
      readonly status: "running";
      readonly attempt: number;
      readonly carriedMessages: number;
      readonly worktree?: { readonly path: string; readonly branch: string; readonly baseRef: string };
      readonly artifactOnly?: true;
    }
  | {
      readonly ok: false;
      readonly id: string;
      readonly reason: ChatBackgroundContinueRefusal;
      readonly status?: ChatBackgroundTaskStatus;
    };

export interface ChatBackgroundExternalLaneContext {
  readonly taskId: string;
  /** Aborted by /cancel-task, shutdown and exit detach. */
  readonly signal: AbortSignal;
  /** Mutates the live task record; call `checkpoint` to persist it. */
  readonly update: (patch: { readonly workflowRun?: ChatBackgroundWorkflowRunRef }) => void;
  readonly checkpoint: () => Promise<void>;
  /** Writes a lane notice to the runtime io (stderr under --json). */
  readonly notify: (text: string) => void;
}

export interface ChatBackgroundExternalLaneOutcome {
  readonly status: "done" | "failed";
  readonly result?: string;
  readonly error?: string;
  readonly workflowRun?: ChatBackgroundWorkflowRunRef;
}

export interface ChatBackgroundExternalLaneSpec {
  readonly target: string;
  readonly task: string;
  readonly workflowRun?: ChatBackgroundWorkflowRunRef;
  readonly run: (ctx: ChatBackgroundExternalLaneContext) => Promise<ChatBackgroundExternalLaneOutcome>;
}

export type ChatBackgroundExternalLaneStart =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly reason: string };

export type ChatBackgroundExternalLaneResumer = (task: ChatBackgroundTask) => ChatBackgroundExternalLaneSpec | undefined;

interface ChatBackgroundLaunchExtras {
  readonly continuation?: { readonly message: string; readonly source: ChatBackgroundMessageSource };
  readonly laneOptions?: Pick<BackgroundTaskToolStartSpec,
    "maxToolCalls" | "carryHistory" | "requireReadOnly" | "approvedScriptRoster" | "scriptAgentFingerprint" | "isScriptPermissionApprovalRequired" | "baseRef">;
  readonly admittedModel?: { readonly provider: ModelProvider; readonly base: AgentSpec };
}

export interface ChatBackgroundMergeReceiptInput {
  readonly taskId: string;
  readonly artifactId: string;
  readonly turn: number;
  readonly deltas: readonly ChatBackgroundMergeEditDelta[];
}

const laneAutoEditAtLaunch = new AsyncLocalStorage<boolean>();

/** Resolve the permission mode for a run on the shared chat runtime. */
export function permissionModeForChatRun(mode: ChatPermissionMode): ChatPermissionMode {
  return mode === "auto-edit" && insideBackgroundLane() && laneAutoEditAtLaunch.getStore() === false ? "default" : mode;
}

export async function createChatBackgroundRuntime(input: ChatBackgroundRuntimeInput): Promise<ChatBackgroundRuntime> {
  const getProvider = resolveChatProviderGetter(input);
  const getSubagents = input.getSubagents ?? (() => input.subagents ?? CHAT_SUBAGENTS);
  const checkToolLaneAgent = (
    agentId: string, requireReadOnly: boolean, preferredId = agentId,
    approvedRoster?: BackgroundTaskToolStartSpec["approvedScriptRoster"], scriptAgentFingerprint?: string
  ): { ok: true; descriptor: ChatSubAgentDescriptor } | { ok: false; reason: string; error?: string } => {
    const definitionChanged = () => new OrchestrationRosterChangedError(
      `The definition of agent ${JSON.stringify(agentId)} differs from the one recorded for this script lane.`
    );
    try {
      const roster = approvedRoster === undefined ? getSubagents() : readApprovedOrchestrationRoster(getSubagents, approvedRoster);
      const descriptor = roster.find((agent) => agent.id === preferredId)
        ?? roster.find((agent) => agent.id === agentId);
      if (descriptor === undefined) return { ok: false, reason: `unknown_agent:${agentId}` };
      if (requireReadOnly && descriptor.scope !== "read-only") return { ok: false, reason: "agent_not_read_only" };
      if (scriptAgentFingerprint !== undefined) {
        if (descriptor.id !== agentId || roster.filter((agent) => agent.id === agentId).length !== 1) {
          throw definitionChanged();
        }
        // Verify the snapshot used to build the lane, including a copy of its tool list.
        const snapshot = { ...descriptor };
        if (snapshot.toolNames !== undefined) snapshot.toolNames = [...snapshot.toolNames];
        if (snapshot.scope !== "read-only" || orchestrationAgentFingerprint(snapshot) !== scriptAgentFingerprint) {
          throw definitionChanged();
        }
        return { ok: true, descriptor: snapshot };
      }
      return { ok: true, descriptor: approvedRoster === undefined ? descriptor : {
        ...descriptor, ...(descriptor.toolNames !== undefined ? { toolNames: [...descriptor.toolNames] } : {})
      } };
    } catch (error) {
      const refusal = error instanceof OrchestrationRosterChangedError ? error
        : scriptAgentFingerprint !== undefined ? definitionChanged() : undefined;
      return refusal === undefined ? { ok: false, reason: "roster_unavailable" }
        : { ok: false, reason: AGENT_DEFINITION_CHANGED, error: refusal.message };
    }
  };
  const restoredBackgroundArtifacts = restoreBackgroundArtifacts(input.sessionRecord);
  const restoredArtifactsByTask = new Map(restoredBackgroundArtifacts.map((artifact) => [artifact.taskId, artifact]));
  const backgroundTasks: ChatBackgroundTask[] = restoreBackgroundTaskRecords(input.sessionRecord, { preserveRunning: true })
    .map((record) => backgroundTaskFromRecord(record, restoredArtifactsByTask.get(record.id)));
  const restoredTaskIds = new Set(backgroundTasks.map((task) => task.id));
  for (const artifact of restoredBackgroundArtifacts) {
    if (!restoredTaskIds.has(artifact.taskId)) {
      backgroundTasks.push(backgroundTaskFromArtifact(artifact));
      restoredTaskIds.add(artifact.taskId);
    }
  }
  let nextBackgroundTaskNumber = nextBackgroundTaskOrdinal(backgroundTasks);
  // Warn the operator at most once per session that lanes here can only propose changes.
  let warnedArtifactOnlyWorkspace = false;
  // W1-10 — cancel that cancels: one AbortController per launched lane, threaded into the lane's
  // `runtime.run` signal so /cancel-task aborts the in-flight model fetch instead of letting the
  // run spend until it settles and then discarding the result.
  const laneAborts = createBackgroundLaneAbortRegistry(); const laneGate = createBackgroundLaneGate(); // ruling 313: this session's lanes reach the provider one at a time (background-lane-gate.ts)
  const laneOutputListeners = new Map<string, Set<(text: string) => void>>();
  const emitLaneOutput = (id: string, text: string): void => {
    const listeners = laneOutputListeners.get(id);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) {
      try { listener(text); } catch { /* following a lane must never affect its execution */ }
    }
  };
  // Shutdown closes admission synchronously, before any subsequent lane launch can reach
  // `prepareBackgroundWorktree`. The generation also makes the guard durable if launch setup ever
  // gains an await before that filesystem boundary.
  let acceptingBackgroundLaunches = true;
  let launchGeneration = 0;
  // Launches whose `git worktree add` is still running, so shutdown can give them a bounded window.
  const pendingWorktreeLaunches = new Set<Promise<unknown>>();
  let shutdownPromise: Promise<void> | undefined;
  // Exit detach (society hang-on-exit, 2026-08-05 live audit case 2f): once set, lane settle
  // handlers leave the task record untouched — the durable "running" status is the resume contract.
  let detachedForExit = false;
  // Lane steers: one registry for the session's lanes, one owner id per launch, drained at the lane's
  // own tool-result boundary (never by the main turn's or a society member's boundary).
  const laneSteers = createSteerRegistry();
  let laneSteerSeq = 0;
  const laneSteerOwners = new Map<string, number>();
  const externalLaneResumers = new Map<string, ChatBackgroundExternalLaneResumer>();

  /**
   * The headless line-mode loop historically exited WITHOUT shutting this runtime down, so lanes
   * still streaming when the session ended held their model sockets open and pinned the event loop
   * for minutes after the final answer (case 2f idled 5.5+ minutes, then had to be killed). Detach
   * aborts each lane's in-flight transport so exit is prompt, while leaving records "running" —
   * resumable as "stale" next session, exactly as after a crash. Unlike shutdown() nothing is
   * awaited: a provider that ignores the abort cannot hold exit open either.
   */
  const detachForExit = (): void => {
    detachedForExit = true;
    acceptingBackgroundLaunches = false;
    launchGeneration += 1;
    for (const task of backgroundTasks) {
      if (task.status === "running") {
        // a steer still waiting for this lane's tool boundary is reported with the command that
        // sends it again, as a lane that settles first reports it, instead of being dropped without a word.
        const owner = laneSteerOwners.get(task.id);
        const undelivered = owner === undefined ? [] : laneSteers.flushOwner(owner);
        for (const steer of undelivered) {
          const line = `\n↪ ${task.id} was still running when the session ended — not delivered — /continue-task ${task.id} ${steer.text}\n`;
          if (input.json) process.stderr.write(line); else writeOut(input.io, line);
        }
        laneAborts.abort(task.id);
      }
    }
  };

  const checkpointBackgroundArtifacts = async (): Promise<void> => {
    await persistBackgroundArtifacts(
      input.sessionStore,
      input.sessionRecord.id,
      backgroundTasks.flatMap((task) => {
        const artifact = backgroundObjectField(task, "artifact");
        return artifact === undefined ? [] : [artifact];
      })
    );
  };

  const checkpointBackgroundTasks = async (): Promise<void> => {
    await persistBackgroundTaskRecords(
      input.sessionStore,
      input.sessionRecord.id,
      backgroundTasks.map((task) => backgroundTaskToRecord(task))
    );
  };

  if (backgroundTasks.some((task) => task.status === "stale")) {
    await checkpointBackgroundTasks();
  }

  // W2-00 — reclaim ORPHANED worktree checkouts (crashed sessions, interrupted tests, settled lanes
  // that kept their checkout). Each is a full ~136MB clone; the leak observed before this sweep was
  // 83GB / 307 checkouts. Conservative: a checkout referenced by ANY durable lane record that is
  // still running or resumable (stale) — including other live sessions sharing this store — is never
  // touched, and neither is anything younger than the age threshold (default 24h,
  // `OMEGA_WORKTREE_SWEEP_MAX_AGE_H`). Runs at startup and after each lane settles; always non-fatal.
  // Under --json, stdout carries only turn records: a script reads one JSON record per turn. The sweep's
  // housekeeping record goes to stderr there, so it is never read as the first turn's answer.
  const writeSweepNote = (text: string): void => {
    if (input.json) {
      process.stderr.write(text);
    } else {
      writeOut(input.io, text);
    }
  };
  const sweepOrphanedWorktrees = async (): Promise<void> => {
    try {
      const laneRecords: WorktreeSweepLaneRecord[] = [];
      for (const record of await input.sessionStore.list()) {
        const persistedLanes = restoreBackgroundTaskRecords(record);
        let changed = false;
        const lanes = [] as typeof persistedLanes;
        for (const lane of persistedLanes) {
          if ((lane.status === "done" || lane.status === "failed" || lane.status === "cancelled") &&
            lane.worktree !== undefined && lane.recoveryPatch === undefined) {
            const recoveryPatch = await exportBackgroundWorktreePatch({
              workspaceRoot: input.workspaceRoot,
              taskId: lane.id,
              worktree: lane.worktree
            });
            if (recoveryPatch !== undefined) {
              lanes.push({ ...lane, recoveryPatch });
              changed = true;
              continue;
            }
          }
          lanes.push(lane);
        }
        if (changed) {
          await persistBackgroundTaskRecords(input.sessionStore, record.id, lanes);
        }
        for (const lane of lanes) {
          laneRecords.push({
            status: lane.status,
            ...(lane.worktree !== undefined ? { worktreePath: lane.worktree.path } : {}),
            ...(lane.recoveryPatch !== undefined ? { recoveryPatchPath: lane.recoveryPatch.path } : {})
          });
        }
      }
      // In-memory lanes can be newer than their last durable checkpoint — include them too.
      for (const task of backgroundTasks) {
        if ((task.status === "done" || task.status === "failed" || task.status === "cancelled") &&
          task.worktree !== undefined && task.recoveryPatch === undefined) {
          const recoveryPatch = await exportBackgroundWorktreePatch({
            workspaceRoot: input.workspaceRoot,
            taskId: task.id,
            worktree: task.worktree
          });
          if (recoveryPatch !== undefined) {
            task.recoveryPatch = recoveryPatch;
            await checkpointBackgroundTasks();
          }
        }
        laneRecords.push({
          status: task.status,
          ...(task.worktree !== undefined ? { worktreePath: task.worktree.path } : {}),
          ...(task.recoveryPatch !== undefined ? { recoveryPatchPath: task.recoveryPatch.path } : {})
        });
      }
      const outcome = runWorktreeSweep({
        records: laneRecords,
        maxAgeMs: resolveWorktreeSweepMaxAgeMs(input.io.env ?? process.env),
        fs: input.worktreeSweepFs ?? createWorktreeSweepFsIo({ workspaceRoot: input.workspaceRoot })
      });
      const receipt = formatWorktreeSweepReceipt(outcome, input.json);
      if (receipt.length > 0) {
        writeSweepNote(receipt);
      }
    } catch (error) {
      // Non-fatal housekeeping: a failed sweep must never block startup or a settling lane.
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 120);
      writeSweepNote(formatWorktreeSweepFailureNote(reason, input.json, chatStyleFor(input.io, input.isTty).dim));
    }
  };
  await sweepOrphanedWorktrees();

  const emitTaskSettled = (task: ChatBackgroundTask, status: ChatBackgroundTaskSettlementStatus): void => {
    if (input.onTaskSettled === undefined) {
      return;
    }
    const onTaskSettled = input.onTaskSettled;
    try {
      // The hook runs outside the lane that settled (lane marker and lane approval origin cleared): what it
      // starts, such as a scheduled `on-event background:done` prompt, is the operator's own turn.
      outsideBackgroundLane(() => askingAsLane(undefined, () => onTaskSettled({
        task,
        status,
        eventNames: backgroundTaskSettlementEventNames(task, status),
      })));
    } catch {
      // Settlement hooks must never break background-task checkpointing.
    }
  };

  const waitForRunningBackgroundTasks = async (maxMs: number): Promise<void> => {
    const running = backgroundTasks.filter((task) => task.status === "running").map((task) => task.promise);
    if (running.length > 0) {
      await Promise.race([Promise.allSettled(running), input.sleep(maxMs)]);
    }
  };

  const waitForBackgroundTask = async (id: string, maxMs: number): Promise<void> => {
    const task = findBackgroundTask(backgroundTasks, id);
    if (task?.status === "running") {
      await Promise.race([task.promise.then(() => undefined), input.sleep(maxMs)]);
    }
  };

  const saveRecoveryPatch = async (task: ChatBackgroundTask): Promise<void> => {
    if (task.worktree === undefined || task.recoveryPatch !== undefined) {
      return;
    }
    const recoveryPatch = await exportBackgroundWorktreePatch({
      workspaceRoot: input.workspaceRoot,
      taskId: task.id,
      worktree: task.worktree
    });
    if (recoveryPatch !== undefined) {
      task.recoveryPatch = recoveryPatch;
      await checkpointBackgroundTasks();
    }
  };

  // A checkout is removed only once its work is safe: a written recovery patch (an empty one when the
  // lane changed nothing), or no checkout left on disk. When git could not export the diff (a timeout,
  // an untracked file over the output cap), the checkout stays on the task record, and the sweep never
  // removes a terminal lane's checkout that has no recovery patch.
  const recoveryPatchSecured = async (task: ChatBackgroundTask): Promise<boolean> => {
    await saveRecoveryPatch(task);
    return task.recoveryPatch !== undefined || task.worktree === undefined || !existsSync(task.worktree.path);
  };

  const followBackgroundTask = async (
    id: string,
    onOutput: (text: string) => void,
    signal?: AbortSignal,
  ): Promise<ChatBackgroundFollowResult> => {
    const task = findBackgroundTask(backgroundTasks, id);
    if (task === undefined) return { ok: false, id, reason: "not_found" };
    if (task.status !== "running") return { ok: false, id: task.id, reason: "not_running" };
    if (signal?.aborted === true) return { ok: false, id: task.id, reason: "stopped" };
    const listeners = laneOutputListeners.get(task.id) ?? new Set<(text: string) => void>();
    listeners.add(onOutput);
    laneOutputListeners.set(task.id, listeners);
    let stopped = false;
    let abort: (() => void) | undefined;
    try {
      const settled = task.promise.then(() => undefined);
      const stoppedPromise = signal === undefined
        ? undefined
        : new Promise<void>((resolve) => {
            abort = () => { stopped = true; resolve(); };
            signal.addEventListener("abort", abort, { once: true });
          });
      await (stoppedPromise === undefined ? settled : Promise.race([settled, stoppedPromise]));
      if (stopped) return { ok: false, id: task.id, reason: "stopped" };
      return { ok: true, id: task.id, status: task.status };
    } finally {
      if (abort !== undefined && signal !== undefined) signal.removeEventListener("abort", abort);
      listeners.delete(onOutput);
      if (listeners.size === 0) laneOutputListeners.delete(task.id);
    }
  };

  const releaseRegisteredWorktree = async (task: ChatBackgroundTask): Promise<void> => {
    if (task.worktree === undefined) {
      return;
    }
    try {
      if (!(await recoveryPatchSecured(task))) {
        return;
      }
      if (await removeBackgroundWorktree({ workspaceRoot: input.workspaceRoot, worktree: task.worktree })) {
        delete task.worktree;
      }
    } catch {
      // A failed removal stays on the durable task record for a later explicit retry/sweep.
    }
  };

  const checkpointShutdownState = async (): Promise<void> => {
    // Teardown is fail-safe: durable persistence is attempted for both views, but an unavailable
    // store must not keep terminal/UI cleanup from completing.
    await Promise.allSettled([checkpointBackgroundArtifacts(), checkpointBackgroundTasks()]);
  };

  const shutdown = (): Promise<void> => {
    if (shutdownPromise !== undefined) {
      return shutdownPromise;
    }

    // This assignment is deliberately before any async teardown work. A lane that starts after
    // this point is rejected before it can create a worktree; a lane already launched has a task
    // record and is included in the cancellation/release pass below.
    acceptingBackgroundLaunches = false;
    launchGeneration += 1;

    const settling: Promise<void>[] = [];
    for (const task of backgroundTasks) {
      if (task.status === "running") {
        task.status = "cancelled";
        task.completedAt = new Date().toISOString();
        task.error = "cancelled during background runtime shutdown";
        delete task.result;
        delete task.artifact;
        laneAborts.abort(task.id);
        settling.push(task.promise);
      }
    }

    // Let `stop()` return before invoking git filesystem work. The lifecycle entrypoints await this
    // promise, while the synchronous gate/abort above prevents a late background launch meanwhile.
    shutdownPromise = Promise.resolve().then(async () => {
      // A launch may be mid-`git worktree add` (it is async now). Give it the same bounded window the
      // settling lanes get; its own generation check then releases the checkout it just made.
      if (pendingWorktreeLaunches.size > 0) {
        await Promise.race([
          Promise.allSettled([...pendingWorktreeLaunches]).then(() => undefined),
          Promise.resolve().then(() => input.sleep(1_500)).catch(() => undefined)
        ]);
      }
      for (const task of backgroundTasks) {
        // A completed/stale/failed task can still hold a registered checkout. Shutdown is terminal
        // for this runtime, so no task retains a branch or worktree after the controller exits.
        await releaseRegisteredWorktree(task);
      }
      await checkpointShutdownState();
      if (settling.length > 0) {
        // A provider may ignore cancellation. Do not hold normal exit or a signal handler forever;
        // the admission barrier and first synchronous release pass make a late settlement harmless.
        await Promise.race([
          Promise.allSettled(settling).then(() => undefined),
          Promise.resolve().then(() => input.sleep(1_500)).catch(() => undefined)
        ]);
      }

      // A just-aborted child can briefly hold its checkout. Retry after the bounded settlement
      // window, then checkpoint the exact terminal record one final time.
      for (const task of backgroundTasks) {
        await releaseRegisteredWorktree(task);
      }
      await checkpointShutdownState();
    });
    return shutdownPromise;
  };

  const discardUnlaunchedTask = (record: ChatBackgroundTask): void => {
    const index = backgroundTasks.indexOf(record);
    if (index >= 0) {
      backgroundTasks.splice(index, 1);
    }
  };

  const launchBackgroundTask = (...launch: Parameters<typeof launchBackgroundTaskAsLane>) => runAsBackgroundLane(() => launchBackgroundTaskAsLane(...launch)); const launchBackgroundTaskAsLane = async ( // an artifact-only lane runs on the chat's runtime: its stop is the lane's, not the session's
    record: ChatBackgroundTask,
    descriptor: ChatSubAgentDescriptor,
    resume: boolean,
    capturedBudget?: CapturedBackgroundToolCallBudget,
    // F-TREE-08 — a dependent task-tree lane's checkout starts from its dependencies' work, and a
    // read-only lane with such a base gets a checkout too, so it reads that work instead of HEAD.
    laneBase?: { readonly commit: string; readonly from: string },
    extras?: ChatBackgroundLaunchExtras,
  ): Promise<ChatSubAgentDescriptor | undefined> => {
    const continuation = extras?.continuation;
    const laneOptions = extras === undefined ? undefined : ownField(extras, "laneOptions");
    const maxToolCalls = laneOptions === undefined ? undefined : ownField(laneOptions, "maxToolCalls");
    const carryHistory = laneOptions === undefined ? undefined : ownField(laneOptions, "carryHistory");
    const requestedBaseRef = laneOptions === undefined ? undefined : ownField(laneOptions, "baseRef");
    const approvedRoster = laneOptions === undefined ? undefined : ownField(laneOptions, "approvedScriptRoster");
    const scriptAgentFingerprint = laneOptions === undefined ? undefined : ownField(laneOptions, "scriptAgentFingerprint");
    const isScriptPermissionApprovalRequired = laneOptions === undefined ? undefined : ownField(laneOptions, "isScriptPermissionApprovalRequired");
    const requireReadOnly = approvedRoster !== undefined || scriptAgentFingerprint !== undefined || ownField(record, "scriptLane") !== undefined
      || (laneOptions !== undefined && ownField(laneOptions, "requireReadOnly") === true);
    const generation = launchGeneration;
    if (!acceptingBackgroundLaunches) {
      return undefined;
    }
    const allowsAutoEdit = input.permissionMode?.() === "auto-edit";
    // P1 — the checkout runs off the event loop with a deadline (background-worktrees.ts); the TUI
    // keeps rendering and reading keys while git works.
    const preparing = record.worktree !== undefined
      ? Promise.resolve({ ok: true as const, worktree: record.worktree })
      : continuation !== undefined // a continued lane never gets a new checkout: same worktree, or artifact-only again
        ? Promise.resolve({ ok: false as const, reason: record.worktreeUnavailableReason ?? "read_only_agent" })
        : descriptor.scope === "all" || laneBase !== undefined || requestedBaseRef !== undefined
        ? prepareBackgroundWorktree({
            workspaceRoot: input.workspaceRoot,
            sessionId: input.sessionId,
            taskId: record.id,
            ...(laneBase !== undefined ? { base: laneBase } : {}),
            ...(laneBase === undefined && requestedBaseRef !== undefined ? { baseRef: requestedBaseRef } : {})
          })
        : Promise.resolve({ ok: false as const, reason: "read_only_agent" });
    pendingWorktreeLaunches.add(preparing);
    let worktreeResult: Awaited<typeof preparing>;
    try {
      worktreeResult = await preparing;
    } finally {
      pendingWorktreeLaunches.delete(preparing);
    }
    // Shutdown began, or the operator ran /cancel-task, while git was checking out. The launch never
    // registered this checkout, so it releases it itself — and a cancelled lane must stay cancelled
    // rather than start running unattended once the checkout lands.
    const cancelledDuringCheckout = record.status === "cancelled";
    if (!acceptingBackgroundLaunches || generation !== launchGeneration || cancelledDuringCheckout) {
      if (worktreeResult.ok) {
        try {
          const recoveryPatch = await exportBackgroundWorktreePatch({
            workspaceRoot: input.workspaceRoot,
            taskId: record.id,
            worktree: worktreeResult.worktree
          });
          if (recoveryPatch !== undefined) {
            record.recoveryPatch = recoveryPatch;
            await checkpointBackgroundTasks();
          }
          await removeBackgroundWorktree({ workspaceRoot: input.workspaceRoot, worktree: worktreeResult.worktree });
        } catch {
          // The startup sweep reclaims a checkout this could not remove.
        }
      }
      return undefined;
    }
    const worktree = worktreeResult.ok ? worktreeResult.worktree : undefined;
    const worktreeUnavailableReason = worktreeResult.ok ? undefined : worktreeResult.reason;
    // A write-scoped ("all") lane that could not get an isolated worktree for an ENVIRONMENTAL
    // reason (e.g. the workspace is not a git repo) was blocked from its file deliverable. That
    // degradation must reach the operator — not just the sub-agent prompt — so record it and
    // warn once up-front (fail-closed reporting; the worktree safety gate itself is unchanged).
    const environmentalWorktreeBlock =
      worktreeUnavailableReason !== undefined && worktreeUnavailableReason !== "read_only_agent";
    if (environmentalWorktreeBlock && !warnedArtifactOnlyWorkspace) {
      warnedArtifactOnlyWorkspace = true;
      writeOut(input.io, formatBackgroundArtifactOnlyWorkspaceNotice(worktreeUnavailableReason, input.json));
    }
    const backgroundDescriptor: ChatSubAgentDescriptor = {
      ...descriptor,
      scope: worktree === undefined ? "read-only" : descriptor.scope,
      instructions: worktree === undefined
        ? `${descriptor.instructions}\n\nFor background lanes without an isolated worktree, produce a reviewable artifact only. Do not modify files, do not run mutating commands, and do not assume changes can merge automatically.`
        : descriptor.scope === "read-only"
          ? `${descriptor.instructions}\n\nThis read-only background lane runs on a checkout of the work it depends on. Read and check that work; do not modify files and do not merge. Produce a reviewable artifact with what you checked, the evidence, risks, and next steps.`
          : `${descriptor.instructions}\n\nThis background lane runs inside an isolated git worktree. Work only in that worktree, do not touch the main checkout, do not push, and do not merge. Produce a reviewable artifact with changed files, verification, risks, and next steps.`
    };
    const provider = extras?.admittedModel?.provider ?? getProvider();
    // SEC-3: a lane's agent is not offered the lane-control tools (tool-surface.ts CHAT_LANE_WITHHELD_TOOL_NAMES).
    const sub = buildChatSubAgent(backgroundDescriptor, extras?.admittedModel?.base ?? input.getAgentSpec(), chatLaneTools(input.tools));
    const launchProvenance = {
      sessionId: input.sessionId,
      projectId: input.projectId,
      durableRunRecordId: input.sessionRecord.id,
      agentId: sub.spec.id,
      model: sub.spec.model,
      providerId: provider.id,
      mode: worktree === undefined ? "artifact-only" as const : "isolated-worktree" as const,
      resumed: resume
    };
    // A continued lane's history is its own transcript, never the parent chat's.
    // Own fields only: a record without its own transcript must not replay one a polluted Object.prototype holds.
    const ownTranscript = continuation !== undefined ? ownField(record, "transcript") : undefined;
    const carried = continuation !== undefined
      ? laneTranscriptToHistory(ownTranscript ?? legacyLaneTranscript(record))
      : carryHistory === false ? [] : [...input.getHistory()];
    const transcriptAttempts = continuation !== undefined ? (ownTranscript?.attempts ?? 1) + 1 : 1;
    const priorReceipt = continuation !== undefined ? record.executionReceipt : undefined;
    record.status = "running";
    record.startedAt = new Date().toISOString();
    record.carriedTurns = carried.filter((message) => message.role === "user").length;
    record.promise = Promise.resolve();
    delete record.completedAt;
    delete record.result;
    delete record.error;
    // The checkout changes again from here, so an earlier attempt's patch no longer covers it.
    delete record.recoveryPatch;
    delete record.artifact;
    if (worktree !== undefined) {
      record.worktree = worktree;
      delete record.artifactOnly;
      delete record.worktreeUnavailableReason;
    } else {
      delete record.worktree;
      record.artifactOnly = true;
      if (environmentalWorktreeBlock) {
        record.worktreeUnavailableReason = worktreeUnavailableReason;
      } else {
        delete record.worktreeUnavailableReason;
      }
    }
    try {
      input.onTaskStarted?.(record);
    } catch {
      // HUD observers are best-effort and must never prevent a lane from running.
    }
    const laneSignal = laneAborts.register(record.id);
    // Capture once, while the spawning tool still owns its outer turn. A later turn replaces the
    // controller pointer but cannot mutate this object, so the running lane is never replenished.
    const capturedTurnBudget = capturedBudget !== undefined ? capturedBudget.turn : input.getToolCallBudget?.();
    const laneToolCallBudget = capturedBudget !== undefined ? capturedBudget.lane : backgroundToolCallBudget(capturedTurnBudget);
    const executionRecorder = createBackgroundExecutionRecorder({
      availableTools: sub.spec.tools ?? [],
      knownTools: input.tools.map((tool) => String(tool.name)),
      budgetSnapshot: () => capturedTurnBudget?.snapshot(),
      ...(continuation !== undefined && priorReceipt !== undefined ? { prior: priorReceipt, attemptKind: "continue" as const } : {})
    });
    record.executionReceipt = executionRecorder.snapshot();
    const steerOwner = ++laneSteerSeq;
    laneSteerOwners.set(record.id, steerOwner);
    const laneContextLines = (): string[] => [
        ...(worktree === undefined
          ? [
              "Return a concise reviewable artifact that can be inspected with /task and merged with /merge-task.",
              "This lane is artifact-only: do not modify files, do not run mutating commands, and do not assume you can ask follow-up questions.",
              worktreeUnavailableReason !== undefined && worktreeUnavailableReason !== "read_only_agent"
                ? `Worktree isolation unavailable: ${worktreeUnavailableReason}`
                : ""
            ].filter((part) => part.length > 0)
          : [
              "You are running in an isolated git worktree for this background lane.",
              `Worktree path: ${worktree.path}`,
              `Branch: ${worktree.branch}`,
              `Base: ${worktree.baseRef}`,
              ...(worktree.baseFrom !== undefined
                ? [`This checkout starts from the work of ${worktree.baseFrom}: its files already hold that work, uncommitted changes included.`]
                : []),
              descriptor.scope === "read-only"
                ? "This checkout is read-only for you: read and check it. Do not modify files, push, or merge."
                : "You may edit files and run verification in this worktree only. Do not push, merge, or modify the main checkout.",
              "Return a concise reviewable artifact that can be inspected with /task and merged with /merge-task."
            ])
    ];
    const runInput: RunInput = {
      input: (continuation !== undefined
        ? [
            `Continue background ${descriptor.name} lane ${record.id}.`,
            continuation.source === "operator" ? "Follow-up from the operator:" : "Follow-up from the main chat agent:",
            continuation.message,
            "",
            ...laneContextLines()
          ]
        : [
            resume
              ? `Resume this background ${descriptor.name} lane from a durable stale record.`
              : `Run this as a background ${descriptor.name} lane.`,
            `Task id: ${record.id}`,
            `Task: ${record.task}`,
            "",
            ...laneContextLines()
          ]).join("\n"),
      sessionId: input.sessionId,
      workspaceId: input.projectId,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      ...(carried.length > 0 ? { history: carried } : {}),
      // W1-10 — the lane's abort signal: /cancel-task aborts THIS run's in-flight model fetch.
      signal: laneSignal
    };
    const createdLane = worktree === undefined
      ? undefined
      : createBackgroundApp({
          sandboxRoot: worktree.path,
          sub,
          provider,
          memory: input.memory,
          io: input.approvalIo ?? input.io,
          isTty: input.isTty,
          json: input.json,
          getSubagents,
          ...(input.declinedWritePaths !== undefined ? { declinedWritePaths: input.declinedWritePaths } : {}),
          permissionMode: () => {
            const mode = input.permissionMode?.() ?? "default";
            return mode === "auto-edit" && !allowsAutoEdit ? "default" : mode;
          },
          ...(input.browserAutonomy !== undefined ? { browserAutonomy: input.browserAutonomy } : {}),
          browserOriginPolicy: input.browserOriginPolicy,
          ...(input.preActionAuthorizer !== undefined ? { preActionAuthorizer: input.preActionAuthorizer } : {}),
          // Keyed to the SESSION's workspace — the directory the operator actually answered the trust
          // ceremony for — not to `worktree.path`, which is a fresh temporary checkout with no decision.
          trustAllowsAutoApprovals: directoryTrustAutoApprovalGate({
            workspaceRoot: input.workspaceRoot,
            env: input.io.env ?? process.env
          }),
          laneEnvironment: createLaneEnvironment({ laneId: `${input.sessionId}/${record.id}` }).variables,
          executionId: record.id, workspaceRoot: input.workspaceRoot
        });
    const backgroundApp = createdLane?.app ?? input.app;
    if (createdLane !== undefined) {
      // The isolated-worktree lane's own attestation, sealed against the controller it just built.
      // An artifact-only lane reuses the chat's app, whose controller the TUI attests every turn.
      record.surfaceParity = createdLane.surfaceParity;
    }
    let attemptLeftNoTrace = true;
    let lastCommitted: readonly Message[] | undefined;
    const captureTranscript = (messages: readonly Message[]): void => {
      try {
        record.transcript = captureLaneTranscript({
          messages,
          // A continued run's history IS the prior transcript, so the capture keeps all of it.
          prompt: contentToText(continuation !== undefined ? carried[0]?.content ?? "" : runInput.input),
          carriedCount: continuation !== undefined ? 0 : carried.length,
          attempts: transcriptAttempts
        });
      } catch {
        // A transcript is a convenience for /continue-task; it never fails the lane.
      }
    };
    const laneNotice = (text: string): void => {
      const line = text.endsWith("\n") ? text : `${text}\n`;
      if (input.json) {
        process.stderr.write(line);
      } else {
        writeOut(input.io, line);
      }
    };
    const settleLaneSteers = (outcome: "done" | "failed" | "cancelled"): void => {
      if (laneSteerOwners.get(record.id) === steerOwner) {
        laneSteerOwners.delete(record.id);
      }
      const undelivered = laneSteers.flushOwner(steerOwner);
      if (undelivered.length === 0 || outcome === "cancelled") {
        return;
      }
      // Judge scope cut: no auto-continue on settle. Report it with the command that sends it again.
      for (const steer of undelivered) {
        laneNotice(`↪ ${record.id} ${outcome} before your message reached a tool boundary — not delivered — /continue-task ${record.id} ${steer.text}`);
      }
    };
    // An artifact-only lane runs on the CHAT's runtime and would inherit its interactive adversarial
    // verifier: re-drives and a caveat no one is watching (measured: 4 verifier calls per lane, then
    // a failed lane). Lanes run without it — the isolated-worktree lane already wires none — unless
    // the operator opts in with OMEGA_BACKGROUND_LANE_VERIFY=1.
    const laneVerifies = (input.io.env ?? process.env).OMEGA_BACKGROUND_LANE_VERIFY === "1";
    // Both lane types label requests from shared tools; the worktree gate keeps its own grant policy.
    const onApproval = (origin: string | undefined): void => {
      if (origin === undefined) delete record.approvalOrigin;
      else record.approvalOrigin = origin;
    };
    const laneConfirm = createdLane === undefined
      ? laneScopeAtChatGate(input, record.id, sub.spec.name, laneSignal, onApproval)
      : laneOriginConfirm(record.id, sub.spec.name, laneSignal, onApproval);
    let dispatchAdmitted = false;
    record.promise = runTurnWithRetry({
      run: () => laneAutoEditAtLaunch.run(allowsAutoEdit, () => askingAsLane(laneConfirm, () => laneGate.throughFirstModelCall(laneSignal, (leftProvider) => { // each attempt waits its turn before `run` assembles context
        attemptLeftNoTrace = true;
        if (requireReadOnly) {
          // The roster and workspace trust can change in the gate queue or during retry backoff.
          const checked = checkToolLaneAgent(descriptor.id, true, descriptor.id, approvedRoster, scriptAgentFingerprint);
          if (!checked.ok) {
            if (checked.reason === AGENT_DEFINITION_CHANGED) throw new OrchestrationRosterChangedError(checked.error);
            throw Object.assign(new Error(checked.reason), { retryable: false });
          }
        }
        // Automatic approval can lapse in the model gate queue, even with the same roster.
        if (isScriptPermissionApprovalRequired?.()) throw new ScriptPermissionApprovalRequiredError();
        const admitLaneDispatch = (): void => { if (isScriptPermissionApprovalRequired?.()) throw new ScriptPermissionApprovalRequiredError(); dispatchAdmitted = true; }; // charged once a model request is sent
        const { onLaneUsage } = input;
        // The lane's calls are its own spend, not the turn's that started it. A runtime whose provider is not metered has
        // no calls to count, and its responses are then the only reading.
        const laneCalls = new ModelCallAccount((call) => onLaneUsage?.(call.usage, modelCallChild(record.id, call)));
        return laneCalls.run(() => backgroundApp.runtime.run(sub.spec, runInput, { beforeFirstModelDispatch: admitLaneDispatch,
          onModelResponse: (response, context) => {
            leftProvider(); // release the first-model-call gate before forwarding usage
            if (laneCalls.calls.length === 0) onLaneUsage?.(response.usage, {
              id: record.id,
              model: context.model,
              providerId: context.providerId,
              ...(context.route !== undefined ? { route: context.route } : {})
            });
          },
          ...(laneToolCallBudget !== undefined ? { toolCallBudget: laneToolCallBudget } : {}),
          ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
          ...(laneVerifies ? {} : { skipAdversarialVerify: true }),
          // A background agent may execute only the schemas in its scoped sub-agent definition.
          strictToolAllowlist: true,
          onModelStreamEvent: (event) => {
            if (backgroundStreamEventLeavesTrace(event)) {
              attemptLeftNoTrace = false;
            }
            const content = event.kind === "model.stream.delta" || event.kind === "model.stream.reasoning"
              ? sanitizeExternalTerminalText(contentToText(event.content))
              : event.kind === "model.stream.tool_call" && event.toolCall !== undefined
                ? `\n▶ ${sanitizeExternalTerminalText(String(event.toolCall.name))}\n`
                : event.kind === "model.stream.failed"
                  ? "\n✗ background lane stream failed\n"
                  : "";
            if (content.length > 0) emitLaneOutput(record.id, content);
          },
          onToolResult: (result) => {
            attemptLeftNoTrace = false;
            executionRecorder.observe(result);
            const deliveries = laneSteers.deliverLaneBoundary(steerOwner, record.id);
            if (deliveries.length > 0) {
              executionRecorder.noteSteerDelivered(deliveries.length);
            }
            record.executionReceipt = executionRecorder.snapshot();
            if (deliveries.length === 0) {
              return undefined;
            }
            for (const delivery of deliveries) {
              laneNotice(delivery.receipt);
            }
            return deliveries.map((delivery) => ({ role: delivery.historyMessage.role, content: delivery.historyMessage.content }));
          },
          onTurnCommitted: ({ messages }) => {
            lastCommitted = messages;
          },
        }));
      }))),
      maxRetries: input.maxRetries ?? DEFAULT_CHAT_MAX_RETRIES,
      signal: laneSignal,
      attemptLeftNoTrace: () => attemptLeftNoTrace,
      sleep: (ms, signal) => sleepForBackgroundRetry(input.sleep, ms, signal),
    }).then(async (run) => {
      laneAborts.release(record.id); // settled on its own — drop the controller
      executionRecorder.settle();
      record.executionReceipt = executionRecorder.snapshot();
      captureTranscript(run.messages);
      if (detachedForExit) {
        return; // exiting — keep the durable "running" record for stale/resume
      }
      if (record.status === "cancelled") {
        settleLaneSteers("cancelled");
        await checkpointBackgroundTasks();
        return;
      }
      // The lane stays "running" until its artifact exists. Git summarizes the checkout first, which
      // takes real time under load; reporting "done" before it made `/tasks` say done while `/task`
      // and `/merge-task` still answered no_artifact. A cancel or a shutdown that lands in that
      // window wins, and the lane never reports done.
      const cancelledMeanwhile = (): boolean => record.status === "cancelled";
      let result = contentToText(run.content).trim();
      // A deep-research lane is done only once its brief is on disk. The record owes the brief until then, so a failed
      // or interrupted lane still writes it after /resume-task, in this session or a later one.
      const briefQuestion = ownField(record, "briefQuestion");
      if (briefQuestion !== undefined) {
        const receipt = await writeDeepResearchBrief({ workspaceRoot: input.workspaceRoot, question: briefQuestion, result });
        result = `${result}\n\nDeep research file receipt: ${JSON.stringify(receipt)}`;
        delete record.briefQuestion;
      }
      if (record.bestOf?.role === "attempt" && record.worktree !== undefined) {
        const verification = await runBackgroundVerification({ command: record.bestOf.verifyCommand, cwd: record.worktree.path });
        record.bestOf = { ...record.bestOf, verification };
      }
      let completedWorktree: ChatBackgroundArtifact["worktree"];
      if (record.worktree !== undefined) {
        completedWorktree = await summarizeBackgroundWorktree(record.worktree);
        // Shutdown or a cancel may have released the checkout while git summarized it: never
        // re-attach a released checkout to the durable record.
        if (record.worktree !== undefined && !cancelledMeanwhile()) {
          record.worktree = completedWorktree;
          // A clean checkout has no merge payload. Release it immediately; the artifact below keeps
          // its branch and empty-diff evidence. Changed worktrees remain available for merge review.
          if (backgroundWorktreeIsClean(completedWorktree) && await recoveryPatchSecured(record)) {
            const released = await removeBackgroundWorktree({
              workspaceRoot: input.workspaceRoot,
              worktree: completedWorktree,
            });
            if (released) {
              delete record.worktree;
            }
          }
        }
      }
      if (detachedForExit) {
        return; // exiting — keep the durable "running" record for stale/resume
      }
      if (cancelledMeanwhile()) {
        settleLaneSteers("cancelled");
        await checkpointBackgroundTasks();
        return;
      }
      record.status = "done";
      record.completedAt = new Date().toISOString();
      record.result = result;
      record.artifact = {
        id: `artifact-${record.id}`,
        taskId: record.id,
        agent: descriptor.id,
        scope: backgroundDescriptor.scope,
        task: record.task,
        result: record.result,
        createdAt: record.completedAt,
        carriedTurns: record.carriedTurns,
        executionStatus: "done",
        provenance: buildBackgroundArtifactProvenance({
          ...launchProvenance,
          runId: run.id,
          traceId: run.traceId
        }),
        ...(record.origin !== undefined ? { origin: record.origin } : {}),
        ...(record.bestOf !== undefined ? { bestOf: record.bestOf } : {}),
        ...(completedWorktree !== undefined ? { worktree: completedWorktree } : {}),
        ...(record.artifactOnly === true ? { artifactOnly: true } : {}),
        ...(record.worktreeUnavailableReason !== undefined
          ? { worktreeUnavailableReason: record.worktreeUnavailableReason }
          : {})
      };
      await checkpointBackgroundArtifacts();
      await checkpointBackgroundTasks();
      emitTaskSettled(record, "done");
      settleLaneSteers("done");
      void sweepOrphanedWorktrees(); // W2-00 — settle-time housekeeping; self-contained + non-fatal
    }).catch(async (error) => {
      laneAborts.release(record.id); // settled (incl. by abort) — drop the controller
      executionRecorder.settle();
      record.executionReceipt = executionRecorder.snapshot();
      if (lastCommitted !== undefined) {
        captureTranscript(lastCommitted); // a failed lane keeps its last committed turn
      }
      if (detachedForExit) {
        return; // exiting — keep the durable "running" record for stale/resume
      }
      if (record.status === "cancelled") {
        settleLaneSteers("cancelled");
        await checkpointBackgroundTasks();
        return;
      }
      record.status = "failed";
      record.completedAt = new Date().toISOString();
      if (error instanceof OrchestrationRosterChangedError || error instanceof ScriptPermissionApprovalRequiredError) {
        record.scriptLaneRefusal = {
          reason: error instanceof OrchestrationRosterChangedError ? AGENT_DEFINITION_CHANGED : SCRIPT_NOT_APPROVED,
          error: error.message,
          dispatchAdmitted
        };
      }
      record.error = reducedDirectoryRunStop(error)?.message ?? (error instanceof Error ? error.message : String(error)).slice(0, 200); // a stop keeps its whole message: it names the way out
      await saveRecoveryPatch(record);
      await checkpointBackgroundTasks();
      emitTaskSettled(record, "failed");
      settleLaneSteers("failed");
      void sweepOrphanedWorktrees(); // W2-00 — settle-time housekeeping; self-contained + non-fatal
    });
    await checkpointBackgroundTasks();
    return backgroundDescriptor;
  };

  const finalizeBestOfGroup = async (
    group: ChatBackgroundTask,
    attempts: readonly ChatBackgroundTask[],
    tries: number,
    verifyCommand: string
  ): Promise<void> => {
    if (group.status === "cancelled") return;
    const candidates = attempts
      .filter((attempt) => attempt.status === "done" && attempt.artifact?.worktree !== undefined)
      .map((attempt) => ({
        id: attempt.id,
        attempt: attempt.bestOf?.attempt ?? 0,
        status: attempt.status as "done" | "failed" | "cancelled",
        ...(attempt.bestOf?.verification !== undefined ? { verification: attempt.bestOf.verification } : {}),
        ...(attempt.artifact?.worktree?.diffStat !== undefined ? { diffStat: attempt.artifact.worktree.diffStat } : {})
      }));
    const ranked = rankBackgroundBestOfCandidates(candidates);
    const winner = ranked[0] === undefined ? undefined : attempts.find((attempt) => attempt.id === ranked[0]!.id);
    const summaries: readonly BackgroundBestOfAttemptSummary[] = ranked.map((candidate) => ({
      id: candidate.id,
      attempt: candidate.attempt,
      status: candidate.status,
      passed: candidate.verification?.passed === true,
      diffSize: diffSizeFromStat(candidate.diffStat)
    }));
    if (winner?.artifact !== undefined) {
      const winnerRank = ranked.findIndex((candidate) => candidate.id === winner.id) + 1;
      const bestOf: BackgroundBestOfMetadata = {
        groupId: group.id,
        role: "group",
        tries,
        verifyCommand,
        winnerId: winner.id,
        attempts: summaries
      };
      group.bestOf = bestOf;
      if (winner.worktree !== undefined) {
        group.worktree = winner.worktree;
      }
      group.result = [
        `Best-of-${tries} selected attempt ${winner.bestOf?.attempt ?? winnerRank} (${winner.id})`,
        winner.bestOf?.verification?.passed === true ? `verification passed: ${verifyCommand}` : `no attempt passed: ${verifyCommand}`,
        "",
        winner.result ?? ""
      ].join("\n").trim();
      group.artifact = {
        ...winner.artifact,
        id: `artifact-${group.id}`,
        taskId: group.id,
        task: group.task,
        result: group.result,
        bestOf
      };
      group.status = "done";
      group.completedAt = new Date().toISOString();
      group.bestOf = bestOf;
    } else {
      group.status = "failed";
      group.completedAt = new Date().toISOString();
      group.error = `best-of-${tries} produced no mergeable isolated worktree artifacts`;
      group.bestOf = {
        groupId: group.id,
        role: "group",
        tries,
        verifyCommand,
        attempts: summaries
      };
    }
    for (const attempt of attempts) {
      const rank = ranked.findIndex((candidate) => candidate.id === attempt.id) + 1;
      const isWinner = winner?.id === attempt.id;
      const priorBestOf = attempt.bestOf;
      attempt.bestOf = {
        groupId: priorBestOf?.groupId ?? group.id,
        role: "attempt",
        tries: priorBestOf?.tries ?? tries,
        verifyCommand: priorBestOf?.verifyCommand ?? verifyCommand,
        ...(priorBestOf?.attempt !== undefined ? { attempt: priorBestOf.attempt } : {}),
        ...(priorBestOf?.verification !== undefined ? { verification: priorBestOf.verification } : {}),
        ...(rank > 0 ? { rank } : {}),
        winner: isWinner,
        hidden: true
      };
      if (!isWinner && attempt.worktree !== undefined) {
        await removeBackgroundWorktree({ workspaceRoot: input.workspaceRoot, worktree: attempt.worktree });
        delete attempt.worktree;
      }
      if (isWinner) {
        delete attempt.worktree;
      }
    }
    await checkpointBackgroundArtifacts();
    await checkpointBackgroundTasks();
    emitTaskSettled(group, group.status === "done" ? "done" : "failed");
    void sweepOrphanedWorktrees();
  };

  const startBackgroundTask = async (args: string, commandJson: boolean): Promise<void> => {
    if (!acceptingBackgroundLaunches) {
      return;
    }
    const subagents = getSubagents();
    const parsed = parseBackgroundCommand(args, subagents);
    if (!parsed.ok) {
      writeOut(input.io, formatBackgroundUsage(subagents, commandJson, parsed.reason));
      return;
    }
    const verifyCommand = input.verificationCommand?.trim(); // runs code the attempts edited, so best-of also needs a trusted directory
    const bestOfRefusal = parsed.tries === 1 ? undefined : verifyCommand === undefined || verifyCommand.length === 0 ? "best_of_requires_verification_command" : directoryTrustAutoApprovalGate({ workspaceRoot: input.workspaceRoot, env: input.io.env ?? process.env })() ? undefined : "best_of_requires_trusted_directory";
    if (bestOfRefusal !== undefined) {
      writeOut(input.io, formatBackgroundUsage(subagents, commandJson, bestOfRefusal));
      return;
    }
    const laneExtras = parsed.baseRef === undefined ? undefined : { laneOptions: { baseRef: parsed.baseRef } }; // every attempt starts from the chosen ref
    if (parsed.tries === 1) {
      const id = `bg-${nextBackgroundTaskNumber++}`;
      const record: ChatBackgroundTask = {
        id,
        target: parsed.agent.id,
        task: parsed.task,
        status: "running",
        startedAt: new Date().toISOString(),
        carriedTurns: 0,
        promise: Promise.resolve()
      };
      backgroundTasks.push(record);
      const backgroundDescriptor = await launchBackgroundTask(record, parsed.agent, false, undefined, undefined, laneExtras);
      if (backgroundDescriptor === undefined) {
        // A lane cancelled before its checkout landed keeps its record: its receipt already went out.
        if (record.status !== "cancelled") {
          discardUnlaunchedTask(record);
        }
        return;
      }
      writeOut(input.io, formatBackgroundStarted(record, backgroundDescriptor, commandJson));
      return;
    }

    const groupId = `bg-${nextBackgroundTaskNumber++}`;
    const group: ChatBackgroundTask = {
      id: groupId,
      target: parsed.agent.id,
      task: parsed.task,
      status: "running",
      startedAt: new Date().toISOString(),
      carriedTurns: 0,
      promise: Promise.resolve(),
      bestOf: { groupId, role: "group", tries: parsed.tries, verifyCommand: verifyCommand! }
    };
    backgroundTasks.push(group);
    const attempts: ChatBackgroundTask[] = [];
    let descriptor: ChatSubAgentDescriptor | undefined;
    for (let attempt = 1; attempt <= parsed.tries; attempt += 1) {
      const id = `bg-${nextBackgroundTaskNumber++}`;
      const record: ChatBackgroundTask = {
        id,
        target: parsed.agent.id,
        task: parsed.task,
        status: "running",
        startedAt: new Date().toISOString(),
        carriedTurns: 0,
        promise: Promise.resolve(),
        bestOf: { groupId, role: "attempt", attempt, tries: parsed.tries, verifyCommand: verifyCommand!, hidden: true }
      };
      attempts.push(record);
      backgroundTasks.push(record);
      const launched = await launchBackgroundTask(record, parsed.agent, false, undefined, undefined, laneExtras);
      if (launched !== undefined) descriptor = launched;
    }
    if (attempts.length === 0 || descriptor === undefined) {
      discardUnlaunchedTask(group);
      return;
    }
    group.promise = Promise.allSettled(attempts.map((attempt) => attempt.promise)).then(async () => {
      await finalizeBestOfGroup(group, attempts, parsed.tries, verifyCommand!);
    }).catch(async (error) => {
      setOwn(group, "status", "failed");
      group.completedAt = new Date().toISOString();
      group.error = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
      await checkpointBackgroundTasks();
    });
    writeOut(input.io, formatBackgroundBestOfStarted(group, descriptor, parsed.tries, verifyCommand!, commandJson));
  };

  const startDeepResearchTask = async (question: string, commandJson: boolean): Promise<void> => {
    if (!acceptingBackgroundLaunches) {
      return;
    }
    const trimmedQuestion = question.trim();
    const subagents = getSubagents();
    const researcher = subagents.find((agent) => agent.id === "researcher");
    if (trimmedQuestion.length === 0 || researcher === undefined) {
      writeOut(input.io, commandJson
        ? `${JSON.stringify({ deepResearch: { ok: false, reason: trimmedQuestion.length === 0 ? "missing_question" : "researcher_unavailable" } })}\n`
        : "\n  /deep-research <question> — start a cited research brief in the background.\n");
      return;
    }
    const id = `bg-${nextBackgroundTaskNumber++}`;
    const prompt = buildDeepResearchPrompt(trimmedQuestion);
    const record: ChatBackgroundTask = {
      id,
      target: researcher.id,
      task: prompt,
      status: "running",
      startedAt: new Date().toISOString(),
      carriedTurns: 0,
      briefQuestion: trimmedQuestion,
      promise: Promise.resolve()
    };
    backgroundTasks.push(record);
    const backgroundDescriptor = await launchBackgroundTask(record, researcher, false);
    if (backgroundDescriptor === undefined) {
      if (record.status !== "cancelled") {
        discardUnlaunchedTask(record);
      }
      return;
    }
    writeOut(input.io, formatBackgroundStarted(record, backgroundDescriptor, commandJson));
  };

  const startBackgroundTaskFromTool = async (spec: BackgroundTaskToolStartSpec): Promise<BackgroundTaskToolStartResult> => {
    if (!acceptingBackgroundLaunches) {
      return { ok: false, reason: "background_runtime_shutdown" };
    }
    // Host task-tree envelopes are identity data; preserve the exact canonical producer text.
    const taskText = spec.origin !== undefined ? spec.task : spec.task.trim();
    if (taskText.trim().length === 0) {
      return { ok: false, reason: "missing_task" };
    }
    // A script lane is read-only by its provenance too, so a direct caller that omits requireReadOnly is refused alike.
    const scriptLane = ownField(spec, "scriptLane");
    const approvedRoster = ownField(spec, "approvedScriptRoster");
    const scriptAgentFingerprint = ownField(spec, "scriptAgentFingerprint");
    const requireReadOnly = ownField(spec, "requireReadOnly") === true || scriptLane !== undefined || approvedRoster !== undefined || scriptAgentFingerprint !== undefined;
    // F-TREE-08 — a review node planned on the coder lane runs as the read-only researcher.
    const checked = checkToolLaneAgent(spec.agentId, requireReadOnly, taskTreeLaneAgentId(spec), approvedRoster, scriptAgentFingerprint);
    if (!checked.ok) return checked;
    const { descriptor } = checked;
    // A tool retry appends a new attempt, never reuses the slash resume's mutable failed record.
    // Recheck native ownership here so concurrent start/advance entry points share one barrier.
    if (spec.retryOfTaskId !== undefined) {
      const previous = findBackgroundTask(backgroundTasks, spec.retryOfTaskId);
      if (previous === undefined || !taskTreeBackgroundRetryEligible(previous)) return { ok: false, reason: "retry_requires_settled_background_execution" };
      if (previous.target !== descriptor.id || previous.task !== taskText
        || JSON.stringify(previous.origin) !== JSON.stringify(spec.origin)) return { ok: false, reason: "retry_node_mismatch" };
      const attempts = backgroundTasks.filter((task) => task.origin?.rootTask === previous.origin!.rootTask
        && task.origin?.node.id === previous.origin!.node.id);
      if (attempts.some((task) => task.status === "done")) return { ok: false, reason: "retry_node_already_done" };
      if (attempts.some((task) => task.status === "running")) return { ok: false, reason: "retry_node_already_running" };
      if (attempts.at(-1) !== previous) return { ok: false, reason: "retry_attempt_superseded" };
      const blocker = dependencyBlocker(previous.origin!.node, taskTreeEvidenceForRoot(backgroundTasks, previous.origin!.rootTask));
      if (blocker !== undefined) return { ok: false, reason: blocker };
    }
    let capturedBudget: CapturedBackgroundToolCallBudget;
    try {
      const turn = input.getToolCallBudget?.();
      capturedBudget = { turn, lane: backgroundToolCallBudget(turn) };
    } catch { return { ok: false, deferred: true, reason: "tool_budget_unavailable" }; }
    if (spec.retryOfTaskId !== undefined && capturedBudget.turn === undefined) {
      return { ok: false, deferred: true, reason: "retry_requires_active_turn_budget" };
    }
    if (!backgroundToolCallAllowanceAvailable(capturedBudget.lane)) return { ok: false, deferred: true, reason: "tool_budget_exhausted" };
    let admittedModel: ChatBackgroundLaunchExtras["admittedModel"];
    if (input.orgPolicy !== undefined) {
      // Workspace agent specs do not override the chat model. Check the session's effective
      // route and use that same selection for the launch, even if a checkout awaits I/O.
      const provider = getProvider();
      const base = input.getAgentSpec();
      const model = base.model;
      if (model !== provider.id) return { ok: false, reason: "model_blocked_by_policy: unresolved session route" };
      // Legacy provider ids can use vendor:model rather than declaring canonical route metadata.
      const legacy = /^([a-z][a-z0-9-]*):(.+)$/iu.exec(model);
      const ref = provider.route ?? { providerId: legacy?.[1]?.toLowerCase() ?? model, modelId: legacy?.[2] ?? model };
      const selection = resolveSelection({
        layers: [{ id: "conversation", policy: policyFromSelection({ ref }) }],
        orgPolicy: input.orgPolicy
      });
      if (selection.kind !== "resolved") {
        return { ok: false, reason: selection.kind === "blocked_by_policy"
          ? `model_blocked_by_policy: ${selection.reason}`
          : "model_blocked_by_policy: unresolved session model" };
      }
      admittedModel = { provider, base: { ...base, model } };
    }
    // F-TREE-08 — a lane whose node depends on lanes that changed files starts from their work, never
    // from HEAD; when that work is gone, or two inputs conflict, the lane does not start and says why.
    const base = taskTreeLaneBaseFor(spec.origin, backgroundTasks);
    if (base.kind === "refused") return { ok: false, reason: base.reason };
    let laneBase: { readonly commit: string; readonly from: string } | undefined;
    if (base.kind === "dependencies") {
      const committed = await commitTaskTreeLaneBase({ workspaceRoot: input.workspaceRoot, base });
      if (!committed.ok) return { ok: false, reason: committed.reason };
      laneBase = { commit: committed.commit, from: committed.from };
    }
    const id = `bg-${nextBackgroundTaskNumber++}`;
    const record: ChatBackgroundTask = {
      id,
      target: descriptor.id,
      task: taskText,
      status: "running",
      startedAt: new Date().toISOString(),
      carriedTurns: 0,
      promise: Promise.resolve(),
      ...(spec.origin !== undefined ? { origin: spec.origin } : {}),
      ...(spec.worktreeScope !== undefined ? { worktreeScope: {
        ...(spec.worktreeScope.writeScope !== undefined ? { writeScope: [...spec.worktreeScope.writeScope] } : {}),
        ...(spec.worktreeScope.resourceClaims !== undefined ? { resourceClaims: [...spec.worktreeScope.resourceClaims] } : {}),
      } } : {}),
      ...(scriptLane !== undefined ? { scriptLane: { ...scriptLane } } : {})
    };
    backgroundTasks.push(record);
    const backgroundDescriptor = await launchBackgroundTask(record, descriptor, false, capturedBudget, laneBase, {
      laneOptions: spec, ...(admittedModel !== undefined ? { admittedModel } : {})
    });
    if (backgroundDescriptor === undefined) {
      if (record.status === "cancelled") {
        return { ok: false, id: record.id, status: record.status, reason: "cancelled_before_start" };
      }
      discardUnlaunchedTask(record);
      return { ok: false, reason: "background_runtime_shutdown" };
    }
    return {
      ok: true,
      id: record.id,
      agent: record.target,
      task: record.task,
      status: record.status,
      scope: backgroundDescriptor.scope,
      ...(record.worktree !== undefined
        ? {
            worktree: {
              path: record.worktree.path,
              branch: record.worktree.branch,
              baseRef: record.worktree.baseRef
            }
          }
        : {}),
      inspectCommand: `/task ${record.id}`,
      mergeCommand: `/merge-task ${record.id}`,
      cancelCommand: `/cancel-task ${record.id}`,
      ...(record.origin !== undefined ? { origin: record.origin } : {}),
      ...(record.artifactOnly === true ? { artifactOnly: true } : {}),
      ...(record.worktreeUnavailableReason !== undefined
        ? { worktreeUnavailableReason: record.worktreeUnavailableReason }
        : {}),
    };
  };

  const resumeBackgroundTask = async (id: string, commandJson: boolean): Promise<string> => {
    const closed = (): string =>
      formatBackgroundLaneClosed({ protocolKey: "resumeTask", command: "/resume-task", id, json: commandJson });
    if (!acceptingBackgroundLaunches) {
      return closed();
    }
    const task = findBackgroundTask(backgroundTasks, id);
    if (task !== undefined && ownField(task, "scriptLane") !== undefined) {
      return commandJson
        ? `${JSON.stringify({ resumeTask: { protocol: BACKGROUND_LANE_PROTOCOL, ok: false, id, reason: "script_lane", status: task.status } })}\n`
        : `\n  Not resumed: ${task.id} — script lanes answer a journaled step and cannot be resumed in place (script_lane, status ${task.status}). To retry its step, ${scriptLaneRetryHint(task) ?? "relaunch its script run"}.\n`;
    }
    if (task === undefined || (task.status !== "stale" && task.status !== "failed")) {
      return formatBackgroundResumeUnavailable(id, task, commandJson);
    }
    const externalResumer = task.workflowRun !== undefined ? externalLaneResumers.get(task.target) : undefined;
    if (externalResumer !== undefined) {
      const spec = externalResumer(task);
      const relaunched = spec === undefined ? undefined : await relaunchExternalLane(task.id, spec);
      return relaunched?.ok === true
        ? formatBackgroundResumed(task, externalLaneDescriptor(task.target), commandJson)
        : formatBackgroundResumeUnavailable(id, task, commandJson);
    }
    const descriptor = getSubagents().find((candidate) => candidate.id === task.target);
    if (descriptor === undefined) {
      return formatBackgroundResumeUnavailable(id, task, commandJson);
    }
    const backgroundDescriptor = await launchBackgroundTask(task, descriptor, true);
    if (backgroundDescriptor === undefined) {
      // `launchBackgroundTask` declines while the session is closing, or when /cancel-task landed
      // while the lane's checkout was still being created.
      // (Read through the wide type: the status changed across the await, which narrowing cannot see.)
      return (task as ChatBackgroundTask).status === "cancelled"
        ? formatBackgroundResumeUnavailable(id, task, commandJson)
        : closed();
    }
    return formatBackgroundResumed(task, backgroundDescriptor, commandJson);
  };

  const cancelBackgroundTask = async (id: string, commandJson: boolean): Promise<string> => {
    const task = findBackgroundTask(backgroundTasks, id);
    if (task === undefined || (task.status !== "running" && task.status !== "stale")) {
      return formatBackgroundCancelUnavailable(id, task, commandJson);
    }
    if (task.bestOf?.role === "group") {
      const previousStatus = task.status;
      task.status = "cancelled";
      task.completedAt = new Date().toISOString();
      task.error = "cancelled by operator";
      let abortedInFlight = false;
      let worktreeReleased = false;
      for (const attempt of backgroundTasks.filter((candidate) => candidate.bestOf?.role === "attempt" && candidate.bestOf.groupId === task.bestOf?.groupId)) {
        if (attempt.status !== "running" && attempt.status !== "stale") continue;
        attempt.status = "cancelled";
        attempt.completedAt = task.completedAt;
        attempt.error = "cancelled with best-of group";
        abortedInFlight = laneAborts.abort(attempt.id) || abortedInFlight;
        if (attempt.worktree !== undefined) {
          const released = await removeBackgroundWorktree({ workspaceRoot: input.workspaceRoot, worktree: attempt.worktree });
          worktreeReleased = released || worktreeReleased;
          if (released) delete attempt.worktree;
        }
      }
      await checkpointBackgroundTasks();
      emitTaskSettled(task, "cancelled");
      return formatBackgroundCancelled(task, previousStatus, commandJson, { abortedInFlight, worktreeReleased });
    }
    const previousStatus = task.status;
    // W1-10 — mark cancelled BEFORE aborting so the run's rejection handler (a later microtask)
    // sees the cancel and preserves it; then abort the in-flight `runtime.run` (the model fetch
    // dies with the signal — the lane stops spending). A stale lane has no live run: abort()
    // honestly reports false and the receipt says so.
    task.status = "cancelled";
    task.completedAt = new Date().toISOString();
    task.error = "cancelled by operator";
    delete task.result;
    delete task.artifact;
    const abortedInFlight = laneAborts.abort(task.id);
    // Wait for the aborted run to settle before claiming that the lane stopped. A provider that ignores
    // abort remains visible as "still stopping" rather than being reported as finished prematurely.
    const cancelWaitStarted = Date.now();
    let settled = previousStatus !== "running";
    if (abortedInFlight) {
      const cancellationDeadline = new Promise<false>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1_500);
        if (typeof timer.unref === "function") timer.unref();
      });
      settled = await Promise.race([task.promise.then(() => true), cancellationDeadline]);
    }
    const waitedMs = Math.max(0, Date.now() - cancelWaitStarted);
    // A stale lane has no run in this process, so nothing will ever settle its execution receipt: it is
    // final now. Settling it keeps a cancelled stale task-tree lane retryable. A lane with a live run
    // keeps its receipt open until the aborted run's rejection handler settles it.
    if (previousStatus === "stale" && !abortedInFlight && task.executionReceipt !== undefined && !task.executionReceipt.settled) {
      task.executionReceipt = { ...task.executionReceipt, settled: true };
    }
    // A cancelled lane's checkout has no merge future — release the ~136MB now (fail-soft). The
    // receipt reports the release attempt's ACTUAL result: when removal fails (e.g. the just-
    // aborted child still holds the checkout), the worktree stays on the record so /tasks keeps
    // showing the path and the startup sweep gets another chance — never a false "released".
    let worktreeReleased = false;
    const patchSecured = await recoveryPatchSecured(task);
    // A continued lane's checkout holds the earlier attempts' finished work, which can still be
    // reviewed and merged by hand, so cancelling the follow-up keeps it on the record.
    const continuedLane = continuedLaneIds.has(task.id) || (task.executionReceipt?.attempts?.length ?? 0) > 1;
    // No recovery patch could be written: removing the checkout would delete the lane's work.
    const worktreeKeptForRecovery = task.worktree !== undefined && !continuedLane && !patchSecured;
    if (task.worktree !== undefined && !continuedLane && patchSecured) {
      // P2 — `git worktree remove` and the recursive delete run off the event loop.
      worktreeReleased = await removeBackgroundWorktree({ workspaceRoot: input.workspaceRoot, worktree: task.worktree });
      if (worktreeReleased) {
        delete task.worktree;
      }
    }
    await checkpointBackgroundTasks();
    emitTaskSettled(task, "cancelled");
    return formatBackgroundCancelled(task, previousStatus, commandJson, {
      abortedInFlight,
      settled,
      waitedMs,
      worktreeReleased,
      ...(worktreeKeptForRecovery ? { worktreeKeptForRecovery: true } : {})
    });
  };

  const recordTaskTreeNodeArtifact = async (
    artifactInput: TaskTreeNodeArtifactInput
  ): Promise<TaskTreeNodeArtifactResult> => {
    const existing = backgroundTasks.find((task) =>
      task.origin?.source === "dispatch_task_tree" &&
      task.origin.rootTask === artifactInput.rootTask &&
      task.origin.node.id === artifactInput.node.id &&
      task.status === "done" &&
      task.artifact !== undefined
    );
    if (existing !== undefined) {
      return {
        ok: true,
        status: "done",
        taskId: existing.id,
        ...(existing.artifact?.id !== undefined ? { artifactId: existing.artifact.id } : {}),
        inspectCommand: `/task ${existing.id}`,
      };
    }

    const id = `bg-${nextBackgroundTaskNumber++}`;
    const now = new Date().toISOString();
    const carriedTurns = input.getHistory().filter((message) => message.role === "user").length;
    const target = artifactInput.source === "task_tree_elastic"
      ? "elastic"
      : artifactInput.source === "task_tree_direct" ? "direct" : "society";
    const result = formatTaskTreeNodeArtifact(artifactInput);
    const origin = originForTaskPlanNode(artifactInput.rootTask, artifactInput.node);
    const artifact: ChatBackgroundArtifact = {
      id: `artifact-${id}`,
      taskId: id,
      agent: target,
      scope: "read-only",
      task: artifactInput.node.objective,
      result,
      createdAt: now,
      carriedTurns,
      executionStatus: artifactInput.status ?? "done",
      origin,
    };
    const record: ChatBackgroundTask = {
      id,
      target,
      task: artifactInput.node.objective,
      status: artifactInput.status ?? "done",
      ...(artifactInput.status === "failed" ? { error: artifactInput.error ?? "Task-tree node did not complete." } : {}),
      startedAt: now,
      carriedTurns,
      promise: Promise.resolve(),
      completedAt: now,
      result,
      origin,
      artifact,
    };
    backgroundTasks.push(record);
    await checkpointBackgroundArtifacts();
    await checkpointBackgroundTasks();
    return {
      ok: true,
      status: record.status as "done" | "failed",
      ...(record.error !== undefined ? { reason: record.error } : {}),
      taskId: id,
      artifactId: artifact.id,
      inspectCommand: `/task ${id}`,
    };
  };

  const prepareMergeTask = (id: string): ChatBackgroundMergeRoute | ChatBackgroundMergeUnavailable => {
    const task = findBackgroundTask(backgroundTasks, id);
    const artifact = task?.artifact;
    if (task === undefined || task.status !== "done" || artifact === undefined) {
      return { id, ...(task !== undefined ? { task } : {}) };
    }
    return {
      taskId: task.id,
      artifactId: artifact.id,
      prompt: buildMergeBackgroundArtifactPrompt(artifact)
    };
  };

  const recordMergeReceipt = async (
    receiptInput: ChatBackgroundMergeReceiptInput
  ): Promise<ChatBackgroundArtifact | undefined> => {
    const task = findBackgroundTask(backgroundTasks, receiptInput.taskId);
    const artifact = task?.artifact;
    if (task === undefined || artifact === undefined || artifact.id !== receiptInput.artifactId) {
      return undefined;
    }
    const receiptArtifact = appendBackgroundMergeReceipt(artifact, receiptInput.turn, receiptInput.deltas);
    task.artifact = receiptArtifact;
    task.result = receiptArtifact.result;
    // A no-change review leaves the source payload unmerged; keep it available for another review.
    // Only an applied receipt releases the checkout under the existing merge cleanup policy.
    const applied = receiptArtifact.mergeReceipts?.at(-1)?.status === "applied";
    if (task.worktree !== undefined && applied) {
      const mergedWorktree = task.worktree;
      const paths = [...new Set(receiptInput.deltas.map((delta) => delta.path).filter((path) => path.length > 0))];
      const commit = mergedWorktree.commit ?? mergedWorktree.baseRef;
      const affectedTaskIds: string[] = [];
      const notification = `A different background lane merged ${mergedWorktree.branch} @ ${commit.slice(0, 12)} (${paths.length > 0 ? paths.join(", ") : "the merged changes"}). Rebase this lane onto the current workspace before continuing, or stop if its work is no longer needed.`;
      for (const other of backgroundTasks) {
        if (other.id === task.id || other.status !== "running" || other.worktree === undefined) continue;
        const refreshedWorktree = await summarizeBackgroundWorktree(other.worktree);
        other.worktree = refreshedWorktree;
        const otherPaths = refreshedWorktree.changedPaths ?? [];
        const hasOverlap = paths.some((path) => otherPaths.some((otherPath) => backgroundMergePathsOverlap(path, otherPath)));
        other.baseBehind = {
          mergedLaneId: task.id,
          branch: mergedWorktree.branch,
          commit,
          paths,
          overlaps: hasOverlap,
        };
        if (!hasOverlap) continue;
        const ownerId = laneSteerOwners.get(other.id);
        if (ownerId !== undefined) {
          laneSteers.register({
            ownerId,
            text: notification,
            target: { kind: "lane", taskId: other.id, source: "chat-agent" },
            nowMs: Date.now(),
          });
        }
        affectedTaskIds.push(other.id);
      }
      try {
        input.onBackgroundMerged?.({
          task,
          branch: mergedWorktree.branch,
          commit,
          paths,
          affectedTaskIds,
          eventNames: backgroundMergeEventNames(task),
        });
      } catch {
        // Merge notifications are advisory and must never block cleanup or receipt durability.
      }
      const released = await recoveryPatchSecured(task) &&
        await removeBackgroundWorktree({ workspaceRoot: input.workspaceRoot, worktree: mergedWorktree });
      if (released) {
        delete task.worktree;
      }
      await checkpointBackgroundTasks();
    }
    await checkpointBackgroundArtifacts();
    return receiptArtifact;
  };

  // Lanes continued in this process: their checkout holds an earlier attempt's work (see cancel).
  const continuedLaneIds = new Set<string>();
  const continueBackgroundTask = async (request: ChatBackgroundContinueRequest): Promise<ChatBackgroundContinueResult> => {
    const id = request.id.trim();
    const task = findBackgroundTask(backgroundTasks, id);
    if (task === undefined) {
      return { ok: false, id, reason: "not_found" };
    }
    const refuse = (reason: ChatBackgroundContinueRefusal): ChatBackgroundContinueResult =>
      ({ ok: false, id: task.id, reason, status: task.status });
    if (!acceptingBackgroundLaunches) return refuse("background_runtime_shutdown");
    // Task-tree lanes keep their governed retry rules; workflow lanes are driven by their run store.
    if (task.origin !== undefined) return refuse("task_tree_lane");
    if (task.workflowRun !== undefined) return refuse("workflow_lane");
    // The step's answer may already be committed to the script journal.
    if (ownField(task, "scriptLane") !== undefined) return refuse("script_lane");
    const message = request.message.trim();
    if (message.length === 0) return refuse("missing_message");
    if (task.status === "running") {
      const ownerId = laneSteerOwners.get(task.id);
      if (ownerId === undefined) return refuse("background_runtime_shutdown");
      const target: SteerTarget = { kind: "lane", taskId: task.id, source: request.source };
      laneSteers.register({ ownerId, text: message, target, nowMs: Date.now() });
      const boundaryReachable = (task.executionReceipt?.observedResults ?? 0) > 0;
      return {
        ok: true, mode: "steered", id: task.id, status: "running", boundaryReachable,
        receipt: formatSteerRegisteredReceipt(target, { boundaryReachable })
      };
    }
    // A cancelled lane stays cancelled: its checkout may be mid-release, and the launch path treats a
    // cancelled record as a cancel that landed during checkout. Start a new lane instead.
    if (task.status === "cancelled") return refuse("cancelled");
    const descriptor = getSubagents().find((candidate) => candidate.id === task.target);
    if (descriptor === undefined) return refuse("unknown_agent");
    // Same worktree and scope: a write lane whose checkout was released cannot continue in place.
    if (task.worktree === undefined && descriptor.scope === "all" && task.artifactOnly !== true) {
      return refuse("worktree_released");
    }
    let capturedBudget: CapturedBackgroundToolCallBudget | undefined;
    if (request.source === "chat-agent") {
      try {
        const turn = input.getToolCallBudget?.();
        capturedBudget = { turn, lane: backgroundToolCallBudget(turn) };
      } catch {
        return refuse("tool_budget_exhausted");
      }
      if (!backgroundToolCallAllowanceAvailable(capturedBudget.lane)) return refuse("tool_budget_exhausted");
    }
    const ownTranscript = ownField(task, "transcript");
    const attempt = (ownTranscript?.attempts ?? 1) + 1;
    const carriedMessages = (ownTranscript ?? legacyLaneTranscript(task)).messages.length;
    continuedLaneIds.add(task.id);
    const launched = await launchBackgroundTask(task, descriptor, false, capturedBudget, undefined, {
      continuation: { message, source: request.source }
    });
    if (launched === undefined) {
      return refuse("background_runtime_shutdown");
    }
    return {
      ok: true, mode: "continued", id: task.id, status: "running", attempt, carriedMessages,
      ...(task.worktree !== undefined
        ? { worktree: { path: task.worktree.path, branch: task.worktree.branch, baseRef: task.worktree.baseRef } }
        : {}),
      ...(task.artifactOnly === true ? { artifactOnly: true as const } : {})
    };
  };

  const runExternalLane = (record: ChatBackgroundTask, spec: ChatBackgroundExternalLaneSpec): void => {
    const signal = laneAborts.register(record.id);
    const ctx: ChatBackgroundExternalLaneContext = {
      taskId: record.id,
      signal,
      update: (patch) => {
        if (patch.workflowRun !== undefined) record.workflowRun = patch.workflowRun;
      },
      checkpoint: checkpointBackgroundTasks,
      notify: (text) => {
        if (input.json) {
          process.stderr.write(text);
        } else {
          writeOut(input.io, text);
        }
      }
    };
    const approvalScope = laneScopeAtChatGate(input, record.id, spec.target, signal, (origin) => {
      if (origin === undefined) delete record.approvalOrigin;
      else record.approvalOrigin = origin;
    });
    const allowsAutoEdit = input.permissionMode?.() === "auto-edit";
    record.promise = Promise.resolve()
      .then(() => runAsBackgroundLane(() => laneAutoEditAtLaunch.run(allowsAutoEdit, () => askingAsLane(approvalScope, () => spec.run(ctx)))))
      .then(async (outcome) => {
        laneAborts.release(record.id);
        if (detachedForExit) return;
        if (outcome.workflowRun !== undefined) record.workflowRun = outcome.workflowRun;
        if (record.status === "cancelled") {
          await checkpointBackgroundTasks();
          return;
        }
        record.status = outcome.status;
        record.completedAt = new Date().toISOString();
        if (outcome.status === "done") {
          record.result = outcome.result ?? "";
          delete record.error;
        } else {
          record.error = (outcome.error ?? "workflow lane failed").slice(0, 400);
          if (outcome.result !== undefined) record.result = outcome.result; else delete record.result;
        }
        await checkpointBackgroundTasks();
        emitTaskSettled(record, outcome.status);
      })
      .catch(async (error: unknown) => {
        laneAborts.release(record.id);
        if (detachedForExit) return;
        if (record.status === "cancelled") {
          await checkpointBackgroundTasks();
          return;
        }
        record.status = "failed";
        record.completedAt = new Date().toISOString();
        record.error = reducedDirectoryRunStop(error)?.message ?? (error instanceof Error ? error.message : String(error)).slice(0, 200);
        await checkpointBackgroundTasks();
        emitTaskSettled(record, "failed");
      });
  };

  const startExternalLane = async (spec: ChatBackgroundExternalLaneSpec): Promise<ChatBackgroundExternalLaneStart> => {
    if (!acceptingBackgroundLaunches) return { ok: false, reason: "background_runtime_shutdown" };
    if (spec.task.trim().length === 0) return { ok: false, reason: "missing_task" };
    const record: ChatBackgroundTask = {
      id: `bg-${nextBackgroundTaskNumber++}`,
      target: spec.target,
      task: spec.task,
      status: "running",
      startedAt: new Date().toISOString(),
      carriedTurns: 0,
      promise: Promise.resolve(),
      ...(spec.workflowRun !== undefined ? { workflowRun: spec.workflowRun } : {})
    };
    backgroundTasks.push(record);
    runExternalLane(record, spec);
    await checkpointBackgroundTasks();
    return { ok: true, id: record.id };
  };

  const relaunchExternalLane = async (id: string, spec: ChatBackgroundExternalLaneSpec): Promise<ChatBackgroundExternalLaneStart> => {
    if (!acceptingBackgroundLaunches) return { ok: false, reason: "background_runtime_shutdown" };
    const record = findBackgroundTask(backgroundTasks, id);
    if (record === undefined) return { ok: false, reason: "not_found" };
    if (ownField(record, "scriptLane") !== undefined) return { ok: false, reason: "script_lane" };
    if (record.status === "running") return { ok: false, reason: "running" };
    record.status = "running";
    record.startedAt = new Date().toISOString();
    delete record.completedAt;
    delete record.result;
    delete record.error;
    if (spec.workflowRun !== undefined) record.workflowRun = spec.workflowRun;
    runExternalLane(record, spec);
    await checkpointBackgroundTasks();
    return { ok: true, id: record.id };
  };

  const registerExternalLaneResumer = (target: string, resumer: ChatBackgroundExternalLaneResumer): void => {
    externalLaneResumers.set(target, resumer);
  };

  return {
    tasks: backgroundTasks,
    getBackgroundTasks: () => backgroundTasks,
    continueBackgroundTask,
    startExternalLane,
    relaunchExternalLane,
    registerExternalLaneResumer,
    waitForRunningBackgroundTasks,
    waitForBackgroundTask,
    followBackgroundTask,
    shutdown,
    detachForExit,
    startBackgroundTask,
    startDeepResearchTask,
    startBackgroundTaskFromTool,
    recordTaskTreeNodeArtifact,
    resumeBackgroundTask,
    cancelBackgroundTask,
    prepareMergeTask,
    recordMergeReceipt,
    checkpointBackgroundArtifacts,
    checkpointBackgroundTasks
  };
}

/** The descriptor a resumed external lane's receipt names (it has no sub-agent of its own). */
function externalLaneDescriptor(target: string): ChatSubAgentDescriptor {
  return { id: target, name: target, scope: "read-only", instructions: "" };
}

function backgroundWorktreeIsClean(
  worktree: Pick<NonNullable<ChatBackgroundArtifact["worktree"]>, "status" | "diffStat" | "diffSummary">
): boolean {
  return [worktree.status, worktree.diffStat, worktree.diffSummary]
    .every((value) => value === undefined || value.trim().length === 0);
}

function backgroundStreamEventLeavesTrace(event: ModelStreamEvent): boolean {
  return event.kind !== "model.stream.started" && event.kind !== "model.stream.failed";
}

function sleepForBackgroundRetry(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      outcome();
    };
    const onAbort = (): void => { settle(resolve); };
    signal.addEventListener("abort", onAbort, { once: true });
    void sleep(ms).then(
      () => { settle(resolve); },
      (error: unknown) => { settle(() => reject(error)); }
    );
  });
}

interface CreateBackgroundAppInput {
  readonly sandboxRoot: string;
  /** Stable namespace inherited by shell commands in this isolated lane. */
  readonly laneEnvironment: Readonly<Record<string, string>>;
  readonly getSubagents: () => readonly ChatSubAgentDescriptor[];
  readonly sub: { readonly spec: AgentSpec; readonly tools: readonly ToolDefinition[] };
  readonly provider: ModelProvider;
  readonly memory: MemoryStore;
  /** The session's approval channel (`approvalIo ?? io`) — the only io this lane's gate asks through. */
  readonly io: ChatCommandIo;
  readonly isTty: boolean;
  readonly json: boolean;
  readonly permissionMode?: () => ChatPermissionMode;
  readonly browserAutonomy?: () => ChatBrowserAutonomy;
  /** The origin policy the lane's browser tools run with, attested on the lane's record. */
  readonly browserOriginPolicy: ChatBrowserOriginPolicy;
  /**
   * GATE-CT-018 — the conversation's declined write paths, shared with the chat session. Entries are
   * ABSOLUTE, so a decline in the chat's workspace does not silently gag the lane's own copy of a
   * file in its isolated worktree: those are genuinely different files and get their own decisions.
   */
  readonly declinedWritePaths?: string[];
  readonly preActionAuthorizer?: OmegaPreActionAuthorizer;
  /**
   * GATE-CMP-019 — the directory-trust posture for the SESSION's workspace (never this lane's
   * sandboxRoot: the lane's temporary git worktree has no trust decision of its own, so keying to it
   * would read the lane's empty record, not the decision the operator made for the session's directory).
   * REQUIRED, not optional: the whole defect was an assembly that could silently forget it.
   */
  readonly trustAllowsAutoApprovals: () => boolean;
  /** The lane's durable task id — the dispatch the attestation describes. */
  readonly executionId: string;
  /** The SESSION's workspace, which trust is keyed to; a stop names it (reduced-run-stop.ts). */
  readonly workspaceRoot?: string;
}

interface CreatedBackgroundApp {
  readonly app: OmegaApp;
  /** The lane's own surface parity attestation, sealed against this app's controller. */
  readonly surfaceParity: SurfaceParityAttestation;
}

/** A private grant scope with the same request provenance as an isolated lane. */
function laneScopeAtChatGate(
  input: ChatBackgroundRuntimeInput,
  executionId: string,
  name: string,
  signal: AbortSignal,
  onApproval?: (origin: string | undefined) => void,
): LaneApprovalScope {
  const io = input.approvalIo ?? input.io;
  return {
    io: { ...io, getControlPromptSignal: () => signal },
    isTty: input.isTty && (io.confirm !== undefined || (!input.json && hasControlPromptTransport(io))),
    confirm: laneOriginConfirm(executionId, name, signal, onApproval),
    commandPrefixes: new Set(),
    orchestration: { approved: false },
    grants: new WeakSet(),
  };
}

function laneOriginConfirm(
  executionId: string,
  name: string,
  signal: AbortSignal,
  onApproval?: (origin: string | undefined) => void,
): LaneConfirm {
  const origin = `background lane ${executionId} · ${name}`;
  return (confirm) => laneApprovalChannel({
    confirm: async (request) => {
      onApproval?.(origin);
      try {
        return !signal.aborted && (await confirm(withConfirmSignal(request, signal))) === true && !signal.aborted;
      } finally {
        onApproval?.(undefined);
      }
    }
  }, origin, { executionId, name }).io.confirm!;
}

/**
 * Attach lane provenance to an injected approval callback. Reader-only IO is returned as
 * non-interactive: the reader alone cannot carry request provenance. The shared-runtime line gate
 * supplies a request-level callback around its coordinated reader.
 */
export function laneApprovalChannel(
  io: ChatCommandIo,
  origin: string,
  originals?: { readonly executionId: string; readonly name: string }
): { readonly io: ChatCommandIo; readonly interactive: boolean } {
  // Capture before the callback: never split the already-composed origin to recover leaf boundaries.
  const source = originals === undefined ? undefined : { executionId: originals.executionId, name: originals.name };
  const confirm = io.confirm;
  if (confirm !== undefined) {
    return { io: { ...io, confirm: async (request) => {
      // Legacy callers remain legacy. A transport cannot turn their command label into a complete
      // semantic source; migrated consumers must still refuse a missing pair. No new grant authority.
      if (request.decisionIdentity === undefined && request.decisionDisplay === undefined) {
        return confirm({ ...request, origin });
      }
      try {
        const forwarded = laneK1Confirmation(request, origin, source);
        return (await confirm(forwarded)) === true && forwarded.decisionDisplay?.status === "complete";
      } catch {
        // No terminal fallback and no original-bearing diagnostics on snapshot/projection failures.
        return false;
      }
    } }, interactive: true };
  }
  return { io, interactive: false };
}

function laneK1Confirmation(
  request: ChatConfirmRequest,
  origin: string,
  source: { readonly executionId: string; readonly name: string } | undefined
): ChatConfirmRequest {
  const baseIdentity = request.decisionIdentity, base = request.decisionDisplay;
  if (baseIdentity === undefined || base === undefined || !isK1DisplayFor(baseIdentity, base)
    || baseIdentity.raw === null || typeof baseIdentity.raw !== "object" || Array.isArray(baseIdentity.raw)) {
    // Do not inspect or clone an unregistered envelope. Keep only known semantic leaves in a
    // locally blocked diagnostic pair; its structural resemblance can never supply provenance.
    const decisionIdentity = createK1Identity({ command: request.command, risk: request.risk, origin }, "tool", "background");
    const decisionDisplay = buildK1Display(decisionIdentity, { fields: [], sections: [], required: [], byteDomains: [],
      inheritedHidden: request.hasHiddenControlCharacters === true, problems: ["invalid-identity"] }, k1OriginalRedactions);
    return { ...request, origin, decisionIdentity, decisionDisplay,
      ...(decisionDisplay.hasHidden ? { hasHiddenControlCharacters: true } : {}) };
  }
  // Preserve every existing source path. The fresh namespace cannot collide with an upstream key.
  let ordinal = 0;
  while (Object.hasOwn(baseIdentity.raw, `k1Origin${ordinal}`)) ordinal++;
  const key = `k1Origin${ordinal}`;
  const captured = { origin, ...(source ?? {}), ...(request.origin === undefined ? {} : { previousOrigin: request.origin }) };
  const decisionIdentity = createK1Identity({ ...baseIdentity.raw, [key]: captured }, baseIdentity.semanticKind,
    baseIdentity.origin === "remote" ? "remote" : "background");
  const fields: K1FieldInput[] = [];
  const capture = (original: string, property: string): Extract<K1Part, { kind: "field" }> => {
    const fieldId = `f${fields.length}`;
    fields.push({ fieldId, original, source: { kind: "original", path: [key, property] }, role: "text" });
    return { kind: "field", encoding: "text", fieldId, sourceStart: 0, sourceEnd: original.length };
  };
  const completeOrigin = source !== undefined && origin === `background lane ${source.executionId} · ${source.name}`;
  const parts: K1Part[] = completeOrigin
    ? [{ kind: "literal", text: "background lane " }, capture(source.executionId, "executionId"),
      { kind: "literal", text: " · " }, capture(source.name, "name")]
    : [capture(origin, "origin")];
  const lines = [{ lineId: "l0", tone: "plain" as const, parts }];
  if (request.origin !== undefined) lines.push({ lineId: "l1", tone: "plain", parts: [capture(request.origin, "previousOrigin")] });
  const addition: K1DisplayInput = {
    fields, sections: [{ slot: "origin", lines }],
    required: lines.flatMap((line) => {
      const spans = line.parts.flatMap((part) => part.kind === "field" && part.sourceEnd > part.sourceStart
        ? [{ fieldId: part.fieldId, sourceStart: part.sourceStart, sourceEnd: part.sourceEnd }] : []);
      return spans.length === 0 ? [] : [{ requirementId: `r${line.lineId}`, lineIds: [line.lineId], spans }];
    }),
    byteDomains: [], inheritedHidden: request.hasHiddenControlCharacters === true,
    problems: completeOrigin ? [] : ["lost-boundary"]
  };
  const decisionDisplay = extendK1Display(decisionIdentity, baseIdentity, base, addition, k1OriginalRedactions);
  return { ...request, origin, decisionIdentity, decisionDisplay,
    ...(decisionDisplay.hasHidden ? { hasHiddenControlCharacters: true } : {}) };
}

function createBackgroundApp(input: CreateBackgroundAppInput): CreatedBackgroundApp {
  const backgroundSandbox = new LocalSandbox(chatSandboxPolicy(input.sandboxRoot, { laneEnvironment: input.laneEnvironment }));
  // The run's approval scope supplies provenance. The isolated gate still requires an injected channel.
  const interactive = input.isTty && input.io.confirm !== undefined;
  const backgroundApproveTool = enforceDeclinedWrites({
    approveTool: makeChatApproveTool(
      input.io,
      interactive,
      backgroundSandbox,
      input.json,
      () => [], // Foreground prefixes include copies of saved rule grants.
      undefined,
      undefined,
      input.permissionMode,
      undefined, // Worktree gates do not read the foreground rule store.
      input.trustAllowsAutoApprovals,
      input.browserAutonomy,
      undefined,
      input.getSubagents
    ),
    // GATE-CT-018 — a lane runs the same tools with the same model and no operator watching the
    // screen, so it is the LAST assembly that should be exempt from a decline.
    declinedWritePaths: input.declinedWritePaths ?? [],
    workspaceRoot: input.sandboxRoot,
    ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {})
  });
  const rotDetector = createContextRotDetector({
    interactive: true,
    dispositions: { empty_result_consumed: "continue_logged" }
  });
  // A lane nobody can answer (no terminal, a one-shot or scripted session) stops at its first command, network tool or
  // forge tool in a REDUCED directory, and the lane settles failed with the stop's message (reduced-run-stop.ts).
  const laneNobodyCanAnswer = chatNobodyCanAnswer(input.io, interactive);
  const permissionMode = input.permissionMode;
  const untrustedTurnRead = createUntrustedTurnReadTracker(input.sub.tools);
  const backgroundApp = createOmega({
    providers: [input.provider],
    sandboxFactory: () => new LocalSandbox(chatSandboxPolicy(input.sandboxRoot, { laneEnvironment: input.laneEnvironment })),
    // A sandbox per run (each retry is a run), disposed when the run ends, so its private temp directory goes when the task settles.
    disposeSandboxAfterRun: true,
    middleware: [untrustedTurnRead.middleware],
    memory: input.memory,
    // Core reads a shell tool's own approval policy before approvalRequired, so the gate gets the trifecta reason here.
    approveTool: withTrifectaEgressReason(laneNobodyCanAnswer === undefined
      ? backgroundApproveTool
      : stopReducedCallsNobodyCanAnswer(backgroundApproveTool, {
        trustAllowsAutoApprovals: input.trustAllowsAutoApprovals,
        directory: input.workspaceRoot ?? input.sandboxRoot,
        why: `a background lane: ${laneNobodyCanAnswer}`,
        ...(permissionMode !== undefined ? { fullAccess: () => permissionMode() === "full-access" } : {})
      }), trifectaEgressApprovalRequirement(permissionMode ?? (() => "default"), untrustedTurnRead.hasUntrustedTurnRead, untrustedTurnRead.hasSensitiveTurnRead, untrustedTurnRead.turnReadEvidence)),
    approvalRiskThreshold: "high",
    // Plan mode routes writers to the lane gate; reduced directory trust routes network tools there.
    approvalRequired: chatApprovalRequirement(input.permissionMode ?? (() => "default"), input.trustAllowsAutoApprovals, {
      hasUntrustedTurnRead: untrustedTurnRead.hasUntrustedTurnRead,
      hasSensitiveTurnRead: untrustedTurnRead.hasSensitiveTurnRead,
      turnReadEvidence: untrustedTurnRead.turnReadEvidence
    }),
    rotDetector,
    ...(input.preActionAuthorizer !== undefined ? { preActionAuthorizer: input.preActionAuthorizer } : {})
  });
  backgroundApp.registerAgent({ spec: input.sub.spec, tools: [...input.sub.tools] });
  // AUDIT §4 invariant 1: a surface must not be assemblable without becoming measurable. This lane
  // was the one local assembly left that built an agent runtime without attesting; the record rides
  // the lane's durable task record, so what composed the run survives the run.
  const attested = attestBackgroundLaneSurface({
    app: backgroundApp,
    agentSpec: input.sub.spec,
    executionId: input.executionId,
    provider: input.provider,
    memory: input.memory,
    mountedTools: input.sub.tools,
    organs: { rotDetector },
    sandboxRoot: input.sandboxRoot,
    browserOriginPolicy: input.browserOriginPolicy
  });
  return { app: backgroundApp, surfaceParity: attested.attestation };
}
