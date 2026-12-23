// @omega/managed-client - browser-safe managed coordination resources.
//
// These facades are deliberately structural and fetch-only. They expose the durable managed-code,
// realtime, society, and promotion-ledger contracts without importing server or core packages.

import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaJsonValue,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";
import { seg } from "./path-segment.js";

export type OmegaCoordinationObject = Readonly<Record<string, OmegaJsonValue>>;

export type OmegaCodeWorktreeStatus =
  | "prepared"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "scope_blocked"
  | "failed"
  | "denied";

export type OmegaCodeFleetStatus =
  | "running"
  | "awaiting_approval"
  | "completed"
  | "partial"
  | "blocked"
  | "failed";

export type OmegaCodeIntegrationStatus = "prepared" | "integrating" | "merged" | "blocked" | "failed";
export type OmegaCodeReviewStatus = "requested" | "approved" | "changes_requested" | "rejected" | "blocked";
export type OmegaCodeReviewDecisionStatus = "approved" | "changes_requested" | "rejected";
export type OmegaCodePromotionStatus = "promoting" | "promoted" | "blocked" | "failed";
export type OmegaCodePublishStatus = "prepared" | "pushed" | "blocked";
export type OmegaCodeCleanupStatus = "prepared" | "cleaned" | "blocked";
export type OmegaCodeReviewRisk = "low" | "medium" | "high" | "critical";

export interface OmegaCodeCommandStep {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly secretKeys?: readonly string[];
  readonly expectArtifact?: string;
  readonly risky?: boolean;
  readonly costUsd?: number;
  readonly tokens?: number;
}

export interface OmegaCodeCommandPlanTaskInput {
  readonly kind: "command-plan";
  readonly steps: readonly [OmegaCodeCommandStep, ...OmegaCodeCommandStep[]];
}

export interface OmegaCodeAgentGoalTaskInput {
  readonly kind: "agent-goal";
  readonly goal: string;
  readonly content?: readonly OmegaCoordinationObject[];
  readonly history?: readonly OmegaCoordinationObject[];
  readonly metadata?: OmegaCoordinationObject;
}

export type OmegaCodeTaskInput = OmegaCodeCommandPlanTaskInput | OmegaCodeAgentGoalTaskInput;

export interface OmegaCodeFleetLaneInput {
  readonly laneId: string;
  readonly agentId: string;
  readonly repoRoot: string;
  readonly objective: string;
  readonly taskInput: OmegaCodeTaskInput;
  readonly verificationStep: OmegaCodeCommandStep;
  readonly writeScope: readonly [string, ...string[]];
  readonly forbiddenScope?: readonly string[];
  readonly workItemId?: string;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly reviewerId?: string;
  readonly mergeOwnerId?: string;
  readonly conflictPolicy?: "block" | "warn" | "allow_with_reconcile";
  readonly branchPrefix?: string;
  readonly riskyActionOverride?: "require_approval" | "deny";
  readonly metadata?: OmegaCoordinationObject;
}

/** Structural managed-agent spec. Additional managed fields pass through unchanged. */
export interface OmegaCodeManagedAgentSpecInput {
  readonly [key: string]: unknown;
  readonly id: string;
  readonly name: string;
  readonly purpose: string;
  readonly accountId: string;
  readonly memoryScope: Readonly<Record<string, unknown>>;
  readonly sandboxPolicy: Readonly<Record<string, unknown>>;
  readonly approvalPolicy: Readonly<Record<string, unknown>>;
}

