// @omega/managed-client - browser-safe managed runtime administration facades.
//
// This module is deliberately fetch-only and structural: it imports no kernel or Node runtime types. It
// covers OS routes that are not already represented by the core client surface. Browser take-over tokens
// are sent in the query only on the three pre-Bearer routes whose server contract explicitly requires it.

import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaJsonValue,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";
import { seg } from "./path-segment.js";

export type OmegaRuntimeJsonObject = Readonly<Record<string, OmegaJsonValue>>;

/** The authenticated HTML cockpit returned by `GET /os`; consume its body from the raw browser Response. */
export type OmegaRuntimeOverviewResponse = Response;

export interface OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: string;
  readonly generatedAt?: string;
}

export type OmegaRuntimePlaneName = "processes" | "memory" | "artifacts" | "realtime" | "promotions";

export interface OmegaRuntimeStatus extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-status/v1";
  readonly os: "status";
  readonly generatedAt: string;
  readonly planes: readonly { readonly plane: OmegaRuntimePlaneName; readonly registered: boolean }[];
  readonly registeredCount: number;
  readonly totalPlanes: 5;
}

export interface OmegaRuntimePlaneData {
  readonly generatedAt?: string;
  readonly summary?: OmegaRuntimeJsonObject;
  readonly rows?: readonly OmegaRuntimeJsonObject[];
  readonly detail?: OmegaJsonValue;
}

export type OmegaRuntimePlaneSnapshot =
  | {
      readonly schemaVersion: "omega-os-plane/v1";
      readonly plane: OmegaRuntimePlaneName;
      readonly generatedAt: string;
      readonly available: true;
      readonly data: OmegaRuntimePlaneData;
    }
  | {
      readonly schemaVersion: "omega-os-plane/v1";
      readonly plane: OmegaRuntimePlaneName;
      readonly generatedAt: string;
      readonly available: false;
      readonly errorCode: "NO_SOURCE" | "SOURCE_ERROR" | "SOURCE_TIMEOUT" | "MALFORMED_SNAPSHOT";
      readonly reason: string;
      readonly error?: string;
    };

export interface OmegaProcessListQuery {
  readonly status?: string;
  readonly kind?: string;
  readonly parentId?: string;
  readonly stale?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface OmegaProcessListResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-processes/v1";
  readonly generatedAt: string;
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly items: readonly OmegaRuntimeJsonObject[];
}

export interface OmegaProcessInspectionResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-processes/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly summary: OmegaRuntimeJsonObject;
  readonly identity: OmegaRuntimeJsonObject;
  readonly parentProcessId?: string;
  readonly eventCount: number;
}

export interface OmegaProcessEventsQuery {
  readonly since?: number;
  readonly limit?: number;
}

export interface OmegaProcessEventsResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-processes/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly items: readonly OmegaRuntimeJsonObject[];
  readonly nextSince: number;
  readonly done: boolean;
}

export interface OmegaProcessControlRequest {
  readonly reason?: string;
  readonly category?: string;
  readonly actor?: string;
}

export type OmegaProcessControlVerb = "pause" | "resume" | "stop" | "kill" | "retry";

export interface OmegaProcessControlResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-control/v1";
  readonly ok: true;
  readonly id: string;
  readonly verb: OmegaProcessControlVerb;
  readonly status: string;
  readonly eventCount: number;
  readonly endedAt?: string;
  readonly endReason?: string;
  readonly endReasonCategory?: string;
  readonly retryOf?: string;
  readonly retryCount?: number;
}

export interface OmegaBrowserPageQuery {
  readonly offset?: number;
  readonly limit?: number;
}

export interface OmegaBrowserActionsQuery {
  readonly since?: number;
  readonly limit?: number;
}

export interface OmegaBrowserSessionSummary {
  readonly navigations: number;
  readonly actions: number;
  readonly screenshots: number;
  readonly domReads: number;
  readonly approvalsRequired: number;
  readonly approvalsGranted: number;
  readonly approvalsBlocked: number;
  readonly errors: number;
}

export interface OmegaBrowserSessionRow extends OmegaBrowserSessionSummary {
  readonly id: string;
  readonly agentProcessId: string;
  readonly agentName?: string;
  readonly provider: string;
  readonly status: string;
  readonly task?: string;
  readonly currentUrl?: string;
  readonly openedAt: string;
  readonly closedAt?: string;
}

export interface OmegaBrowserSessionsResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-browser/v1";
  readonly generatedAt: string;
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly items: readonly OmegaBrowserSessionRow[];
}

export interface OmegaBrowserGovernanceDecision {
  readonly kind: "required" | "granted";
  readonly sequence: number;
  readonly timestamp: string;
  readonly operation?: string;
  readonly reasons?: readonly string[];
  readonly action?: string;
  readonly url?: string;
  readonly approver?: string;
}

export interface OmegaBrowserSessionInspection {
  readonly id: string;
  readonly agentProcessId: string;
  readonly agentId?: string;
  readonly agentName?: string;
  readonly provider: string;
  readonly status: string;
  readonly task?: string;
  readonly currentUrl?: string;
  readonly openedAt: string;
  readonly closedAt?: string;
  readonly governance: readonly OmegaBrowserGovernanceDecision[];
  readonly summary: OmegaBrowserSessionSummary;
}

export interface OmegaBrowserSessionResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-browser/v1";
  readonly generatedAt: string;
  readonly session: OmegaBrowserSessionInspection;
}

export interface OmegaBrowserActionRow {
  readonly id: string;
  readonly kind: string;
  readonly sequence: number;
  readonly timestamp: string;
  readonly url?: string;
  readonly artifactId?: string;
  readonly data: OmegaRuntimeJsonObject;
}

export interface OmegaBrowserActionsResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-browser/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly items: readonly OmegaBrowserActionRow[];
  readonly nextSince: number;
  readonly done: boolean;
}

export interface OmegaBrowserCaptureResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-browser/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly sha: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly base64: string;
}

