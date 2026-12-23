// @omega/managed-client - typed access to the managed `/workspace` operations that are not part of the run,
// artifact, schedule, project, or library facades. This module is transport-only and browser-safe.

import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";
import { seg } from "./path-segment.js";

export type OmegaWorkspaceAutonomy = "auto" | "review";
export type OmegaWorkspaceRating = "up" | "down";
export type OmegaWorkspaceApprovalDecision = "approve" | "deny";
export type OmegaWorkspaceConversationStatus = "active" | "waiting_approval" | "done" | "error" | "canceled";
export type OmegaWorkspaceConversationMode = "agent" | "society";
export type OmegaWorkspaceRunPhase =
  | "queued"
  | "provisioning"
  | "thinking"
  | "tool"
  | "waiting_approval"
  | "paused"
  | "done"
  | "error"
  | "canceled";

/**
 * The managed agent the daemon selects when a workspace task does not name an agent explicitly.
 *
 * This descriptor is intentionally small: it identifies the server-selected agent but does not
 * expose its definition or grant access to another tenant's managed-agent administration surface.
 */
export interface OmegaWorkspaceDefaultAgent {
  readonly id: string;
  readonly name: string;
}

/** Live feature flags returned by `GET /workspace/capabilities`. */
export interface OmegaWorkspaceCapabilities {
  readonly schemaVersion: "omega-workspace/v1";
  readonly available: boolean;
  readonly features: {
    readonly streaming: boolean;
    readonly approvals: boolean;
    readonly society: boolean;
    readonly planner: boolean;
    readonly agents: boolean;
    /** Additive v1 capability. Absent on older daemons and therefore treated as unsupported. */
    readonly attachments?: boolean;
    readonly autonomy: OmegaWorkspaceAutonomy;
  };
  /**
   * Server-selected managed agent for unbound workspace tasks. Optional for compatibility with
   * older daemons and daemons that do not expose a default agent.
   */
  readonly defaultAgent?: OmegaWorkspaceDefaultAgent;
  readonly generatedAt: string;
}

/** Latest-wins aggregate satisfaction signal for the current workspace owner. */
export interface OmegaWorkspaceRatingsSummary {
  readonly up: number;
  readonly down: number;
  readonly total: number;
  readonly satisfactionRate: number | null;
  readonly latestAt?: string;
}

export interface OmegaWorkspaceRatingsTrajectoryPoint {
  readonly at: string;
  readonly satisfactionRate: number;
}

/** Satisfaction history plus the current automated regression decision. */
export interface OmegaWorkspaceRatingsTrajectory {
  readonly trajectory: readonly OmegaWorkspaceRatingsTrajectoryPoint[];
  readonly regressed: boolean;
  readonly regression?: {
    readonly from: number;
    readonly to: number;
  };
  readonly current: number | null;
}

export interface OmegaWorkspaceApprovalRequest {
  readonly decision: OmegaWorkspaceApprovalDecision;
  readonly reason?: string;
  /** Optional durable correlation key. When also supplied in request options, both values must match exactly. */
  readonly idempotencyKey?: string;
}

export interface OmegaWorkspaceApprovalResult {
  readonly schemaVersion: "omega-workspace/v1";
  readonly approvalId: string;
  readonly decision: OmegaWorkspaceApprovalDecision;
  /** Original durable decision timestamp, including on a replay. */
  readonly at: string;
  readonly duplicate: boolean;
  readonly decidedBy?: string;
  readonly request_id?: string;
}

/** One current, non-cleared conversation or message rating. */
export interface OmegaWorkspaceConversationRating {
  readonly messageId?: string;
  readonly rating: OmegaWorkspaceRating;
  readonly at: string;
}

export interface OmegaWorkspaceConversationRatings {
  readonly ratings: readonly OmegaWorkspaceConversationRating[];
}

export interface OmegaWorkspaceRecordRatingRequest {
  /** `null` clears the current rating at the selected scope. */
  readonly rating: OmegaWorkspaceRating | null;
  /** Omit to rate the whole conversation. */
  readonly messageId?: string;
}

export interface OmegaWorkspaceRecordRatingResult {
  readonly recorded: boolean;
  readonly rating: OmegaWorkspaceRating | null;
  readonly at?: string;
}

export interface OmegaWorkspaceForkConversationRequest {
  /** Copy history through this message, inclusive. Omit to copy the complete transcript. */
  readonly upToMessageId?: string;
}

