import { CODE_WORKER_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import {
  FileAgentMailboxStore,
  agentMailboxDeliveryToJson,
  createOmegaCodeAgentSession,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  evaluateOmegaInteractiveWorkerSession,
  isOmegaInteractiveWorkerSession,
  OMEGA_CODE_WORKER_PROTOTYPE_PROOF_PROTOCOL,
  OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
  omegaDelegatedWorkArtifactRecordToJson,
  omegaCodeAgentSessionToJson,
  omegaInteractiveWorkerSessionToJson,
  omegaInteractiveWorkerSessionEvalToJson,
  summarizeOmegaInteractiveWorkerSessionEval,
  type AgentSpec,
  type AgentReference,
  type AgentMailboxClaimOptions,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type RunOutput,
  type TraceEvent,
  type AgentMailboxDelivery,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaCodeAgentSessionStatus,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval,
  type SandboxFactory
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import { createPrefixedIdentifier } from "./identifiers.js";
import {
  applyRemoteWorkerRecovery,
  getRemoteAgentMailboxSnapshot,
  listRemoteDelegatedWorkArtifactRecords,
  planRemoteWorkerRecovery
} from "./omega-server-client.js";
import {
  assertCodeWorkerMailboxRunBatchSafeArgs,
  codeWorkerMailboxRunChatArgs,
  codeWorkerMailboxSessionIdFromArgs,
  mailboxDeliveryContentToTask,
  type MailboxDeliveryContextInput
} from "./code-worker-mailbox-run-plan.js";
import {
  codeWorkerMailboxRunChildFailurePacket,
  codeWorkerMailboxRunFailureAcknowledgementInput,
  codeWorkerMailboxRunHandledAcknowledgementInput,
  codeWorkerMailboxRunIterationToJson
} from "./code-worker-mailbox-run-result.js";
import {
  codeWorkerMailboxRunRecoveryAppliedPacket,
  codeWorkerMailboxRunRecoveryApplyRequest,
  codeWorkerMailboxRunRecoveryPlanFromResponse,
  codeWorkerMailboxRunRecoveryPlanRequest,
  codeWorkerMailboxRunRecoveryPlannedPacket,
  codeWorkerMailboxRunRecoveryPreflightRequested,
  codeWorkerMailboxRunRecoverySessionLimit,
  codeWorkerMailboxRunRecoveryShouldApply,
  codeWorkerMailboxRunRecoverySkippedPacket
} from "./code-worker-mailbox-run-recovery.js";
import {
  acknowledgeCodeWorkerMailboxDelivery,
  claimCodeWorkerMailboxDelivery,
  codeWorkerMailboxSnapshot,
  codeWorkerMailboxTransportToJson,
  type CodeWorkerMailboxTransport
} from "./code-worker-mailbox-transport.js";
import {
  codeWorkerHasPriorInteractiveSession,
  codeWorkerInteractiveSessionResumeContextFromArgs,
  codeWorkerInteractiveSessionStorePath,
  saveCodeWorkerInteractiveSessionFromRun
} from "./code-worker-interactive-session.js";
import {
  resolveCodeWorkerPatchCaptureBase,
  type CodeWorkerPatchCaptureFromRunResult
} from "./code-worker-patch-capture-persistence.js";
import {
  captureCodeWorkerPatchFromRun,
  saveCodeWorkerDelegatedSessionFromRun
} from "./code-worker-chat-persistence.js";
import {
  codeWorkerChatJsonResponse,
  codeWorkerChatTextResponse,
  createCodeWorkerChatFailedRunReceipt,
  createCodeWorkerChatRunReceipt,
  OMEGA_CODE_WORKER_CHAT_RUN_PROTOCOL
} from "./code-worker-chat-run-receipt.js";
import {
  codeWorkerContinuityBaseDir,
  codeWorkerContinuityMailboxStorePath,
  codeWorkerContinuitySessionId,
  codeWorkerContinuitySourceCommandArgs,
  codeWorkerContinuityStorePath,
  codeWorkerHasResumeFlag,
  codeWorkerSkipAutoResume
} from "./code-worker-continuity.js";
import {
  codeWorkerBriefNextCommands,
  codeWorkerSelectedUnresolvedSupervisorAsk
} from "./code-worker-continuity-next-commands.js";
import {
  codeWorkerMailboxBridgeResponderProfileFromArgs,
  codeWorkerMailboxRuntimeSessionIdFromArgs,
  finalizeCodeWorkerMailboxBridge,
  prepareCodeWorkerMailboxBridge,
  type CodeWorkerMailboxBridgeResult
} from "./code-worker-mailbox-bridge.js";
import {
  CodeWorkerChatRuntimeError,
  DEFAULT_CODE_WORKER_MAX_TURNS,
  runCodeWorkerChatRuntime,
  type CodeWorkerChatRuntimeLimits,
  type RunCodeWorkerChatRuntimeResult
} from "./code-worker-chat-runtime.js";
import { brownoutReason, isVendorBrownout } from "./chat/durable-turn.js";
import type { AgentTaskResult } from "@omega/agent-harness/agent";
import {
  codeWorkerBriefBlockers,
  codeWorkerBriefStatus,
  codeWorkerReadinessCheckExitCode
} from "./code-worker-readiness.js";
import { codeWorkerProofSpeechProviderConfigRequested } from "./code-worker-proof-replay-commands.js";
import { saveCodeWorkerProofPersistencePacket } from "./code-worker-proof-persistence.js";
import { codeWorkerProofInputPlan } from "./code-worker-proof-inputs.js";
import { createCodeWorkerProofArtifactPacket } from "./code-worker-proof-artifact.js";
import { codeWorkerProofTailPacket } from "./code-worker-proof-tail.js";
import { maybeSaveCodeWorkerEvalRecord } from "./code-worker-eval-persistence.js";
import { saveCodeWorkerSupervisorAnswerEvidence } from "./code-worker-supervisor-answer-persistence.js";
import {
  codeWorkerSupervisorAnswerDeliveryPacket,
  codeWorkerSupervisorAnswerJsonResponse,
  codeWorkerSupervisorAnswerTextResponse
} from "./code-worker-supervisor-answer-response.js";
import {
  codeWorkerProofExitCode,
  codeWorkerProofJsonResponse,
  codeWorkerProofTextResponse
} from "./code-worker-proof-response.js";
import {
  loadCodeWorkerPatchIntegrationProof
} from "./code-worker-patch-integration-read-model.js";
import {
  codeWorkerCaseFileRefsFromRecords,
  codeWorkerContinuityEvidenceRefs,
  codeWorkerInteractiveSessionRecordSummary,
  codeWorkerLatestEvalBrief,
  codeWorkerLatestEvalRef,
  codeWorkerLatestInteractiveSessionBrief,
  codeWorkerLatestInteractiveSessionRef,
  codeWorkerLatestReplSessionBrief,
  codeWorkerMailboxSnapshotBrief
} from "./code-worker-case-file-read-model.js";
import {
  maybeSaveCodeWorkerBriefCaseFileRecord,
  shouldSaveCodeWorkerBriefCaseFileRecord
} from "./code-worker-case-file-persistence.js";
import {
  createServeSpeechProvider,
  loadServeEnvFromArgs,
  serveSpeechProviderSetupToJson
} from "./serve-speech-provider.js";
import { codeWorkerRepl as runCodeWorkerRepl } from "./code-worker-repl-command.js";
import {
  codeWorkerAgentFromArgs,
  codeWorkerTaskFromArgs,
  terminalWorkerProfileFromArgs
} from "./code-worker-chat-setup.js";
import { codeWorkerProviderFromArgs } from "./code-worker-provider-setup.js";
import { CLAUDE_CODE_PROVIDER, runClaudeCodeCodeWorker } from "./code-worker-claude-code-route.js";
import { CODE_WORKER_SPEND_READING_SUBCOMMANDS, CODE_WORKER_SPEND_REFUSING_SUBCOMMANDS, codeWorkerCommandForMessage, codeWorkerRefusedArgumentsExit, codeWorkerSubcommandArgumentProblem, codeWorkerUnrecognisedOption } from "./code-worker-equals-form.js";
import { resolveTerminalBenchReleasePolicy } from "./terminal-bench-release-policy.js";
import {
  appendRemoteAgentMailboxDelivery,
  codeWorkerServerAuthFromArgs,
  codeWorkerServerUrlFromArgs,
  ensureRemoteAgentMailboxSession,
  saveRemoteDelegatedWorkArtifactRecord
} from "./code-worker-server-access.js";
import {
  codeWorkerReadModelArtifactStorePath,
  codeWorkerReadModelInteractiveSessionRecords,
  codeWorkerReadModelMailboxSnapshot,
  codeWorkerReadModelMailboxStorePath,
  codeWorkerReadModelRecordById,
  codeWorkerReadModelRecordsForSession,
  codeWorkerReadModelTransport,
  latestCodeWorkerReadModelEvalRecord,
  latestCodeWorkerReadModelInteractiveSessionRecord,
  type CodeWorkerContinuityReadModelSource
} from "./code-worker-continuity-read-model.js";
import type { TerminalBenchOfficialHarborRuntimeCapability } from "@omega/bench";

export { OMEGA_CODE_WORKER_CHAT_RUN_PROTOCOL };
export { OMEGA_CODE_WORKER_PROTOTYPE_PROOF_PROTOCOL };

export interface CodeWorkerCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stdin?: Pick<NodeJS.ReadStream, "on" | "once" | "resume" | "setEncoding">;
  readonly provider?: ModelProvider;
  readonly fetch?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly sandboxFactory?: SandboxFactory;
  /** Selected class for an injected sandbox factory when emitting an alpha parity receipt. */
  readonly sandboxKind?: string;
  /** Trusted official-grader handoff for a named Terminal-Bench alpha trial. */
  readonly officialGraderAuthority?: typeof OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY;
  /** Process-local, package-issued authority for one exact official Harbor task runtime. */
  readonly officialHarborRuntimeCapability?: TerminalBenchOfficialHarborRuntimeCapability;
}

/** A requested spend ceiling cannot be enforced by the alpha-parity runtime. */
export class CodeWorkerAlphaParitySpendError extends TypeError {
  readonly code = "OMEGA_ALPHA_PARITY_SPEND_UNSUPPORTED";

  constructor() {
    super("Spend caps are not supported with --alpha-parity. Remove --alpha-parity to use spend caps. Nothing was run.");
    this.name = "CodeWorkerAlphaParitySpendError";
  }
}

export async function codeWorkerCommand(
  args: readonly string[],
  io: CodeWorkerCommandIo = { stdout: process.stdout, stdin: process.stdin, env: process.env, cwd: process.cwd() }
): Promise<number> {
  const command = args[0] ?? "help";
  const rest = args.slice(1);

  if (command === "help" || command === "--help") {
    printCodeWorkerHelp(io);
    return 0;
  }

  // Before anything runs: the spend reader checks every --spend-* argument where the run reaches it, any other subcommand
  // refuses one with exit 2, and every other --flag=value is refused (`--provider=claude-code` once ran OpenAI).
  const spendCapFlags = ["--spend-max-tokens", "--spend-max-usd"] as const;
  if (rest.includes("--alpha-parity") && rest.some((arg) => spendCapFlags.some((name) => arg === name || arg.startsWith(name + "=")))) {
    throw new CodeWorkerAlphaParitySpendError();
  }
  const refused = codeWorkerSubcommandArgumentProblem(command, rest);
  if (refused !== undefined) return codeWorkerRefusedArgumentsExit(refused);

  if (command === "chat" || command === "run" || command === "ask" || command === "prototype") {
    resolveSurfaceShellConfinement(rest); return codeWorkerChat(rest, io); // a bad --confine-shell exits 2 before the run
  }

  if (command === "continue" || command === "next" || command === "session") {
    return codeWorkerContinue(rest, io);
  }

  if (command === "repl" || command === "shell" || command === "terminal" || command === "interactive") {
    resolveSurfaceShellConfinement(rest); return runCodeWorkerRepl(rest, io, { // a bad --confine-shell exits 2 before the first turn
      continueCommand: codeWorkerContinue,
      statusCommand: codeWorkerStatus,
      briefCommand: codeWorkerBrief,
      evalCommand: codeWorkerEval,
      proofCommand: codeWorkerProof
    });
  }

  if (command === "status" || command === "history" || command === "sessions") {
    return codeWorkerStatus(rest, io);
  }

  if (command === "brief" || command === "handoff" || command === "summary") {
    return codeWorkerBrief(rest, io);
  }

  if (command === "answer-supervisor-ask" || command === "answer" || command === "supervisor-answer" || command === "reply-supervisor-ask") {
    return codeWorkerAnswerSupervisorAsk(rest, io);
  }

  if (command === "proof" || command === "readiness" || command === "doctor") {
    return codeWorkerProof(rest, io);
  }

  if (command === "eval" || command === "evaluate" || command === "score") {
    return codeWorkerEval(rest, io);
  }

  if (command === "mailbox-run" || command === "mailbox-worker" || command === "worker-loop") {
    return codeWorkerMailboxRun(rest, io);
  }

  if (command === "daemon" || command === "mailbox-daemon" || command === "worker-daemon") {
    return codeWorkerDaemon(rest, io);
  }

  throw new Error(`Unknown code-worker command: ${codeWorkerCommandForMessage(command, new Set(["help", ...CODE_WORKER_SPEND_READING_SUBCOMMANDS, ...CODE_WORKER_SPEND_REFUSING_SUBCOMMANDS])) ?? (command.startsWith("-") ? codeWorkerUnrecognisedOption(1) : "not shown, as it may hold a value")}`);
}

async function codeWorkerContinue(args: readonly string[], io: CodeWorkerCommandIo): Promise<number> {
  const chatArgs = [...args];
  const baseDir = codeWorkerContinuityBaseDir(args, io.cwd ?? process.cwd());
  const storePath = codeWorkerContinuityStorePath(args, baseDir);
  const mailboxStorePath = codeWorkerContinuityMailboxStorePath(args, baseDir);
  const serverUrl = codeWorkerServerUrlFromArgs(args);
  const sessionId = valueAfter(args, "--mailbox-session-id") ?? valueAfter(args, "--mailbox-id") ?? codeWorkerContinuitySessionId(args);

  if (serverUrl === undefined && !hasAnyValueFlag(args, ["--mailbox-store", "--agent-mailbox-store"])) {
    chatArgs.push("--mailbox-store", mailboxStorePath);
  }
  if (!hasAnyValueFlag(args, ["--store", "--delegated-work-store"])) {
    chatArgs.push("--store", storePath);
  }
  if (!hasAnyValueFlag(args, ["--interactive-session-store", "--worker-session-store"])) {
    chatArgs.push("--interactive-session-store", storePath);
  }
  if (!hasAnyValueFlag(args, ["--mailbox-session-id", "--mailbox-id"])) {
    chatArgs.push("--mailbox-session-id", sessionId);
  }
  if (!hasFlag(args, "--save-interactive-session") && !hasFlag(args, "--save-worker-session") && !hasFlag(args, "--no-save-interactive-session") && !hasFlag(args, "--no-save-worker-session")) {
    chatArgs.push("--save-interactive-session");
  }
  if (!codeWorkerHasResumeFlag(args) && !codeWorkerSkipAutoResume(args) && await codeWorkerHasContinuityResumeSession({ args, io, storePath, mailboxStorePath, serverUrl, sessionId })) {
    chatArgs.push("--resume-interactive-session", "latest");
  }

  return codeWorkerChat(chatArgs, io, { usageCommand: "continue" });
}

async function codeWorkerStatus(args: readonly string[], io: CodeWorkerCommandIo): Promise<number> {
  const baseDir = codeWorkerContinuityBaseDir(args, io.cwd ?? process.cwd());
  const serverUrl = codeWorkerServerUrlFromArgs(args);
  const serverApiKeyEnv = valueAfter(args, "--server-api-key-env");
  const serverAuth = serverUrl !== undefined ? codeWorkerServerAuthFromArgs(args, io) : undefined;
  const storePath = codeWorkerContinuityStorePath(args, baseDir);
  const mailboxStorePath = codeWorkerContinuityMailboxStorePath(args, baseDir);
  const sessionId = valueAfter(args, "--mailbox-session-id") ?? valueAfter(args, "--mailbox-id") ?? codeWorkerContinuitySessionId(args);
  const readSource: CodeWorkerContinuityReadModelSource = { storePath, mailboxStorePath, serverUrl, auth: serverAuth };
  const interactiveRecords = await codeWorkerReadModelInteractiveSessionRecords(readSource, sessionId);
  const latest = interactiveRecords[0];
  const latestSession = latest?.artifact as OmegaInteractiveWorkerSession | undefined;
  const latestEval = await latestCodeWorkerReadModelEvalRecord(readSource, latest, sessionId);
  const latestEvalArtifact = latestEval?.artifact as OmegaInteractiveWorkerSessionEval | undefined;
  const mailbox = await codeWorkerReadModelMailboxSnapshot(readSource, sessionId);
  const readinessStatus = codeWorkerBriefStatus({ latestSession, latestEval: latestEvalArtifact, mailbox });
  const blockers = codeWorkerBriefBlockers(readinessStatus, latestEvalArtifact, mailbox, latestSession);
  const status = cleanJsonObject({
    protocol: "omega-code-worker-continuity-status/v0",
    action: "code-worker.status",
    started: latest !== undefined || mailbox !== undefined,
    readinessStatus,
    transport: codeWorkerReadModelTransport(readSource),
    baseDir,
    storePath: codeWorkerReadModelArtifactStorePath(readSource),
    mailboxStorePath: codeWorkerReadModelMailboxStorePath(readSource),
    ...(serverUrl !== undefined ? { serverUrl } : {}),
    ...(serverApiKeyEnv !== undefined ? { serverApiKeyEnv } : {}),
    sessionId,
    interactiveSessions: cleanJsonObject({
      count: interactiveRecords.length,
      latest: latest !== undefined ? codeWorkerInteractiveSessionRecordSummary(latest) : undefined
    }),
    latestEval: latestEval !== undefined && latestEvalArtifact !== undefined
      ? codeWorkerLatestEvalBrief({ record: latestEval, evalArtifact: latestEvalArtifact })
      : undefined,
    mailbox: codeWorkerMailboxSnapshotBrief(mailbox, Math.max(0, Math.floor(numberArg(args, "--recent") ?? 4))),
    readiness: cleanJsonObject({
      hasInteractiveSession: latestSession !== undefined,
      hasEval: latestEvalArtifact !== undefined,
      evalStatus: latestEvalArtifact?.status,
      evalScore: latestEvalArtifact?.score,
      mailboxFound: mailbox !== undefined,
      pendingDeliveries: mailbox?.summary.pendingCount ?? 0,
      unresolvedWorkerAsks: latestSession?.metrics.unresolvedWorkerAsks ?? 0,
      evidenceCoverageRate: latestSession?.metrics.evidenceCoverageRate
    }),
    blockers,
    next: codeWorkerBriefNextCommands({
      baseDir,
      storePath,
      mailboxStorePath,
      sessionId,
      providerArgs: codeWorkerProviderCommandArgs(args),
      serverUrl,
      serverApiKeyEnv,
      latestSession,
      mailbox
    })
  });

  if (hasFlag(args, "--json")) {
    writeJson(io, status);
    return codeWorkerReadinessCheckExitCode(args, readinessStatus);
  }

  io.stdout?.write([
    `Code-worker continuity: ${status.started ? "started" : "not started"} (${readinessStatus})`,
    `Workspace: ${baseDir}`,
    `Session: ${sessionId}`,
    serverUrl !== undefined ? `Server: ${serverUrl}` : `Store: ${storePath}`,
    serverUrl !== undefined ? `Mailbox: ${serverUrl}/agent-mailboxes` : `Mailbox store: ${mailboxStorePath}`,
    latestSession !== undefined
      ? `Latest interactive session: ${latest!.id} receipt=${latestSession.receiptId} status=${latestSession.status} turns=${latestSession.turns.length}`
      : "Latest interactive session: none",
    mailbox !== undefined
      ? `Mailbox: ${mailbox.summary.deliveryCount} deliveries, ${mailbox.summary.acknowledgedCount} acknowledged, ${mailbox.summary.pendingCount} pending`
      : "Mailbox: none",
    blockers.length > 0 ? `Blockers: ${blockers.join(" | ")}` : undefined,
    `Next: omega code-worker continue --task "..." --sandbox-root ${shellQuote(baseDir)}${codeWorkerContinuitySourceCommandArgs({ serverUrl, serverApiKeyEnv, sessionId, storePath, mailboxStorePath })}${prefixedCommandArgs(codeWorkerProviderCommandArgs(args))}`
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  return codeWorkerReadinessCheckExitCode(args, readinessStatus);
}

async function codeWorkerBrief(args: readonly string[], io: CodeWorkerCommandIo): Promise<number> {
  const baseDir = codeWorkerContinuityBaseDir(args, io.cwd ?? process.cwd());
  const serverUrl = codeWorkerServerUrlFromArgs(args);
  const serverApiKeyEnv = valueAfter(args, "--server-api-key-env");
  const serverAuth = serverUrl !== undefined ? codeWorkerServerAuthFromArgs(args, io) : undefined;
  const storePath = codeWorkerContinuityStorePath(args, baseDir);
  const mailboxStorePath = codeWorkerContinuityMailboxStorePath(args, baseDir);
  const sessionId = valueAfter(args, "--mailbox-session-id") ?? valueAfter(args, "--mailbox-id") ?? codeWorkerContinuitySessionId(args);
  const readSource: CodeWorkerContinuityReadModelSource = { storePath, mailboxStorePath, serverUrl, auth: serverAuth };
  const briefStorePath = codeWorkerReadModelArtifactStorePath(readSource);
  const briefMailboxStorePath = codeWorkerReadModelMailboxStorePath(readSource);
  const latest = await latestCodeWorkerReadModelInteractiveSessionRecord(readSource, sessionId);
  const latestSession = latest?.artifact as OmegaInteractiveWorkerSession | undefined;
  const latestEval = await latestCodeWorkerReadModelEvalRecord(readSource, latest, sessionId);
  const latestEvalArtifact = latestEval?.artifact as OmegaInteractiveWorkerSessionEval | undefined;
  const mailbox = await codeWorkerReadModelMailboxSnapshot(readSource, sessionId);
  const recentTurnsLimit = Math.max(0, Math.floor(numberArg(args, "--recent-turns") ?? numberArg(args, "--recent") ?? 6));
  const recentDeliveriesLimit = Math.max(0, Math.floor(numberArg(args, "--recent-deliveries") ?? numberArg(args, "--recent") ?? 4));
  const [delegatedWorkRecords, replSessionRecords, patchRecords, dispatchRunRecords, workerPoolRecords] = await Promise.all([
    codeWorkerReadModelRecordsForSession({ storePath, serverUrl, auth: serverAuth, sessionId, kind: "delegated_work_session" }),
    codeWorkerReadModelRecordsForSession({ storePath, serverUrl, auth: serverAuth, sessionId, kind: "code_worker_repl_session" }),
    codeWorkerReadModelRecordsForSession({ storePath, serverUrl, auth: serverAuth, sessionId, kind: "worker_patch_capture" }),
    codeWorkerReadModelRecordsForSession({ storePath, serverUrl, auth: serverAuth, sessionId, kind: "dispatch_run_receipt" }),
    codeWorkerReadModelRecordsForSession({ storePath, serverUrl, auth: serverAuth, sessionId, kind: "worker_supervisor_pool_receipt" })
  ]);
  const latestReplRecord = replSessionRecords[0];
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--brief-out") ?? valueAfter(args, "--handoff-out");
  const generatedAt = valueAfter(args, "--now") ?? new Date().toISOString();
  const status = codeWorkerBriefStatus({ latestSession, latestEval: latestEvalArtifact, mailbox });
  // ONE readiness result for BOTH renderings. The case file carried these blockers while the brief
  // payload carried none, so a compact reader of the brief (the REPL's `/brief` line) had no count
  // to read and reported 0 next to a status that had just named a blocker. Same inputs, same call,
  // one array — the two views can no longer disagree.
  const blockers = codeWorkerBriefBlockers(status, latestEvalArtifact, mailbox, latestSession);
  const evidenceRefs = codeWorkerContinuityEvidenceRefs({
    latestRecord: latest,
    latestSession,
    latestEvalRecord: latestEval,
    latestEval: latestEvalArtifact,
    latestReplRecord,
    mailbox,
    recentDeliveriesLimit
  });
  const brief = cleanJsonObject({
    protocol: "omega-code-worker-continuity-brief/v0",
    action: "code-worker.brief",
    generatedAt,
    status,
    blockers,
    transport: codeWorkerReadModelTransport(readSource),
    ...(serverUrl !== undefined ? { serverUrl } : {}),
    ...(serverApiKeyEnv !== undefined ? { serverApiKeyEnv } : {}),
    baseDir,
    storePath: briefStorePath,
    mailboxStorePath: briefMailboxStorePath,
    sessionId,
    readiness: cleanJsonObject({
      hasInteractiveSession: latestSession !== undefined,
      hasEval: latestEvalArtifact !== undefined,
      evalStatus: latestEvalArtifact?.status,
      evalScore: latestEvalArtifact?.score,
      mailboxFound: mailbox !== undefined,
      pendingDeliveries: mailbox?.summary.pendingCount ?? 0,
      unresolvedWorkerAsks: latestSession?.metrics.unresolvedWorkerAsks ?? 0,
      evidenceCoverageRate: latestSession?.metrics.evidenceCoverageRate
    }),
    latestSession: latest !== undefined && latestSession !== undefined
      ? codeWorkerLatestInteractiveSessionBrief({
          record: latest,
          session: latestSession,
          recentTurnsLimit
        })
      : undefined,
    latestEval: latestEval !== undefined && latestEvalArtifact !== undefined
      ? codeWorkerLatestEvalBrief({ record: latestEval, evalArtifact: latestEvalArtifact })
      : undefined,
    latestReplSession: latestReplRecord !== undefined
      ? codeWorkerLatestReplSessionBrief(latestReplRecord)
      : undefined,
    mailbox: codeWorkerMailboxSnapshotBrief(mailbox, recentDeliveriesLimit),
    evidenceRefs,
    next: codeWorkerBriefNextCommands({ baseDir, storePath, mailboxStorePath, sessionId, providerArgs: codeWorkerProviderCommandArgs(args), serverUrl, serverApiKeyEnv, latestSession, mailbox })
  });
  const caseFile = createOmegaCodeAgentSession({
    ...(valueAfter(args, "--case-file-id") !== undefined ? { caseFileId: valueAfter(args, "--case-file-id")! } : {}),
    createdAt: generatedAt,
    updatedAt: generatedAt,
    status,
    sessionId,
    workspaceRoot: baseDir,
    ...(mailbox !== undefined ? { mailboxSessionId: mailbox.session.id } : {}),
    ...(latestSession?.planId !== undefined ? { planId: latestSession.planId } : {}),
    ...(latestSession?.workItemId !== undefined ? { workItemId: latestSession.workItemId } : {}),
    ...(latest !== undefined && latestSession !== undefined
      ? {
          latestInteractiveSession: codeWorkerLatestInteractiveSessionRef({ record: latest, session: latestSession })
        }
      : {}),
    ...(latestEval !== undefined && latestEvalArtifact !== undefined
      ? {
          latestEval: codeWorkerLatestEvalRef({ record: latestEval, evalArtifact: latestEvalArtifact })
        }
      : {}),
    delegatedWorkRecords: codeWorkerCaseFileRefsFromRecords(delegatedWorkRecords),
    replSessionRecords: codeWorkerCaseFileRefsFromRecords(replSessionRecords),
    patchRecords: codeWorkerCaseFileRefsFromRecords(patchRecords),
    dispatchRunRecords: codeWorkerCaseFileRefsFromRecords(dispatchRunRecords),
    workerPoolRecords: codeWorkerCaseFileRefsFromRecords(workerPoolRecords),
    readiness: isJsonObject(brief.readiness) ? brief.readiness : {},
    blockers,
    nextActions: Object.values(isJsonObject(brief.next) ? brief.next : {}).filter((item): item is string => typeof item === "string"),
    evidenceRefs,
    artifactRefs: [
      ...(out !== undefined ? [`file:${path.resolve(out)}`] : [])
    ],
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-brief",
      briefProtocol: "omega-code-worker-continuity-brief/v0",
      transport: serverUrl !== undefined ? "server" : "file",
      ...(serverUrl !== undefined ? { serverUrl } : {})
    })
  });
  if (out !== undefined) {
    await writeJsonFile(out, brief);
  }
  const caseFileRecord = await maybeSaveCodeWorkerBriefCaseFileRecord({
    saveCaseFileRecord: shouldSaveCodeWorkerBriefCaseFileRecord(args),
    saveRecord: (recordInput) => serverUrl !== undefined && serverAuth !== undefined
      ? saveRemoteDelegatedWorkArtifactRecord(serverUrl, serverAuth, recordInput)
      : withDelegatedWorkArtifactStore(storePath, (store) => store.save(recordInput)),
    args,
    caseFile,
    sessionId,
    transport: serverUrl !== undefined ? "server" : "file",
    serverUrl
  });
  if (hasFlag(args, "--json")) {
    writeJson(io, cleanJsonObject({
      ...(out !== undefined ? { out } : {}),
      brief,
      caseFile: omegaCodeAgentSessionToJson(caseFile),
      ...(caseFileRecord !== undefined ? { caseFileRecord: omegaDelegatedWorkArtifactRecordToJson(caseFileRecord) } : {})
    }));
    return codeWorkerReadinessCheckExitCode(args, status);
  }
  io.stdout?.write([
    `Code-worker brief: ${status}`,
    `Workspace: ${baseDir}`,
    `Session: ${sessionId}`,
    latestSession !== undefined
      ? `Latest session: ${latest!.id} ${latestSession.status} turns=${latestSession.turns.length}`
      : "Latest session: none",
    latestEvalArtifact !== undefined
      ? `Latest eval: ${latestEval!.id} ${latestEvalArtifact.status} score=${latestEvalArtifact.score.toFixed(3)}`
      : "Latest eval: none",
    mailbox !== undefined
      ? `Mailbox: ${mailbox.summary.deliveryCount} deliveries, ${mailbox.summary.pendingCount} pending`
      : "Mailbox: none",
    out !== undefined ? `Brief: ${out}` : undefined,
    caseFileRecord !== undefined ? `Case file record: ${caseFileRecord.id}` : undefined,
    `Next: omega code-worker continue --task "..." --sandbox-root ${shellQuote(baseDir)}`
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  return codeWorkerReadinessCheckExitCode(args, status);
}

async function codeWorkerAnswerSupervisorAsk(args: readonly string[], io: CodeWorkerCommandIo): Promise<number> {
  const baseDir = codeWorkerContinuityBaseDir(args, io.cwd ?? process.cwd());
  const serverUrl = codeWorkerServerUrlFromArgs(args);
  const serverApiKeyEnv = valueAfter(args, "--server-api-key-env");
  const serverAuth = serverUrl !== undefined ? codeWorkerServerAuthFromArgs(args, io) : undefined;
  const storePath = codeWorkerContinuityStorePath(args, baseDir);
  const mailboxStorePath = codeWorkerContinuityMailboxStorePath(args, baseDir);
  const sessionId = codeWorkerAnswerSupervisorAskSessionId(args);
  const generatedAt = valueAfter(args, "--now") ?? new Date().toISOString();
  const answerContent = await codeWorkerSupervisorAnswerContentFromArgs(args, io);
  const beforeSnapshot = serverUrl !== undefined && serverAuth !== undefined
    ? await getRemoteAgentMailboxSnapshot(serverUrl, serverAuth, sessionId)
    : await new FileAgentMailboxStore(mailboxStorePath).snapshot(sessionId);
  const readSource: CodeWorkerContinuityReadModelSource = { storePath, mailboxStorePath, serverUrl, auth: serverAuth };
  const latest = await latestCodeWorkerReadModelInteractiveSessionRecord(readSource, sessionId);
  const latestSession = latest?.artifact as OmegaInteractiveWorkerSession | undefined;
  const latestSessionForMailbox = latestSession?.sessionId === sessionId ? latestSession : undefined;
  const latestRecordRef = latest !== undefined && latestSessionForMailbox !== undefined
    ? `omega://delegated-work-artifact-records/${latest.id}`
    : undefined;
  const preAnswerSession = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(beforeSnapshot, cleanJsonObject({
    createdAt: latestSessionForMailbox?.createdAt ?? beforeSnapshot.session.createdAt,
    capturedAt: generatedAt,
    planId: valueAfter(args, "--plan-id") ?? latestSessionForMailbox?.planId,
    workItemId: valueAfter(args, "--work-item-id") ?? latestSessionForMailbox?.workItemId,
    evidenceRefs: uniqueText([
      ...(latestRecordRef !== undefined ? [latestRecordRef] : []),
      ...valuesAfter(args, "--evidence-ref")
    ]),
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-answer-supervisor-ask",
      noUiPrototype: true,
      transport: serverUrl !== undefined ? "server" : "file",
      mailboxSessionId: sessionId,
      ...(serverUrl !== undefined ? { serverUrl } : {})
    })
  }) as Parameters<typeof createOmegaInteractiveWorkerSessionFromMailboxSnapshot>[1]);
  const unresolvedAsk = codeWorkerSelectedUnresolvedSupervisorAsk(preAnswerSession, args);
  if (unresolvedAsk === undefined) {
    throw new Error("No unresolved worker supervisor ask was found for this code-worker mailbox session.");
  }
  const answerDeliveryPacket = codeWorkerSupervisorAnswerDeliveryPacket({
    args,
    sessionId,
    beforeSnapshot,
    unresolvedAsk,
    answerContent,
    generatedAt
  });
  const questionRef = answerDeliveryPacket.questionDeliveryRef;
  const answerDelivery = serverUrl !== undefined && serverAuth !== undefined
    ? await appendRemoteAgentMailboxDelivery(serverUrl, serverAuth, sessionId, answerDeliveryPacket.deliveryInput)
    : await new FileAgentMailboxStore(mailboxStorePath).appendDelivery(answerDeliveryPacket.deliveryInput);
  const answerRef = `omega://agent-mailbox-deliveries/${answerDelivery.id}`;
  const afterSnapshot = serverUrl !== undefined && serverAuth !== undefined
    ? await getRemoteAgentMailboxSnapshot(serverUrl, serverAuth, sessionId)
    : await new FileAgentMailboxStore(mailboxStorePath).snapshot(sessionId);
  const refreshedSession = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(afterSnapshot, cleanJsonObject({
    ...(valueAfter(args, "--interactive-session-receipt-id") !== undefined ? { receiptId: valueAfter(args, "--interactive-session-receipt-id")! } : {}),
    createdAt: latestSessionForMailbox?.createdAt ?? beforeSnapshot.session.createdAt,
    capturedAt: generatedAt,
    planId: valueAfter(args, "--plan-id") ?? latestSessionForMailbox?.planId,
    workItemId: valueAfter(args, "--work-item-id") ?? latestSessionForMailbox?.workItemId,
    evidenceRefs: uniqueText([
      ...(latestRecordRef !== undefined ? [latestRecordRef] : []),
      questionRef,
      answerRef,
      ...answerDeliveryPacket.evidenceRefs
    ]),
    artifactRefs: answerDeliveryPacket.artifactRefs,
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-answer-supervisor-ask",
      noUiPrototype: true,
      transport: serverUrl !== undefined ? "server" : "file",
      mailboxSessionId: sessionId,
      answeredQuestionDeliveryId: unresolvedAsk.deliveryId,
      answerDeliveryId: answerDelivery.id,
      ...(serverUrl !== undefined ? { serverUrl } : {})
    })
  }) as Parameters<typeof createOmegaInteractiveWorkerSessionFromMailboxSnapshot>[1]);
  const supervisorAnswerEvidence = await saveCodeWorkerSupervisorAnswerEvidence({
    args,
    session: refreshedSession,
    storePath,
    serverUrl,
    auth: serverAuth,
    sessionId,
    answeredQuestionDeliveryId: unresolvedAsk.deliveryId,
    answerDeliveryId: answerDelivery.id,
    generatedAt,
    questionDeliveryRef: questionRef,
    answerDeliveryRef: answerRef
  });
  const { sessionRecord, evaluation, evalRecord } = supervisorAnswerEvidence;
  const next = codeWorkerBriefNextCommands({
    baseDir,
    storePath,
    mailboxStorePath,
    sessionId,
    providerArgs: codeWorkerProviderCommandArgs(args),
    serverUrl,
    serverApiKeyEnv,
    latestSession: refreshedSession,
    mailbox: afterSnapshot
  });
  const responseInput = {
    baseDir,
    storePath,
    mailboxStorePath,
    ...(serverUrl !== undefined ? { serverUrl } : {}),
    sessionId,
    questionDeliveryRef: questionRef,
    unresolvedAsk,
    answerDelivery,
    answerDeliveryRef: answerRef,
    preAnswerSession,
    refreshedSession,
    evaluation,
    ...(sessionRecord !== undefined ? { sessionRecord } : {}),
    ...(evalRecord !== undefined ? { evalRecord } : {}),
    next
  };

  if (hasFlag(args, "--json")) {
    writeJson(io, codeWorkerSupervisorAnswerJsonResponse(responseInput));
  } else {
    io.stdout?.write(codeWorkerSupervisorAnswerTextResponse(responseInput));
  }
  return hasFlag(args, "--check") && (refreshedSession.metrics.unresolvedWorkerAsks > 0 || evaluation.status === "failed") ? 1 : 0;
}