export interface OmegaCodeIntegrationCreateRequest {
  readonly repoRoot: string;
  readonly integratorId: string;
  readonly verificationStep: OmegaCodeCommandStep;
  readonly allowPartial?: boolean;
  readonly branchPrefix?: string;
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodeFleetCreateRequest {
  readonly objective: string;
  readonly lanes: readonly [OmegaCodeFleetLaneInput, ...OmegaCodeFleetLaneInput[]];
  readonly maxConcurrency?: number;
  readonly metadata?: OmegaCoordinationObject;
  readonly agents?: readonly OmegaCodeManagedAgentSpecInput[];
  readonly deployAgents?: boolean;
  readonly updateExistingAgents?: boolean;
  readonly integration?: OmegaCodeIntegrationCreateRequest;
}

export interface OmegaCodeReviewCreateRequest {
  readonly requesterId: string;
  readonly reviewerIds?: readonly string[];
  readonly summary?: string;
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodeReviewFindingInput {
  readonly id?: string;
  readonly severity?: "info" | "warning" | "blocking";
  readonly summary?: string;
  readonly file?: string;
  readonly line?: number;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodeCommandReceiptInput {
  readonly cmd?: string;
  readonly status?: "passed" | "failed" | "not_run";
  readonly exitCode?: number;
  readonly artifactRefs?: readonly string[];
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodeReviewDecisionRequest {
  readonly reviewerId: string;
  readonly status: OmegaCodeReviewDecisionStatus;
  readonly risk?: OmegaCodeReviewRisk;
  readonly findings?: readonly OmegaCodeReviewFindingInput[];
  readonly requiredChanges?: readonly string[];
  readonly commands?: readonly OmegaCodeCommandReceiptInput[];
  readonly summary?: string;
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodePromotionCreateRequest {
  readonly promoterId: string;
  readonly verificationStep: OmegaCodeCommandStep;
  readonly commitMessage?: string;
  readonly approvedReviewRunId?: string;
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodePublishCreateRequestBase {
  readonly publisherId: string;
  readonly title: string;
  readonly body?: string;
  readonly targetBranch?: string;
  readonly dryRun?: boolean;
  readonly approvedReviewRunId?: string;
  readonly promotionRunId?: string;
  readonly openPr?: {
    readonly base: string;
    readonly owner?: string;
    readonly repo?: string;
    readonly remoteUrl?: string;
  };
  readonly metadata?: OmegaCoordinationObject;
}

/** A publish may address a configured remote name or a URL, never both. */
export type OmegaCodePublishCreateRequest = OmegaCodePublishCreateRequestBase & (
  | { readonly remoteName: string; readonly remoteUrl?: never }
  | { readonly remoteName?: never; readonly remoteUrl: string }
  | { readonly remoteName?: never; readonly remoteUrl?: never }
);

export interface OmegaCodeCleanupCreateRequest {
  readonly actorId: string;
  readonly dryRun?: boolean;
  readonly allowUnpublished?: boolean;
  readonly deleteIntegrationWorktree?: boolean;
  readonly deleteIntegrationBranch?: boolean;
  readonly publishRunId?: string;
  readonly promotionRunId?: string;
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodeRunError {
  readonly code: string;
  readonly message: string;
  readonly details?: OmegaCoordinationObject;
}

export interface OmegaCodeCommandReceipt {
  readonly cmd: string;
  readonly status: "passed" | "failed" | "not_run";
  readonly exitCode?: number;
  readonly artifactRefs: readonly string[];
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodeWorktreeRun {
  readonly protocol: "omega-managed-agent-code-worktree-run/v0";
  readonly seq: number;
  readonly runId: string;
  readonly status: OmegaCodeWorktreeStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly agentId: string;
  readonly objective: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly worktreeCreated: boolean;
  readonly branch: string;
  readonly baseRef: string;
  readonly writeScope: readonly string[];
  readonly forbiddenScope: readonly string[];
  readonly lease: OmegaCoordinationObject;
  readonly conflictEval?: OmegaCoordinationObject;
  readonly taskId?: string;
  readonly taskStatus?: string;
  readonly workItemId?: string;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly patchCapture?: OmegaCoordinationObject;
  readonly scopeEval?: OmegaCoordinationObject;
  readonly error?: OmegaCodeRunError;
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodeFleetLane {
  readonly laneId: string;
  readonly status: "pending" | "blocked" | OmegaCodeWorktreeStatus;
  readonly agentId: string;
  readonly objective: string;
  readonly repoRoot: string;
  readonly baseRef?: string;
  readonly writeScope: readonly string[];
  readonly forbiddenScope: readonly string[];
  readonly workItemId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly taskStatus?: string;
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly leaseId?: string;
  readonly patchCaptureId?: string;
  readonly scopeEvalId?: string;
  readonly error?: OmegaCodeRunError;
}

export interface OmegaCodeFleetStats {
  readonly total: number;
  readonly pending: number;
  readonly completed: number;
  readonly awaitingApproval: number;
  readonly scopeBlocked: number;
  readonly blocked: number;
  readonly failed: number;
  readonly denied: number;
}

export interface OmegaCodeFleetRun {
  readonly protocol: "omega-managed-agent-code-fleet-run/v0";
  readonly seq: number;
  readonly fleetRunId: string;
  readonly status: OmegaCodeFleetStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly objective: string;
  readonly maxConcurrency: number;
  readonly lanes: readonly OmegaCodeFleetLane[];
  readonly stats: OmegaCodeFleetStats;
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodeIntegrationRun {
  readonly protocol: "omega-managed-agent-code-fleet-integration-run/v0";
  readonly seq: number;
  readonly integrationRunId: string;
  readonly fleetRunId: string;
  readonly status: OmegaCodeIntegrationStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly repoRoot: string;
  readonly integrationWorktreePath: string;
  readonly worktreeCreated: boolean;
  readonly branch: string;
  readonly baseRef: string;
  readonly mergedLaneIds: readonly string[];
  readonly blockedLaneIds: readonly string[];
  readonly skippedLaneIds: readonly string[];
  readonly acceptedPatchRefs: readonly string[];
  readonly rejectedPatchRefs: readonly string[];
  readonly commands: readonly OmegaCodeCommandReceipt[];
  readonly integrationPatchCapture?: OmegaCoordinationObject;
  readonly mergeReceipt?: OmegaCoordinationObject;
  readonly error?: OmegaCodeRunError;
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodeReviewFinding {
  readonly id: string;
  readonly severity: "info" | "warning" | "blocking";
  readonly summary: string;
  readonly file?: string;
  readonly line?: number;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodeReviewRun {
  readonly protocol: "omega-managed-agent-code-fleet-review/v0";
  readonly seq: number;
  readonly reviewRunId: string;
  readonly integrationRunId: string;
  readonly fleetRunId: string;
  readonly status: OmegaCodeReviewStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly repoRoot: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly requesterId: string;
  readonly reviewerIds: readonly string[];
  readonly reviewerId?: string;
  readonly reviewedAt?: string;
  readonly implementer: OmegaCoordinationObject;
  readonly patchRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly findings: readonly OmegaCodeReviewFinding[];
  readonly requiredChanges: readonly string[];
  readonly risk?: OmegaCodeReviewRisk;
  readonly reviewReceipt?: OmegaCoordinationObject;
  readonly error?: OmegaCodeRunError;
  readonly summary?: string;
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodePromotionRun {
  readonly protocol: "omega-managed-agent-code-fleet-integration-promotion/v0";
  readonly seq: number;
  readonly promotionRunId: string;
  readonly integrationRunId: string;
  readonly fleetRunId: string;
  readonly status: OmegaCodePromotionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly repoRoot: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly beforeRef: string;
  readonly promotedRef?: string;
  readonly promoterId: string;
  readonly approvedReviewRunId?: string;
  readonly commands: readonly OmegaCodeCommandReceipt[];
  readonly appliedPatchCapture?: OmegaCoordinationObject;
  readonly promotionReceipt?: OmegaCoordinationObject;
  readonly error?: OmegaCodeRunError;
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodePublishRun {
  readonly protocol: "omega-managed-agent-code-fleet-publish/v0";
  readonly seq: number;
  readonly publishRunId: string;
  readonly integrationRunId: string;
  readonly fleetRunId: string;
  readonly status: OmegaCodePublishStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly repoRoot: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly publisherId: string;
  readonly title: string;
  readonly body?: string;
  readonly remoteName?: string;
  readonly remoteUrl?: string;
  readonly dryRun: boolean;
  readonly pushedRef?: string;
  readonly approvedReviewRunId?: string;
  readonly promotionRunId?: string;
  readonly evidenceRefs: readonly string[];
  readonly commands: readonly OmegaCodeCommandReceipt[];
  readonly error?: OmegaCodeRunError;
  readonly metadata?: OmegaCoordinationObject;
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly checksUrl?: string;
}

export interface OmegaCodeCleanupRun {
  readonly protocol: "omega-managed-agent-code-fleet-cleanup/v0";
  readonly seq: number;
  readonly cleanupRunId: string;
  readonly integrationRunId: string;
  readonly fleetRunId: string;
  readonly status: OmegaCodeCleanupStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly repoRoot: string;
  readonly integrationWorktreePath: string;
  readonly branch: string;
  readonly actorId: string;
  readonly dryRun: boolean;
  readonly allowUnpublished: boolean;
  readonly deleteIntegrationWorktree: boolean;
  readonly deleteIntegrationBranch: boolean;
  readonly prerequisiteRefs: readonly string[];
  readonly commands: readonly OmegaCodeCommandReceipt[];
  readonly cleanedWorktree: boolean;
  readonly deletedBranch: boolean;
  readonly error?: OmegaCodeRunError;
  readonly metadata?: OmegaCoordinationObject;
}

export interface OmegaCodeListResponse<T, K extends string> {
  readonly schemaVersion: "omega-os-code-fleet/v0";
  readonly generatedAt: string;
  readonly kind: K;
  readonly total: number;
  readonly items: readonly T[];
}

export interface OmegaCodeRunResponse<T, K extends string> {
  readonly schemaVersion: "omega-os-code-fleet/v0";
  readonly generatedAt: string;
  readonly kind: K;
  readonly run: T;
}

export type OmegaCodeWorktreeListResponse = OmegaCodeListResponse<OmegaCodeWorktreeRun, "code_worktree_runs">;
export type OmegaCodeWorktreeResponse = OmegaCodeRunResponse<OmegaCodeWorktreeRun, "code_worktree_run">;
export type OmegaCodeFleetListResponse = OmegaCodeListResponse<OmegaCodeFleetRun, "code_fleet_runs">;
export type OmegaCodeFleetResponse = OmegaCodeRunResponse<OmegaCodeFleetRun, "code_fleet_run">;
export type OmegaCodeIntegrationListResponse = OmegaCodeListResponse<OmegaCodeIntegrationRun, "code_fleet_integration_runs">;
export type OmegaCodeIntegrationResponse = OmegaCodeRunResponse<OmegaCodeIntegrationRun, "code_fleet_integration_run">;
export type OmegaCodeReviewListResponse = OmegaCodeListResponse<OmegaCodeReviewRun, "code_fleet_reviews">;
export type OmegaCodeReviewResponse = OmegaCodeRunResponse<OmegaCodeReviewRun, "code_fleet_review">;
export type OmegaCodePromotionListResponse = OmegaCodeListResponse<OmegaCodePromotionRun, "code_fleet_integration_promotions">;
export type OmegaCodePromotionResponse = OmegaCodeRunResponse<OmegaCodePromotionRun, "code_fleet_integration_promotion">;
export type OmegaCodePublishListResponse = OmegaCodeListResponse<OmegaCodePublishRun, "code_fleet_publishes">;
export type OmegaCodePublishResponse = OmegaCodeRunResponse<OmegaCodePublishRun, "code_fleet_publish">;
export type OmegaCodeCleanupListResponse = OmegaCodeListResponse<OmegaCodeCleanupRun, "code_fleet_cleanups">;
export type OmegaCodeCleanupResponse = OmegaCodeRunResponse<OmegaCodeCleanupRun, "code_fleet_cleanup">;

export interface OmegaCodeProvisionedAgent {
  readonly agentId: string;
  readonly version: number;
  readonly registryAction: "registered" | "reused" | "updated";
  readonly deploymentAction: "deployed" | "already_deployed" | "skipped";
  readonly processId?: string;
}

export interface OmegaCodeFleetCreateResponse extends OmegaCodeFleetResponse {
  readonly agents?: readonly OmegaCodeProvisionedAgent[];
  readonly integration?: OmegaCodeIntegrationRun;
}

export interface OmegaCodeFleetHealthIssue {
  readonly code: string;
  readonly severity: "info" | "warning" | "blocking";
  readonly ref: string;
  readonly detail?: string;
}

export interface OmegaCodeFleetHealthCounts {
  readonly fleets: number;
  readonly worktrees: number;
  readonly integrations: number;
  readonly reviews: number;
  readonly promotions: number;
  readonly publishes: number;
}

export interface OmegaCodeFleetHealth {
  readonly status: "idle" | "healthy" | "attention" | "blocked";
  readonly totals: OmegaCodeFleetHealthCounts;
  readonly active: OmegaCodeFleetHealthCounts;
  readonly blocked: OmegaCodeFleetHealthCounts;
  readonly ready: {
    readonly completedFleets: number;
    readonly mergedIntegrations: number;
    readonly approvedReviews: number;
    readonly promotedIntegrations: number;
    readonly pushedPublishes: number;
    readonly readyToPromote: number;
    readonly needsIntegration: number;
    readonly needsReview: number;
    readonly needsApproval: number;
  };
  readonly issues: readonly OmegaCodeFleetHealthIssue[];
  readonly fleets: readonly {
    readonly fleetRunId: string;
    readonly status: OmegaCodeFleetStatus;
    readonly readiness:
      | "running"
      | "needs_approval"
      | "blocked"
      | "needs_integration"
      | "needs_review"
      | "ready_to_promote"
      | "published"
      | "promoted";
    readonly objective: string;
    readonly updatedAt: string;
    readonly lanes: {
      readonly total: number;
      readonly completed: number;
      readonly awaitingApproval: number;
      readonly blocked: number;
      readonly failed: number;
      readonly denied: number;
    };
    readonly integrationRunId?: string;
    readonly integrationStatus?: OmegaCodeIntegrationStatus;
    readonly reviewRunId?: string;
    readonly reviewStatus?: OmegaCodeReviewStatus;
    readonly promotionRunId?: string;
    readonly promotionStatus?: OmegaCodePromotionStatus;
    readonly publishRunId?: string;
    readonly publishStatus?: OmegaCodePublishStatus;
    readonly issues: readonly OmegaCodeFleetHealthIssue[];
  }[];
}

export interface OmegaCodeFleetHealthResponse {
  readonly schemaVersion: "omega-os-code-fleet/v0";
  readonly generatedAt: string;
  readonly kind: "code_fleet_health";
  readonly health: OmegaCodeFleetHealth;
}

export interface OmegaCodeWorktreeListFilter {
  readonly status?: OmegaCodeWorktreeStatus;
  readonly agentId?: string;
  /** @deprecated Use `agentId`. */
  readonly agent?: string;
  readonly workItemId?: string;
  /** @deprecated Use `workItemId`. */
  readonly "work-item-id"?: string;
}

export interface OmegaCodeFleetListFilter {
  readonly status?: OmegaCodeFleetStatus;
}

export interface OmegaCodeIntegrationListFilter {
  readonly status?: OmegaCodeIntegrationStatus;
  readonly fleetRunId?: string;
  /** @deprecated Use `fleetRunId`. */
  readonly "fleet-run-id"?: string;
}

export interface OmegaCodeReviewScopedListFilter {
  readonly status?: OmegaCodeReviewStatus;
  readonly fleetRunId?: string;
  /** @deprecated Use `fleetRunId`. */
  readonly "fleet-run-id"?: string;
  readonly reviewerId?: string;
  /** @deprecated Use `reviewerId`. */
  readonly "reviewer-id"?: string;
}

export interface OmegaCodeReviewListFilter extends OmegaCodeReviewScopedListFilter {
  readonly integrationRunId?: string;
  /** @deprecated Use `integrationRunId`. */
  readonly "integration-run-id"?: string;
}

export interface OmegaCodeChildScopedListFilter<S extends string> {
  readonly status?: S;
  readonly fleetRunId?: string;
  /** @deprecated Use `fleetRunId`. */
  readonly "fleet-run-id"?: string;
}

export interface OmegaCodeChildListFilter<S extends string> extends OmegaCodeChildScopedListFilter<S> {
  readonly integrationRunId?: string;
  /** @deprecated Use `integrationRunId`. */
  readonly "integration-run-id"?: string;
}

export interface OmegaPageQuery {
  readonly limit?: number;
  readonly offset?: number;
}

export interface OmegaCursorQuery {
  readonly since?: number;
  readonly limit?: number;
}

export interface OmegaRealtimeSessionSummary {
  readonly participants: number;
  readonly activeParticipants: number;
  readonly tracks: number;
  readonly turns: number;
  readonly jobs: number;
  readonly interruptions: number;
  readonly dataMessages: number;
}

export interface OmegaRealtimeSessionRow extends OmegaRealtimeSessionSummary {
  readonly id: string;
  readonly roomId: string;
  readonly roomName?: string;
  readonly status: string;
  readonly createdAt: string;
  readonly closedAt?: string;
}

export interface OmegaRealtimeSessionInspection {
  readonly id: string;
  readonly roomId: string;
  readonly roomName?: string;
  readonly status: string;
  readonly createdAt: string;
  readonly closedAt?: string;
  readonly participants: readonly {
    readonly id: string;
    readonly identity: string;
    readonly kind: string;
    readonly status: string;
    readonly memoryScopeStatus: string;
    readonly processId?: string;
    readonly joinedAt: string;
    readonly leftAt?: string;
  }[];
  readonly turns: readonly {
    readonly id: string;
    readonly index: number;
    readonly status: string;
    readonly participantId?: string;
    readonly interrupted: boolean;
    readonly startedAt: string;
    readonly endedAt?: string;
  }[];
  readonly summary: OmegaRealtimeSessionSummary;
}

export interface OmegaRealtimeEvent {
  readonly id: string;
  readonly kind: string;
  readonly sequence: number;
  readonly timestamp: string;
  readonly data: OmegaCoordinationObject;
}

export interface OmegaRealtimeReceipt {
  readonly protocol: string;
  readonly sequence: number;
  readonly timestamp: string;
  readonly turnId?: string;
  readonly participantId?: string;
  readonly fields: OmegaCoordinationObject;
}

export interface OmegaRealtimeSessionListResponse extends OmegaPageQuery {
  readonly schemaVersion: "omega-os-realtime/v1";
  readonly generatedAt: string;
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly items: readonly OmegaRealtimeSessionRow[];
}

export interface OmegaRealtimeSessionResponse {
  readonly schemaVersion: "omega-os-realtime/v1";
  readonly generatedAt: string;
  readonly session: OmegaRealtimeSessionInspection;
}

export interface OmegaRealtimeEventsResponse {
  readonly schemaVersion: "omega-os-realtime/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly items: readonly OmegaRealtimeEvent[];
  readonly nextSince: number;
  readonly done: boolean;
}

export interface OmegaRealtimeReceiptsResponse {
  readonly schemaVersion: "omega-os-realtime/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly interruption: readonly OmegaRealtimeReceipt[];
  readonly speculation: readonly OmegaRealtimeReceipt[];
  readonly endpoint: readonly OmegaRealtimeReceipt[];
  readonly backchannel: readonly OmegaRealtimeReceipt[];
  readonly total: number;
}

export interface OmegaSocietySummary {
  readonly id: string;
  readonly events: number;
  readonly lastEventAt?: string;
}

export interface OmegaSocietyRosterMember {
  readonly processId: string;
  readonly process: OmegaCoordinationObject;
  readonly role?: string;
  readonly capacity: number;
  readonly status: string;
}

export interface OmegaSocietyAssignment {
  readonly id: string;
  readonly workItemId: string;
  readonly description: string;
  readonly memberId: string;
  readonly status: string;
  readonly assignedAt: string;
  readonly updatedAt: string;
  readonly commitmentId?: string;
  readonly handoffReceiptId?: string;
  readonly previousAssignmentId?: string;
}

export interface OmegaSocietyCommitment {
  readonly id: string;
  readonly workItemId: string;
  readonly committerId: string;
  readonly status: string;
  readonly createdAt: string;
  readonly dueBy?: string;
  readonly evidenceExpected: readonly string[];
  readonly fulfilledAt?: string;
  readonly fulfillmentEvidenceRefs?: readonly string[];
  readonly breachedAt?: string;
  readonly releasedAt?: string;
}

export interface OmegaSocietyListResponse {
  readonly schemaVersion: "omega-os-society/v1";
  readonly generatedAt: string;
  readonly total: number;
  readonly items: readonly OmegaSocietySummary[];
}

export interface OmegaSocietyLedgerResponse {
  readonly schemaVersion: "omega-os-society/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly items: readonly OmegaCoordinationObject[];
  readonly nextSince: number;
  readonly done: boolean;
}

export interface OmegaSocietyRosterResponse {
  readonly schemaVersion: "omega-os-society/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly members: readonly OmegaSocietyRosterMember[];
  readonly assignments: readonly OmegaSocietyAssignment[];
}

export interface OmegaSocietyCommitmentsResponse {
  readonly schemaVersion: "omega-os-society/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly total: number;
  readonly items: readonly OmegaSocietyCommitment[];
}

export interface OmegaPromotionDecisionRow {
  readonly id: string;
  readonly decision: string;
  readonly subjectKind: string;
  readonly subjectId: string;
  readonly decidedAt: string;
  readonly decidedBy?: string;
  readonly reason: string;
  readonly receiptCount: number;
  readonly recordedAt: string;
  readonly seq?: number;
  readonly chained: boolean;
  readonly rollbackRef?: string;
}

export interface OmegaPromotionDecisionListQuery extends OmegaPageQuery {
  readonly subjectKind?: string;
  readonly decision?: string;
}

export interface OmegaPromotionDecisionListResponse {
  readonly schemaVersion: "omega-os-promotions/v1";
  readonly generatedAt: string;
  readonly subjectKind?: string;
  readonly decision?: string;
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly items: readonly OmegaPromotionDecisionRow[];
}

export interface OmegaPromotionDecisionInspection {
  readonly id: string;
  readonly decision: OmegaCoordinationObject;
  readonly decisionKind: string;
  readonly subjectKind: string;
  readonly subjectId: string;
  readonly recordedAt: string;
  readonly chain: {
    readonly chained: boolean;
    readonly seq?: number;
    readonly prevHash?: string;
    readonly hash?: string;
    readonly ledgerLength: number;
  };
  readonly receipts: readonly {
    readonly id: string;
    readonly status: string;
    readonly verifierId: string;
    readonly trustTier: string;
  }[];
  readonly proofReceiptRefs: readonly string[];
  readonly rollbackRef?: string;
}

export interface OmegaPromotionDecisionResponse extends OmegaPromotionDecisionInspection {
  readonly schemaVersion: "omega-os-promotions/v1";
  readonly generatedAt: string;
}

export interface OmegaPromotionVerificationResponse {
  readonly schemaVersion: "omega-os-promotions/v1";
  readonly generatedAt: string;
  readonly valid: boolean;
  readonly checkedEntries: number;
  readonly legacyPrefix: number;
  readonly ledgerSize: number;
  readonly brokenAtSeq?: number;
  readonly reason?: string;
}

export interface OmegaPromotionRollbackRequest {
  readonly reason: string;
  readonly actor: string;
}

export interface OmegaPromotionRollbackResponse {
  readonly schemaVersion: "omega-os-promotions/v1";
  readonly ok: true;
  readonly verb: "rollback";
  readonly id: string;
  readonly rollbackDecisionId: string;
  readonly decision: OmegaCoordinationObject;
}

export const CODE_COORDINATION_CLIENT_SURFACE = {
  codeWorktrees: {
    list: { method: "GET", path: "/os/code-worktrees" },
    get: { method: "GET", path: "/os/code-worktrees/:runId" },
    refresh: { method: "POST", path: "/os/code-worktrees/:runId/refresh" }
  },
  codeFleets: {
    health: { method: "GET", path: "/os/code-fleet-health" },
    list: { method: "GET", path: "/os/code-fleets" },
    create: { method: "POST", path: "/os/code-fleets" },
    get: { method: "GET", path: "/os/code-fleets/:fleetRunId" },
    refresh: { method: "POST", path: "/os/code-fleets/:fleetRunId/refresh" },
    listIntegrations: { method: "GET", path: "/os/code-fleets/:fleetRunId/integrations" },
    createIntegration: { method: "POST", path: "/os/code-fleets/:fleetRunId/integrations" }
  },
  codeIntegrations: {
    list: { method: "GET", path: "/os/code-integrations" },
    get: { method: "GET", path: "/os/code-integrations/:integrationRunId" },
    listReviews: { method: "GET", path: "/os/code-integrations/:integrationRunId/reviews" },
    createReview: { method: "POST", path: "/os/code-integrations/:integrationRunId/reviews" },
    listPromotions: { method: "GET", path: "/os/code-integrations/:integrationRunId/promotions" },
    createPromotion: { method: "POST", path: "/os/code-integrations/:integrationRunId/promotions" },
    listPublishes: { method: "GET", path: "/os/code-integrations/:integrationRunId/publishes" },
    createPublish: { method: "POST", path: "/os/code-integrations/:integrationRunId/publishes" },
    listCleanups: { method: "GET", path: "/os/code-integrations/:integrationRunId/cleanups" },
    createCleanup: { method: "POST", path: "/os/code-integrations/:integrationRunId/cleanups" }
  },
  codeReviews: {
    list: { method: "GET", path: "/os/code-reviews" },
    get: { method: "GET", path: "/os/code-reviews/:reviewRunId" },
    decide: { method: "POST", path: "/os/code-reviews/:reviewRunId/decisions" }
  },
  codePromotions: {
    list: { method: "GET", path: "/os/code-promotions" },
    get: { method: "GET", path: "/os/code-promotions/:promotionRunId" }
  },
  codePublishes: {
    list: { method: "GET", path: "/os/code-publishes" },
    get: { method: "GET", path: "/os/code-publishes/:publishRunId" }
  },
  codeCleanups: {
    list: { method: "GET", path: "/os/code-cleanups" },
    get: { method: "GET", path: "/os/code-cleanups/:cleanupRunId" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

export const REALTIME_COORDINATION_CLIENT_SURFACE = {
  realtimeSessions: {
    list: { method: "GET", path: "/os/realtime/sessions" },
    get: { method: "GET", path: "/os/realtime/sessions/:id" },
    listEvents: { method: "GET", path: "/os/realtime/sessions/:id/events" },
    listReceipts: { method: "GET", path: "/os/realtime/sessions/:id/receipts" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

export const SOCIETY_COORDINATION_CLIENT_SURFACE = {
  societies: {
    list: { method: "GET", path: "/os/society" },
    listLedger: { method: "GET", path: "/os/society/:id/ledger" },
    getRoster: { method: "GET", path: "/os/society/:id/roster" },
    listCommitments: { method: "GET", path: "/os/society/:id/commitments" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

export const PROMOTIONS_COORDINATION_CLIENT_SURFACE = {
  promotions: {
    list: { method: "GET", path: "/os/promotions" },
    verify: { method: "GET", path: "/os/promotions/verify" },
    get: { method: "GET", path: "/os/promotions/:id" },
    rollback: { method: "POST", path: "/os/promotions/:id/rollback" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/** Complete coordination surface, ready to spread into `OMEGA_CLIENT_SURFACE`. */
export const COORDINATION_CLIENT_SURFACE = {
  ...CODE_COORDINATION_CLIENT_SURFACE,
  ...REALTIME_COORDINATION_CLIENT_SURFACE,
  ...SOCIETY_COORDINATION_CLIENT_SURFACE,
  ...PROMOTIONS_COORDINATION_CLIENT_SURFACE
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

export type OmegaCodePromotionListFilter = OmegaCodeChildListFilter<OmegaCodePromotionStatus>;
export type OmegaCodePromotionScopedListFilter = OmegaCodeChildScopedListFilter<OmegaCodePromotionStatus>;
export type OmegaCodePublishListFilter = OmegaCodeChildListFilter<OmegaCodePublishStatus>;
export type OmegaCodePublishScopedListFilter = OmegaCodeChildScopedListFilter<OmegaCodePublishStatus>;
export type OmegaCodeCleanupListFilter = OmegaCodeChildListFilter<OmegaCodeCleanupStatus>;
export type OmegaCodeCleanupScopedListFilter = OmegaCodeChildScopedListFilter<OmegaCodeCleanupStatus>;

/** Durable managed worktree runs. */
export class OmegaCodeWorktreesResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaCodeWorktreeListResponse>(
    filter: OmegaCodeWorktreeListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/os/code-worktrees",
      query: {
        status: filter.status,
        agentId: filter.agentId,
        agent: filter.agent,
        workItemId: filter.workItemId,
        "work-item-id": filter["work-item-id"]
      },
      ...overrides(options)
    });
  }

  get<T = OmegaCodeWorktreeResponse>(runId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/os/code-worktrees/${seg(runId)}`, ...overrides(options) });
  }

  refresh<T = OmegaCodeWorktreeResponse>(runId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: `/os/code-worktrees/${seg(runId)}/refresh`, ...overrides(options) });
  }
}

/** Fleet orchestration and fleet-scoped integration runs. */
export class OmegaCodeFleetsResource {
  constructor(private readonly t: OmegaTransport) {}

  health<T = OmegaCodeFleetHealthResponse>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/code-fleet-health", ...overrides(options) });
  }

  list<T = OmegaCodeFleetListResponse>(
    filter: OmegaCodeFleetListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/os/code-fleets",
      query: { status: filter.status },
      ...overrides(options)
    });
  }

  create<T = OmegaCodeFleetCreateResponse>(
    body: OmegaCodeFleetCreateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: "/os/code-fleets", body, ...overrides(options) });
  }

  get<T = OmegaCodeFleetResponse>(fleetRunId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/os/code-fleets/${seg(fleetRunId)}`, ...overrides(options) });
  }

  refresh<T = OmegaCodeFleetResponse>(fleetRunId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/code-fleets/${seg(fleetRunId)}/refresh`,
      ...overrides(options)
    });
  }

  listIntegrations<T = OmegaCodeIntegrationListResponse>(
    fleetRunId: string,
    filter: Pick<OmegaCodeIntegrationListFilter, "status"> = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/code-fleets/${seg(fleetRunId)}/integrations`,
      query: { status: filter.status },
      ...overrides(options)
    });
  }

  createIntegration<T = OmegaCodeIntegrationResponse>(
    fleetRunId: string,
    body: OmegaCodeIntegrationCreateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/code-fleets/${seg(fleetRunId)}/integrations`,
      body,
      ...overrides(options)
    });
  }
}

/** Integration, review-request, promotion, publish, and cleanup orchestration. */
export class OmegaCodeIntegrationsResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaCodeIntegrationListResponse>(
    filter: OmegaCodeIntegrationListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/os/code-integrations",
      query: integrationQuery(filter),
      ...overrides(options)
    });
  }

  get<T = OmegaCodeIntegrationResponse>(integrationRunId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/code-integrations/${seg(integrationRunId)}`,
      ...overrides(options)
    });
  }

  listReviews<T = OmegaCodeReviewListResponse>(
    integrationRunId: string,
    filter: OmegaCodeReviewScopedListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/code-integrations/${seg(integrationRunId)}/reviews`,
      query: reviewQuery(filter),
      ...overrides(options)
    });
  }

  createReview<T = OmegaCodeReviewResponse>(
    integrationRunId: string,
    body: OmegaCodeReviewCreateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/code-integrations/${seg(integrationRunId)}/reviews`,
      body,
      ...overrides(options)
    });
  }

  listPromotions<T = OmegaCodePromotionListResponse>(
    integrationRunId: string,
    filter: OmegaCodePromotionScopedListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/code-integrations/${seg(integrationRunId)}/promotions`,
      query: childQuery(filter),
      ...overrides(options)
    });
  }

  createPromotion<T = OmegaCodePromotionResponse>(
    integrationRunId: string,
    body: OmegaCodePromotionCreateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/code-integrations/${seg(integrationRunId)}/promotions`,
      body,
      ...overrides(options)
    });
  }

  listPublishes<T = OmegaCodePublishListResponse>(
    integrationRunId: string,
    filter: OmegaCodePublishScopedListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/code-integrations/${seg(integrationRunId)}/publishes`,
      query: childQuery(filter),
      ...overrides(options)
    });
  }

  createPublish<T = OmegaCodePublishResponse>(
    integrationRunId: string,
    body: OmegaCodePublishCreateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/code-integrations/${seg(integrationRunId)}/publishes`,
      body,
      ...overrides(options)
    });
  }

  listCleanups<T = OmegaCodeCleanupListResponse>(
    integrationRunId: string,
    filter: OmegaCodeCleanupScopedListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/code-integrations/${seg(integrationRunId)}/cleanups`,
      query: childQuery(filter),
      ...overrides(options)
    });
  }

  createCleanup<T = OmegaCodeCleanupResponse>(
    integrationRunId: string,
    body: OmegaCodeCleanupCreateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/code-integrations/${seg(integrationRunId)}/cleanups`,
      body,
      ...overrides(options)
    });
  }
}

/** Durable code-review records and governed decisions. */
export class OmegaCodeReviewsResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaCodeReviewListResponse>(
    filter: OmegaCodeReviewListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/code-reviews", query: reviewQuery(filter), ...overrides(options) });
  }

  get<T = OmegaCodeReviewResponse>(reviewRunId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/os/code-reviews/${seg(reviewRunId)}`, ...overrides(options) });
  }

  decide<T = OmegaCodeReviewResponse>(
    reviewRunId: string,
    body: OmegaCodeReviewDecisionRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/code-reviews/${seg(reviewRunId)}/decisions`,
      body,
      ...overrides(options)
    });
  }
}

/** Durable code-integration promotion records. */
export class OmegaCodePromotionsResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaCodePromotionListResponse>(
    filter: OmegaCodePromotionListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/code-promotions", query: childQuery(filter), ...overrides(options) });
  }

  get<T = OmegaCodePromotionResponse>(promotionRunId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/os/code-promotions/${seg(promotionRunId)}`, ...overrides(options) });
  }
}

/** Durable code-publish records. */
export class OmegaCodePublishesResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaCodePublishListResponse>(
    filter: OmegaCodePublishListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/code-publishes", query: childQuery(filter), ...overrides(options) });
  }

  get<T = OmegaCodePublishResponse>(publishRunId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/os/code-publishes/${seg(publishRunId)}`, ...overrides(options) });
  }
}

/** Durable code-cleanup records. */
export class OmegaCodeCleanupsResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaCodeCleanupListResponse>(
    filter: OmegaCodeCleanupListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/code-cleanups", query: childQuery(filter), ...overrides(options) });
  }

  get<T = OmegaCodeCleanupResponse>(cleanupRunId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/os/code-cleanups/${seg(cleanupRunId)}`, ...overrides(options) });
  }
}

/** Recorded realtime sessions, event cursors, and projected receipts. */
export class OmegaRealtimeSessionsResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaRealtimeSessionListResponse>(
    query: OmegaPageQuery = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/os/realtime/sessions",
      query: { limit: query.limit, offset: query.offset },
      ...overrides(options)
    });
  }

  get<T = OmegaRealtimeSessionResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/os/realtime/sessions/${seg(id)}`, ...overrides(options) });
  }