export interface OmegaBrowserStreamTokenRequest {
  /** Audit attribution only; it is not an authentication credential. */
  readonly principal?: string;
  readonly kind?: "cdp" | "vnc";
  readonly refresh?: boolean;
}

export interface OmegaBrowserStreamTokenResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-browser/v1";
  readonly token: string;
  readonly expiresAt: string;
  readonly path: string;
  readonly tier?: "cdp" | "vnc";
  readonly tiers?: readonly ("cdp" | "vnc")[];
}

export type OmegaBrowserInputEvent =
  | {
      readonly type: "mouse" | "wheel";
      readonly action?: "move" | "down" | "up";
      readonly nx: number;
      readonly ny: number;
      readonly button?: "left" | "right" | "middle";
      readonly clickCount?: number;
      readonly modifiers?: number;
      readonly deltaX?: number;
      readonly deltaY?: number;
    }
  | {
      readonly type: "key";
      readonly keyAction?: "down" | "up" | "char";
      readonly key?: string;
      readonly code?: string;
      readonly text?: string;
      readonly modifiers?: number;
    };

export interface OmegaBrowserInputResponse {
  readonly ok: true;
  readonly dispatched: number;
}

export interface OmegaBrowserTabsRequest {
  readonly action: "activate" | "close" | "new" | "navigate";
  readonly id?: string;
  readonly url?: string;
}

export interface OmegaBrowserTabsResponse {
  readonly ok: true;
  readonly tabs?: readonly OmegaRuntimeJsonObject[];
  readonly activeId?: string;
}

export type OmegaSandboxState = "active" | "hibernated" | "destroyed";

export interface OmegaSandboxFileEntry {
  readonly name: string;
  readonly size: number;
  readonly mode: string;
  readonly directory?: boolean;
}

export interface OmegaSandboxFilesQuery {
  readonly path?: string;
}

export interface OmegaSandboxFileQuery {
  readonly path: string;
  readonly maxBytes?: number;
}

export interface OmegaSandboxNotLiveResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-sandbox/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly live: false;
  readonly state: OmegaSandboxState;
  readonly snapshotRef?: string;
  readonly message: string;
}

export interface OmegaSandboxFilesLiveResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-sandbox/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly live: true;
  readonly path: string;
  readonly total: number;
  readonly items: readonly OmegaSandboxFileEntry[];
}

export type OmegaSandboxFilesResponse = OmegaSandboxFilesLiveResponse | OmegaSandboxNotLiveResponse;

export interface OmegaSandboxFileContentResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-sandbox/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly path: string;
  readonly encoding: "utf8" | "base64";
  readonly content: string;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly modifiedAt?: string;
}

export type OmegaSandboxReadFileResponse = OmegaSandboxFileContentResponse | OmegaSandboxNotLiveResponse;

export interface OmegaSandboxWriteFileRequest {
  readonly content: string;
  readonly encoding: "utf8" | "base64";
  readonly actor?: string;
}

export interface OmegaSandboxWriteFileResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-sandbox/v1";
  readonly id: string;
  readonly path: string;
  readonly bytes: number;
  readonly modifiedAt: string;
}

export interface OmegaSandboxLifecycleRequest {
  readonly reason?: string;
  readonly actor?: string;
}

export interface OmegaSandboxLifecycleResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-sandbox/v1";
  readonly generatedAt: string;
  readonly ok: true;
  readonly id: string;
  readonly verb: "hibernate" | "resume" | "destroy";
  readonly state: OmegaSandboxState;
  readonly snapshotRef?: string;
}

export interface OmegaSandboxServicePort {
  readonly containerPort: number;
  readonly protocol: "tcp" | "http";
  readonly hostPort: number;
  readonly host: string;
  readonly url?: string;
}

export interface OmegaSandboxServiceRecord {
  readonly id: string;
  readonly status: string;
  readonly providerKind: string;
  readonly ports: readonly OmegaSandboxServicePort[];
  readonly startedAt: string;
  readonly stoppedAt?: string;
  readonly pid?: number;
  readonly containerRef?: string;
  readonly exitCode?: number;
  readonly signal?: string;
  readonly detail?: string;
  readonly intentStatus?: "running" | "suspended" | "stopped" | "exited";
}

export interface OmegaSandboxServicesResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-sandbox/v1";
  readonly generatedAt: string;
  readonly id: string;
  readonly services: readonly OmegaSandboxServiceRecord[];
}

export interface OmegaSandboxStartServiceRequest {
  readonly id: string;
  readonly command: string;
  readonly argv?: readonly string[];
  readonly ports: readonly { readonly containerPort: number; readonly protocol?: "tcp" | "http" }[];
  readonly env?: Readonly<Record<string, string>>;
  /** Names of mounted secrets only; secret values never cross this request. */
  readonly secretKeys?: readonly string[];
  readonly cwd?: string;
  readonly healthPath?: string;
  readonly readinessTimeoutMs?: number;
}

export type OmegaSandboxServiceResponse = OmegaRuntimeVersionedEnvelope & OmegaSandboxServiceRecord;

export interface OmegaSandboxServiceLogsResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-sandbox/v1";
  readonly id: string;
  readonly sid: string;
  readonly content: string;
  readonly truncated: boolean;
}

export interface OmegaSandboxPreviewTokenResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-sandbox/v1";
  readonly token: string;
  readonly path: string;
  readonly expiresAt: string;
}

export interface OmegaMemoryEventsQuery {
  readonly scope?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface OmegaMemoryEventRow {
  readonly id: string;
  readonly seq: number;
  readonly kind: string;
  readonly at: string;
  readonly scope: string;
  readonly producer: OmegaRuntimeJsonObject;
  readonly tier?: string;
  readonly contentPreview?: string;
  readonly refs: OmegaRuntimeJsonObject;
  readonly tombstone?: OmegaRuntimeJsonObject;
}

export interface OmegaMemoryEventsResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-memory/v1";
  readonly generatedAt: string;
  readonly scope?: string;
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly items: readonly OmegaMemoryEventRow[];
}