async function codeWorkerProof(args: readonly string[], io: CodeWorkerCommandIo): Promise<number> {
  const baseDir = codeWorkerContinuityBaseDir(args, io.cwd ?? process.cwd());
  const serverUrl = codeWorkerServerUrlFromArgs(args);
  const serverApiKeyEnv = valueAfter(args, "--server-api-key-env");
  const serverAuth = serverUrl !== undefined ? codeWorkerServerAuthFromArgs(args, io) : undefined;
  const storePath = codeWorkerContinuityStorePath(args, baseDir);
  const mailboxStorePath = codeWorkerContinuityMailboxStorePath(args, baseDir);
  const sessionId = valueAfter(args, "--mailbox-session-id") ?? valueAfter(args, "--mailbox-id") ?? codeWorkerContinuitySessionId(args);
  const readSource: CodeWorkerContinuityReadModelSource = { storePath, mailboxStorePath, serverUrl, auth: serverAuth };
  const latest = await latestCodeWorkerReadModelInteractiveSessionRecord(readSource, sessionId);
  const latestSession = latest?.artifact as OmegaInteractiveWorkerSession | undefined;
  const latestEval = await latestCodeWorkerReadModelEvalRecord(readSource, latest, sessionId);
  const latestEvalArtifact = latestEval?.artifact as OmegaInteractiveWorkerSessionEval | undefined;
  const mailbox = await codeWorkerReadModelMailboxSnapshot(readSource, sessionId);
  const proofInput = codeWorkerProofInputPlan({ args, baseDir });
  const {
    generatedAt,
    prototypeReadinessOut,
    proofOut: out,
    releaseServerUrl,
    releaseServerApiKeyEnv,
    requestedProofReleaseEvidenceOut,
    proofReleaseEvidenceOut,
    benchmarkDashboardPath,
    benchmarkEnvFilePath,
    benchmarkOmegaCliPath,
    benchmarkTop5PriorityPlanPath,
    benchmarkTop5PriorityRunNextReceiptPath,
    benchmarkScoreLadderRunChainReceiptPath,
    benchmarkScoreLadderCycleRunReceiptPath,
    benchmarkScoreLoopRunNextReceiptPath,
    benchmarkScoreLoopRunChainReceiptPath,
    benchmarkScoreLoopRepairChainReceiptPath,
    benchmarkScoreLoopRepairCycleRunReceiptPath,
    benchmarkScoreLoopRepairCycleCompareReceiptPath,
    benchmarkScoreLoopCycleRunReceiptPath,
    agentOrchestrationReceiptPath,
    dispatchRunEvalPath,
    workerSupervisorPoolEvalPath,
    workerRecoveryExecutionPath,
    speechProviderConformancePath
  } = proofInput;
  const {
    requireNoUiPrototypeReady,
    requireReplSession,
    requirePatchIntegration,
    requirePatchLifecycle,
    requireBenchmarkReady,
    requireBenchmarkLeaderboardReady,
    requireRealtimeSpeech,
    requireSpeechProviderConformanceReady,
    requireAgentOrchestrationReady,
    requireDispatchRunEvalReady,
    requireWorkerSupervisorPoolEvalReady,
    requireWorkerRecoveryExecutionReady
  } = proofInput.requirements;
  const patchIntegration = serverUrl !== undefined
    ? await loadCodeWorkerPatchIntegrationProof({
        serverUrl,
        auth: serverAuth,
        sessionId,
        latestSession,
        required: requirePatchIntegration,
        requireLifecycle: requirePatchLifecycle
      })
    : await withDelegatedWorkArtifactStore(storePath, (store) => loadCodeWorkerPatchIntegrationProof({
        store,
        serverUrl,
        auth: serverAuth,
        sessionId,
        latestSession,
        required: requirePatchIntegration,
        requireLifecycle: requirePatchLifecycle
      }));
  const benchmarkDashboard = benchmarkDashboardPath !== undefined
    ? await readJsonObjectIfExists(benchmarkDashboardPath)
    : undefined;
  const benchmarkTop5PriorityPlan = benchmarkTop5PriorityPlanPath !== undefined
    ? await readJsonObjectIfExists(benchmarkTop5PriorityPlanPath)
    : undefined;
  const benchmarkTop5PriorityRunNextReceipt = benchmarkTop5PriorityRunNextReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkTop5PriorityRunNextReceiptPath)
    : undefined;
  const benchmarkScoreLoopRunNextReceipt = benchmarkScoreLoopRunNextReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopRunNextReceiptPath)
    : undefined;
  const benchmarkScoreLadderRunChainReceipt = benchmarkScoreLadderRunChainReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLadderRunChainReceiptPath)
    : undefined;
  const benchmarkScoreLadderCycleRunReceipt = benchmarkScoreLadderCycleRunReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLadderCycleRunReceiptPath)
    : undefined;
  const benchmarkScoreLoopRunChainReceipt = benchmarkScoreLoopRunChainReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopRunChainReceiptPath)
    : undefined;
  const benchmarkScoreLoopRepairChainReceipt = benchmarkScoreLoopRepairChainReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopRepairChainReceiptPath)
    : undefined;
  const benchmarkScoreLoopRepairCycleRunReceipt = benchmarkScoreLoopRepairCycleRunReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopRepairCycleRunReceiptPath)
    : undefined;
  const benchmarkScoreLoopRepairCycleCompareReceipt = benchmarkScoreLoopRepairCycleCompareReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopRepairCycleCompareReceiptPath)
    : undefined;
  const benchmarkScoreLoopCycleRunReceipt = benchmarkScoreLoopCycleRunReceiptPath !== undefined
    ? await readJsonObjectIfExists(benchmarkScoreLoopCycleRunReceiptPath)
    : undefined;
  const serveSpeechProviderConfig = requireRealtimeSpeech || codeWorkerProofSpeechProviderConfigRequested(args)
    ? await codeWorkerProofServeSpeechProviderConfig(args, io)
    : undefined;
  const speechProviderConformance = speechProviderConformancePath !== undefined
    ? await readJsonObjectIfExists(speechProviderConformancePath)
    : undefined;
  const agentOrchestrationReceipt = agentOrchestrationReceiptPath !== undefined
    ? await readJsonObjectIfExists(agentOrchestrationReceiptPath)
    : undefined;
  const dispatchRunEval = dispatchRunEvalPath !== undefined
    ? await readJsonObjectIfExists(dispatchRunEvalPath)
    : undefined;
  const workerSupervisorPoolEval = workerSupervisorPoolEvalPath !== undefined
    ? await readJsonObjectIfExists(workerSupervisorPoolEvalPath)
    : undefined;
  const workerRecoveryExecution = workerRecoveryExecutionPath !== undefined
    ? await readJsonObjectIfExists(workerRecoveryExecutionPath)
    : undefined;
  const latestReplSessionRecord = (await codeWorkerReadModelRecordsForSession({
    storePath,
    serverUrl,
    auth: serverAuth,
    sessionId,
    kind: "code_worker_repl_session"
  }))[0];
  const proofRecordId = valueAfter(args, "--proof-record-id");
  const proofArtifactPacket = createCodeWorkerProofArtifactPacket({
    generatedAt,
    baseDir,
    storePath,
    mailboxStorePath,
    sessionId,
    serverUrl,
    latestRecord: latest,
    latestSession,
    latestEvalRecord: latestEval,
    latestEval: latestEvalArtifact,
    latestReplSessionRecord,
    mailbox,
    patchIntegration,
    requirements: proofInput.requirements,
    proofOut: out,
    proofReleaseEvidenceOut,
    next: codeWorkerBriefNextCommands({ baseDir, storePath, mailboxStorePath, sessionId, providerArgs: codeWorkerProviderCommandArgs(args), serverUrl, serverApiKeyEnv, latestSession, mailbox }),
  });
  const { proof, proofJson, readinessStatus, proofStatus, blockers, evidenceRefs } = proofArtifactPacket;

  if (out !== undefined) {
    await writeJsonFile(out, proofJson);
  }
  const shouldSaveProofRecord = hasFlag(args, "--save-proof-record")
    || proofRecordId !== undefined
    || proofReleaseEvidenceOut !== undefined
    || prototypeReadinessOut !== undefined;
  const proofRequirements = {
    requireNoUiPrototypeReady,
    requireReplSession,
    requirePatchIntegration,
    requireBenchmarkReady,
    requireBenchmarkLeaderboardReady,
    requireRealtimeSpeech,
    requireSpeechProviderConformanceReady,
    requireAgentOrchestrationReady,
    requireDispatchRunEvalReady,
    requireWorkerSupervisorPoolEvalReady,
    requireWorkerRecoveryExecutionReady
  };
  const proofPersistencePacket = await saveCodeWorkerProofPersistencePacket({
    saveProofRecord: shouldSaveProofRecord,
    saveRecord: (recordInput) => serverUrl !== undefined && serverAuth !== undefined
      ? saveRemoteDelegatedWorkArtifactRecord(serverUrl, serverAuth, recordInput)
      : withDelegatedWorkArtifactStore(storePath, (store) => store.save(recordInput)),
    writeJsonFile,
    proof,
    proofRecordId,
    proofSource: valueAfter(args, "--proof-source"),
    proofTags: valuesAfter(args, "--proof-tag"),
    sessionId,
    transport: serverUrl !== undefined ? "server" : "file",
    serverUrl,
    requirements: proofRequirements,
    storePath,
    proofReleaseEvidenceOut,
    releaseEvidencePathForGate: requestedProofReleaseEvidenceOut !== undefined ? proofReleaseEvidenceOut : undefined,
    releaseServerUrl,
    releaseServerApiKeyEnv
  });
  const {
    proofRecord,
    proofReleaseEvidence,
    proofReleaseEvidencePacket,
    proofReleaseGate
  } = proofPersistencePacket;
  const proofTailPacket = await codeWorkerProofTailPacket({
    args,
    writeJsonFile,
    generatedAt,
    baseDir,
    sessionId,
    transport: serverUrl !== undefined ? "server" : "file",
    proofJson,
    proofStatus,
    readinessStatus,
    proofReleaseEvidencePacket,
    benchmarkDashboard,
    benchmarkTop5PriorityPlan,
    benchmarkTop5PriorityRunNextReceipt,
    benchmarkScoreLadderRunChainReceipt,
    benchmarkScoreLadderCycleRunReceipt,
    benchmarkScoreLoopRunNextReceipt,
    benchmarkScoreLoopRunChainReceipt,
    benchmarkScoreLoopRepairChainReceipt,
    benchmarkScoreLoopRepairCycleRunReceipt,
    benchmarkScoreLoopRepairCycleCompareReceipt,
    benchmarkScoreLoopCycleRunReceipt,
    serveSpeechProvider: serveSpeechProviderConfig,
    speechProviderConformance,
    agentOrchestrationReceipt,
    dispatchRunEval,
    workerSupervisorPoolEval,
    workerRecoveryExecution,
    codeWorkerProofPath: out,
    proofReleaseEvidencePath: proofReleaseEvidenceOut,
    prototypeReadinessPath: prototypeReadinessOut,
    benchmarkDashboardPath,
    benchmarkEnvFilePath,
    benchmarkOmegaCliPath,
    benchmarkTop5PriorityPlanPath,
    benchmarkTop5PriorityRunNextReceiptPath,
    benchmarkScoreLadderRunChainReceiptPath,
    benchmarkScoreLadderCycleRunReceiptPath,
    benchmarkScoreLoopRunNextReceiptPath,
    benchmarkScoreLoopRunChainReceiptPath,
    benchmarkScoreLoopRepairChainReceiptPath,
    benchmarkScoreLoopRepairCycleRunReceiptPath,
    benchmarkScoreLoopRepairCycleCompareReceiptPath,
    benchmarkScoreLoopCycleRunReceiptPath,
    speechProviderConformancePath,
    agentOrchestrationReceiptPath,
    dispatchRunEvalPath,
    workerSupervisorPoolEvalPath,
    workerRecoveryExecutionPath,
    storePath,
    mailboxStorePath,
    proofServerUrl: serverUrl,
    proofServerApiKeyEnv: serverUrl !== undefined ? serverApiKeyEnv : undefined,
    proofRecordId: proofRecord?.id,
    patchIntegration,
    requirements: {
      ...proofRequirements,
      requirePatchLifecycle
    },
    releaseServerUrl,
    releaseServerApiKeyEnv,
    blockers,
    evidenceRefs
  });
  const {
    prototypeReadiness,
    prototypeReadinessJson,
    prototypeReadinessSummary,
    prototypeReleaseGate,
    learningFeedback
  } = proofTailPacket;

  const proofResponse = {
    proofStatus,
    readinessStatus,
    baseDir,
    sessionId,
    proofOut: out,
    proofReleaseEvidenceOut,
    prototypeReadinessOut,
    proofJson,
    proofRecord,
    proofReleaseEvidence,
    proofReleaseGate,
    prototypeReadiness,
    prototypeReadinessJson,
    prototypeReadinessSummary,
    prototypeReleaseGate,
    learningFeedback,
    latestRecord: latest,
    latestSession,
    latestEvalRecord: latestEval,
    latestEval: latestEvalArtifact,
    mailbox,
    blockers,
    check: hasFlag(args, "--check")
  };
  if (hasFlag(args, "--json")) {
    writeJson(io, codeWorkerProofJsonResponse(proofResponse));
  } else {
    io.stdout?.write(codeWorkerProofTextResponse(proofResponse));
  }

  return codeWorkerProofExitCode(proofResponse);
}

