import { createHash } from "node:crypto";
import {
  agentReference,
  createAgentEndpoint,
  createAgentCommitment,
  createAgentInteractionEvent,
  createAgentMessage,
  createAgentTask,
  type AgentCommitment,
  type AgentEndpoint,
  type AgentEndpointKind,
  type AgentInteractionEvent,
  type AgentMessage,
  type AgentMessageIntent,
  type AgentReference,
  type AgentTask,
  type AgentTaskBudget
} from "./agent-communication.js";
import type {
  AgentMailboxAcknowledgementStatus,
  AgentMailboxDelivery,
  AgentMailboxDeliveryStatus,
  AgentMailboxParticipantRole,
  AgentMailboxSession,
  AgentMailboxSessionPolicy,
  AgentMailboxSnapshot,
  CreateAgentMailboxDeliveryInput,
  CreateAgentMailboxSessionInput
} from "./agent-mailbox.js";
import type { AgentOrchestrationPlan, AgentOrchestrationWorkItem } from "./agent-orchestration.js";
import {
  MEMORY_QUARANTINE_METADATA_KEY,
  MEMORY_QUARANTINE_TAG,
  clampQuarantinedImportance,
  isQuarantinedMemoryRecord,
  memoryQuarantineVerdict
} from "@omega/memory/quarantine";
import type { MemoryQuarantineVerdict } from "@omega/memory/quarantine";
import { delegatedWorkEvalContentFingerprint } from "./delegated-work-eval-fingerprint.js";
import { nowIso } from "./id.js";
import type { SubagentSessionRecord, SubagentSessionStatus, SubagentRuntimeKind } from "./subagents.js";
import type { JsonObject, JsonValue, MemoryRecord, MemoryScope, SandboxPolicy, ToolName } from "./types.js";
import type { OmegaCodeWorkerPatchReleaseGate } from "./code-worker-patch-release-gate.js";
import type { OmegaWorkerPatchCapture, OmegaWorkerPatchComparison, OmegaWorkerPatchPolicyEval } from "./worker-patch-capture.js";
import type { OmegaWorkerRecoveryExecution } from "./worker-recovery-execution.js";

export const OMEGA_DELEGATED_WORK_SESSION_PROTOCOL = "omega-delegated-work-session/v0" as const;
export const OMEGA_WORKTREE_LEASE_PROTOCOL = "omega-worktree-lease/v0" as const;
export const OMEGA_WORKTREE_LEASE_CONFLICT_EVAL_PROTOCOL = "omega-worktree-lease-conflict-eval/v0" as const;
export const OMEGA_WORKTREE_SCOPE_HANDOFF_EVAL_PROTOCOL = "omega-worktree-scope-handoff-eval/v0" as const;
export const OMEGA_CODE_REVIEW_RECEIPT_PROTOCOL = "omega-code-review-receipt/v0" as const;
export const OMEGA_MERGE_RECONCILIATION_RECEIPT_PROTOCOL = "omega-merge-reconciliation-receipt/v0" as const;
export const OMEGA_REST_CYCLE_CONSOLIDATION_PROTOCOL = "omega-rest-cycle-consolidation/v0" as const;
export const OMEGA_DELEGATED_WORK_ORDER_PROTOCOL = "omega-delegated-work-order/v0" as const;
export const OMEGA_DELEGATED_WORK_DISPATCH_PLAN_PROTOCOL = "omega-delegated-work-dispatch-plan/v0" as const;
export const OMEGA_DELEGATED_WORK_DISPATCH_RUN_PROTOCOL = "omega-delegated-work-dispatch-run/v0" as const;
export const OMEGA_DELEGATED_WORK_DISPATCH_RUN_EVAL_PROTOCOL = "omega-delegated-work-dispatch-run-eval/v0" as const;
export const OMEGA_DELEGATED_WORK_TEAM_OPTIMIZATION_PROTOCOL = "omega-delegated-work-team-optimization/v0" as const;
export const OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_PROTOCOL = "omega-delegated-worker-supervisor-pool/v0" as const;
export const OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_EVAL_PROTOCOL = "omega-delegated-worker-supervisor-pool-eval/v0" as const;
export const OMEGA_INTERACTIVE_WORKER_SESSION_PROTOCOL = "omega-interactive-worker-session/v0" as const;
export const OMEGA_INTERACTIVE_WORKER_TURN_PROTOCOL = "omega-interactive-worker-turn/v0" as const;
export const OMEGA_INTERACTIVE_WORKER_SESSION_EVAL_PROTOCOL = "omega-interactive-worker-session-eval/v0" as const;
export const OMEGA_INTERACTIVE_WORKER_RESPONDER_POLICY_OPTIMIZATION_PROTOCOL = "omega-interactive-worker-responder-policy-optimization/v0" as const;
export const OMEGA_CAPABILITY_RUNTIME_MESH_PLAN_PROTOCOL = "omega-capability-runtime-mesh-plan/v0" as const;
export const OMEGA_CODE_AGENT_SESSION_PROTOCOL = "omega-code-agent-session/v0" as const;
export const OMEGA_CODE_WORKER_REPL_SESSION_PROTOCOL = "omega-code-worker-repl-session/v0" as const;
export const OMEGA_CODE_WORKER_PROTOTYPE_PROOF_PROTOCOL = "omega-code-worker-prototype-proof/v0" as const;

export type DelegatedWorkSessionStatus =
  | "planned"
  | "running"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "blocked";

export type DelegatedWorkRuntimeKind =
  | "code_worker"
  | "review_worker"
  | "research_worker"
  | "terminal_worker"
  | "runtime_adapter"
  | "subagent"
  | "custom";

export type OmegaWorktreeLeaseStatus = "active" | "released" | "expired" | "conflict";
export type OmegaWorktreeLeaseLifecycleTransitionStatus = Exclude<OmegaWorktreeLeaseStatus, "active">;
export type OmegaWorktreeLeaseConflictPolicy = "block" | "warn" | "allow_with_reconcile";
export type OmegaWorktreeLeaseConflictEvalStatus = "passed" | "warning" | "blocked";
export type OmegaWorktreeLeaseConflictSeverity = "warning" | "blocking";
export type OmegaWorktreeScopeHandoffEvalStatus = "passed" | "blocked";
export type OmegaWorktreeScopeHandoffFindingSeverity = "blocking";
export type OmegaWorktreeScopeHandoffFindingKind =
  | "missing_write_scope"
  | "outside_write_scope"
  | "forbidden_scope";
export type CodeReviewReceiptStatus = "approved" | "changes_requested" | "rejected" | "needs_review";
export type CodeReviewFindingSeverity = "info" | "warning" | "blocking";
export type CodeReviewRisk = "low" | "medium" | "high" | "critical";
export type MergeReconciliationStatus = "merged" | "partially_merged" | "rejected" | "blocked";
export type RestCycleConsolidationStatus = "ready" | "needs_review" | "blocked";
export type OmegaDelegatedWorkOrderStatus = "ready" | "blocked";
export type DelegatedWorkCommandStatus = "passed" | "failed" | "not_run";
export type OmegaDelegatedWorkDispatchPlanStatus = "draft" | "ready" | "dispatched" | "closed" | "blocked";
export type OmegaDelegatedWorkDispatchRunStatus = "succeeded" | "partial" | "failed" | "blocked";
export type OmegaDelegatedWorkDispatchRunEvalStatus = "passed" | "warning" | "failed";
export type OmegaDelegatedWorkDispatchRunEvalFindingSeverity = "info" | "warning" | "blocking";
export type OmegaDelegatedWorkTeamOptimizationStatus = "ready" | "needs_review" | "blocked";
export type OmegaDelegatedWorkTeamOptimizationSourceEvalKind = "dispatch_run_eval" | "worker_supervisor_pool_eval";
export type OmegaDelegatedWorkTeamOptimizationFindingSeverity = "info" | "warning" | "blocking";
export type OmegaDelegatedWorkerSupervisorPoolStatus = "ready" | "degraded" | "blocked";
export type OmegaDelegatedWorkerSupervisorPoolWorkerStatus = "ready" | "idle" | "failed" | "blocked";
export type OmegaDelegatedWorkerSupervisorPoolEvalStatus = "passed" | "warning" | "failed";
export type OmegaDelegatedWorkerSupervisorPoolEvalFindingSeverity = "info" | "warning" | "blocking";
export type OmegaInteractiveWorkerSessionStatus = "active" | "ready" | "blocked" | "failed";
export type OmegaInteractiveWorkerSessionEvalStatus = "passed" | "warning" | "failed";
export type OmegaInteractiveWorkerSessionEvalFindingSeverity = "info" | "warning" | "blocking";
export type OmegaInteractiveWorkerResponderPolicyOptimizationStatus = "ready" | "needs_review" | "blocked";
export type OmegaInteractiveWorkerResponderPolicyOptimizationFocus = "responder_policy" | "coverage" | "evidence" | "routing" | "promotion";
export type OmegaCapabilityRuntimeMeshPlanStatus = "draft" | "ready" | "active" | "blocked" | "closed";
export type OmegaCodeAgentSessionStatus = "not_started" | "active" | "ready" | "needs_eval" | "needs_response" | "needs_attention" | "blocked";
export type OmegaCodeWorkerReplSessionStatus = "succeeded" | "failed";
export type OmegaCodeWorkerPrototypeProofStatus = "passed" | "attention_required" | "blocked";
export type OmegaCapabilityRuntimeMeshLaneStatus = "planned" | "admitted" | "attached" | "blocked" | "closed";
export type OmegaCapabilityRuntimeMeshAdmissionSelection = "auto" | "explicit";
export type OmegaInteractiveWorkerTurnDirection = "supervisor_to_worker" | "worker_to_supervisor" | "worker_to_worker" | "external";
export type OmegaInteractiveWorkerTurnKind =
  | "delegation"
  | "progress"
  | "question"
  | "answer"
  | "result"
  | "review"
  | "control"
  | "event";
export type OmegaDelegatedWorkTeamOptimizationRecommendationFocus =
  | "routing"
  | "decomposition"
  | "acknowledgement"
  | "evidence"
  | "worker_reliability"
  | "promotion";
export type OmegaDelegatedWorkTeamOptimizationRecommendationPriority = "low" | "medium" | "high" | "critical";

export type OmegaDelegatedWorkDispatchReferenceInput = AgentReference | AgentEndpoint | string | JsonObject;