export interface OmegaMemoryScopeNodeDetail {
  readonly path: string;
  readonly kind: string;
  readonly parentPath?: string;
  readonly createdAt: string;
  readonly version: number;
  readonly grants: readonly OmegaRuntimeJsonObject[];
  readonly writers: readonly OmegaRuntimeJsonObject[];
  readonly memoryCount: number;
  readonly durableCount: number;
  readonly redactedCount: number;
  readonly tombstoneCount: number;
}

export interface OmegaMemoryNodeResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-memory/v1";
  readonly generatedAt: string;
  readonly node: OmegaMemoryScopeNodeDetail;
}

export interface OmegaMemoryRecallQuery {
  readonly principal: string;
  readonly scope: string;
  readonly q?: string;
  readonly tokenBudget?: number;
  readonly staleScoreFloor?: number;
  readonly limit?: number;
}

export interface OmegaMemoryRecallProjection {
  readonly principal: string;
  readonly scope: string;
  readonly q?: string;
  readonly access: { readonly granted: boolean; readonly reason?: string };
  readonly protocol: string;
  readonly packedAt: string;
  readonly tokenBudget: number;
  readonly tokensUsed: number;
  readonly items: readonly OmegaRuntimeJsonObject[];
  readonly dropped: readonly OmegaRuntimeJsonObject[];
  readonly droppedTotal: number;
}

export interface OmegaMemoryRecallResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-memory/v1";
  readonly generatedAt: string;
  readonly recall: OmegaMemoryRecallProjection;
}

export interface OmegaMemoryTimelineQuery {
  readonly scope?: string;
  readonly since?: string;
  readonly limit?: number;
}

export interface OmegaMemoryTimelineResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-memory/v1";
  readonly generatedAt: string;
  readonly scope?: string;
  readonly since?: string;
  readonly total: number;
  readonly limit: number;
  readonly entries: readonly OmegaRuntimeJsonObject[];
}

export interface OmegaMemoryConsolidationResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-memory/v1";
  readonly generatedAt: string;
  readonly pending: readonly OmegaRuntimeJsonObject[];
  readonly pendingTotal: number;
  readonly contradictions: readonly OmegaRuntimeJsonObject[];
  readonly poller: OmegaRuntimeJsonObject;
  readonly limit: number;
}

export interface OmegaMemoryRemovalRequest {
  readonly reason?: string;
  readonly actor?: string;
}

export interface OmegaMemoryEventRemovalResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-memory/v1";
  readonly ok: true;
  readonly id: string;
  readonly verb: "delete" | "redact";
  readonly tombstoneEventId: string;
  readonly reason: string;
}

export interface OmegaMemoryCreateNodeRequest {
  readonly path: string;
  readonly metadata?: OmegaRuntimeJsonObject;
  readonly actor?: string;
}

export interface OmegaMemoryGrantNodeRequest {
  readonly node: string;
  readonly principalId: string;
  readonly rights: readonly string[];
  readonly inherited?: boolean;
  readonly actor?: string;
}

export interface OmegaMemoryRevokeNodeRequest {
  readonly node: string;
  readonly principalId: string;
  readonly rights?: readonly string[];
  readonly actor?: string;
}

export interface OmegaMemoryRemoveNodeRequest {
  readonly node: string;
  readonly reason?: string;
  readonly actor?: string;
}

export interface OmegaMemoryNodeMutationResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-memory/v1";
  readonly ok: true;
  readonly verb: "create" | "grant" | "revoke" | "delete" | "redact";
  readonly path?: string;
  readonly node?: string;
  readonly kind?: string;
  readonly parentPath?: string;
  readonly version?: number;
  readonly principalId?: string;
  readonly rights?: readonly string[];
  readonly inherited?: boolean;
  readonly removed?: number;
  readonly reason?: string;
}

export interface OmegaWorkerSlotHealth {
  readonly index: number;
  readonly phase: "idle" | "leasing" | "working" | "retired";
  readonly currentWorkRef?: string;
  readonly currentAgentId?: string;
  readonly ticks: number;
  readonly processed: number;
  readonly deferred: number;
  readonly failed: number;
  readonly idle: number;
  readonly errors: number;
  readonly lastTickAt?: string;
  readonly lastError?: string;
  readonly lastErrorAt?: string;
  readonly startedAt: string;
}

export interface OmegaWorkersHealth {
  readonly running: boolean;
  readonly workerCount: number;
  readonly pollIntervalMs: number;
  readonly maxItemsPerTick: number;
  readonly startedAt: string;
  readonly uptimeMs: number;
  readonly discoveredSocieties: readonly string[];
  readonly totals: {
    readonly ticks: number;
    readonly processed: number;
    readonly deferred: number;
    readonly failed: number;
    readonly idle: number;
    readonly errors: number;
  };
  readonly slots: readonly OmegaWorkerSlotHealth[];
}

export interface OmegaWorkersResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-workers/v1";
  readonly generatedAt: string;
  readonly health: OmegaWorkersHealth;
  readonly supervision?: OmegaRuntimeJsonObject;
}

export interface OmegaWorkersResizeResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-workers/v1";
  readonly generatedAt: string;
  readonly previousWorkerCount: number;
  readonly workerCount: number;
  readonly drained: number;
  readonly health: OmegaWorkersHealth;
}

export type OmegaDeviceClass = "tool" | "model" | "sandbox" | "browser" | "mcp" | "connector";

export interface OmegaDevice {
  readonly id: string;
  readonly class: OmegaDeviceClass;
  readonly name: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly health: "up" | "degraded" | "down";
  readonly mountedAt: string;
  readonly breakerState?: "closed" | "half-open" | "open";
}