async function codeWorkerEval(args: readonly string[], io: CodeWorkerCommandIo): Promise<number> {
  const baseDir = codeWorkerContinuityBaseDir(args, io.cwd ?? process.cwd());
  const serverUrl = codeWorkerServerUrlFromArgs(args);
  const serverAuth = serverUrl !== undefined ? codeWorkerServerAuthFromArgs(args, io) : undefined;
  const storePath = codeWorkerContinuityStorePath(args, baseDir);
  const mailboxStorePath = codeWorkerContinuityMailboxStorePath(args, baseDir);
  const sessionId = valueAfter(args, "--mailbox-session-id") ?? valueAfter(args, "--mailbox-id") ?? codeWorkerContinuitySessionId(args);
  const readSource: CodeWorkerContinuityReadModelSource = { storePath, mailboxStorePath, serverUrl, auth: serverAuth };
  const evalStorePath = codeWorkerReadModelArtifactStorePath(readSource);
  const recordId = valueAfter(args, "--interactive-session-record-id")
    ?? valueAfter(args, "--session-record-id")
    ?? valueAfter(args, "--record-id")
    ?? valueAfter(args, "--id")
    ?? firstPositional(args, CODE_WORKER_EVAL_VALUE_FLAGS);
  const record = recordId !== undefined && recordId !== "latest"
    ? await codeWorkerReadModelRecordById({ storePath, serverUrl, auth: serverAuth }, recordId)
    : await latestCodeWorkerReadModelInteractiveSessionRecord(readSource, sessionId);
  if (record === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson(io, {
        protocol: "omega-code-worker-continuity-eval/v0",
        action: "code-worker.eval",
        found: false,
        transport: serverUrl !== undefined ? "server" : "file",
        storePath: maskEchoedField(evalStorePath),
        ...(serverUrl !== undefined ? { serverUrl: maskEchoedField(serverUrl) } : {}),
        sessionId: maskEchoedField(sessionId),
        recordId: maskEchoedField(recordId ?? "latest")
      });
    } else {
      io.stdout?.write(`No code-worker interactive session found in ${maskEchoedValue(evalStorePath)}.\n`);
    }
    return 1;
  }
  if (!isOmegaInteractiveWorkerSession(record.artifact)) {
    throw new Error(`Delegated-work record is ${record.kind}, expected interactive_worker_session: ${record.id}`);
  }
  const session = record.artifact;
  const minimumScore = numberArg(args, "--minimum-score") ?? numberArg(args, "--min-score");
  const recordRef = `omega://delegated-work-artifact-records/${record.id}`;
  const evaluation = evaluateOmegaInteractiveWorkerSession(session, cleanJsonObject({
    ...(valueAfter(args, "--eval-id") !== undefined ? { evalId: valueAfter(args, "--eval-id")! } : {}),
    ...(valueAfter(args, "--evaluated-at") !== undefined ? { evaluatedAt: valueAfter(args, "--evaluated-at")! } : {}),
    interactiveSessionRecordId: record.id,
    interactiveSessionRecordRef: recordRef,
    ...(minimumScore !== undefined ? { minimumScore } : {}),
    evidenceRefs: valuesAfter(args, "--evidence-ref"),
    metadata: {
      source: "omega-cli",
      surface: "code-worker-eval",
      interactiveSessionRecordId: record.id,
      noUiPrototype: true
    }
  }) as Parameters<typeof evaluateOmegaInteractiveWorkerSession>[1]);
  const evalRecord = await maybeSaveCodeWorkerEvalRecord({
    saveEvalRecord: !hasFlag(args, "--no-save") && !hasFlag(args, "--dry-run"),
    saveRecord: (recordInput) => serverUrl !== undefined && serverAuth !== undefined
      ? saveRemoteDelegatedWorkArtifactRecord(serverUrl, serverAuth, recordInput)
      : withDelegatedWorkArtifactStore(storePath, (store) => store.save(recordInput)),
    args,
    record,
    session,
    evaluation
  });

  if (hasFlag(args, "--json")) {
    writeJson(io, cleanJsonObject({
      protocol: "omega-code-worker-continuity-eval/v0",
      action: "code-worker.eval",
      found: true,
      transport: serverUrl !== undefined ? "server" : "file",
      storePath: evalStorePath,
      ...(serverUrl !== undefined ? { serverUrl } : {}),
      sessionId,
      sessionRecord: omegaDelegatedWorkArtifactRecordToJson(record),
      evaluation: omegaInteractiveWorkerSessionEvalToJson(evaluation),
      summary: summarizeOmegaInteractiveWorkerSessionEval(evaluation),
      ...(evalRecord !== undefined ? { evalRecord: omegaDelegatedWorkArtifactRecordToJson(evalRecord) } : {})
    }));
  } else {
    io.stdout?.write([
      `Code-worker eval: ${evaluation.status}`,
      `Score: ${evaluation.score.toFixed(3)}`,
      `Session: ${evaluation.sessionId}`,
      serverUrl !== undefined ? `Server: ${serverUrl}` : `Store: ${storePath}`,
      `Interactive session record: ${record.id}`,
      evalRecord !== undefined ? `Eval record: ${evalRecord.id}` : "Eval record: not saved",
      `Summary: ${evaluation.summary}`
    ].join("\n") + "\n");
  }
  return hasFlag(args, "--check") && evaluation.status === "failed" ? 1 : 0;
}