export interface OmegaWorktreeLease {
  readonly protocol: typeof OMEGA_WORKTREE_LEASE_PROTOCOL;
  readonly leaseId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly status: OmegaWorktreeLeaseStatus;
  readonly owner: AgentReference;
  readonly reviewer?: AgentReference;
  readonly mergeOwner?: AgentReference;
  readonly paths: readonly string[];
  readonly branch?: string;
  readonly baseRef?: string;
  readonly generatedArtifactRefs: readonly string[];
  readonly conflictPolicy: OmegaWorktreeLeaseConflictPolicy;
  readonly expiresAt?: string;
  readonly releasedAt?: string;
  readonly rollbackRef?: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaWorktreeLeaseInput {
  readonly leaseId?: string;
  readonly createdAt?: string;
  readonly status?: OmegaWorktreeLeaseStatus;
  readonly owner: AgentReference | AgentEndpoint;
  readonly reviewer?: AgentReference | AgentEndpoint;
  readonly mergeOwner?: AgentReference | AgentEndpoint;
  readonly paths: readonly string[];
  readonly branch?: string;
  readonly baseRef?: string;
  readonly generatedArtifactRefs?: readonly string[];
  readonly conflictPolicy?: OmegaWorktreeLeaseConflictPolicy;
  readonly expiresAt?: string;
  readonly releasedAt?: string;
  readonly rollbackRef?: string;
  readonly metadata?: JsonObject;
}

export interface TransitionOmegaWorktreeLeaseInput {
  readonly lease: OmegaWorktreeLease;
  readonly status: OmegaWorktreeLeaseLifecycleTransitionStatus;
  readonly transitionedAt?: string;
  readonly actorId?: string;
  readonly reason?: string;
  readonly generatedArtifactRefs?: readonly string[];
  readonly rollbackRef?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaWorktreeLeaseConflict {
  readonly id: string;
  readonly severity: OmegaWorktreeLeaseConflictSeverity;
  readonly leftLeaseId: string;
  readonly rightLeaseId: string;
  readonly leftOwnerId: string;
  readonly rightOwnerId: string;
  readonly leftConflictPolicy: OmegaWorktreeLeaseConflictPolicy;
  readonly rightConflictPolicy: OmegaWorktreeLeaseConflictPolicy;
  readonly overlappingPaths: readonly string[];
  readonly summary: string;
}

export interface OmegaWorktreeLeaseConflictEval {
  readonly protocol: typeof OMEGA_WORKTREE_LEASE_CONFLICT_EVAL_PROTOCOL;
  readonly evalId: string;
  readonly fingerprint: string;
  readonly evaluatedAt: string;
  readonly status: OmegaWorktreeLeaseConflictEvalStatus;
  readonly activeLeases: number;
  readonly ignoredLeases: number;
  readonly conflicts: readonly OmegaWorktreeLeaseConflict[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaWorktreeScopeHandoffFinding {
  readonly findingId: string;
  readonly severity: OmegaWorktreeScopeHandoffFindingSeverity;
  readonly kind: OmegaWorktreeScopeHandoffFindingKind;
  readonly summary: string;
  readonly paths: readonly string[];
  readonly matchingScopes?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaWorktreeScopeHandoffEval {
  readonly protocol: typeof OMEGA_WORKTREE_SCOPE_HANDOFF_EVAL_PROTOCOL;
  readonly evalId: string;
  readonly fingerprint: string;
  readonly evaluatedAt: string;
  readonly status: OmegaWorktreeScopeHandoffEvalStatus;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly workItemId?: string;
  readonly workerId?: string;
  readonly captureId?: string;
  readonly captureFingerprint?: string;
  readonly writeScope: readonly string[];
  readonly forbiddenScope: readonly string[];
  readonly changedFiles: readonly string[];
  readonly outsideWriteScopeFiles: readonly string[];
  readonly forbiddenScopeFiles: readonly string[];
  readonly findings: readonly OmegaWorktreeScopeHandoffFinding[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface EvaluateOmegaWorktreeLeaseConflictsOptions {
  readonly evalId?: string;
  readonly evaluatedAt?: string;
  readonly activeStatuses?: readonly OmegaWorktreeLeaseStatus[];
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface EvaluateOmegaDelegatedWorkDispatchPlanWorktreeScopeConflictsOptions
  extends EvaluateOmegaWorktreeLeaseConflictsOptions {
  readonly defaultConflictPolicy?: OmegaWorktreeLeaseConflictPolicy;
  readonly existingLeases?: readonly OmegaWorktreeLease[];
}

export interface EvaluateOmegaWorktreeScopeHandoffOptions {
  readonly evalId?: string;
  readonly evaluatedAt?: string;
  readonly workOrder?: OmegaDelegatedWorkOrder;
  readonly worktreeScope?: JsonObject;
  readonly writeScope?: readonly string[];
  readonly forbiddenScope?: readonly string[];
  readonly changedFiles?: readonly string[];
  readonly patchCapture?: OmegaWorkerPatchCapture;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly workItemId?: string;
  readonly workerId?: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface DelegatedWorkRuntimeRef {
  readonly kind: DelegatedWorkRuntimeKind;
  readonly profileId?: string;
  readonly profileName?: string;
  readonly adapterId?: string;
  readonly subagentSessionId?: string;
  readonly processId?: number;
  readonly metadata?: JsonObject;
}

export interface DelegatedWorkSession {
  readonly protocol: typeof OMEGA_DELEGATED_WORK_SESSION_PROTOCOL;
  readonly sessionId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: DelegatedWorkSessionStatus;
  readonly objective: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly taskId: string;
  readonly conversationId?: string;
  readonly worker: AgentReference;
  readonly integrator: AgentReference;
  readonly reviewer?: AgentReference;
  readonly runtime: DelegatedWorkRuntimeRef;
  readonly contextLeaseIds: readonly string[];
  readonly worktreeLeaseIds: readonly string[];
  readonly allowedTools: readonly ToolName[];
  readonly sandbox?: Pick<SandboxPolicy, "mode" | "network" | "root" | "commandAllowlist" | "trustedCommandLines" | "commandDenylist">;
  readonly budget?: AgentTaskBudget;
  readonly successCriteria: readonly string[];
  readonly expectedEvidence: readonly string[];
  readonly transcriptRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly proofReceiptRefs: readonly string[];
  readonly patchRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly task: AgentTask;
  readonly handoffMessage: AgentMessage;
  readonly commitment: AgentCommitment;
  readonly metadata?: JsonObject;
}

export interface CreateDelegatedWorkSessionInput {
  readonly sessionId?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly status?: DelegatedWorkSessionStatus;
  readonly objective?: string;
  readonly plan?: AgentOrchestrationPlan;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly task?: AgentTask;
  readonly conversationId?: string;
  readonly worker?: AgentReference | AgentEndpoint;
  readonly integrator?: AgentReference | AgentEndpoint;
  readonly reviewer?: AgentReference | AgentEndpoint;
  readonly runtime?: Partial<DelegatedWorkRuntimeRef>;
  readonly worktreeLeases?: readonly OmegaWorktreeLease[];
  readonly worktreeLeaseIds?: readonly string[];
  readonly contextLeaseIds?: readonly string[];
  readonly allowedTools?: readonly ToolName[];
  readonly sandbox?: Pick<SandboxPolicy, "mode" | "network" | "root" | "commandAllowlist" | "trustedCommandLines" | "commandDenylist">;
  readonly budget?: AgentTaskBudget;
  readonly successCriteria?: readonly string[];
  readonly expectedEvidence?: readonly string[];
  readonly transcriptRefs?: readonly string[];
  readonly artifactRefs?: readonly string[];
  readonly proofReceiptRefs?: readonly string[];
  readonly patchRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateDelegatedWorkSessionFromSubagentSessionOptions {
  readonly plan?: AgentOrchestrationPlan;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly integrator?: AgentReference | AgentEndpoint;
  readonly worker?: AgentReference | AgentEndpoint;
  readonly reviewer?: AgentReference | AgentEndpoint;
  readonly contextLeaseIds?: readonly string[];
  readonly worktreeLeases?: readonly OmegaWorktreeLease[];
  readonly worktreeLeaseIds?: readonly string[];
  readonly artifactRefs?: readonly string[];
  readonly proofReceiptRefs?: readonly string[];
  readonly patchRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CodeReviewFinding {
  readonly id: string;
  readonly severity: CodeReviewFindingSeverity;
  readonly summary: string;
  readonly file?: string;
  readonly line?: number;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CodeReviewCommandReceipt {
  readonly cmd: string;
  readonly status: DelegatedWorkCommandStatus;
  readonly exitCode?: number;
  readonly artifactRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaCodeReviewReceipt {
  readonly protocol: typeof OMEGA_CODE_REVIEW_RECEIPT_PROTOCOL;
  readonly receiptId: string;
  readonly fingerprint: string;
  readonly reviewedAt: string;
  readonly sessionId: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly reviewer: AgentReference;
  readonly implementer: AgentReference;
  readonly status: CodeReviewReceiptStatus;
  readonly risk: CodeReviewRisk;
  readonly findings: readonly CodeReviewFinding[];
  readonly patchRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly proofReceiptRefs: readonly string[];
  readonly requiredChanges: readonly string[];
  readonly commands: readonly CodeReviewCommandReceipt[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaCodeReviewReceiptInput {
  readonly receiptId?: string;
  readonly reviewedAt?: string;
  readonly session: DelegatedWorkSession;
  readonly reviewer?: AgentReference | AgentEndpoint;
  readonly status?: CodeReviewReceiptStatus;
  readonly risk?: CodeReviewRisk;
  readonly findings?: readonly Partial<CodeReviewFinding>[];
  readonly patchRefs?: readonly string[];
  readonly artifactRefs?: readonly string[];
  readonly proofReceiptRefs?: readonly string[];
  readonly requiredChanges?: readonly string[];
  readonly commands?: readonly Partial<CodeReviewCommandReceipt>[];
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaMergeReconciliationReceipt {
  readonly protocol: typeof OMEGA_MERGE_RECONCILIATION_RECEIPT_PROTOCOL;
  readonly receiptId: string;
  readonly fingerprint: string;
  readonly reconciledAt: string;
  readonly integrator: AgentReference;
  readonly status: MergeReconciliationStatus;
  readonly sessionIds: readonly string[];
  readonly reviewReceiptIds: readonly string[];
  readonly acceptedArtifactRefs: readonly string[];
  readonly rejectedArtifactRefs: readonly string[];
  readonly rewrittenArtifactRefs: readonly string[];
  readonly acceptedPatchRefs: readonly string[];
  readonly rejectedPatchRefs: readonly string[];
  readonly rewrittenPatchRefs: readonly string[];
  readonly proofReceiptRefs: readonly string[];
  readonly commands: readonly CodeReviewCommandReceipt[];
  readonly rollbackRefs: readonly string[];
  readonly followUpWorkItemIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaMergeReconciliationReceiptInput {
  readonly receiptId?: string;
  readonly reconciledAt?: string;
  readonly integrator: AgentReference | AgentEndpoint;
  readonly status?: MergeReconciliationStatus;
  readonly sessions?: readonly DelegatedWorkSession[];
  readonly sessionIds?: readonly string[];
  readonly reviews?: readonly OmegaCodeReviewReceipt[];
  readonly reviewReceiptIds?: readonly string[];
  readonly acceptedArtifactRefs?: readonly string[];
  readonly rejectedArtifactRefs?: readonly string[];
  readonly rewrittenArtifactRefs?: readonly string[];
  readonly acceptedPatchRefs?: readonly string[];
  readonly rejectedPatchRefs?: readonly string[];
  readonly rewrittenPatchRefs?: readonly string[];
  readonly proofReceiptRefs?: readonly string[];
  readonly commands?: readonly Partial<CodeReviewCommandReceipt>[];
  readonly rollbackRefs?: readonly string[];
  readonly followUpWorkItemIds?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRestCycleConsolidation {
  readonly protocol: typeof OMEGA_REST_CYCLE_CONSOLIDATION_PROTOCOL;
  readonly receiptId: string;
  readonly fingerprint: string;
  readonly consolidatedAt: string;
  readonly status: RestCycleConsolidationStatus;
  readonly sessionIds: readonly string[];
  readonly reviewReceiptIds: readonly string[];
  readonly mergeReceiptIds: readonly string[];
  readonly archivedTranscriptRefs: readonly string[];
  readonly discoveryRefs: readonly string[];
  readonly learningArtifactRefs: readonly string[];
  readonly memoryRefs: readonly string[];
  readonly contextPackRefs: readonly string[];
  readonly retiredTacticRefs: readonly string[];
  readonly nextWorkItemIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaRestCycleConsolidationInput {
  readonly receiptId?: string;
  readonly consolidatedAt?: string;
  readonly status?: RestCycleConsolidationStatus;
  readonly sessions?: readonly DelegatedWorkSession[];
  readonly sessionIds?: readonly string[];
  readonly reviews?: readonly OmegaCodeReviewReceipt[];
  readonly reviewReceiptIds?: readonly string[];
  readonly merges?: readonly OmegaMergeReconciliationReceipt[];
  readonly mergeReceiptIds?: readonly string[];
  readonly archivedTranscriptRefs?: readonly string[];
  readonly discoveryRefs?: readonly string[];
  readonly learningArtifactRefs?: readonly string[];
  readonly memoryRefs?: readonly string[];
  readonly contextPackRefs?: readonly string[];
  readonly retiredTacticRefs?: readonly string[];
  readonly nextWorkItemIds?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkOrder {
  readonly protocol: typeof OMEGA_DELEGATED_WORK_ORDER_PROTOCOL;
  readonly workOrderId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly status: OmegaDelegatedWorkOrderStatus;
  readonly lane: string;
  readonly objective: string;
  readonly writeScope: readonly string[];
  readonly forbiddenScope: readonly string[];
  readonly evidenceInputs: readonly string[];
  readonly verificationCommand: string;
  readonly handoffFormat: string;
  readonly mergeGate: string;
  readonly mergeBlocked: boolean;
  readonly unknownFields: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaDelegatedWorkOrderInput {
  readonly workOrderId?: string;
  readonly createdAt?: string;
  readonly lane?: string;
  readonly objective?: string;
  readonly writeScope?: readonly string[];
  readonly forbiddenScope?: readonly string[];
  readonly evidenceInputs?: readonly string[];
  readonly verificationCommand?: string;
  readonly handoffFormat?: string;
  readonly mergeGate?: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkDispatchParticipant {
  readonly endpoint: AgentReference;
  readonly role: AgentMailboxParticipantRole;
  readonly required?: boolean;
  readonly capabilities: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkDispatchItem {
  readonly workItemId: string;
  readonly deliveryId: string;
  readonly messageId: string;
  readonly from: AgentReference;
  readonly to: AgentReference;
  readonly intent: AgentMessageIntent;
  readonly content: AgentMessage["content"];
  readonly threadId: string;
  readonly conversationId?: string;
  readonly createdAt: string;
  readonly availableAt?: string;
  readonly expiresAt?: string;
  readonly expectedResponseBy?: string;
  readonly requiresAck: boolean;
  readonly contextRefs: readonly string[];
  readonly memoryRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly traceRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly capabilities: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkDispatchPlan {
  readonly protocol: typeof OMEGA_DELEGATED_WORK_DISPATCH_PLAN_PROTOCOL;
  readonly planId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: OmegaDelegatedWorkDispatchPlanStatus;
  readonly sessionId: string;
  readonly objective: string;
  readonly from: AgentReference;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly traceId?: string;
  readonly threadId: string;
  readonly participants: readonly OmegaDelegatedWorkDispatchParticipant[];
  readonly policy?: AgentMailboxSessionPolicy;
  readonly workItems: readonly OmegaDelegatedWorkDispatchItem[];
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaDelegatedWorkDispatchParticipantInput {
  readonly endpoint: AgentReference | AgentEndpoint;
  readonly role: AgentMailboxParticipantRole;
  readonly required?: boolean;
  readonly capabilities?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaDelegatedWorkDispatchItemInput {
  readonly id?: string;
  readonly workItemId?: string;
  readonly deliveryId?: string;
  readonly messageId?: string;
  readonly from?: AgentReference | AgentEndpoint;
  readonly to?: AgentReference | AgentEndpoint;
  readonly intent?: AgentMessageIntent;
  readonly content: AgentMessage["content"];
  readonly threadId?: string;
  readonly conversationId?: string;
  readonly createdAt?: string;
  readonly availableAt?: string;
  readonly expiresAt?: string;
  readonly expectedResponseBy?: string;
  readonly requiresAck?: boolean;
  readonly contextRefs?: readonly string[];
  readonly memoryRefs?: readonly string[];
  readonly artifactRefs?: readonly string[];
  readonly traceRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaDelegatedWorkDispatchPlanInput {
  readonly planId?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly status?: OmegaDelegatedWorkDispatchPlanStatus;
  readonly sessionId?: string;
  readonly objective?: string;
  readonly from?: AgentReference | AgentEndpoint;
  readonly to?: AgentReference | AgentEndpoint;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly traceId?: string;
  readonly threadId?: string;
  readonly participants?: readonly CreateOmegaDelegatedWorkDispatchParticipantInput[];
  readonly policy?: AgentMailboxSessionPolicy;
  readonly workItems: readonly CreateOmegaDelegatedWorkDispatchItemInput[];
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface ParseOmegaDelegatedWorkDispatchPlanOptions {
  readonly planId?: string;
  readonly sessionId?: string;
  readonly objective?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly traceId?: string;
  readonly threadId?: string;
  readonly from?: OmegaDelegatedWorkDispatchReferenceInput;
  readonly fromKind?: AgentEndpointKind;
  readonly to?: OmegaDelegatedWorkDispatchReferenceInput;
  readonly toKind?: AgentEndpointKind;
  readonly requiresAck?: boolean;
  readonly noAck?: boolean;
  readonly availableAt?: string;
  readonly expiresAt?: string;
  readonly expectedResponseBy?: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
  readonly sourceRef?: string;
}

export interface OmegaDelegatedWorkDispatchMailboxInputs {
  readonly session: CreateAgentMailboxSessionInput;
  readonly deliveries: readonly CreateAgentMailboxDeliveryInput[];
}

export interface OmegaDelegatedWorkDispatchRunWorker {
  readonly workerId: string;
  readonly deliveryIds: readonly string[];
  readonly delegatedWorkRecordIds: readonly string[];
  readonly exitCode: number;
  readonly status: OmegaDelegatedWorkDispatchRunStatus;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkDispatchRunReceipt {
  readonly protocol: typeof OMEGA_DELEGATED_WORK_DISPATCH_RUN_PROTOCOL;
  readonly receiptId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly status: OmegaDelegatedWorkDispatchRunStatus;
  readonly planId: string;
  readonly sessionId: string;
  readonly dispatchPlanRecordId?: string;
  readonly dispatchPlanRecordRef?: string;
  readonly deliveryIds: readonly string[];
  readonly delegatedWorkRecordIds: readonly string[];
  readonly workers: readonly OmegaDelegatedWorkDispatchRunWorker[];
  readonly dispatched: number;
  readonly processed: number;
  readonly acknowledged: number;
  readonly pending: number;
  readonly failed: number;
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaDelegatedWorkDispatchRunWorkerInput {
  readonly workerId: string;
  readonly deliveryIds?: readonly string[];
  readonly delegatedWorkRecordIds?: readonly string[];
  readonly exitCode?: number;
  readonly status?: OmegaDelegatedWorkDispatchRunStatus;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaDelegatedWorkDispatchRunReceiptInput {
  readonly receiptId?: string;
  readonly createdAt?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly status?: OmegaDelegatedWorkDispatchRunStatus;
  readonly planId: string;
  readonly sessionId: string;
  readonly dispatchPlanRecordId?: string;
  readonly dispatchPlanRecordRef?: string;
  readonly deliveryIds?: readonly string[];
  readonly delegatedWorkRecordIds?: readonly string[];
  readonly workers?: readonly CreateOmegaDelegatedWorkDispatchRunWorkerInput[];
  readonly dispatched?: number;
  readonly processed?: number;
  readonly acknowledged?: number;
  readonly pending?: number;
  readonly failed?: number;
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkerSupervisorPoolWorker {
  readonly workerId: string;
  readonly status: OmegaDelegatedWorkerSupervisorPoolWorkerStatus;
  readonly adapterId?: string;
  readonly adapterRecordId?: string;
  readonly runtimeKind?: DelegatedWorkRuntimeKind | SubagentRuntimeKind | string;
  readonly roles: readonly string[];
  readonly capabilityRefs: readonly string[];
  readonly deliveryIds: readonly string[];
  readonly retryDeliveryIds: readonly string[];
  readonly delegatedWorkRecordIds: readonly string[];
  readonly attempts: number;
  readonly retried: number;
  readonly processed: number;
  readonly acknowledged: number;
  readonly pending: number;
  readonly failed: number;
  readonly exitCode?: number;
  readonly stoppedReason?: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkerSupervisorPoolMetrics {
  readonly workers: number;
  readonly readyWorkers: number;
  readonly idleWorkers: number;
  readonly failedWorkers: number;
  readonly blockedWorkers: number;
  readonly dispatched: number;
  readonly retried: number;
  readonly processed: number;
  readonly acknowledged: number;
  readonly pending: number;
  readonly failed: number;
  readonly workerFailures: number;
  readonly completionRate: number;
  readonly acknowledgementRate: number;
  readonly nonFailureRate: number;
  readonly evidenceCoverageRate: number;
  readonly maxConcurrency: number;
}

export interface OmegaDelegatedWorkerSupervisorPoolReceipt {
  readonly protocol: typeof OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_PROTOCOL;
  readonly receiptId: string;
  readonly poolId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly windowStartedAt?: string;
  readonly windowEndedAt?: string;
  readonly status: OmegaDelegatedWorkerSupervisorPoolStatus;
  readonly supervisor: AgentReference;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly dispatchPlanRecordId?: string;
  readonly dispatchPlanRecordRef?: string;
  readonly dispatchRunRecordId?: string;
  readonly dispatchRunRecordRef?: string;
  readonly workerExecutionMode: "parallel" | "sequential";
  readonly workerConcurrency: number;
  readonly workers: readonly OmegaDelegatedWorkerSupervisorPoolWorker[];
  readonly deliveryIds: readonly string[];
  readonly retryDeliveryIds: readonly string[];
  readonly delegatedWorkRecordIds: readonly string[];
  readonly metrics: OmegaDelegatedWorkerSupervisorPoolMetrics;
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaDelegatedWorkerSupervisorPoolWorkerInput {
  readonly workerId: string;
  readonly status?: OmegaDelegatedWorkerSupervisorPoolWorkerStatus;
  readonly adapterId?: string;
  readonly adapterRecordId?: string;
  readonly runtimeKind?: DelegatedWorkRuntimeKind | SubagentRuntimeKind | string;
  readonly roles?: readonly string[];
  readonly capabilityRefs?: readonly string[];
  readonly deliveryIds?: readonly string[];
  readonly retryDeliveryIds?: readonly string[];
  readonly delegatedWorkRecordIds?: readonly string[];
  readonly attempts?: number;
  readonly retried?: number;
  readonly processed?: number;
  readonly acknowledged?: number;
  readonly pending?: number;
  readonly failed?: number;
  readonly exitCode?: number;
  readonly stoppedReason?: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaDelegatedWorkerSupervisorPoolReceiptInput {
  readonly receiptId?: string;
  readonly poolId?: string;
  readonly createdAt?: string;
  readonly windowStartedAt?: string;
  readonly windowEndedAt?: string;
  readonly status?: OmegaDelegatedWorkerSupervisorPoolStatus;
  readonly supervisor?: AgentReference | AgentEndpoint;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly dispatchPlanRecordId?: string;
  readonly dispatchPlanRecordRef?: string;
  readonly dispatchRunRecordId?: string;
  readonly dispatchRunRecordRef?: string;
  readonly workerExecutionMode?: "parallel" | "sequential";
  readonly workerConcurrency?: number;
  readonly workers: readonly CreateOmegaDelegatedWorkerSupervisorPoolWorkerInput[];
  readonly deliveryIds?: readonly string[];
  readonly retryDeliveryIds?: readonly string[];
  readonly delegatedWorkRecordIds?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkerSupervisorPoolEvalMetrics extends OmegaDelegatedWorkerSupervisorPoolMetrics {
  readonly retryRate: number;
  readonly averageAttemptsPerWorker: number;
  readonly recoveredWorkers: number;
  readonly recoveryRate: number;
}

export interface OmegaDelegatedWorkerSupervisorPoolEvalFinding {
  readonly id: string;
  readonly severity: OmegaDelegatedWorkerSupervisorPoolEvalFindingSeverity;
  readonly metric: string;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkerSupervisorPoolEval {
  readonly protocol: typeof OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_EVAL_PROTOCOL;
  readonly evalId: string;
  readonly fingerprint: string;
  readonly evaluatedAt: string;
  readonly status: OmegaDelegatedWorkerSupervisorPoolEvalStatus;
  readonly score: number;
  readonly receiptId: string;
  readonly poolId: string;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly supervisorPoolRecordId?: string;
  readonly supervisorPoolRecordRef?: string;
  readonly metrics: OmegaDelegatedWorkerSupervisorPoolEvalMetrics;
  readonly findings: readonly OmegaDelegatedWorkerSupervisorPoolEvalFinding[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface EvaluateOmegaDelegatedWorkerSupervisorPoolReceiptOptions {
  readonly evalId?: string;
  readonly evaluatedAt?: string;
  readonly supervisorPoolRecordId?: string;
  readonly supervisorPoolRecordRef?: string;
  readonly minimumScore?: number;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaInteractiveWorkerTurn {
  readonly protocol: typeof OMEGA_INTERACTIVE_WORKER_TURN_PROTOCOL;
  readonly id: string;
  readonly deliveryId: string;
  readonly sequence: number;
  readonly at: string;
  readonly from: AgentReference;
  readonly to: AgentReference;
  readonly intent: AgentMessageIntent;
  readonly direction: OmegaInteractiveWorkerTurnDirection;
  readonly kind: OmegaInteractiveWorkerTurnKind;
  readonly status: AgentMailboxDeliveryStatus;
  readonly acknowledgementStatus?: AgentMailboxAcknowledgementStatus;
  readonly requiresAck: boolean;
  readonly threadId?: string;
  readonly taskId?: string;
  readonly contentSummary: string;
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaInteractiveWorkerResponderPolicyObservation {
  readonly id: string;
  readonly profileId?: string;
  readonly protocol?: string;
  readonly profileFile?: string;
  readonly answerTurns: number;
  readonly evidenceBearingAnswerTurns: number;
  readonly artifactBearingAnswerTurns: number;
  readonly answerDeliveryIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaInteractiveWorkerSessionMetrics {
  readonly turns: number;
  readonly supervisorToWorkerTurns: number;
  readonly workerToSupervisorTurns: number;
  readonly workerToWorkerTurns: number;
  readonly externalTurns: number;
  readonly workerProgressEvents: number;
  readonly workerQuestions: number;
  readonly supervisorResponses: number;
  readonly workerResults: number;
  readonly acknowledgedTurns: number;
  readonly pendingTurns: number;
  readonly blockedTurns: number;
  readonly failedTurns: number;
  readonly evidenceBearingTurns: number;
  readonly artifactBearingTurns: number;
  readonly responderPolicyAnswers: number;
  readonly responderPolicyEvidenceBearingAnswers: number;
  readonly responderPolicyArtifactBearingAnswers: number;
  readonly uniqueResponderPolicies: number;
  readonly unresolvedWorkerAsks: number;
  readonly bidirectional: boolean;
  readonly acknowledgementRate: number;
  readonly responseCoverageRate: number;
  readonly evidenceCoverageRate: number;
  readonly artifactCoverageRate: number;
  readonly responderPolicyCoverageRate: number;
  readonly responderPolicyEvidenceCoverageRate: number;
}

export interface OmegaInteractiveWorkerSession {
  readonly protocol: typeof OMEGA_INTERACTIVE_WORKER_SESSION_PROTOCOL;
  readonly receiptId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly capturedAt: string;
  readonly status: OmegaInteractiveWorkerSessionStatus;
  readonly sessionId: string;
  readonly mailboxSessionId: string;
  readonly objective: string;
  readonly supervisor: AgentReference;
  readonly workers: readonly AgentReference[];
  readonly reviewers: readonly AgentReference[];
  readonly planId?: string;
  readonly workItemId?: string;
  readonly turns: readonly OmegaInteractiveWorkerTurn[];
  readonly responderPolicies: readonly OmegaInteractiveWorkerResponderPolicyObservation[];
  readonly metrics: OmegaInteractiveWorkerSessionMetrics;
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaInteractiveWorkerSessionFromMailboxSnapshotOptions {
  readonly receiptId?: string;
  readonly createdAt?: string;
  readonly capturedAt?: string;
  readonly status?: OmegaInteractiveWorkerSessionStatus;
  readonly supervisor?: AgentReference | AgentEndpoint;
  readonly workers?: readonly (AgentReference | AgentEndpoint)[];
  readonly reviewers?: readonly (AgentReference | AgentEndpoint)[];
  readonly planId?: string;
  readonly workItemId?: string;
  readonly evidenceRefs?: readonly string[];
  readonly artifactRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaInteractiveWorkerSessionEvalMetrics extends OmegaInteractiveWorkerSessionMetrics {
  readonly score: number;
}

export interface OmegaInteractiveWorkerSessionEvalFinding {
  readonly id: string;
  readonly severity: OmegaInteractiveWorkerSessionEvalFindingSeverity;
  readonly metric: string;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaInteractiveWorkerSessionEval {
  readonly protocol: typeof OMEGA_INTERACTIVE_WORKER_SESSION_EVAL_PROTOCOL;
  readonly evalId: string;
  readonly fingerprint: string;
  readonly evaluatedAt: string;
  readonly status: OmegaInteractiveWorkerSessionEvalStatus;
  readonly score: number;
  readonly receiptId: string;
  readonly sessionId: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly interactiveSessionRecordId?: string;
  readonly interactiveSessionRecordRef?: string;
  readonly metrics: OmegaInteractiveWorkerSessionEvalMetrics;
  readonly responderPolicies: readonly OmegaInteractiveWorkerResponderPolicyObservation[];
  readonly findings: readonly OmegaInteractiveWorkerSessionEvalFinding[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface EvaluateOmegaInteractiveWorkerSessionOptions {
  readonly evalId?: string;
  readonly evaluatedAt?: string;
  readonly interactiveSessionRecordId?: string;
  readonly interactiveSessionRecordRef?: string;
  readonly minimumScore?: number;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaInteractiveWorkerResponderPolicyAggregate {
  readonly id: string;
  readonly profileId?: string;
  readonly protocol?: string;
  readonly profileFile?: string;
  readonly sourceEvalIds: readonly string[];
  readonly answerTurns: number;
  readonly evidenceBearingAnswerTurns: number;
  readonly artifactBearingAnswerTurns: number;
  readonly evidenceCoverageRate: number;
  readonly artifactCoverageRate: number;
  readonly answerDeliveryIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly status: OmegaInteractiveWorkerResponderPolicyOptimizationStatus;
  readonly metadata?: JsonObject;
}

export interface OmegaInteractiveWorkerResponderPolicyOptimizationRecommendation {
  readonly id: string;
  readonly focus: OmegaInteractiveWorkerResponderPolicyOptimizationFocus;
  readonly priority: OmegaDelegatedWorkTeamOptimizationRecommendationPriority;
  readonly summary: string;
  readonly action: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaInteractiveWorkerResponderPolicyOptimizationProfile {
  readonly protocol: typeof OMEGA_INTERACTIVE_WORKER_RESPONDER_POLICY_OPTIMIZATION_PROTOCOL;
  readonly profileId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly status: OmegaInteractiveWorkerResponderPolicyOptimizationStatus;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly sourceEvalIds: readonly string[];
  readonly sourceReceiptIds: readonly string[];
  readonly sessions: number;
  readonly passed: number;
  readonly warning: number;
  readonly failed: number;
  readonly policies: readonly OmegaInteractiveWorkerResponderPolicyAggregate[];
  readonly averageScore: number;
  readonly averageResponseCoverageRate: number;
  readonly averageResponderPolicyCoverageRate: number;
  readonly averageResponderPolicyEvidenceCoverageRate: number;
  readonly recommendations: readonly OmegaInteractiveWorkerResponderPolicyOptimizationRecommendation[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaInteractiveWorkerResponderPolicyOptimizationProfileInput {
  readonly profileId?: string;
  readonly createdAt?: string;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly evals: readonly OmegaInteractiveWorkerSessionEval[];
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaInteractiveWorkerResponderPolicyOptimizationMemoryMaterializationOptions {
  readonly scope?: MemoryScope;
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
  readonly ownerId?: string;
  readonly workspaceId?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
}

export interface OmegaCodeAgentSessionRef {
  readonly id: string;
  readonly ref?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly summary?: JsonObject;
}

export interface OmegaCodeAgentSession {
  readonly protocol: typeof OMEGA_CODE_AGENT_SESSION_PROTOCOL;
  readonly caseFileId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: OmegaCodeAgentSessionStatus;
  readonly sessionId: string;
  readonly workspaceRoot?: string;
  readonly mailboxSessionId?: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly latestInteractiveSession?: OmegaCodeAgentSessionRef;
  readonly latestEval?: OmegaCodeAgentSessionRef;
  readonly delegatedWorkRecords: readonly OmegaCodeAgentSessionRef[];
  readonly replSessionRecords?: readonly OmegaCodeAgentSessionRef[];
  readonly patchRecords: readonly OmegaCodeAgentSessionRef[];
  readonly dispatchRunRecords: readonly OmegaCodeAgentSessionRef[];
  readonly workerPoolRecords: readonly OmegaCodeAgentSessionRef[];
  readonly readiness: JsonObject;
  readonly blockers: readonly string[];
  readonly nextActions: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaCodeAgentSessionInput {
  readonly caseFileId?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly status: OmegaCodeAgentSessionStatus;
  readonly sessionId: string;
  readonly workspaceRoot?: string;
  readonly mailboxSessionId?: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly latestInteractiveSession?: OmegaCodeAgentSessionRef;
  readonly latestEval?: OmegaCodeAgentSessionRef;
  readonly delegatedWorkRecords?: readonly OmegaCodeAgentSessionRef[];
  readonly replSessionRecords?: readonly OmegaCodeAgentSessionRef[];
  readonly patchRecords?: readonly OmegaCodeAgentSessionRef[];
  readonly dispatchRunRecords?: readonly OmegaCodeAgentSessionRef[];
  readonly workerPoolRecords?: readonly OmegaCodeAgentSessionRef[];
  readonly readiness?: JsonObject;
  readonly blockers?: readonly string[];
  readonly nextActions?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly artifactRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaCodeWorkerReplSession {
  readonly protocol: typeof OMEGA_CODE_WORKER_REPL_SESSION_PROTOCOL;
  readonly action: "code-worker.repl";
  readonly replSessionId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly status: OmegaCodeWorkerReplSessionStatus;
  readonly baseDir: string;
  readonly sessionId: string;
  readonly out?: string;
  readonly turnsProcessed: number;
  readonly failedTurns: number;
  readonly stoppedReason: string;
  readonly artifactRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly turns: readonly JsonObject[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaCodeWorkerReplSessionInput {
  readonly replSessionId?: string;
  readonly createdAt?: string;
  readonly status?: OmegaCodeWorkerReplSessionStatus;
  readonly baseDir: string;
  readonly sessionId: string;
  readonly out?: string;
  readonly turns: readonly JsonObject[];
  readonly failedTurns?: number;
  readonly stoppedReason: string;
  readonly artifactRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaCodeWorkerPrototypeProof {
  readonly protocol: typeof OMEGA_CODE_WORKER_PROTOTYPE_PROOF_PROTOCOL;
  readonly action: "code-worker.proof";
  readonly proofId: string;
  readonly fingerprint: string;
  readonly generatedAt: string;
  readonly status: OmegaCodeWorkerPrototypeProofStatus;
  readonly passed: boolean;
  readonly readinessStatus: OmegaCodeAgentSessionStatus;
  readonly baseDir: string;
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly sessionId: string;
  readonly gates: JsonObject;
  readonly blockers: readonly string[];
  readonly latestSession?: OmegaCodeAgentSessionRef;
  readonly latestEval?: OmegaCodeAgentSessionRef;
  readonly latestReplSession?: OmegaCodeAgentSessionRef;
  readonly mailbox: JsonObject;
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly next: JsonObject;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaCodeWorkerPrototypeProofInput {
  readonly proofId?: string;
  readonly generatedAt?: string;
  readonly status: OmegaCodeWorkerPrototypeProofStatus;
  readonly passed?: boolean;
  readonly readinessStatus: OmegaCodeAgentSessionStatus;
  readonly baseDir: string;
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly sessionId: string;
  readonly gates?: JsonObject;
  readonly blockers?: readonly string[];
  readonly latestSession?: OmegaCodeAgentSessionRef;
  readonly latestEval?: OmegaCodeAgentSessionRef;
  readonly latestReplSession?: OmegaCodeAgentSessionRef;
  readonly mailbox?: JsonObject;
  readonly evidenceRefs?: readonly string[];
  readonly artifactRefs?: readonly string[];
  readonly next?: JsonObject;
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaCapabilityRuntimeMeshLane {
  readonly laneId: string;
  readonly workerId: string;
  readonly status: OmegaCapabilityRuntimeMeshLaneStatus;
  readonly objective?: string;
  readonly roles: readonly string[];
  readonly capabilityRefs: readonly string[];
  readonly adapterId?: string;
  readonly adapterRecordId?: string;
  readonly runtimeKind?: string;
  readonly workerRuntimeAdmissionRecordId?: string;
  readonly workerRuntimeAdmissionId?: string;
  readonly workerRuntimeId?: string;
  readonly workerRuntimeEvalId?: string;
  readonly workerRuntimeEvalScore?: number;
  readonly workerRuntimeAdmissionStatus?: string;
  readonly workerRuntimeAdmissionSelection?: OmegaCapabilityRuntimeMeshAdmissionSelection;
  readonly workerRuntimeControlReady?: boolean;
  readonly workerRuntimeControlAnswers?: number;
  readonly workerRuntimeQuestionEvents?: number;
  readonly workerRuntimeAnsweredQuestionRate?: number;
  readonly contextLeaseIds: readonly string[];
  readonly worktreeLeaseIds: readonly string[];
  readonly mailboxSessionId?: string;
  readonly deliveryIds: readonly string[];
  readonly interactiveSessionRecordIds: readonly string[];
  readonly supervisorPoolRecordIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaCapabilityRuntimeMeshPlanControlPolicy {
  readonly requiresControlReady: boolean;
  readonly answerChannel: "mailbox" | "control_file" | "custom";
  readonly maxOpenQuestions?: number;
  readonly questionTimeoutMs?: number;
  readonly metadata?: JsonObject;
}

export interface OmegaCapabilityRuntimeMeshPlanCheckpointPolicy {
  readonly proofBeforeContinue: boolean;
  readonly checkpointEveryTurns?: number;
  readonly checkpointEveryMs?: number;
  readonly requiredEvidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaCapabilityRuntimeMeshPlanMetrics {
  readonly lanes: number;
  readonly admittedLanes: number;
  readonly autoSelectedLanes: number;
  readonly explicitSelectedLanes: number;
  readonly controlReadyLanes: number;
  readonly attachedLanes: number;
  readonly blockedLanes: number;
  readonly evidenceBearingLanes: number;
  readonly admissionCoverageRate: number;
  readonly controlReadinessRate: number;
  readonly evidenceCoverageRate: number;
}

export interface OmegaCapabilityRuntimeMeshPlan {
  readonly protocol: typeof OMEGA_CAPABILITY_RUNTIME_MESH_PLAN_PROTOCOL;
  readonly meshId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: OmegaCapabilityRuntimeMeshPlanStatus;
  readonly objective: string;
  readonly coordinator: AgentReference;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly dispatchPlanRecordId?: string;
  readonly dispatchRunRecordId?: string;
  readonly workerPoolRecordId?: string;
  readonly lanes: readonly OmegaCapabilityRuntimeMeshLane[];
  readonly controlPolicy: OmegaCapabilityRuntimeMeshPlanControlPolicy;
  readonly checkpointPolicy: OmegaCapabilityRuntimeMeshPlanCheckpointPolicy;
  readonly metrics: OmegaCapabilityRuntimeMeshPlanMetrics;
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaCapabilityRuntimeMeshLaneInput {
  readonly laneId?: string;
  readonly workerId: string;
  readonly status?: OmegaCapabilityRuntimeMeshLaneStatus;
  readonly objective?: string;
  readonly roles?: readonly string[];
  readonly capabilityRefs?: readonly string[];
  readonly adapterId?: string;
  readonly adapterRecordId?: string;
  readonly runtimeKind?: string;
  readonly workerRuntimeAdmissionRecordId?: string;
  readonly workerRuntimeAdmissionId?: string;
  readonly workerRuntimeId?: string;
  readonly workerRuntimeEvalId?: string;
  readonly workerRuntimeEvalScore?: number;
  readonly workerRuntimeAdmissionStatus?: string;
  readonly workerRuntimeAdmissionSelection?: OmegaCapabilityRuntimeMeshAdmissionSelection;
  readonly workerRuntimeControlReady?: boolean;
  readonly workerRuntimeControlAnswers?: number;
  readonly workerRuntimeQuestionEvents?: number;
  readonly workerRuntimeAnsweredQuestionRate?: number;
  readonly contextLeaseIds?: readonly string[];
  readonly worktreeLeaseIds?: readonly string[];
  readonly mailboxSessionId?: string;
  readonly deliveryIds?: readonly string[];
  readonly interactiveSessionRecordIds?: readonly string[];
  readonly supervisorPoolRecordIds?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateOmegaCapabilityRuntimeMeshPlanInput {
  readonly meshId?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly status?: OmegaCapabilityRuntimeMeshPlanStatus;
  readonly objective: string;
  readonly coordinator?: AgentReference | AgentEndpoint;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly dispatchPlanRecordId?: string;
  readonly dispatchRunRecordId?: string;
  readonly workerPoolRecordId?: string;
  readonly lanes: readonly CreateOmegaCapabilityRuntimeMeshLaneInput[];
  readonly controlPolicy?: Partial<OmegaCapabilityRuntimeMeshPlanControlPolicy>;
  readonly checkpointPolicy?: Partial<OmegaCapabilityRuntimeMeshPlanCheckpointPolicy>;
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkDispatchRunEvalMetrics {
  readonly dispatched: number;
  readonly processed: number;
  readonly acknowledged: number;
  readonly pending: number;
  readonly failed: number;
  readonly workers: number;
  readonly workerFailures: number;
  readonly patchCaptures: number;
  readonly patchFilesChanged: number;
  readonly patchInsertions: number;
  readonly patchDeletions: number;
  readonly patchBinaryFiles: number;
  readonly patchCaptureRate: number;
  readonly completionRate: number;
  readonly acknowledgementRate: number;
  readonly nonFailureRate: number;
  readonly evidenceCoverageRate: number;
}

export interface OmegaDelegatedWorkDispatchRunEvalFinding {
  readonly id: string;
  readonly severity: OmegaDelegatedWorkDispatchRunEvalFindingSeverity;
  readonly metric: string;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkDispatchRunEval {
  readonly protocol: typeof OMEGA_DELEGATED_WORK_DISPATCH_RUN_EVAL_PROTOCOL;
  readonly evalId: string;
  readonly fingerprint: string;
  readonly evaluatedAt: string;
  readonly status: OmegaDelegatedWorkDispatchRunEvalStatus;
  readonly score: number;
  readonly receiptId: string;
  readonly planId: string;
  readonly sessionId: string;
  readonly dispatchRunRecordId?: string;
  readonly dispatchRunRecordRef?: string;
  readonly metrics: OmegaDelegatedWorkDispatchRunEvalMetrics;
  readonly findings: readonly OmegaDelegatedWorkDispatchRunEvalFinding[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface EvaluateOmegaDelegatedWorkDispatchRunReceiptOptions {
  readonly evalId?: string;
  readonly evaluatedAt?: string;
  readonly dispatchRunRecordId?: string;
  readonly dispatchRunRecordRef?: string;
  readonly patchCaptures?: readonly OmegaWorkerPatchCapture[];
  readonly minimumScore?: number;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkTeamOptimizationRecurringFinding {
  readonly id: string;
  readonly severity: OmegaDelegatedWorkTeamOptimizationFindingSeverity;
  readonly metric: string;
  readonly count: number;
  readonly evalIds: readonly string[];
  readonly summaries: readonly string[];
  readonly evidenceRefs: readonly string[];
}

export interface OmegaDelegatedWorkTeamOptimizationRecommendation {
  readonly id: string;
  readonly focus: OmegaDelegatedWorkTeamOptimizationRecommendationFocus;
  readonly priority: OmegaDelegatedWorkTeamOptimizationRecommendationPriority;
  readonly summary: string;
  readonly action: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaDelegatedWorkTeamOptimizationProfile {
  readonly protocol: typeof OMEGA_DELEGATED_WORK_TEAM_OPTIMIZATION_PROTOCOL;
  readonly profileId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly status: OmegaDelegatedWorkTeamOptimizationStatus;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly sourceEvalIds: readonly string[];
  readonly sourceEvalKinds: readonly OmegaDelegatedWorkTeamOptimizationSourceEvalKind[];
  readonly sourceReceiptIds: readonly string[];
  readonly runs: number;
  readonly dispatchRunEvals: number;
  readonly workerPoolEvals: number;
  readonly passed: number;
  readonly warning: number;
  readonly failed: number;
  readonly averageScore: number;
  readonly averageCompletionRate: number;
  readonly averageAcknowledgementRate: number;
  readonly averageEvidenceCoverageRate: number;
  readonly averageWorkerRetryRate: number;
  readonly averageWorkerRecoveryRate: number;
  readonly averageWorkerNonFailureRate: number;
  readonly averagePatchCaptureRate: number;
  readonly averagePatchFilesChanged: number;
  readonly recurringFindings: readonly OmegaDelegatedWorkTeamOptimizationRecurringFinding[];
  readonly recommendations: readonly OmegaDelegatedWorkTeamOptimizationRecommendation[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateOmegaDelegatedWorkTeamOptimizationProfileInput {
  readonly profileId?: string;
  readonly createdAt?: string;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly evals: readonly OmegaDelegatedWorkTeamOptimizationSourceEval[];
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export type OmegaDelegatedWorkTeamOptimizationSourceEval =
  | OmegaDelegatedWorkDispatchRunEval
  | OmegaDelegatedWorkerSupervisorPoolEval;

export interface OmegaDelegatedWorkTeamOptimizationMemoryMaterializationOptions {
  readonly scope?: MemoryScope;
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
  readonly ownerId?: string;
  readonly workspaceId?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
}

export type OmegaDelegatedWorkArtifact =
  | OmegaWorktreeLease
  | OmegaWorktreeScopeHandoffEval
  | DelegatedWorkSession
  | OmegaCodeReviewReceipt
  | OmegaMergeReconciliationReceipt
  | OmegaRestCycleConsolidation
  | OmegaDelegatedWorkDispatchPlan
  | OmegaDelegatedWorkDispatchRunReceipt
  | OmegaDelegatedWorkerSupervisorPoolReceipt
  | OmegaDelegatedWorkerSupervisorPoolEval
  | OmegaInteractiveWorkerSession
  | OmegaInteractiveWorkerSessionEval
  | OmegaInteractiveWorkerResponderPolicyOptimizationProfile
  | OmegaCapabilityRuntimeMeshPlan
  | OmegaCodeAgentSession
  | OmegaCodeWorkerReplSession
  | OmegaCodeWorkerPrototypeProof
  | OmegaDelegatedWorkDispatchRunEval
  | OmegaDelegatedWorkTeamOptimizationProfile
  | OmegaWorkerPatchCapture
  | OmegaWorkerPatchComparison
  | OmegaWorkerPatchPolicyEval
  | OmegaCodeWorkerPatchReleaseGate
  | OmegaWorkerRecoveryExecution;

export function createOmegaWorktreeLease(input: CreateOmegaWorktreeLeaseInput): OmegaWorktreeLease {
  if (input.paths.length === 0) {
    throw new Error("Worktree lease requires at least one path.");
  }
  const createdAt = input.createdAt ?? nowIso();
  const shape = cleanObject({
    protocol: OMEGA_WORKTREE_LEASE_PROTOCOL,
    createdAt,
    status: input.status ?? "active",
    owner: agentReference(input.owner),
    reviewer: input.reviewer !== undefined ? agentReference(input.reviewer) : undefined,
    mergeOwner: input.mergeOwner !== undefined ? agentReference(input.mergeOwner) : undefined,
    paths: uniqueStrings(input.paths),
    branch: optionalText(input.branch),
    baseRef: optionalText(input.baseRef),
    generatedArtifactRefs: uniqueStrings(input.generatedArtifactRefs ?? []),
    conflictPolicy: input.conflictPolicy ?? "block",
    expiresAt: optionalText(input.expiresAt),
    releasedAt: optionalText(input.releasedAt),
    rollbackRef: optionalText(input.rollbackRef),
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    leaseId: input.leaseId ?? `worktree-lease-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaWorktreeLease;
}

export function transitionOmegaWorktreeLease(input: TransitionOmegaWorktreeLeaseInput): OmegaWorktreeLease {
  const transitionedAt = input.transitionedAt ?? nowIso();
  return createOmegaWorktreeLease({
    leaseId: input.lease.leaseId,
    createdAt: transitionedAt,
    status: input.status,
    owner: input.lease.owner,
    paths: input.lease.paths,
    ...(input.lease.reviewer !== undefined ? { reviewer: input.lease.reviewer } : {}),
    ...(input.lease.mergeOwner !== undefined ? { mergeOwner: input.lease.mergeOwner } : {}),
    ...(input.lease.branch !== undefined ? { branch: input.lease.branch } : {}),
    ...(input.lease.baseRef !== undefined ? { baseRef: input.lease.baseRef } : {}),
    generatedArtifactRefs: uniqueStrings([
      ...input.lease.generatedArtifactRefs,
      ...(input.generatedArtifactRefs ?? [])
    ]),
    conflictPolicy: input.lease.conflictPolicy,
    ...(input.status === "expired" || input.lease.expiresAt !== undefined
      ? { expiresAt: input.status === "expired" ? (input.lease.expiresAt ?? transitionedAt) : input.lease.expiresAt }
      : {}),
    ...(input.status === "released" || input.lease.releasedAt !== undefined
      ? { releasedAt: input.status === "released" ? transitionedAt : input.lease.releasedAt }
      : {}),
    ...(optionalText(input.rollbackRef) !== undefined || input.lease.rollbackRef !== undefined
      ? { rollbackRef: optionalText(input.rollbackRef) ?? input.lease.rollbackRef }
      : {}),
    metadata: cleanObject({
      ...(input.lease.metadata ?? {}),
      ...(input.metadata ?? {}),
      transition: {
        status: input.status,
        transitionedAt,
        actorId: optionalText(input.actorId),
        reason: optionalText(input.reason),
        previousStatus: input.lease.status,
        previousCreatedAt: input.lease.createdAt,
        previousFingerprint: input.lease.fingerprint
      }
    })
  });
}

export function evaluateOmegaWorktreeLeaseConflicts(
  leases: readonly OmegaWorktreeLease[],
  options: EvaluateOmegaWorktreeLeaseConflictsOptions = {}
): OmegaWorktreeLeaseConflictEval {
  const evaluatedAt = options.evaluatedAt ?? nowIso();
  const activeStatuses = options.activeStatuses ?? ["active"];
  const active = leases.filter((lease) => activeStatuses.includes(lease.status));
  const conflicts: OmegaWorktreeLeaseConflict[] = [];
  for (let leftIndex = 0; leftIndex < active.length; leftIndex += 1) {
    const left = active[leftIndex]!;
    for (let rightIndex = leftIndex + 1; rightIndex < active.length; rightIndex += 1) {
      const right = active[rightIndex]!;
      if (left.leaseId === right.leaseId) {
        continue;
      }
      const overlappingPaths = worktreeLeaseOverlappingPaths(left.paths, right.paths);
      if (overlappingPaths.length === 0) {
        continue;
      }
      const severity = worktreeLeaseConflictSeverity(left, right);
      conflicts.push({
        id: `worktree-lease-conflict-${left.leaseId}-${right.leaseId}`,
        severity,
        leftLeaseId: left.leaseId,
        rightLeaseId: right.leaseId,
        leftOwnerId: left.owner.id,
        rightOwnerId: right.owner.id,
        leftConflictPolicy: left.conflictPolicy,
        rightConflictPolicy: right.conflictPolicy,
        overlappingPaths,
        summary: worktreeLeaseConflictSummary(left, right, severity, overlappingPaths)
      });
    }
  }
  const status: OmegaWorktreeLeaseConflictEvalStatus = conflicts.some((conflict) => conflict.severity === "blocking")
    ? "blocked"
    : conflicts.length > 0
      ? "warning"
      : "passed";
  const shape = cleanObject({
    protocol: OMEGA_WORKTREE_LEASE_CONFLICT_EVAL_PROTOCOL,
    evaluatedAt,
    status,
    activeLeases: active.length,
    ignoredLeases: leases.length - active.length,
    conflicts,
    evidenceRefs: uniqueStrings(options.evidenceRefs ?? []),
    summary: worktreeLeaseConflictEvalSummary(status, active.length, conflicts),
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    evalId: options.evalId ?? `worktree-lease-conflict-eval-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaWorktreeLeaseConflictEval;
}

export function evaluateOmegaDelegatedWorkDispatchPlanWorktreeScopeConflicts(
  plan: OmegaDelegatedWorkDispatchPlan,
  options: EvaluateOmegaDelegatedWorkDispatchPlanWorktreeScopeConflictsOptions = {}
): OmegaWorktreeLeaseConflictEval {
  const planLeases = plan.workItems.flatMap((item): OmegaWorktreeLease[] => {
    const scope = isJsonObject(item.metadata?.worktreeScope) ? item.metadata.worktreeScope : undefined;
    if (scope === undefined) {
      return [];
    }
    const writeScope = uniqueStrings([
      ...dispatchPlanStringList(scope.writeScope),
      ...dispatchPlanStringList(scope.paths)
    ]);
    if (writeScope.length === 0) {
      return [];
    }
    const conflictPolicy = worktreeLeaseConflictPolicyFromValue(scope.conflictPolicy)
      ?? options.defaultConflictPolicy
      ?? "block";
    const branch = dispatchPlanString(scope.branch);
    const baseRef = dispatchPlanString(scope.baseRef);
    const rollbackRef = dispatchPlanString(scope.rollbackRef);
    return [createOmegaWorktreeLease({
      leaseId: `worktree-scope-${sanitizeDispatchId(plan.planId)}-${sanitizeDispatchId(item.workItemId)}`,
      createdAt: options.evaluatedAt ?? plan.createdAt,
      owner: item.to,
      mergeOwner: plan.from,
      paths: writeScope,
      conflictPolicy,
      generatedArtifactRefs: dispatchPlanStringList(scope.generatedArtifactRefs),
      ...(branch !== undefined ? { branch } : {}),
      ...(baseRef !== undefined ? { baseRef } : {}),
      ...(rollbackRef !== undefined ? { rollbackRef } : {}),
      metadata: cleanObject({
        planId: plan.planId,
        sessionId: plan.sessionId,
        workItemId: item.workItemId,
        workerId: item.to.id,
        worktreeRef: dispatchPlanString(scope.worktreeRef),
        lane: dispatchPlanString(scope.lane) ?? dispatchPlanString(item.metadata?.lane),
        source: "delegated-work-dispatch-plan-worktree-scope"
      })
    })];
  });
  const existingLeases = options.existingLeases ?? [];
  return evaluateOmegaWorktreeLeaseConflicts([...existingLeases, ...planLeases], {
    ...options,
    evalId: options.evalId ?? `dispatch-worktree-scope-conflicts-${sanitizeDispatchId(plan.planId)}`,
    evidenceRefs: uniqueStrings([
      ...plan.evidenceRefs,
      ...plan.workItems.flatMap((item) => item.evidenceRefs),
      ...(options.evidenceRefs ?? [])
    ]),
    metadata: cleanObject({
      ...(options.metadata ?? {}),
      planId: plan.planId,
      sessionId: plan.sessionId,
      existingWorktreeLeases: existingLeases.length,
      dispatchPlanWorktreeLeases: planLeases.length,
      scopeSource: "workItem.metadata.worktreeScope"
    })
  });
}

export function evaluateOmegaWorktreeScopeHandoff(
  options: EvaluateOmegaWorktreeScopeHandoffOptions
): OmegaWorktreeScopeHandoffEval {
  const evaluatedAt = options.evaluatedAt ?? nowIso();
  const scope = options.worktreeScope;
  const patchCapture = options.patchCapture;
  const writeScope = normalizeWorktreeScopePaths([
    ...(options.workOrder?.writeScope ?? []),
    ...(options.writeScope ?? []),
    ...(scope !== undefined ? dispatchPlanStringList(scope.writeScope) : []),
    ...(scope !== undefined ? dispatchPlanStringList(scope.paths) : [])
  ]);
  const forbiddenScope = normalizeWorktreeScopePaths([
    ...(options.workOrder?.forbiddenScope ?? []),
    ...(options.forbiddenScope ?? []),
    ...(scope !== undefined ? dispatchPlanStringList(scope.forbiddenScope) : []),
    ...(scope !== undefined ? dispatchPlanStringList(scope.forbiddenPaths) : [])
  ]);
  const changedFiles = normalizeWorktreeScopePaths([
    ...(options.changedFiles ?? []),
    ...(patchCapture?.files.flatMap((file) => [
      file.path,
      ...(file.previousPath !== undefined ? [file.previousPath] : [])
    ]) ?? [])
  ]);
  const outsideWriteScopeFiles = writeScope.length === 0
    ? []
    : changedFiles.filter((file) => !worktreePathMatchesAnyScope(writeScope, file));
  const forbiddenScopeFiles = changedFiles.filter((file) => worktreePathMatchesAnyScope(forbiddenScope, file));
  const findings: OmegaWorktreeScopeHandoffFinding[] = [];
  if (writeScope.length === 0) {
    findings.push(worktreeScopeHandoffFinding({
      kind: "missing_write_scope",
      summary: "Handoff cannot be scope-verified because no write scope was declared.",
      paths: []
    }));
  }
  if (outsideWriteScopeFiles.length > 0) {
    findings.push(worktreeScopeHandoffFinding({
      kind: "outside_write_scope",
      summary: `${outsideWriteScopeFiles.length} changed file${outsideWriteScopeFiles.length === 1 ? "" : "s"} fell outside the declared write scope.`,
      paths: outsideWriteScopeFiles,
      matchingScopes: writeScope
    }));
  }
  if (forbiddenScopeFiles.length > 0) {
    findings.push(worktreeScopeHandoffFinding({
      kind: "forbidden_scope",
      summary: `${forbiddenScopeFiles.length} changed file${forbiddenScopeFiles.length === 1 ? "" : "s"} matched the forbidden scope.`,
      paths: forbiddenScopeFiles,
      matchingScopes: forbiddenScope
    }));
  }
  const status: OmegaWorktreeScopeHandoffEvalStatus = findings.length > 0 ? "blocked" : "passed";
  const planId = optionalText(options.planId) ?? patchCapture?.planId ?? dispatchPlanString(scope?.planId);
  const sessionId = optionalText(options.sessionId) ?? patchCapture?.sessionId ?? dispatchPlanString(scope?.sessionId);
  const workItemId = optionalText(options.workItemId) ?? patchCapture?.workItemId ?? dispatchPlanString(scope?.workItemId);
  const workerId = optionalText(options.workerId) ?? dispatchPlanString(scope?.workerId);
  const evidenceRefs = uniqueStrings([
    ...(patchCapture !== undefined ? [`omega://worker-patch-captures/${patchCapture.captureId}`] : []),
    ...(patchCapture?.evidenceRefs ?? []),
    ...(options.workOrder?.evidenceRefs ?? []),
    ...(options.evidenceRefs ?? [])
  ]);
  const shape = cleanObject({
    protocol: OMEGA_WORKTREE_SCOPE_HANDOFF_EVAL_PROTOCOL,
    evaluatedAt,
    status,
    planId,
    sessionId,
    workItemId,
    workerId,
    captureId: patchCapture?.captureId,
    captureFingerprint: patchCapture?.fingerprint,
    writeScope,
    forbiddenScope,
    changedFiles,
    outsideWriteScopeFiles,
    forbiddenScopeFiles,
    findings,
    evidenceRefs,
    summary: worktreeScopeHandoffEvalSummary(status, changedFiles.length, findings),
    metadata: cleanObject({
      ...(options.metadata ?? {}),
      scopeSource: scope !== undefined
        ? "worktreeScope"
        : options.workOrder !== undefined
          ? "delegatedWorkOrder"
          : "explicit"
    })
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    evalId: options.evalId ?? `worktree-scope-handoff-eval-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaWorktreeScopeHandoffEval;
}

export function createDelegatedWorkSession(input: CreateDelegatedWorkSessionInput): DelegatedWorkSession {
  const createdAt = input.createdAt ?? nowIso();
  const updatedAt = input.updatedAt ?? createdAt;
  const planId = input.plan?.planId ?? optionalText(input.planId);
  const workItem = input.plan !== undefined && input.workItemId !== undefined
    ? requireWorkItem(input.plan, input.workItemId)
    : undefined;
  const planTask = input.plan !== undefined && workItem !== undefined
    ? input.plan.tasks.find((task) => jsonString(task.metadata, "workItemId") === workItem.id)
    : undefined;
  const worker = agentReference(input.worker ?? workItem?.owner ?? input.task?.to ?? { id: "worker:delegated", kind: "agent" });
  const integrator = agentReference(input.integrator ?? input.plan?.initiator ?? input.task?.from ?? { id: "agent:integrator", kind: "agent" });
  const reviewer = input.reviewer !== undefined
    ? agentReference(input.reviewer)
    : workItem?.reviewer !== undefined
      ? agentReference(workItem.reviewer)
      : undefined;
  const objective = optionalText(input.objective) ?? workItem?.objective ?? input.task?.objective;
  if (objective === undefined) {
    throw new Error("Delegated work session requires an objective or orchestration work item.");
  }
  const status = input.status ?? statusFromTask(input.task ?? planTask) ?? "planned";
  const contextLeaseIds = uniqueStrings([
    ...(input.contextLeaseIds ?? []),
    ...(input.task?.contextLeaseIds ?? []),
    ...(planTask?.contextLeaseIds ?? []),
    ...(input.plan?.contextLeases
      .filter((lease) => workItem !== undefined && jsonString(lease.metadata, "workItemId") === workItem.id)
      .map((lease) => lease.id) ?? [])
  ]);
  const worktreeLeaseIds = uniqueStrings([
    ...(input.worktreeLeaseIds ?? []),
    ...(input.worktreeLeases?.map((lease) => lease.leaseId) ?? [])
  ]);
  const allowedTools = uniqueStrings([
    ...(input.allowedTools ?? []),
    ...(workItem?.allowedTools ?? []),
    ...(input.task?.allowedTools ?? []),
    ...(planTask?.allowedTools ?? [])
  ]);
  const successCriteria = uniqueStrings([
    ...(input.successCriteria ?? []),
    ...(workItem?.successCriteria ?? []),
    ...(input.task?.successCriteria ?? []),
    ...(planTask?.successCriteria ?? [])
  ]);
  const expectedEvidence = uniqueStrings([
    ...(input.expectedEvidence ?? []),
    ...(workItem?.expectedEvidence ?? []),
    ...(input.task?.expectedEvidence ?? []),
    ...(planTask?.expectedEvidence ?? [])
  ]);
  const task = input.task ?? planTask ?? createAgentTask(cleanObject({
    id: `task_delegated_${sanitizeId(input.sessionId ?? input.workItemId ?? stableFingerprint(objective).slice(0, 12))}`,
    from: integrator,
    to: worker,
    objective,
    status: agentTaskStatusFromSession(status),
    successCriteria,
    allowedTools: allowedTools.length > 0 ? allowedTools : undefined,
    sandbox: input.sandbox,
    budget: input.budget,
    expectedEvidence,
    contextLeaseIds: contextLeaseIds.length > 0 ? contextLeaseIds : undefined,
    createdAt,
    updatedAt,
    metadata: {
      protocol: OMEGA_DELEGATED_WORK_SESSION_PROTOCOL,
      planId,
      workItemId: workItem?.id ?? input.workItemId,
      runtimeKind: input.runtime?.kind ?? "code_worker"
    }
  }));
  const sessionBase = cleanObject({
    protocol: OMEGA_DELEGATED_WORK_SESSION_PROTOCOL,
    createdAt,
    updatedAt,
    status,
    objective,
    planId,
    workItemId: workItem?.id ?? input.workItemId,
    taskId: task.id,
    conversationId: input.conversationId ?? input.plan?.conversationId,
    worker,
    integrator,
    reviewer,
    runtime: normalizeRuntime(input.runtime),
    contextLeaseIds,
    worktreeLeaseIds,
    allowedTools,
    sandbox: input.sandbox,
    budget: input.budget ?? task.budget,
    successCriteria,
    expectedEvidence,
    transcriptRefs: uniqueStrings(input.transcriptRefs ?? []),
    artifactRefs: uniqueStrings(input.artifactRefs ?? []),
    proofReceiptRefs: uniqueStrings(input.proofReceiptRefs ?? []),
    patchRefs: uniqueStrings(input.patchRefs ?? []),
    evidenceRefs: uniqueStrings(input.evidenceRefs ?? []),
    task,
    metadata: input.metadata
  });
  const baseFingerprint = stableFingerprint(sessionBase);
  const sessionId = input.sessionId ?? `delegated-work-${baseFingerprint.slice(0, 16)}`;
  const handoffMessage = createAgentMessage(cleanObject({
    id: `msg_${sanitizeId(sessionId)}_handoff`,
    conversationId: input.conversationId ?? input.plan?.conversationId,
    taskId: task.id,
    from: integrator,
    to: worker,
    intent: "delegation",
    content: {
      sessionId,
      objective,
      successCriteria,
      expectedEvidence,
      contextLeaseIds,
      worktreeLeaseIds
    },
    artifactRefs: uniqueStrings([...(input.artifactRefs ?? []), ...(input.worktreeLeases?.flatMap((lease) => lease.generatedArtifactRefs) ?? [])]),
    timestamp: createdAt,
    metadata: {
      protocol: OMEGA_DELEGATED_WORK_SESSION_PROTOCOL,
      sessionId,
      planId,
      workItemId: workItem?.id ?? input.workItemId
    }
  }));
  const commitment = createAgentCommitment(cleanObject({
    id: `commitment_${sanitizeId(sessionId)}`,
    taskId: task.id,
    from: worker,
    to: integrator,
    statement: `Complete delegated work session ${sessionId} with reviewable evidence.`,
    status: commitmentStatusFromSession(status),
    evidenceRefs: input.evidenceRefs,
    createdAt,
    updatedAt,
    metadata: {
      protocol: OMEGA_DELEGATED_WORK_SESSION_PROTOCOL,
      sessionId,
      planId,
      workItemId: workItem?.id ?? input.workItemId
    }
  }));
  const shape = cleanObject({
    ...sessionBase,
    sessionId,
    handoffMessage,
    commitment
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    fingerprint
  }) as unknown as DelegatedWorkSession;
}

export function createDelegatedWorkSessionFromSubagentSession(
  record: SubagentSessionRecord,
  options: CreateDelegatedWorkSessionFromSubagentSessionOptions = {}
): DelegatedWorkSession {
  const terminal = isTerminalSubagentSessionStatus(record.status);
  const transcriptRefs = terminal
    ? [`omega://subagent-sessions/${record.id}/replay`]
    : [];
  const planId = options.plan?.planId ?? options.planId ?? metadataString(record.metadata, "planId");
  const workItemId = options.workItemId ?? metadataString(record.metadata, "workItemId");
  const evidenceRefs = uniqueStrings([
    `omega://subagent-sessions/${record.id}`,
    ...transcriptRefs,
    ...(options.evidenceRefs ?? []),
    ...(options.proofReceiptRefs ?? []),
    ...(options.patchRefs ?? []),
    ...(options.artifactRefs ?? [])
  ]);
  return createDelegatedWorkSession({
    sessionId: `delegated-work-${record.id}`,
    createdAt: record.createdAt,
    updatedAt: record.endedAt ?? record.updatedAt,
    status: delegatedWorkStatusFromSubagentStatus(record.status),
    objective: record.task,
    ...(options.plan !== undefined ? { plan: options.plan } : {}),
    ...(planId !== undefined ? { planId } : {}),
    ...(workItemId !== undefined ? { workItemId } : {}),
    integrator: options.integrator ?? subagentIntegratorEndpoint(record),
    worker: options.worker ?? subagentWorkerEndpoint(record),
    ...(options.reviewer !== undefined ? { reviewer: options.reviewer } : {}),
    runtime: {
      kind: delegatedRuntimeKindFromSubagentRuntime(record.runtime),
      profileId: record.profileId,
      profileName: record.profileName,
      subagentSessionId: record.id,
      ...(record.supervisorProcessId !== undefined ? { processId: record.supervisorProcessId } : {}),
      metadata: cleanObject({
        subagentRuntime: record.runtime,
        subagentSupervisorId: record.supervisorId,
        ...(record.parent !== undefined ? { parent: record.parent } : {}),
        ...(record.memoryScope !== undefined ? { memoryScope: record.memoryScope } : {})
      })
    },
    ...(options.contextLeaseIds !== undefined ? { contextLeaseIds: options.contextLeaseIds } : {}),
    ...(options.worktreeLeases !== undefined ? { worktreeLeases: options.worktreeLeases } : {}),
    ...(options.worktreeLeaseIds !== undefined ? { worktreeLeaseIds: options.worktreeLeaseIds } : {}),
    transcriptRefs,
    artifactRefs: uniqueStrings([`omega://subagent-sessions/${record.id}`, ...(options.artifactRefs ?? [])]),
    proofReceiptRefs: uniqueStrings(options.proofReceiptRefs ?? []),
    ...(options.patchRefs !== undefined ? { patchRefs: options.patchRefs } : {}),
    evidenceRefs,
    budget: { maxDurationMs: record.budget.maxDurationMs },
    metadata: cleanObject({
      ...(options.metadata ?? {}),
      subagentSessionId: record.id,
      subagentStatus: record.status,
      subagentProfileId: record.profileId,
      subagentProfileName: record.profileName,
      subagentRuntime: record.runtime,
      subagentSupervisorId: record.supervisorId,
      ...(record.parent !== undefined ? { parent: record.parent } : {}),
      ...(record.memoryScope !== undefined ? { memoryScope: record.memoryScope } : {}),
      ...(record.result !== undefined ? {
        subagentResult: {
          id: record.result.id,
          status: record.result.status,
          startedAt: record.result.startedAt,
          endedAt: record.result.endedAt,
          durationMs: record.result.durationMs,
          exitCode: record.result.exitCode,
          timedOut: record.result.timedOut,
          cancelled: record.result.cancelled,
          stdoutBytes: record.result.evidence.stdoutBytes,
          stderrBytes: record.result.evidence.stderrBytes,
          summary: record.result.summary
        }
      } : {}),
      ...(record.error !== undefined ? { subagentError: record.error } : {})
    })
  });
}

export function createDelegatedWorkSessionEvents(session: DelegatedWorkSession): readonly AgentInteractionEvent[] {
  const events: AgentInteractionEvent[] = [
    createAgentInteractionEvent("agent.task.delegated", {
      id: `evt_${sanitizeId(session.sessionId)}_task_delegated`,
      timestamp: session.createdAt,
      task: session.task,
      metadata: eventMetadata(session, "delegate")
    }),
    createAgentInteractionEvent("agent.message.sent", {
      id: `evt_${sanitizeId(session.sessionId)}_handoff`,
      timestamp: session.handoffMessage.timestamp,
      message: session.handoffMessage,
      metadata: eventMetadata(session, "delegate")
    }),
    createAgentInteractionEvent("agent.commitment.updated", {
      id: `evt_${sanitizeId(session.sessionId)}_commitment`,
      timestamp: session.commitment.createdAt,
      commitment: session.commitment,
      metadata: eventMetadata(session, "synchronize")
    })
  ];
  if (isTerminalSessionStatus(session.status)) {
    events.push(createAgentInteractionEvent("agent.task.completed", {
      id: `evt_${sanitizeId(session.sessionId)}_task_completed`,
      timestamp: session.updatedAt,
      task: cleanObject({
        ...session.task,
        status: agentTaskStatusFromSession(session.status),
        updatedAt: session.updatedAt,
        metadata: cleanObject({
          ...session.task.metadata,
          protocol: OMEGA_DELEGATED_WORK_SESSION_PROTOCOL,
          sessionId: session.sessionId,
          evidenceRefs: session.evidenceRefs
        })
      }) as unknown as AgentTask,
      metadata: eventMetadata(session, "complete")
    }));
    events.push(createAgentInteractionEvent("agent.commitment.updated", {
      id: `evt_${sanitizeId(session.sessionId)}_commitment_closed`,
      timestamp: session.updatedAt,
      commitment: cleanObject({
        ...session.commitment,
        status: commitmentStatusFromSession(session.status),
        evidenceRefs: uniqueStrings([...(session.commitment.evidenceRefs ?? []), ...session.evidenceRefs]),
        updatedAt: session.updatedAt,
        metadata: cleanObject({
          ...session.commitment.metadata,
          protocol: OMEGA_DELEGATED_WORK_SESSION_PROTOCOL,
          sessionId: session.sessionId
        })
      }) as unknown as AgentCommitment,
      metadata: eventMetadata(session, "complete")
    }));
  }
  return events;
}

/**
 * Record a code review of a delegated-work session.
 *
 * With no explicit `status`, the status is derived from the evidence: "changes_requested" when there
 * is a blocking finding, a failed command, or a required change, else "approved". A reviewed session
 * that ENDED unsuccessfully (`failed`, `timed_out` or `cancelled`) is itself such evidence: it adds the
 * required change `worker session <id> ended <status>`, so a review with no findings cannot approve a
 * worker that broke. An explicit `status` is the reviewer's decision and is used as given.
 */
export function createOmegaCodeReviewReceipt(input: CreateOmegaCodeReviewReceiptInput): OmegaCodeReviewReceipt {
  const reviewedAt = input.reviewedAt ?? nowIso();
  const reviewer = agentReference(input.reviewer ?? input.session.reviewer ?? input.session.integrator);
  const findings = normalizeFindings(input.findings ?? []);
  const commands = normalizeCommands(input.commands ?? []);
  const blockingFindings = findings.filter((finding) => finding.severity === "blocking").length;
  const failedCommands = commands.filter((command) => command.status === "failed").length;
  const sessionEndedUnsuccessfully = input.status === undefined &&
    isTerminalSessionStatus(input.session.status) &&
    input.session.status !== "succeeded";
  const requiredChanges = uniqueStrings([
    ...(input.requiredChanges ?? findings
      .filter((finding) => finding.severity === "blocking")
      .map((finding) => finding.summary)),
    ...(sessionEndedUnsuccessfully
      ? [`worker session ${input.session.sessionId} ended ${input.session.status}`]
      : [])
  ]);
  const status = input.status ?? reviewStatusFromEvidence(blockingFindings, failedCommands, requiredChanges);
  const risk = input.risk ?? reviewRiskFromEvidence(findings, failedCommands);
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    ...findings.flatMap((finding) => finding.evidenceRefs),
    ...commands.flatMap((command) => command.artifactRefs)
  ]);
  const summary = optionalText(input.summary) ?? reviewSummary(status, findings, commands);
  const shape = cleanObject({
    protocol: OMEGA_CODE_REVIEW_RECEIPT_PROTOCOL,
    reviewedAt,
    sessionId: input.session.sessionId,
    planId: input.session.planId,
    workItemId: input.session.workItemId,
    reviewer,
    implementer: input.session.worker,
    status,
    risk,
    findings,
    // Auto-carry the reviewed session's captured patch refs so a review reasons
    // over the worker's actual code changes, not just prose + exit codes.
    patchRefs: uniqueStrings([...(input.patchRefs ?? []), ...(input.session.patchRefs ?? [])]),
    artifactRefs: uniqueStrings(input.artifactRefs ?? input.session.artifactRefs),
    proofReceiptRefs: uniqueStrings(input.proofReceiptRefs ?? input.session.proofReceiptRefs),
    requiredChanges,
    commands,
    evidenceRefs,
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    receiptId: input.receiptId ?? `code-review-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaCodeReviewReceipt;
}

export function createOmegaMergeReconciliationReceipt(input: CreateOmegaMergeReconciliationReceiptInput): OmegaMergeReconciliationReceipt {
  const reconciledAt = input.reconciledAt ?? nowIso();
  const commands = normalizeCommands(input.commands ?? []);
  const sessionIds = uniqueStrings([
    ...(input.sessionIds ?? []),
    ...(input.sessions?.map((session) => session.sessionId) ?? [])
  ]);
  const reviewReceiptIds = uniqueStrings([
    ...(input.reviewReceiptIds ?? []),
    ...(input.reviews?.map((review) => review.receiptId) ?? [])
  ]);
  const planIds = uniqueStrings([
    ...(input.sessions?.flatMap((session) => session.planId !== undefined ? [session.planId] : []) ?? []),
    ...(input.reviews?.flatMap((review) => review.planId !== undefined ? [review.planId] : []) ?? [])
  ]);
  const workItemIds = uniqueStrings([
    ...(input.sessions?.flatMap((session) => session.workItemId !== undefined ? [session.workItemId] : []) ?? []),
    ...(input.reviews?.flatMap((review) => review.workItemId !== undefined ? [review.workItemId] : []) ?? [])
  ]);
  const metadata = cleanObject({
    ...(planIds.length > 0 ? { planIds } : {}),
    ...(workItemIds.length > 0 ? { workItemIds } : {}),
    ...(input.metadata ?? {})
  });
  const acceptedArtifactRefs = uniqueStrings(input.acceptedArtifactRefs ?? []);
  const rejectedArtifactRefs = uniqueStrings(input.rejectedArtifactRefs ?? []);
  const rewrittenArtifactRefs = uniqueStrings(input.rewrittenArtifactRefs ?? []);
  const failedCommands = commands.filter((command) => command.status === "failed").length;
  const blockingReviews = (input.reviews ?? []).filter((review) => review.status === "changes_requested" || review.status === "rejected").length;
  const carriedPatchRefs = uniqueStrings([
    ...(input.sessions?.flatMap((session) => session.patchRefs) ?? []),
    ...(input.reviews?.flatMap((review) => review.patchRefs) ?? [])
  ]);
  const hasExplicitPatchDisposition = input.acceptedPatchRefs !== undefined ||
    input.rejectedPatchRefs !== undefined ||
    input.rewrittenPatchRefs !== undefined;
  const shouldRejectCarriedPatches = input.status === "blocked" ||
    input.status === "rejected" ||
    failedCommands > 0 ||
    blockingReviews > 0;
  const acceptedPatchRefs = uniqueStrings(hasExplicitPatchDisposition
    ? input.acceptedPatchRefs ?? []
    : shouldRejectCarriedPatches ? [] : carriedPatchRefs);
  const rejectedPatchRefs = uniqueStrings(hasExplicitPatchDisposition
    ? input.rejectedPatchRefs ?? []
    : shouldRejectCarriedPatches ? carriedPatchRefs : []);
  const rewrittenPatchRefs = uniqueStrings(input.rewrittenPatchRefs ?? []);
  const status = input.status ?? mergeStatusFromEvidence({
    accepted: acceptedArtifactRefs.length + acceptedPatchRefs.length,
    rejected: rejectedArtifactRefs.length + rejectedPatchRefs.length,
    rewritten: rewrittenArtifactRefs.length + rewrittenPatchRefs.length,
    failedCommands,
    blockingReviews
  });
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    ...acceptedArtifactRefs,
    ...acceptedPatchRefs,
    ...rejectedPatchRefs,
    ...rewrittenPatchRefs,
    ...(input.proofReceiptRefs ?? []),
    ...commands.flatMap((command) => command.artifactRefs),
    ...(input.reviews?.flatMap((review) => review.evidenceRefs) ?? [])
  ]);
  const summary = optionalText(input.summary) ?? mergeSummary({
    status,
    sessionIds,
    acceptedArtifactRefs,
    rejectedArtifactRefs,
    acceptedPatchRefs,
    rejectedPatchRefs,
    failedCommands,
    blockingReviews
  });
  const shape = cleanObject({
    protocol: OMEGA_MERGE_RECONCILIATION_RECEIPT_PROTOCOL,
    reconciledAt,
    integrator: agentReference(input.integrator),
    status,
    sessionIds,
    reviewReceiptIds,
    acceptedArtifactRefs,
    rejectedArtifactRefs,
    rewrittenArtifactRefs,
    acceptedPatchRefs,
    rejectedPatchRefs,
    rewrittenPatchRefs,
    proofReceiptRefs: uniqueStrings(input.proofReceiptRefs ?? []),
    commands,
    rollbackRefs: uniqueStrings(input.rollbackRefs ?? []),
    followUpWorkItemIds: uniqueStrings(input.followUpWorkItemIds ?? []),
    evidenceRefs,
    summary,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    receiptId: input.receiptId ?? `merge-reconciliation-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaMergeReconciliationReceipt;
}

export function createOmegaRestCycleConsolidation(input: CreateOmegaRestCycleConsolidationInput): OmegaRestCycleConsolidation {
  const consolidatedAt = input.consolidatedAt ?? nowIso();
  const sessionIds = uniqueStrings([
    ...(input.sessionIds ?? []),
    ...(input.sessions?.map((session) => session.sessionId) ?? [])
  ]);
  const reviewReceiptIds = uniqueStrings([
    ...(input.reviewReceiptIds ?? []),
    ...(input.reviews?.map((review) => review.receiptId) ?? [])
  ]);
  const mergeReceiptIds = uniqueStrings([
    ...(input.mergeReceiptIds ?? []),
    ...(input.merges?.map((merge) => merge.receiptId) ?? [])
  ]);
  const planIds = uniqueStrings([
    ...(input.sessions?.flatMap((session) => session.planId !== undefined ? [session.planId] : []) ?? []),
    ...(input.reviews?.flatMap((review) => review.planId !== undefined ? [review.planId] : []) ?? []),
    ...(input.merges?.flatMap((merge) => metadataStringList(merge.metadata, "planId", "planIds")) ?? [])
  ]);
  const workItemIds = uniqueStrings([
    ...(input.sessions?.flatMap((session) => session.workItemId !== undefined ? [session.workItemId] : []) ?? []),
    ...(input.reviews?.flatMap((review) => review.workItemId !== undefined ? [review.workItemId] : []) ?? []),
    ...(input.merges?.flatMap((merge) => metadataStringList(merge.metadata, "workItemId", "workItemIds")) ?? [])
  ]);
  const metadata = cleanObject({
    ...(planIds.length > 0 ? { planIds } : {}),
    ...(workItemIds.length > 0 ? { workItemIds } : {}),
    ...(input.metadata ?? {})
  });
  const archivedTranscriptRefs = uniqueStrings(input.archivedTranscriptRefs ?? input.sessions?.flatMap((session) => session.transcriptRefs) ?? []);
  const discoveryRefs = uniqueStrings(input.discoveryRefs ?? []);
  const learningArtifactRefs = uniqueStrings(input.learningArtifactRefs ?? []);
  const memoryRefs = uniqueStrings(input.memoryRefs ?? []);
  const contextPackRefs = uniqueStrings(input.contextPackRefs ?? []);
  const blockedMerges = (input.merges ?? []).filter((merge) => merge.status === "blocked").length;
  const status = input.status ?? restStatusFromEvidence({
    blockedMerges,
    archivedTranscripts: archivedTranscriptRefs.length,
    learningArtifacts: learningArtifactRefs.length,
    memoryRefs: memoryRefs.length,
    contextPackRefs: contextPackRefs.length,
    discoveryRefs: discoveryRefs.length
  });
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    ...archivedTranscriptRefs,
    ...discoveryRefs,
    ...learningArtifactRefs,
    ...memoryRefs,
    ...contextPackRefs,
    ...(input.merges?.flatMap((merge) => merge.evidenceRefs) ?? [])
  ]);
  const summary = optionalText(input.summary) ?? restSummary(status, sessionIds, archivedTranscriptRefs, learningArtifactRefs, memoryRefs);
  const shape = cleanObject({
    protocol: OMEGA_REST_CYCLE_CONSOLIDATION_PROTOCOL,
    consolidatedAt,
    status,
    sessionIds,
    reviewReceiptIds,
    mergeReceiptIds,
    archivedTranscriptRefs,
    discoveryRefs,
    learningArtifactRefs,
    memoryRefs,
    contextPackRefs,
    retiredTacticRefs: uniqueStrings(input.retiredTacticRefs ?? []),
    nextWorkItemIds: uniqueStrings(input.nextWorkItemIds ?? []),
    evidenceRefs,
    summary,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject({
    ...shape,
    receiptId: input.receiptId ?? `rest-cycle-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaRestCycleConsolidation;
}

export function createOmegaDelegatedWorkOrder(input: CreateOmegaDelegatedWorkOrderInput): OmegaDelegatedWorkOrder {
  const createdAt = input.createdAt ?? nowIso();
  const lane = normalizedWorkOrderText(input.lane);
  const objective = normalizedWorkOrderText(input.objective);
  const writeScope = normalizedWorkOrderList(input.writeScope);
  const forbiddenScope = normalizedWorkOrderList(input.forbiddenScope);
  const evidenceInputs = normalizedWorkOrderList(input.evidenceInputs);
  const verificationCommand = normalizedWorkOrderText(input.verificationCommand);
  const handoffFormat = normalizedWorkOrderText(input.handoffFormat);
  const mergeGate = normalizedWorkOrderText(input.mergeGate);
  const unknownFields = workOrderUnknownFields({
    lane,
    objective,
    writeScope,
    forbiddenScope,
    evidenceInputs,
    verificationCommand,
    handoffFormat,
    mergeGate
  });
  const shape = cleanObject({
    protocol: OMEGA_DELEGATED_WORK_ORDER_PROTOCOL,
    createdAt,
    status: unknownFields.length > 0 ? "blocked" : "ready",
    lane,
    objective,
    writeScope,
    forbiddenScope,
    evidenceInputs,
    verificationCommand,
    handoffFormat,
    mergeGate,
    mergeBlocked: unknownFields.length > 0,
    unknownFields,
    evidenceRefs: uniqueStrings(input.evidenceRefs ?? []),
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    workOrderId: optionalText(input.workOrderId) ?? `work-order-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaDelegatedWorkOrder;
}

export function createOmegaDelegatedWorkDispatchPlan(input: CreateOmegaDelegatedWorkDispatchPlanInput): OmegaDelegatedWorkDispatchPlan {
  if (input.workItems.length === 0) {
    throw new Error("Delegated-work dispatch plan requires at least one work item.");
  }
  const createdAt = input.createdAt ?? nowIso();
  const objective = optionalText(input.objective) ?? "Coordinate delegated work dispatch plan.";
  const seed = cleanObject({
    objective,
    sessionId: optionalText(input.sessionId),
    workItems: input.workItems.map((item) => cleanObject({
      id: optionalText(item.workItemId) ?? optionalText(item.id),
      content: item.content,
      to: item.to !== undefined ? agentReference(item.to) : undefined
    }))
  });
  const planId = optionalText(input.planId) ?? `dispatch-plan-${stableFingerprint(seed as unknown as JsonValue).slice(0, 16)}`;
  const sessionId = optionalText(input.sessionId) ?? `dispatch_${sanitizeDispatchId(planId)}`;
  const threadId = optionalText(input.threadId) ?? `thread_${sanitizeDispatchId(planId)}`;
  const from = agentReference(input.from ?? { id: "agent:main", kind: "agent" });
  const itemContext = cleanObject({
    planId,
    sessionId,
    threadId,
    ...(optionalText(input.conversationId) !== undefined ? { conversationId: optionalText(input.conversationId) } : {}),
    createdAt,
    from,
    ...(input.to !== undefined ? { defaultTo: input.to } : {})
  }) as unknown as Parameters<typeof normalizeDispatchPlanItems>[1];
  const workItems = normalizeDispatchPlanItems(input.workItems, itemContext);
  const participants = normalizeDispatchPlanParticipants(input.participants ?? [], from, workItems);
  const shape = cleanObject({
    protocol: OMEGA_DELEGATED_WORK_DISPATCH_PLAN_PROTOCOL,
    planId,
    createdAt,
    updatedAt: input.updatedAt ?? createdAt,
    status: input.status ?? "ready",
    sessionId,
    objective,
    from,
    conversationId: optionalText(input.conversationId),
    taskId: optionalText(input.taskId),
    traceId: optionalText(input.traceId),
    threadId,
    participants,
    policy: input.policy,
    workItems,
    evidenceRefs: uniqueStrings(input.evidenceRefs ?? []),
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    fingerprint
  }) as unknown as OmegaDelegatedWorkDispatchPlan;
}

export function parseOmegaDelegatedWorkDispatchPlan(
  value: unknown,
  options: ParseOmegaDelegatedWorkDispatchPlanOptions = {}
): OmegaDelegatedWorkDispatchPlan {
  if (!isJsonObject(value)) {
    throw new Error("Delegated-work dispatch plan must be a JSON object.");
  }
  if (typeof value.protocol === "string" && value.protocol !== OMEGA_DELEGATED_WORK_DISPATCH_PLAN_PROTOCOL) {
    throw new Error(`Unsupported delegated-work dispatch plan protocol: ${value.protocol}`);
  }
  const metadata = cleanObject({
    ...dispatchPlanObject(value.metadata),
    ...(optionalText(options.sourceRef) !== undefined ? { sourceRef: optionalText(options.sourceRef) } : {}),
    ...(options.metadata ?? {})
  });
  return createOmegaDelegatedWorkDispatchPlan(cleanObject({
    planId: optionalText(options.planId) ??
      dispatchPlanString(value.planId) ??
      dispatchPlanString(value.id),
    sessionId: optionalText(options.sessionId) ?? dispatchPlanString(value.sessionId),
    objective: optionalText(options.objective) ??
      dispatchPlanString(value.objective) ??
      dispatchPlanString(value.mission) ??
      dispatchPlanString(value.goal),
    createdAt: optionalText(options.createdAt) ?? dispatchPlanString(value.createdAt),
    updatedAt: optionalText(options.updatedAt) ?? dispatchPlanString(value.updatedAt),
    status: dispatchPlanStatusFromValue(value.status),
    conversationId: optionalText(options.conversationId) ?? dispatchPlanString(value.conversationId),
    taskId: optionalText(options.taskId) ?? dispatchPlanString(value.taskId),
    traceId: optionalText(options.traceId) ?? dispatchPlanString(value.traceId),
    threadId: optionalText(options.threadId) ?? dispatchPlanString(value.threadId),
    from: dispatchPlanFromReference(value, options),
    to: dispatchPlanToReference(value, undefined, options),
    participants: dispatchPlanParticipantsFromJson(value.participants),
    policy: dispatchPlanObject(value.policy) as AgentMailboxSessionPolicy | undefined,
    workItems: dispatchPlanItemsFromJson(value, options),
    evidenceRefs: uniqueStrings([
      ...(options.evidenceRefs ?? []),
      ...dispatchPlanStringList(value.evidenceRefs),
      ...dispatchPlanStringList(value.evidenceRef)
    ]),
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined
  }) as unknown as CreateOmegaDelegatedWorkDispatchPlanInput);
}

export function omegaDelegatedWorkDispatchPlanToMailboxInputs(
  plan: OmegaDelegatedWorkDispatchPlan
): OmegaDelegatedWorkDispatchMailboxInputs {
  const sessionMetadata = cleanObject({
    ...(plan.metadata ?? {}),
    protocol: OMEGA_DELEGATED_WORK_DISPATCH_PLAN_PROTOCOL,
    dispatchPlanId: plan.planId,
    dispatchPlanFingerprint: plan.fingerprint,
    surface: "delegated-work-dispatch-plan"
  });
  return {
    session: cleanObject({
      id: plan.sessionId,
      objective: plan.objective,
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
      conversationId: plan.conversationId,
      taskId: plan.taskId,
      traceId: plan.traceId,
      participants: plan.participants.map((participant) => cleanObject({
        endpoint: participant.endpoint,
        role: participant.role,
        required: participant.required,
        capabilities: participant.capabilities,
        metadata: participant.metadata
      })),
      policy: plan.policy,
      evidenceRefs: plan.evidenceRefs,
      metadata: sessionMetadata
    }) as unknown as CreateAgentMailboxSessionInput,
    deliveries: plan.workItems.map((item, index) => {
      const messageMetadata = cleanObject({
        ...(item.metadata ?? {}),
        protocol: OMEGA_DELEGATED_WORK_DISPATCH_PLAN_PROTOCOL,
        dispatchPlanId: plan.planId,
        dispatchPlanFingerprint: plan.fingerprint,
        dispatchIndex: index + 1,
        workItemId: item.workItemId
      });
      return cleanObject({
        id: item.deliveryId,
        sessionId: plan.sessionId,
        message: {
          id: item.messageId,
          conversationId: item.conversationId ?? plan.conversationId,
          taskId: item.workItemId,
          from: item.from,
          to: item.to,
          intent: item.intent,
          content: item.content,
          timestamp: item.createdAt,
          contextRefs: item.contextRefs,
          memoryRefs: item.memoryRefs,
          artifactRefs: item.artifactRefs,
          traceRefs: item.traceRefs,
          metadata: messageMetadata
        },
        createdAt: item.createdAt,
        updatedAt: item.createdAt,
        availableAt: item.availableAt,
        expiresAt: item.expiresAt,
        threadId: item.threadId,
        requiresAck: item.requiresAck,
        expectedResponseBy: item.expectedResponseBy,
        evidenceRefs: uniqueStrings([...plan.evidenceRefs, ...item.evidenceRefs]),
        metadata: cleanObject({
          protocol: OMEGA_DELEGATED_WORK_DISPATCH_PLAN_PROTOCOL,
          dispatchPlanId: plan.planId,
          dispatchPlanFingerprint: plan.fingerprint,
          dispatchIndex: index + 1,
          workItemId: item.workItemId,
          workerId: item.to.id,
          surface: "delegated-work-dispatch-plan"
        })
      }) as unknown as CreateAgentMailboxDeliveryInput;
    })
  };
}

export function omegaDelegatedWorkDispatchPlanToJson(plan: OmegaDelegatedWorkDispatchPlan): JsonObject {
  return cleanObject(plan);
}

export function omegaDelegatedWorkOrderToJson(workOrder: OmegaDelegatedWorkOrder): JsonObject {
  return cleanObject(workOrder);
}

export function createOmegaDelegatedWorkDispatchRunReceipt(
  input: CreateOmegaDelegatedWorkDispatchRunReceiptInput
): OmegaDelegatedWorkDispatchRunReceipt {
  const createdAt = input.createdAt ?? input.endedAt ?? nowIso();
  const workers = normalizeDispatchRunWorkers(input.workers ?? []);
  const deliveryIds = uniqueStrings([
    ...(input.deliveryIds ?? []),
    ...workers.flatMap((worker) => worker.deliveryIds)
  ]);
  const delegatedWorkRecordIds = uniqueStrings([
    ...(input.delegatedWorkRecordIds ?? []),
    ...workers.flatMap((worker) => worker.delegatedWorkRecordIds)
  ]);
  const dispatched = positiveInt(input.dispatched, deliveryIds.length);
  const processed = positiveInt(input.processed, delegatedWorkRecordIds.length);
  const acknowledged = positiveInt(input.acknowledged, processed);
  const pending = positiveInt(input.pending, Math.max(0, dispatched - acknowledged));
  const failed = positiveInt(input.failed, workers.filter((worker) => worker.status === "failed").length);
  const status = input.status ?? dispatchRunStatus({ dispatched, processed, acknowledged, pending, failed });
  const evidenceRefs = uniqueStrings([
    ...(input.dispatchPlanRecordRef !== undefined ? [input.dispatchPlanRecordRef] : []),
    ...(input.evidenceRefs ?? []),
    ...workers.flatMap((worker) => worker.evidenceRefs),
    ...delegatedWorkRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`)
  ]);
  const summary = optionalText(input.summary) ?? dispatchRunSummary(status, dispatched, processed, acknowledged, pending, failed, workers.length);
  const shape = cleanObject({
    protocol: OMEGA_DELEGATED_WORK_DISPATCH_RUN_PROTOCOL,
    createdAt,
    startedAt: optionalText(input.startedAt),
    endedAt: optionalText(input.endedAt),
    status,
    planId: input.planId,
    sessionId: input.sessionId,
    dispatchPlanRecordId: optionalText(input.dispatchPlanRecordId),
    dispatchPlanRecordRef: optionalText(input.dispatchPlanRecordRef),
    deliveryIds,
    delegatedWorkRecordIds,
    workers,
    dispatched,
    processed,
    acknowledged,
    pending,
    failed,
    evidenceRefs,
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    receiptId: input.receiptId ?? `dispatch-run-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaDelegatedWorkDispatchRunReceipt;
}

export function omegaDelegatedWorkDispatchRunReceiptToJson(receipt: OmegaDelegatedWorkDispatchRunReceipt): JsonObject {
  return cleanObject(receipt);
}

export function createOmegaDelegatedWorkerSupervisorPoolReceipt(
  input: CreateOmegaDelegatedWorkerSupervisorPoolReceiptInput
): OmegaDelegatedWorkerSupervisorPoolReceipt {
  const createdAt = input.createdAt ?? input.windowEndedAt ?? nowIso();
  const workers = normalizeSupervisorPoolWorkers(input.workers);
  const deliveryIds = uniqueStrings([
    ...(input.deliveryIds ?? []),
    ...workers.flatMap((worker) => worker.deliveryIds)
  ]);
  const retryDeliveryIds = uniqueStrings([
    ...(input.retryDeliveryIds ?? []),
    ...workers.flatMap((worker) => worker.retryDeliveryIds)
  ]);
  const delegatedWorkRecordIds = uniqueStrings([
    ...(input.delegatedWorkRecordIds ?? []),
    ...workers.flatMap((worker) => worker.delegatedWorkRecordIds)
  ]);
  const workerConcurrency = positiveInt(input.workerConcurrency, workers.length);
  const metrics = supervisorPoolMetrics(workers, deliveryIds.length, retryDeliveryIds.length, workerConcurrency);
  const status = input.status ?? supervisorPoolStatus(metrics);
  const evidenceRefs = uniqueStrings([
    ...(input.dispatchPlanRecordRef !== undefined ? [input.dispatchPlanRecordRef] : []),
    ...(input.dispatchRunRecordRef !== undefined ? [input.dispatchRunRecordRef] : []),
    ...(input.evidenceRefs ?? []),
    ...workers.flatMap((worker) => worker.evidenceRefs),
    ...delegatedWorkRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`)
  ]);
  const poolId = optionalText(input.poolId) ?? input.sessionId ?? "delegated-worker-supervisor-pool";
  const summary = optionalText(input.summary) ?? supervisorPoolSummary(status, metrics, poolId);
  const shape = cleanObject({
    protocol: OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_PROTOCOL,
    poolId,
    createdAt,
    windowStartedAt: optionalText(input.windowStartedAt),
    windowEndedAt: optionalText(input.windowEndedAt),
    status,
    supervisor: agentReference(input.supervisor ?? { id: "agent:main", kind: "agent" }),
    planId: optionalText(input.planId),
    sessionId: optionalText(input.sessionId),
    dispatchPlanRecordId: optionalText(input.dispatchPlanRecordId),
    dispatchPlanRecordRef: optionalText(input.dispatchPlanRecordRef),
    dispatchRunRecordId: optionalText(input.dispatchRunRecordId),
    dispatchRunRecordRef: optionalText(input.dispatchRunRecordRef),
    workerExecutionMode: input.workerExecutionMode ?? (workerConcurrency > 1 ? "parallel" : "sequential"),
    workerConcurrency,
    workers,
    deliveryIds,
    retryDeliveryIds,
    delegatedWorkRecordIds,
    metrics,
    evidenceRefs,
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    receiptId: input.receiptId ?? `worker-supervisor-pool-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaDelegatedWorkerSupervisorPoolReceipt;
}

export function omegaDelegatedWorkerSupervisorPoolReceiptToJson(receipt: OmegaDelegatedWorkerSupervisorPoolReceipt): JsonObject {
  return cleanObject(receipt);
}

export function evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(
  receipt: OmegaDelegatedWorkerSupervisorPoolReceipt,
  options: EvaluateOmegaDelegatedWorkerSupervisorPoolReceiptOptions = {}
): OmegaDelegatedWorkerSupervisorPoolEval {
  const evaluatedAt = options.evaluatedAt ?? nowIso();
  const metrics = supervisorPoolEvalMetrics(receipt);
  const evidenceRefs = uniqueStrings([
    ...(options.supervisorPoolRecordRef !== undefined ? [options.supervisorPoolRecordRef] : []),
    ...receipt.evidenceRefs,
    ...(options.evidenceRefs ?? [])
  ]);
  const findings = supervisorPoolEvalFindings(receipt, metrics, options.minimumScore);
  const score = supervisorPoolEvalScore(metrics);
  const status = supervisorPoolEvalStatus(score, findings);
  const summary = `${status}: score ${score.toFixed(3)} for worker supervisor pool ${receipt.poolId}; completion ${(metrics.completionRate * 100).toFixed(1)}%, acknowledgements ${(metrics.acknowledgementRate * 100).toFixed(1)}%, retries ${metrics.retried}.`;
  const shape = cleanObject({
    protocol: OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_EVAL_PROTOCOL,
    evaluatedAt,
    status,
    score,
    receiptId: receipt.receiptId,
    poolId: receipt.poolId,
    planId: receipt.planId,
    sessionId: receipt.sessionId,
    supervisorPoolRecordId: optionalText(options.supervisorPoolRecordId),
    supervisorPoolRecordRef: optionalText(options.supervisorPoolRecordRef),
    metrics,
    findings,
    evidenceRefs,
    summary,
    metadata: cleanObject({
      workerExecutor: metadataString(receipt.metadata, "workerExecutor"),
      ...(options.metadata ?? {})
    })
  });
  // Content-addressed: evaluatedAt is record identity, not an evaluated input or a scored
  // field, so it stays on the record but is kept out of the fingerprint. Two identical-input
  // evals must fingerprint the same for the artifact store to cache and re-save them.
  const fingerprint = delegatedWorkEvalContentFingerprint(shape);
  return cleanObject({
    ...shape,
    evalId: options.evalId ?? `worker-supervisor-pool-eval-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaDelegatedWorkerSupervisorPoolEval;
}

export function omegaDelegatedWorkerSupervisorPoolEvalToJson(evalReceipt: OmegaDelegatedWorkerSupervisorPoolEval): JsonObject {
  return cleanObject(evalReceipt);
}

export function createOmegaInteractiveWorkerSessionFromMailboxSnapshot(
  snapshot: AgentMailboxSnapshot,
  options: CreateOmegaInteractiveWorkerSessionFromMailboxSnapshotOptions = {}
): OmegaInteractiveWorkerSession {
  const createdAt = options.createdAt ?? snapshot.session.createdAt;
  const capturedAt = options.capturedAt ?? snapshot.generatedAt;
  const supervisor = interactiveWorkerSupervisor(snapshot.session, options.supervisor);
  const workers = interactiveWorkerParticipants(snapshot.session, "worker", options.workers, supervisor);
  const reviewers = interactiveWorkerParticipants(snapshot.session, "reviewer", options.reviewers, supervisor);
  const turns = normalizeInteractiveWorkerTurns(snapshot.deliveries, supervisor, workers);
  const responderPolicies = interactiveWorkerResponderPolicyObservations(turns);
  const metrics = interactiveWorkerSessionMetrics(turns);
  const status = options.status ?? interactiveWorkerSessionStatus(metrics, workers.length);
  const planId = optionalText(options.planId) ?? metadataString(snapshot.session.metadata, "planId");
  const workItemId = optionalText(options.workItemId) ?? metadataString(snapshot.session.metadata, "workItemId");
  const evidenceRefs = uniqueStrings([
    `omega://agent-mailbox-sessions/${snapshot.session.id}`,
    ...snapshot.session.evidenceRefs,
    ...snapshot.deliveries.map((delivery) => `omega://agent-mailbox-deliveries/${delivery.id}`),
    ...snapshot.deliveries.flatMap((delivery) => delivery.evidenceRefs),
    ...turns.flatMap((turn) => turn.evidenceRefs),
    ...(options.evidenceRefs ?? [])
  ]);
  const artifactRefs = uniqueStrings([
    ...turns.flatMap((turn) => turn.artifactRefs),
    ...(options.artifactRefs ?? [])
  ]);
  const summary = optionalText(options.summary) ?? interactiveWorkerSessionSummary(status, metrics, snapshot.session.id, workers.length);
  const shape = cleanObject({
    protocol: OMEGA_INTERACTIVE_WORKER_SESSION_PROTOCOL,
    createdAt,
    capturedAt,
    status,
    sessionId: snapshot.session.id,
    mailboxSessionId: snapshot.session.id,
    objective: snapshot.session.objective,
    supervisor,
    workers,
    reviewers,
    planId,
    workItemId,
    turns,
    responderPolicies,
    metrics,
    evidenceRefs,
    artifactRefs,
    summary,
    metadata: cleanObject({
      ...(snapshot.session.metadata ?? {}),
      ...(options.metadata ?? {}),
      mailboxProtocol: snapshot.session.protocol,
      mailboxSnapshotId: snapshot.id
    })
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    receiptId: options.receiptId ?? `interactive-worker-session-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaInteractiveWorkerSession;
}

export function omegaInteractiveWorkerSessionToJson(session: OmegaInteractiveWorkerSession): JsonObject {
  return cleanObject(session);
}

export function evaluateOmegaInteractiveWorkerSession(
  session: OmegaInteractiveWorkerSession,
  options: EvaluateOmegaInteractiveWorkerSessionOptions = {}
): OmegaInteractiveWorkerSessionEval {
  const evaluatedAt = options.evaluatedAt ?? nowIso();
  const score = interactiveWorkerSessionScore(session.metrics);
  const metrics = cleanObject({
    ...session.metrics,
    score
  }) as unknown as OmegaInteractiveWorkerSessionEvalMetrics;
  const evidenceRefs = uniqueStrings([
    ...(options.interactiveSessionRecordRef !== undefined ? [options.interactiveSessionRecordRef] : []),
    ...session.evidenceRefs,
    ...(options.evidenceRefs ?? [])
  ]);
  const findings = interactiveWorkerSessionEvalFindings(session, options.minimumScore, evidenceRefs);
  const status = interactiveWorkerSessionEvalStatus(score, findings, options.minimumScore);
  const summary = `${status}: score ${score.toFixed(3)} for interactive worker session ${session.sessionId}; ${session.metrics.workerToSupervisorTurns} worker-to-supervisor turn${session.metrics.workerToSupervisorTurns === 1 ? "" : "s"}, ${session.metrics.unresolvedWorkerAsks} unresolved ask${session.metrics.unresolvedWorkerAsks === 1 ? "" : "s"}.`;
  const shape = cleanObject({
    protocol: OMEGA_INTERACTIVE_WORKER_SESSION_EVAL_PROTOCOL,
    evaluatedAt,
    status,
    score,
    receiptId: session.receiptId,
    sessionId: session.sessionId,
    planId: session.planId,
    workItemId: session.workItemId,
    interactiveSessionRecordId: optionalText(options.interactiveSessionRecordId),
    interactiveSessionRecordRef: optionalText(options.interactiveSessionRecordRef),
    metrics,
    responderPolicies: session.responderPolicies,
    findings,
    evidenceRefs,
    summary,
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    evalId: options.evalId ?? `interactive-worker-session-eval-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaInteractiveWorkerSessionEval;
}

export function omegaInteractiveWorkerSessionEvalToJson(evalReceipt: OmegaInteractiveWorkerSessionEval): JsonObject {
  return cleanObject(evalReceipt);
}

export function createOmegaCodeAgentSession(input: CreateOmegaCodeAgentSessionInput): OmegaCodeAgentSession {
  const createdAt = input.createdAt ?? nowIso();
  const updatedAt = input.updatedAt ?? createdAt;
  const delegatedWorkRecords = codeAgentSessionRefs(input.delegatedWorkRecords ?? []);
  const replSessionRecords = codeAgentSessionRefs(input.replSessionRecords ?? []);
  const patchRecords = codeAgentSessionRefs(input.patchRecords ?? []);
  const dispatchRunRecords = codeAgentSessionRefs(input.dispatchRunRecords ?? []);
  const workerPoolRecords = codeAgentSessionRefs(input.workerPoolRecords ?? []);
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    ...(input.latestInteractiveSession?.ref !== undefined ? [input.latestInteractiveSession.ref] : []),
    ...(input.latestEval?.ref !== undefined ? [input.latestEval.ref] : []),
    ...delegatedWorkRecords.map((record) => record.ref).filter((ref): ref is string => ref !== undefined),
    ...replSessionRecords.map((record) => record.ref).filter((ref): ref is string => ref !== undefined),
    ...patchRecords.map((record) => record.ref).filter((ref): ref is string => ref !== undefined),
    ...dispatchRunRecords.map((record) => record.ref).filter((ref): ref is string => ref !== undefined),
    ...workerPoolRecords.map((record) => record.ref).filter((ref): ref is string => ref !== undefined)
  ]);
  const artifactRefs = uniqueStrings(input.artifactRefs ?? []);
  const blockers = uniqueStrings(input.blockers ?? []);
  const nextActions = uniqueStrings(input.nextActions ?? []);
  const summary = optionalText(input.summary) ?? codeAgentSessionSummary({
    status: input.status,
    sessionId: input.sessionId,
    delegatedWorkRecords,
    replSessionRecords,
    patchRecords,
    dispatchRunRecords,
    workerPoolRecords,
    blockers,
    nextActions
  });
  const shape = cleanObject({
    protocol: OMEGA_CODE_AGENT_SESSION_PROTOCOL,
    createdAt,
    updatedAt,
    status: input.status,
    sessionId: input.sessionId,
    workspaceRoot: optionalText(input.workspaceRoot),
    mailboxSessionId: optionalText(input.mailboxSessionId),
    planId: optionalText(input.planId),
    workItemId: optionalText(input.workItemId),
    latestInteractiveSession: input.latestInteractiveSession !== undefined ? codeAgentSessionRef(input.latestInteractiveSession) : undefined,
    latestEval: input.latestEval !== undefined ? codeAgentSessionRef(input.latestEval) : undefined,
    delegatedWorkRecords,
    replSessionRecords,
    patchRecords,
    dispatchRunRecords,
    workerPoolRecords,
    readiness: input.readiness ?? {},
    blockers,
    nextActions,
    evidenceRefs,
    artifactRefs,
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    caseFileId: input.caseFileId ?? `code-agent-session-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaCodeAgentSession;
}

export function omegaCodeAgentSessionToJson(session: OmegaCodeAgentSession): JsonObject {
  return cleanObject(session);
}

export function createOmegaCodeWorkerReplSession(
  input: CreateOmegaCodeWorkerReplSessionInput
): OmegaCodeWorkerReplSession {
  const createdAt = input.createdAt ?? nowIso();
  const turns = input.turns.map((turn) => cleanObject(turn) as JsonObject);
  const failedTurns = input.failedTurns ?? turns.filter((turn) => Number(turn.exitCode ?? 0) !== 0).length;
  const status = input.status ?? (failedTurns === 0 ? "succeeded" : "failed");
  const artifactRefs = uniqueStrings(input.artifactRefs ?? []);
  const evidenceRefs = uniqueStrings(input.evidenceRefs ?? []);
  const summary = optionalText(input.summary) ?? codeWorkerReplSessionSummary({
    status,
    sessionId: input.sessionId,
    turnsProcessed: turns.length,
    failedTurns,
    stoppedReason: input.stoppedReason
  });
  const shape = cleanObject({
    protocol: OMEGA_CODE_WORKER_REPL_SESSION_PROTOCOL,
    action: "code-worker.repl",
    createdAt,
    status,
    baseDir: input.baseDir,
    sessionId: input.sessionId,
    out: optionalText(input.out),
    turnsProcessed: turns.length,
    failedTurns,
    stoppedReason: input.stoppedReason,
    artifactRefs,
    evidenceRefs,
    turns,
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    replSessionId: input.replSessionId ?? `code-worker-repl-session-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaCodeWorkerReplSession;
}

export function omegaCodeWorkerReplSessionToJson(session: OmegaCodeWorkerReplSession): JsonObject {
  return cleanObject(session);
}

export function createOmegaCodeWorkerPrototypeProof(
  input: CreateOmegaCodeWorkerPrototypeProofInput
): OmegaCodeWorkerPrototypeProof {
  const generatedAt = input.generatedAt ?? nowIso();
  const latestSession = input.latestSession !== undefined ? codeAgentSessionRef(input.latestSession) : undefined;
  const latestEval = input.latestEval !== undefined ? codeAgentSessionRef(input.latestEval) : undefined;
  const latestReplSession = input.latestReplSession !== undefined ? codeAgentSessionRef(input.latestReplSession) : undefined;
  const blockers = uniqueStrings(input.blockers ?? []);
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    ...(latestSession?.ref !== undefined ? [latestSession.ref] : []),
    ...(latestEval?.ref !== undefined ? [latestEval.ref] : []),
    ...(latestReplSession?.ref !== undefined ? [latestReplSession.ref] : [])
  ]);
  const artifactRefs = uniqueStrings(input.artifactRefs ?? []);
  const passed = input.passed ?? input.status === "passed";
  const summary = optionalText(input.summary) ?? codeWorkerPrototypeProofSummary({
    status: input.status,
    passed,
    readinessStatus: input.readinessStatus,
    sessionId: input.sessionId,
    blockers
  });
  const shape = cleanObject({
    protocol: OMEGA_CODE_WORKER_PROTOTYPE_PROOF_PROTOCOL,
    action: "code-worker.proof",
    generatedAt,
    status: input.status,
    passed,
    readinessStatus: input.readinessStatus,
    baseDir: input.baseDir,
    storePath: input.storePath,
    mailboxStorePath: input.mailboxStorePath,
    sessionId: input.sessionId,
    gates: input.gates ?? {},
    blockers,
    latestSession,
    latestEval,
    latestReplSession,
    mailbox: input.mailbox ?? { found: false },
    evidenceRefs,
    artifactRefs,
    next: input.next ?? {},
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    proofId: input.proofId ?? `code-worker-prototype-proof-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaCodeWorkerPrototypeProof;
}

export function omegaCodeWorkerPrototypeProofToJson(proof: OmegaCodeWorkerPrototypeProof): JsonObject {
  return cleanObject(proof);
}

export function createOmegaInteractiveWorkerResponderPolicyOptimizationProfile(
  input: CreateOmegaInteractiveWorkerResponderPolicyOptimizationProfileInput
): OmegaInteractiveWorkerResponderPolicyOptimizationProfile {
  if (input.evals.length === 0) {
    throw new Error("Interactive worker responder-policy optimization requires at least one worker-session eval.");
  }
  const createdAt = input.createdAt ?? nowIso();
  const planId = optionalText(input.planId) ?? uniqueOrUndefined(input.evals.map((item) => item.planId).filter((item): item is string => item !== undefined));
  const sessionId = optionalText(input.sessionId) ?? uniqueOrUndefined(input.evals.map((item) => item.sessionId));
  const passed = input.evals.filter((item) => item.status === "passed").length;
  const warning = input.evals.filter((item) => item.status === "warning").length;
  const failed = input.evals.filter((item) => item.status === "failed").length;
  const averageScore = averageScoreValue(input.evals.map((item) => item.score));
  const averageResponseCoverageRate = averageScoreValue(input.evals.map((item) => item.metrics.responseCoverageRate));
  const averageResponderPolicyCoverageRate = averageScoreValue(input.evals.map((item) => item.metrics.responderPolicyCoverageRate));
  const averageResponderPolicyEvidenceCoverageRate = averageScoreValue(input.evals.map((item) => item.metrics.responderPolicyEvidenceCoverageRate));
  const policies = interactiveWorkerResponderPolicyOptimizationAggregates(input.evals);
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    ...input.evals.map((item) => `omega://interactive-worker-session-evals/${item.evalId}`),
    ...input.evals.flatMap((item) => item.evidenceRefs),
    ...policies.flatMap((policy) => policy.evidenceRefs)
  ]);
  const status = interactiveWorkerResponderPolicyOptimizationStatus({
    failed,
    warning,
    policies,
    averageScore,
    averageResponseCoverageRate,
    averageResponderPolicyCoverageRate,
    averageResponderPolicyEvidenceCoverageRate
  });
  const recommendations = interactiveWorkerResponderPolicyOptimizationRecommendations({
    status,
    sessions: input.evals.length,
    policies,
    failed,
    warning,
    averageResponseCoverageRate,
    averageResponderPolicyCoverageRate,
    averageResponderPolicyEvidenceCoverageRate,
    evidenceRefs
  });
  const summary = `${status}: ${policies.length} responder polic${policies.length === 1 ? "y" : "ies"} observed across ${input.evals.length} interactive worker-session eval${input.evals.length === 1 ? "" : "s"}; answer coverage ${(averageResponderPolicyCoverageRate * 100).toFixed(1)}%, policy evidence ${(averageResponderPolicyEvidenceCoverageRate * 100).toFixed(1)}%.`;
  const shape = cleanObject({
    protocol: OMEGA_INTERACTIVE_WORKER_RESPONDER_POLICY_OPTIMIZATION_PROTOCOL,
    createdAt,
    status,
    planId,
    sessionId,
    sourceEvalIds: uniqueStrings(input.evals.map((item) => item.evalId)),
    sourceReceiptIds: uniqueStrings(input.evals.map((item) => item.receiptId)),
    sessions: input.evals.length,
    passed,
    warning,
    failed,
    policies,
    averageScore,
    averageResponseCoverageRate,
    averageResponderPolicyCoverageRate,
    averageResponderPolicyEvidenceCoverageRate,
    recommendations,
    evidenceRefs,
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    profileId: input.profileId ?? `interactive-worker-responder-policy-optimization-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaInteractiveWorkerResponderPolicyOptimizationProfile;
}

export function omegaInteractiveWorkerResponderPolicyOptimizationProfileToJson(
  profile: OmegaInteractiveWorkerResponderPolicyOptimizationProfile
): JsonObject {
  return cleanObject(profile);
}

/**
 * A profile that has NOT been reviewed (`needs_review` or `blocked`) becomes a
 * QUARANTINED memory record, not active procedural knowledge: recall excludes it
 * and its importance is capped, until a person releases it through the memory
 * promotion queue (`omega-memory-promotion/v1`). Only a `ready` profile - one the
 * optimizer itself graded as reusable - is written as recallable memory. Before
 * this, an unreviewed profile carrying zero observed policies was materialized as
 * procedural memory at importance ~0.85 with a `needs_review` TAG that enforced
 * nothing.
 */
export function omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput(
  profile: OmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  options: OmegaInteractiveWorkerResponderPolicyOptimizationMemoryMaterializationOptions = {}
): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  const quarantined = profile.status !== "ready";
  return cleanObject({
    kind: "procedural",
    scope: ownField(options, "scope") ?? "agent", // the options' and the profile's own fields only (P-POLL B2)
    ownerId: optionalText(materializedScopeId(options, "ownerId")),
    workspaceId: optionalText(materializedScopeId(options, "workspaceId")),
    agentId: optionalText(ownField(options, "agentId")),
    sessionId: optionalText(ownField(options, "sessionId")) ?? ownField(profile, "sessionId"),
    content: interactiveWorkerResponderPolicyOptimizationMemoryContent(profile),
    tags: uniqueStrings([
      "delegated-work",
      "interactive-worker",
      "responder-policy",
      "responder-policy-optimization",
      profile.status,
      profile.profileId,
      ...(quarantined ? [MEMORY_QUARANTINE_TAG] : []),
      ...(profile.planId !== undefined ? [profile.planId] : []),
      ...(options.tags ?? [])
    ]),
    importance: quarantined
      ? clampQuarantinedImportance(interactiveWorkerResponderPolicyOptimizationMemoryImportance(profile))
      : interactiveWorkerResponderPolicyOptimizationMemoryImportance(profile),
    metadata: cleanObject({
      ...(profile.metadata ?? {}),
      ...(options.metadata ?? {}),
      ...(quarantined
        ? {
            [MEMORY_QUARANTINE_METADATA_KEY]: memoryQuarantineVerdict({
              reason: "Responder-policy optimization profile has not been reviewed.",
              status: profile.status
            })
          }
        : {}),
      source: "interactive-worker-responder-policy-optimization",
      profileId: profile.profileId,
      profileFingerprint: profile.fingerprint,
      status: profile.status,
      planId: profile.planId,
      sessionId: ownField(profile, "sessionId"),
      sourceEvalIds: [...profile.sourceEvalIds],
      sourceReceiptIds: [...profile.sourceReceiptIds],
      policyIds: profile.policies.map((policy) => policy.id),
      recommendationIds: profile.recommendations.map((recommendation) => recommendation.id),
      averageScore: profile.averageScore,
      averageResponseCoverageRate: profile.averageResponseCoverageRate,
      averageResponderPolicyCoverageRate: profile.averageResponderPolicyCoverageRate,
      averageResponderPolicyEvidenceCoverageRate: profile.averageResponderPolicyEvidenceCoverageRate
    })
  }) as unknown as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
}

export function isOmegaInteractiveWorkerResponderPolicyOptimizationMemoryRecord(
  record: MemoryRecord,
  profile: OmegaInteractiveWorkerResponderPolicyOptimizationProfile
): boolean {
  return record.metadata?.source === "interactive-worker-responder-policy-optimization"
    && record.metadata?.profileId === profile.profileId
    && record.metadata?.profileFingerprint === profile.fingerprint;
}

export function createOmegaCapabilityRuntimeMeshPlan(
  input: CreateOmegaCapabilityRuntimeMeshPlanInput
): OmegaCapabilityRuntimeMeshPlan {
  const objective = optionalText(input.objective);
  if (objective === undefined) {
    throw new Error("Capability runtime mesh plan requires an objective.");
  }
  if (input.lanes.length === 0) {
    throw new Error("Capability runtime mesh plan requires at least one lane.");
  }
  const createdAt = input.createdAt ?? nowIso();
  const updatedAt = input.updatedAt ?? createdAt;
  const lanes = input.lanes.map(normalizeCapabilityRuntimeMeshLane);
  const metrics = capabilityRuntimeMeshPlanMetrics(lanes);
  const status = input.status ?? capabilityRuntimeMeshPlanStatus(metrics);
  const evidenceRefs = uniqueStrings([
    ...(input.dispatchPlanRecordId !== undefined ? [`omega://delegated-work-artifact-records/${input.dispatchPlanRecordId}`] : []),
    ...(input.dispatchRunRecordId !== undefined ? [`omega://delegated-work-artifact-records/${input.dispatchRunRecordId}`] : []),
    ...(input.workerPoolRecordId !== undefined ? [`omega://delegated-work-artifact-records/${input.workerPoolRecordId}`] : []),
    ...(input.evidenceRefs ?? []),
    ...lanes.flatMap((lane) => lane.evidenceRefs)
  ]);
  const controlPolicy = cleanObject({
    requiresControlReady: input.controlPolicy?.requiresControlReady ?? true,
    answerChannel: input.controlPolicy?.answerChannel ?? "mailbox",
    maxOpenQuestions: input.controlPolicy?.maxOpenQuestions,
    questionTimeoutMs: input.controlPolicy?.questionTimeoutMs,
    metadata: input.controlPolicy?.metadata
  }) as unknown as OmegaCapabilityRuntimeMeshPlanControlPolicy;
  const checkpointPolicy = cleanObject({
    proofBeforeContinue: input.checkpointPolicy?.proofBeforeContinue ?? true,
    checkpointEveryTurns: input.checkpointPolicy?.checkpointEveryTurns,
    checkpointEveryMs: input.checkpointPolicy?.checkpointEveryMs,
    requiredEvidenceRefs: uniqueStrings(input.checkpointPolicy?.requiredEvidenceRefs ?? []),
    metadata: input.checkpointPolicy?.metadata
  }) as unknown as OmegaCapabilityRuntimeMeshPlanCheckpointPolicy;
  const summary = optionalText(input.summary) ?? capabilityRuntimeMeshPlanSummary(status, objective, metrics);
  const shape = cleanObject({
    protocol: OMEGA_CAPABILITY_RUNTIME_MESH_PLAN_PROTOCOL,
    createdAt,
    updatedAt,
    status,
    objective,
    coordinator: agentReference(input.coordinator ?? { id: "agent:main", kind: "agent" }),
    planId: optionalText(input.planId),
    sessionId: optionalText(input.sessionId),
    dispatchPlanRecordId: optionalText(input.dispatchPlanRecordId),
    dispatchRunRecordId: optionalText(input.dispatchRunRecordId),
    workerPoolRecordId: optionalText(input.workerPoolRecordId),
    lanes,
    controlPolicy,
    checkpointPolicy,
    metrics,
    evidenceRefs,
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    meshId: input.meshId ?? `capability-runtime-mesh-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaCapabilityRuntimeMeshPlan;
}

export function omegaCapabilityRuntimeMeshPlanToJson(plan: OmegaCapabilityRuntimeMeshPlan): JsonObject {
  return cleanObject(plan);
}

export function evaluateOmegaDelegatedWorkDispatchRunReceipt(
  receipt: OmegaDelegatedWorkDispatchRunReceipt,
  options: EvaluateOmegaDelegatedWorkDispatchRunReceiptOptions = {}
): OmegaDelegatedWorkDispatchRunEval {
  const evaluatedAt = options.evaluatedAt ?? nowIso();
  const metrics = dispatchRunEvalMetrics(receipt, options.patchCaptures ?? []);
  const evidenceRefs = uniqueStrings([
    ...(options.dispatchRunRecordRef !== undefined ? [options.dispatchRunRecordRef] : []),
    ...receipt.evidenceRefs,
    ...(options.patchCaptures?.flatMap((capture) => [
      `omega://worker-patch-captures/${capture.captureId}`,
      ...capture.evidenceRefs
    ]) ?? []),
    ...(options.evidenceRefs ?? [])
  ]);
  const findings = dispatchRunEvalFindings(receipt, metrics, options.minimumScore);
  const score = dispatchRunEvalScore(metrics);
  const status = dispatchRunEvalStatus(score, findings);
  const summary = `${status}: score ${score.toFixed(3)} for dispatch run ${receipt.receiptId}; completion ${(metrics.completionRate * 100).toFixed(1)}%, acknowledgements ${(metrics.acknowledgementRate * 100).toFixed(1)}%, evidence ${(metrics.evidenceCoverageRate * 100).toFixed(1)}%, patches ${metrics.patchCaptures} capture${metrics.patchCaptures === 1 ? "" : "s"} across ${metrics.patchFilesChanged} file${metrics.patchFilesChanged === 1 ? "" : "s"}.`;
  const shape = cleanObject({
    protocol: OMEGA_DELEGATED_WORK_DISPATCH_RUN_EVAL_PROTOCOL,
    evaluatedAt,
    status,
    score,
    receiptId: receipt.receiptId,
    planId: receipt.planId,
    sessionId: receipt.sessionId,
    dispatchRunRecordId: optionalText(options.dispatchRunRecordId),
    dispatchRunRecordRef: optionalText(options.dispatchRunRecordRef),
    metrics,
    findings,
    evidenceRefs,
    summary,
    metadata: cleanObject({
      workerExecutor: metadataString(receipt.metadata, "workerExecutor"),
      ...(options.metadata ?? {})
    })
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    evalId: options.evalId ?? `dispatch-run-eval-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaDelegatedWorkDispatchRunEval;
}

export function omegaDelegatedWorkDispatchRunEvalToJson(evalReceipt: OmegaDelegatedWorkDispatchRunEval): JsonObject {
  return cleanObject(evalReceipt);
}

export function createOmegaDelegatedWorkTeamOptimizationProfile(
  input: CreateOmegaDelegatedWorkTeamOptimizationProfileInput
): OmegaDelegatedWorkTeamOptimizationProfile {
  if (input.evals.length === 0) {
    throw new Error("Delegated-work team optimization requires at least one dispatch-run or worker-pool eval.");
  }
  const createdAt = input.createdAt ?? nowIso();
  const planId = optionalText(input.planId) ?? uniqueOrUndefined(input.evals.map((item) => item.planId).filter((item): item is string => item !== undefined));
  const sessionId = optionalText(input.sessionId) ?? uniqueOrUndefined(input.evals.map((item) => item.sessionId).filter((item): item is string => item !== undefined));
  const dispatchRunEvals = input.evals.filter((item) => item.protocol === OMEGA_DELEGATED_WORK_DISPATCH_RUN_EVAL_PROTOCOL).length;
  const workerPoolEvals = input.evals.filter((item) => item.protocol === OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_EVAL_PROTOCOL).length;
  const passed = input.evals.filter((item) => item.status === "passed").length;
  const warning = input.evals.filter((item) => item.status === "warning").length;
  const failed = input.evals.filter((item) => item.status === "failed").length;
  const averageScore = averageScoreValue(input.evals.map((item) => item.score));
  const averageCompletionRate = averageScoreValue(input.evals.map((item) => item.metrics.completionRate));
  const averageAcknowledgementRate = averageScoreValue(input.evals.map((item) => item.metrics.acknowledgementRate));
  const averageEvidenceCoverageRate = averageScoreValue(input.evals.map((item) => item.metrics.evidenceCoverageRate));
  const averageWorkerRetryRate = averageScoreValue(input.evals.map(teamOptimizationRetryRate));
  const averageWorkerRecoveryRate = averageScoreValue(input.evals.map(teamOptimizationRecoveryRate));
  const averageWorkerNonFailureRate = averageScoreValue(input.evals.map((item) => item.metrics.nonFailureRate));
  const averagePatchCaptureRate = averageScoreValue(input.evals.map(teamOptimizationPatchCaptureRate));
  const averagePatchFilesChanged = averageScoreValue(input.evals.map(teamOptimizationPatchFilesChanged));
  const recurringFindings = teamOptimizationRecurringFindings(input.evals);
  const status = teamOptimizationStatus(failed, warning, averageScore);
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    ...input.evals.map(teamOptimizationEvalRef),
    ...input.evals.flatMap((item) => item.evidenceRefs)
  ]);
  const recommendations = teamOptimizationRecommendations({
    status,
    runs: input.evals.length,
    dispatchRunEvals,
    workerPoolEvals,
    passed,
    warning,
    failed,
    averageScore,
    averageCompletionRate,
    averageAcknowledgementRate,
    averageEvidenceCoverageRate,
    averageWorkerRetryRate,
    averageWorkerRecoveryRate,
    averageWorkerNonFailureRate,
    averagePatchCaptureRate,
    averagePatchFilesChanged,
    recurringFindings,
    evidenceRefs
  });
  const summary = `${status}: ${passed}/${input.evals.length} team eval${input.evals.length === 1 ? "" : "s"} passed (${dispatchRunEvals} dispatch-run, ${workerPoolEvals} worker-pool); average score ${averageScore.toFixed(3)}, completion ${(averageCompletionRate * 100).toFixed(1)}%, acknowledgements ${(averageAcknowledgementRate * 100).toFixed(1)}%, evidence ${(averageEvidenceCoverageRate * 100).toFixed(1)}%, retry ${(averageWorkerRetryRate * 100).toFixed(1)}%, recovery ${(averageWorkerRecoveryRate * 100).toFixed(1)}%, patch capture ${(averagePatchCaptureRate * 100).toFixed(1)}%, patch files ${averagePatchFilesChanged.toFixed(1)}.`;
  const shape = cleanObject({
    protocol: OMEGA_DELEGATED_WORK_TEAM_OPTIMIZATION_PROTOCOL,
    createdAt,
    status,
    planId,
    sessionId,
    sourceEvalIds: uniqueStrings(input.evals.map((item) => item.evalId)),
    sourceEvalKinds: uniqueStrings(input.evals.map(teamOptimizationSourceEvalKind)),
    sourceReceiptIds: uniqueStrings(input.evals.map((item) => item.receiptId)),
    runs: input.evals.length,
    dispatchRunEvals,
    workerPoolEvals,
    passed,
    warning,
    failed,
    averageScore,
    averageCompletionRate,
    averageAcknowledgementRate,
    averageEvidenceCoverageRate,
    averageWorkerRetryRate,
    averageWorkerRecoveryRate,
    averageWorkerNonFailureRate,
    averagePatchCaptureRate,
    averagePatchFilesChanged,
    recurringFindings,
    recommendations,
    evidenceRefs,
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    profileId: input.profileId ?? `delegated-work-team-optimization-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaDelegatedWorkTeamOptimizationProfile;
}

export function omegaDelegatedWorkTeamOptimizationProfileToJson(profile: OmegaDelegatedWorkTeamOptimizationProfile): JsonObject {
  return cleanObject(profile);
}

/**
 * READINESS IS RECOMPUTED, NOT READ OFF A LABEL.
 *
 * The sibling responder-policy promotion above already refuses to make an
 * unreviewed profile active procedural memory. This one had NO readiness gate at
 * all: a BLOCKED team-optimization profile - 0/1 evals passed, average score
 * 0.800 - was written as `procedural` memory at importance 0.87 with no
 * quarantine tag and no quarantine metadata, and a default `memory search`
 * returned it. A policy nobody stood behind, ranked beside policies a person set.
 *
 * TWO CHECKPOINTS, ONE RULE. `profile.status` is only a CLAIM: `omega
 * delegated-work save <artifact.json>` accepts a caller-written
 * team-optimization artifact and {@link isOmegaDelegatedWorkTeamOptimizationProfile}
 * admits any string as its `status`, so a gate that trusted the label could be
 * handed `"ready"` over failing counters. The verdict therefore ALSO recomputes
 * readiness from the profile's own counters using the SAME function that stamped
 * the status in the first place ({@link teamOptimizationStatus}) - one rule, so
 * the two checkpoints cannot drift - and treats an absent or non-finite counter
 * as NOT ready, because `undefined > 0` and `undefined < 1` are both false and
 * missing evidence must never read as a pass.
 *
 * Release is not a flag on this command; it runs through the human memory
 * promotion queue (`omega-memory-promotion/v1`), exactly as for the sibling.
 *
 * Recomputing the status is only HALF of it: the recompute reads counters the
 * caller also supplies, so it is followed by
 * {@link teamOptimizationCounterIncoherence}, which requires those counters to be
 * a shape the producer could have emitted. See that function for what the pair
 * still cannot see.
 */
export function omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict(
  profile: OmegaDelegatedWorkTeamOptimizationProfile
): MemoryQuarantineVerdict | undefined {
  const reason = teamOptimizationMemoryQuarantineReason(profile);
  return reason === undefined
    ? undefined
    : memoryQuarantineVerdict({ reason, status: String(profile.status) });
}

function teamOptimizationMemoryQuarantineReason(
  profile: OmegaDelegatedWorkTeamOptimizationProfile
): string | undefined {
  const counters = [
    profile.runs,
    profile.passed,
    profile.warning,
    profile.failed,
    profile.dispatchRunEvals,
    profile.workerPoolEvals,
    profile.averageScore
  ];
  if (!counters.every((value) => typeof value === "number" && Number.isFinite(value))) {
    return "Team optimization profile does not carry the eval counters that decide readiness.";
  }
  const incoherent = teamOptimizationCounterIncoherence(profile);
  if (incoherent !== undefined) {
    return incoherent;
  }
  if (teamOptimizationStatus(profile.failed, profile.warning, profile.averageScore) !== "ready") {
    return `Team optimization profile is not ready: ${profile.failed} failed and ${profile.warning} warning eval${profile.warning === 1 ? "" : "s"} across ${profile.runs} run${profile.runs === 1 ? "" : "s"}, average score ${profile.averageScore.toFixed(3)}.`;
  }
  if (profile.status !== "ready") {
    return `Team optimization profile has not been graded ready (status ${String(profile.status)}).`;
  }
  return undefined;
}

/**
 * RECOMPUTING FROM THE CALLER'S COUNTERS IS NOT ENOUGH ON ITS OWN. (GATE-RW-212 round 4)
 *
 * The readiness recompute above asks {@link teamOptimizationStatus} the same
 * question the producer asked. That closes a forged `ready` LABEL over failing
 * counters. It does not close a forged set of COUNTERS: `teamOptimizationStatus(0,
 * 0, 1)` is `"ready"`, so a hand-written artifact accepted by `omega
 * delegated-work save` - `runs: 0, passed: 0, warning: 0, failed: 0, averageScore:
 * 1, sourceEvalIds: []` - was promoted as ACTIVE, recallable procedural memory at
 * full importance, reading "0/0 evals passed ... average score 1.000". So were
 * `failed: -1`, `averageScore: 1.5`, and `passed: 5` over `runs: 1` ("5/1 evals
 * passed"). A policy standing on no evals is not a ready policy; it is an empty
 * claim wearing a ready one's clothes.
 *
 * So readiness now also requires the counters to be a shape the PRODUCER can
 * actually emit. {@link createOmegaDelegatedWorkTeamOptimizationProfile} throws on
 * an empty eval list and derives every count from that list, which makes these its
 * own invariants, mirrored here the same way the status rule is mirrored:
 *   - every count is a whole, non-negative number (they are cardinalities);
 *   - at least one run and at least one source eval id (the producer cannot emit zero);
 *   - passed + warning + failed === runs (the producer partitions the evals by status);
 *   - dispatchRunEvals + workerPoolEvals === runs (and by protocol);
 *   - averageScore is inside 0..1 (it is a mean of clamped eval scores).
 *
 * WHAT THIS STILL CANNOT SEE, said plainly: a forged profile whose counters are
 * INTERNALLY CONSISTENT - `runs: 1, passed: 1, averageScore: 1` naming a
 * `sourceEvalId` that does not exist or that failed - passes, because this is an
 * arithmetic check on the artifact, not a lookup of the evals behind it. Closing
 * that needs the verdict to resolve `sourceEvalIds` against an artifact store, and
 * the promotion has TWO transports - the local `--store` and the hosted
 * `--server` route - so a resolver added only on the CLI side would leave the
 * hosted half weaker than the half it guards. It belongs here, as an optional
 * resolver both callers supply, and it is not built yet.
 */
function teamOptimizationCounterIncoherence(
  profile: OmegaDelegatedWorkTeamOptimizationProfile
): string | undefined {
  const evalCounts = [
    profile.runs,
    profile.passed,
    profile.warning,
    profile.failed,
    profile.dispatchRunEvals,
    profile.workerPoolEvals
  ];
  if (!evalCounts.every((value) => Number.isInteger(value) && value >= 0)) {
    return `Team optimization profile carries eval counts that are not whole, non-negative numbers (runs ${profile.runs}, passed ${profile.passed}, warning ${profile.warning}, failed ${profile.failed}, ${profile.dispatchRunEvals} dispatch-run, ${profile.workerPoolEvals} worker-pool).`;
  }
  const sourceEvalIds = Array.isArray(profile.sourceEvalIds) ? profile.sourceEvalIds.length : 0;
  if (profile.runs < 1 || sourceEvalIds < 1) {
    return `Team optimization profile stands on no eval: ${profile.runs} run${profile.runs === 1 ? "" : "s"} over ${sourceEvalIds} source eval${sourceEvalIds === 1 ? "" : "s"}.`;
  }
  if (profile.passed + profile.warning + profile.failed !== profile.runs) {
    return `Team optimization profile's eval outcomes do not account for its runs: ${profile.passed} passed + ${profile.warning} warning + ${profile.failed} failed is not ${profile.runs}.`;
  }
  if (profile.dispatchRunEvals + profile.workerPoolEvals !== profile.runs) {
    return `Team optimization profile's eval kinds do not account for its runs: ${profile.dispatchRunEvals} dispatch-run + ${profile.workerPoolEvals} worker-pool is not ${profile.runs}.`;
  }
  if (profile.averageScore < 0 || profile.averageScore > 1) {
    return `Team optimization profile's average score ${profile.averageScore} is outside the 0..1 range an eval score can take.`;
  }
  return undefined;
}

/**
 * THE CONSUMER HALF OF THE SAME RULE.
 *
 * Quarantine is only worth the write if something honours it. The one product
 * consumer of this memory - `omega delegated-work dispatch-plan|worker-pool
 * --team-optimization-memory <id|latest>` - read the store with a plain `list()`,
 * so in a store holding a READY policy and a QUARANTINED one, `latest` picked the
 * quarantined one and applied it, while the same store's default `memory search`
 * returned only the ready one. The sibling selector for profiles already defaults
 * to `status: "ready"`; this is that filter, for the memory transport.
 *
 * TWO REASONS TO REFUSE, not one. A record written by a build from BEFORE the
 * readiness gate carries no quarantine verdict at all - it is active, recallable
 * memory in an existing store - so the status the promotion recorded is checked
 * too. Enumerating only the quarantine tag would fix the fresh install and leave
 * every upgraded one open.
 */
export function omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal(
  record: Pick<MemoryRecord, "metadata">
): string | undefined {
  if (isQuarantinedMemoryRecord(record)) {
    const verdict = record.metadata?.[MEMORY_QUARANTINE_METADATA_KEY];
    const reason = isJsonObject(verdict) && typeof verdict.reason === "string"
      ? verdict.reason
      : "the profile behind it was not ready when it was promoted.";
    return `it is quarantined procedural memory: ${reason}`;
  }
  const status = record.metadata == null ? undefined : ownField(record.metadata, "status"); // the recorded status, never an inherited one
  if (status !== "ready") {
    return typeof status === "string"
      ? `the team-optimization profile behind it was graded ${status}, not ready. A record promoted before the readiness gate stays ACTIVE in an existing store, so its recorded status is what decides here.`
      : "it does not record the readiness status of the team-optimization profile behind it.";
  }
  return undefined;
}

export function omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(
  profile: OmegaDelegatedWorkTeamOptimizationProfile,
  options: OmegaDelegatedWorkTeamOptimizationMemoryMaterializationOptions = {}
): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  const quarantine = omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict(profile);
  return cleanObject({
    kind: "procedural",
    scope: ownField(options, "scope") ?? "agent", // the options' and the profile's own fields only (P-POLL B2)
    ownerId: optionalText(materializedScopeId(options, "ownerId")),
    workspaceId: optionalText(materializedScopeId(options, "workspaceId")),
    agentId: optionalText(ownField(options, "agentId")),
    sessionId: optionalText(ownField(options, "sessionId")) ?? ownField(profile, "sessionId"),
    content: teamOptimizationProfileMemoryContent(profile),
    tags: uniqueStrings([
      "delegated-work",
      "team-optimization",
      "dispatch-policy",
      ...(profile.workerPoolEvals > 0 ? ["worker-pool-policy"] : []),
      profile.status,
      profile.profileId,
      ...(quarantine !== undefined ? [MEMORY_QUARANTINE_TAG] : []),
      ...(profile.planId !== undefined ? [profile.planId] : []),
      ...(options.tags ?? [])
    ]),
    importance: quarantine !== undefined
      ? clampQuarantinedImportance(teamOptimizationMemoryImportance(profile))
      : teamOptimizationMemoryImportance(profile),
    metadata: cleanObject({
      ...(profile.metadata ?? {}),
      ...(options.metadata ?? {}),
      // AFTER the caller-supplied spreads: neither the profile's own metadata nor
      // `--metadata-json` may overwrite the verdict that keeps this out of recall.
      ...(quarantine !== undefined ? { [MEMORY_QUARANTINE_METADATA_KEY]: quarantine } : {}),
      source: "delegated-work-team-optimization",
      profileId: profile.profileId,
      profileFingerprint: profile.fingerprint,
      status: profile.status,
      planId: profile.planId,
      sessionId: ownField(profile, "sessionId"),
      sourceEvalIds: [...profile.sourceEvalIds],
      sourceEvalKinds: [...profile.sourceEvalKinds],
      sourceReceiptIds: [...profile.sourceReceiptIds],
      recommendationIds: profile.recommendations.map((recommendation) => recommendation.id),
      averageScore: profile.averageScore,
      averageCompletionRate: profile.averageCompletionRate,
      averageAcknowledgementRate: profile.averageAcknowledgementRate,
      averageEvidenceCoverageRate: profile.averageEvidenceCoverageRate,
      averageWorkerRetryRate: profile.averageWorkerRetryRate,
      averageWorkerRecoveryRate: profile.averageWorkerRecoveryRate,
      averageWorkerNonFailureRate: profile.averageWorkerNonFailureRate,
      averagePatchCaptureRate: profile.averagePatchCaptureRate ?? 0,
      averagePatchFilesChanged: profile.averagePatchFilesChanged ?? 0
    })
  }) as unknown as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
}

export function isOmegaDelegatedWorkTeamOptimizationMemoryRecord(
  record: MemoryRecord,
  profile: OmegaDelegatedWorkTeamOptimizationProfile
): boolean {
  return record.metadata?.source === "delegated-work-team-optimization"
    && record.metadata?.profileId === profile.profileId
    && record.metadata?.profileFingerprint === profile.fingerprint;
}

export function delegatedWorkArtifactToJson(artifact: OmegaDelegatedWorkArtifact): JsonObject {
  return cleanObject(artifact);
}

export function summarizeOmegaWorktreeLease(lease: OmegaWorktreeLease): JsonObject {
  return cleanObject({
    protocol: lease.protocol,
    leaseId: lease.leaseId,
    status: lease.status,
    ownerId: lease.owner.id,
    reviewerId: lease.reviewer?.id,
    mergeOwnerId: lease.mergeOwner?.id,
    paths: lease.paths.length,
    generatedArtifactRefs: lease.generatedArtifactRefs.length,
    conflictPolicy: lease.conflictPolicy,
    rollbackReady: lease.rollbackRef !== undefined
  });
}

export function summarizeOmegaWorktreeLeaseConflictEval(evalReceipt: OmegaWorktreeLeaseConflictEval): JsonObject {
  return cleanObject({
    protocol: evalReceipt.protocol,
    evalId: evalReceipt.evalId,
    status: evalReceipt.status,
    activeLeases: evalReceipt.activeLeases,
    ignoredLeases: evalReceipt.ignoredLeases,
    conflicts: evalReceipt.conflicts.length,
    blockingConflicts: evalReceipt.conflicts.filter((conflict) => conflict.severity === "blocking").length,
    warningConflicts: evalReceipt.conflicts.filter((conflict) => conflict.severity === "warning").length,
    evidenceRefs: evalReceipt.evidenceRefs.length
  });
}

export function summarizeOmegaWorktreeScopeHandoffEval(evalReceipt: OmegaWorktreeScopeHandoffEval): JsonObject {
  return cleanObject({
    protocol: evalReceipt.protocol,
    evalId: evalReceipt.evalId,
    status: evalReceipt.status,
    planId: evalReceipt.planId,
    sessionId: evalReceipt.sessionId,
    workItemId: evalReceipt.workItemId,
    captureId: evalReceipt.captureId,
    writeScope: evalReceipt.writeScope.length,
    forbiddenScope: evalReceipt.forbiddenScope.length,
    changedFiles: evalReceipt.changedFiles.length,
    outsideWriteScopeFiles: evalReceipt.outsideWriteScopeFiles.length,
    forbiddenScopeFiles: evalReceipt.forbiddenScopeFiles.length,
    findings: evalReceipt.findings.length,
    evidenceRefs: evalReceipt.evidenceRefs.length
  });
}

export function summarizeDelegatedWorkSession(session: DelegatedWorkSession): JsonObject {
  return cleanObject({
    protocol: session.protocol,
    sessionId: session.sessionId,
    status: session.status,
    workerId: session.worker.id,
    integratorId: session.integrator.id,
    reviewerId: session.reviewer?.id,
    runtimeKind: session.runtime.kind,
    worktreeLeases: session.worktreeLeaseIds.length,
    contextLeases: session.contextLeaseIds.length,
    artifacts: session.artifactRefs.length,
    proofReceipts: session.proofReceiptRefs.length,
    patches: (session.patchRefs ?? []).length,
    evidenceRefs: session.evidenceRefs.length
  });
}

export function summarizeOmegaCodeReviewReceipt(receipt: OmegaCodeReviewReceipt): JsonObject {
  return cleanObject({
    protocol: receipt.protocol,
    receiptId: receipt.receiptId,
    sessionId: receipt.sessionId,
    status: receipt.status,
    risk: receipt.risk,
    findings: receipt.findings.length,
    blockingFindings: receipt.findings.filter((finding) => finding.severity === "blocking").length,
    commands: receipt.commands.length,
    failedCommands: receipt.commands.filter((command) => command.status === "failed").length,
    requiredChanges: receipt.requiredChanges.length
  });
}

export function summarizeOmegaMergeReconciliationReceipt(receipt: OmegaMergeReconciliationReceipt): JsonObject {
  const acceptedPatchRefs = receipt.acceptedPatchRefs ?? [];
  const rejectedPatchRefs = receipt.rejectedPatchRefs ?? [];
  const rewrittenPatchRefs = receipt.rewrittenPatchRefs ?? [];
  return cleanObject({
    protocol: receipt.protocol,
    receiptId: receipt.receiptId,
    status: receipt.status,
    sessions: receipt.sessionIds.length,
    reviews: receipt.reviewReceiptIds.length,
    acceptedArtifacts: receipt.acceptedArtifactRefs.length,
    rejectedArtifacts: receipt.rejectedArtifactRefs.length,
    rewrittenArtifacts: receipt.rewrittenArtifactRefs.length,
    acceptedPatches: acceptedPatchRefs.length,
    rejectedPatches: rejectedPatchRefs.length,
    rewrittenPatches: rewrittenPatchRefs.length,
    failedCommands: receipt.commands.filter((command) => command.status === "failed").length,
    rollbackRefs: receipt.rollbackRefs.length
  });
}

export function summarizeOmegaRestCycleConsolidation(receipt: OmegaRestCycleConsolidation): JsonObject {
  return cleanObject({
    protocol: receipt.protocol,
    receiptId: receipt.receiptId,
    status: receipt.status,
    sessions: receipt.sessionIds.length,
    reviews: receipt.reviewReceiptIds.length,
    merges: receipt.mergeReceiptIds.length,
    archivedTranscripts: receipt.archivedTranscriptRefs.length,
    discoveries: receipt.discoveryRefs.length,
    learningArtifacts: receipt.learningArtifactRefs.length,
    memories: receipt.memoryRefs.length,
    contextPacks: receipt.contextPackRefs.length,
    nextWorkItems: receipt.nextWorkItemIds.length
  });
}

export function summarizeOmegaDelegatedWorkOrder(workOrder: OmegaDelegatedWorkOrder): JsonObject {
  return cleanObject({
    protocol: workOrder.protocol,
    workOrderId: workOrder.workOrderId,
    status: workOrder.status,
    lane: workOrder.lane,
    mergeBlocked: workOrder.mergeBlocked,
    unknownFields: workOrder.unknownFields,
    writeScope: workOrder.writeScope.length,
    forbiddenScope: workOrder.forbiddenScope.length,
    evidenceInputs: workOrder.evidenceInputs.length,
    evidenceRefs: workOrder.evidenceRefs.length
  });
}

export function summarizeOmegaDelegatedWorkDispatchPlan(plan: OmegaDelegatedWorkDispatchPlan): JsonObject {
  return cleanObject({
    protocol: plan.protocol,
    planId: plan.planId,
    status: plan.status,
    sessionId: plan.sessionId,
    participants: plan.participants.length,
    workItems: plan.workItems.length,
    workers: uniqueStrings(plan.workItems.map((item) => item.to.id)).length,
    requiresAck: plan.workItems.filter((item) => item.requiresAck).length,
    evidenceRefs: plan.evidenceRefs.length
  });
}

export function summarizeOmegaDelegatedWorkDispatchRunReceipt(receipt: OmegaDelegatedWorkDispatchRunReceipt): JsonObject {
  return cleanObject({
    protocol: receipt.protocol,
    receiptId: receipt.receiptId,
    status: receipt.status,
    planId: receipt.planId,
    sessionId: receipt.sessionId,
    dispatchPlanRecordId: receipt.dispatchPlanRecordId,
    dispatched: receipt.dispatched,
    processed: receipt.processed,
    acknowledged: receipt.acknowledged,
    pending: receipt.pending,
    failed: receipt.failed,
    workers: receipt.workers.length,
    evidenceRefs: receipt.evidenceRefs.length
  });
}

export function summarizeOmegaDelegatedWorkerSupervisorPoolReceipt(receipt: OmegaDelegatedWorkerSupervisorPoolReceipt): JsonObject {
  return cleanObject({
    protocol: receipt.protocol,
    receiptId: receipt.receiptId,
    poolId: receipt.poolId,
    status: receipt.status,
    planId: receipt.planId,
    sessionId: receipt.sessionId,
    workers: receipt.metrics.workers,
    readyWorkers: receipt.metrics.readyWorkers,
    idleWorkers: receipt.metrics.idleWorkers,
    failedWorkers: receipt.metrics.failedWorkers,
    blockedWorkers: receipt.metrics.blockedWorkers,
    dispatched: receipt.metrics.dispatched,
    retried: receipt.metrics.retried,
    processed: receipt.metrics.processed,
    acknowledged: receipt.metrics.acknowledged,
    pending: receipt.metrics.pending,
    failed: receipt.metrics.failed,
    workerExecutionMode: receipt.workerExecutionMode,
    workerConcurrency: receipt.workerConcurrency,
    evidenceRefs: receipt.evidenceRefs.length
  });
}

export function summarizeOmegaDelegatedWorkerSupervisorPoolEval(evalReceipt: OmegaDelegatedWorkerSupervisorPoolEval): JsonObject {
  return cleanObject({
    protocol: evalReceipt.protocol,
    evalId: evalReceipt.evalId,
    status: evalReceipt.status,
    score: evalReceipt.score,
    receiptId: evalReceipt.receiptId,
    poolId: evalReceipt.poolId,
    planId: evalReceipt.planId,
    sessionId: evalReceipt.sessionId,
    supervisorPoolRecordId: evalReceipt.supervisorPoolRecordId,
    workers: evalReceipt.metrics.workers,
    dispatched: evalReceipt.metrics.dispatched,
    processed: evalReceipt.metrics.processed,
    acknowledged: evalReceipt.metrics.acknowledged,
    retried: evalReceipt.metrics.retried,
    findings: evalReceipt.findings.length
  });
}

export function summarizeOmegaInteractiveWorkerSession(session: OmegaInteractiveWorkerSession): JsonObject {
  return cleanObject({
    protocol: session.protocol,
    receiptId: session.receiptId,
    status: session.status,
    sessionId: session.sessionId,
    mailboxSessionId: session.mailboxSessionId,
    planId: session.planId,
    workItemId: session.workItemId,
    supervisor: session.supervisor.id,
    workers: session.workers.length,
    turns: session.metrics.turns,
    supervisorToWorkerTurns: session.metrics.supervisorToWorkerTurns,
    workerToSupervisorTurns: session.metrics.workerToSupervisorTurns,
    workerQuestions: session.metrics.workerQuestions,
    unresolvedWorkerAsks: session.metrics.unresolvedWorkerAsks,
    workerResults: session.metrics.workerResults,
    responderPolicyAnswers: session.metrics.responderPolicyAnswers,
    uniqueResponderPolicies: session.metrics.uniqueResponderPolicies,
    responderPolicyCoverageRate: session.metrics.responderPolicyCoverageRate,
    responderPolicyEvidenceCoverageRate: session.metrics.responderPolicyEvidenceCoverageRate,
    bidirectional: session.metrics.bidirectional,
    acknowledgementRate: session.metrics.acknowledgementRate,
    evidenceCoverageRate: session.metrics.evidenceCoverageRate,
    artifactCoverageRate: session.metrics.artifactCoverageRate,
    evidenceRefs: session.evidenceRefs.length,
    artifactRefs: session.artifactRefs.length
  });
}

export function summarizeOmegaInteractiveWorkerSessionEval(evalReceipt: OmegaInteractiveWorkerSessionEval): JsonObject {
  return cleanObject({
    protocol: evalReceipt.protocol,
    evalId: evalReceipt.evalId,
    status: evalReceipt.status,
    score: evalReceipt.score,
    receiptId: evalReceipt.receiptId,
    sessionId: evalReceipt.sessionId,
    planId: evalReceipt.planId,
    workItemId: evalReceipt.workItemId,
    interactiveSessionRecordId: evalReceipt.interactiveSessionRecordId,
    turns: evalReceipt.metrics.turns,
    bidirectional: evalReceipt.metrics.bidirectional,
    workerQuestions: evalReceipt.metrics.workerQuestions,
    unresolvedWorkerAsks: evalReceipt.metrics.unresolvedWorkerAsks,
    workerResults: evalReceipt.metrics.workerResults,
    responderPolicyAnswers: evalReceipt.metrics.responderPolicyAnswers,
    uniqueResponderPolicies: evalReceipt.metrics.uniqueResponderPolicies,
    responderPolicyCoverageRate: evalReceipt.metrics.responderPolicyCoverageRate,
    responderPolicyEvidenceCoverageRate: evalReceipt.metrics.responderPolicyEvidenceCoverageRate,
    findings: evalReceipt.findings.length,
    blockingFindings: evalReceipt.findings.filter((finding) => finding.severity === "blocking").length,
    warningFindings: evalReceipt.findings.filter((finding) => finding.severity === "warning").length,
    evidenceRefs: evalReceipt.evidenceRefs.length
  });
}

export function summarizeOmegaInteractiveWorkerResponderPolicyOptimizationProfile(
  profile: OmegaInteractiveWorkerResponderPolicyOptimizationProfile
): JsonObject {
  return cleanObject({
    protocol: profile.protocol,
    profileId: profile.profileId,
    status: profile.status,
    planId: profile.planId,
    sessionId: profile.sessionId,
    sessions: profile.sessions,
    passed: profile.passed,
    warning: profile.warning,
    failed: profile.failed,
    policies: profile.policies.length,
    averageScore: profile.averageScore,
    averageResponseCoverageRate: profile.averageResponseCoverageRate,
    averageResponderPolicyCoverageRate: profile.averageResponderPolicyCoverageRate,
    averageResponderPolicyEvidenceCoverageRate: profile.averageResponderPolicyEvidenceCoverageRate,
    recommendations: profile.recommendations.length,
    evidenceRefs: profile.evidenceRefs.length
  });
}

export function summarizeOmegaCodeAgentSession(session: OmegaCodeAgentSession): JsonObject {
  const replSessionRecords = session.replSessionRecords ?? [];
  return cleanObject({
    protocol: session.protocol,
    caseFileId: session.caseFileId,
    status: session.status,
    sessionId: session.sessionId,
    mailboxSessionId: session.mailboxSessionId,
    planId: session.planId,
    workItemId: session.workItemId,
    workspaceRoot: session.workspaceRoot,
    latestInteractiveSessionRecordId: session.latestInteractiveSession?.id,
    latestEvalRecordId: session.latestEval?.id,
    delegatedWorkRecords: session.delegatedWorkRecords.length,
    replSessionRecords: replSessionRecords.length,
    patchRecords: session.patchRecords.length,
    dispatchRunRecords: session.dispatchRunRecords.length,
    workerPoolRecords: session.workerPoolRecords.length,
    blockers: session.blockers.length,
    nextActions: session.nextActions.length,
    evidenceRefs: session.evidenceRefs.length,
    artifactRefs: session.artifactRefs.length
  });
}

export function summarizeOmegaCodeWorkerReplSession(session: OmegaCodeWorkerReplSession): JsonObject {
  return cleanObject({
    protocol: session.protocol,
    replSessionId: session.replSessionId,
    status: session.status,
    sessionId: session.sessionId,
    baseDir: session.baseDir,
    turnsProcessed: session.turnsProcessed,
    failedTurns: session.failedTurns,
    stoppedReason: session.stoppedReason,
    artifactRefs: session.artifactRefs.length,
    evidenceRefs: session.evidenceRefs.length
  });
}

export function summarizeOmegaCodeWorkerPrototypeProof(proof: OmegaCodeWorkerPrototypeProof): JsonObject {
  return cleanObject({
    protocol: proof.protocol,
    proofId: proof.proofId,
    status: proof.status,
    passed: proof.passed,
    readinessStatus: proof.readinessStatus,
    sessionId: proof.sessionId,
    latestInteractiveSessionRecordId: proof.latestSession?.id,
    latestEvalRecordId: proof.latestEval?.id,
    latestReplSessionRecordId: proof.latestReplSession?.id,
    blockers: proof.blockers.length,
    evidenceRefs: proof.evidenceRefs.length,
    artifactRefs: proof.artifactRefs.length
  });
}

export function summarizeOmegaCapabilityRuntimeMeshPlan(plan: OmegaCapabilityRuntimeMeshPlan): JsonObject {
  return cleanObject({
    protocol: plan.protocol,
    meshId: plan.meshId,
    status: plan.status,
    objective: plan.objective,
    coordinatorId: plan.coordinator.id,
    planId: plan.planId,
    sessionId: plan.sessionId,
    lanes: plan.metrics.lanes,
    admittedLanes: plan.metrics.admittedLanes,
    autoSelectedLanes: plan.metrics.autoSelectedLanes,
    controlReadyLanes: plan.metrics.controlReadyLanes,
    attachedLanes: plan.metrics.attachedLanes,
    blockedLanes: plan.metrics.blockedLanes,
    admissionCoverageRate: plan.metrics.admissionCoverageRate,
    controlReadinessRate: plan.metrics.controlReadinessRate,
    evidenceCoverageRate: plan.metrics.evidenceCoverageRate,
    requiresControlReady: plan.controlPolicy.requiresControlReady,
    proofBeforeContinue: plan.checkpointPolicy.proofBeforeContinue,
    evidenceRefs: plan.evidenceRefs.length
  });
}

export function summarizeOmegaDelegatedWorkDispatchRunEval(evalReceipt: OmegaDelegatedWorkDispatchRunEval): JsonObject {
  return cleanObject({
    protocol: evalReceipt.protocol,
    evalId: evalReceipt.evalId,
    status: evalReceipt.status,
    score: evalReceipt.score,
    receiptId: evalReceipt.receiptId,
    planId: evalReceipt.planId,
    sessionId: evalReceipt.sessionId,
    dispatchRunRecordId: evalReceipt.dispatchRunRecordId,
    dispatched: evalReceipt.metrics.dispatched,
    processed: evalReceipt.metrics.processed,
    acknowledged: evalReceipt.metrics.acknowledged,
    pending: evalReceipt.metrics.pending,
    failed: evalReceipt.metrics.failed,
    workers: evalReceipt.metrics.workers,
    patchCaptures: evalReceipt.metrics.patchCaptures ?? 0,
    patchFilesChanged: evalReceipt.metrics.patchFilesChanged ?? 0,
    patchInsertions: evalReceipt.metrics.patchInsertions ?? 0,
    patchDeletions: evalReceipt.metrics.patchDeletions ?? 0,
    patchCaptureRate: evalReceipt.metrics.patchCaptureRate ?? 0,
    completionRate: evalReceipt.metrics.completionRate,
    acknowledgementRate: evalReceipt.metrics.acknowledgementRate,
    evidenceCoverageRate: evalReceipt.metrics.evidenceCoverageRate,
    findings: evalReceipt.findings.length,
    blockingFindings: evalReceipt.findings.filter((finding) => finding.severity === "blocking").length,
    warningFindings: evalReceipt.findings.filter((finding) => finding.severity === "warning").length,
    evidenceRefs: evalReceipt.evidenceRefs.length
  });
}

export function summarizeOmegaDelegatedWorkTeamOptimizationProfile(profile: OmegaDelegatedWorkTeamOptimizationProfile): JsonObject {
  return cleanObject({
    protocol: profile.protocol,
    profileId: profile.profileId,
    status: profile.status,
    planId: profile.planId,
    sessionId: profile.sessionId,
    sourceEvalKinds: profile.sourceEvalKinds,
    runs: profile.runs,
    dispatchRunEvals: profile.dispatchRunEvals,
    workerPoolEvals: profile.workerPoolEvals,
    passed: profile.passed,
    warning: profile.warning,
    failed: profile.failed,
    averageScore: profile.averageScore,
    averageCompletionRate: profile.averageCompletionRate,
    averageAcknowledgementRate: profile.averageAcknowledgementRate,
    averageEvidenceCoverageRate: profile.averageEvidenceCoverageRate,
    averageWorkerRetryRate: profile.averageWorkerRetryRate,
    averageWorkerRecoveryRate: profile.averageWorkerRecoveryRate,
    averageWorkerNonFailureRate: profile.averageWorkerNonFailureRate,
    averagePatchCaptureRate: profile.averagePatchCaptureRate ?? 0,
    averagePatchFilesChanged: profile.averagePatchFilesChanged ?? 0,
    recurringFindings: profile.recurringFindings.length,
    recommendations: profile.recommendations.length,
    evidenceRefs: profile.evidenceRefs.length
  });
}

export function isOmegaWorktreeLease(value: unknown): value is OmegaWorktreeLease {
  return isJsonObject(value)
    && value.protocol === OMEGA_WORKTREE_LEASE_PROTOCOL
    && typeof value.leaseId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.status === "string"
    && isJsonObject(value.owner)
    && Array.isArray(value.paths)
    && Array.isArray(value.generatedArtifactRefs)
    && typeof value.conflictPolicy === "string";
}

export function isOmegaWorktreeLeaseConflictEval(value: unknown): value is OmegaWorktreeLeaseConflictEval {
  return isJsonObject(value)
    && value.protocol === OMEGA_WORKTREE_LEASE_CONFLICT_EVAL_PROTOCOL
    && typeof value.evalId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.evaluatedAt === "string"
    && typeof value.status === "string"
    && typeof value.activeLeases === "number"
    && typeof value.ignoredLeases === "number"
    && Array.isArray(value.conflicts)
    && Array.isArray(value.evidenceRefs)
    && typeof value.summary === "string";
}

export function isOmegaWorktreeScopeHandoffEval(value: unknown): value is OmegaWorktreeScopeHandoffEval {
  return isJsonObject(value)
    && value.protocol === OMEGA_WORKTREE_SCOPE_HANDOFF_EVAL_PROTOCOL
    && typeof value.evalId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.evaluatedAt === "string"
    && typeof value.status === "string"
    && Array.isArray(value.writeScope)
    && Array.isArray(value.forbiddenScope)
    && Array.isArray(value.changedFiles)
    && Array.isArray(value.outsideWriteScopeFiles)
    && Array.isArray(value.forbiddenScopeFiles)
    && Array.isArray(value.findings)
    && Array.isArray(value.evidenceRefs)
    && typeof value.summary === "string";
}

export function isDelegatedWorkSession(value: unknown): value is DelegatedWorkSession {
  return isJsonObject(value)
    && value.protocol === OMEGA_DELEGATED_WORK_SESSION_PROTOCOL
    && typeof value.sessionId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.updatedAt === "string"
    && typeof value.status === "string"
    && typeof value.objective === "string"
    && typeof value.taskId === "string"
    && isJsonObject(value.worker)
    && isJsonObject(value.integrator)
    && isJsonObject(value.runtime)
    && Array.isArray(value.contextLeaseIds)
    && Array.isArray(value.worktreeLeaseIds)
    && isJsonObject(value.task)
    && isJsonObject(value.handoffMessage)
    && isJsonObject(value.commitment);
}

export function isOmegaCodeReviewReceipt(value: unknown): value is OmegaCodeReviewReceipt {
  return isJsonObject(value)
    && value.protocol === OMEGA_CODE_REVIEW_RECEIPT_PROTOCOL
    && typeof value.receiptId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.reviewedAt === "string"
    && typeof value.sessionId === "string"
    && isJsonObject(value.reviewer)
    && isJsonObject(value.implementer)
    && typeof value.status === "string"
    && typeof value.risk === "string"
    && Array.isArray(value.findings)
    && Array.isArray(value.commands);
}

export function isOmegaMergeReconciliationReceipt(value: unknown): value is OmegaMergeReconciliationReceipt {
  return isJsonObject(value)
    && value.protocol === OMEGA_MERGE_RECONCILIATION_RECEIPT_PROTOCOL
    && typeof value.receiptId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.reconciledAt === "string"
    && isJsonObject(value.integrator)
    && typeof value.status === "string"
    && Array.isArray(value.sessionIds)
    && Array.isArray(value.reviewReceiptIds);
}

export function isOmegaRestCycleConsolidation(value: unknown): value is OmegaRestCycleConsolidation {
  return isJsonObject(value)
    && value.protocol === OMEGA_REST_CYCLE_CONSOLIDATION_PROTOCOL
    && typeof value.receiptId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.consolidatedAt === "string"
    && typeof value.status === "string"
    && Array.isArray(value.sessionIds)
    && Array.isArray(value.mergeReceiptIds);
}

export function isOmegaDelegatedWorkOrder(value: unknown): value is OmegaDelegatedWorkOrder {
  return isJsonObject(value)
    && value.protocol === OMEGA_DELEGATED_WORK_ORDER_PROTOCOL
    && typeof value.workOrderId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.status === "string"
    && typeof value.lane === "string"
    && typeof value.objective === "string"
    && Array.isArray(value.writeScope)
    && Array.isArray(value.forbiddenScope)
    && Array.isArray(value.evidenceInputs)
    && typeof value.verificationCommand === "string"
    && typeof value.handoffFormat === "string"
    && typeof value.mergeGate === "string"
    && typeof value.mergeBlocked === "boolean"
    && Array.isArray(value.unknownFields)
    && Array.isArray(value.evidenceRefs);
}

export function isOmegaDelegatedWorkDispatchPlan(value: unknown): value is OmegaDelegatedWorkDispatchPlan {
  return isJsonObject(value)
    && value.protocol === OMEGA_DELEGATED_WORK_DISPATCH_PLAN_PROTOCOL
    && typeof value.planId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.updatedAt === "string"
    && typeof value.status === "string"
    && typeof value.sessionId === "string"
    && typeof value.objective === "string"
    && isJsonObject(value.from)
    && typeof value.threadId === "string"
    && Array.isArray(value.participants)
    && Array.isArray(value.workItems)
    && Array.isArray(value.evidenceRefs);
}

export function isOmegaDelegatedWorkDispatchRunReceipt(value: unknown): value is OmegaDelegatedWorkDispatchRunReceipt {
  return isJsonObject(value)
    && value.protocol === OMEGA_DELEGATED_WORK_DISPATCH_RUN_PROTOCOL
    && typeof value.receiptId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.status === "string"
    && typeof value.planId === "string"
    && typeof value.sessionId === "string"
    && Array.isArray(value.deliveryIds)
    && Array.isArray(value.delegatedWorkRecordIds)
    && Array.isArray(value.workers)
    && typeof value.dispatched === "number"
    && typeof value.processed === "number"
    && typeof value.acknowledged === "number"
    && typeof value.pending === "number"
    && typeof value.failed === "number"
    && Array.isArray(value.evidenceRefs)
    && typeof value.summary === "string";
}

export function isOmegaDelegatedWorkerSupervisorPoolReceipt(value: unknown): value is OmegaDelegatedWorkerSupervisorPoolReceipt {
  return isJsonObject(value)
    && value.protocol === OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_PROTOCOL
    && typeof value.receiptId === "string"
    && typeof value.poolId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.status === "string"
    && isJsonObject(value.supervisor)
    && typeof value.workerExecutionMode === "string"
    && typeof value.workerConcurrency === "number"
    && Array.isArray(value.workers)
    && Array.isArray(value.deliveryIds)
    && Array.isArray(value.delegatedWorkRecordIds)
    && isJsonObject(value.metrics)
    && Array.isArray(value.evidenceRefs)
    && typeof value.summary === "string";
}

export function isOmegaDelegatedWorkerSupervisorPoolEval(value: unknown): value is OmegaDelegatedWorkerSupervisorPoolEval {
  return isJsonObject(value)
    && value.protocol === OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_EVAL_PROTOCOL
    && typeof value.evalId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.evaluatedAt === "string"
    && typeof value.status === "string"
    && typeof value.score === "number"
    && typeof value.receiptId === "string"
    && typeof value.poolId === "string"
    && isJsonObject(value.metrics)
    && Array.isArray(value.findings)
    && Array.isArray(value.evidenceRefs)
    && typeof value.summary === "string";
}

export function isOmegaInteractiveWorkerSession(value: unknown): value is OmegaInteractiveWorkerSession {
  return isJsonObject(value)
    && value.protocol === OMEGA_INTERACTIVE_WORKER_SESSION_PROTOCOL
    && typeof value.receiptId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.capturedAt === "string"
    && typeof value.status === "string"
    && typeof value.sessionId === "string"
    && typeof value.mailboxSessionId === "string"
    && typeof value.objective === "string"
    && isJsonObject(value.supervisor)
    && Array.isArray(value.workers)
    && Array.isArray(value.turns)
    && isJsonObject(value.metrics)
    && Array.isArray(value.evidenceRefs)
    && Array.isArray(value.artifactRefs)
    && typeof value.summary === "string";
}

export function isOmegaInteractiveWorkerSessionEval(value: unknown): value is OmegaInteractiveWorkerSessionEval {
  return isJsonObject(value)
    && value.protocol === OMEGA_INTERACTIVE_WORKER_SESSION_EVAL_PROTOCOL
    && typeof value.evalId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.evaluatedAt === "string"
    && typeof value.status === "string"
    && typeof value.score === "number"
    && typeof value.receiptId === "string"
    && typeof value.sessionId === "string"
    && isJsonObject(value.metrics)
    && Array.isArray(value.findings)
    && Array.isArray(value.evidenceRefs)
    && typeof value.summary === "string";
}

export function isOmegaCodeAgentSession(value: unknown): value is OmegaCodeAgentSession {
  return isJsonObject(value)
    && value.protocol === OMEGA_CODE_AGENT_SESSION_PROTOCOL
    && typeof value.caseFileId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.updatedAt === "string"
    && typeof value.status === "string"
    && typeof value.sessionId === "string"
    && Array.isArray(value.delegatedWorkRecords)
    && (value.replSessionRecords === undefined || Array.isArray(value.replSessionRecords))
    && Array.isArray(value.patchRecords)
    && Array.isArray(value.dispatchRunRecords)
    && Array.isArray(value.workerPoolRecords)
    && isJsonObject(value.readiness)
    && Array.isArray(value.blockers)
    && Array.isArray(value.nextActions)
    && Array.isArray(value.evidenceRefs)
    && Array.isArray(value.artifactRefs)
    && typeof value.summary === "string";
}

export function isOmegaCodeWorkerReplSession(value: unknown): value is OmegaCodeWorkerReplSession {
  return isJsonObject(value)
    && value.protocol === OMEGA_CODE_WORKER_REPL_SESSION_PROTOCOL
    && value.action === "code-worker.repl"
    && typeof value.replSessionId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.status === "string"
    && typeof value.baseDir === "string"
    && typeof value.sessionId === "string"
    && typeof value.turnsProcessed === "number"
    && typeof value.failedTurns === "number"
    && typeof value.stoppedReason === "string"
    && Array.isArray(value.artifactRefs)
    && Array.isArray(value.evidenceRefs)
    && Array.isArray(value.turns)
    && typeof value.summary === "string";
}

export function isOmegaCodeWorkerPrototypeProof(value: unknown): value is OmegaCodeWorkerPrototypeProof {
  return isJsonObject(value)
    && value.protocol === OMEGA_CODE_WORKER_PROTOTYPE_PROOF_PROTOCOL
    && value.action === "code-worker.proof"
    && typeof value.proofId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.generatedAt === "string"
    && typeof value.status === "string"
    && typeof value.passed === "boolean"
    && typeof value.readinessStatus === "string"
    && typeof value.baseDir === "string"
    && typeof value.storePath === "string"
    && typeof value.mailboxStorePath === "string"
    && typeof value.sessionId === "string"
    && isJsonObject(value.gates)
    && Array.isArray(value.blockers)
    && isJsonObject(value.mailbox)
    && Array.isArray(value.evidenceRefs)
    && Array.isArray(value.artifactRefs)
    && isJsonObject(value.next)
    && typeof value.summary === "string";
}

export function isOmegaInteractiveWorkerResponderPolicyOptimizationProfile(
  value: unknown
): value is OmegaInteractiveWorkerResponderPolicyOptimizationProfile {
  return isJsonObject(value)
    && value.protocol === OMEGA_INTERACTIVE_WORKER_RESPONDER_POLICY_OPTIMIZATION_PROTOCOL
    && typeof value.profileId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.status === "string"
    && Array.isArray(value.sourceEvalIds)
    && Array.isArray(value.sourceReceiptIds)
    && typeof value.sessions === "number"
    && Array.isArray(value.policies)
    && typeof value.averageScore === "number"
    && typeof value.averageResponderPolicyCoverageRate === "number"
    && Array.isArray(value.recommendations)
    && Array.isArray(value.evidenceRefs)
    && typeof value.summary === "string";
}

export function isOmegaCapabilityRuntimeMeshPlan(value: unknown): value is OmegaCapabilityRuntimeMeshPlan {
  return isJsonObject(value)
    && value.protocol === OMEGA_CAPABILITY_RUNTIME_MESH_PLAN_PROTOCOL
    && typeof value.meshId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.updatedAt === "string"
    && typeof value.status === "string"
    && typeof value.objective === "string"
    && isJsonObject(value.coordinator)
    && Array.isArray(value.lanes)
    && isJsonObject(value.controlPolicy)
    && isJsonObject(value.checkpointPolicy)
    && isJsonObject(value.metrics)
    && Array.isArray(value.evidenceRefs)
    && typeof value.summary === "string";
}

export function isOmegaDelegatedWorkDispatchRunEval(value: unknown): value is OmegaDelegatedWorkDispatchRunEval {
  return isJsonObject(value)
    && value.protocol === OMEGA_DELEGATED_WORK_DISPATCH_RUN_EVAL_PROTOCOL
    && typeof value.evalId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.evaluatedAt === "string"
    && typeof value.status === "string"
    && typeof value.score === "number"
    && typeof value.receiptId === "string"
    && typeof value.planId === "string"
    && typeof value.sessionId === "string"
    && isJsonObject(value.metrics)
    && Array.isArray(value.findings)
    && Array.isArray(value.evidenceRefs)
    && typeof value.summary === "string";
}

export function isOmegaDelegatedWorkTeamOptimizationProfile(value: unknown): value is OmegaDelegatedWorkTeamOptimizationProfile {
  return isJsonObject(value)
    && value.protocol === OMEGA_DELEGATED_WORK_TEAM_OPTIMIZATION_PROTOCOL
    && typeof value.profileId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.status === "string"
    && Array.isArray(value.sourceEvalIds)
    && Array.isArray(value.sourceEvalKinds)
    && Array.isArray(value.sourceReceiptIds)
    && typeof value.runs === "number"
    && typeof value.dispatchRunEvals === "number"
    && typeof value.workerPoolEvals === "number"
    && typeof value.averageScore === "number"
    && Array.isArray(value.recurringFindings)
    && Array.isArray(value.recommendations)
    && Array.isArray(value.evidenceRefs)
    && typeof value.summary === "string";
}

function normalizeDispatchPlanItems(
  input: readonly CreateOmegaDelegatedWorkDispatchItemInput[],
  context: {
    readonly planId: string;
    readonly sessionId: string;
    readonly threadId: string;
    readonly conversationId?: string;
    readonly createdAt: string;
    readonly from: AgentReference;
    readonly defaultTo?: AgentReference | AgentEndpoint;
  }
): OmegaDelegatedWorkDispatchItem[] {
  return input.map((item, index) => {
    const workItemId = optionalText(item.workItemId) ?? optionalText(item.id) ?? `work-${index + 1}`;
    const to = agentReference(item.to ?? context.defaultTo ?? { id: "agent:worker", kind: "subagent" });
    const from = agentReference(item.from ?? context.from);
    const threadId = optionalText(item.threadId) ?? context.threadId;
    return cleanObject({
      workItemId,
      deliveryId: optionalText(item.deliveryId) ?? `delivery_${sanitizeDispatchId(context.sessionId)}_${index + 1}_${sanitizeDispatchId(workItemId)}`,
      messageId: optionalText(item.messageId) ?? `msg_${sanitizeDispatchId(context.sessionId)}_${index + 1}_${sanitizeDispatchId(workItemId)}`,
      from,
      to,
      intent: item.intent ?? "delegation",
      content: item.content,
      threadId,
      conversationId: optionalText(item.conversationId) ?? context.conversationId,
      createdAt: optionalText(item.createdAt) ?? context.createdAt,
      availableAt: optionalText(item.availableAt),
      expiresAt: optionalText(item.expiresAt),
      expectedResponseBy: optionalText(item.expectedResponseBy),
      requiresAck: item.requiresAck ?? true,
      contextRefs: uniqueStrings(item.contextRefs ?? []),
      memoryRefs: uniqueStrings(item.memoryRefs ?? []),
      artifactRefs: uniqueStrings(item.artifactRefs ?? []),
      traceRefs: uniqueStrings(item.traceRefs ?? []),
      evidenceRefs: uniqueStrings(item.evidenceRefs ?? []),
      capabilities: uniqueStrings(item.capabilities ?? []),
      metadata: item.metadata
    }) as unknown as OmegaDelegatedWorkDispatchItem;
  });
}

function normalizeDispatchPlanParticipants(
  input: readonly CreateOmegaDelegatedWorkDispatchParticipantInput[],
  from: AgentReference,
  workItems: readonly OmegaDelegatedWorkDispatchItem[]
): OmegaDelegatedWorkDispatchParticipant[] {
  const participants: OmegaDelegatedWorkDispatchParticipant[] = input.map((participant) => cleanObject({
    endpoint: agentReference(participant.endpoint),
    role: participant.role,
    required: participant.required,
    capabilities: uniqueStrings(participant.capabilities ?? []),
    metadata: participant.metadata
  }) as unknown as OmegaDelegatedWorkDispatchParticipant);
  participants.push({
    endpoint: from,
    role: "main",
    required: true,
    capabilities: []
  });
  for (const item of workItems) {
    participants.push({
      endpoint: item.to,
      role: "worker",
      capabilities: item.capabilities
    });
  }
  const seen = new Set<string>();
  return participants.filter((participant) => {
    const key = `${participant.role}:${participant.endpoint.id}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function normalizeDispatchRunWorkers(
  input: readonly CreateOmegaDelegatedWorkDispatchRunWorkerInput[]
): OmegaDelegatedWorkDispatchRunWorker[] {
  return input.map((worker) => {
    const exitCode = Math.floor(worker.exitCode ?? 0);
    const status = worker.status ?? (exitCode === 0 ? "succeeded" : "failed");
    return cleanObject({
      workerId: optionalText(worker.workerId) ?? "agent:worker",
      deliveryIds: uniqueStrings(worker.deliveryIds ?? []),
      delegatedWorkRecordIds: uniqueStrings(worker.delegatedWorkRecordIds ?? []),
      exitCode,
      status,
      evidenceRefs: uniqueStrings([
        ...(worker.evidenceRefs ?? []),
        ...(worker.delegatedWorkRecordIds ?? []).map((recordId) => `omega://delegated-work-artifact-records/${recordId}`)
      ]),
      metadata: worker.metadata
    }) as unknown as OmegaDelegatedWorkDispatchRunWorker;
  });
}

function normalizeSupervisorPoolWorkers(
  input: readonly CreateOmegaDelegatedWorkerSupervisorPoolWorkerInput[]
): OmegaDelegatedWorkerSupervisorPoolWorker[] {
  return input.map((worker) => {
    const delegatedWorkRecordIds = uniqueStrings(worker.delegatedWorkRecordIds ?? []);
    const retryDeliveryIds = uniqueStrings(worker.retryDeliveryIds ?? []);
    const processed = positiveInt(worker.processed, delegatedWorkRecordIds.length);
    const acknowledged = positiveInt(worker.acknowledged, processed);
    const failed = positiveInt(worker.failed, worker.exitCode !== undefined && worker.exitCode !== 0 ? 1 : 0);
    const pending = positiveInt(worker.pending, Math.max(0, (worker.deliveryIds ?? []).length - acknowledged));
    const retried = positiveInt(worker.retried, retryDeliveryIds.length);
    const attempts = positiveInt(worker.attempts, Math.max(1, retried + 1));
    const status = worker.status ?? supervisorPoolWorkerStatus({
      processed,
      failed,
      pending,
      exitCode: worker.exitCode
    });
    return cleanObject({
      workerId: optionalText(worker.workerId) ?? "agent:worker",
      status,
      adapterId: optionalText(worker.adapterId),
      adapterRecordId: optionalText(worker.adapterRecordId),
      runtimeKind: optionalText(worker.runtimeKind),
      roles: uniqueStrings(worker.roles ?? []),
      capabilityRefs: uniqueStrings(worker.capabilityRefs ?? []),
      deliveryIds: uniqueStrings(worker.deliveryIds ?? []),
      retryDeliveryIds,
      delegatedWorkRecordIds,
      attempts,
      retried,
      processed,
      acknowledged,
      pending,
      failed,
      exitCode: worker.exitCode !== undefined ? Math.floor(worker.exitCode) : undefined,
      stoppedReason: optionalText(worker.stoppedReason),
      evidenceRefs: uniqueStrings([
        ...(worker.evidenceRefs ?? []),
        ...delegatedWorkRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`)
      ]),
      metadata: worker.metadata
    }) as unknown as OmegaDelegatedWorkerSupervisorPoolWorker;
  });
}

function dispatchRunStatus(input: {
  readonly dispatched: number;
  readonly processed: number;
  readonly acknowledged: number;
  readonly pending: number;
  readonly failed: number;
}): OmegaDelegatedWorkDispatchRunStatus {
  if (input.dispatched === 0 || (input.processed === 0 && input.pending > 0)) {
    return "blocked";
  }
  if (input.failed > 0) {
    return input.processed > input.failed ? "partial" : "failed";
  }
  if (input.pending > 0 || input.processed < input.dispatched || input.acknowledged < input.processed) {
    return "partial";
  }
  return "succeeded";
}

function dispatchRunSummary(
  status: OmegaDelegatedWorkDispatchRunStatus,
  dispatched: number,
  processed: number,
  acknowledged: number,
  pending: number,
  failed: number,
  workers: number
): string {
  return `${status}: dispatched ${dispatched} deliver${dispatched === 1 ? "y" : "ies"}, processed ${processed}, acknowledged ${acknowledged}, pending ${pending}, failed ${failed} across ${workers} worker${workers === 1 ? "" : "s"}.`;
}

function supervisorPoolWorkerStatus(input: {
  readonly processed: number;
  readonly failed: number;
  readonly pending: number;
  readonly exitCode?: number | undefined;
}): OmegaDelegatedWorkerSupervisorPoolWorkerStatus {
  if (input.exitCode !== undefined && input.exitCode !== 0) {
    return "failed";
  }
  if (input.failed > 0) {
    return "failed";
  }
  if (input.processed === 0 && input.pending === 0) {
    return "idle";
  }
  return "ready";
}

function supervisorPoolMetrics(
  workers: readonly OmegaDelegatedWorkerSupervisorPoolWorker[],
  dispatched: number,
  retried: number,
  workerConcurrency: number
): OmegaDelegatedWorkerSupervisorPoolMetrics {
  const processed = workers.reduce((sum, worker) => sum + worker.processed, 0);
  const acknowledged = workers.reduce((sum, worker) => sum + worker.acknowledged, 0);
  const pending = workers.reduce((sum, worker) => sum + worker.pending, 0);
  const failed = workers.reduce((sum, worker) => sum + worker.failed, 0);
  const failedWorkers = workers.filter((worker) => worker.status === "failed" || worker.exitCode !== undefined && worker.exitCode !== 0).length;
  const blockedWorkers = workers.filter((worker) => worker.status === "blocked").length;
  const idleWorkers = workers.filter((worker) => worker.status === "idle").length;
  const readyWorkers = workers.filter((worker) => worker.status === "ready").length;
  const workersWithEvidence = workers.filter((worker) => worker.delegatedWorkRecordIds.length > 0 && worker.evidenceRefs.length > 0).length;
  const expectedEvidenceActors = Math.max(1, workers.length);
  const workerFailures = failedWorkers + blockedWorkers;
  return {
    workers: workers.length,
    readyWorkers,
    idleWorkers,
    failedWorkers,
    blockedWorkers,
    dispatched,
    retried,
    processed,
    acknowledged,
    pending,
    failed,
    workerFailures,
    completionRate: ratio(processed, dispatched),
    acknowledgementRate: ratio(acknowledged, processed),
    nonFailureRate: workers.length === 0 ? 0 : ratio(workers.length - workerFailures, workers.length),
    evidenceCoverageRate: workersWithEvidence / expectedEvidenceActors,
    maxConcurrency: workerConcurrency
  };
}

function supervisorPoolStatus(metrics: OmegaDelegatedWorkerSupervisorPoolMetrics): OmegaDelegatedWorkerSupervisorPoolStatus {
  if (metrics.workers === 0 || metrics.blockedWorkers > 0) {
    return "blocked";
  }
  if (metrics.failedWorkers > 0 || metrics.failed > 0 || metrics.pending > 0 || metrics.completionRate < 1 || metrics.acknowledgementRate < 1) {
    return "degraded";
  }
  return "ready";
}

function supervisorPoolSummary(
  status: OmegaDelegatedWorkerSupervisorPoolStatus,
  metrics: OmegaDelegatedWorkerSupervisorPoolMetrics,
  poolId: string
): string {
  return `${status}: supervisor pool ${poolId} processed ${metrics.processed}/${metrics.dispatched} deliver${metrics.dispatched === 1 ? "y" : "ies"} across ${metrics.workers} worker${metrics.workers === 1 ? "" : "s"}; retried ${metrics.retried}, ready ${metrics.readyWorkers}, idle ${metrics.idleWorkers}, failed ${metrics.failedWorkers}, blocked ${metrics.blockedWorkers}.`;
}

function supervisorPoolEvalMetrics(receipt: OmegaDelegatedWorkerSupervisorPoolReceipt): OmegaDelegatedWorkerSupervisorPoolEvalMetrics {
  const retryingWorkers = receipt.workers.filter((worker) => worker.retried > 0);
  const recoveredWorkers = retryingWorkers.filter((worker) => worker.status === "ready" && worker.exitCode !== undefined && worker.exitCode === 0).length;
  const totalAttempts = receipt.workers.reduce((sum, worker) => sum + worker.attempts, 0);
  return {
    ...receipt.metrics,
    retryRate: ratio(receipt.metrics.retried, Math.max(1, receipt.metrics.dispatched)),
    averageAttemptsPerWorker: receipt.workers.length === 0 ? 0 : totalAttempts / receipt.workers.length,
    recoveredWorkers,
    recoveryRate: retryingWorkers.length === 0 ? 1 : ratio(recoveredWorkers, retryingWorkers.length)
  };
}

function supervisorPoolEvalFindings(
  receipt: OmegaDelegatedWorkerSupervisorPoolReceipt,
  metrics: OmegaDelegatedWorkerSupervisorPoolEvalMetrics,
  minimumScore: number | undefined
): OmegaDelegatedWorkerSupervisorPoolEvalFinding[] {
  const findings: OmegaDelegatedWorkerSupervisorPoolEvalFinding[] = [];
  const receiptEvidenceRef = `omega://delegated-worker-supervisor-pools/${receipt.receiptId}`;
  if (metrics.workers === 0) {
    findings.push(supervisorPoolEvalFinding(
      "worker_pool_no_workers",
      "blocking",
      "workers",
      "Worker supervisor pool had no workers.",
      [receiptEvidenceRef]
    ));
  }
  if (receipt.status === "blocked") {
    findings.push(supervisorPoolEvalFinding(
      "worker_pool_blocked_status",
      "blocking",
      "status",
      "Worker supervisor pool is blocked.",
      [receiptEvidenceRef]
    ));
  } else if (receipt.status === "degraded") {
    findings.push(supervisorPoolEvalFinding(
      "worker_pool_degraded_status",
      "warning",
      "status",
      "Worker supervisor pool is degraded and needs manager review before promotion.",
      [receiptEvidenceRef]
    ));
  }
  if (metrics.processed < metrics.dispatched) {
    findings.push(supervisorPoolEvalFinding(
      "worker_pool_incomplete_processing",
      "blocking",
      "completionRate",
      `Only ${metrics.processed} of ${metrics.dispatched} supervised deliveries produced delegated-work records.`,
      [receiptEvidenceRef]
    ));
  }
  if (metrics.acknowledged < metrics.processed) {
    findings.push(supervisorPoolEvalFinding(
      "worker_pool_unclosed_acknowledgements",
      "blocking",
      "acknowledgementRate",
      `Only ${metrics.acknowledged} of ${metrics.processed} processed deliveries were acknowledged.`,
      [receiptEvidenceRef]
    ));
  }
  if (metrics.workerFailures > 0 || metrics.failed > 0) {
    findings.push(supervisorPoolEvalFinding(
      "worker_pool_worker_failures",
      "blocking",
      "workerFailures",
      `${Math.max(metrics.workerFailures, metrics.failed)} worker failure signal${Math.max(metrics.workerFailures, metrics.failed) === 1 ? "" : "s"} remained after supervision.`,
      receipt.workers.flatMap((worker) => worker.evidenceRefs)
    ));
  }
  if (metrics.evidenceCoverageRate < 1) {
    findings.push(supervisorPoolEvalFinding(
      "worker_pool_evidence_coverage_incomplete",
      "warning",
      "evidenceCoverageRate",
      `Evidence coverage is ${(metrics.evidenceCoverageRate * 100).toFixed(1)}%.`,
      receipt.evidenceRefs
    ));
  }
  if (metrics.retried > 0 && metrics.recoveryRate < 1) {
    findings.push(supervisorPoolEvalFinding(
      "worker_pool_retry_recovery_incomplete",
      "blocking",
      "recoveryRate",
      `Only ${(metrics.recoveryRate * 100).toFixed(1)}% of retried workers recovered.`,
      receipt.retryDeliveryIds.map((deliveryId) => `omega://agent-mailbox-deliveries/${deliveryId}`)
    ));
  } else if (metrics.retried > 0) {
    findings.push(supervisorPoolEvalFinding(
      "worker_pool_retry_recovered",
      "info",
      "retried",
      `${metrics.retried} retry deliver${metrics.retried === 1 ? "y" : "ies"} recovered under policy.`,
      receipt.retryDeliveryIds.map((deliveryId) => `omega://agent-mailbox-deliveries/${deliveryId}`)
    ));
  }
  const score = supervisorPoolEvalScore(metrics);
  if (minimumScore !== undefined && score < minimumScore) {
    findings.push(supervisorPoolEvalFinding(
      "worker_pool_score_below_minimum",
      "blocking",
      "score",
      `Worker supervisor pool score ${score.toFixed(3)} is below required minimum ${minimumScore.toFixed(3)}.`,
      [receiptEvidenceRef],
      { score, minimumScore }
    ));
  }
  return findings;
}

function supervisorPoolEvalScore(metrics: OmegaDelegatedWorkerSupervisorPoolEvalMetrics): number {
  const retryStability = Math.max(0, 1 - Math.min(1, metrics.retryRate));
  const score =
    metrics.completionRate * 0.3 +
    metrics.acknowledgementRate * 0.2 +
    metrics.nonFailureRate * 0.2 +
    metrics.evidenceCoverageRate * 0.15 +
    metrics.recoveryRate * 0.1 +
    retryStability * 0.05;
  return Math.max(0, Math.min(1, Number(score.toFixed(6))));
}

function supervisorPoolEvalStatus(
  score: number,
  findings: readonly OmegaDelegatedWorkerSupervisorPoolEvalFinding[]
): OmegaDelegatedWorkerSupervisorPoolEvalStatus {
  if (findings.some((finding) => finding.severity === "blocking")) {
    return "failed";
  }
  if (findings.some((finding) => finding.severity === "warning") || score < 0.9) {
    return "warning";
  }
  return "passed";
}

function supervisorPoolEvalFinding(
  id: string,
  severity: OmegaDelegatedWorkerSupervisorPoolEvalFindingSeverity,
  metric: string,
  summary: string,
  evidenceRefs: readonly string[],
  metadata?: JsonObject
): OmegaDelegatedWorkerSupervisorPoolEvalFinding {
  return cleanObject({
    id,
    severity,
    metric,
    summary,
    evidenceRefs: uniqueStrings(evidenceRefs),
    metadata
  }) as unknown as OmegaDelegatedWorkerSupervisorPoolEvalFinding;
}

function interactiveWorkerSupervisor(
  session: AgentMailboxSession,
  override: AgentReference | AgentEndpoint | undefined
): AgentReference {
  if (override !== undefined) {
    return agentReference(override);
  }
  const participant = session.participants.find((item) => item.role === "main" || item.role === "integrator") ??
    session.participants.find((item) => item.role !== "worker");
  return agentReference(participant?.endpoint ?? { id: "agent:main", kind: "agent" });
}

function interactiveWorkerParticipants(
  session: AgentMailboxSession,
  role: AgentMailboxParticipantRole,
  overrides: readonly (AgentReference | AgentEndpoint)[] | undefined,
  supervisor: AgentReference
): AgentReference[] {
  const participants = overrides !== undefined && overrides.length > 0
    ? overrides.map((item) => agentReference(item))
    : session.participants
        .filter((item) => item.role === role)
        .map((item) => agentReference(item.endpoint));
  const seen = new Set<string>();
  return participants.filter((participant) => {
    if (participant.id === supervisor.id || seen.has(participant.id)) {
      return false;
    }
    seen.add(participant.id);
    return true;
  });
}

function normalizeInteractiveWorkerTurns(
  deliveries: readonly AgentMailboxDelivery[],
  supervisor: AgentReference,
  workers: readonly AgentReference[]
): OmegaInteractiveWorkerTurn[] {
  const workerIds = new Set(workers.map((worker) => worker.id));
  return [...deliveries].sort((left, right) => left.sequence - right.sequence || left.id.localeCompare(right.id)).map((delivery) => {
    const direction = interactiveWorkerTurnDirection(delivery, supervisor.id, workerIds);
    const kind = interactiveWorkerTurnKind(delivery, direction);
    const evidenceRefs = uniqueStrings([
      ...delivery.evidenceRefs,
      ...(delivery.message.traceRefs ?? []),
      ...(delivery.acknowledgement?.evidenceRefs ?? [])
    ]);
    const artifactRefs = uniqueStrings([
      ...(delivery.message.artifactRefs ?? []),
      ...(delivery.acknowledgement?.artifactRefs ?? [])
    ]);
    return cleanObject({
      protocol: OMEGA_INTERACTIVE_WORKER_TURN_PROTOCOL,
      id: `turn-${delivery.sequence}-${sanitizeId(delivery.id)}`,
      deliveryId: delivery.id,
      sequence: delivery.sequence,
      at: delivery.message.timestamp,
      from: delivery.message.from,
      to: delivery.message.to,
      intent: delivery.message.intent,
      direction,
      kind,
      status: delivery.status,
      acknowledgementStatus: delivery.acknowledgement?.status,
      requiresAck: delivery.requiresAck,
      threadId: delivery.threadId,
      taskId: delivery.message.taskId,
      contentSummary: delivery.message.contentSummary ?? interactiveWorkerContentSummary(delivery.message.content),
      evidenceRefs,
      artifactRefs,
      metadata: cleanObject({
        ...(delivery.message.metadata ?? {}),
        ...(delivery.metadata ?? {}),
        mailboxDeliveryId: delivery.id,
        mailboxSequence: delivery.sequence
      })
    }) as unknown as OmegaInteractiveWorkerTurn;
  });
}

function interactiveWorkerTurnDirection(
  delivery: AgentMailboxDelivery,
  supervisorId: string,
  workerIds: ReadonlySet<string>
): OmegaInteractiveWorkerTurnDirection {
  const fromId = delivery.message.from.id;
  const toId = delivery.message.to.id;
  if (fromId === supervisorId && workerIds.has(toId)) {
    return "supervisor_to_worker";
  }
  if (workerIds.has(fromId) && toId === supervisorId) {
    return "worker_to_supervisor";
  }
  if (workerIds.has(fromId) && workerIds.has(toId)) {
    return "worker_to_worker";
  }
  return "external";
}

function interactiveWorkerTurnKind(
  delivery: AgentMailboxDelivery,
  direction: OmegaInteractiveWorkerTurnDirection
): OmegaInteractiveWorkerTurnKind {
  const metadataKind = interactiveWorkerTurnKindFromMetadata(delivery.message.metadata) ??
    interactiveWorkerTurnKindFromMetadata(delivery.metadata);
  if (metadataKind !== undefined) {
    return metadataKind;
  }
  if (delivery.message.intent === "delegation" || delivery.message.intent === "handoff") {
    return "delegation";
  }
  if (delivery.message.intent === "approval") {
    return "review";
  }
  if (delivery.message.intent === "context") {
    return "control";
  }
  if (direction === "worker_to_supervisor") {
    if (delivery.message.intent === "status") return "progress";
    if (delivery.message.intent === "request" || delivery.message.intent === "negotiation") return "question";
    if (delivery.message.intent === "response") return "result";
  }
  if (direction === "supervisor_to_worker") {
    if (delivery.message.intent === "response" || delivery.message.intent === "negotiation") return "answer";
    if (delivery.message.intent === "request" || delivery.message.intent === "status") return "control";
  }
  return "event";
}

function interactiveWorkerTurnKindFromMetadata(metadata: JsonObject | undefined): OmegaInteractiveWorkerTurnKind | undefined {
  const raw = metadataString(metadata, "workerTurnKind") ??
    metadataString(metadata, "interactiveWorkerTurnKind") ??
    metadataString(metadata, "eventKind") ??
    metadataString(metadata, "kind");
  const normalized = raw?.replace(/-/g, "_");
  if (
    normalized === "delegation" ||
    normalized === "progress" ||
    normalized === "question" ||
    normalized === "answer" ||
    normalized === "result" ||
    normalized === "review" ||
    normalized === "control" ||
    normalized === "event"
  ) {
    return normalized;
  }
  return undefined;
}

function interactiveWorkerSessionMetrics(turns: readonly OmegaInteractiveWorkerTurn[]): OmegaInteractiveWorkerSessionMetrics {
  const supervisorToWorkerTurns = turns.filter((turn) => turn.direction === "supervisor_to_worker").length;
  const workerToSupervisorTurns = turns.filter((turn) => turn.direction === "worker_to_supervisor").length;
  const workerToWorkerTurns = turns.filter((turn) => turn.direction === "worker_to_worker").length;
  const externalTurns = turns.filter((turn) => turn.direction === "external").length;
  const workerProgressEvents = turns.filter((turn) => turn.direction === "worker_to_supervisor" && turn.kind === "progress").length;
  const workerQuestions = turns.filter((turn) => turn.direction === "worker_to_supervisor" && turn.kind === "question").length;
  const supervisorResponses = turns.filter((turn) => turn.direction === "supervisor_to_worker" && (turn.kind === "answer" || turn.kind === "control" || turn.kind === "review" || turn.kind === "delegation")).length;
  const workerResults = turns.filter((turn) => turn.direction === "worker_to_supervisor" && turn.kind === "result").length;
  const acknowledgedTurns = turns.filter((turn) => turn.status === "acknowledged" || turn.acknowledgementStatus !== undefined).length;
  const pendingTurns = turns.filter((turn) => turn.requiresAck && (turn.status === "queued" || turn.status === "claimed" || turn.status === "expired")).length;
  const blockedTurns = turns.filter((turn) => turn.status === "blocked").length;
  const failedTurns = turns.filter((turn) => turn.status === "failed" || turn.status === "cancelled").length;
  const evidenceBearingTurns = turns.filter((turn) => turn.evidenceRefs.length > 0).length;
  const artifactBearingTurns = turns.filter((turn) => turn.artifactRefs.length > 0).length;
  const responderPolicyAnswerTurns = turns.filter(interactiveWorkerResponderPolicyAnswerTurn);
  const responderPolicyAnswers = responderPolicyAnswerTurns.length;
  const responderPolicyEvidenceBearingAnswers = responderPolicyAnswerTurns.filter((turn) => turn.evidenceRefs.length > 0).length;
  const responderPolicyArtifactBearingAnswers = responderPolicyAnswerTurns.filter((turn) => turn.artifactRefs.length > 0).length;
  const uniqueResponderPolicies = interactiveWorkerResponderPolicyObservations(turns).length;
  const unresolvedWorkerAsks = interactiveWorkerUnresolvedAsks(turns);
  const ackRequired = turns.filter((turn) => turn.requiresAck).length;
  return {
    turns: turns.length,
    supervisorToWorkerTurns,
    workerToSupervisorTurns,
    workerToWorkerTurns,
    externalTurns,
    workerProgressEvents,
    workerQuestions,
    supervisorResponses,
    workerResults,
    acknowledgedTurns,
    pendingTurns,
    blockedTurns,
    failedTurns,
    evidenceBearingTurns,
    artifactBearingTurns,
    responderPolicyAnswers,
    responderPolicyEvidenceBearingAnswers,
    responderPolicyArtifactBearingAnswers,
    uniqueResponderPolicies,
    unresolvedWorkerAsks,
    bidirectional: supervisorToWorkerTurns > 0 && workerToSupervisorTurns > 0,
    acknowledgementRate: ackRequired === 0 ? 1 : ratio(acknowledgedTurns, ackRequired),
    responseCoverageRate: workerQuestions === 0 ? 1 : ratio(workerQuestions - unresolvedWorkerAsks, workerQuestions),
    evidenceCoverageRate: ratio(evidenceBearingTurns, turns.length),
    artifactCoverageRate: ratio(artifactBearingTurns, turns.length),
    responderPolicyCoverageRate: workerQuestions === 0 ? 1 : ratio(responderPolicyAnswers, workerQuestions),
    responderPolicyEvidenceCoverageRate: responderPolicyAnswers === 0 ? 1 : ratio(responderPolicyEvidenceBearingAnswers, responderPolicyAnswers)
  };
}

function interactiveWorkerResponderPolicyObservations(
  turns: readonly OmegaInteractiveWorkerTurn[]
): OmegaInteractiveWorkerResponderPolicyObservation[] {
  const observations = new Map<string, {
    profileId?: string;
    protocol?: string;
    profileFile?: string;
    answerTurns: number;
    evidenceBearingAnswerTurns: number;
    artifactBearingAnswerTurns: number;
    answerDeliveryIds: string[];
    evidenceRefs: string[];
    artifactRefs: string[];
    metadata: JsonObject;
  }>();
  for (const turn of turns) {
    if (!interactiveWorkerResponderPolicyAnswerTurn(turn)) {
      continue;
    }
    const identity = interactiveWorkerResponderPolicyIdentity(turn);
    if (identity === undefined) {
      continue;
    }
    const existing = observations.get(identity.id) ?? {
      ...(identity.profileId !== undefined ? { profileId: identity.profileId } : {}),
      ...(identity.protocol !== undefined ? { protocol: identity.protocol } : {}),
      ...(identity.profileFile !== undefined ? { profileFile: identity.profileFile } : {}),
      answerTurns: 0,
      evidenceBearingAnswerTurns: 0,
      artifactBearingAnswerTurns: 0,
      answerDeliveryIds: [],
      evidenceRefs: [],
      artifactRefs: [],
      metadata: {}
    };
    existing.answerTurns += 1;
    if (turn.evidenceRefs.length > 0) {
      existing.evidenceBearingAnswerTurns += 1;
    }
    if (turn.artifactRefs.length > 0) {
      existing.artifactBearingAnswerTurns += 1;
    }
    existing.answerDeliveryIds.push(turn.deliveryId);
    existing.evidenceRefs.push(...turn.evidenceRefs);
    existing.artifactRefs.push(...turn.artifactRefs);
    existing.metadata = cleanObject({
      ...existing.metadata,
      ...identity.metadata
    });
    observations.set(identity.id, existing);
  }
  return [...observations.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([id, observation]) => cleanObject({
    id,
    profileId: observation.profileId,
    protocol: observation.protocol,
    profileFile: observation.profileFile,
    answerTurns: observation.answerTurns,
    evidenceBearingAnswerTurns: observation.evidenceBearingAnswerTurns,
    artifactBearingAnswerTurns: observation.artifactBearingAnswerTurns,
    answerDeliveryIds: uniqueStrings(observation.answerDeliveryIds),
    evidenceRefs: uniqueStrings(observation.evidenceRefs),
    artifactRefs: uniqueStrings(observation.artifactRefs),
    metadata: Object.keys(observation.metadata).length > 0 ? observation.metadata : undefined
  }) as unknown as OmegaInteractiveWorkerResponderPolicyObservation);
}

function interactiveWorkerResponderPolicyAnswerTurn(turn: OmegaInteractiveWorkerTurn): boolean {
  return turn.direction === "supervisor_to_worker" &&
    turn.kind === "answer" &&
    interactiveWorkerResponderPolicyIdentity(turn) !== undefined;
}

function interactiveWorkerResponderPolicyIdentity(turn: OmegaInteractiveWorkerTurn): {
  readonly id: string;
  readonly profileId?: string;
  readonly protocol?: string;
  readonly profileFile?: string;
  readonly metadata: JsonObject;
} | undefined {
  const profileId = metadataString(turn.metadata, "workerControlResponderId");
  const protocol = metadataString(turn.metadata, "workerControlResponderProtocol");
  const profileFile = metadataString(turn.metadata, "workerControlResponderFile");
  const commandSource = metadataString(turn.metadata, "workerControlAnswerCommandSource");
  if (profileId === undefined && protocol === undefined && profileFile === undefined && commandSource !== "profile") {
    return undefined;
  }
  const id = profileId ?? profileFile ?? protocol ?? "worker-control-responder-profile";
  return {
    id,
    ...(profileId !== undefined ? { profileId } : {}),
    ...(protocol !== undefined ? { protocol } : {}),
    ...(profileFile !== undefined ? { profileFile } : {}),
    metadata: cleanObject({
      ...(commandSource !== undefined ? { workerControlAnswerCommandSource: commandSource } : {}),
      ...(metadataString(turn.metadata, "workerControlAnswerSource") !== undefined ? { workerControlAnswerSource: metadataString(turn.metadata, "workerControlAnswerSource")! } : {}),
      ...(metadataString(turn.metadata, "workerControlProtocol") !== undefined ? { workerControlProtocol: metadataString(turn.metadata, "workerControlProtocol")! } : {})
    })
  };
}

function interactiveWorkerResponderPolicyOptimizationAggregates(
  evals: readonly OmegaInteractiveWorkerSessionEval[]
): OmegaInteractiveWorkerResponderPolicyAggregate[] {
  const groups = new Map<string, {
    profileId?: string;
    protocol?: string;
    profileFile?: string;
    sourceEvalIds: string[];
    answerTurns: number;
    evidenceBearingAnswerTurns: number;
    artifactBearingAnswerTurns: number;
    answerDeliveryIds: string[];
    evidenceRefs: string[];
    artifactRefs: string[];
    metadata: JsonObject;
  }>();
  for (const evalReceipt of evals) {
    for (const policy of evalReceipt.responderPolicies) {
      const current = groups.get(policy.id) ?? {
        ...(policy.profileId !== undefined ? { profileId: policy.profileId } : {}),
        ...(policy.protocol !== undefined ? { protocol: policy.protocol } : {}),
        ...(policy.profileFile !== undefined ? { profileFile: policy.profileFile } : {}),
        sourceEvalIds: [],
        answerTurns: 0,
        evidenceBearingAnswerTurns: 0,
        artifactBearingAnswerTurns: 0,
        answerDeliveryIds: [],
        evidenceRefs: [],
        artifactRefs: [],
        metadata: {}
      };
      current.sourceEvalIds.push(evalReceipt.evalId);
      current.answerTurns += policy.answerTurns;
      current.evidenceBearingAnswerTurns += policy.evidenceBearingAnswerTurns;
      current.artifactBearingAnswerTurns += policy.artifactBearingAnswerTurns;
      current.answerDeliveryIds.push(...policy.answerDeliveryIds);
      current.evidenceRefs.push(...policy.evidenceRefs);
      current.artifactRefs.push(...policy.artifactRefs);
      current.metadata = cleanObject({
        ...current.metadata,
        ...(policy.metadata ?? {})
      });
      groups.set(policy.id, current);
    }
  }
  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([id, item]) => {
    const evidenceCoverageRate = item.answerTurns === 0 ? 1 : ratio(item.evidenceBearingAnswerTurns, item.answerTurns);
    const artifactCoverageRate = item.answerTurns === 0 ? 1 : ratio(item.artifactBearingAnswerTurns, item.answerTurns);
    const status: OmegaInteractiveWorkerResponderPolicyOptimizationStatus =
      evidenceCoverageRate < 1 ? "needs_review" : "ready";
    return cleanObject({
      id,
      profileId: item.profileId,
      protocol: item.protocol,
      profileFile: item.profileFile,
      sourceEvalIds: uniqueStrings(item.sourceEvalIds),
      answerTurns: item.answerTurns,
      evidenceBearingAnswerTurns: item.evidenceBearingAnswerTurns,
      artifactBearingAnswerTurns: item.artifactBearingAnswerTurns,
      evidenceCoverageRate,
      artifactCoverageRate,
      answerDeliveryIds: uniqueStrings(item.answerDeliveryIds),
      evidenceRefs: uniqueStrings(item.evidenceRefs),
      artifactRefs: uniqueStrings(item.artifactRefs),
      status,
      metadata: Object.keys(item.metadata).length > 0 ? item.metadata : undefined
    }) as unknown as OmegaInteractiveWorkerResponderPolicyAggregate;
  });
}

function interactiveWorkerResponderPolicyOptimizationStatus(input: {
  readonly failed: number;
  readonly warning: number;
  readonly policies: readonly OmegaInteractiveWorkerResponderPolicyAggregate[];
  readonly averageScore: number;
  readonly averageResponseCoverageRate: number;
  readonly averageResponderPolicyCoverageRate: number;
  readonly averageResponderPolicyEvidenceCoverageRate: number;
}): OmegaInteractiveWorkerResponderPolicyOptimizationStatus {
  if (input.failed > 0 || input.averageResponseCoverageRate < 1) {
    return "blocked";
  }
  if (
    input.warning > 0 ||
    input.policies.length === 0 ||
    input.averageScore < 1 ||
    input.averageResponderPolicyCoverageRate < 1 ||
    input.averageResponderPolicyEvidenceCoverageRate < 1 ||
    input.policies.some((policy) => policy.status !== "ready")
  ) {
    return "needs_review";
  }
  return "ready";
}

function interactiveWorkerResponderPolicyOptimizationRecommendations(input: {
  readonly status: OmegaInteractiveWorkerResponderPolicyOptimizationStatus;
  readonly sessions: number;
  readonly policies: readonly OmegaInteractiveWorkerResponderPolicyAggregate[];
  readonly failed: number;
  readonly warning: number;
  readonly averageResponseCoverageRate: number;
  readonly averageResponderPolicyCoverageRate: number;
  readonly averageResponderPolicyEvidenceCoverageRate: number;
  readonly evidenceRefs: readonly string[];
}): OmegaInteractiveWorkerResponderPolicyOptimizationRecommendation[] {
  const recommendations: OmegaInteractiveWorkerResponderPolicyOptimizationRecommendation[] = [];
  if (input.policies.length === 0) {
    recommendations.push(interactiveWorkerResponderPolicyOptimizationRecommendation(
      "capture_profile_backed_responder_answers",
      "coverage",
      "high",
      "No reusable responder policy was observed in the source worker-session evals.",
      "Route live worker questions through omega-worker-control-responder-profile/v0 so future supervisor answers can be evaluated and optimized.",
      input.evidenceRefs
    ));
  }
  if (input.averageResponseCoverageRate < 1 || input.averageResponderPolicyCoverageRate < 1) {
    recommendations.push(interactiveWorkerResponderPolicyOptimizationRecommendation(
      "route_live_worker_asks_through_responder_profiles",
      "routing",
      input.averageResponseCoverageRate < 1 ? "critical" : "high",
      "Some worker asks were unresolved or answered without a reusable responder profile.",
      "Require profile-backed answers for live worker questions before the session becomes learning or release evidence.",
      input.evidenceRefs
    ));
  }
  if (input.averageResponderPolicyEvidenceCoverageRate < 1 || input.policies.some((policy) => policy.evidenceCoverageRate < 1)) {
    recommendations.push(interactiveWorkerResponderPolicyOptimizationRecommendation(
      "require_responder_policy_evidence",
      "evidence",
      "high",
      "At least one responder-policy answer lacks full evidence coverage.",
      "Require responder commands to return evidence refs and preserve the answer delivery id before policy promotion.",
      input.evidenceRefs
    ));
  }
  if (input.failed > 0 || input.warning > 0) {
    recommendations.push(interactiveWorkerResponderPolicyOptimizationRecommendation(
      "review_interactive_session_findings_before_policy_promotion",
      "responder_policy",
      input.failed > 0 ? "critical" : "medium",
      "Source interactive worker-session evals include failed or warning posture.",
      "Review unresolved asks, sparse evidence, and pending turns before promoting any responder policy.",
      input.evidenceRefs
    ));
  }
  if (input.status === "ready") {
    recommendations.push(interactiveWorkerResponderPolicyOptimizationRecommendation(
      "promote_responder_policy_candidate",
      "promotion",
      "medium",
      "Profile-backed responder answers covered all observed worker asks with complete evidence.",
      "Promote the observed responder profile as a candidate supervisor-answer policy for similar worker sessions, then monitor drift.",
      input.evidenceRefs,
      {
        sessions: input.sessions,
        policyIds: input.policies.map((policy) => policy.id)
      }
    ));
  }
  return recommendations;
}

function interactiveWorkerResponderPolicyOptimizationRecommendation(
  id: string,
  focus: OmegaInteractiveWorkerResponderPolicyOptimizationFocus,
  priority: OmegaDelegatedWorkTeamOptimizationRecommendationPriority,
  summary: string,
  action: string,
  evidenceRefs: readonly string[],
  metadata?: JsonObject
): OmegaInteractiveWorkerResponderPolicyOptimizationRecommendation {
  return cleanObject({
    id,
    focus,
    priority,
    summary,
    action,
    evidenceRefs: uniqueStrings(evidenceRefs),
    metadata
  }) as unknown as OmegaInteractiveWorkerResponderPolicyOptimizationRecommendation;
}

function interactiveWorkerUnresolvedAsks(turns: readonly OmegaInteractiveWorkerTurn[]): number {
  const questions = turns.filter((turn) => turn.direction === "worker_to_supervisor" && turn.kind === "question");
  return questions.filter((question) => !turns.some((candidate) =>
    candidate.sequence > question.sequence &&
    candidate.direction === "supervisor_to_worker" &&
    (candidate.kind === "answer" || candidate.kind === "control" || candidate.kind === "review" || candidate.kind === "delegation") &&
    (question.threadId === undefined || candidate.threadId === question.threadId)
  )).length;
}

function interactiveWorkerSessionStatus(
  metrics: OmegaInteractiveWorkerSessionMetrics,
  workerCount: number
): OmegaInteractiveWorkerSessionStatus {
  if (metrics.failedTurns > 0) {
    return "failed";
  }
  if (workerCount === 0 || metrics.turns === 0 || !metrics.bidirectional) {
    return "blocked";
  }
  if (metrics.pendingTurns > 0 || metrics.unresolvedWorkerAsks > 0 || metrics.workerResults === 0) {
    return "active";
  }
  return "ready";
}

function interactiveWorkerSessionSummary(
  status: OmegaInteractiveWorkerSessionStatus,
  metrics: OmegaInteractiveWorkerSessionMetrics,
  sessionId: string,
  workerCount: number
): string {
  return `${status}: interactive worker session ${sessionId} captured ${metrics.turns} turn${metrics.turns === 1 ? "" : "s"} across ${workerCount} worker${workerCount === 1 ? "" : "s"}; ${metrics.workerToSupervisorTurns} worker-to-supervisor, ${metrics.supervisorToWorkerTurns} supervisor-to-worker, ${metrics.unresolvedWorkerAsks} unresolved ask${metrics.unresolvedWorkerAsks === 1 ? "" : "s"}.`;
}

function interactiveWorkerSessionScore(metrics: OmegaInteractiveWorkerSessionMetrics): number {
  const score =
    (metrics.bidirectional ? 0.25 : 0) +
    (metrics.workerResults > 0 ? 0.2 : 0) +
    metrics.responseCoverageRate * 0.15 +
    metrics.acknowledgementRate * 0.15 +
    metrics.evidenceCoverageRate * 0.15 +
    (metrics.artifactBearingTurns > 0 ? 0.1 : 0);
  return Math.max(0, Math.min(1, Number(score.toFixed(6))));
}

function interactiveWorkerSessionEvalFindings(
  session: OmegaInteractiveWorkerSession,
  minimumScore: number | undefined,
  evidenceRefs: readonly string[]
): OmegaInteractiveWorkerSessionEvalFinding[] {
  const findings: OmegaInteractiveWorkerSessionEvalFinding[] = [];
  const sessionRef = `omega://interactive-worker-sessions/${session.receiptId}`;
  if (session.metrics.turns === 0) {
    findings.push(interactiveWorkerSessionEvalFinding("interactive_worker_no_turns", "blocking", "turns", "Interactive worker session has no turns.", [sessionRef]));
  }
  if (!session.metrics.bidirectional) {
    findings.push(interactiveWorkerSessionEvalFinding("interactive_worker_not_bidirectional", "blocking", "bidirectional", "Session did not include both supervisor-to-worker and worker-to-supervisor turns.", [sessionRef]));
  }
  if (session.metrics.workerResults === 0) {
    findings.push(interactiveWorkerSessionEvalFinding("interactive_worker_missing_result", "warning", "workerResults", "No worker result turn was captured yet.", [sessionRef]));
  }
  if (session.metrics.unresolvedWorkerAsks > 0) {
    findings.push(interactiveWorkerSessionEvalFinding("interactive_worker_unresolved_asks", "blocking", "unresolvedWorkerAsks", `${session.metrics.unresolvedWorkerAsks} worker ask${session.metrics.unresolvedWorkerAsks === 1 ? "" : "s"} did not receive a later supervisor response in-thread.`, evidenceRefs));
  }
  if (session.metrics.pendingTurns > 0) {
    findings.push(interactiveWorkerSessionEvalFinding("interactive_worker_pending_turns", "warning", "pendingTurns", `${session.metrics.pendingTurns} turn${session.metrics.pendingTurns === 1 ? "" : "s"} remain pending or claimed.`, evidenceRefs));
  }
  if (session.metrics.failedTurns > 0 || session.metrics.blockedTurns > 0) {
    findings.push(interactiveWorkerSessionEvalFinding("interactive_worker_failed_or_blocked_turns", "blocking", "failedTurns", "Session includes failed, cancelled, or blocked turns.", evidenceRefs));
  }
  if (session.metrics.acknowledgementRate < 1) {
    findings.push(interactiveWorkerSessionEvalFinding("interactive_worker_acknowledgement_incomplete", "warning", "acknowledgementRate", `Acknowledgement rate is ${(session.metrics.acknowledgementRate * 100).toFixed(1)}%.`, evidenceRefs));
  }
  if (session.metrics.evidenceCoverageRate < 0.5) {
    findings.push(interactiveWorkerSessionEvalFinding("interactive_worker_evidence_sparse", "warning", "evidenceCoverageRate", `Turn evidence coverage is ${(session.metrics.evidenceCoverageRate * 100).toFixed(1)}%.`, evidenceRefs));
  }
  if (session.metrics.responderPolicyAnswers > 0 && session.metrics.responderPolicyEvidenceCoverageRate < 1) {
    findings.push(interactiveWorkerSessionEvalFinding(
      "interactive_worker_responder_policy_evidence_sparse",
      "warning",
      "responderPolicyEvidenceCoverageRate",
      `Responder-policy answer evidence coverage is ${(session.metrics.responderPolicyEvidenceCoverageRate * 100).toFixed(1)}%.`,
      evidenceRefs
    ));
  }
  const score = interactiveWorkerSessionScore(session.metrics);
  if (minimumScore !== undefined && score < minimumScore) {
    findings.push(interactiveWorkerSessionEvalFinding(
      "interactive_worker_score_below_minimum",
      score < Math.max(0, minimumScore - 0.15) ? "blocking" : "warning",
      "score",
      `Interactive worker session score ${score.toFixed(3)} is below required minimum ${minimumScore.toFixed(3)}.`,
      [sessionRef],
      { score, minimumScore }
    ));
  }
  return findings;
}

function interactiveWorkerSessionEvalStatus(
  score: number,
  findings: readonly OmegaInteractiveWorkerSessionEvalFinding[],
  minimumScore = 0.9
): OmegaInteractiveWorkerSessionEvalStatus {
  if (findings.some((finding) => finding.severity === "blocking")) {
    return "failed";
  }
  if (findings.some((finding) => finding.severity === "warning") || score < minimumScore) {
    return "warning";
  }
  return "passed";
}

function interactiveWorkerSessionEvalFinding(
  id: string,
  severity: OmegaInteractiveWorkerSessionEvalFindingSeverity,
  metric: string,
  summary: string,
  evidenceRefs: readonly string[],
  metadata?: JsonObject
): OmegaInteractiveWorkerSessionEvalFinding {
  return cleanObject({
    id,
    severity,
    metric,
    summary,
    evidenceRefs: uniqueStrings(evidenceRefs),
    metadata
  }) as unknown as OmegaInteractiveWorkerSessionEvalFinding;
}

function interactiveWorkerContentSummary(content: AgentMessage["content"]): string {
  if (typeof content === "string") {
    return content.length > 160 ? `${content.slice(0, 157)}...` : content;
  }
  return JSON.stringify(content).slice(0, 160);
}

function dispatchRunEvalMetrics(
  receipt: OmegaDelegatedWorkDispatchRunReceipt,
  patchCaptures: readonly OmegaWorkerPatchCapture[]
): OmegaDelegatedWorkDispatchRunEvalMetrics {
  const workerFailures = receipt.workers.filter((worker) => worker.exitCode !== 0 || worker.status === "failed" || worker.status === "blocked").length;
  const workersWithEvidence = receipt.workers.filter((worker) => worker.delegatedWorkRecordIds.length > 0 && worker.evidenceRefs.length > 0).length;
  const expectedEvidenceActors = Math.max(1, receipt.workers.length);
  const capturedPatches = patchCaptures.filter((capture) => capture.status === "captured");
  return {
    dispatched: receipt.dispatched,
    processed: receipt.processed,
    acknowledged: receipt.acknowledged,
    pending: receipt.pending,
    failed: receipt.failed,
    workers: receipt.workers.length,
    workerFailures,
    patchCaptures: capturedPatches.length,
    patchFilesChanged: capturedPatches.reduce((sum, capture) => sum + capture.stats.filesChanged, 0),
    patchInsertions: capturedPatches.reduce((sum, capture) => sum + capture.stats.insertions, 0),
    patchDeletions: capturedPatches.reduce((sum, capture) => sum + capture.stats.deletions, 0),
    patchBinaryFiles: capturedPatches.reduce((sum, capture) => sum + capture.stats.binaryFiles, 0),
    patchCaptureRate: ratio(capturedPatches.length, Math.max(1, receipt.processed)),
    completionRate: ratio(receipt.processed, receipt.dispatched),
    acknowledgementRate: ratio(receipt.acknowledged, receipt.processed),
    nonFailureRate: receipt.workers.length === 0 ? 0 : ratio(receipt.workers.length - workerFailures, receipt.workers.length),
    evidenceCoverageRate: workersWithEvidence / expectedEvidenceActors
  };
}

function dispatchRunEvalFindings(
  receipt: OmegaDelegatedWorkDispatchRunReceipt,
  metrics: OmegaDelegatedWorkDispatchRunEvalMetrics,
  minimumScore: number | undefined
): OmegaDelegatedWorkDispatchRunEvalFinding[] {
  const findings: OmegaDelegatedWorkDispatchRunEvalFinding[] = [];
  const receiptEvidenceRef = `omega://delegated-work-dispatch-runs/${receipt.receiptId}`;
  if (receipt.dispatched === 0) {
    findings.push(dispatchRunEvalFinding(
      "dispatch_run_no_deliveries",
      "blocking",
      "dispatched",
      "Dispatch run did not dispatch any worker deliveries.",
      [receiptEvidenceRef]
    ));
  }
  if (receipt.processed < receipt.dispatched) {
    findings.push(dispatchRunEvalFinding(
      "dispatch_run_incomplete_processing",
      "blocking",
      "completionRate",
      `Only ${receipt.processed} of ${receipt.dispatched} dispatched deliveries produced delegated-work records.`,
      [receiptEvidenceRef]
    ));
  }
  if (receipt.acknowledged < receipt.processed) {
    findings.push(dispatchRunEvalFinding(
      "dispatch_run_unclosed_acknowledgements",
      "blocking",
      "acknowledgementRate",
      `Only ${receipt.acknowledged} of ${receipt.processed} processed deliveries were acknowledged back to the manager.`,
      [receiptEvidenceRef]
    ));
  }
  if (receipt.pending > 0) {
    findings.push(dispatchRunEvalFinding(
      "dispatch_run_pending_deliveries",
      "blocking",
      "pending",
      `${receipt.pending} delivery${receipt.pending === 1 ? " is" : "ies are"} still pending after the run.`,
      [receiptEvidenceRef]
    ));
  }
  const failedWorkers = receipt.workers.filter((worker) => worker.exitCode !== 0 || worker.status === "failed" || worker.status === "blocked");
  if (receipt.failed > 0 || failedWorkers.length > 0) {
    findings.push(dispatchRunEvalFinding(
      "dispatch_run_worker_failures",
      "blocking",
      "workerFailures",
      `${Math.max(receipt.failed, failedWorkers.length)} worker${Math.max(receipt.failed, failedWorkers.length) === 1 ? "" : "s"} failed or blocked during the run.`,
      failedWorkers.flatMap((worker) => worker.evidenceRefs)
    ));
  }
  if (receipt.status === "failed" || receipt.status === "blocked") {
    findings.push(dispatchRunEvalFinding(
      "dispatch_run_terminal_status_not_ready",
      "blocking",
      "status",
      `Dispatch run status is ${receipt.status}.`,
      [receiptEvidenceRef]
    ));
  } else if (receipt.status === "partial") {
    findings.push(dispatchRunEvalFinding(
      "dispatch_run_partial_status",
      "warning",
      "status",
      "Dispatch run is marked partial and needs manager review before promotion.",
      [receiptEvidenceRef]
    ));
  }
  if (receipt.dispatchPlanRecordId === undefined && receipt.dispatchPlanRecordRef === undefined) {
    findings.push(dispatchRunEvalFinding(
      "dispatch_run_missing_plan_record",
      "warning",
      "dispatchPlanRecord",
      "Dispatch run is missing the persisted manager dispatch-plan record reference.",
      [receiptEvidenceRef]
    ));
  }
  const workersWithoutRecordLineage = receipt.workers.filter((worker) => worker.delegatedWorkRecordIds.length === 0);
  if (workersWithoutRecordLineage.length > 0) {
    findings.push(dispatchRunEvalFinding(
      "dispatch_run_missing_worker_record_lineage",
      "warning",
      "evidenceCoverageRate",
      `${workersWithoutRecordLineage.length} worker${workersWithoutRecordLineage.length === 1 ? "" : "s"} did not produce delegated-work record lineage.`,
      workersWithoutRecordLineage.flatMap((worker) => worker.evidenceRefs)
    ));
  }
  if (receipt.evidenceRefs.length === 0) {
    findings.push(dispatchRunEvalFinding(
      "dispatch_run_missing_evidence_refs",
      "warning",
      "evidenceRefs",
      "Dispatch run has no evidence refs for release or optimization replay.",
      [receiptEvidenceRef]
    ));
  }
  const score = dispatchRunEvalScore(metrics);
  if (minimumScore !== undefined && score < clamp01(minimumScore)) {
    findings.push(dispatchRunEvalFinding(
      "dispatch_run_score_below_threshold",
      "blocking",
      "score",
      `Dispatch run score ${score.toFixed(3)} is below the required ${clamp01(minimumScore).toFixed(3)}.`,
      [receiptEvidenceRef]
    ));
  }
  return findings;
}

function dispatchRunEvalFinding(
  id: string,
  severity: OmegaDelegatedWorkDispatchRunEvalFindingSeverity,
  metric: string,
  summary: string,
  evidenceRefs: readonly string[]
): OmegaDelegatedWorkDispatchRunEvalFinding {
  return {
    id,
    severity,
    metric,
    summary,
    evidenceRefs: uniqueStrings(evidenceRefs)
  };
}

function dispatchRunEvalScore(metrics: OmegaDelegatedWorkDispatchRunEvalMetrics): number {
  return roundScore(
    metrics.completionRate * 0.35 +
    metrics.acknowledgementRate * 0.25 +
    metrics.nonFailureRate * 0.25 +
    metrics.evidenceCoverageRate * 0.15
  );
}

function dispatchRunEvalStatus(
  score: number,
  findings: readonly OmegaDelegatedWorkDispatchRunEvalFinding[]
): OmegaDelegatedWorkDispatchRunEvalStatus {
  if (findings.some((finding) => finding.severity === "blocking")) {
    return "failed";
  }
  if (findings.some((finding) => finding.severity === "warning") || score < 1) {
    return "warning";
  }
  return "passed";
}

function teamOptimizationSourceEvalKind(
  evalReceipt: OmegaDelegatedWorkTeamOptimizationSourceEval
): OmegaDelegatedWorkTeamOptimizationSourceEvalKind {
  return evalReceipt.protocol === OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_EVAL_PROTOCOL
    ? "worker_supervisor_pool_eval"
    : "dispatch_run_eval";
}

function teamOptimizationEvalRef(evalReceipt: OmegaDelegatedWorkTeamOptimizationSourceEval): string {
  return evalReceipt.protocol === OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_EVAL_PROTOCOL
    ? `omega://delegated-worker-supervisor-pool-evals/${evalReceipt.evalId}`
    : `omega://delegated-work-dispatch-run-evals/${evalReceipt.evalId}`;
}

function teamOptimizationRetryRate(evalReceipt: OmegaDelegatedWorkTeamOptimizationSourceEval): number {
  return evalReceipt.protocol === OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_EVAL_PROTOCOL
    ? evalReceipt.metrics.retryRate
    : 0;
}

function teamOptimizationRecoveryRate(evalReceipt: OmegaDelegatedWorkTeamOptimizationSourceEval): number {
  return evalReceipt.protocol === OMEGA_DELEGATED_WORKER_SUPERVISOR_POOL_EVAL_PROTOCOL
    ? evalReceipt.metrics.recoveryRate
    : 1;
}

function teamOptimizationPatchCaptureRate(evalReceipt: OmegaDelegatedWorkTeamOptimizationSourceEval): number {
  return evalReceipt.protocol === OMEGA_DELEGATED_WORK_DISPATCH_RUN_EVAL_PROTOCOL
    ? evalReceipt.metrics.patchCaptureRate
    : 0;
}

function teamOptimizationPatchFilesChanged(evalReceipt: OmegaDelegatedWorkTeamOptimizationSourceEval): number {
  return evalReceipt.protocol === OMEGA_DELEGATED_WORK_DISPATCH_RUN_EVAL_PROTOCOL
    ? evalReceipt.metrics.patchFilesChanged
    : 0;
}

function teamOptimizationRecurringFindings(
  evals: readonly OmegaDelegatedWorkTeamOptimizationSourceEval[]
): OmegaDelegatedWorkTeamOptimizationRecurringFinding[] {
  const groups = new Map<string, {
    severity: OmegaDelegatedWorkTeamOptimizationFindingSeverity;
    metric: string;
    count: number;
    evalIds: string[];
    summaries: string[];
    evidenceRefs: string[];
  }>();
  for (const evalReceipt of evals) {
    for (const finding of evalReceipt.findings) {
      const current = groups.get(finding.id) ?? {
        severity: finding.severity,
        metric: finding.metric,
        count: 0,
        evalIds: [],
        summaries: [],
        evidenceRefs: []
      };
      current.count += 1;
      current.evalIds.push(evalReceipt.evalId);
      current.summaries.push(finding.summary);
      current.evidenceRefs.push(...finding.evidenceRefs);
      if (finding.severity === "blocking") {
        current.severity = "blocking";
      } else if (finding.severity === "warning" && current.severity !== "blocking") {
        current.severity = "warning";
      }
      groups.set(finding.id, current);
    }
  }
  return Array.from(groups.entries())
    .map(([id, item]) => cleanObject({
      id,
      severity: item.severity,
      metric: item.metric,
      count: item.count,
      evalIds: uniqueStrings(item.evalIds),
      summaries: uniqueStrings(item.summaries),
      evidenceRefs: uniqueStrings(item.evidenceRefs)
    }) as unknown as OmegaDelegatedWorkTeamOptimizationRecurringFinding)
    .sort((left, right) => right.count - left.count || left.id.localeCompare(right.id));
}

function teamOptimizationStatus(
  failed: number,
  warning: number,
  averageScore: number
): OmegaDelegatedWorkTeamOptimizationStatus {
  if (failed > 0) {
    return "blocked";
  }
  if (warning > 0 || averageScore < 1) {
    return "needs_review";
  }
  return "ready";
}

function teamOptimizationRecommendations(input: {
  readonly status: OmegaDelegatedWorkTeamOptimizationStatus;
  readonly runs: number;
  readonly dispatchRunEvals: number;
  readonly workerPoolEvals: number;
  readonly passed: number;
  readonly warning: number;
  readonly failed: number;
  readonly averageScore: number;
  readonly averageCompletionRate: number;
  readonly averageAcknowledgementRate: number;
  readonly averageEvidenceCoverageRate: number;
  readonly averageWorkerRetryRate: number;
  readonly averageWorkerRecoveryRate: number;
  readonly averageWorkerNonFailureRate: number;
  readonly averagePatchCaptureRate: number;
  readonly averagePatchFilesChanged: number;
  readonly recurringFindings: readonly OmegaDelegatedWorkTeamOptimizationRecurringFinding[];
  readonly evidenceRefs: readonly string[];
}): OmegaDelegatedWorkTeamOptimizationRecommendation[] {
  const recommendations: OmegaDelegatedWorkTeamOptimizationRecommendation[] = [];
  if (input.averageCompletionRate < 1) {
    recommendations.push(teamOptimizationRecommendation(
      "tighten_decomposition_or_worker_capacity",
      "decomposition",
      input.averageCompletionRate < 0.75 ? "critical" : "high",
      "Some dispatched work did not produce delegated-work receipts.",
      "Reduce ambiguous work items, cap fanout per worker, add retry policy for unprocessed deliveries, or split large items before dispatch.",
      input.evidenceRefs
    ));
  }
  if (input.averageAcknowledgementRate < 1) {
    recommendations.push(teamOptimizationRecommendation(
      "close_manager_ack_loop",
      "acknowledgement",
      input.averageAcknowledgementRate < 0.75 ? "critical" : "high",
      "Some processed work was not acknowledged back to the manager mailbox.",
      "Require worker ack evidence before a dispatch run can be promoted, and retry or escalate stale processed deliveries.",
      input.evidenceRefs
    ));
  }
  if (input.failed > 0 || input.averageWorkerNonFailureRate < 1 || input.recurringFindings.some((finding) => finding.id === "dispatch_run_worker_failures")) {
    recommendations.push(teamOptimizationRecommendation(
      "review_worker_reliability_and_routing",
      "worker_reliability",
      "critical",
      "At least one dispatch-run eval reported worker failure or blockage.",
      "Route future work away from failing worker profiles until their adapter, sandbox, tool access, and task fit are reviewed.",
      input.evidenceRefs
    ));
  }
  if (input.recurringFindings.some((finding) => finding.id === "worker_pool_worker_failures")) {
    recommendations.push(teamOptimizationRecommendation(
      "review_supervisor_pool_worker_reliability",
      "worker_reliability",
      "critical",
      "At least one worker-pool eval reported worker failure after supervision.",
      "Quarantine failing worker adapters from parallel lanes until their runtime, sandbox, task fit, and retry behavior are replayed against a focused admission case.",
      input.evidenceRefs
    ));
  }
  if (input.averageEvidenceCoverageRate < 1) {
    recommendations.push(teamOptimizationRecommendation(
      "preserve_worker_lineage",
      "evidence",
      input.averageEvidenceCoverageRate < 0.75 ? "high" : "medium",
      "Worker-level delegated-work lineage is incomplete.",
      "Bind each worker receipt to mailbox delivery id, work item id, dispatch plan record, and delegated-work record id before training or release use.",
      input.evidenceRefs
    ));
  }
  if (input.dispatchRunEvals > 0 && input.averagePatchCaptureRate > 0 && input.averagePatchCaptureRate < 1) {
    recommendations.push(teamOptimizationRecommendation(
      "capture_code_worker_patch_evidence",
      "evidence",
      "medium",
      "Some dispatch-run evals had incomplete worker patch evidence.",
      "Require code-worker lanes to emit omega-worker-patch-capture artifacts before review, merge, rollback, or model-learning use.",
      input.evidenceRefs
    ));
  }
  if (input.workerPoolEvals > 0 && input.averageWorkerRecoveryRate < 1) {
    recommendations.push(teamOptimizationRecommendation(
      "stabilize_worker_pool_recovery",
      "worker_reliability",
      input.averageWorkerRecoveryRate < 0.75 ? "critical" : "high",
      "Worker-pool retry recovery is incomplete.",
      "Keep retry recovery evidence in the pool policy, lower concurrency for unstable lanes, and require recovered workers to produce final acknowledgement before promotion.",
      input.evidenceRefs
    ));
  }
  if (input.workerPoolEvals > 0 && input.averageWorkerRetryRate > 0.25) {
    recommendations.push(teamOptimizationRecommendation(
      "reduce_worker_pool_retry_pressure",
      "routing",
      input.averageWorkerRetryRate > 0.5 ? "high" : "medium",
      "Worker-pool lanes needed frequent retry recovery.",
      "Prefer worker routes with lower retry pressure for similar tasks, and split high-uncertainty work before assigning it to parallel lanes.",
      input.evidenceRefs
    ));
  }
  if (input.status === "ready") {
    recommendations.push(teamOptimizationRecommendation(
      "promote_dispatch_policy_candidate",
      "promotion",
      "medium",
      "All source team evals passed with complete completion, acknowledgement, and evidence metrics.",
      "Promote this decomposition, supervision, and worker-routing pattern as a candidate policy for similar tasks, then keep monitoring eval drift.",
      input.evidenceRefs
    ));
  } else if (recommendations.length === 0) {
    recommendations.push(teamOptimizationRecommendation(
      "review_dispatch_policy_before_promotion",
      "routing",
      "medium",
      "Team evals did not meet promotion posture.",
      "Review recurring findings and add a targeted retry, routing, or evidence rule before using the run as learning data.",
      input.evidenceRefs
    ));
  }
  return recommendations;
}

function teamOptimizationRecommendation(
  id: string,
  focus: OmegaDelegatedWorkTeamOptimizationRecommendationFocus,
  priority: OmegaDelegatedWorkTeamOptimizationRecommendationPriority,
  summary: string,
  action: string,
  evidenceRefs: readonly string[]
): OmegaDelegatedWorkTeamOptimizationRecommendation {
  return {
    id,
    focus,
    priority,
    summary,
    action,
    evidenceRefs: uniqueStrings(evidenceRefs)
  };
}

function teamOptimizationProfileMemoryContent(profile: OmegaDelegatedWorkTeamOptimizationProfile): string {
  const scope = [
    profile.planId !== undefined ? `plan ${profile.planId}` : undefined,
    ownField(profile, "sessionId") !== undefined ? `session ${ownField(profile, "sessionId")}` : undefined
  ].filter((item): item is string => item !== undefined).join(", ") || "delegated-work team";
  const metricLine = `Use this team policy when similar work appears: ${profile.passed}/${profile.runs} evals passed (${profile.dispatchRunEvals} dispatch-run, ${profile.workerPoolEvals} worker-pool), average score ${profile.averageScore.toFixed(3)}, completion ${(profile.averageCompletionRate * 100).toFixed(1)}%, acknowledgement ${(profile.averageAcknowledgementRate * 100).toFixed(1)}%, evidence ${(profile.averageEvidenceCoverageRate * 100).toFixed(1)}%, retry ${(profile.averageWorkerRetryRate * 100).toFixed(1)}%, recovery ${(profile.averageWorkerRecoveryRate * 100).toFixed(1)}%, patch capture ${((profile.averagePatchCaptureRate ?? 0) * 100).toFixed(1)}%, patch files ${(profile.averagePatchFilesChanged ?? 0).toFixed(1)}.`;
  const recommendationLines = profile.recommendations.map((recommendation, index) =>
    `${index + 1}. ${recommendation.focus}/${recommendation.priority}: ${recommendation.action}`
  );
  const findingLines = profile.recurringFindings.map((finding) =>
    `Recurring ${finding.severity} finding ${finding.id} (${finding.metric}) appeared ${finding.count} time${finding.count === 1 ? "" : "s"}.`
  );
  return [
    `Delegated-work team optimization for ${scope}.`,
    metricLine,
    ...recommendationLines,
    ...findingLines
  ].join("\n");
}

function teamOptimizationMemoryImportance(profile: OmegaDelegatedWorkTeamOptimizationProfile): number {
  const readinessBoost = profile.status === "ready" ? 0.15 : profile.status === "needs_review" ? 0.05 : 0;
  const recurrenceBoost = Math.min(0.1, profile.recurringFindings.length * 0.02);
  return roundScore(Math.min(1, Math.max(0.65, 0.65 + (profile.averageScore * 0.2) + readinessBoost + recurrenceBoost)));
}

function interactiveWorkerResponderPolicyOptimizationMemoryContent(
  profile: OmegaInteractiveWorkerResponderPolicyOptimizationProfile
): string {
  const scope = [
    profile.planId !== undefined ? `plan ${profile.planId}` : undefined,
    ownField(profile, "sessionId") !== undefined ? `session ${ownField(profile, "sessionId")}` : undefined
  ].filter((item): item is string => item !== undefined).join(", ") || "interactive worker supervision";
  const metricLine = `Use these responder-policy lessons when similar live worker asks appear: ${profile.passed}/${profile.sessions} sessions passed, average score ${profile.averageScore.toFixed(3)}, response coverage ${(profile.averageResponseCoverageRate * 100).toFixed(1)}%, responder-policy coverage ${(profile.averageResponderPolicyCoverageRate * 100).toFixed(1)}%, responder-policy evidence ${(profile.averageResponderPolicyEvidenceCoverageRate * 100).toFixed(1)}%.`;
  const policyLines = profile.policies.map((policy, index) =>
    `${index + 1}. Policy ${policy.profileId ?? policy.id}: ${policy.answerTurns} answer turn${policy.answerTurns === 1 ? "" : "s"}, evidence ${(policy.evidenceCoverageRate * 100).toFixed(1)}%, artifacts ${(policy.artifactCoverageRate * 100).toFixed(1)}%.`
  );
  const recommendationLines = profile.recommendations.map((recommendation, index) =>
    `${index + 1}. ${recommendation.focus}/${recommendation.priority}: ${recommendation.action}`
  );
  return [
    `Interactive worker responder-policy optimization for ${scope}.`,
    metricLine,
    ...policyLines,
    ...recommendationLines
  ].join("\n");
}

function interactiveWorkerResponderPolicyOptimizationMemoryImportance(
  profile: OmegaInteractiveWorkerResponderPolicyOptimizationProfile
): number {
  const readinessBoost = profile.status === "ready" ? 0.15 : profile.status === "needs_review" ? 0.05 : 0;
  const policyBoost = Math.min(0.1, profile.policies.length * 0.02);
  return roundScore(Math.min(1, Math.max(0.65, 0.65 + (profile.averageScore * 0.16) + (profile.averageResponderPolicyEvidenceCoverageRate * 0.08) + readinessBoost + policyBoost)));
}

function averageScoreValue(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  return roundScore(values.reduce((sum, value) => sum + clamp01(value), 0) / values.length);
}

function ratio(numerator: number, denominator: number): number {
  if (denominator <= 0) {
    return 0;
  }
  return clamp01(numerator / denominator);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

function roundScore(value: number): number {
  return Math.round(clamp01(value) * 10000) / 10000;
}

function dispatchPlanItemsFromJson(
  plan: JsonObject,
  options: ParseOmegaDelegatedWorkDispatchPlanOptions
): CreateOmegaDelegatedWorkDispatchItemInput[] {
  const rawItems = plan.workItems ?? plan.items ?? plan.tasks ?? plan.deliveries;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error("Delegated-work dispatch plan requires a non-empty workItems/items/tasks array.");
  }
  return rawItems.map((rawItem, index) => dispatchPlanItemFromJson(plan, rawItem as JsonValue, index, options));
}

function dispatchPlanItemFromJson(
  plan: JsonObject,
  rawItem: JsonValue,
  index: number,
  options: ParseOmegaDelegatedWorkDispatchPlanOptions
): CreateOmegaDelegatedWorkDispatchItemInput {
  const item = typeof rawItem === "string"
    ? { id: `work-${index + 1}`, content: rawItem }
    : rawItem;
  if (!isJsonObject(item)) {
    throw new Error(`Delegated-work dispatch plan item ${index + 1} must be an object or string.`);
  }
  const workItemId = dispatchPlanString(item.workItemId) ??
    dispatchPlanString(item.taskId) ??
    dispatchPlanString(item.id) ??
    `work-${index + 1}`;
  const content = item.content ?? item.prompt ?? item.objective ?? item.task ?? item.description;
  if (content === undefined) {
    throw new Error(`Delegated-work dispatch plan item ${workItemId} requires content, prompt, objective, task, or description.`);
  }
  const itemMetadata = dispatchPlanObject(item.metadata);
  return cleanObject({
    id: dispatchPlanString(item.id),
    workItemId,
    deliveryId: dispatchPlanString(item.deliveryId),
    messageId: dispatchPlanString(item.messageId),
    from: dispatchPlanFromReference(plan, options, item),
    to: dispatchPlanToReference(plan, item, options),
    intent: dispatchPlanIntentFromValue(item.intent ?? plan.intent),
    content: content as AgentMessage["content"],
    threadId: dispatchPlanString(item.threadId) ?? dispatchPlanString(plan.threadId) ?? optionalText(options.threadId),
    conversationId: dispatchPlanString(item.conversationId) ?? dispatchPlanString(plan.conversationId) ?? optionalText(options.conversationId),
    createdAt: dispatchPlanString(item.createdAt) ?? dispatchPlanString(plan.createdAt) ?? optionalText(options.createdAt),
    availableAt: dispatchPlanString(item.availableAt) ?? optionalText(options.availableAt),
    expiresAt: dispatchPlanString(item.expiresAt) ?? optionalText(options.expiresAt),
    expectedResponseBy: dispatchPlanString(item.expectedResponseBy) ?? optionalText(options.expectedResponseBy),
    requiresAck: typeof item.requiresAck === "boolean"
      ? item.requiresAck
      : options.noAck === true
        ? false
        : options.requiresAck,
    contextRefs: uniqueStrings([
      ...dispatchPlanStringList(item.contextRefs),
      ...dispatchPlanStringList(item.contextRef)
    ]),
    memoryRefs: uniqueStrings([
      ...dispatchPlanStringList(item.memoryRefs),
      ...dispatchPlanStringList(item.memoryRef)
    ]),
    artifactRefs: uniqueStrings([
      ...dispatchPlanStringList(item.artifactRefs),
      ...dispatchPlanStringList(item.artifactRef)
    ]),
    traceRefs: uniqueStrings([
      ...dispatchPlanStringList(item.traceRefs),
      ...dispatchPlanStringList(item.traceRef)
    ]),
    evidenceRefs: uniqueStrings([
      ...dispatchPlanStringList(plan.evidenceRefs),
      ...dispatchPlanStringList(item.evidenceRefs),
      ...dispatchPlanStringList(item.evidenceRef)
    ]),
    capabilities: uniqueStrings([
      ...dispatchPlanStringList(item.capabilities),
      ...dispatchPlanStringList(item.capabilityRefs)
    ]),
    metadata: cleanObject({
      ...(itemMetadata ?? {}),
      dispatchIndex: index + 1
    })
  }) as unknown as CreateOmegaDelegatedWorkDispatchItemInput;
}

function dispatchPlanParticipantsFromJson(value: JsonValue | undefined): CreateOmegaDelegatedWorkDispatchParticipantInput[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((participant) => {
    if (!isJsonObject(participant)) {
      return [];
    }
    const role = dispatchPlanParticipantRoleFromValue(participant.role);
    return [cleanObject({
      endpoint: dispatchPlanReference(participant.endpoint ?? participant.agent ?? participant.id ?? participant.agentId, defaultDispatchEndpointKindForRole(role)),
      role,
      required: typeof participant.required === "boolean" ? participant.required : undefined,
      capabilities: uniqueStrings([
        ...dispatchPlanStringList(participant.capabilities),
        ...dispatchPlanStringList(participant.capabilityRefs)
      ]),
      metadata: dispatchPlanObject(participant.metadata)
    }) as unknown as CreateOmegaDelegatedWorkDispatchParticipantInput];
  });
}

function dispatchPlanFromReference(
  plan: JsonObject,
  options: ParseOmegaDelegatedWorkDispatchPlanOptions,
  item?: JsonObject
): AgentReference {
  const value = item?.from ?? item?.fromId ?? plan.from ?? plan.fromId ?? options.from ?? "agent:main";
  return dispatchPlanReference(value, "agent", options.fromKind);
}

function dispatchPlanToReference(
  plan: JsonObject,
  item: JsonObject | undefined,
  options: ParseOmegaDelegatedWorkDispatchPlanOptions
): AgentReference {
  const value = item?.to ?? item?.toId ?? item?.worker ?? item?.workerId ?? plan.to ?? plan.worker ?? options.to ?? "agent:worker";
  return dispatchPlanReference(value, "subagent", options.toKind);
}

function dispatchPlanReference(
  value: JsonValue | OmegaDelegatedWorkDispatchReferenceInput | undefined,
  defaultKind: AgentEndpointKind,
  kindOverride?: AgentEndpointKind
): AgentReference {
  if (typeof value === "string") {
    return dispatchPlanReferenceFromId(value, kindOverride ?? defaultKind);
  }
  if (isJsonObject(value)) {
    const id = dispatchPlanString(value.id) ??
      dispatchPlanString(value.endpointId) ??
      dispatchPlanString(value.agentId) ??
      dispatchPlanString(value.name);
    if (id === undefined) {
      throw new Error("Dispatch plan endpoint object requires id, endpointId, agentId, or name.");
    }
    const kind = dispatchPlanEndpointKindFromValue(value.kind, kindOverride ?? defaultKind);
    return cleanObject({
      ...dispatchPlanReferenceFromId(id, kind),
      ...(dispatchPlanString(value.agentId) !== undefined ? { agentId: dispatchPlanString(value.agentId)! } : {}),
      ...(dispatchPlanString(value.name) !== undefined ? { name: dispatchPlanString(value.name)! } : {})
    }) as unknown as AgentReference;
  }
  throw new Error("Dispatch plan endpoint must be a string or object.");
}

function dispatchPlanReferenceFromId(id: string, kind: AgentEndpointKind): AgentReference {
  return cleanObject({
    id,
    kind,
    ...(id.startsWith("agent:") || id.startsWith("subagent:")
      ? { agentId: id.slice(id.indexOf(":") + 1) }
      : {})
  }) as unknown as AgentReference;
}

function dispatchPlanStatusFromValue(value: JsonValue | undefined): OmegaDelegatedWorkDispatchPlanStatus | undefined {
  const normalized = dispatchPlanString(value)?.replace(/-/g, "_");
  if (normalized === undefined) {
    return undefined;
  }
  if (normalized === "draft" || normalized === "ready" || normalized === "dispatched" || normalized === "closed" || normalized === "blocked") {
    return normalized;
  }
  throw new Error(`Unsupported delegated-work dispatch plan status: ${value as string}`);
}

function dispatchPlanIntentFromValue(value: JsonValue | undefined): AgentMessageIntent | undefined {
  const normalized = dispatchPlanString(value)?.replace(/-/g, "_");
  if (normalized === undefined) {
    return undefined;
  }
  if (
    normalized === "request" ||
    normalized === "response" ||
    normalized === "handoff" ||
    normalized === "delegation" ||
    normalized === "status" ||
    normalized === "approval" ||
    normalized === "context" ||
    normalized === "negotiation" ||
    normalized === "event"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported agent message intent: ${value as string}`);
}

function dispatchPlanParticipantRoleFromValue(value: JsonValue | undefined): AgentMailboxParticipantRole {
  const normalized = dispatchPlanString(value)?.replace(/-/g, "_") ?? "worker";
  if (
    normalized === "main" ||
    normalized === "worker" ||
    normalized === "reviewer" ||
    normalized === "integrator" ||
    normalized === "observer" ||
    normalized === "tool" ||
    normalized === "human" ||
    normalized === "custom"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported agent mailbox participant role: ${value as string}`);
}

function defaultDispatchEndpointKindForRole(role: AgentMailboxParticipantRole): AgentEndpointKind {
  if (role === "worker") return "subagent";
  if (role === "human") return "human";
  if (role === "tool") return "tool";
  return "agent";
}

function dispatchPlanEndpointKindFromValue(value: JsonValue | undefined, fallback: AgentEndpointKind): AgentEndpointKind {
  const normalized = dispatchPlanString(value)?.replace(/-/g, "_");
  if (normalized === undefined) {
    return fallback;
  }
  if (
    normalized === "agent" ||
    normalized === "workflow_node" ||
    normalized === "subagent" ||
    normalized === "remote_agent" ||
    normalized === "human" ||
    normalized === "tool" ||
    normalized === "system"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported agent endpoint kind: ${value as string}`);
}

function dispatchPlanString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function dispatchPlanStringList(value: JsonValue | undefined): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim());
  }
  if (typeof value === "string" && value.trim() !== "") {
    return value.split(",").map((entry) => entry.trim()).filter(Boolean);
  }
  return [];
}

function dispatchPlanObject(value: JsonValue | undefined): JsonObject | undefined {
  return isJsonObject(value) ? value : undefined;
}

function requireWorkItem(plan: AgentOrchestrationPlan, workItemId: string): AgentOrchestrationWorkItem {
  const workItem = plan.workItems.find((item) => item.id === workItemId);
  if (workItem === undefined) {
    throw new Error(`Unknown delegated work item: ${workItemId}`);
  }
  return workItem;
}

function normalizeRuntime(runtime: Partial<DelegatedWorkRuntimeRef> | undefined): DelegatedWorkRuntimeRef {
  return cleanObject({
    kind: runtime?.kind ?? "code_worker",
    profileId: optionalText(runtime?.profileId),
    profileName: optionalText(runtime?.profileName),
    adapterId: optionalText(runtime?.adapterId),
    subagentSessionId: optionalText(runtime?.subagentSessionId),
    processId: runtime?.processId,
    metadata: runtime?.metadata
  }) as unknown as DelegatedWorkRuntimeRef;
}

function normalizeFindings(input: readonly Partial<CodeReviewFinding>[]): CodeReviewFinding[] {
  return input.map((finding, index) => cleanObject({
    id: optionalText(finding.id) ?? `finding-${index + 1}`,
    severity: finding.severity ?? "warning",
    summary: optionalText(finding.summary) ?? "Review finding requires follow-up.",
    file: optionalText(finding.file),
    line: finding.line,
    evidenceRefs: uniqueStrings(finding.evidenceRefs ?? []),
    metadata: finding.metadata
  }) as unknown as CodeReviewFinding);
}

function normalizeCommands(input: readonly Partial<CodeReviewCommandReceipt>[]): CodeReviewCommandReceipt[] {
  return input.map((command) => {
    const exitCode = command.exitCode;
    const status = command.status ?? (exitCode === undefined ? "not_run" : exitCode === 0 ? "passed" : "failed");
    return cleanObject({
      cmd: optionalText(command.cmd) ?? "not recorded",
      status,
      exitCode,
      artifactRefs: uniqueStrings(command.artifactRefs ?? []),
      metadata: command.metadata
    }) as unknown as CodeReviewCommandReceipt;
  });
}

function reviewStatusFromEvidence(
  blockingFindings: number,
  failedCommands: number,
  requiredChanges: readonly string[]
): CodeReviewReceiptStatus {
  if (blockingFindings > 0 || failedCommands > 0 || requiredChanges.length > 0) {
    return "changes_requested";
  }
  return "approved";
}

function reviewRiskFromEvidence(findings: readonly CodeReviewFinding[], failedCommands: number): CodeReviewRisk {
  if (findings.some((finding) => finding.severity === "blocking") && failedCommands > 0) {
    return "critical";
  }
  if (findings.some((finding) => finding.severity === "blocking")) {
    return "high";
  }
  if (findings.some((finding) => finding.severity === "warning") || failedCommands > 0) {
    return "medium";
  }
  return "low";
}

function mergeStatusFromEvidence(input: {
  readonly accepted: number;
  readonly rejected: number;
  readonly rewritten: number;
  readonly failedCommands: number;
  readonly blockingReviews: number;
}): MergeReconciliationStatus {
  if (input.failedCommands > 0 || input.blockingReviews > 0) {
    return "blocked";
  }
  if (input.accepted === 0 && input.rejected > 0) {
    return "rejected";
  }
  if (input.accepted > 0 && (input.rejected > 0 || input.rewritten > 0)) {
    return "partially_merged";
  }
  if (input.accepted > 0) {
    return "merged";
  }
  return "blocked";
}

function restStatusFromEvidence(input: {
  readonly blockedMerges: number;
  readonly archivedTranscripts: number;
  readonly learningArtifacts: number;
  readonly memoryRefs: number;
  readonly contextPackRefs: number;
  readonly discoveryRefs: number;
}): RestCycleConsolidationStatus {
  if (input.blockedMerges > 0) {
    return "blocked";
  }
  if (input.archivedTranscripts === 0) {
    return "needs_review";
  }
  const consolidated = input.learningArtifacts + input.memoryRefs + input.contextPackRefs + input.discoveryRefs;
  return consolidated > 0 ? "ready" : "needs_review";
}

function normalizeCapabilityRuntimeMeshLane(
  input: CreateOmegaCapabilityRuntimeMeshLaneInput,
  index: number
): OmegaCapabilityRuntimeMeshLane {
  const workerId = optionalText(input.workerId);
  if (workerId === undefined) {
    throw new Error(`Capability runtime mesh lane ${index + 1} requires a worker id.`);
  }
  const workerRuntimeAdmissionSelection = capabilityRuntimeMeshAdmissionSelection(input.workerRuntimeAdmissionSelection);
  const admitted = optionalText(input.workerRuntimeAdmissionRecordId) !== undefined;
  return cleanObject({
    laneId: optionalText(input.laneId) ?? `lane-${sanitizeId(workerId)}`,
    workerId,
    status: input.status ?? (admitted ? "admitted" : "planned"),
    objective: optionalText(input.objective),
    roles: uniqueStrings(input.roles ?? []),
    capabilityRefs: uniqueStrings(input.capabilityRefs ?? []),
    adapterId: optionalText(input.adapterId),
    adapterRecordId: optionalText(input.adapterRecordId),
    runtimeKind: optionalText(input.runtimeKind),
    workerRuntimeAdmissionRecordId: optionalText(input.workerRuntimeAdmissionRecordId),
    workerRuntimeAdmissionId: optionalText(input.workerRuntimeAdmissionId),
    workerRuntimeId: optionalText(input.workerRuntimeId),
    workerRuntimeEvalId: optionalText(input.workerRuntimeEvalId),
    workerRuntimeEvalScore: finiteNumber(input.workerRuntimeEvalScore),
    workerRuntimeAdmissionStatus: optionalText(input.workerRuntimeAdmissionStatus),
    workerRuntimeAdmissionSelection,
    workerRuntimeControlReady: input.workerRuntimeControlReady,
    workerRuntimeControlAnswers: finiteInteger(input.workerRuntimeControlAnswers),
    workerRuntimeQuestionEvents: finiteInteger(input.workerRuntimeQuestionEvents),
    workerRuntimeAnsweredQuestionRate: finiteNumber(input.workerRuntimeAnsweredQuestionRate),
    contextLeaseIds: uniqueStrings(input.contextLeaseIds ?? []),
    worktreeLeaseIds: uniqueStrings(input.worktreeLeaseIds ?? []),
    mailboxSessionId: optionalText(input.mailboxSessionId),
    deliveryIds: uniqueStrings(input.deliveryIds ?? []),
    interactiveSessionRecordIds: uniqueStrings(input.interactiveSessionRecordIds ?? []),
    supervisorPoolRecordIds: uniqueStrings(input.supervisorPoolRecordIds ?? []),
    evidenceRefs: uniqueStrings(input.evidenceRefs ?? []),
    metadata: input.metadata
  }) as unknown as OmegaCapabilityRuntimeMeshLane;
}

function capabilityRuntimeMeshAdmissionSelection(
  value: OmegaCapabilityRuntimeMeshAdmissionSelection | undefined
): OmegaCapabilityRuntimeMeshAdmissionSelection | undefined {
  return value === "auto" || value === "explicit" ? value : undefined;
}

function capabilityRuntimeMeshPlanMetrics(
  lanes: readonly OmegaCapabilityRuntimeMeshLane[]
): OmegaCapabilityRuntimeMeshPlanMetrics {
  const total = lanes.length;
  const admittedLanes = lanes.filter((lane) => lane.workerRuntimeAdmissionRecordId !== undefined).length;
  const autoSelectedLanes = lanes.filter((lane) => lane.workerRuntimeAdmissionSelection === "auto").length;
  const explicitSelectedLanes = lanes.filter((lane) => lane.workerRuntimeAdmissionSelection === "explicit").length;
  const controlReadyLanes = lanes.filter((lane) => lane.workerRuntimeControlReady === true).length;
  const attachedLanes = lanes.filter((lane) => lane.status === "attached").length;
  const blockedLanes = lanes.filter((lane) => lane.status === "blocked").length;
  const evidenceBearingLanes = lanes.filter((lane) => lane.evidenceRefs.length > 0).length;
  return {
    lanes: total,
    admittedLanes,
    autoSelectedLanes,
    explicitSelectedLanes,
    controlReadyLanes,
    attachedLanes,
    blockedLanes,
    evidenceBearingLanes,
    admissionCoverageRate: total > 0 ? admittedLanes / total : 0,
    controlReadinessRate: total > 0 ? controlReadyLanes / total : 0,
    evidenceCoverageRate: total > 0 ? evidenceBearingLanes / total : 0
  };
}

function capabilityRuntimeMeshPlanStatus(
  metrics: OmegaCapabilityRuntimeMeshPlanMetrics
): OmegaCapabilityRuntimeMeshPlanStatus {
  if (metrics.blockedLanes > 0) {
    return "blocked";
  }
  if (metrics.attachedLanes > 0) {
    return "active";
  }
  if (metrics.lanes > 0 && metrics.admittedLanes === metrics.lanes && metrics.controlReadyLanes === metrics.lanes) {
    return "ready";
  }
  return "draft";
}

function capabilityRuntimeMeshPlanSummary(
  status: OmegaCapabilityRuntimeMeshPlanStatus,
  objective: string,
  metrics: OmegaCapabilityRuntimeMeshPlanMetrics
): string {
  const clippedObjective = objective.length > 80 ? `${objective.slice(0, 77)}...` : objective;
  return `${status}: ${metrics.lanes} runtime lane${metrics.lanes === 1 ? "" : "s"} for ${clippedObjective}; admitted ${metrics.admittedLanes}, control-ready ${metrics.controlReadyLanes}, auto-selected ${metrics.autoSelectedLanes}.`;
}

function statusFromTask(task: AgentTask | undefined): DelegatedWorkSessionStatus | undefined {
  if (task === undefined) {
    return undefined;
  }
  if (task.status === "proposed" || task.status === "accepted" || task.status === "waiting") {
    return "planned";
  }
  if (task.status === "running") {
    return "running";
  }
  return task.status;
}

function agentTaskStatusFromSession(status: DelegatedWorkSessionStatus): AgentTask["status"] {
  switch (status) {
    case "planned":
      return "accepted";
    case "blocked":
      return "waiting";
    default:
      return status;
  }
}

function commitmentStatusFromSession(status: DelegatedWorkSessionStatus): AgentCommitment["status"] {
  switch (status) {
    case "succeeded":
      return "fulfilled";
    case "failed":
    case "timed_out":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "blocked":
      return "blocked";
    case "running":
      return "active";
    default:
      return "accepted";
  }
}

function isTerminalSessionStatus(status: DelegatedWorkSessionStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "timed_out" || status === "cancelled";
}

function eventMetadata(session: DelegatedWorkSession, phase: string): JsonObject {
  return cleanObject({
    protocol: OMEGA_DELEGATED_WORK_SESSION_PROTOCOL,
    sessionId: session.sessionId,
    planId: session.planId,
    workItemId: session.workItemId,
    runtimeKind: session.runtime.kind,
    phase
  });
}

function reviewSummary(
  status: CodeReviewReceiptStatus,
  findings: readonly CodeReviewFinding[],
  commands: readonly CodeReviewCommandReceipt[]
): string {
  const failedCommands = commands.filter((command) => command.status === "failed").length;
  return `${status}: ${findings.length} finding${findings.length === 1 ? "" : "s"}, ${failedCommands} failed command${failedCommands === 1 ? "" : "s"}.`;
}

function mergeSummary(input: {
  readonly status: MergeReconciliationStatus;
  readonly sessionIds: readonly string[];
  readonly acceptedArtifactRefs: readonly string[];
  readonly rejectedArtifactRefs: readonly string[];
  readonly acceptedPatchRefs: readonly string[];
  readonly rejectedPatchRefs: readonly string[];
  readonly failedCommands: number;
  readonly blockingReviews: number;
}): string {
  return `${input.status}: ${input.acceptedArtifactRefs.length} accepted artifact${input.acceptedArtifactRefs.length === 1 ? "" : "s"}, ${input.rejectedArtifactRefs.length} rejected artifact${input.rejectedArtifactRefs.length === 1 ? "" : "s"}, ${input.acceptedPatchRefs.length} accepted patch${input.acceptedPatchRefs.length === 1 ? "" : "es"}, ${input.rejectedPatchRefs.length} rejected patch${input.rejectedPatchRefs.length === 1 ? "" : "es"} across ${input.sessionIds.length} session${input.sessionIds.length === 1 ? "" : "s"}; ${input.failedCommands} failed command${input.failedCommands === 1 ? "" : "s"}, ${input.blockingReviews} blocking review${input.blockingReviews === 1 ? "" : "s"}.`;
}

function restSummary(
  status: RestCycleConsolidationStatus,
  sessionIds: readonly string[],
  archivedTranscriptRefs: readonly string[],
  learningArtifactRefs: readonly string[],
  memoryRefs: readonly string[]
): string {
  return `${status}: archived ${archivedTranscriptRefs.length} transcript${archivedTranscriptRefs.length === 1 ? "" : "s"} from ${sessionIds.length} session${sessionIds.length === 1 ? "" : "s"}, queued ${learningArtifactRefs.length} learning artifact${learningArtifactRefs.length === 1 ? "" : "s"}, refreshed ${memoryRefs.length} memor${memoryRefs.length === 1 ? "y" : "ies"}.`;
}

function worktreeLeaseOverlappingPaths(leftPaths: readonly string[], rightPaths: readonly string[]): string[] {
  const overlaps: string[] = [];
  for (const left of leftPaths) {
    const normalizedLeft = normalizeWorktreeLeasePath(left);
    if (normalizedLeft === undefined) {
      continue;
    }
    for (const right of rightPaths) {
      const normalizedRight = normalizeWorktreeLeasePath(right);
      if (normalizedRight === undefined) {
        continue;
      }
      if (worktreeLeasePathsOverlap(normalizedLeft, normalizedRight)) {
        overlaps.push(`${normalizedLeft} <> ${normalizedRight}`);
      }
    }
  }
  return uniqueStrings(overlaps);
}

function worktreeLeasePathsOverlap(left: string, right: string): boolean {
  return pathScopeContains(left, right) || pathScopeContains(right, left);
}

function pathScopeContains(scope: string, candidate: string): boolean {
  const normalizedScope = stripWorktreeLeaseGlob(scope);
  const normalizedCandidate = stripWorktreeLeaseGlob(candidate);
  if (normalizedScope === "." || normalizedScope === "*" || normalizedScope === "**") {
    return true;
  }
  return normalizedCandidate === normalizedScope || normalizedCandidate.startsWith(`${normalizedScope}/`);
}

function stripWorktreeLeaseGlob(value: string): string {
  return value
    .replace(/\/\*\*$/u, "")
    .replace(/\/\*$/u, "")
    .replace(/\/$/u, "") || ".";
}

function normalizeWorktreeLeasePath(value: string): string | undefined {
  const text = optionalText(value.replace(/\\/g, "/").replace(/\/+/g, "/"));
  if (text === undefined) {
    return undefined;
  }
  return text.replace(/^\.\//u, "").replace(/\/$/u, "") || ".";
}

function worktreeLeaseConflictSeverity(
  left: OmegaWorktreeLease,
  right: OmegaWorktreeLease
): OmegaWorktreeLeaseConflictSeverity {
  return left.conflictPolicy === "block" || right.conflictPolicy === "block" ? "blocking" : "warning";
}

function worktreeLeaseConflictSummary(
  left: OmegaWorktreeLease,
  right: OmegaWorktreeLease,
  severity: OmegaWorktreeLeaseConflictSeverity,
  overlappingPaths: readonly string[]
): string {
  return `${severity}: worktree lease ${left.leaseId} overlaps ${right.leaseId} on ${overlappingPaths.length} path scope${overlappingPaths.length === 1 ? "" : "s"}.`;
}

function worktreeLeaseConflictEvalSummary(
  status: OmegaWorktreeLeaseConflictEvalStatus,
  activeLeases: number,
  conflicts: readonly OmegaWorktreeLeaseConflict[]
): string {
  return `${status}: evaluated ${activeLeases} active worktree lease${activeLeases === 1 ? "" : "s"} with ${conflicts.length} overlap conflict${conflicts.length === 1 ? "" : "s"}.`;
}

function normalizeWorktreeScopePaths(paths: readonly string[]): string[] {
  return uniqueStrings(paths.flatMap((path) => {
    const normalized = normalizeWorktreeLeasePath(path);
    return normalized !== undefined ? [normalized] : [];
  }));
}

function worktreePathMatchesAnyScope(scopes: readonly string[], path: string): boolean {
  return scopes.some((scope) => pathScopeContains(scope, path));
}

function worktreeScopeHandoffFinding(input: {
  readonly kind: OmegaWorktreeScopeHandoffFindingKind;
  readonly summary: string;
  readonly paths: readonly string[];
  readonly matchingScopes?: readonly string[];
  readonly metadata?: JsonObject;
}): OmegaWorktreeScopeHandoffFinding {
  return cleanObject({
    findingId: `worktree-scope-handoff-${input.kind}-${stableFingerprint(cleanObject({
      paths: input.paths,
      matchingScopes: input.matchingScopes
    }) as JsonValue).slice(0, 12)}`,
    severity: "blocking",
    kind: input.kind,
    summary: input.summary,
    paths: uniqueStrings(input.paths),
    matchingScopes: input.matchingScopes !== undefined ? uniqueStrings(input.matchingScopes) : undefined,
    metadata: input.metadata
  }) as unknown as OmegaWorktreeScopeHandoffFinding;
}

function worktreeScopeHandoffEvalSummary(
  status: OmegaWorktreeScopeHandoffEvalStatus,
  changedFiles: number,
  findings: readonly OmegaWorktreeScopeHandoffFinding[]
): string {
  return `${status}: evaluated ${changedFiles} changed file${changedFiles === 1 ? "" : "s"} with ${findings.length} scope finding${findings.length === 1 ? "" : "s"}.`;
}

function worktreeLeaseConflictPolicyFromValue(value: JsonValue | undefined): OmegaWorktreeLeaseConflictPolicy | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().replace(/-/g, "_");
  if (normalized === "block" || normalized === "warn" || normalized === "allow_with_reconcile") {
    return normalized;
  }
  return undefined;
}

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizedWorkOrderText(value: string | undefined): string {
  return optionalText(value) ?? "unknown";
}

function normalizedWorkOrderList(value: readonly string[] | undefined): string[] {
  const normalized = uniqueStrings((value ?? []).flatMap((item) => {
    const text = optionalText(item);
    return text === undefined ? [] : [text];
  }));
  return normalized.length > 0 ? normalized : ["unknown"];
}

function isUnknownWorkOrderText(value: string): boolean {
  return value.trim().toLowerCase() === "unknown";
}

function isUnknownWorkOrderList(value: readonly string[]): boolean {
  return value.length === 0 || value.some(isUnknownWorkOrderText);
}

function workOrderUnknownFields(input: {
  readonly lane: string;
  readonly objective: string;
  readonly writeScope: readonly string[];
  readonly forbiddenScope: readonly string[];
  readonly evidenceInputs: readonly string[];
  readonly verificationCommand: string;
  readonly handoffFormat: string;
  readonly mergeGate: string;
}): string[] {
  const fields: string[] = [];
  if (isUnknownWorkOrderText(input.lane)) {
    fields.push("lane");
  }
  if (isUnknownWorkOrderText(input.objective)) {
    fields.push("objective");
  }
  if (isUnknownWorkOrderList(input.writeScope)) {
    fields.push("writeScope");
  }
  if (isUnknownWorkOrderList(input.forbiddenScope)) {
    fields.push("forbiddenScope");
  }
  if (isUnknownWorkOrderList(input.evidenceInputs)) {
    fields.push("evidenceInputs");
  }
  if (isUnknownWorkOrderText(input.verificationCommand)) {
    fields.push("verificationCommand");
  }
  if (isUnknownWorkOrderText(input.handoffFormat)) {
    fields.push("handoffFormat");
  }
  if (isUnknownWorkOrderText(input.mergeGate)) {
    fields.push("mergeGate");
  }
  return fields;
}

function codeAgentSessionRef(input: OmegaCodeAgentSessionRef): OmegaCodeAgentSessionRef {
  return cleanObject({
    id: input.id,
    ref: optionalText(input.ref),
    kind: optionalText(input.kind),
    status: optionalText(input.status),
    summary: input.summary
  }) as unknown as OmegaCodeAgentSessionRef;
}

function codeAgentSessionRefs(inputs: readonly OmegaCodeAgentSessionRef[]): OmegaCodeAgentSessionRef[] {
  const byId = new Map<string, OmegaCodeAgentSessionRef>();
  for (const input of inputs) {
    const id = optionalText(input.id);
    if (id === undefined || byId.has(id)) {
      continue;
    }
    byId.set(id, codeAgentSessionRef({ ...input, id }));
  }
  return [...byId.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function codeAgentSessionSummary(input: {
  readonly status: OmegaCodeAgentSessionStatus;
  readonly sessionId: string;
  readonly delegatedWorkRecords: readonly OmegaCodeAgentSessionRef[];
  readonly replSessionRecords: readonly OmegaCodeAgentSessionRef[];
  readonly patchRecords: readonly OmegaCodeAgentSessionRef[];
  readonly dispatchRunRecords: readonly OmegaCodeAgentSessionRef[];
  readonly workerPoolRecords: readonly OmegaCodeAgentSessionRef[];
  readonly blockers: readonly string[];
  readonly nextActions: readonly string[];
}): string {
  return `${input.status}: code-agent session ${input.sessionId}; ${input.delegatedWorkRecords.length} worker run${input.delegatedWorkRecords.length === 1 ? "" : "s"}, ${input.replSessionRecords.length} REPL session${input.replSessionRecords.length === 1 ? "" : "s"}, ${input.patchRecords.length} patch record${input.patchRecords.length === 1 ? "" : "s"}, ${input.dispatchRunRecords.length} dispatch run${input.dispatchRunRecords.length === 1 ? "" : "s"}, ${input.workerPoolRecords.length} pool record${input.workerPoolRecords.length === 1 ? "" : "s"}, ${input.blockers.length} blocker${input.blockers.length === 1 ? "" : "s"}, ${input.nextActions.length} next action${input.nextActions.length === 1 ? "" : "s"}.`;
}

function codeWorkerPrototypeProofSummary(input: {
  readonly status: OmegaCodeWorkerPrototypeProofStatus;
  readonly passed: boolean;
  readonly readinessStatus: OmegaCodeAgentSessionStatus;
  readonly sessionId: string;
  readonly blockers: readonly string[];
}): string {
  return `${input.status}: code-worker prototype proof for ${input.sessionId}; readiness ${input.readinessStatus}, passed=${input.passed}, ${input.blockers.length} blocker${input.blockers.length === 1 ? "" : "s"}.`;
}

function codeWorkerReplSessionSummary(input: {
  readonly status: OmegaCodeWorkerReplSessionStatus;
  readonly sessionId: string;
  readonly turnsProcessed: number;
  readonly failedTurns: number;
  readonly stoppedReason: string;
}): string {
  return `${input.status}: code-worker REPL session ${input.sessionId}; ${input.turnsProcessed} turn${input.turnsProcessed === 1 ? "" : "s"}, ${input.failedTurns} failed, stopped=${input.stoppedReason}.`;
}

function jsonString(value: JsonObject | undefined, key: string): string | undefined {
  const item = value?.[key];
  return typeof item === "string" ? item : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function uniqueOrUndefined(values: readonly string[]): string | undefined {
  const unique = uniqueStrings(values);
  return unique.length === 1 ? unique[0] : undefined;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return Math.max(0, Math.floor(value ?? fallback));
}

function finiteNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function finiteInteger(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : undefined;
}

function metadataStringList(metadata: JsonObject | undefined, singular: string, plural: string): string[] {
  if (metadata === undefined) {
    return [];
  }
  const values: string[] = [];
  const single = metadata[singular];
  if (typeof single === "string" && single.trim()) {
    values.push(single.trim());
  }
  const many = metadata[plural];
  if (Array.isArray(many)) {
    values.push(...many.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim()));
  }
  return uniqueStrings(values);
}

function metadataString(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function isTerminalSubagentSessionStatus(status: SubagentSessionStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "timed_out" || status === "cancelled";
}

function delegatedWorkStatusFromSubagentStatus(status: SubagentSessionStatus): DelegatedWorkSessionStatus {
  switch (status) {
    case "queued":
      return "planned";
    case "running":
    case "cancel_requested":
      return "running";
    case "succeeded":
    case "failed":
    case "timed_out":
    case "cancelled":
      return status;
  }
}

function delegatedRuntimeKindFromSubagentRuntime(runtime: SubagentRuntimeKind): DelegatedWorkRuntimeKind {
  switch (runtime) {
    case "code-agent":
      return "code_worker";
    case "review-agent":
      return "review_worker";
    case "shell":
      return "terminal_worker";
    case "custom":
      return "custom";
    case "local-gateway":
    case "local-operator":
    case "omega":
      return "subagent";
  }
}

function subagentWorkerEndpoint(record: SubagentSessionRecord): AgentEndpoint {
  return createAgentEndpoint({
    id: `subagent:${record.profileId}`,
    kind: "subagent",
    agentId: record.profileId,
    name: record.profileName,
    capabilities: uniqueStrings(["delegated-work", `runtime:${record.runtime}`]),
    metadata: cleanObject({
      subagentSessionId: record.id,
      runtime: record.runtime,
      supervisorId: record.supervisorId
    })
  });
}

function subagentIntegratorEndpoint(record: SubagentSessionRecord): AgentEndpoint {
  const agentId = record.parent?.agentId;
  if (agentId !== undefined && agentId.trim() !== "") {
    return createAgentEndpoint({
      id: `agent:${agentId}`,
      kind: "agent",
      agentId,
      name: agentId
    });
  }
  return createAgentEndpoint({
    id: "agent:integrator",
    kind: "agent",
    agentId: "integrator",
    name: "Integrator"
  });
}

function sanitizeId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "item";
}

function sanitizeDispatchId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "item";
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "./own-fields.js";
// Lead ruling 249 (PPOLL-DECLARED-b): the owner and workspace a materialized memory record takes from the caller's options are
// read by rule R (declared-field.ts restrictingField): an id only a Proxy's get trap answers is refused with a TypeError, never
// read as absent, which would hand back a record whose write is unowned.
import { restrictingField } from "./declared-field.js";
/** The owner or workspace id the materialization options name, by rule R. */
function materializedScopeId(options: object, key: "ownerId" | "workspaceId"): string | undefined { return restrictingField(options, key, "The memory materialization options") as string | undefined; }