export interface OmegaDevicesResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-devices/v1";
  readonly generatedAt: string;
  readonly count: number;
  readonly total: number;
  readonly byClass: Readonly<Record<string, number>>;
  readonly class?: OmegaDeviceClass;
  readonly query?: string;
  readonly devices: readonly OmegaDevice[];
}

export interface OmegaSelfImproveGrade {
  readonly pass: boolean;
  readonly baselineFitness: number;
  readonly candidateFitness: number;
  readonly evidence: string;
  readonly gradedBy?: string;
}

export interface OmegaSelfImproveRecord {
  readonly id: string;
  readonly owner: string;
  readonly repo: string;
  readonly status: "refused" | "failed_grade" | "pr_open" | "merged" | "closed";
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly base?: string;
  readonly head?: string;
  readonly reason?: string;
  readonly proposalId?: string;
  readonly title?: string;
  readonly grade?: OmegaSelfImproveGrade;
  readonly receiptHash?: string;
  readonly prevReceiptHash?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OmegaSelfImproveMetrics {
  readonly attempts: number;
  readonly refused: number;
  readonly graded: number;
  readonly gradePass: number;
  readonly failedGrade: number;
  readonly prOpened: number;
  readonly merged: number;
  readonly closed: number;
  readonly gradePassRate: number;
  readonly mergeRate: number;
}

export interface OmegaRepoSelfImproveResponse {
  readonly repo: { readonly id: string; readonly owner: string; readonly repo: string; readonly allowSelfImprove: boolean };
  readonly records: readonly OmegaSelfImproveRecord[];
  readonly metrics: OmegaSelfImproveMetrics;
}

export interface OmegaGlobalSelfImproveMetricsResponse {
  readonly records: readonly OmegaSelfImproveRecord[];
  readonly metrics: OmegaSelfImproveMetrics;
}

export interface OmegaRunSelfImproveRequest {
  readonly goal: string;
  readonly base?: string;
  readonly proposalId?: string;
}

export type OmegaRunSelfImproveResponse =
  | {
      readonly ok: true;
      readonly status: "pr_open" | "merged" | "closed";
      readonly prNumber: number;
      readonly prUrl: string;
      readonly checksUrl?: string;
      readonly grade: OmegaSelfImproveGrade;
      readonly receipt: OmegaRuntimeJsonObject;
      readonly loopId: string;
      readonly metrics: OmegaSelfImproveMetrics;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly status: "refused" | "failed_grade";
      readonly grade?: OmegaSelfImproveGrade;
      readonly receipt?: OmegaRuntimeJsonObject;
      readonly loopId: string;
      readonly metrics: OmegaSelfImproveMetrics;
    };

export interface OmegaAuditAuthorization {
  readonly protocol: "omega-operation-authorization/v0";
  readonly authorizationId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly principalId: string;
  readonly action: string;
  readonly resource: string;
  readonly resourceId?: string;
  readonly decision: "allow" | "deny";
  readonly matchedRole?: string;
  readonly matchedGrant?: OmegaRuntimeJsonObject;
  readonly reasons: readonly string[];
  readonly metadata?: OmegaRuntimeJsonObject;
}

export interface OmegaAuditEntry {
  readonly entryId: string;
  readonly recordedAt: string;
  readonly authorization: OmegaAuditAuthorization;
  readonly previousHash?: string | null;
  readonly hash?: string;
  readonly alg?: "sha256" | "hmac-sha256";
}

export interface OmegaAuditListQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface OmegaAuditPage {
  readonly limit: number;
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export interface OmegaAuditListResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-authz/v1";
  readonly ok: true;
  readonly count: number;
  readonly entries: readonly OmegaAuditEntry[];
  /** Present for bounded cursor reads; absent on the legacy no-query complete-ledger response. */
  readonly page?: OmegaAuditPage;
}

/**
 * The break reasons this SDK build knows how to name. The reasons are listed for autocomplete and for the
 * narrowing a caller writes (`if (reason === "length_anchor_mismatch")`), not as an acceptance list:
 * see `OmegaAuditIntegrityBreakReason`.
 *
 *   previous_hash_mismatch: an entry was deleted or reordered in the middle of the chain.
 *   hash_mismatch: an entry's content was edited, or its keyed hash cannot be verified.
 *   length_anchor_mismatch: the newest entries were deleted (the signed height anchor still commits
 *                           to the longer log).
 *
 * The list is kept equal to the verifier's own exported list (`OMEGA_AUDIT_CHAIN_BREAK_REASONS` in
 * `@omega/core`) by a build-time check, so it cannot fall behind when the verifier learns a new reason.
 */
export const OMEGA_AUDIT_INTEGRITY_BREAK_REASONS = [
  "previous_hash_mismatch",
  "hash_mismatch",
  "length_anchor_mismatch"
] as const;

/**
 * A break reason, OPEN by construction.
 *
 * The runtime's verifier is versioned independently of this SDK, so a client is routinely older than
 * the server it is asking. A closed union would make every reason added after this build a schema
 * error — and the caller asking `is my audit ledger intact?` would be told the response was malformed
 * rather than that the ledger was tampered with. `ok: false` is the signal; `reason` is a label. So an
 * unfamiliar label is passed through, and a client that wants to branch on the ones it knows still
 * gets exhaustive autocomplete from the union above.
 */
export type OmegaAuditIntegrityBreakReason = (typeof OMEGA_AUDIT_INTEGRITY_BREAK_REASONS)[number] | (string & {});

export interface OmegaAuditIntegrityBreak {
  readonly index: number;
  readonly entryId: string;
  readonly reason: OmegaAuditIntegrityBreakReason;
  readonly message: string;
}

export interface OmegaAuditIntegrityResponse extends OmegaRuntimeVersionedEnvelope {
  readonly schemaVersion: "omega-os-authz/v1";
  readonly ok: boolean;
  readonly length: number;
  readonly firstBreak?: OmegaAuditIntegrityBreak;
}

/** Additive route map. Existing `memory` and `sandboxes` resources remain untouched. */
export const RUNTIME_ADMIN_CLIENT_SURFACE = {
  runtime: {
    overview: { method: "GET", path: "/os" },
    status: { method: "GET", path: "/os/status" },
    memoryPlane: { method: "GET", path: "/os/memory" },
    realtimePlane: { method: "GET", path: "/os/realtime" },
    artifactsPlane: { method: "GET", path: "/os/artifacts" }
  },
  processes: {
    list: { method: "GET", path: "/os/processes" },
    get: { method: "GET", path: "/os/processes/:id" },
    events: { method: "GET", path: "/os/processes/:id/events" },
    pause: { method: "POST", path: "/os/processes/:id/pause" },
    resume: { method: "POST", path: "/os/processes/:id/resume" },
    stop: { method: "POST", path: "/os/processes/:id/stop" },
    kill: { method: "POST", path: "/os/processes/:id/kill" },
    retry: { method: "POST", path: "/os/processes/:id/retry" }
  },
  browser: {
    list: { method: "GET", path: "/os/browser/sessions" },
    get: { method: "GET", path: "/os/browser/sessions/:id" },
    actions: { method: "GET", path: "/os/browser/sessions/:id/actions" },
    capture: { method: "GET", path: "/os/browser/sessions/:id/captures/:sha" },
    mintStreamToken: { method: "POST", path: "/os/browser/sessions/:id/stream-token" },
    stream: { method: "GET", path: "/os/browser/sessions/:id/stream", stream: true },
    input: { method: "POST", path: "/os/browser/sessions/:id/input" },
    tabs: { method: "POST", path: "/os/browser/sessions/:id/tabs" },
    vnc: { method: "GET", path: "/os/browser/sessions/:id/vnc", stream: true }
  },
  sandboxAdmin: {
    files: { method: "GET", path: "/os/sandboxes/:id/files" },
    readFile: { method: "GET", path: "/os/sandboxes/:id/file" },
    writeFile: { method: "PUT", path: "/os/sandboxes/:id/file" },
    hibernate: { method: "POST", path: "/os/sandboxes/:id/hibernate" },
    resume: { method: "POST", path: "/os/sandboxes/:id/resume" },
    destroy: { method: "POST", path: "/os/sandboxes/:id/destroy" },
    services: { method: "GET", path: "/os/sandboxes/:id/services" },
    startService: { method: "POST", path: "/os/sandboxes/:id/services" },
    stopService: { method: "POST", path: "/os/sandboxes/:id/services/:serviceId/stop" },
    serviceLogs: { method: "GET", path: "/os/sandboxes/:id/services/:serviceId/logs" },
    mintPreviewToken: { method: "POST", path: "/os/sandboxes/:id/services/:serviceId/preview-token" }
  },
  memoryAdmin: {
    events: { method: "GET", path: "/os/memory/events" },
    node: { method: "GET", path: "/os/memory/node" },
    recall: { method: "GET", path: "/os/memory/recall" },
    timeline: { method: "GET", path: "/os/memory/timeline" },
    consolidation: { method: "GET", path: "/os/memory/consolidation" },
    deleteEvent: { method: "POST", path: "/os/memory/events/:id/delete" },
    redactEvent: { method: "POST", path: "/os/memory/events/:id/redact" },
    createNode: { method: "POST", path: "/os/memory/node" },
    deleteNode: { method: "POST", path: "/os/memory/node/delete" },
    grantNode: { method: "POST", path: "/os/memory/node/grant" },
    redactNode: { method: "POST", path: "/os/memory/node/redact" },
    revokeNode: { method: "POST", path: "/os/memory/node/revoke" }
  },
  workers: {
    get: { method: "GET", path: "/os/workers" },
    resize: { method: "POST", path: "/os/workers/resize" }
  },
  devices: {
    list: { method: "GET", path: "/os/devices" }
  },
  repoAdmin: {
    selfImproveMetrics: { method: "GET", path: "/os/self-improve/metrics" },
    getSelfImprove: { method: "GET", path: "/os/repos/:id/self-improve" },
    runSelfImprove: { method: "POST", path: "/os/repos/:id/self-improve" }
  },
  audit: {
    list: { method: "GET", path: "/os/audit" },
    verifyIntegrity: { method: "GET", path: "/os/audit/integrity" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

export class OmegaRuntimeResource {
  constructor(private readonly t: OmegaTransport) {}

  overview(options?: OmegaRequestOptions): Promise<OmegaRuntimeOverviewResponse> {
    return this.t.requestRaw({ method: "GET", path: "/os", accept: "text/html", ...overrides(options) });
  }

  status<T = OmegaRuntimeStatus>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/status", ...overrides(options) });
  }

  memoryPlane<T = OmegaRuntimePlaneSnapshot>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/memory", ...overrides(options) });
  }

  realtimePlane<T = OmegaRuntimePlaneSnapshot>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/realtime", ...overrides(options) });
  }

  artifactsPlane<T = OmegaRuntimePlaneSnapshot>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/artifacts", ...overrides(options) });
  }
}