async function codeWorkerDaemon(args: readonly string[], io: CodeWorkerCommandIo): Promise<number> {
  return codeWorkerMailboxRun(codeWorkerDaemonArgs(args), io, {
    action: "code-worker.daemon",
    daemon: true
  });
}

interface CodeWorkerMailboxRunOptions {
  readonly action?: string;
  readonly daemon?: boolean;
}

async function codeWorkerMailboxRun(
  args: readonly string[],
  io: CodeWorkerCommandIo,
  options: CodeWorkerMailboxRunOptions = {}
): Promise<number> {
  const transport = codeWorkerMailboxTransportFromArgs(args, io);
  if (transport === undefined) {
    throw new Error(`Usage: omega code-worker ${options.daemon === true ? "daemon" : "mailbox-run"} <mailboxSessionId> (--mailbox-store .omega/agent-mailboxes.json | --server http://127.0.0.1:8787) [--to omega-code-worker] [--json]`);
  }
  const action = options.action ?? "code-worker.mailbox-run";
  const sessionId = codeWorkerMailboxSessionIdFromArgs(args);
  const toId = valueAfter(args, "--to") ?? valueAfter(args, "--to-id") ?? valueAfter(args, "--worker") ?? valueAfter(args, "--worker-id") ?? valueAfter(args, "--agent-id") ?? "omega-code-worker";
  const watch = hasFlag(args, "--watch") || hasFlag(args, "--daemon") || hasFlag(args, "--loop") || hasFlag(args, "--forever");
  const explicitMaxDeliveries = numberArg(args, "--max-deliveries");
  const maxDeliveries = hasFlag(args, "--forever") && explicitMaxDeliveries === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(1, Math.floor(explicitMaxDeliveries ?? (watch ? 100 : 1)));
  assertCodeWorkerMailboxRunBatchSafeArgs(args, { maxDeliveries, watch });
  const pollMs = Math.max(0, Math.floor(numberArg(args, "--poll-ms") ?? 1000));
  const unboundedIdle = hasFlag(args, "--forever") || hasFlag(args, "--no-idle-limit");
  const maxIdlePolls = unboundedIdle
    ? Number.POSITIVE_INFINITY
    : Math.max(1, Math.floor(numberArg(args, "--max-idle-polls") ?? (watch ? 3 : 1)));
  const idleTimeoutMs = numberArg(args, "--idle-timeout-ms");
  const recoveryPreflight = await codeWorkerHostedRecoveryPreflight(args, {
    transport,
    sessionId
  });
  const startedAtMs = Date.now();
  const runs: CodeWorkerMailboxRunIterationResult[] = [];
  let idlePolls = 0;
  let stoppedReason = "max_deliveries";

  while (runs.length < maxDeliveries) {
    const run = await codeWorkerMailboxRunOnce(args, io, { transport, sessionId, toId });
    if (run === undefined) {
      idlePolls += 1;
      if (!watch) {
        stoppedReason = "no_delivery";
        break;
      }
      if (idleTimeoutMs !== undefined && Date.now() - startedAtMs >= idleTimeoutMs) {
        stoppedReason = "idle_timeout";
        break;
      }
      if (idlePolls >= maxIdlePolls) {
        stoppedReason = "max_idle_polls";
        break;
      }
      await sleep(pollMs);
      continue;
    }
    runs.push(run);
    idlePolls = 0;
  }

  if (runs.length >= maxDeliveries) {
    stoppedReason = "max_deliveries";
  }

  if (runs.length === 0) {
    if (hasFlag(args, "--json")) {
      writeJson(io, cleanJsonObject({
        protocol: "omega-code-worker-mailbox-run/v0",
        action,
        daemon: options.daemon === true ? true : undefined,
        claimed: false,
        processed: 0,
        stoppedReason,
        ...codeWorkerMailboxTransportToJson(transport),
        sessionId,
        toId,
        ...(recoveryPreflight !== undefined ? { recoveryPreflight } : {}),
        runs: []
      }));
    } else {
      io.stdout?.write(`No claimable code-worker mailbox delivery for ${toId} in ${sessionId}.\n`);
    }
    return hasFlag(args, "--check") ? 1 : 0;
  }

  const result = cleanJsonObject({
    protocol: "omega-code-worker-mailbox-run/v0",
    action,
    daemon: options.daemon === true ? true : undefined,
    claimed: true,
    processed: runs.length,
    stoppedReason,
    ...codeWorkerMailboxTransportToJson(transport),
    sessionId,
    toId,
    ...(recoveryPreflight !== undefined ? { recoveryPreflight } : {}),
    runs: runs.map(codeWorkerMailboxRunIterationToJson),
    ...(runs.length === 1
      ? {
          claimedDelivery: agentMailboxDeliveryToJson(runs[0]!.claimedDelivery),
          acknowledgedDelivery: agentMailboxDeliveryToJson(runs[0]!.acknowledgedDelivery),
          run: runs[0]!.run
        }
      : {})
  });
  if (hasFlag(args, "--json")) {
    writeJson(io, result);
  } else {
    io.stdout?.write([
      `Code-worker mailbox run: ${runs.length} deliver${runs.length === 1 ? "y" : "ies"}`,
      `Session: ${sessionId}`,
      `Stopped: ${stoppedReason}`,
      ...runs.map((run) => `- ${run.claimedDelivery.id} -> ${run.acknowledgedDelivery.status} (${stringFieldFromJson(run.run, "runId") ?? "unknown"})`)
    ].join("\n") + "\n");
  }
  return runs.some((run) => run.exitCode !== 0) ? 1 : 0;
}