  listEvents<T = OmegaRealtimeEventsResponse>(
    id: string,
    query: OmegaCursorQuery = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/realtime/sessions/${seg(id)}/events`,
      query: { since: query.since, limit: query.limit },
      ...overrides(options)
    });
  }

  listReceipts<T = OmegaRealtimeReceiptsResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/realtime/sessions/${seg(id)}/receipts`,
      ...overrides(options)
    });
  }
}

/** Society ledgers, live rosters, assignments, and commitments. */
export class OmegaSocietiesResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaSocietyListResponse>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/society", ...overrides(options) });
  }

  listLedger<T = OmegaSocietyLedgerResponse>(
    id: string,
    query: OmegaCursorQuery = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/society/${seg(id)}/ledger`,
      query: { since: query.since, limit: query.limit },
      ...overrides(options)
    });
  }

  getRoster<T = OmegaSocietyRosterResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/os/society/${seg(id)}/roster`, ...overrides(options) });
  }

  listCommitments<T = OmegaSocietyCommitmentsResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/society/${seg(id)}/commitments`,
      ...overrides(options)
    });
  }
}

/** Tamper-evident promotion decisions and governed rollback. */
export class OmegaPromotionsResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaPromotionDecisionListResponse>(
    query: OmegaPromotionDecisionListQuery = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/os/promotions",
      query: {
        subjectKind: query.subjectKind,
        decision: query.decision,
        limit: query.limit,
        offset: query.offset
      },
      ...overrides(options)
    });
  }

  verify<T = OmegaPromotionVerificationResponse>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/promotions/verify", ...overrides(options) });
  }

  get<T = OmegaPromotionDecisionResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/os/promotions/${seg(id)}`, ...overrides(options) });
  }

  rollback<T = OmegaPromotionRollbackResponse>(
    id: string,
    body: OmegaPromotionRollbackRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/promotions/${seg(id)}/rollback`,
      body,
      ...overrides(options)
    });
  }
}

function integrationQuery(filter: OmegaCodeIntegrationListFilter): Readonly<Record<string, string | undefined>> {
  return {
    status: filter.status,
    fleetRunId: filter.fleetRunId,
    "fleet-run-id": filter["fleet-run-id"]
  };
}

function reviewQuery(
  filter: OmegaCodeReviewScopedListFilter | OmegaCodeReviewListFilter
): Readonly<Record<string, string | undefined>> {
  const unscoped = filter as OmegaCodeReviewListFilter;
  return {
    status: filter.status,
    integrationRunId: unscoped.integrationRunId,
    "integration-run-id": unscoped["integration-run-id"],
    fleetRunId: filter.fleetRunId,
    "fleet-run-id": filter["fleet-run-id"],
    reviewerId: filter.reviewerId,
    "reviewer-id": filter["reviewer-id"]
  };
}

function childQuery<S extends string>(
  filter: OmegaCodeChildScopedListFilter<S> | OmegaCodeChildListFilter<S>
): Readonly<Record<string, string | undefined>> {
  const unscoped = filter as OmegaCodeChildListFilter<S>;
  return {
    status: filter.status,
    integrationRunId: unscoped.integrationRunId,
    "integration-run-id": unscoped["integration-run-id"],
    fleetRunId: filter.fleetRunId,
    "fleet-run-id": filter["fleet-run-id"]
  };
}


function overrides(options?: OmegaRequestOptions): Record<string, unknown> {
  if (options === undefined) return {};
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}