export class OmegaProcessesResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaProcessListResponse>(query: OmegaProcessListQuery = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/processes", query: compact(query), ...overrides(options) });
  }

  get<T = OmegaProcessInspectionResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/os/processes/${seg(id)}`, ...overrides(options) });
  }

  events<T = OmegaProcessEventsResponse>(id: string, query: OmegaProcessEventsQuery = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/os/processes/${seg(id)}/events`, query: compact(query), ...overrides(options) });
  }

  pause<T = OmegaProcessControlResponse>(id: string, body: OmegaProcessControlRequest = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control<T>(id, "pause", body, options);
  }

  resume<T = OmegaProcessControlResponse>(id: string, body: OmegaProcessControlRequest = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control<T>(id, "resume", body, options);
  }

  stop<T = OmegaProcessControlResponse>(id: string, body: OmegaProcessControlRequest = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control<T>(id, "stop", body, options);
  }

  kill<T = OmegaProcessControlResponse>(id: string, body: OmegaProcessControlRequest = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control<T>(id, "kill", body, options);
  }

  retry<T = OmegaProcessControlResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control<T>(id, "retry", {}, options);
  }

  #control<T>(id: string, verb: OmegaProcessControlVerb, body: OmegaProcessControlRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: `/os/processes/${seg(id)}/${verb}`, body, ...overrides(options) });
  }
}