function codeWorkerDaemonArgs(args: readonly string[]): string[] {
  const output = [...args];
  if (!hasFlag(args, "--watch")) {
    output.push("--watch");
  }
  if (valueAfter(args, "--max-idle-polls") === undefined && valueAfter(args, "--idle-timeout-ms") === undefined && !hasFlag(args, "--forever") && !hasFlag(args, "--no-idle-limit")) {
    output.push("--max-idle-polls", "60");
  }
  return output;
}

interface CodeWorkerHostedRecoveryPreflightInput {
  readonly transport: CodeWorkerMailboxTransport;
  readonly sessionId: string;
}

async function codeWorkerHostedRecoveryPreflight(
  args: readonly string[],
  input: CodeWorkerHostedRecoveryPreflightInput
): Promise<JsonObject | undefined> {
  if (!codeWorkerMailboxRunRecoveryPreflightRequested(args)) {
    return undefined;
  }
  if (input.transport.kind !== "server") {
    throw new Error("code-worker recovery preflight currently requires --server so the plan and apply routes share hosted mailbox state.");
  }

  const records = await listRemoteDelegatedWorkArtifactRecords(input.transport.serverUrl, input.transport.auth, {
    kind: "interactive_worker_session",
    sessionId: input.sessionId,
    limit: codeWorkerMailboxRunRecoverySessionLimit(args)
  });
  const sessionRecords = records.filter((record) => isOmegaInteractiveWorkerSession(record.artifact));
  if (sessionRecords.length === 0) {
    return codeWorkerMailboxRunRecoverySkippedPacket({
      serverUrl: input.transport.serverUrl,
      sessionId: input.sessionId
    });
  }

  const planResponse = await planRemoteWorkerRecovery(input.transport.serverUrl, input.transport.auth, codeWorkerMailboxRunRecoveryPlanRequest({
    args,
    sessionId: input.sessionId,
    sessionRecords
  }));
  const recoveryPlan = codeWorkerMailboxRunRecoveryPlanFromResponse(planResponse);
  if (!codeWorkerMailboxRunRecoveryShouldApply(args)) {
    return codeWorkerMailboxRunRecoveryPlannedPacket({
      serverUrl: input.transport.serverUrl,
      sessionId: input.sessionId,
      planResponse,
      sessionRecords,
      recoveryPlan
    });
  }

  const applyResponse = await applyRemoteWorkerRecovery(input.transport.serverUrl, input.transport.auth, codeWorkerMailboxRunRecoveryApplyRequest({
    args,
    sessionId: input.sessionId,
    recoveryPlan
  }));
  return codeWorkerMailboxRunRecoveryAppliedPacket({
    serverUrl: input.transport.serverUrl,
    sessionId: input.sessionId,
    planResponse,
    sessionRecords,
    recoveryPlan,
    applyResponse
  });
}

interface CodeWorkerMailboxRunInput {
  readonly transport: CodeWorkerMailboxTransport;
  readonly sessionId: string;
  readonly toId: string;
}

interface CodeWorkerMailboxRunIterationResult {
  readonly claimedDelivery: AgentMailboxDelivery;
  readonly acknowledgedDelivery: AgentMailboxDelivery;
  readonly run: JsonObject;
  readonly exitCode: number;
}

