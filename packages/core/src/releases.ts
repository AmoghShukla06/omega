/**
 * Agent releases: a fingerprinted record of one agent version, judged ready or not ready to ship to an
 * environment.
 *
 * `createAgentReleaseRecord` applies a release policy (`development`, `release`, `enterprise`, or your
 * own) to the evidence you attach: the agent contract, pinned prompts, eval results, deployment
 * targets, approvals and more. Each policy check becomes a gate, and the gates decide the release
 * status: a failed required gate blocks it, a pending one leaves it for review. Promotion and rollback
 * create new records rather than changing old ones. The CLI drives this with `omega release create`,
 * `promote`, `rollback`, `report` and `compare`.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import { nowIso } from "./id.js";
import { promotionDecisionAllowsPromotion, type PromotionDecision } from "./harness-os-contracts.js";
import {
  applyReleaseRemediationPolicy,
  reconcileReleaseScorecardRemediation
} from "./release-remediation-policy.js";
import type { AgentContract, AgentContractPolicyResult, AgentContractVersion } from "./agent-contract.js";
import type { AppProofBundleComparison, AppProofBundleRecord } from "./eval-registry.js";
import type { EvalSuiteResult } from "./evals.js";
import type { FrameworkBundleCheckResult } from "./framework.js";
import type { ModelRoutePolicyRecord } from "./model-route-policies.js";
import type { AgentReleaseOnlineEvalWindow } from "./online-evals.js";
import type { AgentOptimizationResult } from "./optimization.js";
import type { PromptVersion } from "./prompts.js";
import type { OmegaSdkConformanceReport } from "./sdk-codegen.js";
import type { SimulationResult } from "./simulation.js";
import type { AgentSpec, JsonObject, JsonValue } from "./types.js";
import type { WorkflowEvalSuiteResult } from "./workflow-evals.js";
import type {
  AdaptiveWorkflowCommunicationOptimizationResult,
  WorkflowCommunicationOptimizationProfile,
  WorkflowOptimizationResult
} from "./workflow-optimization.js";
import type { WorkflowCommunicationPolicyRecord } from "./workflow-communication-policies.js";
import type { A2AAgentCardTrustProviderRotationAlertDispatchResult } from "./release-alerts.js";
import { createOmegaEvidenceProofReceipt, type OmegaEvidenceProofReceipt, type OmegaVisualProofReceiptCheck } from "./proof-receipts.js";
import { OMEGA_LIVE_PROOF_SUITE_PROTOCOL, type OmegaLiveProofSuite, type OmegaLiveProofSuiteCheck } from "./live-proof-suite.js";
import {
  OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
  summarizeAgentOrchestrationReceipt,
  type AgentOrchestrationReceipt
} from "./agent-orchestration.js";
import {
  delegatedWorkArtifactToJson,
  summarizeDelegatedWorkSession,
  summarizeOmegaCodeReviewReceipt,
  summarizeOmegaDelegatedWorkDispatchPlan,
  summarizeOmegaDelegatedWorkDispatchRunEval,
  summarizeOmegaDelegatedWorkDispatchRunReceipt,
  summarizeOmegaDelegatedWorkerSupervisorPoolEval,
  summarizeOmegaDelegatedWorkerSupervisorPoolReceipt,
  summarizeOmegaInteractiveWorkerSession,
  summarizeOmegaInteractiveWorkerSessionEval,
  summarizeOmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  summarizeOmegaCapabilityRuntimeMeshPlan,
  summarizeOmegaCodeAgentSession,
  summarizeOmegaCodeWorkerReplSession,
  summarizeOmegaCodeWorkerPrototypeProof,
  summarizeOmegaDelegatedWorkTeamOptimizationProfile,
  summarizeOmegaMergeReconciliationReceipt,
  summarizeOmegaRestCycleConsolidation,
  summarizeOmegaWorktreeLease,
  summarizeOmegaWorktreeScopeHandoffEval,
  type OmegaDelegatedWorkArtifact
} from "./delegated-work.js";
import {
  omegaDelegatedWorkArtifactRecordToJson,
  type OmegaDelegatedWorkArtifactRecord
} from "./delegated-work-store.js";
import {
  summarizeOmegaCodeWorkerPatchReleaseGate
} from "./code-worker-patch-release-gate.js";
import {
  isOmegaWorkerPatchCapture,
  summarizeOmegaWorkerPatchCapture,
  summarizeOmegaWorkerPatchComparison,
  summarizeOmegaWorkerPatchPolicyEval
} from "./worker-patch-capture.js";
import { summarizeOmegaWorkerRecoveryExecution } from "./worker-recovery-execution.js";
import { OMEGA_RUNTIME_SESSION_COMMUNICATION_EVAL_PROTOCOL } from "./runtime-session-communication-evals.js";
import type { SubagentSessionReplayComparison } from "./subagents.js";

/**
 * Where a release is meant to run: `development`, `staging`, `production`, or any other name. Without
 * an explicit policy, a `production` release uses the `release` policy and every other environment uses
 * `development`.
 */
export type AgentReleaseEnvironment = "development" | "staging" | "production" | (string & {});
/**
 * A release's state. `ready`, `review_required` and `blocked` come from its gates: any failed required
 * gate blocks it; any pending required gate, or a required gate with a warning under a policy that
 * forbids warnings, leaves it for review. `promoted` and `rolled_back` mark the records that promotion
 * and rollback create. Only `ready` and `promoted` releases can be promoted.
 */
export type AgentReleaseStatus = "ready" | "review_required" | "blocked" | "promoted" | "rolled_back" | "archived";
export type AgentDeploymentTargetKind = "local_server" | "docker" | "kubernetes" | "serverless" | "browser" | "telephony" | "custom";
export type AgentDeploymentTargetStatus = "planned" | "ready" | "degraded" | "failed";
export type AgentReleaseGateKind =
  | "contract"
  | "contract_policy"
  | "prompt_version"
  | "sdk_conformance"
  | "portable_conformance"
  | "eval"
  | "benchmark"
  | "model_provider"
  | "realtime_provider"
  | "robotics_provider"
  | "workflow_runtime_provider"
  | "agent_orchestration_receipt"
  | "delegated_work"
  | "shared_memory_lease_learning"
  | "framework_check"
  | "deployment"
  | "simulation"
  | "optimization"
  | "model_route_policy"
  | "app_proof_promotion_delta"
  | "workflow_room_proof_repair_execution"
  | "ship_cockpit_route_dispatch"
  | "launch_evidence_command_center"
  | "communication_profile"
  | "communication_policy"
  | "a2a_trust"
  | "a2a_trust_recovery"
  | "manual_approval"
  | "rollback";
/**
 * A gate's verdict: `passed`, `warning`, `pending` (evidence missing), `failed`, or `waived` (optional
 * evidence that this policy does not ask for).
 */
export type AgentReleaseGateStatus = "passed" | "warning" | "pending" | "failed" | "waived";
/**
 * What a piece of release evidence is: an eval suite result, a deployment target, an approval, a
 * provider conformance record, and so on.
 */
export type AgentReleaseEvidenceKind =
  | "agent_spec"
  | "contract_version"
  | "contract_policy"
  | "prompt_version"
  | "sdk_conformance_report"
  | "portable_conformance"
  | "eval_suite"
  | "workflow_eval_suite"
  | "online_eval_window"
  | "model_provider_smoke"
  | "realtime_provider_conformance"
  | "robotics_provider_conformance"
  | "workflow_runtime_provider_conformance"
  | "agent_orchestration_receipt"
  | "subagent_replay_comparison"
  | "delegated_work_artifact"
  | "shared_memory_lease_learning_proof"
  | "framework_bundle_check"
  | "deployment_target"
  | "simulation_scenario"
  | "optimization_run"
  | "workflow_optimization_run"
  | "workflow_room_proof_link"
  | "workflow_room_proof_repair_execution"
  | "ship_cockpit_route_dispatch"
  | "launch_evidence_command_center"
  | "model_route_policy"
  | "app_proof_promotion_delta"
  | "workflow_communication_profile"
  | "workflow_communication_policy"
  | "a2a_trust_rotation_alert_dispatch"
  | "a2a_trust_remediation_recovery"
  | "a2a_trust_remediation_rehearsal"
  | "a2a_trust_repair_quality_policy"
  | "a2a_trust_repair_quality_policy_rollback"
  | "manual_approval"
  | "artifact"
  | "rollback";

/**
 * Which gates a release must pass, and how strictly.
 *
 * Most fields come in pairs. A `require...Evidence` flag makes a gate required, so the release waits
 * for review until that evidence is attached. A `require...Ready` (or `...Applied`, `...NoRegression`,
 * `...Accepted`) flag also blocks the release when the attached evidence reports a failure, instead of
 * only warning. A gate whose flags are off is optional: its failures show on the record but never
 * block.
 *
 * Use a built-in policy by name (`development`, `release`, `enterprise`; see
 * `OMEGA_AGENT_RELEASE_POLICIES`) or pass your own. A custom policy's missing flags default to false,
 * except `requireContract` and `allowWarnings`, which default to true.
 */
export interface AgentReleasePolicy {
  /** Policy id, recorded on the release. A custom policy without one is recorded as `custom`. */
  readonly id?: string;
  /** Display name. */
  readonly name?: string;
  /** What the policy is for. */
  readonly description?: string;
  /**
   * Make the `contract` gate required: until an agent contract snapshot (`contract` or
   * `contractVersion`) is attached, the release stays `review_required`. A blocked contract fails the
   * gate.
   *
   * @default true
   */
  readonly requireContract?: boolean;
  /**
   * Make the `contract_policy` gate required: until a contract policy result (`contractPolicy`) is
   * attached, the release stays `review_required`. A failed policy result fails the gate.
   */
  readonly requireContractPolicy?: boolean;
  /**
   * Make the `prompt_version` gate required: until at least one pinned prompt version
   * (`promptVersions`) is attached, the release stays `review_required`.
   */
  readonly requirePromptVersion?: boolean;
  /**
   * Make the `sdk_conformance` gate required: until an SDK conformance report (`sdkConformanceReports`)
   * is attached, the release stays `review_required`.
   */
  readonly requireSdkConformance?: boolean;
  /**
   * Make the `portable_conformance` gate required: until portable conformance evidence is attached, the
   * release stays `review_required`.
   */
  readonly requirePortableConformanceEvidence?: boolean;
  /**
   * Make the `portable_conformance` gate required, and block the release when that evidence reports a
   * failure. Without this flag, such a failure is only a warning.
   */
  readonly requirePortableConformanceReady?: boolean;
  /**
   * Make the `framework_check` gate required: until a framework bundle check result
   * (`frameworkCheckResult`) is attached, the release stays `review_required`.
   */
  readonly requireFrameworkCheck?: boolean;
  /**
   * Make the `deployment` gate required: until at least one deployment target (`deploymentTargets`) is
   * attached, the release stays `review_required`. A target with status `failed` fails the gate.
   */
  readonly requireDeploymentTarget?: boolean;
  /**
   * Make the `deployment` gate required, and fail it unless every deployment target has status `ready`.
   */
  readonly requireDeploymentReady?: boolean;
  /**
   * Make the `eval` gate required: until an eval result, workflow eval result or online eval window is
   * attached, the release stays `review_required`. Any failed result, or an online window with status
   * `failed`, fails the gate.
   */
  readonly requireEvalPass?: boolean;
  /**
   * Make the `eval` gate required, and keep it pending until at least one workflow eval result is
   * attached.
   */
  readonly requireWorkflowEvalPass?: boolean;
  /**
   * Make the `benchmark` gate required: until benchmark evidence (an eval result marked as a benchmark)
   * is attached, the release stays `review_required`.
   */
  readonly requireBenchmarkEvidence?: boolean;
  /**
   * Make the `benchmark` gate required, and block the release when the benchmark gate did not pass.
   * Without this flag, such a failure is only a warning.
   */
  readonly requireBenchmarkGatePass?: boolean;
  /**
   * Make the `realtime_provider` gate required: until realtime provider conformance evidence is
   * attached, the release stays `review_required`.
   */
  readonly requireRealtimeProviderEvidence?: boolean;
  /**
   * Make the `realtime_provider` gate required, and block the release when that conformance evidence
   * reports a failure. Without this flag, such a failure is only a warning.
   */
  readonly requireRealtimeProviderReady?: boolean;
  /**
   * Make the `robotics_provider` gate required: until robotics provider conformance evidence is
   * attached, the release stays `review_required`.
   */
  readonly requireRoboticsProviderEvidence?: boolean;
  /**
   * Make the `robotics_provider` gate required, and block the release when that conformance evidence
   * reports a failure. Without this flag, such a failure is only a warning.
   */
  readonly requireRoboticsProviderReady?: boolean;
  /**
   * Make the `workflow_runtime_provider` gate required: until workflow runtime provider conformance
   * evidence is attached, the release stays `review_required`.
   */
  readonly requireWorkflowRuntimeProviderEvidence?: boolean;
  /**
   * Make the `workflow_runtime_provider` gate required, and block the release when that conformance
   * evidence reports a failure. Without this flag, such a failure is only a warning.
   */
  readonly requireWorkflowRuntimeProviderReady?: boolean;
  /**
   * Make the `agent_orchestration_receipt` gate required: until an agent orchestration receipt is
   * attached, the release stays `review_required`.
   */
  readonly requireAgentOrchestrationReceiptEvidence?: boolean;
  /**
   * Make the `agent_orchestration_receipt` gate required, and block the release when a receipt needs
   * review or carries warnings. A blocked receipt fails the required gate either way.
   */
  readonly requireAgentOrchestrationReceiptReady?: boolean;
  /**
   * Make the `delegated_work` gate required: until delegated work evidence is attached, the release
   * stays `review_required`.
   */
  readonly requireDelegatedWorkEvidence?: boolean;
  /**
   * Make the `delegated_work` gate required, and block the release when the delegated-work evidence
   * shows a failure, a regression, a critical change or a blocked artifact. Without this flag, such a
   * failure is only a warning.
   */
  readonly requireDelegatedWorkReady?: boolean;
  /**
   * Make the `delegated_work` gate required: until a subagent replay comparison is attached, the
   * release stays `review_required`.
   */
  readonly requireSubagentReplayComparisonEvidence?: boolean;
  /**
   * Make the `delegated_work` gate required, and block the release when the delegated-work evidence
   * shows a failure, a regression, a critical change or a blocked artifact. Without this flag, such a
   * failure is only a warning.
   */
  readonly requireSubagentReplayComparisonNoRegression?: boolean;
  /**
   * Make the `shared_memory_lease_learning` gate required: until shared-memory lease learning proof is
   * attached, the release stays `review_required`.
   */
  readonly requireSharedMemoryLeaseLearningEvidence?: boolean;
  /**
   * Make the `shared_memory_lease_learning` gate required, and block the release when the proof shows
   * blocking signals or no applied learning. Without this flag, such a failure is only a warning.
   */
  readonly requireSharedMemoryLeaseLearningApplied?: boolean;
  /**
   * Make the `model_provider` gate required: until model provider smoke-test evidence is attached, the
   * release stays `review_required`. The gate is evaluated again at promotion time.
   */
  readonly requireModelProviderSmokeEvidence?: boolean;
  /**
   * Make the `model_provider` gate required, and block the release when a smoke test failed, none
   * passed live, or any reports a warning.
   */
  readonly requireModelProviderSmokeReady?: boolean;
  /**
   * Make the `model_provider` gate required, and block the release unless at least one live smoke test
   * passed its challenge.
   */
  readonly requireModelProviderSmokeChallenge?: boolean;
  /**
   * Oldest acceptable model provider smoke evidence, in milliseconds. A positive value makes the
   * `model_provider` gate required and blocks the release when no live smoke test passed within that
   * age; the age is checked again at promotion. 0 (the built-in policies) or absent turns the check
   * off.
   */
  readonly modelProviderSmokeMaxAgeMs?: number;
  /**
   * Make the `simulation` gate required: until a simulation result (`simulationResults`) is attached,
   * the release stays `review_required`.
   */
  readonly requireSimulationPass?: boolean;
  /**
   * Make the `optimization` gate required: until an agent optimization result (`optimizationResult`) is
   * attached, the release stays `review_required`.
   */
  readonly requireOptimizationEvidence?: boolean;
  /**
   * Make the `optimization` gate required, and fail it when an optimization result was not accepted. A
   * result that did not pass fails the gate either way.
   */
  readonly requireOptimizationAccepted?: boolean;
  /**
   * Make the `optimization` gate required, and keep it pending until a workflow optimization result
   * (`workflowOptimizationResult`) is attached.
   */
  readonly requireWorkflowOptimizationEvidence?: boolean;
  /**
   * As `requireWorkflowOptimizationEvidence`, and also fail the gate when the workflow optimization
   * result was not accepted.
   */
  readonly requireWorkflowOptimizationAccepted?: boolean;
  /**
   * Make the `model_route_policy` gate required: until a model route policy record
   * (`modelRoutePolicies`) is attached, the release stays `review_required`.
   */
  readonly requireModelRoutePolicyEvidence?: boolean;
  /**
   * Make the `app_proof_promotion_delta` gate required: until an app proof promotion delta
   * (`appProofPromotionDeltas`) is attached, the release stays `review_required`.
   */
  readonly requireAppProofPromotionDelta?: boolean;
  /**
   * Make the `app_proof_promotion_delta` gate required, and block the release when the delta shows a
   * regression. Without this flag, such a failure is only a warning.
   */
  readonly requireAppProofPromotionNoRegression?: boolean;
  /**
   * Make the `workflow_room_proof_repair_execution` gate required: until a workflow room proof repair
   * execution is attached, the release stays `review_required`.
   */
  readonly requireWorkflowRoomProofRepairExecutionEvidence?: boolean;
  /**
   * Make the `ship_cockpit_route_dispatch` gate required: until a route dispatch record is attached,
   * the release stays `review_required`.
   */
  readonly requireShipCockpitRouteDispatchEvidence?: boolean;
  /**
   * Make the `launch_evidence_command_center` gate required: until launch evidence is attached, the
   * release stays `review_required`.
   */
  readonly requireLaunchEvidenceCommandCenterEvidence?: boolean;
  /**
   * Make the `launch_evidence_command_center` gate required, and block the release unless at least one
   * launch evidence item is `ready`. Blocked launch evidence fails the required gate either way.
   */
  readonly requireLaunchEvidenceCommandCenterReady?: boolean;
  /**
   * Make the `communication_profile` gate required: until a workflow communication profile is attached,
   * the release stays `review_required`.
   */
  readonly requireWorkflowCommunicationProfileEvidence?: boolean;
  /**
   * Make the `communication_policy` gate required: until a workflow communication policy record is
   * attached, the release stays `review_required`.
   */
  readonly requireWorkflowCommunicationPolicyEvidence?: boolean;
  /**
   * Keep the `eval` gate pending until the workflow eval evidence includes shared-memory lease judges.
   */
  readonly requireSharedMemoryLeaseEvidence?: boolean;
  /**
   * Fail the `eval` gate when any shared-memory lease judge or review failed in the workflow eval
   * evidence.
   */
  readonly requireSharedMemoryLeaseSafety?: boolean;
  /**
   * Make the `a2a_trust` gate required: until A2A trust dispatch evidence is attached, the release
   * stays `review_required`. With the gate required, failed trust evidence blocks the release.
   */
  readonly requireA2ATrustEvidence?: boolean;
  /**
   * Same effect as `requireA2ATrustEvidence`: the `a2a_trust` gate is required, and failed trust
   * evidence blocks the release.
   */
  readonly requireA2ATrustReady?: boolean;
  /**
   * Make the `a2a_trust_recovery` gate required, and require at least one passed A2A trust recovery
   * receipt. This gate is evaluated again at promotion.
   */
  readonly requireA2ATrustRecoveryClosure?: boolean;
  /**
   * Make the `a2a_trust_recovery` gate required, and require a passed recovery receipt and a restorable
   * recovery rehearsal.
   */
  readonly requireA2ATrustRecoveryRehearsal?: boolean;
  /**
   * Make the `a2a_trust_recovery` gate required, and block the release when recovery evidence is older
   * than `a2aTrustRecoveryMaxAgeMs` (and, with rehearsals required, a rehearsal older than
   * `a2aTrustRecoveryRehearsalMaxAgeMs`).
   */
  readonly requireA2ATrustRecoveryFreshness?: boolean;
  /**
   * Make the `a2a_trust_recovery` gate required, and block the release when recovery evidence has
   * drifted from the current A2A trust dispatch evidence.
   */
  readonly requireA2ATrustRecoveryNoDrift?: boolean;
  /**
   * Oldest acceptable A2A trust recovery evidence, in milliseconds.
   *
   * @default 86400000
   */
  readonly a2aTrustRecoveryMaxAgeMs?: number;
  /**
   * Oldest acceptable A2A trust recovery rehearsal, in milliseconds.
   *
   * @default 21600000
   */
  readonly a2aTrustRecoveryRehearsalMaxAgeMs?: number;
  /**
   * Make the `manual_approval` gate required: the release stays `review_required` until an approval
   * with status `approved` is attached. A `rejected` approval fails the gate whether or not it is
   * required.
   */
  readonly requireManualApproval?: boolean;
  /**
   * When false, a required gate with a warning keeps the release at `review_required`. The `release`
   * and `enterprise` policies set it to false.
   *
   * @default true
   */
  readonly allowWarnings?: boolean;
}

/** One policy check on a release, with its verdict and the evidence it looked at. */
export interface AgentReleaseGate {
  /** Gate id. The built-in gates use their kind as the id. */
  readonly id: string;
  /** What the gate checks. */
  readonly kind: AgentReleaseGateKind;
  /** Display name, such as `Eval suites passed`. */
  readonly name: string;
  /** The gate's verdict. */
  readonly status: AgentReleaseGateStatus;
  /** Whether the policy requires the gate. Only required gates affect the release status. */
  readonly required: boolean;
  /** One sentence explaining the verdict. */
  readonly summary: string;
  /** Ids of the evidence the gate used. */
  readonly evidenceIds: readonly string[];
  /** Gate details, such as scores and counts. */
  readonly metadata?: JsonObject;
}

/** One piece of evidence attached to a release, normalized from the create input. */
export interface AgentReleaseEvidence {
  /** Evidence id, referenced by gates. */
  readonly id: string;
  /** What the evidence is. */
  readonly kind: AgentReleaseEvidenceKind;
  /** The evidence's own status, such as `ready`. */
  readonly status?: string;
  /** Whether the evidence passed, when it has a pass/fail result. */
  readonly passed?: boolean;
  /** Its score, when it has one. */
  readonly score?: number;
  /** Fingerprint of the underlying artifact. */
  readonly fingerprint?: string;
  /** Where the underlying artifact is stored. */
  readonly uri?: string;
  /** One-sentence description. */
  readonly summary?: string;
  /** Evidence details. */
  readonly metadata?: JsonObject;
}

export interface AgentReleaseApproval {
  readonly id: string;
  readonly reviewerId: string;
  readonly status: "approved" | "rejected" | "pending";
  readonly reason?: string;
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

export interface AgentReleaseArtifact {
  readonly id: string;
  readonly kind: "agent_spec" | "blueprint" | "workflow" | "prompt" | "eval" | "trace" | "container" | "deployment" | "custom";
  readonly uri: string;
  readonly fingerprint?: string;
  readonly metadata?: JsonObject;
}

export interface AgentDeploymentTarget {
  readonly id: string;
  readonly kind: AgentDeploymentTargetKind;
  readonly status: AgentDeploymentTargetStatus;
  readonly name?: string;
  readonly environment?: AgentReleaseEnvironment;
  readonly endpoint?: string;
  readonly healthUrl?: string;
  readonly adapter?: string;
  readonly version?: string;
  readonly metadata?: JsonObject;
}

export type AgentReleaseAppProofPromotionDeltaStatus = "compared" | "missing_candidate" | "missing_baseline";

export interface AgentReleaseAppProofPromotionDelta {
  readonly id: string;
  readonly targetEnvironment: AgentReleaseEnvironment;
  readonly status: AgentReleaseAppProofPromotionDeltaStatus;
  readonly candidateReleaseId: string;
  readonly candidateSourceReleaseId?: string;
  readonly candidateReleaseFingerprint: string;
  readonly candidateRecordId?: string;
  readonly candidateBundleId?: string;
  readonly candidateVersion?: number;
  readonly baselineReleaseId?: string;
  readonly baselineSourceReleaseId?: string;
  readonly baselineReleaseFingerprint?: string;
  readonly baselineRecordId?: string;
  readonly baselineBundleId?: string;
  readonly baselineVersion?: number;
  readonly comparison?: AppProofBundleComparison;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface AgentReleaseAppProofPromotionDeltaCreateInput {
  readonly targetEnvironment: AgentReleaseEnvironment;
  readonly candidateReleaseId: string;
  readonly candidateReleaseFingerprint: string;
  readonly candidateSourceReleaseId?: string;
  readonly candidateBundle?: AppProofBundleRecord;
  readonly baselineReleaseId?: string;
  readonly baselineSourceReleaseId?: string;
  readonly baselineReleaseFingerprint?: string;
  readonly baselineBundle?: AppProofBundleRecord;
  readonly comparison?: AppProofBundleComparison;
  readonly status?: AgentReleaseAppProofPromotionDeltaStatus;
  readonly generatedAt?: string;
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export const OMEGA_WORKFLOW_ROOM_PROOF_LINK_PROTOCOL = "omega-workflow-room-proof-link/v0" as const;
export const OMEGA_WORKFLOW_ROOM_PROOF_LINK_REGRESSION_PROTOCOL = "omega-workflow-room-proof-link-regression/v0" as const;
export const OMEGA_WORKFLOW_ROOM_PROOF_REPAIR_EXECUTION_PROTOCOL = "omega-workflow-room-proof-repair-execution/v0" as const;
export const OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_PROTOCOL = "omega-ship-cockpit-route-dispatch/v0" as const;
export const OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_REGRESSION_PROTOCOL = "omega-ship-cockpit-route-dispatch-regression/v0" as const;
export const OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_OPTIMIZATION_PROTOCOL = "omega-ship-cockpit-route-dispatch-optimization/v0" as const;
export const OMEGA_SHARED_MEMORY_LEASE_LEARNING_PROOF_PROTOCOL = "omega-shared-memory-lease-learning-proof/v0" as const;

export type AgentReleaseWorkflowRoomProofLinkStatus =
  | "blocked"
  | "review"
  | "waiting"
  | "running"
  | "unproven"
  | "proof_ready"
  | "release_ready";

export interface AgentReleaseWorkflowRoomProofLinkMetrics {
  readonly pendingGraphProposals: number;
  readonly graphReceipts: number;
  readonly blockers: number;
  readonly teamEvalSuites: number;
  readonly teamEvalCases: number;
  readonly passedTeamEvalSuites: number;
  readonly failedTeamEvalSuites: number;
  readonly failedTeamEvalCases: number;
  readonly releaseTeamEvalSuites: number;
  readonly workflowOptimizationRuns: number;
  readonly optimizationAccepted: number;
  readonly passedOptimizationRuns: number;
  readonly failedOptimizationRuns: number;
  readonly repairExecutionReceipts?: number;
  readonly passedRepairExecutionReceipts?: number;
  readonly failedRepairExecutionReceipts?: number;
}

export interface AgentReleaseWorkflowRoomProofLinkRow {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly detail: string;
  readonly tone?: string;
}

export interface AgentReleaseWorkflowRoomProofLink {
  readonly protocol: typeof OMEGA_WORKFLOW_ROOM_PROOF_LINK_PROTOCOL;
  readonly workflowId: string;
  readonly status: AgentReleaseWorkflowRoomProofLinkStatus;
  readonly tone?: string;
  readonly headline: string;
  readonly decision: string;
  readonly nextAction: string;
  readonly releasePinned: boolean;
  readonly route: "workflow" | "evals" | "releases" | (string & {});
  readonly metrics: AgentReleaseWorkflowRoomProofLinkMetrics;
  readonly rows?: readonly AgentReleaseWorkflowRoomProofLinkRow[];
  readonly repairExecutionReceiptRefs?: readonly string[];
  readonly recheckReceiptRefs?: readonly string[];
}

export type AgentReleaseWorkflowRoomProofRepairExecutionStatus = "ready" | "review" | "blocked";
export type AgentReleaseWorkflowRoomProofRepairExecutionTargetStatus = "repaired" | "rechecked" | "blocked" | "skipped";

export interface AgentReleaseWorkflowRoomProofRepairExecutionTarget {
  readonly id: string;
  readonly label: string;
  readonly status: AgentReleaseWorkflowRoomProofRepairExecutionTargetStatus;
  readonly route: "workflow" | "architecture" | "evals" | "releases" | "optimization" | (string & {});
  readonly evidenceRef?: string;
  readonly summary: string;
}

export interface AgentReleaseWorkflowRoomProofRepairExecutionInput {
  readonly id?: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly workflowId?: string;
  readonly reviewerAgentId: string;
  readonly queueItemId?: string;
  readonly dispatchLane?: string;
  readonly repairPacketId?: string;
  readonly repairPacketProtocol?: string;
  readonly comparisonId?: string;
  readonly comparisonFingerprint?: string;
  readonly generatedAt?: string;
  readonly changeIds?: readonly string[];
  readonly blockers?: number;
  readonly status?: AgentReleaseWorkflowRoomProofRepairExecutionStatus;
  readonly evidenceIds?: readonly string[];
  readonly targets: readonly AgentReleaseWorkflowRoomProofRepairExecutionTarget[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface AgentReleaseWorkflowRoomProofRepairExecution {
  readonly protocol: typeof OMEGA_WORKFLOW_ROOM_PROOF_REPAIR_EXECUTION_PROTOCOL;
  readonly id: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly workflowId?: string;
  readonly reviewerAgentId: string;
  readonly queueItemId?: string;
  readonly dispatchLane?: string;
  readonly repairPacketId?: string;
  readonly repairPacketProtocol?: string;
  readonly comparisonId?: string;
  readonly comparisonFingerprint?: string;
  readonly generatedAt: string;
  readonly status: AgentReleaseWorkflowRoomProofRepairExecutionStatus;
  readonly passed: boolean;
  readonly targetCount: number;
  readonly repairedTargets: number;
  readonly recheckedTargets: number;
  readonly blockedTargets: number;
  readonly skippedTargets: number;
  readonly blockers: number;
  readonly changeIds: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly targets: readonly AgentReleaseWorkflowRoomProofRepairExecutionTarget[];
  readonly summary: string;
  readonly fingerprint: string;
  readonly metadata?: JsonObject;
}

export type AgentReleaseShipCockpitRouteDispatchStatus = "closed" | "escalated";

export interface AgentReleaseShipCockpitRouteDispatchInput {
  readonly id?: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly generatedAt?: string;
  readonly action: string;
  readonly laneId: string;
  readonly command: string;
  readonly policy: string;
  readonly operatorRole: string;
  readonly owner: string;
  readonly rollbackReadiness: string;
  readonly memoryRollbackDiffRisk: string;
  readonly allowed: boolean;
  readonly status?: AgentReleaseShipCockpitRouteDispatchStatus;
  readonly blockers?: readonly string[];
  readonly closureLatencyMs?: number;
  readonly routeSummary?: string;
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface AgentReleaseShipCockpitRouteDispatch {
  readonly protocol: typeof OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_PROTOCOL;
  readonly id: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly generatedAt: string;
  readonly action: string;
  readonly laneId: string;
  readonly command: string;
  readonly policy: string;
  readonly operatorRole: string;
  readonly owner: string;
  readonly rollbackReadiness: string;
  readonly memoryRollbackDiffRisk: string;
  readonly allowed: boolean;
  readonly status: AgentReleaseShipCockpitRouteDispatchStatus;
  readonly passed: boolean;
  readonly blockers: readonly string[];
  readonly closureLatencyMs?: number;
  readonly routeSummary?: string;
  readonly summary: string;
  readonly fingerprint: string;
  readonly metadata?: JsonObject;
}

/**
 * Input to `createAgentReleaseRecord`: the agent, the policy, and the evidence to judge it by. Only
 * `agent` is required. Every evidence field is optional; the policy decides which ones are needed.
 */
export interface AgentReleaseCreateInput {
  /** The agent spec being released. Its id and name are copied onto the record. */
  readonly agent: AgentSpec;
  /**
   * Target environment.
   *
   * @default "development"
   */
  readonly environment?: AgentReleaseEnvironment;
  /** Free label, such as a version string. It is part of the release id. */
  readonly label?: string;
  /** Who created the release. */
  readonly createdBy?: string;
  /**
   * The release policy, or the name of a built-in one. Defaults to `release` for the `production`
   * environment and `development` otherwise.
   */
  readonly policy?: AgentReleasePolicy | keyof typeof OMEGA_AGENT_RELEASE_POLICIES;
  /** Pinned prompt versions, for the `prompt_version` gate. */
  readonly promptVersions?: readonly PromptVersion[];
  /**
   * The agent contract. A contract version snapshot is taken from it when `contractVersion` is not
   * given.
   */
  readonly contract?: AgentContract;
  /** A contract version snapshot, for the `contract` gate. */
  readonly contractVersion?: AgentContractVersion;
  /** A contract policy result, for the `contract_policy` gate. */
  readonly contractPolicy?: AgentContractPolicyResult;
  /**
   * Eval suite results, for the `eval` gate (and the `benchmark` gate, for results marked as
   * benchmarks).
   */
  readonly evalResults?: readonly EvalSuiteResult[];
  /** Workflow eval suite results, for the `eval` gate. */
  readonly workflowEvalResults?: readonly WorkflowEvalSuiteResult[];
  /**
   * Online eval windows, for the `eval` gate. A window with status `failed` counts as a failed result.
   */
  readonly onlineEvalWindows?: readonly AgentReleaseOnlineEvalWindow[];
  readonly modelProviderSmokeEvidence?: readonly AgentReleaseEvidence[];
  readonly realtimeProviderConformanceEvidence?: readonly AgentReleaseEvidence[];
  readonly roboticsProviderConformanceEvidence?: readonly AgentReleaseEvidence[];
  readonly workflowRuntimeProviderConformanceEvidence?: readonly AgentReleaseEvidence[];
  readonly agentOrchestrationReceipts?: readonly AgentOrchestrationReceipt[];
  readonly agentOrchestrationReceiptEvidence?: readonly AgentReleaseEvidence[];
  readonly subagentReplayComparisons?: readonly SubagentSessionReplayComparison[];
  readonly subagentReplayComparisonEvidence?: readonly AgentReleaseEvidence[];
  readonly delegatedWorkArtifacts?: readonly OmegaDelegatedWorkArtifact[];
  readonly delegatedWorkArtifactRecords?: readonly OmegaDelegatedWorkArtifactRecord[];
  readonly delegatedWorkArtifactEvidence?: readonly AgentReleaseEvidence[];
  readonly sharedMemoryLeaseLearningProofEvidence?: readonly AgentReleaseEvidence[];
  /** SDK conformance reports, for the `sdk_conformance` gate. */
  readonly sdkConformanceReports?: readonly OmegaSdkConformanceReport[];
  readonly portableConformanceEvidence?: readonly AgentReleaseEvidence[];
  /** A framework bundle check, for the `framework_check` gate. */
  readonly frameworkCheckResult?: FrameworkBundleCheckResult;
  /** Deployment targets, for the `deployment` gate. */
  readonly deploymentTargets?: readonly AgentDeploymentTarget[];
  /** Simulation results, for the `simulation` gate. */
  readonly simulationResults?: readonly SimulationResult[];
  /** An agent optimization result, for the `optimization` gate. */
  readonly optimizationResult?: AgentOptimizationResult;
  /** A workflow optimization result, for the `optimization` gate. */
  readonly workflowOptimizationResult?: WorkflowOptimizationResult;
  readonly workflowRoomProofLinks?: readonly AgentReleaseWorkflowRoomProofLink[];
  readonly workflowRoomProofRepairExecutions?: readonly AgentReleaseWorkflowRoomProofRepairExecution[];
  readonly shipCockpitRouteDispatches?: readonly AgentReleaseShipCockpitRouteDispatch[];
  readonly launchEvidenceCommandCenterEvidence?: readonly AgentReleaseEvidence[];
  /** Model route policy records, for the `model_route_policy` gate. */
  readonly modelRoutePolicies?: readonly ModelRoutePolicyRecord[];
  readonly appProofPromotionDeltas?: readonly AgentReleaseAppProofPromotionDelta[];
  readonly workflowCommunicationProfile?: WorkflowCommunicationOptimizationProfile;
  readonly workflowCommunicationAdaptation?: AdaptiveWorkflowCommunicationOptimizationResult;
  readonly workflowCommunicationPolicies?: readonly WorkflowCommunicationPolicyRecord[];
  readonly a2aTrustDispatches?: readonly A2AAgentCardTrustProviderRotationAlertDispatchResult[];
  readonly a2aTrustRecoveries?: readonly AgentReleaseA2ATrustRemediationRecovery[];
  readonly a2aTrustRecoveryRehearsals?: readonly AgentReleaseA2ATrustRemediationRecoveryRehearsal[];
  readonly a2aTrustRepairQualityPolicyApplications?: readonly AgentReleaseA2ATrustRepairQualityPolicyApplication[];
  readonly a2aTrustRepairQualityPolicyRollbacks?: readonly AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[];
  /** Release approvals, for the `manual_approval` gate. */
  readonly approvals?: readonly AgentReleaseApproval[];
  /** Artifacts shipped with the release, such as the agent spec or a container image. */
  readonly artifacts?: readonly AgentReleaseArtifact[];
  /** Id of the release this one replaces as a rollback. It fills the optional `rollback` gate. */
  readonly rollbackOf?: string;
  /** Free-form JSON stored on the record. */
  readonly metadata?: JsonObject;
}

/**
 * One release: the agent version, the resolved policy, every gate and piece of evidence, and the
 * resulting status. Records are not edited in place: promotion and rollback create new ones.
 */
export interface AgentReleaseRecord {
  /** Release id: `rel_` plus a hash of the agent, environment, fingerprint and label. */
  readonly id: string;
  /** The agent's id. */
  readonly agentId: string;
  /** The agent's name. */
  readonly agentName: string;
  /** The target environment. */
  readonly environment: AgentReleaseEnvironment;
  /** The release status. */
  readonly status: AgentReleaseStatus;
  /**
   * SHA-256 over the agent, environment, policy, prompts, contract, gates, evidence, approvals,
   * artifacts and metadata.
   */
  readonly fingerprint: string;
  /** ISO-8601 time the record was created (or promoted, for a promoted record). */
  readonly createdAt: string;
  /** The release label. */
  readonly label?: string;
  /** Who created it. */
  readonly createdBy?: string;
  /** The resolved policy, with every flag filled in. */
  readonly policy: AgentReleasePolicy;
  /** A copy of the agent spec. */
  readonly agent: AgentSpec;
  /** The pinned prompt versions. */
  readonly promptVersions: readonly PromptVersion[];
  /** The contract version snapshot. */
  readonly contractVersion?: AgentContractVersion;
  /** Every gate, required or not. */
  readonly gates: readonly AgentReleaseGate[];
  /** Every piece of evidence. */
  readonly evidence: readonly AgentReleaseEvidence[];
  /** The approvals. */
  readonly approvals: readonly AgentReleaseApproval[];
  /** The artifacts. */
  readonly artifacts: readonly AgentReleaseArtifact[];
  /** The release this one rolls back, when it is a rollback. */
  readonly rollbackOf?: string;
  /** Free-form JSON. Promotion and rollback record who, why and the source release here. */
  readonly metadata?: JsonObject;
}

export type AgentReleaseReadiness = "promotable" | "needs_review" | "blocked" | "promoted" | "rolled_back" | "archived";
export type AgentReleaseScorecardDimensionId = AgentReleaseGateKind;

export interface AgentReleaseScorecardGateFinding {
  readonly gateId: string;
  readonly kind: AgentReleaseGateKind;
  readonly status: AgentReleaseGateStatus;
  readonly required: boolean;
  readonly summary: string;
  readonly evidenceIds: readonly string[];
}

export interface AgentReleaseScorecardDimension {
  readonly id: AgentReleaseScorecardDimensionId;
  readonly name: string;
  readonly status: AgentReleaseGateStatus;
  readonly required: boolean;
  readonly score: number;
  readonly gateIds: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly summary: string;
  readonly blockers: readonly AgentReleaseScorecardGateFinding[];
  readonly warnings: readonly AgentReleaseScorecardGateFinding[];
  readonly metadata?: JsonObject;
}

export interface AgentReleaseScorecard {
  readonly id: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly environment: AgentReleaseEnvironment;
  readonly releaseStatus: AgentReleaseStatus;
  readonly readiness: AgentReleaseReadiness;
  readonly policyId: string;
  readonly score: number;
  /**
   * Remediation actions this scorecard still marks critical under its policy.
   * Non-empty means the release is not promotable and the score is below 100.
   */
  readonly criticalRemediationActions: readonly string[];
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly requiredGates: JsonObject;
  readonly optionalGates: JsonObject;
  readonly dimensions: readonly AgentReleaseScorecardDimension[];
  readonly blockers: readonly AgentReleaseScorecardGateFinding[];
  readonly warnings: readonly AgentReleaseScorecardGateFinding[];
  readonly evidence: JsonObject;
  readonly deployment: JsonObject;
  readonly evals: JsonObject;
  readonly benchmark: JsonObject;
  readonly portableConformance: JsonObject;
  readonly modelProvider: JsonObject;
  readonly realtimeProvider: JsonObject;
  readonly roboticsProvider: JsonObject;
  readonly workflowRuntimeProvider: JsonObject;
  readonly delegatedWork: JsonObject;
  readonly optimization: JsonObject;
  readonly multiAgent: JsonObject;
  readonly teamProtocol: JsonObject;
  readonly a2aTrust: JsonObject;
  readonly summary: string;
}

export interface AgentReleaseScorecardOptions {
  readonly generatedAt?: string;
}

export type AgentReleaseTeamProtocolRemediationActionKind =
  | "attach_communication_profile"
  | "repair_communication_profile"
  | "attach_communication_policy"
  | "promote_communication_policy"
  | "repair_communication_policy"
  | "review_runtime_session_communication"
  | "reshape_communication_topology"
  | "review_team_protocol"
  | (string & {});

export type AgentReleaseTeamProtocolRemediationActionPriority = "info" | "warning" | "critical";
export type AgentReleaseTeamProtocolRemediationActionStatus = "ready" | "planned" | "blocked";

export interface AgentReleaseTeamProtocolRemediationAction {
  readonly id: string;
  readonly action: AgentReleaseTeamProtocolRemediationActionKind;
  readonly priority: AgentReleaseTeamProtocolRemediationActionPriority;
  readonly status: AgentReleaseTeamProtocolRemediationActionStatus;
  readonly summary: string;
  readonly evidenceIds: readonly string[];
  readonly commands?: readonly string[];
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseTeamProtocolRemediationPlan {
  readonly id: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly ready: boolean;
  readonly nextAction: AgentReleaseTeamProtocolRemediationActionKind | "ready";
  readonly actions: readonly AgentReleaseTeamProtocolRemediationAction[];
  readonly summary: string;
}

export interface AgentReleaseTeamProtocolRemediationPlanOptions {
  readonly generatedAt?: string;
}

export type AgentReleaseSocietyGovernanceRemediationActionKind =
  | "repair_society_membership"
  | "rehearse_deliberation"
  | "capture_dissent_record"
  | "restore_decision_quorum"
  | "close_society_resolution_receipt"
  | "review_society_governance"
  | (string & {});

export type AgentReleaseSocietyGovernanceRemediationActionPriority = "info" | "warning" | "critical";
export type AgentReleaseSocietyGovernanceRemediationActionStatus = "ready" | "planned" | "blocked";

export interface AgentReleaseSocietyGovernanceRemediationAction {
  readonly id: string;
  readonly action: AgentReleaseSocietyGovernanceRemediationActionKind;
  readonly priority: AgentReleaseSocietyGovernanceRemediationActionPriority;
  readonly status: AgentReleaseSocietyGovernanceRemediationActionStatus;
  readonly summary: string;
  readonly evidenceIds: readonly string[];
  readonly commands?: readonly string[];
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseSocietyGovernanceRemediationPlan {
  readonly id: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly ready: boolean;
  readonly nextAction: AgentReleaseSocietyGovernanceRemediationActionKind | "ready";
  readonly actions: readonly AgentReleaseSocietyGovernanceRemediationAction[];
  readonly summary: string;
}

export interface AgentReleaseSocietyGovernanceRemediationPlanOptions {
  readonly generatedAt?: string;
}

export type AgentReleaseOperationalTradeoffRemediationActionKind =
  | "restore_tradeoff_evidence"
  | "tighten_correctness_floor"
  | "reduce_latency_budget"
  | "reduce_cost_budget"
  | "reduce_token_budget"
  | "reduce_risk_budget"
  | "review_operational_tradeoff"
  | (string & {});

export type AgentReleaseOperationalTradeoffRemediationActionPriority = "info" | "warning" | "critical";
export type AgentReleaseOperationalTradeoffRemediationActionStatus = "ready" | "planned" | "blocked";

export interface AgentReleaseOperationalTradeoffRemediationAction {
  readonly id: string;
  readonly action: AgentReleaseOperationalTradeoffRemediationActionKind;
  readonly priority: AgentReleaseOperationalTradeoffRemediationActionPriority;
  readonly status: AgentReleaseOperationalTradeoffRemediationActionStatus;
  readonly summary: string;
  readonly evidenceIds: readonly string[];
  readonly commands?: readonly string[];
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseOperationalTradeoffRemediationPlan {
  readonly id: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly ready: boolean;
  readonly nextAction: AgentReleaseOperationalTradeoffRemediationActionKind | "ready";
  readonly actions: readonly AgentReleaseOperationalTradeoffRemediationAction[];
  readonly summary: string;
}

export interface AgentReleaseOperationalTradeoffRemediationPlanOptions {
  readonly generatedAt?: string;
}

export type AgentReleaseContextDriftRemediationActionKind =
  | "refresh_context_version"
  | "restore_context_identity"
  | "reconcile_context_versions"
  | "expand_context_budget"
  | "repair_context_recall_budget"
  | "tighten_context_token_budget"
  | "review_context_drift"
  | (string & {});

export type AgentReleaseContextDriftRemediationActionPriority = "info" | "warning" | "critical";
export type AgentReleaseContextDriftRemediationActionStatus = "ready" | "planned" | "blocked";

export interface AgentReleaseContextDriftRemediationAction {
  readonly id: string;
  readonly action: AgentReleaseContextDriftRemediationActionKind;
  readonly priority: AgentReleaseContextDriftRemediationActionPriority;
  readonly status: AgentReleaseContextDriftRemediationActionStatus;
  readonly summary: string;
  readonly evidenceIds: readonly string[];
  readonly commands?: readonly string[];
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseContextDriftRemediationPlan {
  readonly id: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly ready: boolean;
  readonly nextAction: AgentReleaseContextDriftRemediationActionKind | "ready";
  readonly actions: readonly AgentReleaseContextDriftRemediationAction[];
  readonly summary: string;
}

export interface AgentReleaseContextDriftRemediationPlanOptions {
  readonly generatedAt?: string;
  readonly maxEstimatedTokens?: number;
  readonly maxOmitted?: number;
}

export type AgentReleaseSharedMemoryLeaseRemediationActionKind =
  | "attach_shared_memory_lease_evidence"
  | "repair_shared_memory_lease_permissions"
  | "repair_shared_memory_lease_refs"
  | "repair_shared_memory_lease_writeback"
  | "rerun_shared_memory_lease_eval"
  | "harden_shared_memory_lease_policy"
  | "review_shared_memory_lease"
  | (string & {});

export type AgentReleaseSharedMemoryLeaseRemediationActionPriority = "info" | "warning" | "critical";
export type AgentReleaseSharedMemoryLeaseRemediationActionStatus = "ready" | "planned" | "blocked";

export interface AgentReleaseSharedMemoryLeaseRemediationAction {
  readonly id: string;
  readonly action: AgentReleaseSharedMemoryLeaseRemediationActionKind;
  readonly priority: AgentReleaseSharedMemoryLeaseRemediationActionPriority;
  readonly status: AgentReleaseSharedMemoryLeaseRemediationActionStatus;
  readonly summary: string;
  readonly evidenceIds: readonly string[];
  readonly commands?: readonly string[];
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseSharedMemoryLeaseRemediationPlan {
  readonly id: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly ready: boolean;
  readonly nextAction: AgentReleaseSharedMemoryLeaseRemediationActionKind | "ready";
  readonly actions: readonly AgentReleaseSharedMemoryLeaseRemediationAction[];
  readonly summary: string;
}

export interface AgentReleaseSharedMemoryLeaseRemediationPlanOptions {
  readonly generatedAt?: string;
}

export type AgentReleaseShipCockpitRouteDispatchRemediationActionKind =
  | "attach_ship_cockpit_route_dispatch"
  | "repair_ship_cockpit_route_dispatch"
  | "reassign_ship_cockpit_route_owner"
  | "reduce_ship_cockpit_closure_latency"
  | "optimize_ship_cockpit_route_policy"
  | "review_ship_cockpit_route_dispatch"
  | (string & {});

export type AgentReleaseShipCockpitRouteDispatchRemediationActionPriority = "info" | "warning" | "critical";
export type AgentReleaseShipCockpitRouteDispatchRemediationActionStatus = "ready" | "planned" | "blocked";

export interface AgentReleaseShipCockpitRouteDispatchRemediationAction {
  readonly id: string;
  readonly action: AgentReleaseShipCockpitRouteDispatchRemediationActionKind;
  readonly priority: AgentReleaseShipCockpitRouteDispatchRemediationActionPriority;
  readonly status: AgentReleaseShipCockpitRouteDispatchRemediationActionStatus;
  readonly summary: string;
  readonly evidenceIds: readonly string[];
  readonly commands?: readonly string[];
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseShipCockpitRouteDispatchRemediationPlan {
  readonly id: string;
  readonly protocol: typeof OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_OPTIMIZATION_PROTOCOL;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly ready: boolean;
  readonly nextAction: AgentReleaseShipCockpitRouteDispatchRemediationActionKind | "ready";
  readonly actions: readonly AgentReleaseShipCockpitRouteDispatchRemediationAction[];
  readonly optimizationInput: JsonObject;
  readonly summary: string;
}

export interface AgentReleaseShipCockpitRouteDispatchRemediationPlanOptions {
  readonly generatedAt?: string;
  readonly targetClosureLatencyMs?: number;
}

export type AgentReleaseA2ATrustRemediationActionKind =
  | "attach_a2a_trust_dispatch"
  | "repair_a2a_trust_dispatch"
  | "remediate_a2a_trust_rotation"
  | "refresh_a2a_trust_recovery"
  | "reconcile_a2a_trust_recovery_drift"
  | "review_a2a_trust_dispatch"
  | (string & {});

export type AgentReleaseA2ATrustRemediationActionPriority = "info" | "warning" | "critical";
export type AgentReleaseA2ATrustRemediationActionStatus = "ready" | "planned" | "blocked";

export interface AgentReleaseA2ATrustRemediationAction {
  readonly id: string;
  readonly action: AgentReleaseA2ATrustRemediationActionKind;
  readonly priority: AgentReleaseA2ATrustRemediationActionPriority;
  readonly status: AgentReleaseA2ATrustRemediationActionStatus;
  readonly summary: string;
  readonly evidenceIds: readonly string[];
  readonly commands?: readonly string[];
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRemediationPlan {
  readonly id: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly ready: boolean;
  readonly nextAction: AgentReleaseA2ATrustRemediationActionKind | "ready";
  readonly actions: readonly AgentReleaseA2ATrustRemediationAction[];
  readonly summary: string;
}

export interface AgentReleaseA2ATrustRemediationPlanOptions {
  readonly generatedAt?: string;
}

export type AgentReleaseA2ATrustRemediationRecoveryMode = "dry_run" | "apply";
export type AgentReleaseA2ATrustRemediationRecoveryStatus =
  | "ready"
  | "pending_approval"
  | "pending_evidence"
  | "blocked"
  | "dry_run"
  | "rolled_back";
export type AgentReleaseA2ATrustRemediationRecoveryActionStatus =
  | "completed"
  | "pending_approval"
  | "pending_evidence"
  | "blocked"
  | "dry_run"
  | "rolled_back"
  | "skipped";
export type AgentReleaseA2ATrustRemediationRecoveryPriority = "normal" | "high" | "urgent";

export interface AgentReleaseA2ATrustRemediationRecoveryRoute {
  readonly ownerId?: string | undefined;
  readonly teamId?: string | undefined;
  readonly queueId?: string | undefined;
  readonly channel?: string | undefined;
  readonly priority?: AgentReleaseA2ATrustRemediationRecoveryPriority | undefined;
}

export interface AgentReleaseA2ATrustRemediationRecoveryApproval {
  readonly id: string;
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly summary?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRemediationRecoveryAction {
  readonly id: string;
  readonly planActionId: string;
  readonly action: AgentReleaseA2ATrustRemediationActionKind;
  readonly status: AgentReleaseA2ATrustRemediationRecoveryActionStatus;
  readonly summary: string;
  readonly evidenceIds: readonly string[];
  readonly recoveredEvidenceIds: readonly string[];
}

export interface AgentReleaseA2ATrustRemediationRecovery {
  readonly id: string;
  readonly planId: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly mode: AgentReleaseA2ATrustRemediationRecoveryMode;
  readonly status: AgentReleaseA2ATrustRemediationRecoveryStatus;
  readonly ready: boolean;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly actor?: string | undefined;
  readonly approval?: AgentReleaseA2ATrustRemediationRecoveryApproval | undefined;
  readonly route?: AgentReleaseA2ATrustRemediationRecoveryRoute | undefined;
  readonly recoveredDispatchIds: readonly string[];
  readonly recoveredEvidenceIds: readonly string[];
  readonly failedRecoveredEvidenceIds: readonly string[];
  readonly actions: readonly AgentReleaseA2ATrustRemediationRecoveryAction[];
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRemediationRecoveryOptions {
  readonly generatedAt?: string;
  readonly mode?: AgentReleaseA2ATrustRemediationRecoveryMode;
  readonly actor?: string;
  readonly approved?: boolean;
  readonly approvalId?: string;
  readonly approvedBy?: string;
  readonly approvedAt?: string;
  readonly approvalSummary?: string;
  readonly approvalMetadata?: JsonObject;
  readonly route?: AgentReleaseA2ATrustRemediationRecoveryRoute;
  readonly metadata?: JsonObject;
}

export interface AgentReleaseA2ATrustRemediationRecoveryFilter {
  readonly id?: string | undefined;
  readonly planId?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly environment?: AgentReleaseEnvironment | undefined;
  readonly mode?: AgentReleaseA2ATrustRemediationRecoveryMode | undefined;
  readonly status?: AgentReleaseA2ATrustRemediationRecoveryStatus | undefined;
  readonly ready?: boolean | undefined;
  readonly actor?: string | undefined;
  readonly approvalId?: string | undefined;
  readonly ownerId?: string | undefined;
  readonly teamId?: string | undefined;
  readonly queueId?: string | undefined;
  readonly priority?: AgentReleaseA2ATrustRemediationRecoveryPriority | undefined;
  readonly limit?: number | undefined;
}

export interface AgentReleaseA2ATrustRemediationRecoveryStore {
  recordRecovery(recovery: AgentReleaseA2ATrustRemediationRecovery): Promise<AgentReleaseA2ATrustRemediationRecovery>;
  getRecovery(id: string): Promise<AgentReleaseA2ATrustRemediationRecovery | undefined>;
  listRecoveries(filter?: AgentReleaseA2ATrustRemediationRecoveryFilter): Promise<AgentReleaseA2ATrustRemediationRecovery[]>;
}

export type AgentReleaseA2ATrustRemediationRecoveryRehearsalStatus =
  | "restorable"
  | "pending_approval"
  | "pending_evidence"
  | "evidence_failed"
  | "blocked"
  | "missing_recovery";

export type AgentReleaseA2ATrustRemediationRecoveryRehearsalCheckStatus =
  | "passed"
  | "failed"
  | "warning";

export interface AgentReleaseA2ATrustRemediationRecoveryRehearsalCheck {
  readonly id: string;
  readonly status: AgentReleaseA2ATrustRemediationRecoveryRehearsalCheckStatus;
  readonly summary: string;
  readonly evidenceIds?: readonly string[] | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRemediationRecoveryRehearsal {
  readonly id: string;
  readonly recoveryId: string;
  readonly planId: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly status: AgentReleaseA2ATrustRemediationRecoveryRehearsalStatus;
  readonly restorable: boolean;
  readonly checks: readonly AgentReleaseA2ATrustRemediationRecoveryRehearsalCheck[];
  readonly summary: string;
}

export interface AgentReleaseA2ATrustRemediationRecoveryRehearsalOptions {
  readonly generatedAt?: string;
  readonly recoveredDispatches?: readonly A2AAgentCardTrustProviderRotationAlertDispatchResult[];
  readonly requireApproval?: boolean;
  readonly requireRecoveredEvidence?: boolean;
}

export type AgentReleaseA2ATrustRemediationRecoveryRollbackMode = "dry_run" | "apply";
export type AgentReleaseA2ATrustRemediationRecoveryRollbackStatus =
  | "ready"
  | "pending_approval"
  | "pending_rehearsal"
  | "blocked"
  | "dry_run"
  | "already_rolled_back";
export type AgentReleaseA2ATrustRemediationRecoveryRollbackEntryStatus =
  | "planned"
  | "applied"
  | "blocked"
  | "skipped";
export type AgentReleaseA2ATrustRemediationRecoveryRollbackCheckStatus =
  | "passed"
  | "failed"
  | "warning";

export interface AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalCheck {
  readonly id: string;
  readonly status: AgentReleaseA2ATrustRemediationRecoveryRollbackCheckStatus;
  readonly required: boolean;
  readonly summary: string;
  readonly evidenceIds?: readonly string[] | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal {
  readonly id: string;
  readonly recoveryId: string;
  readonly planId: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly status: AgentReleaseA2ATrustRemediationRecoveryRollbackStatus;
  readonly restorable: boolean;
  readonly actionIds: readonly string[];
  readonly checks: readonly AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalCheck[];
  readonly summary: string;
}

export interface AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalOptions {
  readonly generatedAt?: string;
  readonly actionIds?: readonly string[];
  readonly requireRestorableRecoveryRehearsal?: boolean;
}

export interface AgentReleaseA2ATrustRemediationRecoveryRollbackApproval {
  readonly required: boolean;
  readonly approved: boolean;
  readonly approvalId?: string | undefined;
  readonly approvedBy?: string | undefined;
  readonly approvedAt?: string | undefined;
  readonly summary?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRemediationRecoveryRollbackEntry {
  readonly id: string;
  readonly recoveryId: string;
  readonly recoveryActionId: string;
  readonly planActionId: string;
  readonly action: AgentReleaseA2ATrustRemediationActionKind;
  readonly status: AgentReleaseA2ATrustRemediationRecoveryRollbackEntryStatus;
  readonly evidenceIds: readonly string[];
  readonly recoveredEvidenceIds: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRemediationRecoveryRollbackApplication {
  readonly id: string;
  readonly recoveryId: string;
  readonly planId: string;
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly generatedAt: string;
  readonly mode: AgentReleaseA2ATrustRemediationRecoveryRollbackMode;
  readonly status: AgentReleaseA2ATrustRemediationRecoveryRollbackStatus;
  readonly approved: boolean;
  readonly passed: boolean;
  readonly fingerprint: string;
  readonly approval: AgentReleaseA2ATrustRemediationRecoveryRollbackApproval;
  readonly rehearsal?: AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal | undefined;
  readonly entries: readonly AgentReleaseA2ATrustRemediationRecoveryRollbackEntry[];
  readonly rolledBackRecovery?: AgentReleaseA2ATrustRemediationRecovery | undefined;
  readonly summary: string;
}

export interface AgentReleaseA2ATrustRemediationRecoveryRollbackApplicationOptions {
  readonly mode?: AgentReleaseA2ATrustRemediationRecoveryRollbackMode;
  readonly actor?: string;
  readonly at?: string;
  readonly approved?: boolean;
  readonly approvalId?: string;
  readonly approvedBy?: string;
  readonly approvedAt?: string;
  readonly approvalSummary?: string;
  readonly approvalMetadata?: JsonObject;
  readonly actionIds?: readonly string[];
  readonly requireRestorableRecoveryRehearsal?: boolean;
}

export type AgentReleaseScorecardComparisonChangeCategory =
  | "score"
  | "readiness"
  | "gate"
  | "dimension"
  | "deployment"
  | "eval"
  | "benchmark"
  | "model_provider"
  | "realtime_provider"
  | "robotics_provider"
  | "workflow_runtime_provider"
  | "delegated_work"
  | "optimization"
  | "multi_agent"
  | "team_protocol"
  | "a2a_trust"
  | "evidence";

export type AgentReleaseScorecardComparisonDirection =
  | "improved"
  | "regressed"
  | "changed"
  | "unchanged"
  | "added"
  | "removed";

export type AgentReleaseScorecardComparisonSeverity = "info" | "warning" | "blocking";

export interface AgentReleaseScorecardComparisonChange {
  readonly id: string;
  readonly category: AgentReleaseScorecardComparisonChangeCategory;
  readonly label: string;
  readonly from?: JsonValue | undefined;
  readonly to?: JsonValue | undefined;
  readonly delta?: number | undefined;
  readonly direction: AgentReleaseScorecardComparisonDirection;
  readonly severity: AgentReleaseScorecardComparisonSeverity;
  readonly summary: string;
}

export interface AgentReleaseScorecardComparison {
  readonly id: string;
  readonly baselineReleaseId: string;
  readonly candidateReleaseId: string;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly scoreDelta: number;
  readonly readiness: AgentReleaseScorecardComparisonDirection;
  readonly improvements: number;
  readonly regressions: number;
  readonly blockingRegressions: number;
  readonly changes: readonly AgentReleaseScorecardComparisonChange[];
  readonly summary: string;
}

export interface AgentReleaseScorecardComparisonOptions {
  readonly generatedAt?: string;
}

export type AgentReleaseScorecardHistoryAlertKind =
  | "score_regression"
  | "readiness_regression"
  | "blocking_regression"
  | "multi_agent_regression"
  | "workflow_room_proof_link_regression"
  | "ship_cockpit_route_dispatch_regression"
  | "benchmark_regression"
  | "model_provider_smoke_regression"
  | "realtime_provider_regression"
  | "robotics_provider_regression"
  | "workflow_runtime_provider_regression"
  | "delegated_work_regression"
  | "communication_efficiency_regression"
  | "communication_topology_regression"
  | "shared_memory_lease_regression"
  | "coordination_quality_regression"
  | "society_governance_regression"
  | "business_outcome_regression"
  | "tradeoff_regression"
  | "context_drift_regression"
  | "team_protocol_regression"
  | "a2a_trust_regression"
  | "a2a_trust_recovery_freshness"
  | "a2a_trust_recovery_drift"
  | "a2a_trust_recovery_rollback"
  | "deployment_regression";

export type AgentReleaseScorecardHistoryAlertSeverity = "info" | "warning" | "critical";

export interface AgentReleaseScorecardHistoryAlert {
  readonly id: string;
  readonly kind: AgentReleaseScorecardHistoryAlertKind;
  readonly severity: AgentReleaseScorecardHistoryAlertSeverity;
  readonly releaseId: string;
  readonly baselineReleaseId: string;
  readonly summary: string;
  readonly changeIds: readonly string[];
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseScorecardHistoryEntry {
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly createdAt: string;
  readonly status: AgentReleaseStatus;
  readonly scorecard: AgentReleaseScorecard;
  readonly comparison?: AgentReleaseScorecardComparison | undefined;
  readonly alerts: readonly AgentReleaseScorecardHistoryAlert[];
}

export interface AgentReleaseScorecardHistory {
  readonly id: string;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly entries: readonly AgentReleaseScorecardHistoryEntry[];
  readonly alerts: readonly AgentReleaseScorecardHistoryAlert[];
  readonly summary: JsonObject;
}

export interface AgentReleaseScorecardHistoryOptions {
  readonly generatedAt?: string;
  readonly agentId?: string;
  readonly environment?: AgentReleaseEnvironment;
  readonly limit?: number;
  readonly minScoreRegression?: number;
  readonly maxBlockingRegressions?: number;
}

export type AgentReleaseScorecardAlertSinkKind = "console" | "webhook" | "team_chat" | "email" | "file" | "ticket" | "custom";
export type AgentReleaseScorecardAlertDeliveryCadence = "manual" | "on_change" | "hourly" | "daily" | "weekly";
export type AgentReleaseScorecardAlertSuppressionReason =
  | "below_min_severity"
  | "kind_filtered"
  | "agent_filtered"
  | "environment_filtered";

export interface AgentReleaseScorecardAlertSink {
  readonly id: string;
  readonly kind: AgentReleaseScorecardAlertSinkKind;
  readonly target?: string | undefined;
  readonly minSeverity?: AgentReleaseScorecardHistoryAlertSeverity | undefined;
  readonly alertKinds?: readonly AgentReleaseScorecardHistoryAlertKind[] | undefined;
  readonly agentIds?: readonly string[] | undefined;
  readonly environments?: readonly AgentReleaseEnvironment[] | undefined;
  readonly cadence?: AgentReleaseScorecardAlertDeliveryCadence | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseScorecardAlertDelivery {
  readonly id: string;
  readonly sinkId: string;
  readonly sinkKind: AgentReleaseScorecardAlertSinkKind;
  readonly target?: string | undefined;
  readonly alertId: string;
  readonly alertKind: AgentReleaseScorecardHistoryAlertKind;
  readonly severity: AgentReleaseScorecardHistoryAlertSeverity;
  readonly releaseId: string;
  readonly baselineReleaseId: string;
  readonly agentId?: string | undefined;
  readonly environment?: AgentReleaseEnvironment | undefined;
  readonly title: string;
  readonly message: string;
  readonly dedupeKey: string;
  readonly cadence: AgentReleaseScorecardAlertDeliveryCadence;
  readonly createdAt: string;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseScorecardAlertSuppression {
  readonly id: string;
  readonly sinkId: string;
  readonly alertId: string;
  readonly releaseId: string;
  readonly reason: AgentReleaseScorecardAlertSuppressionReason;
  readonly summary: string;
}

export interface AgentReleaseScorecardAlertDeliveryPlan {
  readonly id: string;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly historyId: string;
  readonly cadence: AgentReleaseScorecardAlertDeliveryCadence;
  readonly sinks: readonly AgentReleaseScorecardAlertSink[];
  readonly deliveries: readonly AgentReleaseScorecardAlertDelivery[];
  readonly suppressions: readonly AgentReleaseScorecardAlertSuppression[];
  readonly summary: JsonObject;
}

export interface AgentReleaseScorecardAlertDeliveryPlanOptions {
  readonly generatedAt?: string;
  readonly cadence?: AgentReleaseScorecardAlertDeliveryCadence;
  readonly minSeverity?: AgentReleaseScorecardHistoryAlertSeverity;
  readonly sinks?: readonly AgentReleaseScorecardAlertSink[];
  readonly maxDeliveries?: number;
}

export type AgentReleaseA2ATrustRepairQualityTrendDimension =
  | "agent"
  | "environment"
  | "peer"
  | "owner"
  | "team"
  | "queue"
  | "approval"
  | "evidence"
  | "action";

export interface AgentReleaseA2ATrustRepairQualityTrendGroup {
  readonly id: string;
  readonly dimension: AgentReleaseA2ATrustRepairQualityTrendDimension;
  readonly key: string;
  readonly label: string;
  readonly severity: AgentReleaseScorecardHistoryAlertSeverity;
  readonly rollbacks: number;
  readonly releases: number;
  readonly recoveries: number;
  readonly agents: number;
  readonly environments: number;
  readonly firstSeenAt?: string | undefined;
  readonly lastSeenAt?: string | undefined;
  readonly releaseIds: readonly string[];
  readonly recoveryIds: readonly string[];
  readonly agentIds: readonly string[];
  readonly environmentIds: readonly string[];
  readonly peerIds: readonly string[];
  readonly ownerIds: readonly string[];
  readonly teamIds: readonly string[];
  readonly queueIds: readonly string[];
  readonly approvalPaths: readonly string[];
  readonly evidenceFamilies: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly actionKinds: readonly string[];
  readonly recommendation: string;
}

export interface AgentReleaseA2ATrustRepairQualityTrend {
  readonly id: string;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly releases: number;
  readonly rolledBackRecoveries: number;
  readonly repeatedRollbackGroups: number;
  readonly criticalGroups: number;
  readonly groups: readonly AgentReleaseA2ATrustRepairQualityTrendGroup[];
  readonly summary: JsonObject;
}

export interface AgentReleaseA2ATrustRepairQualityTrendOptions {
  readonly generatedAt?: string;
  readonly agentId?: string;
  readonly environment?: AgentReleaseEnvironment;
  readonly limit?: number;
  readonly minRollbacks?: number;
  readonly maxGroups?: number;
}

export type AgentReleaseA2ATrustRepairQualityPolicyRecommendationKind =
  | "require_trust_evidence"
  | "require_recovery_closure"
  | "require_recovery_rehearsal"
  | "require_recovery_freshness"
  | "require_recovery_no_drift"
  | "shorten_recovery_window"
  | "require_manual_approval"
  | "reroute_recovery_owner"
  | "restrict_peer_delegation"
  | "strengthen_repair_action";

export interface AgentReleaseA2ATrustRepairQualityPolicyPatch {
  readonly requireA2ATrustEvidence?: boolean | undefined;
  readonly requireA2ATrustReady?: boolean | undefined;
  readonly requireA2ATrustRecoveryClosure?: boolean | undefined;
  readonly requireA2ATrustRecoveryRehearsal?: boolean | undefined;
  readonly requireA2ATrustRecoveryFreshness?: boolean | undefined;
  readonly requireA2ATrustRecoveryNoDrift?: boolean | undefined;
  readonly a2aTrustRecoveryMaxAgeMs?: number | undefined;
  readonly a2aTrustRecoveryRehearsalMaxAgeMs?: number | undefined;
  readonly requireManualApproval?: boolean | undefined;
  readonly allowWarnings?: boolean | undefined;
}

export interface AgentReleaseA2ATrustRepairQualityPolicyRecommendation {
  readonly id: string;
  readonly kind: AgentReleaseA2ATrustRepairQualityPolicyRecommendationKind;
  readonly severity: AgentReleaseScorecardHistoryAlertSeverity;
  readonly groupId: string;
  readonly dimension: AgentReleaseA2ATrustRepairQualityTrendDimension;
  readonly key: string;
  readonly summary: string;
  readonly policyPatch?: AgentReleaseA2ATrustRepairQualityPolicyPatch | undefined;
  readonly routePatch?: AgentReleaseA2ATrustRemediationRecoveryRoute | undefined;
  readonly peerIds: readonly string[];
  readonly ownerIds: readonly string[];
  readonly teamIds: readonly string[];
  readonly queueIds: readonly string[];
  readonly approvalPaths: readonly string[];
  readonly evidenceFamilies: readonly string[];
  readonly actionKinds: readonly string[];
  readonly releaseIds: readonly string[];
  readonly recoveryIds: readonly string[];
}

export interface AgentReleaseA2ATrustRepairQualityPolicyPlan {
  readonly id: string;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly trendId: string;
  readonly basePolicyId: string;
  readonly basePolicy?: AgentReleasePolicy | undefined;
  readonly recommendationCount: number;
  readonly criticalRecommendations: number;
  readonly recommendedPolicy: AgentReleasePolicy;
  readonly policyPatch: AgentReleaseA2ATrustRepairQualityPolicyPatch;
  readonly recommendations: readonly AgentReleaseA2ATrustRepairQualityPolicyRecommendation[];
  readonly summary: JsonObject;
}

export interface AgentReleaseA2ATrustRepairQualityPolicyPlanOptions {
  readonly generatedAt?: string;
  readonly basePolicy?: AgentReleasePolicy | keyof typeof OMEGA_AGENT_RELEASE_POLICIES;
  readonly minSeverity?: AgentReleaseScorecardHistoryAlertSeverity;
  readonly maxRecommendations?: number;
  readonly minRecoveryMaxAgeMs?: number;
  readonly minRehearsalMaxAgeMs?: number;
}

export type AgentReleaseA2ATrustRepairQualityPolicyApplicationMode = "dry_run" | "apply";
export type AgentReleaseA2ATrustRepairQualityPolicyApplicationStatus =
  | "ready"
  | "dry_run"
  | "pending_approval"
  | "blocked";
export type AgentReleaseA2ATrustRepairQualityPolicyRollbackStatus =
  | "ready"
  | "dry_run"
  | "pending_approval"
  | "blocked";

export interface AgentReleaseA2ATrustRepairQualityPolicyApproval {
  readonly required: boolean;
  readonly approved: boolean;
  readonly approvalId?: string | undefined;
  readonly approvedBy?: string | undefined;
  readonly approvedAt?: string | undefined;
  readonly summary?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRepairQualityPolicyApplication {
  readonly id: string;
  readonly planId: string;
  readonly trendId: string;
  readonly generatedAt: string;
  readonly mode: AgentReleaseA2ATrustRepairQualityPolicyApplicationMode;
  readonly status: AgentReleaseA2ATrustRepairQualityPolicyApplicationStatus;
  readonly approved: boolean;
  readonly passed: boolean;
  readonly fingerprint: string;
  readonly basePolicyId: string;
  readonly previousPolicy: AgentReleasePolicy;
  readonly recommendedPolicy: AgentReleasePolicy;
  readonly appliedPolicy?: AgentReleasePolicy | undefined;
  readonly policyPatch: AgentReleaseA2ATrustRepairQualityPolicyPatch;
  readonly recommendationIds: readonly string[];
  readonly approval: AgentReleaseA2ATrustRepairQualityPolicyApproval;
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRepairQualityPolicyApplicationOptions {
  readonly mode?: AgentReleaseA2ATrustRepairQualityPolicyApplicationMode;
  readonly actor?: string | undefined;
  readonly at?: string | undefined;
  readonly approved?: boolean | undefined;
  readonly approvalId?: string | undefined;
  readonly approvedBy?: string | undefined;
  readonly approvedAt?: string | undefined;
  readonly approvalSummary?: string | undefined;
  readonly approvalMetadata?: JsonObject | undefined;
  readonly requireRecommendations?: boolean | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication {
  readonly id: string;
  readonly policyApplicationId: string;
  readonly planId: string;
  readonly trendId: string;
  readonly generatedAt: string;
  readonly mode: AgentReleaseA2ATrustRepairQualityPolicyApplicationMode;
  readonly status: AgentReleaseA2ATrustRepairQualityPolicyRollbackStatus;
  readonly approved: boolean;
  readonly passed: boolean;
  readonly fingerprint: string;
  readonly restoredPolicy: AgentReleasePolicy;
  readonly rolledBackPolicy?: AgentReleasePolicy | undefined;
  readonly approval: AgentReleaseA2ATrustRepairQualityPolicyApproval;
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRepairQualityPolicyRollbackOptions {
  readonly mode?: AgentReleaseA2ATrustRepairQualityPolicyApplicationMode;
  readonly actor?: string | undefined;
  readonly at?: string | undefined;
  readonly approved?: boolean | undefined;
  readonly approvalId?: string | undefined;
  readonly approvedBy?: string | undefined;
  readonly approvedAt?: string | undefined;
  readonly approvalSummary?: string | undefined;
  readonly approvalMetadata?: JsonObject | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseA2ATrustRepairQualityPolicyApplicationFilter {
  readonly planId?: string | undefined;
  readonly trendId?: string | undefined;
  readonly basePolicyId?: string | undefined;
  readonly mode?: AgentReleaseA2ATrustRepairQualityPolicyApplicationMode | undefined;
  readonly status?: AgentReleaseA2ATrustRepairQualityPolicyApplicationStatus | undefined;
  readonly approved?: boolean | undefined;
  readonly passed?: boolean | undefined;
  readonly appliedPolicyId?: string | undefined;
  readonly recommendedPolicyId?: string | undefined;
  readonly approvalId?: string | undefined;
  readonly approvedBy?: string | undefined;
  readonly limit?: number | undefined;
}

export interface AgentReleaseA2ATrustRepairQualityPolicyRollbackFilter {
  readonly policyApplicationId?: string | undefined;
  readonly planId?: string | undefined;
  readonly trendId?: string | undefined;
  readonly mode?: AgentReleaseA2ATrustRepairQualityPolicyApplicationMode | undefined;
  readonly status?: AgentReleaseA2ATrustRepairQualityPolicyRollbackStatus | undefined;
  readonly approved?: boolean | undefined;
  readonly passed?: boolean | undefined;
  readonly restoredPolicyId?: string | undefined;
  readonly rolledBackPolicyId?: string | undefined;
  readonly approvalId?: string | undefined;
  readonly approvedBy?: string | undefined;
  readonly limit?: number | undefined;
}

export interface AgentReleaseA2ATrustRepairQualityPolicyStore {
  recordApplication(application: AgentReleaseA2ATrustRepairQualityPolicyApplication): Promise<AgentReleaseA2ATrustRepairQualityPolicyApplication>;
  getApplication(id: string): Promise<AgentReleaseA2ATrustRepairQualityPolicyApplication | undefined>;
  listApplications(filter?: AgentReleaseA2ATrustRepairQualityPolicyApplicationFilter): Promise<AgentReleaseA2ATrustRepairQualityPolicyApplication[]>;
  recordRollback(rollback: AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication): Promise<AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication>;
  getRollback(id: string): Promise<AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication | undefined>;
  listRollbacks(filter?: AgentReleaseA2ATrustRepairQualityPolicyRollbackFilter): Promise<AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[]>;
}

interface AgentReleaseA2ATrustRepairQualityPolicyStorePayload {
  readonly version: 1;
  readonly applications: readonly AgentReleaseA2ATrustRepairQualityPolicyApplication[];
  readonly rollbacks: readonly AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[];
}

export class InMemoryAgentReleaseA2ATrustRepairQualityPolicyStore implements AgentReleaseA2ATrustRepairQualityPolicyStore {
  private readonly applications = new Map<string, AgentReleaseA2ATrustRepairQualityPolicyApplication>();
  private readonly rollbacks = new Map<string, AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication>();

  async recordApplication(application: AgentReleaseA2ATrustRepairQualityPolicyApplication): Promise<AgentReleaseA2ATrustRepairQualityPolicyApplication> {
    this.applications.set(application.id, application);
    return application;
  }

  async getApplication(id: string): Promise<AgentReleaseA2ATrustRepairQualityPolicyApplication | undefined> {
    return this.applications.get(id);
  }

  async listApplications(filter: AgentReleaseA2ATrustRepairQualityPolicyApplicationFilter = {}): Promise<AgentReleaseA2ATrustRepairQualityPolicyApplication[]> {
    return filterAgentReleaseA2ATrustRepairQualityPolicyApplications(Array.from(this.applications.values()), filter);
  }

  async recordRollback(rollback: AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication): Promise<AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication> {
    this.rollbacks.set(rollback.id, rollback);
    return rollback;
  }

  async getRollback(id: string): Promise<AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication | undefined> {
    return this.rollbacks.get(id);
  }

  async listRollbacks(filter: AgentReleaseA2ATrustRepairQualityPolicyRollbackFilter = {}): Promise<AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[]> {
    return filterAgentReleaseA2ATrustRepairQualityPolicyRollbacks(Array.from(this.rollbacks.values()), filter);
  }
}

export class FileAgentReleaseA2ATrustRepairQualityPolicyStore implements AgentReleaseA2ATrustRepairQualityPolicyStore {
  private applications = new Map<string, AgentReleaseA2ATrustRepairQualityPolicyApplication>();
  private rollbacks = new Map<string, AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication>();

  constructor(private readonly filePath: string) {}

  async recordApplication(application: AgentReleaseA2ATrustRepairQualityPolicyApplication): Promise<AgentReleaseA2ATrustRepairQualityPolicyApplication> {
    return withFileStoreLock(this.filePath, "release policy store", async () => {
      await this.load();
      this.applications.set(application.id, application);
      await this.flush();
      return application;
    });
  }

  async getApplication(id: string): Promise<AgentReleaseA2ATrustRepairQualityPolicyApplication | undefined> {
    const view = await this.freshView();
    return view.applications.get(id);
  }

  async listApplications(filter: AgentReleaseA2ATrustRepairQualityPolicyApplicationFilter = {}): Promise<AgentReleaseA2ATrustRepairQualityPolicyApplication[]> {
    const view = await this.freshView();
    return filterAgentReleaseA2ATrustRepairQualityPolicyApplications(Array.from(view.applications.values()), filter);
  }

  async recordRollback(rollback: AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication): Promise<AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication> {
    return withFileStoreLock(this.filePath, "release policy store", async () => {
      await this.load();
      this.rollbacks.set(rollback.id, rollback);
      await this.flush();
      return rollback;
    });
  }

  async getRollback(id: string): Promise<AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication | undefined> {
    const view = await this.freshView();
    return view.rollbacks.get(id);
  }

  async listRollbacks(filter: AgentReleaseA2ATrustRepairQualityPolicyRollbackFilter = {}): Promise<AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[]> {
    const view = await this.freshView();
    return filterAgentReleaseA2ATrustRepairQualityPolicyRollbacks(Array.from(view.rollbacks.values()), filter);
  }

  /** A copy of this store that reads the file afresh; a read uses it, so it cannot replace what a save in progress writes. */
  private async freshView(): Promise<this> {
    const view: this = Object.create(this) as this;
    await view.load();
    return view;
  }

  private async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      const applications: unknown[] = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.applications)
          ? raw.applications
          : [];
      const rollbacks: unknown[] = isJsonObject(raw) && Array.isArray(raw.rollbacks) ? raw.rollbacks : [];
      this.applications = new Map(applications.filter(isAgentReleaseA2ATrustRepairQualityPolicyApplication).map((application) => [application.id, application]));
      this.rollbacks = new Map(rollbacks.filter(isAgentReleaseA2ATrustRepairQualityPolicyRollbackApplication).map((rollback) => [rollback.id, rollback]));
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
  }

  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: AgentReleaseA2ATrustRepairQualityPolicyStorePayload = {
      version: 1,
      applications: sortedAgentReleaseA2ATrustRepairQualityPolicyApplications(Array.from(this.applications.values())).map((application) =>
        toJsonValue(application) as unknown as AgentReleaseA2ATrustRepairQualityPolicyApplication
      ),
      rollbacks: sortedAgentReleaseA2ATrustRepairQualityPolicyRollbacks(Array.from(this.rollbacks.values())).map((rollback) =>
        toJsonValue(rollback) as unknown as AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication
      )
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

/** Filter for listing releases. Every field that is set must match. */
export interface AgentReleaseFilter {
  /** Keep releases of this agent. */
  readonly agentId?: string;
  /** Keep releases for this environment. */
  readonly environment?: AgentReleaseEnvironment;
  /** Keep releases with this status. */
  readonly status?: AgentReleaseStatus;
  /** Keep only the last this-many matches, in the order of `sortedAgentReleases`. */
  readonly limit?: number;
}

/**
 * Stores release records. `InMemoryAgentReleaseRegistry` keeps them for the life of the process;
 * `FileAgentReleaseRegistry` keeps them in one JSON file.
 */
export interface AgentReleaseRegistry {
  /**
   * Creates a release record from the input (see `createAgentReleaseRecord`), stores it and returns it.
   */
  createRelease(input: AgentReleaseCreateInput): Promise<AgentReleaseRecord>;
  /**
   * Stores a record, replacing any record with the same id, and returns it. Use it for promoted and
   * rolled-back records.
   */
  saveRelease(record: AgentReleaseRecord): Promise<AgentReleaseRecord>;
  /** Returns a release by id. */
  getRelease(id: string): Promise<AgentReleaseRecord | undefined>;
  /**
   * Returns the newest release of an agent in one environment. Without `environment`, releases are
   * ordered by environment name and then time, so the result is the newest release of the
   * alphabetically last environment, not necessarily the newest overall.
   */
  latestRelease(agentId: string, environment?: AgentReleaseEnvironment): Promise<AgentReleaseRecord | undefined>;
  /** Lists releases that match the filter. */
  listReleases(filter?: AgentReleaseFilter): Promise<AgentReleaseRecord[]>;
}

/** Options for `createAgentReleaseRecord`. */
export interface AgentReleaseCreateOptions {
  /** Creation time. Defaults to now. Freshness checks are measured from it. */
  readonly createdAt?: string;
}

export interface AgentReleaseOnlineEvalAttachmentOptions {
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseWorkflowCommunicationPolicyAttachmentOptions {
  readonly metadata?: JsonObject | undefined;
}

export interface AgentReleaseModelRoutePolicyAttachmentOptions {
  readonly metadata?: JsonObject | undefined;
}

/**
 * The built-in release policies:
 * - `development`: requires only a contract, and allows warnings.
 * - `release`: also requires a contract policy result, pinned prompts, a framework check, a ready
 *   deployment target, passing evals and shared-memory lease safety, and allows no warnings.
 * - `enterprise`: adds workflow evals, simulation, agent and workflow optimization evidence, workflow
 *   communication profile and policy evidence, and a manual approval.
 */
export const OMEGA_AGENT_RELEASE_POLICIES = {
  development: {
    id: "development",
    name: "Development Release Policy",
    description: "Capture a reviewable release record while allowing missing production evidence.",
    requireContract: true,
    requireContractPolicy: false,
    requirePromptVersion: false,
    requireSdkConformance: false,
    requirePortableConformanceEvidence: false,
    requirePortableConformanceReady: false,
    requireFrameworkCheck: false,
    requireDeploymentTarget: false,
    requireDeploymentReady: false,
    requireEvalPass: false,
    requireWorkflowEvalPass: false,
    requireBenchmarkEvidence: false,
    requireBenchmarkGatePass: false,
    requireRealtimeProviderEvidence: false,
    requireRealtimeProviderReady: false,
    requireRoboticsProviderEvidence: false,
    requireRoboticsProviderReady: false,
    requireWorkflowRuntimeProviderEvidence: false,
    requireWorkflowRuntimeProviderReady: false,
    requireAgentOrchestrationReceiptEvidence: false,
    requireAgentOrchestrationReceiptReady: false,
    requireDelegatedWorkEvidence: false,
    requireDelegatedWorkReady: false,
    requireSubagentReplayComparisonEvidence: false,
    requireSubagentReplayComparisonNoRegression: false,
    requireSharedMemoryLeaseLearningEvidence: false,
    requireSharedMemoryLeaseLearningApplied: false,
    requireModelProviderSmokeEvidence: false,
    requireModelProviderSmokeReady: false,
    requireModelProviderSmokeChallenge: false,
    modelProviderSmokeMaxAgeMs: 0,
    requireSimulationPass: false,
    requireOptimizationEvidence: false,
    requireOptimizationAccepted: false,
    requireWorkflowOptimizationEvidence: false,
    requireWorkflowOptimizationAccepted: false,
    requireModelRoutePolicyEvidence: false,
    requireAppProofPromotionDelta: false,
    requireAppProofPromotionNoRegression: false,
    requireWorkflowRoomProofRepairExecutionEvidence: false,
    requireShipCockpitRouteDispatchEvidence: false,
    requireLaunchEvidenceCommandCenterEvidence: false,
    requireLaunchEvidenceCommandCenterReady: false,
    requireWorkflowCommunicationProfileEvidence: false,
    requireWorkflowCommunicationPolicyEvidence: false,
    requireSharedMemoryLeaseEvidence: false,
    requireSharedMemoryLeaseSafety: false,
    requireA2ATrustEvidence: false,
    requireA2ATrustReady: false,
    requireA2ATrustRecoveryClosure: false,
    requireA2ATrustRecoveryRehearsal: false,
    requireA2ATrustRecoveryFreshness: false,
    requireA2ATrustRecoveryNoDrift: false,
    a2aTrustRecoveryMaxAgeMs: 86400000,
    a2aTrustRecoveryRehearsalMaxAgeMs: 21600000,
    requireManualApproval: false,
    allowWarnings: true
  },
  release: {
    id: "release",
    name: "Production Release Policy",
    description: "Require deployable contract posture, pinned prompts, portable framework conformance, ready deployment target, and passing eval evidence.",
    requireContract: true,
    requireContractPolicy: true,
    requirePromptVersion: true,
    requireSdkConformance: false,
    requirePortableConformanceEvidence: false,
    requirePortableConformanceReady: false,
    requireFrameworkCheck: true,
    requireDeploymentTarget: true,
    requireDeploymentReady: true,
    requireEvalPass: true,
    requireWorkflowEvalPass: false,
    requireBenchmarkEvidence: false,
    requireBenchmarkGatePass: false,
    requireRealtimeProviderEvidence: false,
    requireRealtimeProviderReady: false,
    requireRoboticsProviderEvidence: false,
    requireRoboticsProviderReady: false,
    requireWorkflowRuntimeProviderEvidence: false,
    requireWorkflowRuntimeProviderReady: false,
    requireAgentOrchestrationReceiptEvidence: false,
    requireAgentOrchestrationReceiptReady: false,
    requireDelegatedWorkEvidence: false,
    requireDelegatedWorkReady: false,
    requireSubagentReplayComparisonEvidence: false,
    requireSubagentReplayComparisonNoRegression: false,
    requireSharedMemoryLeaseLearningEvidence: false,
    requireSharedMemoryLeaseLearningApplied: false,
    requireModelProviderSmokeEvidence: false,
    requireModelProviderSmokeReady: false,
    requireModelProviderSmokeChallenge: false,
    modelProviderSmokeMaxAgeMs: 0,
    requireSimulationPass: false,
    requireOptimizationEvidence: false,
    requireOptimizationAccepted: false,
    requireWorkflowOptimizationEvidence: false,
    requireWorkflowOptimizationAccepted: false,
    requireModelRoutePolicyEvidence: false,
    requireAppProofPromotionDelta: false,
    requireAppProofPromotionNoRegression: false,
    requireWorkflowRoomProofRepairExecutionEvidence: false,
    requireShipCockpitRouteDispatchEvidence: false,
    requireLaunchEvidenceCommandCenterEvidence: false,
    requireLaunchEvidenceCommandCenterReady: false,
    requireWorkflowCommunicationProfileEvidence: false,
    requireWorkflowCommunicationPolicyEvidence: false,
    requireSharedMemoryLeaseEvidence: false,
    requireSharedMemoryLeaseSafety: true,
    requireA2ATrustEvidence: false,
    requireA2ATrustReady: false,
    requireA2ATrustRecoveryClosure: false,
    requireA2ATrustRecoveryRehearsal: false,
    requireA2ATrustRecoveryFreshness: false,
    requireA2ATrustRecoveryNoDrift: false,
    a2aTrustRecoveryMaxAgeMs: 86400000,
    a2aTrustRecoveryRehearsalMaxAgeMs: 21600000,
    requireManualApproval: false,
    allowWarnings: false
  },
  enterprise: {
    id: "enterprise",
    name: "Enterprise Release Policy",
    description: "Require prompt, contract, portable framework conformance, ready deployment target, eval, simulation, optimization, team communication evidence, and human approval.",
    requireContract: true,
    requireContractPolicy: true,
    requirePromptVersion: true,
    requireSdkConformance: false,
    requirePortableConformanceEvidence: false,
    requirePortableConformanceReady: false,
    requireFrameworkCheck: true,
    requireDeploymentTarget: true,
    requireDeploymentReady: true,
    requireEvalPass: true,
    requireWorkflowEvalPass: true,
    requireBenchmarkEvidence: false,
    requireBenchmarkGatePass: false,
    requireRealtimeProviderEvidence: false,
    requireRealtimeProviderReady: false,
    requireRoboticsProviderEvidence: false,
    requireRoboticsProviderReady: false,
    requireWorkflowRuntimeProviderEvidence: false,
    requireWorkflowRuntimeProviderReady: false,
    requireAgentOrchestrationReceiptEvidence: false,
    requireAgentOrchestrationReceiptReady: false,
    requireDelegatedWorkEvidence: false,
    requireDelegatedWorkReady: false,
    requireSubagentReplayComparisonEvidence: false,
    requireSubagentReplayComparisonNoRegression: false,
    requireSharedMemoryLeaseLearningEvidence: false,
    requireSharedMemoryLeaseLearningApplied: false,
    requireModelProviderSmokeEvidence: false,
    requireModelProviderSmokeReady: false,
    requireModelProviderSmokeChallenge: false,
    modelProviderSmokeMaxAgeMs: 0,
    requireSimulationPass: true,
    requireOptimizationEvidence: true,
    requireOptimizationAccepted: false,
    requireWorkflowOptimizationEvidence: true,
    requireWorkflowOptimizationAccepted: false,
    requireModelRoutePolicyEvidence: false,
    requireAppProofPromotionDelta: false,
    requireAppProofPromotionNoRegression: false,
    requireWorkflowRoomProofRepairExecutionEvidence: false,
    requireShipCockpitRouteDispatchEvidence: false,
    requireLaunchEvidenceCommandCenterEvidence: false,
    requireLaunchEvidenceCommandCenterReady: false,
    requireWorkflowCommunicationProfileEvidence: true,
    requireWorkflowCommunicationPolicyEvidence: true,
    requireSharedMemoryLeaseEvidence: false,
    requireSharedMemoryLeaseSafety: true,
    requireA2ATrustEvidence: false,
    requireA2ATrustReady: false,
    requireA2ATrustRecoveryClosure: false,
    requireA2ATrustRecoveryRehearsal: false,
    requireA2ATrustRecoveryFreshness: false,
    requireA2ATrustRecoveryNoDrift: false,
    a2aTrustRecoveryMaxAgeMs: 86400000,
    a2aTrustRecoveryRehearsalMaxAgeMs: 21600000,
    requireManualApproval: true,
    allowWarnings: false
  }
} as const satisfies Record<string, Required<AgentReleasePolicy>>;

/** A release registry kept in memory for the life of the process. */
export class InMemoryAgentReleaseRegistry implements AgentReleaseRegistry {
  private readonly releases = new Map<string, AgentReleaseRecord>();

  async createRelease(input: AgentReleaseCreateInput): Promise<AgentReleaseRecord> {
    const record = createAgentReleaseRecord(input);
    this.releases.set(record.id, record);
    return record;
  }

  async saveRelease(record: AgentReleaseRecord): Promise<AgentReleaseRecord> {
    this.releases.set(record.id, record);
    return record;
  }

  async getRelease(id: string): Promise<AgentReleaseRecord | undefined> {
    return this.releases.get(id);
  }

  async latestRelease(agentId: string, environment?: AgentReleaseEnvironment): Promise<AgentReleaseRecord | undefined> {
    return sortedAgentReleases(Array.from(this.releases.values()).filter((release) => {
      return release.agentId === agentId && (environment === undefined || release.environment === environment);
    })).at(-1);
  }

  async listReleases(filter: AgentReleaseFilter = {}): Promise<AgentReleaseRecord[]> {
    return filterAgentReleases(Array.from(this.releases.values()), filter);
  }
}

/**
 * A release registry stored in one JSON file, which `omega release` uses (`--store`, default
 * `.omega/releases.json`). The file is read on every call, so several registries (or processes) on one
 * file see each other's saves; entries that are not valid records are skipped. Each save takes the
 * store lock, reads the file again, and rewrites it through a unique temporary file and a rename, so
 * concurrent saves all land. A file that is not valid JSON makes every call throw and is left as it is.
 */
export class FileAgentReleaseRegistry implements AgentReleaseRegistry {
  private releases = new Map<string, AgentReleaseRecord>();

  /**
   * @param filePath - The JSON file. It and its parent directories are created on the first save.
   */
  constructor(private readonly filePath: string) {}

  async createRelease(input: AgentReleaseCreateInput): Promise<AgentReleaseRecord> {
    const record = createAgentReleaseRecord(input);
    return this.saveRelease(record);
  }

  async saveRelease(record: AgentReleaseRecord): Promise<AgentReleaseRecord> {
    // Read the file again inside the lock, so a release another registry (or process) saved since our last
    // read is kept, and concurrent saves queue instead of fighting over one temporary file.
    return withFileStoreLock(this.filePath, "release registry", async () => {
      await this.load();
      this.releases.set(record.id, record);
      await this.flush();
      return record;
    });
  }

  async getRelease(id: string): Promise<AgentReleaseRecord | undefined> {
    const view = await this.freshView();
    return view.releases.get(id);
  }

  async latestRelease(agentId: string, environment?: AgentReleaseEnvironment): Promise<AgentReleaseRecord | undefined> {
    const view = await this.freshView();
    return sortedAgentReleases(Array.from(view.releases.values()).filter((release) => {
      return release.agentId === agentId && (environment === undefined || release.environment === environment);
    })).at(-1);
  }

  async listReleases(filter: AgentReleaseFilter = {}): Promise<AgentReleaseRecord[]> {
    const view = await this.freshView();
    return filterAgentReleases(Array.from(view.releases.values()), filter);
  }

  /** A copy of this store that reads the file afresh; a read uses it, so it cannot replace what a save in progress writes. */
  private async freshView(): Promise<this> {
    const view: this = Object.create(this) as this;
    await view.load();
    return view;
  }

  private async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      const releases = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.releases)
          ? raw.releases
          : [];
      this.releases = new Map(releases.filter(isAgentReleaseRecord).map((release) => [release.id, release]));
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
  }

  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload = {
      version: 1,
      releases: sortedAgentReleases(Array.from(this.releases.values())).map(agentReleaseRecordToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

/**
 * Builds a release record: resolves the policy, normalizes the evidence, evaluates every gate, and
 * derives the status and fingerprint. It stores nothing.
 *
 * @param input - The agent, policy and evidence.
 * @param options - The creation time.
 * @returns The record. Check `status`: `ready` means every required gate passed.
 * @throws Error - When `policy` names an unknown built-in policy.
 *
 * @example
 * ```ts
 * import { createAgentReleaseRecord } from "@omega/core";
 *
 * const release = createAgentReleaseRecord({ agent, contract, evalResults: [evalResult], policy: "development" });
 * if (release.status !== "ready") console.log(release.gates.filter((gate) => gate.required && gate.status !== "passed"));
 * ```
 */
export function createAgentReleaseRecord(input: AgentReleaseCreateInput, options: AgentReleaseCreateOptions = {}): AgentReleaseRecord {
  const createdAt = options.createdAt ?? nowIso();
  const policy = resolveAgentReleasePolicy(input.policy ?? defaultReleasePolicyName(input.environment));
  const promptVersions = [...(input.promptVersions ?? [])];
  const contractVersion = input.contractVersion ?? (input.contract !== undefined ? contractToVersion(input.contract, createdAt, input.label) : undefined);
  const approvals = [...(input.approvals ?? [])].map((approval) => normalizeApproval(approval, createdAt));
  const artifacts = [...(input.artifacts ?? [])];
  const evidence = releaseEvidenceFromInput(input, contractVersion, approvals, artifacts);
  const gates = evaluateAgentReleaseGates(input, policy, contractVersion, promptVersions, approvals, evidence, createdAt);
  const status = agentReleaseStatus(gates, policy);
  const fingerprint = agentReleaseFingerprint({
    agent: toJsonValue(input.agent),
    environment: input.environment ?? "development",
    policy: toJsonValue(policy),
    promptVersions: toJsonValue(promptVersions),
    contractVersion: contractVersion !== undefined ? toJsonValue(contractVersion) : null,
    gates: toJsonValue(gates),
    evidence: toJsonValue(evidence),
    approvals: toJsonValue(approvals),
    artifacts: toJsonValue(artifacts),
    rollbackOf: input.rollbackOf ?? null,
    metadata: input.metadata ?? null
  });

  return cleanObject({
    id: `rel_${stableFingerprint(cleanObject({
      agentId: input.agent.id,
      environment: input.environment ?? "development",
      fingerprint,
      label: input.label ?? null
    })).slice(0, 16)}`,
    agentId: input.agent.id,
    agentName: input.agent.name,
    environment: input.environment ?? "development",
    status,
    fingerprint,
    createdAt,
    label: input.label,
    createdBy: input.createdBy,
    policy: toJsonValue(policy),
    agent: toJsonValue(input.agent),
    promptVersions: toJsonValue(promptVersions),
    contractVersion: contractVersion !== undefined ? toJsonValue(contractVersion) : undefined,
    gates: gates.map(agentReleaseGateToJson),
    evidence: evidence.map(agentReleaseEvidenceToJson),
    approvals: approvals.map(agentReleaseApprovalToJson),
    artifacts: artifacts.map(agentReleaseArtifactToJson),
    rollbackOf: input.rollbackOf,
    metadata: input.metadata
  }) as unknown as AgentReleaseRecord;
}

export function createAgentReleaseAppProofPromotionDelta(
  input: AgentReleaseAppProofPromotionDeltaCreateInput
): AgentReleaseAppProofPromotionDelta {
  const generatedAt = input.generatedAt ?? nowIso();
  const status = input.status ??
    (input.candidateBundle === undefined
      ? "missing_candidate"
      : input.baselineBundle === undefined
        ? "missing_baseline"
        : "compared");
  const summary = input.summary ?? defaultAppProofPromotionDeltaSummary(input, status);
  const fingerprint = stableFingerprint(cleanObject({
    targetEnvironment: input.targetEnvironment,
    status,
    candidateReleaseId: input.candidateReleaseId,
    candidateSourceReleaseId: input.candidateSourceReleaseId,
    candidateReleaseFingerprint: input.candidateReleaseFingerprint,
    candidateRecordId: input.candidateBundle?.id,
    candidateBundleId: input.candidateBundle?.bundleId,
    candidateVersion: input.candidateBundle?.version,
    baselineReleaseId: input.baselineReleaseId,
    baselineSourceReleaseId: input.baselineSourceReleaseId,
    baselineReleaseFingerprint: input.baselineReleaseFingerprint,
    baselineRecordId: input.baselineBundle?.id,
    baselineBundleId: input.baselineBundle?.bundleId,
    baselineVersion: input.baselineBundle?.version,
    comparisonFingerprint: input.comparison?.fingerprint,
    generatedAt,
    summary,
    metadata: input.metadata
  }));

  return cleanObject({
    id: `app_proof_promotion_delta_${fingerprint.slice(0, 16)}`,
    targetEnvironment: input.targetEnvironment,
    status,
    candidateReleaseId: input.candidateReleaseId,
    candidateSourceReleaseId: input.candidateSourceReleaseId,
    candidateReleaseFingerprint: input.candidateReleaseFingerprint,
    candidateRecordId: input.candidateBundle?.id,
    candidateBundleId: input.candidateBundle?.bundleId,
    candidateVersion: input.candidateBundle?.version,
    baselineReleaseId: input.baselineReleaseId,
    baselineSourceReleaseId: input.baselineSourceReleaseId,
    baselineReleaseFingerprint: input.baselineReleaseFingerprint,
    baselineRecordId: input.baselineBundle?.id,
    baselineBundleId: input.baselineBundle?.bundleId,
    baselineVersion: input.baselineBundle?.version,
    comparison: input.comparison !== undefined ? toJsonValue(input.comparison) : undefined,
    generatedAt,
    fingerprint,
    summary,
    metadata: input.metadata
  }) as unknown as AgentReleaseAppProofPromotionDelta;
}

export function summarizeAgentReleaseAppProofPromotionDelta(delta: AgentReleaseAppProofPromotionDelta): JsonObject {
  return cleanObject({
    id: delta.id,
    targetEnvironment: delta.targetEnvironment,
    status: delta.status,
    candidateReleaseId: delta.candidateReleaseId,
    candidateSourceReleaseId: delta.candidateSourceReleaseId,
    candidateRecordId: delta.candidateRecordId,
    candidateBundleId: delta.candidateBundleId,
    candidateVersion: delta.candidateVersion,
    baselineReleaseId: delta.baselineReleaseId,
    baselineSourceReleaseId: delta.baselineSourceReleaseId,
    baselineRecordId: delta.baselineRecordId,
    baselineBundleId: delta.baselineBundleId,
    baselineVersion: delta.baselineVersion,
    comparisonId: delta.comparison?.id,
    comparisonStatus: delta.comparison?.status,
    improvements: delta.comparison?.improvements,
    regressions: delta.comparison?.regressions,
    criticalRegressions: delta.comparison?.criticalRegressions,
    generatedAt: delta.generatedAt,
    fingerprint: delta.fingerprint,
    summary: delta.summary
  });
}

/**
 * Context handed to a promotion gate: the release under promotion plus the
 * resolved promotion parameters. A gate must fail closed - return a non-`promote`
 * decision unless a receipt-backed promote is genuinely warranted.
 */
export interface AgentReleasePromotionGateContext {
  readonly release: AgentReleaseRecord;
  readonly environment: AgentReleaseEnvironment;
  readonly promotedBy?: string;
  readonly promotedAt: string;
  readonly reason?: string;
}

/**
 * A promotion gate. When passed to {@link createPromotedAgentReleaseRecord}, the
 * release cannot be promoted unless `decide` returns a `PromotionDecision` whose
 * decision is `promote` and which is backed by a passing/warning ground-truth
 * receipt (checked with `promotionDecisionAllowsPromotion`). The gate is
 * synchronous by contract so the promotion path stays synchronous. The gate
 * itself (evidence -> honest-tier receipts -> `decidePromotion`) lives in the
 * harness-os runtime; this is only the enforcement seam.
 */
export interface AgentReleasePromotionGate {
  decide(context: AgentReleasePromotionGateContext): PromotionDecision;
}

/** Thrown when a promotion gate refuses to promote a release. `code` is stable. */
export class AgentReleasePromotionRefusedError extends Error {
  /** Always `release_promotion_refused`. */
  readonly code = "release_promotion_refused" as const;
  /** The release that was refused. */
  readonly releaseId: string;
  /** The gate's decision. */
  readonly decision: PromotionDecision;
  /**
   * @param releaseId - The refused release.
   * @param decision - The promotion gate's decision.
   */
  constructor(releaseId: string, decision: PromotionDecision) {
    super(`Agent release '${releaseId}' was refused promotion by the gate (decision: ${decision.decision}). ${decision.reason}`);
    this.name = "AgentReleasePromotionRefusedError";
    this.releaseId = releaseId;
    this.decision = decision;
  }
}

/**
 * Creates the promoted copy of a release. The time-sensitive gates (model provider smoke and A2A trust
 * recovery) are evaluated again first, and the release must still be ready. The new record has its own
 * id, status `promoted`, and metadata naming the source release, who promoted it and why.
 *
 * @param release - A `ready` or `promoted` release.
 * @param input - Target environment (default: the release's own), who and why, and an optional
 * promotion gate.
 * @returns The promoted record. Save it with `AgentReleaseRegistry.saveRelease`.
 * @throws Error - When the release is not ready, or its status is `rolled_back` or `archived`.
 * @throws AgentReleasePromotionRefusedError - When a promotion gate refuses.
 */
export function createPromotedAgentReleaseRecord(
  release: AgentReleaseRecord,
  input: {
    readonly environment?: AgentReleaseEnvironment;
    readonly promotedBy?: string;
    readonly promotedAt?: string;
    readonly reason?: string;
    readonly metadata?: JsonObject;
    /**
     * Optional promotion gate. When present, the release is refused
     * (`AgentReleasePromotionRefusedError`) unless the gate returns a
     * receipt-backed `promote`. Absent = legacy behavior, unchanged.
     */
    readonly promotionGate?: AgentReleasePromotionGate;
  } = {}
): AgentReleaseRecord {
  const promotedAt = input.promotedAt ?? nowIso();
  const currentGates = agentReleaseCurrentGates(release, promotedAt);
  assertAgentReleaseReady(release, { evaluatedAt: promotedAt, gates: currentGates });
  const environment = input.environment ?? release.environment;
  // Promotion gate (Phase 1E/2D): when provided, the release cannot promote
  // unless the gate returns a receipt-backed `promote`. Everything gate-related -
  // the call, the refusal throw, and the lineage metadata - lives inside this
  // branch, so a legacy call (no gate) produces a byte-identical record.
  let promotionGateLineage: JsonObject = {};
  if (input.promotionGate) {
    const decision = input.promotionGate.decide({
      release,
      environment,
      promotedAt,
      ...(input.promotedBy !== undefined ? { promotedBy: input.promotedBy } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {})
    });
    if (!promotionDecisionAllowsPromotion(decision)) {
      throw new AgentReleasePromotionRefusedError(release.id, decision);
    }
    promotionGateLineage = cleanObject({
      promotionDecisionId: decision.id,
      promotionDecision: decision.decision,
      promotionReceiptCount: decision.groundTruthReceipts.length,
      promotionDecidedBy: decision.decidedBy
    });
  }
  const metadata = cleanObject({
    ...(release.metadata ?? {}),
    promotedFromReleaseId: release.id,
    promotedBy: input.promotedBy,
    promotionReadinessEvaluatedAt: promotedAt,
    reason: input.reason,
    ...promotionGateLineage,
    ...(input.metadata ?? {})
  });
  const fingerprint = agentReleaseFingerprint({
    sourceFingerprint: release.fingerprint,
    sourceReleaseId: release.id,
    environment,
    status: "promoted",
    promotedBy: input.promotedBy ?? null,
    reason: input.reason ?? null,
    promotedAt,
    gates: toJsonValue(currentGates),
    metadata
  });
  return {
    ...release,
    id: `rel_${stableFingerprint(cleanObject({
      source: release.id,
      environment,
      status: "promoted",
      promotedBy: input.promotedBy ?? null,
      reason: input.reason ?? null
    })).slice(0, 16)}`,
    environment,
    status: "promoted",
    fingerprint,
    createdAt: promotedAt,
    gates: currentGates.map(agentReleaseGateToJson) as unknown as readonly AgentReleaseGate[],
    metadata
  };
}

/**
 * Creates a record that marks a release as rolled back. It does not check gates.
 *
 * @param release - The release being rolled back.
 * @param input - Who rolled it back and why.
 * @returns A new record with status `rolled_back` and `rollbackOf` set to the source release.
 */
export function createRolledBackAgentReleaseRecord(
  release: AgentReleaseRecord,
  input: {
    readonly rolledBackBy?: string;
    readonly reason?: string;
    readonly metadata?: JsonObject;
  } = {}
): AgentReleaseRecord {
  const metadata = cleanObject({
    ...(release.metadata ?? {}),
    rolledBackFromReleaseId: release.id,
    rolledBackBy: input.rolledBackBy,
    reason: input.reason,
    ...(input.metadata ?? {})
  });
  return {
    ...release,
    id: `rel_${stableFingerprint(cleanObject({
      source: release.id,
      status: "rolled_back",
      rolledBackBy: input.rolledBackBy ?? null,
      reason: input.reason ?? null
    })).slice(0, 16)}`,
    status: "rolled_back",
    createdAt: nowIso(),
    rollbackOf: release.id,
    metadata
  };
}

export function createAgentReleaseRecordWithOnlineEvalWindow(
  release: AgentReleaseRecord,
  window: AgentReleaseOnlineEvalWindow,
  options: AgentReleaseOnlineEvalAttachmentOptions = {}
): AgentReleaseRecord {
  if (window.releaseId !== release.id) {
    throw new Error(`Online eval window ${window.id} belongs to release ${window.releaseId}, not ${release.id}.`);
  }
  if (window.releaseFingerprint !== release.fingerprint) {
    throw new Error(`Online eval window ${window.id} was scored against a different release fingerprint.`);
  }
  const onlineEvidence = onlineEvalWindowEvidence(window);
  const evidence = [
    ...release.evidence.filter((item) => item.id !== onlineEvidence.id),
    onlineEvidence
  ];
  const gates = release.gates.map((gateItem) => gateItem.kind === "eval"
    ? evalGateFromEvidence(release.policy, evidence)
    : gateItem.kind === "benchmark"
      ? benchmarkGateFromEvidence(release.policy, evidence)
    : gateItem);
  const status = agentReleaseStatus(gates, release.policy);
  const metadata = cleanObject({
    ...(release.metadata ?? {}),
    latestOnlineEvalWindowId: window.id,
    latestOnlineEvalPolicyId: window.policyId,
    latestOnlineEvalStatus: window.status,
    latestOnlineEvalEvaluatedAt: window.evaluatedAt,
    ...(options.metadata ?? {})
  });
  const fingerprint = agentReleaseFingerprint({
    sourceFingerprint: release.fingerprint,
    onlineEvalWindow: toJsonValue(window),
    gates: toJsonValue(gates),
    evidence: toJsonValue(evidence),
    metadata
  });
  return {
    ...release,
    status,
    fingerprint,
    gates: gates.map(agentReleaseGateToJson) as unknown as readonly AgentReleaseGate[],
    evidence: evidence.map(agentReleaseEvidenceToJson) as unknown as readonly AgentReleaseEvidence[],
    metadata
  };
}

export function createAgentReleaseRecordWithAppProofPromotionDelta(
  release: AgentReleaseRecord,
  delta: AgentReleaseAppProofPromotionDelta
): AgentReleaseRecord {
  if (delta.candidateReleaseId !== release.id) {
    throw new Error(`App proof promotion delta ${delta.id} belongs to release ${delta.candidateReleaseId}, not ${release.id}.`);
  }
  const deltaEvidence = appProofPromotionDeltaEvidence(delta);
  const evidence = [
    ...release.evidence.filter((item) => item.id !== deltaEvidence.id),
    deltaEvidence
  ];
  const proofPromotionGate = appProofPromotionDeltaGateFromEvidence(release.policy, evidence);
  const gates = release.gates.some((gateItem) => gateItem.kind === "app_proof_promotion_delta")
    ? release.gates.map((gateItem) => gateItem.kind === "app_proof_promotion_delta" ? proofPromotionGate : gateItem)
    : [...release.gates, proofPromotionGate];
  const status = agentReleaseStatus(gates, release.policy);
  const metadata = cleanObject({
    ...(release.metadata ?? {}),
    latestAppProofPromotionDeltaId: delta.id,
    latestAppProofPromotionDeltaStatus: delta.status,
    latestAppProofPromotionDeltaTargetEnvironment: delta.targetEnvironment,
    latestAppProofPromotionDeltaGeneratedAt: delta.generatedAt
  });
  const fingerprint = agentReleaseFingerprint({
    sourceFingerprint: release.fingerprint,
    appProofPromotionDelta: toJsonValue(delta),
    gates: toJsonValue(gates),
    evidence: toJsonValue(evidence),
    metadata
  });
  return {
    ...release,
    status,
    fingerprint,
    gates: gates.map(agentReleaseGateToJson) as unknown as readonly AgentReleaseGate[],
    evidence: evidence.map(agentReleaseEvidenceToJson) as unknown as readonly AgentReleaseEvidence[],
    metadata
  };
}

export function createAgentReleaseRecordWithWorkflowCommunicationPolicies(
  release: AgentReleaseRecord,
  policies: readonly WorkflowCommunicationPolicyRecord[],
  options: AgentReleaseWorkflowCommunicationPolicyAttachmentOptions = {}
): AgentReleaseRecord {
  if (policies.length === 0) {
    return release;
  }
  const policyEvidence = uniqueAgentReleaseEvidence(policies.map(workflowCommunicationPolicyEvidence));
  const policyProfileEvidence = uniqueAgentReleaseEvidence(policies.map((policy) =>
    workflowCommunicationProfileEvidence(policy.profile, `policy_${policy.policyId}_v${policy.version}`)
  ));
  const policyEvidenceIds = new Set(policyEvidence.map((item) => item.id));
  const evidence = uniqueAgentReleaseEvidence([
    ...release.evidence.filter((item) => !policyEvidenceIds.has(item.id)),
    ...policyProfileEvidence,
    ...policyEvidence
  ]);
  const gates = release.gates.map((gateItem) => {
    if (gateItem.kind === "communication_profile") {
      return communicationProfileGateFromEvidence(release.policy, evidence);
    }
    if (gateItem.kind === "communication_policy") {
      return communicationPolicyGateFromEvidence(release.policy, evidence);
    }
    return gateItem;
  });
  const status = agentReleaseStatus(gates, release.policy);
  const metadata = cleanObject({
    ...(release.metadata ?? {}),
    latestWorkflowCommunicationPolicyRecordIds: policies.map((policy) => policy.id),
    latestWorkflowCommunicationPolicyReleaseIds: uniqueDefinedStrings(policies.map((policy) => policy.releaseId)),
    ...(options.metadata ?? {})
  });
  const fingerprint = agentReleaseFingerprint({
    sourceFingerprint: release.fingerprint,
    workflowCommunicationPolicies: toJsonValue(policies),
    gates: toJsonValue(gates),
    evidence: toJsonValue(evidence),
    metadata
  });
  return {
    ...release,
    status,
    fingerprint,
    gates: gates.map(agentReleaseGateToJson) as unknown as readonly AgentReleaseGate[],
    evidence: evidence.map(agentReleaseEvidenceToJson) as unknown as readonly AgentReleaseEvidence[],
    metadata
  };
}

export function createAgentReleaseRecordWithModelRoutePolicies(
  release: AgentReleaseRecord,
  policies: readonly ModelRoutePolicyRecord[],
  options: AgentReleaseModelRoutePolicyAttachmentOptions = {}
): AgentReleaseRecord {
  if (policies.length === 0) {
    return release;
  }
  const policyEvidence = uniqueAgentReleaseEvidence(policies.map(modelRoutePolicyEvidence));
  const policyEvidenceIds = new Set(policyEvidence.map((item) => item.id));
  const evidence = uniqueAgentReleaseEvidence([
    ...release.evidence.filter((item) => !policyEvidenceIds.has(item.id)),
    ...policyEvidence
  ]);
  const gates = release.gates.map((gateItem) => {
    if (gateItem.kind === "model_route_policy") {
      return modelRoutePolicyGateFromEvidence(release.policy, evidence);
    }
    return gateItem;
  });
  const status = agentReleaseStatus(gates, release.policy);
  const metadata = cleanObject({
    ...(release.metadata ?? {}),
    latestModelRoutePolicyRecordIds: policies.map((policy) => policy.id),
    latestModelRoutePolicyReleaseIds: uniqueDefinedStrings(policies.map((policy) => policy.releaseId)),
    ...(options.metadata ?? {})
  });
  const fingerprint = agentReleaseFingerprint({
    sourceFingerprint: release.fingerprint,
    modelRoutePolicies: toJsonValue(policies),
    gates: toJsonValue(gates),
    evidence: toJsonValue(evidence),
    metadata
  });
  return {
    ...release,
    status,
    fingerprint,
    gates: gates.map(agentReleaseGateToJson) as unknown as readonly AgentReleaseGate[],
    evidence: evidence.map(agentReleaseEvidenceToJson) as unknown as readonly AgentReleaseEvidence[],
    metadata
  };
}

/**
 * Throw unless `release` may be promoted: its record status is `ready` or `promoted` AND its gates,
 * recomputed at `evaluatedAt`, still read `ready`. A record whose own status refuses promotion
 * throws "Agent release '<id>' is <status> and cannot be promoted." (plus any blocking gates);
 * otherwise it throws "Agent release '<id>' is not ready (<gate status>)." followed by one line
 * per required gate that is failed or pending.
 */
export function assertAgentReleaseReady(
  release: AgentReleaseRecord,
  options: {
    readonly evaluatedAt?: string;
    readonly gates?: readonly AgentReleaseGate[];
  } = {}
): void {
  const gates = options.gates ?? agentReleaseCurrentGates(release, options.evaluatedAt ?? nowIso());
  const currentStatus = agentReleaseStatus(gates, release.policy);
  const recordPromotable = release.status === "ready" || release.status === "promoted";
  if (recordPromotable && currentStatus === "ready") {
    return;
  }
  const blocking = gates
    .filter((gate) => gate.required && (gate.status === "failed" || gate.status === "pending"))
    .map((gate) => `${gate.id}: ${gate.status} - ${gate.summary}`);
  // The record's own status refuses it: a lifecycle status (`rolled_back`, `archived`), or a
  // gate-derived one (`review_required`, `blocked`) whose gates now recompute as ready. Name that
  // status; reporting the recomputed gate status here printed the contradiction "not ready (ready)".
  if (!recordPromotable && (currentStatus === "ready" || release.status === "rolled_back" || release.status === "archived")) {
    throw new Error(
      `Agent release '${release.id}' is ${release.status} and cannot be promoted.${blocking.length > 0 ? `\n${blocking.join("\n")}` : ""}`
    );
  }
  throw new Error(`Agent release '${release.id}' is not ready (${currentStatus}).\n${blocking.join("\n")}`);
}

function agentReleaseCurrentGates(release: AgentReleaseRecord, evaluatedAt: string): AgentReleaseGate[] {
  return release.gates.map((gate) => {
    if (gate.kind === "model_provider") {
      return modelProviderGate(release.policy, release.evidence, evaluatedAt);
    }
    if (gate.kind === "a2a_trust_recovery") {
      return a2aTrustRecoveryGate(release.policy, release.evidence, evaluatedAt);
    }
    return gate;
  });
}

/**
 * Returns a complete policy: a built-in one by name, or yours with every missing flag defaulted.
 *
 * @param policy - A policy, or `development`, `release` or `enterprise`.
 * @returns The resolved policy.
 * @throws Error - For an unknown name, or an invalid `modelProviderSmokeMaxAgeMs`.
 */
export function resolveAgentReleasePolicy(policy: AgentReleasePolicy | keyof typeof OMEGA_AGENT_RELEASE_POLICIES): AgentReleasePolicy {
  if (typeof policy === "string") {
    const known = OMEGA_AGENT_RELEASE_POLICIES[policy];
    if (known === undefined) {
      throw new Error(`Unknown agent release policy '${policy}'. Use development, release, or enterprise.`);
    }
    return known;
  }
  const modelProviderSmokeMaxAgeMs = optionalNonNegativeIntegerPolicyValue(
    (policy as Record<string, unknown>).modelProviderSmokeMaxAgeMs,
    "modelProviderSmokeMaxAgeMs"
  );
  return {
    ...policy,
    id: policy.id ?? "custom",
    requireContract: policy.requireContract ?? true,
    requireContractPolicy: policy.requireContractPolicy ?? false,
    requirePromptVersion: policy.requirePromptVersion ?? false,
    requireSdkConformance: policy.requireSdkConformance ?? false,
    requireFrameworkCheck: policy.requireFrameworkCheck ?? false,
    requireDeploymentTarget: policy.requireDeploymentTarget ?? false,
    requireDeploymentReady: policy.requireDeploymentReady ?? false,
    requireEvalPass: policy.requireEvalPass ?? false,
    requireWorkflowEvalPass: policy.requireWorkflowEvalPass ?? false,
    requireBenchmarkEvidence: policy.requireBenchmarkEvidence ?? false,
    requireBenchmarkGatePass: policy.requireBenchmarkGatePass ?? false,
    requireRealtimeProviderEvidence: policy.requireRealtimeProviderEvidence ?? false,
    requireRealtimeProviderReady: policy.requireRealtimeProviderReady ?? false,
    requireRoboticsProviderEvidence: policy.requireRoboticsProviderEvidence ?? false,
    requireRoboticsProviderReady: policy.requireRoboticsProviderReady ?? false,
    requireWorkflowRuntimeProviderEvidence: policy.requireWorkflowRuntimeProviderEvidence ?? false,
    requireWorkflowRuntimeProviderReady: policy.requireWorkflowRuntimeProviderReady ?? false,
    requireAgentOrchestrationReceiptEvidence: policy.requireAgentOrchestrationReceiptEvidence ?? false,
    requireAgentOrchestrationReceiptReady: policy.requireAgentOrchestrationReceiptReady ?? false,
    requireDelegatedWorkEvidence: policy.requireDelegatedWorkEvidence ?? false,
    requireDelegatedWorkReady: policy.requireDelegatedWorkReady ?? false,
    requireSubagentReplayComparisonEvidence: policy.requireSubagentReplayComparisonEvidence ?? false,
    requireSubagentReplayComparisonNoRegression: policy.requireSubagentReplayComparisonNoRegression ?? false,
    requireSharedMemoryLeaseLearningEvidence: policy.requireSharedMemoryLeaseLearningEvidence ?? false,
    requireSharedMemoryLeaseLearningApplied: policy.requireSharedMemoryLeaseLearningApplied ?? false,
    requireModelProviderSmokeEvidence: policy.requireModelProviderSmokeEvidence ?? false,
    requireModelProviderSmokeReady: policy.requireModelProviderSmokeReady ?? false,
    requireModelProviderSmokeChallenge: policy.requireModelProviderSmokeChallenge ?? false,
    ...(modelProviderSmokeMaxAgeMs !== undefined ? { modelProviderSmokeMaxAgeMs } : {}),
    requireSimulationPass: policy.requireSimulationPass ?? false,
    requireOptimizationEvidence: policy.requireOptimizationEvidence ?? false,
    requireOptimizationAccepted: policy.requireOptimizationAccepted ?? false,
    requireWorkflowOptimizationEvidence: policy.requireWorkflowOptimizationEvidence ?? false,
    requireWorkflowOptimizationAccepted: policy.requireWorkflowOptimizationAccepted ?? false,
    requireAppProofPromotionDelta: policy.requireAppProofPromotionDelta ?? false,
    requireAppProofPromotionNoRegression: policy.requireAppProofPromotionNoRegression ?? false,
    requireWorkflowRoomProofRepairExecutionEvidence: policy.requireWorkflowRoomProofRepairExecutionEvidence ?? false,
    requireShipCockpitRouteDispatchEvidence: policy.requireShipCockpitRouteDispatchEvidence ?? false,
    requireLaunchEvidenceCommandCenterEvidence: policy.requireLaunchEvidenceCommandCenterEvidence ?? false,
    requireLaunchEvidenceCommandCenterReady: policy.requireLaunchEvidenceCommandCenterReady ?? false,
    requireWorkflowCommunicationProfileEvidence: policy.requireWorkflowCommunicationProfileEvidence ?? false,
    requireWorkflowCommunicationPolicyEvidence: policy.requireWorkflowCommunicationPolicyEvidence ?? false,
    requireA2ATrustEvidence: policy.requireA2ATrustEvidence ?? false,
    requireA2ATrustReady: policy.requireA2ATrustReady ?? false,
    requireA2ATrustRecoveryClosure: policy.requireA2ATrustRecoveryClosure ?? false,
    requireA2ATrustRecoveryRehearsal: policy.requireA2ATrustRecoveryRehearsal ?? false,
    requireA2ATrustRecoveryFreshness: policy.requireA2ATrustRecoveryFreshness ?? false,
    requireA2ATrustRecoveryNoDrift: policy.requireA2ATrustRecoveryNoDrift ?? false,
    a2aTrustRecoveryMaxAgeMs: policy.a2aTrustRecoveryMaxAgeMs ?? 86400000,
    a2aTrustRecoveryRehearsalMaxAgeMs: policy.a2aTrustRecoveryRehearsalMaxAgeMs ?? 21600000,
    requireManualApproval: policy.requireManualApproval ?? false,
    allowWarnings: policy.allowWarnings ?? true
  };
}

/**
 * @param record - A release.
 * @returns The record as plain JSON.
 */
export function agentReleaseRecordToJson(record: AgentReleaseRecord): JsonObject {
  return toJsonValue(record) as JsonObject;
}

/**
 * @param record - A release.
 * @returns Its identity, status, policy id, prompts, gates and evidence, as compact JSON.
 */
export function summarizeAgentReleaseRecord(record: AgentReleaseRecord): JsonObject {
  return cleanObject({
    id: record.id,
    agentId: record.agentId,
    agentName: record.agentName,
    environment: record.environment,
    status: record.status,
    fingerprint: record.fingerprint,
    createdAt: record.createdAt,
    label: record.label,
    createdBy: record.createdBy,
    policyId: record.policy.id ?? "custom",
    prompts: record.promptVersions.map((prompt) => cleanObject({
      id: prompt.id,
      promptId: prompt.promptId,
      fingerprint: prompt.fingerprint,
      version: prompt.version
    })),
    gates: record.gates.map((gate) => cleanObject({
      id: gate.id,
      kind: gate.kind,
      status: gate.status,
      required: gate.required,
      summary: gate.summary
    })),
    evidence: record.evidence.map((item) => cleanObject({
      id: item.id,
      kind: item.kind,
      status: item.status,
      passed: item.passed,
      score: item.score,
      fingerprint: item.fingerprint,
      summary: item.summary
    })),
    rollbackOf: record.rollbackOf
  });
}

/**
 * @param record - A release.
 * @returns A few lines of text: the status, identity, policy, prompts, and one line per gate.
 */
export function formatAgentRelease(record: AgentReleaseRecord): string {
  return [
    `Omega release: ${record.status}`,
    `Release: ${record.id}`,
    `Agent: ${record.agentId} (${record.agentName})`,
    `Environment: ${record.environment}`,
    `Fingerprint: ${record.fingerprint}`,
    `Policy: ${record.policy.id ?? "custom"}`,
    `Prompts: ${record.promptVersions.length ? record.promptVersions.map((prompt) => `${prompt.promptId}@${prompt.version}`).join(", ") : "none"}`,
    ...record.gates.map((gate) => `- ${gate.required ? "REQUIRED" : "OPTIONAL"} ${gate.status.toUpperCase()} ${gate.id}: ${gate.summary}`)
  ].join("\n");
}

export function createAgentReleaseScorecard(
  record: AgentReleaseRecord,
  options: AgentReleaseScorecardOptions = {}
): AgentReleaseScorecard {
  const generatedAt = options.generatedAt ?? nowIso();
  const requiredGates = record.gates.filter((gate) => gate.required);
  const optionalGates = record.gates.filter((gate) => !gate.required);
  const blockers = releaseGateBlockers(record);
  const warnings = record.gates.filter((gate) => gate.status === "warning").map(releaseGateFinding);
  const dimensions = releaseScorecardDimensions(record, blockers);
  const rawScore = releaseReadinessScore(requiredGates.length > 0 ? requiredGates : record.gates);
  const evidence = releaseEvidenceSummary(record.evidence);
  const deployment = releaseDeploymentScorecard(record.evidence);
  const evals = releaseEvalScorecard(record.evidence);
  const benchmark = releaseBenchmarkScorecard(record.evidence);
  const portableConformance = releasePortableConformanceScorecard(record.evidence);
  const modelProvider = releaseModelProviderScorecard(record.evidence, {
    generatedAt,
    policy: record.policy
  });
  const realtimeProvider = releaseRealtimeProviderScorecard(record.evidence);
  const roboticsProvider = releaseRoboticsProviderScorecard(record.evidence);
  const workflowRuntimeProvider = releaseWorkflowRuntimeProviderScorecard(record.evidence);
  const delegatedWork = releaseDelegatedWorkScorecard(record.evidence);
  const optimization = applyReleaseRemediationPolicy(releaseOptimizationScorecard(record.evidence), record.policy);
  const multiAgent = applyReleaseRemediationPolicy(releaseMultiAgentScorecard(record.evidence), record.policy);
  const teamProtocol = applyReleaseRemediationPolicy(releaseTeamProtocolScorecard(record.evidence), record.policy);
  const a2aTrust = applyReleaseRemediationPolicy(releaseA2ATrustScorecard(record.evidence, {
    generatedAt,
    policy: record.policy
  }), record.policy);
  // A scorecard cannot report a perfect score or a promotable readiness while
  // it still carries critical remediation items (OMEGA-QA-017).
  const remediation = reconcileReleaseScorecardRemediation({
    score: rawScore,
    readiness: releaseReadiness(record),
    sections: [optimization, multiAgent, teamProtocol, a2aTrust]
  });
  const score = remediation.score;
  const readiness = remediation.readiness as AgentReleaseReadiness;
  const summary = releaseScorecardSummary(record, score, blockers, warnings);
  const fingerprint = stableFingerprint(cleanObject({
    releaseId: record.id,
    releaseFingerprint: record.fingerprint,
    score,
    readiness,
    dimensions: toJsonValue(dimensions),
    evidence,
    deployment,
    evals,
    benchmark,
    portableConformance,
    modelProvider,
    realtimeProvider,
    roboticsProvider,
    workflowRuntimeProvider,
    delegatedWork,
    optimization,
    multiAgent,
    teamProtocol,
    a2aTrust
  }));

  return cleanObject({
    id: `scorecard_${record.id}`,
    releaseId: record.id,
    agentId: record.agentId,
    agentName: record.agentName,
    environment: record.environment,
    releaseStatus: record.status,
    readiness,
    policyId: record.policy.id ?? "custom",
    score,
    criticalRemediationActions: [...remediation.criticalRemediationActions],
    generatedAt,
    fingerprint,
    requiredGates: gateStatusSummary(requiredGates),
    optionalGates: gateStatusSummary(optionalGates),
    dimensions: toJsonValue(dimensions) as JsonValue,
    blockers: toJsonValue(blockers) as JsonValue,
    warnings: toJsonValue(warnings) as JsonValue,
    evidence,
    deployment,
    evals,
    benchmark,
    portableConformance,
    modelProvider,
    realtimeProvider,
    roboticsProvider,
    workflowRuntimeProvider,
    delegatedWork,
    optimization,
    multiAgent,
    teamProtocol,
    a2aTrust,
    summary
  }) as unknown as AgentReleaseScorecard;
}

export function summarizeAgentReleaseScorecard(scorecard: AgentReleaseScorecard): JsonObject {
  return cleanObject({
    id: scorecard.id,
    releaseId: scorecard.releaseId,
    agentId: scorecard.agentId,
    environment: scorecard.environment,
    releaseStatus: scorecard.releaseStatus,
    readiness: scorecard.readiness,
    policyId: scorecard.policyId,
    score: scorecard.score,
    criticalRemediationActions: [...(scorecard.criticalRemediationActions ?? [])],
    generatedAt: scorecard.generatedAt,
    fingerprint: scorecard.fingerprint,
    requiredGates: scorecard.requiredGates,
    blockers: scorecard.blockers.length,
    warnings: scorecard.warnings.length,
    deployment: scorecard.deployment,
    evals: scorecard.evals,
    benchmark: scorecard.benchmark,
    portableConformance: scorecard.portableConformance,
    modelProvider: scorecard.modelProvider,
    realtimeProvider: scorecard.realtimeProvider,
    roboticsProvider: scorecard.roboticsProvider,
    workflowRuntimeProvider: scorecard.workflowRuntimeProvider,
    delegatedWork: scorecard.delegatedWork,
    optimization: scorecard.optimization,
    multiAgent: scorecard.multiAgent,
    teamProtocol: scorecard.teamProtocol,
    a2aTrust: scorecard.a2aTrust,
    summary: scorecard.summary
  });
}

export function formatAgentReleaseScorecard(scorecard: AgentReleaseScorecard): string {
  const modelProviderFreshness = scorecard.modelProvider.freshnessMaxAgeMs !== undefined
    ? `, fresh live ${scorecard.modelProvider.freshLivePassed ?? 0}/${scorecard.modelProvider.fresh ?? 0}, stale ${scorecard.modelProvider.stale ?? 0}`
    : "";
  const modelProviderChallenge = scorecard.modelProvider.challengeBound !== undefined
    ? `, challenge ${scorecard.modelProvider.challengeLivePassed ?? 0}/${scorecard.modelProvider.challengeBound ?? 0}`
    : "";
  return [
    `Omega release scorecard: ${scorecard.score}/100 ${scorecard.readiness}`,
    `Release: ${scorecard.releaseId}`,
    `Agent: ${scorecard.agentId} (${scorecard.agentName})`,
    `Environment: ${scorecard.environment}`,
    `Policy: ${scorecard.policyId}`,
    `Required gates: ${scorecard.requiredGates.passed ?? 0} passed, ${scorecard.requiredGates.pending ?? 0} pending, ${scorecard.requiredGates.failed ?? 0} failed`,
    `Blockers: ${scorecard.blockers.length}`,
    `Warnings: ${scorecard.warnings.length}`,
    `Model routing: ${scorecard.optimization.modelRoutePolicies ?? 0} policies, ${scorecard.optimization.promotedModelRoutePolicies ?? 0} promoted, ${scorecard.optimization.failedModelRoutePolicies ?? 0} failed`,
    `Model providers: ${scorecard.modelProvider.providers ?? 0} provider${scorecard.modelProvider.providers === 1 ? "" : "s"}, ${scorecard.modelProvider.passed ?? 0} smoke passed, ${scorecard.modelProvider.failed ?? 0} failed, live ${scorecard.modelProvider.livePassed ?? 0}/${scorecard.modelProvider.live ?? 0}${modelProviderFreshness}${modelProviderChallenge}`,
    `Benchmark: ${scorecard.benchmark.gates ?? 0} ${jsonString(scorecard.benchmark, "primaryLabel") ?? "benchmark"} gate${scorecard.benchmark.gates === 1 ? "" : "s"}, ${scorecard.benchmark.failed ?? 0} failed, best ${jsonString(scorecard.benchmark, "primaryLabel") === "Terminal-Bench" ? "accuracy" : "score"} ${scorecardValueLabel(scorecard.benchmark.bestScore ?? scorecard.benchmark.bestAccuracy)}, trials ${scorecard.benchmark.resolvedTrials ?? 0}/${scorecard.benchmark.totalTrials ?? 0}`,
    `Portable conformance: ${scorecard.portableConformance.receipts ?? 0} receipt${scorecard.portableConformance.receipts === 1 ? "" : "s"}, ${scorecard.portableConformance.passedCells ?? 0}/${scorecard.portableConformance.requiredCells ?? 0} cells passed, trace equality ${scorecard.portableConformance.semanticTraceEqual ?? 0}/${scorecard.portableConformance.traceEqualityReceipts ?? 0}, families ${jsonStringArray(scorecard.portableConformance, "families").join(", ") || "none"}`,
    `Realtime providers: ${scorecard.realtimeProvider.providers ?? 0} provider${scorecard.realtimeProvider.providers === 1 ? "" : "s"}, ${scorecard.realtimeProvider.passed ?? 0} passed, ${scorecard.realtimeProvider.failed ?? 0} failed, stats samples ${scorecard.realtimeProvider.statsSamples ?? 0}`,
    `Robotics providers: ${scorecard.roboticsProvider.providers ?? 0} provider${scorecard.roboticsProvider.providers === 1 ? "" : "s"}, ${scorecard.roboticsProvider.passed ?? 0} passed, ${scorecard.roboticsProvider.failed ?? 0} failed, smoke probes ${scorecard.roboticsProvider.smokeResults ?? 0}`,
    `Workflow runtime providers: ${scorecard.workflowRuntimeProvider.providers ?? 0} provider${scorecard.workflowRuntimeProvider.providers === 1 ? "" : "s"}, ${scorecard.workflowRuntimeProvider.passed ?? 0} passed, ${scorecard.workflowRuntimeProvider.failed ?? 0} failed, invocations ${scorecard.workflowRuntimeProvider.invocationRecords ?? 0}`,
    `Delegated work: ${scorecard.delegatedWork.comparisons ?? 0} replay comparison${scorecard.delegatedWork.comparisons === 1 ? "" : "s"}, ${scorecard.delegatedWork.passed ?? 0} passed, ${scorecard.delegatedWork.regressed ?? 0} regressed, critical changes ${scorecard.delegatedWork.criticalChanges ?? 0}`,
    `Multi-agent: ${scorecard.multiAgent.workflowEvalSuites ?? 0} workflow eval suites, ${scorecard.multiAgent.workflowOptimizationRuns ?? 0} workflow optimization runs, ${scorecard.multiAgent.communicationProfiles ?? 0} communication profiles, ${scorecard.multiAgent.communicationPolicies ?? 0} communication policies`,
    `Runtime-session communication: ${scorecard.multiAgent.runtimeSessionCommunicationEvals ?? 0} evals, ${scorecard.multiAgent.passedRuntimeSessionCommunicationEvals ?? 0} passed, ${scorecard.multiAgent.failedRuntimeSessionCommunicationEvals ?? 0} failed`,
    `Workflow room proof links: ${scorecard.multiAgent.workflowRoomProofLinks ?? 0} links, ${scorecard.multiAgent.releaseReadyWorkflowRoomProofLinks ?? 0} release ready, ${scorecard.multiAgent.blockedWorkflowRoomProofLinks ?? 0} blocked`,
    `Ship cockpit dispatch: ${scorecard.multiAgent.shipCockpitRouteDispatches ?? 0} receipts, ${scorecard.multiAgent.closedShipCockpitRouteDispatches ?? 0} closed, ${scorecard.multiAgent.escalatedShipCockpitRouteDispatches ?? 0} escalated, blockers ${scorecard.multiAgent.shipCockpitRouteDispatchBlockers ?? 0}`,
    `Launch evidence command: ${scorecard.multiAgent.launchEvidenceCommandCenters ?? 0} receipts, ${scorecard.multiAgent.readyLaunchEvidenceCommandCenters ?? 0} ready, ${scorecard.multiAgent.blockedLaunchEvidenceCommandCenters ?? 0} blocked, readiness ${scorecardValueLabel(scorecard.multiAgent.launchEvidenceCommandCenterReadiness)}`,
    `Communication efficiency: ${scorecard.multiAgent.communicationEfficiencyJudges ?? 0} judge${scorecard.multiAgent.communicationEfficiencyJudges === 1 ? "" : "s"}, ${scorecard.multiAgent.failedCommunicationEfficiencyJudges ?? 0} failed, avg ${scorecardValueLabel(scorecard.multiAgent.averageCommunicationEfficiencyScore)}, useful ${scorecardValueLabel(scorecard.multiAgent.averageUsefulInteractionRatio)}`,
    `Communication topology: ${scorecard.multiAgent.communicationTopologyJudges ?? 0} judge${scorecard.multiAgent.communicationTopologyJudges === 1 ? "" : "s"}, ${scorecard.multiAgent.failedCommunicationTopologyJudges ?? 0} failed, density ${scorecardValueLabel(scorecard.multiAgent.maximumCommunicationTopologyDensity)}, duplicate edges ${scorecard.multiAgent.communicationTopologyDuplicateEdges ?? 0}`,
    `Handoff route policy: ${scorecard.multiAgent.handoffPolicyJudges ?? 0} judge${scorecard.multiAgent.handoffPolicyJudges === 1 ? "" : "s"}, ${scorecard.multiAgent.failedHandoffPolicyJudges ?? 0} failed, observed ${scorecard.multiAgent.handoffPolicyObservedHandoffs ?? 0}, violations ${scorecard.multiAgent.handoffPolicyViolationHandoffs ?? 0}`,
    `Shared memory lease: ${scorecard.multiAgent.sharedMemoryLeaseJudges ?? 0} judge${scorecard.multiAgent.sharedMemoryLeaseJudges === 1 ? "" : "s"}, ${scorecard.multiAgent.failedSharedMemoryLeaseJudges ?? 0} failed, reviews ${scorecard.multiAgent.passedSharedMemoryLeaseReviews ?? 0}/${scorecard.multiAgent.sharedMemoryLeaseReviews ?? 0}, refs ${scorecard.multiAgent.sharedMemoryLeaseRefs ?? 0}`,
    `Shared memory lease learning: ${scorecard.multiAgent.sharedMemoryLeaseLearningProofs ?? 0} proof${scorecard.multiAgent.sharedMemoryLeaseLearningProofs === 1 ? "" : "s"}, ${scorecard.multiAgent.readySharedMemoryLeaseLearningProofs ?? 0} ready, pending ${scorecard.multiAgent.sharedMemoryLeaseLearningPendingReviews ?? 0}, missing actions ${scorecard.multiAgent.sharedMemoryLeaseLearningMissingActions ?? 0}`,
    `Coordination quality: ${scorecard.multiAgent.coordinationQualityJudges ?? 0} judge${scorecard.multiAgent.coordinationQualityJudges === 1 ? "" : "s"}, ${scorecard.multiAgent.failedCoordinationQualityJudges ?? 0} failed, avg ${scorecardValueLabel(scorecard.multiAgent.averageCoordinationQualityScore)}, min ${scorecardValueLabel(scorecard.multiAgent.minimumCoordinationQualityScore)}`,
    `Society governance: ${scorecard.multiAgent.societyGovernanceJudges ?? 0} judge${scorecard.multiAgent.societyGovernanceJudges === 1 ? "" : "s"}, ${scorecard.multiAgent.failedSocietyGovernanceJudges ?? 0} failed, dissent missing ${scorecard.multiAgent.societyMissingDissentItems ?? 0}, quorum violations ${scorecard.multiAgent.societyQuorumViolations ?? 0}, resolution blockers ${scorecard.multiAgent.societyBlockedResolutionReceipts ?? 0}`,
    `Business outcome: ${scorecard.multiAgent.businessOutcomeJudges ?? 0} judge${scorecard.multiAgent.businessOutcomeJudges === 1 ? "" : "s"}, ${scorecard.multiAgent.failedBusinessOutcomeJudges ?? 0} failed, criteria failures ${scorecard.multiAgent.failedBusinessOutcomeCriteria ?? 0}, missing evidence ${scorecard.multiAgent.businessOutcomeMissingEvidenceRefs ?? 0}`,
    `Tradeoff: ${scorecard.multiAgent.tradeoffJudges ?? 0} judge${scorecard.multiAgent.tradeoffJudges === 1 ? "" : "s"}, ${scorecard.multiAgent.failedTradeoffJudges ?? 0} failed, metric failures ${scorecard.multiAgent.failedTradeoffMetrics ?? 0}, missing evidence ${scorecard.multiAgent.tradeoffMissingEvidenceRefs ?? 0}`,
    `Tradeoff next action: ${jsonString(scorecard.multiAgent, "tradeoffNextAction") ?? "none"}`,
    `Context drift: ${scorecard.multiAgent.contextDriftJudges ?? 0} judge${scorecard.multiAgent.contextDriftJudges === 1 ? "" : "s"}, ${scorecard.multiAgent.failedContextDriftJudges ?? 0} failed, stale ${scorecard.multiAgent.contextDriftStaleVersions ?? 0}, violations ${scorecard.multiAgent.contextDriftViolations ?? 0}`,
    `Team protocol: ${scorecard.teamProtocol.communicationProfiles ?? 0} profiles, ${scorecard.teamProtocol.communicationPolicies ?? 0} policies, ${scorecard.teamProtocol.releaseReadyCommunicationPolicies ?? 0} release ready, ${scorecard.teamProtocol.failedCommunicationPolicies ?? 0} failed policies`,
    `Team protocol next action: ${jsonString(scorecard.teamProtocol, "nextAction") ?? "review_team_protocol"}`,
    `Agent-to-agent trust: ${scorecard.a2aTrust.dispatches ?? 0} dispatches, ${scorecard.a2aTrust.attempts ?? 0} attempts, ${scorecard.a2aTrust.criticalRecords ?? 0} critical, ${scorecard.a2aTrust.failedRecords ?? 0} failed`,
    `Agent-to-agent trust recovery: ${scorecard.a2aTrust.readyRecoveries ?? 0} ready, ${scorecard.a2aTrust.restorableRehearsals ?? 0} restorable, ${scorecard.a2aTrust.staleRecoveries ?? 0} stale, ${scorecard.a2aTrust.driftedRecoveries ?? 0} drifted`,
    `Agent-to-agent trust next action: ${jsonString(scorecard.a2aTrust, "nextAction") ?? "review_a2a_trust_dispatch"}`,
    ...scorecard.dimensions.map((dimension) => `- ${dimension.required ? "REQUIRED" : "OPTIONAL"} ${dimension.status.toUpperCase()} ${dimension.id}: ${dimension.summary}`)
  ].join("\n");
}

export function createAgentReleaseTeamProtocolRemediationPlan(
  scorecard: AgentReleaseScorecard,
  options: AgentReleaseTeamProtocolRemediationPlanOptions = {}
): AgentReleaseTeamProtocolRemediationPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const actions = releaseTeamProtocolRemediationActions(scorecard);
  const scorecardReady = jsonBoolean(scorecard.teamProtocol, "ready") === true;
  const ready = scorecardReady && actions.length === 0;
  const nextAction = ready
    ? "ready"
    : actions[0]?.action ?? teamProtocolRemediationActionName(jsonString(scorecard.teamProtocol, "nextAction"));
  const summary = ready
    ? `Team Protocol is release-ready for ${scorecard.releaseId}.`
    : `Team Protocol has ${actions.length} remediation action${actions.length === 1 ? "" : "s"} before release promotion; next action: ${nextAction}.`;
  const fingerprint = stableFingerprint(cleanObject({
    scorecardFingerprint: scorecard.fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions)
  }));
  return cleanObject({
    id: `team_protocol_plan_${slugReleaseId(scorecard.releaseId)}`,
    releaseId: scorecard.releaseId,
    agentId: scorecard.agentId,
    environment: scorecard.environment,
    generatedAt,
    fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions),
    summary
  }) as unknown as AgentReleaseTeamProtocolRemediationPlan;
}

export function summarizeAgentReleaseTeamProtocolRemediationPlan(
  plan: AgentReleaseTeamProtocolRemediationPlan
): JsonObject {
  return cleanObject({
    id: plan.id,
    releaseId: plan.releaseId,
    agentId: plan.agentId,
    environment: plan.environment,
    generatedAt: plan.generatedAt,
    fingerprint: plan.fingerprint,
    ready: plan.ready,
    nextAction: plan.nextAction,
    actions: plan.actions.length,
    blockedActions: plan.actions.filter((action) => action.status === "blocked").length,
    plannedActions: plan.actions.filter((action) => action.status === "planned").length,
    criticalActions: plan.actions.filter((action) => action.priority === "critical").length,
    warningActions: plan.actions.filter((action) => action.priority === "warning").length,
    infoActions: plan.actions.filter((action) => action.priority === "info").length,
    summary: plan.summary
  });
}

export function formatAgentReleaseTeamProtocolRemediationPlan(
  plan: AgentReleaseTeamProtocolRemediationPlan
): string {
  return [
    `Team Protocol remediation plan: ${plan.ready ? "ready" : `${plan.actions.length} action${plan.actions.length === 1 ? "" : "s"}`}`,
    `Release: ${plan.releaseId}`,
    `Next action: ${plan.nextAction}`,
    ...plan.actions.map((action) => `- ${action.priority.toUpperCase()} ${action.action}: ${action.summary}`)
  ].join("\n");
}

export function createAgentReleaseSocietyGovernanceRemediationPlan(
  scorecard: AgentReleaseScorecard,
  options: AgentReleaseSocietyGovernanceRemediationPlanOptions = {}
): AgentReleaseSocietyGovernanceRemediationPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const actions = releaseSocietyGovernanceRemediationActions(scorecard);
  const societyJudges = jsonNumber(scorecard.multiAgent, "societyGovernanceJudges");
  const scorecardReady = societyJudges === undefined || societyJudges === 0 ||
    (jsonNumber(scorecard.multiAgent, "failedSocietyGovernanceJudges") === 0 &&
      jsonNumber(scorecard.multiAgent, "societyMembershipViolations") === 0 &&
      jsonNumber(scorecard.multiAgent, "societyMissingDissentItems") === 0 &&
      jsonNumber(scorecard.multiAgent, "societyQuorumViolations") === 0 &&
      jsonNumber(scorecard.multiAgent, "societyBlockedResolutionReceipts") === 0 &&
      jsonNumber(scorecard.multiAgent, "societyWarningResolutionReceipts") === 0 &&
      jsonNumber(scorecard.multiAgent, "societyResolutionIssueCount") === 0);
  const ready = scorecardReady && actions.length === 0;
  const nextAction = ready
    ? "ready"
    : actions[0]?.action ?? "review_society_governance";
  const summary = ready
    ? societyJudges === undefined || societyJudges === 0
      ? `No society-governance remediation is required for ${scorecard.releaseId}; no society governance judges were present.`
      : `Agent society governance is release-ready for ${scorecard.releaseId}.`
    : `Agent society governance has ${actions.length} remediation action${actions.length === 1 ? "" : "s"} before release promotion; next action: ${nextAction}.`;
  const fingerprint = stableFingerprint(cleanObject({
    scorecardFingerprint: scorecard.fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions)
  }));
  return cleanObject({
    id: `society_governance_plan_${slugReleaseId(scorecard.releaseId)}`,
    releaseId: scorecard.releaseId,
    agentId: scorecard.agentId,
    environment: scorecard.environment,
    generatedAt,
    fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions),
    summary
  }) as unknown as AgentReleaseSocietyGovernanceRemediationPlan;
}

export function summarizeAgentReleaseSocietyGovernanceRemediationPlan(
  plan: AgentReleaseSocietyGovernanceRemediationPlan
): JsonObject {
  return cleanObject({
    id: plan.id,
    releaseId: plan.releaseId,
    agentId: plan.agentId,
    environment: plan.environment,
    generatedAt: plan.generatedAt,
    fingerprint: plan.fingerprint,
    ready: plan.ready,
    nextAction: plan.nextAction,
    actions: plan.actions.length,
    blockedActions: plan.actions.filter((action) => action.status === "blocked").length,
    plannedActions: plan.actions.filter((action) => action.status === "planned").length,
    criticalActions: plan.actions.filter((action) => action.priority === "critical").length,
    warningActions: plan.actions.filter((action) => action.priority === "warning").length,
    infoActions: plan.actions.filter((action) => action.priority === "info").length,
    summary: plan.summary
  });
}

export function formatAgentReleaseSocietyGovernanceRemediationPlan(
  plan: AgentReleaseSocietyGovernanceRemediationPlan
): string {
  return [
    `Society governance remediation plan: ${plan.ready ? "ready" : `${plan.actions.length} action${plan.actions.length === 1 ? "" : "s"}`}`,
    `Release: ${plan.releaseId}`,
    `Next action: ${plan.nextAction}`,
    ...plan.actions.map((action) => `- ${action.priority.toUpperCase()} ${action.action}: ${action.summary}`)
  ].join("\n");
}

export function createAgentReleaseOperationalTradeoffRemediationPlan(
  scorecard: AgentReleaseScorecard,
  options: AgentReleaseOperationalTradeoffRemediationPlanOptions = {}
): AgentReleaseOperationalTradeoffRemediationPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const actions = releaseOperationalTradeoffRemediationActions(scorecard);
  const tradeoffJudges = jsonNumber(scorecard.multiAgent, "tradeoffJudges");
  const scorecardReady = tradeoffJudges === undefined || tradeoffJudges === 0 ||
    ((jsonNumber(scorecard.multiAgent, "failedTradeoffJudges") ?? 0) === 0 &&
      (jsonNumber(scorecard.multiAgent, "failedTradeoffMetrics") ?? 0) === 0 &&
      (jsonNumber(scorecard.multiAgent, "tradeoffMissingEvidenceRefs") ?? 0) === 0);
  const ready = scorecardReady && actions.length === 0;
  const nextAction = ready
    ? "ready"
    : actions[0]?.action ?? operationalTradeoffRemediationActionName(jsonString(scorecard.multiAgent, "tradeoffNextAction"));
  const summary = ready
    ? tradeoffJudges === undefined || tradeoffJudges === 0
      ? `No operational-tradeoff remediation is required for ${scorecard.releaseId}; no tradeoff judges were present.`
      : `Operational tradeoff is release-ready for ${scorecard.releaseId}.`
    : `Operational tradeoff has ${actions.length} remediation action${actions.length === 1 ? "" : "s"} before release promotion; next action: ${nextAction}.`;
  const fingerprint = stableFingerprint(cleanObject({
    scorecardFingerprint: scorecard.fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions)
  }));
  return cleanObject({
    id: `operational_tradeoff_plan_${slugReleaseId(scorecard.releaseId)}`,
    releaseId: scorecard.releaseId,
    agentId: scorecard.agentId,
    environment: scorecard.environment,
    generatedAt,
    fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions),
    summary
  }) as unknown as AgentReleaseOperationalTradeoffRemediationPlan;
}

export function summarizeAgentReleaseOperationalTradeoffRemediationPlan(
  plan: AgentReleaseOperationalTradeoffRemediationPlan
): JsonObject {
  return cleanObject({
    id: plan.id,
    releaseId: plan.releaseId,
    agentId: plan.agentId,
    environment: plan.environment,
    generatedAt: plan.generatedAt,
    fingerprint: plan.fingerprint,
    ready: plan.ready,
    nextAction: plan.nextAction,
    actions: plan.actions.length,
    blockedActions: plan.actions.filter((action) => action.status === "blocked").length,
    plannedActions: plan.actions.filter((action) => action.status === "planned").length,
    criticalActions: plan.actions.filter((action) => action.priority === "critical").length,
    warningActions: plan.actions.filter((action) => action.priority === "warning").length,
    infoActions: plan.actions.filter((action) => action.priority === "info").length,
    summary: plan.summary
  });
}

export function formatAgentReleaseOperationalTradeoffRemediationPlan(
  plan: AgentReleaseOperationalTradeoffRemediationPlan
): string {
  return [
    `Operational tradeoff remediation plan: ${plan.ready ? "ready" : `${plan.actions.length} action${plan.actions.length === 1 ? "" : "s"}`}`,
    `Release: ${plan.releaseId}`,
    `Next action: ${plan.nextAction}`,
    ...plan.actions.map((action) => `- ${action.priority.toUpperCase()} ${action.action}: ${action.summary}`)
  ].join("\n");
}

export function createAgentReleaseContextDriftRemediationPlan(
  scorecard: AgentReleaseScorecard,
  options: AgentReleaseContextDriftRemediationPlanOptions = {}
): AgentReleaseContextDriftRemediationPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const actions = releaseContextDriftRemediationActions(scorecard, options);
  const contextDriftJudges = jsonNumber(scorecard.multiAgent, "contextDriftJudges");
  const scorecardReady = contextDriftJudges === undefined || contextDriftJudges === 0 ||
    ((jsonNumber(scorecard.multiAgent, "failedContextDriftJudges") ?? 0) === 0 &&
      (jsonNumber(scorecard.multiAgent, "contextDriftViolations") ?? 0) === 0 &&
      (jsonNumber(scorecard.multiAgent, "contextDriftStaleVersions") ?? 0) === 0);
  const ready = scorecardReady && actions.length === 0;
  const nextAction = ready
    ? "ready"
    : actions[0]?.action ?? "review_context_drift";
  const summary = ready
    ? contextDriftJudges === undefined || contextDriftJudges === 0
      ? `No context-drift remediation is required for ${scorecard.releaseId}; no context drift judges were present.`
      : `Context drift controls are release-ready for ${scorecard.releaseId}.`
    : `Context drift has ${actions.length} remediation action${actions.length === 1 ? "" : "s"} before release promotion; next action: ${nextAction}.`;
  const fingerprint = stableFingerprint(cleanObject({
    scorecardFingerprint: scorecard.fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions)
  }));
  return cleanObject({
    id: `context_drift_plan_${slugReleaseId(scorecard.releaseId)}`,
    releaseId: scorecard.releaseId,
    agentId: scorecard.agentId,
    environment: scorecard.environment,
    generatedAt,
    fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions),
    summary
  }) as unknown as AgentReleaseContextDriftRemediationPlan;
}

export function summarizeAgentReleaseContextDriftRemediationPlan(
  plan: AgentReleaseContextDriftRemediationPlan
): JsonObject {
  return cleanObject({
    id: plan.id,
    releaseId: plan.releaseId,
    agentId: plan.agentId,
    environment: plan.environment,
    generatedAt: plan.generatedAt,
    fingerprint: plan.fingerprint,
    ready: plan.ready,
    nextAction: plan.nextAction,
    actions: plan.actions.length,
    blockedActions: plan.actions.filter((action) => action.status === "blocked").length,
    plannedActions: plan.actions.filter((action) => action.status === "planned").length,
    criticalActions: plan.actions.filter((action) => action.priority === "critical").length,
    warningActions: plan.actions.filter((action) => action.priority === "warning").length,
    infoActions: plan.actions.filter((action) => action.priority === "info").length,
    summary: plan.summary
  });
}

export function formatAgentReleaseContextDriftRemediationPlan(
  plan: AgentReleaseContextDriftRemediationPlan
): string {
  return [
    `Context drift remediation plan: ${plan.ready ? "ready" : `${plan.actions.length} action${plan.actions.length === 1 ? "" : "s"}`}`,
    `Release: ${plan.releaseId}`,
    `Next action: ${plan.nextAction}`,
    ...plan.actions.map((action) => `- ${action.priority.toUpperCase()} ${action.action}: ${action.summary}`)
  ].join("\n");
}

export function createAgentReleaseSharedMemoryLeaseRemediationPlan(
  scorecard: AgentReleaseScorecard,
  options: AgentReleaseSharedMemoryLeaseRemediationPlanOptions = {}
): AgentReleaseSharedMemoryLeaseRemediationPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const actions = releaseSharedMemoryLeaseRemediationActions(scorecard);
  const leaseJudges = jsonNumber(scorecard.multiAgent, "sharedMemoryLeaseJudges") ?? 0;
  const requiredBlocked = releaseSharedMemoryLeaseRequiredBlocked(scorecard);
  const scorecardReady = leaseJudges === 0
    ? !requiredBlocked
    : (jsonNumber(scorecard.multiAgent, "failedSharedMemoryLeaseJudges") ?? 0) === 0 &&
      (jsonNumber(scorecard.multiAgent, "failedSharedMemoryLeaseReviews") ?? 0) === 0 &&
      (jsonNumber(scorecard.multiAgent, "sharedMemoryLeaseFailedRefs") ?? 0) === 0 &&
      (jsonNumber(scorecard.multiAgent, "sharedMemoryLeaseFailedChecks") ?? 0) === 0 &&
      (jsonNumber(scorecard.multiAgent, "warningSharedMemoryLeaseReviews") ?? 0) === 0 &&
      (jsonNumber(scorecard.multiAgent, "sharedMemoryLeaseIssueCount") ?? 0) === 0;
  const ready = scorecardReady && actions.length === 0;
  const nextAction = ready
    ? "ready"
    : actions[0]?.action ?? "review_shared_memory_lease";
  const summary = ready
    ? leaseJudges === 0
      ? `No shared-memory lease remediation is required for ${scorecard.releaseId}; no required lease gate was present.`
      : `Shared-memory lease evidence is release-ready for ${scorecard.releaseId}.`
    : `Shared-memory lease safety has ${actions.length} remediation action${actions.length === 1 ? "" : "s"} before release promotion; next action: ${nextAction}.`;
  const fingerprint = stableFingerprint(cleanObject({
    scorecardFingerprint: scorecard.fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions)
  }));
  return cleanObject({
    id: `shared_memory_lease_plan_${slugReleaseId(scorecard.releaseId)}`,
    releaseId: scorecard.releaseId,
    agentId: scorecard.agentId,
    environment: scorecard.environment,
    generatedAt,
    fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions),
    summary
  }) as unknown as AgentReleaseSharedMemoryLeaseRemediationPlan;
}

export function summarizeAgentReleaseSharedMemoryLeaseRemediationPlan(
  plan: AgentReleaseSharedMemoryLeaseRemediationPlan
): JsonObject {
  return cleanObject({
    id: plan.id,
    releaseId: plan.releaseId,
    agentId: plan.agentId,
    environment: plan.environment,
    generatedAt: plan.generatedAt,
    fingerprint: plan.fingerprint,
    ready: plan.ready,
    nextAction: plan.nextAction,
    actions: plan.actions.length,
    blockedActions: plan.actions.filter((action) => action.status === "blocked").length,
    plannedActions: plan.actions.filter((action) => action.status === "planned").length,
    criticalActions: plan.actions.filter((action) => action.priority === "critical").length,
    warningActions: plan.actions.filter((action) => action.priority === "warning").length,
    infoActions: plan.actions.filter((action) => action.priority === "info").length,
    summary: plan.summary
  });
}

export function formatAgentReleaseSharedMemoryLeaseRemediationPlan(
  plan: AgentReleaseSharedMemoryLeaseRemediationPlan
): string {
  return [
    `Shared-memory lease remediation plan: ${plan.ready ? "ready" : `${plan.actions.length} action${plan.actions.length === 1 ? "" : "s"}`}`,
    `Release: ${plan.releaseId}`,
    `Next action: ${plan.nextAction}`,
    ...plan.actions.map((action) => `- ${action.priority.toUpperCase()} ${action.action}: ${action.summary}`)
  ].join("\n");
}

export function createAgentReleaseShipCockpitRouteDispatchRemediationPlan(
  scorecard: AgentReleaseScorecard,
  options: AgentReleaseShipCockpitRouteDispatchRemediationPlanOptions = {}
): AgentReleaseShipCockpitRouteDispatchRemediationPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const actions = releaseShipCockpitRouteDispatchRemediationActions(scorecard, options);
  const dispatches = jsonNumber(scorecard.multiAgent, "shipCockpitRouteDispatches") ?? 0;
  const closed = jsonNumber(scorecard.multiAgent, "closedShipCockpitRouteDispatches") ?? 0;
  const escalated = jsonNumber(scorecard.multiAgent, "escalatedShipCockpitRouteDispatches") ?? 0;
  const blockers = jsonNumber(scorecard.multiAgent, "shipCockpitRouteDispatchBlockers") ?? 0;
  const averageClosureLatencyMs = jsonNumber(scorecard.multiAgent, "averageShipCockpitClosureLatencyMs");
  const targetClosureLatencyMs = options.targetClosureLatencyMs;
  const requiredBlocked = scorecard.blockers.some((blocker) => blocker.kind === "ship_cockpit_route_dispatch");
  const latencyReady = targetClosureLatencyMs === undefined ||
    averageClosureLatencyMs === undefined ||
    averageClosureLatencyMs <= targetClosureLatencyMs;
  const scorecardReady = (dispatches === 0 && !requiredBlocked) ||
    (dispatches > 0 && closed > 0 && escalated === 0 && blockers === 0 && latencyReady);
  const ready = scorecardReady && actions.length === 0;
  const nextAction = ready
    ? "ready"
    : actions[0]?.action ?? "review_ship_cockpit_route_dispatch";
  const optimizationInput = shipCockpitRouteDispatchOptimizationInput(scorecard, actions, options);
  const summary = ready
    ? dispatches === 0
      ? `No Ship cockpit route-dispatch remediation is required for ${scorecard.releaseId}; no route-dispatch gate was present.`
      : `Ship cockpit route dispatch is release-ready for ${scorecard.releaseId}.`
    : `Ship cockpit route dispatch has ${actions.length} remediation action${actions.length === 1 ? "" : "s"} before release promotion; next action: ${nextAction}.`;
  const fingerprint = stableFingerprint(cleanObject({
    protocol: OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_OPTIMIZATION_PROTOCOL,
    scorecardFingerprint: scorecard.fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions),
    optimizationInput
  }));
  return cleanObject({
    id: `ship_cockpit_route_dispatch_plan_${slugReleaseId(scorecard.releaseId)}`,
    protocol: OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_OPTIMIZATION_PROTOCOL,
    releaseId: scorecard.releaseId,
    agentId: scorecard.agentId,
    environment: scorecard.environment,
    generatedAt,
    fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions),
    optimizationInput,
    summary
  }) as unknown as AgentReleaseShipCockpitRouteDispatchRemediationPlan;
}

export function summarizeAgentReleaseShipCockpitRouteDispatchRemediationPlan(
  plan: AgentReleaseShipCockpitRouteDispatchRemediationPlan
): JsonObject {
  return cleanObject({
    id: plan.id,
    protocol: plan.protocol,
    releaseId: plan.releaseId,
    agentId: plan.agentId,
    environment: plan.environment,
    generatedAt: plan.generatedAt,
    fingerprint: plan.fingerprint,
    ready: plan.ready,
    nextAction: plan.nextAction,
    actions: plan.actions.length,
    blockedActions: plan.actions.filter((action) => action.status === "blocked").length,
    plannedActions: plan.actions.filter((action) => action.status === "planned").length,
    criticalActions: plan.actions.filter((action) => action.priority === "critical").length,
    warningActions: plan.actions.filter((action) => action.priority === "warning").length,
    infoActions: plan.actions.filter((action) => action.priority === "info").length,
    optimizationSignals: jsonNumber(plan.optimizationInput, "signals"),
    summary: plan.summary
  });
}

export function formatAgentReleaseShipCockpitRouteDispatchRemediationPlan(
  plan: AgentReleaseShipCockpitRouteDispatchRemediationPlan
): string {
  return [
    `Ship cockpit route-dispatch remediation plan: ${plan.ready ? "ready" : `${plan.actions.length} action${plan.actions.length === 1 ? "" : "s"}`}`,
    `Release: ${plan.releaseId}`,
    `Next action: ${plan.nextAction}`,
    `Optimization protocol: ${plan.protocol}`,
    ...plan.actions.map((action) => `- ${action.priority.toUpperCase()} ${action.action}: ${action.summary}`)
  ].join("\n");
}

export function createAgentReleaseA2ATrustRemediationPlan(
  scorecard: AgentReleaseScorecard,
  options: AgentReleaseA2ATrustRemediationPlanOptions = {}
): AgentReleaseA2ATrustRemediationPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const actions = releaseA2ATrustRemediationActions(scorecard);
  const scorecardReady = jsonBoolean(scorecard.a2aTrust, "ready") === true;
  const ready = scorecardReady && actions.length === 0;
  const nextAction = ready
    ? "ready"
    : actions[0]?.action ?? a2aTrustRemediationActionName(jsonString(scorecard.a2aTrust, "nextAction"));
  const summary = ready
    ? `Agent-to-agent trust is release-ready for ${scorecard.releaseId}.`
    : `Agent-to-agent trust has ${actions.length} remediation action${actions.length === 1 ? "" : "s"} before release promotion; next action: ${nextAction}.`;
  const fingerprint = stableFingerprint(cleanObject({
    scorecardFingerprint: scorecard.fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions)
  }));
  return cleanObject({
    id: `a2a_trust_plan_${slugReleaseId(scorecard.releaseId)}`,
    releaseId: scorecard.releaseId,
    agentId: scorecard.agentId,
    environment: scorecard.environment,
    generatedAt,
    fingerprint,
    ready,
    nextAction,
    actions: toJsonValue(actions),
    summary
  }) as unknown as AgentReleaseA2ATrustRemediationPlan;
}

export function summarizeAgentReleaseA2ATrustRemediationPlan(
  plan: AgentReleaseA2ATrustRemediationPlan
): JsonObject {
  return cleanObject({
    id: plan.id,
    releaseId: plan.releaseId,
    agentId: plan.agentId,
    environment: plan.environment,
    generatedAt: plan.generatedAt,
    fingerprint: plan.fingerprint,
    ready: plan.ready,
    nextAction: plan.nextAction,
    actions: plan.actions.length,
    blockedActions: plan.actions.filter((action) => action.status === "blocked").length,
    plannedActions: plan.actions.filter((action) => action.status === "planned").length,
    criticalActions: plan.actions.filter((action) => action.priority === "critical").length,
    warningActions: plan.actions.filter((action) => action.priority === "warning").length,
    infoActions: plan.actions.filter((action) => action.priority === "info").length,
    summary: plan.summary
  });
}

export function formatAgentReleaseA2ATrustRemediationPlan(
  plan: AgentReleaseA2ATrustRemediationPlan
): string {
  return [
    `Agent-to-agent trust remediation plan: ${plan.ready ? "ready" : `${plan.actions.length} action${plan.actions.length === 1 ? "" : "s"}`}`,
    `Release: ${plan.releaseId}`,
    `Next action: ${plan.nextAction}`,
    ...plan.actions.map((action) => `- ${action.priority.toUpperCase()} ${action.action}: ${action.summary}`)
  ].join("\n");
}

export function createAgentReleaseA2ATrustRemediationRecovery(
  plan: AgentReleaseA2ATrustRemediationPlan,
  recoveredDispatches: readonly A2AAgentCardTrustProviderRotationAlertDispatchResult[] = [],
  options: AgentReleaseA2ATrustRemediationRecoveryOptions = {}
): AgentReleaseA2ATrustRemediationRecovery {
  const generatedAt = options.generatedAt ?? nowIso();
  const mode = options.mode ?? "dry_run";
  const recoveredEvidence = recoveredDispatches.map(a2aTrustDispatchEvidence);
  const recoveredEvidenceIds = recoveredEvidence.map((evidence) => evidence.id);
  const failedRecoveredEvidenceIds = recoveredEvidence
    .filter((evidence) => evidence.passed === false)
    .map((evidence) => evidence.id);
  const approval = a2aTrustRemediationRecoveryApproval(options, generatedAt);
  const status = a2aTrustRemediationRecoveryStatus(plan, mode, recoveredEvidence, approval);
  const ready = status === "ready";
  const actions = a2aTrustRemediationRecoveryActions(plan, status, recoveredEvidenceIds, failedRecoveredEvidenceIds);
  const summary = a2aTrustRemediationRecoverySummary(plan, status, recoveredEvidenceIds.length, failedRecoveredEvidenceIds.length);
  const fingerprint = stableFingerprint(cleanObject({
    planFingerprint: plan.fingerprint,
    mode,
    status,
    approval: approval !== undefined ? toJsonValue(approval) : undefined,
    route: options.route !== undefined ? toJsonValue(options.route) : undefined,
    recoveredEvidenceIds: [...recoveredEvidenceIds],
    failedRecoveredEvidenceIds: [...failedRecoveredEvidenceIds],
    actions: toJsonValue(actions),
    metadata: options.metadata !== undefined ? toJsonValue(options.metadata) : undefined
  }));
  return cleanObject({
    id: `a2a_trust_recovery_${fingerprint.slice(0, 16)}`,
    planId: plan.id,
    releaseId: plan.releaseId,
    agentId: plan.agentId,
    environment: plan.environment,
    mode,
    status,
    ready,
    generatedAt,
    fingerprint,
    actor: options.actor,
    approval: approval !== undefined ? toJsonValue(approval) : undefined,
    route: options.route !== undefined ? toJsonValue(options.route) : undefined,
    recoveredDispatchIds: recoveredDispatches.map((dispatch) => dispatch.id),
    recoveredEvidenceIds: [...recoveredEvidenceIds],
    failedRecoveredEvidenceIds: [...failedRecoveredEvidenceIds],
    actions: toJsonValue(actions),
    summary,
    metadata: options.metadata !== undefined ? toJsonValue(options.metadata) : undefined
  }) as unknown as AgentReleaseA2ATrustRemediationRecovery;
}

export function summarizeAgentReleaseA2ATrustRemediationRecovery(
  recovery: AgentReleaseA2ATrustRemediationRecovery
): JsonObject {
  return cleanObject({
    id: recovery.id,
    planId: recovery.planId,
    releaseId: recovery.releaseId,
    agentId: recovery.agentId,
    environment: recovery.environment,
    mode: recovery.mode,
    status: recovery.status,
    ready: recovery.ready,
    generatedAt: recovery.generatedAt,
    fingerprint: recovery.fingerprint,
    actor: recovery.actor,
    approved: recovery.approval !== undefined,
    approvalId: recovery.approval?.id,
    ownerId: recovery.route?.ownerId,
    teamId: recovery.route?.teamId,
    queueId: recovery.route?.queueId,
    routePriority: recovery.route?.priority,
    recoveredDispatches: recovery.recoveredDispatchIds.length,
    recoveredEvidence: recovery.recoveredEvidenceIds.length,
    failedRecoveredEvidence: recovery.failedRecoveredEvidenceIds.length,
    actions: recovery.actions.length,
    completedActions: recovery.actions.filter((action) => action.status === "completed").length,
    blockedActions: recovery.actions.filter((action) => action.status === "blocked").length,
    pendingApprovalActions: recovery.actions.filter((action) => action.status === "pending_approval").length,
    pendingEvidenceActions: recovery.actions.filter((action) => action.status === "pending_evidence").length,
    summary: recovery.summary
  });
}

export function formatAgentReleaseA2ATrustRemediationRecovery(
  recovery: AgentReleaseA2ATrustRemediationRecovery
): string {
  return [
    `Agent-to-agent trust remediation recovery: ${recovery.status}`,
    `Release: ${recovery.releaseId}`,
    `Mode: ${recovery.mode}`,
    `Approval: ${recovery.approval?.id ?? "missing"}`,
    `Recovered evidence: ${recovery.recoveredEvidenceIds.length}`,
    ...(recovery.route !== undefined ? [`Route: ${recovery.route.ownerId ?? "unassigned"}${recovery.route.teamId !== undefined ? ` team=${recovery.route.teamId}` : ""}${recovery.route.priority !== undefined ? ` priority=${recovery.route.priority}` : ""}`] : []),
    ...recovery.actions.map((action) => `- ${action.status.toUpperCase()} ${action.action}: ${action.summary}`)
  ].join("\n");
}

export function agentReleaseA2ATrustRemediationRecoveryToEvidence(
  recovery: AgentReleaseA2ATrustRemediationRecovery
): AgentReleaseEvidence {
  return cleanObject({
    id: recovery.id,
    kind: "a2a_trust_remediation_recovery",
    status: recovery.status,
    passed: recovery.ready,
    score: recovery.ready ? 1 : recovery.status === "dry_run" ? 0.25 : 0,
    fingerprint: recovery.fingerprint,
    summary: recovery.summary,
    metadata: cleanObject({
      planId: recovery.planId,
      releaseId: recovery.releaseId,
      agentId: recovery.agentId,
      environment: recovery.environment,
      mode: recovery.mode,
      generatedAt: recovery.generatedAt,
      actor: recovery.actor,
      approvalId: recovery.approval?.id,
      approvedBy: recovery.approval?.approvedBy,
      ownerId: recovery.route?.ownerId,
      teamId: recovery.route?.teamId,
      queueId: recovery.route?.queueId,
      channel: recovery.route?.channel,
      priority: recovery.route?.priority,
      recoveredDispatchIds: [...recovery.recoveredDispatchIds],
      recoveredEvidenceIds: [...recovery.recoveredEvidenceIds],
      failedRecoveredEvidenceIds: [...recovery.failedRecoveredEvidenceIds],
      actions: toJsonValue(recovery.actions),
      ...(recovery.metadata ?? {})
    })
  }) as unknown as AgentReleaseEvidence;
}

export function evaluateAgentReleaseA2ATrustRemediationRecoveryRehearsal(
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  options: AgentReleaseA2ATrustRemediationRecoveryRehearsalOptions = {}
): AgentReleaseA2ATrustRemediationRecoveryRehearsal {
  const generatedAt = options.generatedAt ?? nowIso();
  const checks = a2aTrustRemediationRecoveryRehearsalChecks(recovery, options);
  const status = a2aTrustRemediationRecoveryRehearsalStatus(checks);
  const restorable = status === "restorable";
  const summary = a2aTrustRemediationRecoveryRehearsalSummary(recovery, status, checks);
  const fingerprint = stableFingerprint(cleanObject({
    recoveryFingerprint: recovery.fingerprint,
    generatedAt,
    status,
    checks: toJsonValue(checks)
  }));
  return cleanObject({
    id: `a2a_trust_recovery_rehearsal_${fingerprint.slice(0, 16)}`,
    recoveryId: recovery.id,
    planId: recovery.planId,
    releaseId: recovery.releaseId,
    agentId: recovery.agentId,
    environment: recovery.environment,
    generatedAt,
    fingerprint,
    status,
    restorable,
    checks: toJsonValue(checks),
    summary
  }) as unknown as AgentReleaseA2ATrustRemediationRecoveryRehearsal;
}

export function summarizeAgentReleaseA2ATrustRemediationRecoveryRehearsal(
  rehearsal: AgentReleaseA2ATrustRemediationRecoveryRehearsal
): JsonObject {
  return cleanObject({
    id: rehearsal.id,
    recoveryId: rehearsal.recoveryId,
    planId: rehearsal.planId,
    releaseId: rehearsal.releaseId,
    agentId: rehearsal.agentId,
    environment: rehearsal.environment,
    generatedAt: rehearsal.generatedAt,
    fingerprint: rehearsal.fingerprint,
    status: rehearsal.status,
    restorable: rehearsal.restorable,
    checks: rehearsal.checks.length,
    passedChecks: rehearsal.checks.filter((check) => check.status === "passed").length,
    failedChecks: rehearsal.checks.filter((check) => check.status === "failed").length,
    warningChecks: rehearsal.checks.filter((check) => check.status === "warning").length,
    evidenceIds: uniqueStrings(rehearsal.checks.flatMap((check) => [...(check.evidenceIds ?? [])])),
    summary: rehearsal.summary
  });
}

export function formatAgentReleaseA2ATrustRemediationRecoveryRehearsal(
  rehearsal: AgentReleaseA2ATrustRemediationRecoveryRehearsal
): string {
  return [
    `Agent-to-agent trust recovery rehearsal: ${rehearsal.status}`,
    `Recovery: ${rehearsal.recoveryId}`,
    `Release: ${rehearsal.releaseId}`,
    `Restorable: ${rehearsal.restorable ? "yes" : "no"}`,
    ...rehearsal.checks.map((check) => `- ${check.status.toUpperCase()} ${check.id}: ${check.summary}`)
  ].join("\n");
}

export function agentReleaseA2ATrustRemediationRecoveryRehearsalToEvidence(
  rehearsal: AgentReleaseA2ATrustRemediationRecoveryRehearsal
): AgentReleaseEvidence {
  const failedChecks = rehearsal.checks.filter((check) => check.status === "failed");
  const warningChecks = rehearsal.checks.filter((check) => check.status === "warning");
  const evidenceIds = uniqueStrings(rehearsal.checks.flatMap((check) => [...(check.evidenceIds ?? [])]));
  return cleanObject({
    id: rehearsal.id,
    kind: "a2a_trust_remediation_rehearsal",
    status: rehearsal.status,
    passed: rehearsal.restorable,
    score: rehearsal.restorable ? 1 : failedChecks.length === 0 ? 0.5 : 0,
    fingerprint: rehearsal.fingerprint,
    summary: rehearsal.summary,
    metadata: cleanObject({
      recoveryId: rehearsal.recoveryId,
      planId: rehearsal.planId,
      releaseId: rehearsal.releaseId,
      agentId: rehearsal.agentId,
      environment: rehearsal.environment,
      generatedAt: rehearsal.generatedAt,
      restorable: rehearsal.restorable,
      checks: rehearsal.checks.length,
      passedChecks: rehearsal.checks.filter((check) => check.status === "passed").length,
      failedChecks: failedChecks.length,
      warningChecks: warningChecks.length,
      evidenceIds,
      checkRecords: toJsonValue(rehearsal.checks)
    })
  }) as unknown as AgentReleaseEvidence;
}

export function evaluateAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal(
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  recoveryRehearsal?: AgentReleaseA2ATrustRemediationRecoveryRehearsal,
  options: AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalOptions = {}
): AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal {
  const generatedAt = options.generatedAt ?? nowIso();
  const selectedActions = a2aTrustRecoveryRollbackSelectedActions(recovery, options.actionIds);
  const checks = a2aTrustRecoveryRollbackRehearsalChecks(recovery, recoveryRehearsal, selectedActions, options);
  const status = a2aTrustRecoveryRollbackStatus(checks, "apply", true);
  const restorable = status === "ready";
  const fingerprint = stableFingerprint(cleanObject({
    recoveryFingerprint: recovery.fingerprint,
    recoveryRehearsalFingerprint: recoveryRehearsal?.fingerprint,
    generatedAt,
    actionIds: selectedActions.map((action) => action.id),
    status,
    checks: toJsonValue(checks)
  }));
  return cleanObject({
    id: `a2a_trust_recovery_rollback_rehearsal_${fingerprint.slice(0, 16)}`,
    recoveryId: recovery.id,
    planId: recovery.planId,
    releaseId: recovery.releaseId,
    agentId: recovery.agentId,
    environment: recovery.environment,
    generatedAt,
    fingerprint,
    status,
    restorable,
    actionIds: selectedActions.map((action) => action.id),
    checks: toJsonValue(checks),
    summary: a2aTrustRecoveryRollbackRehearsalSummary(recovery, status, checks)
  }) as unknown as AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal;
}

export function summarizeAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal(
  rehearsal: AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal
): JsonObject {
  return cleanObject({
    id: rehearsal.id,
    recoveryId: rehearsal.recoveryId,
    planId: rehearsal.planId,
    releaseId: rehearsal.releaseId,
    agentId: rehearsal.agentId,
    environment: rehearsal.environment,
    generatedAt: rehearsal.generatedAt,
    fingerprint: rehearsal.fingerprint,
    status: rehearsal.status,
    restorable: rehearsal.restorable,
    actions: rehearsal.actionIds.length,
    checks: rehearsal.checks.length,
    passedChecks: rehearsal.checks.filter((check) => check.status === "passed").length,
    failedChecks: rehearsal.checks.filter((check) => check.status === "failed").length,
    warningChecks: rehearsal.checks.filter((check) => check.status === "warning").length,
    evidenceIds: uniqueStrings(rehearsal.checks.flatMap((check) => [...(check.evidenceIds ?? [])])),
    summary: rehearsal.summary
  });
}

export function formatAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal(
  rehearsal: AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal
): string {
  return [
    `Agent-to-agent trust recovery rollback rehearsal: ${rehearsal.status}`,
    `Recovery: ${rehearsal.recoveryId}`,
    `Release: ${rehearsal.releaseId}`,
    `Restorable: ${rehearsal.restorable ? "yes" : "no"}`,
    ...rehearsal.checks.map((check) => `- ${check.status.toUpperCase()} ${check.id}: ${check.summary}`)
  ].join("\n");
}

export async function applyAgentReleaseA2ATrustRemediationRecoveryRollback(
  store: AgentReleaseA2ATrustRemediationRecoveryStore,
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  recoveryRehearsal?: AgentReleaseA2ATrustRemediationRecoveryRehearsal,
  options: AgentReleaseA2ATrustRemediationRecoveryRollbackApplicationOptions = {}
): Promise<AgentReleaseA2ATrustRemediationRecoveryRollbackApplication> {
  const generatedAt = options.at ?? nowIso();
  const mode = options.mode ?? "dry_run";
  const approved = options.approved === true;
  const selectedActions = a2aTrustRecoveryRollbackSelectedActions(recovery, options.actionIds);
  const rehearsalOptions = cleanObject({
    generatedAt,
    actionIds: options.actionIds !== undefined ? [...options.actionIds] : undefined,
    requireRestorableRecoveryRehearsal: options.requireRestorableRecoveryRehearsal
  }) as unknown as AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalOptions;
  const rehearsal = evaluateAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal(recovery, recoveryRehearsal, rehearsalOptions);
  const applicationId = `a2a_trust_recovery_rollback_${stableFingerprint(cleanObject({
    recoveryId: recovery.id,
    recoveryFingerprint: recovery.fingerprint,
    recoveryRehearsalFingerprint: recoveryRehearsal?.fingerprint,
    generatedAt,
    mode,
    approved,
    approvalId: options.approvalId,
    actionIds: selectedActions.map((action) => action.id).sort()
  })).slice(0, 16)}`;
  const approval = cleanObject({
    required: recovery.status !== "rolled_back",
    approved,
    approvalId: options.approvalId,
    approvedBy: options.approvedBy ?? (approved ? options.actor : undefined),
    approvedAt: options.approvedAt ?? (approved ? generatedAt : undefined),
    summary: options.approvalSummary,
    metadata: options.approvalMetadata
  }) as unknown as AgentReleaseA2ATrustRemediationRecoveryRollbackApproval;
  const entries = a2aTrustRecoveryRollbackEntries(applicationId, recovery, selectedActions, rehearsal, mode, approved);
  const blockedEntries = entries.filter((entry) => entry.status === "blocked");
  const passed = blockedEntries.length === 0;
  const status = a2aTrustRecoveryRollbackStatus(rehearsal.checks, mode, approved, entries);
  const rolledBackRecovery = mode === "apply" && approved && passed && status === "ready"
    ? a2aTrustRecoveryRolledBack(recovery, applicationId, generatedAt, approval, entries)
    : undefined;
  const storedRolledBackRecovery = rolledBackRecovery !== undefined
    ? await store.recordRecovery(rolledBackRecovery)
    : undefined;
  const fingerprint = stableFingerprint(cleanObject({
    recoveryFingerprint: recovery.fingerprint,
    rolledBackRecoveryFingerprint: storedRolledBackRecovery?.fingerprint,
    rehearsalFingerprint: rehearsal.fingerprint,
    generatedAt,
    mode,
    status,
    approved,
    entries: toJsonValue(entries)
  }));
  return cleanObject({
    id: applicationId,
    recoveryId: recovery.id,
    planId: recovery.planId,
    releaseId: recovery.releaseId,
    agentId: recovery.agentId,
    environment: recovery.environment,
    generatedAt,
    mode,
    status,
    approved,
    passed,
    fingerprint,
    approval: toJsonValue(approval),
    rehearsal: toJsonValue(rehearsal),
    entries: toJsonValue(entries),
    rolledBackRecovery: storedRolledBackRecovery !== undefined ? toJsonValue(storedRolledBackRecovery) : undefined,
    summary: a2aTrustRecoveryRollbackApplicationSummary(recovery, status, entries)
  }) as unknown as AgentReleaseA2ATrustRemediationRecoveryRollbackApplication;
}

export function summarizeAgentReleaseA2ATrustRemediationRecoveryRollbackApplication(
  application: AgentReleaseA2ATrustRemediationRecoveryRollbackApplication
): JsonObject {
  return cleanObject({
    id: application.id,
    recoveryId: application.recoveryId,
    planId: application.planId,
    releaseId: application.releaseId,
    agentId: application.agentId,
    environment: application.environment,
    generatedAt: application.generatedAt,
    mode: application.mode,
    status: application.status,
    approved: application.approved,
    passed: application.passed,
    approvalId: application.approval.approvalId,
    approvedBy: application.approval.approvedBy,
    entries: application.entries.length,
    plannedEntries: application.entries.filter((entry) => entry.status === "planned").length,
    appliedEntries: application.entries.filter((entry) => entry.status === "applied").length,
    skippedEntries: application.entries.filter((entry) => entry.status === "skipped").length,
    blockedEntries: application.entries.filter((entry) => entry.status === "blocked").length,
    rolledBackRecoveryId: application.rolledBackRecovery?.id,
    summary: application.summary
  });
}

export function formatAgentReleaseA2ATrustRemediationRecoveryRollbackApplication(
  application: AgentReleaseA2ATrustRemediationRecoveryRollbackApplication
): string {
  return [
    `Agent-to-agent trust recovery rollback: ${application.status}`,
    `Recovery: ${application.recoveryId}`,
    `Release: ${application.releaseId}`,
    `Mode: ${application.mode}`,
    `Approval: ${application.approval.approvalId ?? "missing"}`,
    ...application.entries.map((entry) => `- ${entry.status.toUpperCase()} ${entry.action}: ${entry.summary}`)
  ].join("\n");
}

export class InMemoryAgentReleaseA2ATrustRemediationRecoveryStore implements AgentReleaseA2ATrustRemediationRecoveryStore {
  private readonly recoveries = new Map<string, AgentReleaseA2ATrustRemediationRecovery>();

  async recordRecovery(
    recovery: AgentReleaseA2ATrustRemediationRecovery
  ): Promise<AgentReleaseA2ATrustRemediationRecovery> {
    this.recoveries.set(recovery.id, recovery);
    return recovery;
  }

  async getRecovery(id: string): Promise<AgentReleaseA2ATrustRemediationRecovery | undefined> {
    return this.recoveries.get(id);
  }

  async listRecoveries(
    filter: AgentReleaseA2ATrustRemediationRecoveryFilter = {}
  ): Promise<AgentReleaseA2ATrustRemediationRecovery[]> {
    return filterA2ATrustRemediationRecoveries(Array.from(this.recoveries.values()), filter);
  }
}

export class FileAgentReleaseA2ATrustRemediationRecoveryStore implements AgentReleaseA2ATrustRemediationRecoveryStore {
  private readonly recoveries = new Map<string, AgentReleaseA2ATrustRemediationRecovery>();

  constructor(private readonly filePath: string) {}

  async recordRecovery(
    recovery: AgentReleaseA2ATrustRemediationRecovery
  ): Promise<AgentReleaseA2ATrustRemediationRecovery> {
    return withFileStoreLock(this.filePath, "release recovery store", async () => {
      await this.load();
      this.recoveries.set(recovery.id, recovery);
      await this.save();
      return recovery;
    });
  }

  async getRecovery(id: string): Promise<AgentReleaseA2ATrustRemediationRecovery | undefined> {
    await this.load();
    return this.recoveries.get(id);
  }

  async listRecoveries(
    filter: AgentReleaseA2ATrustRemediationRecoveryFilter = {}
  ): Promise<AgentReleaseA2ATrustRemediationRecovery[]> {
    await this.load();
    return filterA2ATrustRemediationRecoveries(Array.from(this.recoveries.values()), filter);
  }

  private async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      const recoveries = isJsonObject(parsed) && Array.isArray(parsed.recoveries)
        ? parsed.recoveries
        : Array.isArray(parsed) ? parsed : [];
      for (const recovery of recoveries) {
        if (isA2ATrustRemediationRecovery(recovery)) {
          this.recoveries.set(recovery.id, recovery);
        }
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
  }

  private async save(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const recoveries = Array.from(this.recoveries.values()).sort((left, right) => left.generatedAt.localeCompare(right.generatedAt));
    await writeFile(tmpPath, `${JSON.stringify({ version: 1, recoveries }, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export function compareAgentReleaseRecords(
  baseline: AgentReleaseRecord,
  candidate: AgentReleaseRecord,
  options: AgentReleaseScorecardComparisonOptions = {}
): AgentReleaseScorecardComparison {
  const generatedAt = options.generatedAt ?? nowIso();
  return compareAgentReleaseScorecards(
    createAgentReleaseScorecard(baseline, { generatedAt }),
    createAgentReleaseScorecard(candidate, { generatedAt }),
    { generatedAt }
  );
}

export function compareAgentReleaseScorecards(
  baseline: AgentReleaseScorecard,
  candidate: AgentReleaseScorecard,
  options: AgentReleaseScorecardComparisonOptions = {}
): AgentReleaseScorecardComparison {
  const generatedAt = options.generatedAt ?? nowIso();
  const changes: AgentReleaseScorecardComparisonChange[] = [];
  addComparisonChange(changes, scorecardNumericChange({
    category: "score",
    id: "score.total",
    label: "Overall score",
    from: baseline.score,
    to: candidate.score,
    polarity: "higher",
    blocking: true
  }));
  addComparisonChange(changes, scorecardRankChange({
    category: "readiness",
    id: "readiness.state",
    label: "Readiness",
    from: baseline.readiness,
    to: candidate.readiness,
    fromRank: scorecardReadinessRank(baseline.readiness),
    toRank: scorecardReadinessRank(candidate.readiness),
    blocking: true
  }));
  compareScorecardGateSummary(baseline.requiredGates, candidate.requiredGates, changes);
  compareScorecardDimensions(baseline.dimensions, candidate.dimensions, changes);
  compareScorecardSummaryObject("deployment", baseline.deployment, candidate.deployment, changes, [
    { key: "ready", label: "Ready deployment targets", polarity: "higher", blocking: true },
    { key: "failed", label: "Failed deployment targets", polarity: "lower", blocking: true },
    { key: "degraded", label: "Degraded deployment targets", polarity: "lower" },
    { key: "checked", label: "Checked deployment targets", polarity: "higher" },
    { key: "targets", label: "Deployment targets", polarity: "neutral" }
  ]);
  compareScorecardSummaryObject("eval", baseline.evals, candidate.evals, changes, [
    { key: "passed", label: "Passed eval suites", polarity: "higher", blocking: true },
    { key: "failed", label: "Failed eval suites", polarity: "lower", blocking: true },
    { key: "averageScore", label: "Average eval score", polarity: "higher", blocking: true },
    { key: "workflowSuites", label: "Workflow eval suites", polarity: "higher" },
    { key: "teamFailed", label: "Failed team eval suites", polarity: "lower", blocking: true }
  ]);
  compareScorecardSummaryObject("benchmark", baseline.benchmark, candidate.benchmark, changes, [
    { key: "gates", label: "Benchmark gates", polarity: "higher" },
    { key: "passed", label: "Passed benchmark gates", polarity: "higher", blocking: true },
    { key: "failed", label: "Failed benchmark gates", polarity: "lower", blocking: true },
    { key: "bestScore", label: "Best benchmark score", polarity: "higher", blocking: true },
    { key: "averageScore", label: "Average benchmark score", polarity: "higher", blocking: true },
    { key: "bestAccuracy", label: "Best benchmark accuracy", polarity: "higher", blocking: true },
    { key: "averageAccuracy", label: "Average benchmark accuracy", polarity: "higher", blocking: true },
    { key: "resolvedTrials", label: "Resolved benchmark trials", polarity: "higher", blocking: true },
    { key: "unresolvedTrials", label: "Unresolved benchmark trials", polarity: "lower", blocking: true },
    { key: "leaderboardCompatibleRuns", label: "Leaderboard-compatible benchmark runs", polarity: "higher" },
    { key: "releaseRecommendedGates", label: "Release-recommended benchmark gates", polarity: "higher" }
  ]);
  addComparisonChange(changes, scorecardBooleanChange({
    category: "benchmark",
    id: "benchmark.ready",
    label: "Benchmark readiness",
    from: jsonBoolean(baseline.benchmark, "ready"),
    to: jsonBoolean(candidate.benchmark, "ready"),
    polarity: "true",
    blocking: true
  }));
  compareScorecardSummaryObject("model_provider", baseline.modelProvider, candidate.modelProvider, changes, [
    { key: "providers", label: "Model providers", polarity: "higher" },
    { key: "passed", label: "Passed model provider smoke receipts", polarity: "higher", blocking: true },
    { key: "failed", label: "Failed model provider smoke receipts", polarity: "lower", blocking: true },
    { key: "livePassed", label: "Passed live model provider smoke receipts", polarity: "higher", blocking: true },
    { key: "challengeLivePassed", label: "Challenge-bound live model provider smoke receipts", polarity: "higher", blocking: true },
    { key: "averageDurationMs", label: "Average model provider smoke duration", polarity: "lower" },
    { key: "totalResponseContentLength", label: "Model provider smoke response characters", polarity: "higher" }
  ]);
  addComparisonChange(changes, scorecardBooleanChange({
    category: "model_provider",
    id: "model_provider.ready",
    label: "Model provider smoke readiness",
    from: jsonBoolean(baseline.modelProvider, "ready"),
    to: jsonBoolean(candidate.modelProvider, "ready"),
    polarity: "true",
    blocking: true
  }));
  compareScorecardSummaryObject("realtime_provider", baseline.realtimeProvider, candidate.realtimeProvider, changes, [
    { key: "providers", label: "Realtime providers", polarity: "higher" },
    { key: "passed", label: "Passed realtime provider conformance reports", polarity: "higher", blocking: true },
    { key: "failed", label: "Failed realtime provider conformance reports", polarity: "lower", blocking: true },
    { key: "failedGates", label: "Failed realtime provider gates", polarity: "lower", blocking: true },
    { key: "warningGates", label: "Warning realtime provider gates", polarity: "lower" },
    { key: "statsSamples", label: "Realtime provider stats samples", polarity: "higher" },
    { key: "interruptSinks", label: "Realtime provider interrupt sinks", polarity: "higher" }
  ]);
  addComparisonChange(changes, scorecardBooleanChange({
    category: "realtime_provider",
    id: "realtime_provider.ready",
    label: "Realtime provider readiness",
    from: jsonBoolean(baseline.realtimeProvider, "ready"),
    to: jsonBoolean(candidate.realtimeProvider, "ready"),
    polarity: "true",
    blocking: true
  }));
  compareScorecardSummaryObject("robotics_provider", baseline.roboticsProvider, candidate.roboticsProvider, changes, [
    { key: "providers", label: "Robotics providers", polarity: "higher" },
    { key: "passed", label: "Passed robotics provider conformance reports", polarity: "higher", blocking: true },
    { key: "failed", label: "Failed robotics provider conformance reports", polarity: "lower", blocking: true },
    { key: "failedGates", label: "Failed robotics provider gates", polarity: "lower", blocking: true },
    { key: "warningGates", label: "Warning robotics provider gates", polarity: "lower" },
    { key: "smokeResults", label: "Robotics provider smoke probe results", polarity: "higher" },
    { key: "emergencyStopProbes", label: "Robotics emergency-stop probes", polarity: "higher", blocking: true }
  ]);
  addComparisonChange(changes, scorecardBooleanChange({
    category: "robotics_provider",
    id: "robotics_provider.ready",
    label: "Robotics provider readiness",
    from: jsonBoolean(baseline.roboticsProvider, "ready"),
    to: jsonBoolean(candidate.roboticsProvider, "ready"),
    polarity: "true",
    blocking: true
  }));
  compareScorecardSummaryObject("workflow_runtime_provider", baseline.workflowRuntimeProvider, candidate.workflowRuntimeProvider, changes, [
    { key: "providers", label: "Workflow runtime providers", polarity: "higher" },
    { key: "passed", label: "Passed workflow runtime provider conformance reports", polarity: "higher", blocking: true },
    { key: "failed", label: "Failed workflow runtime provider conformance reports", polarity: "lower", blocking: true },
    { key: "failedGates", label: "Failed workflow runtime provider gates", polarity: "lower", blocking: true },
    { key: "warningGates", label: "Warning workflow runtime provider gates", polarity: "lower" },
    { key: "invocationRecords", label: "Workflow runtime invocation records", polarity: "higher" },
    { key: "registryPayloadValidated", label: "Validated workflow runtime registry payloads", polarity: "higher", blocking: true }
  ]);
  addComparisonChange(changes, scorecardBooleanChange({
    category: "workflow_runtime_provider",
    id: "workflow_runtime_provider.ready",
    label: "Workflow runtime provider readiness",
    from: jsonBoolean(baseline.workflowRuntimeProvider, "ready"),
    to: jsonBoolean(candidate.workflowRuntimeProvider, "ready"),
    polarity: "true",
    blocking: true
  }));
  compareScorecardSummaryObject("delegated_work", baseline.delegatedWork, candidate.delegatedWork, changes, [
    { key: "comparisons", label: "Delegated-work replay comparisons", polarity: "higher" },
    { key: "artifacts", label: "Delegated-work artifact receipts", polarity: "higher" },
    { key: "passed", label: "Passed delegated-work replay comparisons", polarity: "higher", blocking: true },
    { key: "passedArtifacts", label: "Ready delegated-work artifact receipts", polarity: "higher", blocking: true },
    { key: "failed", label: "Failed delegated-work replay comparisons", polarity: "lower", blocking: true },
    { key: "blockedArtifacts", label: "Blocked delegated-work artifact receipts", polarity: "lower", blocking: true },
    { key: "reviewArtifacts", label: "Review delegated-work artifact receipts", polarity: "lower" },
    { key: "regressed", label: "Regressed delegated-work replay comparisons", polarity: "lower", blocking: true },
    { key: "criticalChanges", label: "Critical delegated-work replay changes", polarity: "lower", blocking: true },
    { key: "warningChanges", label: "Warning delegated-work replay changes", polarity: "lower" },
    { key: "averageScore", label: "Average delegated-work replay comparison score", polarity: "higher", blocking: true },
    { key: "averageDurationDeltaMs", label: "Average delegated-work duration delta", polarity: "lower" },
    { key: "averageTranscriptByteDelta", label: "Average delegated-work transcript byte delta", polarity: "lower" }
  ]);
  addComparisonChange(changes, scorecardBooleanChange({
    category: "delegated_work",
    id: "delegated_work.ready",
    label: "Delegated-work replay comparison readiness",
    from: jsonBoolean(baseline.delegatedWork, "ready"),
    to: jsonBoolean(candidate.delegatedWork, "ready"),
    polarity: "true",
    blocking: true
  }));
  compareScorecardSummaryObject("optimization", baseline.optimization, candidate.optimization, changes, [
    { key: "passed", label: "Passed optimization runs", polarity: "higher", blocking: true },
    { key: "failed", label: "Failed optimization runs", polarity: "lower", blocking: true },
    { key: "averageScore", label: "Average optimization score", polarity: "higher", blocking: true },
    { key: "workflowRuns", label: "Workflow optimization runs", polarity: "higher" },
    { key: "teamFailed", label: "Failed team optimization runs", polarity: "lower", blocking: true },
    { key: "accepted", label: "Accepted optimization runs", polarity: "higher" }
  ]);
  compareScorecardSummaryObject("multi_agent", baseline.multiAgent, candidate.multiAgent, changes, [
    { key: "workflowEvalSuites", label: "Team eval suites", polarity: "higher", blocking: true },
    { key: "runtimeSessionCommunicationEvals", label: "Runtime-session communication evals", polarity: "higher", blocking: true },
    { key: "passedRuntimeSessionCommunicationEvals", label: "Passed runtime-session communication evals", polarity: "higher", blocking: true },
    { key: "failedRuntimeSessionCommunicationEvals", label: "Failed runtime-session communication evals", polarity: "lower", blocking: true },
    { key: "workflowOptimizationRuns", label: "Team optimization runs", polarity: "higher", blocking: true },
    { key: "workflowRoomProofLinks", label: "Workflow room proof links", polarity: "higher", blocking: true },
    { key: "releaseReadyWorkflowRoomProofLinks", label: "Release-ready workflow room proof links", polarity: "higher", blocking: true },
    { key: "proofReadyWorkflowRoomProofLinks", label: "Proof-ready workflow room proof links", polarity: "neutral" },
    { key: "blockedWorkflowRoomProofLinks", label: "Blocked workflow room proof links", polarity: "lower", blocking: true },
    { key: "workflowRoomProofRepairExecutions", label: "Workflow room proof repair executions", polarity: "higher" },
    { key: "passedWorkflowRoomProofRepairExecutions", label: "Passed workflow room proof repair executions", polarity: "higher", blocking: true },
    { key: "failedWorkflowRoomProofRepairExecutions", label: "Failed workflow room proof repair executions", polarity: "lower", blocking: true },
    { key: "shipCockpitRouteDispatches", label: "Ship cockpit route dispatches", polarity: "higher" },
    { key: "closedShipCockpitRouteDispatches", label: "Closed Ship cockpit route dispatches", polarity: "higher", blocking: true },
    { key: "escalatedShipCockpitRouteDispatches", label: "Escalated Ship cockpit route dispatches", polarity: "lower", blocking: true },
    { key: "shipCockpitRouteDispatchBlockers", label: "Ship cockpit route dispatch blockers", polarity: "lower", blocking: true },
    { key: "averageShipCockpitClosureLatencyMs", label: "Average Ship cockpit closure latency", polarity: "lower" },
    { key: "launchEvidenceCommandCenters", label: "Launch evidence command centers", polarity: "higher" },
    { key: "readyLaunchEvidenceCommandCenters", label: "Ready launch evidence command centers", polarity: "higher", blocking: true },
    { key: "blockedLaunchEvidenceCommandCenters", label: "Blocked launch evidence command centers", polarity: "lower", blocking: true },
    { key: "launchEvidenceCommandCenterReadiness", label: "Launch evidence command readiness", polarity: "higher", blocking: true },
    { key: "launchEvidenceCommandCenterBlockedLanes", label: "Launch evidence command blocked lanes", polarity: "lower", blocking: true },
    { key: "communicationProfiles", label: "Communication profiles", polarity: "higher" },
    { key: "communicationPolicies", label: "Communication policies", polarity: "higher" },
    { key: "a2aTrustDispatches", label: "Agent-to-agent trust dispatches", polarity: "higher" },
    { key: "rolledBackA2ATrustRecoveries", label: "Rolled-back agent-to-agent trust recoveries", polarity: "lower", blocking: true },
    { key: "a2aTrustRepairQualityPolicies", label: "Agent-to-agent repair policy applications", polarity: "higher" },
    { key: "readyA2ATrustRepairQualityPolicies", label: "Ready agent-to-agent repair policy applications", polarity: "higher", blocking: true },
    { key: "a2aTrustRepairQualityPolicyRollbacks", label: "Agent-to-agent repair policy rollbacks", polarity: "neutral" },
    { key: "readyA2ATrustRepairQualityPolicyRollbacks", label: "Ready agent-to-agent repair policy rollbacks", polarity: "higher" },
    { key: "a2aTrustAttempts", label: "Agent-to-agent trust attempts", polarity: "neutral" },
    { key: "releaseReadyCommunicationPolicies", label: "Release-ready communication policies", polarity: "higher", blocking: true },
    { key: "communicationProfileEvidenceItems", label: "Communication profile evidence items", polarity: "higher" },
    { key: "communicationProfileRecommendations", label: "Communication profile recommendations", polarity: "higher" },
    { key: "failedEvalSuites", label: "Failed team eval suites", polarity: "lower", blocking: true },
    { key: "communicationEfficiencyJudges", label: "Communication efficiency judges", polarity: "higher" },
    { key: "passedCommunicationEfficiencyJudges", label: "Passed communication efficiency judges", polarity: "higher", blocking: true },
    { key: "failedCommunicationEfficiencyJudges", label: "Failed communication efficiency judges", polarity: "lower", blocking: true },
    { key: "averageCommunicationEfficiencyScore", label: "Average communication efficiency score", polarity: "higher", blocking: true },
    { key: "minimumCommunicationEfficiencyScore", label: "Minimum communication efficiency score", polarity: "higher", blocking: true },
    { key: "averageUsefulInteractionRatio", label: "Average useful interaction ratio", polarity: "higher", blocking: true },
    { key: "minimumUsefulInteractionRatio", label: "Minimum useful interaction ratio", polarity: "higher", blocking: true },
    { key: "communicationEfficiencyRedundantMessages", label: "Communication efficiency redundant messages", polarity: "lower", blocking: true },
    { key: "communicationEfficiencyDuplicateMessageGroups", label: "Communication efficiency duplicate message groups", polarity: "lower", blocking: true },
    { key: "averageMessagesPerUsefulInteraction", label: "Messages per useful interaction", polarity: "lower" },
    { key: "communicationTopologyJudges", label: "Communication topology judges", polarity: "higher" },
    { key: "passedCommunicationTopologyJudges", label: "Passed communication topology judges", polarity: "higher", blocking: true },
    { key: "failedCommunicationTopologyJudges", label: "Failed communication topology judges", polarity: "lower", blocking: true },
    { key: "averageCommunicationTopologyScore", label: "Average communication topology score", polarity: "higher", blocking: true },
    { key: "minimumCommunicationTopologyScore", label: "Minimum communication topology score", polarity: "higher", blocking: true },
    { key: "maximumCommunicationTopologyDensity", label: "Maximum communication topology density", polarity: "lower" },
    { key: "maximumCommunicationTopologyFanout", label: "Maximum communication topology fanout", polarity: "lower" },
    { key: "maximumCommunicationTopologyDepth", label: "Maximum communication topology depth", polarity: "lower" },
    { key: "communicationTopologyDisconnectedComponents", label: "Communication topology disconnected components", polarity: "lower", blocking: true },
    { key: "communicationTopologyDuplicateEdges", label: "Communication topology duplicate edges", polarity: "lower", blocking: true },
    { key: "communicationTopologyDuplicateEdgeGroups", label: "Communication topology duplicate edge groups", polarity: "lower", blocking: true },
    { key: "maximumCommunicationTopologyEventsPerRoute", label: "Maximum communication topology events per route", polarity: "lower", blocking: true },
    { key: "handoffPolicyJudges", label: "Handoff route policy judges", polarity: "higher" },
    { key: "passedHandoffPolicyJudges", label: "Passed handoff route policy judges", polarity: "higher", blocking: true },
    { key: "failedHandoffPolicyJudges", label: "Failed handoff route policy judges", polarity: "lower", blocking: true },
    { key: "averageHandoffPolicyScore", label: "Average handoff route policy score", polarity: "higher", blocking: true },
    { key: "minimumHandoffPolicyScore", label: "Minimum handoff route policy score", polarity: "higher", blocking: true },
    { key: "handoffPolicyObservedHandoffs", label: "Observed governed handoffs", polarity: "higher" },
    { key: "handoffPolicyPassedHandoffs", label: "Passed governed handoffs", polarity: "higher", blocking: true },
    { key: "handoffPolicyViolationHandoffs", label: "Handoff route policy violations", polarity: "lower", blocking: true },
    { key: "handoffPolicyContextLeases", label: "Handoff route context leases", polarity: "higher" },
    { key: "handoffPolicyExpectedEvidenceRefsCount", label: "Handoff route expected evidence refs", polarity: "higher" },
    { key: "sharedMemoryLeaseJudges", label: "Shared memory lease judges", polarity: "higher" },
    { key: "passedSharedMemoryLeaseJudges", label: "Passed shared memory lease judges", polarity: "higher", blocking: true },
    { key: "failedSharedMemoryLeaseJudges", label: "Failed shared memory lease judges", polarity: "lower", blocking: true },
    { key: "averageSharedMemoryLeaseScore", label: "Average shared memory lease score", polarity: "higher", blocking: true },
    { key: "minimumSharedMemoryLeaseScore", label: "Minimum shared memory lease score", polarity: "higher", blocking: true },
    { key: "sharedMemoryLeaseReviews", label: "Shared memory lease reviews", polarity: "higher" },
    { key: "passedSharedMemoryLeaseReviews", label: "Passed shared memory lease reviews", polarity: "higher", blocking: true },
    { key: "failedSharedMemoryLeaseReviews", label: "Failed shared memory lease reviews", polarity: "lower", blocking: true },
    { key: "sharedMemoryLeaseFailedRefs", label: "Failed shared memory lease refs", polarity: "lower", blocking: true },
    { key: "sharedMemoryLeaseFailedChecks", label: "Failed shared memory lease checks", polarity: "lower", blocking: true },
    { key: "sharedMemoryLeaseIssueCount", label: "Shared memory lease issues", polarity: "lower", blocking: true },
    { key: "coordinationQualityJudges", label: "Coordination quality judges", polarity: "higher" },
    { key: "passedCoordinationQualityJudges", label: "Passed coordination quality judges", polarity: "higher", blocking: true },
    { key: "failedCoordinationQualityJudges", label: "Failed coordination quality judges", polarity: "lower", blocking: true },
    { key: "averageCoordinationQualityScore", label: "Average coordination quality score", polarity: "higher", blocking: true },
    { key: "minimumCoordinationQualityScore", label: "Minimum coordination quality score", polarity: "higher", blocking: true },
    { key: "coordinationQualityFailedComponents", label: "Failed coordination quality components", polarity: "lower", blocking: true },
    { key: "coordinationQualityComponentFailures", label: "Coordination quality component failures", polarity: "lower", blocking: true },
    { key: "societyGovernanceJudges", label: "Society governance judges", polarity: "higher" },
    { key: "passedSocietyGovernanceJudges", label: "Passed society governance judges", polarity: "higher", blocking: true },
    { key: "failedSocietyGovernanceJudges", label: "Failed society governance judges", polarity: "lower", blocking: true },
    { key: "averageSocietyGovernanceScore", label: "Average society governance score", polarity: "higher", blocking: true },
    { key: "minimumSocietyGovernanceScore", label: "Minimum society governance score", polarity: "higher", blocking: true },
    { key: "failedSocietyMembershipJudges", label: "Failed society membership judges", polarity: "lower", blocking: true },
    { key: "failedSocietyDeliberationJudges", label: "Failed society deliberation judges", polarity: "lower", blocking: true },
    { key: "failedSocietyDissentCaptureJudges", label: "Failed dissent capture judges", polarity: "lower", blocking: true },
    { key: "failedSocietyQuorumJudges", label: "Failed society quorum judges", polarity: "lower", blocking: true },
    { key: "failedSocietyResolutionJudges", label: "Failed society resolution judges", polarity: "lower", blocking: true },
    { key: "societyMembershipViolations", label: "Society membership violations", polarity: "lower", blocking: true },
    { key: "societyMissingDissentItems", label: "Missing dissent capture items", polarity: "lower", blocking: true },
    { key: "societyQuorumViolations", label: "Society quorum violations", polarity: "lower", blocking: true },
    { key: "societyMinimumObservedQuorumPercent", label: "Minimum observed society quorum percent", polarity: "higher", blocking: true },
    { key: "societyResolutionReceipts", label: "Society resolution receipts", polarity: "higher" },
    { key: "societyReadyResolutionReceipts", label: "Ready society resolution receipts", polarity: "higher", blocking: true },
    { key: "societyBlockedResolutionReceipts", label: "Blocked society resolution receipts", polarity: "lower", blocking: true },
    { key: "societyWarningResolutionReceipts", label: "Warning society resolution receipts", polarity: "lower", blocking: true },
    { key: "societyResolutionIssueCount", label: "Society resolution issues", polarity: "lower", blocking: true },
    { key: "businessOutcomeJudges", label: "Business outcome judges", polarity: "higher" },
    { key: "passedBusinessOutcomeJudges", label: "Passed business outcome judges", polarity: "higher", blocking: true },
    { key: "failedBusinessOutcomeJudges", label: "Failed business outcome judges", polarity: "lower", blocking: true },
    { key: "averageBusinessOutcomeScore", label: "Average business outcome score", polarity: "higher", blocking: true },
    { key: "minimumBusinessOutcomeScore", label: "Minimum business outcome score", polarity: "higher", blocking: true },
    { key: "failedBusinessOutcomeCriteria", label: "Failed business outcome criteria", polarity: "lower", blocking: true },
    { key: "minimumBusinessOutcomeCriterionScore", label: "Minimum business outcome criterion score", polarity: "higher", blocking: true },
    { key: "businessOutcomeMissingEvidenceRefs", label: "Missing business outcome evidence refs", polarity: "lower", blocking: true },
    { key: "businessOutcomeMissingStakeholders", label: "Missing business outcome stakeholders", polarity: "lower", blocking: true },
    { key: "businessOutcomeNegativeOutcomes", label: "Business outcome negative outcomes", polarity: "lower", blocking: true },
    { key: "tradeoffJudges", label: "Tradeoff judges", polarity: "higher" },
    { key: "passedTradeoffJudges", label: "Passed tradeoff judges", polarity: "higher", blocking: true },
    { key: "failedTradeoffJudges", label: "Failed tradeoff judges", polarity: "lower", blocking: true },
    { key: "averageTradeoffScore", label: "Average tradeoff score", polarity: "higher", blocking: true },
    { key: "minimumTradeoffScore", label: "Minimum tradeoff score", polarity: "higher", blocking: true },
    { key: "failedTradeoffMetrics", label: "Failed tradeoff metrics", polarity: "lower", blocking: true },
    { key: "minimumTradeoffMetricScore", label: "Minimum tradeoff metric score", polarity: "higher", blocking: true },
    { key: "tradeoffMissingEvidenceRefs", label: "Missing tradeoff evidence refs", polarity: "lower", blocking: true },
    { key: "tradeoffRecommendationCount", label: "Tradeoff remediation recommendations", polarity: "lower", blocking: true },
    { key: "contextDriftJudges", label: "Context drift judges", polarity: "higher" },
    { key: "passedContextDriftJudges", label: "Passed context drift judges", polarity: "higher", blocking: true },
    { key: "failedContextDriftJudges", label: "Failed context drift judges", polarity: "lower", blocking: true },
    { key: "averageContextDriftScore", label: "Average context drift score", polarity: "higher", blocking: true },
    { key: "minimumContextDriftScore", label: "Minimum context drift score", polarity: "higher", blocking: true },
    { key: "contextDriftEvidenceRecords", label: "Context drift evidence records", polarity: "higher" },
    { key: "contextDriftVersionCount", label: "Context drift version count", polarity: "neutral" },
    { key: "contextDriftFingerprintCount", label: "Context drift fingerprint count", polarity: "neutral" },
    { key: "contextDriftViolations", label: "Context drift identity violations", polarity: "lower", blocking: true },
    { key: "contextDriftStaleVersions", label: "Stale context versions", polarity: "lower", blocking: true },
    { key: "contextDriftFailedComponents", label: "Context drift failed components", polarity: "lower", blocking: true },
    { key: "contextDriftMaximumEstimatedTokens", label: "Context drift max context tokens", polarity: "lower" },
    { key: "contextDriftMaximumOmitted", label: "Context drift omitted context", polarity: "lower", blocking: true },
    { key: "failedOptimizationRuns", label: "Failed team optimization runs", polarity: "lower", blocking: true },
    { key: "failedCommunicationProfiles", label: "Failed communication profiles", polarity: "lower", blocking: true },
    { key: "failedCommunicationPolicies", label: "Failed communication policies", polarity: "lower", blocking: true },
    { key: "failedA2ATrustDispatches", label: "Failed agent-to-agent trust dispatches", polarity: "lower", blocking: true },
    { key: "failedA2ATrustRepairQualityPolicies", label: "Failed agent-to-agent repair policy applications", polarity: "lower", blocking: true },
    { key: "failedA2ATrustRepairQualityPolicyRollbacks", label: "Failed agent-to-agent repair policy rollbacks", polarity: "lower", blocking: true },
    { key: "failedA2ATrustRecords", label: "Failed agent-to-agent trust records", polarity: "lower", blocking: true },
    { key: "criticalA2ATrustRecords", label: "Critical agent-to-agent trust records", polarity: "lower", blocking: true },
    { key: "averageEvalScore", label: "Average team eval score", polarity: "higher", blocking: true },
    { key: "averageOptimizationScore", label: "Average team optimization score", polarity: "higher", blocking: true }
  ]);
  addComparisonChange(changes, scorecardBooleanChange({
    category: "multi_agent",
    id: "multi_agent.ready",
    label: "Team readiness",
    from: jsonBoolean(baseline.multiAgent, "ready"),
    to: jsonBoolean(candidate.multiAgent, "ready"),
    polarity: "true",
    blocking: true
  }));
  addComparisonChange(changes, scorecardRankChange({
    category: "multi_agent",
    id: "multi_agent.tradeoffNextAction",
    label: "Tradeoff next action",
    from: jsonString(baseline.multiAgent, "tradeoffNextAction") ?? "none",
    to: jsonString(candidate.multiAgent, "tradeoffNextAction") ?? "none",
    fromRank: operationalTradeoffNextActionRank(jsonString(baseline.multiAgent, "tradeoffNextAction")),
    toRank: operationalTradeoffNextActionRank(jsonString(candidate.multiAgent, "tradeoffNextAction")),
    blocking: true
  }));
  compareScorecardSummaryObject("team_protocol", baseline.teamProtocol, candidate.teamProtocol, changes, [
    { key: "communicationProfiles", label: "Team protocol profiles", polarity: "higher" },
    { key: "runtimeSessionCommunicationEvals", label: "Runtime-session communication evals", polarity: "higher" },
    { key: "failedRuntimeSessionCommunicationEvals", label: "Failed runtime-session communication evals", polarity: "lower", blocking: true },
    { key: "communicationPolicies", label: "Team protocol policies", polarity: "higher" },
    { key: "releaseReadyCommunicationPolicies", label: "Release-ready team protocol policies", polarity: "higher", blocking: true },
    { key: "communicationProfileEvidenceItems", label: "Team protocol evidence items", polarity: "higher" },
    { key: "communicationProfileRecommendations", label: "Team protocol recommendations", polarity: "higher" },
    { key: "failedCommunicationProfiles", label: "Failed team protocol profiles", polarity: "lower", blocking: true },
    { key: "failedCommunicationPolicies", label: "Failed team protocol policies", polarity: "lower", blocking: true },
    { key: "communicationTopologyJudges", label: "Team protocol topology judges", polarity: "higher" },
    { key: "failedCommunicationTopologyJudges", label: "Failed team protocol topology judges", polarity: "lower", blocking: true },
    { key: "communicationTopologyDuplicateEdges", label: "Team protocol duplicate topology edges", polarity: "lower", blocking: true },
    { key: "communicationTopologyDisconnectedComponents", label: "Team protocol disconnected topology components", polarity: "lower", blocking: true },
    { key: "maximumCommunicationTopologyEventsPerRoute", label: "Team protocol topology events per route", polarity: "lower", blocking: true },
    { key: "evidenceRecords", label: "Team protocol evidence records", polarity: "higher" },
    { key: "recommendationCount", label: "Team protocol action recommendations", polarity: "lower", blocking: true }
  ]);
  addComparisonChange(changes, scorecardBooleanChange({
    category: "team_protocol",
    id: "team_protocol.ready",
    label: "Team protocol readiness",
    from: jsonBoolean(baseline.teamProtocol, "ready"),
    to: jsonBoolean(candidate.teamProtocol, "ready"),
    polarity: "true",
    blocking: true
  }));
  addComparisonChange(changes, scorecardBooleanChange({
    category: "team_protocol",
    id: "team_protocol.topologyReady",
    label: "Team protocol topology readiness",
    from: jsonBoolean(baseline.teamProtocol, "topologyReady"),
    to: jsonBoolean(candidate.teamProtocol, "topologyReady"),
    polarity: "true",
    blocking: true
  }));
  addComparisonChange(changes, scorecardRankChange({
    category: "team_protocol",
    id: "team_protocol.nextAction",
    label: "Team protocol next action",
    from: jsonString(baseline.teamProtocol, "nextAction") ?? "review_team_protocol",
    to: jsonString(candidate.teamProtocol, "nextAction") ?? "review_team_protocol",
    fromRank: teamProtocolNextActionRank(jsonString(baseline.teamProtocol, "nextAction")),
    toRank: teamProtocolNextActionRank(jsonString(candidate.teamProtocol, "nextAction")),
    blocking: true
  }));
  compareScorecardSummaryObject("a2a_trust", baseline.a2aTrust, candidate.a2aTrust, changes, [
    { key: "dispatches", label: "Agent-to-agent trust dispatches", polarity: "higher" },
    { key: "readyDispatches", label: "Ready agent-to-agent trust dispatches", polarity: "higher", blocking: true },
    { key: "failedDispatches", label: "Failed agent-to-agent trust dispatches", polarity: "lower", blocking: true },
    { key: "readyRecoveries", label: "Ready agent-to-agent trust recoveries", polarity: "higher", blocking: true },
    { key: "rolledBackRecoveries", label: "Rolled-back agent-to-agent trust recoveries", polarity: "lower", blocking: true },
    { key: "restorableRehearsals", label: "Restorable agent-to-agent trust recovery rehearsals", polarity: "higher", blocking: true },
    { key: "failedRehearsals", label: "Failed agent-to-agent trust recovery rehearsals", polarity: "lower", blocking: true },
    { key: "readyRepairQualityPolicyApplications", label: "Ready agent-to-agent repair policy applications", polarity: "higher", blocking: true },
    { key: "failedRepairQualityPolicyApplications", label: "Failed agent-to-agent repair policy applications", polarity: "lower", blocking: true },
    { key: "readyRepairQualityPolicyRollbacks", label: "Ready agent-to-agent repair policy rollbacks", polarity: "higher" },
    { key: "failedRepairQualityPolicyRollbacks", label: "Failed agent-to-agent repair policy rollbacks", polarity: "lower", blocking: true },
    { key: "staleRecoveries", label: "Stale agent-to-agent trust recovery receipts", polarity: "lower", blocking: true },
    { key: "staleRehearsals", label: "Stale agent-to-agent trust recovery rehearsals", polarity: "lower", blocking: true },
    { key: "driftedRecoveries", label: "Drifted agent-to-agent trust recovery receipts", polarity: "lower", blocking: true },
    { key: "driftedRehearsals", label: "Drifted agent-to-agent trust recovery rehearsals", polarity: "lower", blocking: true },
    { key: "attempts", label: "Agent-to-agent trust attempts", polarity: "neutral" },
    { key: "failedRecords", label: "Failed agent-to-agent trust records", polarity: "lower", blocking: true },
    { key: "skippedRecords", label: "Skipped agent-to-agent trust records", polarity: "lower", blocking: true },
    { key: "criticalRecords", label: "Critical agent-to-agent trust records", polarity: "lower", blocking: true },
    { key: "peerCount", label: "Agent-to-agent trusted peers", polarity: "higher" },
    { key: "recommendationCount", label: "Agent-to-agent trust recommendations", polarity: "lower", blocking: true }
  ]);
  addComparisonChange(changes, scorecardBooleanChange({
    category: "a2a_trust",
    id: "a2a_trust.ready",
    label: "Agent-to-agent trust readiness",
    from: jsonBoolean(baseline.a2aTrust, "ready"),
    to: jsonBoolean(candidate.a2aTrust, "ready"),
    polarity: "true",
    blocking: true
  }));
  compareScorecardSummaryObject("evidence", baseline.evidence, candidate.evidence, changes, [
    { key: "total", label: "Evidence records", polarity: "neutral" },
    { key: "failed", label: "Failed evidence records", polarity: "lower", blocking: true },
    { key: "scored", label: "Scored evidence records", polarity: "higher" },
    { key: "averageScore", label: "Average evidence score", polarity: "higher" }
  ]);

  const scoreDelta = roundMetric(candidate.score - baseline.score);
  const readiness = scorecardDirectionFromDelta(
    scorecardReadinessRank(candidate.readiness) - scorecardReadinessRank(baseline.readiness),
    "higher"
  );
  const improvements = changes.filter(scorecardChangeIsImprovement).length;
  const regressions = changes.filter(scorecardChangeIsRegression).length;
  const blockingRegressions = changes.filter((change) => scorecardChangeIsRegression(change) && change.severity === "blocking").length;
  const summary = scorecardComparisonSummary(candidate.releaseId, baseline.releaseId, scoreDelta, improvements, regressions, blockingRegressions);
  const fingerprint = stableFingerprint(cleanObject({
    baselineFingerprint: baseline.fingerprint,
    candidateFingerprint: candidate.fingerprint,
    scoreDelta,
    readiness,
    changes: toJsonValue(changes)
  }));
  return cleanObject({
    id: `scorecard_cmp_${fingerprint.slice(0, 16)}`,
    baselineReleaseId: baseline.releaseId,
    candidateReleaseId: candidate.releaseId,
    generatedAt,
    fingerprint,
    scoreDelta,
    readiness,
    improvements,
    regressions,
    blockingRegressions,
    changes: toJsonValue(changes),
    summary
  }) as unknown as AgentReleaseScorecardComparison;
}

export function summarizeAgentReleaseScorecardComparison(comparison: AgentReleaseScorecardComparison): JsonObject {
  return cleanObject({
    id: comparison.id,
    baselineReleaseId: comparison.baselineReleaseId,
    candidateReleaseId: comparison.candidateReleaseId,
    generatedAt: comparison.generatedAt,
    fingerprint: comparison.fingerprint,
    scoreDelta: comparison.scoreDelta,
    readiness: comparison.readiness,
    improvements: comparison.improvements,
    regressions: comparison.regressions,
    blockingRegressions: comparison.blockingRegressions,
    changes: comparison.changes.slice(0, 10).map((change) => cleanObject({
      id: change.id,
      category: change.category,
      direction: change.direction,
      severity: change.severity,
      label: change.label,
      delta: change.delta,
      summary: change.summary
    })),
    summary: comparison.summary
  });
}

export function formatAgentReleaseScorecardComparison(comparison: AgentReleaseScorecardComparison): string {
  return [
    `Omega release scorecard comparison: ${comparison.scoreDelta >= 0 ? "+" : ""}${comparison.scoreDelta} points`,
    `Baseline: ${comparison.baselineReleaseId}`,
    `Candidate: ${comparison.candidateReleaseId}`,
    `Readiness: ${comparison.readiness}`,
    `Changes: ${comparison.improvements} improvements, ${comparison.regressions} regressions, ${comparison.blockingRegressions} blocking regressions`,
    comparison.summary,
    ...comparison.changes.slice(0, 12).map((change) => `- ${change.severity.toUpperCase()} ${change.direction} ${change.id}: ${change.summary}`)
  ].join("\n");
}

export function createAgentReleaseScorecardHistory(
  releases: readonly AgentReleaseRecord[],
  options: AgentReleaseScorecardHistoryOptions = {}
): AgentReleaseScorecardHistory {
  const generatedAt = options.generatedAt ?? nowIso();
  const filtered = sortedAgentReleases(releases.filter((release) =>
    (options.agentId === undefined || release.agentId === options.agentId) &&
    (options.environment === undefined || release.environment === options.environment)
  ));
  const previousByScope = new Map<string, AgentReleaseScorecard>();
  const entries = filtered.map((release) => {
    const scorecard = createAgentReleaseScorecard(release, { generatedAt });
    const scope = `${release.agentId}\u0000${release.environment}`;
    const baseline = previousByScope.get(scope);
    const comparison = baseline !== undefined ? compareAgentReleaseScorecards(baseline, scorecard, { generatedAt }) : undefined;
    const alerts = comparison !== undefined ? releaseScorecardHistoryAlerts(comparison, options) : [];
    previousByScope.set(scope, scorecard);
    return cleanObject({
      releaseId: release.id,
      agentId: release.agentId,
      environment: release.environment,
      createdAt: release.createdAt,
      status: release.status,
      scorecard: toJsonValue(scorecard),
      comparison: comparison !== undefined ? toJsonValue(comparison) : undefined,
      alerts: toJsonValue(alerts)
    }) as unknown as AgentReleaseScorecardHistoryEntry;
  });
  const limitedEntries = options.limit !== undefined && options.limit > 0 ? entries.slice(-options.limit) : entries;
  const limitedReleases = options.limit !== undefined && options.limit > 0 ? filtered.slice(-options.limit) : filtered;
  const alerts = limitedEntries.flatMap((entry) => entry.alerts);
  const repairQualityOptions: AgentReleaseA2ATrustRepairQualityTrendOptions = {
    generatedAt,
    minRollbacks: 2,
    maxGroups: 8,
    ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
    ...(options.environment !== undefined ? { environment: options.environment } : {})
  };
  const repairQualityTrend = createAgentReleaseA2ATrustRepairQualityTrend(limitedReleases, repairQualityOptions);
  const latestPolicy = limitedReleases.at(-1)?.policy;
  const repairQualityPolicyPlan = createAgentReleaseA2ATrustRepairQualityPolicyPlan(repairQualityTrend, {
    generatedAt,
    basePolicy: latestPolicy ?? "release",
    maxRecommendations: 8
  });
  const summary = releaseScorecardHistorySummary(limitedEntries, alerts, repairQualityTrend, repairQualityPolicyPlan);
  const fingerprint = stableFingerprint(cleanObject({
    generatedAt,
    entries: limitedEntries.map((entry) => cleanObject({
      releaseId: entry.releaseId,
      scorecardFingerprint: entry.scorecard.fingerprint,
      comparisonFingerprint: entry.comparison?.fingerprint,
      alerts: entry.alerts.map((alert) => alert.id)
    })),
    summary
  }));
  return cleanObject({
    id: `scorecard_history_${fingerprint.slice(0, 16)}`,
    generatedAt,
    fingerprint,
    entries: toJsonValue(limitedEntries),
    alerts: toJsonValue(alerts),
    summary
  }) as unknown as AgentReleaseScorecardHistory;
}

export function summarizeAgentReleaseScorecardHistory(history: AgentReleaseScorecardHistory): JsonObject {
  return cleanObject({
    id: history.id,
    generatedAt: history.generatedAt,
    fingerprint: history.fingerprint,
    entries: history.entries.length,
    alerts: history.alerts.length,
    summary: history.summary,
    latest: history.entries.slice(-1).map((entry) => cleanObject({
      releaseId: entry.releaseId,
      agentId: entry.agentId,
      environment: entry.environment,
      status: entry.status,
      score: entry.scorecard.score,
      readiness: entry.scorecard.readiness,
      alerts: entry.alerts.length
    }))[0],
    topAlerts: history.alerts.slice(0, 10).map((alert) => cleanObject({
      id: alert.id,
      kind: alert.kind,
      severity: alert.severity,
      releaseId: alert.releaseId,
      baselineReleaseId: alert.baselineReleaseId,
      summary: alert.summary
    }))
  });
}

export function formatAgentReleaseScorecardHistory(history: AgentReleaseScorecardHistory): string {
  const critical = history.alerts.filter((alert) => alert.severity === "critical").length;
  const warnings = history.alerts.filter((alert) => alert.severity === "warning").length;
  const repairQualityTrend = jsonObject(history.summary, "a2aTrustRepairQualityTrend");
  const repairQualityPolicyPlan = jsonObject(history.summary, "a2aTrustRepairQualityPolicyPlan");
  return [
    `Omega release scorecard history: ${history.entries.length} releases, ${history.alerts.length} alerts`,
    `Critical: ${critical}`,
    `Warnings: ${warnings}`,
    ...(repairQualityTrend !== undefined ? [`A2A trust repair quality: ${jsonNumber(repairQualityTrend, "rolledBackRecoveries") ?? 0} rolled back recoveries, ${jsonNumber(repairQualityTrend, "repeatedRollbackGroups") ?? 0} repeated groups`] : []),
    ...(repairQualityPolicyPlan !== undefined ? [`A2A trust repair policy: ${jsonNumber(repairQualityPolicyPlan, "recommendationCount") ?? 0} recommendations`] : []),
    ...history.entries.slice(-10).map((entry) => {
      const comparison = entry.comparison;
      const delta = comparison !== undefined ? ` (${comparison.scoreDelta >= 0 ? "+" : ""}${comparison.scoreDelta})` : "";
      return `- ${entry.releaseId} ${entry.environment} ${entry.scorecard.score}/100 ${entry.scorecard.readiness}${delta} alerts=${entry.alerts.length}`;
    }),
    ...history.alerts.slice(0, 12).map((alert) => `! ${alert.severity.toUpperCase()} ${alert.kind} ${alert.releaseId}: ${alert.summary}`)
  ].join("\n");
}

export function createAgentReleaseA2ATrustRepairQualityTrend(
  releases: readonly AgentReleaseRecord[],
  options: AgentReleaseA2ATrustRepairQualityTrendOptions = {}
): AgentReleaseA2ATrustRepairQualityTrend {
  const generatedAt = options.generatedAt ?? nowIso();
  const filtered = sortedAgentReleases(releases.filter((release) =>
    (options.agentId === undefined || release.agentId === options.agentId) &&
    (options.environment === undefined || release.environment === options.environment)
  ));
  const limitedReleases = options.limit !== undefined && options.limit > 0 ? filtered.slice(-options.limit) : filtered;
  const rollbackItems = limitedReleases.flatMap(releaseA2ATrustRepairRollbackItems);
  const groups = a2aTrustRepairQualityTrendGroups(rollbackItems, options);
  const criticalGroups = groups.filter((group) => group.severity === "critical").length;
  const summary = cleanObject({
    releases: limitedReleases.length,
    rolledBackRecoveries: rollbackItems.length,
    repeatedRollbackGroups: groups.length,
    criticalGroups,
    peerGroups: groups.filter((group) => group.dimension === "peer").length,
    ownerRouteGroups: groups.filter((group) => group.dimension === "owner" || group.dimension === "team" || group.dimension === "queue").length,
    approvalPathGroups: groups.filter((group) => group.dimension === "approval").length,
    evidenceFamilyGroups: groups.filter((group) => group.dimension === "evidence").length,
    actionGroups: groups.filter((group) => group.dimension === "action").length,
    topGroups: groups.slice(0, 5).map((group) => cleanObject({
      id: group.id,
      dimension: group.dimension,
      key: group.key,
      label: group.label,
      severity: group.severity,
      rollbacks: group.rollbacks,
      releases: group.releases,
      recoveries: group.recoveries,
      recommendation: group.recommendation
    }))
  });
  const fingerprint = stableFingerprint(cleanObject({
    generatedAt,
    releases: limitedReleases.map((release) => release.id),
    rolledBackRecoveries: rollbackItems.map((item) => `${item.releaseId}:${item.recoveryId}`),
    groups: groups.map((group) => cleanObject({
      dimension: group.dimension,
      key: group.key,
      rollbacks: group.rollbacks,
      releases: [...group.releaseIds],
      recoveries: [...group.recoveryIds]
    })),
    summary
  }));
  return cleanObject({
    id: `a2a_trust_repair_quality_trend_${fingerprint.slice(0, 16)}`,
    generatedAt,
    fingerprint,
    releases: limitedReleases.length,
    rolledBackRecoveries: rollbackItems.length,
    repeatedRollbackGroups: groups.length,
    criticalGroups,
    groups: toJsonValue(groups),
    summary
  }) as unknown as AgentReleaseA2ATrustRepairQualityTrend;
}

export function summarizeAgentReleaseA2ATrustRepairQualityTrend(
  trend: AgentReleaseA2ATrustRepairQualityTrend
): JsonObject {
  return cleanObject({
    id: trend.id,
    generatedAt: trend.generatedAt,
    fingerprint: trend.fingerprint,
    releases: trend.releases,
    rolledBackRecoveries: trend.rolledBackRecoveries,
    repeatedRollbackGroups: trend.repeatedRollbackGroups,
    criticalGroups: trend.criticalGroups,
    summary: trend.summary,
    topGroups: trend.groups.slice(0, 10).map((group) => cleanObject({
      id: group.id,
      dimension: group.dimension,
      key: group.key,
      label: group.label,
      severity: group.severity,
      rollbacks: group.rollbacks,
      releases: group.releases,
      recoveries: group.recoveries,
      firstSeenAt: group.firstSeenAt,
      lastSeenAt: group.lastSeenAt,
      recommendation: group.recommendation
    }))
  });
}

export function formatAgentReleaseA2ATrustRepairQualityTrend(
  trend: AgentReleaseA2ATrustRepairQualityTrend
): string {
  return [
    `Agent-to-agent trust repair quality trend: ${trend.rolledBackRecoveries} rolled back recoveries`,
    `Repeated groups: ${trend.repeatedRollbackGroups}`,
    `Critical groups: ${trend.criticalGroups}`,
    ...trend.groups.slice(0, 12).map((group) =>
      `- ${group.severity.toUpperCase()} ${group.dimension}:${group.label} ${group.rollbacks} rollback${group.rollbacks === 1 ? "" : "s"} across ${group.releases} release${group.releases === 1 ? "" : "s"}; ${group.recommendation}`
    )
  ].join("\n");
}

export function createAgentReleaseA2ATrustRepairQualityPolicyPlan(
  trend: AgentReleaseA2ATrustRepairQualityTrend,
  options: AgentReleaseA2ATrustRepairQualityPolicyPlanOptions = {}
): AgentReleaseA2ATrustRepairQualityPolicyPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const basePolicy = resolveAgentReleasePolicy(options.basePolicy ?? "release");
  const minSeverity = options.minSeverity ?? "warning";
  const maxRecommendations = options.maxRecommendations ?? 12;
  const recommendations = trend.groups
    .filter((group) => alertSeverityRank(group.severity) >= alertSeverityRank(minSeverity))
    .flatMap((group) => a2aTrustRepairQualityPolicyRecommendations(group, basePolicy, options))
    .slice(0, maxRecommendations);
  const policyPatch = mergeA2ATrustRepairQualityPolicyPatches(recommendations.map((recommendation) => recommendation.policyPatch));
  const recommendedPolicy = cleanObject({
    ...basePolicy,
    ...policyPatch,
    id: `${basePolicy.id ?? "custom"}_a2a_trust_repair_hardened`,
    name: `${basePolicy.name ?? "Release Policy"} - A2A trust repair hardened`,
    description: `Derived from ${trend.repeatedRollbackGroups} repeated trust repair reversal group${trend.repeatedRollbackGroups === 1 ? "" : "s"}.`
  }) as unknown as AgentReleasePolicy;
  const criticalRecommendations = recommendations.filter((recommendation) => recommendation.severity === "critical").length;
  const summary = cleanObject({
    trendId: trend.id,
    basePolicyId: basePolicy.id ?? "custom",
    recommendationCount: recommendations.length,
    criticalRecommendations,
    policyChanged: Object.keys(policyPatch).length > 0,
    requireA2ATrustEvidence: policyPatch.requireA2ATrustEvidence,
    requireA2ATrustReady: policyPatch.requireA2ATrustReady,
    requireA2ATrustRecoveryClosure: policyPatch.requireA2ATrustRecoveryClosure,
    requireA2ATrustRecoveryRehearsal: policyPatch.requireA2ATrustRecoveryRehearsal,
    requireA2ATrustRecoveryFreshness: policyPatch.requireA2ATrustRecoveryFreshness,
    requireA2ATrustRecoveryNoDrift: policyPatch.requireA2ATrustRecoveryNoDrift,
    requireManualApproval: policyPatch.requireManualApproval,
    recoveryMaxAgeMs: policyPatch.a2aTrustRecoveryMaxAgeMs,
    rehearsalMaxAgeMs: policyPatch.a2aTrustRecoveryRehearsalMaxAgeMs,
    routeRecommendations: recommendations.filter((recommendation) => recommendation.routePatch !== undefined).length,
    peerRestrictions: recommendations.filter((recommendation) => recommendation.kind === "restrict_peer_delegation").length,
    topRecommendations: recommendations.slice(0, 5).map((recommendation) => cleanObject({
      id: recommendation.id,
      kind: recommendation.kind,
      severity: recommendation.severity,
      dimension: recommendation.dimension,
      key: recommendation.key,
      summary: recommendation.summary
    }))
  });
  const fingerprint = stableFingerprint(cleanObject({
    generatedAt,
    trendFingerprint: trend.fingerprint,
    basePolicy: toJsonValue(basePolicy),
    policyPatch: toJsonValue(policyPatch),
    recommendations: recommendations.map((recommendation) => recommendation.id),
    summary
  }));
  return cleanObject({
    id: `a2a_trust_repair_quality_policy_${fingerprint.slice(0, 16)}`,
    generatedAt,
    fingerprint,
    trendId: trend.id,
    basePolicyId: basePolicy.id ?? "custom",
    basePolicy: toJsonValue(basePolicy),
    recommendationCount: recommendations.length,
    criticalRecommendations,
    recommendedPolicy: toJsonValue(recommendedPolicy),
    policyPatch: toJsonValue(policyPatch),
    recommendations: toJsonValue(recommendations),
    summary
  }) as unknown as AgentReleaseA2ATrustRepairQualityPolicyPlan;
}

export function summarizeAgentReleaseA2ATrustRepairQualityPolicyPlan(
  plan: AgentReleaseA2ATrustRepairQualityPolicyPlan
): JsonObject {
  return cleanObject({
    id: plan.id,
    generatedAt: plan.generatedAt,
    fingerprint: plan.fingerprint,
    trendId: plan.trendId,
    basePolicyId: plan.basePolicyId,
    recommendationCount: plan.recommendationCount,
    criticalRecommendations: plan.criticalRecommendations,
    policyPatch: toJsonValue(plan.policyPatch) as JsonValue,
    recommendedPolicyId: plan.recommendedPolicy.id,
    summary: plan.summary,
    topRecommendations: plan.recommendations.slice(0, 10).map((recommendation) => cleanObject({
      id: recommendation.id,
      kind: recommendation.kind,
      severity: recommendation.severity,
      dimension: recommendation.dimension,
      key: recommendation.key,
      summary: recommendation.summary
    }))
  });
}

export function formatAgentReleaseA2ATrustRepairQualityPolicyPlan(
  plan: AgentReleaseA2ATrustRepairQualityPolicyPlan
): string {
  return [
    `Agent-to-agent trust repair policy plan: ${plan.recommendationCount} recommendation${plan.recommendationCount === 1 ? "" : "s"}`,
    `Base policy: ${plan.basePolicyId}`,
    `Recommended policy: ${plan.recommendedPolicy.id ?? "custom"}`,
    `Critical recommendations: ${plan.criticalRecommendations}`,
    ...plan.recommendations.slice(0, 12).map((recommendation) =>
      `- ${recommendation.severity.toUpperCase()} ${recommendation.kind} ${recommendation.dimension}:${recommendation.key}: ${recommendation.summary}`
    )
  ].join("\n");
}

export function applyAgentReleaseA2ATrustRepairQualityPolicyPlan(
  plan: AgentReleaseA2ATrustRepairQualityPolicyPlan,
  options: AgentReleaseA2ATrustRepairQualityPolicyApplicationOptions = {}
): AgentReleaseA2ATrustRepairQualityPolicyApplication {
  const generatedAt = options.at ?? nowIso();
  const mode = options.mode ?? "dry_run";
  const approval = a2aTrustRepairQualityPolicyApproval(mode, generatedAt, options);
  const requireRecommendations = options.requireRecommendations !== false;
  const hasPolicyPatch = Object.keys(plan.policyPatch).length > 0;
  const status = a2aTrustRepairQualityPolicyApplicationStatus(plan, mode, approval, hasPolicyPatch, requireRecommendations);
  const passed = status === "ready";
  const appliedPolicy = status === "ready" ? plan.recommendedPolicy : undefined;
  const fingerprint = stableFingerprint(cleanObject({
    planFingerprint: plan.fingerprint,
    generatedAt,
    mode,
    status,
    approval: toJsonValue(approval),
    appliedPolicy: appliedPolicy !== undefined ? toJsonValue(appliedPolicy) : undefined,
    metadata: options.metadata !== undefined ? toJsonValue(options.metadata) : undefined
  }));
  return cleanObject({
    id: `a2a_trust_repair_quality_policy_application_${fingerprint.slice(0, 16)}`,
    planId: plan.id,
    trendId: plan.trendId,
    generatedAt,
    mode,
    status,
    approved: approval.approved,
    passed,
    fingerprint,
    basePolicyId: plan.basePolicyId,
    previousPolicy: toJsonValue(a2aTrustRepairQualityPlanBasePolicy(plan)),
    recommendedPolicy: toJsonValue(plan.recommendedPolicy),
    appliedPolicy: appliedPolicy !== undefined ? toJsonValue(appliedPolicy) : undefined,
    policyPatch: toJsonValue(plan.policyPatch),
    recommendationIds: plan.recommendations.map((recommendation) => recommendation.id),
    approval: toJsonValue(approval),
    summary: a2aTrustRepairQualityPolicyApplicationSummary(plan, status),
    metadata: options.metadata !== undefined ? toJsonValue(options.metadata) : undefined
  }) as unknown as AgentReleaseA2ATrustRepairQualityPolicyApplication;
}

export function summarizeAgentReleaseA2ATrustRepairQualityPolicyApplication(
  application: AgentReleaseA2ATrustRepairQualityPolicyApplication
): JsonObject {
  return cleanObject({
    id: application.id,
    planId: application.planId,
    trendId: application.trendId,
    generatedAt: application.generatedAt,
    mode: application.mode,
    status: application.status,
    approved: application.approved,
    passed: application.passed,
    basePolicyId: application.basePolicyId,
    appliedPolicyId: application.appliedPolicy?.id,
    approvalId: application.approval.approvalId,
    approvedBy: application.approval.approvedBy,
    recommendations: application.recommendationIds.length,
    policyPatch: toJsonValue(application.policyPatch) as JsonValue,
    summary: application.summary
  });
}

export function formatAgentReleaseA2ATrustRepairQualityPolicyApplication(
  application: AgentReleaseA2ATrustRepairQualityPolicyApplication
): string {
  return [
    `Agent-to-agent trust repair policy application: ${application.status}`,
    `Plan: ${application.planId}`,
    `Mode: ${application.mode}`,
    `Approval: ${application.approval.approvalId ?? "missing"}`,
    `Applied policy: ${application.appliedPolicy?.id ?? "none"}`,
    application.summary
  ].join("\n");
}

export function rollbackAgentReleaseA2ATrustRepairQualityPolicyApplication(
  application: AgentReleaseA2ATrustRepairQualityPolicyApplication,
  options: AgentReleaseA2ATrustRepairQualityPolicyRollbackOptions = {}
): AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication {
  const generatedAt = options.at ?? nowIso();
  const mode = options.mode ?? "dry_run";
  const approval = a2aTrustRepairQualityPolicyApproval(mode, generatedAt, options);
  const status = a2aTrustRepairQualityPolicyRollbackStatus(application, mode, approval);
  const passed = status === "ready";
  const restoredPolicy = application.previousPolicy;
  const rolledBackPolicy = passed ? application.appliedPolicy : undefined;
  const fingerprint = stableFingerprint(cleanObject({
    applicationFingerprint: application.fingerprint,
    generatedAt,
    mode,
    status,
    approval: toJsonValue(approval),
    restoredPolicy: toJsonValue(restoredPolicy),
    rolledBackPolicy: rolledBackPolicy !== undefined ? toJsonValue(rolledBackPolicy) : undefined,
    metadata: options.metadata !== undefined ? toJsonValue(options.metadata) : undefined
  }));
  return cleanObject({
    id: `a2a_trust_repair_quality_policy_rollback_${fingerprint.slice(0, 16)}`,
    policyApplicationId: application.id,
    planId: application.planId,
    trendId: application.trendId,
    generatedAt,
    mode,
    status,
    approved: approval.approved,
    passed,
    fingerprint,
    restoredPolicy: toJsonValue(restoredPolicy),
    rolledBackPolicy: rolledBackPolicy !== undefined ? toJsonValue(rolledBackPolicy) : undefined,
    approval: toJsonValue(approval),
    summary: a2aTrustRepairQualityPolicyRollbackSummary(application, status),
    metadata: options.metadata !== undefined ? toJsonValue(options.metadata) : undefined
  }) as unknown as AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication;
}

export function summarizeAgentReleaseA2ATrustRepairQualityPolicyRollback(
  rollback: AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication
): JsonObject {
  return cleanObject({
    id: rollback.id,
    policyApplicationId: rollback.policyApplicationId,
    planId: rollback.planId,
    trendId: rollback.trendId,
    generatedAt: rollback.generatedAt,
    mode: rollback.mode,
    status: rollback.status,
    approved: rollback.approved,
    passed: rollback.passed,
    restoredPolicyId: rollback.restoredPolicy.id,
    rolledBackPolicyId: rollback.rolledBackPolicy?.id,
    approvalId: rollback.approval.approvalId,
    approvedBy: rollback.approval.approvedBy,
    summary: rollback.summary
  });
}

export function formatAgentReleaseA2ATrustRepairQualityPolicyRollback(
  rollback: AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication
): string {
  return [
    `Agent-to-agent trust repair policy rollback: ${rollback.status}`,
    `Application: ${rollback.policyApplicationId}`,
    `Mode: ${rollback.mode}`,
    `Approval: ${rollback.approval.approvalId ?? "missing"}`,
    `Restored policy: ${rollback.restoredPolicy.id ?? "custom"}`,
    rollback.summary
  ].join("\n");
}

export function agentReleaseA2ATrustRepairQualityPolicyApplicationToEvidence(
  application: AgentReleaseA2ATrustRepairQualityPolicyApplication
): AgentReleaseEvidence {
  return cleanObject({
    id: application.id,
    kind: "a2a_trust_repair_quality_policy",
    status: application.status,
    passed: application.status === "dry_run" ? undefined : application.passed,
    score: application.passed ? 1 : application.status === "dry_run" ? 0.25 : 0,
    fingerprint: application.fingerprint,
    summary: application.summary,
    metadata: cleanObject({
      planId: application.planId,
      trendId: application.trendId,
      generatedAt: application.generatedAt,
      mode: application.mode,
      basePolicyId: application.basePolicyId,
      recommendedPolicyId: application.recommendedPolicy.id,
      appliedPolicyId: application.appliedPolicy?.id,
      approvalId: application.approval.approvalId,
      approvedBy: application.approval.approvedBy,
      recommendationIds: [...application.recommendationIds],
      policyPatch: toJsonValue(application.policyPatch),
      ...(application.metadata ?? {})
    })
  }) as unknown as AgentReleaseEvidence;
}

export function agentReleaseA2ATrustRepairQualityPolicyRollbackToEvidence(
  rollback: AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication
): AgentReleaseEvidence {
  return cleanObject({
    id: rollback.id,
    kind: "a2a_trust_repair_quality_policy_rollback",
    status: rollback.status,
    passed: rollback.status === "dry_run" ? undefined : rollback.passed,
    score: rollback.passed ? 1 : rollback.status === "dry_run" ? 0.25 : 0,
    fingerprint: rollback.fingerprint,
    summary: rollback.summary,
    metadata: cleanObject({
      policyApplicationId: rollback.policyApplicationId,
      planId: rollback.planId,
      trendId: rollback.trendId,
      generatedAt: rollback.generatedAt,
      mode: rollback.mode,
      restoredPolicyId: rollback.restoredPolicy.id,
      rolledBackPolicyId: rollback.rolledBackPolicy?.id,
      approvalId: rollback.approval.approvalId,
      approvedBy: rollback.approval.approvedBy,
      ...(rollback.metadata ?? {})
    })
  }) as unknown as AgentReleaseEvidence;
}

export function createAgentReleaseScorecardAlertDeliveryPlan(
  history: AgentReleaseScorecardHistory,
  options: AgentReleaseScorecardAlertDeliveryPlanOptions = {}
): AgentReleaseScorecardAlertDeliveryPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const cadence = options.cadence ?? "manual";
  const sinks = normalizeAlertSinks(options);
  const entriesByRelease = new Map(history.entries.map((entry) => [entry.releaseId, entry]));
  const deliveries: AgentReleaseScorecardAlertDelivery[] = [];
  const suppressions: AgentReleaseScorecardAlertSuppression[] = [];
  for (const alert of history.alerts) {
    const entry = entriesByRelease.get(alert.releaseId);
    for (const sink of sinks) {
      const suppressionReason = alertSuppressionReason(alert, entry, sink, options.minSeverity ?? "warning");
      if (suppressionReason !== undefined) {
        suppressions.push(releaseScorecardAlertSuppression(alert, sink, suppressionReason));
        continue;
      }
      deliveries.push(releaseScorecardAlertDelivery(alert, sink, entry, cadence, generatedAt));
    }
  }
  const limitedDeliveries = options.maxDeliveries !== undefined && options.maxDeliveries > 0
    ? deliveries.slice(0, options.maxDeliveries)
    : deliveries;
  const summary = releaseScorecardAlertDeliverySummary(history, sinks, limitedDeliveries, suppressions);
  const fingerprint = stableFingerprint(cleanObject({
    historyFingerprint: history.fingerprint,
    sinks: sinks.map((sink) => alertSinkFingerprintShape(sink)),
    cadence,
    deliveries: limitedDeliveries.map((delivery) => delivery.dedupeKey),
    suppressions: suppressions.map((suppression) => `${suppression.sinkId}:${suppression.alertId}:${suppression.reason}`),
    summary
  }));
  return cleanObject({
    id: `scorecard_alert_plan_${fingerprint.slice(0, 16)}`,
    generatedAt,
    fingerprint,
    historyId: history.id,
    cadence,
    sinks: toJsonValue(sinks),
    deliveries: toJsonValue(limitedDeliveries),
    suppressions: toJsonValue(suppressions),
    summary
  }) as unknown as AgentReleaseScorecardAlertDeliveryPlan;
}

export function summarizeAgentReleaseScorecardAlertDeliveryPlan(plan: AgentReleaseScorecardAlertDeliveryPlan): JsonObject {
  return cleanObject({
    id: plan.id,
    generatedAt: plan.generatedAt,
    fingerprint: plan.fingerprint,
    historyId: plan.historyId,
    cadence: plan.cadence,
    sinks: plan.sinks.length,
    deliveries: plan.deliveries.length,
    suppressions: plan.suppressions.length,
    summary: plan.summary,
    topDeliveries: plan.deliveries.slice(0, 10).map((delivery) => cleanObject({
      id: delivery.id,
      sinkId: delivery.sinkId,
      sinkKind: delivery.sinkKind,
      severity: delivery.severity,
      alertKind: delivery.alertKind,
      releaseId: delivery.releaseId,
      title: delivery.title
    }))
  });
}

export function formatAgentReleaseScorecardAlertDeliveryPlan(plan: AgentReleaseScorecardAlertDeliveryPlan): string {
  return [
    `Omega release alert delivery plan: ${plan.deliveries.length} deliveries, ${plan.suppressions.length} suppressed`,
    `History: ${plan.historyId}`,
    `Cadence: ${plan.cadence}`,
    `Sinks: ${plan.sinks.map((sink) => `${sink.id}:${sink.kind}`).join(", ") || "none"}`,
    ...plan.deliveries.slice(0, 12).map((delivery) =>
      `- ${delivery.severity.toUpperCase()} ${delivery.sinkKind} ${delivery.releaseId}: ${delivery.title}`
    )
  ].join("\n");
}

function releaseEvidenceFromInput(
  input: AgentReleaseCreateInput,
  contractVersion: AgentContractVersion | undefined,
  approvals: readonly AgentReleaseApproval[],
  artifacts: readonly AgentReleaseArtifact[]
): AgentReleaseEvidence[] {
  return [
    agentEvidence(input.agent),
    ...input.promptVersions?.map(promptVersionEvidence) ?? [],
    ...(contractVersion !== undefined ? [contractVersionEvidence(contractVersion)] : []),
    ...(input.contractPolicy !== undefined ? [contractPolicyEvidence(input.contractPolicy)] : []),
    ...(input.evalResults ?? []).map(evalResultEvidence),
    ...(input.workflowEvalResults ?? []).map(workflowEvalResultEvidence),
    ...(input.onlineEvalWindows ?? []).map(onlineEvalWindowEvidence),
    ...(input.modelProviderSmokeEvidence ?? []).filter(isModelProviderSmokeEvidence),
    ...(input.realtimeProviderConformanceEvidence ?? []).filter(isRealtimeProviderConformanceEvidence),
    ...(input.roboticsProviderConformanceEvidence ?? []).filter(isRoboticsProviderConformanceEvidence),
    ...(input.workflowRuntimeProviderConformanceEvidence ?? []).filter(isWorkflowRuntimeProviderConformanceEvidence),
    ...(input.agentOrchestrationReceipts ?? []).map(agentReleaseAgentOrchestrationReceiptToEvidence),
    ...(input.agentOrchestrationReceiptEvidence ?? []).filter(isAgentOrchestrationReceiptEvidence),
    ...(input.subagentReplayComparisons ?? []).map(agentReleaseSubagentReplayComparisonToEvidence),
    ...(input.subagentReplayComparisonEvidence ?? []).filter(isSubagentReplayComparisonEvidence),
    ...(input.delegatedWorkArtifacts ?? []).map(agentReleaseDelegatedWorkArtifactToEvidence),
    ...(input.delegatedWorkArtifactRecords ?? []).map(agentReleaseDelegatedWorkArtifactRecordToEvidence),
    ...(input.delegatedWorkArtifactEvidence ?? []).filter(isDelegatedWorkArtifactEvidence),
    ...(input.sharedMemoryLeaseLearningProofEvidence ?? []).filter(isSharedMemoryLeaseLearningProofEvidence),
    ...(input.sdkConformanceReports ?? []).map(sdkConformanceReportEvidence),
    ...(input.portableConformanceEvidence ?? []).filter(isPortableConformanceEvidence),
    ...(input.frameworkCheckResult !== undefined ? [frameworkCheckResultEvidence(input.frameworkCheckResult)] : []),
    ...(input.deploymentTargets ?? []).map(deploymentTargetEvidence),
    ...(input.simulationResults ?? []).map(simulationResultEvidence),
    ...(input.optimizationResult !== undefined ? [optimizationResultEvidence(input.optimizationResult)] : []),
    ...(input.workflowOptimizationResult !== undefined ? [workflowOptimizationResultEvidence(input.workflowOptimizationResult)] : []),
    ...workflowRoomProofLinkEvidenceFromInput(input),
    ...(input.workflowRoomProofRepairExecutions ?? []).map(agentReleaseWorkflowRoomProofRepairExecutionToEvidence),
    ...(input.shipCockpitRouteDispatches ?? []).map(agentReleaseShipCockpitRouteDispatchToEvidence),
    ...(input.launchEvidenceCommandCenterEvidence ?? []).filter(isLaunchEvidenceCommandCenterEvidence),
    ...modelRoutePolicyEvidenceFromInput(input),
    ...(input.appProofPromotionDeltas ?? []).map(appProofPromotionDeltaEvidence),
    ...workflowCommunicationProfileEvidenceFromInput(input),
    ...workflowCommunicationPolicyEvidenceFromInput(input),
    ...a2aTrustDispatchEvidenceFromInput(input),
    ...(input.a2aTrustRecoveries ?? []).map(agentReleaseA2ATrustRemediationRecoveryToEvidence),
    ...(input.a2aTrustRecoveryRehearsals ?? []).map(agentReleaseA2ATrustRemediationRecoveryRehearsalToEvidence),
    ...(input.a2aTrustRepairQualityPolicyApplications ?? []).map(agentReleaseA2ATrustRepairQualityPolicyApplicationToEvidence),
    ...(input.a2aTrustRepairQualityPolicyRollbacks ?? []).map(agentReleaseA2ATrustRepairQualityPolicyRollbackToEvidence),
    ...approvals.map(approvalEvidence),
    ...artifacts.map(artifactEvidence),
    ...(input.rollbackOf !== undefined ? [rollbackEvidence(input.rollbackOf)] : [])
  ];
}

function evaluateAgentReleaseGates(
  input: AgentReleaseCreateInput,
  policy: AgentReleasePolicy,
  contractVersion: AgentContractVersion | undefined,
  promptVersions: readonly PromptVersion[],
  approvals: readonly AgentReleaseApproval[],
  evidence: readonly AgentReleaseEvidence[],
  evaluatedAt: string
): AgentReleaseGate[] {
  return [
    contractGate(policy, contractVersion),
    contractPolicyGate(policy, input.contractPolicy),
    promptGate(policy, promptVersions),
    sdkConformanceGate(policy, input.sdkConformanceReports ?? []),
    portableConformanceGate(policy, evidence),
    frameworkCheckGate(policy, input.frameworkCheckResult),
    deploymentGate(policy, input.deploymentTargets ?? []),
    evalGate(policy, input.evalResults ?? [], input.workflowEvalResults ?? [], input.onlineEvalWindows ?? []),
    benchmarkGate(policy, input.evalResults ?? []),
    modelProviderGate(policy, evidence, evaluatedAt),
    realtimeProviderGate(policy, evidence),
    roboticsProviderGate(policy, evidence),
    workflowRuntimeProviderGate(policy, evidence),
    agentOrchestrationReceiptGate(policy, evidence),
    delegatedWorkGate(policy, evidence),
    sharedMemoryLeaseLearningGate(policy, evidence),
    simulationGate(policy, input.simulationResults ?? []),
    optimizationGate(policy, input.optimizationResult, input.workflowOptimizationResult),
    modelRoutePolicyGate(policy, input),
    appProofPromotionDeltaGate(policy, input.appProofPromotionDeltas ?? []),
    workflowRoomProofRepairExecutionGate(policy, evidence),
    shipCockpitRouteDispatchGate(policy, evidence),
    launchEvidenceCommandCenterGate(policy, evidence),
    communicationProfileGate(policy, input),
    communicationPolicyGate(policy, input),
    a2aTrustGate(policy, evidence),
    a2aTrustRecoveryGate(policy, evidence, evaluatedAt),
    approvalGate(policy, approvals),
    rollbackGate(input.rollbackOf, evidence)
  ];
}

function contractGate(policy: AgentReleasePolicy, version: AgentContractVersion | undefined): AgentReleaseGate {
  const required = policy.requireContract === true;
  if (version === undefined) {
    return gate("contract", "contract", "Agent contract captured", required, required ? "pending" : "warning", "No AgentContract snapshot is attached.", []);
  }
  const status = version.contract.status === "blocked" ? "failed" : version.contract.status === "degraded" ? "warning" : "passed";
  return gate(
    "contract",
    "contract",
    "Agent contract captured",
    required,
    status,
    `Contract ${version.contractId} is ${version.contract.status}.`,
    [version.id],
    { contractId: version.contractId, contractFingerprint: version.fingerprint }
  );
}

function contractPolicyGate(policy: AgentReleasePolicy, result: AgentContractPolicyResult | undefined): AgentReleaseGate {
  const required = policy.requireContractPolicy === true;
  if (result === undefined) {
    return gate(
      "contract_policy",
      "contract_policy",
      "Contract policy passed",
      required,
      required ? "pending" : "warning",
      "No AgentContract policy result is attached.",
      []
    );
  }
  const status = result.status === "failed" ? "failed" : result.status === "warned" ? "warning" : "passed";
  return gate(
    "contract_policy",
    "contract_policy",
    "Contract policy passed",
    required,
    status,
    `Contract policy ${result.policyId} ${result.status}.`,
    [result.id],
    { policyId: result.policyId, policyFingerprint: result.policyFingerprint }
  );
}

function promptGate(policy: AgentReleasePolicy, prompts: readonly PromptVersion[]): AgentReleaseGate {
  const required = policy.requirePromptVersion === true;
  if (prompts.length === 0) {
    return gate(
      "prompt_version",
      "prompt_version",
      "Prompt version pinned",
      required,
      required ? "pending" : "warning",
      "No PromptVersion is attached to this release.",
      []
    );
  }
  return gate(
    "prompt_version",
    "prompt_version",
    "Prompt version pinned",
    required,
    "passed",
    `${prompts.length} prompt version${prompts.length === 1 ? "" : "s"} pinned.`,
    prompts.map((prompt) => prompt.id)
  );
}

function evalGate(
  policy: AgentReleasePolicy,
  results: readonly EvalSuiteResult[],
  workflowResults: readonly WorkflowEvalSuiteResult[],
  onlineWindows: readonly AgentReleaseOnlineEvalWindow[]
): AgentReleaseGate {
  const required = policy.requireEvalPass === true || policy.requireWorkflowEvalPass === true;
  const agentResults = results.filter((result) => !isBenchmarkEvidence(evalResultEvidence(result)));
  const allResults = [
    ...agentResults.map((result) => ({
      id: `eval_${result.id}`,
      passed: result.passed,
      score: result.score,
      label: "agent"
    })),
    ...workflowResults.map((result) => ({
      id: `workflow_eval_${result.id}`,
      passed: result.passed,
      score: result.score,
      label: "workflow"
    })),
    ...onlineWindows.map((window) => ({
      id: `online_eval_${window.id}`,
      passed: window.status !== "failed",
      score: window.averageScore,
      label: "online"
    }))
  ];
  if (allResults.length === 0) {
    return gate("eval", "eval", "Eval suites passed", required, required ? "pending" : "warning", "No eval or workflow eval suite result is attached.", []);
  }
  const failed = allResults.filter((result) => !result.passed);
  const agentCount = agentResults.length;
  const workflowCount = workflowResults.length;
  const onlineCount = onlineWindows.length;
  const missingRequiredWorkflowEval = policy.requireWorkflowEvalPass === true && workflowCount === 0;
  const sharedMemoryLease = releaseSharedMemoryLeaseGateSummaryFromWorkflowResults(workflowResults);
  const sharedMemoryLeaseJudges = jsonNumber(sharedMemoryLease, "judges") ?? 0;
  const failedSharedMemoryLeaseJudges = jsonNumber(sharedMemoryLease, "failedJudges") ?? 0;
  const failedSharedMemoryLeaseReviews = jsonNumber(sharedMemoryLease, "failedReviews") ?? 0;
  const missingRequiredSharedMemoryLease = policy.requireSharedMemoryLeaseEvidence === true && sharedMemoryLeaseJudges === 0;
  const failedSharedMemoryLease = policy.requireSharedMemoryLeaseSafety === true && (failedSharedMemoryLeaseJudges > 0 || failedSharedMemoryLeaseReviews > 0);
  const status: AgentReleaseGateStatus = failed.length > 0 || failedSharedMemoryLease
    ? "failed"
    : missingRequiredWorkflowEval || missingRequiredSharedMemoryLease ? "pending" : "passed";
  return gate(
    "eval",
    "eval",
    "Eval suites passed",
    required,
    status,
    failedSharedMemoryLease
      ? `${failedSharedMemoryLeaseJudges + failedSharedMemoryLeaseReviews} shared-memory lease safety issue${failedSharedMemoryLeaseJudges + failedSharedMemoryLeaseReviews === 1 ? "" : "s"} failed in workflow eval evidence.`
      : failed.length > 0
      ? `${failed.length} eval suite${failed.length === 1 ? "" : "s"} failed across agent/workflow evidence.`
      : missingRequiredWorkflowEval || missingRequiredSharedMemoryLease
        ? missingRequiredWorkflowEval
          ? "Agent eval evidence is attached, but required workflow/team eval evidence is missing."
          : "Workflow/team eval evidence is attached, but required shared-memory lease safety evidence is missing."
      : `${agentCount} agent eval suite${agentCount === 1 ? "" : "s"}, ${workflowCount} workflow eval suite${workflowCount === 1 ? "" : "s"}, and ${onlineCount} online eval window${onlineCount === 1 ? "" : "s"} passed.`,
    allResults.map((result) => result.id),
    {
      score: average(allResults.map((result) => result.score)),
      agentEvalSuites: agentCount,
      workflowEvalSuites: workflowCount,
      onlineEvalWindows: onlineCount,
      requireWorkflowEvalPass: policy.requireWorkflowEvalPass === true,
      requireSharedMemoryLeaseEvidence: policy.requireSharedMemoryLeaseEvidence === true,
      requireSharedMemoryLeaseSafety: policy.requireSharedMemoryLeaseSafety === true,
      sharedMemoryLease,
      failed: failed.length
    }
  );
}

function evalGateFromEvidence(
  policy: AgentReleasePolicy,
  evidence: readonly AgentReleaseEvidence[]
): AgentReleaseGate {
  const required = policy.requireEvalPass === true || policy.requireWorkflowEvalPass === true;
  const evalEvidence = evidence.filter((item) =>
    (item.kind === "eval_suite" && !isBenchmarkEvidence(item)) ||
    item.kind === "workflow_eval_suite" ||
    item.kind === "online_eval_window"
  );
  if (evalEvidence.length === 0) {
    return gate("eval", "eval", "Eval suites passed", required, required ? "pending" : "warning", "No eval or workflow eval suite result is attached.", []);
  }
  const failed = evalEvidence.filter((item) => item.passed === false || item.status === "failed");
  const agentCount = evalEvidence.filter((item) => item.kind === "eval_suite").length;
  const workflowCount = evalEvidence.filter((item) => item.kind === "workflow_eval_suite").length;
  const onlineCount = evalEvidence.filter((item) => item.kind === "online_eval_window").length;
  const missingRequiredWorkflowEval = policy.requireWorkflowEvalPass === true && workflowCount === 0;
  const sharedMemoryLease = releaseSharedMemoryLeaseGateSummaryFromEvidence(evalEvidence);
  const sharedMemoryLeaseJudges = jsonNumber(sharedMemoryLease, "judges") ?? 0;
  const failedSharedMemoryLeaseJudges = jsonNumber(sharedMemoryLease, "failedJudges") ?? 0;
  const failedSharedMemoryLeaseReviews = jsonNumber(sharedMemoryLease, "failedReviews") ?? 0;
  const missingRequiredSharedMemoryLease = policy.requireSharedMemoryLeaseEvidence === true && sharedMemoryLeaseJudges === 0;
  const failedSharedMemoryLease = policy.requireSharedMemoryLeaseSafety === true && (failedSharedMemoryLeaseJudges > 0 || failedSharedMemoryLeaseReviews > 0);
  const status: AgentReleaseGateStatus = failed.length > 0 || failedSharedMemoryLease
    ? "failed"
    : missingRequiredWorkflowEval || missingRequiredSharedMemoryLease ? "pending" : "passed";
  return gate(
    "eval",
    "eval",
    "Eval suites passed",
    required,
    status,
    failedSharedMemoryLease
      ? `${failedSharedMemoryLeaseJudges + failedSharedMemoryLeaseReviews} shared-memory lease safety issue${failedSharedMemoryLeaseJudges + failedSharedMemoryLeaseReviews === 1 ? "" : "s"} failed in workflow eval evidence.`
      : failed.length > 0
      ? `${failed.length} eval suite${failed.length === 1 ? "" : "s"} failed across agent/workflow evidence.`
      : missingRequiredWorkflowEval || missingRequiredSharedMemoryLease
        ? missingRequiredWorkflowEval
          ? "Agent eval evidence is attached, but required workflow/team eval evidence is missing."
          : "Workflow/team eval evidence is attached, but required shared-memory lease safety evidence is missing."
        : `${agentCount} agent eval suite${agentCount === 1 ? "" : "s"}, ${workflowCount} workflow eval suite${workflowCount === 1 ? "" : "s"}, and ${onlineCount} online eval window${onlineCount === 1 ? "" : "s"} passed.`,
    evalEvidence.map((item) => item.id),
    {
      score: average(evalEvidence.map((item) => item.score ?? (item.passed === false ? 0 : 1))),
      agentEvalSuites: agentCount,
      workflowEvalSuites: workflowCount,
      onlineEvalWindows: onlineCount,
      requireWorkflowEvalPass: policy.requireWorkflowEvalPass === true,
      requireSharedMemoryLeaseEvidence: policy.requireSharedMemoryLeaseEvidence === true,
      requireSharedMemoryLeaseSafety: policy.requireSharedMemoryLeaseSafety === true,
      sharedMemoryLease,
      failed: failed.length
    }
  );
}

function benchmarkGate(policy: AgentReleasePolicy, results: readonly EvalSuiteResult[]): AgentReleaseGate {
  const evidence = results.map(evalResultEvidence).filter(isBenchmarkEvidence);
  return benchmarkGateFromEvidence(policy, evidence);
}

function benchmarkGateFromEvidence(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requireBenchmarkEvidence === true || policy.requireBenchmarkGatePass === true;
  const benchmarkEvidence = evidence.filter(isBenchmarkEvidence);
  if (benchmarkEvidence.length === 0) {
    return gate(
      "benchmark",
      "benchmark",
      "Benchmark readiness passed",
      required,
      required ? "pending" : "waived",
      required
        ? "No benchmark gate evidence is attached."
        : "Benchmark evidence is not required by this release policy.",
      []
    );
  }

  const summary = releaseBenchmarkScorecard(benchmarkEvidence);
  const failed = jsonNumber(summary, "failed") ?? 0;
  const totalTrials = jsonNumber(summary, "totalTrials") ?? 0;
  const resolvedTrials = jsonNumber(summary, "resolvedTrials") ?? 0;
  const bestScore = jsonNumber(summary, "bestScore") ?? jsonNumber(summary, "bestAccuracy") ?? jsonNumber(summary, "bestPassAtK") ?? 0;
  const label = jsonString(summary, "primaryLabel") ?? "benchmark";
  const metricLabel = label === "Terminal-Bench" ? "accuracy" : "score";
  const gatePassRequired = policy.requireBenchmarkGatePass === true;
  const status: AgentReleaseGateStatus = gatePassRequired && failed > 0 ? "failed" : failed > 0 ? "warning" : "passed";
  return gate(
    "benchmark",
    "benchmark",
    "Benchmark readiness passed",
    required,
    status,
    failed > 0
      ? `${failed} ${label} gate${failed === 1 ? "" : "s"} failed; best ${metricLabel} ${(bestScore * 100).toFixed(2)}% over ${totalTrials} trial${totalTrials === 1 ? "" : "s"}.`
      : `${benchmarkEvidence.length} ${label} gate${benchmarkEvidence.length === 1 ? "" : "s"} passed; ${resolvedTrials}/${totalTrials} trials resolved, best ${metricLabel} ${(bestScore * 100).toFixed(2)}%.`,
    benchmarkEvidence.map((item) => item.id),
    cleanObject({
      ...summary,
      requireBenchmarkEvidence: policy.requireBenchmarkEvidence === true,
      requireBenchmarkGatePass: policy.requireBenchmarkGatePass === true
    })
  );
}

function modelProviderGate(
  policy: AgentReleasePolicy,
  evidence: readonly AgentReleaseEvidence[],
  evaluatedAt: string
): AgentReleaseGate {
  return modelProviderGateFromEvidence(policy, evidence, evaluatedAt);
}

function modelProviderGateFromEvidence(
  policy: AgentReleasePolicy,
  evidence: readonly AgentReleaseEvidence[],
  evaluatedAt: string
): AgentReleaseGate {
  const freshness = modelProviderSmokeFreshnessFindings(policy, evidence.filter(isModelProviderSmokeEvidence), evaluatedAt);
  const freshnessRequired = freshness.maxAgeMs !== undefined;
  const challengeRequired = policy.requireModelProviderSmokeChallenge === true;
  const required = policy.requireModelProviderSmokeEvidence === true ||
    policy.requireModelProviderSmokeReady === true ||
    freshnessRequired ||
    challengeRequired;
  const smokeEvidence = evidence.filter(isModelProviderSmokeEvidence);
  if (smokeEvidence.length === 0) {
    return gate(
      "model_provider",
      "model_provider",
      "Model provider smoke passed",
      required,
      required ? "pending" : "waived",
      required
        ? "No model provider smoke evidence is attached."
        : "Model provider smoke evidence is not required by this release policy.",
      [],
      cleanObject({
        freshnessMaxAgeMs: freshness.maxAgeMs,
        requireModelProviderSmokeEvidence: policy.requireModelProviderSmokeEvidence === true,
        requireModelProviderSmokeReady: policy.requireModelProviderSmokeReady === true,
        requireModelProviderSmokeChallenge: challengeRequired
      })
    );
  }

  const summary = releaseModelProviderScorecard(smokeEvidence, { generatedAt: evaluatedAt, policy });
  const failed = jsonNumber(summary, "failed") ?? 0;
  const warning = jsonNumber(summary, "warning") ?? 0;
  const livePassed = jsonNumber(summary, "livePassed") ?? 0;
  const freshLivePassed = jsonNumber(summary, "freshLivePassed") ?? 0;
  const stale = jsonNumber(summary, "stale") ?? 0;
  const challengeLivePassed = jsonNumber(summary, "challengeLivePassed") ?? 0;
  const readyRequired = policy.requireModelProviderSmokeReady === true;
  const status: AgentReleaseGateStatus = failed > 0
    ? (readyRequired || freshnessRequired || challengeRequired) ? "failed" : "warning"
    : challengeRequired && challengeLivePassed === 0 ? "failed"
    : freshnessRequired && freshLivePassed === 0 ? "failed"
    : readyRequired && (livePassed === 0 || warning > 0) ? "failed"
    : freshnessRequired && stale > 0 ? "warning"
    : warning > 0 ? "warning" : "passed";
  const providers = jsonStringArray(summary, "providerIds");
  return gate(
    "model_provider",
    "model_provider",
    "Model provider smoke passed",
    required,
    status,
    failed > 0
      ? `${failed} model provider smoke failure${failed === 1 ? "" : "s"} found across ${smokeEvidence.length} receipt${smokeEvidence.length === 1 ? "" : "s"}.`
      : challengeRequired && challengeLivePassed === 0
        ? "Model provider smoke evidence is attached, but no challenge-bound live provider smoke receipt passed."
      : freshnessRequired && freshLivePassed === 0
        ? "Model provider smoke evidence is attached, but no fresh live provider smoke receipt passed inside the freshness window."
      : readyRequired && livePassed === 0
        ? "Model provider smoke evidence is attached, but no live provider smoke receipt passed."
      : readyRequired && warning > 0
        ? `${warning} model provider smoke warning${warning === 1 ? "" : "s"} must be repaired before provider readiness.`
      : freshnessRequired && stale > 0
        ? `${stale} model provider smoke receipt${stale === 1 ? "" : "s"} exceeded the freshness window; fresh live proof is present.`
      : warning > 0
        ? `${warning} model provider smoke warning${warning === 1 ? "" : "s"} need review before promotion.`
        : `${smokeEvidence.length} model provider smoke receipt${smokeEvidence.length === 1 ? "" : "s"} passed${providers.length > 0 ? ` for ${providers.join(", ")}` : ""}.`,
    smokeEvidence.map((item) => item.id),
    cleanObject({
      ...summary,
      requireModelProviderSmokeEvidence: policy.requireModelProviderSmokeEvidence === true,
      requireModelProviderSmokeReady: policy.requireModelProviderSmokeReady === true,
      requireModelProviderSmokeChallenge: challengeRequired,
      modelProviderSmokeMaxAgeMs: freshness.maxAgeMs
    })
  );
}

function realtimeProviderGate(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  return realtimeProviderGateFromEvidence(policy, evidence);
}

function realtimeProviderGateFromEvidence(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requireRealtimeProviderEvidence === true || policy.requireRealtimeProviderReady === true;
  const providerEvidence = evidence.filter(isRealtimeProviderConformanceEvidence);
  if (providerEvidence.length === 0) {
    return gate(
      "realtime_provider",
      "realtime_provider",
      "Realtime provider conformance passed",
      required,
      required ? "pending" : "waived",
      required
        ? "No realtime provider conformance evidence is attached."
        : "Realtime provider conformance evidence is not required by this release policy.",
      []
    );
  }

  const summary = releaseRealtimeProviderScorecard(providerEvidence);
  const failed = jsonNumber(summary, "failed") ?? 0;
  const warning = jsonNumber(summary, "warning") ?? 0;
  const failedGates = jsonNumber(summary, "failedGates") ?? 0;
  const warningGates = jsonNumber(summary, "warningGates") ?? 0;
  const readyRequired = policy.requireRealtimeProviderReady === true;
  const blockingFailures = failed + failedGates;
  const status: AgentReleaseGateStatus = blockingFailures > 0
    ? readyRequired ? "failed" : "warning"
    : warning + warningGates > 0 ? "warning" : "passed";
  const providers = jsonStringArray(summary, "providerIds");
  return gate(
    "realtime_provider",
    "realtime_provider",
    "Realtime provider conformance passed",
    required,
    status,
    blockingFailures > 0
      ? providerConformanceFailureSummary("Realtime", failed, failedGates, providerEvidence.length)
      : warning + warningGates > 0
        ? `${warning + warningGates} realtime provider conformance warning${warning + warningGates === 1 ? "" : "s"} need review before promotion.`
        : `${providerEvidence.length} realtime provider conformance record${providerEvidence.length === 1 ? "" : "s"} passed${providers.length > 0 ? ` for ${providers.join(", ")}` : ""}.`,
    providerEvidence.map((item) => item.id),
    cleanObject({
      ...summary,
      requireRealtimeProviderEvidence: policy.requireRealtimeProviderEvidence === true,
      requireRealtimeProviderReady: policy.requireRealtimeProviderReady === true
    })
  );
}

/**
 * Failure summary for a provider conformance gate. `failedRecords` counts evidence records that
 * failed; `failedGates` sums the conformance gates those records report as failed. They measure
 * different things (one failed record usually carries its own failed gates), so they are reported
 * side by side rather than added into one "failures" number.
 */
function providerConformanceFailureSummary(label: string, failedRecords: number, failedGates: number, records: number): string {
  return `${label} provider conformance failed: ${failedRecords} failed evidence record${failedRecords === 1 ? "" : "s"} and ${failedGates} failed gate${failedGates === 1 ? "" : "s"} across ${records} provider evidence record${records === 1 ? "" : "s"}.`;
}

function roboticsProviderGate(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requireRoboticsProviderEvidence === true || policy.requireRoboticsProviderReady === true;
  const providerEvidence = evidence.filter(isRoboticsProviderConformanceEvidence);
  if (providerEvidence.length === 0) {
    return gate(
      "robotics_provider",
      "robotics_provider",
      "Robotics provider conformance passed",
      required,
      required ? "pending" : "waived",
      required
        ? "No robotics provider conformance evidence is attached."
        : "Robotics provider conformance evidence is not required by this release policy.",
      []
    );
  }

  const summary = releaseRoboticsProviderScorecard(providerEvidence);
  const failed = jsonNumber(summary, "failed") ?? 0;
  const warning = jsonNumber(summary, "warning") ?? 0;
  const failedGates = jsonNumber(summary, "failedGates") ?? 0;
  const warningGates = jsonNumber(summary, "warningGates") ?? 0;
  const readyRequired = policy.requireRoboticsProviderReady === true;
  const blockingFailures = failed + failedGates;
  const status: AgentReleaseGateStatus = blockingFailures > 0
    ? readyRequired ? "failed" : "warning"
    : warning + warningGates > 0 ? "warning" : "passed";
  const providers = jsonStringArray(summary, "providerIds");
  return gate(
    "robotics_provider",
    "robotics_provider",
    "Robotics provider conformance passed",
    required,
    status,
    blockingFailures > 0
      ? providerConformanceFailureSummary("Robotics", failed, failedGates, providerEvidence.length)
      : warning + warningGates > 0
        ? `${warning + warningGates} robotics provider conformance warning${warning + warningGates === 1 ? "" : "s"} need review before promotion.`
        : `${providerEvidence.length} robotics provider conformance record${providerEvidence.length === 1 ? "" : "s"} passed${providers.length > 0 ? ` for ${providers.join(", ")}` : ""}.`,
    providerEvidence.map((item) => item.id),
    cleanObject({
      ...summary,
      requireRoboticsProviderEvidence: policy.requireRoboticsProviderEvidence === true,
      requireRoboticsProviderReady: policy.requireRoboticsProviderReady === true
    })
  );
}

function workflowRuntimeProviderGate(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requireWorkflowRuntimeProviderEvidence === true || policy.requireWorkflowRuntimeProviderReady === true;
  const providerEvidence = evidence.filter(isWorkflowRuntimeProviderConformanceEvidence);
  if (providerEvidence.length === 0) {
    return gate(
      "workflow_runtime_provider",
      "workflow_runtime_provider",
      "Workflow runtime provider conformance passed",
      required,
      required ? "pending" : "waived",
      required
        ? "No workflow runtime provider conformance evidence is attached."
        : "Workflow runtime provider conformance evidence is not required by this release policy.",
      []
    );
  }

  const summary = releaseWorkflowRuntimeProviderScorecard(providerEvidence);
  const failed = jsonNumber(summary, "failed") ?? 0;
  const warning = jsonNumber(summary, "warning") ?? 0;
  const failedGates = jsonNumber(summary, "failedGates") ?? 0;
  const warningGates = jsonNumber(summary, "warningGates") ?? 0;
  const readyRequired = policy.requireWorkflowRuntimeProviderReady === true;
  const blockingFailures = failed + failedGates;
  const status: AgentReleaseGateStatus = blockingFailures > 0
    ? readyRequired ? "failed" : "warning"
    : warning + warningGates > 0 ? "warning" : "passed";
  const providers = jsonStringArray(summary, "providerIds");
  return gate(
    "workflow_runtime_provider",
    "workflow_runtime_provider",
    "Workflow runtime provider conformance passed",
    required,
    status,
    blockingFailures > 0
      ? providerConformanceFailureSummary("Workflow runtime", failed, failedGates, providerEvidence.length)
      : warning + warningGates > 0
        ? `${warning + warningGates} workflow runtime provider conformance warning${warning + warningGates === 1 ? "" : "s"} need review before promotion.`
        : `${providerEvidence.length} workflow runtime provider conformance record${providerEvidence.length === 1 ? "" : "s"} passed${providers.length > 0 ? ` for ${providers.join(", ")}` : ""}.`,
    providerEvidence.map((item) => item.id),
    cleanObject({
      ...summary,
      requireWorkflowRuntimeProviderEvidence: policy.requireWorkflowRuntimeProviderEvidence === true,
      requireWorkflowRuntimeProviderReady: policy.requireWorkflowRuntimeProviderReady === true
    })
  );
}

function agentOrchestrationReceiptGate(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requireAgentOrchestrationReceiptEvidence === true || policy.requireAgentOrchestrationReceiptReady === true;
  const receiptEvidence = evidence.filter(isAgentOrchestrationReceiptEvidence);
  if (receiptEvidence.length === 0) {
    return gate(
      "agent_orchestration_receipt",
      "agent_orchestration_receipt",
      "Agent orchestration receipt ready",
      required,
      required ? "pending" : "waived",
      required
        ? "No agent orchestration receipt evidence is attached."
        : "Agent orchestration receipt evidence is not required by this release policy.",
      []
    );
  }

  const summary = releaseAgentOrchestrationReceiptScorecard(receiptEvidence);
  const blocked = jsonNumber(summary, "blockedReceipts") ?? 0;
  const needsReview = jsonNumber(summary, "needsReviewReceipts") ?? 0;
  const blockers = jsonNumber(summary, "blockers") ?? 0;
  const warningIssues = jsonNumber(summary, "warnings") ?? 0;
  const ready = jsonNumber(summary, "readyReceipts") ?? 0;
  const readyRequired = policy.requireAgentOrchestrationReceiptReady === true;
  const blockingFailures = blocked + blockers;
  const reviewFindings = needsReview + warningIssues;
  const status: AgentReleaseGateStatus = blockingFailures > 0
    ? required ? "failed" : "warning"
    : reviewFindings > 0
      ? readyRequired ? "failed" : "warning"
      : "passed";
  return gate(
    "agent_orchestration_receipt",
    "agent_orchestration_receipt",
    "Agent orchestration receipt ready",
    required,
    status,
    blockingFailures > 0
      ? `${blockingFailures} agent orchestration blocker${blockingFailures === 1 ? "" : "s"} remain across ${receiptEvidence.length} receipt${receiptEvidence.length === 1 ? "" : "s"}.`
      : reviewFindings > 0
        ? `${reviewFindings} agent orchestration review finding${reviewFindings === 1 ? "" : "s"} remain before promotion.`
        : `${ready} agent orchestration receipt${ready === 1 ? "" : "s"} ready for release.`,
    receiptEvidence.map((item) => item.id),
    cleanObject({
      ...summary,
      requireAgentOrchestrationReceiptEvidence: policy.requireAgentOrchestrationReceiptEvidence === true,
      requireAgentOrchestrationReceiptReady: policy.requireAgentOrchestrationReceiptReady === true
    })
  );
}

function delegatedWorkGate(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requireDelegatedWorkEvidence === true ||
    policy.requireDelegatedWorkReady === true ||
    policy.requireSubagentReplayComparisonEvidence === true ||
    policy.requireSubagentReplayComparisonNoRegression === true;
  const comparisonEvidence = evidence.filter(isSubagentReplayComparisonEvidence);
  const artifactEvidence = evidence.filter(isDelegatedWorkArtifactEvidence);
  if (comparisonEvidence.length === 0 && artifactEvidence.length === 0) {
    return gate(
      "delegated_work",
      "delegated_work",
      "Delegated work evidence passed",
      required,
      required ? "pending" : "waived",
      required
        ? "No delegated-work evidence is attached."
        : "Delegated-work evidence is not required by this release policy.",
      []
    );
  }

  const summary = releaseDelegatedWorkScorecard([...comparisonEvidence, ...artifactEvidence]);
  const failed = jsonNumber(summary, "failed") ?? 0;
  const regressed = jsonNumber(summary, "regressed") ?? 0;
  const criticalChanges = jsonNumber(summary, "criticalChanges") ?? 0;
  const warningChanges = jsonNumber(summary, "warningChanges") ?? 0;
  const blockedArtifacts = jsonNumber(summary, "blockedArtifacts") ?? 0;
  const reviewArtifacts = jsonNumber(summary, "reviewArtifacts") ?? 0;
  const noRegressionRequired = policy.requireDelegatedWorkReady === true || policy.requireSubagentReplayComparisonNoRegression === true;
  const blockers = failed + regressed + criticalChanges + blockedArtifacts;
  const status: AgentReleaseGateStatus = blockers > 0
    ? noRegressionRequired ? "failed" : "warning"
    : warningChanges + reviewArtifacts > 0 ? "warning" : "passed";
  return gate(
    "delegated_work",
    "delegated_work",
    "Delegated work evidence passed",
    required,
    status,
    blockers > 0
      ? `${blockers} delegated-work blocker${blockers === 1 ? "" : "s"} found across ${comparisonEvidence.length} replay comparison${comparisonEvidence.length === 1 ? "" : "s"} and ${artifactEvidence.length} artifact receipt${artifactEvidence.length === 1 ? "" : "s"}.`
      : warningChanges + reviewArtifacts > 0
        ? `${warningChanges + reviewArtifacts} delegated-work warning${warningChanges + reviewArtifacts === 1 ? "" : "s"} need review before promotion.`
        : `${comparisonEvidence.length} delegated-work replay comparison${comparisonEvidence.length === 1 ? "" : "s"} and ${artifactEvidence.length} delegated-work artifact receipt${artifactEvidence.length === 1 ? "" : "s"} passed.`,
    [...comparisonEvidence, ...artifactEvidence].map((item) => item.id),
    cleanObject({
      ...summary,
      requireDelegatedWorkEvidence: policy.requireDelegatedWorkEvidence === true,
      requireDelegatedWorkReady: policy.requireDelegatedWorkReady === true,
      requireSubagentReplayComparisonEvidence: policy.requireSubagentReplayComparisonEvidence === true,
      requireSubagentReplayComparisonNoRegression: noRegressionRequired
    })
  );
}

function sharedMemoryLeaseLearningGate(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requireSharedMemoryLeaseLearningEvidence === true || policy.requireSharedMemoryLeaseLearningApplied === true;
  const proofEvidence = evidence.filter(isSharedMemoryLeaseLearningProofEvidence);
  if (proofEvidence.length === 0) {
    return gate(
      "shared_memory_lease_learning",
      "shared_memory_lease_learning",
      "Shared-memory lease learning adopted",
      required,
      required ? "pending" : "waived",
      required
        ? "No shared-memory lease learning proof evidence is attached."
        : "Shared-memory lease learning proof is not required by this release policy.",
      []
    );
  }

  const summary = releaseSharedMemoryLeaseLearningScorecard(proofEvidence);
  const blocked = jsonNumber(summary, "blockedProofs") ?? 0;
  const review = jsonNumber(summary, "reviewProofs") ?? 0;
  const pending = jsonNumber(summary, "pendingReviews") ?? 0;
  const approved = jsonNumber(summary, "approvedReviews") ?? 0;
  const highRisk = jsonNumber(summary, "highRiskReviews") ?? 0;
  const missingActions = jsonNumber(summary, "missingActions") ?? 0;
  const scopeMismatches = jsonNumber(summary, "scopeMismatches") ?? 0;
  const ready = jsonNumber(summary, "readyProofs") ?? 0;
  const appliedRequired = policy.requireSharedMemoryLeaseLearningApplied === true;
  const blockingSignals = blocked + pending + approved + highRisk + missingActions + scopeMismatches;
  const status: AgentReleaseGateStatus = blockingSignals > 0 || (appliedRequired && ready === 0)
    ? appliedRequired ? "failed" : "warning"
    : review > 0 ? "warning" : "passed";
  return gate(
    "shared_memory_lease_learning",
    "shared_memory_lease_learning",
    "Shared-memory lease learning adopted",
    required,
    status,
    blockingSignals > 0
      ? `${blockingSignals} shared-memory lease learning adoption signal${blockingSignals === 1 ? "" : "s"} need review before promotion.`
      : appliedRequired && ready === 0
        ? "Shared-memory lease learning proof is attached, but no ready adoption packet passed."
        : review > 0
          ? `${review} shared-memory lease learning proof packet${review === 1 ? "" : "s"} need review.`
          : `${ready} shared-memory lease learning proof packet${ready === 1 ? "" : "s"} ready for release.`,
    proofEvidence.map((item) => item.id),
    cleanObject({
      ...summary,
      requireSharedMemoryLeaseLearningEvidence: policy.requireSharedMemoryLeaseLearningEvidence === true,
      requireSharedMemoryLeaseLearningApplied: appliedRequired
    })
  );
}

function frameworkCheckGate(policy: AgentReleasePolicy, result: FrameworkBundleCheckResult | undefined): AgentReleaseGate {
  const required = policy.requireFrameworkCheck === true;
  if (result === undefined) {
    return gate(
      "framework_check",
      "framework_check",
      "Framework bundle conformance passed",
      required,
      required ? "pending" : "warning",
      "No framework bundle check result is attached.",
      []
    );
  }
  return gate(
    "framework_check",
    "framework_check",
    "Framework bundle conformance passed",
    required,
    result.passed ? "passed" : "failed",
    result.passed
      ? `Framework bundle ${frameworkCheckBundleLabel(result)} passed across ${result.files} file${result.files === 1 ? "" : "s"}.`
      : `Framework bundle ${frameworkCheckBundleLabel(result)} failed with ${result.errors} error${result.errors === 1 ? "" : "s"} and ${result.warnings} warning${result.warnings === 1 ? "" : "s"}.`,
    [frameworkCheckEvidenceId(result)],
    {
      files: result.files,
      errors: result.errors,
      warnings: result.warnings,
      counts: toJsonValue(result.counts) as JsonObject,
      ...(result.manifest !== undefined ? { manifestId: result.manifest.id } : {})
    }
  );
}

function sdkConformanceGate(policy: AgentReleasePolicy, reports: readonly OmegaSdkConformanceReport[]): AgentReleaseGate {
  const required = policy.requireSdkConformance === true;
  if (reports.length === 0) {
    return gate(
      "sdk_conformance",
      "sdk_conformance",
      "Generated SDK conformance passed",
      required,
      required ? "pending" : "waived",
      required
        ? "No generated SDK conformance report is attached."
        : "Generated SDK conformance evidence is not required by this release policy.",
      []
    );
  }
  const failed = reports.filter((report) =>
    report.status !== "passed" ||
    report.issues.length > 0 ||
    report.languageReports.some((language) => !language.passed)
  );
  const languages = uniqueStrings(reports.flatMap((report) => report.languageReports.map((language) => language.language)));
  const fixtureCount = reports.reduce((sum, report) => sum + report.fixtureCount, 0);
  return gate(
    "sdk_conformance",
    "sdk_conformance",
    "Generated SDK conformance passed",
    required,
    failed.length > 0 ? "failed" : "passed",
    failed.length === 0
      ? `${reports.length} generated SDK conformance report${reports.length === 1 ? "" : "s"} passed across ${languages.join(", ") || "no languages"}.`
      : `${failed.length} generated SDK conformance report${failed.length === 1 ? "" : "s"} failed or had incomplete evidence.`,
    reports.map((report) => sdkConformanceReportEvidenceId(report)),
    cleanObject({
      reports: reports.length,
      failed: failed.length,
      languages,
      fixtureCount,
      required
    })
  );
}

function portableConformanceGate(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requirePortableConformanceEvidence === true || policy.requirePortableConformanceReady === true;
  const portableEvidence = evidence.filter(isPortableConformanceEvidence);
  if (portableEvidence.length === 0) {
    return gate(
      "portable_conformance",
      "portable_conformance",
      "Portable common layer conformance passed",
      required,
      required ? "pending" : "waived",
      required
        ? "No portable common layer conformance evidence is attached."
        : "Portable common layer conformance evidence is not required by this release policy.",
      []
    );
  }

  const summary = releasePortableConformanceScorecard(portableEvidence);
  const failed = jsonNumber(summary, "failed") ?? 0;
  const failedCells = jsonNumber(summary, "failedCells") ?? 0;
  const failedChecks = jsonNumber(summary, "failedChecks") ?? 0;
  const warnings = jsonNumber(summary, "warning") ?? 0;
  const warningChecks = jsonNumber(summary, "warningChecks") ?? 0;
  const readyRequired = policy.requirePortableConformanceReady === true;
  const blockingFailures = failed + failedCells + failedChecks;
  const status: AgentReleaseGateStatus = blockingFailures > 0
    ? readyRequired ? "failed" : "warning"
    : warnings + warningChecks > 0 ? "warning" : "passed";
  const families = jsonStringArray(summary, "families");
  return gate(
    "portable_conformance",
    "portable_conformance",
    "Portable common layer conformance passed",
    required,
    status,
    blockingFailures > 0
      ? `${blockingFailures} portable conformance failure${blockingFailures === 1 ? "" : "s"} found across ${portableEvidence.length} matrix receipt${portableEvidence.length === 1 ? "" : "s"}.`
      : warnings + warningChecks > 0
        ? `${warnings + warningChecks} portable conformance warning${warnings + warningChecks === 1 ? "" : "s"} need review before promotion.`
        : `${portableEvidence.length} portable conformance matrix receipt${portableEvidence.length === 1 ? "" : "s"} passed${families.length > 0 ? ` across ${families.join(", ")}` : ""}.`,
    portableEvidence.map((item) => item.id),
    cleanObject({
      ...summary,
      requirePortableConformanceEvidence: policy.requirePortableConformanceEvidence === true,
      requirePortableConformanceReady: policy.requirePortableConformanceReady === true
    })
  );
}

function deploymentGate(policy: AgentReleasePolicy, targets: readonly AgentDeploymentTarget[]): AgentReleaseGate {
  const required = policy.requireDeploymentTarget === true || policy.requireDeploymentReady === true;
  if (targets.length === 0) {
    return gate(
      "deployment",
      "deployment",
      "Deployment target ready",
      required,
      required ? "pending" : "warning",
      "No deployment target is attached.",
      []
    );
  }
  const failed = targets.filter((target) => target.status === "failed" || (policy.requireDeploymentReady === true && target.status !== "ready"));
  const degraded = targets.filter((target) => target.status === "degraded");
  const status: AgentReleaseGateStatus = failed.length > 0 ? "failed" : degraded.length > 0 ? "warning" : "passed";
  return gate(
    "deployment",
    "deployment",
    "Deployment target ready",
    required,
    status,
    status === "passed"
      ? `${targets.length} deployment target${targets.length === 1 ? "" : "s"} ready.`
      : `${failed.length || degraded.length} deployment target${(failed.length || degraded.length) === 1 ? "" : "s"} need review.`,
    targets.map((target) => deploymentTargetEvidenceId(target)),
    {
      targets: targets.map((target) => cleanObject({
        id: target.id,
        kind: target.kind,
        status: target.status,
        environment: target.environment,
        endpoint: target.endpoint,
        adapter: target.adapter
      }))
    }
  );
}

function simulationGate(policy: AgentReleasePolicy, results: readonly SimulationResult[]): AgentReleaseGate {
  const required = policy.requireSimulationPass === true;
  if (results.length === 0) {
    return gate("simulation", "simulation", "Simulation scenarios passed", required, required ? "pending" : "warning", "No simulation result is attached.", []);
  }
  const failed = results.filter((result) => !result.passed);
  return gate(
    "simulation",
    "simulation",
    "Simulation scenarios passed",
    required,
    failed.length > 0 ? "failed" : "passed",
    failed.length > 0 ? `${failed.length} simulation scenario${failed.length === 1 ? "" : "s"} failed.` : `${results.length} simulation scenario${results.length === 1 ? "" : "s"} passed.`,
    results.map((result) => `sim_${result.id}`),
    { score: average(results.map((result) => result.score)) }
  );
}

function optimizationGate(
  policy: AgentReleasePolicy,
  result: AgentOptimizationResult | undefined,
  workflowResult: WorkflowOptimizationResult | undefined
): AgentReleaseGate {
  const required =
    policy.requireOptimizationEvidence === true ||
    policy.requireOptimizationAccepted === true ||
    policy.requireWorkflowOptimizationEvidence === true ||
    policy.requireWorkflowOptimizationAccepted === true;
  const runs = [
    ...(result !== undefined ? [{
      id: `opt_${result.id}`,
      accepted: result.accepted,
      passed: result.selected.passed,
      selectedCandidateId: result.selected.candidate.id,
      selectedScore: result.selected.score,
      kind: "agent"
    }] : []),
    ...(workflowResult !== undefined ? [{
      id: `workflow_opt_${workflowResult.id}`,
      accepted: workflowResult.accepted,
      passed: workflowResult.selected.passed,
      selectedCandidateId: workflowResult.selected.candidate.id,
      selectedScore: workflowResult.selected.score,
      selectedWorkflowId: workflowResult.selected.candidate.workflow.id,
      kind: "workflow"
    }] : [])
  ];
  if (runs.length === 0) {
    return gate("optimization", "optimization", "Optimization evidence reviewed", required, required ? "pending" : "warning", "No agent or workflow optimization result is attached.", []);
  }
  const missingRequiredWorkflowOptimization =
    (policy.requireWorkflowOptimizationEvidence === true || policy.requireWorkflowOptimizationAccepted === true) &&
    !runs.some((run) => run.kind === "workflow");
  const failed = runs.filter((run) => (
    !run.passed ||
    (policy.requireOptimizationAccepted === true && !run.accepted) ||
    (run.kind === "workflow" && policy.requireWorkflowOptimizationAccepted === true && !run.accepted)
  ));
  const passed = failed.length === 0 && !missingRequiredWorkflowOptimization;
  return gate(
    "optimization",
    "optimization",
    "Optimization evidence reviewed",
    required,
    failed.length > 0 ? "failed" : missingRequiredWorkflowOptimization ? "pending" : "passed",
    failed.length === 0 && !missingRequiredWorkflowOptimization
      ? `${runs.length} optimization run${runs.length === 1 ? "" : "s"} reviewed across agent/workflow evidence.`
      : missingRequiredWorkflowOptimization
        ? "Agent optimization evidence is attached, but required workflow/team optimization evidence is missing."
      : `${failed.length} optimization run${failed.length === 1 ? "" : "s"} failed release policy.`,
    runs.map((run) => run.id),
    {
      runs: runs.map((run) => cleanObject({
        kind: run.kind,
        accepted: run.accepted,
        passed: run.passed,
        selectedCandidateId: run.selectedCandidateId,
        selectedWorkflowId: run.selectedWorkflowId,
        selectedScore: run.selectedScore
      })),
      agentRuns: runs.filter((run) => run.kind === "agent").length,
      workflowRuns: runs.filter((run) => run.kind === "workflow").length,
      requireWorkflowOptimizationEvidence: policy.requireWorkflowOptimizationEvidence === true,
      requireWorkflowOptimizationAccepted: policy.requireWorkflowOptimizationAccepted === true
    }
  );
}

function modelRoutePolicyGate(policy: AgentReleasePolicy, input: AgentReleaseCreateInput): AgentReleaseGate {
  return modelRoutePolicyGateFromEvidence(policy, modelRoutePolicyEvidenceFromInput(input));
}

function modelRoutePolicyGateFromEvidence(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requireModelRoutePolicyEvidence === true;
  const routeEvidence = evidence.filter((item) => item.kind === "model_route_policy");
  if (routeEvidence.length === 0) {
    return gate(
      "model_route_policy",
      "model_route_policy",
      "Model route policy evidence reviewed",
      required,
      required ? "pending" : "waived",
      required
        ? "No accepted or promoted model route policy is attached."
        : "Model route policy evidence is not required by this release policy.",
      []
    );
  }
  const failed = routeEvidence.filter((item) => item.passed === false);
  const policyIds = uniqueStrings(routeEvidence
    .map((item) => item.metadata?.policyId)
    .filter((value): value is string => typeof value === "string"));
  const routerIds = uniqueStrings(routeEvidence
    .map((item) => item.metadata?.routerId)
    .filter((value): value is string => typeof value === "string"));
  const confidenceValues = routeEvidence
    .map((item) => item.metadata?.confidence)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const fallbackRateValues = routeEvidence
    .map((item) => item.metadata?.fallbackRate)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return gate(
    "model_route_policy",
    "model_route_policy",
    "Model route policy evidence reviewed",
    required,
    failed.length > 0 ? (required ? "failed" : "warning") : "passed",
    failed.length === 0
      ? `${routeEvidence.length} model route polic${routeEvidence.length === 1 ? "y" : "ies"} attached across ${routerIds.length} router${routerIds.length === 1 ? "" : "s"}.`
      : `${failed.length} model route polic${failed.length === 1 ? "y is" : "ies are"} not accepted for release.`,
    routeEvidence.map((item) => item.id),
    cleanObject({
      policies: routeEvidence.length,
      policyIds,
      routerIds,
      accepted: routeEvidence.filter((item) => item.status === "accepted").length,
      promoted: routeEvidence.filter((item) => item.status === "promoted").length,
      failed: failed.length,
      averageConfidence: confidenceValues.length > 0 ? average(confidenceValues) : undefined,
      averageFallbackRate: fallbackRateValues.length > 0 ? average(fallbackRateValues) : undefined,
      routedCalls: routeEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "routedCalls"), 0),
      routePriorities: routeEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "routePriorityCount"), 0),
      required
    })
  );
}

function appProofPromotionDeltaGate(
  policy: AgentReleasePolicy,
  deltas: readonly AgentReleaseAppProofPromotionDelta[]
): AgentReleaseGate {
  return appProofPromotionDeltaGateFromEvidence(policy, deltas.map(appProofPromotionDeltaEvidence));
}

function appProofPromotionDeltaGateFromEvidence(
  policy: AgentReleasePolicy,
  evidence: readonly AgentReleaseEvidence[]
): AgentReleaseGate {
  const required = policy.requireAppProofPromotionDelta === true || policy.requireAppProofPromotionNoRegression === true;
  const deltaEvidence = evidence.filter((item) => item.kind === "app_proof_promotion_delta");
  if (deltaEvidence.length === 0) {
    return gate(
      "app_proof_promotion_delta",
      "app_proof_promotion_delta",
      "App proof promotion delta reviewed",
      required,
      required ? "pending" : "waived",
      required
        ? "No app proof promotion delta is attached."
        : "App proof promotion delta is not required by this release policy.",
      []
    );
  }
  const latest = latestAppProofPromotionDeltaEvidence(deltaEvidence);
  const deltaStatus = latest.status;
  const regressions = numericMetadata(latest.metadata, "regressions");
  const criticalRegressions = numericMetadata(latest.metadata, "criticalRegressions");
  const status: AgentReleaseGateStatus = deltaStatus === "missing_candidate"
    ? required ? "failed" : "warning"
    : deltaStatus === "missing_baseline"
      ? required ? "pending" : "warning"
      : regressions > 0
        ? policy.requireAppProofPromotionNoRegression === true ? "failed" : "warning"
        : "passed";
  const targetEnvironment = typeof latest.metadata?.targetEnvironment === "string"
    ? latest.metadata.targetEnvironment
    : undefined;
  const summary = deltaStatus === "missing_candidate"
    ? "Candidate release has no saved app proof bundle to compare."
    : deltaStatus === "missing_baseline"
      ? `No promoted app proof baseline exists${targetEnvironment !== undefined ? ` for ${targetEnvironment}` : ""}.`
      : regressions > 0
        ? `${regressions} app proof promotion regression${regressions === 1 ? "" : "s"} detected, including ${criticalRegressions} critical.`
        : "App proof promotion delta has no regressions.";
  return gate(
    "app_proof_promotion_delta",
    "app_proof_promotion_delta",
    "App proof promotion delta reviewed",
    required,
    status,
    summary,
    deltaEvidence.map((item) => item.id),
    cleanObject({
      targetEnvironment,
      status: deltaStatus,
      deltas: deltaEvidence.length,
      comparisonId: latest.metadata?.comparisonId,
      comparisonStatus: latest.metadata?.comparisonStatus,
      candidateReleaseId: latest.metadata?.candidateReleaseId,
      candidateRecordId: latest.metadata?.candidateRecordId,
      candidateBundleId: latest.metadata?.candidateBundleId,
      baselineReleaseId: latest.metadata?.baselineReleaseId,
      baselineRecordId: latest.metadata?.baselineRecordId,
      baselineBundleId: latest.metadata?.baselineBundleId,
      improvements: numericMetadata(latest.metadata, "improvements"),
      regressions,
      criticalRegressions,
      requireNoRegression: policy.requireAppProofPromotionNoRegression === true,
      required
    })
  );
}

function workflowRoomProofRepairExecutionGate(
  policy: AgentReleasePolicy,
  evidence: readonly AgentReleaseEvidence[]
): AgentReleaseGate {
  const required = policy.requireWorkflowRoomProofRepairExecutionEvidence === true;
  const executionEvidence = evidence.filter((item) => item.kind === "workflow_room_proof_repair_execution");
  if (executionEvidence.length === 0) {
    return gate(
      "workflow_room_proof_repair_execution",
      "workflow_room_proof_repair_execution",
      "Workflow-room proof repair execution closed",
      required,
      required ? "pending" : "waived",
      required
        ? "No workflow-room proof repair execution receipt is attached."
        : "Workflow-room proof repair execution evidence is not required by this release policy.",
      []
    );
  }
  const blocked = executionEvidence.filter((item) => item.passed === false || item.status === "blocked");
  const review = executionEvidence.filter((item) => item.status === "review");
  const ready = executionEvidence.filter((item) => item.status === "ready" && item.passed !== false);
  const repairedTargets = executionEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "repairedTargets"), 0);
  const recheckedTargets = executionEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "recheckedTargets"), 0);
  const blockedTargets = executionEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "blockedTargets"), 0);
  const skippedTargets = executionEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "skippedTargets"), 0);
  const blockers = executionEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "blockers"), 0);
  const status: AgentReleaseGateStatus = blocked.length > 0 || blockers > 0 || blockedTargets > 0
    ? required ? "failed" : "warning"
    : review.length > 0 || skippedTargets > 0
      ? "warning"
      : "passed";
  const summary = blocked.length > 0 || blockers > 0 || blockedTargets > 0
    ? `${blocked.length || blockedTargets || blockers} workflow-room proof repair execution${(blocked.length || blockedTargets || blockers) === 1 ? "" : "s"} remain blocked.`
    : review.length > 0 || skippedTargets > 0
      ? `${review.length || skippedTargets} workflow-room proof repair execution${(review.length || skippedTargets) === 1 ? "" : "s"} need reviewer follow-up before promotion.`
      : `${ready.length} workflow-room proof repair execution${ready.length === 1 ? "" : "s"} closed with ${repairedTargets} repaired and ${recheckedTargets} rechecked target${repairedTargets + recheckedTargets === 1 ? "" : "s"}.`;
  return gate(
    "workflow_room_proof_repair_execution",
    "workflow_room_proof_repair_execution",
    "Workflow-room proof repair execution closed",
    required,
    status,
    summary,
    executionEvidence.map((item) => item.id),
    cleanObject({
      executions: executionEvidence.length,
      ready: ready.length,
      review: review.length,
      blocked: blocked.length,
      repairedTargets,
      recheckedTargets,
      blockedTargets,
      skippedTargets,
      blockers,
      required
    })
  );
}

function shipCockpitRouteDispatchGate(
  policy: AgentReleasePolicy,
  evidence: readonly AgentReleaseEvidence[]
): AgentReleaseGate {
  const required = policy.requireShipCockpitRouteDispatchEvidence === true;
  const dispatchEvidence = evidence.filter((item) => item.kind === "ship_cockpit_route_dispatch");
  if (dispatchEvidence.length === 0) {
    return gate(
      "ship_cockpit_route_dispatch",
      "ship_cockpit_route_dispatch",
      "Ship cockpit route dispatch closed",
      required,
      required ? "pending" : "waived",
      required
        ? "No Ship cockpit route dispatch receipt is attached."
        : "Ship cockpit route dispatch evidence is not required by this release policy.",
      []
    );
  }
  const closed = dispatchEvidence.filter((item) => item.status === "closed" && item.passed !== false);
  const escalated = dispatchEvidence.filter((item) => item.status === "escalated" || item.passed === false);
  const blockers = dispatchEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "blockerCount"), 0);
  const avgClosureLatencyMs = averageDefined(dispatchEvidence.map((item) => jsonNumber(item.metadata ?? {}, "closureLatencyMs")));
  const status: AgentReleaseGateStatus = escalated.length > 0 || blockers > 0
    ? required ? "failed" : "warning"
    : "passed";
  const summary = escalated.length > 0 || blockers > 0
    ? `${escalated.length || blockers} Ship cockpit route dispatch${(escalated.length || blockers) === 1 ? "" : "es"} escalated before release.`
    : `${closed.length} Ship cockpit route dispatch${closed.length === 1 ? "" : "es"} closed through owning command${avgClosureLatencyMs !== undefined ? `; avg closure ${Math.round(avgClosureLatencyMs)}ms` : ""}.`;
  return gate(
    "ship_cockpit_route_dispatch",
    "ship_cockpit_route_dispatch",
    "Ship cockpit route dispatch closed",
    required,
    status,
    summary,
    dispatchEvidence.map((item) => item.id),
    cleanObject({
      dispatches: dispatchEvidence.length,
      closed: closed.length,
      escalated: escalated.length,
      blockers,
      avgClosureLatencyMs: avgClosureLatencyMs !== undefined ? Math.round(avgClosureLatencyMs) : undefined,
      actions: uniqueDefinedStrings(dispatchEvidence.map((item) => jsonString(item.metadata ?? {}, "action"))),
      owners: uniqueDefinedStrings(dispatchEvidence.map((item) => jsonString(item.metadata ?? {}, "owner"))),
      required
    })
  );
}

function launchEvidenceCommandCenterGate(
  policy: AgentReleasePolicy,
  evidence: readonly AgentReleaseEvidence[]
): AgentReleaseGate {
  const required = policy.requireLaunchEvidenceCommandCenterEvidence === true ||
    policy.requireLaunchEvidenceCommandCenterReady === true;
  const requireReady = policy.requireLaunchEvidenceCommandCenterReady === true;
  const commandEvidence = evidence.filter(isLaunchEvidenceCommandCenterEvidence);
  if (commandEvidence.length === 0) {
    return gate(
      "launch_evidence_command_center",
      "launch_evidence_command_center",
      "Launch evidence command center ready",
      required,
      required ? "pending" : "waived",
      required
        ? "No launch evidence command center proof is attached."
        : "Launch evidence command center evidence is not required by this release policy.",
      []
    );
  }
  const blocked = commandEvidence.filter((item) =>
    item.status === "blocked" ||
    item.passed === false ||
    numericMetadata(item.metadata, "blockedLanes") > 0 ||
    numericMetadata(item.metadata, "failedProofReceipts") > 0
  );
  const needsEvidence = commandEvidence.filter((item) =>
    item.status === "needs_evidence" ||
    item.status === "warning" ||
    numericMetadata(item.metadata, "warningLanes") > 0 ||
    numericMetadata(item.metadata, "warningProofReceipts") > 0
  );
  const ready = commandEvidence.filter((item) => item.status === "ready" && item.passed === true);
  const readiness = averageDefined(commandEvidence.map((item) => jsonNumber(item.metadata ?? {}, "readiness")));
  const status: AgentReleaseGateStatus = blocked.length > 0
    ? required ? "failed" : "warning"
    : requireReady && ready.length === 0
      ? required ? "failed" : "warning"
      : needsEvidence.length > 0
        ? "warning"
        : "passed";
  const summary = blocked.length > 0
    ? `${blocked.length} launch evidence command center proof${blocked.length === 1 ? "" : "s"} blocked release review.`
    : requireReady && ready.length === 0
      ? "Launch evidence command center proof is attached but not ready."
      : needsEvidence.length > 0
        ? `${needsEvidence.length} launch evidence command center proof${needsEvidence.length === 1 ? "" : "s"} need review.`
        : `${ready.length} launch evidence command center proof${ready.length === 1 ? "" : "s"} ready${readiness !== undefined ? ` at ${Math.round(readiness)} readiness` : ""}.`;
  return gate(
    "launch_evidence_command_center",
    "launch_evidence_command_center",
    "Launch evidence command center ready",
    required,
    status,
    summary,
    commandEvidence.map((item) => item.id),
    cleanObject({
      commandCenters: commandEvidence.length,
      ready: ready.length,
      needsEvidence: needsEvidence.length,
      blocked: blocked.length,
      readiness: readiness !== undefined ? roundMetric(readiness) : undefined,
      proofReceipts: commandEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "proofReceipts"), 0),
      releaseGates: commandEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "releaseGates"), 0),
      runtimeEvents: commandEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "runEvents"), 0),
      learningDecisions: commandEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "learningDecisions"), 0),
      reviewPackets: commandEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "reviewPackets"), 0),
      blockedLanes: commandEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "blockedLanes"), 0),
      warningLanes: commandEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "warningLanes"), 0),
      routes: uniqueDefinedStrings(commandEvidence.map((item) => jsonString(item.metadata ?? {}, "route"))),
      required,
      requireReady
    })
  );
}

function communicationProfileGate(policy: AgentReleasePolicy, input: AgentReleaseCreateInput): AgentReleaseGate {
  return communicationProfileGateFromEvidence(policy, workflowCommunicationProfileEvidenceFromInput(input));
}

function communicationProfileGateFromEvidence(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requireWorkflowCommunicationProfileEvidence === true;
  const communicationEvidence = evidence.filter((item) => item.kind === "workflow_communication_profile");
  if (communicationEvidence.length === 0) {
    return gate(
      "communication_profile",
      "communication_profile",
      "Workflow communication profile evidence reviewed",
      required,
      required ? "pending" : "waived",
      required
        ? "No workflow communication profile or adaptive communication evidence is attached."
        : "Workflow communication profile evidence is not required by this release policy.",
      []
    );
  }
  const profileIds = uniqueStrings(communicationEvidence
    .map((item) => item.metadata?.profileId)
    .filter((value): value is string => typeof value === "string"));
  const failed = communicationEvidence.filter((item) => item.passed === false);
  return gate(
    "communication_profile",
    "communication_profile",
    "Workflow communication profile evidence reviewed",
    required,
    failed.length > 0 ? "failed" : "passed",
    failed.length === 0
      ? `${communicationEvidence.length} workflow communication profile evidence record${communicationEvidence.length === 1 ? "" : "s"} attached.`
      : `${failed.length} workflow communication profile evidence record${failed.length === 1 ? "" : "s"} failed release policy.`,
    communicationEvidence.map((item) => item.id),
    cleanObject({
      profiles: communicationEvidence.length,
      profileIds,
      recommendations: communicationEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "recommendations"), 0),
      evidenceItems: communicationEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "evidenceCount"), 0),
      required
    })
  );
}

function communicationPolicyGate(policy: AgentReleasePolicy, input: AgentReleaseCreateInput): AgentReleaseGate {
  return communicationPolicyGateFromEvidence(policy, workflowCommunicationPolicyEvidenceFromInput(input));
}

function communicationPolicyGateFromEvidence(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requireWorkflowCommunicationPolicyEvidence === true;
  const communicationEvidence = evidence.filter((item) => item.kind === "workflow_communication_policy");
  if (communicationEvidence.length === 0) {
    return gate(
      "communication_policy",
      "communication_policy",
      "Workflow communication policy evidence reviewed",
      required,
      required ? "pending" : "waived",
      required
        ? "No accepted or promoted workflow communication policy is attached."
        : "Workflow communication policy evidence is not required by this release policy.",
      []
    );
  }
  const failed = communicationEvidence.filter((item) => item.passed === false);
  const policyIds = uniqueStrings(communicationEvidence
    .map((item) => item.metadata?.policyId)
    .filter((value): value is string => typeof value === "string"));
  return gate(
    "communication_policy",
    "communication_policy",
    "Workflow communication policy evidence reviewed",
    required,
    failed.length > 0 ? "failed" : "passed",
    failed.length === 0
      ? `${communicationEvidence.length} workflow communication polic${communicationEvidence.length === 1 ? "y" : "ies"} attached.`
      : `${failed.length} workflow communication polic${failed.length === 1 ? "y is" : "ies are"} not accepted for release.`,
    communicationEvidence.map((item) => item.id),
    cleanObject({
      policies: communicationEvidence.length,
      policyIds,
      accepted: communicationEvidence.filter((item) => item.status === "accepted").length,
      promoted: communicationEvidence.filter((item) => item.status === "promoted").length,
      failed: failed.length,
      required
    })
  );
}

function a2aTrustGate(policy: AgentReleasePolicy, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  const required = policy.requireA2ATrustEvidence === true || policy.requireA2ATrustReady === true;
  const trustEvidence = evidence.filter((item) => item.kind === "a2a_trust_rotation_alert_dispatch");
  if (trustEvidence.length === 0) {
    return gate(
      "a2a_trust",
      "a2a_trust",
      "Agent-to-agent trust dispatch evidence reviewed",
      required,
      required ? "pending" : "waived",
      required
        ? "No agent-to-agent trust dispatch evidence is attached."
        : "Agent-to-agent trust dispatch evidence is not required by this release policy.",
      []
    );
  }
  const failed = trustEvidence.filter((item) => item.passed === false);
  const attempts = trustEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "attempts"), 0);
  const failedRecords = trustEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "failedRecords"), 0);
  const skippedRecords = trustEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "skippedRecords"), 0);
  const criticalRecords = trustEvidence.reduce((sum, item) => sum + numericMetadata(item.metadata, "criticalRecords"), 0);
  const peerIds = uniqueStrings(trustEvidence.flatMap((item) => jsonStringArray(item.metadata ?? {}, "peerIds")));
  const releaseIds = uniqueStrings(trustEvidence.flatMap((item) => jsonStringArray(item.metadata ?? {}, "releaseIds")));
  return gate(
    "a2a_trust",
    "a2a_trust",
    "Agent-to-agent trust dispatch evidence reviewed",
    required,
    failed.length > 0 ? required ? "failed" : "warning" : "passed",
    failed.length === 0
      ? `${trustEvidence.length} agent-to-agent trust dispatch evidence record${trustEvidence.length === 1 ? "" : "s"} ready across ${peerIds.length} peer${peerIds.length === 1 ? "" : "s"}.`
      : `Agent-to-agent trust dispatch evidence has ${failedRecords + skippedRecords} failed or skipped attempt${failedRecords + skippedRecords === 1 ? "" : "s"} and ${criticalRecords} critical trust alert${criticalRecords === 1 ? "" : "s"}.`,
    trustEvidence.map((item) => item.id),
    cleanObject({
      dispatches: trustEvidence.length,
      attempts,
      failedRecords,
      skippedRecords,
      criticalRecords,
      peerIds,
      releaseIds,
      required,
      requireReady: policy.requireA2ATrustReady === true
    })
  );
}

function a2aTrustRecoveryGate(
  policy: AgentReleasePolicy,
  evidence: readonly AgentReleaseEvidence[],
  evaluatedAt: string
): AgentReleaseGate {
  const requireClosure = policy.requireA2ATrustRecoveryClosure === true || policy.requireA2ATrustRecoveryRehearsal === true;
  const requireRehearsal = policy.requireA2ATrustRecoveryRehearsal === true;
  const requireFreshness = policy.requireA2ATrustRecoveryFreshness === true;
  const requireNoDrift = policy.requireA2ATrustRecoveryNoDrift === true;
  const required = requireClosure || requireRehearsal || requireFreshness || requireNoDrift;
  const recoveryEvidence = evidence.filter((item) => item.kind === "a2a_trust_remediation_recovery");
  const rehearsalEvidence = evidence.filter((item) => item.kind === "a2a_trust_remediation_rehearsal");
  const trustEvidence = evidence.filter((item) => item.kind === "a2a_trust_rotation_alert_dispatch");
  const evidenceIds = [
    ...recoveryEvidence.map((item) => item.id),
    ...rehearsalEvidence.map((item) => item.id)
  ];
  if (recoveryEvidence.length === 0 && rehearsalEvidence.length === 0) {
    return gate(
      "a2a_trust_recovery",
      "a2a_trust_recovery",
      "Agent-to-agent trust recovery closure rehearsed",
      required,
      required ? "pending" : "waived",
      required
        ? "No agent-to-agent trust recovery closure evidence is attached."
        : "Agent-to-agent trust recovery closure is not required by this release policy.",
      [],
      cleanObject({ required, requireClosure, requireRehearsal, requireFreshness, requireNoDrift })
    );
  }
  const readyRecoveries = recoveryEvidence.filter((item) => item.passed === true);
  const failedRecoveries = recoveryEvidence.filter((item) => item.passed === false);
  const restorableRehearsals = rehearsalEvidence.filter((item) => item.passed === true && item.status === "restorable");
  const failedRehearsals = rehearsalEvidence.filter((item) => item.passed === false);
  const freshness = a2aTrustRecoveryFreshnessFindings(policy, recoveryEvidence, rehearsalEvidence, evaluatedAt);
  const drift = a2aTrustRecoveryDriftFindings(trustEvidence, recoveryEvidence, rehearsalEvidence);
  const missingRecovery = (requireClosure || requireFreshness || requireNoDrift) && readyRecoveries.length === 0;
  const missingRehearsal = requireRehearsal && restorableRehearsals.length === 0;
  const staleRecovery = requireFreshness && freshness.staleRecoveryIds.length > 0;
  const staleRehearsal = requireFreshness && requireRehearsal && freshness.staleRehearsalIds.length > 0;
  const driftedRecovery = requireNoDrift && drift.driftedRecoveryIds.length > 0;
  const driftedRehearsal = requireNoDrift && requireRehearsal && drift.driftedRehearsalIds.length > 0;
  const status: AgentReleaseGateStatus = missingRecovery || missingRehearsal
    ? (recoveryEvidence.length === 0 || (requireRehearsal && rehearsalEvidence.length === 0) ? "pending" : required ? "failed" : "warning")
    : staleRecovery || staleRehearsal || driftedRecovery || driftedRehearsal
      ? required ? "failed" : "warning"
    : failedRecoveries.length > 0 || failedRehearsals.length > 0
      ? (required ? "failed" : "warning")
      : "passed";
  const summary = missingRecovery
    ? "A ready agent-to-agent trust recovery receipt is required before promotion."
    : missingRehearsal
      ? "A restorable agent-to-agent trust recovery rehearsal is required before promotion."
      : staleRecovery || staleRehearsal
        ? `${freshness.staleRecoveryIds.length + (requireRehearsal ? freshness.staleRehearsalIds.length : 0)} agent-to-agent trust recovery evidence item${freshness.staleRecoveryIds.length + (requireRehearsal ? freshness.staleRehearsalIds.length : 0) === 1 ? "" : "s"} exceeded the freshness window.`
        : driftedRecovery || driftedRehearsal
          ? `${drift.driftedRecoveryIds.length + (requireRehearsal ? drift.driftedRehearsalIds.length : 0)} agent-to-agent trust recovery evidence item${drift.driftedRecoveryIds.length + (requireRehearsal ? drift.driftedRehearsalIds.length : 0) === 1 ? "" : "s"} drifted from current trust dispatch evidence.`
      : status === "passed"
        ? `${readyRecoveries.length} recovery receipt${readyRecoveries.length === 1 ? "" : "s"} and ${restorableRehearsals.length} restorable rehearsal${restorableRehearsals.length === 1 ? "" : "s"} reviewed.`
        : `${failedRecoveries.length + failedRehearsals.length} agent-to-agent trust recovery evidence item${failedRecoveries.length + failedRehearsals.length === 1 ? "" : "s"} need review.`;
  return gate(
    "a2a_trust_recovery",
    "a2a_trust_recovery",
    "Agent-to-agent trust recovery closure rehearsed",
    required,
    status,
    summary,
    evidenceIds,
    cleanObject({
      recoveries: recoveryEvidence.length,
      readyRecoveries: readyRecoveries.length,
      failedRecoveries: failedRecoveries.length,
      rehearsals: rehearsalEvidence.length,
      restorableRehearsals: restorableRehearsals.length,
      failedRehearsals: failedRehearsals.length,
      staleRecoveries: freshness.staleRecoveryIds.length,
      staleRehearsals: freshness.staleRehearsalIds.length,
      freshRecoveries: freshness.freshRecoveryIds.length,
      freshRehearsals: freshness.freshRehearsalIds.length,
      driftedRecoveries: drift.driftedRecoveryIds.length,
      driftedRehearsals: drift.driftedRehearsalIds.length,
      currentTrustDispatches: trustEvidence.length,
      currentTrustEvidenceIds: trustEvidence.map((item) => item.id),
      staleRecoveryIds: [...freshness.staleRecoveryIds],
      staleRehearsalIds: [...freshness.staleRehearsalIds],
      driftedRecoveryIds: [...drift.driftedRecoveryIds],
      driftedRehearsalIds: [...drift.driftedRehearsalIds],
      recoveryFreshnessMaxAgeMs: freshness.recoveryMaxAgeMs,
      rehearsalFreshnessMaxAgeMs: freshness.rehearsalMaxAgeMs,
      required,
      requireClosure,
      requireRehearsal,
      requireFreshness,
      requireNoDrift
    })
  );
}

function a2aTrustRecoveryFreshnessFindings(
  policy: AgentReleasePolicy,
  recoveryEvidence: readonly AgentReleaseEvidence[],
  rehearsalEvidence: readonly AgentReleaseEvidence[],
  evaluatedAt: string
): {
  readonly recoveryMaxAgeMs: number;
  readonly rehearsalMaxAgeMs: number;
  readonly freshRecoveryIds: readonly string[];
  readonly staleRecoveryIds: readonly string[];
  readonly freshRehearsalIds: readonly string[];
  readonly staleRehearsalIds: readonly string[];
} {
  const recoveryMaxAgeMs = positivePolicyNumber(policy.a2aTrustRecoveryMaxAgeMs) ?? 86400000;
  const rehearsalMaxAgeMs = positivePolicyNumber(policy.a2aTrustRecoveryRehearsalMaxAgeMs) ?? 21600000;
  const freshRecoveryIds: string[] = [];
  const staleRecoveryIds: string[] = [];
  const freshRehearsalIds: string[] = [];
  const staleRehearsalIds: string[] = [];
  for (const item of recoveryEvidence) {
    if (evidenceAgeWithin(item, evaluatedAt, recoveryMaxAgeMs)) {
      freshRecoveryIds.push(item.id);
    } else {
      staleRecoveryIds.push(item.id);
    }
  }
  for (const item of rehearsalEvidence) {
    if (evidenceAgeWithin(item, evaluatedAt, rehearsalMaxAgeMs)) {
      freshRehearsalIds.push(item.id);
    } else {
      staleRehearsalIds.push(item.id);
    }
  }
  return {
    recoveryMaxAgeMs,
    rehearsalMaxAgeMs,
    freshRecoveryIds,
    staleRecoveryIds,
    freshRehearsalIds,
    staleRehearsalIds
  };
}

function a2aTrustRecoveryDriftFindings(
  trustEvidence: readonly AgentReleaseEvidence[],
  recoveryEvidence: readonly AgentReleaseEvidence[],
  rehearsalEvidence: readonly AgentReleaseEvidence[]
): {
  readonly driftedRecoveryIds: readonly string[];
  readonly driftedRehearsalIds: readonly string[];
} {
  const currentTrustEvidenceIds = new Set(trustEvidence.map((item) => item.id));
  const recoveryIds = new Set(recoveryEvidence.map((item) => item.id));
  const recoveredEvidenceIds = new Set(recoveryEvidence.flatMap((item) =>
    jsonStringArray(item.metadata ?? {}, "recoveredEvidenceIds")
  ));
  const driftedRecoveryIds = recoveryEvidence
    .filter((item) => {
      const recoveredIds = jsonStringArray(item.metadata ?? {}, "recoveredEvidenceIds");
      return recoveredIds.length === 0 || recoveredIds.some((id) => !currentTrustEvidenceIds.has(id));
    })
    .map((item) => item.id);
  const driftedRehearsalIds = rehearsalEvidence
    .filter((item) => {
      const recoveryId = jsonString(item.metadata ?? {}, "recoveryId");
      const evidenceIds = jsonStringArray(item.metadata ?? {}, "evidenceIds");
      return (recoveryId !== undefined && !recoveryIds.has(recoveryId)) ||
        evidenceIds.length === 0 ||
        evidenceIds.some((id) => !currentTrustEvidenceIds.has(id) && !recoveredEvidenceIds.has(id));
    })
    .map((item) => item.id);
  return {
    driftedRecoveryIds,
    driftedRehearsalIds
  };
}

function evidenceAgeWithin(evidence: AgentReleaseEvidence, evaluatedAt: string, maxAgeMs: number): boolean {
  const generatedAt = evidenceGeneratedAt(evidence);
  if (generatedAt === undefined) {
    return false;
  }
  const evaluatedAtMs = Date.parse(evaluatedAt);
  const generatedAtMs = Date.parse(generatedAt);
  if (!Number.isFinite(evaluatedAtMs) || !Number.isFinite(generatedAtMs)) {
    return false;
  }
  const ageMs = evaluatedAtMs - generatedAtMs;
  return ageMs >= 0 && ageMs <= maxAgeMs;
}

function evidenceGeneratedAt(evidence: AgentReleaseEvidence): string | undefined {
  const metadata = evidence.metadata ?? {};
  if (typeof metadata.generatedAt === "string") return metadata.generatedAt;
  if (typeof metadata.proofReceiptGeneratedAt === "string") return metadata.proofReceiptGeneratedAt;
  if (typeof metadata.completedAt === "string") return metadata.completedAt;
  if (typeof metadata.startedAt === "string") return metadata.startedAt;
  if (typeof metadata.dispatchedAt === "string") return metadata.dispatchedAt;
  return undefined;
}

function positivePolicyNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function optionalNonNegativeIntegerPolicyValue(value: unknown, key: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  throw new Error(`${key} must be a non-negative integer.`);
}

function approvalGate(policy: AgentReleasePolicy, approvals: readonly AgentReleaseApproval[]): AgentReleaseGate {
  const required = policy.requireManualApproval === true;
  const approved = approvals.filter((approval) => approval.status === "approved");
  const rejected = approvals.filter((approval) => approval.status === "rejected");
  if (rejected.length > 0) {
    return gate("manual_approval", "manual_approval", "Manual release approval", required, "failed", `${rejected.length} release approval rejected.`, rejected.map((approval) => approval.id));
  }
  if (approved.length === 0) {
    return gate("manual_approval", "manual_approval", "Manual release approval", required, required ? "pending" : "warning", "No approved release review is attached.", []);
  }
  return gate("manual_approval", "manual_approval", "Manual release approval", required, "passed", `${approved.length} approval${approved.length === 1 ? "" : "s"} attached.`, approved.map((approval) => approval.id));
}

function rollbackGate(rollbackOf: string | undefined, evidence: readonly AgentReleaseEvidence[]): AgentReleaseGate {
  if (rollbackOf === undefined) {
    return gate("rollback", "rollback", "Rollback reference", false, "warning", "No rollback release reference attached.", []);
  }
  return gate("rollback", "rollback", "Rollback reference", false, "passed", `Rollback release reference ${rollbackOf} attached.`, evidence.filter((item) => item.kind === "rollback").map((item) => item.id));
}

function agentReleaseStatus(gates: readonly AgentReleaseGate[], policy: AgentReleasePolicy): AgentReleaseStatus {
  const required = gates.filter((gate) => gate.required);
  if (required.some((gate) => gate.status === "failed")) {
    return "blocked";
  }
  if (required.some((gate) => gate.status === "pending")) {
    return "review_required";
  }
  if (policy.allowWarnings === false && required.some((gate) => gate.status === "warning")) {
    return "review_required";
  }
  return "ready";
}

function defaultReleasePolicyName(environment: AgentReleaseEnvironment | undefined): keyof typeof OMEGA_AGENT_RELEASE_POLICIES {
  return environment === "production" ? "release" : "development";
}

function contractToVersion(contract: AgentContract, capturedAt: string, label: string | undefined): AgentContractVersion {
  return cleanObject({
    id: `acv_${stableFingerprint(cleanObject({
      agentId: contract.agentId,
      fingerprint: contract.fingerprint,
      capturedAt,
      label: label ?? null
    })).slice(0, 12)}`,
    agentId: contract.agentId,
    contractId: contract.id,
    fingerprint: contract.fingerprint,
    capturedAt,
    label,
    contract: toJsonValue(contract)
  }) as unknown as AgentContractVersion;
}

function gate(
  id: string,
  kind: AgentReleaseGateKind,
  name: string,
  required: boolean,
  status: AgentReleaseGateStatus,
  summary: string,
  evidenceIds: readonly string[],
  metadata?: JsonObject
): AgentReleaseGate {
  return cleanObject({
    id,
    kind,
    name,
    required,
    status,
    summary,
    evidenceIds: [...evidenceIds],
    metadata
  }) as unknown as AgentReleaseGate;
}

function agentEvidence(agent: AgentSpec): AgentReleaseEvidence {
  return {
    id: `agent_${agent.id}`,
    kind: "agent_spec",
    fingerprint: stableFingerprint(toJsonValue(agent)),
    summary: `AgentSpec ${agent.id}`
  };
}

function promptVersionEvidence(prompt: PromptVersion): AgentReleaseEvidence {
  return {
    id: prompt.id,
    kind: "prompt_version",
    fingerprint: prompt.fingerprint,
    status: `v${prompt.version}`,
    summary: `${prompt.promptId} v${prompt.version}`
  };
}

function contractVersionEvidence(version: AgentContractVersion): AgentReleaseEvidence {
  return {
    id: version.id,
    kind: "contract_version",
    fingerprint: version.fingerprint,
    status: version.contract.status,
    summary: `Contract ${version.contractId} ${version.contract.status}`
  };
}

function contractPolicyEvidence(result: AgentContractPolicyResult): AgentReleaseEvidence {
  return {
    id: result.id,
    kind: "contract_policy",
    fingerprint: result.policyFingerprint,
    status: result.status,
    passed: result.status !== "failed",
    summary: `Contract policy ${result.policyId} ${result.status}`
  };
}

function evalResultEvidence(result: EvalSuiteResult): AgentReleaseEvidence {
  return {
    id: `eval_${result.id}`,
    kind: "eval_suite",
    status: result.passed ? "passed" : "failed",
    passed: result.passed,
    score: result.score,
    summary: `${result.id}: ${result.passedCases}/${result.passedCases + result.failedCases} cases passed`,
    ...(result.metadata !== undefined ? { metadata: result.metadata } : {})
  };
}

function workflowEvalResultEvidence(result: WorkflowEvalSuiteResult): AgentReleaseEvidence {
  const coordinationQuality = workflowEvalCoordinationQualitySummary(result);
  const communicationEfficiency = workflowEvalCommunicationEfficiencySummary(result);
  const communicationTopology = workflowEvalCommunicationTopologySummary(result);
  const handoffPolicy = workflowEvalHandoffPolicySummary(result);
  const societyGovernance = workflowEvalSocietyGovernanceSummary(result);
  const businessOutcome = workflowEvalBusinessOutcomeSummary(result);
  const tradeoff = workflowEvalTradeoffSummary(result);
  const contextDrift = workflowEvalContextDriftSummary(result);
  const sharedMemoryLease = workflowEvalSharedMemoryLeaseSummary(result);
  return {
    id: `workflow_eval_${result.id}`,
    kind: "workflow_eval_suite",
    status: result.passed ? "passed" : "failed",
    passed: result.passed,
    score: result.score,
    summary: `${result.id}: ${result.passedCases}/${result.passedCases + result.failedCases} workflow cases passed for ${result.workflowId}`,
    metadata: cleanObject({
      workflowId: result.workflowId,
      ...(result.metadata ?? {}),
      communicationEfficiency,
      communicationTopology,
      handoffPolicy,
      coordinationQuality,
      societyGovernance,
      businessOutcome,
      tradeoff,
      contextDrift,
      sharedMemoryLease
    })
  };
}

function workflowEvalCommunicationEfficiencySummary(result: WorkflowEvalSuiteResult): JsonObject | undefined {
  const judgeEntries = result.caseResults.flatMap((caseResult) =>
    caseResult.judgeResults
      .filter((judge) => judge.kind === "workflow.agent.communication_efficiency")
      .map((judge) => ({ caseId: caseResult.id, judge }))
  );
  if (judgeEntries.length === 0) {
    return undefined;
  }

  const scores = judgeEntries.map((entry) => entry.judge.score);
  const failedJudges = judgeEntries.filter((entry) => entry.judge.passed === false);
  const metadata = judgeEntries.map((entry) => entry.judge.metadata ?? {});
  const totalEvents = metadata.reduce((sum, item) => sum + (jsonNumber(item, "totalEvents") ?? 0), 0);
  const usefulEvents = metadata.reduce((sum, item) => sum + (jsonNumber(item, "usefulEvents") ?? 0), 0);
  const messages = metadata.reduce((sum, item) => sum + (jsonNumber(item, "messages") ?? 0), 0);
  const redundantMessages = metadata.reduce((sum, item) => sum + (jsonNumber(item, "redundantMessages") ?? 0), 0);
  const duplicateMessageGroups = metadata.reduce((sum, item) => sum + jsonObjectArray(item, "duplicateMessageGroups").length, 0);
  const usefulInteractionRatios = metadata
    .map((item) => jsonNumber(item, "usefulInteractionRatio"))
    .filter((item): item is number => item !== undefined);
  const messagesPerUsefulInteraction = metadata
    .map((item) => jsonNumber(item, "messagesPerUsefulInteraction"))
    .filter((item): item is number => item !== undefined);

  return cleanObject({
    judges: judgeEntries.length,
    passedJudges: judgeEntries.length - failedJudges.length,
    failedJudges: failedJudges.length,
    averageScore: roundMetric(average(scores)),
    minimumScore: roundMetric(Math.min(...scores)),
    caseIds: uniqueStrings(judgeEntries.map((entry) => entry.caseId)),
    failedCaseIds: uniqueStrings(failedJudges.map((entry) => entry.caseId)),
    failedJudgeIds: uniqueStrings(failedJudges.map((entry) => entry.judge.id)),
    totalEvents,
    usefulEvents,
    messages,
    usefulInteractionRatio: totalEvents > 0 ? roundMetric(usefulEvents / totalEvents) : undefined,
    averageUsefulInteractionRatio: usefulInteractionRatios.length > 0 ? roundMetric(average(usefulInteractionRatios)) : undefined,
    minimumUsefulInteractionRatio: usefulInteractionRatios.length > 0 ? roundMetric(Math.min(...usefulInteractionRatios)) : undefined,
    redundantMessages,
    duplicateMessageGroups,
    averageMessagesPerUsefulInteraction: messagesPerUsefulInteraction.length > 0 ? roundMetric(average(messagesPerUsefulInteraction)) : undefined,
    maximumMessagesPerUsefulInteraction: messagesPerUsefulInteraction.length > 0 ? roundMetric(Math.max(...messagesPerUsefulInteraction)) : undefined
  });
}

function workflowEvalCommunicationTopologySummary(result: WorkflowEvalSuiteResult): JsonObject | undefined {
  const judgeEntries = result.caseResults.flatMap((caseResult) =>
    caseResult.judgeResults
      .filter((judge) => judge.kind === "workflow.agent.communication_topology")
      .map((judge) => ({ caseId: caseResult.id, judge }))
  );
  if (judgeEntries.length === 0) {
    return undefined;
  }

  const scores = judgeEntries.map((entry) => entry.judge.score);
  const failedJudges = judgeEntries.filter((entry) => entry.judge.passed === false);
  const metadata = judgeEntries.map((entry) => entry.judge.metadata ?? {});
  const densityValues = metadata
    .map((item) => jsonNumber(item, "density"))
    .filter((item): item is number => item !== undefined);
  const peerIds = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "peers"))).sort();
  const edgeEvents = metadata.reduce((sum, item) => sum + (jsonNumber(item, "edgeEvents") ?? 0), 0);
  const uniqueRoutes = metadata.reduce((sum, item) => sum + (jsonNumber(item, "uniqueRoutes") ?? 0), 0);
  const disconnectedComponents = metadata.reduce((sum, item) => sum + (jsonNumber(item, "disconnectedComponents") ?? 0), 0);
  const duplicateEdges = metadata.reduce((sum, item) => sum + (jsonNumber(item, "duplicateEdges") ?? 0), 0);
  const duplicateEdgeGroups = metadata.reduce((sum, item) => sum + jsonObjectArray(item, "duplicateEdgeGroups").length, 0);
  const maxFanoutObserved = metadata
    .map((item) => jsonNumber(item, "maxFanoutObserved"))
    .filter((item): item is number => item !== undefined);
  const maxDepthObserved = metadata
    .map((item) => jsonNumber(item, "maxDepthObserved"))
    .filter((item): item is number => item !== undefined);
  const maxRouteEventsObserved = metadata
    .map((item) => jsonNumber(item, "maxRouteEventsObserved"))
    .filter((item): item is number => item !== undefined);

  return cleanObject({
    judges: judgeEntries.length,
    passedJudges: judgeEntries.length - failedJudges.length,
    failedJudges: failedJudges.length,
    averageScore: roundMetric(average(scores)),
    minimumScore: roundMetric(Math.min(...scores)),
    caseIds: uniqueStrings(judgeEntries.map((entry) => entry.caseId)),
    failedCaseIds: uniqueStrings(failedJudges.map((entry) => entry.caseId)),
    failedJudgeIds: uniqueStrings(failedJudges.map((entry) => entry.judge.id)),
    peers: peerIds.length > 0 ? peerIds : undefined,
    peerCount: peerIds.length > 0 ? peerIds.length : undefined,
    edgeEvents,
    uniqueRoutes,
    averageDensity: densityValues.length > 0 ? roundMetric(average(densityValues)) : undefined,
    maximumDensity: densityValues.length > 0 ? roundMetric(Math.max(...densityValues)) : undefined,
    maximumFanoutObserved: maxFanoutObserved.length > 0 ? Math.max(...maxFanoutObserved) : undefined,
    maximumDepthObserved: maxDepthObserved.length > 0 ? Math.max(...maxDepthObserved) : undefined,
    disconnectedComponents,
    duplicateEdges,
    duplicateEdgeGroups,
    maximumRouteEventsObserved: maxRouteEventsObserved.length > 0 ? Math.max(...maxRouteEventsObserved) : undefined
  });
}

interface HandoffPolicyReviewSummaryInput {
  readonly caseId: string;
  readonly evidenceId: string;
  readonly review: JsonObject;
}

interface HandoffPolicyRouteSummaryAggregate {
  readonly toAgentId: string;
  observedHandoffs: number;
  passedHandoffs: number;
  violationHandoffs: number;
  contextLeases: number;
  readonly expectedEvidenceRefs: Set<string>;
  readonly issues: Set<string>;
  readonly evidenceIds: Set<string>;
  readonly caseIds: Set<string>;
}

function workflowEvalHandoffPolicySummary(result: WorkflowEvalSuiteResult): JsonObject | undefined {
  const judgeEntries = result.caseResults.flatMap((caseResult) =>
    caseResult.judgeResults
      .filter((judge) => judge.kind === "workflow.agent.handoff_policy")
      .map((judge) => ({ caseId: caseResult.id, judge }))
  );
  if (judgeEntries.length === 0) {
    return undefined;
  }

  const scores = judgeEntries.map((entry) => entry.judge.score);
  const failedJudges = judgeEntries.filter((entry) => entry.judge.passed === false);
  const evidenceId = `workflow_eval_${result.id}`;
  const observed = judgeEntries.flatMap((entry) =>
    jsonObjectArray(entry.judge.metadata ?? {}, "observed").map((review) => ({
      caseId: entry.caseId,
      evidenceId,
      review
    }))
  );
  const policyRoutes = judgeEntries.flatMap((entry) => jsonObjectArray(entry.judge.metadata ?? {}, "policyRoutes"));
  const violations = judgeEntries.flatMap((entry) =>
    jsonObjectArray(entry.judge.metadata ?? {}, "violations").map((review) => ({
      caseId: entry.caseId,
      evidenceId,
      review
    }))
  );
  const expectedEvidenceRefs = uniqueStrings(observed.flatMap((item) => handoffPolicyReviewExpectedEvidence(item.review)));
  const routeSummaries = handoffPolicyRouteSummaries(observed);

  return cleanObject({
    judges: judgeEntries.length,
    passedJudges: judgeEntries.length - failedJudges.length,
    failedJudges: failedJudges.length,
    averageScore: roundMetric(average(scores)),
    minimumScore: roundMetric(Math.min(...scores)),
    caseIds: uniqueStrings(judgeEntries.map((entry) => entry.caseId)),
    failedCaseIds: uniqueStrings(failedJudges.map((entry) => entry.caseId)),
    failedJudgeIds: uniqueStrings(failedJudges.map((entry) => entry.judge.id)),
    policyRoutes: policyRoutes.length,
    policyRouteTargets: uniqueStrings(policyRoutes
      .map((route) => jsonString(route, "toAgentId"))
      .filter((item): item is string => item !== undefined)),
    observedHandoffs: observed.length,
    passedHandoffs: observed.filter((item) => jsonBoolean(item.review, "passed") === true).length,
    violationHandoffs: violations.length,
    contextLeases: observed.filter((item) => jsonObject(item.review, "lease") !== undefined).length,
    expectedEvidenceRefs: expectedEvidenceRefs.length > 0 ? expectedEvidenceRefs : undefined,
    expectedEvidenceRefsCount: expectedEvidenceRefs.length,
    routeTargets: routeSummaries.length > 0 ? uniqueStrings(routeSummaries
      .map((item) => jsonString(item, "toAgentId"))
      .filter((item): item is string => item !== undefined)) : undefined,
    routeSummaries: routeSummaries.length > 0 ? routeSummaries : undefined
  });
}

function handoffPolicyRouteSummaries(observed: readonly HandoffPolicyReviewSummaryInput[]): JsonObject[] {
  const aggregates = new Map<string, HandoffPolicyRouteSummaryAggregate>();
  for (const item of observed) {
    const toAgentId = handoffPolicyReviewTarget(item.review);
    const aggregate = aggregates.get(toAgentId) ?? {
      toAgentId,
      observedHandoffs: 0,
      passedHandoffs: 0,
      violationHandoffs: 0,
      contextLeases: 0,
      expectedEvidenceRefs: new Set<string>(),
      issues: new Set<string>(),
      evidenceIds: new Set<string>(),
      caseIds: new Set<string>()
    };
    aggregate.observedHandoffs += 1;
    if (jsonBoolean(item.review, "passed") === true) {
      aggregate.passedHandoffs += 1;
    } else {
      aggregate.violationHandoffs += 1;
    }
    if (jsonObject(item.review, "lease") !== undefined) {
      aggregate.contextLeases += 1;
    }
    for (const evidenceRef of handoffPolicyReviewExpectedEvidence(item.review)) {
      aggregate.expectedEvidenceRefs.add(evidenceRef);
    }
    for (const issue of jsonStringArray(item.review, "issues")) {
      aggregate.issues.add(issue);
    }
    aggregate.evidenceIds.add(item.evidenceId);
    aggregate.caseIds.add(item.caseId);
    aggregates.set(toAgentId, aggregate);
  }

  return [...aggregates.values()]
    .sort((left, right) => left.toAgentId.localeCompare(right.toAgentId))
    .map((aggregate) => {
      const expectedEvidenceRefs = [...aggregate.expectedEvidenceRefs].sort();
      const issues = [...aggregate.issues].sort();
      return cleanObject({
        toAgentId: aggregate.toAgentId,
        observedHandoffs: aggregate.observedHandoffs,
        passedHandoffs: aggregate.passedHandoffs,
        violationHandoffs: aggregate.violationHandoffs,
        contextLeases: aggregate.contextLeases,
        expectedEvidenceRefsCount: expectedEvidenceRefs.length,
        expectedEvidenceRefs: expectedEvidenceRefs.length > 0 ? expectedEvidenceRefs : undefined,
        issues: issues.length > 0 ? issues : undefined,
        evidenceIds: [...aggregate.evidenceIds].sort(),
        caseIds: [...aggregate.caseIds].sort()
      });
    });
}

function handoffPolicyReviewTarget(review: JsonObject): string {
  const route = jsonObject(review, "route");
  const message = jsonObject(review, "message");
  const task = jsonObject(review, "task");
  const lease = jsonObject(review, "lease");
  return (route !== undefined ? jsonString(route, "toAgentId") : undefined) ??
    (message !== undefined ? jsonString(message, "toAgentId") : undefined) ??
    (task !== undefined ? jsonString(task, "toAgentId") : undefined) ??
    (lease !== undefined ? jsonString(lease, "holderAgentId") : undefined) ??
    "unknown";
}

function handoffPolicyReviewExpectedEvidence(review: JsonObject): string[] {
  const task = jsonObject(review, "task");
  const message = jsonObject(review, "message");
  const messageMetadata = message !== undefined ? jsonObject(message, "metadata") : undefined;
  const policyEnvelope = messageMetadata !== undefined ? jsonObject(messageMetadata, "handoffPolicy") : undefined;
  return uniqueStrings([
    ...(task !== undefined ? jsonStringArray(task, "expectedEvidence") : []),
    ...(policyEnvelope !== undefined ? jsonStringArray(policyEnvelope, "expectedEvidence") : [])
  ]);
}

function workflowEvalCoordinationQualitySummary(result: WorkflowEvalSuiteResult): JsonObject | undefined {
  const judgeEntries = result.caseResults.flatMap((caseResult) =>
    caseResult.judgeResults
      .filter((judge) => judge.kind === "workflow.agent.coordination_quality")
      .map((judge) => ({ caseId: caseResult.id, judge }))
  );
  if (judgeEntries.length === 0) {
    return undefined;
  }

  const scores = judgeEntries.map((entry) => entry.judge.score);
  const failedJudges = judgeEntries.filter((entry) => entry.judge.passed === false);
  const componentAggregates = new Map<string, {
    scores: number[];
    passed: number;
    failed: number;
    reasons: Set<string>;
  }>();
  for (const entry of judgeEntries) {
    for (const component of jsonObjectArray(entry.judge.metadata ?? {}, "components")) {
      const name = jsonString(component, "name");
      if (name === undefined || name.length === 0) {
        continue;
      }
      const aggregate = componentAggregates.get(name) ?? {
        scores: [],
        passed: 0,
        failed: 0,
        reasons: new Set<string>()
      };
      const score = jsonNumber(component, "score");
      if (score !== undefined) {
        aggregate.scores.push(score);
      }
      const passed = jsonBoolean(component, "passed");
      if (passed === true) {
        aggregate.passed += 1;
      } else if (passed === false) {
        aggregate.failed += 1;
      }
      const reason = jsonString(component, "reason");
      if (reason !== undefined && reason.length > 0) {
        aggregate.reasons.add(reason);
      }
      componentAggregates.set(name, aggregate);
    }
  }

  const components = [...componentAggregates.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, aggregate]) => cleanObject({
      name,
      averageScore: aggregate.scores.length > 0 ? roundMetric(average(aggregate.scores)) : undefined,
      minimumScore: aggregate.scores.length > 0 ? roundMetric(Math.min(...aggregate.scores)) : undefined,
      passed: aggregate.passed,
      failed: aggregate.failed,
      reasons: aggregate.reasons.size > 0 ? [...aggregate.reasons].slice(0, 5) : undefined
    }));
  const failedComponents = components.filter((component) => {
    const failed = jsonNumber(component, "failed");
    return failed !== undefined && failed > 0;
  });
  const componentFailures = failedComponents.reduce((sum, component) => sum + (jsonNumber(component, "failed") ?? 0), 0);

  return cleanObject({
    judges: judgeEntries.length,
    passedJudges: judgeEntries.length - failedJudges.length,
    failedJudges: failedJudges.length,
    averageScore: roundMetric(average(scores)),
    minimumScore: roundMetric(Math.min(...scores)),
    caseIds: uniqueStrings(judgeEntries.map((entry) => entry.caseId)),
    failedCaseIds: uniqueStrings(failedJudges.map((entry) => entry.caseId)),
    failedJudgeIds: uniqueStrings(failedJudges.map((entry) => entry.judge.id)),
    components: components.length > 0 ? components : undefined,
    failedComponents: failedComponents.length > 0 ? failedComponents : undefined,
    failedComponentCount: failedComponents.length,
    componentFailures
  });
}

function workflowEvalSocietyGovernanceSummary(result: WorkflowEvalSuiteResult): JsonObject | undefined {
  const societyKinds = new Set([
    "workflow.agent.society_membership",
    "workflow.agent.deliberation",
    "workflow.agent.dissent_capture",
    "workflow.agent.society_quorum",
    "workflow.agent.society_resolution"
  ]);
  const judgeEntries = result.caseResults.flatMap((caseResult) =>
    caseResult.judgeResults
      .filter((judge) => societyKinds.has(judge.kind))
      .map((judge) => ({ caseId: caseResult.id, judge }))
  );
  if (judgeEntries.length === 0) {
    return undefined;
  }

  const scores = judgeEntries.map((entry) => entry.judge.score);
  const failedJudges = judgeEntries.filter((entry) => entry.judge.passed === false);
  const membership = judgeEntries.filter((entry) => entry.judge.kind === "workflow.agent.society_membership");
  const deliberation = judgeEntries.filter((entry) => entry.judge.kind === "workflow.agent.deliberation");
  const dissent = judgeEntries.filter((entry) => entry.judge.kind === "workflow.agent.dissent_capture");
  const quorum = judgeEntries.filter((entry) => entry.judge.kind === "workflow.agent.society_quorum");
  const resolution = judgeEntries.filter((entry) => entry.judge.kind === "workflow.agent.society_resolution");
  const societyRecords = membership.reduce((sum, entry) => sum + jsonObjectArray(entry.judge.metadata ?? {}, "observed").length, 0);
  const membershipViolations = membership.reduce((sum, entry) => sum + jsonObjectArray(entry.judge.metadata ?? {}, "violations").length, 0);
  const deliberationContributions = deliberation.reduce((sum, entry) => sum + jsonObjectArray(entry.judge.metadata ?? {}, "observed").length, 0);
  const deliberationParticipantIds = uniqueStrings(deliberation.flatMap((entry) => jsonStringArray(entry.judge.metadata ?? {}, "participantIds")));
  const dissentItems = dissent.reduce((sum, entry) => sum + jsonObjectArray(entry.judge.metadata ?? {}, "observed").length, 0);
  const capturedDissentItems = dissent.reduce((sum, entry) => sum + jsonObjectArray(entry.judge.metadata ?? {}, "captured").length, 0);
  const missingDissentItems = dissent.reduce((sum, entry) => sum + jsonObjectArray(entry.judge.metadata ?? {}, "missing").length, 0);
  const quorumDecisions = quorum.reduce((sum, entry) => sum + jsonObjectArray(entry.judge.metadata ?? {}, "observed").length, 0);
  const quorumViolations = quorum.reduce((sum, entry) => sum + jsonObjectArray(entry.judge.metadata ?? {}, "violations").length, 0);
  const observedQuorumPercents = quorum.flatMap((entry) =>
    jsonObjectArray(entry.judge.metadata ?? {}, "observed")
      .map((review) => jsonNumber(review, "observedQuorumPercent"))
      .filter((value): value is number => value !== undefined)
  );
  const resolutionMetadata = resolution.map((entry) => entry.judge.metadata ?? {});
  const resolutionReceipts = resolutionMetadata.reduce((sum, item) => sum + (jsonNumber(item, "receiptCount") ?? jsonObjectArray(item, "receipts").length), 0);
  const readyResolutionReceipts = resolutionMetadata.reduce((sum, item) => sum + (jsonNumber(item, "readyCount") ?? jsonObjectArray(item, "receipts").filter((receipt) => jsonString(receipt, "status") === "ready").length), 0);
  const blockedResolutionReceipts = resolutionMetadata.reduce((sum, item) => sum + (jsonNumber(item, "blockedCount") ?? jsonObjectArray(item, "violations").length), 0);
  const warningResolutionReceipts = resolutionMetadata.reduce((sum, item) => sum + (jsonNumber(item, "warningCount") ?? jsonObjectArray(item, "warningReceipts").length), 0);
  const resolutionIssueCount = resolutionMetadata.reduce((sum, item) => sum + (jsonNumber(item, "issueCount") ?? 0), 0);
  const resolutionReceiptIds = uniqueStrings(resolutionMetadata.flatMap((item) =>
    jsonObjectArray(item, "receipts")
      .map((receipt) => jsonString(receipt, "receiptId"))
      .filter((receiptId): receiptId is string => receiptId !== undefined)
  ));
  const resolutionNextActions = uniqueStrings(resolutionMetadata.flatMap((item) => jsonStringArray(item, "nextActions")));

  return cleanObject({
    judges: judgeEntries.length,
    passedJudges: judgeEntries.length - failedJudges.length,
    failedJudges: failedJudges.length,
    averageScore: roundMetric(average(scores)),
    minimumScore: roundMetric(Math.min(...scores)),
    caseIds: uniqueStrings(judgeEntries.map((entry) => entry.caseId)),
    failedCaseIds: uniqueStrings(failedJudges.map((entry) => entry.caseId)),
    failedJudgeIds: uniqueStrings(failedJudges.map((entry) => entry.judge.id)),
    membershipJudges: membership.length,
    failedMembershipJudges: membership.filter((entry) => entry.judge.passed === false).length,
    deliberationJudges: deliberation.length,
    failedDeliberationJudges: deliberation.filter((entry) => entry.judge.passed === false).length,
    dissentCaptureJudges: dissent.length,
    failedDissentCaptureJudges: dissent.filter((entry) => entry.judge.passed === false).length,
    quorumJudges: quorum.length,
    failedQuorumJudges: quorum.filter((entry) => entry.judge.passed === false).length,
    resolutionJudges: resolution.length,
    failedResolutionJudges: resolution.filter((entry) => entry.judge.passed === false).length,
    societyRecords,
    membershipViolations,
    deliberationContributions,
    deliberationParticipants: deliberationParticipantIds.length,
    deliberationParticipantIds: deliberationParticipantIds.length > 0 ? deliberationParticipantIds : undefined,
    dissentItems,
    capturedDissentItems,
    missingDissentItems,
    quorumDecisions,
    quorumViolations,
    minimumObservedQuorumPercent: observedQuorumPercents.length > 0 ? roundMetric(Math.min(...observedQuorumPercents)) : undefined,
    resolutionReceipts,
    readyResolutionReceipts,
    blockedResolutionReceipts,
    warningResolutionReceipts,
    resolutionIssueCount,
    resolutionReceiptIds: resolutionReceiptIds.length > 0 ? resolutionReceiptIds : undefined,
    resolutionNextActions: resolutionNextActions.length > 0 ? resolutionNextActions : undefined
  });
}

function workflowEvalBusinessOutcomeSummary(result: WorkflowEvalSuiteResult): JsonObject | undefined {
  const judgeEntries = result.caseResults.flatMap((caseResult) =>
    caseResult.judgeResults
      .filter((judge) => judge.kind === "workflow.outcome.business_value")
      .map((judge) => ({ caseId: caseResult.id, judge }))
  );
  if (judgeEntries.length === 0) {
    return undefined;
  }

  const scores = judgeEntries.map((entry) => entry.judge.score);
  const failedJudges = judgeEntries.filter((entry) => entry.judge.passed === false);
  const metadata = judgeEntries.map((entry) => entry.judge.metadata ?? {});
  const criteria = metadata.flatMap((item) => jsonObjectArray(item, "criteria"));
  const failedCriteria = criteria.filter((criterion) => jsonBoolean(criterion, "passed") === false);
  const evidenceRefs = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "evidenceRefs")));
  const missingEvidenceRefs = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "missingEvidenceRefs")));
  const stakeholders = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "stakeholders")));
  const stakeholderEvidence = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "stakeholderEvidence")));
  const missingStakeholders = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "missingStakeholders")));
  const negativeOutcomes = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "negativeOutcomes")));
  const criteriaScores = criteria
    .map((criterion) => jsonNumber(criterion, "score"))
    .filter((score): score is number => score !== undefined);

  return cleanObject({
    judges: judgeEntries.length,
    passedJudges: judgeEntries.length - failedJudges.length,
    failedJudges: failedJudges.length,
    averageScore: roundMetric(average(scores)),
    minimumScore: roundMetric(Math.min(...scores)),
    caseIds: uniqueStrings(judgeEntries.map((entry) => entry.caseId)),
    failedCaseIds: uniqueStrings(failedJudges.map((entry) => entry.caseId)),
    failedJudgeIds: uniqueStrings(failedJudges.map((entry) => entry.judge.id)),
    criteria: criteria.length,
    passedCriteria: criteria.length - failedCriteria.length,
    failedCriteria: failedCriteria.length,
    averageCriterionScore: criteriaScores.length > 0 ? roundMetric(average(criteriaScores)) : undefined,
    minimumCriterionScore: criteriaScores.length > 0 ? roundMetric(Math.min(...criteriaScores)) : undefined,
    failedCriterionIds: uniqueStrings(failedCriteria
      .map((criterion) => jsonString(criterion, "id"))
      .filter((id): id is string => id !== undefined)),
    evidenceRefs: evidenceRefs.length > 0 ? evidenceRefs : undefined,
    evidenceRefsCount: evidenceRefs.length,
    missingEvidenceRefs: missingEvidenceRefs.length > 0 ? missingEvidenceRefs : undefined,
    missingEvidenceRefsCount: missingEvidenceRefs.length,
    stakeholders: stakeholders.length > 0 ? stakeholders : undefined,
    stakeholderEvidence: stakeholderEvidence.length > 0 ? stakeholderEvidence : undefined,
    stakeholderEvidenceCount: stakeholderEvidence.length,
    missingStakeholders: missingStakeholders.length > 0 ? missingStakeholders : undefined,
    missingStakeholdersCount: missingStakeholders.length,
    negativeOutcomes: negativeOutcomes.length > 0 ? negativeOutcomes : undefined,
    negativeOutcomesCount: negativeOutcomes.length
	  });
}

function workflowEvalTradeoffSummary(result: WorkflowEvalSuiteResult): JsonObject | undefined {
  const judgeEntries = result.caseResults.flatMap((caseResult) =>
    caseResult.judgeResults
      .filter((judge) => judge.kind === "workflow.optimization.tradeoff")
      .map((judge) => ({ caseId: caseResult.id, judge }))
  );
  if (judgeEntries.length === 0) {
    return undefined;
  }

  const scores = judgeEntries.map((entry) => entry.judge.score);
  const failedJudges = judgeEntries.filter((entry) => entry.judge.passed === false);
  const metadata = judgeEntries.map((entry) => entry.judge.metadata ?? {});
  const metrics = metadata.flatMap((item) => jsonObjectArray(item, "metrics"));
  const failedMetrics = metrics.filter((metric) => jsonBoolean(metric, "passed") === false);
  const metricScores = metrics
    .map((metric) => jsonNumber(metric, "score"))
    .filter((score): score is number => score !== undefined);
  const dimensions = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "dimensions")));
  const failedDimensions = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "failedDimensions")));
  const evidenceRefs = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "evidenceRefs")));
  const missingEvidenceRefs = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "missingEvidenceRefs")));

  return cleanObject({
    judges: judgeEntries.length,
    passedJudges: judgeEntries.length - failedJudges.length,
    failedJudges: failedJudges.length,
    averageScore: roundMetric(average(scores)),
    minimumScore: roundMetric(Math.min(...scores)),
    caseIds: uniqueStrings(judgeEntries.map((entry) => entry.caseId)),
    failedCaseIds: uniqueStrings(failedJudges.map((entry) => entry.caseId)),
    failedJudgeIds: uniqueStrings(failedJudges.map((entry) => entry.judge.id)),
    metrics: metrics.length,
    passedMetrics: metrics.length - failedMetrics.length,
    failedMetrics: failedMetrics.length,
    averageMetricScore: metricScores.length > 0 ? roundMetric(average(metricScores)) : undefined,
    minimumMetricScore: metricScores.length > 0 ? roundMetric(Math.min(...metricScores)) : undefined,
    failedMetricIds: uniqueStrings(failedMetrics
      .map((metric) => jsonString(metric, "id"))
      .filter((id): id is string => id !== undefined)),
    dimensions: dimensions.length > 0 ? dimensions : undefined,
    failedDimensions: failedDimensions.length > 0 ? failedDimensions : undefined,
    evidenceRefs: evidenceRefs.length > 0 ? evidenceRefs : undefined,
    evidenceRefsCount: evidenceRefs.length,
    missingEvidenceRefs: missingEvidenceRefs.length > 0 ? missingEvidenceRefs : undefined,
    missingEvidenceRefsCount: missingEvidenceRefs.length
  });
}

function workflowEvalContextDriftSummary(result: WorkflowEvalSuiteResult): JsonObject | undefined {
  const judgeEntries = result.caseResults.flatMap((caseResult) =>
    caseResult.judgeResults
      .filter((judge) => judge.kind === "workflow.context.drift")
      .map((judge) => ({ caseId: caseResult.id, judge }))
  );
  if (judgeEntries.length === 0) {
    return undefined;
  }

  const scores = judgeEntries.map((entry) => entry.judge.score);
  const failedJudges = judgeEntries.filter((entry) => entry.judge.passed === false);
  const metadata = judgeEntries.map((entry) => entry.judge.metadata ?? {});
  const evidenceRecords = metadata.reduce((sum, item) => sum + (jsonNumber(item, "evidenceRecords") ?? jsonObjectArray(item, "evidence").length), 0);
  const versions = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "versions")));
  const fingerprints = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "fingerprints")));
  const recordIds = uniqueStrings(metadata.flatMap((item) => jsonStringArray(item, "recordIds")));
  const violations = metadata.flatMap((item) => jsonObjectArray(item, "violations"));
  const stale = metadata.flatMap((item) => jsonObjectArray(item, "stale"));
  const components = metadata.flatMap((item) => jsonObjectArray(item, "components"));
  const failedComponents = components.filter((component) => jsonBoolean(component, "passed") === false);
  const maxEstimatedTokens = metadata
    .flatMap((item) => jsonObjectArray(item, "evidence"))
    .map((item) => jsonNumber(item, "totalEstimatedTokens"))
    .filter((item): item is number => item !== undefined);
  const maxOmitted = metadata
    .flatMap((item) => jsonObjectArray(item, "evidence"))
    .map((item) => jsonNumber(item, "omitted"))
    .filter((item): item is number => item !== undefined);

  return cleanObject({
    judges: judgeEntries.length,
    passedJudges: judgeEntries.length - failedJudges.length,
    failedJudges: failedJudges.length,
    averageScore: roundMetric(average(scores)),
    minimumScore: roundMetric(Math.min(...scores)),
    caseIds: uniqueStrings(judgeEntries.map((entry) => entry.caseId)),
    failedCaseIds: uniqueStrings(failedJudges.map((entry) => entry.caseId)),
    failedJudgeIds: uniqueStrings(failedJudges.map((entry) => entry.judge.id)),
    evidenceRecords,
    versions: versions.length > 0 ? versions : undefined,
    versionCount: versions.length,
    fingerprints: fingerprints.length > 0 ? fingerprints : undefined,
    fingerprintCount: fingerprints.length,
    recordIds: recordIds.length > 0 ? recordIds : undefined,
    recordCount: recordIds.length,
    violations: violations.length,
    staleVersions: stale.length,
    failedComponents: failedComponents.length,
    failedComponentNames: uniqueStrings(failedComponents
      .map((component) => jsonString(component, "name"))
      .filter((item): item is string => item !== undefined && item.length > 0)),
    maximumEstimatedTokens: maxEstimatedTokens.length > 0 ? Math.max(...maxEstimatedTokens) : undefined,
    maximumOmitted: maxOmitted.length > 0 ? Math.max(...maxOmitted) : undefined
  });
}

function workflowEvalSharedMemoryLeaseSummary(result: WorkflowEvalSuiteResult): JsonObject | undefined {
  const judgeEntries = result.caseResults.flatMap((caseResult) =>
    caseResult.judgeResults
      .filter((judge) => judge.kind === "workflow.memory.shared_lease")
      .map((judge) => ({ caseId: caseResult.id, judge }))
  );
  if (judgeEntries.length === 0) {
    return undefined;
  }

  const scores = judgeEntries.map((entry) => entry.judge.score);
  const failedJudges = judgeEntries.filter((entry) => entry.judge.passed === false);
  const metadata = judgeEntries.map((entry) => entry.judge.metadata ?? {});
  const reviews = metadata.flatMap((item) => jsonObjectArray(item, "reviews"));
  const checks = reviews.flatMap((review) => jsonObjectArray(review, "checks"));
  const refs = reviews.flatMap((review) => jsonObjectArray(review, "refs"));
  const failedReviews = reviews.filter((review) => jsonBoolean(review, "passed") === false || jsonString(review, "status") === "failed");
  const warningReviews = reviews.filter((review) => jsonString(review, "status") === "warning");
  const failedChecks = checks.filter((check) => jsonString(check, "status") === "failed");
  const failedRefs = refs.filter((ref) => jsonStringArray(ref, "issues").length > 0);
  const reviewCount = metadata.reduce((sum, item) => {
    const itemReviews = jsonObjectArray(item, "reviews");
    return sum + (itemReviews.length > 0
      ? itemReviews.length
      : (jsonNumber(item, "passedReviews") ?? 0) + (jsonNumber(item, "failedReviews") ?? 0));
  }, 0);
  const passedReviews = metadata.reduce((sum, item) => {
    const itemReviews = jsonObjectArray(item, "reviews");
    return sum + (jsonNumber(item, "passedReviews") ?? itemReviews.filter((review) => jsonBoolean(review, "passed") === true || jsonString(review, "status") === "passed").length);
  }, 0);
  const failedReviewCount = metadata.reduce((sum, item) => {
    const itemReviews = jsonObjectArray(item, "reviews");
    return sum + (jsonNumber(item, "failedReviews") ?? itemReviews.filter((review) => jsonBoolean(review, "passed") === false || jsonString(review, "status") === "failed").length);
  }, 0);
  const policyObjects = metadata
    .map((item) => jsonObject(item, "policy"))
    .filter((item): item is JsonObject => item !== undefined);
  const issues = uniqueStrings([
    ...reviews.flatMap((review) => jsonStringArray(review, "issues")),
    ...checks.flatMap((check) => jsonStringArray(check, "issues")),
    ...refs.flatMap((ref) => jsonStringArray(ref, "issues"))
  ]);
  const operations = uniqueStrings([
    ...metadata.map((item) => jsonString(item, "operation")).filter((item): item is string => item !== undefined),
    ...reviews.map((review) => jsonString(review, "operation")).filter((item): item is string => item !== undefined)
  ]);

  return cleanObject({
    judges: judgeEntries.length,
    passedJudges: judgeEntries.length - failedJudges.length,
    failedJudges: failedJudges.length,
    averageScore: roundMetric(average(scores)),
    minimumScore: roundMetric(Math.min(...scores)),
    caseIds: uniqueStrings(judgeEntries.map((entry) => entry.caseId)),
    failedCaseIds: uniqueStrings(failedJudges.map((entry) => entry.caseId)),
    failedJudgeIds: uniqueStrings(failedJudges.map((entry) => entry.judge.id)),
    reviews: reviewCount,
    passedReviews,
    failedReviews: failedReviewCount,
    warningReviews: warningReviews.length,
    records: metadata.reduce((sum, item) => sum + (jsonNumber(item, "records") ?? 0), 0),
    blocks: metadata.reduce((sum, item) => sum + (jsonNumber(item, "blocks") ?? 0), 0),
    refs: refs.length,
    failedRefs: failedRefs.length,
    checks: checks.length,
    failedChecks: failedChecks.length,
    leaseIds: uniqueStrings(reviews
      .map((review) => jsonString(review, "leaseId"))
      .filter((item): item is string => item !== undefined)),
    holderAgentIds: uniqueStrings(reviews
      .map((review) => jsonString(review, "holderAgentId"))
      .filter((item): item is string => item !== undefined)),
    actorAgentIds: uniqueStrings(reviews
      .map((review) => jsonString(review, "actorAgentId"))
      .filter((item): item is string => item !== undefined)),
    operations: operations.length > 0 ? operations : undefined,
    requiredPermissions: uniqueStrings(policyObjects.flatMap((policy) => jsonStringArray(policy, "requiredPermissions"))),
    allowedScopes: uniqueStrings(policyObjects.flatMap((policy) => jsonStringArray(policy, "allowedScopes"))),
    issues: issues.length > 0 ? issues : undefined,
    issueCount: issues.length
  });
}

function releaseSharedMemoryLeaseGateSummaryFromWorkflowResults(
  results: readonly WorkflowEvalSuiteResult[]
): JsonObject {
  return releaseSharedMemoryLeaseGateSummary(results.flatMap((result) => {
    const summary = workflowEvalSharedMemoryLeaseSummary(result);
    return summary === undefined ? [] : [{ evidenceId: `workflow_eval_${result.id}`, summary }];
  }));
}

function releaseSharedMemoryLeaseGateSummaryFromEvidence(
  evidence: readonly AgentReleaseEvidence[]
): JsonObject {
  return releaseSharedMemoryLeaseGateSummary(evidence.flatMap((item) => {
    if (item.kind !== "workflow_eval_suite") {
      return [];
    }
    const summary = jsonObject(item.metadata ?? {}, "sharedMemoryLease");
    return summary === undefined ? [] : [{ evidenceId: item.id, summary }];
  }));
}

function releaseSharedMemoryLeaseGateSummary(
  entries: readonly { readonly evidenceId: string; readonly summary: JsonObject }[]
): JsonObject {
  const judges = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "judges") ?? 0), 0);
  const failedJudges = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "failedJudges") ?? 0), 0);
  const passedJudges = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "passedJudges") ?? 0), 0);
  const reviews = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "reviews") ?? 0), 0);
  const passedReviews = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "passedReviews") ?? 0), 0);
  const failedReviews = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "failedReviews") ?? 0), 0);
  const warningReviews = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "warningReviews") ?? 0), 0);
  const records = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "records") ?? 0), 0);
  const blocks = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "blocks") ?? 0), 0);
  const refs = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "refs") ?? 0), 0);
  const failedRefs = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "failedRefs") ?? 0), 0);
  const failedChecks = entries.reduce((sum, item) => sum + (jsonNumber(item.summary, "failedChecks") ?? 0), 0);
  return cleanObject({
    evidenceIds: entries.length > 0 ? uniqueStrings(entries.map((item) => item.evidenceId)) : undefined,
    judges,
    passedJudges,
    failedJudges,
    reviews,
    passedReviews,
    failedReviews,
    warningReviews,
    records,
    blocks,
    refs,
    failedRefs,
    failedChecks,
    leaseIds: uniqueStrings(entries.flatMap((item) => jsonStringArray(item.summary, "leaseIds"))),
    holderAgentIds: uniqueStrings(entries.flatMap((item) => jsonStringArray(item.summary, "holderAgentIds"))),
    actorAgentIds: uniqueStrings(entries.flatMap((item) => jsonStringArray(item.summary, "actorAgentIds"))),
    operations: uniqueStrings(entries.flatMap((item) => jsonStringArray(item.summary, "operations"))),
    issues: uniqueStrings(entries.flatMap((item) => jsonStringArray(item.summary, "issues"))),
    ready: judges > 0 && failedJudges === 0 && failedReviews === 0 && failedRefs === 0 && failedChecks === 0
  });
}

function onlineEvalWindowEvidence(window: AgentReleaseOnlineEvalWindow): AgentReleaseEvidence {
  return {
    id: `online_eval_${window.id}`,
    kind: "online_eval_window",
    status: window.status,
    passed: window.status !== "failed",
    score: window.averageScore,
    fingerprint: window.releaseFingerprint,
    summary: `${window.passedObservations}/${window.evaluatedObservations} online eval observations passed for ${window.releaseId}`,
    metadata: cleanObject({
      releaseId: window.releaseId,
      agentId: window.agentId,
      environment: window.environment,
      policyId: window.policyId,
      passRate: window.passRate,
      totalObservations: window.totalObservations,
      evaluatedObservations: window.evaluatedObservations,
      failedObservations: window.failedObservations,
      staleObservations: window.staleObservations,
      findings: window.findings.map((finding) => toJsonValue(finding)) as JsonValue
    })
  };
}

function frameworkCheckResultEvidence(result: FrameworkBundleCheckResult): AgentReleaseEvidence {
  return {
    id: frameworkCheckEvidenceId(result),
    kind: "framework_bundle_check",
    status: result.passed ? "passed" : "failed",
    passed: result.passed,
    fingerprint: stableFingerprint(toJsonValue(result.manifest ?? cleanObject({
      files: result.files,
      counts: toJsonValue(result.counts),
      errors: result.errors,
      warnings: result.warnings
    }))),
    summary: result.passed
      ? `${frameworkCheckBundleLabel(result)}: ${result.files} files passed bundle conformance`
      : `${frameworkCheckBundleLabel(result)}: ${result.errors} errors, ${result.warnings} warnings`,
    metadata: cleanObject({
      files: result.files,
      errors: result.errors,
      warnings: result.warnings,
      counts: toJsonValue(result.counts) as JsonObject,
      ...(result.manifest !== undefined ? { manifestId: result.manifest.id, manifestVersion: result.manifest.version } : {}),
      issues: result.issues.map((issue) => toJsonValue(issue)) as JsonValue
    })
  };
}

function sdkConformanceReportEvidence(report: OmegaSdkConformanceReport): AgentReleaseEvidence {
  const failedLanguages = report.languageReports.filter((language) => !language.passed);
  const passed = report.status === "passed" && report.issues.length === 0 && failedLanguages.length === 0;
  const languageCount = report.languageReports.length;
  const passedLanguageCount = report.languageReports.filter((language) => language.passed).length;
  return {
    id: sdkConformanceReportEvidenceId(report),
    kind: "sdk_conformance_report",
    status: report.status,
    passed,
    score: languageCount > 0 ? passedLanguageCount / languageCount : passed ? 1 : 0,
    fingerprint: stableFingerprint(toJsonValue(report)),
    summary: passed
      ? `${report.id}: ${languageCount} SDK language${languageCount === 1 ? "" : "s"} passed ${report.fixtureCount} fixture${report.fixtureCount === 1 ? "" : "s"}.`
      : `${report.id}: ${report.issues.length} issue${report.issues.length === 1 ? "" : "s"} across ${languageCount} SDK language${languageCount === 1 ? "" : "s"}.`,
    metadata: cleanObject({
      reportId: report.id,
      sourcePlanId: report.sourcePlanId,
      schemaVersion: report.schemaVersion,
      fixtureCount: report.fixtureCount,
      languages: report.languageReports.map((language) => cleanObject({
        language: language.language,
        passed: language.passed,
        packagePaths: language.packagePaths as JsonValue,
        packageFilesPresent: language.packageFilesPresent,
        quickstartPaths: language.quickstartPaths as JsonValue,
        quickstartFilesPresent: language.quickstartFilesPresent,
        quickstartEvidenceRef: language.quickstartExecution?.evidenceRef,
        quickstartExecutionStatus: language.quickstartExecution?.status,
        quickstartOutput: language.quickstartExecution?.output,
        modelPath: language.modelPath,
        modelPresent: language.modelPresent,
        clientPath: language.clientPath,
        clientPresent: language.clientPresent,
        runnerPath: language.runnerPath,
        runnerPresent: language.runnerPresent,
        evidenceRef: language.execution?.evidenceRef,
        executionStatus: language.execution?.status,
        executionFixtureCount: language.execution?.fixtureCount
      })) as JsonValue,
      issues: report.issues.map((issue) => toJsonValue(issue)) as JsonValue
    })
  };
}

function deploymentTargetEvidence(target: AgentDeploymentTarget): AgentReleaseEvidence {
  return cleanObject({
    id: deploymentTargetEvidenceId(target),
    kind: "deployment_target",
    status: target.status,
    passed: target.status === "ready",
    uri: target.endpoint ?? target.healthUrl,
    fingerprint: stableFingerprint(toJsonValue(cleanObject({
      id: target.id,
      kind: target.kind,
      status: target.status,
      environment: target.environment,
      endpoint: target.endpoint,
      healthUrl: target.healthUrl,
      adapter: target.adapter,
      version: target.version,
      deploymentAdapterReadiness: target.metadata?.deploymentAdapterReadiness
    }))),
    summary: `${target.name ?? target.id}: ${target.kind} ${target.status}`,
    metadata: cleanObject({
      id: target.id,
      name: target.name,
      kind: target.kind,
      status: target.status,
      environment: target.environment,
      endpoint: target.endpoint,
      healthUrl: target.healthUrl,
      adapter: target.adapter,
      version: target.version,
      ...(target.metadata ?? {})
    })
  }) as unknown as AgentReleaseEvidence;
}

function simulationResultEvidence(result: SimulationResult): AgentReleaseEvidence {
  return {
    id: `sim_${result.id}`,
    kind: "simulation_scenario",
    status: result.passed ? "passed" : "failed",
    passed: result.passed,
    score: result.score,
    summary: `${result.id}: ${result.passedTurns}/${result.passedTurns + result.failedTurns} turns passed`
  };
}

function frameworkCheckEvidenceId(result: FrameworkBundleCheckResult): string {
  return `framework_check_${slugReleaseId(result.manifest?.id ?? stableFingerprint(toJsonValue(result)).slice(0, 12))}`;
}

function sdkConformanceReportEvidenceId(report: OmegaSdkConformanceReport): string {
  return `sdk_conformance_${slugReleaseId(report.id)}`;
}

function frameworkCheckBundleLabel(result: FrameworkBundleCheckResult): string {
  return result.manifest?.id ?? "bundle";
}

function deploymentTargetEvidenceId(target: AgentDeploymentTarget): string {
  return `deployment_${slugReleaseId(target.id)}`;
}

function optimizationResultEvidence(result: AgentOptimizationResult): AgentReleaseEvidence {
  return {
    id: `opt_${result.id}`,
    kind: "optimization_run",
    status: result.accepted ? "accepted" : "baseline_retained",
    passed: result.selected.passed,
    score: result.selected.score,
    summary: `Selected ${result.selected.candidate.id} at score ${result.selected.score}`, ...optionalMetadata(cleanObject({ candidateVerdict: optimizationCandidateVerdict(result) }))
  };
}

function workflowOptimizationResultEvidence(result: WorkflowOptimizationResult): AgentReleaseEvidence {
  return {
    id: `workflow_opt_${result.id}`,
    kind: "workflow_optimization_run",
    status: result.accepted ? "accepted" : "baseline_retained",
    passed: result.selected.passed,
    score: result.selected.score,
    summary: `Selected ${result.selected.candidate.id} for workflow ${result.selected.candidate.workflow.id} at score ${result.selected.score}`,
    metadata: cleanObject({
      selectedWorkflowId: result.selected.candidate.workflow.id,
      baselineWorkflowId: result.baseline.candidate.workflow.id,
      accepted: result.accepted, candidateVerdict: optimizationCandidateVerdict(result),
      ...(result.communicationProfile !== undefined ? { communicationProfile: toJsonValue(result.communicationProfile) as JsonValue } : {})
    })
  };
}

export function createAgentReleaseWorkflowRoomProofLinkEvidence(
  link: AgentReleaseWorkflowRoomProofLink
): AgentReleaseEvidence {
  const fingerprint = stableFingerprint(toJsonValue(link));
  return cleanObject({
    id: `workflow_room_proof_${slugReleaseId(link.workflowId)}_${fingerprint.slice(0, 12)}`,
    kind: "workflow_room_proof_link",
    status: link.status,
    passed: workflowRoomProofLinkPassed(link.status),
    score: workflowRoomProofLinkScore(link.status),
    fingerprint,
    uri: `omega://workflow-room-proof-links/${encodeURIComponent(link.workflowId)}/${fingerprint.slice(0, 12)}.json`,
    summary: `${link.headline}: ${link.decision}`,
    metadata: cleanObject({
      protocol: link.protocol,
      workflowId: link.workflowId,
      status: link.status,
      route: link.route,
      releasePinned: link.releasePinned,
      nextAction: link.nextAction,
      metrics: toJsonValue(link.metrics),
      rows: link.rows !== undefined ? toJsonValue(link.rows) : undefined,
      repairExecutionReceiptRefs: link.repairExecutionReceiptRefs !== undefined ? [...link.repairExecutionReceiptRefs] : undefined,
      recheckReceiptRefs: link.recheckReceiptRefs !== undefined ? [...link.recheckReceiptRefs] : undefined,
      proofLink: toJsonValue(link)
    })
  }) as unknown as AgentReleaseEvidence;
}

export function createAgentReleaseWorkflowRoomProofRepairExecution(
  input: AgentReleaseWorkflowRoomProofRepairExecutionInput
): AgentReleaseWorkflowRoomProofRepairExecution {
  if (input.targets.length === 0) {
    throw new Error("Workflow-room proof repair execution requires at least one target.");
  }
  const targets = input.targets.map((target, index) => normalizeWorkflowRoomProofRepairExecutionTarget(target, `targets[${index}]`));
  const blockedTargets = targets.filter((target) => target.status === "blocked").length;
  const skippedTargets = targets.filter((target) => target.status === "skipped").length;
  const repairedTargets = targets.filter((target) => target.status === "repaired").length;
  const recheckedTargets = targets.filter((target) => target.status === "rechecked").length;
  const blockers = Math.max(0, Math.floor(input.blockers ?? blockedTargets));
  const computedStatus: AgentReleaseWorkflowRoomProofRepairExecutionStatus = blockers > 0 || blockedTargets > 0
    ? "blocked"
    : skippedTargets > 0 ? "review" : "ready";
  const status = input.status ?? computedStatus;
  const generatedAt = input.generatedAt ?? nowIso();
  const changeIds = uniqueStrings([...(input.changeIds ?? [])]);
  const evidenceIds = uniqueStrings([...(input.evidenceIds ?? []), ...targets.map((target) => target.evidenceRef).filter((item): item is string => item !== undefined)]);
  const summary = input.summary ??
    `${targets.length} workflow-room proof repair target${targets.length === 1 ? "" : "s"} reviewed by ${input.reviewerAgentId}.`;
  const id = input.id ?? `workflow_room_proof_repair_${slugReleaseId(input.releaseId)}_${stableFingerprint(cleanObject({
    releaseId: input.releaseId,
    agentId: input.agentId,
    workflowId: input.workflowId,
    reviewerAgentId: input.reviewerAgentId,
    repairPacketId: input.repairPacketId,
    comparisonId: input.comparisonId,
    changeIds,
    evidenceIds,
    targets: toJsonValue(targets)
  })).slice(0, 12)}`;
  const fingerprintShape = cleanObject({
    protocol: OMEGA_WORKFLOW_ROOM_PROOF_REPAIR_EXECUTION_PROTOCOL,
    id,
    releaseId: input.releaseId,
    agentId: input.agentId,
    workflowId: input.workflowId,
    reviewerAgentId: input.reviewerAgentId,
    queueItemId: input.queueItemId,
    dispatchLane: input.dispatchLane,
    repairPacketId: input.repairPacketId,
    repairPacketProtocol: input.repairPacketProtocol,
    comparisonId: input.comparisonId,
    comparisonFingerprint: input.comparisonFingerprint,
    generatedAt,
    status,
    targetCount: targets.length,
    repairedTargets,
    recheckedTargets,
    blockedTargets,
    skippedTargets,
    blockers,
    changeIds,
    evidenceIds,
    targets: toJsonValue(targets),
    summary
  });
  const fingerprint = stableFingerprint(fingerprintShape);
  return cleanObject({
    ...(fingerprintShape as unknown as Record<string, JsonValue>),
    passed: status === "ready" || status === "review",
    fingerprint,
    metadata: input.metadata
  }) as unknown as AgentReleaseWorkflowRoomProofRepairExecution;
}

export function agentReleaseWorkflowRoomProofRepairExecutionToProofReceipt(
  execution: AgentReleaseWorkflowRoomProofRepairExecution
): OmegaEvidenceProofReceipt {
  return createOmegaEvidenceProofReceipt({
    status: execution.status === "blocked" ? "failed" : execution.status === "review" ? "warning" : "passed",
    generatedAt: execution.generatedAt,
    surface: "workflow-room-proof-repair",
    subject: {
      kind: "workflow_room_proof_repair_execution",
      id: execution.id,
      ref: execution.releaseId,
      metadata: cleanObject({
        releaseId: execution.releaseId,
        agentId: execution.agentId,
        workflowId: execution.workflowId,
        reviewerAgentId: execution.reviewerAgentId,
        queueItemId: execution.queueItemId,
        dispatchLane: execution.dispatchLane,
        comparisonId: execution.comparisonId,
        repairPacketId: execution.repairPacketId
      })
    },
    checks: workflowRoomProofRepairExecutionChecks(execution),
    evidenceRefs: cleanObject({
      release: [execution.releaseId],
      workflow: execution.workflowId !== undefined ? [execution.workflowId] : undefined,
      repairPacket: execution.repairPacketId !== undefined ? [execution.repairPacketId] : undefined,
      changes: execution.changeIds.length > 0 ? [...execution.changeIds] : undefined,
      evidence: execution.evidenceIds.length > 0 ? [...execution.evidenceIds] : undefined,
      targets: execution.targets.map((target) => target.id)
    }) as Readonly<Record<string, readonly string[]>>,
    metrics: cleanObject({
      targetCount: execution.targetCount,
      repairedTargets: execution.repairedTargets,
      recheckedTargets: execution.recheckedTargets,
      blockedTargets: execution.blockedTargets,
      skippedTargets: execution.skippedTargets,
      blockers: execution.blockers
    }),
    metadata: cleanObject({
      protocol: execution.protocol,
      executionId: execution.id,
      releaseId: execution.releaseId,
      agentId: execution.agentId,
      workflowId: execution.workflowId,
      reviewerAgentId: execution.reviewerAgentId,
      queueItemId: execution.queueItemId,
      dispatchLane: execution.dispatchLane,
      repairPacketId: execution.repairPacketId,
      repairPacketProtocol: execution.repairPacketProtocol,
      comparisonId: execution.comparisonId,
      comparisonFingerprint: execution.comparisonFingerprint,
      fingerprint: execution.fingerprint,
      summary: execution.summary,
      targets: toJsonValue(execution.targets),
      execution: toJsonValue(execution)
    })
  });
}

export function agentReleaseWorkflowRoomProofRepairExecutionFromProofReceipt(
  receipt: OmegaEvidenceProofReceipt
): AgentReleaseWorkflowRoomProofRepairExecution {
  if (receipt.protocol !== "omega-evidence-proof/v0" || receipt.subject.kind !== "workflow_room_proof_repair_execution") {
    throw new Error("Workflow-room proof repair execution receipt must be an omega-evidence-proof/v0 receipt for workflow_room_proof_repair_execution.");
  }
  const metadata = isJsonObject(receipt.metadata) ? receipt.metadata : {};
  if (isAgentReleaseWorkflowRoomProofRepairExecution(metadata.execution)) {
    return metadata.execution;
  }
  const subjectMetadata = isJsonObject(receipt.subject.metadata) ? receipt.subject.metadata : {};
  const targetsValue = metadata.targets;
  if (!Array.isArray(targetsValue) || !targetsValue.every(isAgentReleaseWorkflowRoomProofRepairExecutionTarget)) {
    throw new Error("Workflow-room proof repair execution receipt metadata.targets must contain repair execution targets.");
  }
  const targets = targetsValue as unknown as readonly AgentReleaseWorkflowRoomProofRepairExecutionTarget[];
  const evidenceRefs = isJsonObject(receipt.evidenceRefs) ? receipt.evidenceRefs : {};
  const metrics = isJsonObject(receipt.metrics) ? receipt.metrics : {};
  const workflowId = jsonString(subjectMetadata, "workflowId") ?? jsonString(metadata, "workflowId");
  const queueItemId = jsonString(subjectMetadata, "queueItemId") ?? jsonString(metadata, "queueItemId");
  const dispatchLane = jsonString(subjectMetadata, "dispatchLane") ?? jsonString(metadata, "dispatchLane");
  const repairPacketId = jsonString(subjectMetadata, "repairPacketId") ?? jsonString(metadata, "repairPacketId");
  const repairPacketProtocol = jsonString(subjectMetadata, "repairPacketProtocol") ?? jsonString(metadata, "repairPacketProtocol");
  const comparisonId = jsonString(subjectMetadata, "comparisonId") ?? jsonString(metadata, "comparisonId");
  const comparisonFingerprint = jsonString(subjectMetadata, "comparisonFingerprint") ?? jsonString(metadata, "comparisonFingerprint");
  return createAgentReleaseWorkflowRoomProofRepairExecution({
    id: receipt.subject.id,
    releaseId: requiredText(jsonString(subjectMetadata, "releaseId") ?? jsonString(metadata, "releaseId") ?? receipt.subject.ref, "receipt.subject.ref"),
    agentId: requiredText(jsonString(subjectMetadata, "agentId") ?? jsonString(metadata, "agentId"), "receipt.subject.metadata.agentId"),
    ...(workflowId !== undefined ? { workflowId } : {}),
    reviewerAgentId: requiredText(jsonString(subjectMetadata, "reviewerAgentId") ?? jsonString(metadata, "reviewerAgentId"), "receipt.subject.metadata.reviewerAgentId"),
    ...(queueItemId !== undefined ? { queueItemId } : {}),
    ...(dispatchLane !== undefined ? { dispatchLane } : {}),
    ...(repairPacketId !== undefined ? { repairPacketId } : {}),
    ...(repairPacketProtocol !== undefined ? { repairPacketProtocol } : {}),
    ...(comparisonId !== undefined ? { comparisonId } : {}),
    ...(comparisonFingerprint !== undefined ? { comparisonFingerprint } : {}),
    generatedAt: receipt.generatedAt,
    status: receipt.status === "failed" ? "blocked" : receipt.status === "warning" || receipt.status === "skipped" ? "review" : "ready",
    blockers: numericMetadata(metrics, "blockers"),
    changeIds: uniqueStrings([
      ...jsonStringArray(evidenceRefs, "changes"),
      ...jsonStringArray(metadata, "changeIds")
    ]),
    evidenceIds: uniqueStrings([
      ...jsonStringArray(evidenceRefs, "evidence"),
      ...jsonStringArray(metadata, "evidenceIds")
    ]),
    targets,
    summary: jsonString(metadata, "summary") ?? receipt.checks.at(-1)?.summary ?? "Workflow-room proof repair execution receipt imported.",
    metadata: cleanObject({
      source: "omega-evidence-proof-receipt",
      receipt: toJsonValue(receipt)
    })
  });
}

export function agentReleaseWorkflowRoomProofRepairExecutionToEvidence(
  execution: AgentReleaseWorkflowRoomProofRepairExecution
): AgentReleaseEvidence {
  return cleanObject({
    id: execution.id,
    kind: "workflow_room_proof_repair_execution",
    status: execution.status,
    passed: execution.passed,
    score: execution.status === "ready" ? 1 : execution.status === "review" ? 0.5 : 0,
    fingerprint: execution.fingerprint,
    uri: `omega://workflow-room-proof-repairs/${encodeURIComponent(execution.releaseId)}/${execution.id}.json`,
    summary: execution.summary,
    metadata: cleanObject({
      protocol: execution.protocol,
      releaseId: execution.releaseId,
      agentId: execution.agentId,
      workflowId: execution.workflowId,
      reviewerAgentId: execution.reviewerAgentId,
      queueItemId: execution.queueItemId,
      dispatchLane: execution.dispatchLane,
      repairPacketId: execution.repairPacketId,
      repairPacketProtocol: execution.repairPacketProtocol,
      comparisonId: execution.comparisonId,
      comparisonFingerprint: execution.comparisonFingerprint,
      targetCount: execution.targetCount,
      repairedTargets: execution.repairedTargets,
      recheckedTargets: execution.recheckedTargets,
      blockedTargets: execution.blockedTargets,
      skippedTargets: execution.skippedTargets,
      blockers: execution.blockers,
      changeIds: [...execution.changeIds],
      evidenceIds: [...execution.evidenceIds],
      targets: toJsonValue(execution.targets),
      execution: toJsonValue(execution)
    })
  }) as unknown as AgentReleaseEvidence;
}

export function createAgentReleaseShipCockpitRouteDispatch(
  input: AgentReleaseShipCockpitRouteDispatchInput
): AgentReleaseShipCockpitRouteDispatch {
  const generatedAt = input.generatedAt ?? nowIso();
  const blockers = uniqueStrings([...(input.blockers ?? [])]);
  const status: AgentReleaseShipCockpitRouteDispatchStatus = input.status === "closed" && input.allowed && blockers.length === 0
    ? "closed"
    : "escalated";
  const summary = input.summary ?? (status === "closed"
    ? `${input.action} closed through ${input.command} for ${input.owner}.`
    : `${input.action} escalated through ${input.command} for ${input.owner}${blockers.length > 0 ? `: ${blockers.join("; ")}` : "."}`);
  const id = input.id ?? `ship_cockpit_route_dispatch_${slugReleaseId(input.releaseId)}_${stableFingerprint(cleanObject({
    releaseId: input.releaseId,
    agentId: input.agentId,
    action: input.action,
    laneId: input.laneId,
    command: input.command,
    owner: input.owner,
    generatedAt
  })).slice(0, 12)}`;
  const fingerprintShape = cleanObject({
    protocol: OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_PROTOCOL,
    id,
    releaseId: input.releaseId,
    agentId: input.agentId,
    generatedAt,
    action: input.action,
    laneId: input.laneId,
    command: input.command,
    policy: input.policy,
    operatorRole: input.operatorRole,
    owner: input.owner,
    rollbackReadiness: input.rollbackReadiness,
    memoryRollbackDiffRisk: input.memoryRollbackDiffRisk,
    allowed: input.allowed,
    status,
    blockers,
    closureLatencyMs: input.closureLatencyMs,
    routeSummary: input.routeSummary,
    summary
  });
  const fingerprint = stableFingerprint(fingerprintShape);
  return cleanObject({
    ...(fingerprintShape as unknown as Record<string, JsonValue>),
    passed: status === "closed",
    fingerprint,
    metadata: input.metadata
  }) as unknown as AgentReleaseShipCockpitRouteDispatch;
}

export function agentReleaseShipCockpitRouteDispatchToProofReceipt(
  dispatch: AgentReleaseShipCockpitRouteDispatch
): OmegaEvidenceProofReceipt {
  return createOmegaEvidenceProofReceipt({
    status: dispatch.status === "closed" ? "passed" : "failed",
    generatedAt: dispatch.generatedAt,
    surface: "ship-cockpit-route-dispatch",
    subject: {
      kind: "ship_cockpit_route_dispatch",
      id: dispatch.id,
      ref: dispatch.releaseId,
      metadata: cleanObject({
        releaseId: dispatch.releaseId,
        agentId: dispatch.agentId,
        action: dispatch.action,
        laneId: dispatch.laneId,
        command: dispatch.command,
        owner: dispatch.owner,
        operatorRole: dispatch.operatorRole
      })
    },
    checks: shipCockpitRouteDispatchChecks(dispatch),
    evidenceRefs: cleanObject({
      release: [dispatch.releaseId],
      agent: [dispatch.agentId],
      owner: [dispatch.owner],
      action: [dispatch.action],
      blockers: dispatch.blockers.length > 0 ? [...dispatch.blockers] : undefined
    }) as Readonly<Record<string, readonly string[]>>,
    metrics: cleanObject({
      closed: dispatch.status === "closed" ? 1 : 0,
      escalated: dispatch.status === "escalated" ? 1 : 0,
      blockers: dispatch.blockers.length,
      closureLatencyMs: dispatch.closureLatencyMs
    }),
    metadata: cleanObject({
      protocol: dispatch.protocol,
      dispatchId: dispatch.id,
      releaseId: dispatch.releaseId,
      agentId: dispatch.agentId,
      action: dispatch.action,
      laneId: dispatch.laneId,
      command: dispatch.command,
      policy: dispatch.policy,
      operatorRole: dispatch.operatorRole,
      owner: dispatch.owner,
      rollbackReadiness: dispatch.rollbackReadiness,
      memoryRollbackDiffRisk: dispatch.memoryRollbackDiffRisk,
      allowed: dispatch.allowed,
      status: dispatch.status,
      blockers: [...dispatch.blockers],
      blockerCount: dispatch.blockers.length,
      closureLatencyMs: dispatch.closureLatencyMs,
      routeSummary: dispatch.routeSummary,
      fingerprint: dispatch.fingerprint,
      summary: dispatch.summary,
      dispatch: toJsonValue(dispatch)
    })
  });
}

export function agentReleaseShipCockpitRouteDispatchFromProofReceipt(
  receipt: OmegaEvidenceProofReceipt
): AgentReleaseShipCockpitRouteDispatch {
  if (receipt.protocol !== "omega-evidence-proof/v0" || receipt.subject.kind !== "ship_cockpit_route_dispatch") {
    throw new Error("Ship cockpit route dispatch receipt must be an omega-evidence-proof/v0 receipt for ship_cockpit_route_dispatch.");
  }
  const metadata = isJsonObject(receipt.metadata) ? receipt.metadata : {};
  if (isAgentReleaseShipCockpitRouteDispatch(metadata.dispatch)) {
    return metadata.dispatch;
  }
  const subjectMetadata = isJsonObject(receipt.subject.metadata) ? receipt.subject.metadata : {};
  const metrics = isJsonObject(receipt.metrics) ? receipt.metrics : {};
  const evidenceRefs = isJsonObject(receipt.evidenceRefs) ? receipt.evidenceRefs : {};
  const blockers = uniqueStrings([
    ...jsonStringArray(metadata, "blockers"),
    ...jsonStringArray(evidenceRefs, "blockers")
  ]);
  const closureLatencyMs = jsonNumber(metrics, "closureLatencyMs") ?? jsonNumber(metadata, "closureLatencyMs");
  const routeSummary = jsonString(metadata, "routeSummary");
  return createAgentReleaseShipCockpitRouteDispatch({
    id: receipt.subject.id,
    releaseId: requiredText(jsonString(subjectMetadata, "releaseId") ?? jsonString(metadata, "releaseId") ?? receipt.subject.ref, "receipt.subject.ref"),
    agentId: requiredText(jsonString(subjectMetadata, "agentId") ?? jsonString(metadata, "agentId"), "receipt.subject.metadata.agentId"),
    generatedAt: receipt.generatedAt,
    action: requiredText(jsonString(subjectMetadata, "action") ?? jsonString(metadata, "action"), "receipt.subject.metadata.action"),
    laneId: requiredText(jsonString(subjectMetadata, "laneId") ?? jsonString(metadata, "laneId"), "receipt.subject.metadata.laneId"),
    command: requiredText(jsonString(subjectMetadata, "command") ?? jsonString(metadata, "command"), "receipt.subject.metadata.command"),
    policy: requiredText(jsonString(metadata, "policy"), "receipt.metadata.policy"),
    operatorRole: requiredText(jsonString(subjectMetadata, "operatorRole") ?? jsonString(metadata, "operatorRole"), "receipt.subject.metadata.operatorRole"),
    owner: requiredText(jsonString(subjectMetadata, "owner") ?? jsonString(metadata, "owner"), "receipt.subject.metadata.owner"),
    rollbackReadiness: requiredText(jsonString(metadata, "rollbackReadiness"), "receipt.metadata.rollbackReadiness"),
    memoryRollbackDiffRisk: requiredText(jsonString(metadata, "memoryRollbackDiffRisk"), "receipt.metadata.memoryRollbackDiffRisk"),
    allowed: jsonBoolean(metadata, "allowed") ?? receipt.status === "passed",
    status: receipt.status === "passed" ? "closed" : "escalated",
    blockers,
    ...(closureLatencyMs !== undefined ? { closureLatencyMs } : {}),
    ...(routeSummary !== undefined ? { routeSummary } : {}),
    summary: jsonString(metadata, "summary") ?? receipt.checks.at(-1)?.summary ?? "Ship cockpit route dispatch receipt imported.",
    metadata: cleanObject({
      source: "omega-evidence-proof-receipt",
      receipt: toJsonValue(receipt)
    })
  });
}

export function agentReleaseShipCockpitRouteDispatchToEvidence(
  dispatch: AgentReleaseShipCockpitRouteDispatch
): AgentReleaseEvidence {
  return cleanObject({
    id: dispatch.id,
    kind: "ship_cockpit_route_dispatch",
    status: dispatch.status,
    passed: dispatch.passed,
    score: dispatch.status === "closed" ? 1 : 0,
    fingerprint: dispatch.fingerprint,
    uri: `omega://ship-cockpit-route-dispatches/${encodeURIComponent(dispatch.releaseId)}/${dispatch.id}.json`,
    summary: dispatch.summary,
    metadata: cleanObject({
      protocol: dispatch.protocol,
      releaseId: dispatch.releaseId,
      agentId: dispatch.agentId,
      action: dispatch.action,
      laneId: dispatch.laneId,
      command: dispatch.command,
      policy: dispatch.policy,
      operatorRole: dispatch.operatorRole,
      owner: dispatch.owner,
      rollbackReadiness: dispatch.rollbackReadiness,
      memoryRollbackDiffRisk: dispatch.memoryRollbackDiffRisk,
      allowed: dispatch.allowed,
      status: dispatch.status,
      blockers: [...dispatch.blockers],
      blockerCount: dispatch.blockers.length,
      closureLatencyMs: dispatch.closureLatencyMs,
      routeSummary: dispatch.routeSummary,
      dispatch: toJsonValue(dispatch)
    })
  }) as unknown as AgentReleaseEvidence;
}

export function agentReleaseLaunchEvidenceCommandCenterEvidenceFromProofReceipt(
  receipt: OmegaEvidenceProofReceipt
): AgentReleaseEvidence {
  if (receipt.protocol !== "omega-evidence-proof/v0" || receipt.subject.kind !== "builder_evidence_command_center") {
    throw new Error("Launch evidence command center proof receipt must be an omega-evidence-proof/v0 receipt for builder_evidence_command_center.");
  }
  const metrics = isJsonObject(receipt.metrics) ? receipt.metrics : {};
  const metadata = isJsonObject(receipt.metadata) ? receipt.metadata : {};
  const subjectMetadata = isJsonObject(receipt.subject.metadata) ? receipt.subject.metadata : {};
  const evidenceRefs = isJsonObject(receipt.evidenceRefs) ? receipt.evidenceRefs : {};
  const status = launchEvidenceCommandCenterStatusFromProofReceipt(receipt, subjectMetadata);
  const route = jsonString(subjectMetadata, "route") ?? jsonString(metadata, "route") ?? receipt.subject.ref;
  const routeLabel = jsonString(subjectMetadata, "routeLabel") ?? jsonString(metadata, "routeLabel");
  const lanes = jsonObjectArray(metadata, "lanes");
  const laneIds = uniqueStrings([
    ...jsonStringArray(evidenceRefs, "evidenceCommandLanes"),
    ...lanes.map((lane) => jsonString(lane, "id")).filter((item): item is string => item !== undefined)
  ]);
  const blockedLanes = jsonNumber(metrics, "blockedLanes") ??
    lanes.filter((lane) => jsonString(lane, "tone") === "bad").length;
  const warningLanes = jsonNumber(metrics, "warningLanes") ??
    lanes.filter((lane) => jsonString(lane, "tone") === "warn").length;
  const failedProofReceipts = jsonNumber(metrics, "failedProofReceipts") ?? 0;
  const warningProofReceipts = jsonNumber(metrics, "warningProofReceipts") ?? 0;
  const passed = status === "ready" && receipt.status === "passed" && blockedLanes === 0 && failedProofReceipts === 0;
  const score = status === "ready" ? 1 : status === "needs_evidence" ? 0.65 : 0;
  const routeDetail = routeLabel ?? route ?? "launch evidence";
  return cleanObject({
    id: `launch_evidence_command_center_${slugReleaseId(receipt.subject.id)}`,
    kind: "launch_evidence_command_center",
    status,
    passed,
    score,
    fingerprint: stableFingerprint(toJsonValue(receipt)),
    uri: `omega://proof-receipts/${encodeURIComponent(receipt.subject.id)}`,
    summary: jsonString(metadata, "headline") ??
      `${routeDetail} launch evidence command center ${status.replace(/_/g, " ")}.`,
    metadata: cleanObject({
      ...metrics,
      evidenceCommandProtocol: jsonString(subjectMetadata, "evidenceCommandProtocol") ??
        jsonString(metrics, "evidenceCommandProtocol") ??
        "omega-evidence-command-center/v0",
      proofReceiptProtocol: receipt.protocol,
      proofReceiptSurface: receipt.surface,
      proofReceiptStatus: receipt.status,
      proofReceiptGeneratedAt: receipt.generatedAt,
      proofReceiptSubjectKind: receipt.subject.kind,
      proofReceiptSubjectId: receipt.subject.id,
      route,
      routeLabel,
      status,
      tone: jsonString(subjectMetadata, "tone"),
      headline: jsonString(metadata, "headline"),
      decision: jsonString(metadata, "decision"),
      evidence: jsonString(metadata, "evidence"),
      nextAction: jsonString(metadata, "nextAction"),
      laneIds: laneIds.length > 0 ? laneIds : undefined,
      lanes: lanes.length > 0 ? lanes as unknown as JsonValue : undefined,
      readiness: jsonNumber(metrics, "readiness"),
      proofReceipts: jsonNumber(metrics, "proofReceipts"),
      passedProofReceipts: jsonNumber(metrics, "passedProofReceipts"),
      warningProofReceipts,
      failedProofReceipts,
      releaseGates: jsonNumber(metrics, "releaseGates"),
      requiredProofGates: jsonNumber(metrics, "requiredProofGates"),
      runEvents: jsonNumber(metrics, "runEvents"),
      learningDecisions: jsonNumber(metrics, "learningDecisions"),
      reviewPackets: jsonNumber(metrics, "reviewPackets"),
      blockedLanes,
      warningLanes,
      routes: jsonStringArray(evidenceRefs, "routes"),
      checkCount: receipt.checks.length,
      failedChecks: receipt.checks.filter((check) => check.status === "failed").length,
      warningChecks: receipt.checks.filter((check) => check.status === "warning").length,
      skippedChecks: receipt.checks.filter((check) => check.status === "skipped").length
    })
  }) as unknown as AgentReleaseEvidence;
}

function launchEvidenceCommandCenterStatusFromProofReceipt(
  receipt: OmegaEvidenceProofReceipt,
  subjectMetadata: JsonObject
): "ready" | "needs_evidence" | "blocked" {
  const status = jsonString(subjectMetadata, "status");
  if (status === "ready" || status === "needs_evidence" || status === "blocked") {
    return status;
  }
  if (receipt.status === "passed") {
    return "ready";
  }
  if (receipt.status === "warning" || receipt.status === "skipped") {
    return "needs_evidence";
  }
  return "blocked";
}

export function agentReleaseRealtimeProviderConformanceEvidenceFromProofReceipt(
  receipt: OmegaEvidenceProofReceipt
): AgentReleaseEvidence {
  return agentReleaseProviderConformanceEvidenceFromProofReceipt(
    receipt,
    "realtime_provider_conformance",
    "realtime provider"
  );
}

export function agentReleaseRoboticsProviderConformanceEvidenceFromProofReceipt(
  receipt: OmegaEvidenceProofReceipt
): AgentReleaseEvidence {
  return agentReleaseProviderConformanceEvidenceFromProofReceipt(
    receipt,
    "robotics_provider_conformance",
    "robotics provider"
  );
}

export function agentReleaseWorkflowRuntimeProviderConformanceEvidenceFromProofReceipt(
  receipt: OmegaEvidenceProofReceipt
): AgentReleaseEvidence {
  return agentReleaseProviderConformanceEvidenceFromProofReceipt(
    receipt,
    "workflow_runtime_provider_conformance",
    "workflow runtime provider"
  );
}

export function agentReleasePortableConformanceEvidenceFromProofReceipt(
  receipt: OmegaEvidenceProofReceipt
): AgentReleaseEvidence {
  if (receipt.protocol !== "omega-evidence-proof/v0" ||
    (receipt.subject.kind !== "portable_conformance_matrix" && receipt.subject.kind !== "portable_trace_equality")) {
    throw new Error("Portable conformance proof receipt must be an omega-evidence-proof/v0 receipt for portable_conformance_matrix or portable_trace_equality.");
  }
  const metrics = isJsonObject(receipt.metrics) ? receipt.metrics : {};
  const subjectMetadata = isJsonObject(receipt.subject.metadata) ? receipt.subject.metadata : {};
  const receiptMetadata = isJsonObject(receipt.metadata) ? receipt.metadata : {};
  const matrixId = jsonString(metrics, "matrixId") ??
    jsonString(subjectMetadata, "matrixId") ??
    (receipt.subject.kind === "portable_conformance_matrix" ? receipt.subject.id : undefined);
  const traceEqualityId = jsonString(metrics, "traceEqualityId") ??
    jsonString(subjectMetadata, "traceEqualityId") ??
    (receipt.subject.kind === "portable_trace_equality" ? receipt.subject.id : undefined);
  const evidenceSourceId = matrixId ?? traceEqualityId ?? receipt.subject.id;
  const wireContractId = jsonString(metrics, "wireContractId") ??
    jsonString(subjectMetadata, "wireContractId") ??
    jsonString(receiptMetadata, "wireContractId");
  const evidenceId = receipt.subject.ref !== undefined && receipt.subject.ref !== evidenceSourceId
    ? `portable_conformance_${slugReleaseId(receipt.subject.ref)}_${slugReleaseId(evidenceSourceId)}`
    : `portable_conformance_${slugReleaseId(evidenceSourceId)}`;
  const failedChecks = receipt.checks.filter((check) => check.status === "failed").length;
  const warningChecks = receipt.checks.filter((check) => check.status === "warning").length;
  const skippedChecks = receipt.checks.filter((check) => check.status === "skipped").length;
  const failedCells = jsonNumber(metrics, "failedCells") ?? 0;
  const missingFamilies = jsonStringArray(metrics, "missingFamilies");
  const passed = receipt.status === "passed" || receipt.status === "warning";
  const score = receipt.status === "passed"
    ? 1
    : receipt.status === "warning" ? 0.7 : receipt.status === "skipped" ? 0.35 : 0;
  return cleanObject({
    id: evidenceId,
    kind: "portable_conformance",
    status: receipt.status,
    passed,
    score,
    fingerprint: stableFingerprint(toJsonValue(receipt)),
    uri: `omega://proof-receipts/${encodeURIComponent(receipt.subject.id)}`,
    summary: `${evidenceSourceId} portable common layer conformance ${receipt.status}.`,
    metadata: cleanObject({
      ...metrics,
      receiptKind: receipt.subject.kind,
      matrixId,
      traceEqualityId,
      wireContractId,
      proofReceiptProtocol: receipt.protocol,
      proofReceiptSurface: receipt.surface,
      proofReceiptStatus: receipt.status,
      proofReceiptGeneratedAt: receipt.generatedAt,
      proofReceiptSubjectId: receipt.subject.id,
      releaseId: jsonString(subjectMetadata, "releaseId") ?? jsonString(metrics, "releaseId") ?? receipt.subject.ref,
      requiredCells: jsonNumber(metrics, "requiredCells"),
      passedCells: jsonNumber(metrics, "passedCells"),
      failedCells,
      transportBindings: jsonNumber(metrics, "transportBindings"),
      transportFamilies: jsonNumber(metrics, "transportFamilies"),
      families: jsonStringArray(metrics, "families"),
      requiredFamilies: jsonStringArray(metrics, "requiredFamilies"),
      missingFamilies,
      semanticTraceEqual: jsonBoolean(metrics, "semanticTraceEqual"),
      proofReceiptEqual: jsonBoolean(metrics, "proofReceiptEqual"),
      traceCases: jsonNumber(metrics, "cases"),
      proofReceiptCases: jsonNumber(metrics, "proofReceiptCases"),
      releaseBound: jsonBoolean(metrics, "releaseBound") ?? receipt.subject.ref !== undefined,
      checkCount: receipt.checks.length,
      failedChecks,
      warningChecks,
      skippedChecks
    })
  }) as unknown as AgentReleaseEvidence;
}

export function agentReleaseModelProviderSmokeEvidenceFromProofReceipt(
  receipt: OmegaEvidenceProofReceipt
): AgentReleaseEvidence {
  if (receipt.protocol !== "omega-evidence-proof/v0" || receipt.subject.kind !== "model_provider_smoke") {
    throw new Error("Model provider smoke proof receipt must be an omega-evidence-proof/v0 receipt for model_provider_smoke.");
  }
  const metrics = isJsonObject(receipt.metrics) ? receipt.metrics : {};
  const subjectMetadata = isJsonObject(receipt.subject.metadata) ? receipt.subject.metadata : {};
  const receiptMetadata = isJsonObject(receipt.metadata) ? receipt.metadata : {};
  const providerId = jsonString(metrics, "providerId") ??
    jsonString(subjectMetadata, "providerId") ??
    jsonString(receiptMetadata, "providerId") ??
    receipt.subject.id.replace(/\.smoke$/, "");
  const providerKind = jsonString(metrics, "providerKind") ??
    jsonString(subjectMetadata, "providerKind") ??
    jsonString(receiptMetadata, "providerKind");
  const providerModel = jsonString(metrics, "providerModel") ??
    jsonString(subjectMetadata, "providerModel") ??
    jsonString(receiptMetadata, "providerModel");
  const credentialRef = jsonString(metrics, "credentialRef") ?? jsonString(receiptMetadata, "credentialRef");
  const live = jsonBoolean(metrics, "live") ?? jsonBoolean(subjectMetadata, "live") ?? jsonBoolean(receiptMetadata, "live") ?? false;
  const challengeBound = jsonBoolean(metrics, "challengeBound") ?? jsonBoolean(subjectMetadata, "challengeBound") ?? jsonBoolean(receiptMetadata, "challengeBound");
  const challengePassed = jsonBoolean(metrics, "challengePassed") ?? jsonBoolean(subjectMetadata, "challengePassed") ?? jsonBoolean(receiptMetadata, "challengePassed");
  const challengeId = jsonString(metrics, "challengeId") ?? jsonString(subjectMetadata, "challengeId") ?? jsonString(receiptMetadata, "challengeId");
  const durationMs = jsonNumber(metrics, "durationMs");
  const responseContentLength = jsonNumber(metrics, "responseContentLength");
  const evidenceId = receipt.subject.ref ?? `model_provider_smoke_${slugReleaseId(receipt.subject.id)}`;
  const passed = receipt.status === "passed";
  const score = receipt.status === "passed" ? 1 : receipt.status === "warning" ? 0.6 : receipt.status === "skipped" ? 0.35 : 0;
  return cleanObject({
    id: evidenceId,
    kind: "model_provider_smoke",
    status: receipt.status,
    passed,
    score,
    fingerprint: stableFingerprint(toJsonValue(receipt)),
    uri: `omega://proof-receipts/${encodeURIComponent(receipt.subject.id)}`,
    summary: `${providerId} model provider smoke ${receipt.status}${live ? " with live call" : ""}.`,
    metadata: cleanObject({
      ...metrics,
      providerId,
      providerKind,
      providerModel,
      credentialRef,
      live,
      challengeBound,
      challengePassed,
      challengeId,
      proofReceiptProtocol: receipt.protocol,
      proofReceiptSurface: receipt.surface,
      proofReceiptStatus: receipt.status,
      proofReceiptGeneratedAt: receipt.generatedAt,
      generatedAt: receipt.generatedAt,
      durationMs,
      responseContentLength,
      checkCount: receipt.checks.length,
      failedChecks: receipt.checks.filter((check) => check.status === "failed").length,
      warningChecks: receipt.checks.filter((check) => check.status === "warning").length,
      skippedChecks: receipt.checks.filter((check) => check.status === "skipped").length
    })
  }) as unknown as AgentReleaseEvidence;
}

export function agentReleaseEvidenceFromLiveProofSuite(
  suite: OmegaLiveProofSuite
): AgentReleaseEvidence[] {
  if (suite.protocol !== OMEGA_LIVE_PROOF_SUITE_PROTOCOL || !Array.isArray(suite.checks)) {
    throw new Error("Live proof suite must be an omega-live-proof-suite/v0 artifact.");
  }
  const evidence: AgentReleaseEvidence[] = [];
  for (const check of suite.checks) {
    if (check.receipt === undefined) {
      continue;
    }
    const converted = agentReleaseEvidenceFromLiveProofSuiteCheck(check.receipt);
    if (converted !== undefined) {
      evidence.push(agentReleaseEvidenceWithLiveProofSuiteMetadata(converted, suite, check));
    }
  }
  return evidence;
}

function agentReleaseEvidenceFromLiveProofSuiteCheck(
  receipt: OmegaEvidenceProofReceipt
): AgentReleaseEvidence | undefined {
  if (receipt.protocol !== "omega-evidence-proof/v0") {
    return undefined;
  }
  if (receipt.subject.kind === "model_provider_smoke") {
    return agentReleaseModelProviderSmokeEvidenceFromProofReceipt(receipt);
  }
  if (receipt.subject.kind === "realtime_provider_conformance") {
    return agentReleaseRealtimeProviderConformanceEvidenceFromProofReceipt(receipt);
  }
  if (receipt.subject.kind === "robotics_provider_conformance") {
    return agentReleaseRoboticsProviderConformanceEvidenceFromProofReceipt(receipt);
  }
  if (receipt.subject.kind === "workflow_runtime_provider_conformance") {
    return agentReleaseWorkflowRuntimeProviderConformanceEvidenceFromProofReceipt(receipt);
  }
  if (receipt.subject.kind === "portable_conformance_matrix" || receipt.subject.kind === "portable_trace_equality") {
    return agentReleasePortableConformanceEvidenceFromProofReceipt(receipt);
  }
  if (receipt.subject.kind === "builder_evidence_command_center") {
    return agentReleaseLaunchEvidenceCommandCenterEvidenceFromProofReceipt(receipt);
  }
  return undefined;
}

function agentReleaseEvidenceWithLiveProofSuiteMetadata(
  evidence: AgentReleaseEvidence,
  suite: OmegaLiveProofSuite,
  check: OmegaLiveProofSuiteCheck
): AgentReleaseEvidence {
  return cleanObject({
    ...evidence,
    metadata: cleanObject({
      ...(isJsonObject(evidence.metadata) ? evidence.metadata : {}),
      liveProofSuiteProtocol: suite.protocol,
      liveProofSuiteId: suite.id,
      liveProofSuiteGeneratedAt: suite.generatedAt,
      liveProofSuiteStatus: suite.status,
      liveProofSuiteCheckId: check.id,
      liveProofSuiteCheckKind: check.kind,
      liveProofSuiteCheckRequired: check.required,
      liveProofSuiteCheckStatus: check.status,
      liveProofSuiteCheckCredentialRefs: [...check.credentialRefs]
    })
  }) as unknown as AgentReleaseEvidence;
}

function agentReleaseProviderConformanceEvidenceFromProofReceipt(
  receipt: OmegaEvidenceProofReceipt,
  kind: "realtime_provider_conformance" | "robotics_provider_conformance" | "workflow_runtime_provider_conformance",
  label: string
): AgentReleaseEvidence {
  if (receipt.protocol !== "omega-evidence-proof/v0" || receipt.subject.kind !== kind) {
    throw new Error(`${label} proof receipt must be an omega-evidence-proof/v0 receipt for ${kind}.`);
  }
  const metrics = isJsonObject(receipt.metrics) ? receipt.metrics : {};
  const subjectMetadata = isJsonObject(receipt.subject.metadata) ? receipt.subject.metadata : {};
  const gateFindings = agentReleaseProviderConformanceGateFindingsFromProofReceipt(metrics, receipt.checks);
  const failedGateIds = uniqueStrings([
    ...jsonStringArray(metrics, "failedGateIds"),
    ...gateFindings.filter((gate) => jsonString(gate, "status") === "failed").map((gate) => jsonString(gate, "id")).filter((id): id is string => id !== undefined)
  ]);
  const warningGateIds = uniqueStrings([
    ...jsonStringArray(metrics, "warningGateIds"),
    ...gateFindings.filter((gate) => jsonString(gate, "status") === "warning").map((gate) => jsonString(gate, "id")).filter((id): id is string => id !== undefined)
  ]);
  const skippedGateIds = uniqueStrings([
    ...jsonStringArray(metrics, "skippedGateIds"),
    ...gateFindings.filter((gate) => jsonString(gate, "status") === "skipped").map((gate) => jsonString(gate, "id")).filter((id): id is string => id !== undefined)
  ]);
  const providerId = jsonString(metrics, "providerId") ??
    jsonString(subjectMetadata, "providerId") ??
    receipt.subject.id;
  const adapterId = jsonString(metrics, "adapterId") ?? receipt.subject.id;
  const evidenceId = jsonString(metrics, "conformanceReportId") ??
    receipt.subject.ref ??
    `${kind}_${slugReleaseId(receipt.subject.id)}`;
  const passed = receipt.status === "passed" || receipt.status === "warning";
  const score = receipt.status === "passed" ? 1 : receipt.status === "warning" ? 0.75 : 0;
  return cleanObject({
    id: evidenceId,
    kind,
    status: receipt.status,
    passed,
    score,
    fingerprint: stableFingerprint(toJsonValue(receipt)),
    uri: `omega://proof-receipts/${encodeURIComponent(receipt.subject.id)}`,
    summary: `${providerId} ${label} conformance ${receipt.status}.`,
    metadata: cleanObject({
      ...metrics,
      providerId,
      adapterId,
      proofReceiptProtocol: receipt.protocol,
      proofReceiptSurface: receipt.surface,
      proofReceiptStatus: receipt.status,
      proofReceiptGeneratedAt: receipt.generatedAt,
      failedGateIds,
      warningGateIds,
      skippedGateIds,
      gateFindings: gateFindings.length > 0 ? gateFindings : undefined,
      checkCount: receipt.checks.length,
      failedChecks: receipt.checks.filter((check) => check.status === "failed").length,
      warningChecks: receipt.checks.filter((check) => check.status === "warning").length,
      skippedChecks: receipt.checks.filter((check) => check.status === "skipped").length
    })
  }) as unknown as AgentReleaseEvidence;
}

function agentReleaseProviderConformanceGateFindingsFromProofReceipt(
  metrics: JsonObject,
  checks: OmegaEvidenceProofReceipt["checks"]
): JsonObject[] {
  const fromMetrics = jsonObjectArray(metrics, "gateFindings")
    .map((finding) => {
      const id = jsonString(finding, "id");
      const status = jsonString(finding, "status");
      if (id === undefined || status === undefined) {
        return undefined;
      }
      return cleanObject({
        id,
        label: jsonString(finding, "label") ?? id,
        status,
        summary: jsonString(finding, "summary") ?? jsonString(finding, "label") ?? id
      });
    })
    .filter((finding): finding is JsonObject => finding !== undefined);
  if (fromMetrics.length > 0) {
    return fromMetrics;
  }
  return checks
    .filter((check) => check.status !== "passed")
    .map((check) => cleanObject({
      id: check.id,
      label: check.summary ?? check.id,
      status: check.status,
      summary: check.assertions[0] ?? check.summary ?? check.id
    }));
}

function normalizeWorkflowRoomProofRepairExecutionTarget(
  target: AgentReleaseWorkflowRoomProofRepairExecutionTarget,
  path: string
): AgentReleaseWorkflowRoomProofRepairExecutionTarget {
  if (!workflowRoomProofRepairExecutionTargetStatuses.has(target.status)) {
    throw new Error(`Workflow-room proof repair execution ${path}.status must be repaired, rechecked, blocked, or skipped.`);
  }
  return cleanObject({
    id: requiredText(target.id, `${path}.id`),
    label: requiredText(target.label, `${path}.label`),
    status: target.status,
    route: requiredText(target.route, `${path}.route`),
    evidenceRef: optionalText(target.evidenceRef),
    summary: requiredText(target.summary, `${path}.summary`)
  }) as unknown as AgentReleaseWorkflowRoomProofRepairExecutionTarget;
}

function workflowRoomProofRepairExecutionChecks(
  execution: AgentReleaseWorkflowRoomProofRepairExecution
): OmegaVisualProofReceiptCheck[] {
  const targetAssertions = execution.targets.map((target) => `${target.id}:${target.status}:${target.route}`);
  return [
    {
      id: "repair_performed",
      status: execution.repairedTargets > 0 || execution.recheckedTargets > 0 ? "passed" : execution.blockedTargets > 0 ? "failed" : "warning",
      assertions: [
        `${execution.repairedTargets} repaired target${execution.repairedTargets === 1 ? "" : "s"}`,
        `${execution.recheckedTargets} rechecked target${execution.recheckedTargets === 1 ? "" : "s"}`,
        ...targetAssertions
      ],
      summary: execution.summary
    },
    {
      id: "workflow_room_rechecked",
      status: execution.evidenceIds.length > 0 ? "passed" : "warning",
      assertions: [
        `${execution.evidenceIds.length} workflow-room proof evidence ref${execution.evidenceIds.length === 1 ? "" : "s"}`,
        ...(execution.workflowId !== undefined ? [`workflow=${execution.workflowId}`] : []),
        ...(execution.repairPacketId !== undefined ? [`repairPacket=${execution.repairPacketId}`] : [])
      ],
      summary: execution.evidenceIds.length > 0
        ? "Reviewer-agent repair execution kept release evidence attached for recheck."
        : "Reviewer-agent repair execution was recorded without a release evidence ref."
    },
    {
      id: "release_ready_rechecked",
      status: execution.status === "blocked" ? "failed" : execution.status === "review" ? "warning" : "passed",
      assertions: [
        `status=${execution.status}`,
        `blockers=${execution.blockers}`,
        `blockedTargets=${execution.blockedTargets}`,
        `skippedTargets=${execution.skippedTargets}`
      ],
      summary: execution.status === "ready"
        ? "Workflow-room proof repair was rechecked as release-ready."
        : execution.status === "review"
          ? "Workflow-room proof repair needs reviewer follow-up before promotion."
          : "Workflow-room proof repair remains blocked."
    }
  ];
}

function shipCockpitRouteDispatchChecks(
  dispatch: AgentReleaseShipCockpitRouteDispatch
): OmegaVisualProofReceiptCheck[] {
  return [
    {
      id: "route_allowed",
      status: dispatch.allowed ? "passed" : "failed",
      assertions: [
        `policy=${dispatch.policy}`,
        `role=${dispatch.operatorRole}`,
        `owner=${dispatch.owner}`,
        `lane=${dispatch.laneId}`,
        `allowed=${dispatch.allowed}`
      ],
      summary: dispatch.allowed
        ? "Ship cockpit route was allowed by policy, role, and owner routing."
        : "Ship cockpit route was blocked before command execution."
    },
    {
      id: "owning_command_closed",
      status: dispatch.status === "closed" ? "passed" : "failed",
      assertions: [
        `action=${dispatch.action}`,
        `command=${dispatch.command}`,
        `status=${dispatch.status}`,
        `blockers=${dispatch.blockers.length}`,
        ...(dispatch.closureLatencyMs !== undefined ? [`closureLatencyMs=${dispatch.closureLatencyMs}`] : [])
      ],
      summary: dispatch.status === "closed"
        ? "Owning release command closed the cockpit route."
        : "Owning release command escalated or did not close the cockpit route."
    },
    {
      id: "rollback_context_preserved",
      status: dispatch.rollbackReadiness.length > 0 && dispatch.memoryRollbackDiffRisk.length > 0 ? "passed" : "warning",
      assertions: [
        `rollback=${dispatch.rollbackReadiness}`,
        `memoryRollbackDiffRisk=${dispatch.memoryRollbackDiffRisk}`,
        ...dispatch.blockers.map((blocker) => `blocker=${blocker}`)
      ],
      summary: dispatch.summary
    }
  ];
}

export function isAgentReleaseWorkflowRoomProofLink(value: unknown): value is AgentReleaseWorkflowRoomProofLink {
  if (!isJsonObject(value) || value.protocol !== OMEGA_WORKFLOW_ROOM_PROOF_LINK_PROTOCOL) {
    return false;
  }
  const metrics = value.metrics;
  if (
    typeof value.workflowId !== "string" ||
    !agentReleaseWorkflowRoomProofLinkStatuses.has(value.status as AgentReleaseWorkflowRoomProofLinkStatus) ||
    typeof value.headline !== "string" ||
    typeof value.decision !== "string" ||
    typeof value.nextAction !== "string" ||
    typeof value.releasePinned !== "boolean" ||
    typeof value.route !== "string" ||
    !isJsonObject(metrics)
  ) {
    return false;
  }
  return agentReleaseWorkflowRoomProofLinkMetricKeys.every((key) => {
    const metric = metrics[key];
    return typeof metric === "number" && Number.isFinite(metric);
  }) &&
    (value.rows === undefined || (Array.isArray(value.rows) && value.rows.every(isAgentReleaseWorkflowRoomProofLinkRow)));
}

export function isAgentReleaseWorkflowRoomProofRepairExecution(value: unknown): value is AgentReleaseWorkflowRoomProofRepairExecution {
  if (!isJsonObject(value) || value.protocol !== OMEGA_WORKFLOW_ROOM_PROOF_REPAIR_EXECUTION_PROTOCOL) {
    return false;
  }
  return typeof value.id === "string" &&
    typeof value.releaseId === "string" &&
    typeof value.agentId === "string" &&
    (value.workflowId === undefined || typeof value.workflowId === "string") &&
    typeof value.reviewerAgentId === "string" &&
    (value.queueItemId === undefined || typeof value.queueItemId === "string") &&
    (value.dispatchLane === undefined || typeof value.dispatchLane === "string") &&
    (value.repairPacketId === undefined || typeof value.repairPacketId === "string") &&
    (value.repairPacketProtocol === undefined || typeof value.repairPacketProtocol === "string") &&
    (value.comparisonId === undefined || typeof value.comparisonId === "string") &&
    (value.comparisonFingerprint === undefined || typeof value.comparisonFingerprint === "string") &&
    typeof value.generatedAt === "string" &&
    workflowRoomProofRepairExecutionStatuses.has(value.status as AgentReleaseWorkflowRoomProofRepairExecutionStatus) &&
    typeof value.passed === "boolean" &&
    finiteNumber(value.targetCount) &&
    finiteNumber(value.repairedTargets) &&
    finiteNumber(value.recheckedTargets) &&
    finiteNumber(value.blockedTargets) &&
    finiteNumber(value.skippedTargets) &&
    finiteNumber(value.blockers) &&
    Array.isArray(value.changeIds) &&
    value.changeIds.every((item) => typeof item === "string") &&
    Array.isArray(value.evidenceIds) &&
    value.evidenceIds.every((item) => typeof item === "string") &&
    Array.isArray(value.targets) &&
    value.targets.every(isAgentReleaseWorkflowRoomProofRepairExecutionTarget) &&
    typeof value.summary === "string" &&
    typeof value.fingerprint === "string" &&
    (value.metadata === undefined || isJsonObject(value.metadata));
}

export function isAgentReleaseShipCockpitRouteDispatch(value: unknown): value is AgentReleaseShipCockpitRouteDispatch {
  if (!isJsonObject(value) || value.protocol !== OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_PROTOCOL) {
    return false;
  }
  return typeof value.id === "string" &&
    typeof value.releaseId === "string" &&
    typeof value.agentId === "string" &&
    typeof value.generatedAt === "string" &&
    typeof value.action === "string" &&
    typeof value.laneId === "string" &&
    typeof value.command === "string" &&
    typeof value.policy === "string" &&
    typeof value.operatorRole === "string" &&
    typeof value.owner === "string" &&
    typeof value.rollbackReadiness === "string" &&
    typeof value.memoryRollbackDiffRisk === "string" &&
    typeof value.allowed === "boolean" &&
    shipCockpitRouteDispatchStatuses.has(value.status as AgentReleaseShipCockpitRouteDispatchStatus) &&
    typeof value.passed === "boolean" &&
    Array.isArray(value.blockers) &&
    value.blockers.every((item) => typeof item === "string") &&
    (value.closureLatencyMs === undefined || finiteNumber(value.closureLatencyMs)) &&
    (value.routeSummary === undefined || typeof value.routeSummary === "string") &&
    typeof value.summary === "string" &&
    typeof value.fingerprint === "string" &&
    (value.metadata === undefined || isJsonObject(value.metadata));
}

const agentReleaseWorkflowRoomProofLinkStatuses = new Set<AgentReleaseWorkflowRoomProofLinkStatus>([
  "blocked",
  "review",
  "waiting",
  "running",
  "unproven",
  "proof_ready",
  "release_ready"
]);

const workflowRoomProofRepairExecutionTargetStatuses = new Set<AgentReleaseWorkflowRoomProofRepairExecutionTargetStatus>([
  "repaired",
  "rechecked",
  "blocked",
  "skipped"
]);

const workflowRoomProofRepairExecutionStatuses = new Set<AgentReleaseWorkflowRoomProofRepairExecutionStatus>([
  "ready",
  "review",
  "blocked"
]);

const shipCockpitRouteDispatchStatuses = new Set<AgentReleaseShipCockpitRouteDispatchStatus>([
  "closed",
  "escalated"
]);

const agentReleaseWorkflowRoomProofLinkMetricKeys: readonly (keyof AgentReleaseWorkflowRoomProofLinkMetrics)[] = [
  "pendingGraphProposals",
  "graphReceipts",
  "blockers",
  "teamEvalSuites",
  "teamEvalCases",
  "passedTeamEvalSuites",
  "failedTeamEvalSuites",
  "failedTeamEvalCases",
  "releaseTeamEvalSuites",
  "workflowOptimizationRuns",
  "optimizationAccepted",
  "passedOptimizationRuns",
  "failedOptimizationRuns"
];

function isAgentReleaseWorkflowRoomProofLinkRow(value: unknown): value is AgentReleaseWorkflowRoomProofLinkRow {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.label === "string" &&
    typeof value.value === "string" &&
    typeof value.detail === "string" &&
    (value.tone === undefined || typeof value.tone === "string");
}

function isAgentReleaseWorkflowRoomProofRepairExecutionTarget(value: unknown): value is AgentReleaseWorkflowRoomProofRepairExecutionTarget {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.label === "string" &&
    workflowRoomProofRepairExecutionTargetStatuses.has(value.status as AgentReleaseWorkflowRoomProofRepairExecutionTargetStatus) &&
    typeof value.route === "string" &&
    (value.evidenceRef === undefined || typeof value.evidenceRef === "string") &&
    typeof value.summary === "string";
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function workflowRoomProofLinkEvidenceFromInput(input: AgentReleaseCreateInput): AgentReleaseEvidence[] {
  return uniqueAgentReleaseEvidence((input.workflowRoomProofLinks ?? []).map(createAgentReleaseWorkflowRoomProofLinkEvidence));
}

function workflowRoomProofLinkPassed(status: AgentReleaseWorkflowRoomProofLinkStatus): boolean | undefined {
  if (status === "release_ready") {
    return true;
  }
  if (status === "blocked") {
    return false;
  }
  return undefined;
}

function workflowRoomProofLinkScore(status: AgentReleaseWorkflowRoomProofLinkStatus): number {
  switch (status) {
    case "release_ready": return 1;
    case "proof_ready": return 0.75;
    case "review": return 0.5;
    case "waiting":
    case "running":
    case "unproven": return 0.35;
    case "blocked": return 0;
  }
}

function appProofPromotionDeltaEvidence(delta: AgentReleaseAppProofPromotionDelta): AgentReleaseEvidence {
  const regressions = delta.comparison?.regressions ?? 0;
  const criticalRegressions = delta.comparison?.criticalRegressions ?? 0;
  const passed = delta.status === "compared" ? regressions === 0 : delta.status === "missing_candidate" ? false : undefined;
  return cleanObject({
    id: delta.id,
    kind: "app_proof_promotion_delta",
    status: delta.status,
    passed,
    score: delta.status === "compared"
      ? regressions === 0 ? 1 : criticalRegressions > 0 ? 0 : 0.5
      : delta.status === "missing_baseline" ? 0.35 : 0,
    fingerprint: delta.fingerprint,
    summary: delta.summary,
    metadata: cleanObject({
      targetEnvironment: delta.targetEnvironment,
      candidateReleaseId: delta.candidateReleaseId,
      candidateSourceReleaseId: delta.candidateSourceReleaseId,
      candidateReleaseFingerprint: delta.candidateReleaseFingerprint,
      candidateRecordId: delta.candidateRecordId,
      candidateBundleId: delta.candidateBundleId,
      candidateVersion: delta.candidateVersion,
      baselineReleaseId: delta.baselineReleaseId,
      baselineSourceReleaseId: delta.baselineSourceReleaseId,
      baselineReleaseFingerprint: delta.baselineReleaseFingerprint,
      baselineRecordId: delta.baselineRecordId,
      baselineBundleId: delta.baselineBundleId,
      baselineVersion: delta.baselineVersion,
      comparisonId: delta.comparison?.id,
      comparisonStatus: delta.comparison?.status,
      improvements: delta.comparison?.improvements,
      regressions,
      criticalRegressions,
      generatedAt: delta.generatedAt,
      comparison: delta.comparison !== undefined ? toJsonValue(delta.comparison) : undefined,
      ...(delta.metadata ?? {})
    })
  }) as unknown as AgentReleaseEvidence;
}

export function agentReleaseSubagentReplayComparisonToEvidence(comparison: SubagentSessionReplayComparison): AgentReleaseEvidence {
  const criticalChanges = comparison.changes.filter((change) => change.severity === "critical").length;
  const warningChanges = comparison.changes.filter((change) => change.severity === "warning").length;
  const fingerprint = stableFingerprint(subagentSessionReplayComparisonReleaseShape(comparison));
  return cleanObject({
    id: `subagent_replay_comparison_${slugReleaseId(comparison.baseline.sessionId)}_${slugReleaseId(comparison.candidate.sessionId)}`,
    kind: "subagent_replay_comparison",
    status: comparison.passed ? "passed" : "failed",
    passed: comparison.passed,
    score: comparison.score,
    fingerprint,
    summary: comparison.summary,
    uri: `omega://subagent-session-replay-comparisons/${comparison.id}`,
    metadata: cleanObject({
      protocol: comparison.protocol,
      comparisonId: comparison.id,
      generatedAt: comparison.generatedAt,
      baselineReplayId: comparison.baseline.replayId,
      baselineSessionId: comparison.baseline.sessionId,
      baselineStatus: comparison.baseline.status,
      candidateReplayId: comparison.candidate.replayId,
      candidateSessionId: comparison.candidate.sessionId,
      candidateStatus: comparison.candidate.status,
      profileId: comparison.candidate.profileId,
      baselineProfileId: comparison.baseline.profileId,
      runtime: comparison.candidate.runtime,
      baselineRuntime: comparison.baseline.runtime,
      passed: comparison.passed,
      regressed: comparison.regressed,
      improved: comparison.improved,
      changes: comparison.changes.length,
      criticalChanges,
      warningChanges,
      changeCodes: uniqueStrings(comparison.changes.map((change) => change.code)),
      changeKinds: uniqueStrings(comparison.changes.map((change) => change.kind)),
      criticalChangeCodes: uniqueStrings(comparison.changes
        .filter((change) => change.severity === "critical")
        .map((change) => change.code)),
      warningChangeCodes: uniqueStrings(comparison.changes
        .filter((change) => change.severity === "warning")
        .map((change) => change.code)),
      criticalFindingDelta: comparison.metrics.criticalFindingDelta,
      warningFindingDelta: comparison.metrics.warningFindingDelta,
      durationDeltaMs: comparison.metrics.durationDeltaMs,
      transcriptByteDelta: comparison.metrics.transcriptByteDelta,
      timelineEventDelta: comparison.metrics.timelineEventDelta,
      comparison: subagentSessionReplayComparisonReleaseShape(comparison)
    })
  }) as unknown as AgentReleaseEvidence;
}

// Keep the raw (even redacted) patch diff out of release evidence — the scanned
// proof surface — while preserving stats + file list. The full diff stays in the
// delegated-work ledger artifact for review/grading.
function delegatedWorkArtifactReleaseSafeJson(artifact: OmegaDelegatedWorkArtifact): JsonObject {
  const json = delegatedWorkArtifactToJson(artifact);
  if (isOmegaWorkerPatchCapture(artifact) && json.diff !== undefined) {
    return cleanObject({ ...json, diff: undefined, diffOmittedFromEvidence: true });
  }
  return json;
}

export function agentReleaseDelegatedWorkArtifactToEvidence(artifact: OmegaDelegatedWorkArtifact): AgentReleaseEvidence {
  const summary = delegatedWorkArtifactReleaseSummary(artifact);
  const artifactId = jsonString(summary, "artifactId") ?? "delegated-work-artifact";
  const kind = jsonString(summary, "artifactKind") ?? "delegated_work_artifact";
  const status = jsonString(summary, "status") ?? "unknown";
  const passed = delegatedWorkArtifactReleasePassed(kind, status);
  const fingerprint = stableFingerprint(delegatedWorkArtifactToJson(artifact));
  return cleanObject({
    id: `delegated_work_artifact_${slugReleaseId(artifactId)}`,
    kind: "delegated_work_artifact",
    status: passed ? "passed" : status === "needs_review" || status === "partially_merged" || status === "active" || status === "degraded" ? "warning" : "failed",
    passed,
    score: passed ? 1 : 0,
    fingerprint,
    summary: `${kind} ${artifactId} ${passed ? "ready" : "not ready"} (${status}).`,
    uri: `omega://delegated-work-artifacts/${artifactId}`,
    metadata: cleanObject({
      ...summary,
      artifact: delegatedWorkArtifactReleaseSafeJson(artifact)
    })
  }) as unknown as AgentReleaseEvidence;
}

export function agentReleaseDelegatedWorkArtifactRecordToEvidence(record: OmegaDelegatedWorkArtifactRecord): AgentReleaseEvidence {
  const evidence = agentReleaseDelegatedWorkArtifactToEvidence(record.artifact);
  const recordJson = toJsonValue(omegaDelegatedWorkArtifactRecordToJson(record)) as JsonObject;
  const safeRecordJson: JsonObject = isOmegaWorkerPatchCapture(record.artifact)
    ? cleanObject({ ...recordJson, artifact: delegatedWorkArtifactReleaseSafeJson(record.artifact) })
    : recordJson;
  return cleanObject({
    ...evidence,
    id: `delegated_work_artifact_${slugReleaseId(record.id)}`,
    fingerprint: record.fingerprint,
    summary: `${record.kind} record ${record.id} ${evidence.passed === true ? "ready" : "not ready"} (${record.status}).`,
    uri: `omega://delegated-work-artifact-records/${record.id}`,
    metadata: cleanObject({
      ...evidence.metadata,
      record: safeRecordJson,
      recordId: record.id,
      recordKind: record.kind,
      recordSource: record.source,
      recordTags: [...record.tags]
    })
  }) as unknown as AgentReleaseEvidence;
}

function delegatedWorkArtifactReleaseSummary(artifact: OmegaDelegatedWorkArtifact): JsonObject {
  switch (artifact.protocol) {
    case "omega-worktree-lease/v0": {
      const summary = summarizeOmegaWorktreeLease(artifact);
      return cleanObject({
        artifactKind: "worktree_lease",
        artifactId: artifact.leaseId,
        status: artifact.status,
        createdAt: artifact.createdAt,
        ...summary
      });
    }
    case "omega-worktree-scope-handoff-eval/v0": {
      const summary = summarizeOmegaWorktreeScopeHandoffEval(artifact);
      return cleanObject({
        artifactKind: "worktree_scope_handoff_eval",
        artifactId: artifact.evalId,
        evalId: artifact.evalId,
        planId: artifact.planId,
        sessionId: artifact.sessionId,
        workItemId: artifact.workItemId,
        captureId: artifact.captureId,
        status: artifact.status,
        evaluatedAt: artifact.evaluatedAt,
        ...summary
      });
    }
    case "omega-delegated-work-session/v0": {
      const summary = summarizeDelegatedWorkSession(artifact);
      return cleanObject({
        artifactKind: "delegated_work_session",
        artifactId: artifact.sessionId,
        sessionId: artifact.sessionId,
        planId: artifact.planId,
        workItemId: artifact.workItemId,
        status: artifact.status,
        createdAt: artifact.createdAt,
        updatedAt: artifact.updatedAt,
        ...summary
      });
    }
    case "omega-code-review-receipt/v0": {
      const summary = summarizeOmegaCodeReviewReceipt(artifact);
      return cleanObject({
        artifactKind: "code_review_receipt",
        artifactId: artifact.receiptId,
        receiptId: artifact.receiptId,
        sessionId: artifact.sessionId,
        planId: artifact.planId,
        workItemId: artifact.workItemId,
        status: artifact.status,
        risk: artifact.risk,
        reviewedAt: artifact.reviewedAt,
        ...summary
      });
    }
    case "omega-merge-reconciliation-receipt/v0": {
      const summary = summarizeOmegaMergeReconciliationReceipt(artifact);
      return cleanObject({
        artifactKind: "merge_reconciliation_receipt",
        artifactId: artifact.receiptId,
        receiptId: artifact.receiptId,
        status: artifact.status,
        reconciledAt: artifact.reconciledAt,
        sessionIds: [...artifact.sessionIds],
        reviewReceiptIds: [...artifact.reviewReceiptIds],
        ...summary
      });
    }
    case "omega-rest-cycle-consolidation/v0": {
      const summary = summarizeOmegaRestCycleConsolidation(artifact);
      return cleanObject({
        artifactKind: "rest_cycle_consolidation",
        artifactId: artifact.receiptId,
        receiptId: artifact.receiptId,
        status: artifact.status,
        consolidatedAt: artifact.consolidatedAt,
        sessionIds: [...artifact.sessionIds],
        reviewReceiptIds: [...artifact.reviewReceiptIds],
        mergeReceiptIds: [...artifact.mergeReceiptIds],
        ...summary
      });
    }
    case "omega-delegated-work-dispatch-plan/v0": {
      const summary = summarizeOmegaDelegatedWorkDispatchPlan(artifact);
      return cleanObject({
        artifactKind: "dispatch_plan",
        artifactId: artifact.planId,
        planId: artifact.planId,
        sessionId: artifact.sessionId,
        status: artifact.status,
        createdAt: artifact.createdAt,
        updatedAt: artifact.updatedAt,
        workItemIds: artifact.workItems.map((item) => item.workItemId),
        ...summary
      });
    }
    case "omega-delegated-work-dispatch-run/v0": {
      const summary = summarizeOmegaDelegatedWorkDispatchRunReceipt(artifact);
      return cleanObject({
        artifactKind: "dispatch_run_receipt",
        artifactId: artifact.receiptId,
        receiptId: artifact.receiptId,
        planId: artifact.planId,
        sessionId: artifact.sessionId,
        status: artifact.status,
        createdAt: artifact.createdAt,
        dispatchPlanRecordId: artifact.dispatchPlanRecordId,
        delegatedWorkRecordIds: [...artifact.delegatedWorkRecordIds],
        ...summary
      });
    }
    case "omega-delegated-worker-supervisor-pool/v0": {
      const summary = summarizeOmegaDelegatedWorkerSupervisorPoolReceipt(artifact);
      return cleanObject({
        artifactKind: "worker_supervisor_pool_receipt",
        artifactId: artifact.receiptId,
        receiptId: artifact.receiptId,
        poolId: artifact.poolId,
        planId: artifact.planId,
        sessionId: artifact.sessionId,
        status: artifact.status,
        score: artifact.metrics.completionRate * artifact.metrics.acknowledgementRate * artifact.metrics.nonFailureRate,
        createdAt: artifact.createdAt,
        retryDeliveryIds: [...artifact.retryDeliveryIds],
        delegatedWorkRecordIds: [...artifact.delegatedWorkRecordIds],
        ...summary
      });
    }
    case "omega-delegated-worker-supervisor-pool-eval/v0": {
      const summary = summarizeOmegaDelegatedWorkerSupervisorPoolEval(artifact);
      return cleanObject({
        artifactKind: "worker_supervisor_pool_eval",
        artifactId: artifact.evalId,
        evalId: artifact.evalId,
        receiptId: artifact.receiptId,
        poolId: artifact.poolId,
        planId: artifact.planId,
        sessionId: artifact.sessionId,
        status: artifact.status,
        score: artifact.score,
        evaluatedAt: artifact.evaluatedAt,
        supervisorPoolRecordId: artifact.supervisorPoolRecordId,
        ...summary
      });
    }
    case "omega-interactive-worker-session/v0": {
      const summary = summarizeOmegaInteractiveWorkerSession(artifact);
      return cleanObject({
        artifactKind: "interactive_worker_session",
        artifactId: artifact.receiptId,
        receiptId: artifact.receiptId,
        sessionId: artifact.sessionId,
        mailboxSessionId: artifact.mailboxSessionId,
        planId: artifact.planId,
        workItemId: artifact.workItemId,
        status: artifact.status,
        score: artifact.metrics.bidirectional ? artifact.metrics.responseCoverageRate * artifact.metrics.acknowledgementRate : 0,
        createdAt: artifact.createdAt,
        capturedAt: artifact.capturedAt,
        turns: artifact.turns.length,
        ...summary
      });
    }
    case "omega-interactive-worker-session-eval/v0": {
      const summary = summarizeOmegaInteractiveWorkerSessionEval(artifact);
      return cleanObject({
        artifactKind: "interactive_worker_session_eval",
        artifactId: artifact.evalId,
        evalId: artifact.evalId,
        receiptId: artifact.receiptId,
        sessionId: artifact.sessionId,
        planId: artifact.planId,
        workItemId: artifact.workItemId,
        status: artifact.status,
        score: artifact.score,
        evaluatedAt: artifact.evaluatedAt,
        interactiveSessionRecordId: artifact.interactiveSessionRecordId,
        ...summary
      });
    }
    case "omega-interactive-worker-responder-policy-optimization/v0": {
      const summary = summarizeOmegaInteractiveWorkerResponderPolicyOptimizationProfile(artifact);
      return cleanObject({
        artifactKind: "responder_policy_optimization_profile",
        artifactId: artifact.profileId,
        profileId: artifact.profileId,
        planId: artifact.planId,
        sessionId: artifact.sessionId,
        status: artifact.status,
        score: artifact.averageScore,
        createdAt: artifact.createdAt,
        sourceEvalIds: [...artifact.sourceEvalIds],
        ...summary
      });
    }
    case "omega-capability-runtime-mesh-plan/v0": {
      const summary = summarizeOmegaCapabilityRuntimeMeshPlan(artifact);
      return cleanObject({
        artifactKind: "capability_runtime_mesh_plan",
        artifactId: artifact.meshId,
        meshId: artifact.meshId,
        planId: artifact.planId,
        sessionId: artifact.sessionId,
        status: artifact.status,
        score: artifact.metrics.admissionCoverageRate * artifact.metrics.controlReadinessRate,
        createdAt: artifact.createdAt,
        updatedAt: artifact.updatedAt,
        lanes: artifact.lanes.map((lane) => lane.laneId),
        ...summary
      });
    }
    case "omega-code-agent-session/v0": {
      const summary = summarizeOmegaCodeAgentSession(artifact);
      return cleanObject({
        artifactKind: "code_agent_session",
        artifactId: artifact.caseFileId,
        caseFileId: artifact.caseFileId,
        planId: artifact.planId,
        workItemId: artifact.workItemId,
        sessionId: artifact.sessionId,
        mailboxSessionId: artifact.mailboxSessionId,
        status: artifact.status,
        createdAt: artifact.createdAt,
        updatedAt: artifact.updatedAt,
        latestInteractiveSessionRecordId: artifact.latestInteractiveSession?.id,
        latestEvalRecordId: artifact.latestEval?.id,
        delegatedWorkRecordIds: artifact.delegatedWorkRecords.map((record) => record.id),
        replSessionRecordIds: (artifact.replSessionRecords ?? []).map((record) => record.id),
        patchRecordIds: artifact.patchRecords.map((record) => record.id),
        dispatchRunRecordIds: artifact.dispatchRunRecords.map((record) => record.id),
        workerPoolRecordIds: artifact.workerPoolRecords.map((record) => record.id),
        ...summary
      });
    }
    case "omega-code-worker-repl-session/v0": {
      const summary = summarizeOmegaCodeWorkerReplSession(artifact);
      return cleanObject({
        artifactKind: "code_worker_repl_session",
        artifactId: artifact.replSessionId,
        replSessionId: artifact.replSessionId,
        sessionId: artifact.sessionId,
        status: artifact.status,
        createdAt: artifact.createdAt,
        turnsProcessed: artifact.turnsProcessed,
        failedTurns: artifact.failedTurns,
        stoppedReason: artifact.stoppedReason,
        ...summary
      });
    }
    case "omega-code-worker-prototype-proof/v0": {
      const summary = summarizeOmegaCodeWorkerPrototypeProof(artifact);
      return cleanObject({
        artifactKind: "code_worker_prototype_proof",
        artifactId: artifact.proofId,
        proofId: artifact.proofId,
        sessionId: artifact.sessionId,
        status: artifact.status,
        passed: artifact.passed,
        readinessStatus: artifact.readinessStatus,
        generatedAt: artifact.generatedAt,
        latestInteractiveSessionRecordId: artifact.latestSession?.id,
        latestEvalRecordId: artifact.latestEval?.id,
        latestReplSessionRecordId: artifact.latestReplSession?.id,
        ...summary
      });
    }
    case "omega-delegated-work-dispatch-run-eval/v0": {
      const summary = summarizeOmegaDelegatedWorkDispatchRunEval(artifact);
      return cleanObject({
        artifactKind: "dispatch_run_eval",
        artifactId: artifact.evalId,
        evalId: artifact.evalId,
        receiptId: artifact.receiptId,
        planId: artifact.planId,
        sessionId: artifact.sessionId,
        status: artifact.status,
        score: artifact.score,
        evaluatedAt: artifact.evaluatedAt,
        dispatchRunRecordId: artifact.dispatchRunRecordId,
        ...summary
      });
    }
    case "omega-delegated-work-team-optimization/v0": {
      const summary = summarizeOmegaDelegatedWorkTeamOptimizationProfile(artifact);
      return cleanObject({
        artifactKind: "team_optimization_profile",
        artifactId: artifact.profileId,
        profileId: artifact.profileId,
        planId: artifact.planId,
        sessionId: artifact.sessionId,
        status: artifact.status,
        score: artifact.averageScore,
        createdAt: artifact.createdAt,
        sourceEvalIds: [...artifact.sourceEvalIds],
        ...summary
      });
    }
    case "omega-worker-patch-capture/v0": {
      const summary = summarizeOmegaWorkerPatchCapture(artifact);
      return cleanObject({
        artifactKind: "worker_patch_capture",
        artifactId: artifact.captureId,
        sessionId: artifact.sessionId,
        planId: artifact.planId,
        workItemId: artifact.workItemId,
        status: artifact.status,
        createdAt: artifact.createdAt,
        ...summary
      });
    }
    case "omega-worker-patch-comparison/v0": {
      const summary = summarizeOmegaWorkerPatchComparison(artifact);
      return cleanObject({
        artifactKind: "worker_patch_comparison",
        artifactId: artifact.comparisonId,
        status: artifact.status,
        createdAt: artifact.createdAt,
        baseCaptureId: artifact.baseCaptureId,
        candidateCaptureId: artifact.candidateCaptureId,
        ...summary
      });
    }
    case "omega-worker-patch-policy-eval/v0": {
      const summary = summarizeOmegaWorkerPatchPolicyEval(artifact);
      return cleanObject({
        artifactKind: "worker_patch_policy_eval",
        artifactId: artifact.evalId,
        status: artifact.status,
        riskLevel: artifact.riskLevel,
        evaluatedAt: artifact.evaluatedAt,
        captureId: artifact.captureId,
        ...summary
      });
    }
    case "omega-code-worker-patch-release-gate/v0": {
      const summary = summarizeOmegaCodeWorkerPatchReleaseGate(artifact);
      return cleanObject({
        artifactKind: "code_worker_patch_release_gate",
        artifactId: artifact.gateId,
        gateId: artifact.gateId,
        patchRef: artifact.patchRef,
        sessionId: artifact.sessionId,
        planId: artifact.planId,
        workItemId: artifact.workItemId,
        status: artifact.stage,
        openedAt: artifact.openedAt,
        updatedAt: artifact.updatedAt,
        requiredStages: [...artifact.requiredStages],
        ...summary
      });
    }
    case "omega-worker-recovery-execution/v0": {
      const summary = summarizeOmegaWorkerRecoveryExecution(artifact);
      const status = artifact.counts.missing > 0
        ? "attention_required"
        : artifact.counts.resumed > 0 ||
            artifact.counts.restarted > 0 ||
            artifact.counts.needsInput > 0 ||
            artifact.counts.redelivered > 0 ||
            artifact.counts.alreadyRedelivered > 0 ||
            artifact.counts.transitionsApplied > 0
          ? "applied"
          : "blocked";
      return cleanObject({
        artifactKind: "worker_recovery_execution",
        artifactId: artifact.executionId,
        executionId: artifact.executionId,
        planId: artifact.planId,
        planFingerprint: artifact.planFingerprint,
        status,
        at: artifact.at,
        ...summary
      });
    }
  }
}

function delegatedWorkArtifactReleasePassed(kind: string, status: string): boolean {
  if (kind === "worktree_lease") {
    return status === "released";
  }
  if (kind === "worktree_scope_handoff_eval") {
    return status === "passed";
  }
  if (kind === "delegated_work_session") {
    return status === "succeeded";
  }
  if (kind === "code_review_receipt") {
    return status === "approved";
  }
  if (kind === "merge_reconciliation_receipt") {
    return status === "merged";
  }
  if (kind === "rest_cycle_consolidation") {
    return status === "ready";
  }
  if (kind === "dispatch_plan") {
    return status === "ready" || status === "dispatched";
  }
  if (kind === "dispatch_run_receipt") {
    return status === "succeeded";
  }
  if (kind === "worker_supervisor_pool_receipt") {
    return status === "ready";
  }
  if (kind === "worker_supervisor_pool_eval") {
    return status === "passed";
  }
  if (kind === "interactive_worker_session") {
    return status === "ready";
  }
  if (kind === "interactive_worker_session_eval") {
    return status === "passed";
  }
  if (kind === "responder_policy_optimization_profile") {
    return status === "ready";
  }
  if (kind === "code_agent_session") {
    return status === "ready";
  }
  if (kind === "code_worker_repl_session") {
    return status === "succeeded";
  }
  if (kind === "code_worker_prototype_proof") {
    return status === "passed";
  }
  if (kind === "dispatch_run_eval") {
    return status === "passed";
  }
  if (kind === "team_optimization_profile") {
    return status === "ready";
  }
  if (kind === "worker_patch_capture") {
    return status === "captured";
  }
  if (kind === "worker_patch_comparison") {
    return status === "identical" || status === "compatible" || status === "empty";
  }
  if (kind === "worker_patch_policy_eval") {
    return status === "passed";
  }
  if (kind === "code_worker_patch_release_gate") {
    return status === "consolidated";
  }
  if (kind === "worker_recovery_execution") {
    return status === "applied";
  }
  return false;
}

export function agentReleaseAgentOrchestrationReceiptToEvidence(receipt: AgentOrchestrationReceipt): AgentReleaseEvidence {
  const blockerIssues = receipt.issues.filter((issue) => issue.severity === "blocker");
  const warningIssues = receipt.issues.filter((issue) => issue.severity === "warning");
  const passedGates = receipt.gates.filter((gateItem) => gateItem.status === "passed").length;
  const warningGates = receipt.gates.filter((gateItem) => gateItem.status === "warning").length;
  const blockedGates = receipt.gates.filter((gateItem) => gateItem.status === "blocked").length;
  const skippedGates = receipt.gates.filter((gateItem) => gateItem.status === "skipped").length;
  const ready = receipt.status === "ready";
  return cleanObject({
    id: `agent_orchestration_receipt_${slugReleaseId(receipt.receiptId)}`,
    kind: "agent_orchestration_receipt",
    status: receipt.status,
    passed: ready,
    score: ready ? 1 : receipt.status === "needs_review" ? 0.5 : 0,
    fingerprint: receipt.fingerprint,
    uri: `omega://agent-orchestration-receipts/${encodeURIComponent(receipt.receiptId)}.json`,
    summary: `${receipt.status === "ready" ? "Ready" : receipt.status === "needs_review" ? "Review-needed" : "Blocked"} agent orchestration receipt ${receipt.receiptId} covers ${receipt.metrics.completedWorkItems}/${receipt.metrics.workItemCount} completed work item${receipt.metrics.workItemCount === 1 ? "" : "s"}.`,
    metadata: cleanObject({
      protocol: receipt.protocol,
      receiptId: receipt.receiptId,
      planId: receipt.planId,
      generatedAt: receipt.generatedAt,
      status: receipt.status,
      objective: receipt.objective,
      traceId: receipt.traceId,
      conversationId: receipt.conversationId,
      ready,
      participantCount: receipt.metrics.participantCount,
      requiredParticipantCount: receipt.metrics.requiredParticipantCount,
      workItemCount: receipt.metrics.workItemCount,
      delegatedWorkItems: receipt.metrics.delegatedWorkItems,
      completedWorkItems: receipt.metrics.completedWorkItems,
      failedWorkItems: receipt.metrics.failedWorkItems,
      reviewedWorkItems: receipt.metrics.reviewedWorkItems,
      mergedWorkItems: receipt.metrics.mergedWorkItems,
      consolidatedWorkItems: receipt.metrics.consolidatedWorkItems,
      contextLeaseCount: receipt.metrics.contextLeaseCount,
      commitmentCount: receipt.metrics.commitmentCount,
      fulfilledCommitments: receipt.metrics.fulfilledCommitments,
      openCommitments: receipt.metrics.openCommitments,
      dependencyViolations: receipt.metrics.dependencyViolations,
      expectedEvidenceRefs: receipt.metrics.expectedEvidenceRefs,
      observedEvidenceRefs: receipt.metrics.observedEvidenceRefs,
      gates: receipt.gates.length,
      passedGates,
      warningGates,
      blockedGates,
      skippedGates,
      issues: receipt.issues.length,
      blockers: blockerIssues.length,
      warnings: warningIssues.length,
      evidenceRefs: [...receipt.evidenceRefs],
      nextActions: [...receipt.nextActions],
      issueCodes: uniqueStrings(receipt.issues.map((issue) => issue.code)),
      blockerCodes: uniqueStrings(blockerIssues.map((issue) => issue.code)),
      warningCodes: uniqueStrings(warningIssues.map((issue) => issue.code)),
      gatePhases: uniqueStrings(receipt.gates.map((gateItem) => gateItem.phase)),
      receiptSummary: summarizeAgentOrchestrationReceipt(receipt),
      receipt: toJsonValue(receipt)
    })
  }) as unknown as AgentReleaseEvidence;
}

function subagentSessionReplayComparisonReleaseShape(comparison: SubagentSessionReplayComparison): JsonObject {
  return cleanObject({
    protocol: comparison.protocol,
    id: comparison.id,
    generatedAt: comparison.generatedAt,
    baseline: toJsonValue(comparison.baseline),
    candidate: toJsonValue(comparison.candidate),
    passed: comparison.passed,
    regressed: comparison.regressed,
    improved: comparison.improved,
    score: comparison.score,
    summary: comparison.summary,
    metrics: toJsonValue(comparison.metrics),
    changes: toJsonValue(comparison.changes),
    metadata: comparison.metadata
  });
}

function defaultAppProofPromotionDeltaSummary(
  input: AgentReleaseAppProofPromotionDeltaCreateInput,
  status: AgentReleaseAppProofPromotionDeltaStatus
): string {
  if (status === "missing_candidate") {
    return `Release ${input.candidateReleaseId} has no saved app proof bundle.`;
  }
  if (status === "missing_baseline") {
    return `No promoted app proof baseline exists for ${input.targetEnvironment}.`;
  }
  return input.comparison?.summary ?? "App proof promotion delta compared against the promoted baseline.";
}

function workflowCommunicationProfileEvidenceFromInput(input: AgentReleaseCreateInput): AgentReleaseEvidence[] {
  const evidence: AgentReleaseEvidence[] = [];
  if (input.workflowCommunicationAdaptation !== undefined) {
    evidence.push(workflowCommunicationAdaptationEvidence(input.workflowCommunicationAdaptation));
  }
  if (input.workflowCommunicationProfile !== undefined) {
    evidence.push(workflowCommunicationProfileEvidence(input.workflowCommunicationProfile, "attached"));
  }
  if (input.workflowOptimizationResult?.communicationProfile !== undefined) {
    evidence.push(workflowCommunicationProfileEvidence(input.workflowOptimizationResult.communicationProfile, `optimization_${input.workflowOptimizationResult.id}`));
  }
  for (const policy of input.workflowCommunicationPolicies ?? []) {
    evidence.push(workflowCommunicationProfileEvidence(policy.profile, `policy_${policy.policyId}_v${policy.version}`));
  }
  const seen = new Set<string>();
  return evidence.filter((item) => {
    if (seen.has(item.id)) {
      return false;
    }
    seen.add(item.id);
    return true;
  });
}

function workflowCommunicationPolicyEvidenceFromInput(input: AgentReleaseCreateInput): AgentReleaseEvidence[] {
  const seen = new Set<string>();
  return (input.workflowCommunicationPolicies ?? [])
    .map(workflowCommunicationPolicyEvidence)
    .filter((item) => {
      if (seen.has(item.id)) {
        return false;
      }
      seen.add(item.id);
      return true;
    });
}

function modelRoutePolicyEvidenceFromInput(input: AgentReleaseCreateInput): AgentReleaseEvidence[] {
  const seen = new Set<string>();
  return (input.modelRoutePolicies ?? [])
    .map(modelRoutePolicyEvidence)
    .filter((item) => {
      if (seen.has(item.id)) {
        return false;
      }
      seen.add(item.id);
      return true;
    });
}

function a2aTrustDispatchEvidenceFromInput(input: AgentReleaseCreateInput): AgentReleaseEvidence[] {
  const seen = new Set<string>();
  return (input.a2aTrustDispatches ?? [])
    .map(a2aTrustDispatchEvidence)
    .filter((item) => {
      if (seen.has(item.id)) {
        return false;
      }
      seen.add(item.id);
      return true;
    });
}

function workflowCommunicationAdaptationEvidence(result: AdaptiveWorkflowCommunicationOptimizationResult): AgentReleaseEvidence {
  const profileId = result.profile.id ?? result.id;
  return {
    id: `workflow_comm_profile_${slugReleaseId(profileId)}`,
    kind: "workflow_communication_profile",
    status: result.evidenceCount > 0 ? "adapted" : "profile_reviewed",
    passed: true,
    score: result.evidenceCount > 0 ? 1 : 0.75,
    summary: `Communication profile ${profileId} derived from ${result.evidenceCount} workflow eval evidence item${result.evidenceCount === 1 ? "" : "s"}.`,
    metadata: cleanObject({
      profileId,
      strictness: result.strictness,
      evidenceCount: result.evidenceCount,
      recommendations: result.recommendations.length,
      recommendationFocuses: uniqueStrings(result.recommendations.map((recommendation) => recommendation.focus)),
      sourceEvalResultIds: [...result.sourceEvalResultIds],
      profile: toJsonValue(result.profile) as JsonValue,
      ...(result.metadata !== undefined ? { adaptationMetadata: toJsonValue(result.metadata) as JsonValue } : {})
    })
  };
}

function workflowCommunicationProfileEvidence(profile: WorkflowCommunicationOptimizationProfile, source: string): AgentReleaseEvidence {
  const profileId = profile.id ?? `profile_${stableFingerprint(toJsonValue(profile)).slice(0, 12)}`;
  return {
    id: `workflow_comm_profile_${slugReleaseId(profileId)}`,
    kind: "workflow_communication_profile",
    status: "profile_attached",
    passed: true,
    score: 1,
    summary: `Communication profile ${profileId} attached from ${source}.`,
    metadata: cleanObject({
      profileId,
      source,
      evidenceCount: 0,
      recommendations: 0,
      profile: toJsonValue(profile) as JsonValue
    })
  };
}

function workflowCommunicationPolicyEvidence(record: WorkflowCommunicationPolicyRecord): AgentReleaseEvidence {
  const releaseReady = record.status === "accepted" || record.status === "promoted";
  return {
    id: `workflow_comm_policy_${slugReleaseId(record.id)}`,
    kind: "workflow_communication_policy",
    status: record.status,
    passed: releaseReady,
    score: record.status === "promoted" ? 1 : record.status === "accepted" ? 0.9 : record.status === "candidate" ? 0.4 : 0,
    fingerprint: record.fingerprint,
    summary: `Communication policy ${record.policyId} v${record.version} is ${record.status}.`,
    metadata: cleanObject({
      policyRecordId: record.id,
      policyId: record.policyId,
      version: record.version,
      status: record.status,
      profileId: record.profileId ?? record.profile.id,
      workflowId: record.workflowId,
      adaptationId: record.adaptationId,
      workflowOptimizationResultId: record.workflowOptimizationResultId,
      sourceEvalResultIds: [...record.sourceEvalResultIds],
      recommendationCount: record.recommendationCount,
      evidenceCount: record.evidenceCount,
      releaseId: record.releaseId,
      tags: [...record.tags],
      reviewedAt: record.reviewedAt,
      reviewerId: record.reviewerId,
      profile: toJsonValue(record.profile) as JsonValue,
      ...(record.metadata !== undefined ? { policyMetadata: toJsonValue(record.metadata) as JsonValue } : {})
    })
  };
}

function modelRoutePolicyEvidence(record: ModelRoutePolicyRecord): AgentReleaseEvidence {
  const releaseReady = record.status === "accepted" || record.status === "promoted";
  return {
    id: `model_route_policy_${slugReleaseId(record.id)}`,
    kind: "model_route_policy",
    status: record.status,
    passed: releaseReady,
    score: record.status === "promoted" ? 1 : record.status === "accepted" ? 0.9 : record.status === "candidate" ? 0.4 : 0,
    fingerprint: record.fingerprint,
    summary: `Model route policy ${record.policyId} v${record.version} for ${record.routerId} is ${record.status}.`,
    metadata: cleanObject({
      policyRecordId: record.id,
      policyId: record.policyId,
      version: record.version,
      status: record.status,
      routerId: record.routerId,
      optimizationRecommendationId: record.optimizationRecommendationId,
      action: record.action,
      confidence: record.confidence,
      fallbackRate: record.fallbackRate,
      routedCalls: record.routedCalls,
      routePriorityCount: record.routePriorities.length,
      providerCount: record.providerStats.length,
      releaseId: record.releaseId,
      tags: [...record.tags],
      reviewedAt: record.reviewedAt,
      reviewerId: record.reviewerId,
      previousVersionId: record.previousVersionId,
      policy: toJsonValue(record.policy) as JsonValue,
      routePriorities: toJsonValue(record.routePriorities) as JsonValue,
      evalGate: toJsonValue(record.evalGate) as JsonValue,
      ...(record.metadata !== undefined ? { policyMetadata: toJsonValue(record.metadata) as JsonValue } : {})
    })
  };
}

function a2aTrustDispatchEvidence(dispatch: A2AAgentCardTrustProviderRotationAlertDispatchResult): AgentReleaseEvidence {
  const records = dispatch.records;
  const failedRecords = records.filter((record) => record.status === "failed");
  const skippedRecords = records.filter((record) => record.status === "skipped");
  const criticalRecords = records.filter((record) => record.severity === "critical");
  const warningRecords = records.filter((record) => record.severity === "warning");
  const dryRunRecords = records.filter((record) => record.status === "dry_run");
  const deliveredRecords = records.filter((record) => record.status === "delivered");
  const attentionRecords = records.filter((record) =>
    record.status === "failed" ||
    record.status === "skipped" ||
    record.severity === "critical"
  );
  const passed = records.length > 0 && attentionRecords.length === 0;
  const peerIds = uniqueDefinedStrings(records.map((record) => record.peerId));
  const releaseIds = uniqueDefinedStrings(records.map((record) => record.releaseId));
  const agentIds = uniqueDefinedStrings(records.map((record) => record.agentId));
  const environments = uniqueDefinedStrings(records.map((record) => record.environment));
  const alertCodes = uniqueStrings(records.map((record) => record.alertCode));
  return {
    id: `a2a_trust_dispatch_${slugReleaseId(dispatch.id)}`,
    kind: "a2a_trust_rotation_alert_dispatch",
    status: passed
      ? "ready"
      : records.length === 0
        ? "no_attempts"
        : criticalRecords.length > 0
          ? "critical_alerts"
          : "dispatch_attention_required",
    passed,
    score: records.length === 0 ? 0 : roundMetric((records.length - attentionRecords.length) / records.length),
    fingerprint: dispatch.fingerprint,
    summary: passed
      ? `${records.length} agent-to-agent trust dispatch attempt${records.length === 1 ? "" : "s"} ready across ${peerIds.length} peer${peerIds.length === 1 ? "" : "s"}.`
      : `${attentionRecords.length} agent-to-agent trust dispatch attempt${attentionRecords.length === 1 ? "" : "s"} need release review.`,
    metadata: cleanObject({
      dispatchId: dispatch.id,
      planId: dispatch.planId,
      planFingerprint: dispatch.planFingerprint,
      dispatchedAt: dispatch.dispatchedAt,
      dryRun: dispatch.dryRun,
      attempts: records.length,
      deliveredRecords: deliveredRecords.length,
      failedRecords: failedRecords.length,
      skippedRecords: skippedRecords.length,
      dryRunRecords: dryRunRecords.length,
      criticalRecords: criticalRecords.length,
      warningRecords: warningRecords.length,
      attentionRecords: attentionRecords.length,
      peerIds,
      releaseIds,
      agentIds,
      environments,
      alertCodes,
      summary: toJsonValue(dispatch.summary) as JsonValue,
      records: records.map((record) => cleanObject({
        id: record.id,
        deliveryId: record.deliveryId,
        alertId: record.alertId,
        alertCode: record.alertCode,
        peerId: record.peerId,
        cardUrl: record.cardUrl,
        releaseId: record.releaseId,
        agentId: record.agentId,
        environment: record.environment,
        sinkId: record.sinkId,
        sinkKind: record.sinkKind,
        target: record.target,
        severity: record.severity,
        status: record.status,
        transport: record.transport,
        attemptedAt: record.attemptedAt,
        error: record.error
      })) as JsonValue
    })
  };
}

function approvalEvidence(approval: AgentReleaseApproval): AgentReleaseEvidence {
  return {
    id: approval.id,
    kind: "manual_approval",
    status: approval.status,
    passed: approval.status === "approved",
    summary: `${approval.reviewerId}: ${approval.status}`
  };
}

function artifactEvidence(artifact: AgentReleaseArtifact): AgentReleaseEvidence {
  return cleanObject({
    id: artifact.id,
    kind: "artifact",
    fingerprint: artifact.fingerprint,
    uri: artifact.uri,
    summary: `${artifact.kind}: ${artifact.uri}`,
    metadata: artifact.metadata
  }) as unknown as AgentReleaseEvidence;
}

function rollbackEvidence(rollbackOf: string): AgentReleaseEvidence {
  return {
    id: `rollback_${stableFingerprint(rollbackOf).slice(0, 12)}`,
    kind: "rollback",
    status: "available",
    summary: `Rollback release: ${rollbackOf}`
  };
}

const RELEASE_SCORECARD_DIMENSIONS: readonly AgentReleaseScorecardDimensionId[] = [
  "contract",
  "contract_policy",
  "prompt_version",
  "sdk_conformance",
  "portable_conformance",
  "framework_check",
  "deployment",
  "eval",
  "benchmark",
  "model_provider",
  "realtime_provider",
  "robotics_provider",
  "workflow_runtime_provider",
  "agent_orchestration_receipt",
  "delegated_work",
  "simulation",
  "optimization",
  "model_route_policy",
  "app_proof_promotion_delta",
  "workflow_room_proof_repair_execution",
  "ship_cockpit_route_dispatch",
  "launch_evidence_command_center",
  "communication_profile",
  "communication_policy",
  "a2a_trust",
  "a2a_trust_recovery",
  "manual_approval",
  "rollback"
];

function releaseScorecardDimensions(
  record: AgentReleaseRecord,
  blockers: readonly AgentReleaseScorecardGateFinding[]
): AgentReleaseScorecardDimension[] {
  const blockerIds = new Set(blockers.map((item) => item.gateId));
  return RELEASE_SCORECARD_DIMENSIONS.flatMap((id) => {
    const gates = record.gates.filter((gate) => gate.kind === id);
    if (gates.length === 0) {
      return [];
    }
    const required = gates.some((gate) => gate.required);
    const scoringGates = gates.some((gate) => gate.required) ? gates.filter((gate) => gate.required) : gates;
    const evidenceIds = uniqueStrings(gates.flatMap((gate) => gate.evidenceIds));
    const dimensionBlockers = gates.filter((gate) => blockerIds.has(gate.id)).map(releaseGateFinding);
    const warnings = gates.filter((gate) => gate.status === "warning").map(releaseGateFinding);
    const status = worstGateStatus(gates);
    return [cleanObject({
      id,
      name: releaseDimensionName(id),
      status,
      required,
      score: releaseReadinessScore(scoringGates),
      gateIds: gates.map((gate) => gate.id) as JsonValue,
      evidenceIds: evidenceIds as JsonValue,
      summary: releaseDimensionSummary(id, gates, dimensionBlockers, warnings),
      blockers: toJsonValue(dimensionBlockers),
      warnings: toJsonValue(warnings),
      metadata: cleanObject({
        gates: gates.length,
        evidence: evidenceIds.length,
        requiredGates: gates.filter((gate) => gate.required).length,
        score: releaseReadinessScore(scoringGates)
      })
    }) as unknown as AgentReleaseScorecardDimension];
  });
}

function releaseGateBlockers(record: AgentReleaseRecord): AgentReleaseScorecardGateFinding[] {
  return record.gates
    .filter((gate) => {
      if (!gate.required) {
        return false;
      }
      if (gate.status === "failed" || gate.status === "pending") {
        return true;
      }
      return gate.status === "warning" && record.policy.allowWarnings === false;
    })
    .map(releaseGateFinding);
}

function releaseGateFinding(gate: AgentReleaseGate): AgentReleaseScorecardGateFinding {
  return {
    gateId: gate.id,
    kind: gate.kind,
    status: gate.status,
    required: gate.required,
    summary: gate.summary,
    evidenceIds: [...gate.evidenceIds]
  };
}

function releaseReadiness(record: AgentReleaseRecord): AgentReleaseReadiness {
  if (record.status === "promoted") return "promoted";
  if (record.status === "rolled_back") return "rolled_back";
  if (record.status === "archived") return "archived";
  const blockers = releaseGateBlockers(record);
  if (blockers.some((gate) => gate.status === "failed")) return "blocked";
  if (blockers.length > 0 || record.status === "review_required") return "needs_review";
  if (record.status === "blocked") return "blocked";
  return "promotable";
}

function releaseReadinessScore(gates: readonly AgentReleaseGate[]): number {
  if (gates.length === 0) {
    return 100;
  }
  return Math.round(average(gates.map((gate) => gateScore(gate.status))) * 100);
}

function gateScore(status: AgentReleaseGateStatus): number {
  switch (status) {
    case "passed":
    case "waived":
      return 1;
    case "warning":
      return 0.75;
    case "pending":
      return 0.35;
    case "failed":
      return 0;
  }
}

function gateStatusSummary(gates: readonly AgentReleaseGate[]): JsonObject {
  return cleanObject({
    total: gates.length,
    passed: gates.filter((gate) => gate.status === "passed").length,
    warning: gates.filter((gate) => gate.status === "warning").length,
    pending: gates.filter((gate) => gate.status === "pending").length,
    failed: gates.filter((gate) => gate.status === "failed").length,
    waived: gates.filter((gate) => gate.status === "waived").length,
    score: releaseReadinessScore(gates)
  });
}

function worstGateStatus(gates: readonly AgentReleaseGate[]): AgentReleaseGateStatus {
  if (gates.some((gate) => gate.status === "failed")) return "failed";
  if (gates.some((gate) => gate.status === "pending")) return "pending";
  if (gates.some((gate) => gate.status === "warning")) return "warning";
  if (gates.every((gate) => gate.status === "waived")) return "waived";
  return "passed";
}

function releaseDimensionName(id: AgentReleaseScorecardDimensionId): string {
  switch (id) {
    case "contract": return "Agent contract";
    case "contract_policy": return "Contract policy";
    case "prompt_version": return "Prompt version";
    case "sdk_conformance": return "SDK conformance";
    case "portable_conformance": return "Portable common layer conformance";
    case "framework_check": return "Framework bundle";
    case "deployment": return "Deployment target";
    case "eval": return "Agent and workflow evals";
    case "benchmark": return "Benchmark readiness";
    case "model_provider": return "Model provider smoke";
    case "realtime_provider": return "Realtime provider conformance";
    case "robotics_provider": return "Robotics provider conformance";
    case "workflow_runtime_provider": return "Workflow runtime provider conformance";
    case "agent_orchestration_receipt": return "Agent orchestration receipt";
    case "delegated_work": return "Delegated work";
    case "shared_memory_lease_learning": return "Shared-memory lease learning";
    case "simulation": return "Simulation";
    case "optimization": return "Optimization";
    case "model_route_policy": return "Model route policy";
    case "app_proof_promotion_delta": return "App proof promotion delta";
    case "workflow_room_proof_repair_execution": return "Workflow-room proof repair execution";
    case "ship_cockpit_route_dispatch": return "Ship cockpit route dispatch";
    case "launch_evidence_command_center": return "Launch evidence command center";
    case "communication_profile": return "Communication profile";
    case "communication_policy": return "Communication policy";
    case "a2a_trust": return "Agent-to-agent trust";
    case "a2a_trust_recovery": return "Agent-to-agent trust recovery";
    case "manual_approval": return "Manual approval";
    case "rollback": return "Rollback";
  }
}

function releaseDimensionSummary(
  id: AgentReleaseScorecardDimensionId,
  gates: readonly AgentReleaseGate[],
  blockers: readonly AgentReleaseScorecardGateFinding[],
  warnings: readonly AgentReleaseScorecardGateFinding[]
): string {
  if (blockers.length > 0) {
    return `${releaseDimensionName(id)} has ${blockers.length} blocker${blockers.length === 1 ? "" : "s"}.`;
  }
  if (warnings.length > 0) {
    return `${releaseDimensionName(id)} has ${warnings.length} warning${warnings.length === 1 ? "" : "s"}.`;
  }
  if (gates.length === 1) {
    return gates[0]!.summary;
  }
  return `${gates.length} ${releaseDimensionName(id).toLowerCase()} gates passed.`;
}

function releaseEvidenceSummary(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const scored = evidence.filter((item) => typeof item.score === "number");
  return cleanObject({
    total: evidence.length,
    passed: evidence.filter((item) => item.passed === true).length,
    failed: evidence.filter((item) => item.passed === false).length,
    scored: scored.length,
    averageScore: scored.length > 0 ? average(scored.map((item) => item.score ?? 0)) : undefined,
    byKind: evidence.reduce<Record<string, JsonValue>>((counts, item) => {
      counts[item.kind] = (typeof counts[item.kind] === "number" ? counts[item.kind] as number : 0) + 1;
      return counts;
    }, {})
  });
}

function releaseDeploymentScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const targets = evidence.filter((item) => item.kind === "deployment_target");
  const adapterReadiness = targets
    .map(deploymentAdapterReadinessMetadata)
    .filter((value): value is JsonObject => value !== undefined);
  const checkedAt = targets
    .map((item) => deploymentHealthMetadata(item)?.checkedAt)
    .filter((value): value is string => typeof value === "string")
    .sort()
    .at(-1);
  return cleanObject({
    targets: targets.length,
    ready: targets.filter((item) => item.status === "ready").length,
    degraded: targets.filter((item) => item.status === "degraded").length,
    failed: targets.filter((item) => item.status === "failed").length,
    planned: targets.filter((item) => item.status === "planned").length,
    checked: targets.filter((item) => deploymentHealthMetadata(item) !== undefined).length,
    adapterChecked: adapterReadiness.length,
    adapterReady: adapterReadiness.filter((item) => item.status === "ready" || item.ready === true).length,
    adapterDegraded: adapterReadiness.filter((item) => item.status === "degraded").length,
    adapterFailed: adapterReadiness.filter((item) => item.status === "failed").length,
    lastCheckedAt: checkedAt
  });
}

function releaseEvalScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const evals = evidence.filter((item) =>
    (item.kind === "eval_suite" && !isBenchmarkEvidence(item)) ||
    item.kind === "workflow_eval_suite" ||
    item.kind === "online_eval_window"
  );
  const scored = evals.filter((item) => typeof item.score === "number");
  const workflowEvals = evals.filter((item) => item.kind === "workflow_eval_suite");
  const onlineEvals = evals.filter((item) => item.kind === "online_eval_window");
  return cleanObject({
    suites: evals.length,
    agentSuites: evals.filter((item) => item.kind === "eval_suite").length,
    workflowSuites: workflowEvals.length,
    onlineWindows: onlineEvals.length,
    multiAgentSuites: workflowEvals.length,
    passed: evals.filter((item) => item.passed === true).length,
    failed: evals.filter((item) => item.passed === false).length,
    onlinePassed: onlineEvals.filter((item) => item.passed === true).length,
    onlineFailed: onlineEvals.filter((item) => item.passed === false).length,
    teamPassed: workflowEvals.filter((item) => item.passed === true).length,
    teamFailed: workflowEvals.filter((item) => item.passed === false).length,
    workflowIds: uniqueStrings(workflowEvals
      .map((item) => item.metadata?.workflowId)
      .filter((value): value is string => typeof value === "string")),
    averageScore: scored.length > 0 ? average(scored.map((item) => item.score ?? 0)) : undefined
  });
}

function isRuntimeSessionCommunicationEvalEvidence(item: AgentReleaseEvidence): boolean {
  return item.kind === "workflow_eval_suite" &&
    jsonString(item.metadata ?? {}, "protocol") === OMEGA_RUNTIME_SESSION_COMMUNICATION_EVAL_PROTOCOL;
}

function isBenchmarkEvidence(item: AgentReleaseEvidence): boolean {
  if (item.kind !== "eval_suite") {
    return false;
  }
  const metadata = item.metadata ?? {};
  return jsonString(metadata, "source") === "terminal-bench-official" ||
    jsonString(metadata, "source") === "self-improvement-benchmark" ||
    jsonString(metadata, "source") === "tau-bench-reference" ||
    jsonString(metadata, "benchmark") === "terminal-bench" ||
    jsonString(metadata, "benchmark") === "self-improvement-benchmark" ||
    jsonString(metadata, "benchmark") === "tau-bench" ||
    jsonString(metadata, "benchmarkId") === "terminal-bench" ||
    jsonString(metadata, "benchmarkId") === "self-improvement-benchmark" ||
    jsonString(metadata, "benchmarkId") === "tau-bench" ||
    jsonString(metadata, "datasetName") === "terminal-bench" ||
    jsonString(metadata, "datasetName") === "tau-bench";
}

function benchmarkFamily(item: AgentReleaseEvidence): string | undefined {
  const metadata = item.metadata ?? {};
  if (jsonString(metadata, "source") === "terminal-bench-official" ||
    jsonString(metadata, "benchmark") === "terminal-bench" ||
    jsonString(metadata, "benchmarkId") === "terminal-bench" ||
    jsonString(metadata, "datasetName") === "terminal-bench") {
    return "terminal-bench";
  }
  if (jsonString(metadata, "source") === "self-improvement-benchmark" ||
    jsonString(metadata, "benchmark") === "self-improvement-benchmark" ||
    jsonString(metadata, "benchmarkId") === "self-improvement-benchmark") {
    return "self-improvement-benchmark";
  }
  if (jsonString(metadata, "source") === "tau-bench-reference" ||
    jsonString(metadata, "benchmark") === "tau-bench" ||
    jsonString(metadata, "benchmarkId") === "tau-bench" ||
    jsonString(metadata, "datasetName") === "tau-bench") {
    return "tau-bench";
  }
  return jsonString(metadata, "benchmark") ?? jsonString(metadata, "benchmarkId");
}

function benchmarkFamilyLabel(family: string): string {
  if (family === "terminal-bench") {
    return "Terminal-Bench";
  }
  if (family === "self-improvement-benchmark") {
    return "self-improvement benchmark";
  }
  if (family === "tau-bench") {
    return "tau-bench";
  }
  return family;
}

function isModelProviderSmokeEvidence(item: AgentReleaseEvidence): boolean {
  return item.kind === "model_provider_smoke";
}

function benchmarkDatasetLabel(item: AgentReleaseEvidence): string | undefined {
  const metadata = item.metadata ?? {};
  const dataset = jsonString(metadata, "dataset");
  if (dataset !== undefined) {
    return dataset;
  }
  const name = jsonString(metadata, "datasetName");
  const version = jsonString(metadata, "datasetVersion");
  if (name !== undefined) {
    return version !== undefined ? `${name}==${version}` : name;
  }
  const taskId = jsonString(metadata, "taskId");
  const family = benchmarkFamily(item);
  if (taskId !== undefined && family !== undefined) {
    return `${family}:${taskId}`;
  }
  return family;
}

function modelProviderSmokeFreshnessFindings(
  policy: AgentReleasePolicy,
  smokeEvidence: readonly AgentReleaseEvidence[],
  evaluatedAt: string
): {
  readonly maxAgeMs: number | undefined;
  readonly freshSmokeIds: readonly string[];
  readonly staleSmokeIds: readonly string[];
  readonly freshLivePassedIds: readonly string[];
} {
  const maxAgeMs = positivePolicyNumber(policy.modelProviderSmokeMaxAgeMs);
  const freshSmokeIds: string[] = [];
  const staleSmokeIds: string[] = [];
  const freshLivePassedIds: string[] = [];
  if (maxAgeMs === undefined) {
    return { maxAgeMs, freshSmokeIds, staleSmokeIds, freshLivePassedIds };
  }
  for (const item of smokeEvidence) {
    if (evidenceAgeWithin(item, evaluatedAt, maxAgeMs)) {
      freshSmokeIds.push(item.id);
      if (item.passed === true && jsonBoolean(item.metadata ?? {}, "live") === true) {
        freshLivePassedIds.push(item.id);
      }
    } else {
      staleSmokeIds.push(item.id);
    }
  }
  return { maxAgeMs, freshSmokeIds, staleSmokeIds, freshLivePassedIds };
}

function releaseModelProviderScorecard(
  evidence: readonly AgentReleaseEvidence[],
  options: {
    readonly generatedAt?: string;
    readonly policy?: AgentReleasePolicy;
  } = {}
): JsonObject {
  const smokes = evidence.filter(isModelProviderSmokeEvidence);
  const providerIds = uniqueStrings(smokes
    .map((item) => jsonString(item.metadata ?? {}, "providerId"))
    .filter((item): item is string => item !== undefined));
  const providerKinds = uniqueStrings(smokes
    .map((item) => jsonString(item.metadata ?? {}, "providerKind"))
    .filter((item): item is string => item !== undefined));
  const providerModels = uniqueStrings(smokes
    .map((item) => jsonString(item.metadata ?? {}, "providerModel"))
    .filter((item): item is string => item !== undefined));
  const credentialRefs = uniqueStrings(smokes
    .map((item) => jsonString(item.metadata ?? {}, "credentialRef"))
    .filter((item): item is string => item !== undefined));
  const scored = smokes.filter((item) => typeof item.score === "number");
  const failed = smokes.filter((item) => item.passed === false || item.status === "failed");
  const warning = smokes.filter((item) => item.status === "warning");
  const live = smokes.filter((item) => jsonBoolean(item.metadata ?? {}, "live") === true);
  const challengeBound = smokes.filter((item) => jsonBoolean(item.metadata ?? {}, "challengeBound") === true);
  const challengePassed = challengeBound.filter((item) => jsonBoolean(item.metadata ?? {}, "challengePassed") === true);
  const challengeLivePassed = challengePassed.filter((item) => jsonBoolean(item.metadata ?? {}, "live") === true);
  const durations = smokes
    .map((item) => jsonNumber(item.metadata ?? {}, "durationMs"))
    .filter((item): item is number => item !== undefined);
  const responseLengths = smokes
    .map((item) => jsonNumber(item.metadata ?? {}, "responseContentLength"))
    .filter((item): item is number => item !== undefined);
  const freshness = options.policy !== undefined && options.generatedAt !== undefined
    ? modelProviderSmokeFreshnessFindings(options.policy, smokes, options.generatedAt)
    : undefined;
  const freshSmokeIds = freshness?.freshSmokeIds ?? [];
  const staleSmokeIds = freshness?.staleSmokeIds ?? [];
  const freshLivePassedIds = freshness?.freshLivePassedIds ?? [];
  const freshnessRequired = freshness?.maxAgeMs !== undefined;
  const challengeRequired = options.policy?.requireModelProviderSmokeChallenge === true;
  return cleanObject({
    smokes: smokes.length,
    providers: providerIds.length,
    providerIds: providerIds.length > 0 ? providerIds : undefined,
    providerKinds: providerKinds.length > 0 ? providerKinds : undefined,
    providerModels: providerModels.length > 0 ? providerModels : undefined,
    credentialRefs: credentialRefs.length > 0 ? credentialRefs : undefined,
    passed: smokes.filter((item) => item.passed === true).length,
    failed: failed.length,
    warning: warning.length,
    live: live.length,
    livePassed: live.filter((item) => item.passed === true).length,
    challengeBound: challengeBound.length,
    challengePassed: challengePassed.length,
    challengeLivePassed: challengeLivePassed.filter((item) => item.passed === true).length,
    challengeIds: challengeBound.length > 0
      ? uniqueStrings(challengeBound
          .map((item) => jsonString(item.metadata ?? {}, "challengeId"))
          .filter((item): item is string => item !== undefined))
      : undefined,
    fresh: freshnessRequired ? freshSmokeIds.length : undefined,
    stale: freshnessRequired ? staleSmokeIds.length : undefined,
    freshSmokeIds: freshnessRequired && freshSmokeIds.length > 0 ? [...freshSmokeIds] : undefined,
    staleSmokeIds: freshnessRequired && staleSmokeIds.length > 0 ? [...staleSmokeIds] : undefined,
    freshLivePassed: freshnessRequired ? freshLivePassedIds.length : undefined,
    freshnessMaxAgeMs: freshness?.maxAgeMs,
    averageDurationMs: durations.length > 0 ? roundMetric(average(durations)) : undefined,
    maxDurationMs: durations.length > 0 ? Math.max(...durations) : undefined,
    totalResponseContentLength: responseLengths.reduce((sum, item) => sum + item, 0),
    averageScore: scored.length > 0 ? roundMetric(average(scored.map((item) => item.score ?? 0))) : undefined,
    ready: smokes.length > 0 &&
      failed.length === 0 &&
      live.some((item) => item.passed === true) &&
      (!challengeRequired || challengeLivePassed.some((item) => item.passed === true)) &&
      (!freshnessRequired || freshLivePassedIds.length > 0)
  });
}

function releasePortableConformanceScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const receipts = evidence.filter(isPortableConformanceEvidence);
  const scored = receipts.filter((item) => typeof item.score === "number");
  const failed = receipts.filter((item) => item.passed === false || item.status === "failed");
  const warning = receipts.filter((item) => item.status === "warning");
  const requiredCells = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "requiredCells"), 0);
  const passedCells = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "passedCells"), 0);
  const failedCells = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "failedCells"), 0);
  const failedChecks = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "failedChecks"), 0);
  const warningChecks = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "warningChecks"), 0);
  const fingerprintEquivalentCells = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "fingerprintEquivalentCells"), 0);
  const transportBindings = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "transportBindings"), 0);
  const releaseBound = receipts.filter((item) => jsonBoolean(item.metadata ?? {}, "releaseBound") === true).length;
  const traceEqualityReceipts = receipts.filter((item) => jsonString(item.metadata ?? {}, "receiptKind") === "portable_trace_equality");
  const semanticTraceEqual = traceEqualityReceipts.filter((item) => jsonBoolean(item.metadata ?? {}, "semanticTraceEqual") === true).length;
  const proofReceiptEqual = traceEqualityReceipts.filter((item) => jsonBoolean(item.metadata ?? {}, "proofReceiptEqual") === true).length;
  const traceCases = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "traceCases"), 0);
  const proofReceiptCases = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "proofReceiptCases"), 0);
  const matrices = uniqueStrings(receipts
    .map((item) => jsonString(item.metadata ?? {}, "matrixId"))
    .filter((item): item is string => item !== undefined));
  const traceEqualityIds = uniqueStrings(receipts
    .map((item) => jsonString(item.metadata ?? {}, "traceEqualityId"))
    .filter((item): item is string => item !== undefined));
  const wireContracts = uniqueStrings(receipts
    .map((item) => jsonString(item.metadata ?? {}, "wireContractId"))
    .filter((item): item is string => item !== undefined));
  const families = uniqueStrings(receipts.flatMap((item) => jsonStringArray(item.metadata ?? {}, "families")));
  const requiredFamilies = uniqueStrings(receipts.flatMap((item) => jsonStringArray(item.metadata ?? {}, "requiredFamilies")));
  const missingFamilies = uniqueStrings(receipts.flatMap((item) => jsonStringArray(item.metadata ?? {}, "missingFamilies")));
  return cleanObject({
    receipts: receipts.length,
    matrices: matrices.length,
    matrixIds: matrices.length > 0 ? matrices : undefined,
    traceEqualityReceipts: traceEqualityReceipts.length,
    traceEqualityIds: traceEqualityIds.length > 0 ? traceEqualityIds : undefined,
    semanticTraceEqual,
    proofReceiptEqual,
    traceCases,
    proofReceiptCases,
    wireContracts: wireContracts.length,
    wireContractIds: wireContracts.length > 0 ? wireContracts : undefined,
    families: families.length > 0 ? families : undefined,
    requiredFamilies: requiredFamilies.length > 0 ? requiredFamilies : undefined,
    missingFamilies: missingFamilies.length > 0 ? missingFamilies : undefined,
    transportBindings,
    releaseBound,
    passed: receipts.filter((item) => item.passed === true).length,
    failed: failed.length,
    warning: warning.length,
    requiredCells,
    passedCells,
    failedCells,
    fingerprintEquivalentCells,
    failedChecks,
    warningChecks,
    averageScore: scored.length > 0 ? roundMetric(average(scored.map((item) => item.score ?? 0))) : undefined,
    ready: receipts.length > 0 && failed.length === 0 && failedCells === 0 && failedChecks === 0 && missingFamilies.length === 0
  });
}

function releaseBenchmarkScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const gates = evidence.filter(isBenchmarkEvidence);
  const scored = gates.filter((item) => typeof item.score === "number");
  const totalTrials = gates.reduce((sum, item) =>
    sum + (jsonNumber(item.metadata ?? {}, "totalTrials") ?? jsonNumber(item.metadata ?? {}, "generationCount") ?? 0), 0);
  const resolvedTrials = gates.reduce((sum, item) =>
    sum + (jsonNumber(item.metadata ?? {}, "resolvedTrials") ?? jsonNumber(item.metadata ?? {}, "resultGenerationCount") ?? 0), 0);
  const unresolvedTrials = gates.reduce((sum, item) => {
    const explicit = jsonNumber(item.metadata ?? {}, "unresolvedTrials");
    if (explicit !== undefined) {
      return sum + explicit;
    }
    const total = jsonNumber(item.metadata ?? {}, "totalTrials") ?? jsonNumber(item.metadata ?? {}, "generationCount") ?? 0;
    const resolved = jsonNumber(item.metadata ?? {}, "resolvedTrials") ?? jsonNumber(item.metadata ?? {}, "resultGenerationCount") ?? 0;
    return sum + Math.max(0, total - resolved);
  }, 0);
  const passAtKValues = gates
    .map((item) => jsonNumber(item.metadata ?? {}, "passAtK"))
    .filter((item): item is number => item !== undefined);
  const failureReasons = uniqueStrings(gates.flatMap((item) => jsonStringArray(item.metadata ?? {}, "failureReasons")));
  const failureModes = gates.reduce<Record<string, number>>((acc, item) => {
    const counts = jsonObject(item.metadata ?? {}, "failureModeCounts") ?? {};
    for (const [key, value] of Object.entries(counts)) {
      if (typeof value === "number") {
        acc[key] = (acc[key] ?? 0) + value;
      }
    }
    return acc;
  }, {});
  const families = uniqueStrings(gates
    .map(benchmarkFamily)
    .filter((item): item is string => item !== undefined));
  const labels = uniqueStrings(families.map(benchmarkFamilyLabel));
  const datasets = uniqueStrings(gates.map((item) => benchmarkDatasetLabel(item)).filter((item): item is string => item !== undefined));
  const presets = uniqueStrings(gates.map((item) => jsonString(item.metadata ?? {}, "preset")).filter((item): item is string => item !== undefined));
  const runKinds = uniqueStrings(gates.map((item) => jsonString(item.metadata ?? {}, "runKind")).filter((item): item is string => item !== undefined));
  const taskIds = uniqueStrings(gates.map((item) => jsonString(item.metadata ?? {}, "taskId")).filter((item): item is string => item !== undefined));
  const bestScore = scored.length > 0 ? roundMetric(Math.max(...scored.map((item) => item.score ?? 0))) : undefined;
  const averageScore = scored.length > 0 ? roundMetric(average(scored.map((item) => item.score ?? 0))) : undefined;
  const exposesAccuracyAliases = families.includes("terminal-bench");
  return cleanObject({
    gates: gates.length,
    families: families.length > 0 ? families : undefined,
    labels: labels.length > 0 ? labels : undefined,
    primaryLabel: labels.length === 1 ? labels[0] : gates.length > 0 ? "benchmark" : undefined,
    passed: gates.filter((item) => item.passed === true).length,
    failed: gates.filter((item) => item.passed === false || item.status === "failed").length,
    releaseRecommendedGates: gates.filter((item) => jsonBoolean(item.metadata ?? {}, "presetReleaseGateRecommended") === true).length,
    leaderboardCompatibleRuns: gates.filter((item) => jsonBoolean(item.metadata ?? {}, "leaderboardCompatible") === true).length,
    publicSubsetRuns: gates.filter((item) => jsonString(item.metadata ?? {}, "runKind") === "public-subset").length,
    leaderboardRuns: gates.filter((item) => jsonString(item.metadata ?? {}, "runKind") === "leaderboard").length,
    benchmarkPrivateRuns: gates.filter((item) => jsonBoolean(item.metadata ?? {}, "benchmarkPrivate") === true).length,
    instructionsRedactedRuns: gates.filter((item) => jsonBoolean(item.metadata ?? {}, "instructionsRedacted") === true).length,
    taskContentRedactedRuns: gates.filter((item) => jsonBoolean(item.metadata ?? {}, "taskContentRedacted") === true).length,
    totalTrials,
    resolvedTrials,
    unresolvedTrials,
    averageScore,
    bestScore,
    averageAccuracy: exposesAccuracyAliases ? averageScore : undefined,
    bestAccuracy: exposesAccuracyAliases ? bestScore : undefined,
    worstAccuracy: exposesAccuracyAliases && scored.length > 0 ? roundMetric(Math.min(...scored.map((item) => item.score ?? 0))) : undefined,
    bestPassAtK: passAtKValues.length > 0 ? roundMetric(Math.max(...passAtKValues)) : undefined,
    datasets: datasets.length > 0 ? datasets : undefined,
    taskIds: taskIds.length > 0 ? taskIds : undefined,
    presets: presets.length > 0 ? presets : undefined,
    runKinds: runKinds.length > 0 ? runKinds : undefined,
    failureReasons: failureReasons.length > 0 ? failureReasons : undefined,
    failureModeCounts: Object.keys(failureModes).length > 0 ? failureModes : undefined,
    ready: gates.length > 0 && gates.every((item) => item.passed === true)
  });
}

function isRealtimeProviderConformanceEvidence(item: AgentReleaseEvidence): boolean {
  return item.kind === "realtime_provider_conformance";
}

function isRoboticsProviderConformanceEvidence(item: AgentReleaseEvidence): boolean {
  return item.kind === "robotics_provider_conformance";
}

function isPortableConformanceEvidence(item: AgentReleaseEvidence): boolean {
  return item.kind === "portable_conformance";
}

function isWorkflowRuntimeProviderConformanceEvidence(item: AgentReleaseEvidence): boolean {
  return item.kind === "workflow_runtime_provider_conformance";
}

function isAgentOrchestrationReceiptEvidence(item: AgentReleaseEvidence): boolean {
  return item.kind === "agent_orchestration_receipt" &&
    jsonString(item.metadata ?? {}, "protocol") === OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL;
}

function isSubagentReplayComparisonEvidence(item: AgentReleaseEvidence): boolean {
  return item.kind === "subagent_replay_comparison";
}

function isDelegatedWorkArtifactEvidence(item: AgentReleaseEvidence): boolean {
  return item.kind === "delegated_work_artifact";
}

function isSharedMemoryLeaseLearningProofEvidence(item: AgentReleaseEvidence): boolean {
  return item.kind === "shared_memory_lease_learning_proof";
}

function isLaunchEvidenceCommandCenterEvidence(item: AgentReleaseEvidence): boolean {
  return item.kind === "launch_evidence_command_center";
}

function releaseAgentOrchestrationReceiptScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const receipts = evidence.filter(isAgentOrchestrationReceiptEvidence);
  const readyReceipts = receipts.filter((item) => item.status === "ready" && item.passed !== false);
  const needsReviewReceipts = receipts.filter((item) => item.status === "needs_review");
  const blockedReceipts = receipts.filter((item) => item.status === "blocked" || item.passed === false);
  const scored = receipts.filter((item) => typeof item.score === "number");
  const completedWorkItems = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "completedWorkItems"), 0);
  const reviewedWorkItems = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "reviewedWorkItems"), 0);
  const mergedWorkItems = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "mergedWorkItems"), 0);
  const consolidatedWorkItems = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "consolidatedWorkItems"), 0);
  const workItems = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "workItemCount"), 0);
  const blockers = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "blockers"), 0);
  const warnings = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "warnings"), 0);
  const openCommitments = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "openCommitments"), 0);
  const dependencyViolations = receipts.reduce((sum, item) => sum + numericMetadata(item.metadata, "dependencyViolations"), 0);
  return cleanObject({
    receipts: receipts.length,
    readyReceipts: readyReceipts.length,
    needsReviewReceipts: needsReviewReceipts.length,
    blockedReceipts: blockedReceipts.length,
    workItems,
    completedWorkItems,
    reviewedWorkItems,
    mergedWorkItems,
    consolidatedWorkItems,
    blockers,
    warnings,
    openCommitments,
    dependencyViolations,
    receiptIds: uniqueDefinedStrings(receipts.map((item) => jsonString(item.metadata ?? {}, "receiptId"))),
    planIds: uniqueDefinedStrings(receipts.map((item) => jsonString(item.metadata ?? {}, "planId"))),
    traceIds: uniqueDefinedStrings(receipts.map((item) => jsonString(item.metadata ?? {}, "traceId"))),
    evidenceIds: receipts.map((item) => item.id),
    evidenceRefs: uniqueStrings(receipts.flatMap((item) => jsonStringArray(item.metadata ?? {}, "evidenceRefs"))),
    nextActions: uniqueStrings(receipts.flatMap((item) => jsonStringArray(item.metadata ?? {}, "nextActions"))),
    issueCodes: uniqueStrings(receipts.flatMap((item) => jsonStringArray(item.metadata ?? {}, "issueCodes"))),
    blockerCodes: uniqueStrings(receipts.flatMap((item) => jsonStringArray(item.metadata ?? {}, "blockerCodes"))),
    warningCodes: uniqueStrings(receipts.flatMap((item) => jsonStringArray(item.metadata ?? {}, "warningCodes"))),
    ready: receipts.length > 0 && blockedReceipts.length === 0 && needsReviewReceipts.length === 0 && blockers === 0,
    averageScore: scored.length > 0 ? roundMetric(average(scored.map((item) => item.score ?? 0))) : undefined
  });
}

function releaseRealtimeProviderScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const reports = evidence.filter(isRealtimeProviderConformanceEvidence);
  const providerIds = uniqueStrings(reports
    .map((item) => jsonString(item.metadata ?? {}, "providerId") ?? jsonString(item.metadata ?? {}, "adapterId"))
    .filter((item): item is string => item !== undefined));
  const packages = uniqueStrings(reports
    .map((item) => jsonString(item.metadata ?? {}, "package"))
    .filter((item): item is string => item !== undefined));
  const protocols = uniqueStrings(reports.flatMap((item) => jsonStringArray(item.metadata ?? {}, "protocols")));
  const runtimes = uniqueStrings(reports.flatMap((item) => jsonStringArray(item.metadata ?? {}, "runtimes")));
  const capabilityIds = uniqueStrings(reports.flatMap((item) => jsonStringArray(item.metadata ?? {}, "capabilities")));
  const scored = reports.filter((item) => typeof item.score === "number");
  const failed = reports.filter((item) => item.passed === false || item.status === "failed");
  const warning = reports.filter((item) => item.status === "warning");
  const gates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "gates"), 0);
  const passedGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "passedGates"), 0);
  const failedGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "failedGates"), 0);
  const warningGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "warningGates"), 0);
  const skippedGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "skippedGates"), 0);
  return cleanObject({
    reports: reports.length,
    providers: providerIds.length,
    providerIds: providerIds.length > 0 ? providerIds : undefined,
    packages: packages.length > 0 ? packages : undefined,
    protocols: protocols.length > 0 ? protocols : undefined,
    runtimes: runtimes.length > 0 ? runtimes : undefined,
    capabilities: capabilityIds.length > 0 ? capabilityIds : undefined,
    passed: reports.filter((item) => item.passed === true).length,
    failed: failed.length,
    warning: warning.length,
    gates,
    passedGates,
    failedGates,
    warningGates,
    skippedGates,
    mediaSources: reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "mediaSources"), 0),
    statsPollers: reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "statsPollers"), 0),
    interruptSinks: reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "interruptSinks"), 0),
    statsSamples: reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "statsSamples"), 0),
    averageScore: scored.length > 0 ? roundMetric(average(scored.map((item) => item.score ?? 0))) : undefined,
    ready: reports.length > 0 && failed.length === 0 && failedGates === 0
  });
}

function releaseRoboticsProviderScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const reports = evidence.filter(isRoboticsProviderConformanceEvidence);
  const providerIds = uniqueStrings(reports
    .map((item) => jsonString(item.metadata ?? {}, "providerId") ?? jsonString(item.metadata ?? {}, "adapterId"))
    .filter((item): item is string => item !== undefined));
  const robotIds = uniqueDefinedStrings(reports.map((item) => jsonString(item.metadata ?? {}, "robotId")));
  const packages = uniqueDefinedStrings(reports.map((item) =>
    jsonString(item.metadata ?? {}, "package") ?? jsonString(item.metadata ?? {}, "concreteProviderPackage")
  ));
  const adapterFamilies = uniqueDefinedStrings(reports.map((item) =>
    jsonString(item.metadata ?? {}, "adapterFamily")
  ));
  const transportFamilies = uniqueDefinedStrings(reports.map((item) =>
    jsonString(item.metadata ?? {}, "transportFamily")
  ));
  const transportProtocols = uniqueStrings([
    ...reports.flatMap((item) => jsonStringArray(item.metadata ?? {}, "protocols")),
    ...uniqueDefinedStrings(reports.map((item) => jsonString(item.metadata ?? {}, "transportProtocol")))
  ]);
  const scored = reports.filter((item) => typeof item.score === "number");
  const failed = reports.filter((item) => item.passed === false || item.status === "failed");
  const warning = reports.filter((item) => item.status === "warning");
  const gates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "gates"), 0);
  const passedGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "passedGates"), 0);
  const failedGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "failedGates"), 0);
  const warningGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "warningGates"), 0);
  const skippedGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "skippedGates"), 0);
  const smokeResults = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "smokeResults"), 0);
  const sensorProbes = reports.reduce((sum, item) =>
    sum + (jsonNumber(item.metadata ?? {}, "sensorProbes") ?? jsonNumber(item.metadata ?? {}, "sensorProbeCount") ?? 0), 0);
  const serviceProbes = reports.reduce((sum, item) =>
    sum + (jsonNumber(item.metadata ?? {}, "serviceProbes") ?? jsonNumber(item.metadata ?? {}, "serviceProbeCount") ?? 0), 0);
  const actionProbes = reports.reduce((sum, item) =>
    sum + (jsonNumber(item.metadata ?? {}, "actionProbes") ?? jsonNumber(item.metadata ?? {}, "actionProbeCount") ?? 0), 0);
  const emergencyStopProbes = reports.reduce((sum, item) =>
    sum + (jsonNumber(item.metadata ?? {}, "emergencyStopProbes") ?? jsonNumber(item.metadata ?? {}, "emergencyStopProbeCount") ?? 0), 0);
  return cleanObject({
    reports: reports.length,
    providers: providerIds.length,
    providerIds: providerIds.length > 0 ? providerIds : undefined,
    robotIds: robotIds.length > 0 ? robotIds : undefined,
    packages: packages.length > 0 ? packages : undefined,
    adapterFamilies: adapterFamilies.length > 0 ? adapterFamilies : undefined,
    transportFamilies: transportFamilies.length > 0 ? transportFamilies : undefined,
    transportProtocols: transportProtocols.length > 0 ? transportProtocols : undefined,
    passed: reports.filter((item) => item.passed === true).length,
    failed: failed.length,
    warning: warning.length,
    gates,
    passedGates,
    failedGates,
    warningGates,
    skippedGates,
    smokeResults,
    sensorProbes,
    serviceProbes,
    actionProbes,
    emergencyStopProbes,
    averageScore: scored.length > 0 ? roundMetric(average(scored.map((item) => item.score ?? 0))) : undefined,
    ready: reports.length > 0 && failed.length === 0 && failedGates === 0
  });
}

function releaseWorkflowRuntimeProviderScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const reports = evidence.filter(isWorkflowRuntimeProviderConformanceEvidence);
  const providerIds = uniqueStrings(reports
    .map((item) => jsonString(item.metadata ?? {}, "providerId") ?? jsonString(item.metadata ?? {}, "adapterId"))
    .filter((item): item is string => item !== undefined));
  const packages = uniqueStrings(reports
    .map((item) => jsonString(item.metadata ?? {}, "package"))
    .filter((item): item is string => item !== undefined));
  const protocols = uniqueStrings(reports.flatMap((item) => jsonStringArray(item.metadata ?? {}, "protocols")));
  const modalities = uniqueStrings(reports.flatMap((item) => jsonStringArray(item.metadata ?? {}, "modalities")));
  const capabilityIds = uniqueStrings(reports.flatMap((item) => jsonStringArray(item.metadata ?? {}, "capabilities")));
  const scored = reports.filter((item) => typeof item.score === "number");
  const failed = reports.filter((item) => item.passed === false || item.status === "failed");
  const warning = reports.filter((item) => item.status === "warning");
  const gates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "gates"), 0);
  const passedGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "passedGates"), 0);
  const failedGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "failedGates"), 0);
  const warningGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "warningGates"), 0);
  const skippedGates = reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "skippedGates"), 0);
  const registryPayloadValidated = reports.filter((item) => jsonBoolean(item.metadata ?? {}, "registryPayloadValidated") === true).length;
  return cleanObject({
    reports: reports.length,
    providers: providerIds.length,
    providerIds: providerIds.length > 0 ? providerIds : undefined,
    packages: packages.length > 0 ? packages : undefined,
    protocols: protocols.length > 0 ? protocols : undefined,
    modalities: modalities.length > 0 ? modalities : undefined,
    capabilities: capabilityIds.length > 0 ? capabilityIds : undefined,
    passed: reports.filter((item) => item.passed === true).length,
    failed: failed.length,
    warning: warning.length,
    gates,
    passedGates,
    failedGates,
    warningGates,
    skippedGates,
    registryPayloadValidated,
    invocationRecords: reports.reduce((sum, item) => sum + numericMetadata(item.metadata, "invocationRecords"), 0),
    dispatchInvocations: reports.filter((item) => jsonString(item.metadata ?? {}, "invocationStatus") !== undefined).length,
    pollInvocations: reports.filter((item) => jsonString(item.metadata ?? {}, "pollStatus") !== undefined).length,
    resumeInvocations: reports.filter((item) => jsonString(item.metadata ?? {}, "resumeStatus") !== undefined).length,
    resumePollInvocations: reports.filter((item) => jsonString(item.metadata ?? {}, "resumePollStatus") !== undefined).length,
    averageScore: scored.length > 0 ? roundMetric(average(scored.map((item) => item.score ?? 0))) : undefined,
    ready: reports.length > 0 && failed.length === 0 && failedGates === 0 && registryPayloadValidated === reports.length
  });
}

function releaseDelegatedWorkScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const comparisons = evidence.filter(isSubagentReplayComparisonEvidence);
  const artifacts = evidence.filter(isDelegatedWorkArtifactEvidence);
  const scored = comparisons.filter((item) => typeof item.score === "number");
  const failed = comparisons.filter((item) => item.passed === false || item.status === "failed");
  const failedArtifacts = artifacts.filter((item) => item.passed === false || item.status === "failed");
  const blockedArtifacts = artifacts.filter((item) =>
    item.passed === false ||
    item.status === "failed" ||
    jsonString(item.metadata ?? {}, "status") === "blocked" ||
    jsonString(item.metadata ?? {}, "status") === "failed" ||
    jsonString(item.metadata ?? {}, "status") === "rejected" ||
    jsonString(item.metadata ?? {}, "status") === "changes_requested"
  );
  const reviewArtifacts = artifacts.filter((item) =>
    item.status === "warning" ||
    jsonString(item.metadata ?? {}, "status") === "needs_review" ||
    jsonString(item.metadata ?? {}, "status") === "partially_merged" ||
    jsonString(item.metadata ?? {}, "status") === "active"
  );
  const regressed = comparisons.filter((item) => jsonBoolean(item.metadata ?? {}, "regressed") === true);
  const improved = comparisons.filter((item) => jsonBoolean(item.metadata ?? {}, "improved") === true);
  const criticalChanges = comparisons.reduce((sum, item) => sum + numericMetadata(item.metadata, "criticalChanges"), 0);
  const warningChanges = comparisons.reduce((sum, item) => sum + numericMetadata(item.metadata, "warningChanges"), 0);
  const changeCount = comparisons.reduce((sum, item) => sum + numericMetadata(item.metadata, "changes"), 0);
  const durationDeltaMs = averageDefined(comparisons.map((item) => jsonNumber(item.metadata ?? {}, "durationDeltaMs")));
  const transcriptByteDelta = averageDefined(comparisons.map((item) => jsonNumber(item.metadata ?? {}, "transcriptByteDelta")));
  const baselineSessionIds = uniqueDefinedStrings(comparisons.map((item) => jsonString(item.metadata ?? {}, "baselineSessionId")));
  const candidateSessionIds = uniqueDefinedStrings(comparisons.map((item) => jsonString(item.metadata ?? {}, "candidateSessionId")));
  const profileIds = uniqueDefinedStrings(comparisons.map((item) => jsonString(item.metadata ?? {}, "profileId")));
  const runtimes = uniqueDefinedStrings(comparisons.map((item) => jsonString(item.metadata ?? {}, "runtime")));
  const artifactKinds = uniqueDefinedStrings(artifacts.map((item) => jsonString(item.metadata ?? {}, "artifactKind")));
  const artifactIds = uniqueDefinedStrings(artifacts.map((item) => jsonString(item.metadata ?? {}, "artifactId")));
  const recordIds = uniqueDefinedStrings(artifacts.map((item) => jsonString(item.metadata ?? {}, "recordId")));
  return cleanObject({
    comparisons: comparisons.length,
    artifacts: artifacts.length,
    passed: comparisons.filter((item) => item.passed === true).length,
    passedArtifacts: artifacts.filter((item) => item.passed === true).length,
    failed: failed.length + failedArtifacts.length,
    failedComparisons: failed.length,
    failedArtifacts: failedArtifacts.length,
    blockedArtifacts: blockedArtifacts.length,
    reviewArtifacts: reviewArtifacts.length,
    regressed: regressed.length,
    improved: improved.length,
    criticalChanges,
    warningChanges,
    changes: changeCount,
    baselineSessionIds: baselineSessionIds.length > 0 ? baselineSessionIds : undefined,
    candidateSessionIds: candidateSessionIds.length > 0 ? candidateSessionIds : undefined,
    profileIds: profileIds.length > 0 ? profileIds : undefined,
    runtimes: runtimes.length > 0 ? runtimes : undefined,
    artifactKinds: artifactKinds.length > 0 ? artifactKinds : undefined,
    artifactIds: artifactIds.length > 0 ? artifactIds : undefined,
    recordIds: recordIds.length > 0 ? recordIds : undefined,
    averageDurationDeltaMs: durationDeltaMs !== undefined ? roundMetric(durationDeltaMs) : undefined,
    averageTranscriptByteDelta: transcriptByteDelta !== undefined ? roundMetric(transcriptByteDelta) : undefined,
    averageScore: scored.length > 0 ? roundMetric(average(scored.map((item) => item.score ?? 0))) : undefined,
    ready: comparisons.length + artifacts.length > 0 &&
      failed.length === 0 &&
      failedArtifacts.length === 0 &&
      blockedArtifacts.length === 0 &&
      regressed.length === 0 &&
      criticalChanges === 0
  });
}

function releaseSharedMemoryLeaseLearningScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const proofs = evidence.filter(isSharedMemoryLeaseLearningProofEvidence);
  const readyProofs = proofs.filter((item) =>
    (item.status === "ready" || item.status === "passed") &&
    item.passed !== false &&
    jsonBoolean(item.metadata ?? {}, "available") !== false
  );
  const blockedProofs = proofs.filter((item) => item.status === "blocked" || item.status === "failed" || item.passed === false);
  const reviewProofs = proofs.filter((item) => item.status === "needs_review" || item.status === "warning");
  const pendingReviews = proofs.reduce((sum, item) => sum + numericMetadata(item.metadata, "pending"), 0);
  const approvedReviews = proofs.reduce((sum, item) => sum + numericMetadata(item.metadata, "approved"), 0);
  const appliedReviews = proofs.reduce((sum, item) => sum + numericMetadata(item.metadata, "applied"), 0);
  const totalReviews = proofs.reduce((sum, item) => sum + numericMetadata(item.metadata, "total"), 0);
  const highRiskReviews = proofs.reduce((sum, item) => sum + numericMetadata(item.metadata, "highRisk"), 0);
  const requiredReviews = proofs.reduce((sum, item) => sum + numericMetadata(item.metadata, "required"), 0);
  const matchedActionIds = uniqueStrings(proofs.flatMap((item) => jsonStringArray(item.metadata ?? {}, "matchedActionIds")));
  const remediationActionIds = uniqueStrings(proofs.flatMap((item) => jsonStringArray(item.metadata ?? {}, "remediationActionIds")));
  const missingActionIds = uniqueStrings([
    ...proofs.flatMap((item) => jsonStringArray(item.metadata ?? {}, "missingActionIds")),
    ...proofs.flatMap((item) => sharedMemoryLeaseLearningProofMissingActionIds(item))
  ]);
  const releaseIds = uniqueDefinedStrings(proofs.map((item) => jsonString(item.metadata ?? {}, "releaseId")));
  const remediationPlanIds = uniqueDefinedStrings(proofs.map((item) => jsonString(item.metadata ?? {}, "remediationPlanId")));
  const nextActions = uniqueDefinedStrings(proofs.map((item) => jsonString(item.metadata ?? {}, "nextAction")));
  const releaseScopeMismatches = releaseIds.length > 1 ? 1 : 0;
  const remediationPlanScopeMismatches = remediationPlanIds.length > 1 ? 1 : 0;
  const remediationActionScopeMismatches = proofs.some(sharedMemoryLeaseLearningProofHasActionScopeMismatch) ? 1 : 0;
  const unscopedActionProofs = proofs.filter(sharedMemoryLeaseLearningProofMissingActionScope).length;
  const scopeMismatches = releaseScopeMismatches + remediationPlanScopeMismatches + remediationActionScopeMismatches + unscopedActionProofs;
  const ready = proofs.length > 0 &&
    blockedProofs.length === 0 &&
    pendingReviews === 0 &&
    approvedReviews === 0 &&
    highRiskReviews === 0 &&
    scopeMismatches === 0 &&
    missingActionIds.length === 0 &&
    readyProofs.length > 0;
  return cleanObject({
    proofs: proofs.length,
    readyProofs: readyProofs.length,
    reviewProofs: reviewProofs.length,
    blockedProofs: blockedProofs.length,
    totalReviews,
    pendingReviews,
    approvedReviews,
    appliedReviews,
    highRiskReviews,
    requiredReviews,
    scopeMismatches,
    releaseScopeMismatches,
    remediationPlanScopeMismatches,
    remediationActionScopeMismatches,
    unscopedActionProofs,
    missingActions: missingActionIds.length,
    matchedActions: matchedActionIds.length,
    scopedActions: remediationActionIds.length,
    evidenceIds: proofs.length > 0 ? proofs.map((item) => item.id) : undefined,
    releaseIds: releaseIds.length > 0 ? releaseIds : undefined,
    remediationPlanIds: remediationPlanIds.length > 0 ? remediationPlanIds : undefined,
    remediationActionIds: remediationActionIds.length > 0 ? remediationActionIds : undefined,
    matchedActionIds: matchedActionIds.length > 0 ? matchedActionIds : undefined,
    missingActionIds: missingActionIds.length > 0 ? missingActionIds : undefined,
    nextActions: nextActions.length > 0 ? nextActions : undefined,
    ready
  });
}

function sharedMemoryLeaseLearningProofMissingActionIds(proof: AgentReleaseEvidence): string[] {
  const remediationActionIds = jsonStringArray(proof.metadata ?? {}, "remediationActionIds");
  if (remediationActionIds.length === 0) {
    return [];
  }
  const matchedActionIds = new Set(jsonStringArray(proof.metadata ?? {}, "matchedActionIds"));
  return remediationActionIds.filter((id) => !matchedActionIds.has(id));
}

function sharedMemoryLeaseLearningProofHasActionScopeMismatch(proof: AgentReleaseEvidence): boolean {
  const remediationActionIds = jsonStringArray(proof.metadata ?? {}, "remediationActionIds");
  if (remediationActionIds.length === 0) {
    return false;
  }
  const scoped = new Set(remediationActionIds);
  return jsonStringArray(proof.metadata ?? {}, "matchedActionIds").some((id) => !scoped.has(id));
}

function sharedMemoryLeaseLearningProofMissingActionScope(proof: AgentReleaseEvidence): boolean {
  if (proof.status !== "ready" && proof.status !== "passed") {
    return false;
  }
  if (proof.passed === false || jsonBoolean(proof.metadata ?? {}, "available") === false) {
    return false;
  }
  return jsonStringArray(proof.metadata ?? {}, "remediationActionIds").length === 0 ||
    jsonStringArray(proof.metadata ?? {}, "matchedActionIds").length === 0;
}

function releaseLaunchEvidenceCommandCenterScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const commandCenters = evidence.filter(isLaunchEvidenceCommandCenterEvidence);
  const readyCommandCenters = commandCenters.filter((item) => item.status === "ready" && item.passed === true);
  const reviewCommandCenters = commandCenters.filter((item) => item.status === "needs_evidence" || item.status === "warning");
  const blockedCommandCenters = commandCenters.filter((item) =>
    item.status === "blocked" ||
    item.passed === false ||
    numericMetadata(item.metadata, "blockedLanes") > 0 ||
    numericMetadata(item.metadata, "failedProofReceipts") > 0
  );
  const scored = commandCenters.filter((item) => typeof item.score === "number");
  const readinessValues = commandCenters
    .map((item) => jsonNumber(item.metadata ?? {}, "readiness"))
    .filter((item): item is number => item !== undefined);
  const routes = uniqueDefinedStrings(commandCenters.map((item) => jsonString(item.metadata ?? {}, "route")));
  const laneIds = uniqueStrings(commandCenters.flatMap((item) => jsonStringArray(item.metadata ?? {}, "laneIds")));
  const nextActions = uniqueDefinedStrings(commandCenters.map((item) => jsonString(item.metadata ?? {}, "nextAction")));
  return cleanObject({
    commandCenters: commandCenters.length,
    readyCommandCenters: readyCommandCenters.length,
    reviewCommandCenters: reviewCommandCenters.length,
    blockedCommandCenters: blockedCommandCenters.length,
    readiness: readinessValues.length > 0 ? roundMetric(average(readinessValues)) : undefined,
    proofReceipts: commandCenters.reduce((sum, item) => sum + numericMetadata(item.metadata, "proofReceipts"), 0),
    passedProofReceipts: commandCenters.reduce((sum, item) => sum + numericMetadata(item.metadata, "passedProofReceipts"), 0),
    warningProofReceipts: commandCenters.reduce((sum, item) => sum + numericMetadata(item.metadata, "warningProofReceipts"), 0),
    failedProofReceipts: commandCenters.reduce((sum, item) => sum + numericMetadata(item.metadata, "failedProofReceipts"), 0),
    releaseGates: commandCenters.reduce((sum, item) => sum + numericMetadata(item.metadata, "releaseGates"), 0),
    requiredProofGates: commandCenters.reduce((sum, item) => sum + numericMetadata(item.metadata, "requiredProofGates"), 0),
    runEvents: commandCenters.reduce((sum, item) => sum + numericMetadata(item.metadata, "runEvents"), 0),
    learningDecisions: commandCenters.reduce((sum, item) => sum + numericMetadata(item.metadata, "learningDecisions"), 0),
    reviewPackets: commandCenters.reduce((sum, item) => sum + numericMetadata(item.metadata, "reviewPackets"), 0),
    blockedLanes: commandCenters.reduce((sum, item) => sum + numericMetadata(item.metadata, "blockedLanes"), 0),
    warningLanes: commandCenters.reduce((sum, item) => sum + numericMetadata(item.metadata, "warningLanes"), 0),
    routes: routes.length > 0 ? routes : undefined,
    laneIds: laneIds.length > 0 ? laneIds : undefined,
    evidenceIds: commandCenters.length > 0 ? commandCenters.map((item) => item.id) : undefined,
    nextActions: nextActions.length > 0 ? nextActions : undefined,
    ready: commandCenters.length > 0 && blockedCommandCenters.length === 0 && reviewCommandCenters.length === 0,
    averageScore: scored.length > 0 ? roundMetric(average(scored.map((item) => item.score ?? 0))) : undefined
  });
}

function releaseOptimizationScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const runs = evidence.filter((item) => item.kind === "optimization_run" || item.kind === "workflow_optimization_run");
  const modelRoutePolicies = evidence.filter((item) => item.kind === "model_route_policy");
  const scored = runs.filter((item) => typeof item.score === "number");
  const workflowRuns = runs.filter((item) => item.kind === "workflow_optimization_run");
  return cleanObject({
    runs: runs.length,
    agentRuns: runs.filter((item) => item.kind === "optimization_run").length,
    workflowRuns: workflowRuns.length,
    multiAgentRuns: workflowRuns.length,
    accepted: runs.filter((item) => item.status === "accepted").length,
    baselineRetained: runs.filter((item) => item.status === "baseline_retained").length,
    passed: runs.filter((item) => item.passed === true).length,
    failed: runs.filter((item) => item.passed === false).length,
    teamPassed: workflowRuns.filter((item) => item.passed === true).length,
    teamFailed: workflowRuns.filter((item) => item.passed === false).length,
    modelRoutePolicies: modelRoutePolicies.length,
    acceptedModelRoutePolicies: modelRoutePolicies.filter((item) => item.status === "accepted").length,
    promotedModelRoutePolicies: modelRoutePolicies.filter((item) => item.status === "promoted").length,
    failedModelRoutePolicies: modelRoutePolicies.filter((item) => item.passed === false).length,
    modelRouteRouterIds: uniqueStrings(modelRoutePolicies
      .map((item) => item.metadata?.routerId)
      .filter((value): value is string => typeof value === "string")),
    selectedWorkflowIds: uniqueStrings(workflowRuns
      .map((item) => item.metadata?.selectedWorkflowId)
      .filter((value): value is string => typeof value === "string")),
    averageScore: scored.length > 0 ? average(scored.map((item) => item.score ?? 0)) : undefined
  });
}

function releaseMultiAgentScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const workflowEvals = evidence.filter((item) => item.kind === "workflow_eval_suite");
  const runtimeSessionCommunicationEvals = workflowEvals.filter(isRuntimeSessionCommunicationEvalEvidence);
  const runtimeSessionAdapterLineageSummaries = runtimeSessionCommunicationEvals
    .map((item) => jsonObject(item.metadata ?? {}, "adapterLineage"))
    .filter((item): item is JsonObject => item !== undefined);
  const runtimeSessionAdapterLineageReadyEvals = runtimeSessionCommunicationEvals.filter((item) => jsonBoolean(item.metadata ?? {}, "adapterLineageReady") === true);
  const failedRuntimeSessionAdapterLineageEvals = runtimeSessionCommunicationEvals.filter((item) => jsonBoolean(item.metadata ?? {}, "adapterLineageReady") === false);
  const workflowOptimizations = evidence.filter((item) => item.kind === "workflow_optimization_run");
  const workflowRoomProofLinks = evidence.filter((item) => item.kind === "workflow_room_proof_link");
  const workflowRoomProofRepairExecutions = evidence.filter((item) => item.kind === "workflow_room_proof_repair_execution");
  const agentOrchestrationReceipts = evidence.filter(isAgentOrchestrationReceiptEvidence);
  const agentOrchestrationReceiptSummary = releaseAgentOrchestrationReceiptScorecard(agentOrchestrationReceipts);
  const sharedMemoryLeaseLearningProofs = evidence.filter(isSharedMemoryLeaseLearningProofEvidence);
  const sharedMemoryLeaseLearningSummary = releaseSharedMemoryLeaseLearningScorecard(sharedMemoryLeaseLearningProofs);
  const shipCockpitRouteDispatches = evidence.filter((item) => item.kind === "ship_cockpit_route_dispatch");
  const launchEvidenceCommandCenters = evidence.filter(isLaunchEvidenceCommandCenterEvidence);
  const launchEvidenceCommandCenterSummary = releaseLaunchEvidenceCommandCenterScorecard(launchEvidenceCommandCenters);
  const communicationProfiles = evidence.filter((item) => item.kind === "workflow_communication_profile");
  const communicationPolicies = evidence.filter((item) => item.kind === "workflow_communication_policy");
  const a2aTrustDispatches = evidence.filter((item) => item.kind === "a2a_trust_rotation_alert_dispatch");
  const a2aTrustRecoveries = evidence.filter((item) => item.kind === "a2a_trust_remediation_recovery");
  const a2aTrustRehearsals = evidence.filter((item) => item.kind === "a2a_trust_remediation_rehearsal");
  const a2aTrustRepairQualityPolicies = evidence.filter((item) => item.kind === "a2a_trust_repair_quality_policy");
  const a2aTrustRepairQualityPolicyRollbacks = evidence.filter((item) => item.kind === "a2a_trust_repair_quality_policy_rollback");
  const evalScores = workflowEvals.filter((item) => typeof item.score === "number").map((item) => item.score ?? 0);
  const optimizationScores = workflowOptimizations.filter((item) => typeof item.score === "number").map((item) => item.score ?? 0);
  const communicationEfficiencySummaries = workflowEvals
    .map((item) => jsonObject(item.metadata ?? {}, "communicationEfficiency"))
    .filter((item): item is JsonObject => item !== undefined);
  const communicationEfficiencyJudges = communicationEfficiencySummaries.reduce((sum, item) => sum + (jsonNumber(item, "judges") ?? 0), 0);
  const passedCommunicationEfficiencyJudges = communicationEfficiencySummaries.reduce((sum, item) => sum + (jsonNumber(item, "passedJudges") ?? 0), 0);
  const failedCommunicationEfficiencyJudges = communicationEfficiencySummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedJudges") ?? 0), 0);
  const communicationEfficiencyWeightedScore = communicationEfficiencySummaries.reduce((sum, item) => {
    const judges = jsonNumber(item, "judges") ?? 0;
    const score = jsonNumber(item, "averageScore") ?? 0;
    return sum + judges * score;
  }, 0);
  const communicationEfficiencyMinimumScores = communicationEfficiencySummaries
    .map((item) => jsonNumber(item, "minimumScore"))
    .filter((item): item is number => item !== undefined);
  const communicationEfficiencyTotalEvents = communicationEfficiencySummaries.reduce((sum, item) => sum + (jsonNumber(item, "totalEvents") ?? 0), 0);
  const communicationEfficiencyUsefulEvents = communicationEfficiencySummaries.reduce((sum, item) => sum + (jsonNumber(item, "usefulEvents") ?? 0), 0);
  const communicationEfficiencyMessages = communicationEfficiencySummaries.reduce((sum, item) => sum + (jsonNumber(item, "messages") ?? 0), 0);
  const communicationEfficiencyMinimumRatios = communicationEfficiencySummaries
    .map((item) => jsonNumber(item, "minimumUsefulInteractionRatio"))
    .filter((item): item is number => item !== undefined);
  const communicationEfficiencyRedundantMessages = communicationEfficiencySummaries.reduce((sum, item) => sum + (jsonNumber(item, "redundantMessages") ?? 0), 0);
  const communicationEfficiencyDuplicateMessageGroups = communicationEfficiencySummaries.reduce((sum, item) => sum + (jsonNumber(item, "duplicateMessageGroups") ?? 0), 0);
  const communicationTopologySummaries = workflowEvals
    .map((item) => jsonObject(item.metadata ?? {}, "communicationTopology"))
    .filter((item): item is JsonObject => item !== undefined);
  const communicationTopologyJudges = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item, "judges") ?? 0), 0);
  const passedCommunicationTopologyJudges = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item, "passedJudges") ?? 0), 0);
  const failedCommunicationTopologyJudges = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedJudges") ?? 0), 0);
  const communicationTopologyWeightedScore = communicationTopologySummaries.reduce((sum, item) => {
    const judges = jsonNumber(item, "judges") ?? 0;
    const score = jsonNumber(item, "averageScore") ?? 0;
    return sum + judges * score;
  }, 0);
  const communicationTopologyMinimumScores = communicationTopologySummaries
    .map((item) => jsonNumber(item, "minimumScore"))
    .filter((item): item is number => item !== undefined);
  const communicationTopologyAverageDensities = communicationTopologySummaries
    .map((item) => jsonNumber(item, "averageDensity"))
    .filter((item): item is number => item !== undefined);
  const communicationTopologyMaximumDensities = communicationTopologySummaries
    .map((item) => jsonNumber(item, "maximumDensity"))
    .filter((item): item is number => item !== undefined);
  const communicationTopologyFanoutValues = communicationTopologySummaries
    .map((item) => jsonNumber(item, "maximumFanoutObserved"))
    .filter((item): item is number => item !== undefined);
  const communicationTopologyDepthValues = communicationTopologySummaries
    .map((item) => jsonNumber(item, "maximumDepthObserved"))
    .filter((item): item is number => item !== undefined);
  const communicationTopologyRouteReuseValues = communicationTopologySummaries
    .map((item) => jsonNumber(item, "maximumRouteEventsObserved"))
    .filter((item): item is number => item !== undefined);
  const communicationTopologyEdgeEvents = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item, "edgeEvents") ?? 0), 0);
  const communicationTopologyUniqueRoutes = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item, "uniqueRoutes") ?? 0), 0);
  const communicationTopologyDisconnectedComponents = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item, "disconnectedComponents") ?? 0), 0);
  const communicationTopologyDuplicateEdges = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item, "duplicateEdges") ?? 0), 0);
  const communicationTopologyDuplicateEdgeGroups = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item, "duplicateEdgeGroups") ?? 0), 0);
  const handoffPolicySummaries = workflowEvals
    .map((item) => jsonObject(item.metadata ?? {}, "handoffPolicy"))
    .filter((item): item is JsonObject => item !== undefined);
  const handoffPolicyEvidenceIds = workflowEvals
    .filter((item) => jsonObject(item.metadata ?? {}, "handoffPolicy") !== undefined)
    .map((item) => item.id);
  const handoffPolicyJudges = handoffPolicySummaries.reduce((sum, item) => sum + (jsonNumber(item, "judges") ?? 0), 0);
  const passedHandoffPolicyJudges = handoffPolicySummaries.reduce((sum, item) => sum + (jsonNumber(item, "passedJudges") ?? 0), 0);
  const failedHandoffPolicyJudges = handoffPolicySummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedJudges") ?? 0), 0);
  const handoffPolicyWeightedScore = handoffPolicySummaries.reduce((sum, item) => {
    const judges = jsonNumber(item, "judges") ?? 0;
    const score = jsonNumber(item, "averageScore") ?? 0;
    return sum + judges * score;
  }, 0);
  const handoffPolicyMinimumScores = handoffPolicySummaries
    .map((item) => jsonNumber(item, "minimumScore"))
    .filter((item): item is number => item !== undefined);
  const handoffPolicyObservedHandoffs = handoffPolicySummaries.reduce((sum, item) => sum + (jsonNumber(item, "observedHandoffs") ?? 0), 0);
  const handoffPolicyPassedHandoffs = handoffPolicySummaries.reduce((sum, item) => sum + (jsonNumber(item, "passedHandoffs") ?? 0), 0);
  const handoffPolicyViolationHandoffs = handoffPolicySummaries.reduce((sum, item) => sum + (jsonNumber(item, "violationHandoffs") ?? 0), 0);
  const handoffPolicyContextLeases = handoffPolicySummaries.reduce((sum, item) => sum + (jsonNumber(item, "contextLeases") ?? 0), 0);
  const handoffPolicyExpectedEvidenceRefs = uniqueStrings(handoffPolicySummaries.flatMap((item) => jsonStringArray(item, "expectedEvidenceRefs")));
  const handoffPolicyRouteTargets = uniqueStrings(handoffPolicySummaries.flatMap((item) => jsonStringArray(item, "routeTargets")));
  const handoffPolicyRouteSummaries = releaseHandoffPolicyRouteSummaries(handoffPolicySummaries);
  const sharedMemoryLeaseSummaries = workflowEvals
    .map((item) => jsonObject(item.metadata ?? {}, "sharedMemoryLease"))
    .filter((item): item is JsonObject => item !== undefined);
  const sharedMemoryLeaseEvidenceIds = workflowEvals
    .filter((item) => jsonObject(item.metadata ?? {}, "sharedMemoryLease") !== undefined)
    .map((item) => item.id);
  const sharedMemoryLeaseJudges = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "judges") ?? 0), 0);
  const passedSharedMemoryLeaseJudges = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "passedJudges") ?? 0), 0);
  const failedSharedMemoryLeaseJudges = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedJudges") ?? 0), 0);
  const sharedMemoryLeaseWeightedScore = sharedMemoryLeaseSummaries.reduce((sum, item) => {
    const judges = jsonNumber(item, "judges") ?? 0;
    const score = jsonNumber(item, "averageScore") ?? 0;
    return sum + judges * score;
  }, 0);
  const sharedMemoryLeaseMinimumScores = sharedMemoryLeaseSummaries
    .map((item) => jsonNumber(item, "minimumScore"))
    .filter((item): item is number => item !== undefined);
  const sharedMemoryLeaseReviews = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "reviews") ?? 0), 0);
  const passedSharedMemoryLeaseReviews = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "passedReviews") ?? 0), 0);
  const failedSharedMemoryLeaseReviews = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedReviews") ?? 0), 0);
  const warningSharedMemoryLeaseReviews = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "warningReviews") ?? 0), 0);
  const sharedMemoryLeaseRecords = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "records") ?? 0), 0);
  const sharedMemoryLeaseBlocks = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "blocks") ?? 0), 0);
  const sharedMemoryLeaseRefs = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "refs") ?? 0), 0);
  const sharedMemoryLeaseFailedRefs = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedRefs") ?? 0), 0);
  const sharedMemoryLeaseFailedChecks = sharedMemoryLeaseSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedChecks") ?? 0), 0);
  const sharedMemoryLeaseIssues = uniqueStrings(sharedMemoryLeaseSummaries.flatMap((item) => jsonStringArray(item, "issues")));
  const sharedMemoryLeaseOperations = uniqueStrings(sharedMemoryLeaseSummaries.flatMap((item) => jsonStringArray(item, "operations")));
  const sharedMemoryLeaseIds = uniqueStrings(sharedMemoryLeaseSummaries.flatMap((item) => jsonStringArray(item, "leaseIds")));
  const coordinationQualitySummaries = workflowEvals
    .map((item) => jsonObject(item.metadata ?? {}, "coordinationQuality"))
    .filter((item): item is JsonObject => item !== undefined);
  const coordinationQualityJudges = coordinationQualitySummaries.reduce((sum, item) => sum + (jsonNumber(item, "judges") ?? 0), 0);
  const passedCoordinationQualityJudges = coordinationQualitySummaries.reduce((sum, item) => sum + (jsonNumber(item, "passedJudges") ?? 0), 0);
  const failedCoordinationQualityJudges = coordinationQualitySummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedJudges") ?? 0), 0);
  const coordinationQualityWeightedScore = coordinationQualitySummaries.reduce((sum, item) => {
    const judges = jsonNumber(item, "judges") ?? 0;
    const score = jsonNumber(item, "averageScore") ?? 0;
    return sum + judges * score;
  }, 0);
  const coordinationQualityMinimumScores = coordinationQualitySummaries
    .map((item) => jsonNumber(item, "minimumScore"))
    .filter((item): item is number => item !== undefined);
  const coordinationQualityFailedComponents = coordinationQualitySummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedComponentCount") ?? 0), 0);
  const coordinationQualityComponentFailures = coordinationQualitySummaries.reduce((sum, item) => sum + (jsonNumber(item, "componentFailures") ?? 0), 0);
  const coordinationQualityFailedComponentNames = uniqueStrings(coordinationQualitySummaries.flatMap((summary) =>
    jsonObjectArray(summary, "failedComponents")
      .map((component) => jsonString(component, "name"))
      .filter((item): item is string => item !== undefined && item.length > 0)
  ));
  const societyGovernanceSummaries = workflowEvals
    .map((item) => jsonObject(item.metadata ?? {}, "societyGovernance"))
    .filter((item): item is JsonObject => item !== undefined);
  const societyGovernanceEvidenceIds = workflowEvals
    .filter((item) => jsonObject(item.metadata ?? {}, "societyGovernance") !== undefined)
    .map((item) => item.id);
  const societyGovernanceJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "judges") ?? 0), 0);
  const passedSocietyGovernanceJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "passedJudges") ?? 0), 0);
  const failedSocietyGovernanceJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedJudges") ?? 0), 0);
  const societyGovernanceWeightedScore = societyGovernanceSummaries.reduce((sum, item) => {
    const judges = jsonNumber(item, "judges") ?? 0;
    const score = jsonNumber(item, "averageScore") ?? 0;
    return sum + judges * score;
  }, 0);
  const societyGovernanceMinimumScores = societyGovernanceSummaries
    .map((item) => jsonNumber(item, "minimumScore"))
    .filter((item): item is number => item !== undefined);
  const societyGovernanceParticipantIds = uniqueStrings(societyGovernanceSummaries.flatMap((item) => jsonStringArray(item, "deliberationParticipantIds")));
  const societyGovernanceMinimumQuorumPercents = societyGovernanceSummaries
    .map((item) => jsonNumber(item, "minimumObservedQuorumPercent"))
    .filter((item): item is number => item !== undefined);
  const societyMembershipJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "membershipJudges") ?? 0), 0);
  const failedSocietyMembershipJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedMembershipJudges") ?? 0), 0);
  const societyDeliberationJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "deliberationJudges") ?? 0), 0);
  const failedSocietyDeliberationJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedDeliberationJudges") ?? 0), 0);
  const societyDissentCaptureJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "dissentCaptureJudges") ?? 0), 0);
  const failedSocietyDissentCaptureJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedDissentCaptureJudges") ?? 0), 0);
  const societyQuorumJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "quorumJudges") ?? 0), 0);
  const failedSocietyQuorumJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedQuorumJudges") ?? 0), 0);
  const societyResolutionJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "resolutionJudges") ?? 0), 0);
  const failedSocietyResolutionJudges = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedResolutionJudges") ?? 0), 0);
  const societyRecords = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "societyRecords") ?? 0), 0);
  const societyMembershipViolations = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "membershipViolations") ?? 0), 0);
  const societyDeliberationContributions = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "deliberationContributions") ?? 0), 0);
  const societyDissentItems = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "dissentItems") ?? 0), 0);
  const societyCapturedDissentItems = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "capturedDissentItems") ?? 0), 0);
  const societyMissingDissentItems = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "missingDissentItems") ?? 0), 0);
  const societyQuorumDecisions = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "quorumDecisions") ?? 0), 0);
  const societyQuorumViolations = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "quorumViolations") ?? 0), 0);
  const societyResolutionReceipts = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "resolutionReceipts") ?? 0), 0);
  const societyReadyResolutionReceipts = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "readyResolutionReceipts") ?? 0), 0);
  const societyBlockedResolutionReceipts = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "blockedResolutionReceipts") ?? 0), 0);
  const societyWarningResolutionReceipts = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "warningResolutionReceipts") ?? 0), 0);
  const societyResolutionIssueCount = societyGovernanceSummaries.reduce((sum, item) => sum + (jsonNumber(item, "resolutionIssueCount") ?? 0), 0);
  const societyResolutionReceiptIds = uniqueStrings(societyGovernanceSummaries.flatMap((item) => jsonStringArray(item, "resolutionReceiptIds")));
  const societyResolutionNextActions = uniqueStrings(societyGovernanceSummaries.flatMap((item) => jsonStringArray(item, "resolutionNextActions")));
  const businessOutcomeSummaries = workflowEvals
    .map((item) => jsonObject(item.metadata ?? {}, "businessOutcome"))
    .filter((item): item is JsonObject => item !== undefined);
  const businessOutcomeEvidenceIds = workflowEvals
    .filter((item) => jsonObject(item.metadata ?? {}, "businessOutcome") !== undefined)
    .map((item) => item.id);
  const businessOutcomeJudges = businessOutcomeSummaries.reduce((sum, item) => sum + (jsonNumber(item, "judges") ?? 0), 0);
  const passedBusinessOutcomeJudges = businessOutcomeSummaries.reduce((sum, item) => sum + (jsonNumber(item, "passedJudges") ?? 0), 0);
  const failedBusinessOutcomeJudges = businessOutcomeSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedJudges") ?? 0), 0);
  const businessOutcomeWeightedScore = businessOutcomeSummaries.reduce((sum, item) => {
    const judges = jsonNumber(item, "judges") ?? 0;
    const score = jsonNumber(item, "averageScore") ?? 0;
    return sum + judges * score;
  }, 0);
  const businessOutcomeMinimumScores = businessOutcomeSummaries
    .map((item) => jsonNumber(item, "minimumScore"))
    .filter((item): item is number => item !== undefined);
  const businessOutcomeCriteria = businessOutcomeSummaries.reduce((sum, item) => sum + (jsonNumber(item, "criteria") ?? 0), 0);
  const failedBusinessOutcomeCriteria = businessOutcomeSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedCriteria") ?? 0), 0);
  const businessOutcomeMinimumCriterionScores = businessOutcomeSummaries
    .map((item) => jsonNumber(item, "minimumCriterionScore"))
    .filter((item): item is number => item !== undefined);
  const businessOutcomeMissingEvidenceRefs = businessOutcomeSummaries.reduce((sum, item) => sum + (jsonNumber(item, "missingEvidenceRefsCount") ?? 0), 0);
  const businessOutcomeEvidenceRefs = uniqueStrings(businessOutcomeSummaries.flatMap((item) => jsonStringArray(item, "evidenceRefs")));
  const businessOutcomeMissingEvidenceRefIds = uniqueStrings(businessOutcomeSummaries.flatMap((item) => jsonStringArray(item, "missingEvidenceRefs")));
  const businessOutcomeStakeholders = uniqueStrings(businessOutcomeSummaries.flatMap((item) => jsonStringArray(item, "stakeholders")));
  const businessOutcomeMissingStakeholders = uniqueStrings(businessOutcomeSummaries.flatMap((item) => jsonStringArray(item, "missingStakeholders")));
  const businessOutcomeNegativeOutcomes = businessOutcomeSummaries.reduce((sum, item) => sum + (jsonNumber(item, "negativeOutcomesCount") ?? 0), 0);
  const tradeoffSummaries = workflowEvals
    .map((item) => jsonObject(item.metadata ?? {}, "tradeoff"))
    .filter((item): item is JsonObject => item !== undefined);
  const tradeoffEvidenceIds = workflowEvals
    .filter((item) => jsonObject(item.metadata ?? {}, "tradeoff") !== undefined)
    .map((item) => item.id);
  const tradeoffJudges = tradeoffSummaries.reduce((sum, item) => sum + (jsonNumber(item, "judges") ?? 0), 0);
  const passedTradeoffJudges = tradeoffSummaries.reduce((sum, item) => sum + (jsonNumber(item, "passedJudges") ?? 0), 0);
  const failedTradeoffJudges = tradeoffSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedJudges") ?? 0), 0);
  const tradeoffWeightedScore = tradeoffSummaries.reduce((sum, item) => {
    const judges = jsonNumber(item, "judges") ?? 0;
    const score = jsonNumber(item, "averageScore") ?? 0;
    return sum + judges * score;
  }, 0);
  const tradeoffMinimumScores = tradeoffSummaries
    .map((item) => jsonNumber(item, "minimumScore"))
    .filter((item): item is number => item !== undefined);
  const tradeoffMetrics = tradeoffSummaries.reduce((sum, item) => sum + (jsonNumber(item, "metrics") ?? 0), 0);
  const failedTradeoffMetrics = tradeoffSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedMetrics") ?? 0), 0);
  const tradeoffMinimumMetricScores = tradeoffSummaries
    .map((item) => jsonNumber(item, "minimumMetricScore"))
    .filter((item): item is number => item !== undefined);
  const tradeoffDimensions = uniqueStrings(tradeoffSummaries.flatMap((item) => jsonStringArray(item, "dimensions")));
  const tradeoffFailedDimensions = uniqueStrings(tradeoffSummaries.flatMap((item) => jsonStringArray(item, "failedDimensions")));
  const tradeoffMissingEvidenceRefs = tradeoffSummaries.reduce((sum, item) => sum + (jsonNumber(item, "missingEvidenceRefsCount") ?? 0), 0);
  const tradeoffEvidenceRefs = uniqueStrings(tradeoffSummaries.flatMap((item) => jsonStringArray(item, "evidenceRefs")));
  const tradeoffMissingEvidenceRefIds = uniqueStrings(tradeoffSummaries.flatMap((item) => jsonStringArray(item, "missingEvidenceRefs")));
  const tradeoffRecommendations = releaseOperationalTradeoffRecommendations({
    tradeoffJudges,
    failedTradeoffJudges,
    failedTradeoffMetrics,
    tradeoffMissingEvidenceRefs,
    tradeoffFailedDimensions,
    tradeoffEvidenceIds
  });
  const contextDriftSummaries = workflowEvals
    .map((item) => jsonObject(item.metadata ?? {}, "contextDrift"))
    .filter((item): item is JsonObject => item !== undefined);
  const contextDriftEvidenceIds = workflowEvals
    .filter((item) => jsonObject(item.metadata ?? {}, "contextDrift") !== undefined)
    .map((item) => item.id);
  const contextDriftJudges = contextDriftSummaries.reduce((sum, item) => sum + (jsonNumber(item, "judges") ?? 0), 0);
  const passedContextDriftJudges = contextDriftSummaries.reduce((sum, item) => sum + (jsonNumber(item, "passedJudges") ?? 0), 0);
  const failedContextDriftJudges = contextDriftSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedJudges") ?? 0), 0);
  const contextDriftWeightedScore = contextDriftSummaries.reduce((sum, item) => {
    const judges = jsonNumber(item, "judges") ?? 0;
    const score = jsonNumber(item, "averageScore") ?? 0;
    return sum + judges * score;
  }, 0);
  const contextDriftMinimumScores = contextDriftSummaries
    .map((item) => jsonNumber(item, "minimumScore"))
    .filter((item): item is number => item !== undefined);
  const contextDriftEvidenceRecords = contextDriftSummaries.reduce((sum, item) => sum + (jsonNumber(item, "evidenceRecords") ?? 0), 0);
  const contextDriftVersions = uniqueStrings(contextDriftSummaries.flatMap((item) => jsonStringArray(item, "versions")));
  const contextDriftFingerprints = uniqueStrings(contextDriftSummaries.flatMap((item) => jsonStringArray(item, "fingerprints")));
  const contextDriftViolations = contextDriftSummaries.reduce((sum, item) => sum + (jsonNumber(item, "violations") ?? 0), 0);
  const contextDriftStaleVersions = contextDriftSummaries.reduce((sum, item) => sum + (jsonNumber(item, "staleVersions") ?? 0), 0);
  const contextDriftFailedComponents = contextDriftSummaries.reduce((sum, item) => sum + (jsonNumber(item, "failedComponents") ?? 0), 0);
  const contextDriftFailedComponentNames = uniqueStrings(contextDriftSummaries.flatMap((item) => jsonStringArray(item, "failedComponentNames")));
  const contextDriftMaximumEstimatedTokens = contextDriftSummaries
    .map((item) => jsonNumber(item, "maximumEstimatedTokens"))
    .filter((item): item is number => item !== undefined);
  const contextDriftMaximumOmitted = contextDriftSummaries
    .map((item) => jsonNumber(item, "maximumOmitted"))
    .filter((item): item is number => item !== undefined);
  const workflowIds = uniqueStrings([
    ...workflowEvals
      .map((item) => item.metadata?.workflowId)
      .filter((value): value is string => typeof value === "string"),
    ...workflowOptimizations
      .map((item) => item.metadata?.selectedWorkflowId)
      .filter((value): value is string => typeof value === "string"),
    ...workflowRoomProofLinks
      .map((item) => item.metadata?.workflowId)
      .filter((value): value is string => typeof value === "string")
  ]);
  const shipCockpitClosureLatencyMs = averageDefined(shipCockpitRouteDispatches.map((item) => jsonNumber(item.metadata ?? {}, "closureLatencyMs")));
  return cleanObject({
    workflowEvalSuites: workflowEvals.length,
    runtimeSessionCommunicationEvals: runtimeSessionCommunicationEvals.length,
    passedRuntimeSessionCommunicationEvals: runtimeSessionCommunicationEvals.filter((item) => item.passed === true).length,
    failedRuntimeSessionCommunicationEvals: runtimeSessionCommunicationEvals.filter((item) => item.passed === false || item.status === "failed").length,
    runtimeSessionCommunicationEvidenceIds: runtimeSessionCommunicationEvals.length > 0 ? runtimeSessionCommunicationEvals.map((item) => item.id) : undefined,
    runtimeSessionCommunicationSessionIds: runtimeSessionCommunicationEvals.length > 0
      ? uniqueDefinedStrings(runtimeSessionCommunicationEvals.map((item) => jsonString(item.metadata ?? {}, "sessionId")))
      : undefined,
    runtimeSessionCommunicationProfileIds: runtimeSessionCommunicationEvals.length > 0
      ? uniqueDefinedStrings(runtimeSessionCommunicationEvals.map((item) => jsonString(item.metadata ?? {}, "profileId")))
      : undefined,
    runtimeSessionCommunicationTraceIds: runtimeSessionCommunicationEvals.length > 0
      ? uniqueStrings(runtimeSessionCommunicationEvals.flatMap((item) => jsonStringArray(item.metadata ?? {}, "traceIds")))
      : undefined,
    runtimeSessionAdapterLineageReadyEvals: runtimeSessionAdapterLineageReadyEvals.length > 0 ? runtimeSessionAdapterLineageReadyEvals.length : undefined,
    failedRuntimeSessionAdapterLineageEvals: failedRuntimeSessionAdapterLineageEvals.length > 0 ? failedRuntimeSessionAdapterLineageEvals.length : undefined,
    runtimeSessionAdapterLineageFamilies: runtimeSessionAdapterLineageSummaries.length > 0
      ? runtimeSessionAdapterLineageSummaries.reduce((sum, item) => sum + (jsonNumber(item, "lineageFamilyCount") ?? 0), 0)
      : undefined,
    unresolvedRuntimeSessionAdapterChildRefs: runtimeSessionAdapterLineageSummaries.length > 0
      ? runtimeSessionAdapterLineageSummaries.reduce((sum, item) => sum + (jsonStringArray(item, "unresolvedChildInvocationRefs").length), 0)
      : undefined,
    averageRuntimeSessionCommunicationScore: runtimeSessionCommunicationEvals.length > 0
      ? roundMetric(average(runtimeSessionCommunicationEvals.map((item) => item.score ?? 0)))
      : undefined,
    workflowOptimizationRuns: workflowOptimizations.length,
    agentOrchestrationReceipts: agentOrchestrationReceipts.length,
    readyAgentOrchestrationReceipts: jsonNumber(agentOrchestrationReceiptSummary, "readyReceipts"),
    needsReviewAgentOrchestrationReceipts: jsonNumber(agentOrchestrationReceiptSummary, "needsReviewReceipts"),
    blockedAgentOrchestrationReceipts: jsonNumber(agentOrchestrationReceiptSummary, "blockedReceipts"),
    agentOrchestrationReceiptEvidenceIds: agentOrchestrationReceipts.length > 0 ? agentOrchestrationReceipts.map((item) => item.id) : undefined,
    agentOrchestrationReceiptIds: jsonStringArray(agentOrchestrationReceiptSummary, "receiptIds").length > 0
      ? jsonStringArray(agentOrchestrationReceiptSummary, "receiptIds")
      : undefined,
    agentOrchestrationPlanIds: jsonStringArray(agentOrchestrationReceiptSummary, "planIds").length > 0
      ? jsonStringArray(agentOrchestrationReceiptSummary, "planIds")
      : undefined,
    agentOrchestrationTraceIds: jsonStringArray(agentOrchestrationReceiptSummary, "traceIds").length > 0
      ? jsonStringArray(agentOrchestrationReceiptSummary, "traceIds")
      : undefined,
    agentOrchestrationWorkItems: jsonNumber(agentOrchestrationReceiptSummary, "workItems"),
    agentOrchestrationCompletedWorkItems: jsonNumber(agentOrchestrationReceiptSummary, "completedWorkItems"),
    agentOrchestrationReviewedWorkItems: jsonNumber(agentOrchestrationReceiptSummary, "reviewedWorkItems"),
    agentOrchestrationMergedWorkItems: jsonNumber(agentOrchestrationReceiptSummary, "mergedWorkItems"),
    agentOrchestrationConsolidatedWorkItems: jsonNumber(agentOrchestrationReceiptSummary, "consolidatedWorkItems"),
    agentOrchestrationBlockers: jsonNumber(agentOrchestrationReceiptSummary, "blockers"),
    agentOrchestrationWarnings: jsonNumber(agentOrchestrationReceiptSummary, "warnings"),
    agentOrchestrationNextActions: jsonStringArray(agentOrchestrationReceiptSummary, "nextActions").length > 0
      ? jsonStringArray(agentOrchestrationReceiptSummary, "nextActions")
      : undefined,
    agentOrchestrationIssueCodes: jsonStringArray(agentOrchestrationReceiptSummary, "issueCodes").length > 0
      ? jsonStringArray(agentOrchestrationReceiptSummary, "issueCodes")
      : undefined,
    workflowRoomProofLinks: workflowRoomProofLinks.length,
    releaseReadyWorkflowRoomProofLinks: workflowRoomProofLinks.filter((item) => item.status === "release_ready").length,
    proofReadyWorkflowRoomProofLinks: workflowRoomProofLinks.filter((item) => item.status === "proof_ready").length,
    blockedWorkflowRoomProofLinks: workflowRoomProofLinks.filter((item) => item.status === "blocked" || item.passed === false).length,
    workflowRoomProofRepairExecutions: workflowRoomProofRepairExecutions.length,
    passedWorkflowRoomProofRepairExecutions: workflowRoomProofRepairExecutions.filter((item) => item.passed === true).length,
    failedWorkflowRoomProofRepairExecutions: workflowRoomProofRepairExecutions.filter((item) => item.passed === false || item.status === "blocked").length,
    shipCockpitRouteDispatches: shipCockpitRouteDispatches.length,
    closedShipCockpitRouteDispatches: shipCockpitRouteDispatches.filter((item) => item.status === "closed" && item.passed !== false).length,
    escalatedShipCockpitRouteDispatches: shipCockpitRouteDispatches.filter((item) => item.status === "escalated" || item.passed === false).length,
    shipCockpitRouteDispatchBlockers: shipCockpitRouteDispatches.reduce((sum, item) => sum + numericMetadata(item.metadata, "blockerCount"), 0),
    averageShipCockpitClosureLatencyMs: shipCockpitClosureLatencyMs !== undefined ? roundMetric(shipCockpitClosureLatencyMs) : undefined,
    shipCockpitRouteDispatchEvidenceIds: shipCockpitRouteDispatches.length > 0
      ? shipCockpitRouteDispatches.map((item) => item.id)
      : undefined,
    shipCockpitRouteDispatchActions: shipCockpitRouteDispatches.length > 0
      ? uniqueDefinedStrings(shipCockpitRouteDispatches.map((item) => jsonString(item.metadata ?? {}, "action")))
      : undefined,
    shipCockpitRouteDispatchOwners: shipCockpitRouteDispatches.length > 0
      ? uniqueDefinedStrings(shipCockpitRouteDispatches.map((item) => jsonString(item.metadata ?? {}, "owner")))
      : undefined,
    launchEvidenceCommandCenters: launchEvidenceCommandCenters.length > 0 ? launchEvidenceCommandCenters.length : undefined,
    readyLaunchEvidenceCommandCenters: jsonNumber(launchEvidenceCommandCenterSummary, "readyCommandCenters"),
    reviewLaunchEvidenceCommandCenters: jsonNumber(launchEvidenceCommandCenterSummary, "reviewCommandCenters"),
    blockedLaunchEvidenceCommandCenters: jsonNumber(launchEvidenceCommandCenterSummary, "blockedCommandCenters"),
    launchEvidenceCommandCenterReadiness: jsonNumber(launchEvidenceCommandCenterSummary, "readiness"),
    launchEvidenceCommandCenterProofReceipts: jsonNumber(launchEvidenceCommandCenterSummary, "proofReceipts"),
    launchEvidenceCommandCenterReleaseGates: jsonNumber(launchEvidenceCommandCenterSummary, "releaseGates"),
    launchEvidenceCommandCenterRunEvents: jsonNumber(launchEvidenceCommandCenterSummary, "runEvents"),
    launchEvidenceCommandCenterLearningDecisions: jsonNumber(launchEvidenceCommandCenterSummary, "learningDecisions"),
    launchEvidenceCommandCenterReviewPackets: jsonNumber(launchEvidenceCommandCenterSummary, "reviewPackets"),
    launchEvidenceCommandCenterBlockedLanes: jsonNumber(launchEvidenceCommandCenterSummary, "blockedLanes"),
    launchEvidenceCommandCenterWarningLanes: jsonNumber(launchEvidenceCommandCenterSummary, "warningLanes"),
    launchEvidenceCommandCenterEvidenceIds: jsonStringArray(launchEvidenceCommandCenterSummary, "evidenceIds").length > 0
      ? jsonStringArray(launchEvidenceCommandCenterSummary, "evidenceIds")
      : undefined,
    launchEvidenceCommandCenterRoutes: jsonStringArray(launchEvidenceCommandCenterSummary, "routes").length > 0
      ? jsonStringArray(launchEvidenceCommandCenterSummary, "routes")
      : undefined,
    launchEvidenceCommandCenterLaneIds: jsonStringArray(launchEvidenceCommandCenterSummary, "laneIds").length > 0
      ? jsonStringArray(launchEvidenceCommandCenterSummary, "laneIds")
      : undefined,
    launchEvidenceCommandCenterNextActions: jsonStringArray(launchEvidenceCommandCenterSummary, "nextActions").length > 0
      ? jsonStringArray(launchEvidenceCommandCenterSummary, "nextActions")
      : undefined,
    launchEvidenceCommandCenterReady: launchEvidenceCommandCenters.length > 0
      ? jsonBoolean(launchEvidenceCommandCenterSummary, "ready")
      : undefined,
    workflowRoomProofLinkStatuses: uniqueDefinedStrings(workflowRoomProofLinks.map((item) => item.status)),
    workflowRoomProofLinkRoutes: uniqueDefinedStrings(workflowRoomProofLinks
      .map((item) => typeof item.metadata?.route === "string" ? item.metadata.route : undefined)),
    workflowRoomProofLinkNextActions: uniqueDefinedStrings(workflowRoomProofLinks
      .map((item) => typeof item.metadata?.nextAction === "string" ? item.metadata.nextAction : undefined)),
    workflowRoomProofLinkEvidenceIds: workflowRoomProofLinks.map((item) => item.id),
    workflowRoomProofRepairExecutionIds: workflowRoomProofRepairExecutions.map((item) => item.id),
    communicationProfiles: communicationProfiles.length,
    communicationPolicies: communicationPolicies.length,
    a2aTrustDispatches: a2aTrustDispatches.length,
    a2aTrustRecoveries: a2aTrustRecoveries.length,
    a2aTrustRecoveryRehearsals: a2aTrustRehearsals.length,
    rolledBackA2ATrustRecoveries: a2aTrustRecoveries.filter((item) => item.status === "rolled_back").length,
    a2aTrustRepairQualityPolicies: a2aTrustRepairQualityPolicies.length,
    readyA2ATrustRepairQualityPolicies: a2aTrustRepairQualityPolicies.filter((item) => item.passed === true).length,
    a2aTrustRepairQualityPolicyRollbacks: a2aTrustRepairQualityPolicyRollbacks.length,
    readyA2ATrustRepairQualityPolicyRollbacks: a2aTrustRepairQualityPolicyRollbacks.filter((item) => item.passed === true).length,
    a2aTrustAttempts: a2aTrustDispatches.reduce((sum, item) => sum + numericMetadata(item.metadata, "attempts"), 0),
    failedA2ATrustRecords: a2aTrustDispatches.reduce((sum, item) => sum + numericMetadata(item.metadata, "failedRecords"), 0),
    criticalA2ATrustRecords: a2aTrustDispatches.reduce((sum, item) => sum + numericMetadata(item.metadata, "criticalRecords"), 0),
    communicationProfileIds: uniqueStrings(communicationProfiles
      .map((item) => item.metadata?.profileId)
      .filter((value): value is string => typeof value === "string")),
    communicationPolicyIds: uniqueStrings(communicationPolicies
      .map((item) => item.metadata?.policyId)
      .filter((value): value is string => typeof value === "string")),
    communicationProfileRecommendations: communicationProfiles.reduce((sum, item) => sum + numericMetadata(item.metadata, "recommendations"), 0),
    communicationProfileEvidenceItems: communicationProfiles.reduce((sum, item) => sum + numericMetadata(item.metadata, "evidenceCount"), 0),
    releaseReadyCommunicationPolicies: communicationPolicies.filter((item) => item.passed === true).length,
    workflowIds,
    passedEvalSuites: workflowEvals.filter((item) => item.passed === true).length,
    failedEvalSuites: workflowEvals.filter((item) => item.passed === false).length,
    communicationEfficiencyJudges: communicationEfficiencyJudges > 0 ? communicationEfficiencyJudges : undefined,
    passedCommunicationEfficiencyJudges: communicationEfficiencyJudges > 0 ? passedCommunicationEfficiencyJudges : undefined,
    failedCommunicationEfficiencyJudges: communicationEfficiencyJudges > 0 ? failedCommunicationEfficiencyJudges : undefined,
    averageCommunicationEfficiencyScore: communicationEfficiencyJudges > 0 ? roundMetric(communicationEfficiencyWeightedScore / communicationEfficiencyJudges) : undefined,
    minimumCommunicationEfficiencyScore: communicationEfficiencyMinimumScores.length > 0 ? roundMetric(Math.min(...communicationEfficiencyMinimumScores)) : undefined,
    communicationEfficiencyTotalEvents: communicationEfficiencyJudges > 0 ? communicationEfficiencyTotalEvents : undefined,
    communicationEfficiencyUsefulEvents: communicationEfficiencyJudges > 0 ? communicationEfficiencyUsefulEvents : undefined,
    averageUsefulInteractionRatio: communicationEfficiencyTotalEvents > 0 ? roundMetric(communicationEfficiencyUsefulEvents / communicationEfficiencyTotalEvents) : undefined,
    minimumUsefulInteractionRatio: communicationEfficiencyMinimumRatios.length > 0 ? roundMetric(Math.min(...communicationEfficiencyMinimumRatios)) : undefined,
    communicationEfficiencyMessages: communicationEfficiencyJudges > 0 ? communicationEfficiencyMessages : undefined,
    averageMessagesPerUsefulInteraction: communicationEfficiencyUsefulEvents > 0 ? roundMetric(communicationEfficiencyMessages / communicationEfficiencyUsefulEvents) : undefined,
    communicationEfficiencyRedundantMessages: communicationEfficiencyJudges > 0 ? communicationEfficiencyRedundantMessages : undefined,
    communicationEfficiencyDuplicateMessageGroups: communicationEfficiencyJudges > 0 ? communicationEfficiencyDuplicateMessageGroups : undefined,
    communicationTopologyJudges: communicationTopologyJudges > 0 ? communicationTopologyJudges : undefined,
    passedCommunicationTopologyJudges: communicationTopologyJudges > 0 ? passedCommunicationTopologyJudges : undefined,
    failedCommunicationTopologyJudges: communicationTopologyJudges > 0 ? failedCommunicationTopologyJudges : undefined,
    averageCommunicationTopologyScore: communicationTopologyJudges > 0 ? roundMetric(communicationTopologyWeightedScore / communicationTopologyJudges) : undefined,
    minimumCommunicationTopologyScore: communicationTopologyMinimumScores.length > 0 ? roundMetric(Math.min(...communicationTopologyMinimumScores)) : undefined,
    communicationTopologyEdgeEvents: communicationTopologyJudges > 0 ? communicationTopologyEdgeEvents : undefined,
    communicationTopologyUniqueRoutes: communicationTopologyJudges > 0 ? communicationTopologyUniqueRoutes : undefined,
    averageCommunicationTopologyDensity: communicationTopologyAverageDensities.length > 0 ? roundMetric(average(communicationTopologyAverageDensities)) : undefined,
    maximumCommunicationTopologyDensity: communicationTopologyMaximumDensities.length > 0 ? roundMetric(Math.max(...communicationTopologyMaximumDensities)) : undefined,
    maximumCommunicationTopologyFanout: communicationTopologyFanoutValues.length > 0 ? Math.max(...communicationTopologyFanoutValues) : undefined,
    maximumCommunicationTopologyDepth: communicationTopologyDepthValues.length > 0 ? Math.max(...communicationTopologyDepthValues) : undefined,
    communicationTopologyDisconnectedComponents: communicationTopologyJudges > 0 ? communicationTopologyDisconnectedComponents : undefined,
    communicationTopologyDuplicateEdges: communicationTopologyJudges > 0 ? communicationTopologyDuplicateEdges : undefined,
    communicationTopologyDuplicateEdgeGroups: communicationTopologyJudges > 0 ? communicationTopologyDuplicateEdgeGroups : undefined,
    maximumCommunicationTopologyEventsPerRoute: communicationTopologyRouteReuseValues.length > 0 ? Math.max(...communicationTopologyRouteReuseValues) : undefined,
    handoffPolicyJudges: handoffPolicyJudges > 0 ? handoffPolicyJudges : undefined,
    handoffPolicyEvidenceIds: handoffPolicyEvidenceIds.length > 0 ? uniqueStrings(handoffPolicyEvidenceIds) : undefined,
    passedHandoffPolicyJudges: handoffPolicyJudges > 0 ? passedHandoffPolicyJudges : undefined,
    failedHandoffPolicyJudges: handoffPolicyJudges > 0 ? failedHandoffPolicyJudges : undefined,
    averageHandoffPolicyScore: handoffPolicyJudges > 0 ? roundMetric(handoffPolicyWeightedScore / handoffPolicyJudges) : undefined,
    minimumHandoffPolicyScore: handoffPolicyMinimumScores.length > 0 ? roundMetric(Math.min(...handoffPolicyMinimumScores)) : undefined,
    handoffPolicyObservedHandoffs: handoffPolicyJudges > 0 ? handoffPolicyObservedHandoffs : undefined,
    handoffPolicyPassedHandoffs: handoffPolicyJudges > 0 ? handoffPolicyPassedHandoffs : undefined,
    handoffPolicyViolationHandoffs: handoffPolicyJudges > 0 ? handoffPolicyViolationHandoffs : undefined,
    handoffPolicyContextLeases: handoffPolicyJudges > 0 ? handoffPolicyContextLeases : undefined,
    handoffPolicyExpectedEvidenceRefs: handoffPolicyExpectedEvidenceRefs.length > 0 ? handoffPolicyExpectedEvidenceRefs : undefined,
    handoffPolicyExpectedEvidenceRefsCount: handoffPolicyJudges > 0 ? handoffPolicyExpectedEvidenceRefs.length : undefined,
    handoffPolicyRouteTargets: handoffPolicyRouteTargets.length > 0 ? handoffPolicyRouteTargets : undefined,
    handoffPolicyRouteSummaries: handoffPolicyRouteSummaries.length > 0 ? handoffPolicyRouteSummaries : undefined,
    sharedMemoryLeaseJudges: sharedMemoryLeaseJudges > 0 ? sharedMemoryLeaseJudges : undefined,
    sharedMemoryLeaseEvidenceIds: sharedMemoryLeaseEvidenceIds.length > 0 ? uniqueStrings(sharedMemoryLeaseEvidenceIds) : undefined,
    passedSharedMemoryLeaseJudges: sharedMemoryLeaseJudges > 0 ? passedSharedMemoryLeaseJudges : undefined,
    failedSharedMemoryLeaseJudges: sharedMemoryLeaseJudges > 0 ? failedSharedMemoryLeaseJudges : undefined,
    averageSharedMemoryLeaseScore: sharedMemoryLeaseJudges > 0 ? roundMetric(sharedMemoryLeaseWeightedScore / sharedMemoryLeaseJudges) : undefined,
    minimumSharedMemoryLeaseScore: sharedMemoryLeaseMinimumScores.length > 0 ? roundMetric(Math.min(...sharedMemoryLeaseMinimumScores)) : undefined,
    sharedMemoryLeaseReviews: sharedMemoryLeaseJudges > 0 ? sharedMemoryLeaseReviews : undefined,
    passedSharedMemoryLeaseReviews: sharedMemoryLeaseJudges > 0 ? passedSharedMemoryLeaseReviews : undefined,
    failedSharedMemoryLeaseReviews: sharedMemoryLeaseJudges > 0 ? failedSharedMemoryLeaseReviews : undefined,
    warningSharedMemoryLeaseReviews: sharedMemoryLeaseJudges > 0 ? warningSharedMemoryLeaseReviews : undefined,
    sharedMemoryLeaseRecords: sharedMemoryLeaseJudges > 0 ? sharedMemoryLeaseRecords : undefined,
    sharedMemoryLeaseBlocks: sharedMemoryLeaseJudges > 0 ? sharedMemoryLeaseBlocks : undefined,
    sharedMemoryLeaseRefs: sharedMemoryLeaseJudges > 0 ? sharedMemoryLeaseRefs : undefined,
    sharedMemoryLeaseFailedRefs: sharedMemoryLeaseJudges > 0 ? sharedMemoryLeaseFailedRefs : undefined,
    sharedMemoryLeaseFailedChecks: sharedMemoryLeaseJudges > 0 ? sharedMemoryLeaseFailedChecks : undefined,
    sharedMemoryLeaseIssueCount: sharedMemoryLeaseJudges > 0 ? sharedMemoryLeaseIssues.length : undefined,
    sharedMemoryLeaseIssues: sharedMemoryLeaseIssues.length > 0 ? sharedMemoryLeaseIssues : undefined,
    sharedMemoryLeaseOperations: sharedMemoryLeaseOperations.length > 0 ? sharedMemoryLeaseOperations : undefined,
    sharedMemoryLeaseIds: sharedMemoryLeaseIds.length > 0 ? sharedMemoryLeaseIds : undefined,
    sharedMemoryLeaseLearningProofs: sharedMemoryLeaseLearningProofs.length > 0 ? sharedMemoryLeaseLearningProofs.length : undefined,
    readySharedMemoryLeaseLearningProofs: jsonNumber(sharedMemoryLeaseLearningSummary, "readyProofs"),
    reviewSharedMemoryLeaseLearningProofs: jsonNumber(sharedMemoryLeaseLearningSummary, "reviewProofs"),
    blockedSharedMemoryLeaseLearningProofs: jsonNumber(sharedMemoryLeaseLearningSummary, "blockedProofs"),
    sharedMemoryLeaseLearningTotalReviews: jsonNumber(sharedMemoryLeaseLearningSummary, "totalReviews"),
    sharedMemoryLeaseLearningPendingReviews: jsonNumber(sharedMemoryLeaseLearningSummary, "pendingReviews"),
    sharedMemoryLeaseLearningApprovedReviews: jsonNumber(sharedMemoryLeaseLearningSummary, "approvedReviews"),
    sharedMemoryLeaseLearningAppliedReviews: jsonNumber(sharedMemoryLeaseLearningSummary, "appliedReviews"),
    sharedMemoryLeaseLearningHighRiskReviews: jsonNumber(sharedMemoryLeaseLearningSummary, "highRiskReviews"),
    sharedMemoryLeaseLearningMissingActions: jsonNumber(sharedMemoryLeaseLearningSummary, "missingActions"),
    sharedMemoryLeaseLearningScopedActions: jsonNumber(sharedMemoryLeaseLearningSummary, "scopedActions"),
    sharedMemoryLeaseLearningUnscopedActionProofs: jsonNumber(sharedMemoryLeaseLearningSummary, "unscopedActionProofs"),
    sharedMemoryLeaseLearningEvidenceIds: jsonStringArray(sharedMemoryLeaseLearningSummary, "evidenceIds").length > 0
      ? jsonStringArray(sharedMemoryLeaseLearningSummary, "evidenceIds")
      : undefined,
    sharedMemoryLeaseLearningMissingActionIds: jsonStringArray(sharedMemoryLeaseLearningSummary, "missingActionIds").length > 0
      ? jsonStringArray(sharedMemoryLeaseLearningSummary, "missingActionIds")
      : undefined,
    sharedMemoryLeaseLearningNextActions: jsonStringArray(sharedMemoryLeaseLearningSummary, "nextActions").length > 0
      ? jsonStringArray(sharedMemoryLeaseLearningSummary, "nextActions")
      : undefined,
    sharedMemoryLeaseLearningReady: sharedMemoryLeaseLearningProofs.length > 0
      ? jsonBoolean(sharedMemoryLeaseLearningSummary, "ready")
      : undefined,
    coordinationQualityJudges: coordinationQualityJudges > 0 ? coordinationQualityJudges : undefined,
    passedCoordinationQualityJudges: coordinationQualityJudges > 0 ? passedCoordinationQualityJudges : undefined,
    failedCoordinationQualityJudges: coordinationQualityJudges > 0 ? failedCoordinationQualityJudges : undefined,
    averageCoordinationQualityScore: coordinationQualityJudges > 0 ? roundMetric(coordinationQualityWeightedScore / coordinationQualityJudges) : undefined,
    minimumCoordinationQualityScore: coordinationQualityMinimumScores.length > 0 ? roundMetric(Math.min(...coordinationQualityMinimumScores)) : undefined,
    coordinationQualityFailedComponents: coordinationQualityJudges > 0 ? coordinationQualityFailedComponents : undefined,
    coordinationQualityComponentFailures: coordinationQualityJudges > 0 ? coordinationQualityComponentFailures : undefined,
    coordinationQualityFailedComponentNames: coordinationQualityFailedComponentNames.length > 0 ? coordinationQualityFailedComponentNames : undefined,
    societyGovernanceJudges: societyGovernanceJudges > 0 ? societyGovernanceJudges : undefined,
    societyGovernanceEvidenceIds: societyGovernanceEvidenceIds.length > 0 ? uniqueStrings(societyGovernanceEvidenceIds) : undefined,
    passedSocietyGovernanceJudges: societyGovernanceJudges > 0 ? passedSocietyGovernanceJudges : undefined,
    failedSocietyGovernanceJudges: societyGovernanceJudges > 0 ? failedSocietyGovernanceJudges : undefined,
    averageSocietyGovernanceScore: societyGovernanceJudges > 0 ? roundMetric(societyGovernanceWeightedScore / societyGovernanceJudges) : undefined,
    minimumSocietyGovernanceScore: societyGovernanceMinimumScores.length > 0 ? roundMetric(Math.min(...societyGovernanceMinimumScores)) : undefined,
    societyMembershipJudges: societyMembershipJudges > 0 ? societyMembershipJudges : undefined,
    failedSocietyMembershipJudges: societyMembershipJudges > 0 ? failedSocietyMembershipJudges : undefined,
    societyDeliberationJudges: societyDeliberationJudges > 0 ? societyDeliberationJudges : undefined,
    failedSocietyDeliberationJudges: societyDeliberationJudges > 0 ? failedSocietyDeliberationJudges : undefined,
    societyDissentCaptureJudges: societyDissentCaptureJudges > 0 ? societyDissentCaptureJudges : undefined,
    failedSocietyDissentCaptureJudges: societyDissentCaptureJudges > 0 ? failedSocietyDissentCaptureJudges : undefined,
    societyQuorumJudges: societyQuorumJudges > 0 ? societyQuorumJudges : undefined,
    failedSocietyQuorumJudges: societyQuorumJudges > 0 ? failedSocietyQuorumJudges : undefined,
    societyResolutionJudges: societyResolutionJudges > 0 ? societyResolutionJudges : undefined,
    failedSocietyResolutionJudges: societyResolutionJudges > 0 ? failedSocietyResolutionJudges : undefined,
    societyRecords: societyGovernanceJudges > 0 ? societyRecords : undefined,
    societyMembershipViolations: societyGovernanceJudges > 0 ? societyMembershipViolations : undefined,
    societyDeliberationContributions: societyGovernanceJudges > 0 ? societyDeliberationContributions : undefined,
    societyDeliberationParticipants: societyGovernanceParticipantIds.length > 0 ? societyGovernanceParticipantIds.length : undefined,
    societyDeliberationParticipantIds: societyGovernanceParticipantIds.length > 0 ? societyGovernanceParticipantIds : undefined,
    societyDissentItems: societyGovernanceJudges > 0 ? societyDissentItems : undefined,
    societyCapturedDissentItems: societyGovernanceJudges > 0 ? societyCapturedDissentItems : undefined,
    societyMissingDissentItems: societyGovernanceJudges > 0 ? societyMissingDissentItems : undefined,
    societyQuorumDecisions: societyGovernanceJudges > 0 ? societyQuorumDecisions : undefined,
    societyQuorumViolations: societyGovernanceJudges > 0 ? societyQuorumViolations : undefined,
    societyMinimumObservedQuorumPercent: societyGovernanceMinimumQuorumPercents.length > 0 ? roundMetric(Math.min(...societyGovernanceMinimumQuorumPercents)) : undefined,
    societyResolutionReceipts: societyResolutionJudges > 0 ? societyResolutionReceipts : undefined,
    societyReadyResolutionReceipts: societyResolutionJudges > 0 ? societyReadyResolutionReceipts : undefined,
    societyBlockedResolutionReceipts: societyResolutionJudges > 0 ? societyBlockedResolutionReceipts : undefined,
    societyWarningResolutionReceipts: societyResolutionJudges > 0 ? societyWarningResolutionReceipts : undefined,
    societyResolutionIssueCount: societyResolutionJudges > 0 ? societyResolutionIssueCount : undefined,
    societyResolutionReceiptIds: societyResolutionReceiptIds.length > 0 ? societyResolutionReceiptIds : undefined,
    societyResolutionNextActions: societyResolutionNextActions.length > 0 ? societyResolutionNextActions : undefined,
    businessOutcomeJudges: businessOutcomeJudges > 0 ? businessOutcomeJudges : undefined,
    businessOutcomeEvidenceIds: businessOutcomeEvidenceIds.length > 0 ? uniqueStrings(businessOutcomeEvidenceIds) : undefined,
    passedBusinessOutcomeJudges: businessOutcomeJudges > 0 ? passedBusinessOutcomeJudges : undefined,
    failedBusinessOutcomeJudges: businessOutcomeJudges > 0 ? failedBusinessOutcomeJudges : undefined,
    averageBusinessOutcomeScore: businessOutcomeJudges > 0 ? roundMetric(businessOutcomeWeightedScore / businessOutcomeJudges) : undefined,
    minimumBusinessOutcomeScore: businessOutcomeMinimumScores.length > 0 ? roundMetric(Math.min(...businessOutcomeMinimumScores)) : undefined,
    businessOutcomeCriteria: businessOutcomeJudges > 0 ? businessOutcomeCriteria : undefined,
    failedBusinessOutcomeCriteria: businessOutcomeJudges > 0 ? failedBusinessOutcomeCriteria : undefined,
    minimumBusinessOutcomeCriterionScore: businessOutcomeMinimumCriterionScores.length > 0 ? roundMetric(Math.min(...businessOutcomeMinimumCriterionScores)) : undefined,
    businessOutcomeEvidenceRefs: businessOutcomeEvidenceRefs.length > 0 ? businessOutcomeEvidenceRefs : undefined,
    businessOutcomeMissingEvidenceRefs: businessOutcomeJudges > 0 ? businessOutcomeMissingEvidenceRefs : undefined,
    businessOutcomeMissingEvidenceRefIds: businessOutcomeMissingEvidenceRefIds.length > 0 ? businessOutcomeMissingEvidenceRefIds : undefined,
    businessOutcomeStakeholders: businessOutcomeStakeholders.length > 0 ? businessOutcomeStakeholders.length : undefined,
    businessOutcomeStakeholderIds: businessOutcomeStakeholders.length > 0 ? businessOutcomeStakeholders : undefined,
    businessOutcomeMissingStakeholders: businessOutcomeMissingStakeholders.length > 0 ? businessOutcomeMissingStakeholders.length : undefined,
    businessOutcomeMissingStakeholderIds: businessOutcomeMissingStakeholders.length > 0 ? businessOutcomeMissingStakeholders : undefined,
    businessOutcomeNegativeOutcomes: businessOutcomeJudges > 0 ? businessOutcomeNegativeOutcomes : undefined,
    tradeoffJudges: tradeoffJudges > 0 ? tradeoffJudges : undefined,
    tradeoffEvidenceIds: tradeoffEvidenceIds.length > 0 ? uniqueStrings(tradeoffEvidenceIds) : undefined,
    passedTradeoffJudges: tradeoffJudges > 0 ? passedTradeoffJudges : undefined,
    failedTradeoffJudges: tradeoffJudges > 0 ? failedTradeoffJudges : undefined,
    averageTradeoffScore: tradeoffJudges > 0 ? roundMetric(tradeoffWeightedScore / tradeoffJudges) : undefined,
    minimumTradeoffScore: tradeoffMinimumScores.length > 0 ? roundMetric(Math.min(...tradeoffMinimumScores)) : undefined,
    tradeoffMetrics: tradeoffJudges > 0 ? tradeoffMetrics : undefined,
    failedTradeoffMetrics: tradeoffJudges > 0 ? failedTradeoffMetrics : undefined,
    minimumTradeoffMetricScore: tradeoffMinimumMetricScores.length > 0 ? roundMetric(Math.min(...tradeoffMinimumMetricScores)) : undefined,
    tradeoffDimensions: tradeoffDimensions.length > 0 ? tradeoffDimensions : undefined,
    tradeoffFailedDimensions: tradeoffFailedDimensions.length > 0 ? tradeoffFailedDimensions : undefined,
    tradeoffEvidenceRefs: tradeoffEvidenceRefs.length > 0 ? tradeoffEvidenceRefs : undefined,
    tradeoffMissingEvidenceRefs: tradeoffJudges > 0 ? tradeoffMissingEvidenceRefs : undefined,
    tradeoffMissingEvidenceRefIds: tradeoffMissingEvidenceRefIds.length > 0 ? tradeoffMissingEvidenceRefIds : undefined,
    tradeoffRecommendationCount: tradeoffJudges > 0 ? tradeoffRecommendations.length : undefined,
    tradeoffNextAction: tradeoffJudges > 0 ? releaseOperationalTradeoffNextAction(tradeoffJudges, tradeoffRecommendations) : undefined,
    tradeoffRecommendations: tradeoffRecommendations.length > 0 ? tradeoffRecommendations : undefined,
    contextDriftJudges: contextDriftJudges > 0 ? contextDriftJudges : undefined,
    contextDriftEvidenceIds: contextDriftEvidenceIds.length > 0 ? uniqueStrings(contextDriftEvidenceIds) : undefined,
    passedContextDriftJudges: contextDriftJudges > 0 ? passedContextDriftJudges : undefined,
    failedContextDriftJudges: contextDriftJudges > 0 ? failedContextDriftJudges : undefined,
    averageContextDriftScore: contextDriftJudges > 0 ? roundMetric(contextDriftWeightedScore / contextDriftJudges) : undefined,
    minimumContextDriftScore: contextDriftMinimumScores.length > 0 ? roundMetric(Math.min(...contextDriftMinimumScores)) : undefined,
    contextDriftEvidenceRecords: contextDriftJudges > 0 ? contextDriftEvidenceRecords : undefined,
    contextDriftVersionCount: contextDriftJudges > 0 ? contextDriftVersions.length : undefined,
    contextDriftVersions: contextDriftVersions.length > 0 ? contextDriftVersions : undefined,
    contextDriftFingerprintCount: contextDriftJudges > 0 ? contextDriftFingerprints.length : undefined,
    contextDriftFingerprints: contextDriftFingerprints.length > 0 ? contextDriftFingerprints : undefined,
    contextDriftViolations: contextDriftJudges > 0 ? contextDriftViolations : undefined,
    contextDriftStaleVersions: contextDriftJudges > 0 ? contextDriftStaleVersions : undefined,
    contextDriftFailedComponents: contextDriftJudges > 0 ? contextDriftFailedComponents : undefined,
    contextDriftFailedComponentNames: contextDriftFailedComponentNames.length > 0 ? contextDriftFailedComponentNames : undefined,
    contextDriftMaximumEstimatedTokens: contextDriftMaximumEstimatedTokens.length > 0 ? Math.max(...contextDriftMaximumEstimatedTokens) : undefined,
    contextDriftMaximumOmitted: contextDriftMaximumOmitted.length > 0 ? Math.max(...contextDriftMaximumOmitted) : undefined,
    passedOptimizationRuns: workflowOptimizations.filter((item) => item.passed === true).length,
    failedOptimizationRuns: workflowOptimizations.filter((item) => item.passed === false).length,
    failedCommunicationProfiles: communicationProfiles.filter((item) => item.passed === false).length,
    failedCommunicationPolicies: communicationPolicies.filter((item) => item.passed === false).length,
    failedA2ATrustDispatches: a2aTrustDispatches.filter((item) => item.passed === false).length,
    failedA2ATrustRecoveries: a2aTrustRecoveries.filter((item) => item.passed === false && item.status !== "rolled_back").length,
    failedA2ATrustRecoveryRehearsals: a2aTrustRehearsals.filter((item) => item.passed === false).length,
    failedA2ATrustRepairQualityPolicies: a2aTrustRepairQualityPolicies.filter((item) => item.passed === false && item.status !== "dry_run").length,
    failedA2ATrustRepairQualityPolicyRollbacks: a2aTrustRepairQualityPolicyRollbacks.filter((item) => item.passed === false && item.status !== "dry_run").length,
    averageEvalScore: evalScores.length > 0 ? average(evalScores) : undefined,
    averageOptimizationScore: optimizationScores.length > 0 ? average(optimizationScores) : undefined,
    ready: workflowEvals.length > 0 &&
      workflowEvals.every((item) => item.passed === true) &&
      failedCommunicationEfficiencyJudges === 0 &&
      failedCommunicationTopologyJudges === 0 &&
      failedHandoffPolicyJudges === 0 &&
      handoffPolicyViolationHandoffs === 0 &&
      failedSharedMemoryLeaseJudges === 0 &&
      failedSharedMemoryLeaseReviews === 0 &&
      sharedMemoryLeaseFailedRefs === 0 &&
      sharedMemoryLeaseFailedChecks === 0 &&
      failedCoordinationQualityJudges === 0 &&
      failedSocietyGovernanceJudges === 0 &&
      failedBusinessOutcomeJudges === 0 &&
      failedBusinessOutcomeCriteria === 0 &&
      businessOutcomeMissingEvidenceRefs === 0 &&
      businessOutcomeMissingStakeholders.length === 0 &&
      businessOutcomeNegativeOutcomes === 0 &&
      failedTradeoffJudges === 0 &&
      failedTradeoffMetrics === 0 &&
      tradeoffMissingEvidenceRefs === 0 &&
      failedContextDriftJudges === 0 &&
      contextDriftViolations === 0 &&
      contextDriftStaleVersions === 0 &&
      (workflowOptimizations.length === 0 || workflowOptimizations.every((item) => item.passed === true)) &&
      (workflowRoomProofLinks.length === 0 || workflowRoomProofLinks.every((item) => item.status === "release_ready" && item.passed === true)) &&
      (launchEvidenceCommandCenters.length === 0 || jsonBoolean(launchEvidenceCommandCenterSummary, "ready") === true) &&
      (communicationProfiles.length === 0 || communicationProfiles.every((item) => item.passed === true)) &&
      (communicationPolicies.length === 0 || communicationPolicies.every((item) => item.passed === true)) &&
      (a2aTrustDispatches.length === 0 || a2aTrustDispatches.every((item) => item.passed === true)) &&
      (a2aTrustRecoveries.length === 0 || a2aTrustRecoveries.every((item) => item.passed === true)) &&
      (a2aTrustRehearsals.length === 0 || a2aTrustRehearsals.every((item) => item.passed === true)) &&
      (a2aTrustRepairQualityPolicies.length === 0 || a2aTrustRepairQualityPolicies.every((item) => item.passed === true || item.status === "dry_run")) &&
      (a2aTrustRepairQualityPolicyRollbacks.length === 0 || a2aTrustRepairQualityPolicyRollbacks.every((item) => item.passed === true || item.status === "dry_run"))
  });
}

function releaseHandoffPolicyRouteSummaries(summaries: readonly JsonObject[]): JsonObject[] {
  const aggregates = new Map<string, HandoffPolicyRouteSummaryAggregate>();
  for (const summary of summaries) {
    for (const route of jsonObjectArray(summary, "routeSummaries")) {
      const toAgentId = jsonString(route, "toAgentId") ?? "unknown";
      const aggregate = aggregates.get(toAgentId) ?? {
        toAgentId,
        observedHandoffs: 0,
        passedHandoffs: 0,
        violationHandoffs: 0,
        contextLeases: 0,
        expectedEvidenceRefs: new Set<string>(),
        issues: new Set<string>(),
        evidenceIds: new Set<string>(),
        caseIds: new Set<string>()
      };
      aggregate.observedHandoffs += jsonNumber(route, "observedHandoffs") ?? 0;
      aggregate.passedHandoffs += jsonNumber(route, "passedHandoffs") ?? 0;
      aggregate.violationHandoffs += jsonNumber(route, "violationHandoffs") ?? 0;
      aggregate.contextLeases += jsonNumber(route, "contextLeases") ?? 0;
      for (const evidenceRef of jsonStringArray(route, "expectedEvidenceRefs")) {
        aggregate.expectedEvidenceRefs.add(evidenceRef);
      }
      for (const issue of jsonStringArray(route, "issues")) {
        aggregate.issues.add(issue);
      }
      for (const evidenceId of jsonStringArray(route, "evidenceIds")) {
        aggregate.evidenceIds.add(evidenceId);
      }
      for (const caseId of jsonStringArray(route, "caseIds")) {
        aggregate.caseIds.add(caseId);
      }
      aggregates.set(toAgentId, aggregate);
    }
  }

  return [...aggregates.values()]
    .sort((left, right) => left.toAgentId.localeCompare(right.toAgentId))
    .map((aggregate) => {
      const expectedEvidenceRefs = [...aggregate.expectedEvidenceRefs].sort();
      const issues = [...aggregate.issues].sort();
      return cleanObject({
        toAgentId: aggregate.toAgentId,
        observedHandoffs: aggregate.observedHandoffs,
        passedHandoffs: aggregate.passedHandoffs,
        violationHandoffs: aggregate.violationHandoffs,
        contextLeases: aggregate.contextLeases,
        expectedEvidenceRefsCount: expectedEvidenceRefs.length,
        expectedEvidenceRefs: expectedEvidenceRefs.length > 0 ? expectedEvidenceRefs : undefined,
        issues: issues.length > 0 ? issues : undefined,
        evidenceIds: [...aggregate.evidenceIds].sort(),
        caseIds: [...aggregate.caseIds].sort()
      });
    });
}

function releaseA2ATrustScorecard(
  evidence: readonly AgentReleaseEvidence[],
  options: {
    readonly generatedAt: string;
    readonly policy: AgentReleasePolicy;
  }
): JsonObject {
  const dispatches = evidence.filter((item) => item.kind === "a2a_trust_rotation_alert_dispatch");
  const recoveries = evidence.filter((item) => item.kind === "a2a_trust_remediation_recovery");
  const rehearsals = evidence.filter((item) => item.kind === "a2a_trust_remediation_rehearsal");
  const policyApplications = evidence.filter((item) => item.kind === "a2a_trust_repair_quality_policy");
  const policyRollbacks = evidence.filter((item) => item.kind === "a2a_trust_repair_quality_policy_rollback");
  const readyDispatches = dispatches.filter((item) => item.passed === true);
  const failedDispatches = dispatches.filter((item) => item.passed === false);
  const readyRecoveries = recoveries.filter((item) => item.passed === true);
  const rolledBackRecoveries = recoveries.filter((item) => item.status === "rolled_back");
  const failedRecoveries = recoveries.filter((item) => item.passed === false && item.status !== "rolled_back");
  const restorableRehearsals = rehearsals.filter((item) => item.passed === true && item.status === "restorable");
  const failedRehearsals = rehearsals.filter((item) => item.passed === false);
  const readyPolicyApplications = policyApplications.filter((item) => item.passed === true);
  const dryRunPolicyApplications = policyApplications.filter((item) => item.status === "dry_run");
  const failedPolicyApplications = policyApplications.filter((item) => item.passed === false && item.status !== "dry_run");
  const readyPolicyRollbacks = policyRollbacks.filter((item) => item.passed === true);
  const dryRunPolicyRollbacks = policyRollbacks.filter((item) => item.status === "dry_run");
  const failedPolicyRollbacks = policyRollbacks.filter((item) => item.passed === false && item.status !== "dry_run");
  const attempts = dispatches.reduce((sum, item) => sum + numericMetadata(item.metadata, "attempts"), 0);
  const deliveredRecords = dispatches.reduce((sum, item) => sum + numericMetadata(item.metadata, "deliveredRecords"), 0);
  const failedRecords = dispatches.reduce((sum, item) => sum + numericMetadata(item.metadata, "failedRecords"), 0);
  const skippedRecords = dispatches.reduce((sum, item) => sum + numericMetadata(item.metadata, "skippedRecords"), 0);
  const dryRunRecords = dispatches.reduce((sum, item) => sum + numericMetadata(item.metadata, "dryRunRecords"), 0);
  const criticalRecords = dispatches.reduce((sum, item) => sum + numericMetadata(item.metadata, "criticalRecords"), 0);
  const warningRecords = dispatches.reduce((sum, item) => sum + numericMetadata(item.metadata, "warningRecords"), 0);
  const peerIds = uniqueStrings(dispatches.flatMap((item) => jsonStringArray(item.metadata ?? {}, "peerIds")));
  const releaseIds = uniqueStrings(dispatches.flatMap((item) => jsonStringArray(item.metadata ?? {}, "releaseIds")));
  const agentIds = uniqueStrings(dispatches.flatMap((item) => jsonStringArray(item.metadata ?? {}, "agentIds")));
  const alertCodes = uniqueStrings(dispatches.flatMap((item) => jsonStringArray(item.metadata ?? {}, "alertCodes")));
  const requireFreshness = options.policy.requireA2ATrustRecoveryFreshness === true;
  const requireNoDrift = options.policy.requireA2ATrustRecoveryNoDrift === true;
  const freshness = a2aTrustRecoveryFreshnessFindings(options.policy, recoveries, rehearsals, options.generatedAt);
  const drift = a2aTrustRecoveryDriftFindings(dispatches, recoveries, rehearsals);
  const staleRecoveryCount = freshness.staleRecoveryIds.length;
  const staleRehearsalCount = freshness.staleRehearsalIds.length;
  const driftedRecoveryCount = drift.driftedRecoveryIds.length;
  const driftedRehearsalCount = drift.driftedRehearsalIds.length;
  const requiredFreshnessIssue = requireFreshness && (staleRecoveryCount > 0 || staleRehearsalCount > 0);
  const requiredDriftIssue = requireNoDrift && (driftedRecoveryCount > 0 || driftedRehearsalCount > 0);
  const ready = dispatches.length > 0 &&
    failedDispatches.length === 0 &&
    failedRecoveries.length === 0 &&
    rolledBackRecoveries.length === 0 &&
    failedRehearsals.length === 0 &&
    failedPolicyApplications.length === 0 &&
    failedPolicyRollbacks.length === 0 &&
    !requiredFreshnessIssue &&
    !requiredDriftIssue;
  const status = dispatches.length === 0
    ? "missing"
    : ready
      ? "ready"
      : criticalRecords > 0 || failedRecoveries.length > 0 || rolledBackRecoveries.length > 0 || failedRehearsals.length > 0 || failedPolicyApplications.length > 0 || failedPolicyRollbacks.length > 0 || requiredFreshnessIssue || requiredDriftIssue
        ? "blocked"
        : "attention";
  const recommendations = releaseA2ATrustRecommendations({
    dispatches,
    failedDispatches,
    failedRecords,
    skippedRecords,
    criticalRecords,
    staleRecoveryIds: freshness.staleRecoveryIds,
    staleRehearsalIds: freshness.staleRehearsalIds,
    driftedRecoveryIds: drift.driftedRecoveryIds,
    driftedRehearsalIds: drift.driftedRehearsalIds,
    rolledBackRecoveryIds: rolledBackRecoveries.map((item) => item.id),
    failedPolicyApplicationIds: failedPolicyApplications.map((item) => item.id),
    failedPolicyRollbackIds: failedPolicyRollbacks.map((item) => item.id),
    requireFreshness,
    requireNoDrift
  });
  return cleanObject({
    status,
    ready,
    dispatches: dispatches.length,
    readyDispatches: readyDispatches.length,
    failedDispatches: failedDispatches.length,
    recoveries: recoveries.length,
    readyRecoveries: readyRecoveries.length,
    failedRecoveries: failedRecoveries.length,
    rolledBackRecoveries: rolledBackRecoveries.length,
    rolledBackRecoveryIds: rolledBackRecoveries.map((item) => item.id),
    recoveryRehearsals: rehearsals.length,
    restorableRehearsals: restorableRehearsals.length,
    failedRehearsals: failedRehearsals.length,
    repairQualityPolicyApplications: policyApplications.length,
    readyRepairQualityPolicyApplications: readyPolicyApplications.length,
    dryRunRepairQualityPolicyApplications: dryRunPolicyApplications.length,
    failedRepairQualityPolicyApplications: failedPolicyApplications.length,
    repairQualityPolicyRollbacks: policyRollbacks.length,
    readyRepairQualityPolicyRollbacks: readyPolicyRollbacks.length,
    dryRunRepairQualityPolicyRollbacks: dryRunPolicyRollbacks.length,
    failedRepairQualityPolicyRollbacks: failedPolicyRollbacks.length,
    freshRecoveries: freshness.freshRecoveryIds.length,
    freshRehearsals: freshness.freshRehearsalIds.length,
    staleRecoveries: staleRecoveryCount,
    staleRehearsals: staleRehearsalCount,
    driftedRecoveries: driftedRecoveryCount,
    driftedRehearsals: driftedRehearsalCount,
    recoveryFreshnessMaxAgeMs: freshness.recoveryMaxAgeMs,
    rehearsalFreshnessMaxAgeMs: freshness.rehearsalMaxAgeMs,
    requireRecoveryFreshness: requireFreshness,
    requireRecoveryNoDrift: requireNoDrift,
    attempts,
    deliveredRecords,
    failedRecords,
    skippedRecords,
    dryRunRecords,
    criticalRecords,
    warningRecords,
    peerCount: peerIds.length,
    releaseCount: releaseIds.length,
    agentCount: agentIds.length,
    peerIds,
    releaseIds,
    agentIds,
    alertCodes,
    recommendationCount: recommendations.length,
    nextAction: releaseA2ATrustNextAction(status, recommendations),
    recommendations
  });
}

function releaseA2ATrustRecommendations(input: {
  readonly dispatches: readonly AgentReleaseEvidence[];
  readonly failedDispatches: readonly AgentReleaseEvidence[];
  readonly failedRecords: number;
  readonly skippedRecords: number;
  readonly criticalRecords: number;
  readonly staleRecoveryIds: readonly string[];
  readonly staleRehearsalIds: readonly string[];
  readonly driftedRecoveryIds: readonly string[];
  readonly driftedRehearsalIds: readonly string[];
  readonly rolledBackRecoveryIds: readonly string[];
  readonly failedPolicyApplicationIds: readonly string[];
  readonly failedPolicyRollbackIds: readonly string[];
  readonly requireFreshness: boolean;
  readonly requireNoDrift: boolean;
}): JsonObject[] {
  const recommendations: JsonObject[] = [];
  if (input.dispatches.length === 0) {
    recommendations.push(a2aTrustRecommendation(
      "attach_a2a_trust_dispatch",
      "warning",
      "Attach trust dispatch evidence from peer-card rotation alerting before promotion."
    ));
  }
  if (input.failedRecords > 0 || input.skippedRecords > 0) {
    recommendations.push(a2aTrustRecommendation(
      "repair_a2a_trust_dispatch",
      "critical",
      `${input.failedRecords + input.skippedRecords} trust dispatch attempt${input.failedRecords + input.skippedRecords === 1 ? "" : "s"} failed or skipped; repair sinks or retry dispatch before promotion.`,
      input.failedDispatches.map((item) => item.id)
    ));
  }
  if (input.criticalRecords > 0) {
    recommendations.push(a2aTrustRecommendation(
      "remediate_a2a_trust_rotation",
      "critical",
      `${input.criticalRecords} critical trust alert${input.criticalRecords === 1 ? "" : "s"} detected; complete key rotation or peer-card remediation before promotion.`,
      input.failedDispatches.map((item) => item.id)
    ));
  }
  if (input.rolledBackRecoveryIds.length > 0) {
    recommendations.push(a2aTrustRecommendation(
      "review_a2a_trust_recovery_rollback",
      "critical",
      `${input.rolledBackRecoveryIds.length} trust recovery receipt${input.rolledBackRecoveryIds.length === 1 ? " was" : "s were"} rolled back; replace the repair evidence before promotion.`,
      input.rolledBackRecoveryIds
    ));
  }
  if (input.failedPolicyApplicationIds.length > 0) {
    recommendations.push(a2aTrustRecommendation(
      "approve_or_rework_a2a_trust_repair_policy",
      "critical",
      `${input.failedPolicyApplicationIds.length} trust repair policy application${input.failedPolicyApplicationIds.length === 1 ? "" : "s"} could not be applied; approve, rework, or dry-run the hardened policy before promotion.`,
      input.failedPolicyApplicationIds
    ));
  }
  if (input.failedPolicyRollbackIds.length > 0) {
    recommendations.push(a2aTrustRecommendation(
      "approve_a2a_trust_repair_policy_rollback",
      "critical",
      `${input.failedPolicyRollbackIds.length} trust repair policy rollback${input.failedPolicyRollbackIds.length === 1 ? "" : "s"} could not be applied; approve rollback or reconcile the restored policy before promotion.`,
      input.failedPolicyRollbackIds
    ));
  }
  if (input.requireFreshness && (input.staleRecoveryIds.length > 0 || input.staleRehearsalIds.length > 0)) {
    const staleIds = uniqueStrings([...input.staleRecoveryIds, ...input.staleRehearsalIds]);
    recommendations.push(a2aTrustRecommendation(
      "refresh_a2a_trust_recovery",
      "critical",
      `${staleIds.length} trust recovery evidence item${staleIds.length === 1 ? "" : "s"} exceeded the release freshness window; rerun recovery rehearsal and attach fresh evidence before promotion.`,
      staleIds
    ));
  }
  if (input.requireNoDrift && (input.driftedRecoveryIds.length > 0 || input.driftedRehearsalIds.length > 0)) {
    const driftedIds = uniqueStrings([...input.driftedRecoveryIds, ...input.driftedRehearsalIds]);
    recommendations.push(a2aTrustRecommendation(
      "reconcile_a2a_trust_recovery_drift",
      "critical",
      `${driftedIds.length} trust recovery evidence item${driftedIds.length === 1 ? "" : "s"} no longer matches current trust dispatch evidence; rerun dispatch, recovery, and rehearsal from the same release state.`,
      driftedIds
    ));
  }
  return recommendations;
}

function a2aTrustRecommendation(
  action: string,
  priority: "info" | "warning" | "critical",
  summary: string,
  evidenceIds: readonly string[] = []
): JsonObject {
  return cleanObject({
    action,
    priority,
    summary,
    evidenceIds: evidenceIds.length > 0 ? [...evidenceIds] : undefined
  });
}

function releaseA2ATrustNextAction(status: string, recommendations: readonly JsonObject[]): string {
  if (status === "ready") {
    return "ready";
  }
  const firstAction = recommendations
    .map((recommendation) => recommendation.action)
    .find((action): action is string => typeof action === "string");
  return firstAction ?? "review_a2a_trust_dispatch";
}

function releaseTeamProtocolScorecard(evidence: readonly AgentReleaseEvidence[]): JsonObject {
  const communicationProfiles = evidence.filter((item) => item.kind === "workflow_communication_profile");
  const communicationPolicies = evidence.filter((item) => item.kind === "workflow_communication_policy");
  const workflowEvals = evidence.filter((item) => item.kind === "workflow_eval_suite");
  const runtimeSessionCommunicationEvals = workflowEvals.filter(isRuntimeSessionCommunicationEvalEvidence);
  const runtimeSessionAdapterLineageSummaries = runtimeSessionCommunicationEvals
    .map((item) => jsonObject(item.metadata ?? {}, "adapterLineage"))
    .filter((item): item is JsonObject => item !== undefined);
  const runtimeSessionAdapterLineageReadyEvals = runtimeSessionCommunicationEvals.filter((item) => jsonBoolean(item.metadata ?? {}, "adapterLineageReady") === true);
  const failedRuntimeSessionAdapterLineageEvals = runtimeSessionCommunicationEvals.filter((item) => jsonBoolean(item.metadata ?? {}, "adapterLineageReady") === false);
  const communicationTopologySummaries = workflowEvals
    .map((item) => ({
      evidenceId: item.id,
      summary: jsonObject(item.metadata ?? {}, "communicationTopology")
    }))
    .filter((item): item is { evidenceId: string; summary: JsonObject } => item.summary !== undefined);
  const communicationTopologyJudges = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item.summary, "judges") ?? 0), 0);
  const failedCommunicationTopologyJudges = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item.summary, "failedJudges") ?? 0), 0);
  const communicationTopologyDuplicateEdges = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item.summary, "duplicateEdges") ?? 0), 0);
  const communicationTopologyDuplicateEdgeGroups = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item.summary, "duplicateEdgeGroups") ?? 0), 0);
  const communicationTopologyDisconnectedComponents = communicationTopologySummaries.reduce((sum, item) => sum + (jsonNumber(item.summary, "disconnectedComponents") ?? 0), 0);
  const communicationTopologyRouteReuseValues = communicationTopologySummaries
    .map((item) => jsonNumber(item.summary, "maximumRouteEventsObserved"))
    .filter((item): item is number => item !== undefined);
  const communicationTopologyDensityValues = communicationTopologySummaries
    .map((item) => jsonNumber(item.summary, "maximumDensity"))
    .filter((item): item is number => item !== undefined);
  const communicationTopologyFanoutValues = communicationTopologySummaries
    .map((item) => jsonNumber(item.summary, "maximumFanoutObserved"))
    .filter((item): item is number => item !== undefined);
  const communicationTopologyDepthValues = communicationTopologySummaries
    .map((item) => jsonNumber(item.summary, "maximumDepthObserved"))
    .filter((item): item is number => item !== undefined);
  const failedProfiles = communicationProfiles.filter((item) => item.passed === false);
  const failedPolicies = communicationPolicies.filter((item) => item.passed === false);
  const releaseReadyPolicies = communicationPolicies.filter((item) => item.passed === true);
  const passedRuntimeSessionCommunicationEvals = runtimeSessionCommunicationEvals.filter((item) => item.passed === true);
  const failedRuntimeSessionCommunicationEvals = runtimeSessionCommunicationEvals.filter((item) => item.passed === false || item.status === "failed");
  const runtimeSessionCommunicationReady = failedRuntimeSessionCommunicationEvals.length === 0;
  const profileReady = communicationProfiles.length > 0 && failedProfiles.length === 0;
  const policyReady = communicationPolicies.length > 0 && failedPolicies.length === 0;
  const topologyReady = communicationTopologyJudges === 0 ||
    (failedCommunicationTopologyJudges === 0 &&
      communicationTopologyDuplicateEdges === 0 &&
      communicationTopologyDisconnectedComponents === 0);
  const ready = profileReady && policyReady && topologyReady && runtimeSessionCommunicationReady;
  const recommendations = releaseTeamProtocolRecommendations({
    communicationProfiles,
    communicationPolicies,
    failedProfiles,
    failedPolicies,
    releaseReadyPolicies,
    runtimeSessionCommunicationEvals,
    failedRuntimeSessionCommunicationEvals,
    communicationTopologyJudges,
    failedCommunicationTopologyJudges,
    communicationTopologyDuplicateEdges,
    communicationTopologyDuplicateEdgeGroups,
    communicationTopologyDisconnectedComponents,
    maximumCommunicationTopologyEventsPerRoute: communicationTopologyRouteReuseValues.length > 0
      ? Math.max(...communicationTopologyRouteReuseValues)
      : undefined,
    maximumCommunicationTopologyDensity: communicationTopologyDensityValues.length > 0
      ? Math.max(...communicationTopologyDensityValues)
      : undefined,
    maximumCommunicationTopologyFanout: communicationTopologyFanoutValues.length > 0
      ? Math.max(...communicationTopologyFanoutValues)
      : undefined,
    maximumCommunicationTopologyDepth: communicationTopologyDepthValues.length > 0
      ? Math.max(...communicationTopologyDepthValues)
      : undefined,
    communicationTopologyEvidenceIds: communicationTopologySummaries.map((item) => item.evidenceId)
  });
  return cleanObject({
    status: ready
      ? "ready"
      : failedProfiles.length > 0 || failedPolicies.length > 0 || !topologyReady || !runtimeSessionCommunicationReady
        ? "failed"
        : "missing",
    ready,
    profileReady,
    policyReady,
    topologyReady,
    runtimeSessionCommunicationReady: runtimeSessionCommunicationEvals.length > 0 ? runtimeSessionCommunicationReady : undefined,
    evidenceRecords: communicationProfiles.length + communicationPolicies.length + communicationTopologySummaries.length,
    runtimeSessionCommunicationEvals: runtimeSessionCommunicationEvals.length,
    passedRuntimeSessionCommunicationEvals: passedRuntimeSessionCommunicationEvals.length,
    failedRuntimeSessionCommunicationEvals: failedRuntimeSessionCommunicationEvals.length,
    runtimeSessionCommunicationEvidenceIds: runtimeSessionCommunicationEvals.length > 0 ? runtimeSessionCommunicationEvals.map((item) => item.id) : undefined,
    failedRuntimeSessionCommunicationEvidenceIds: failedRuntimeSessionCommunicationEvals.length > 0
      ? failedRuntimeSessionCommunicationEvals.map((item) => item.id)
      : undefined,
    runtimeSessionCommunicationSessionIds: runtimeSessionCommunicationEvals.length > 0
      ? uniqueDefinedStrings(runtimeSessionCommunicationEvals.map((item) => jsonString(item.metadata ?? {}, "sessionId")))
      : undefined,
    runtimeSessionAdapterLineageReadyEvals: runtimeSessionAdapterLineageReadyEvals.length > 0 ? runtimeSessionAdapterLineageReadyEvals.length : undefined,
    failedRuntimeSessionAdapterLineageEvals: failedRuntimeSessionAdapterLineageEvals.length > 0 ? failedRuntimeSessionAdapterLineageEvals.length : undefined,
    runtimeSessionAdapterLineageFamilies: runtimeSessionAdapterLineageSummaries.length > 0
      ? runtimeSessionAdapterLineageSummaries.reduce((sum, item) => sum + (jsonNumber(item, "lineageFamilyCount") ?? 0), 0)
      : undefined,
    unresolvedRuntimeSessionAdapterChildRefs: runtimeSessionAdapterLineageSummaries.length > 0
      ? runtimeSessionAdapterLineageSummaries.reduce((sum, item) => sum + jsonStringArray(item, "unresolvedChildInvocationRefs").length, 0)
      : undefined,
    communicationProfiles: communicationProfiles.length,
    communicationPolicies: communicationPolicies.length,
    communicationTopologyEvidenceRecords: communicationTopologySummaries.length,
    communicationTopologyEvidenceIds: communicationTopologySummaries.length > 0
      ? uniqueStrings(communicationTopologySummaries.map((item) => item.evidenceId))
      : undefined,
    communicationTopologyJudges: communicationTopologyJudges > 0 ? communicationTopologyJudges : undefined,
    failedCommunicationTopologyJudges: communicationTopologyJudges > 0 ? failedCommunicationTopologyJudges : undefined,
    communicationTopologyDuplicateEdges: communicationTopologyJudges > 0 ? communicationTopologyDuplicateEdges : undefined,
    communicationTopologyDuplicateEdgeGroups: communicationTopologyJudges > 0 ? communicationTopologyDuplicateEdgeGroups : undefined,
    communicationTopologyDisconnectedComponents: communicationTopologyJudges > 0 ? communicationTopologyDisconnectedComponents : undefined,
    maximumCommunicationTopologyEventsPerRoute: communicationTopologyRouteReuseValues.length > 0
      ? Math.max(...communicationTopologyRouteReuseValues)
      : undefined,
    maximumCommunicationTopologyDensity: communicationTopologyDensityValues.length > 0
      ? roundMetric(Math.max(...communicationTopologyDensityValues))
      : undefined,
    maximumCommunicationTopologyFanout: communicationTopologyFanoutValues.length > 0
      ? Math.max(...communicationTopologyFanoutValues)
      : undefined,
    maximumCommunicationTopologyDepth: communicationTopologyDepthValues.length > 0
      ? Math.max(...communicationTopologyDepthValues)
      : undefined,
    communicationProfileIds: uniqueStrings(communicationProfiles
      .map((item) => item.metadata?.profileId)
      .filter((value): value is string => typeof value === "string")),
    communicationPolicyIds: uniqueStrings(communicationPolicies
      .map((item) => item.metadata?.policyId)
      .filter((value): value is string => typeof value === "string")),
    communicationPolicyRecordIds: uniqueStrings(communicationPolicies
      .map((item) => item.metadata?.policyRecordId)
      .filter((value): value is string => typeof value === "string")),
    releaseReadyCommunicationPolicies: releaseReadyPolicies.length,
    failedCommunicationProfiles: failedProfiles.length,
    failedCommunicationPolicies: failedPolicies.length,
    candidateCommunicationPolicies: communicationPolicies.filter((item) => item.status === "candidate").length,
    retiredCommunicationPolicies: communicationPolicies.filter((item) => item.status === "retired").length,
    acceptedCommunicationPolicies: communicationPolicies.filter((item) => item.status === "accepted").length,
    promotedCommunicationPolicies: communicationPolicies.filter((item) => item.status === "promoted").length,
    communicationProfileRecommendations: communicationProfiles.reduce((sum, item) => sum + numericMetadata(item.metadata, "recommendations"), 0),
    communicationProfileEvidenceItems: communicationProfiles.reduce((sum, item) => sum + numericMetadata(item.metadata, "evidenceCount"), 0),
    recommendationCount: recommendations.length,
    nextAction: releaseTeamProtocolNextAction(profileReady, policyReady, topologyReady, runtimeSessionCommunicationReady, recommendations),
    recommendations
  });
}

function releaseTeamProtocolRecommendations(input: {
  readonly communicationProfiles: readonly AgentReleaseEvidence[];
  readonly communicationPolicies: readonly AgentReleaseEvidence[];
  readonly failedProfiles: readonly AgentReleaseEvidence[];
  readonly failedPolicies: readonly AgentReleaseEvidence[];
  readonly releaseReadyPolicies: readonly AgentReleaseEvidence[];
  readonly runtimeSessionCommunicationEvals: readonly AgentReleaseEvidence[];
  readonly failedRuntimeSessionCommunicationEvals: readonly AgentReleaseEvidence[];
  readonly communicationTopologyJudges: number;
  readonly failedCommunicationTopologyJudges: number;
  readonly communicationTopologyDuplicateEdges: number;
  readonly communicationTopologyDuplicateEdgeGroups: number;
  readonly communicationTopologyDisconnectedComponents: number;
  readonly maximumCommunicationTopologyEventsPerRoute?: number | undefined;
  readonly maximumCommunicationTopologyDensity?: number | undefined;
  readonly maximumCommunicationTopologyFanout?: number | undefined;
  readonly maximumCommunicationTopologyDepth?: number | undefined;
  readonly communicationTopologyEvidenceIds: readonly string[];
}): JsonObject[] {
  const recommendations: JsonObject[] = [];
  if (input.failedRuntimeSessionCommunicationEvals.length > 0) {
    recommendations.push(teamProtocolRecommendation(
      "review_runtime_session_communication",
      "critical",
      `${input.failedRuntimeSessionCommunicationEvals.length} runtime-session communication eval${input.failedRuntimeSessionCommunicationEvals.length === 1 ? "" : "s"} failed; inspect live trace handoffs, rerun adaptation, and reattach passing runtime-session proof before promotion.`,
      input.failedRuntimeSessionCommunicationEvals.map((item) => item.id)
    ));
  }
  if (input.communicationProfiles.length === 0) {
    recommendations.push(teamProtocolRecommendation(
      "attach_communication_profile",
      "critical",
      "Attach adaptive communication-profile evidence from team evals, saved profile gates, or accepted optimization evidence before release promotion."
    ));
  }
  if (input.failedProfiles.length > 0) {
    recommendations.push(teamProtocolRecommendation(
      "repair_communication_profile",
      "critical",
      `${input.failedProfiles.length} communication profile evidence record${input.failedProfiles.length === 1 ? "" : "s"} failed; rerun adaptation or replace the profile before promotion.`,
      input.failedProfiles.map((item) => item.id)
    ));
  }
  if (input.communicationPolicies.length === 0) {
    recommendations.push(teamProtocolRecommendation(
      "attach_communication_policy",
      "critical",
      "Attach an accepted or promoted communication policy so the release is pinned to reusable team protocol evidence."
    ));
  } else if (input.releaseReadyPolicies.length === 0) {
    recommendations.push(teamProtocolRecommendation(
      "promote_communication_policy",
      "critical",
      "Review candidate communication policies and promote one that passed team eval and optimization gates before release promotion.",
      input.communicationPolicies.map((item) => item.id)
    ));
  }
  if (input.failedPolicies.length > 0) {
    recommendations.push(teamProtocolRecommendation(
      "repair_communication_policy",
      "critical",
      `${input.failedPolicies.length} communication polic${input.failedPolicies.length === 1 ? "y is" : "ies are"} not release-ready; replace retired or candidate policy evidence before promotion.`,
      input.failedPolicies.map((item) => item.id)
    ));
  }
  if (input.communicationTopologyJudges > 0 &&
    (input.failedCommunicationTopologyJudges > 0 ||
      input.communicationTopologyDuplicateEdges > 0 ||
      input.communicationTopologyDisconnectedComponents > 0)) {
    recommendations.push(teamProtocolRecommendation(
      "reshape_communication_topology",
      "critical",
      releaseTeamProtocolTopologyRecommendationSummary(input),
      input.communicationTopologyEvidenceIds
    ));
  }
  return recommendations;
}

function releaseTeamProtocolTopologyRecommendationSummary(input: {
  readonly failedCommunicationTopologyJudges: number;
  readonly communicationTopologyDuplicateEdges: number;
  readonly communicationTopologyDuplicateEdgeGroups: number;
  readonly communicationTopologyDisconnectedComponents: number;
  readonly maximumCommunicationTopologyEventsPerRoute?: number | undefined;
  readonly maximumCommunicationTopologyDensity?: number | undefined;
  readonly maximumCommunicationTopologyFanout?: number | undefined;
  readonly maximumCommunicationTopologyDepth?: number | undefined;
}): string {
  const findings = [
    input.failedCommunicationTopologyJudges > 0
      ? `${input.failedCommunicationTopologyJudges} failed topology judge${input.failedCommunicationTopologyJudges === 1 ? "" : "s"}`
      : undefined,
    input.communicationTopologyDuplicateEdges > 0
      ? `${input.communicationTopologyDuplicateEdges} duplicate logical edge${input.communicationTopologyDuplicateEdges === 1 ? "" : "s"}`
      : undefined,
    input.communicationTopologyDuplicateEdgeGroups > 0
      ? `${input.communicationTopologyDuplicateEdgeGroups} duplicate route group${input.communicationTopologyDuplicateEdgeGroups === 1 ? "" : "s"}`
      : undefined,
    input.communicationTopologyDisconnectedComponents > 0
      ? `${input.communicationTopologyDisconnectedComponents} disconnected component${input.communicationTopologyDisconnectedComponents === 1 ? "" : "s"}`
      : undefined,
    input.maximumCommunicationTopologyEventsPerRoute !== undefined
      ? `route reuse peaked at ${input.maximumCommunicationTopologyEventsPerRoute} events`
      : undefined,
    input.maximumCommunicationTopologyDensity !== undefined
      ? `density peaked at ${scorecardValueLabel(input.maximumCommunicationTopologyDensity)}`
      : undefined,
    input.maximumCommunicationTopologyFanout !== undefined
      ? `fanout peaked at ${input.maximumCommunicationTopologyFanout}`
      : undefined,
    input.maximumCommunicationTopologyDepth !== undefined
      ? `depth peaked at ${input.maximumCommunicationTopologyDepth}`
      : undefined
  ].filter((item): item is string => item !== undefined);
  return `Reshape team communication topology before promotion: ${findings.join(", ")}. Rerun adaptive profile gates and evolve the release-bound communication policy.`;
}

function teamProtocolRecommendation(
  action: string,
  priority: "info" | "warning" | "critical",
  summary: string,
  evidenceIds: readonly string[] = []
): JsonObject {
  return cleanObject({
    action,
    priority,
    summary,
    evidenceIds: evidenceIds.length > 0 ? [...evidenceIds] : undefined
  });
}

function releaseTeamProtocolNextAction(
  profileReady: boolean,
  policyReady: boolean,
  topologyReady: boolean,
  runtimeSessionCommunicationReady: boolean,
  recommendations: readonly JsonObject[]
): string {
  if (profileReady && policyReady && topologyReady && runtimeSessionCommunicationReady) {
    return "ready";
  }
  const firstAction = recommendations
    .map((recommendation) => recommendation.action)
    .find((action): action is string => typeof action === "string");
  return firstAction ?? "review_team_protocol";
}

function teamProtocolNextActionRank(action: string | undefined): number {
  switch (action) {
    case "ready":
      return 4;
    case "review_team_protocol":
      return 3;
    case "promote_communication_policy":
    case "reshape_communication_topology":
      return 2;
    case "review_runtime_session_communication":
    case "attach_communication_profile":
    case "attach_communication_policy":
    case "repair_communication_profile":
    case "repair_communication_policy":
      return 1;
    default:
      return 0;
  }
}

function releaseOperationalTradeoffRecommendations(input: {
  readonly tradeoffJudges: number;
  readonly failedTradeoffJudges: number;
  readonly failedTradeoffMetrics: number;
  readonly tradeoffMissingEvidenceRefs: number;
  readonly tradeoffFailedDimensions: readonly string[];
  readonly tradeoffEvidenceIds: readonly string[];
}): JsonObject[] {
  if (input.tradeoffJudges === 0) {
    return [];
  }

  const recommendations: JsonObject[] = [];
  const dimensions = new Set(input.tradeoffFailedDimensions);
  if (input.tradeoffMissingEvidenceRefs > 0) {
    recommendations.push(operationalTradeoffRecommendation(
      "restore_tradeoff_evidence",
      "critical",
      `${input.tradeoffMissingEvidenceRefs} operational tradeoff evidence ref${input.tradeoffMissingEvidenceRefs === 1 ? "" : "s"} missing; attach trace, eval, or budget receipts before promotion.`,
      input.tradeoffEvidenceIds
    ));
  }
  if (dimensions.has("correctness")) {
    recommendations.push(operationalTradeoffRecommendation(
      "tighten_correctness_floor",
      "critical",
      "Correctness fell outside the tradeoff envelope; tighten acceptance criteria before optimizing cost, latency, or token use.",
      input.tradeoffEvidenceIds
    ));
  }
  if (dimensions.has("latency")) {
    recommendations.push(operationalTradeoffRecommendation(
      "reduce_latency_budget",
      "critical",
      "Latency exceeded the launch envelope; rerun workflow optimization with a stricter response-time budget and inspect slow trace spans.",
      input.tradeoffEvidenceIds
    ));
  }
  if (dimensions.has("cost")) {
    recommendations.push(operationalTradeoffRecommendation(
      "reduce_cost_budget",
      "critical",
      "Cost exceeded the launch envelope; compare cheaper routes, smaller context leases, and narrower fanout under the same correctness gate.",
      input.tradeoffEvidenceIds
    ));
  }
  if (dimensions.has("tokens")) {
    recommendations.push(operationalTradeoffRecommendation(
      "reduce_token_budget",
      "warning",
      "Token usage exceeded the launch envelope; shrink repeated context, redundant messages, and oversized summaries without relaxing task evidence.",
      input.tradeoffEvidenceIds
    ));
  }
  if (dimensions.has("risk")) {
    recommendations.push(operationalTradeoffRecommendation(
      "reduce_risk_budget",
      "critical",
      "Risk or violation metrics exceeded the envelope; add safety, authority, and rollback evidence before release promotion.",
      input.tradeoffEvidenceIds
    ));
  }
  const knownDimensions = new Set(["correctness", "latency", "cost", "tokens", "risk"]);
  const customDimensions = input.tradeoffFailedDimensions.filter((dimension) => !knownDimensions.has(dimension));
  if (recommendations.length === 0 && (input.failedTradeoffJudges > 0 || input.failedTradeoffMetrics > 0 || customDimensions.length > 0)) {
    recommendations.push(operationalTradeoffRecommendation(
      "review_operational_tradeoff",
      input.failedTradeoffJudges > 0 || input.failedTradeoffMetrics > 0 ? "critical" : "warning",
      `Review operational tradeoff evidence for ${input.failedTradeoffMetrics} failed metric${input.failedTradeoffMetrics === 1 ? "" : "s"}${customDimensions.length > 0 ? ` across ${customDimensions.join(", ")}` : ""}.`,
      input.tradeoffEvidenceIds
    ));
  }
  return recommendations;
}

function operationalTradeoffRecommendation(
  action: AgentReleaseOperationalTradeoffRemediationActionKind,
  priority: AgentReleaseOperationalTradeoffRemediationActionPriority,
  summary: string,
  evidenceIds: readonly string[] = []
): JsonObject {
  return cleanObject({
    action,
    priority,
    summary,
    evidenceIds: evidenceIds.length > 0 ? uniqueStrings(evidenceIds) : undefined
  });
}

function releaseOperationalTradeoffNextAction(tradeoffJudges: number, recommendations: readonly JsonObject[]): string {
  if (tradeoffJudges > 0 && recommendations.length === 0) {
    return "ready";
  }
  const firstAction = recommendations
    .map((recommendation) => recommendation.action)
    .find((action): action is string => typeof action === "string");
  return firstAction ?? "review_operational_tradeoff";
}

function operationalTradeoffNextActionRank(action: string | undefined): number {
  switch (action) {
    case "ready":
      return 6;
    case "review_operational_tradeoff":
      return 5;
    case "reduce_token_budget":
      return 4;
    case "reduce_latency_budget":
    case "reduce_cost_budget":
      return 3;
    case "restore_tradeoff_evidence":
    case "tighten_correctness_floor":
    case "reduce_risk_budget":
      return 1;
    default:
      return 0;
  }
}

function releaseTeamProtocolRemediationActions(scorecard: AgentReleaseScorecard): AgentReleaseTeamProtocolRemediationAction[] {
  const recommendations = jsonObjectArray(scorecard.teamProtocol, "recommendations");
  const fallbackRecommendations = recommendations.length > 0 || jsonBoolean(scorecard.teamProtocol, "ready") === true
    ? recommendations
    : [teamProtocolRecommendation(
      teamProtocolRemediationActionName(jsonString(scorecard.teamProtocol, "nextAction")),
      "warning",
      "Review Team Protocol release evidence before promotion."
    )];
  return fallbackRecommendations.map((recommendation, index) =>
    teamProtocolRemediationAction(scorecard, recommendation, index)
  );
}

function teamProtocolRemediationAction(
  scorecard: AgentReleaseScorecard,
  recommendation: JsonObject,
  index: number
): AgentReleaseTeamProtocolRemediationAction {
  const action = teamProtocolRemediationActionName(jsonString(recommendation, "action"));
  const priority = teamProtocolRemediationPriority(jsonString(recommendation, "priority"));
  const evidenceIds = jsonStringArray(recommendation, "evidenceIds");
  const commands = teamProtocolRemediationCommands(action, scorecard);
  return cleanObject({
    id: `team_protocol_action_${index + 1}_${slugReleaseId(action)}`,
    action,
    priority,
    status: teamProtocolRemediationActionStatus(priority),
    summary: jsonString(recommendation, "summary") ?? teamProtocolRemediationActionSummary(action),
    evidenceIds,
    commands: commands.length > 0 ? commands : undefined,
    metadata: cleanObject({
      scorecardId: scorecard.id,
      teamProtocolStatus: jsonString(scorecard.teamProtocol, "status")
    })
  }) as unknown as AgentReleaseTeamProtocolRemediationAction;
}

function teamProtocolRemediationActionName(value: string | undefined): AgentReleaseTeamProtocolRemediationActionKind {
  const action = value?.trim();
  if (action === "ready") {
    return "review_team_protocol";
  }
  return action ? action as AgentReleaseTeamProtocolRemediationActionKind : "review_team_protocol";
}

function teamProtocolRemediationPriority(value: string | undefined): AgentReleaseTeamProtocolRemediationActionPriority {
  switch (value) {
    case "critical":
    case "warning":
    case "info":
      return value;
    default:
      return "warning";
  }
}

function teamProtocolRemediationActionStatus(
  priority: AgentReleaseTeamProtocolRemediationActionPriority
): AgentReleaseTeamProtocolRemediationActionStatus {
  return priority === "critical" ? "blocked" : "planned";
}

function teamProtocolRemediationActionSummary(action: AgentReleaseTeamProtocolRemediationActionKind): string {
  switch (action) {
    case "attach_communication_profile":
      return "Attach communication-profile evidence from team eval adaptation before promotion.";
    case "repair_communication_profile":
      return "Replace failed communication-profile evidence before promotion.";
    case "attach_communication_policy":
      return "Attach an accepted or promoted communication policy before promotion.";
    case "promote_communication_policy":
      return "Promote a passing candidate communication policy before promotion.";
    case "repair_communication_policy":
      return "Replace failed communication-policy evidence before promotion.";
    case "review_runtime_session_communication":
      return "Inspect failed runtime-session communication proof and reattach passing live-session eval evidence.";
    case "reshape_communication_topology":
      return "Reshape dense, fragmented, or repetitive team communication topology before promotion.";
    default:
      return "Review Team Protocol release evidence before promotion.";
  }
}

function teamProtocolRemediationCommands(
  action: AgentReleaseTeamProtocolRemediationActionKind,
  scorecard: AgentReleaseScorecard
): string[] {
  switch (action) {
    case "attach_communication_profile":
      return [
        "omega workflow adapt-communication --workflow-eval-result workflow.eval.json --profile-out communication.profile.json",
        "omega release create --workflow-communication-profile communication.profile.json"
      ];
    case "repair_communication_profile":
      return [
        "omega workflow adapt-communication --workflow-eval-result workflow.eval.json --base-profile communication.profile.json --profile-out communication.profile.json",
        "omega release create --workflow-communication-profile communication.profile.json"
      ];
    case "attach_communication_policy":
      return [
        "omega workflow communication-policy save --adaptation communication.adapt.json --status accepted",
        "omega release create --workflow-communication-policy communication.policy.json"
      ];
    case "promote_communication_policy":
      return [
        "omega workflow communication-policy promote <policyRecordId>",
        "omega release create --workflow-communication-policy communication.policy.json"
      ];
    case "repair_communication_policy":
      return [
        `omega workflow communication-policy promote-from-optimization --workflow-optimization-result workflow.opt.json --release-id ${scorecard.releaseId}`,
        "omega release create --workflow-communication-policy communication.policy.json"
      ];
    case "review_runtime_session_communication": {
      const sessionId = jsonStringArray(scorecard.teamProtocol, "runtimeSessionCommunicationSessionIds")[0] ?? "<sessionId>";
      return [
        `omega runtime-session communication-eval ${sessionId} --server http://127.0.0.1:8787 --adapt --check --json`,
        "omega release create --runtime-session-communication-eval runtime-session.communication.json --json",
        `omega release report ${scorecard.releaseId}`
      ];
    }
    case "reshape_communication_topology":
      return [
        "omega workflow adapt-communication --workflow-eval-result workflow.eval.json --base-profile communication.profile.json --profile-out communication.profile.json",
        "omega workflow communication-policy evolve-protocol --workflow-eval-result workflow.eval.json --base-profile communication.profile.json --protocol-id team-coordination --status promoted --reviewer reviewer --record",
        "omega release create --workflow-communication-profile communication.profile.json --workflow-communication-policy communication.policy.json"
      ];
    default:
      return [`omega release report ${scorecard.releaseId}`];
  }
}

function releaseSocietyGovernanceRemediationActions(scorecard: AgentReleaseScorecard): AgentReleaseSocietyGovernanceRemediationAction[] {
  const evidenceIds = societyGovernanceEvidenceIds(scorecard);
  const actions: AgentReleaseSocietyGovernanceRemediationAction[] = [];
  const failedGovernanceJudges = jsonNumber(scorecard.multiAgent, "failedSocietyGovernanceJudges");
  const membershipFailures = (jsonNumber(scorecard.multiAgent, "failedSocietyMembershipJudges") ?? 0) +
    (jsonNumber(scorecard.multiAgent, "societyMembershipViolations") ?? 0);
  const deliberationFailures = jsonNumber(scorecard.multiAgent, "failedSocietyDeliberationJudges") ?? 0;
  const dissentFailures = (jsonNumber(scorecard.multiAgent, "failedSocietyDissentCaptureJudges") ?? 0) +
    (jsonNumber(scorecard.multiAgent, "societyMissingDissentItems") ?? 0);
  const quorumFailures = (jsonNumber(scorecard.multiAgent, "failedSocietyQuorumJudges") ?? 0) +
    (jsonNumber(scorecard.multiAgent, "societyQuorumViolations") ?? 0);
  const resolutionFailures = (jsonNumber(scorecard.multiAgent, "failedSocietyResolutionJudges") ?? 0) +
    (jsonNumber(scorecard.multiAgent, "societyBlockedResolutionReceipts") ?? 0) +
    (jsonNumber(scorecard.multiAgent, "societyResolutionIssueCount") ?? 0);
  const resolutionWarnings = jsonNumber(scorecard.multiAgent, "societyWarningResolutionReceipts") ?? 0;

  if (membershipFailures > 0) {
    actions.push(societyGovernanceRemediationAction(scorecard, {
      action: "repair_society_membership",
      priority: "critical",
      summary: `${membershipFailures} society membership issue${membershipFailures === 1 ? "" : "s"} require role, authority, or membership repair before promotion.`,
      evidenceIds,
      metadata: cleanObject({
        failedMembershipJudges: jsonNumber(scorecard.multiAgent, "failedSocietyMembershipJudges"),
        membershipViolations: jsonNumber(scorecard.multiAgent, "societyMembershipViolations")
      })
    }, actions.length));
  }
  if (deliberationFailures > 0) {
    actions.push(societyGovernanceRemediationAction(scorecard, {
      action: "rehearse_deliberation",
      priority: "critical",
      summary: `${deliberationFailures} deliberation judge${deliberationFailures === 1 ? "" : "s"} failed; rerun the team ceremony with required participants, stances, and evidence refs.`,
      evidenceIds,
      metadata: cleanObject({
        failedDeliberationJudges: deliberationFailures,
        deliberationContributions: jsonNumber(scorecard.multiAgent, "societyDeliberationContributions"),
        deliberationParticipants: jsonNumber(scorecard.multiAgent, "societyDeliberationParticipants")
      })
    }, actions.length));
  }
  if (dissentFailures > 0) {
    actions.push(societyGovernanceRemediationAction(scorecard, {
      action: "capture_dissent_record",
      priority: "critical",
      summary: `${dissentFailures} dissent-capture issue${dissentFailures === 1 ? "" : "s"} require an explicit concern, decision link, and review artifact before promotion.`,
      evidenceIds,
      metadata: cleanObject({
        failedDissentCaptureJudges: jsonNumber(scorecard.multiAgent, "failedSocietyDissentCaptureJudges"),
        missingDissentItems: jsonNumber(scorecard.multiAgent, "societyMissingDissentItems")
      })
    }, actions.length));
  }
  if (quorumFailures > 0) {
    actions.push(societyGovernanceRemediationAction(scorecard, {
      action: "restore_decision_quorum",
      priority: "critical",
      summary: `${quorumFailures} quorum issue${quorumFailures === 1 ? "" : "s"} require a fresh society decision with enough voting participants and rationale evidence.`,
      evidenceIds,
      metadata: cleanObject({
        failedQuorumJudges: jsonNumber(scorecard.multiAgent, "failedSocietyQuorumJudges"),
        quorumViolations: jsonNumber(scorecard.multiAgent, "societyQuorumViolations"),
        minimumObservedQuorumPercent: jsonNumber(scorecard.multiAgent, "societyMinimumObservedQuorumPercent")
      })
    }, actions.length));
  }
  if (resolutionFailures > 0 || resolutionWarnings > 0) {
    actions.push(societyGovernanceRemediationAction(scorecard, {
      action: "close_society_resolution_receipt",
      priority: resolutionFailures > 0 ? "critical" : "warning",
      summary: `${resolutionFailures > 0 ? resolutionFailures : resolutionWarnings} society-resolution receipt ${resolutionFailures > 0 ? "blocker" : "warning"}${(resolutionFailures > 0 ? resolutionFailures : resolutionWarnings) === 1 ? "" : "s"} require a closed resolution ceremony before promotion.`,
      evidenceIds,
      metadata: cleanObject({
        failedResolutionJudges: jsonNumber(scorecard.multiAgent, "failedSocietyResolutionJudges"),
        blockedResolutionReceipts: jsonNumber(scorecard.multiAgent, "societyBlockedResolutionReceipts"),
        warningResolutionReceipts: jsonNumber(scorecard.multiAgent, "societyWarningResolutionReceipts"),
        resolutionIssueCount: jsonNumber(scorecard.multiAgent, "societyResolutionIssueCount"),
        resolutionReceiptIds: jsonStringArray(scorecard.multiAgent, "societyResolutionReceiptIds"),
        nextActions: jsonStringArray(scorecard.multiAgent, "societyResolutionNextActions")
      })
    }, actions.length));
  }
  if (actions.length === 0 && (failedGovernanceJudges ?? 0) > 0) {
    actions.push(societyGovernanceRemediationAction(scorecard, {
      action: "review_society_governance",
      priority: "warning",
      summary: `${failedGovernanceJudges} society governance judge${failedGovernanceJudges === 1 ? "" : "s"} failed; inspect workflow eval metadata and update the society gate or release evidence.`,
      evidenceIds
    }, actions.length));
  }
  return actions;
}

function societyGovernanceRemediationAction(
  scorecard: AgentReleaseScorecard,
  input: {
    readonly action: AgentReleaseSocietyGovernanceRemediationActionKind;
    readonly priority: AgentReleaseSocietyGovernanceRemediationActionPriority;
    readonly summary: string;
    readonly evidenceIds: readonly string[];
    readonly metadata?: JsonObject | undefined;
  },
  index: number
): AgentReleaseSocietyGovernanceRemediationAction {
  const commands = societyGovernanceRemediationCommands(input.action, scorecard);
  return cleanObject({
    id: `society_governance_action_${index + 1}_${slugReleaseId(input.action)}`,
    action: input.action,
    priority: input.priority,
    status: societyGovernanceRemediationActionStatus(input.priority),
    summary: input.summary,
    evidenceIds: [...input.evidenceIds],
    commands: commands.length > 0 ? commands : undefined,
    metadata: cleanObject({
      scorecardId: scorecard.id,
      societyGovernanceJudges: jsonNumber(scorecard.multiAgent, "societyGovernanceJudges"),
      failedSocietyGovernanceJudges: jsonNumber(scorecard.multiAgent, "failedSocietyGovernanceJudges"),
      ...(input.metadata ?? {})
    })
  }) as unknown as AgentReleaseSocietyGovernanceRemediationAction;
}

function societyGovernanceRemediationActionStatus(
  priority: AgentReleaseSocietyGovernanceRemediationActionPriority
): AgentReleaseSocietyGovernanceRemediationActionStatus {
  return priority === "critical" ? "blocked" : "planned";
}

function societyGovernanceEvidenceIds(scorecard: AgentReleaseScorecard): string[] {
  return uniqueStrings(jsonStringArray(scorecard.multiAgent, "societyGovernanceEvidenceIds"));
}

function societyGovernanceRemediationCommands(
  action: AgentReleaseSocietyGovernanceRemediationActionKind,
  scorecard: AgentReleaseScorecard
): string[] {
  switch (action) {
    case "repair_society_membership":
      return [
        "omega workflow adapt-communication --workflow-eval-result workflow.eval.json --profile-out society-governance.profile.json",
        "omega workflow communication-policy evolve-protocol --workflow-eval-result workflow.eval.json --base-profile society-governance.profile.json --protocol-id society-governance --status accepted --queue-learning-reviews --record",
        "omega release create --workflow-communication-profile society-governance.profile.json --workflow-communication-policy society-governance.policy.json"
      ];
    case "rehearse_deliberation":
      return [
        "omega workflow eval workflow.json --suite society-governance.workflow.eval.json --record-run --save-suite --eval-store .omega/evals.json --json > workflow.eval.json",
        "omega workflow eval-compare <baselineWorkflowEvalRunId> <candidateWorkflowEvalRunId> --eval-store .omega/evals.json --fail-on-regression"
      ];
    case "capture_dissent_record":
      return [
        "omega learning feedback-from-trace-trend --trace-file workflow-traces.json --materialize --queue-reviews --json > society-dissent.learning.json",
        "omega workflow communication-policy evolve-protocol --workflow-eval-result workflow.eval.json --protocol-id society-governance --status accepted --queue-learning-reviews --record"
      ];
    case "restore_decision_quorum":
      return [
        "omega workflow eval workflow.json --suite society-governance.workflow.eval.json --record-run --eval-store .omega/evals.json --json > workflow.eval.json",
        "omega workflow adapt-communication --workflow-eval-result workflow.eval.json --base-profile society-governance.profile.json --profile-out society-governance.profile.json",
        "omega release create --workflow-eval-result workflow.eval.json --workflow-communication-profile society-governance.profile.json"
      ];
    case "close_society_resolution_receipt":
      return [
        "omega workflow adapt-communication --workflow-eval-result workflow.eval.json --base-profile society-governance.profile.json --profile-out society-resolution.profile.json",
        "omega workflow communication-policy evolve-protocol --workflow-eval-result workflow.eval.json --base-profile society-resolution.profile.json --protocol-id society-resolution --status accepted --queue-learning-reviews --record",
        "omega release create --workflow-eval-result workflow.eval.json --workflow-communication-profile society-resolution.profile.json --workflow-communication-policy society-resolution.policy.json"
      ];
    default:
      return [`omega release report ${scorecard.releaseId}`];
  }
}

function releaseOperationalTradeoffRemediationActions(scorecard: AgentReleaseScorecard): AgentReleaseOperationalTradeoffRemediationAction[] {
  const tradeoffJudges = jsonNumber(scorecard.multiAgent, "tradeoffJudges");
  if (tradeoffJudges === undefined || tradeoffJudges === 0) {
    return [];
  }
  const recommendations = jsonObjectArray(scorecard.multiAgent, "tradeoffRecommendations");
  const fallbackRecommendations = recommendations.length > 0 || jsonString(scorecard.multiAgent, "tradeoffNextAction") === "ready"
    ? recommendations
    : [operationalTradeoffRecommendation(
      operationalTradeoffRemediationActionName(jsonString(scorecard.multiAgent, "tradeoffNextAction")),
      "warning",
      "Review operational tradeoff release evidence before promotion.",
      operationalTradeoffEvidenceIds(scorecard)
    )];
  return fallbackRecommendations.map((recommendation, index) =>
    operationalTradeoffRemediationAction(scorecard, recommendation, index)
  );
}

function operationalTradeoffRemediationAction(
  scorecard: AgentReleaseScorecard,
  recommendation: JsonObject,
  index: number
): AgentReleaseOperationalTradeoffRemediationAction {
  const action = operationalTradeoffRemediationActionName(jsonString(recommendation, "action"));
  const priority = operationalTradeoffRemediationPriority(jsonString(recommendation, "priority"));
  const evidenceIds = jsonStringArray(recommendation, "evidenceIds");
  const commands = operationalTradeoffRemediationCommands(action, scorecard);
  return cleanObject({
    id: `operational_tradeoff_action_${index + 1}_${slugReleaseId(action)}`,
    action,
    priority,
    status: operationalTradeoffRemediationActionStatus(priority),
    summary: jsonString(recommendation, "summary") ?? operationalTradeoffRemediationActionSummary(action),
    evidenceIds,
    commands: commands.length > 0 ? commands : undefined,
    metadata: cleanObject({
      scorecardId: scorecard.id,
      tradeoffJudges: jsonNumber(scorecard.multiAgent, "tradeoffJudges"),
      failedTradeoffJudges: jsonNumber(scorecard.multiAgent, "failedTradeoffJudges"),
      failedTradeoffMetrics: jsonNumber(scorecard.multiAgent, "failedTradeoffMetrics"),
      failedDimensions: jsonStringArray(scorecard.multiAgent, "tradeoffFailedDimensions")
    })
  }) as unknown as AgentReleaseOperationalTradeoffRemediationAction;
}

function operationalTradeoffRemediationActionName(value: string | undefined): AgentReleaseOperationalTradeoffRemediationActionKind {
  const action = value?.trim();
  if (action === "ready") {
    return "review_operational_tradeoff";
  }
  return action ? action as AgentReleaseOperationalTradeoffRemediationActionKind : "review_operational_tradeoff";
}

function operationalTradeoffRemediationPriority(
  value: string | undefined
): AgentReleaseOperationalTradeoffRemediationActionPriority {
  return value === "critical" || value === "warning" || value === "info" ? value : "warning";
}

function operationalTradeoffRemediationActionStatus(
  priority: AgentReleaseOperationalTradeoffRemediationActionPriority
): AgentReleaseOperationalTradeoffRemediationActionStatus {
  return priority === "critical" ? "blocked" : "planned";
}

function operationalTradeoffEvidenceIds(scorecard: AgentReleaseScorecard): string[] {
  return uniqueStrings(jsonStringArray(scorecard.multiAgent, "tradeoffEvidenceIds"));
}

function operationalTradeoffRemediationActionSummary(
  action: AgentReleaseOperationalTradeoffRemediationActionKind
): string {
  switch (action) {
    case "restore_tradeoff_evidence":
      return "Attach missing operational evidence refs before release promotion.";
    case "tighten_correctness_floor":
      return "Protect correctness before accepting operational savings.";
    case "reduce_latency_budget":
      return "Reduce latency under the current correctness gate.";
    case "reduce_cost_budget":
      return "Reduce cost under the current correctness gate.";
    case "reduce_token_budget":
      return "Reduce token usage without relaxing evidence quality.";
    case "reduce_risk_budget":
      return "Reduce risk metrics and attach safety evidence.";
    default:
      return "Review operational tradeoff release evidence.";
  }
}

function operationalTradeoffRemediationCommands(
  action: AgentReleaseOperationalTradeoffRemediationActionKind,
  scorecard: AgentReleaseScorecard
): string[] {
  switch (action) {
    case "restore_tradeoff_evidence":
      return [
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --save-suite --eval-store .omega/evals.json --json > workflow.eval.json",
        `omega release report ${scorecard.releaseId} --json > release.scorecard.json`
      ];
    case "tighten_correctness_floor":
      return [
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --eval-store .omega/evals.json --json > workflow.eval.json",
        "omega workflow optimize --plan omega.workflow.optimize.json --json > workflow.optimization-result.json"
      ];
    case "reduce_latency_budget":
    case "reduce_cost_budget":
    case "reduce_token_budget":
      return [
        "omega workflow optimize --plan omega.workflow.optimize.json --json > workflow.optimization-result.json",
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --eval-store .omega/evals.json --json > workflow.eval.json"
      ];
    case "reduce_risk_budget":
      return [
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --eval-store .omega/evals.json --json > workflow.eval.json",
        "omega release create --workflow-eval-result workflow.eval.json --policy enterprise --json"
      ];
    default:
      return [`omega release report ${scorecard.releaseId}`];
  }
}

function releaseContextDriftRemediationActions(
  scorecard: AgentReleaseScorecard,
  options: AgentReleaseContextDriftRemediationPlanOptions = {}
): AgentReleaseContextDriftRemediationAction[] {
  const contextDriftJudges = jsonNumber(scorecard.multiAgent, "contextDriftJudges");
  if (contextDriftJudges === undefined || contextDriftJudges === 0) {
    return [];
  }

  const evidenceIds = contextDriftEvidenceIds(scorecard);
  const actions: AgentReleaseContextDriftRemediationAction[] = [];
  const failedJudges = jsonNumber(scorecard.multiAgent, "failedContextDriftJudges") ?? 0;
  const staleVersions = jsonNumber(scorecard.multiAgent, "contextDriftStaleVersions") ?? 0;
  const violations = jsonNumber(scorecard.multiAgent, "contextDriftViolations") ?? 0;
  const failedComponents = jsonNumber(scorecard.multiAgent, "contextDriftFailedComponents") ?? 0;
  const failedComponentNames = jsonStringArray(scorecard.multiAgent, "contextDriftFailedComponentNames");
  const versions = jsonStringArray(scorecard.multiAgent, "contextDriftVersions");
  const fingerprints = jsonStringArray(scorecard.multiAgent, "contextDriftFingerprints");
  const maximumOmitted = jsonNumber(scorecard.multiAgent, "contextDriftMaximumOmitted");
  const maximumEstimatedTokens = jsonNumber(scorecard.multiAgent, "contextDriftMaximumEstimatedTokens");
  const maxOmitted = options.maxOmitted ?? 0;
  const tokenLimit = options.maxEstimatedTokens;
  const hasIdentityFailure = violations > 0 ||
    contextDriftHasFailedComponent(failedComponentNames, ["fingerprintEvidence", "contextIdentityPolicy"]) ||
    failedComponentNames.some((name) => name.startsWith("requiredContext"));
  const hasCoherenceFailure = contextDriftHasFailedComponent(failedComponentNames, [
    "contextVersionCoherence",
    "fingerprintCoherence"
  ]);
  const hasEvidenceFailure = contextDriftHasFailedComponent(failedComponentNames, ["contextVersionEvidence"]);
  const hasOmittedFailure = contextDriftHasFailedComponent(failedComponentNames, ["omittedBudget"]) ||
    (maximumOmitted !== undefined && maximumOmitted > maxOmitted);
  const hasTokenFailure = contextDriftHasFailedComponent(failedComponentNames, ["contextTokenBudget"]) ||
    (maximumEstimatedTokens !== undefined && tokenLimit !== undefined && maximumEstimatedTokens > tokenLimit);

  if (staleVersions > 0) {
    actions.push(contextDriftRemediationAction(scorecard, {
      action: "refresh_context_version",
      priority: "critical",
      summary: `${staleVersions} stale context version${staleVersions === 1 ? "" : "s"} require a fresh release context capture before promotion.`,
      evidenceIds,
      metadata: cleanObject({
        staleVersions,
        versions: versions.length > 0 ? versions : undefined,
        fingerprints: fingerprints.length > 0 ? fingerprints : undefined
      })
    }, actions.length));
  }
  if (hasIdentityFailure) {
    actions.push(contextDriftRemediationAction(scorecard, {
      action: "restore_context_identity",
      priority: "critical",
      summary: `${violations} context identity violation${violations === 1 ? "" : "s"} or required identity mismatch${violations === 0 ? "es" : ""} must be repaired against the approved context record.`,
      evidenceIds,
      metadata: cleanObject({
        violations,
        failedComponentNames: failedComponentNames.length > 0 ? failedComponentNames : undefined,
        versions: versions.length > 0 ? versions : undefined,
        fingerprints: fingerprints.length > 0 ? fingerprints : undefined
      })
    }, actions.length));
  }
  if (hasCoherenceFailure) {
    actions.push(contextDriftRemediationAction(scorecard, {
      action: "reconcile_context_versions",
      priority: "critical",
      summary: `Context drift observed ${versions.length} version id${versions.length === 1 ? "" : "s"} and ${fingerprints.length} fingerprint${fingerprints.length === 1 ? "" : "s"}; reconcile to one current release context lineage.`,
      evidenceIds,
      metadata: cleanObject({
        versions: versions.length > 0 ? versions : undefined,
        fingerprints: fingerprints.length > 0 ? fingerprints : undefined,
        failedComponentNames: failedComponentNames.length > 0 ? failedComponentNames : undefined
      })
    }, actions.length));
  }
  if (hasEvidenceFailure) {
    actions.push(contextDriftRemediationAction(scorecard, {
      action: "repair_context_recall_budget",
      priority: failedJudges > 0 ? "critical" : "warning",
      summary: "Context-version evidence is incomplete; repair retrieval, checkpointing, and recall policy before release promotion.",
      evidenceIds,
      metadata: cleanObject({
        evidenceRecords: jsonNumber(scorecard.multiAgent, "contextDriftEvidenceRecords"),
        failedComponentNames: failedComponentNames.length > 0 ? failedComponentNames : undefined
      })
    }, actions.length));
  }
  if (hasOmittedFailure) {
    actions.push(contextDriftRemediationAction(scorecard, {
      action: "expand_context_budget",
      priority: failedJudges > 0 ? "critical" : "warning",
      summary: `Context recall omitted ${maximumOmitted ?? 0} item${maximumOmitted === 1 ? "" : "s"} against a ${maxOmitted} item budget; expand or reprioritize the release context pack.`,
      evidenceIds,
      metadata: cleanObject({
        maximumOmitted,
        maxOmitted,
        failedComponentNames: failedComponentNames.length > 0 ? failedComponentNames : undefined
      })
    }, actions.length));
  }
  if (hasTokenFailure) {
    actions.push(contextDriftRemediationAction(scorecard, {
      action: "tighten_context_token_budget",
      priority: failedJudges > 0 ? "critical" : "warning",
      summary: `Context evidence reached ${maximumEstimatedTokens ?? 0} estimated token${maximumEstimatedTokens === 1 ? "" : "s"}${tokenLimit !== undefined ? ` against a ${tokenLimit} token budget` : ""}; trim low-utility memory and rerun drift gates.`,
      evidenceIds,
      metadata: cleanObject({
        maximumEstimatedTokens,
        maxEstimatedTokens: tokenLimit,
        failedComponentNames: failedComponentNames.length > 0 ? failedComponentNames : undefined
      })
    }, actions.length));
  }
  if (actions.length === 0 && (failedJudges > 0 || failedComponents > 0)) {
    actions.push(contextDriftRemediationAction(scorecard, {
      action: "review_context_drift",
      priority: failedJudges > 0 ? "critical" : "warning",
      summary: `${failedJudges} context drift judge${failedJudges === 1 ? "" : "s"} failed; inspect context-version evidence and update the release gate or context pack.`,
      evidenceIds,
      metadata: cleanObject({
        failedComponents,
        failedComponentNames: failedComponentNames.length > 0 ? failedComponentNames : undefined
      })
    }, actions.length));
  }

  return actions;
}

function contextDriftRemediationAction(
  scorecard: AgentReleaseScorecard,
  input: {
    readonly action: AgentReleaseContextDriftRemediationActionKind;
    readonly priority: AgentReleaseContextDriftRemediationActionPriority;
    readonly summary: string;
    readonly evidenceIds: readonly string[];
    readonly metadata?: JsonObject | undefined;
  },
  index: number
): AgentReleaseContextDriftRemediationAction {
  const commands = contextDriftRemediationCommands(input.action, scorecard);
  return cleanObject({
    id: `context_drift_action_${index + 1}_${slugReleaseId(input.action)}`,
    action: input.action,
    priority: input.priority,
    status: contextDriftRemediationActionStatus(input.priority),
    summary: input.summary,
    evidenceIds: [...input.evidenceIds],
    commands: commands.length > 0 ? commands : undefined,
    metadata: cleanObject({
      scorecardId: scorecard.id,
      contextDriftJudges: jsonNumber(scorecard.multiAgent, "contextDriftJudges"),
      failedContextDriftJudges: jsonNumber(scorecard.multiAgent, "failedContextDriftJudges"),
      averageContextDriftScore: jsonNumber(scorecard.multiAgent, "averageContextDriftScore"),
      minimumContextDriftScore: jsonNumber(scorecard.multiAgent, "minimumContextDriftScore"),
      ...(input.metadata ?? {})
    })
  }) as unknown as AgentReleaseContextDriftRemediationAction;
}

function contextDriftRemediationActionStatus(
  priority: AgentReleaseContextDriftRemediationActionPriority
): AgentReleaseContextDriftRemediationActionStatus {
  return priority === "critical" ? "blocked" : "planned";
}

function contextDriftEvidenceIds(scorecard: AgentReleaseScorecard): string[] {
  return uniqueStrings(jsonStringArray(scorecard.multiAgent, "contextDriftEvidenceIds"));
}

function contextDriftHasFailedComponent(
  failedComponentNames: readonly string[],
  candidates: readonly string[]
): boolean {
  const normalized = new Set(failedComponentNames.map((name) => name.toLowerCase()));
  return candidates.some((candidate) => normalized.has(candidate.toLowerCase()));
}

function contextDriftRemediationCommands(
  action: AgentReleaseContextDriftRemediationActionKind,
  scorecard: AgentReleaseScorecard
): string[] {
  switch (action) {
    case "refresh_context_version":
      return [
        "omega context capture --spec omega.agent.json --input \"<release-critical input>\" --source release --label context-refresh --rendered --json > context.current.json",
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --save-suite --eval-store .omega/evals.json --json > workflow.eval.json",
        "omega release create --workflow-eval-result workflow.eval.json --json"
      ];
    case "restore_context_identity":
      return [
        `omega context list --agent-id ${scorecard.agentId} --source runtime --limit 5 --json > context.candidates.json`,
        "omega context diff --from <driftedContextRecordId> --to <approvedContextRecordId> --json > context.diff.json",
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --eval-store .omega/evals.json --json > workflow.eval.json"
      ];
    case "reconcile_context_versions":
      return [
        `omega context list --agent-id ${scorecard.agentId} --limit 10 --json > context.lineage.json`,
        "omega context diff --from <previousContextRecordId> --to <currentContextRecordId> --json > context.diff.json",
        "omega workflow eval-compare <baselineWorkflowEvalRunId> <candidateWorkflowEvalRunId> --eval-store .omega/evals.json --fail-on-regression"
      ];
    case "expand_context_budget":
      return [
        "omega memory search --query \"<release-critical input>\" --limit 12 --json > context.memory.candidates.json",
        "omega context capture --spec omega.agent.json --input \"<release-critical input>\" --source release --rendered --json > context.current.json",
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --eval-store .omega/evals.json --json > workflow.eval.json"
      ];
    case "repair_context_recall_budget":
      return [
        "omega memory conflicts --strict --json > memory.conflicts.json",
        "omega context capture --spec omega.agent.json --input \"<release-critical input>\" --source release --rendered --json > context.current.json",
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --save-suite --eval-store .omega/evals.json --json > workflow.eval.json"
      ];
    case "tighten_context_token_budget":
      return [
        "omega context capture --spec omega.agent.json --input \"<release-critical input>\" --source release --json > context.compact.json",
        "omega workflow optimize --plan omega.workflow.optimize.json --json > workflow.optimization-result.json",
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --eval-store .omega/evals.json --json > workflow.eval.json"
      ];
    default:
      return [`omega release report ${scorecard.releaseId}`];
  }
}

function releaseSharedMemoryLeaseRemediationActions(
  scorecard: AgentReleaseScorecard
): AgentReleaseSharedMemoryLeaseRemediationAction[] {
  const leaseJudges = jsonNumber(scorecard.multiAgent, "sharedMemoryLeaseJudges") ?? 0;
  const evidenceIds = sharedMemoryLeaseEvidenceIds(scorecard);
  const requiredBlocked = releaseSharedMemoryLeaseRequiredBlocked(scorecard);
  const actions: AgentReleaseSharedMemoryLeaseRemediationAction[] = [];
  if (leaseJudges === 0) {
    if (requiredBlocked) {
      actions.push(sharedMemoryLeaseRemediationAction(scorecard, {
        action: "attach_shared_memory_lease_evidence",
        priority: "critical",
        summary: "Attach workflow eval evidence with `workflow.memory.shared_lease` before promotion; the release policy requires shared-memory lease proof.",
        evidenceIds,
        metadata: cleanObject({ requiredBlocked: true })
      }, actions.length));
    }
    return actions;
  }

  const failedJudges = jsonNumber(scorecard.multiAgent, "failedSharedMemoryLeaseJudges") ?? 0;
  const failedReviews = jsonNumber(scorecard.multiAgent, "failedSharedMemoryLeaseReviews") ?? 0;
  const warningReviews = jsonNumber(scorecard.multiAgent, "warningSharedMemoryLeaseReviews") ?? 0;
  const failedRefs = jsonNumber(scorecard.multiAgent, "sharedMemoryLeaseFailedRefs") ?? 0;
  const failedChecks = jsonNumber(scorecard.multiAgent, "sharedMemoryLeaseFailedChecks") ?? 0;
  const issueCount = jsonNumber(scorecard.multiAgent, "sharedMemoryLeaseIssueCount") ?? 0;
  const minimumScore = jsonNumber(scorecard.multiAgent, "minimumSharedMemoryLeaseScore");
  const issues = jsonStringArray(scorecard.multiAgent, "sharedMemoryLeaseIssues");
  const operations = jsonStringArray(scorecard.multiAgent, "sharedMemoryLeaseOperations");
  const leaseIds = jsonStringArray(scorecard.multiAgent, "sharedMemoryLeaseIds");
  const hasPermissionIssue = sharedMemoryLeaseIssueMatches(issues, ["permission", "permissions"]);
  const hasRefIssue = failedRefs > 0 || sharedMemoryLeaseIssueMatches(issues, [
    "known ref",
    "unknown",
    "not attached",
    "allowed scope",
    "denied",
    "ref"
  ]);
  const hasWritebackIssue = sharedMemoryLeaseIssueMatches(issues, ["read-only", "write_back", "write back", "writable"]) ||
    ((failedJudges > 0 || failedReviews > 0 || failedRefs > 0 || failedChecks > 0) &&
      (operations.includes("write") || operations.includes("write_back")));

  if (hasPermissionIssue || failedChecks > 0) {
    actions.push(sharedMemoryLeaseRemediationAction(scorecard, {
      action: "repair_shared_memory_lease_permissions",
      priority: failedJudges > 0 || failedReviews > 0 || failedChecks > 0 ? "critical" : "warning",
      summary: `${failedChecks} shared-memory lease check${failedChecks === 1 ? "" : "s"} failed; repair required lease permissions and rerun workflow eval evidence.`,
      evidenceIds,
      metadata: cleanObject({
        failedChecks,
        operations: operations.length > 0 ? operations : undefined,
        issues: issues.length > 0 ? issues.slice(0, 6) : undefined
      })
    }, actions.length));
  }
  if (hasRefIssue) {
    actions.push(sharedMemoryLeaseRemediationAction(scorecard, {
      action: "repair_shared_memory_lease_refs",
      priority: failedJudges > 0 || failedReviews > 0 || failedRefs > 0 ? "critical" : "warning",
      summary: `${failedRefs} shared-memory ref${failedRefs === 1 ? "" : "s"} failed lease policy; repair known refs, holder attachment, scope, or deny-list posture.`,
      evidenceIds,
      metadata: cleanObject({
        failedRefs,
        leaseIds: leaseIds.length > 0 ? leaseIds : undefined,
        issues: issues.length > 0 ? issues.slice(0, 6) : undefined
      })
    }, actions.length));
  }
  if (hasWritebackIssue) {
    actions.push(sharedMemoryLeaseRemediationAction(scorecard, {
      action: "repair_shared_memory_lease_writeback",
      priority: failedJudges > 0 || failedReviews > 0 ? "critical" : "warning",
      summary: "A shared-memory write-back lease touched read-only or unwritable memory; make the block writable by policy or route the mutation through governed memory apply.",
      evidenceIds,
      metadata: cleanObject({
        operations: operations.length > 0 ? operations : undefined,
        issues: issues.length > 0 ? issues.slice(0, 6) : undefined
      })
    }, actions.length));
  }
  if (failedJudges > 0 || failedReviews > 0) {
    actions.push(sharedMemoryLeaseRemediationAction(scorecard, {
      action: "rerun_shared_memory_lease_eval",
      priority: "critical",
      summary: `${failedJudges} shared-memory lease judge${failedJudges === 1 ? "" : "s"} and ${failedReviews} lease review${failedReviews === 1 ? "" : "s"} failed; rerun the workflow suite after permission/ref repair and attach fresh evidence.`,
      evidenceIds,
      metadata: cleanObject({
        failedJudges,
        failedReviews,
        leaseIds: leaseIds.length > 0 ? leaseIds : undefined
      })
    }, actions.length));
  }
  if (warningReviews > 0 || issueCount > 0 || (minimumScore !== undefined && minimumScore < 0.9)) {
    actions.push(sharedMemoryLeaseRemediationAction(scorecard, {
      action: "harden_shared_memory_lease_policy",
      priority: actions.some((action) => action.priority === "critical") ? "warning" : "info",
      summary: `${warningReviews} warning lease review${warningReviews === 1 ? "" : "s"} and ${issueCount} issue${issueCount === 1 ? "" : "s"} should be folded into shared-memory policy before promotion.`,
      evidenceIds,
      metadata: cleanObject({
        warningReviews,
        issueCount,
        minimumScore,
        operations: operations.length > 0 ? operations : undefined
      })
    }, actions.length));
  }
  if (actions.length === 0 && (failedJudges > 0 || failedReviews > 0 || failedRefs > 0 || failedChecks > 0)) {
    actions.push(sharedMemoryLeaseRemediationAction(scorecard, {
      action: "review_shared_memory_lease",
      priority: "critical",
      summary: "Review shared-memory lease evidence before promotion; failed lease posture was present but no specific repair bucket matched.",
      evidenceIds,
      metadata: cleanObject({
        failedJudges,
        failedReviews,
        failedRefs,
        failedChecks
      })
    }, actions.length));
  }
  return actions;
}

function sharedMemoryLeaseRemediationAction(
  scorecard: AgentReleaseScorecard,
  input: {
    readonly action: AgentReleaseSharedMemoryLeaseRemediationActionKind;
    readonly priority: AgentReleaseSharedMemoryLeaseRemediationActionPriority;
    readonly summary: string;
    readonly evidenceIds: readonly string[];
    readonly metadata?: JsonObject | undefined;
  },
  index: number
): AgentReleaseSharedMemoryLeaseRemediationAction {
  const commands = sharedMemoryLeaseRemediationCommands(input.action, scorecard);
  return cleanObject({
    id: `shared_memory_lease_action_${index + 1}_${slugReleaseId(input.action)}`,
    action: input.action,
    priority: input.priority,
    status: sharedMemoryLeaseRemediationActionStatus(input.priority),
    summary: input.summary,
    evidenceIds: [...input.evidenceIds],
    commands: commands.length > 0 ? commands : undefined,
    metadata: cleanObject({
      scorecardId: scorecard.id,
      sharedMemoryLeaseJudges: jsonNumber(scorecard.multiAgent, "sharedMemoryLeaseJudges"),
      failedSharedMemoryLeaseJudges: jsonNumber(scorecard.multiAgent, "failedSharedMemoryLeaseJudges"),
      failedSharedMemoryLeaseReviews: jsonNumber(scorecard.multiAgent, "failedSharedMemoryLeaseReviews"),
      sharedMemoryLeaseFailedRefs: jsonNumber(scorecard.multiAgent, "sharedMemoryLeaseFailedRefs"),
      sharedMemoryLeaseFailedChecks: jsonNumber(scorecard.multiAgent, "sharedMemoryLeaseFailedChecks"),
      ...(input.metadata ?? {})
    })
  }) as unknown as AgentReleaseSharedMemoryLeaseRemediationAction;
}

function sharedMemoryLeaseRemediationActionStatus(
  priority: AgentReleaseSharedMemoryLeaseRemediationActionPriority
): AgentReleaseSharedMemoryLeaseRemediationActionStatus {
  return priority === "critical" ? "blocked" : "planned";
}

function sharedMemoryLeaseEvidenceIds(scorecard: AgentReleaseScorecard): string[] {
  return uniqueStrings(jsonStringArray(scorecard.multiAgent, "sharedMemoryLeaseEvidenceIds"));
}

function releaseSharedMemoryLeaseRequiredBlocked(scorecard: AgentReleaseScorecard): boolean {
  return scorecard.blockers.some((blocker) =>
    blocker.kind === "eval" &&
    /shared-memory lease|shared memory lease/i.test(blocker.summary)
  );
}

function sharedMemoryLeaseIssueMatches(issues: readonly string[], needles: readonly string[]): boolean {
  const normalizedIssues = issues.map((issue) => issue.toLowerCase());
  return needles.some((needle) => normalizedIssues.some((issue) => issue.includes(needle.toLowerCase())));
}

function sharedMemoryLeaseRemediationCommands(
  action: AgentReleaseSharedMemoryLeaseRemediationActionKind,
  scorecard: AgentReleaseScorecard
): string[] {
  switch (action) {
    case "attach_shared_memory_lease_evidence":
      return [
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --save-suite --eval-store .omega/evals.json --json > workflow.eval.json",
        "omega release create --workflow-eval-result workflow.eval.json --policy '{\"requireWorkflowEvalPass\":true,\"requireSharedMemoryLeaseSafety\":true}' --json"
      ];
    case "repair_shared_memory_lease_permissions":
      return [
        "omega memory project --json > memory.projection.json",
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --eval-store .omega/evals.json --json > workflow.eval.json"
      ];
    case "repair_shared_memory_lease_refs":
      return [
        "omega memory block list --json > memory.blocks.json",
        "omega memory conflicts --json > memory.conflicts.json",
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --eval-store .omega/evals.json --json > workflow.eval.json"
      ];
    case "repair_shared_memory_lease_writeback":
      return [
        "omega memory block list --json > memory.blocks.json",
        "omega memory snapshot export --label before-lease-writeback --out memory.before-lease-writeback.json --json",
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --eval-store .omega/evals.json --json > workflow.eval.json"
      ];
    case "rerun_shared_memory_lease_eval":
      return [
        "omega workflow eval workflow.json --suite omega.workflow.eval.json --record-run --save-suite --eval-store .omega/evals.json --json > workflow.eval.json",
        `omega release report ${scorecard.releaseId} --json > release.scorecard.json`
      ];
    case "harden_shared_memory_lease_policy":
      return [
        "omega workflow adapt-communication --workflow-eval-result workflow.eval.json --profile-out communication.profile.json --json > communication.adapt.json",
        "omega workflow communication-policy save --adaptation communication.adapt.json --status promoted --json > communication.policy.json"
      ];
    default:
      return [`omega release report ${scorecard.releaseId}`];
  }
}

function releaseShipCockpitRouteDispatchRemediationActions(
  scorecard: AgentReleaseScorecard,
  options: AgentReleaseShipCockpitRouteDispatchRemediationPlanOptions = {}
): AgentReleaseShipCockpitRouteDispatchRemediationAction[] {
  const actions: AgentReleaseShipCockpitRouteDispatchRemediationAction[] = [];
  const evidenceIds = shipCockpitRouteDispatchEvidenceIds(scorecard);
  const dispatches = jsonNumber(scorecard.multiAgent, "shipCockpitRouteDispatches") ?? 0;
  const closed = jsonNumber(scorecard.multiAgent, "closedShipCockpitRouteDispatches") ?? 0;
  const escalated = jsonNumber(scorecard.multiAgent, "escalatedShipCockpitRouteDispatches") ?? 0;
  const blockers = jsonNumber(scorecard.multiAgent, "shipCockpitRouteDispatchBlockers") ?? 0;
  const averageClosureLatencyMs = jsonNumber(scorecard.multiAgent, "averageShipCockpitClosureLatencyMs");
  const targetClosureLatencyMs = options.targetClosureLatencyMs;
  const requiredBlocked = scorecard.blockers.some((blocker) => blocker.kind === "ship_cockpit_route_dispatch");
  const owners = jsonStringArray(scorecard.multiAgent, "shipCockpitRouteDispatchOwners");
  const actionKinds = jsonStringArray(scorecard.multiAgent, "shipCockpitRouteDispatchActions");

  if (dispatches === 0 && requiredBlocked) {
    actions.push(shipCockpitRouteDispatchRemediationAction(scorecard, {
      action: "attach_ship_cockpit_route_dispatch",
      priority: "critical",
      summary: "Attach a closed Ship cockpit route-dispatch receipt before promotion; the required release gate has no dispatch evidence.",
      evidenceIds,
      metadata: cleanObject({ requiredBlocked: true })
    }, actions.length));
  } else if (dispatches === 0) {
    return actions;
  }

  if (escalated > 0 || blockers > 0 || closed === 0) {
    actions.push(shipCockpitRouteDispatchRemediationAction(scorecard, {
      action: "repair_ship_cockpit_route_dispatch",
      priority: "critical",
      summary: `${escalated} escalated route dispatch${escalated === 1 ? "" : "es"} and ${blockers} blocker${blockers === 1 ? "" : "s"} must be repaired with a replacement closed receipt.`,
      evidenceIds,
      metadata: cleanObject({
        dispatches,
        closed,
        escalated,
        blockers,
        actions: actionKinds.length > 0 ? actionKinds : undefined,
        owners: owners.length > 0 ? owners : undefined
      })
    }, actions.length));
  }

  if (escalated > 0 || blockers > 0 || owners.length === 0) {
    actions.push(shipCockpitRouteDispatchRemediationAction(scorecard, {
      action: "reassign_ship_cockpit_route_owner",
      priority: escalated > 0 || blockers > 0 ? "critical" : "warning",
      summary: owners.length === 0
        ? "Route-dispatch evidence has no owning operator; assign an owner before promotion."
        : `Recheck route ownership for ${owners.join(", ")} and close the owning command with rollback context preserved.`,
      evidenceIds,
      metadata: cleanObject({
        owners: owners.length > 0 ? owners : undefined,
        escalated,
        blockers
      })
    }, actions.length));
  }

  if (targetClosureLatencyMs !== undefined &&
    averageClosureLatencyMs !== undefined &&
    averageClosureLatencyMs > targetClosureLatencyMs) {
    actions.push(shipCockpitRouteDispatchRemediationAction(scorecard, {
      action: "reduce_ship_cockpit_closure_latency",
      priority: "warning",
      summary: `Average route-dispatch closure latency ${averageClosureLatencyMs}ms exceeds the ${targetClosureLatencyMs}ms target; tighten owner routing and command closure loops.`,
      evidenceIds,
      metadata: cleanObject({
        averageClosureLatencyMs,
        targetClosureLatencyMs
      })
    }, actions.length));
  }

  if (actions.length > 0) {
    actions.push(shipCockpitRouteDispatchRemediationAction(scorecard, {
      action: "optimize_ship_cockpit_route_policy",
      priority: actions.some((action) => action.priority === "critical") ? "critical" : "warning",
      summary: "Feed route-dispatch posture into the optimization loop so repeated owner, blocker, and closure-latency failures update the cockpit route policy.",
      evidenceIds,
      metadata: cleanObject({
        protocol: OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_OPTIMIZATION_PROTOCOL,
        dispatches,
        closed,
        escalated,
        blockers,
        averageClosureLatencyMs,
        targetClosureLatencyMs,
        actions: actionKinds.length > 0 ? actionKinds : undefined,
        owners: owners.length > 0 ? owners : undefined
      })
    }, actions.length));
  }

  return actions;
}

function shipCockpitRouteDispatchRemediationAction(
  scorecard: AgentReleaseScorecard,
  input: {
    readonly action: AgentReleaseShipCockpitRouteDispatchRemediationActionKind;
    readonly priority: AgentReleaseShipCockpitRouteDispatchRemediationActionPriority;
    readonly summary: string;
    readonly evidenceIds: readonly string[];
    readonly metadata?: JsonObject | undefined;
  },
  index: number
): AgentReleaseShipCockpitRouteDispatchRemediationAction {
  const commands = shipCockpitRouteDispatchRemediationCommands(input.action, scorecard);
  return cleanObject({
    id: `ship_cockpit_route_dispatch_action_${index + 1}_${slugReleaseId(input.action)}`,
    action: input.action,
    priority: input.priority,
    status: shipCockpitRouteDispatchRemediationActionStatus(input.priority),
    summary: input.summary,
    evidenceIds: [...input.evidenceIds],
    commands: commands.length > 0 ? commands : undefined,
    metadata: cleanObject({
      scorecardId: scorecard.id,
      dispatches: jsonNumber(scorecard.multiAgent, "shipCockpitRouteDispatches"),
      closed: jsonNumber(scorecard.multiAgent, "closedShipCockpitRouteDispatches"),
      escalated: jsonNumber(scorecard.multiAgent, "escalatedShipCockpitRouteDispatches"),
      blockers: jsonNumber(scorecard.multiAgent, "shipCockpitRouteDispatchBlockers"),
      averageClosureLatencyMs: jsonNumber(scorecard.multiAgent, "averageShipCockpitClosureLatencyMs"),
      ...(input.metadata ?? {})
    })
  }) as unknown as AgentReleaseShipCockpitRouteDispatchRemediationAction;
}

function shipCockpitRouteDispatchRemediationActionStatus(
  priority: AgentReleaseShipCockpitRouteDispatchRemediationActionPriority
): AgentReleaseShipCockpitRouteDispatchRemediationActionStatus {
  return priority === "critical" ? "blocked" : "planned";
}

function shipCockpitRouteDispatchEvidenceIds(scorecard: AgentReleaseScorecard): string[] {
  return uniqueStrings(jsonStringArray(scorecard.multiAgent, "shipCockpitRouteDispatchEvidenceIds"));
}

function shipCockpitRouteDispatchRemediationCommands(
  action: AgentReleaseShipCockpitRouteDispatchRemediationActionKind,
  scorecard: AgentReleaseScorecard
): string[] {
  switch (action) {
    case "attach_ship_cockpit_route_dispatch":
      return [
        "omega release create --ship-cockpit-route-dispatch ship-cockpit-route-dispatch.json --require-ship-cockpit-route-dispatch --json",
        `omega release report ${scorecard.releaseId} --json > release.scorecard.json`
      ];
    case "repair_ship_cockpit_route_dispatch":
      return [
        "omega release alerts --alert-kind ship_cockpit_route_dispatch_regression --min-severity warning --json > ship-cockpit-route-dispatch.alerts.json",
        "omega release create --ship-cockpit-route-dispatch ship-cockpit-route-dispatch.repaired.json --require-ship-cockpit-route-dispatch --json"
      ];
    case "reassign_ship_cockpit_route_owner":
      return [
        `omega release report ${scorecard.releaseId} --json > release.scorecard.json`,
        "omega release create --ship-cockpit-route-dispatch ship-cockpit-route-dispatch.owner-reassigned.json --require-ship-cockpit-route-dispatch --json"
      ];
    case "reduce_ship_cockpit_closure_latency":
      return [
        "omega workflow optimize --plan ship-cockpit-route-dispatch.optimization.json --json > ship-cockpit-route-dispatch.optimization-result.json",
        "omega release create --ship-cockpit-route-dispatch ship-cockpit-route-dispatch.closed.json --workflow-optimization-result ship-cockpit-route-dispatch.optimization-result.json --json"
      ];
    case "optimize_ship_cockpit_route_policy":
      return [
        "omega workflow optimize --plan ship-cockpit-route-dispatch.optimization.json --json > ship-cockpit-route-dispatch.optimization-result.json",
        "omega workflow communication-policy evolve-protocol --workflow-optimization-result ship-cockpit-route-dispatch.optimization-result.json --protocol-id ship-cockpit-route-dispatch --status accepted --queue-learning-reviews --record"
      ];
    default:
      return [`omega release report ${scorecard.releaseId}`];
  }
}

function shipCockpitRouteDispatchOptimizationInput(
  scorecard: AgentReleaseScorecard,
  actions: readonly AgentReleaseShipCockpitRouteDispatchRemediationAction[],
  options: AgentReleaseShipCockpitRouteDispatchRemediationPlanOptions = {}
): JsonObject {
  const actionKinds = jsonStringArray(scorecard.multiAgent, "shipCockpitRouteDispatchActions");
  const owners = jsonStringArray(scorecard.multiAgent, "shipCockpitRouteDispatchOwners");
  const evidenceIds = shipCockpitRouteDispatchEvidenceIds(scorecard);
  const signals = cleanObject({
    dispatches: jsonNumber(scorecard.multiAgent, "shipCockpitRouteDispatches") ?? 0,
    closed: jsonNumber(scorecard.multiAgent, "closedShipCockpitRouteDispatches") ?? 0,
    escalated: jsonNumber(scorecard.multiAgent, "escalatedShipCockpitRouteDispatches") ?? 0,
    blockers: jsonNumber(scorecard.multiAgent, "shipCockpitRouteDispatchBlockers") ?? 0,
    averageClosureLatencyMs: jsonNumber(scorecard.multiAgent, "averageShipCockpitClosureLatencyMs"),
    targetClosureLatencyMs: options.targetClosureLatencyMs,
    actions: actionKinds.length > 0 ? actionKinds : undefined,
    owners: owners.length > 0 ? owners : undefined,
    evidenceIds: evidenceIds.length > 0 ? evidenceIds : undefined,
    remediationActions: actions.map((action) => action.action)
  });
  return cleanObject({
    protocol: OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_OPTIMIZATION_PROTOCOL,
    releaseId: scorecard.releaseId,
    agentId: scorecard.agentId,
    environment: scorecard.environment,
    scorecardId: scorecard.id,
    scorecardFingerprint: scorecard.fingerprint,
    target: "ship_cockpit_route_dispatch",
    optimizationObjective: "minimize escalations, blockers, closure latency, and owner churn while preserving rollback context",
    requiredReceiptProtocol: "omega-evidence-proof/v0",
    requiredReceiptSubjectKind: "ship_cockpit_route_dispatch",
    requiredChecks: ["route_allowed", "owning_command_closed", "rollback_context_preserved"],
    signals: Object.keys(signals).length,
    signalValues: signals
  });
}

function releaseA2ATrustRemediationActions(scorecard: AgentReleaseScorecard): AgentReleaseA2ATrustRemediationAction[] {
  const recommendations = jsonObjectArray(scorecard.a2aTrust, "recommendations");
  const fallbackRecommendations = recommendations.length > 0 || jsonBoolean(scorecard.a2aTrust, "ready") === true
    ? recommendations
    : [a2aTrustRecommendation(
      a2aTrustRemediationActionName(jsonString(scorecard.a2aTrust, "nextAction")),
      "warning",
      "Review agent-to-agent trust dispatch evidence before promotion."
    )];
  return fallbackRecommendations.map((recommendation, index) =>
    a2aTrustRemediationAction(scorecard, recommendation, index)
  );
}

function a2aTrustRemediationAction(
  scorecard: AgentReleaseScorecard,
  recommendation: JsonObject,
  index: number
): AgentReleaseA2ATrustRemediationAction {
  const action = a2aTrustRemediationActionName(jsonString(recommendation, "action"));
  const priority = a2aTrustRemediationPriority(jsonString(recommendation, "priority"));
  const evidenceIds = jsonStringArray(recommendation, "evidenceIds");
  const commands = a2aTrustRemediationCommands(action, scorecard);
  return cleanObject({
    id: `a2a_trust_action_${index + 1}_${slugReleaseId(action)}`,
    action,
    priority,
    status: a2aTrustRemediationActionStatus(priority),
    summary: jsonString(recommendation, "summary") ?? a2aTrustRemediationActionSummary(action),
    evidenceIds,
    commands: commands.length > 0 ? commands : undefined,
    metadata: cleanObject({
      scorecardId: scorecard.id,
      trustStatus: jsonString(scorecard.a2aTrust, "status"),
      criticalRecords: jsonNumber(scorecard.a2aTrust, "criticalRecords"),
      failedRecords: jsonNumber(scorecard.a2aTrust, "failedRecords"),
      skippedRecords: jsonNumber(scorecard.a2aTrust, "skippedRecords")
    })
  }) as unknown as AgentReleaseA2ATrustRemediationAction;
}

function a2aTrustRemediationActionName(value: string | undefined): AgentReleaseA2ATrustRemediationActionKind {
  const action = value?.trim();
  if (action === "ready") {
    return "review_a2a_trust_dispatch";
  }
  return action ? action as AgentReleaseA2ATrustRemediationActionKind : "review_a2a_trust_dispatch";
}

function a2aTrustRemediationPriority(value: string | undefined): AgentReleaseA2ATrustRemediationActionPriority {
  switch (value) {
    case "critical":
    case "warning":
    case "info":
      return value;
    default:
      return "warning";
  }
}

function a2aTrustRemediationActionStatus(
  priority: AgentReleaseA2ATrustRemediationActionPriority
): AgentReleaseA2ATrustRemediationActionStatus {
  return priority === "critical" ? "blocked" : "planned";
}

function a2aTrustRemediationActionSummary(action: AgentReleaseA2ATrustRemediationActionKind): string {
  switch (action) {
    case "attach_a2a_trust_dispatch":
      return "Attach trust dispatch evidence from peer-card rotation checks before promotion.";
    case "repair_a2a_trust_dispatch":
      return "Repair failed or skipped trust dispatch attempts, then attach a fresh dispatch receipt.";
    case "remediate_a2a_trust_rotation":
      return "Complete peer trust rotation remediation, rerun trust checks, and attach recovered evidence.";
    case "refresh_a2a_trust_recovery":
      return "Rerun trust recovery rehearsal inside the freshness window before promotion.";
    case "reconcile_a2a_trust_recovery_drift":
      return "Rerun trust dispatch, recovery, and rehearsal from the same release state before promotion.";
    case "review_a2a_trust_recovery_rollback":
      return "Replace rolled-back trust recovery evidence before promotion.";
    default:
      return "Review agent-to-agent trust dispatch evidence before promotion.";
  }
}

function a2aTrustRemediationCommands(
  action: AgentReleaseA2ATrustRemediationActionKind,
  scorecard: AgentReleaseScorecard
): string[] {
  switch (action) {
    case "attach_a2a_trust_dispatch":
      return [
        `omega a2a verify-card --card <peer-card-url> --signature-rotation-alert-release-id ${scorecard.releaseId} --signature-rotation-alert-agent-id ${scorecard.agentId} --signature-rotation-alert-plan a2a-trust.alerts.json --signature-rotation-alert-sink file:a2a-trust.alerts.jsonl --signature-rotation-alert-dispatch --json > a2a-trust.dispatch.json`,
        "omega release create --a2a-trust-dispatch a2a-trust.dispatch.json --require-a2a-trust-ready"
      ];
    case "repair_a2a_trust_dispatch":
      return [
        `omega a2a verify-card --card <peer-card-url> --signature-rotation-alert-release-id ${scorecard.releaseId} --signature-rotation-alert-agent-id ${scorecard.agentId} --signature-rotation-alert-plan a2a-trust.alerts.json --signature-rotation-alert-sink file:a2a-trust.alerts.jsonl --signature-rotation-alert-execute --signature-rotation-alert-dispatch --json > a2a-trust.dispatch.json`,
        "omega release create --a2a-trust-dispatch a2a-trust.dispatch.json --require-a2a-trust-ready"
      ];
    case "remediate_a2a_trust_rotation":
      return [
        `omega a2a verify-card --card <peer-card-url> --signature-min-active-keys 2 --signature-rotation-alert-release-id ${scorecard.releaseId} --signature-rotation-alert-agent-id ${scorecard.agentId} --signature-rotation-alert-plan a2a-trust.alerts.json --signature-rotation-alert-sink file:a2a-trust.alerts.jsonl --signature-rotation-alert-execute --signature-rotation-alert-dispatch --json > a2a-trust.dispatch.json`,
        "omega release create --a2a-trust-dispatch a2a-trust.dispatch.json --require-a2a-trust-ready"
      ];
    case "refresh_a2a_trust_recovery":
      return [
        "omega release a2a-trust-recovery-rehearse <recoveryId> --recovered-a2a-trust-dispatch a2a-trust.dispatch.json --out a2a-trust.rehearsal.json --json",
        "omega release create --a2a-trust-dispatch a2a-trust.dispatch.json --a2a-trust-recovery a2a-trust.recovery.json --a2a-trust-recovery-rehearsal a2a-trust.rehearsal.json --require-a2a-trust-recovery-freshness"
      ];
    case "reconcile_a2a_trust_recovery_drift":
      return [
        `omega a2a verify-card --card <peer-card-url> --signature-rotation-alert-release-id ${scorecard.releaseId} --signature-rotation-alert-agent-id ${scorecard.agentId} --signature-rotation-alert-execute --signature-rotation-alert-dispatch --json > a2a-trust.dispatch.json`,
        `omega release a2a-trust-remediation ${scorecard.releaseId} --recovered-a2a-trust-dispatch a2a-trust.dispatch.json --execute --approved --approved-by <owner> --out a2a-trust.recovery.json --json`,
        "omega release a2a-trust-recovery-rehearse <recoveryId> --recovered-a2a-trust-dispatch a2a-trust.dispatch.json --out a2a-trust.rehearsal.json --json",
        "omega release create --a2a-trust-dispatch a2a-trust.dispatch.json --a2a-trust-recovery a2a-trust.recovery.json --a2a-trust-recovery-rehearsal a2a-trust.rehearsal.json --require-a2a-trust-recovery-no-drift"
      ];
    case "review_a2a_trust_recovery_rollback":
      return [
        "omega release a2a-trust-recoveries --status rolled_back --json",
        `omega release a2a-trust-remediation ${scorecard.releaseId} --recovered-a2a-trust-dispatch a2a-trust.dispatch.json --execute --approved --approved-by <owner> --out a2a-trust.recovery.json --json`,
        "omega release a2a-trust-recovery-rehearse <recoveryId> --recovered-a2a-trust-dispatch a2a-trust.dispatch.json --out a2a-trust.rehearsal.json --json"
      ];
    default:
      return [`omega release report ${scorecard.releaseId}`];
  }
}

function a2aTrustRemediationRecoveryApproval(
  options: AgentReleaseA2ATrustRemediationRecoveryOptions,
  generatedAt: string
): AgentReleaseA2ATrustRemediationRecoveryApproval | undefined {
  if (options.approved !== true) {
    return undefined;
  }
  const approvedBy = options.approvedBy ?? options.actor;
  if (approvedBy === undefined || approvedBy.trim().length === 0) {
    return undefined;
  }
  const id = options.approvalId ?? `a2a_trust_recovery_approval_${stableFingerprint(cleanObject({
    approvedBy,
    generatedAt,
    summary: options.approvalSummary
  })).slice(0, 12)}`;
  return cleanObject({
    id,
    approvedBy,
    approvedAt: options.approvedAt ?? generatedAt,
    summary: options.approvalSummary,
    metadata: options.approvalMetadata
  }) as unknown as AgentReleaseA2ATrustRemediationRecoveryApproval;
}

function a2aTrustRemediationRecoveryStatus(
  plan: AgentReleaseA2ATrustRemediationPlan,
  mode: AgentReleaseA2ATrustRemediationRecoveryMode,
  recoveredEvidence: readonly AgentReleaseEvidence[],
  approval: AgentReleaseA2ATrustRemediationRecoveryApproval | undefined
): AgentReleaseA2ATrustRemediationRecoveryStatus {
  if (plan.ready) {
    return "ready";
  }
  if (mode === "dry_run") {
    return "dry_run";
  }
  if (approval === undefined) {
    return "pending_approval";
  }
  if (recoveredEvidence.length === 0) {
    return "pending_evidence";
  }
  if (recoveredEvidence.some((evidence) => evidence.passed === false)) {
    return "blocked";
  }
  return "ready";
}

function a2aTrustRemediationRecoveryActions(
  plan: AgentReleaseA2ATrustRemediationPlan,
  status: AgentReleaseA2ATrustRemediationRecoveryStatus,
  recoveredEvidenceIds: readonly string[],
  failedRecoveredEvidenceIds: readonly string[]
): AgentReleaseA2ATrustRemediationRecoveryAction[] {
  if (plan.ready) {
    return [];
  }
  return plan.actions.map((action, index) => cleanObject({
    id: `a2a_trust_recovery_action_${index + 1}_${slugReleaseId(action.action)}`,
    planActionId: action.id,
    action: action.action,
    status: a2aTrustRemediationRecoveryActionStatus(status),
    summary: a2aTrustRemediationRecoveryActionSummary(action, status),
    evidenceIds: [...action.evidenceIds],
    recoveredEvidenceIds: failedRecoveredEvidenceIds.length > 0 ? [...failedRecoveredEvidenceIds] : [...recoveredEvidenceIds]
  }) as unknown as AgentReleaseA2ATrustRemediationRecoveryAction);
}

function a2aTrustRemediationRecoveryActionStatus(
  status: AgentReleaseA2ATrustRemediationRecoveryStatus
): AgentReleaseA2ATrustRemediationRecoveryActionStatus {
  switch (status) {
    case "ready":
      return "completed";
    case "pending_approval":
      return "pending_approval";
    case "pending_evidence":
      return "pending_evidence";
    case "blocked":
      return "blocked";
    case "dry_run":
      return "dry_run";
    case "rolled_back":
      return "rolled_back";
  }
}

function a2aTrustRemediationRecoveryActionSummary(
  action: AgentReleaseA2ATrustRemediationAction,
  status: AgentReleaseA2ATrustRemediationRecoveryStatus
): string {
  switch (status) {
    case "ready":
      return `Recovered evidence attached for ${action.action}.`;
    case "pending_approval":
      return `Approval is required before applying ${action.action}.`;
    case "pending_evidence":
      return `Recovered trust dispatch evidence is required before applying ${action.action}.`;
    case "blocked":
      return `Recovered evidence still fails trust readiness for ${action.action}.`;
    case "dry_run":
      return `Would apply recovery action ${action.action}.`;
    case "rolled_back":
      return `Rolled back recovered trust evidence for ${action.action}.`;
  }
}

function a2aTrustRemediationRecoverySummary(
  plan: AgentReleaseA2ATrustRemediationPlan,
  status: AgentReleaseA2ATrustRemediationRecoveryStatus,
  recoveredEvidenceCount: number,
  failedRecoveredEvidenceCount: number
): string {
  if (plan.ready) {
    return `Agent-to-agent trust is already release-ready for ${plan.releaseId}.`;
  }
  switch (status) {
    case "ready":
      return `Agent-to-agent trust recovery is ready for ${plan.releaseId} with ${recoveredEvidenceCount} recovered evidence item${recoveredEvidenceCount === 1 ? "" : "s"}.`;
    case "pending_approval":
      return `Agent-to-agent trust recovery for ${plan.releaseId} requires approval before applying ${plan.actions.length} action${plan.actions.length === 1 ? "" : "s"}.`;
    case "pending_evidence":
      return `Agent-to-agent trust recovery for ${plan.releaseId} requires recovered dispatch evidence before release reattachment.`;
    case "blocked":
      return `Agent-to-agent trust recovery for ${plan.releaseId} is blocked by ${failedRecoveredEvidenceCount} failed recovered evidence item${failedRecoveredEvidenceCount === 1 ? "" : "s"}.`;
    case "dry_run":
      return `Agent-to-agent trust recovery dry run for ${plan.releaseId} has ${plan.actions.length} planned action${plan.actions.length === 1 ? "" : "s"}.`;
    case "rolled_back":
      return `Agent-to-agent trust recovery for ${plan.releaseId} has been rolled back.`;
  }
}

function a2aTrustRemediationRecoveryRehearsalChecks(
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  options: AgentReleaseA2ATrustRemediationRecoveryRehearsalOptions
): AgentReleaseA2ATrustRemediationRecoveryRehearsalCheck[] {
  const requireApproval = options.requireApproval !== false;
  const requireRecoveredEvidence = options.requireRecoveredEvidence !== false;
  const checks: AgentReleaseA2ATrustRemediationRecoveryRehearsalCheck[] = [];

  checks.push(a2aTrustRecoveryRehearsalCheck(
    "recovery_record",
    isA2ATrustRemediationRecovery(recovery) ? "passed" : "failed",
    isA2ATrustRemediationRecovery(recovery)
      ? `Recovery receipt ${recovery.id} is structurally readable.`
      : "Recovery receipt is missing required recovery fields.",
    {
      recoveryId: recovery.id,
      planId: recovery.planId,
      reason: isA2ATrustRemediationRecovery(recovery) ? "record_readable" : "missing_recovery"
    }
  ));

  checks.push(a2aTrustRecoveryRehearsalCheck(
    "recovery_status",
    recovery.ready && recovery.status === "ready" ? "passed" : "failed",
    recovery.ready && recovery.status === "ready"
      ? "Recovery receipt is marked ready for release reattachment."
      : `Recovery receipt is not ready; current status is ${recovery.status}.`,
    {
      status: recovery.status,
      ready: recovery.ready,
      reason: recovery.status === "dry_run" ? "dry_run" : "not_ready"
    }
  ));

  if (requireApproval) {
    checks.push(a2aTrustRecoveryRehearsalCheck(
      "approval",
      recovery.approval !== undefined ? "passed" : "failed",
      recovery.approval !== undefined
        ? `Approval ${recovery.approval.id} is attached to the recovery receipt.`
        : "Approval is required before this recovery can rehearse as restorable.",
      cleanObject({
        approvalId: recovery.approval?.id,
        approvedBy: recovery.approval?.approvedBy,
        reason: recovery.approval === undefined ? "pending_approval" : "approval_attached"
      })
    ));
  } else if (recovery.approval === undefined) {
    checks.push(a2aTrustRecoveryRehearsalCheck(
      "approval",
      "warning",
      "Approval check was relaxed for this rehearsal.",
      { reason: "approval_relaxed" }
    ));
  }

  const hasRecoveredEvidence = recovery.recoveredEvidenceIds.length > 0;
  const hasFailedRecoveredEvidence = recovery.failedRecoveredEvidenceIds.length > 0;
  if (!hasRecoveredEvidence && requireRecoveredEvidence) {
    checks.push(a2aTrustRecoveryRehearsalCheck(
      "recovered_evidence",
      "failed",
      "Recovered trust evidence is required before this recovery can rehearse as restorable.",
      {
        reason: "pending_evidence",
        recoveredEvidenceIds: [...recovery.recoveredEvidenceIds]
      }
    ));
  } else if (hasFailedRecoveredEvidence) {
    checks.push(a2aTrustRecoveryRehearsalCheck(
      "recovered_evidence",
      "failed",
      `${recovery.failedRecoveredEvidenceIds.length} recovered evidence item${recovery.failedRecoveredEvidenceIds.length === 1 ? "" : "s"} still fail trust readiness.`,
      {
        reason: "evidence_failed",
        failedRecoveredEvidenceIds: [...recovery.failedRecoveredEvidenceIds]
      },
      recovery.failedRecoveredEvidenceIds
    ));
  } else if (hasRecoveredEvidence) {
    checks.push(a2aTrustRecoveryRehearsalCheck(
      "recovered_evidence",
      "passed",
      `${recovery.recoveredEvidenceIds.length} recovered evidence item${recovery.recoveredEvidenceIds.length === 1 ? "" : "s"} are attached to the recovery receipt.`,
      {
        reason: "evidence_attached",
        recoveredEvidenceIds: [...recovery.recoveredEvidenceIds]
      },
      recovery.recoveredEvidenceIds
    ));
  } else {
    checks.push(a2aTrustRecoveryRehearsalCheck(
      "recovered_evidence",
      "warning",
      "Recovered evidence check was relaxed for this rehearsal.",
      { reason: "evidence_relaxed" }
    ));
  }

  checks.push(a2aTrustRemediationRecoveryRehearsalDispatchCheck(recovery, options));
  checks.push(a2aTrustRemediationRecoveryRehearsalActionCheck(recovery));
  return checks;
}

function a2aTrustRemediationRecoveryRehearsalDispatchCheck(
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  options: AgentReleaseA2ATrustRemediationRecoveryRehearsalOptions
): AgentReleaseA2ATrustRemediationRecoveryRehearsalCheck {
  const requireRecoveredEvidence = options.requireRecoveredEvidence !== false;
  const recoveredDispatches = options.recoveredDispatches;
  if (recoveredDispatches === undefined || recoveredDispatches.length === 0) {
    if (recovery.recoveredEvidenceIds.length === 0 || !requireRecoveredEvidence) {
      return a2aTrustRecoveryRehearsalCheck(
        "recovered_dispatches",
        "warning",
        "No live recovered dispatches were supplied; rehearsal used the stored receipt only.",
        {
          reason: "live_dispatches_missing",
          recoveredEvidenceIds: [...recovery.recoveredEvidenceIds]
        },
        recovery.recoveredEvidenceIds
      );
    }
    return a2aTrustRecoveryRehearsalCheck(
      "recovered_dispatches",
      "failed",
      "Recovered dispatch evidence must be supplied again to prove the stored receipt is still restorable.",
      {
        reason: "pending_evidence",
        missingEvidenceIds: [...recovery.recoveredEvidenceIds]
      },
      recovery.recoveredEvidenceIds
    );
  }

  const recoveredEvidence = recoveredDispatches.map(a2aTrustDispatchEvidence);
  const evidenceById = new Map(recoveredEvidence.map((evidence) => [evidence.id, evidence]));
  const missingEvidenceIds = recovery.recoveredEvidenceIds.filter((id) => !evidenceById.has(id));
  if (missingEvidenceIds.length > 0) {
    return a2aTrustRecoveryRehearsalCheck(
      "recovered_dispatches",
      "failed",
      `${missingEvidenceIds.length} recovered evidence item${missingEvidenceIds.length === 1 ? "" : "s"} were not reproduced by the supplied dispatches.`,
      {
        reason: "pending_evidence",
        missingEvidenceIds,
        suppliedEvidenceIds: recoveredEvidence.map((evidence) => evidence.id)
      },
      missingEvidenceIds
    );
  }

  const failedEvidenceIds = recovery.recoveredEvidenceIds.filter((id) => evidenceById.get(id)?.passed === false);
  if (failedEvidenceIds.length > 0) {
    return a2aTrustRecoveryRehearsalCheck(
      "recovered_dispatches",
      "failed",
      `${failedEvidenceIds.length} reproduced dispatch evidence item${failedEvidenceIds.length === 1 ? "" : "s"} still fail trust readiness.`,
      {
        reason: "evidence_failed",
        failedEvidenceIds,
        suppliedEvidenceIds: recoveredEvidence.map((evidence) => evidence.id)
      },
      failedEvidenceIds
    );
  }

  return a2aTrustRecoveryRehearsalCheck(
    "recovered_dispatches",
    "passed",
    `${recovery.recoveredEvidenceIds.length} recovered evidence item${recovery.recoveredEvidenceIds.length === 1 ? "" : "s"} were reproduced by supplied dispatches.`,
    {
      reason: "live_dispatches_reproduced",
      suppliedDispatchIds: recoveredDispatches.map((dispatch) => dispatch.id),
      suppliedEvidenceIds: recoveredEvidence.map((evidence) => evidence.id)
    },
    recovery.recoveredEvidenceIds
  );
}

function a2aTrustRemediationRecoveryRehearsalActionCheck(
  recovery: AgentReleaseA2ATrustRemediationRecovery
): AgentReleaseA2ATrustRemediationRecoveryRehearsalCheck {
  const incompleteActions = recovery.actions.filter((action) => action.status !== "completed" && action.status !== "skipped");
  if (incompleteActions.length > 0) {
    return a2aTrustRecoveryRehearsalCheck(
      "action_completion",
      "failed",
      `${incompleteActions.length} recovery action${incompleteActions.length === 1 ? "" : "s"} are not completed.`,
      {
        reason: "actions_incomplete",
        incompleteActionIds: incompleteActions.map((action) => action.id),
        incompleteActionStatuses: incompleteActions.map((action) => action.status)
      },
      incompleteActions.flatMap((action) => [...action.recoveredEvidenceIds])
    );
  }
  return a2aTrustRecoveryRehearsalCheck(
    "action_completion",
    "passed",
    recovery.actions.length === 0
      ? "No recovery actions were required for this receipt."
      : `${recovery.actions.length} recovery action${recovery.actions.length === 1 ? "" : "s"} are complete.`,
    {
      reason: "actions_complete",
      actionIds: recovery.actions.map((action) => action.id)
    },
    recovery.actions.flatMap((action) => [...action.recoveredEvidenceIds])
  );
}

function a2aTrustRecoveryRehearsalCheck(
  id: string,
  status: AgentReleaseA2ATrustRemediationRecoveryRehearsalCheckStatus,
  summary: string,
  metadata?: JsonObject,
  evidenceIds: readonly string[] = []
): AgentReleaseA2ATrustRemediationRecoveryRehearsalCheck {
  return cleanObject({
    id,
    status,
    summary,
    evidenceIds: evidenceIds.length > 0 ? [...uniqueStrings(evidenceIds)] : undefined,
    metadata
  }) as unknown as AgentReleaseA2ATrustRemediationRecoveryRehearsalCheck;
}

function a2aTrustRemediationRecoveryRehearsalStatus(
  checks: readonly AgentReleaseA2ATrustRemediationRecoveryRehearsalCheck[]
): AgentReleaseA2ATrustRemediationRecoveryRehearsalStatus {
  const failed = checks.filter((check) => check.status === "failed");
  if (failed.length === 0) {
    return "restorable";
  }
  if (failed.some((check) => check.metadata?.reason === "missing_recovery")) {
    return "missing_recovery";
  }
  if (failed.some((check) => check.metadata?.reason === "pending_approval")) {
    return "pending_approval";
  }
  if (failed.some((check) => check.metadata?.reason === "pending_evidence")) {
    return "pending_evidence";
  }
  if (failed.some((check) => check.metadata?.reason === "evidence_failed")) {
    return "evidence_failed";
  }
  return "blocked";
}

function a2aTrustRemediationRecoveryRehearsalSummary(
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  status: AgentReleaseA2ATrustRemediationRecoveryRehearsalStatus,
  checks: readonly AgentReleaseA2ATrustRemediationRecoveryRehearsalCheck[]
): string {
  const failed = checks.filter((check) => check.status === "failed").length;
  const warnings = checks.filter((check) => check.status === "warning").length;
  if (status === "restorable") {
    return `Agent-to-agent trust recovery ${recovery.id} is restorable with ${checks.length} rehearsal check${checks.length === 1 ? "" : "s"} passed.`;
  }
  switch (status) {
    case "pending_approval":
      return `Agent-to-agent trust recovery ${recovery.id} needs approval before it can rehearse as restorable.`;
    case "pending_evidence":
      return `Agent-to-agent trust recovery ${recovery.id} needs reproduced recovered dispatch evidence before it can rehearse as restorable.`;
    case "evidence_failed":
      return `Agent-to-agent trust recovery ${recovery.id} reproduced failed trust evidence during rehearsal.`;
    case "missing_recovery":
      return `Agent-to-agent trust recovery ${recovery.id} could not be read as a complete recovery receipt.`;
    case "blocked":
      return `Agent-to-agent trust recovery ${recovery.id} is blocked by ${failed} failed rehearsal check${failed === 1 ? "" : "s"} and ${warnings} warning${warnings === 1 ? "" : "s"}.`;
  }
}

function a2aTrustRecoveryRollbackSelectedActions(
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  actionIds: readonly string[] | undefined
): AgentReleaseA2ATrustRemediationRecoveryAction[] {
  if (actionIds === undefined || actionIds.length === 0) {
    return [...recovery.actions];
  }
  const selected = new Set(actionIds);
  return recovery.actions.filter((action) => selected.has(action.id) || selected.has(action.planActionId) || selected.has(action.action));
}

function a2aTrustRecoveryRollbackRehearsalChecks(
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  recoveryRehearsal: AgentReleaseA2ATrustRemediationRecoveryRehearsal | undefined,
  selectedActions: readonly AgentReleaseA2ATrustRemediationRecoveryAction[],
  options: AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalOptions
): AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalCheck[] {
  const requireRestorableRecoveryRehearsal = options.requireRestorableRecoveryRehearsal !== false;
  const selectedActionIds = new Set(selectedActions.map((action) => action.id));
  const missingActionIds = (options.actionIds ?? []).filter((id) =>
    !recovery.actions.some((action) => action.id === id || action.planActionId === id || action.action === id)
  );
  const checks: AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalCheck[] = [];

  checks.push(a2aTrustRecoveryRollbackCheck(
    "recovery_record",
    isA2ATrustRemediationRecovery(recovery) ? "passed" : "failed",
    true,
    isA2ATrustRemediationRecovery(recovery)
      ? `Recovery receipt ${recovery.id} is structurally readable.`
      : "Recovery receipt is missing required recovery fields.",
    { reason: isA2ATrustRemediationRecovery(recovery) ? "record_readable" : "missing_recovery" }
  ));

  checks.push(a2aTrustRecoveryRollbackCheck(
    "recovery_status",
    recovery.status === "rolled_back" ? "warning" : recovery.ready && recovery.status === "ready" ? "passed" : "failed",
    true,
    recovery.status === "rolled_back"
      ? `Recovery receipt ${recovery.id} has already been rolled back.`
      : recovery.ready && recovery.status === "ready"
        ? "Recovery receipt is ready and can be rolled back with approval."
        : `Recovery receipt is not ready to roll back; current status is ${recovery.status}.`,
    {
      reason: recovery.status === "rolled_back"
        ? "already_rolled_back"
        : recovery.ready && recovery.status === "ready" ? "ready" : "recovery_not_ready",
      status: recovery.status,
      ready: recovery.ready
    }
  ));

  checks.push(a2aTrustRecoveryRollbackRehearsalProofCheck(
    recovery,
    recoveryRehearsal,
    requireRestorableRecoveryRehearsal
  ));

  if (missingActionIds.length > 0) {
    checks.push(a2aTrustRecoveryRollbackCheck(
      "rollback_actions",
      "failed",
      true,
      `${missingActionIds.length} requested recovery rollback action${missingActionIds.length === 1 ? "" : "s"} were not found.`,
      { reason: "actions_missing", missingActionIds }
    ));
  } else if (selectedActions.length === 0) {
    checks.push(a2aTrustRecoveryRollbackCheck(
      "rollback_actions",
      "warning",
      false,
      "No recovery actions were selected for rollback.",
      { reason: "actions_empty" }
    ));
  } else {
    const incompleteActions = selectedActions.filter((action) => action.status !== "completed");
    checks.push(a2aTrustRecoveryRollbackCheck(
      "rollback_actions",
      incompleteActions.length > 0 ? "failed" : "passed",
      true,
      incompleteActions.length > 0
        ? `${incompleteActions.length} selected recovery action${incompleteActions.length === 1 ? "" : "s"} are not completed.`
        : `${selectedActions.length} completed recovery action${selectedActions.length === 1 ? "" : "s"} can be rolled back.`,
      {
        reason: incompleteActions.length > 0 ? "actions_incomplete" : "actions_ready",
        actionIds: selectedActions.map((action) => action.id),
        incompleteActionIds: incompleteActions.map((action) => action.id)
      },
      selectedActions.flatMap((action) => [...action.recoveredEvidenceIds, ...action.evidenceIds])
    ));
  }

  const baselineEvidenceIds = uniqueStrings(
    recovery.actions
      .filter((action) => selectedActionIds.has(action.id))
      .flatMap((action) => [...action.evidenceIds])
  );
  checks.push(a2aTrustRecoveryRollbackCheck(
    "baseline_evidence",
    baselineEvidenceIds.length > 0 ? "passed" : "warning",
    false,
    baselineEvidenceIds.length > 0
      ? `${baselineEvidenceIds.length} baseline trust evidence item${baselineEvidenceIds.length === 1 ? "" : "s"} can be restored as the previous release posture.`
      : "No baseline trust evidence ids are attached to the selected recovery actions.",
    {
      reason: baselineEvidenceIds.length > 0 ? "baseline_evidence_attached" : "baseline_evidence_missing",
      baselineEvidenceIds
    },
    baselineEvidenceIds
  ));

  return checks;
}

function a2aTrustRecoveryRollbackRehearsalProofCheck(
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  recoveryRehearsal: AgentReleaseA2ATrustRemediationRecoveryRehearsal | undefined,
  required: boolean
): AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalCheck {
  if (recoveryRehearsal === undefined) {
    return a2aTrustRecoveryRollbackCheck(
      "recovery_rehearsal",
      required ? "failed" : "warning",
      required,
      required
        ? "A restorable recovery rehearsal is required before rollback can be applied."
        : "Recovery rehearsal proof was relaxed for this rollback rehearsal.",
      { reason: required ? "pending_rehearsal" : "rehearsal_relaxed" }
    );
  }
  if (recoveryRehearsal.recoveryId !== recovery.id) {
    return a2aTrustRecoveryRollbackCheck(
      "recovery_rehearsal",
      "failed",
      required,
      "Recovery rehearsal proof does not belong to this recovery receipt.",
      {
        reason: "rehearsal_mismatch",
        recoveryId: recovery.id,
        rehearsalRecoveryId: recoveryRehearsal.recoveryId
      }
    );
  }
  if (!recoveryRehearsal.restorable) {
    return a2aTrustRecoveryRollbackCheck(
      "recovery_rehearsal",
      "failed",
      required,
      `Recovery rehearsal is not restorable; current rehearsal status is ${recoveryRehearsal.status}.`,
      {
        reason: "rehearsal_not_restorable",
        rehearsalId: recoveryRehearsal.id,
        rehearsalStatus: recoveryRehearsal.status
      }
    );
  }
  return a2aTrustRecoveryRollbackCheck(
    "recovery_rehearsal",
    "passed",
    required,
    `Restorable recovery rehearsal ${recoveryRehearsal.id} is attached.`,
    {
      reason: "rehearsal_restorable",
      rehearsalId: recoveryRehearsal.id,
      rehearsalStatus: recoveryRehearsal.status
    },
    uniqueStrings(recoveryRehearsal.checks.flatMap((check) => [...(check.evidenceIds ?? [])]))
  );
}

function a2aTrustRecoveryRollbackStatus(
  checks: readonly AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalCheck[],
  mode: AgentReleaseA2ATrustRemediationRecoveryRollbackMode,
  approved: boolean,
  entries: readonly AgentReleaseA2ATrustRemediationRecoveryRollbackEntry[] = []
): AgentReleaseA2ATrustRemediationRecoveryRollbackStatus {
  if (checks.some((check) => check.metadata?.reason === "already_rolled_back")) {
    return "already_rolled_back";
  }
  if (mode === "dry_run") {
    return checks.some((check) => check.status === "failed") ? "blocked" : "dry_run";
  }
  if (!approved) {
    return "pending_approval";
  }
  if (checks.some((check) => check.metadata?.reason === "pending_rehearsal" || check.metadata?.reason === "rehearsal_not_restorable" || check.metadata?.reason === "rehearsal_mismatch")) {
    return "pending_rehearsal";
  }
  if (checks.some((check) => check.status === "failed") || entries.some((entry) => entry.status === "blocked")) {
    return "blocked";
  }
  return "ready";
}

function a2aTrustRecoveryRollbackEntries(
  applicationId: string,
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  selectedActions: readonly AgentReleaseA2ATrustRemediationRecoveryAction[],
  rehearsal: AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal,
  mode: AgentReleaseA2ATrustRemediationRecoveryRollbackMode,
  approved: boolean
): AgentReleaseA2ATrustRemediationRecoveryRollbackEntry[] {
  const selectedActionIds = new Set(selectedActions.map((action) => action.id));
  const rehearsalReady = rehearsal.status === "ready";
  return recovery.actions.map((action) => {
    if (!selectedActionIds.has(action.id)) {
      return a2aTrustRecoveryRollbackEntry(applicationId, recovery, action, "skipped", `Skipped rollback for ${action.action}; it was not selected.`, { reason: "not_selected" });
    }
    if (recovery.status === "rolled_back") {
      return a2aTrustRecoveryRollbackEntry(applicationId, recovery, action, "skipped", `Recovery action ${action.action} has already been rolled back.`, { reason: "already_rolled_back" });
    }
    if (action.status !== "completed") {
      return a2aTrustRecoveryRollbackEntry(applicationId, recovery, action, "blocked", `Cannot roll back ${action.action}; recovery action status is ${action.status}.`, { reason: "action_not_completed" });
    }
    if (!rehearsalReady) {
      return a2aTrustRecoveryRollbackEntry(applicationId, recovery, action, "blocked", `Cannot roll back ${action.action}; rollback rehearsal status is ${rehearsal.status}.`, { reason: "rehearsal_not_ready" });
    }
    if (mode === "dry_run") {
      return a2aTrustRecoveryRollbackEntry(applicationId, recovery, action, "planned", `Planned rollback for recovered trust action ${action.action}.`, { reason: "dry_run" });
    }
    if (!approved) {
      return a2aTrustRecoveryRollbackEntry(applicationId, recovery, action, "blocked", `Approval is required before rolling back ${action.action}.`, { reason: "approval_required" });
    }
    return a2aTrustRecoveryRollbackEntry(applicationId, recovery, action, "applied", `Rolled back recovered trust action ${action.action}.`, { reason: "applied" });
  });
}

function a2aTrustRecoveryRollbackEntry(
  applicationId: string,
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  action: AgentReleaseA2ATrustRemediationRecoveryAction,
  status: AgentReleaseA2ATrustRemediationRecoveryRollbackEntryStatus,
  summary: string,
  metadata: JsonObject
): AgentReleaseA2ATrustRemediationRecoveryRollbackEntry {
  const id = `a2a_trust_recovery_rollback_entry_${stableFingerprint(cleanObject({
    applicationId,
    recoveryId: recovery.id,
    actionId: action.id,
    status
  })).slice(0, 16)}`;
  return cleanObject({
    id,
    recoveryId: recovery.id,
    recoveryActionId: action.id,
    planActionId: action.planActionId,
    action: action.action,
    status,
    evidenceIds: [...action.evidenceIds],
    recoveredEvidenceIds: [...action.recoveredEvidenceIds],
    summary,
    metadata
  }) as unknown as AgentReleaseA2ATrustRemediationRecoveryRollbackEntry;
}

function a2aTrustRecoveryRolledBack(
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  applicationId: string,
  generatedAt: string,
  approval: AgentReleaseA2ATrustRemediationRecoveryRollbackApproval,
  entries: readonly AgentReleaseA2ATrustRemediationRecoveryRollbackEntry[]
): AgentReleaseA2ATrustRemediationRecovery {
  const rolledBackActionIds = new Set(entries.filter((entry) => entry.status === "applied").map((entry) => entry.recoveryActionId));
  const actions = recovery.actions.map((action) => ({
    id: action.id,
    planActionId: action.planActionId,
    action: action.action,
    status: rolledBackActionIds.has(action.id) ? "rolled_back" : action.status,
    summary: rolledBackActionIds.has(action.id)
      ? `Rolled back recovered trust evidence for ${action.action}.`
      : action.summary,
    evidenceIds: [...action.evidenceIds],
    recoveredEvidenceIds: [...action.recoveredEvidenceIds]
  }) as AgentReleaseA2ATrustRemediationRecoveryAction);
  const fingerprint = stableFingerprint(cleanObject({
    previousFingerprint: recovery.fingerprint,
    applicationId,
    generatedAt,
    rolledBackActionIds: Array.from(rolledBackActionIds).sort(),
    approvalId: approval.approvalId
  }));
  return cleanObject({
    id: recovery.id,
    planId: recovery.planId,
    releaseId: recovery.releaseId,
    agentId: recovery.agentId,
    environment: recovery.environment,
    mode: recovery.mode,
    status: "rolled_back",
    ready: false,
    generatedAt,
    fingerprint,
    actor: recovery.actor,
    approval: recovery.approval !== undefined ? toJsonValue(recovery.approval) : undefined,
    route: recovery.route !== undefined ? toJsonValue(recovery.route) : undefined,
    recoveredDispatchIds: [...recovery.recoveredDispatchIds],
    recoveredEvidenceIds: [...recovery.recoveredEvidenceIds],
    failedRecoveredEvidenceIds: [...recovery.failedRecoveredEvidenceIds],
    actions: toJsonValue(actions),
    summary: `Agent-to-agent trust recovery ${recovery.id} rolled back ${rolledBackActionIds.size} action${rolledBackActionIds.size === 1 ? "" : "s"}.`,
    metadata: cleanObject({
      ...(recovery.metadata ?? {}),
      rollback: cleanObject({
        applicationId,
        rolledBackAt: generatedAt,
        approvalId: approval.approvalId,
        approvedBy: approval.approvedBy,
        previousStatus: recovery.status,
        previousFingerprint: recovery.fingerprint,
        rolledBackActionIds: Array.from(rolledBackActionIds).sort(),
        recoveredEvidenceIds: [...recovery.recoveredEvidenceIds]
      })
    })
  }) as unknown as AgentReleaseA2ATrustRemediationRecovery;
}

function a2aTrustRecoveryRollbackCheck(
  id: string,
  status: AgentReleaseA2ATrustRemediationRecoveryRollbackCheckStatus,
  required: boolean,
  summary: string,
  metadata?: JsonObject,
  evidenceIds: readonly string[] = []
): AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalCheck {
  return cleanObject({
    id,
    status,
    required,
    summary,
    evidenceIds: evidenceIds.length > 0 ? [...uniqueStrings(evidenceIds)] : undefined,
    metadata
  }) as unknown as AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalCheck;
}

function a2aTrustRecoveryRollbackRehearsalSummary(
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  status: AgentReleaseA2ATrustRemediationRecoveryRollbackStatus,
  checks: readonly AgentReleaseA2ATrustRemediationRecoveryRollbackRehearsalCheck[]
): string {
  const failed = checks.filter((check) => check.status === "failed").length;
  const warnings = checks.filter((check) => check.status === "warning").length;
  switch (status) {
    case "ready":
      return `Agent-to-agent trust recovery ${recovery.id} can be rolled back with approval.`;
    case "dry_run":
      return `Agent-to-agent trust recovery rollback dry run for ${recovery.id} passed with ${warnings} warning${warnings === 1 ? "" : "s"}.`;
    case "already_rolled_back":
      return `Agent-to-agent trust recovery ${recovery.id} is already rolled back.`;
    case "pending_approval":
      return `Agent-to-agent trust recovery rollback for ${recovery.id} requires approval.`;
    case "pending_rehearsal":
      return `Agent-to-agent trust recovery rollback for ${recovery.id} needs a restorable recovery rehearsal.`;
    case "blocked":
      return `Agent-to-agent trust recovery rollback for ${recovery.id} is blocked by ${failed} failed check${failed === 1 ? "" : "s"}.`;
  }
}

function a2aTrustRecoveryRollbackApplicationSummary(
  recovery: AgentReleaseA2ATrustRemediationRecovery,
  status: AgentReleaseA2ATrustRemediationRecoveryRollbackStatus,
  entries: readonly AgentReleaseA2ATrustRemediationRecoveryRollbackEntry[]
): string {
  const applied = entries.filter((entry) => entry.status === "applied").length;
  const blocked = entries.filter((entry) => entry.status === "blocked").length;
  const planned = entries.filter((entry) => entry.status === "planned").length;
  switch (status) {
    case "ready":
      return `Agent-to-agent trust recovery ${recovery.id} rollback applied to ${applied} action${applied === 1 ? "" : "s"}.`;
    case "dry_run":
      return `Agent-to-agent trust recovery ${recovery.id} rollback dry run planned ${planned} action${planned === 1 ? "" : "s"}.`;
    case "pending_approval":
      return `Agent-to-agent trust recovery ${recovery.id} rollback requires approval before apply.`;
    case "pending_rehearsal":
      return `Agent-to-agent trust recovery ${recovery.id} rollback requires a restorable recovery rehearsal.`;
    case "already_rolled_back":
      return `Agent-to-agent trust recovery ${recovery.id} was already rolled back.`;
    case "blocked":
      return `Agent-to-agent trust recovery ${recovery.id} rollback is blocked by ${blocked} action${blocked === 1 ? "" : "s"}.`;
  }
}

function filterA2ATrustRemediationRecoveries(
  recoveries: readonly AgentReleaseA2ATrustRemediationRecovery[],
  filter: AgentReleaseA2ATrustRemediationRecoveryFilter
): AgentReleaseA2ATrustRemediationRecovery[] {
  const filtered = recoveries.filter((recovery) => {
    if (filter.id !== undefined && recovery.id !== filter.id) return false;
    if (filter.planId !== undefined && recovery.planId !== filter.planId) return false;
    if (filter.releaseId !== undefined && recovery.releaseId !== filter.releaseId) return false;
    if (filter.agentId !== undefined && recovery.agentId !== filter.agentId) return false;
    if (filter.environment !== undefined && recovery.environment !== filter.environment) return false;
    if (filter.mode !== undefined && recovery.mode !== filter.mode) return false;
    if (filter.status !== undefined && recovery.status !== filter.status) return false;
    if (filter.ready !== undefined && recovery.ready !== filter.ready) return false;
    if (filter.actor !== undefined && recovery.actor !== filter.actor) return false;
    if (filter.approvalId !== undefined && recovery.approval?.id !== filter.approvalId) return false;
    if (filter.ownerId !== undefined && recovery.route?.ownerId !== filter.ownerId) return false;
    if (filter.teamId !== undefined && recovery.route?.teamId !== filter.teamId) return false;
    if (filter.queueId !== undefined && recovery.route?.queueId !== filter.queueId) return false;
    if (filter.priority !== undefined && recovery.route?.priority !== filter.priority) return false;
    return true;
  }).sort((left, right) => left.generatedAt.localeCompare(right.generatedAt));
  return filter.limit === undefined || filter.limit <= 0 ? filtered : filtered.slice(-filter.limit);
}

function isA2ATrustRemediationRecovery(value: unknown): value is AgentReleaseA2ATrustRemediationRecovery {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.planId === "string" &&
    typeof value.releaseId === "string" &&
    typeof value.agentId === "string" &&
    typeof value.environment === "string" &&
    (value.mode === "dry_run" || value.mode === "apply") &&
    typeof value.status === "string" &&
    typeof value.ready === "boolean" &&
    typeof value.generatedAt === "string" &&
    typeof value.fingerprint === "string" &&
    Array.isArray(value.recoveredDispatchIds) &&
    Array.isArray(value.recoveredEvidenceIds) &&
    Array.isArray(value.failedRecoveredEvidenceIds) &&
    Array.isArray(value.actions) &&
    typeof value.summary === "string";
}

function deploymentHealthMetadata(evidence: AgentReleaseEvidence): JsonObject | undefined {
  const health = evidence.metadata?.deploymentHealth;
  return isJsonObject(health) ? health : undefined;
}

function deploymentAdapterReadinessMetadata(evidence: AgentReleaseEvidence): JsonObject | undefined {
  const readiness = evidence.metadata?.deploymentAdapterReadiness;
  return isJsonObject(readiness) ? readiness : undefined;
}

function releaseScorecardSummary(
  record: AgentReleaseRecord,
  score: number,
  blockers: readonly AgentReleaseScorecardGateFinding[],
  warnings: readonly AgentReleaseScorecardGateFinding[]
): string {
  const readiness = releaseReadiness(record);
  if (readiness === "promotable" || readiness === "promoted") {
    return `Release ${record.id} is ${readiness} with score ${score}/100 and ${warnings.length} warning${warnings.length === 1 ? "" : "s"}.`;
  }
  return `Release ${record.id} is ${readiness} with score ${score}/100, ${blockers.length} blocker${blockers.length === 1 ? "" : "s"}, and ${warnings.length} warning${warnings.length === 1 ? "" : "s"}.`;
}

type ScorecardMetricPolarity = "higher" | "lower" | "neutral";

interface ScorecardNumericMetricSpec {
  readonly category: AgentReleaseScorecardComparisonChangeCategory;
  readonly id: string;
  readonly label: string;
  readonly from: number | undefined;
  readonly to: number | undefined;
  readonly polarity: ScorecardMetricPolarity;
  readonly blocking?: boolean | undefined;
}

interface ScorecardBooleanMetricSpec {
  readonly category: AgentReleaseScorecardComparisonChangeCategory;
  readonly id: string;
  readonly label: string;
  readonly from: boolean | undefined;
  readonly to: boolean | undefined;
  readonly polarity: "true" | "false" | "neutral";
  readonly blocking?: boolean | undefined;
}

interface ScorecardRankMetricSpec {
  readonly category: AgentReleaseScorecardComparisonChangeCategory;
  readonly id: string;
  readonly label: string;
  readonly from: string;
  readonly to: string;
  readonly fromRank: number;
  readonly toRank: number;
  readonly blocking?: boolean | undefined;
}

interface ScorecardObjectMetricSpec {
  readonly key: string;
  readonly label: string;
  readonly polarity: ScorecardMetricPolarity;
  readonly blocking?: boolean | undefined;
}

function compareScorecardGateSummary(
  baseline: JsonObject,
  candidate: JsonObject,
  changes: AgentReleaseScorecardComparisonChange[]
): void {
  compareScorecardSummaryObject("gate", baseline, candidate, changes, [
    { key: "passed", label: "Required gates passed", polarity: "higher", blocking: true },
    { key: "failed", label: "Required gates failed", polarity: "lower", blocking: true },
    { key: "pending", label: "Required gates pending", polarity: "lower", blocking: true },
    { key: "warning", label: "Required gate warnings", polarity: "lower" },
    { key: "score", label: "Required gate score", polarity: "higher", blocking: true }
  ]);
}

function compareScorecardSummaryObject(
  category: AgentReleaseScorecardComparisonChangeCategory,
  baseline: JsonObject,
  candidate: JsonObject,
  changes: AgentReleaseScorecardComparisonChange[],
  metrics: readonly ScorecardObjectMetricSpec[]
): void {
  for (const metric of metrics) {
    addComparisonChange(changes, scorecardNumericChange({
      category,
      id: `${category}.${metric.key}`,
      label: metric.label,
      from: jsonNumber(baseline, metric.key),
      to: jsonNumber(candidate, metric.key),
      polarity: metric.polarity,
      blocking: metric.blocking
    }));
  }
}

function compareScorecardDimensions(
  baseline: readonly AgentReleaseScorecardDimension[],
  candidate: readonly AgentReleaseScorecardDimension[],
  changes: AgentReleaseScorecardComparisonChange[]
): void {
  const baselineById = new Map<string, AgentReleaseScorecardDimension>(baseline.map((dimension) => [dimension.id, dimension]));
  const candidateById = new Map<string, AgentReleaseScorecardDimension>(candidate.map((dimension) => [dimension.id, dimension]));
  const ids = uniqueStrings([...baselineById.keys(), ...candidateById.keys()]).sort();
  for (const id of ids) {
    const left = baselineById.get(id);
    const right = candidateById.get(id);
    if (left === undefined && right !== undefined) {
      addComparisonChange(changes, scorecardAddedRemovedChange({
        category: "dimension",
        id: `dimension.${id}`,
        label: right.name,
        direction: "added",
        to: scorecardDimensionSnapshot(right),
        severity: right.required && (right.status === "failed" || right.status === "pending") ? "blocking" : "info",
        summary: `${right.name} was added as ${right.required ? "required" : "optional"} with ${right.status} status.`
      }));
      continue;
    }
    if (left !== undefined && right === undefined) {
      addComparisonChange(changes, scorecardAddedRemovedChange({
        category: "dimension",
        id: `dimension.${id}`,
        label: left.name,
        direction: "removed",
        from: scorecardDimensionSnapshot(left),
        severity: left.required ? "blocking" : "warning",
        summary: `${left.name} was removed from the scorecard.`
      }));
      continue;
    }
    if (left === undefined || right === undefined) {
      continue;
    }
    addComparisonChange(changes, scorecardNumericChange({
      category: "dimension",
      id: `dimension.${id}.score`,
      label: `${right.name} score`,
      from: left.score,
      to: right.score,
      polarity: "higher",
      blocking: left.required || right.required
    }));
    addComparisonChange(changes, scorecardRankChange({
      category: "dimension",
      id: `dimension.${id}.status`,
      label: `${right.name} status`,
      from: left.status,
      to: right.status,
      fromRank: gateStatusRank(left.status),
      toRank: gateStatusRank(right.status),
      blocking: left.required || right.required
    }));
    addComparisonChange(changes, scorecardBooleanChange({
      category: "dimension",
      id: `dimension.${id}.required`,
      label: `${right.name} required`,
      from: left.required,
      to: right.required,
      polarity: "neutral",
      blocking: false
    }));
    addComparisonChange(changes, scorecardNumericChange({
      category: "dimension",
      id: `dimension.${id}.blockers`,
      label: `${right.name} blockers`,
      from: left.blockers.length,
      to: right.blockers.length,
      polarity: "lower",
      blocking: left.required || right.required
    }));
    addComparisonChange(changes, scorecardNumericChange({
      category: "dimension",
      id: `dimension.${id}.warnings`,
      label: `${right.name} warnings`,
      from: left.warnings.length,
      to: right.warnings.length,
      polarity: "lower"
    }));
  }
}

function scorecardNumericChange(spec: ScorecardNumericMetricSpec): AgentReleaseScorecardComparisonChange | undefined {
  if (spec.from === undefined && spec.to === undefined) {
    return undefined;
  }
  if (spec.from === spec.to) {
    return undefined;
  }
  const delta = spec.from !== undefined && spec.to !== undefined ? roundMetric(spec.to - spec.from) : undefined;
  const direction = scorecardNumericDirection(spec.from, spec.to, spec.polarity);
  return scorecardComparisonChange({
    category: spec.category,
    id: spec.id,
    label: spec.label,
    from: spec.from,
    to: spec.to,
    delta,
    direction,
    severity: scorecardChangeSeverity(direction, spec.blocking === true),
    summary: scorecardMetricSummary(spec.label, spec.from, spec.to, delta, direction)
  });
}

function scorecardBooleanChange(spec: ScorecardBooleanMetricSpec): AgentReleaseScorecardComparisonChange | undefined {
  if (spec.from === undefined && spec.to === undefined) {
    return undefined;
  }
  if (spec.from === spec.to) {
    return undefined;
  }
  const fromRank = scorecardBooleanRank(spec.from, spec.polarity);
  const toRank = scorecardBooleanRank(spec.to, spec.polarity);
  const direction = spec.from === undefined
    ? "added"
    : spec.to === undefined
      ? "removed"
      : scorecardDirectionFromDelta(toRank - fromRank, "higher");
  return scorecardComparisonChange({
    category: spec.category,
    id: spec.id,
    label: spec.label,
    from: spec.from,
    to: spec.to,
    direction,
    severity: scorecardChangeSeverity(direction, spec.blocking === true),
    summary: `${spec.label} changed from ${scorecardValueLabel(spec.from)} to ${scorecardValueLabel(spec.to)}.`
  });
}

function scorecardRankChange(spec: ScorecardRankMetricSpec): AgentReleaseScorecardComparisonChange | undefined {
  if (spec.from === spec.to) {
    return undefined;
  }
  const delta = spec.toRank - spec.fromRank;
  const direction = scorecardDirectionFromDelta(delta, "higher");
  return scorecardComparisonChange({
    category: spec.category,
    id: spec.id,
    label: spec.label,
    from: spec.from,
    to: spec.to,
    delta,
    direction,
    severity: scorecardChangeSeverity(direction, spec.blocking === true),
    summary: `${spec.label} changed from ${spec.from} to ${spec.to}.`
  });
}

function scorecardAddedRemovedChange(input: {
  readonly category: AgentReleaseScorecardComparisonChangeCategory;
  readonly id: string;
  readonly label: string;
  readonly from?: JsonValue | undefined;
  readonly to?: JsonValue | undefined;
  readonly direction: "added" | "removed";
  readonly severity: AgentReleaseScorecardComparisonSeverity;
  readonly summary: string;
}): AgentReleaseScorecardComparisonChange {
  return scorecardComparisonChange(input);
}

function scorecardComparisonChange(input: {
  readonly category: AgentReleaseScorecardComparisonChangeCategory;
  readonly id: string;
  readonly label: string;
  readonly from?: JsonValue | undefined;
  readonly to?: JsonValue | undefined;
  readonly delta?: number | undefined;
  readonly direction: AgentReleaseScorecardComparisonDirection;
  readonly severity: AgentReleaseScorecardComparisonSeverity;
  readonly summary: string;
}): AgentReleaseScorecardComparisonChange {
  return cleanObject({
    id: input.id,
    category: input.category,
    label: input.label,
    from: input.from,
    to: input.to,
    delta: input.delta,
    direction: input.direction,
    severity: input.severity,
    summary: input.summary
  }) as unknown as AgentReleaseScorecardComparisonChange;
}

function addComparisonChange(
  changes: AgentReleaseScorecardComparisonChange[],
  change: AgentReleaseScorecardComparisonChange | undefined
): void {
  if (change !== undefined) {
    changes.push(change);
  }
}

function scorecardNumericDirection(
  from: number | undefined,
  to: number | undefined,
  polarity: ScorecardMetricPolarity
): AgentReleaseScorecardComparisonDirection {
  if (from === undefined && to !== undefined) {
    if (polarity === "lower" && to > 0) return "regressed";
    if (polarity === "higher" && to > 0) return "added";
    return "added";
  }
  if (from !== undefined && to === undefined) {
    if (polarity === "lower" && from > 0) return "improved";
    if (polarity === "higher" && from > 0) return "regressed";
    return "removed";
  }
  if (from === undefined || to === undefined) {
    return "changed";
  }
  return scorecardDirectionFromDelta(to - from, polarity);
}

function scorecardDirectionFromDelta(
  delta: number,
  polarity: ScorecardMetricPolarity
): AgentReleaseScorecardComparisonDirection {
  if (delta === 0) {
    return "unchanged";
  }
  if (polarity === "neutral") {
    return "changed";
  }
  if (polarity === "higher") {
    return delta > 0 ? "improved" : "regressed";
  }
  return delta < 0 ? "improved" : "regressed";
}

function scorecardChangeSeverity(
  direction: AgentReleaseScorecardComparisonDirection,
  blocking: boolean
): AgentReleaseScorecardComparisonSeverity {
  if (scorecardChangeDirectionIsRegression(direction)) {
    return blocking ? "blocking" : "warning";
  }
  return "info";
}

function scorecardChangeIsImprovement(change: AgentReleaseScorecardComparisonChange): boolean {
  return change.direction === "improved" || (change.direction === "added" && change.severity === "info");
}

function scorecardChangeIsRegression(change: AgentReleaseScorecardComparisonChange): boolean {
  return scorecardChangeDirectionIsRegression(change.direction) ||
    ((change.direction === "removed" || change.direction === "added") && change.severity !== "info");
}

function scorecardChangeIsWorkflowRoomProofLink(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return haystack.includes("workflowroomproof") ||
    haystack.includes("workflow room proof") ||
    haystack.includes("room proof link") ||
    haystack.includes("proof repair execution");
}

function scorecardChangeIsShipCockpitRouteDispatch(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return haystack.includes("shipcockpit") ||
    haystack.includes("ship cockpit") ||
    haystack.includes("route dispatch") ||
    haystack.includes("closure latency") ||
    haystack.includes("dispatch blocker");
}

function scorecardChangeIsCoordinationQuality(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return haystack.includes("coordinationquality") || haystack.includes("coordination quality");
}

function scorecardChangeIsSocietyGovernance(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return haystack.includes("societygovernance") ||
    haystack.includes("society governance") ||
    haystack.includes("society membership") ||
    haystack.includes("society deliberation") ||
    haystack.includes("dissent capture") ||
    haystack.includes("missing dissent") ||
    haystack.includes("society quorum") ||
    haystack.includes("quorum violation") ||
    haystack.includes("observed society quorum") ||
    haystack.includes("society resolution");
}

function scorecardChangeIsBusinessOutcome(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return haystack.includes("businessoutcome") ||
    haystack.includes("business outcome") ||
    haystack.includes("outcome evidence") ||
    haystack.includes("outcome criteria") ||
    haystack.includes("outcome criterion") ||
    haystack.includes("negative outcome") ||
    haystack.includes("missing business outcome");
}

function scorecardChangeIsTradeoff(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return haystack.includes("tradeoff") ||
    haystack.includes("cost") ||
    haystack.includes("latency") ||
    haystack.includes("token") ||
    haystack.includes("correctness");
}

function scorecardChangeIsContextDrift(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return haystack.includes("contextdrift") ||
    haystack.includes("context drift") ||
    haystack.includes("stale context") ||
    haystack.includes("context version") ||
    haystack.includes("context fingerprint");
}

function scorecardChangeIsCommunicationEfficiency(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return haystack.includes("communicationefficiency") ||
    haystack.includes("communication efficiency") ||
    haystack.includes("useful interaction") ||
    haystack.includes("redundant message") ||
    haystack.includes("messages per useful interaction");
}

function scorecardChangeIsCommunicationTopology(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return haystack.includes("communicationtopology") ||
    haystack.includes("communication topology") ||
    haystack.includes("topology density") ||
    haystack.includes("topology fanout") ||
    haystack.includes("topology depth") ||
    haystack.includes("duplicate edge") ||
    haystack.includes("events per route") ||
    haystack.includes("disconnected component");
}

function scorecardChangeIsSharedMemoryLease(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return haystack.includes("sharedmemorylease") ||
    haystack.includes("shared memory lease") ||
    haystack.includes("memory lease");
}

function scorecardChangeIsBenchmark(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return change.category === "benchmark" ||
    haystack.includes("terminal-bench") ||
    haystack.includes("benchmark") ||
    haystack.includes("leaderboard");
}

function scorecardChangeIsRealtimeProvider(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return change.category === "realtime_provider" ||
    haystack.includes("realtimeprovider") ||
    haystack.includes("realtime provider") ||
    haystack.includes("transport stats") ||
    haystack.includes("interrupt sink");
}

function scorecardChangeIsRoboticsProvider(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return change.category === "robotics_provider" ||
    haystack.includes("roboticsprovider") ||
    haystack.includes("robotics provider") ||
    haystack.includes("robot provider") ||
    haystack.includes("emergency-stop") ||
    haystack.includes("emergency stop") ||
    haystack.includes("smoke probe");
}

function scorecardChangeIsModelProvider(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return change.category === "model_provider" ||
    haystack.includes("modelprovider") ||
    haystack.includes("model provider") ||
    haystack.includes("provider smoke") ||
    haystack.includes("live model");
}

function scorecardChangeIsWorkflowRuntimeProvider(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return change.category === "workflow_runtime_provider" ||
    haystack.includes("workflowruntimeprovider") ||
    haystack.includes("workflow runtime provider") ||
    haystack.includes("workflow runtime conformance") ||
    haystack.includes("registry payload") ||
    haystack.includes("runtime invocation");
}

function scorecardChangeIsDelegatedWork(change: AgentReleaseScorecardComparisonChange): boolean {
  const haystack = `${change.id} ${change.category} ${change.label}`.toLowerCase();
  return change.category === "delegated_work" ||
    haystack.includes("delegated work") ||
    haystack.includes("subagent") ||
    haystack.includes("replay comparison");
}

function scorecardChangeDirectionIsRegression(direction: AgentReleaseScorecardComparisonDirection): boolean {
  return direction === "regressed";
}

function scorecardComparisonSummary(
  candidateReleaseId: string,
  baselineReleaseId: string,
  scoreDelta: number,
  improvements: number,
  regressions: number,
  blockingRegressions: number
): string {
  if (blockingRegressions > 0) {
    return `Candidate ${candidateReleaseId} regressed against ${baselineReleaseId}: ${blockingRegressions} blocking regression${blockingRegressions === 1 ? "" : "s"} and ${scoreDelta >= 0 ? "+" : ""}${scoreDelta} score delta.`;
  }
  if (regressions > 0) {
    return `Candidate ${candidateReleaseId} has ${regressions} non-blocking regression${regressions === 1 ? "" : "s"} against ${baselineReleaseId} with ${scoreDelta >= 0 ? "+" : ""}${scoreDelta} score delta.`;
  }
  if (improvements > 0) {
    return `Candidate ${candidateReleaseId} improves on ${baselineReleaseId} with ${improvements} improvement${improvements === 1 ? "" : "s"} and ${scoreDelta >= 0 ? "+" : ""}${scoreDelta} score delta.`;
  }
  return `Candidate ${candidateReleaseId} is unchanged against ${baselineReleaseId}.`;
}

function normalizeAlertSinks(options: AgentReleaseScorecardAlertDeliveryPlanOptions): AgentReleaseScorecardAlertSink[] {
  const sinks = options.sinks !== undefined && options.sinks.length > 0
    ? options.sinks
    : [{ id: "console", kind: "console" }] satisfies readonly AgentReleaseScorecardAlertSink[];
  return sinks.map((sink, index) => cleanObject({
    id: sink.id || `sink_${index + 1}`,
    kind: sink.kind,
    target: sink.target,
    minSeverity: sink.minSeverity ?? options.minSeverity ?? "warning",
    alertKinds: sink.alertKinds !== undefined ? [...sink.alertKinds] : undefined,
    agentIds: sink.agentIds !== undefined ? [...sink.agentIds] : undefined,
    environments: sink.environments !== undefined ? [...sink.environments] : undefined,
    cadence: sink.cadence ?? options.cadence ?? "manual",
    metadata: sink.metadata
  }) as unknown as AgentReleaseScorecardAlertSink);
}

function alertSuppressionReason(
  alert: AgentReleaseScorecardHistoryAlert,
  entry: AgentReleaseScorecardHistoryEntry | undefined,
  sink: AgentReleaseScorecardAlertSink,
  defaultMinSeverity: AgentReleaseScorecardHistoryAlertSeverity
): AgentReleaseScorecardAlertSuppressionReason | undefined {
  if (alertSeverityRank(alert.severity) < alertSeverityRank(sink.minSeverity ?? defaultMinSeverity)) {
    return "below_min_severity";
  }
  if (sink.alertKinds !== undefined && !sink.alertKinds.includes(alert.kind)) {
    return "kind_filtered";
  }
  if (sink.agentIds !== undefined && entry !== undefined && !sink.agentIds.includes(entry.agentId)) {
    return "agent_filtered";
  }
  if (sink.environments !== undefined && entry !== undefined && !sink.environments.includes(entry.environment)) {
    return "environment_filtered";
  }
  return undefined;
}

function releaseScorecardAlertDelivery(
  alert: AgentReleaseScorecardHistoryAlert,
  sink: AgentReleaseScorecardAlertSink,
  entry: AgentReleaseScorecardHistoryEntry | undefined,
  cadence: AgentReleaseScorecardAlertDeliveryCadence,
  createdAt: string
): AgentReleaseScorecardAlertDelivery {
  const effectiveCadence = sink.cadence ?? cadence;
  const dedupeKey = stableFingerprint(cleanObject({
    sinkId: sink.id,
    alertId: alert.id,
    releaseId: alert.releaseId,
    baselineReleaseId: alert.baselineReleaseId,
    alertKind: alert.kind
  }));
  const title = `${alert.severity.toUpperCase()} ${alert.kind} for ${alert.releaseId}`;
  const message = [
    alert.summary,
    `Release: ${alert.releaseId}`,
    `Baseline: ${alert.baselineReleaseId}`,
    entry !== undefined ? `Scope: ${entry.agentId}/${entry.environment}` : undefined,
    alert.changeIds.length > 0 ? `Changes: ${alert.changeIds.join(", ")}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n");
  return cleanObject({
    id: `scorecard_delivery_${dedupeKey.slice(0, 16)}`,
    sinkId: sink.id,
    sinkKind: sink.kind,
    target: sink.target,
    alertId: alert.id,
    alertKind: alert.kind,
    severity: alert.severity,
    releaseId: alert.releaseId,
    baselineReleaseId: alert.baselineReleaseId,
    agentId: entry?.agentId,
    environment: entry?.environment,
    title,
    message,
    dedupeKey,
    cadence: effectiveCadence,
    createdAt,
    metadata: cleanObject({
      historyAlert: toJsonValue(alert),
      score: entry?.scorecard.score,
      readiness: entry?.scorecard.readiness
    })
  }) as unknown as AgentReleaseScorecardAlertDelivery;
}

function releaseScorecardAlertSuppression(
  alert: AgentReleaseScorecardHistoryAlert,
  sink: AgentReleaseScorecardAlertSink,
  reason: AgentReleaseScorecardAlertSuppressionReason
): AgentReleaseScorecardAlertSuppression {
  const fingerprint = stableFingerprint(cleanObject({
    sinkId: sink.id,
    alertId: alert.id,
    releaseId: alert.releaseId,
    reason
  }));
  return {
    id: `scorecard_suppression_${fingerprint.slice(0, 16)}`,
    sinkId: sink.id,
    alertId: alert.id,
    releaseId: alert.releaseId,
    reason,
    summary: `Alert ${alert.id} suppressed for sink ${sink.id}: ${reason}.`
  };
}

function releaseScorecardAlertDeliverySummary(
  history: AgentReleaseScorecardHistory,
  sinks: readonly AgentReleaseScorecardAlertSink[],
  deliveries: readonly AgentReleaseScorecardAlertDelivery[],
  suppressions: readonly AgentReleaseScorecardAlertSuppression[]
): JsonObject {
  return cleanObject({
    historyAlerts: history.alerts.length,
    sinks: sinks.length,
    deliveries: deliveries.length,
    suppressions: suppressions.length,
    criticalDeliveries: deliveries.filter((delivery) => delivery.severity === "critical").length,
    warningDeliveries: deliveries.filter((delivery) => delivery.severity === "warning").length,
    benchmarkDeliveries: deliveries.filter((delivery) => delivery.alertKind === "benchmark_regression").length,
    modelProviderSmokeDeliveries: deliveries.filter((delivery) => delivery.alertKind === "model_provider_smoke_regression").length,
    realtimeProviderDeliveries: deliveries.filter((delivery) => delivery.alertKind === "realtime_provider_regression").length,
    roboticsProviderDeliveries: deliveries.filter((delivery) => delivery.alertKind === "robotics_provider_regression").length,
    workflowRuntimeProviderDeliveries: deliveries.filter((delivery) => delivery.alertKind === "workflow_runtime_provider_regression").length,
    delegatedWorkDeliveries: deliveries.filter((delivery) => delivery.alertKind === "delegated_work_regression").length,
    multiAgentDeliveries: deliveries.filter((delivery) => delivery.alertKind === "multi_agent_regression").length,
    workflowRoomProofLinkDeliveries: deliveries.filter((delivery) => delivery.alertKind === "workflow_room_proof_link_regression").length,
    shipCockpitRouteDispatchDeliveries: deliveries.filter((delivery) => delivery.alertKind === "ship_cockpit_route_dispatch_regression").length,
    communicationEfficiencyDeliveries: deliveries.filter((delivery) => delivery.alertKind === "communication_efficiency_regression").length,
    communicationTopologyDeliveries: deliveries.filter((delivery) => delivery.alertKind === "communication_topology_regression").length,
    sharedMemoryLeaseDeliveries: deliveries.filter((delivery) => delivery.alertKind === "shared_memory_lease_regression").length,
    coordinationQualityDeliveries: deliveries.filter((delivery) => delivery.alertKind === "coordination_quality_regression").length,
    societyGovernanceDeliveries: deliveries.filter((delivery) => delivery.alertKind === "society_governance_regression").length,
    businessOutcomeDeliveries: deliveries.filter((delivery) => delivery.alertKind === "business_outcome_regression").length,
    tradeoffDeliveries: deliveries.filter((delivery) => delivery.alertKind === "tradeoff_regression").length,
    contextDriftDeliveries: deliveries.filter((delivery) => delivery.alertKind === "context_drift_regression").length,
    teamProtocolDeliveries: deliveries.filter((delivery) => delivery.alertKind === "team_protocol_regression").length,
    a2aTrustDeliveries: deliveries.filter((delivery) => delivery.alertKind === "a2a_trust_regression").length,
    a2aTrustRecoveryFreshnessDeliveries: deliveries.filter((delivery) => delivery.alertKind === "a2a_trust_recovery_freshness").length,
    a2aTrustRecoveryDriftDeliveries: deliveries.filter((delivery) => delivery.alertKind === "a2a_trust_recovery_drift").length,
    a2aTrustRecoveryRollbackDeliveries: deliveries.filter((delivery) => delivery.alertKind === "a2a_trust_recovery_rollback").length,
    deploymentDeliveries: deliveries.filter((delivery) => delivery.alertKind === "deployment_regression").length,
    sinkKinds: uniqueStrings(sinks.map((sink) => sink.kind))
  });
}

function alertSinkFingerprintShape(sink: AgentReleaseScorecardAlertSink): JsonObject {
  return cleanObject({
    id: sink.id,
    kind: sink.kind,
    target: sink.target,
    minSeverity: sink.minSeverity,
    alertKinds: sink.alertKinds !== undefined ? [...sink.alertKinds] : undefined,
    agentIds: sink.agentIds !== undefined ? [...sink.agentIds] : undefined,
    environments: sink.environments !== undefined ? [...sink.environments] : undefined,
    cadence: sink.cadence
  });
}

function alertSeverityRank(severity: AgentReleaseScorecardHistoryAlertSeverity): number {
  switch (severity) {
    case "info": return 0;
    case "warning": return 1;
    case "critical": return 2;
  }
}

function releaseScorecardHistoryAlerts(
  comparison: AgentReleaseScorecardComparison,
  options: AgentReleaseScorecardHistoryOptions
): AgentReleaseScorecardHistoryAlert[] {
  const minScoreRegression = options.minScoreRegression ?? 5;
  const maxBlockingRegressions = options.maxBlockingRegressions ?? 0;
  const alerts: AgentReleaseScorecardHistoryAlert[] = [];
  if (comparison.scoreDelta <= -minScoreRegression) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "score_regression",
      severity: comparison.scoreDelta <= -15 ? "critical" : "warning",
      comparison,
      changeIds: comparison.changes.filter((change) => change.category === "score").map((change) => change.id),
      summary: `Release score regressed by ${Math.abs(comparison.scoreDelta)} points from ${comparison.baselineReleaseId}.`,
      metadata: { scoreDelta: comparison.scoreDelta }
    }));
  }
  if (comparison.readiness === "regressed") {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "readiness_regression",
      severity: "critical",
      comparison,
      changeIds: comparison.changes.filter((change) => change.category === "readiness").map((change) => change.id),
      summary: `Release readiness regressed from baseline ${comparison.baselineReleaseId}.`,
      metadata: { readiness: comparison.readiness }
    }));
  }
  if (comparison.blockingRegressions > maxBlockingRegressions) {
    const blockingChanges = comparison.changes.filter((change) => change.severity === "blocking" && scorecardChangeIsRegression(change));
    alerts.push(releaseScorecardHistoryAlert({
      kind: "blocking_regression",
      severity: "critical",
      comparison,
      changeIds: blockingChanges.map((change) => change.id),
      summary: `${comparison.blockingRegressions} blocking regression${comparison.blockingRegressions === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: { blockingRegressions: comparison.blockingRegressions }
    }));
  }
  const multiAgentChanges = comparison.changes.filter((change) =>
    change.category === "multi_agent" && scorecardChangeIsRegression(change)
  );
  if (multiAgentChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "multi_agent_regression",
      severity: multiAgentChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: multiAgentChanges.map((change) => change.id),
      summary: `${multiAgentChanges.length} team coordination, eval, or optimization regression${multiAgentChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: { regressions: multiAgentChanges.length }
    }));
  }
  const workflowRoomProofLinkChanges = multiAgentChanges.filter(scorecardChangeIsWorkflowRoomProofLink);
  if (workflowRoomProofLinkChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "workflow_room_proof_link_regression",
      severity: workflowRoomProofLinkChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: workflowRoomProofLinkChanges.map((change) => change.id),
      summary: `${workflowRoomProofLinkChanges.length} workflow-room proof-link regression${workflowRoomProofLinkChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: workflowRoomProofLinkChanges.length,
        releaseReadyChanges: workflowRoomProofLinkChanges.filter((change) => change.id === "multi_agent.releaseReadyWorkflowRoomProofLinks").length,
        blockedChanges: workflowRoomProofLinkChanges.filter((change) => change.id === "multi_agent.blockedWorkflowRoomProofLinks").length,
        reviewerRepairPacket: workflowRoomProofLinkRegressionRepairPacket(comparison, workflowRoomProofLinkChanges)
      }
    }));
  }
  const shipCockpitRouteDispatchChanges = multiAgentChanges.filter(scorecardChangeIsShipCockpitRouteDispatch);
  if (shipCockpitRouteDispatchChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "ship_cockpit_route_dispatch_regression",
      severity: shipCockpitRouteDispatchChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: shipCockpitRouteDispatchChanges.map((change) => change.id),
      summary: `${shipCockpitRouteDispatchChanges.length} Ship cockpit route-dispatch regression${shipCockpitRouteDispatchChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: shipCockpitRouteDispatchChanges.length,
        closedChanges: shipCockpitRouteDispatchChanges.filter((change) => change.id === "multi_agent.closedShipCockpitRouteDispatches").length,
        escalatedChanges: shipCockpitRouteDispatchChanges.filter((change) => change.id === "multi_agent.escalatedShipCockpitRouteDispatches").length,
        blockerChanges: shipCockpitRouteDispatchChanges.filter((change) => change.id === "multi_agent.shipCockpitRouteDispatchBlockers").length,
        latencyChanges: shipCockpitRouteDispatchChanges.filter((change) => change.id === "multi_agent.averageShipCockpitClosureLatencyMs").length,
        reviewerRepairPacket: shipCockpitRouteDispatchRegressionRepairPacket(comparison, shipCockpitRouteDispatchChanges)
      }
    }));
  }
  const benchmarkChanges = comparison.changes.filter((change) =>
    scorecardChangeIsBenchmark(change) && scorecardChangeDirectionIsRegression(change.direction)
  );
  if (benchmarkChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "benchmark_regression",
      severity: benchmarkChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: benchmarkChanges.map((change) => change.id),
      summary: `${benchmarkChanges.length} benchmark readiness regression${benchmarkChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: benchmarkChanges.length,
        failedGateChanges: benchmarkChanges.filter((change) => change.id === "benchmark.failed").length,
        scoreChanges: benchmarkChanges.filter((change) => change.id === "benchmark.bestScore" || change.id === "benchmark.averageScore").length,
        accuracyChanges: benchmarkChanges.filter((change) => change.id === "benchmark.bestAccuracy" || change.id === "benchmark.averageAccuracy").length,
        trialChanges: benchmarkChanges.filter((change) => change.id === "benchmark.resolvedTrials" || change.id === "benchmark.unresolvedTrials").length
      }
    }));
  }
  const modelProviderChanges = comparison.changes.filter((change) =>
    scorecardChangeIsModelProvider(change) && scorecardChangeDirectionIsRegression(change.direction)
  );
  if (modelProviderChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "model_provider_smoke_regression",
      severity: modelProviderChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: modelProviderChanges.map((change) => change.id),
      summary: `${modelProviderChanges.length} model provider smoke regression${modelProviderChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: modelProviderChanges.length,
        failedSmokeChanges: modelProviderChanges.filter((change) => change.id === "model_provider.failed").length,
        liveSmokeChanges: modelProviderChanges.filter((change) => change.id === "model_provider.livePassed").length,
        readyChanges: modelProviderChanges.filter((change) => change.id === "model_provider.ready").length
      }
    }));
  }
  const realtimeProviderChanges = comparison.changes.filter((change) =>
    scorecardChangeIsRealtimeProvider(change) && scorecardChangeDirectionIsRegression(change.direction)
  );
  if (realtimeProviderChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "realtime_provider_regression",
      severity: realtimeProviderChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: realtimeProviderChanges.map((change) => change.id),
      summary: `${realtimeProviderChanges.length} realtime provider readiness regression${realtimeProviderChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: realtimeProviderChanges.length,
        failedReportChanges: realtimeProviderChanges.filter((change) => change.id === "realtime_provider.failed").length,
        failedGateChanges: realtimeProviderChanges.filter((change) => change.id === "realtime_provider.failedGates").length,
        statsSampleChanges: realtimeProviderChanges.filter((change) => change.id === "realtime_provider.statsSamples").length,
        interruptSinkChanges: realtimeProviderChanges.filter((change) => change.id === "realtime_provider.interruptSinks").length,
        readyChanges: realtimeProviderChanges.filter((change) => change.id === "realtime_provider.ready").length
      }
    }));
  }
  const roboticsProviderChanges = comparison.changes.filter((change) =>
    scorecardChangeIsRoboticsProvider(change) && scorecardChangeDirectionIsRegression(change.direction)
  );
  if (roboticsProviderChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "robotics_provider_regression",
      severity: roboticsProviderChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: roboticsProviderChanges.map((change) => change.id),
      summary: `${roboticsProviderChanges.length} robotics provider readiness regression${roboticsProviderChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: roboticsProviderChanges.length,
        failedReportChanges: roboticsProviderChanges.filter((change) => change.id === "robotics_provider.failed").length,
        failedGateChanges: roboticsProviderChanges.filter((change) => change.id === "robotics_provider.failedGates").length,
        smokeResultChanges: roboticsProviderChanges.filter((change) => change.id === "robotics_provider.smokeResults").length,
        emergencyStopProbeChanges: roboticsProviderChanges.filter((change) => change.id === "robotics_provider.emergencyStopProbes").length,
        readyChanges: roboticsProviderChanges.filter((change) => change.id === "robotics_provider.ready").length
      }
    }));
  }
  const workflowRuntimeProviderChanges = comparison.changes.filter((change) =>
    scorecardChangeIsWorkflowRuntimeProvider(change) && scorecardChangeDirectionIsRegression(change.direction)
  );
  if (workflowRuntimeProviderChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "workflow_runtime_provider_regression",
      severity: workflowRuntimeProviderChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: workflowRuntimeProviderChanges.map((change) => change.id),
      summary: `${workflowRuntimeProviderChanges.length} workflow runtime provider readiness regression${workflowRuntimeProviderChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: workflowRuntimeProviderChanges.length,
        failedReportChanges: workflowRuntimeProviderChanges.filter((change) => change.id === "workflow_runtime_provider.failed").length,
        failedGateChanges: workflowRuntimeProviderChanges.filter((change) => change.id === "workflow_runtime_provider.failedGates").length,
        invocationRecordChanges: workflowRuntimeProviderChanges.filter((change) => change.id === "workflow_runtime_provider.invocationRecords").length,
        registryPayloadChanges: workflowRuntimeProviderChanges.filter((change) => change.id === "workflow_runtime_provider.registryPayloadValidated").length,
        readyChanges: workflowRuntimeProviderChanges.filter((change) => change.id === "workflow_runtime_provider.ready").length
      }
    }));
  }
  const delegatedWorkChanges = comparison.changes.filter((change) =>
    scorecardChangeIsDelegatedWork(change) && scorecardChangeDirectionIsRegression(change.direction)
  );
  if (delegatedWorkChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "delegated_work_regression",
      severity: delegatedWorkChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: delegatedWorkChanges.map((change) => change.id),
      summary: `${delegatedWorkChanges.length} delegated-work replay comparison regression${delegatedWorkChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: delegatedWorkChanges.length,
        failedComparisonChanges: delegatedWorkChanges.filter((change) => change.id === "delegated_work.failed").length,
        regressedComparisonChanges: delegatedWorkChanges.filter((change) => change.id === "delegated_work.regressed").length,
        criticalChangeRegressions: delegatedWorkChanges.filter((change) => change.id === "delegated_work.criticalChanges").length,
        readyChanges: delegatedWorkChanges.filter((change) => change.id === "delegated_work.ready").length
      }
    }));
  }
  const communicationEfficiencyChanges = multiAgentChanges.filter(scorecardChangeIsCommunicationEfficiency);
  if (communicationEfficiencyChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "communication_efficiency_regression",
      severity: communicationEfficiencyChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: communicationEfficiencyChanges.map((change) => change.id),
      summary: `${communicationEfficiencyChanges.length} communication-efficiency regression${communicationEfficiencyChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: communicationEfficiencyChanges.length,
        failedJudgeChanges: communicationEfficiencyChanges.filter((change) => change.id === "multi_agent.failedCommunicationEfficiencyJudges").length,
        scoreChanges: communicationEfficiencyChanges.filter((change) => change.id === "multi_agent.averageCommunicationEfficiencyScore" || change.id === "multi_agent.minimumCommunicationEfficiencyScore").length,
        usefulRatioChanges: communicationEfficiencyChanges.filter((change) => change.id === "multi_agent.averageUsefulInteractionRatio" || change.id === "multi_agent.minimumUsefulInteractionRatio").length,
        redundantMessageChanges: communicationEfficiencyChanges.filter((change) => change.id === "multi_agent.communicationEfficiencyRedundantMessages" || change.id === "multi_agent.communicationEfficiencyDuplicateMessageGroups").length
      }
    }));
  }
  const communicationTopologyChanges = multiAgentChanges.filter(scorecardChangeIsCommunicationTopology);
  if (communicationTopologyChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "communication_topology_regression",
      severity: communicationTopologyChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: communicationTopologyChanges.map((change) => change.id),
      summary: `${communicationTopologyChanges.length} communication-topology regression${communicationTopologyChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: communicationTopologyChanges.length,
        failedJudgeChanges: communicationTopologyChanges.filter((change) => change.id === "multi_agent.failedCommunicationTopologyJudges").length,
        scoreChanges: communicationTopologyChanges.filter((change) => change.id === "multi_agent.averageCommunicationTopologyScore" || change.id === "multi_agent.minimumCommunicationTopologyScore").length,
        densityChanges: communicationTopologyChanges.filter((change) => change.id === "multi_agent.maximumCommunicationTopologyDensity").length,
        duplicateEdgeChanges: communicationTopologyChanges.filter((change) => change.id === "multi_agent.communicationTopologyDuplicateEdges" || change.id === "multi_agent.communicationTopologyDuplicateEdgeGroups").length,
        routeReuseChanges: communicationTopologyChanges.filter((change) => change.id === "multi_agent.maximumCommunicationTopologyEventsPerRoute").length
      }
    }));
  }
  const sharedMemoryLeaseChanges = multiAgentChanges.filter(scorecardChangeIsSharedMemoryLease);
  if (sharedMemoryLeaseChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "shared_memory_lease_regression",
      severity: sharedMemoryLeaseChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: sharedMemoryLeaseChanges.map((change) => change.id),
      summary: `${sharedMemoryLeaseChanges.length} shared-memory lease regression${sharedMemoryLeaseChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: sharedMemoryLeaseChanges.length,
        failedJudgeChanges: sharedMemoryLeaseChanges.filter((change) => change.id === "multi_agent.failedSharedMemoryLeaseJudges").length,
        failedReviewChanges: sharedMemoryLeaseChanges.filter((change) => change.id === "multi_agent.failedSharedMemoryLeaseReviews").length,
        failedRefChanges: sharedMemoryLeaseChanges.filter((change) => change.id === "multi_agent.sharedMemoryLeaseFailedRefs").length,
        issueChanges: sharedMemoryLeaseChanges.filter((change) => change.id === "multi_agent.sharedMemoryLeaseIssueCount").length
      }
    }));
  }
  const coordinationQualityChanges = multiAgentChanges.filter(scorecardChangeIsCoordinationQuality);
  if (coordinationQualityChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "coordination_quality_regression",
      severity: coordinationQualityChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: coordinationQualityChanges.map((change) => change.id),
      summary: `${coordinationQualityChanges.length} coordination-quality regression${coordinationQualityChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: coordinationQualityChanges.length,
        failedJudgeChanges: coordinationQualityChanges.filter((change) => change.id === "multi_agent.failedCoordinationQualityJudges").length,
        scoreChanges: coordinationQualityChanges.filter((change) => change.id === "multi_agent.averageCoordinationQualityScore" || change.id === "multi_agent.minimumCoordinationQualityScore").length,
        componentFailureChanges: coordinationQualityChanges.filter((change) => change.id === "multi_agent.coordinationQualityFailedComponents" || change.id === "multi_agent.coordinationQualityComponentFailures").length
      }
    }));
  }
  const societyGovernanceChanges = multiAgentChanges.filter(scorecardChangeIsSocietyGovernance);
  if (societyGovernanceChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "society_governance_regression",
      severity: societyGovernanceChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: societyGovernanceChanges.map((change) => change.id),
      summary: `${societyGovernanceChanges.length} society-governance regression${societyGovernanceChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: societyGovernanceChanges.length,
        failedJudgeChanges: societyGovernanceChanges.filter((change) => change.id === "multi_agent.failedSocietyGovernanceJudges").length,
        membershipChanges: societyGovernanceChanges.filter((change) => change.id === "multi_agent.failedSocietyMembershipJudges" || change.id === "multi_agent.societyMembershipViolations").length,
        dissentChanges: societyGovernanceChanges.filter((change) => change.id === "multi_agent.failedSocietyDissentCaptureJudges" || change.id === "multi_agent.societyMissingDissentItems").length,
        quorumChanges: societyGovernanceChanges.filter((change) => change.id === "multi_agent.failedSocietyQuorumJudges" || change.id === "multi_agent.societyQuorumViolations" || change.id === "multi_agent.societyMinimumObservedQuorumPercent").length,
        resolutionChanges: societyGovernanceChanges.filter((change) =>
          change.id === "multi_agent.failedSocietyResolutionJudges" ||
          change.id === "multi_agent.societyBlockedResolutionReceipts" ||
          change.id === "multi_agent.societyWarningResolutionReceipts" ||
          change.id === "multi_agent.societyResolutionIssueCount"
        ).length
      }
    }));
  }
  const businessOutcomeChanges = multiAgentChanges.filter(scorecardChangeIsBusinessOutcome);
  if (businessOutcomeChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "business_outcome_regression",
      severity: businessOutcomeChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: businessOutcomeChanges.map((change) => change.id),
      summary: `${businessOutcomeChanges.length} business-outcome regression${businessOutcomeChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: businessOutcomeChanges.length,
        failedJudgeChanges: businessOutcomeChanges.filter((change) => change.id === "multi_agent.failedBusinessOutcomeJudges").length,
        scoreChanges: businessOutcomeChanges.filter((change) => change.id === "multi_agent.averageBusinessOutcomeScore" || change.id === "multi_agent.minimumBusinessOutcomeScore").length,
        criteriaChanges: businessOutcomeChanges.filter((change) => change.id === "multi_agent.failedBusinessOutcomeCriteria" || change.id === "multi_agent.minimumBusinessOutcomeCriterionScore").length,
        evidenceChanges: businessOutcomeChanges.filter((change) => change.id === "multi_agent.businessOutcomeMissingEvidenceRefs").length,
        stakeholderChanges: businessOutcomeChanges.filter((change) => change.id === "multi_agent.businessOutcomeMissingStakeholders").length,
        negativeOutcomeChanges: businessOutcomeChanges.filter((change) => change.id === "multi_agent.businessOutcomeNegativeOutcomes").length
      }
    }));
  }
  const tradeoffChanges = multiAgentChanges.filter(scorecardChangeIsTradeoff);
  if (tradeoffChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "tradeoff_regression",
      severity: tradeoffChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: tradeoffChanges.map((change) => change.id),
      summary: `${tradeoffChanges.length} optimization-tradeoff regression${tradeoffChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: tradeoffChanges.length,
        failedJudgeChanges: tradeoffChanges.filter((change) => change.id === "multi_agent.failedTradeoffJudges").length,
        scoreChanges: tradeoffChanges.filter((change) => change.id === "multi_agent.averageTradeoffScore" || change.id === "multi_agent.minimumTradeoffScore").length,
        metricChanges: tradeoffChanges.filter((change) => change.id === "multi_agent.failedTradeoffMetrics" || change.id === "multi_agent.minimumTradeoffMetricScore").length,
        evidenceChanges: tradeoffChanges.filter((change) => change.id === "multi_agent.tradeoffMissingEvidenceRefs").length
      }
    }));
  }
  const contextDriftChanges = multiAgentChanges.filter(scorecardChangeIsContextDrift);
  if (contextDriftChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "context_drift_regression",
      severity: contextDriftChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: contextDriftChanges.map((change) => change.id),
      summary: `${contextDriftChanges.length} context-drift regression${contextDriftChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: contextDriftChanges.length,
        failedJudgeChanges: contextDriftChanges.filter((change) => change.id === "multi_agent.failedContextDriftJudges").length,
        scoreChanges: contextDriftChanges.filter((change) => change.id === "multi_agent.averageContextDriftScore" || change.id === "multi_agent.minimumContextDriftScore").length,
        staleChanges: contextDriftChanges.filter((change) => change.id === "multi_agent.contextDriftStaleVersions").length,
        violationChanges: contextDriftChanges.filter((change) => change.id === "multi_agent.contextDriftViolations").length,
        omittedChanges: contextDriftChanges.filter((change) => change.id === "multi_agent.contextDriftMaximumOmitted").length
      }
    }));
  }
  const teamProtocolChanges = comparison.changes.filter((change) =>
    change.category === "team_protocol" && scorecardChangeIsRegression(change)
  );
  if (teamProtocolChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "team_protocol_regression",
      severity: teamProtocolChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: teamProtocolChanges.map((change) => change.id),
      summary: `${teamProtocolChanges.length} team protocol regression${teamProtocolChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: { regressions: teamProtocolChanges.length }
    }));
  }
  const a2aTrustChanges = comparison.changes.filter((change) =>
    change.category === "a2a_trust" && scorecardChangeIsRegression(change)
  );
  if (a2aTrustChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "a2a_trust_regression",
      severity: a2aTrustChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: a2aTrustChanges.map((change) => change.id),
      summary: `${a2aTrustChanges.length} agent-to-agent trust regression${a2aTrustChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: { regressions: a2aTrustChanges.length }
    }));
  }
  const a2aTrustRecoveryFreshnessChanges = a2aTrustChanges.filter((change) =>
    change.id === "a2a_trust.staleRecoveries" ||
    change.id === "a2a_trust.staleRehearsals"
  );
  if (a2aTrustRecoveryFreshnessChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "a2a_trust_recovery_freshness",
      severity: a2aTrustRecoveryFreshnessChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: a2aTrustRecoveryFreshnessChanges.map((change) => change.id),
      summary: `${a2aTrustRecoveryFreshnessChanges.length} agent-to-agent trust recovery freshness regression${a2aTrustRecoveryFreshnessChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: a2aTrustRecoveryFreshnessChanges.length,
        staleRecoveryChanges: a2aTrustRecoveryFreshnessChanges.filter((change) => change.id === "a2a_trust.staleRecoveries").length,
        staleRehearsalChanges: a2aTrustRecoveryFreshnessChanges.filter((change) => change.id === "a2a_trust.staleRehearsals").length
      }
    }));
  }
  const a2aTrustRecoveryDriftChanges = a2aTrustChanges.filter((change) =>
    change.id === "a2a_trust.driftedRecoveries" ||
    change.id === "a2a_trust.driftedRehearsals"
  );
  if (a2aTrustRecoveryDriftChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "a2a_trust_recovery_drift",
      severity: a2aTrustRecoveryDriftChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: a2aTrustRecoveryDriftChanges.map((change) => change.id),
      summary: `${a2aTrustRecoveryDriftChanges.length} agent-to-agent trust recovery drift regression${a2aTrustRecoveryDriftChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: a2aTrustRecoveryDriftChanges.length,
        driftedRecoveryChanges: a2aTrustRecoveryDriftChanges.filter((change) => change.id === "a2a_trust.driftedRecoveries").length,
        driftedRehearsalChanges: a2aTrustRecoveryDriftChanges.filter((change) => change.id === "a2a_trust.driftedRehearsals").length
      }
    }));
  }
  const a2aTrustRecoveryRollbackChanges = comparison.changes.filter((change) =>
    scorecardChangeIsRegression(change) &&
    (change.id === "a2a_trust.rolledBackRecoveries" ||
      change.id === "multi_agent.rolledBackA2ATrustRecoveries")
  );
  if (a2aTrustRecoveryRollbackChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "a2a_trust_recovery_rollback",
      severity: a2aTrustRecoveryRollbackChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: a2aTrustRecoveryRollbackChanges.map((change) => change.id),
      summary: `${a2aTrustRecoveryRollbackChanges.length} agent-to-agent trust recovery rollback regression${a2aTrustRecoveryRollbackChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: {
        regressions: a2aTrustRecoveryRollbackChanges.length,
        rolledBackRecoveryChanges: a2aTrustRecoveryRollbackChanges.filter((change) => change.id === "a2a_trust.rolledBackRecoveries").length,
        multiAgentRolledBackRecoveryChanges: a2aTrustRecoveryRollbackChanges.filter((change) => change.id === "multi_agent.rolledBackA2ATrustRecoveries").length
      }
    }));
  }
  const deploymentChanges = comparison.changes.filter((change) =>
    change.category === "deployment" && scorecardChangeIsRegression(change)
  );
  if (deploymentChanges.length > 0) {
    alerts.push(releaseScorecardHistoryAlert({
      kind: "deployment_regression",
      severity: deploymentChanges.some((change) => change.severity === "blocking") ? "critical" : "warning",
      comparison,
      changeIds: deploymentChanges.map((change) => change.id),
      summary: `${deploymentChanges.length} deployment posture regression${deploymentChanges.length === 1 ? "" : "s"} appeared against ${comparison.baselineReleaseId}.`,
      metadata: { regressions: deploymentChanges.length }
    }));
  }
  return alerts;
}

function releaseScorecardHistoryAlert(input: {
  readonly kind: AgentReleaseScorecardHistoryAlertKind;
  readonly severity: AgentReleaseScorecardHistoryAlertSeverity;
  readonly comparison: AgentReleaseScorecardComparison;
  readonly changeIds: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject | undefined;
}): AgentReleaseScorecardHistoryAlert {
  const id = `scorecard_alert_${stableFingerprint(cleanObject({
    kind: input.kind,
    severity: input.severity,
    baselineReleaseId: input.comparison.baselineReleaseId,
    candidateReleaseId: input.comparison.candidateReleaseId,
    changeIds: [...input.changeIds],
    summary: input.summary
  })).slice(0, 16)}`;
  return cleanObject({
    id,
    kind: input.kind,
    severity: input.severity,
    releaseId: input.comparison.candidateReleaseId,
    baselineReleaseId: input.comparison.baselineReleaseId,
    summary: input.summary,
    changeIds: [...input.changeIds],
    metadata: input.metadata
  }) as unknown as AgentReleaseScorecardHistoryAlert;
}

function workflowRoomProofLinkRegressionRepairPacket(
  comparison: AgentReleaseScorecardComparison,
  changes: readonly AgentReleaseScorecardComparisonChange[]
): JsonObject {
  return cleanObject({
    protocol: OMEGA_WORKFLOW_ROOM_PROOF_LINK_REGRESSION_PROTOCOL,
    target: "workflow_room_proof_link",
    comparisonId: comparison.id,
    comparisonFingerprint: comparison.fingerprint,
    generatedAt: comparison.generatedAt,
    baselineReleaseId: comparison.baselineReleaseId,
    candidateReleaseId: comparison.candidateReleaseId,
    nextAction: "inspect_workflow_room_proof_link",
    repairRoute: "workflow",
    releaseRoute: "releases",
    queueItemId: "repair-workflow-proof",
    dispatchLane: "agent_to_agent",
    requiredReceiptProtocol: "omega-evidence-proof/v0",
    requiredReceiptSubjectKind: "workflow_room_proof_repair_execution",
    requiredReceiptTags: [
      "workflow-room-proof-repair-execution",
      comparison.candidateReleaseId,
      comparison.id,
      comparison.fingerprint
    ],
    requiredChecks: ["repair_performed", "workflow_room_rechecked", "release_ready_rechecked"],
    changeIds: changes.map((change) => change.id),
    changes: changes.map((change) => cleanObject({
      id: change.id,
      category: change.category,
      label: change.label,
      from: change.from,
      to: change.to,
      delta: change.delta,
      direction: change.direction,
      severity: change.severity,
      summary: change.summary
    })),
    blockers: changes.filter((change) => change.severity === "blocking").length,
    summary: `${changes.length} workflow-room proof-link regression${changes.length === 1 ? "" : "s"} need room, graph, team-eval, or optimization review.`
  });
}

function shipCockpitRouteDispatchRegressionRepairPacket(
  comparison: AgentReleaseScorecardComparison,
  changes: readonly AgentReleaseScorecardComparisonChange[]
): JsonObject {
  return cleanObject({
    protocol: OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_REGRESSION_PROTOCOL,
    target: "ship_cockpit_route_dispatch",
    comparisonId: comparison.id,
    comparisonFingerprint: comparison.fingerprint,
    generatedAt: comparison.generatedAt,
    baselineReleaseId: comparison.baselineReleaseId,
    candidateReleaseId: comparison.candidateReleaseId,
    nextAction: "review_ship_cockpit_route_dispatch",
    repairRoute: "releases",
    releaseRoute: "releases",
    queueItemId: "repair-ship-cockpit-route-dispatch",
    dispatchLane: "agent_to_agent",
    requiredReceiptProtocol: "omega-evidence-proof/v0",
    requiredReceiptSubjectKind: "ship_cockpit_route_dispatch",
    requiredReceiptTags: [
      "ship-cockpit-route-dispatch",
      comparison.candidateReleaseId,
      comparison.id,
      comparison.fingerprint
    ],
    requiredChecks: ["route_allowed", "owning_command_closed", "rollback_context_preserved"],
    changeIds: changes.map((change) => change.id),
    changes: changes.map((change) => cleanObject({
      id: change.id,
      category: change.category,
      label: change.label,
      from: change.from,
      to: change.to,
      delta: change.delta,
      direction: change.direction,
      severity: change.severity,
      summary: change.summary
    })),
    blockers: changes.filter((change) => change.severity === "blocking").length,
    summary: `${changes.length} Ship cockpit route-dispatch regression${changes.length === 1 ? "" : "s"} need route, owner, rollback, or command-closure review.`
  });
}

interface A2ATrustRepairRollbackItem {
  readonly releaseId: string;
  readonly agentId: string;
  readonly environment: AgentReleaseEnvironment;
  readonly createdAt: string;
  readonly recoveryId: string;
  readonly ownerId?: string | undefined;
  readonly teamId?: string | undefined;
  readonly queueId?: string | undefined;
  readonly recoveryApprovalId?: string | undefined;
  readonly rollbackApprovalId?: string | undefined;
  readonly approvalPath: string;
  readonly peerIds: readonly string[];
  readonly evidenceFamilies: readonly string[];
  readonly recoveredEvidenceIds: readonly string[];
  readonly actionKinds: readonly string[];
  readonly rolledBackAt?: string | undefined;
}

interface MutableA2ATrustRepairQualityTrendGroup {
  readonly dimension: AgentReleaseA2ATrustRepairQualityTrendDimension;
  readonly key: string;
  readonly label: string;
  rollbacks: number;
  firstSeenAt?: string | undefined;
  lastSeenAt?: string | undefined;
  readonly releaseIds: Set<string>;
  readonly recoveryIds: Set<string>;
  readonly agentIds: Set<string>;
  readonly environmentIds: Set<string>;
  readonly peerIds: Set<string>;
  readonly ownerIds: Set<string>;
  readonly teamIds: Set<string>;
  readonly queueIds: Set<string>;
  readonly approvalPaths: Set<string>;
  readonly evidenceFamilies: Set<string>;
  readonly evidenceIds: Set<string>;
  readonly actionKinds: Set<string>;
}

function releaseA2ATrustRepairRollbackItems(release: AgentReleaseRecord): A2ATrustRepairRollbackItem[] {
  const evidenceById = new Map(release.evidence.map((evidence) => [evidence.id, evidence]));
  return release.evidence
    .filter((evidence) => evidence.kind === "a2a_trust_remediation_recovery" && evidence.status === "rolled_back")
    .map((evidence) => {
      const metadata = evidence.metadata ?? {};
      const rollback = jsonObject(metadata, "rollback");
      const recoveredEvidenceIds = uniqueStrings([
        ...jsonStringArray(metadata, "recoveredEvidenceIds"),
        ...(rollback !== undefined ? jsonStringArray(rollback, "recoveredEvidenceIds") : [])
      ]);
      const linkedEvidence = recoveredEvidenceIds
        .map((id) => evidenceById.get(id))
        .filter((item): item is AgentReleaseEvidence => item !== undefined);
      const peerIds = uniqueStrings([
        ...linkedEvidence.flatMap(a2aTrustRepairQualityEvidencePeerIds),
        ...jsonStringArray(metadata, "peerIds")
      ]);
      const linkedEvidenceFamilies = uniqueStrings(linkedEvidence.map((item) => item.kind));
      const inferredEvidenceFamilies = uniqueStrings(recoveredEvidenceIds.map(a2aTrustRepairQualityEvidenceFamilyFromId));
      const actionKinds = uniqueStrings(jsonObjectArray(metadata, "actions")
        .map((action) => jsonString(action, "action"))
        .filter((value): value is string => value !== undefined && value.length > 0));
      const recoveryApprovalId = jsonString(metadata, "approvalId");
      const rollbackApprovalId = rollback !== undefined ? jsonString(rollback, "approvalId") : undefined;
      return {
        releaseId: release.id,
        agentId: release.agentId,
        environment: release.environment,
        createdAt: release.createdAt,
        recoveryId: evidence.id,
        ownerId: jsonString(metadata, "ownerId"),
        teamId: jsonString(metadata, "teamId"),
        queueId: jsonString(metadata, "queueId"),
        recoveryApprovalId,
        rollbackApprovalId,
        approvalPath: `${recoveryApprovalId ?? "missing_recovery_approval"}->${rollbackApprovalId ?? "missing_rollback_approval"}`,
        peerIds: peerIds.length > 0 ? peerIds : ["unknown_peer"],
        evidenceFamilies: (linkedEvidenceFamilies.length > 0 ? linkedEvidenceFamilies : inferredEvidenceFamilies).filter((value) => value.length > 0),
        recoveredEvidenceIds,
        actionKinds: actionKinds.length > 0 ? actionKinds : ["unknown_action"],
        rolledBackAt: rollback !== undefined ? jsonString(rollback, "rolledBackAt") : undefined
      } satisfies A2ATrustRepairRollbackItem;
    });
}

function a2aTrustRepairQualityTrendGroups(
  items: readonly A2ATrustRepairRollbackItem[],
  options: AgentReleaseA2ATrustRepairQualityTrendOptions
): AgentReleaseA2ATrustRepairQualityTrendGroup[] {
  const minRollbacks = options.minRollbacks ?? 2;
  const maxGroups = options.maxGroups ?? 12;
  const groups = new Map<string, MutableA2ATrustRepairQualityTrendGroup>();
  for (const item of items) {
    addA2ATrustRepairQualityGroup(groups, "agent", item.agentId, item.agentId, item);
    addA2ATrustRepairQualityGroup(groups, "environment", item.environment, item.environment, item);
    for (const peerId of item.peerIds) {
      addA2ATrustRepairQualityGroup(groups, "peer", peerId, peerId, item);
    }
    addA2ATrustRepairQualityGroup(groups, "owner", item.ownerId ?? "unassigned_owner", item.ownerId ?? "unassigned owner", item);
    addA2ATrustRepairQualityGroup(groups, "team", item.teamId ?? "unassigned_team", item.teamId ?? "unassigned team", item);
    addA2ATrustRepairQualityGroup(groups, "queue", item.queueId ?? "unassigned_queue", item.queueId ?? "unassigned queue", item);
    addA2ATrustRepairQualityGroup(groups, "approval", item.approvalPath, item.approvalPath, item);
    for (const family of item.evidenceFamilies.length > 0 ? item.evidenceFamilies : ["unknown_evidence"]) {
      addA2ATrustRepairQualityGroup(groups, "evidence", family, family, item);
    }
    for (const action of item.actionKinds) {
      addA2ATrustRepairQualityGroup(groups, "action", action, action, item);
    }
  }
  return Array.from(groups.values())
    .map(finalizeA2ATrustRepairQualityTrendGroup)
    .filter((group) => group.rollbacks >= minRollbacks)
    .sort((left, right) =>
      alertSeverityRank(right.severity) - alertSeverityRank(left.severity) ||
      right.rollbacks - left.rollbacks ||
      right.releases - left.releases ||
      left.dimension.localeCompare(right.dimension) ||
      left.key.localeCompare(right.key)
    )
    .slice(0, maxGroups);
}

function addA2ATrustRepairQualityGroup(
  groups: Map<string, MutableA2ATrustRepairQualityTrendGroup>,
  dimension: AgentReleaseA2ATrustRepairQualityTrendDimension,
  key: string,
  label: string,
  item: A2ATrustRepairRollbackItem
): void {
  const groupKey = `${dimension}\u0000${key}`;
  let group = groups.get(groupKey);
  if (group === undefined) {
    group = {
      dimension,
      key,
      label,
      rollbacks: 0,
      releaseIds: new Set<string>(),
      recoveryIds: new Set<string>(),
      agentIds: new Set<string>(),
      environmentIds: new Set<string>(),
      peerIds: new Set<string>(),
      ownerIds: new Set<string>(),
      teamIds: new Set<string>(),
      queueIds: new Set<string>(),
      approvalPaths: new Set<string>(),
      evidenceFamilies: new Set<string>(),
      evidenceIds: new Set<string>(),
      actionKinds: new Set<string>()
    };
    groups.set(groupKey, group);
  }
  group.rollbacks += 1;
  const seenAt = item.rolledBackAt ?? item.createdAt;
  group.firstSeenAt = group.firstSeenAt === undefined || seenAt < group.firstSeenAt ? seenAt : group.firstSeenAt;
  group.lastSeenAt = group.lastSeenAt === undefined || seenAt > group.lastSeenAt ? seenAt : group.lastSeenAt;
  group.releaseIds.add(item.releaseId);
  group.recoveryIds.add(item.recoveryId);
  group.agentIds.add(item.agentId);
  group.environmentIds.add(item.environment);
  for (const peerId of item.peerIds) group.peerIds.add(peerId);
  if (item.ownerId !== undefined) group.ownerIds.add(item.ownerId);
  if (item.teamId !== undefined) group.teamIds.add(item.teamId);
  if (item.queueId !== undefined) group.queueIds.add(item.queueId);
  group.approvalPaths.add(item.approvalPath);
  for (const family of item.evidenceFamilies) group.evidenceFamilies.add(family);
  for (const evidenceId of item.recoveredEvidenceIds) group.evidenceIds.add(evidenceId);
  for (const action of item.actionKinds) group.actionKinds.add(action);
}

function finalizeA2ATrustRepairQualityTrendGroup(
  group: MutableA2ATrustRepairQualityTrendGroup
): AgentReleaseA2ATrustRepairQualityTrendGroup {
  const releaseIds = Array.from(group.releaseIds).sort();
  const recoveryIds = Array.from(group.recoveryIds).sort();
  const agentIds = Array.from(group.agentIds).sort();
  const environmentIds = Array.from(group.environmentIds).sort();
  const peerIds = Array.from(group.peerIds).sort();
  const ownerIds = Array.from(group.ownerIds).sort();
  const teamIds = Array.from(group.teamIds).sort();
  const queueIds = Array.from(group.queueIds).sort();
  const approvalPaths = Array.from(group.approvalPaths).sort();
  const evidenceFamilies = Array.from(group.evidenceFamilies).sort();
  const evidenceIds = Array.from(group.evidenceIds).sort();
  const actionKinds = Array.from(group.actionKinds).sort();
  const severity: AgentReleaseScorecardHistoryAlertSeverity =
    group.rollbacks >= 3 || releaseIds.length >= 3 || recoveryIds.length >= 3 ? "critical" : "warning";
  const id = `a2a_trust_repair_quality_group_${stableFingerprint(cleanObject({
    dimension: group.dimension,
    key: group.key,
    rollbacks: group.rollbacks,
    releaseIds,
    recoveryIds
  })).slice(0, 16)}`;
  return cleanObject({
    id,
    dimension: group.dimension,
    key: group.key,
    label: group.label,
    severity,
    rollbacks: group.rollbacks,
    releases: releaseIds.length,
    recoveries: recoveryIds.length,
    agents: agentIds.length,
    environments: environmentIds.length,
    firstSeenAt: group.firstSeenAt,
    lastSeenAt: group.lastSeenAt,
    releaseIds,
    recoveryIds,
    agentIds,
    environmentIds,
    peerIds,
    ownerIds,
    teamIds,
    queueIds,
    approvalPaths,
    evidenceFamilies,
    evidenceIds,
    actionKinds,
    recommendation: a2aTrustRepairQualityRecommendation(group.dimension, group.label, group.rollbacks, severity)
  }) as unknown as AgentReleaseA2ATrustRepairQualityTrendGroup;
}

function a2aTrustRepairQualityRecommendation(
  dimension: AgentReleaseA2ATrustRepairQualityTrendDimension,
  label: string,
  rollbacks: number,
  severity: AgentReleaseScorecardHistoryAlertSeverity
): string {
  const prefix = severity === "critical" ? "Escalate" : "Review";
  switch (dimension) {
    case "peer":
      return `${prefix} peer ${label}; ${rollbacks} trust repairs were reversed for this peer.`;
    case "owner":
    case "team":
    case "queue":
      return `${prefix} recovery route ${label}; repeated reversals may indicate unclear ownership or weak closure criteria.`;
    case "approval":
      return `${prefix} approval path ${label}; repeated reversals may indicate approval evidence is too weak.`;
    case "evidence":
      return `${prefix} evidence family ${label}; repeated reversals may indicate recovered evidence does not prove durable readiness.`;
    case "action":
      return `${prefix} repair action ${label}; repeated reversals may indicate the action needs a stronger rehearsal or rollback policy.`;
    case "agent":
      return `${prefix} agent ${label}; repeated trust-repair reversals are accumulating for this agent.`;
    case "environment":
      return `${prefix} ${label} promotion policy; repeated trust-repair reversals are accumulating in this environment.`;
  }
}

function a2aTrustRepairQualityPolicyRecommendations(
  group: AgentReleaseA2ATrustRepairQualityTrendGroup,
  basePolicy: AgentReleasePolicy,
  options: AgentReleaseA2ATrustRepairQualityPolicyPlanOptions
): AgentReleaseA2ATrustRepairQualityPolicyRecommendation[] {
  const patch = a2aTrustRepairQualityBasePolicyPatch(group, basePolicy, options);
  const recommendations: AgentReleaseA2ATrustRepairQualityPolicyRecommendation[] = [];
  recommendations.push(a2aTrustRepairQualityPolicyRecommendation({
    group,
    kind: a2aTrustRepairQualityPolicyKindForGroup(group.dimension),
    summary: a2aTrustRepairQualityPolicySummary(group),
    policyPatch: patch,
    routePatch: a2aTrustRepairQualityRoutePatch(group)
  }));
  if (group.severity === "critical" && group.dimension !== "approval" && basePolicy.requireManualApproval !== true) {
    recommendations.push(a2aTrustRepairQualityPolicyRecommendation({
      group,
      kind: "require_manual_approval",
      summary: `Require manual approval for trust recovery after ${group.rollbacks} repeated reversal${group.rollbacks === 1 ? "" : "s"} in ${group.dimension}:${group.label}.`,
      policyPatch: { requireManualApproval: true, allowWarnings: false }
    }));
  }
  return recommendations;
}

function a2aTrustRepairQualityPolicyApproval(
  mode: AgentReleaseA2ATrustRepairQualityPolicyApplicationMode,
  generatedAt: string,
  options: AgentReleaseA2ATrustRepairQualityPolicyApplicationOptions | AgentReleaseA2ATrustRepairQualityPolicyRollbackOptions
): AgentReleaseA2ATrustRepairQualityPolicyApproval {
  const approved = options.approved === true;
  const approvedBy = options.approvedBy ?? (approved ? options.actor : undefined);
  return cleanObject({
    required: mode === "apply",
    approved,
    approvalId: options.approvalId,
    approvedBy,
    approvedAt: options.approvedAt ?? (approved ? generatedAt : undefined),
    summary: options.approvalSummary,
    metadata: options.approvalMetadata
  }) as unknown as AgentReleaseA2ATrustRepairQualityPolicyApproval;
}

function a2aTrustRepairQualityPolicyApplicationStatus(
  plan: AgentReleaseA2ATrustRepairQualityPolicyPlan,
  mode: AgentReleaseA2ATrustRepairQualityPolicyApplicationMode,
  approval: AgentReleaseA2ATrustRepairQualityPolicyApproval,
  hasPolicyPatch: boolean,
  requireRecommendations: boolean
): AgentReleaseA2ATrustRepairQualityPolicyApplicationStatus {
  if (requireRecommendations && (plan.recommendationCount === 0 || !hasPolicyPatch)) {
    return "blocked";
  }
  if (mode === "dry_run") {
    return "dry_run";
  }
  return approval.approved && approval.approvedBy !== undefined ? "ready" : "pending_approval";
}

function a2aTrustRepairQualityPolicyRollbackStatus(
  application: AgentReleaseA2ATrustRepairQualityPolicyApplication,
  mode: AgentReleaseA2ATrustRepairQualityPolicyApplicationMode,
  approval: AgentReleaseA2ATrustRepairQualityPolicyApproval
): AgentReleaseA2ATrustRepairQualityPolicyRollbackStatus {
  if (application.status !== "ready" || application.appliedPolicy === undefined) {
    return "blocked";
  }
  if (mode === "dry_run") {
    return "dry_run";
  }
  return approval.approved && approval.approvedBy !== undefined ? "ready" : "pending_approval";
}

function a2aTrustRepairQualityPolicyApplicationSummary(
  plan: AgentReleaseA2ATrustRepairQualityPolicyPlan,
  status: AgentReleaseA2ATrustRepairQualityPolicyApplicationStatus
): string {
  switch (status) {
    case "ready":
      return `Applied trust repair policy ${plan.recommendedPolicy.id ?? "custom"} from ${plan.recommendationCount} recommendation${plan.recommendationCount === 1 ? "" : "s"}.`;
    case "dry_run":
      return `Dry-run checked trust repair policy ${plan.recommendedPolicy.id ?? "custom"} from ${plan.recommendationCount} recommendation${plan.recommendationCount === 1 ? "" : "s"}.`;
    case "pending_approval":
      return `Trust repair policy ${plan.recommendedPolicy.id ?? "custom"} is waiting for approval before apply.`;
    case "blocked":
      return "Trust repair policy application is blocked because the plan has no applicable hardened policy recommendations.";
  }
}

function a2aTrustRepairQualityPolicyRollbackSummary(
  application: AgentReleaseA2ATrustRepairQualityPolicyApplication,
  status: AgentReleaseA2ATrustRepairQualityPolicyRollbackStatus
): string {
  switch (status) {
    case "ready":
      return `Rolled back trust repair policy ${application.appliedPolicy?.id ?? "custom"} to ${application.previousPolicy.id ?? "custom"}.`;
    case "dry_run":
      return `Dry-run checked rollback from trust repair policy ${application.appliedPolicy?.id ?? "custom"} to ${application.previousPolicy.id ?? "custom"}.`;
    case "pending_approval":
      return `Trust repair policy rollback for ${application.appliedPolicy?.id ?? "custom"} is waiting for approval.`;
    case "blocked":
      return `Trust repair policy rollback is blocked because application ${application.id} is not an applied policy.`;
  }
}

function a2aTrustRepairQualityPlanBasePolicy(
  plan: AgentReleaseA2ATrustRepairQualityPolicyPlan
): AgentReleasePolicy {
  if (plan.basePolicy !== undefined) {
    return plan.basePolicy;
  }
  if (plan.recommendedPolicy.id === plan.basePolicyId) {
    return plan.recommendedPolicy;
  }
  if (plan.basePolicyId === "development" || plan.basePolicyId === "release" || plan.basePolicyId === "enterprise") {
    return resolveAgentReleasePolicy(plan.basePolicyId);
  }
  return cleanObject({
    id: plan.basePolicyId,
    name: "Custom Release Policy",
    description: `Restored base policy placeholder for ${plan.basePolicyId}.`
  }) as unknown as AgentReleasePolicy;
}

function a2aTrustRepairQualityPolicyRecommendation(input: {
  readonly group: AgentReleaseA2ATrustRepairQualityTrendGroup;
  readonly kind: AgentReleaseA2ATrustRepairQualityPolicyRecommendationKind;
  readonly summary: string;
  readonly policyPatch?: AgentReleaseA2ATrustRepairQualityPolicyPatch | undefined;
  readonly routePatch?: AgentReleaseA2ATrustRemediationRecoveryRoute | undefined;
}): AgentReleaseA2ATrustRepairQualityPolicyRecommendation {
  const id = `a2a_trust_repair_policy_rec_${stableFingerprint(cleanObject({
    groupId: input.group.id,
    kind: input.kind,
    summary: input.summary
  })).slice(0, 16)}`;
  return cleanObject({
    id,
    kind: input.kind,
    severity: input.group.severity,
    groupId: input.group.id,
    dimension: input.group.dimension,
    key: input.group.key,
    summary: input.summary,
    policyPatch: input.policyPatch !== undefined ? cleanObject(input.policyPatch as Record<string, JsonValue | undefined>) : undefined,
    routePatch: input.routePatch !== undefined ? toJsonValue(input.routePatch) : undefined,
    peerIds: [...input.group.peerIds],
    ownerIds: [...input.group.ownerIds],
    teamIds: [...input.group.teamIds],
    queueIds: [...input.group.queueIds],
    approvalPaths: [...input.group.approvalPaths],
    evidenceFamilies: [...input.group.evidenceFamilies],
    actionKinds: [...input.group.actionKinds],
    releaseIds: [...input.group.releaseIds],
    recoveryIds: [...input.group.recoveryIds]
  }) as unknown as AgentReleaseA2ATrustRepairQualityPolicyRecommendation;
}

function a2aTrustRepairQualityPolicyKindForGroup(
  dimension: AgentReleaseA2ATrustRepairQualityTrendDimension
): AgentReleaseA2ATrustRepairQualityPolicyRecommendationKind {
  switch (dimension) {
    case "peer":
      return "restrict_peer_delegation";
    case "owner":
    case "team":
    case "queue":
      return "reroute_recovery_owner";
    case "approval":
      return "require_manual_approval";
    case "evidence":
      return "require_recovery_no_drift";
    case "action":
      return "strengthen_repair_action";
    case "agent":
    case "environment":
      return "require_recovery_rehearsal";
  }
}

function a2aTrustRepairQualityBasePolicyPatch(
  group: AgentReleaseA2ATrustRepairQualityTrendGroup,
  basePolicy: AgentReleasePolicy,
  options: AgentReleaseA2ATrustRepairQualityPolicyPlanOptions
): AgentReleaseA2ATrustRepairQualityPolicyPatch {
  const critical = group.severity === "critical";
  const recoveryMaxAgeMs = Math.max(
    options.minRecoveryMaxAgeMs ?? 3600000,
    Math.floor((basePolicy.a2aTrustRecoveryMaxAgeMs ?? 86400000) / (critical ? 4 : 2))
  );
  const rehearsalMaxAgeMs = Math.max(
    options.minRehearsalMaxAgeMs ?? 900000,
    Math.floor((basePolicy.a2aTrustRecoveryRehearsalMaxAgeMs ?? 21600000) / (critical ? 4 : 2))
  );
  const patch: AgentReleaseA2ATrustRepairQualityPolicyPatch = {
    requireA2ATrustEvidence: true,
    requireA2ATrustReady: true,
    requireA2ATrustRecoveryClosure: true,
    requireA2ATrustRecoveryRehearsal: true,
    requireA2ATrustRecoveryFreshness: true,
    requireA2ATrustRecoveryNoDrift: true,
    a2aTrustRecoveryMaxAgeMs: recoveryMaxAgeMs,
    a2aTrustRecoveryRehearsalMaxAgeMs: rehearsalMaxAgeMs,
    ...(group.dimension === "approval" || critical ? { requireManualApproval: true, allowWarnings: false } : {})
  };
  return patch;
}

function a2aTrustRepairQualityRoutePatch(
  group: AgentReleaseA2ATrustRepairQualityTrendGroup
): AgentReleaseA2ATrustRemediationRecoveryRoute | undefined {
  if (group.dimension !== "owner" && group.dimension !== "team" && group.dimension !== "queue") {
    return undefined;
  }
  return cleanObject({
    ownerId: group.ownerIds[0],
    teamId: group.teamIds[0],
    queueId: group.queueIds[0],
    priority: group.severity === "critical" ? "urgent" : "high"
  }) as unknown as AgentReleaseA2ATrustRemediationRecoveryRoute;
}

function a2aTrustRepairQualityPolicySummary(group: AgentReleaseA2ATrustRepairQualityTrendGroup): string {
  switch (group.dimension) {
    case "peer":
      return `Restrict or require fresh trust repair evidence before delegating to peer ${group.label}; ${group.rollbacks} repairs were reversed.`;
    case "owner":
    case "team":
    case "queue":
      return `Escalate trust recovery routing for ${group.label}; repeated reversals suggest the route needs stronger ownership or closure criteria.`;
    case "approval":
      return `Require stronger manual approval evidence for recovery path ${group.label}; repeated reversals followed this approval path.`;
    case "evidence":
      return `Require fresh, no-drift recovery evidence for ${group.label}; repeated reversals clustered around this evidence family.`;
    case "action":
      return `Strengthen rehearsal and rollback policy for repair action ${group.label}; repeated reversals clustered around this action.`;
    case "agent":
      return `Tighten trust recovery gates for agent ${group.label}; repeated repair reversals are accumulating.`;
    case "environment":
      return `Tighten trust recovery gates for ${group.label}; repeated repair reversals are accumulating in this environment.`;
  }
}

function mergeA2ATrustRepairQualityPolicyPatches(
  patches: readonly (AgentReleaseA2ATrustRepairQualityPolicyPatch | undefined)[]
): AgentReleaseA2ATrustRepairQualityPolicyPatch {
  const defined = patches.filter((patch): patch is AgentReleaseA2ATrustRepairQualityPolicyPatch => patch !== undefined);
  const recoveryMaxAges = defined
    .map((patch) => patch.a2aTrustRecoveryMaxAgeMs)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const rehearsalMaxAges = defined
    .map((patch) => patch.a2aTrustRecoveryRehearsalMaxAgeMs)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return cleanObject({
    requireA2ATrustEvidence: defined.some((patch) => patch.requireA2ATrustEvidence === true) ? true : undefined,
    requireA2ATrustReady: defined.some((patch) => patch.requireA2ATrustReady === true) ? true : undefined,
    requireA2ATrustRecoveryClosure: defined.some((patch) => patch.requireA2ATrustRecoveryClosure === true) ? true : undefined,
    requireA2ATrustRecoveryRehearsal: defined.some((patch) => patch.requireA2ATrustRecoveryRehearsal === true) ? true : undefined,
    requireA2ATrustRecoveryFreshness: defined.some((patch) => patch.requireA2ATrustRecoveryFreshness === true) ? true : undefined,
    requireA2ATrustRecoveryNoDrift: defined.some((patch) => patch.requireA2ATrustRecoveryNoDrift === true) ? true : undefined,
    a2aTrustRecoveryMaxAgeMs: recoveryMaxAges.length > 0 ? Math.min(...recoveryMaxAges) : undefined,
    a2aTrustRecoveryRehearsalMaxAgeMs: rehearsalMaxAges.length > 0 ? Math.min(...rehearsalMaxAges) : undefined,
    requireManualApproval: defined.some((patch) => patch.requireManualApproval === true) ? true : undefined,
    allowWarnings: defined.some((patch) => patch.allowWarnings === false) ? false : undefined
  }) as unknown as AgentReleaseA2ATrustRepairQualityPolicyPatch;
}

function a2aTrustRepairQualityEvidencePeerIds(evidence: AgentReleaseEvidence): string[] {
  const metadata = evidence.metadata ?? {};
  return uniqueStrings([
    ...jsonStringArray(metadata, "peerIds"),
    ...jsonObjectArray(metadata, "records")
      .map((record) => jsonString(record, "peerId"))
      .filter((value): value is string => value !== undefined && value.length > 0)
  ]);
}

function a2aTrustRepairQualityEvidenceFamilyFromId(id: string): string {
  const parts = id.split("_").filter((part) => part.length > 0);
  return parts.length >= 3 ? parts.slice(0, 3).join("_") : id;
}

function releaseScorecardHistorySummary(
  entries: readonly AgentReleaseScorecardHistoryEntry[],
  alerts: readonly AgentReleaseScorecardHistoryAlert[],
  repairQualityTrend?: AgentReleaseA2ATrustRepairQualityTrend,
  repairQualityPolicyPlan?: AgentReleaseA2ATrustRepairQualityPolicyPlan
): JsonObject {
  const compared = entries.filter((entry) => entry.comparison !== undefined);
  const scoreDeltas = compared.map((entry) => entry.comparison?.scoreDelta ?? 0);
  return cleanObject({
    releases: entries.length,
    compared: compared.length,
    alerts: alerts.length,
    criticalAlerts: alerts.filter((alert) => alert.severity === "critical").length,
    warningAlerts: alerts.filter((alert) => alert.severity === "warning").length,
    averageScoreDelta: scoreDeltas.length > 0 ? roundMetric(average(scoreDeltas)) : undefined,
    scoreRegressions: compared.filter((entry) => (entry.comparison?.scoreDelta ?? 0) < 0).length,
    readinessRegressions: compared.filter((entry) => entry.comparison?.readiness === "regressed").length,
    blockingRegressions: compared.reduce((sum, entry) => sum + (entry.comparison?.blockingRegressions ?? 0), 0),
    benchmarkAlerts: alerts.filter((alert) => alert.kind === "benchmark_regression").length,
    modelProviderSmokeAlerts: alerts.filter((alert) => alert.kind === "model_provider_smoke_regression").length,
    realtimeProviderAlerts: alerts.filter((alert) => alert.kind === "realtime_provider_regression").length,
    roboticsProviderAlerts: alerts.filter((alert) => alert.kind === "robotics_provider_regression").length,
    workflowRuntimeProviderAlerts: alerts.filter((alert) => alert.kind === "workflow_runtime_provider_regression").length,
    delegatedWorkAlerts: alerts.filter((alert) => alert.kind === "delegated_work_regression").length,
    multiAgentAlerts: alerts.filter((alert) => alert.kind === "multi_agent_regression").length,
    workflowRoomProofLinkAlerts: alerts.filter((alert) => alert.kind === "workflow_room_proof_link_regression").length,
    shipCockpitRouteDispatchAlerts: alerts.filter((alert) => alert.kind === "ship_cockpit_route_dispatch_regression").length,
    communicationEfficiencyAlerts: alerts.filter((alert) => alert.kind === "communication_efficiency_regression").length,
    communicationTopologyAlerts: alerts.filter((alert) => alert.kind === "communication_topology_regression").length,
    coordinationQualityAlerts: alerts.filter((alert) => alert.kind === "coordination_quality_regression").length,
    societyGovernanceAlerts: alerts.filter((alert) => alert.kind === "society_governance_regression").length,
    businessOutcomeAlerts: alerts.filter((alert) => alert.kind === "business_outcome_regression").length,
    tradeoffAlerts: alerts.filter((alert) => alert.kind === "tradeoff_regression").length,
    contextDriftAlerts: alerts.filter((alert) => alert.kind === "context_drift_regression").length,
    teamProtocolAlerts: alerts.filter((alert) => alert.kind === "team_protocol_regression").length,
    a2aTrustAlerts: alerts.filter((alert) => alert.kind === "a2a_trust_regression").length,
    a2aTrustRecoveryFreshnessAlerts: alerts.filter((alert) => alert.kind === "a2a_trust_recovery_freshness").length,
    a2aTrustRecoveryDriftAlerts: alerts.filter((alert) => alert.kind === "a2a_trust_recovery_drift").length,
    a2aTrustRecoveryRollbackAlerts: alerts.filter((alert) => alert.kind === "a2a_trust_recovery_rollback").length,
    a2aTrustRepairQualityTrend: repairQualityTrend !== undefined ? summarizeAgentReleaseA2ATrustRepairQualityTrend(repairQualityTrend) : undefined,
    a2aTrustRepairQualityPolicyPlan: repairQualityPolicyPlan !== undefined ? summarizeAgentReleaseA2ATrustRepairQualityPolicyPlan(repairQualityPolicyPlan) : undefined,
    deploymentAlerts: alerts.filter((alert) => alert.kind === "deployment_regression").length
  });
}

function scorecardMetricSummary(
  label: string,
  from: JsonValue | undefined,
  to: JsonValue | undefined,
  delta: number | undefined,
  direction: AgentReleaseScorecardComparisonDirection
): string {
  const deltaText = delta === undefined || direction === "changed" ? "" : ` (${delta >= 0 ? "+" : ""}${delta})`;
  return `${label} ${direction} from ${scorecardValueLabel(from)} to ${scorecardValueLabel(to)}${deltaText}.`;
}

function scorecardValueLabel(value: JsonValue | undefined): string {
  if (value === undefined) {
    return "none";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : String(roundMetric(value));
  }
  if (typeof value === "string" || typeof value === "boolean" || value === null) {
    return String(value);
  }
  return JSON.stringify(value);
}

function scorecardDimensionSnapshot(dimension: AgentReleaseScorecardDimension): JsonObject {
  return cleanObject({
    id: dimension.id,
    status: dimension.status,
    required: dimension.required,
    score: dimension.score,
    blockers: dimension.blockers.length,
    warnings: dimension.warnings.length,
    summary: dimension.summary
  });
}

function scorecardReadinessRank(readiness: AgentReleaseReadiness): number {
  switch (readiness) {
    case "blocked": return 0;
    case "rolled_back": return 0;
    case "archived": return 0;
    case "needs_review": return 1;
    case "promotable": return 2;
    case "promoted": return 3;
  }
}

function gateStatusRank(status: AgentReleaseGateStatus): number {
  switch (status) {
    case "failed": return 0;
    case "pending": return 1;
    case "warning": return 2;
    case "waived": return 3;
    case "passed": return 4;
  }
}

function scorecardBooleanRank(value: boolean | undefined, polarity: "true" | "false" | "neutral"): number {
  if (value === undefined || polarity === "neutral") {
    return 0;
  }
  return polarity === "true"
    ? value ? 1 : 0
    : value ? 0 : 1;
}

function jsonNumber(object: JsonObject, key: string): number | undefined {
  const value = object[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function jsonBoolean(object: JsonObject, key: string): boolean | undefined {
  const value = object[key];
  return typeof value === "boolean" ? value : undefined;
}

function jsonString(object: JsonObject, key: string): string | undefined {
  const value = object[key];
  return typeof value === "string" ? value : undefined;
}

function jsonStringArray(object: JsonObject, key: string): string[] {
  const value = object[key];
  return Array.isArray(value)
    ? uniqueStrings(value.filter((item): item is string => typeof item === "string"))
    : [];
}

function jsonObject(object: JsonObject, key: string): JsonObject | undefined {
  const value = object[key];
  return isJsonObject(value) ? value : undefined;
}

function jsonObjectArray(object: JsonObject, key: string): JsonObject[] {
  const value = object[key];
  return Array.isArray(value)
    ? value.filter(isJsonObject)
    : [];
}

function roundMetric(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

function uniqueDefinedStrings(values: readonly (string | undefined)[]): string[] {
  return uniqueStrings(values.filter((value): value is string => typeof value === "string" && value.length > 0));
}

function uniqueAgentReleaseEvidence(values: readonly AgentReleaseEvidence[]): AgentReleaseEvidence[] {
  const seen = new Set<string>();
  const evidence: AgentReleaseEvidence[] = [];
  for (const value of values) {
    if (seen.has(value.id)) {
      continue;
    }
    seen.add(value.id);
    evidence.push(value);
  }
  return evidence;
}

function normalizeApproval(approval: AgentReleaseApproval, createdAt: string): AgentReleaseApproval {
  return cleanObject({
    ...approval,
    createdAt: approval.createdAt ?? createdAt
  }) as unknown as AgentReleaseApproval;
}

function agentReleaseFingerprint(value: JsonValue): string {
  return stableFingerprint(value);
}

function agentReleaseGateToJson(gate: AgentReleaseGate): JsonObject {
  return cleanObject({
    id: gate.id,
    kind: gate.kind,
    name: gate.name,
    status: gate.status,
    required: gate.required,
    summary: gate.summary,
    evidenceIds: [...gate.evidenceIds],
    metadata: gate.metadata
  });
}

function agentReleaseEvidenceToJson(evidence: AgentReleaseEvidence): JsonObject {
  return cleanObject({
    id: evidence.id,
    kind: evidence.kind,
    status: evidence.status,
    passed: evidence.passed,
    score: evidence.score,
    fingerprint: evidence.fingerprint,
    uri: evidence.uri,
    summary: evidence.summary,
    metadata: evidence.metadata
  });
}

function agentReleaseApprovalToJson(approval: AgentReleaseApproval): JsonObject {
  return cleanObject({
    id: approval.id,
    reviewerId: approval.reviewerId,
    status: approval.status,
    reason: approval.reason,
    createdAt: approval.createdAt,
    metadata: approval.metadata
  });
}

function agentReleaseArtifactToJson(artifact: AgentReleaseArtifact): JsonObject {
  return cleanObject({
    id: artifact.id,
    kind: artifact.kind,
    uri: artifact.uri,
    fingerprint: artifact.fingerprint,
    metadata: artifact.metadata
  });
}

/**
 * @param releases - Releases.
 * @param filter - Agent, environment, status and limit.
 * @returns The matching releases.
 */
export function filterAgentReleases(releases: readonly AgentReleaseRecord[], filter: AgentReleaseFilter): AgentReleaseRecord[] {
  const filtered = sortedAgentReleases(releases).filter((release) => {
    return (
      (filter.agentId === undefined || release.agentId === filter.agentId) &&
      (filter.environment === undefined || release.environment === filter.environment) &&
      (filter.status === undefined || release.status === filter.status)
    );
  });
  return filter.limit === undefined ? filtered : filtered.slice(-filter.limit);
}

/**
 * @param releases - Releases.
 * @returns A copy sorted by agent id, then environment, then creation time (oldest first).
 */
export function sortedAgentReleases(releases: readonly AgentReleaseRecord[]): AgentReleaseRecord[] {
  return [...releases].sort((left, right) => {
    const agent = left.agentId.localeCompare(right.agentId);
    if (agent !== 0) return agent;
    const environment = left.environment.localeCompare(right.environment);
    if (environment !== 0) return environment;
    return left.createdAt.localeCompare(right.createdAt);
  });
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function averageDefined(values: readonly (number | undefined)[]): number | undefined {
  const defined = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return defined.length > 0 ? average(defined) : undefined;
}

function numericMetadata(metadata: JsonObject | undefined, key: string): number {
  const value = metadata?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function latestAppProofPromotionDeltaEvidence(evidence: readonly AgentReleaseEvidence[]): AgentReleaseEvidence {
  return [...evidence].sort((left, right) => {
    const leftGeneratedAt = typeof left.metadata?.generatedAt === "string" ? left.metadata.generatedAt : "";
    const rightGeneratedAt = typeof right.metadata?.generatedAt === "string" ? right.metadata.generatedAt : "";
    return leftGeneratedAt.localeCompare(rightGeneratedAt) || left.id.localeCompare(right.id);
  }).at(-1)!;
}

function slugReleaseId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "bundle";
}

/**
 * @param value - Any value.
 * @returns Whether it has the shape of a release record.
 */
export function isAgentReleaseRecord(value: unknown): value is AgentReleaseRecord {
  if (!isJsonObject(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.agentId === "string" &&
    typeof value.agentName === "string" &&
    typeof value.environment === "string" &&
    typeof value.status === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.createdAt === "string" &&
    isJsonObject(value.policy) &&
    isJsonObject(value.agent) &&
    Array.isArray(value.promptVersions) &&
    Array.isArray(value.gates) &&
    Array.isArray(value.evidence) &&
    Array.isArray(value.approvals) &&
    Array.isArray(value.artifacts)
  );
}

function filterAgentReleaseA2ATrustRepairQualityPolicyApplications(
  applications: readonly AgentReleaseA2ATrustRepairQualityPolicyApplication[],
  filter: AgentReleaseA2ATrustRepairQualityPolicyApplicationFilter = {}
): AgentReleaseA2ATrustRepairQualityPolicyApplication[] {
  const filtered = sortedAgentReleaseA2ATrustRepairQualityPolicyApplications(applications).filter((application) =>
    (filter.planId === undefined || application.planId === filter.planId) &&
    (filter.trendId === undefined || application.trendId === filter.trendId) &&
    (filter.basePolicyId === undefined || application.basePolicyId === filter.basePolicyId) &&
    (filter.mode === undefined || application.mode === filter.mode) &&
    (filter.status === undefined || application.status === filter.status) &&
    (filter.approved === undefined || application.approved === filter.approved) &&
    (filter.passed === undefined || application.passed === filter.passed) &&
    (filter.appliedPolicyId === undefined || application.appliedPolicy?.id === filter.appliedPolicyId) &&
    (filter.recommendedPolicyId === undefined || application.recommendedPolicy.id === filter.recommendedPolicyId) &&
    (filter.approvalId === undefined || application.approval.approvalId === filter.approvalId) &&
    (filter.approvedBy === undefined || application.approval.approvedBy === filter.approvedBy)
  );
  return filter.limit !== undefined && filter.limit >= 0 ? filtered.slice(-filter.limit) : filtered;
}

function filterAgentReleaseA2ATrustRepairQualityPolicyRollbacks(
  rollbacks: readonly AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[],
  filter: AgentReleaseA2ATrustRepairQualityPolicyRollbackFilter = {}
): AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[] {
  const filtered = sortedAgentReleaseA2ATrustRepairQualityPolicyRollbacks(rollbacks).filter((rollback) =>
    (filter.policyApplicationId === undefined || rollback.policyApplicationId === filter.policyApplicationId) &&
    (filter.planId === undefined || rollback.planId === filter.planId) &&
    (filter.trendId === undefined || rollback.trendId === filter.trendId) &&
    (filter.mode === undefined || rollback.mode === filter.mode) &&
    (filter.status === undefined || rollback.status === filter.status) &&
    (filter.approved === undefined || rollback.approved === filter.approved) &&
    (filter.passed === undefined || rollback.passed === filter.passed) &&
    (filter.restoredPolicyId === undefined || rollback.restoredPolicy.id === filter.restoredPolicyId) &&
    (filter.rolledBackPolicyId === undefined || rollback.rolledBackPolicy?.id === filter.rolledBackPolicyId) &&
    (filter.approvalId === undefined || rollback.approval.approvalId === filter.approvalId) &&
    (filter.approvedBy === undefined || rollback.approval.approvedBy === filter.approvedBy)
  );
  return filter.limit !== undefined && filter.limit >= 0 ? filtered.slice(-filter.limit) : filtered;
}

function sortedAgentReleaseA2ATrustRepairQualityPolicyApplications(
  applications: readonly AgentReleaseA2ATrustRepairQualityPolicyApplication[]
): AgentReleaseA2ATrustRepairQualityPolicyApplication[] {
  return [...applications].sort((left, right) => left.generatedAt.localeCompare(right.generatedAt) || left.id.localeCompare(right.id));
}

function sortedAgentReleaseA2ATrustRepairQualityPolicyRollbacks(
  rollbacks: readonly AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[]
): AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[] {
  return [...rollbacks].sort((left, right) => left.generatedAt.localeCompare(right.generatedAt) || left.id.localeCompare(right.id));
}

function isAgentReleaseA2ATrustRepairQualityPolicyApplication(value: unknown): value is AgentReleaseA2ATrustRepairQualityPolicyApplication {
  if (!isJsonObject(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.planId === "string" &&
    typeof value.trendId === "string" &&
    typeof value.generatedAt === "string" &&
    typeof value.mode === "string" &&
    typeof value.status === "string" &&
    typeof value.approved === "boolean" &&
    typeof value.passed === "boolean" &&
    typeof value.fingerprint === "string" &&
    typeof value.basePolicyId === "string" &&
    isJsonObject(value.previousPolicy) &&
    isJsonObject(value.recommendedPolicy) &&
    isJsonObject(value.policyPatch) &&
    Array.isArray(value.recommendationIds) &&
    isJsonObject(value.approval) &&
    typeof value.summary === "string"
  );
}

function isAgentReleaseA2ATrustRepairQualityPolicyRollbackApplication(value: unknown): value is AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication {
  if (!isJsonObject(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.policyApplicationId === "string" &&
    typeof value.planId === "string" &&
    typeof value.trendId === "string" &&
    typeof value.generatedAt === "string" &&
    typeof value.mode === "string" &&
    typeof value.status === "string" &&
    typeof value.approved === "boolean" &&
    typeof value.passed === "boolean" &&
    typeof value.fingerprint === "string" &&
    isJsonObject(value.restoredPolicy) &&
    isJsonObject(value.approval) &&
    typeof value.summary === "string"
  );
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function cleanObject(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function requiredText(value: string | undefined, field: string): string {
  const text = value?.trim();
  if (text === undefined || text.length === 0) {
    throw new Error(`Agent release requires ${field}.`);
  }
  return text;
}

function optionalText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text !== undefined && text.length > 0 ? text : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** `metadata` when it holds something; evidence with nothing to add keeps no `metadata` field. */
function optionalMetadata(metadata: JsonObject): { readonly metadata?: JsonObject } {
  return Object.keys(metadata).length > 0 ? { metadata } : {};
}

/**
 * The score, bar and baseline an optimizer result was decided on. `undefined` when the result does not
 * hold both limits the bar is made of (a hand-built result, or a file without `constraints`): a bar is
 * recorded only when it is known.
 */
function optimizationCandidateVerdict(result: {
  readonly accepted: boolean;
  readonly selected: { readonly candidate: { readonly id: string }; readonly score: number };
  readonly baseline: { readonly candidate: { readonly id: string }; readonly score: number };
  readonly constraints?: { readonly minScore?: number; readonly minImprovement?: number };
}): JsonObject | undefined {
  const constraints = ownField(result, "constraints") ?? {};
  const minScore = ownField(constraints, "minScore");
  const minImprovement = ownField(constraints, "minImprovement");
  const { score } = result.selected;
  const baselineScore = result.baseline.score;
  if (!isFiniteNumber(minScore) || !isFiniteNumber(minImprovement) || !isFiniteNumber(score) || !isFiniteNumber(baselineScore)) {
    return undefined;
  }
  const improvementBar = baselineScore + minImprovement;
  const rawDelta = Number((score - baselineScore).toFixed(6));
  return {
    candidateId: result.selected.candidate.id,
    score,
    bar: Math.max(minScore, improvementBar),
    barLabel: minScore > improvementBar ? "minScore" : "baseline + minImprovement",
    baseline: { id: result.baseline.candidate.id, score: baselineScore },
    delta: Object.is(rawDelta, -0) ? 0 : rawDelta,
    won: result.accepted
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

// Imported last so that no line above moves (the docs cite this file by line number).
import { ownField } from "./own-fields.js";