export class OmegaBrowserResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaBrowserSessionsResponse>(query: OmegaBrowserPageQuery = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/browser/sessions", query: compact(query), ...overrides(options) });
  }

  get<T = OmegaBrowserSessionResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: browserPath(id), ...overrides(options) });
  }

  actions<T = OmegaBrowserActionsResponse>(id: string, query: OmegaBrowserActionsQuery = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `${browserPath(id)}/actions`, query: compact(query), ...overrides(options) });
  }

  capture<T = OmegaBrowserCaptureResponse>(id: string, sha: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `${browserPath(id)}/captures/${seg(sha)}`, ...overrides(options) });
  }

  mintStreamToken<T = OmegaBrowserStreamTokenResponse>(id: string, body: OmegaBrowserStreamTokenRequest = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: `${browserPath(id)}/stream-token`, body, ...overrides(options) });
  }

  stream(id: string, token: string, options?: OmegaRequestOptions): Promise<Response> {
    return this.t.requestRaw({
      method: "GET",
      path: `${browserPath(id)}/stream`,
      query: { token },
      accept: "text/event-stream",
      auth: false,
      ...overrides(options)
    });
  }

  input<T = OmegaBrowserInputResponse>(id: string, token: string, events: readonly OmegaBrowserInputEvent[], options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `${browserPath(id)}/input`,
      query: { token },
      body: { events },
      auth: false,
      ...overrides(options)
    });
  }

  tabs<T = OmegaBrowserTabsResponse>(id: string, token: string, body: OmegaBrowserTabsRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `${browserPath(id)}/tabs`,
      query: { token },
      body,
      auth: false,
      ...overrides(options)
    });
  }

  /** Opens the HTTP side of the VNC WebSocket endpoint; callers needing an upgrade use the returned route contract. */
  vnc(id: string, token: string, options?: OmegaRequestOptions): Promise<Response> {
    return this.t.requestRaw({ method: "GET", path: `${browserPath(id)}/vnc`, query: { token }, auth: false, ...overrides(options) });
  }
}

export class OmegaSandboxAdminResource {
  constructor(private readonly t: OmegaTransport) {}

  files<T = OmegaSandboxFilesResponse>(id: string, query: OmegaSandboxFilesQuery = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `${sandboxPath(id)}/files`, query: compact(query), ...overrides(options) });
  }

  readFile<T = OmegaSandboxReadFileResponse>(id: string, query: OmegaSandboxFileQuery, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `${sandboxPath(id)}/file`, query: compact(query), ...overrides(options) });
  }

  writeFile<T = OmegaSandboxWriteFileResponse>(id: string, path: string, body: OmegaSandboxWriteFileRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "PUT", path: `${sandboxPath(id)}/file`, query: { path }, body, ...overrides(options) });
  }

  hibernate<T = OmegaSandboxLifecycleResponse>(id: string, body: OmegaSandboxLifecycleRequest = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#lifecycle<T>(id, "hibernate", body, options);
  }

  resume<T = OmegaSandboxLifecycleResponse>(id: string, body: OmegaSandboxLifecycleRequest = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#lifecycle<T>(id, "resume", body, options);
  }

  destroy<T = OmegaSandboxLifecycleResponse>(id: string, body: OmegaSandboxLifecycleRequest = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#lifecycle<T>(id, "destroy", body, options);
  }

  services<T = OmegaSandboxServicesResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `${sandboxPath(id)}/services`, ...overrides(options) });
  }

  startService<T = OmegaSandboxServiceResponse>(id: string, body: OmegaSandboxStartServiceRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: `${sandboxPath(id)}/services`, body, ...overrides(options) });
  }

  stopService<T = OmegaSandboxServiceResponse>(id: string, serviceId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: servicePath(id, serviceId, "stop"), ...overrides(options) });
  }

  serviceLogs<T = OmegaSandboxServiceLogsResponse>(id: string, serviceId: string, maxBytes?: number, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: servicePath(id, serviceId, "logs"),
      ...(maxBytes !== undefined ? { query: { maxBytes } } : {}),
      ...overrides(options)
    });
  }

  mintPreviewToken<T = OmegaSandboxPreviewTokenResponse>(id: string, serviceId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: servicePath(id, serviceId, "preview-token"), ...overrides(options) });
  }

  #lifecycle<T>(id: string, verb: "hibernate" | "resume" | "destroy", body: OmegaSandboxLifecycleRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: `${sandboxPath(id)}/${verb}`, body, ...overrides(options) });
  }
}

export class OmegaMemoryAdminResource {
  constructor(private readonly t: OmegaTransport) {}

  events<T = OmegaMemoryEventsResponse>(query: OmegaMemoryEventsQuery = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/memory/events", query: compact(query), ...overrides(options) });
  }

  node<T = OmegaMemoryNodeResponse>(node: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/memory/node", query: { node }, ...overrides(options) });
  }

  recall<T = OmegaMemoryRecallResponse>(query: OmegaMemoryRecallQuery, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/memory/recall", query: compact(query), ...overrides(options) });
  }

  timeline<T = OmegaMemoryTimelineResponse>(query: OmegaMemoryTimelineQuery = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/memory/timeline", query: compact(query), ...overrides(options) });
  }

  consolidation<T = OmegaMemoryConsolidationResponse>(limit?: number, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/memory/consolidation", ...(limit !== undefined ? { query: { limit } } : {}), ...overrides(options) });
  }

  deleteEvent<T = OmegaMemoryEventRemovalResponse>(id: string, body: OmegaMemoryRemovalRequest = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#eventRemoval<T>(id, "delete", body, options);
  }