async function codeWorkerMailboxRunOnce(
  args: readonly string[],
  io: CodeWorkerCommandIo,
  input: CodeWorkerMailboxRunInput
): Promise<CodeWorkerMailboxRunIterationResult | undefined> {
  const claimerId = valueAfter(args, "--claimer") ?? valueAfter(args, "--claimer-id") ?? input.toId;
  const now = valueAfter(args, "--now") ?? valueAfter(args, "--created-at") ?? new Date().toISOString();
  const claimFilter = cleanJsonObject({
    sessionId: input.sessionId,
    toId: input.toId,
    ...(valueAfter(args, "--thread-id") !== undefined ? { threadId: valueAfter(args, "--thread-id")! } : {}),
    now
  }) as unknown as Parameters<FileAgentMailboxStore["claimNextDelivery"]>[0];
  const claimer = agentRefFromId(claimerId, valueAfter(args, "--claimer-kind") ?? valueAfter(args, "--to-kind") ?? "agent");
  const callerId = valueAfter(args, "--caller");
  const caller = callerId !== undefined
    ? agentRefFromId(callerId, valueAfter(args, "--caller-kind") ?? "agent")
    : undefined;
  const callerOptions = caller !== undefined ? { caller } : {};
  const claimOptions = cleanJsonObject({
    ...(numberArg(args, "--lease-ms") !== undefined ? { leaseMs: numberArg(args, "--lease-ms")! } : {}),
    ...(caller !== undefined ? { caller } : {}),
    now,
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-mailbox-run",
      claimerId
    })
  }) as unknown as AgentMailboxClaimOptions;
  const claimed = await claimCodeWorkerMailboxDelivery(input.transport, input.sessionId, claimFilter, claimer, claimOptions);

  if (claimed === undefined) {
    return undefined;
  }

  const workerRef = agentRefFromId(input.toId, valueAfter(args, "--to-kind") ?? "agent");
  try {
    const task = mailboxDeliveryContentToTask(
      claimed,
      hasFlag(args, "--include-mailbox-context") || hasFlag(args, "--with-mailbox-context")
        ? {
            deliveries: (await codeWorkerMailboxSnapshot(input.transport, input.sessionId, callerOptions)).deliveries,
            maxDeliveries: Math.max(0, Math.floor(numberArg(args, "--context-deliveries") ?? 8)),
            maxChars: Math.max(500, Math.floor(numberArg(args, "--context-max-chars") ?? 6000))
          }
        : undefined
    );
    const chatArgs = codeWorkerMailboxRunChatArgs(args, {
      task,
      transport: input.transport,
      sessionId: input.sessionId,
      sourceDeliveryId: claimed.id,
      now,
      workerId: input.toId,
      ...(claimed.message.taskId !== undefined ? { workItemId: claimed.message.taskId } : {}),
      evidenceRefs: claimed.evidenceRefs
    });
    const chatStdout: string[] = [];
    const chatExitCode = await codeWorkerChat(chatArgs, {
      ...io,
      stdout: { write: (chunk: string) => { chatStdout.push(chunk); return true; } }
    });
    const run = JSON.parse(chatStdout.join("")) as JsonObject;
    const acknowledgement = codeWorkerMailboxRunHandledAcknowledgementInput({
      args,
      worker: workerRef,
      run,
      exitCode: chatExitCode,
      now
    });
    const acknowledged = await acknowledgeCodeWorkerMailboxDelivery(input.transport, claimed.id, acknowledgement, callerOptions);
    return { claimedDelivery: claimed, acknowledgedDelivery: acknowledged, run, exitCode: chatExitCode };
  } catch (error) {
    const run = codeWorkerMailboxRunChildFailurePacket({
      claimedDeliveryId: claimed.id,
      error
    });
    const acknowledgement = codeWorkerMailboxRunFailureAcknowledgementInput({
      args,
      worker: workerRef,
      claimedDeliveryId: claimed.id,
      now,
      error
    });
    const acknowledged = await acknowledgeCodeWorkerMailboxDelivery(input.transport, claimed.id, acknowledgement, callerOptions);
    return { claimedDelivery: claimed, acknowledgedDelivery: acknowledged, run, exitCode: 1 };
  }
}

function codeWorkerMailboxTransportFromArgs(args: readonly string[], io: CodeWorkerCommandIo): CodeWorkerMailboxTransport | undefined {
  const serverUrl = codeWorkerServerUrlFromArgs(args);
  const mailboxStorePath = valueAfter(args, "--mailbox-store") ?? valueAfter(args, "--agent-mailbox-store");
  if (serverUrl !== undefined && mailboxStorePath !== undefined) {
    throw new Error("Use either --server/--server-url or --mailbox-store for code-worker mailbox-run, not both.");
  }
  if (serverUrl !== undefined) {
    return {
      kind: "server",
      serverUrl,
      auth: codeWorkerServerAuthFromArgs(args, io)
    };
  }
  if (mailboxStorePath !== undefined) {
    return { kind: "file", mailboxStorePath };
  }
  return undefined;
}