/** Structural mirror of the conversation returned by a workspace fork. */
export interface OmegaWorkspaceConversation {
  readonly id: string;
  readonly title: string;
  readonly status: OmegaWorkspaceConversationStatus;
  readonly mode: OmegaWorkspaceConversationMode;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly costUsd: number;
  readonly tokens: number;
  readonly lastMessagePreview?: string;
  readonly agentId?: string;
  readonly modelId?: string;
  readonly modelOrgId?: string;
  readonly modelSelectionAllowed?: boolean;
  readonly agentName?: string;
  readonly phase?: OmegaWorkspaceRunPhase;
  readonly currentTool?: string;
  readonly currentStep?: string;
}

export interface OmegaWorkspaceForkConversationResult {
  readonly conversation: OmegaWorkspaceConversation;
}

/**
 * The seven managed workspace operations absent from the existing SDK resources. Inbound gateway
 * webhooks and process health probes are deliberately excluded from this browser-facing surface.
 */
export const WORKSPACE_ADMIN_CLIENT_SURFACE = {
  workspaceAdmin: {
    getCapabilities: { method: "GET", path: "/workspace/capabilities" },
    getRatingsSummary: { method: "GET", path: "/workspace/ratings/summary" },
    getRatingsTrajectory: { method: "GET", path: "/workspace/ratings/trajectory" },
    resolveApproval: { method: "POST", path: "/workspace/approvals/:approvalId" },
    getConversationRatings: { method: "GET", path: "/workspace/conversations/:id/rating" },
    recordConversationRating: { method: "POST", path: "/workspace/conversations/:id/rating" },
    forkConversation: { method: "POST", path: "/workspace/conversations/:id/fork" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/** Workspace capabilities, feedback, approval, and conversation-branch administration. */
export class OmegaWorkspaceAdminResource {
  constructor(private readonly t: OmegaTransport) {}

  getCapabilities<T = OmegaWorkspaceCapabilities>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/workspace/capabilities", ...overrides(options) });
  }

  getRatingsSummary<T = OmegaWorkspaceRatingsSummary>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/workspace/ratings/summary", ...overrides(options) });
  }

  getRatingsTrajectory<T = OmegaWorkspaceRatingsTrajectory>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/workspace/ratings/trajectory", ...overrides(options) });
  }

  resolveApproval<T = OmegaWorkspaceApprovalResult>(
    approvalId: string,
    body: OmegaWorkspaceApprovalRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const idempotencyKey = matchingApprovalIdempotencyKey(body.idempotencyKey, options?.idempotencyKey);
    return this.t.request<T>({
      method: "POST",
      path: `/workspace/approvals/${seg(approvalId)}`,
      body,
      ...overrides(options),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
    });
  }

  getConversationRatings<T = OmegaWorkspaceConversationRatings>(
    conversationId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: conversationPath(conversationId, "rating"),
      ...overrides(options)
    });
  }

  recordConversationRating<T = OmegaWorkspaceRecordRatingResult>(
    conversationId: string,
    body: OmegaWorkspaceRecordRatingRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: conversationPath(conversationId, "rating"),
      body,
      ...overrides(options)
    });
  }

  forkConversation<T = OmegaWorkspaceForkConversationResult>(
    conversationId: string,
    body: OmegaWorkspaceForkConversationRequest = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: conversationPath(conversationId, "fork"),
      body,
      ...overrides(options)
    });
  }
}

function conversationPath(conversationId: string, action: "rating" | "fork"): string {
  return `/workspace/conversations/${seg(conversationId)}/${action}`;
}


function matchingApprovalIdempotencyKey(bodyKey: string | undefined, headerKey: string | undefined): string | undefined {
  const body = canonicalApprovalIdempotencyKey(bodyKey, "body idempotencyKey");
  const header = canonicalApprovalIdempotencyKey(headerKey, "Idempotency-Key header");
  if (body !== undefined && header !== undefined && body !== header) {
    throw new TypeError("Approval body idempotencyKey must match the Idempotency-Key header.");
  }
  return header ?? body;
}

function canonicalApprovalIdempotencyKey(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (value.length === 0 || value !== value.trim() || new TextEncoder().encode(value).byteLength > 256) {
    throw new TypeError(`Approval ${label} must be canonical non-empty text of at most 256 UTF-8 bytes.`);
  }
  return value;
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