  redactEvent<T = OmegaMemoryEventRemovalResponse>(id: string, body: OmegaMemoryRemovalRequest = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#eventRemoval<T>(id, "redact", body, options);
  }

  createNode<T = OmegaMemoryNodeMutationResponse>(body: OmegaMemoryCreateNodeRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#nodeMutation<T>("", body, options);
  }

  deleteNode<T = OmegaMemoryNodeMutationResponse>(body: OmegaMemoryRemoveNodeRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#nodeMutation<T>("delete", body, options);
  }

  grantNode<T = OmegaMemoryNodeMutationResponse>(body: OmegaMemoryGrantNodeRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#nodeMutation<T>("grant", body, options);
  }

  redactNode<T = OmegaMemoryNodeMutationResponse>(body: OmegaMemoryRemoveNodeRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#nodeMutation<T>("redact", body, options);
  }

  revokeNode<T = OmegaMemoryNodeMutationResponse>(body: OmegaMemoryRevokeNodeRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#nodeMutation<T>("revoke", body, options);
  }

  #eventRemoval<T>(id: string, verb: "delete" | "redact", body: OmegaMemoryRemovalRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: `/os/memory/events/${seg(id)}/${verb}`, body, ...overrides(options) });
  }

  #nodeMutation<T>(verb: "" | "delete" | "grant" | "redact" | "revoke", body: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: `/os/memory/node${verb.length > 0 ? `/${verb}` : ""}`, body, ...overrides(options) });
  }
}

export class OmegaWorkersResource {
  constructor(private readonly t: OmegaTransport) {}

  get<T = OmegaWorkersResponse>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/workers", ...overrides(options) });
  }

  resize<T = OmegaWorkersResizeResponse>(workerCount: number, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: "/os/workers/resize", body: { workerCount }, ...overrides(options) });
  }
}

export class OmegaDevicesResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaDevicesResponse>(query: { readonly class?: OmegaDeviceClass; readonly q?: string } = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/devices", query: compact(query), ...overrides(options) });
  }
}

export class OmegaRepoAdminResource {
  constructor(private readonly t: OmegaTransport) {}

  selfImproveMetrics<T = OmegaGlobalSelfImproveMetricsResponse>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/os/self-improve/metrics", ...overrides(options) });
  }

  getSelfImprove<T = OmegaRepoSelfImproveResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: repoSelfImprovePath(id), ...overrides(options) });
  }

  runSelfImprove<T = OmegaRunSelfImproveResponse>(id: string, body: OmegaRunSelfImproveRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: repoSelfImprovePath(id), body, ...overrides(options) });
  }
}

export class OmegaAuditResource {
  constructor(private readonly t: OmegaTransport) {}

  /**
   * Read the ledger. This returns the records the daemon holds, tampered or not, because a damaged
   * ledger is the evidence of the damage. It is not an integrity verdict: this client has neither the
   * writer's HMAC key nor the signed height anchor. Ask `verifyIntegrity()` whether the chain holds.
   */
  list<T = OmegaAuditListResponse>(options?: OmegaRequestOptions): OmegaApiPromise<T>;
  list<T = OmegaAuditListResponse>(query: OmegaAuditListQuery, options?: OmegaRequestOptions): OmegaApiPromise<T>;
  list<T = OmegaAuditListResponse>(
    queryOrOptions: OmegaAuditListQuery | OmegaRequestOptions = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const hasPageQuery = "limit" in queryOrOptions || "cursor" in queryOrOptions;
    const query = hasPageQuery ? (queryOrOptions as OmegaAuditListQuery) : {};
    const requestOptions = hasPageQuery ? options : (queryOrOptions as OmegaRequestOptions);
    return this.t.request<T>({
      method: "GET",
      path: "/os/audit",
      query: compact(query),
      ...overrides(requestOptions),
      validateResponse: validateAuditListResponse
    });
  }

  verifyIntegrity<T = OmegaAuditIntegrityResponse>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/os/audit/integrity",
      ...overrides(options),
      validateResponse: validateAuditIntegrityResponse
    });
  }
}

function validateAuditListResponse(value: unknown): void {
  const body = auditObject(value, "audit response");
  auditExactText(body.schemaVersion, "omega-os-authz/v1", "audit response.schemaVersion");
  if (body.ok !== true) auditInvalid("audit response.ok must be true");
  const count = auditNonNegativeInteger(body.count, "audit response.count");
  if (!Array.isArray(body.entries)) auditInvalid("audit response.entries must be an array");
  const entries = body.entries.map((entry, index) => validateAuditEntry(entry, index));
  // GATE-CMP-017 — SHAPE, NOT ADJUDICATION. This validator answers one question: can the caller safely
  // read the typed rows? It does NOT decide whether the ledger is intact, and it must not, because the
  // shape of a REPORTED TAMPER is not the shape of a malformed response.
  //
  // Until round 5 it re-checked the ledger's own linkage here — `entries must be in strict append
  // order` and `entries contain a broken adjacent hash link` — and threw. Measured against the real
  // verifier over real tampers: a DELETED MIDDLE ENTRY, which `verifyOmegaAuditLogChain` reports as
  // `previous_hash_mismatch` and `/os/audit/integrity` carries through this SDK perfectly, made
  // `audit.list()` throw `OmegaResponseValidationError: ... entries contain a broken adjacent hash
  // link` and hand back NO ENTRIES. So the one tamper both routes agree happened cost the operator the
  // evidence of it: the integrity call says "your chain is broken at entry N" and the call that would
  // SHOW them entry N refuses. That is GATE-CMP-017's own sentence — the tamper replaced by a
  // client-side error — one route over, and worse, because a label was lost there and the records are
  // lost here. The published OpenAPI list schema ADMITS those bodies; this validator was stricter than
  // its own contract, in the direction that hides tampering.
  //
  // Nor could the check ever have been an integrity verdict: this client holds neither the writer's
  // HMAC key nor the signed height anchor, so it cannot distinguish a keyed chain from a forged one and
  // cannot see truncation at all. `verifyIntegrity()` is the surface that answers that question, with
  // the key and the anchor, and it is the surface this SDK points the caller at.
  //
  // Everything about the SHAPE still binds: every entry is still validated field by field above
  // (`validateAuditEntry`), and the envelope's count/page bounds are still enforced below.
  if (body.page === undefined) {
    if (count !== entries.length) auditInvalid("legacy audit response.count must equal entries.length");
    return;
  }
  const page = auditObject(body.page, "audit response.page");
  const limit = auditBoundedInteger(page.limit, "audit response.page.limit", 1, 1_000);
  if (typeof page.hasMore !== "boolean") auditInvalid("audit response.page.hasMore must be boolean");
  if (entries.length > limit || count < entries.length) {
    auditInvalid("paged audit response count/entries exceed the declared bounds");
  }
  if (page.hasMore) {
    const cursor = auditText(page.nextCursor, "audit response.page.nextCursor");
    if (cursor.length > 8_192 || cursor.trim() !== cursor || cursor.includes("\u0000")) {
      auditInvalid("audit response.page.nextCursor is not canonical bounded text");
    }
  } else if (page.nextCursor !== undefined) {
    auditInvalid("audit response.page.nextCursor must be absent when hasMore is false");
  }
}