async function codeWorkerChat(
  args: readonly string[],
  io: CodeWorkerCommandIo,
  options: { readonly usageCommand?: "chat" | "continue" } = {}
): Promise<number> {
  if (resolveTerminalBenchReleasePolicy(process.env).releaseGate) {
    if (
      io.provider !== undefined ||
      io.fetch !== undefined ||
      io.sandboxFactory !== undefined ||
      io.sandboxKind !== undefined ||
      (io.env !== undefined && !sameCodeWorkerProcessEnvironment(io.env, process.env))
    ) {
      throw new Error(
        "Terminal-Bench release code-worker rejects caller-injected environment, provider, transport, or sandbox authority."
      );
    }
  }
  const baseTask = await codeWorkerTaskFromArgs(args, io);
  if (baseTask === undefined || baseTask.trim() === "") {
    // Name the subcommand the user typed: `continue` reaches this through codeWorkerContinue.
    throw new Error(`Usage: omega code-worker ${options.usageCommand ?? "chat"} --task "..." [--sandbox-root .] [--json]`);
  }
  if (valueAfter(args, "--provider") === CLAUDE_CODE_PROVIDER) {
    // The Claude subscription route: the user's own Claude Code runs the task.
    if (resolveTerminalBenchReleasePolicy(process.env).releaseGate) {
      throw new Error("Terminal-Bench release mode requires the OpenAI provider; the Claude Code route is prohibited.");
    }
    return runClaudeCodeCodeWorker(args, baseTask, io);
  }
  const interactiveResume = await codeWorkerInteractiveSessionResumeContextFromArgs(args, baseTask, io);
  const task = interactiveResume?.contextPrompt ?? baseTask;
  if (valueAfter(args, "--patch-out") !== undefined && !hasFlag(args, "--capture-patch")) {
    throw new Error("--patch-out requires --capture-patch.");
  }

  const now = valueAfter(args, "--created-at") ?? new Date().toISOString();
  const sandboxRoot = path.resolve(valueAfter(args, "--sandbox-root") ?? valueAfter(args, "--cwd") ?? io.cwd ?? process.cwd());
  await mkdir(sandboxRoot, { recursive: true });
  const capturePatch = hasFlag(args, "--capture-patch");
  let capturePatchBase = valueAfter(args, "--patch-base") ?? valueAfter(args, "--base-ref");
  if (capturePatch) {
    capturePatchBase = await resolveCodeWorkerPatchCaptureBase(sandboxRoot, capturePatchBase);
  }
  const outPath = valueAfter(args, "--out");
  const traceOut = valueAfter(args, "--trace-out");
  // Embodiment persistence is owned by runCodeWorkerChatRuntime's finally block
  // (it persists the IN-RUN accumulated state). No command-level instance here —
  // a second instance would clobber the runtime's state with stale pre-run data.
  const profile = await terminalWorkerProfileFromArgs(args);
  const provider = io.provider ?? await codeWorkerProviderFromArgs(args, io);
  const agent = codeWorkerAgentFromArgs(args, provider.id, profile);
  const mailboxBridgeRunSessionId = codeWorkerMailboxRuntimeSessionIdFromArgs(args);
  const preparedMailboxBridge = await prepareCodeWorkerMailboxBridge(args, {
    now,
    task,
    agentId: agent.id,
    providerId: provider.id,
    sandboxRoot,
    ...(mailboxBridgeRunSessionId !== undefined ? { runtimeSessionId: mailboxBridgeRunSessionId } : {}),
    ...(profile !== undefined ? { profile } : {})
  }, io);
  const workerControlResponder = preparedMailboxBridge !== undefined
    ? await codeWorkerMailboxBridgeResponderProfileFromArgs(args, sandboxRoot)
    : undefined;
  let output: RunOutput;
  let traceEvents: readonly TraceEvent[];
  let agentTaskResult: Pick<
    AgentTaskResult,
    | "status"
    | "alphaParityReceipt"
    | "alphaParityExecutionAttestation"
    | "alphaParityOfficialGraderHandoff"
  > | undefined;
  let runtimeObservation: RunCodeWorkerChatRuntimeResult["runtimeObservation"];
  let runtimeLimits: CodeWorkerChatRuntimeLimits | undefined;
  try {
    const runtimeResult = await runCodeWorkerChatRuntime({
      args,
      task,
      sandboxRoot,
      provider,
      agent,
      ...(profile !== undefined ? { profile } : {}),
      ...(mailboxBridgeRunSessionId !== undefined ? { mailboxBridgeRunSessionId } : {}),
      ...(preparedMailboxBridge !== undefined ? { preparedMailboxBridge } : {}),
      ...(workerControlResponder !== undefined ? { workerControlResponder } : {}),
      ...(io.signal !== undefined ? { signal: io.signal } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.sandboxFactory !== undefined ? { sandboxFactory: io.sandboxFactory } : {}),
      ...(io.sandboxKind !== undefined ? { sandboxKind: io.sandboxKind } : {}),
      ...(io.officialGraderAuthority !== undefined
        ? { officialGraderAuthority: io.officialGraderAuthority }
        : {}),
      ...(io.officialHarborRuntimeCapability !== undefined
        ? { officialHarborRuntimeCapability: io.officialHarborRuntimeCapability }
        : {})
    });
    output = runtimeResult.output;
    traceEvents = runtimeResult.traceEvents;
    agentTaskResult = runtimeResult.agentTaskResult;
    runtimeObservation = runtimeResult.runtimeObservation;
    runtimeLimits = runtimeResult.runtimeLimits;
  } catch (error) {
    if (!(error instanceof CodeWorkerChatRuntimeError)) {
      throw error;
    }
    traceEvents = error.traceEvents;
    const aborted = io.signal?.aborted === true;
    const failure = codeWorkerFailureDiagnostic(error, traceEvents, aborted);
    output = failedCodeWorkerRunOutput({
      agent,
      traceEvents,
      error,
      aborted
    });
    const artifact = createCodeWorkerChatFailedRunReceipt({
      now,
      baseTask,
      task,
      sandboxRoot,
      providerId: provider.id,
      output,
      traceEvents,
      error: maskCaughtErrorText(error, codeWorkerErrorMessage(error)),
      failure,
      ...(interactiveResume !== undefined ? { interactiveResume } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(error.agentTaskResult !== undefined ? { agentTaskResult: error.agentTaskResult } : {})
    });
    if (outPath !== undefined) {
      await writeJsonFile(outPath, artifact);
    }
    if (traceOut !== undefined) {
      await writeJsonFile(traceOut, traceEvents);
    }
    // Keep the bridge's process-level transient retry contract: non-abort failures still throw after
    // their evidence is durable. Explicit cancellation remains a handled, structured CLI result.
    if (!aborted) {
      throw error;
    }
    const responseInput = {
      artifact,
      output,
      sandboxRoot,
      ...(outPath !== undefined ? { outPath } : {}),
      ...(traceOut !== undefined ? { traceOut } : {})
    };
    if (hasFlag(args, "--json")) {
      writeJson(io, codeWorkerChatJsonResponse(responseInput));
    } else {
      io.stdout?.write(codeWorkerChatTextResponse(responseInput));
    }
    return 1;
  }
  if (hasFlag(args, "--require-final-content") && !runOutputHasFinalContent(output)) {
    const error = "Code-worker finished without final content.";
    const artifact = createCodeWorkerChatFailedRunReceipt({
      now,
      baseTask,
      task,
      sandboxRoot,
      providerId: provider.id,
      output,
      traceEvents,
      error,
      ...(interactiveResume !== undefined ? { interactiveResume } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(runtimeLimits !== undefined ? { runtimeLimits } : {}),
      ...(runtimeObservation !== undefined ? { runtimeObservation } : {}),
      ...(agentTaskResult !== undefined ? { agentTaskResult } : {})
    });
    if (outPath !== undefined) {
      await writeJsonFile(outPath, artifact);
    }
    if (traceOut !== undefined) {
      await writeJsonFile(traceOut, traceEvents);
    }
    const responseInput = {
      artifact,
      output,
      sandboxRoot,
      ...(outPath !== undefined ? { outPath } : {}),
      ...(traceOut !== undefined ? { traceOut } : {})
    };
    if (hasFlag(args, "--json")) {
      writeJson(io, codeWorkerChatJsonResponse(responseInput));
    } else {
      io.stdout?.write(codeWorkerChatTextResponse(responseInput));
    }
    return 1;
  }
  const patchCapture = await captureCodeWorkerPatchFromRun(args, {
    now,
    task,
    sandboxRoot,
    providerId: provider.id,
    output,
    ...(profile !== undefined ? { profile } : {}),
    ...(outPath !== undefined ? { outPath } : {}),
    ...(traceOut !== undefined ? { traceOut } : {}),
    ...(capturePatchBase !== undefined ? { capturePatchBase } : {})
  }, io);
  const mailboxBridge = await finalizeCodeWorkerMailboxBridge(args, preparedMailboxBridge, {
    now,
    task,
    output,
    providerId: provider.id,
    sandboxRoot,
    ...(profile !== undefined ? { profile } : {}),
    ...(outPath !== undefined ? { outPath } : {}),
    ...(traceOut !== undefined ? { traceOut } : {}),
    ...(patchCapture?.recordRef !== undefined ? { patchRefs: [patchCapture.recordRef] } : {}),
    ...(patchCapture?.patchOut !== undefined ? { patchOut: patchCapture.patchOut } : {})
  });

  const artifact = createCodeWorkerChatRunReceipt({
    now,
    baseTask,
    task,
    sandboxRoot,
    providerId: provider.id,
    output,
    traceEvents,
    ...(patchCapture !== undefined ? { patchCapture } : {}),
    ...(mailboxBridge !== undefined ? { mailboxBridge } : {}),
    ...(interactiveResume !== undefined ? { interactiveResume } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(runtimeLimits !== undefined ? { runtimeLimits } : {}),
    ...(runtimeObservation !== undefined ? { runtimeObservation } : {}),
    ...(agentTaskResult !== undefined ? { agentTaskResult } : {})
  });

  if (outPath !== undefined) {
    await writeJsonFile(outPath, artifact);
  }
  if (traceOut !== undefined) {
    await writeJsonFile(traceOut, traceEvents);
  }
  const delegatedWorkRecord = await saveCodeWorkerDelegatedSessionFromRun(args, {
    now,
    task,
    sandboxRoot,
    providerId: provider.id,
    output,
    ...(profile !== undefined ? { profile } : {}),
    ...(outPath !== undefined ? { outPath } : {}),
    ...(traceOut !== undefined ? { traceOut } : {}),
    ...(patchCapture?.recordRef !== undefined ? { patchRefs: [patchCapture.recordRef] } : {}),
    ...(patchCapture?.patchOut !== undefined ? { patchOut: patchCapture.patchOut } : {}),
    ...(mailboxBridge !== undefined ? { mailboxBridge } : {})
  }, io);
  const interactiveSessionRecord = await saveCodeWorkerInteractiveSessionFromRun(args, {
    now,
    output,
    ...(profile !== undefined ? { profile } : {}),
    ...(mailboxBridge !== undefined ? { mailboxBridge } : {}),
    ...(delegatedWorkRecord !== undefined ? { delegatedWorkRecord } : {})
  }, io);

  const responseInput = {
    artifact,
    output,
    sandboxRoot,
    ...(outPath !== undefined ? { outPath } : {}),
    ...(traceOut !== undefined ? { traceOut } : {}),
    ...(patchCapture !== undefined ? { patchCapture } : {}),
    ...(mailboxBridge !== undefined ? { mailboxBridge } : {}),
    ...(delegatedWorkRecord !== undefined ? { delegatedWorkRecord } : {}),
    ...(interactiveSessionRecord !== undefined ? { interactiveSessionRecord } : {})
  };
  if (hasFlag(args, "--json")) {
    writeJson(io, codeWorkerChatJsonResponse(responseInput));
  } else {
    io.stdout?.write(codeWorkerChatTextResponse(responseInput));
  }
  return 0;
}

function sameCodeWorkerProcessEnvironment(left: NodeJS.ProcessEnv, right: NodeJS.ProcessEnv): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

function failedCodeWorkerRunOutput(input: {
  readonly agent: AgentSpec;
  readonly traceEvents: readonly TraceEvent[];
  readonly error: unknown;
  readonly aborted: boolean;
}): RunOutput {
  const firstEvent = input.traceEvents[0];
  const runStarted = input.traceEvents.find((event) => event.kind === "run.started");
  const runId = firstEvent?.runId ?? createPrefixedIdentifier("run_failed");
  const traceId = firstEvent?.traceId ?? createPrefixedIdentifier("trace_failed");
  const sessionId = typeof runStarted?.data.sessionId === "string"
    ? runStarted.data.sessionId
    : "failed-session";
  return {
    id: runId,
    agentId: input.agent.id,
    sessionId,
    content: "",
    messages: [],
    toolResults: input.error instanceof CodeWorkerChatRuntimeError ? [...input.error.toolResults] : [],
    learningItems: [],
    memoriesWritten: [],
    traceId,
    metadata: {
      aborted: input.aborted,
      failedBeforeCompletion: true,
      error: codeWorkerErrorMessage(input.error),
      traceEventKinds: uniqueStrings(input.traceEvents.map((event) => event.kind)).slice(0, 20)
    }
  };
}

function codeWorkerFailureDiagnostic(
  error: CodeWorkerChatRuntimeError,
  traceEvents: readonly TraceEvent[],
  aborted: boolean
): JsonObject {
  const cause = error.cause;
  const causeRecord = errorRecord(cause);
  const nestedCause = errorRecord(causeRecord?.cause);
  const retryEvents = traceEvents.filter((event) => event.kind === "model.retry");
  const providerBrownoutCode = codeWorkerProviderBrownoutCode(cause);
  return cleanJsonObject({
    protocol: "omega-code-worker-failure/v0",
    aborted,
    errorName: cause instanceof Error ? boundedFailureText(cause.name, 80) : undefined,
    errorCode: errorCode(causeRecord) ?? providerBrownoutCode,
    causeName: typeof nestedCause?.name === "string" ? boundedFailureText(nestedCause.name, 80) : undefined,
    causeCode: errorCode(nestedCause),
    causeMessage: nestedCause?.message !== undefined
      ? boundedFailureText(maskCaughtErrorText(error, String(nestedCause.message)), 240)
      : undefined,
    modelRetryCount: retryEvents.length,
    modelRetries: retryEvents.slice(-8).map((event) => cleanJsonObject({
      attempt: event.data.attempt,
      delayMs: event.data.delayMs,
      reason: event.data.reason,
      errorName: event.data.errorName,
      errorCode: event.data.errorCode,
      causeName: event.data.causeName,
      causeCode: event.data.causeCode
    }))
  });
}

function codeWorkerProviderBrownoutCode(error: unknown): string | undefined {
  if (!isVendorBrownout(error)) return undefined;
  switch (brownoutReason(error)) {
    case "rate limiting us":
      return "OMEGA_PROVIDER_RATE_LIMITED";
    case "overloaded":
      return "OMEGA_PROVIDER_OVERLOADED";
    default:
      return "OMEGA_PROVIDER_UNAVAILABLE";
  }
}

function errorRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function errorCode(record: Record<string, unknown> | undefined): string | undefined {
  const value = record?.code;
  return typeof value === "string" || typeof value === "number"
    ? boundedFailureText(String(value), 120)
    : undefined;
}

function boundedFailureText(value: string, maxChars: number): string {
  const redacted =
    regExpReplace(value, /(authorization|bearer|api[-_ ]?key|access[-_ ]?token)(\s*[:=]\s*)[^\s,;]+/gi, "$1$2[redacted]")
    .trim();
  return redacted.length <= maxChars ? redacted : `${redacted.slice(0, maxChars)}...`;
}

function codeWorkerErrorMessage(error: unknown): string {
  if (error instanceof CodeWorkerChatRuntimeError) {
    return codeWorkerErrorMessage(error.cause);
  }
  return error instanceof Error ? error.message : String(error);
}

function runOutputHasFinalContent(output: RunOutput): boolean {
  const content = output.content;
  if (typeof content === "string") {
    return content.trim().length > 0;
  }
  return content.some((part) => {
    if (part === null || typeof part !== "object") {
      return false;
    }
    const record = part as unknown as Record<string, unknown>;
    for (const key of ["text", "content", "value"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return true;
      }
    }
    return false;
  });
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function codeWorkerAnswerSupervisorAskSessionId(args: readonly string[]): string {
  return valueAfter(args, "--mailbox-session-id")
    ?? valueAfter(args, "--mailbox-id")
    ?? valueAfter(args, "--session-id")
    ?? firstPositional(args, CODE_WORKER_ANSWER_SUPERVISOR_ASK_VALUE_FLAGS)
    ?? codeWorkerContinuitySessionId(args);
}

async function codeWorkerSupervisorAnswerContentFromArgs(
  args: readonly string[],
  io: CodeWorkerCommandIo
): Promise<string | JsonValue> {
  if (hasFlag(args, "--stdin")) {
    return readStdin(io.stdin);
  }
  const answerJson = valueAfter(args, "--answer-json") ?? valueAfter(args, "--content-json");
  if (answerJson !== undefined) {
    return JSON.parse(answerJson) as JsonValue;
  }
  const answerFile = valueAfter(args, "--answer-file") ?? valueAfter(args, "--content-file");
  if (answerFile !== undefined) {
    return readFile(answerFile, "utf8");
  }
  const answer = valueAfter(args, "--answer") ?? valueAfter(args, "--content");
  if (answer !== undefined) {
    return answer;
  }
  throw new Error("omega code-worker answer-supervisor-ask requires --answer, --answer-json, --answer-file, --content, --content-json, --content-file, or --stdin.");
}

function codeWorkerProviderCommandArgs(args: readonly string[]): string {
  const parts: string[] = [];
  if (hasFlag(args, "--echo") && valueAfter(args, "--provider") === undefined) {
    parts.push("--provider echo");
  }
  if (hasFlag(args, "--allow-missing-api-key")) {
    parts.push("--allow-missing-api-key");
  }
  for (const flag of ["--provider", "--provider-id", "--model", "--base-url", "--api-key-env", "--env-file"] as const) {
    const value = valueAfter(args, flag);
    if (value !== undefined) {
      parts.push(`${flag} ${shellQuote(value)}`);
    }
  }
  return parts.join(" ");
}

function prefixedCommandArgs(args: string): string {
  return args.length > 0 ? ` ${args}` : "";
}

async function codeWorkerProofServeSpeechProviderConfig(
  args: readonly string[],
  io: CodeWorkerCommandIo
): Promise<JsonObject | undefined> {
  const env = await loadServeEnvFromArgs(args, io.env);
  const explicitConfig = codeWorkerProofSpeechProviderConfigRequested(args);
  const hasSpeechBaseUrl = valueAfter(args, "--speech-base-url") !== undefined
    || typeof env.OMEGA_SPEECH_BASE_URL === "string" && env.OMEGA_SPEECH_BASE_URL.trim().length > 0;
  if (!explicitConfig && !hasSpeechBaseUrl) {
    return undefined;
  }
  const provider = createServeSpeechProvider(
    args,
    env,
    io.fetch !== undefined ? { fetch: io.fetch } : {}
  );
  return provider !== undefined ? serveSpeechProviderSetupToJson(provider) : undefined;
}

async function codeWorkerHasContinuityResumeSession(input: {
  readonly args: readonly string[];
  readonly io: CodeWorkerCommandIo;
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly serverUrl?: string | undefined;
  readonly sessionId: string;
}): Promise<boolean> {
  if (input.serverUrl !== undefined) {
    const auth = codeWorkerServerAuthFromArgs(input.args, input.io);
    return await latestCodeWorkerReadModelInteractiveSessionRecord({
      storePath: input.storePath,
      mailboxStorePath: input.mailboxStorePath,
      serverUrl: input.serverUrl,
      auth
    }, input.sessionId) !== undefined;
  }
  return codeWorkerHasPriorInteractiveSession(input.storePath);
}

function stringFieldFromJson(value: JsonObject, key: string): string | undefined {
  const raw = value[key];
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

const CODE_WORKER_EVAL_VALUE_FLAGS = [
  "--sandbox-root",
  "--cwd",
  "--store",
  "--delegated-work-store",
  "--interactive-session-store",
  "--worker-session-store",
  "--continuity-store",
  "--interactive-session-record-id",
  "--session-record-id",
  "--record-id",
  "--id",
  "--eval-id",
  "--evaluated-at",
  "--eval-record-id",
  "--evaluation-record-id",
  "--minimum-score",
  "--min-score",
  "--source",
  "--tag",
  "--evidence-ref"
] as const;

const CODE_WORKER_ANSWER_SUPERVISOR_ASK_VALUE_FLAGS = [
  "--answer",
  "--content",
  "--answer-json",
  "--content-json",
  "--answer-file",
  "--content-file",
  "--question-delivery-id",
  "--worker-question-delivery-id",
  "--delivery-id",
  "--answer-delivery-id",
  "--sandbox-root",
  "--cwd",
  "--store",
  "--delegated-work-store",
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--mailbox-store",
  "--agent-mailbox-store",
  "--mailbox-session-id",
  "--mailbox-id",
  "--session-id",
  "--continuity-store",
  "--continuity-mailbox-store",
  "--continuity-session-id",
  "--interactive-session-record-id",
  "--session-record-id",
  "--record-id",
  "--interactive-session-receipt-id",
  "--interactive-session-source",
  "--interactive-session-tag",
  "--eval-id",
  "--evaluated-at",
  "--eval-record-id",
  "--evaluation-record-id",
  "--minimum-score",
  "--answer-source",
  "--message-metadata-json",
  "--metadata-json",
  "--plan-id",
  "--work-item-id",
  "--context-ref",
  "--memory-ref",
  "--artifact-ref",
  "--trace-ref",
  "--evidence-ref",
  "--tag",
  "--now"
] as const;

async function readStdin(stdin: CodeWorkerCommandIo["stdin"]): Promise<string> {
  if (stdin === undefined) {
    return "";
  }
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    stdin.on("data", (chunk) => {
      value += String(chunk);
    });
    stdin.once("end", () => resolve(value));
    stdin.once("error", reject);
  });
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== flag) {
      continue;
    }
    const value = args[index + 1];
    if (value !== undefined && !value.startsWith("--")) {
      values.push(value);
    }
  }
  return values;
}

function firstPositional(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  const skipNext = new Set<number>();
  for (let index = 0; index < args.length; index += 1) {
    if (valueFlags.includes(args[index]!)) {
      skipNext.add(index + 1);
    }
  }
  return args.find((value, index) => !skipNext.has(index) && !value.startsWith("--"));
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function hasAnyValueFlag(args: readonly string[], flags: readonly string[]): boolean {
  return flags.some((flag) => valueAfter(args, flag) !== undefined);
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

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function readJsonObjectIfExists(inputPath: string): Promise<JsonObject | undefined> {
  try {
    const parsed = JSON.parse(await readFile(inputPath, "utf8")) as unknown;
    if (!isJsonObject(parsed)) {
      throw new Error(`${inputPath} must contain a JSON object.`);
    }
    return parsed;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && (error as { readonly code?: unknown }).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function writeJson(io: CodeWorkerCommandIo, value: unknown): void {
  io.stdout?.write(`${JSON.stringify(value, null, 2)}\n`);
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

function shellQuote(value: string): string {
  return value.includes(" ") ? `"${value.replace(/"/g, "\\\"")}"` : value;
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

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function agentRefFromId(id: string, kind: string | undefined): AgentReference {
  const normalizedKind = kind === undefined || kind.trim() === "" ? undefined : kind.trim();
  return cleanJsonObject({
    id,
    kind: normalizedKind,
    agentId: id.includes(":") ? splitLiteral(id, ":").at(-1) ?? id : id
  }) as unknown as AgentReference;
}

function uniqueText(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
}

function printCodeWorkerHelp(io: CodeWorkerCommandIo): void {
  io.stdout?.write(`omega code-worker

Usage:
${renderFamilyHelp(CODE_WORKER_COMMANDS)}

Options:
  --provider echo                         Run a local smoke test without model API calls. The echo
                                          provider holds NO model: it replays the task back and
                                          calls no tools, so the run exercises the CLI, sandbox,
                                          receipt and trace wiring — it does not write code. The run
                                          exits 0 and its receipt records
                                          verification.status="abstained" (nothing was verified).
  --provider claude-code                  Run the task in your own Claude Code (\`claude\` on PATH, or
                                          --claude-bin <path>), signed in with your Claude account: your
                                          Claude subscription, used through Claude Code itself. Omega runs
                                          \`claude -p --output-format json --permission-mode default\`
                                          in the sandbox root with the task on stdin, without
                                          ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN, and prints its result.
                                          A tool call Claude Code refuses exits 1 and names the flags
                                          of a wider mode, if any: --permission-mode acceptEdits needs
                                          --allow-accept-edits, and --permission-mode bypassPermissions
                                          needs --allow-bypass-permissions (plan and dontAsk need none).
                                          Takes the task (--task, --input or --prompt; --task-file,
                                          --input-file or --prompt-file; --stdin; or a positional),
                                          --sandbox-root or --cwd, --model, --max-turns, --permission-mode
                                          and the two opt-ins above, --claude-bin, --json and --out; other
                                          code-worker flags are refused. Omega reads no Claude credential
                                          and never presents itself as Claude Code.
  --model <model> --base-url <url>        Use an OpenAI-compatible chat provider.
  --env-file .env                         Load provider env vars without printing secrets.
  --benchmark-env-file .env               Thread Terminal-Bench runner and repair-worker credentials into generated official-run/score-loop commands using an environment-file reference.
  --benchmark-omega-cli path              Thread a source-checkout Omega CLI into generated benchmark execution commands.
  --api-key-env OPENAI_API_KEY            Read provider credentials from an env var.
  --max-turns ${DEFAULT_CODE_WORKER_MAX_TURNS}                        Bound the model/tool loop.
  --no-forge-tools                        Turn the tool forge off; it is on unless this or --minimal is passed.
  --forge-tools-in-process                Compile plain JavaScript forged tools in this process (code from strings off),
                                          instead of node subprocesses.
  --forged-tool-store forged-tools.json   One versioned forged-tool store every member shares (or OMEGA_FORGED_TOOL_STORE).
  --forge-governed                        Route forged-tool adoption through the promotion kernel (or OMEGA_FORGE_GOVERNED=1).
                                          Needs --forged-tool-store or a mind directory (OMEGA_CODE_WORKER_MIND_DIR); without
                                          one the forge warns and runs ungoverned. Each call of a forged tool or forge_tool
                                          asks at a terminal (its forge offers no improve_tool), where only o or once runs it;
                                          with no terminal it is refused.
  --no-forge-governed                     Keep governed admission off, even when OMEGA_FORGE_GOVERNED is set.
  --confine-shell auto|required|off       chat/repl: OS confinement of shell commands. auto (the default, as in omega chat; the
                                          OMEGA_SHELL_CONFINEMENT value when the flag is absent) keeps their writes in the sandbox
                                          root where the host supports it (macOS seatbelt); required refuses a command where it
                                          does not; off runs commands unconfined. Any other value exits 2.
  --no-adversarial-verify                 chat: disable the model skeptic. --adversarial-verify-retries sets regular repairs (default 2).
                                          0 checks once; a positive budget allows up to 2 extra attempts on refutation before the receipt and caveat.
                                          By default each repl or continue turn is a saved interactive session, which runs no skeptic.
  --store .omega/delegated-work.json      Save an omega-delegated-work-session/v0 wrapper.
  --mailbox-store .omega/agent-mailboxes.json
                                          Record the run as mailbox deliveries and enable code_worker.ask_supervisor.
  --worker-control-answer <text>          Static supervisor answer for code_worker.ask_supervisor.
  --worker-control-answer-json <json>     Structured supervisor answer with content/evidence/artifact refs.
  --worker-control-answer-file <path>     Read the supervisor answer from a local file.
  --worker-control-answer-command <cmd>   Execute a responder command with the worker question JSON on stdin.
  --capture-patch                         Capture a git working-tree patch after the worker run.
  --patch-out patch.json                  Write the omega-worker-patch-capture/v0 artifact.
  --patch-record-id id                    Save the patch as worker_patch_capture in --store.
  --interactive-session-store store.json  Save/resume omega-interactive-worker-session/v0 records.
  --resume-interactive-session latest|id  Prepend a compacted prior interactive session to the task.
  --save-interactive-session              Save the mailbox-backed chat run as an interactive session.
  --fresh                                 For code-worker continue, start a new continuity turn without auto-resume.
  --repl-out session.json                 For code-worker repl, write the final omega-code-worker-repl-session/v0 packet.
  --save-repl-record                      Save the final REPL packet as code_worker_repl_session in the delegated-work store.
  --repl-record-id id                     Stable delegated-work record id for the saved REPL session.
  --jsonl                                 For code-worker repl, stream one JSON object per completed turn.
  REPL slash commands                     /status, /brief, /eval [record], /proof [flags], /fresh <task>, /exit.
  --continuity-session-id id              Default mailbox session id for code-worker continue.
  --recent N                              For code-worker status, include N recent mailbox deliveries.
  --recent-turns N                        For code-worker brief, include N recent interactive-session turns.
  --brief-out brief.json                  Write an omega-code-worker-continuity-brief/v0 handoff packet.
  --answer <text>                         For answer-supervisor-ask, answer the oldest unresolved worker ask and refresh session/eval evidence.
  --question-delivery-id id               Select a specific unresolved worker ask instead of the oldest one.
  --no-save-eval                          Append the manual answer and refreshed session without saving an eval record.
  --proof-out proof.json                  Write an omega-code-worker-prototype-proof/v0 readiness proof.
  --proof-release-evidence-out evidence.json
                                          Write release-importable delegated_work_artifact evidence for the proof and save a proof record.
  --prototype-readiness-out readiness.json
                                          Also write omega-no-ui-prototype-readiness/v0 from the generated proof and release evidence.
  --require-no-ui-prototype-ready         Require the full headless gate set, including benchmark, speech bootstrap/conformance, team eval, and recovery evidence.
  --require-repl-session                  Require saved code_worker_repl_session terminal-cockpit evidence.
  --bench-dashboard dashboard.json         Attach an existing Terminal-Bench dashboard to prototype readiness output.
  --benchmark-top5-priority-plan plan.json  Attach the Terminal-Bench top-5 priority plan for the first no-UI benchmark milestone.
  --benchmark-top5-priority-run-next-receipt receipt.json
                                           Attach the receipt proving the selected top-5 priority command handoff.
  --benchmark-score-loop-run-next-receipt receipt.json
                                          Attach the score-loop controller-selected next-action receipt.
  --benchmark-score-loop-run-chain-receipt receipt.json
                                          Attach the bounded score-loop action-chain receipt.
  --benchmark-score-loop-repair-chain-receipt receipt.json
                                          Attach the repair-worker lane receipt for the selected repair action.
  --benchmark-score-loop-repair-cycle-run-receipt receipt.json
                                          Attach the post-repair official rerun and score-loop re-entry receipt.
  --benchmark-score-loop-repair-cycle-compare-receipt receipt.json
                                          Attach the pre/post repair score-loop comparison receipt.
  --benchmark-score-loop-cycle-run-receipt receipt.json
                                          Attach the restartable score-loop cycle receipt.
  --require-benchmark-ready                Make the attached benchmark dashboard, top-5 priority plan, and controller receipts blocking readiness gates.
  --require-benchmark-leaderboard-ready    Require the dashboard and priority plan to target leaderboard-top5 or leaderboard-strict.
  --agent-orchestration-receipt receipt.json
                                          Attach an omega-agent-orchestration-receipt/v0 team closure artifact.
  --dispatch-run-eval eval.json            Attach an omega-delegated-work-dispatch-run-eval/v0 native team eval.
  --worker-pool-eval eval.json             Attach an omega-delegated-worker-supervisor-pool-eval/v0 pool eval.
  --worker-recovery-execution receipt.json
                                          Attach an omega-worker-recovery-execution/v0 crash-recovery receipt.
  --require-realtime-speech                Require redacted speech bootstrap config in prototype readiness output.
  --require-agent-orchestration-ready      Make the attached orchestration receipt a blocking readiness gate.
  --require-dispatch-run-eval-ready        Make the attached dispatch-run eval a blocking readiness gate.
  --require-worker-pool-eval-ready         Make the attached worker-pool eval a blocking readiness gate.
  --require-worker-recovery-execution-ready
                                          Make the attached recovery execution receipt a blocking readiness gate.
  --require-patch-integration              Make captured patch, policy eval, approved review, and merge receipt a blocking proof gate.
  --require-patch-lifecycle                Also require ready rest-cycle consolidation and consolidated patch-release-gate evidence.
  --learning-out feedback.json             For blocked proof/readiness, write governed learning feedback without promoting memory.
  --learning-artifact-plan-out plan.json   Also write reviewable learning artifact plan drafts.
  --learning-store .omega/learning.json    Store candidate learning items for blocked proof feedback.
  --save-proof-record                     Save the proof as code_worker_prototype_proof in the delegated-work store.
  --proof-record-id id                    Stable delegated-work record id for the saved proof.
  --server http://127.0.0.1:8787          Use hosted mailbox/delegated-work routes for status, brief, eval, proof, and mailbox workers.
  --check                                 For status/brief/proof, fail unless code-worker readiness is ready.
  --minimum-score N --check               For code-worker eval, fail when the session score is below the gate.
  --no-save                               For code-worker eval, score without saving an eval record.
  --max-deliveries N                      Drain up to N pending mailbox deliveries. Default: 1, or 100 with --watch.
  --watch --poll-ms N --max-idle-polls N  Keep a bounded mailbox worker loop online until quiet.
  --forever --no-idle-limit              Keep a daemon attached until max deliveries or process shutdown.
  --include-mailbox-context               Add recent mailbox deliveries to the claimed task prompt.
  --context-deliveries N                  Number of prior deliveries to include. Default: 8.
  --recovery-preflight                    Hosted daemon/mailbox-run: derive a recovery plan from stored interactive-worker sessions before draining.
  --apply-recovery                        Apply that exact hosted recovery plan before draining; otherwise preflight is plan-only.
  --recovery-stale-after-ms N             Staleness threshold for hosted recovery-plan derivation.
  --save-recovery-record                  Save the recovery execution as delegated-work release evidence.

code-worker chat runs a terminal-native OmegaRuntime agent with terminal.exec/read_file/write_file/list_files tools and emits omega-code-worker-chat-run/v0 evidence.
code-worker continue is the operator-friendly continuity path: it defaults mailbox/session stores, saves an interactive worker session, and auto-resumes the latest prior session when present.
code-worker status inspects the current local or hosted continuity session, mailbox, and latest interactive-session record without opening the raw ledgers; under --check it fails unless readiness is ready.
code-worker brief emits a local or hosted handoff-ready continuity packet with latest session, eval, mailbox, evidence refs, recent turns, and next commands; under --check it fails unless readiness is ready.
code-worker answer-supervisor-ask appends an acknowledged manual supervisor answer, refreshes omega-interactive-worker-session/v0 evidence, and saves an eval by default.
code-worker proof emits a release/check-friendly no-UI prototype readiness proof and fails under --check unless the latest session is ready. Add --prototype-readiness-out to write the aggregate no-UI prototype readiness packet in the same command.
code-worker eval scores the latest or named local/hosted interactive worker-session and saves omega-interactive-worker-session-eval/v0 evidence by default. It runs no model, so --provider, in any form, exits 2 and runs nothing.
code-worker mailbox-run claims pending mailbox deliveries, runs the native code-worker on each delivery content, acknowledges the original deliveries, and records run evidence.
code-worker daemon is a first-class bounded watch process for hosted or local native code-worker mailboxes.
`);
}

// `--confine-shell` (audit L05-F18). Imported last (imports are hoisted) so the lines above keep the numbers the docs cite.
import { resolveSurfaceShellConfinement } from "./shell-confinement-flag.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedField, maskEchoedValue } from "./environment-variable-name.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpReplace, splitLiteral } from "./own-fields.js";