function validateAuditIntegrityResponse(value: unknown): void {
  const body = auditObject(value, "audit integrity response");
  auditExactText(body.schemaVersion, "omega-os-authz/v1", "audit integrity response.schemaVersion");
  if (typeof body.ok !== "boolean") auditInvalid("audit integrity response.ok must be boolean");
  auditNonNegativeInteger(body.length, "audit integrity response.length");
  if (body.ok) {
    if (body.firstBreak !== undefined) auditInvalid("a verified audit chain cannot include firstBreak");
    return;
  }
  const firstBreak = auditObject(body.firstBreak, "audit integrity response.firstBreak");
  auditNonNegativeInteger(firstBreak.index, "audit integrity response.firstBreak.index");
  auditText(firstBreak.entryId, "audit integrity response.firstBreak.entryId");
  // Shape, not membership. A reason this build has never heard of is still a REPORTED BREAK from a
  // newer runtime, and refusing it would hide the tamper behind a validation error; only a missing,
  // empty or non-string reason is malformed. See `OmegaAuditIntegrityBreakReason`.
  auditText(firstBreak.reason, "audit integrity response.firstBreak.reason");
  auditText(firstBreak.message, "audit integrity response.firstBreak.message");
}

function validateAuditEntry(value: unknown, index: number): OmegaAuditEntry {
  const label = `audit response.entries[${index}]`;
  const entry = auditObject(value, label);
  const entryId = auditText(entry.entryId, `${label}.entryId`);
  const recordedAt = auditIso(entry.recordedAt, `${label}.recordedAt`);
  const authorization = auditObject(entry.authorization, `${label}.authorization`);
  auditExactText(authorization.protocol, "omega-operation-authorization/v0", `${label}.authorization.protocol`);
  auditText(authorization.authorizationId, `${label}.authorization.authorizationId`);
  auditText(authorization.fingerprint, `${label}.authorization.fingerprint`);
  auditIso(authorization.at, `${label}.authorization.at`);
  auditText(authorization.principalId, `${label}.authorization.principalId`);
  auditText(authorization.action, `${label}.authorization.action`);
  auditText(authorization.resource, `${label}.authorization.resource`);
  if (authorization.decision !== "allow" && authorization.decision !== "deny") {
    auditInvalid(`${label}.authorization.decision is invalid`);
  }
  if (!Array.isArray(authorization.reasons) || authorization.reasons.some((reason) => typeof reason !== "string")) {
    auditInvalid(`${label}.authorization.reasons must be an array of strings`);
  }
  const previousHash = entry.previousHash;
  if (previousHash !== undefined && previousHash !== null && !auditHash(previousHash)) {
    auditInvalid(`${label}.previousHash must be a SHA-256 hex digest or null`);
  }
  if (entry.hash !== undefined && !auditHash(entry.hash)) auditInvalid(`${label}.hash must be a SHA-256 hex digest`);
  if (entry.alg !== undefined && entry.alg !== "sha256" && entry.alg !== "hmac-sha256") {
    auditInvalid(`${label}.alg is invalid`);
  }
  return { ...(entry as unknown as OmegaAuditEntry), entryId, recordedAt };
}

function auditObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) auditInvalid(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function auditText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) auditInvalid(`${label} must be a non-empty string`);
  return value;
}

function auditExactText(value: unknown, expected: string, label: string): void {
  if (value !== expected) auditInvalid(`${label} must equal ${expected}`);
}

function auditIso(value: unknown, label: string): string {
  const text = auditText(value, label);
  if (!Number.isFinite(Date.parse(text)) || new Date(text).toISOString() !== text) auditInvalid(`${label} must be canonical ISO-8601`);
  return text;
}

function auditNonNegativeInteger(value: unknown, label: string): number {
  return auditBoundedInteger(value, label, 0, Number.MAX_SAFE_INTEGER);
}

function auditBoundedInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    auditInvalid(`${label} must be an integer from ${min} through ${max}`);
  }
  return value;
}

function auditHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function auditInvalid(message: string): never {
  throw new Error(message);
}


function browserPath(id: string): string {
  return `/os/browser/sessions/${seg(id)}`;
}

function sandboxPath(id: string): string {
  return `/os/sandboxes/${seg(id)}`;
}

function servicePath(id: string, serviceId: string, suffix: string): string {
  return `${sandboxPath(id)}/services/${seg(serviceId)}/${suffix}`;
}

function repoSelfImprovePath(id: string): string {
  return `/os/repos/${seg(id)}/self-improve`;
}

function compact(value: object): Readonly<Record<string, string | number | boolean | undefined>> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
      out[key] = item;
    }
  }
  return out;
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
