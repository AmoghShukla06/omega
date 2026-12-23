import type { OmegaNestedMemberFinding } from "./nested-member-finding.js";
export type { OmegaNestedMemberFinding } from "./nested-member-finding.js";
// @omega/managed-client (internal) - the typed HTTP client (`OmegaClient`) for a hosted Omega server.
//
// A small, dependency-free (fetch-only) client with per-resource facades whose method map matches the
// console's `sdkResource`/`sdkVerb` derivation, over the exact HTTP routes the console itself calls. It is
// not published and not part of Omega's public surface (the platform's public client is the Future AGI
// SDK); the managed terminal UI is its one caller in this repository.
//
// DELIBERATELY core-free: this file imports NOTHING from @omega/core (or node). It is safe to consume
// from a browser bundle. The resource→verb→route map is data (`OMEGA_CLIENT_SURFACE`) so a reference
// layer and the console's anti-drift test can both introspect the one authoritative surface.

// The guest + auth facades (the lossless guest→account claim wedge) live in their OWN file and are spread
// into the surface + attached to the client below. Kept separate so the guest/auth block never clobbers
// another lane editing this file. `auth.ts` imports only TYPES + the `OmegaApiError` value from here, so the
// cycle is lazy (call-time) and safe.
import { OmegaGuestResource, OmegaAuthResource, GUEST_AUTH_CLIENT_SURFACE } from "./auth.js";
import { createSdkUuid } from "./identifiers.js";
import { OmegaFilesResource, FILES_CLIENT_SURFACE } from "./files.js";
import { OmegaArtifactsResource, ARTIFACTS_CLIENT_SURFACE } from "./artifacts.js";
import { OmegaSchedulesResource, SCHEDULES_CLIENT_SURFACE } from "./schedules.js";
import { OmegaProjectsResource, PROJECTS_CLIENT_SURFACE } from "./projects.js";
import { OmegaTeamsResource, TEAMS_CLIENT_SURFACE } from "./teams.js";
import { OmegaLibraryResource, LIBRARY_CLIENT_SURFACE } from "./library.js";
import { OmegaBillingResource, BILLING_CLIENT_SURFACE } from "./billing.js";
import {
  OmegaOrganizationsResource,
  OmegaWorkspaceGovernanceResource,
  GOVERNANCE_CLIENT_SURFACE
} from "./governance.js";
import { OmegaWorkspaceAdminResource, WORKSPACE_ADMIN_CLIENT_SURFACE } from "./workspace-admin.js";
import {
  OmegaAuditResource,
  OmegaBrowserResource,
  OmegaDevicesResource,
  OmegaMemoryAdminResource,
  OmegaProcessesResource,
  OmegaRepoAdminResource,
  OmegaRuntimeResource,
  OmegaSandboxAdminResource,
  OmegaWorkersResource,
  RUNTIME_ADMIN_CLIENT_SURFACE,
  type OmegaBrowserActionsQuery,
  type OmegaBrowserActionsResponse,
  type OmegaBrowserCaptureResponse,
  type OmegaBrowserSessionResponse,
  type OmegaBrowserStreamTokenRequest,
  type OmegaBrowserStreamTokenResponse
} from "./runtime-admin.js";
import { OmegaSystemResource, SYSTEM_CLIENT_SURFACE } from "./system.js";
import { OmegaIdentityResource, IDENTITY_CLIENT_SURFACE } from "./identity.js";
import {
  OmegaCodeCleanupsResource,
  OmegaCodeFleetsResource,
  OmegaCodeIntegrationsResource,
  OmegaCodePromotionsResource,
  OmegaCodePublishesResource,
  OmegaCodeReviewsResource,
  OmegaCodeWorktreesResource,
  OmegaPromotionsResource,
  OmegaRealtimeSessionsResource,
  OmegaSocietiesResource,
  COORDINATION_CLIENT_SURFACE
} from "./coordination.js";
import { seg } from "./path-segment.js";

/** The HTTP methods the client emits — the same closed set `ApiPeek` documents. */
export type OmegaHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** JSON value shape returned/accepted by the client (kept structural so no core types leak in). */
export type OmegaJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly OmegaJsonValue[]
  | { readonly [key: string]: OmegaJsonValue };

/** Construction options. `apiKey` (aka `bearer`) is sent as `Authorization: Bearer <key>`. */
export interface OmegaClientOptions {
  /** The Console API key issued at `/auth/keys`. Sent as a bearer token on authenticated calls. */
  readonly apiKey?: string;
  /** Alias for {@link apiKey} — the raw bearer token. `apiKey` wins if both are set. */
  readonly bearer?: string;
  /** Daemon origin, e.g. `https://api.your-omega.dev`. Default: `OMEGA_BASE_URL`, else `location.origin` in a browser, else `http://127.0.0.1:4000`. */
  readonly baseUrl?: string;
  /** Injected fetch (tests/non-global-fetch runtimes). Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Extra headers merged into every request (e.g. a tenant header). */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Max automatic retries on a transient failure (HTTP 429/5xx or a network error). Each retry backs off
   * exponentially with jitter and respects a `Retry-After` header. Mutation idempotency keys support server
   * deduplication and reconciliation, but outcome-ambiguous operations may disable retries. Default 2. Set 0
   * to disable.
   *
   * @default 2
   */
  readonly maxRetries?: number;
  /** Per-request timeout in milliseconds. Default: no timeout. A timed-out attempt is retryable when permitted. */
  readonly timeout?: number;
}

/** Per-call overrides for a single request (Stripe/OpenAI-style trailing options bag). */
export interface OmegaRequestOptions {
  /**
   * Idempotency key for a mutation. Omit and the client auto-generates one per logical call, reused across
   * retries when that operation permits them. The key supports server deduplication and reconciliation; it
   * is not a durable exactly-once guarantee.
   */
  readonly idempotencyKey?: string;
  /** Abort signal for this call. A caller-initiated abort is never retried. */
  readonly signal?: AbortSignal;
  /** Override the client's per-request timeout (ms) for this call. */
  readonly timeout?: number;
  /** Override the client's max retries for this call. */
  readonly maxRetries?: number;
  /** Extra headers for this call, merged over the client defaults. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** `/auth/keys` mutations are one-shot account-session operations, not generic idempotent mutations. */
export type OmegaKeysMutationOptions = Omit<OmegaRequestOptions, "idempotencyKey" | "maxRetries"> & {
  readonly idempotencyKey?: never;
  readonly maxRetries?: never;
};

/** A low-level request the client will issue. `path` is daemon-relative (leading slash). */
export interface OmegaRequestInit {
  readonly method: OmegaHttpMethod;
  readonly path: string;
  readonly body?: unknown;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly accept?: string;
  /** Whether to attach `Authorization: Bearer`. Default true. */
  readonly auth?: boolean;
  readonly signal?: AbortSignal;
  /** Explicit idempotency key. Omit on a mutation and the client auto-generates one. */
  readonly idempotencyKey?: string;
  /** Whether an omitted mutation key may be auto-generated. Default true. */
  readonly autoIdempotencyKey?: boolean;
  /** Override max retries for this request. */
  readonly maxRetries?: number;
  /** Override timeout (ms) for this request. */
  readonly timeout?: number;
  /** Extra headers for this request, merged over the client defaults. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Internal fenced connector lease value. The transport emits it only as X-Omega-Sync-Lease. */
  readonly syncLease?: string;
  /** Internal trusted org selector. `null` suppresses any inherited X-Omega-Org header for this request. */
  readonly omegaOrg?: string | null;
  /** Optional success-body contract check used by typed resource methods. */
  readonly validateResponse?: (value: unknown) => void | Promise<void>;
  /** Optional success contract that also binds the parsed body to the HTTP response status. */
  readonly validateResponseWithHttp?: (value: unknown, response: Response) => void | Promise<void>;
}

/**
 * A verifiable receipt reference — the request id resolved to a hash-chained `/os/audit` entry. Present
 * on a result/error whenever the request touched the tamper-evident ledger. `auditEntryId` + `hash` are a
 * cryptographic proof of what the agent did: re-hash the entry to confirm it was not altered.
 */
export interface OmegaReceiptRef {
  readonly auditEntryId: string;
  readonly hash?: string;
  readonly previousHash?: string | null;
  readonly recordedAt?: string;
}

/** The full envelope `.withResponse()` returns: the typed data plus the verifiable + raw context. */
export interface OmegaResponse<T> {
  /** The parsed, typed response body — identical to what awaiting the method directly yields. */
  readonly data: T;
  /** The `X-Omega-Request-Id` for this exchange (from header, or the JSON envelope). */
  readonly requestId: string | undefined;
  /** The hash-chained audit receipt this request id resolves to, when one exists. */
  readonly receipt: OmegaReceiptRef | undefined;
  /** The raw `Response` (headers, status) for full escape-hatch access. */
  readonly response: Response;
  /** True when the server replayed a prior result under this call's Idempotency-Key. */
  readonly replayed: boolean;
}

/**
 * A typed error thrown for a non-2xx response — carries the status, parsed error body, AND the
 * `requestId` + `receipt` so a failure is as traceable as a success. Catch it to report exactly which
 * governed operation failed and prove it against the audit chain.
 *
 * Every `OmegaClient` method rejects with it once the server's final answer is not 2xx: a 429 or 5xx
 * is retried first (up to `maxRetries`) on operations that allow retries. `message` is the server's
 * `message` field when it sends one, else `Omega API <METHOD> <path> failed with HTTP <status>`.
 * Secrets the request carried are redacted from `body`. A network failure that outlasts the retries
 * rejects with the underlying `fetch` error instead, and a 2xx body that breaks a typed method's
 * contract rejects with {@link OmegaResponseValidationError}.
 *
 * @example
 * ```ts
 * import { OmegaApiError } from "@omega/managed-client";
 *
 * try {
 *   await client.runs.get("conv_404");
 * } catch (error) {
 *   if (!(error instanceof OmegaApiError) || error.status !== 404) throw error;
 *   console.error(error.method, error.path, error.message, error.requestId);
 * }
 * ```
 * Tested in `packages/managed-client/test/offline-contract.test.mjs` (through `isOmegaApiError`).
 */
export class OmegaApiError extends Error {
  readonly name = "OmegaApiError";
  /**
   * @param status - The HTTP status of the final response.
   * @param message - The server's `message`, or a generated `Omega API <METHOD> <path> failed ...` line.
   * @param body - The parsed response body (JSON, or the raw text), with request secrets redacted.
   * @param method - The HTTP method of the request.
   * @param path - The request path, without the base URL.
   * @param requestId - The `X-Omega-Request-Id` of the exchange, when the server sent one.
   * @param receipt - The hash-chained audit receipt the request id resolves to, when there is one.
   */
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown,
    readonly method: OmegaHttpMethod,
    readonly path: string,
    readonly requestId?: string,
    readonly receipt?: OmegaReceiptRef
  ) {
    super(message);
  }
}

/**
 * A 2xx response whose JSON body violates the typed SDK method's advertised contract.
 *
 * Only methods that declare a response contract check it (for example `credentials.list`, and the
 * `runs.streamEvents` event stream); other methods return the parsed body unchecked. The message names
 * the method, the path and what was malformed, for example `Omega API GET /workspace/credentials
 * returned a malformed success response: <reason>`. It usually means the client and the server are on
 * different API versions. It is not an {@link OmegaApiError}, so
 * `isOmegaApiError` returns `false` for it.
 *
 * @example
 * ```ts
 * import { OmegaResponseValidationError } from "@omega/managed-client";
 *
 * try {
 *   await client.credentials.list();
 * } catch (error) {
 *   if (!(error instanceof OmegaResponseValidationError)) throw error;
 *   console.error("server and client disagree on the response shape:", error.message);
 * }
 * ```
 * Tested in `packages/managed-client/test/offline-contract.test.mjs`.
 */
export class OmegaResponseValidationError extends Error {
  readonly name = "OmegaResponseValidationError";
  /**
   * @param message - What was malformed, prefixed with the method and path.
   * @param body - The parsed response body, with request secrets redacted.
   * @param method - The HTTP method of the request.
   * @param path - The request path, without the base URL.
   * @param requestId - The `X-Omega-Request-Id` of the exchange, when the server sent one.
   * @param receipt - The hash-chained audit receipt the request id resolves to, when there is one.
   */
  constructor(
    message: string,
    readonly body: unknown,
    readonly method: OmegaHttpMethod,
    readonly path: string,
    readonly requestId?: string,
    readonly receipt?: OmegaReceiptRef
  ) {
    super(message);
  }
}

/**
 * True for an {@link OmegaApiError}, optionally narrowing on the HTTP status.
 *
 * @param value - Anything caught, typically the error in a `catch` block.
 * @param status - When given, the guard also requires `value.status` to equal it.
 * @returns `true` when `value` is an `OmegaApiError` (with that status, when one is given), narrowing
 *   its type; `false` otherwise, including for an {@link OmegaResponseValidationError} or a network
 *   error.
 *
 * @example
 * ```ts
 * import { isOmegaApiError } from "@omega/managed-client";
 *
 * try {
 *   return await client.runs.create(body, { idempotencyKey });
 * } catch (error) {
 *   if (!isOmegaApiError(error) || error.status < 500) throw error;
 *   return await client.runs.create(body, { idempotencyKey }); // same key: the server replays the run
 * }
 * ```
 * Tested in `packages/managed-client/test/offline-contract.test.mjs`.
 */
export function isOmegaApiError(value: unknown, status?: number): value is OmegaApiError {
  return value instanceof OmegaApiError && (status === undefined || value.status === status);
}

/**
 * The awaitable a resource method returns. Await it for the typed data (the common path), or call
 * `.withResponse()` for the full {@link OmegaResponse} (data + requestId + receipt + raw response) — the
 * Stripe/OpenAI tiered-access pattern. The underlying request runs at most once, no matter which you use.
 */
export class OmegaApiPromise<T> implements Promise<T> {
  readonly [Symbol.toStringTag] = "OmegaApiPromise";
  #envelope: Promise<OmegaResponse<T>> | undefined;

  constructor(private readonly exec: () => Promise<OmegaResponse<T>>) {}

  #run(): Promise<OmegaResponse<T>> {
    if (this.#envelope === undefined) {
      this.#envelope = this.exec();
    }
    return this.#envelope;
  }

  /** The typed data + the request id, receipt, and raw response in one call. */
  withResponse(): Promise<OmegaResponse<T>> {
    return this.#run();
  }

  /** Just the raw `Response` (for header/status inspection or byte payloads). */
  asResponse(): Promise<Response> {
    return this.#run().then((envelope) => envelope.response);
  }

  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.#run().then((envelope) => envelope.data).then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null
  ): Promise<T | TResult> {
    return this.then(undefined, onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<T> {
    return this.#run().then((envelope) => envelope.data).finally(onfinally);
  }
}

const DEFAULT_BASE_URL = "http://127.0.0.1:4000";
const DEFAULT_MAX_RETRIES = 2;
const REQUEST_ID_HEADER = "x-omega-request-id";
const RECEIPT_HEADER = "x-omega-receipt";
const IDEMPOTENT_REPLAY_HEADER = "x-omega-idempotent-replayed";
const IDEMPOTENCY_KEY_HEADER = "idempotency-key";
const SYNC_LEASE_HEADER = "x-omega-sync-lease";
const OMEGA_ORG_HEADER = "x-omega-org";
const MUTATION_METHODS = new Set<OmegaHttpMethod>(["POST", "PUT", "PATCH", "DELETE"]);
const RESERVED_REQUEST_HEADERS = new Set([
  "authorization",
  "accept",
  "content-type",
  IDEMPOTENCY_KEY_HEADER,
  SYNC_LEASE_HEADER
]);

/**
 * The reserved channel that receives managed-agent run lifecycle events.
 *
 * The value is `"managed-runs"`. The `client.channels` helpers for managed runs
 * (`listManagedRunEvents`, `getManagedRunEvent`, `emitManagedRunEvent`, `managedRunDeliveries`,
 * `redriveManagedRunDelivery`, `listManagedRunSubscriptions`, `createManagedRunSubscription`) use it
 * for you; pass it yourself only to the generic `client.channels` methods that take a channel id.
 *
 * @example
 * ```ts
 * import { OMEGA_MANAGED_RUNS_CHANNEL_ID } from "@omega/managed-client";
 *
 * await omega.channels.listManagedRunSubscriptions(); // GET /os/channels/managed-runs/subscriptions
 * OMEGA_MANAGED_RUNS_CHANNEL_ID; // "managed-runs"
 * ```
 */
export const OMEGA_MANAGED_RUNS_CHANNEL_ID = "managed-runs" as const;

/**
 * Stable lifecycle event filters emitted on {@link OMEGA_MANAGED_RUNS_CHANNEL_ID}.
 *
 * The fifteen types cover the run (`run.submitted`, `run.started`, `run.completed`, `run.failed`,
 * `run.denied`, `run.canceled`), its steps (`step.started`, `step.completed`, `step.failed`), outputs
 * (`artifact.created`, `receipt.created`, `message.completed`), cost (`cost.updated`) and approvals
 * (`approval.requested`, `approval.resolved`). The type `OmegaManagedRunEventType` is one of them, and
 * `createManagedRunSubscription({ eventTypes })` accepts only these. It does not include
 * `"task.event"`, which belongs to {@link OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID}.
 *
 * @example
 * ```ts
 * import { OMEGA_MANAGED_RUN_EVENT_TYPES } from "@omega/managed-client";
 *
 * await omega.channels.createManagedRunSubscription({
 *   idempotencyKey: "managed-run-subscription-create",
 *   url: "https://hooks.example.test/runs",
 *   eventTypes: ["run.started", "artifact.created", "run.completed"], // members of OMEGA_MANAGED_RUN_EVENT_TYPES
 *   signingSecret: process.env.WEBHOOK_SECRET!
 * });
 * ```
 */
export const OMEGA_MANAGED_RUN_EVENT_TYPES = [
  "run.submitted",
  "run.started",
  "step.started",
  "step.completed",
  "step.failed",
  "artifact.created",
  "receipt.created",
  "message.completed",
  "cost.updated",
  "approval.requested",
  "approval.resolved",
  "run.completed",
  "run.failed",
  "run.denied",
  "run.canceled"
] as const;

/**
 * One-for-one, tenant-scoped projection of durable managed TaskEvents.
 *
 * The value is `"managed-task-events"`: the reserved channel that carries the tenant's durable managed
 * task events, one channel event per task event. `client.channels.listManagedTaskEvents`,
 * `exportManagedTaskEvents` and `reemitManagedTaskEvent` use it for you. For the summarized run
 * lifecycle, use {@link OMEGA_MANAGED_RUNS_CHANNEL_ID}.
 *
 * @example
 * ```ts
 * import { OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID } from "@omega/managed-client";
 *
 * await omega.channels.listManagedTaskEvents({ agentId: "researcher" }); // GET /os/channels/managed-task-events/events
 * OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID; // "managed-task-events"
 * ```
 */
export const OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID = "managed-task-events" as const;
/**
 * The event types emitted on {@link OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID}: only `"task.event"`.
 *
 * The raw task-event stream deliberately does not share the summarized managed-runs taxonomy.
 *
 * @example
 * ```ts
 * import { OMEGA_MANAGED_TASK_EVENT_TYPES } from "@omega/managed-client";
 *
 * OMEGA_MANAGED_TASK_EVENT_TYPES; // ["task.event"]
 * ```
 */
export const OMEGA_MANAGED_TASK_EVENT_TYPES = ["task.event"] as const;

export type OmegaManagedRunEventType = (typeof OMEGA_MANAGED_RUN_EVENT_TYPES)[number];

/** Schema version returned by every operator MCP device-bus operation. */
export type OmegaMcpSchemaVersion = "omega-os-mcp/v1";
export type OmegaMcpTransport = "stdio" | "http";
export type OmegaMcpHealth = "healthy" | "unhealthy" | "unknown";

export interface OmegaMcpListQuery {
  readonly agentId?: string;
}

/** One namespaced tool exposed by a mounted allowlisted MCP server. */
export interface OmegaMcpMountedTool {
  readonly name: string;
  readonly description?: string;
}

/** Read-safe mounted server state. Broker credentials and transport headers are never projected. */
export interface OmegaMcpMount {
  readonly serverId: string;
  readonly allowlistId: string;
  readonly agentId: string;
  readonly name: string;
  readonly transport: OmegaMcpTransport;
  readonly health: OmegaMcpHealth;
  readonly trusted?: boolean;
  readonly toolCount: number;
  readonly boundTools: readonly string[];
  readonly tools?: readonly OmegaMcpMountedTool[];
  readonly mountedAt: string;
  readonly lastCheckedAt?: string;
  readonly detachedAt?: string;
  readonly error?: string;
}

/** Read-safe allowlist entry. Commands, URLs, headers, tokens, and broker credentials are absent. */
export interface OmegaMcpCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly transport: OmegaMcpTransport;
  readonly trusted?: boolean;
  readonly tags?: readonly string[];
}

export interface OmegaMcpListResponse {
  readonly schemaVersion: OmegaMcpSchemaVersion;
  readonly generatedAt: string;
  readonly mounts: readonly OmegaMcpMount[];
}

export interface OmegaMcpCatalogResponse {
  readonly schemaVersion: OmegaMcpSchemaVersion;
  readonly generatedAt: string;
  readonly servers: readonly OmegaMcpCatalogEntry[];
}

export interface OmegaMcpActionResponse {
  readonly schemaVersion: OmegaMcpSchemaVersion;
  readonly generatedAt: string;
  readonly mount: OmegaMcpMount;
}

export type OmegaMcpFailureCode =
  | "not_allowed"
  | "not_found"
  | "validation"
  | "conflict"
  | "unreachable"
  | "unsupported"
  | "internal"
  | "mcp_unavailable"
  | "mcp_control_unavailable";

/** Failure body available on `OmegaApiError.body` for an MCP route. */
export interface OmegaMcpFailureResponse {
  readonly schemaVersion: OmegaMcpSchemaVersion;
  readonly ok: false;
  readonly code: OmegaMcpFailureCode;
  readonly message: string;
}

/** Optional assertions against the operator allowlist. No arbitrary auth, header, token, or env fields exist. */
export interface OmegaMcpServerAssertion {
  readonly allowlistId: string;
  readonly transport?: OmegaMcpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
}

export type OmegaMcpConnectRequest =
  | (OmegaMcpServerAssertion & {
      readonly agentId: string;
      readonly actor?: string;
    })
  | {
      readonly agentId: string;
      readonly server: OmegaMcpServerAssertion;
      readonly actor?: string;
    };

export type OmegaMcpDisconnectRequest =
  | {
      readonly agentId: string;
      readonly serverId: string;
      readonly actor?: string;
    }
  | {
      readonly agentId: string;
      readonly server: { readonly serverId: string };
      readonly actor?: string;
    };

/** Schema version returned by every generic channel/webhook operation. */
export type OmegaChannelSchemaVersion = "os-channels/v1";

/** Tenant ownership projected from the authenticated caller, never accepted from request bodies. */
export interface OmegaChannelTenantScope {
  readonly kind: "tenant";
  readonly accountId: string;
  readonly orgId?: string;
  readonly workspaceId?: string;
}

/** Deployment-administration namespace used only by an authenticated operator. */
export interface OmegaChannelDeploymentScope {
  readonly kind: "deployment";
  readonly deploymentId: string;
}

export type OmegaChannelScope = OmegaChannelTenantScope | OmegaChannelDeploymentScope;
export type OmegaChannelRiskyActionOverride = "deny" | "require_approval";
export type OmegaChannelJsonObject = Readonly<Record<string, OmegaJsonValue>>;

/** Transport metadata appended by the HTTP server and mirrored in X-Omega-Request-Id. */
export interface OmegaChannelTransportMetadata {
  readonly request_id?: string;
  /** Optional hash-chained audit receipt attached by audit-enabled deployments. */
  readonly receipt?: OmegaReceiptRef;
}

export interface OmegaChannelSubscriptionSummary {
  readonly total: number;
  readonly active: number;
  readonly disabled: number;
}

export interface OmegaChannelDeliverySummary {
  readonly total: number;
  readonly pending: number;
  readonly delivered: number;
  readonly deadLetter: number;
}

export interface OmegaChannelDeclarationSummary {
  readonly total: number;
  readonly activeAgents: number;
  readonly deployedAgents: number;
}

/** Aggregate activity and webhook state for one channel visible to the authenticated scope. */
export interface OmegaChannelSummary {
  readonly scope: OmegaChannelScope;
  readonly channelId: string;
  readonly events: number;
  readonly subscriptions: OmegaChannelSubscriptionSummary;
  readonly deliveries: OmegaChannelDeliverySummary;
  readonly declarations?: OmegaChannelDeclarationSummary;
  readonly lastEventAt?: string;
  readonly lastDeliveryAt?: string;
}

export interface OmegaChannelsResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly generatedAt: string;
  readonly total: number;
  readonly channels: readonly OmegaChannelSummary[];
}

interface OmegaChannelSubmitEventRequestBase {
  readonly agentId: string;
  readonly title?: string;
  readonly payload?: OmegaChannelJsonObject;
  readonly metadata?: OmegaChannelJsonObject;
  readonly riskyActionOverride?: OmegaChannelRiskyActionOverride;
}

/**
 * A caller-supplied event. `providerEventId` is preferred; `eventId` is its backward-compatible alias.
 * At least one is required because it is the durable provider dedupe key.
 */
export type OmegaChannelSubmitEventRequest = OmegaChannelSubmitEventRequestBase &
  (
    | { readonly providerEventId: string; readonly eventId?: string }
    | { readonly providerEventId?: string; readonly eventId: string }
  );

/** Cursor-page controls shared by channel event and delivery history reads. */
export interface OmegaChannelPageQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

const OMEGA_CHANNEL_HISTORY_DEFAULT_LIMIT = 100;
const OMEGA_CHANNEL_HISTORY_MAX_LIMIT = 1_000;

export interface OmegaChannelEventListQuery extends OmegaChannelPageQuery {
  readonly agentId?: string;
}

/** Options accepted by channel delivery-history reads. */
export type OmegaChannelDeliveryListQuery = OmegaChannelPageQuery;

/** Cursor metadata returned by paged channel history reads. */
export interface OmegaChannelPage {
  readonly limit: number;
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

/** One durable event in a tenant-scoped channel ledger. */
export interface OmegaChannelEvent {
  readonly scope: OmegaChannelScope;
  readonly id: string;
  readonly seq: number;
  readonly at: string;
  readonly dedupeKey: string;
  readonly agentId: string;
  readonly taskId: string;
  readonly channelId?: string;
  readonly channelKind?: string;
  readonly eventId?: string;
  readonly metadata?: OmegaChannelJsonObject;
  readonly payload?: OmegaChannelJsonObject;
}

export interface OmegaChannelSubmitEventResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly ok: true;
  readonly status: "submitted" | "deduplicated";
  readonly duplicate: boolean;
  readonly taskId: string;
  readonly taskStatus: string;
  readonly triggerEventId: string;
  readonly dedupeKey: string;
  readonly agentId: string;
  readonly channelId: string;
  readonly eventId: string;
}

export interface OmegaChannelEventsResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly agentId?: string;
  readonly total: number;
  readonly items: readonly OmegaChannelEvent[];
  readonly page: OmegaChannelPage;
}

export interface OmegaChannelEventResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly event: OmegaChannelEvent;
}

export type OmegaChannelEventSchemaDialect = "https://json-schema.org/draft/2020-12/schema";

/** One immutable JSON Schema version registered for outbound custom events on a channel. */
export interface OmegaChannelEventSchema {
  readonly scope: OmegaChannelScope;
  readonly id: string;
  readonly channelId: string;
  readonly eventType: string;
  readonly version: number;
  readonly dialect: OmegaChannelEventSchemaDialect;
  readonly digest: string;
  readonly createdAt: string;
  readonly schema: OmegaChannelJsonObject;
}

export interface OmegaChannelCreateEventSchemaRequest {
  readonly eventType: string;
  readonly version: number;
  readonly schema: OmegaChannelJsonObject;
}

export interface OmegaChannelEventSchemasResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly total: number;
  readonly items: readonly OmegaChannelEventSchema[];
}

export interface OmegaChannelEventSchemaResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly eventSchema: OmegaChannelEventSchema;
}

export interface OmegaChannelCreateEventSchemaResponse extends OmegaChannelEventSchemaResponse {
  readonly ok: true;
  readonly status: "created" | "deduplicated";
  readonly duplicate: boolean;
}

export interface OmegaChannelRecordEventRequest {
  /** Optional body alias promoted to Idempotency-Key; a request option takes header precedence. */
  readonly idempotencyKey?: string;
  readonly eventType: string;
  readonly schemaVersion: number;
  readonly payload: OmegaChannelJsonObject;
  readonly metadata?: OmegaChannelJsonObject;
  readonly emit?: boolean;
  readonly subscriptionId?: string;
}

export interface OmegaChannelRecordEventResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly ok: true;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly status: "recorded" | "deduplicated";
  readonly duplicate: boolean;
  readonly event: OmegaChannelEvent;
  readonly total: number;
  readonly counts: OmegaChannelDeliveryCounts;
  readonly deliveries: readonly OmegaChannelDelivery[];
}

/** One independently idempotent item in a bounded channel event batch. */
export type OmegaChannelRecordEventBatchItem = Omit<OmegaChannelRecordEventRequest, "idempotencyKey"> & {
  readonly idempotencyKey: string;
};

/** A bounded batch. The SDK rejects request bodies outside the server's 1 through 100 item contract. */
export interface OmegaChannelRecordEventBatchRequest {
  readonly events: readonly OmegaChannelRecordEventBatchItem[];
}

/** Per-item success from a channel event batch, in the same order as the request. */
export interface OmegaChannelRecordEventBatchSuccess {
  readonly index: number;
  readonly idempotencyKey: string;
  readonly ok: true;
  readonly status: "recorded" | "deduplicated";
  readonly duplicate: boolean;
  readonly event: OmegaChannelEvent;
  readonly total: number;
  readonly counts: OmegaChannelDeliveryCounts;
  readonly deliveries: readonly OmegaChannelDelivery[];
}

/** Authoritative per-item failure from a partial channel event batch. */
export interface OmegaChannelRecordEventBatchFailure {
  readonly index: number;
  readonly idempotencyKey: string;
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export type OmegaChannelRecordEventBatchResult =
  | OmegaChannelRecordEventBatchSuccess
  | OmegaChannelRecordEventBatchFailure;

export interface OmegaChannelRecordEventBatchResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly ok: true;
  readonly status: "completed" | "partial";
  readonly generatedAt: string;
  readonly channelId: string;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly recorded: number;
  readonly deduplicated: number;
  readonly deliveries: number;
  readonly results: readonly OmegaChannelRecordEventBatchResult[];
}

/** Batch calls use item-level keys and therefore cannot accept a request-level idempotency key. */
export type OmegaChannelRecordEventBatchOptions = Omit<OmegaRequestOptions, "idempotencyKey"> & {
  readonly idempotencyKey?: never;
};

/** Durable replay receipt; source selection is frozen on first acceptance. */
export interface OmegaChannelReplayReceipt {
  readonly scope: OmegaChannelScope;
  readonly id: string;
  readonly channelId: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly from: string;
  readonly to: string;
  readonly subscriptionId: string;
  readonly eventTypes?: readonly string[];
  readonly limit: number;
  readonly selected: number;
  readonly truncated: boolean;
  readonly sourceEventIds: readonly string[];
  readonly replayEventIds: readonly string[];
}

export interface OmegaChannelCreateReplayRequest {
  /** Optional body alias promoted to Idempotency-Key; a request option takes header precedence. */
  readonly idempotencyKey?: string;
  readonly from: string;
  readonly to: string;
  readonly subscriptionId: string;
  readonly eventTypes?: readonly string[];
  readonly limit?: number;
}

export interface OmegaChannelReplaysResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly total: number;
  readonly items: readonly OmegaChannelReplayReceipt[];
}

export interface OmegaChannelReplayResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly replay: OmegaChannelReplayReceipt;
}

export interface OmegaChannelCreateReplayResponse extends Omit<OmegaChannelTransportMetadata, "receipt"> {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly ok: true;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly status: "created" | "deduplicated";
  readonly duplicate: boolean;
  readonly receipt: OmegaChannelReplayReceipt;
  readonly totalEvents: number;
  readonly totalDeliveries: number;
  readonly counts: OmegaChannelDeliveryCounts;
  readonly events: readonly OmegaChannelEvent[];
  readonly deliveries: readonly OmegaChannelDelivery[];
}

export interface OmegaChannelRetryPolicy {
  readonly maxAttempts?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
}

export interface OmegaChannelCreateSubscriptionRequest {
  /** Durable caller key retained until this exact endpoint create is acknowledged. */
  readonly idempotencyKey: string;
  /** Public HTTPS webhook endpoint; plaintext HTTP and private/loopback targets are rejected. */
  readonly url: string;
  readonly description?: string;
  readonly agentId?: string;
  readonly eventTypes?: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  /** Write-only and never returned by a read. */
  readonly signingSecret?: string;
  readonly retryPolicy?: OmegaChannelRetryPolicy;
}

export interface OmegaManagedRunCreateSubscriptionRequest
  extends Omit<OmegaChannelCreateSubscriptionRequest, "eventTypes"> {
  readonly eventTypes?: readonly OmegaManagedRunEventType[];
}

export interface OmegaChannelRotateSigningSecretRequest {
  /** Write-only and never returned by a read. */
  readonly signingSecret: string;
}

/** Read-safe webhook configuration; static header values and signing secrets are intentionally absent. */
export interface OmegaChannelSubscription {
  readonly scope: OmegaChannelScope;
  readonly id: string;
  readonly channelId: string;
  readonly url: string;
  readonly status: "active" | "disabled";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly description?: string;
  readonly agentId?: string;
  readonly eventTypes?: readonly string[];
  readonly headerNames?: readonly string[];
  readonly hasSigningSecret?: boolean;
  readonly retryPolicy?: Required<OmegaChannelRetryPolicy>;
}

export interface OmegaChannelSubscriptionsResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly subscriptions: readonly OmegaChannelSubscription[];
}

export interface OmegaChannelSubscriptionResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly subscription: OmegaChannelSubscription;
}

export interface OmegaChannelSubscriptionMutationResponse extends OmegaChannelSubscriptionResponse {
  readonly ok: true;
}

export interface OmegaChannelCreateSubscriptionResponse extends OmegaChannelSubscriptionMutationResponse {
  readonly status: "created" | "deduplicated";
  readonly duplicate: boolean;
}

export interface OmegaChannelEmitEventRequest {
  readonly subscriptionId?: string;
}

export type OmegaChannelDeliveryStatus = "pending" | "delivered" | "failed" | "dead_letter";
export type OmegaChannelDeadLetterReason = "retry_exhausted" | "permanent_failure" | "configuration_error";

export interface OmegaChannelDeliveryAttempt {
  readonly at: string;
  readonly status: "delivered" | "failed";
  readonly statusCode?: number;
  readonly error?: string;
}

/** structured immutable evidence for a webhook delivery representation. */
export interface OmegaChannelDeliveryEnvelope {
  readonly protocol: "omega-channel-delivery-envelope/v1";
  readonly bodySha256: string;
  readonly bodyBytes: number;
  readonly canonicalBody?: string;
  readonly targetIdentity: string;
  readonly signatureTimestamp?: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Stable delivery state, including automatic retry and explicit-redrive history. */
export interface OmegaChannelDelivery {
  readonly scope: OmegaChannelScope;
  readonly id: string;
  readonly at: string;
  readonly updatedAt?: string;
  readonly channelId: string;
  readonly subscriptionId: string;
  readonly eventKey: string;
  readonly targetUrl: string;
  readonly status: OmegaChannelDeliveryStatus;
  readonly attempts: number;
  readonly cycleAttempt?: number;
  readonly redriveCount?: number;
  readonly nextAttemptAt?: string;
  readonly attemptStartedAt?: string;
  readonly deadLetteredAt?: string;
  readonly deadLetterReason?: OmegaChannelDeadLetterReason;
  readonly triggerEventId?: string;
  readonly eventDedupeKey?: string;
  readonly providerEventId?: string;
  readonly statusCode?: number;
  readonly error?: string;
  readonly attemptHistory?: readonly OmegaChannelDeliveryAttempt[];
  readonly envelope?: OmegaChannelDeliveryEnvelope;
}

export interface OmegaChannelDeliveryCounts {
  readonly pending: number;
  readonly delivered: number;
  /** Current dead letters plus readable legacy `failed` rows. */
  readonly deadLetter: number;
}

export interface OmegaChannelEmitEventResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly ok: true;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly event: OmegaChannelEvent;
  readonly total: number;
  readonly counts: OmegaChannelDeliveryCounts;
  readonly deliveries: readonly OmegaChannelDelivery[];
}

export interface OmegaChannelDeliveriesResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly eventKey: string;
  readonly total: number;
  readonly counts: OmegaChannelDeliveryCounts;
  readonly deliveries: readonly OmegaChannelDelivery[];
  readonly page: OmegaChannelPage;
}

export interface OmegaChannelRedriveDeliveryResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly ok: true;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly eventKey: string;
  readonly delivery: OmegaChannelDelivery;
}

/** Fixed observation windows supported by the bounded webhook delivery SLO read. */
export type OmegaChannelDeliverySloWindowPreset = "24h" | "7d" | "30d";

export type OmegaChannelDeliverySloQuery =
  | {
      readonly window?: OmegaChannelDeliverySloWindowPreset;
      readonly subscriptionId?: string;
      readonly from?: never;
      readonly to?: never;
    }
  | {
      readonly window: "custom";
      readonly from: string;
      readonly to: string;
      readonly subscriptionId?: string;
    };

export interface OmegaChannelDeliverySloPolicy {
  readonly id: "omega-webhook-delivery-slo/v1";
  readonly targetTimelyDeliveryRate: 0.99;
  readonly deliveryDeadlineMs: 300_000;
  readonly maxSuccessfulDeliveryP95Ms: 10_000;
  readonly criticalMinEligible: 20;
  readonly alertWindowMs: 86_400_000;
}

export interface OmegaChannelDeliverySloWindow {
  readonly preset: OmegaChannelDeliverySloWindowPreset | "custom";
  readonly from: string;
  readonly to: string;
  readonly bucketMs: number;
}

export interface OmegaChannelDeliverySloLatency {
  readonly samples: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
}

export interface OmegaChannelDeliverySloCurrentCounts {
  readonly pending: number;
  readonly delivered: number;
  readonly deadLetter: number;
}

export interface OmegaChannelDeliverySloSummary {
  readonly total: number;
  readonly eligible: number;
  readonly good: number;
  readonly bad: number;
  readonly inFlight: number;
  readonly current: OmegaChannelDeliverySloCurrentCounts;
  readonly timelyDeliveryRate: number | null;
  readonly latencyMs: OmegaChannelDeliverySloLatency;
  readonly syntheticExcluded: number;
  readonly legacyWithoutSuccessEvidence: number;
}

export type OmegaChannelDeliverySloEvidence = "none" | "low" | "sufficient";
export type OmegaChannelDeliverySloVerdict = "insufficient_data" | "meets" | "degraded" | "breached";
export type OmegaChannelDeliverySloSeverity = "none" | "warning" | "critical";
export type OmegaChannelDeliverySloBreachName = "timely_delivery_rate" | "successful_delivery_p95_ms";

export interface OmegaChannelDeliverySloBreach {
  readonly slo: OmegaChannelDeliverySloBreachName;
  readonly label: string;
  readonly observed: number;
  readonly threshold: number;
  readonly direction: "below" | "above";
}

export interface OmegaChannelDeliverySloAlert {
  readonly evidence: OmegaChannelDeliverySloEvidence;
  readonly verdict: OmegaChannelDeliverySloVerdict;
  readonly severity: OmegaChannelDeliverySloSeverity;
  readonly breaches: readonly OmegaChannelDeliverySloBreach[];
}

/** One cohort bucket in the bounded SLO window. Synthetic probe deliveries are excluded. */
export interface OmegaChannelDeliverySloBucket {
  readonly from: string;
  readonly to: string;
  readonly total: number;
  readonly eligible: number;
  readonly good: number;
  readonly bad: number;
  readonly inFlight: number;
  readonly timelyDeliveryRate: number | null;
  readonly latencyMs: OmegaChannelDeliverySloLatency;
  readonly syntheticExcluded: number;
  readonly legacyWithoutSuccessEvidence: number;
}

/** structured, bounded webhook delivery reliability evidence for one channel. */
export interface OmegaChannelDeliverySloResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly filter: { readonly subscriptionId?: string };
  readonly policy: OmegaChannelDeliverySloPolicy;
  readonly window: OmegaChannelDeliverySloWindow;
  readonly summary: OmegaChannelDeliverySloSummary;
  readonly alert: OmegaChannelDeliverySloAlert;
  readonly buckets: readonly OmegaChannelDeliverySloBucket[];
}

/** Schema version returned by durable webhook-delivery alert policy and incident operations. */
export type OmegaChannelAlertsSchemaVersion = "os-channel-alerts/v1";

/** GET options for alert/incident reads. Read calls never accept an Idempotency-Key. */
export type OmegaChannelAlertsReadOptions = Omit<OmegaRequestOptions, "idempotencyKey"> & {
  readonly idempotencyKey?: never;
};

export type OmegaChannelAlertSeverity = "warning" | "critical";
export type OmegaChannelAlertPolicyStatus = "active" | "disabled";
export type OmegaChannelAlertPolicyClassifierId = "omega-webhook-delivery-slo/v1";

export interface OmegaChannelAlertPolicy {
  readonly id: string;
  readonly channelId: string;
  readonly name: string;
  readonly classifierId: OmegaChannelAlertPolicyClassifierId;
  readonly status: OmegaChannelAlertPolicyStatus;
  readonly monitoredSubscriptionId?: string;
  readonly notificationSubscriptionId: string;
  readonly severities: readonly OmegaChannelAlertSeverity[];
  readonly repeatIntervalMs: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly disabledAt?: string;
  readonly lastEvaluatedAt?: string;
}

/** Request body for creating an alert policy. Actor/scope/idempotency are transported outside the body. */
export interface OmegaChannelAlertPolicyCreateInput {
  readonly name: string;
  readonly monitoredSubscriptionId?: string;
  readonly notificationSubscriptionId: string;
  readonly severities: readonly OmegaChannelAlertSeverity[];
  readonly repeatIntervalMs: number;
}

export type OmegaChannelAlertPolicyListOptions = OmegaChannelAlertsReadOptions;

export interface OmegaChannelAlertPoliciesResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelAlertsSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly total: number;
  readonly items: readonly OmegaChannelAlertPolicy[];
  readonly page?: OmegaChannelPage;
}

export interface OmegaChannelAlertPolicyResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelAlertsSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly policy: OmegaChannelAlertPolicy;
}

export interface OmegaChannelAlertPolicyMutationResponse extends OmegaChannelAlertPolicyResponse {
  readonly ok: true;
  readonly status?: "created" | "deduplicated";
  readonly duplicate?: boolean;
  readonly reconciled?: boolean;
}

export type OmegaChannelIncidentStatus = "open" | "acknowledged" | "resolved";
export type OmegaChannelIncidentTransitionAction = "opened" | "escalated" | "acknowledged" | "resolved";
export type OmegaChannelIncidentEvidenceKind = "slo_breach" | "delivery" | "notification" | "system";
export type OmegaChannelIncidentNotificationSummaryStatus =
  | "none"
  | "pending"
  | "delivered"
  | "failed"
  | "dead_letter";

/** Bounded, structured evidence that caused or updated an incident. */
export interface OmegaChannelIncidentEvidence {
  readonly id: string;
  readonly kind: OmegaChannelIncidentEvidenceKind;
  readonly label: string;
  readonly at?: string;
  readonly value?: string;
  readonly subscriptionId?: string;
  readonly eventKey?: string;
  readonly deliveryId?: string;
  readonly status?: OmegaChannelDeliveryStatus;
  readonly statusCode?: number;
  readonly reason?: string;
}

export interface OmegaChannelIncidentTransition {
  readonly id: string;
  readonly at: string;
  readonly action: OmegaChannelIncidentTransitionAction;
  readonly from?: OmegaChannelIncidentStatus;
  readonly to: OmegaChannelIncidentStatus;
  readonly note?: string;
  readonly resolution?: string;
  readonly idempotencyKey?: string;
}

export interface OmegaChannelIncidentNotificationStatus {
  readonly status: OmegaChannelIncidentNotificationSummaryStatus;
  readonly total: number;
  readonly counts: OmegaChannelDeliveryCounts;
  readonly lastDeliveryAt?: string;
}

export interface OmegaChannelIncident {
  readonly id: string;
  readonly channelId: string;
  readonly policyId: string;
  readonly status: OmegaChannelIncidentStatus;
  readonly severity: OmegaChannelAlertSeverity;
  readonly summary: string;
  readonly openedAt: string;
  readonly updatedAt: string;
  readonly lastObservedAt: string;
  readonly monitoredSubscriptionId?: string;
  readonly notificationSubscriptionId?: string;
  readonly acknowledgedAt?: string;
  readonly resolvedAt?: string;
  readonly resolution?: string;
  readonly evidence: readonly OmegaChannelIncidentEvidence[];
  readonly transitions: readonly OmegaChannelIncidentTransition[];
  readonly notificationStatus: OmegaChannelIncidentNotificationStatus;
}

export interface OmegaChannelIncidentListOptions extends OmegaChannelAlertsReadOptions {
  readonly status?: OmegaChannelIncidentStatus;
  readonly severity?: OmegaChannelAlertSeverity;
  readonly policyId?: string;
}

export interface OmegaChannelIncidentFilter {
  readonly status?: OmegaChannelIncidentStatus;
  readonly severity?: OmegaChannelAlertSeverity;
  readonly policyId?: string;
}

export interface OmegaChannelIncidentsResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelAlertsSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly total: number;
  readonly filter: OmegaChannelIncidentFilter;
  readonly items: readonly OmegaChannelIncident[];
}

export interface OmegaChannelIncidentResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelAlertsSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly incident: OmegaChannelIncident;
}

/** Request body for acknowledging an incident. Actor/scope/idempotency are transported outside the body. */
export interface OmegaChannelAcknowledgeIncidentInput {
  readonly note?: string;
}

/** Request body for resolving an incident. Actor/scope/idempotency are transported outside the body. */
export interface OmegaChannelResolveIncidentInput {
  readonly resolution: string;
  readonly note?: string;
}

export interface OmegaChannelIncidentTransitionResponse extends OmegaChannelIncidentResponse {
  readonly ok: true;
  readonly reconciled?: boolean;
}

/** Bounded, structured delivery reference for an incident notification attempt. */
export interface OmegaChannelIncidentDeliveryRef {
  readonly id: string;
  readonly at: string;
  readonly updatedAt?: string;
  readonly channelId: string;
  readonly incidentId: string;
  readonly subscriptionId: string;
  readonly eventKey?: string;
  readonly status: OmegaChannelDeliveryStatus;
  readonly attempts: number;
  readonly statusCode?: number;
  readonly error?: string;
}

export type OmegaChannelIncidentNotificationDelivery = OmegaChannelIncidentDeliveryRef;
export type OmegaChannelIncidentNotificationEvidence = OmegaChannelIncidentNotificationDelivery;
export type OmegaChannelIncidentNotificationListOptions = OmegaChannelAlertsReadOptions;

export interface OmegaChannelIncidentNotificationsResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelAlertsSchemaVersion;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly incidentId: string;
  readonly total: number;
  readonly counts: OmegaChannelDeliveryCounts;
  readonly deliveries: readonly OmegaChannelIncidentNotificationDelivery[];
}

export type OmegaChannelWebhookProbeMetadata = OmegaChannelJsonObject & {
  readonly protocol: "omega-webhook-probe/v1";
  readonly eventType: "omega.webhook.test";
  readonly synthetic: true;
  readonly subscriptionId: string;
};

export type OmegaChannelWebhookProbePayload = OmegaChannelJsonObject & {
  readonly protocol: "omega-webhook-probe/v1";
  readonly type: "omega.webhook.test";
  readonly probeId: string;
  readonly channelId: string;
  readonly subscriptionId: string;
  readonly sentAt: string;
};

/** Fixed, non-model event persisted when one webhook endpoint is tested. */
export interface OmegaChannelWebhookProbeEvent extends OmegaChannelEvent {
  readonly agentId: "omega-webhook-probe";
  readonly channelId: string;
  readonly channelKind: "webhook.probe";
  readonly eventId: "omega.webhook.test";
  readonly metadata: OmegaChannelWebhookProbeMetadata;
  readonly payload: OmegaChannelWebhookProbePayload;
}

export interface OmegaChannelTestSubscriptionResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly ok: true;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly subscriptionId: string;
  readonly event: OmegaChannelWebhookProbeEvent;
  readonly delivery: OmegaChannelDelivery;
}

/** Lifecycle status of one replay-reduced node in a durable managed task tree. */
export type OmegaRunTaskTreeNodeStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "denied"
  | "canceled";

/** Immutable identity and dependency information for one durable task-tree node. */
export interface OmegaRunTaskTreeLineage {
  readonly protocol: "omega-managed-task-lineage/v1";
  readonly treeId: string;
  readonly rootTaskId: string;
  readonly parentTaskId?: string;
  readonly nodeId: string;
  readonly kind: "root" | "task";
  readonly depth: number;
  readonly dependencies: readonly string[];
}

export interface OmegaRunTaskTreeSpend {
  readonly costUsd: number;
  readonly tokens: number;
}

export interface OmegaRunTaskTreeCommandStep {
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

/** Persisted input for an executable or adapter-observed task-tree node. */
export type OmegaRunTaskTreeInput =
  | { readonly kind: "command-plan"; readonly steps: readonly OmegaRunTaskTreeCommandStep[] }
  | {
      readonly kind: "agent-goal";
      readonly goal: string;
      readonly content?: readonly OmegaJsonValue[];
      readonly history?: readonly OmegaJsonValue[];
      readonly metadata?: Readonly<Record<string, OmegaJsonValue>>;
    }
  | {
      readonly kind: "tree-node";
      readonly source: string;
      readonly sourceRunId: string;
      readonly goal: string;
      readonly assignee?: string;
      /** Server-captured lifecycle subtask identity; bounded to 1024 characters. */
      readonly subtaskId?: string;
    };

export interface OmegaRunTaskTreeArtifactRef {
  readonly protocol: "omega-artifact-ref/v0";
  readonly id: string;
  readonly kind:
    | "text"
    | "json"
    | "file"
    | "image"
    | "audio"
    | "video"
    | "patch"
    | "snapshot"
    | "trace"
    | "proof"
    | "dataset"
    | "workspace"
    | "custom";
  readonly uri?: string;
  readonly sha256?: string;
  readonly contentType?: string;
  readonly sizeBytes?: number;
  readonly createdAt?: string;
  readonly metadata?: Readonly<Record<string, OmegaJsonValue>>;
}

export interface OmegaRunTaskTreeStepResult {
  readonly index: number;
  readonly evidenceId?: string;
  readonly actionHash?: string;
  readonly command: readonly string[];
  readonly status: "passed" | "failed";
  readonly exitCode: number;
  readonly durationMs: number;
  readonly outputBytes?: number;
  readonly receiptId?: string;
  readonly receiptStatus?: "passed" | "failed" | "warning" | "oracle_insufficient";
  readonly artifactRefs: readonly OmegaRunTaskTreeArtifactRef[];
  readonly memoryEventIds: readonly string[];
  readonly spend: OmegaRunTaskTreeSpend;
  readonly outputTail?: { readonly stdout?: string; readonly stderr?: string; readonly truncated?: boolean };
  readonly failureReason?: string;
  readonly assistantText?: string;
  readonly reasoning?: string;
  readonly resultMeta?: Readonly<Record<string, OmegaJsonValue>>;
}

export interface OmegaRunTaskTreeApprovalRequest {
  readonly id: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly stepIndex: number;
  readonly command: readonly string[];
  readonly actionHash?: string;
  readonly reason: string;
  readonly requestedAt: string;
  readonly approvers: readonly string[];
}

export interface OmegaRunTaskTreeApprovalRecord {
  readonly id: string;
  readonly stepIndex: number;
  readonly status: "approved" | "denied";
  readonly command?: readonly string[];
  readonly actionHash?: string;
  readonly decidedBy?: string;
  readonly decidedAt: string;
  readonly reason?: string;
}

export interface OmegaRunTaskTreeTerminalEvidence {
  readonly filesystem: {
    readonly protocol: "omega-terminal-filesystem/v1";
    readonly taskId: string;
    readonly workspaceId: string;
    readonly capturedAt: string;
    readonly complete: boolean;
    readonly scope: { readonly root: "."; readonly excluded: readonly string[] };
    readonly limits: {
      readonly maxEntries: number;
      readonly maxFiles: number;
      readonly maxRefusals: number;
      readonly maxRefusalBytes: number;
      readonly maxPathBytes: number;
      readonly maxFileBytes: number;
      readonly maxHashedBytes: number;
      readonly maxEmbeddedFileBytes: number;
      readonly maxEmbeddedBytes: number;
      readonly maxManifestBytes: number;
    };
    readonly files: readonly {
      readonly path: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly content?: { readonly encoding: "base64"; readonly value: string };
    }[];
    readonly refusals: readonly string[];
    readonly integrity: { readonly algorithm: "sha256"; readonly hash: string };
  };
  readonly browser?: {
    readonly protocol: "omega-terminal-browser/v1";
    readonly taskId: string;
    readonly sessionId: string;
    readonly capturedAt: string;
    readonly complete: boolean;
    readonly currentUrl?: string;
    readonly sessionStatus?: string;
    readonly summary?: Readonly<Record<string, OmegaJsonValue>>;
    readonly domArtifact?: OmegaRunTaskTreeArtifactRef;
    readonly screenshotArtifact?: OmegaRunTaskTreeArtifactRef;
    readonly refusals: readonly string[];
    readonly integrity: { readonly algorithm: "sha256"; readonly hash: string };
  };
}

/** Durable host-generated account of configured and observed component activity for one managed task. */
export interface OmegaRunTaskTreeOrganActivationReceipt {
  readonly protocol: "omega-managed-organ-activation-receipt/v0";
  readonly taskId: string;
  readonly agentId: string;
  readonly treeId: string;
  readonly nodeId: string;
  readonly profileId: string;
  readonly configuredSlots: readonly string[];
  readonly runtimeInstances: number;
  readonly observedEventCount: number;
  readonly observedEvents: readonly {
    readonly kind: string;
    readonly count: number;
  }[];
  readonly fingerprint: {
    readonly algorithm: "sha256";
    readonly hash: string;
  };
}

export interface OmegaRunTaskTreeExecutionCompositionSurface {
  readonly surfaceName: string;
  readonly presentationMode: string;
  readonly transportMode: string;
}

export interface OmegaRunTaskTreeExecutionCompositionIdentity {
  readonly controller: {
    readonly protocol: string;
    readonly version: number;
    readonly fingerprint: string;
  };
  readonly runtime: {
    readonly engine: string;
    readonly version: string;
    readonly implementationRevision: string;
  };
  readonly prompt: { readonly hash: string };
  readonly tools: {
    readonly count: number;
    readonly inventoryHash: string;
    readonly implementationHash: string;
  };
  readonly model: {
    readonly agentModel: string;
    readonly providerId: string;
    readonly providerImplementationRevision: string;
    readonly routeConfigHash: string;
  };
  readonly approval: {
    readonly mode: string;
    readonly riskThreshold: string;
  };
  readonly memory: {
    readonly mode: string;
    readonly durability: string;
    readonly contextHash: string;
  };
  readonly society: {
    readonly delegateToolMounted: boolean;
    readonly declarationHash: string;
  };
  readonly sandbox: {
    readonly kind: string;
    readonly factoryImplementationRevision: string;
    readonly identityHash: string;
  };
  readonly rsi: {
    readonly enabled: boolean;
    readonly stateHash: string;
  };
}

export type OmegaRunTaskTreeExecutionCompositionAttestation =
  | {
      readonly protocol: "omega-execution-composition-observation/v1";
      readonly evidenceClass: "execution-composition";
      readonly canonicality: "canonical";
      readonly executionId: string;
      readonly observedAtStage: "pre-dispatch";
      readonly composition: OmegaRunTaskTreeExecutionCompositionIdentity;
      readonly compositionFingerprint: string;
      readonly surface: OmegaRunTaskTreeExecutionCompositionSurface;
      readonly attestationFingerprint: string;
    }
  | {
      readonly protocol: "omega-execution-composition-observation/v1";
      readonly evidenceClass: "execution-composition";
      readonly canonicality: "non-canonical";
      readonly executionId: string;
      readonly observedAtStage: "pre-dispatch";
      readonly bypass: {
        readonly kind: "command-plan" | "direct-runtime";
        readonly reason: string;
      };
      readonly surface: OmegaRunTaskTreeExecutionCompositionSurface;
      readonly attestationFingerprint: string;
    };

export interface OmegaRunTaskTreeIsolationReceipt {
  readonly protocol: "omega-managed-task-isolation-receipt/v1";
  readonly requestedKind: "local" | "container";
  readonly providerKind: string;
  readonly isolationClass: "process_local_baseline" | "oci_container";
  readonly bindingId: string;
  readonly workspaceId?: string;
  readonly workspaceProviderId?: string;
  readonly instanceId?: string;
  readonly containerName?: string;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly stoppedAt?: string;
  readonly bootEvidenceStatus: "observed" | "unobserved";
  readonly bootAttempted: boolean;
  readonly bootSucceeded: boolean;
  readonly providerEvidenceSha256?: string;
  readonly imageDigest?: string;
  readonly resourceLimitsSha256?: string;
  /** `retained`: task processes contained, session workspace intentionally kept; not deletion or pending cleanup. */
  readonly cleanupStatus: "destroyed" | "retained" | "failed" | "not_attempted";
  readonly workspaceCleanupStatus?: "destroyed" | "retained" | "failed" | "not_attempted";
  readonly cleanupCompletedAt?: string;
  readonly cleanupError?: string;
}

export interface OmegaRunTaskTreeResult {
  readonly nestedFinding?: OmegaNestedMemberFinding;
  readonly status: "completed" | "failed" | "denied" | "canceled";
  readonly stepResults: readonly OmegaRunTaskTreeStepResult[];
  readonly receiptIds: readonly string[];
  readonly artifactRefs: readonly OmegaRunTaskTreeArtifactRef[];
  readonly memoryEventIds: readonly string[];
  readonly spend: OmegaRunTaskTreeSpend;
  readonly failureReason?: string;
  readonly failureCode?: string;
  readonly finalMessage?: { readonly text: string; readonly reasoning?: string };
  readonly organActivation?: OmegaRunTaskTreeOrganActivationReceipt;
  readonly modelRoutingReceipt?: OmegaManagedModelRoutingReceipt;
  readonly executionCompositionAttestation?: OmegaRunTaskTreeExecutionCompositionAttestation;
  readonly terminalEvidence?: OmegaRunTaskTreeTerminalEvidence;
  readonly isolationReceipt?: OmegaRunTaskTreeIsolationReceipt;
}

/** Complete replay-reduced state for one durable node in a managed run's task tree. */
export interface OmegaRunTaskTreeNode {
  readonly nestedFinding?: OmegaNestedMemberFinding;
  readonly protocol: "omega-agent-task/v0";
  readonly id: string;
  readonly agentId: string;
  readonly title: string;
  readonly status: OmegaRunTaskTreeNodeStatus;
  readonly input: OmegaRunTaskTreeInput;
  readonly lineage: OmegaRunTaskTreeLineage;
  readonly ownerAccountId?: string;
  readonly riskyActionOverride?: "require_approval" | "deny";
  readonly cursor: number;
  readonly approvedStepIndexes: readonly number[];
  readonly stepResults: readonly OmegaRunTaskTreeStepResult[];
  readonly approvals: readonly OmegaRunTaskTreeApprovalRecord[];
  readonly consumedApprovalIds?: readonly string[];
  readonly spend: OmegaRunTaskTreeSpend;
  readonly pendingApproval?: OmegaRunTaskTreeApprovalRequest;
  readonly result?: OmegaRunTaskTreeResult;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly metadata?: Readonly<Record<string, OmegaJsonValue>>;
}

export interface OmegaRunTaskTree {
  readonly treeId: string;
  readonly rootTaskId: string;
  readonly nodes: readonly OmegaRunTaskTreeNode[];
}

/** Durable task-tree snapshot returned by workspace and named-agent run endpoints. */
export interface OmegaRunTaskTreeSnapshot {
  readonly schemaVersion: "omega-run-task-tree/v1";
  readonly runId: string;
  readonly agentId: string;
  readonly generatedAt: string;
  readonly trees: readonly OmegaRunTaskTree[];
  readonly unresolvedTaskIds: readonly string[];
  readonly integrity: "complete" | "degraded";
  readonly quarantinedTaskCount: number;
  /** Standard server request correlation id when returned over HTTP. */
  readonly request_id?: string;
}

/** Lifecycle status recorded on a durable run-evidence manifest and each terminal task. */
export type OmegaRunEvidenceStatus = "active" | "waiting_approval" | "done" | "error" | "canceled";

/** Canonical provenance for one caller-owned Library item bound to a managed turn. */
export interface OmegaWorkspaceAttachmentManifest {
  readonly itemId: string;
  readonly hash: string;
  readonly title: string;
  readonly mediaType?: string;
  readonly bytes: number;
}

/** Canonical digest carried by an `omega-run-evidence/v1` manifest. */
export interface OmegaRunEvidenceIntegrity {
  readonly algorithm: "sha256";
  readonly hash: string;
}

/** Canonical digest carried by an `omega-proof-pack/v1` response. */
export interface OmegaProofPackIntegrity {
  readonly algorithm: "sha256";
  readonly hash: string;
}

/** How a proof-pack artifact is carried: embedded base64 or a content-addressed reference. */
export type OmegaProofPackArtifactStorage =
  | { readonly embedded: true; readonly encoding: "base64"; readonly content: string }
  | { readonly embedded: false; readonly reason: "oversize" | "content_unavailable" };

/** One content-addressed artifact in an `omega-proof-pack/v1` response. */
export interface OmegaProofPackArtifact {
  readonly name: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly kind?: string;
  readonly mediaType?: string;
  readonly storage: OmegaProofPackArtifactStorage;
}

/** Transported proof-pack response returned by either endpoint, including daemon request correlation. */
export interface OmegaProofPack {
  readonly protocol: "omega-proof-pack/v1";
  readonly generatedAt: string;
  readonly task: { readonly id: string; readonly title?: string; readonly category?: string; readonly summary?: string };
  readonly answer: string;
  readonly spend?: { readonly costUsd: number; readonly tokens: number };
  readonly receipts: {
    readonly groundTruth: readonly Readonly<Record<string, OmegaJsonValue>>[];
    readonly promotionRefs: readonly string[];
  };
  readonly artifacts: readonly OmegaProofPackArtifact[];
  readonly citation?: OmegaJsonValue;
  readonly reconciliation?: readonly OmegaJsonValue[];
  /** Server extension containing separately sealed run evidence; it remains proof-pack digest-covered. */
  readonly runEvidence?: OmegaJsonValue;
  readonly embedMaxBytes: number;
  /** Per-exchange daemon correlation id added after sealing; excluded from `integrity.hash`. */
  readonly request_id?: string;
  readonly integrity: OmegaProofPackIntegrity;
}

/** One file observed in the task workspace immediately before terminal sandbox cleanup. */
export interface OmegaRunFilesystemFileEvidence {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly content?: { readonly encoding: "base64"; readonly value: string };
}

/** Bounded terminal filesystem state captured for one managed task. */
export interface OmegaRunFilesystemEvidence {
  readonly kind: "filesystem_terminal_state";
  readonly verified: boolean;
  readonly taskId: string;
  readonly complete: boolean;
  readonly scope: { readonly root: "."; readonly excluded: readonly string[] };
  readonly files: readonly OmegaRunFilesystemFileEvidence[];
  readonly refusals: readonly string[];
  readonly capturedAt: string;
  readonly manifestHash: string;
}

/** Durable final browser state, including the content-addressed screenshot capture when available. */
export interface OmegaRunBrowserEvidence {
  readonly kind: "browser_final_state";
  readonly verified: boolean;
  readonly taskId: string;
  readonly sessionId: string;
  readonly terminalStatus: OmegaRunEvidenceStatus;
  readonly tool: string;
  readonly capturedAt: string;
  readonly url?: string;
  readonly title?: string;
  readonly textPreview?: string;
  readonly capture?: {
    readonly id: string;
    readonly sha256: string;
    readonly bytes?: number;
    readonly contentType?: string;
  };
  readonly reasons: readonly string[];
}

/** Evidence associated with one managed task in a run. */
export interface OmegaRunTaskEvidence {
  readonly taskId: string;
  readonly agentId: string;
  readonly runId?: string;
  readonly accountId?: string;
  readonly agentVersion?: number;
  readonly deploymentVersion?: number;
  readonly deploymentProcessId?: string;
  readonly attachments?: readonly OmegaWorkspaceAttachmentManifest[];
  readonly terminalStatus: OmegaRunEvidenceStatus;
  readonly filesystem?: OmegaRunFilesystemEvidence;
  readonly browser?: OmegaRunBrowserEvidence;
}

/** Durable, integrity-stamped terminal side-effect evidence for a workspace or named-agent run. */
export interface OmegaRunEvidenceManifest {
  readonly schemaVersion: "omega-run-evidence/v1";
  readonly runId: string;
  readonly agentId: string;
  readonly accountId: string;
  readonly status: OmegaRunEvidenceStatus;
  readonly verified: boolean;
  readonly tasks: readonly OmegaRunTaskEvidence[];
  /** Strict v2 daemon-routing receipts, when the run makes an authoritative model-route claim. */
  readonly modelRoutingReceipts?: readonly OmegaRunEvidenceModelRoutingReceipt[];
  readonly finalFilesystem?: OmegaRunFilesystemEvidence;
  readonly finalBrowser?: OmegaRunBrowserEvidence;
  readonly reasons: readonly string[];
  /** Per-HTTP-exchange transport id added after sealing; excluded from `integrity.hash`. */
  readonly request_id?: string;
  readonly integrity: OmegaRunEvidenceIntegrity;
}

function resolveBaseUrl(explicit: string | undefined): string {
  if (explicit && explicit.length > 0) return explicit.replace(/\/+$/, "");
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.OMEGA_BASE_URL;
  if (env && env.length > 0) return env.replace(/\/+$/, "");
  const origin = (globalThis as { location?: { origin?: string } }).location?.origin;
  return (origin ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function buildQuery(query: OmegaRequestInit["query"]): string {
  if (!query) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

function conversationBrowserPath(conversationId: string, suffix: string): string {
  return `/workspace/conversations/${seg(conversationId)}/browser/${suffix}`;
}

/** Map a per-call options bag onto the low-level request init (only defined fields). */
function requestOverrides(options?: OmegaRequestOptions): Partial<OmegaRequestInit> {
  if (!options) return {};
  return {
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}

function normalizeRequestIdempotencyKey(idempotencyKey: string): string {
  const key = idempotencyKey.trim();
  if (key.length === 0 || /[\u0000-\u001f\u007f]/u.test(key) || new TextEncoder().encode(key).byteLength > 256) {
    throw new TypeError(
      "Omega request idempotencyKey must contain between 1 and 256 UTF-8 bytes without ASCII control characters or DEL"
    );
  }
  return key;
}

function keysMutationRequestOverrides(options?: OmegaKeysMutationOptions): Partial<OmegaRequestInit> {
  if (!options) return {};
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}

function connectorApiKeyMutationRequestOverrides(options?: OmegaRequestOptions): Partial<OmegaRequestInit> {
  const idempotencyKey =
    options?.idempotencyKey === undefined ? undefined : normalizeRequestIdempotencyKey(options.idempotencyKey);
  const overrides = requestOverrides(options);
  if (idempotencyKey === undefined) {
    return { ...overrides, autoIdempotencyKey: false, maxRetries: 0 };
  }
  return { ...overrides, idempotencyKey, autoIdempotencyKey: false };
}

/** Promote a connector-data body key while preserving explicit request-option precedence. */
function bodyIdempotencyOverrides(body: unknown, options?: OmegaRequestOptions): Partial<OmegaRequestInit> {
  const bodyKey =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).idempotencyKey
      : undefined;
  return {
    ...(typeof bodyKey === "string" ? { idempotencyKey: bodyKey } : {}),
    ...requestOverrides(options)
  };
}

/** Connector-data compatibility wrapper retained for the existing resource implementation. */
function connectorDataIdempotencyOverrides(body: unknown, options?: OmegaRequestOptions): Partial<OmegaRequestInit> {
  return bodyIdempotencyOverrides(body, options);
}

/** Map lease-aware connector options to a request without ever serializing the credential into JSON. */
function syncLeaseRequestOverrides(options: OmegaConnectorSyncLeaseOptions): Partial<OmegaRequestInit> {
  return { ...requestOverrides(options), syncLease: options.syncLease };
}

function connectorRecordWebhookScope(
  options: OmegaConnectorRecordWebhookScopeOptions
): { readonly accountId: string; readonly orgId?: string } {
  return {
    accountId: options.accountId,
    ...(options.orgId !== undefined ? { orgId: options.orgId } : {})
  };
}

/** Keep trusted scope out of arbitrary headers while forwarding the exact org alias selected by the caller. */
function connectorRecordWebhookRequestOverrides(
  options: OmegaConnectorRecordWebhookScopeOptions
): Partial<OmegaRequestInit> {
  return {
    ...requestOverrides(options),
    omegaOrg: options.orgId ?? null
  };
}

/** Merge non-reserved caller headers case-insensitively; later sources take precedence. */
function mergeCallerHeaders(
  ...sources: ReadonlyArray<Readonly<Record<string, string>> | undefined>
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const source of sources) {
    for (const [rawName, value] of Object.entries(source ?? {})) {
      const name = rawName.trim().toLowerCase();
      if (name.length > 0 && !RESERVED_REQUEST_HEADERS.has(name)) headers[name] = value;
    }
  }
  return headers;
}

/** A fresh idempotency key: a UUID, from getRandomValues in a browser page without randomUUID. */
function generateIdempotencyKey(): string {
  return createSdkUuid();
}

/** Retry on rate-limit + server errors; client errors (incl. 4xx≠429) are terminal. */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff with full jitter, capped at 8s. */
function backoffMs(attempt: number): number {
  const capped = Math.min(200 * 2 ** attempt, 8000);
  return Math.round(capped / 2 + Math.random() * (capped / 2));
}

/** Prefer a server `Retry-After` (seconds or HTTP-date) over the computed backoff, when present. */
function retryDelayMs(response: Response, attempt: number): number {
  const header = response.headers.get("retry-after");
  if (header !== null) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const dateMs = Date.parse(header);
    if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  }
  return backoffMs(attempt);
}

/** Narrow a parsed JSON body to a plain object (not array/primitive/null). */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSensitiveJsonField(name: string): boolean {
  const normalized = name.replace(/[-_]/gu, "").toLowerCase();
  return (
    normalized === "apikey" ||
    normalized === "credential" ||
    normalized.endsWith("secret") ||
    normalized.endsWith("password") ||
    normalized.endsWith("token")
  );
}

/** Collect one-time request secrets so reflected server errors can never echo them through SDK errors. */
function collectRequestSecrets(value: unknown, out = new Set<string>()): readonly string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectRequestSecrets(item, out);
  } else if (isJsonObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (isSensitiveJsonField(key) && typeof item === "string" && item.length > 0) out.add(item);
      else collectRequestSecrets(item, out);
    }
  }
  return [...out];
}

function redactResponseSecrets(value: unknown, secrets: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => redactResponseSecrets(item, secrets));
  if (isJsonObject(value)) {
    const redacted: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      redacted[key] = isSensitiveJsonField(key) ? "[REDACTED]" : redactResponseSecrets(item, secrets);
    }
    return redacted;
  }
  if (typeof value !== "string") return value;
  let redacted = value;
  for (const secret of secrets) redacted = redacted.split(secret).join("[REDACTED]");
  return redacted;
}

/** The request id from the header, falling back to a `request_id` field on the JSON envelope. */
function extractRequestId(response: Response, parsed: unknown): string | undefined {
  const header = response.headers.get(REQUEST_ID_HEADER);
  if (header !== null && header.length > 0) return header;
  if (isJsonObject(parsed) && typeof parsed.request_id === "string") return parsed.request_id;
  return undefined;
}

/** The receipt from the JSON envelope (richer), falling back to the header (entry id only). */
function extractReceipt(response: Response, parsed: unknown): OmegaReceiptRef | undefined {
  if (isJsonObject(parsed) && isJsonObject(parsed.receipt) && typeof parsed.receipt.auditEntryId === "string") {
    const raw = parsed.receipt;
    return {
      auditEntryId: raw.auditEntryId as string,
      ...(typeof raw.hash === "string" ? { hash: raw.hash } : {}),
      ...(typeof raw.previousHash === "string" || raw.previousHash === null
        ? { previousHash: raw.previousHash }
        : {}),
      ...(typeof raw.recordedAt === "string" ? { recordedAt: raw.recordedAt } : {})
    };
  }
  const header = response.headers.get(RECEIPT_HEADER);
  return header !== null && header.length > 0 ? { auditEntryId: header } : undefined;
}

/** Error metadata is untrusted response content too, including its header fallback. */
function extractErrorMetadata(response: Response, safeParsed: unknown, secrets: readonly string[]): Pick<OmegaResponse<unknown>, "requestId" | "receipt"> {
  return {
    requestId: redactResponseSecrets(extractRequestId(response, safeParsed), secrets) as string | undefined,
    receipt: redactResponseSecrets(extractReceipt(response, safeParsed), secrets) as OmegaReceiptRef | undefined
  };
}

// ----------------------------------------------------------------------------------------------------
// The authoritative resource → verb → route surface (data). `OmegaClient` is built to expose EXACTLY
// these methods; `client.test.ts` locks the two together, and the console's drift test asserts every
// advertised `sdkResource`/`sdkVerb` pair is a key here (so the console can never advertise a phantom).
// ----------------------------------------------------------------------------------------------------

/** One method's HTTP shape: its verb, a route template (`:id` = a positional arg), and whether it streams. */
export interface OmegaClientRouteSpec {
  readonly method: OmegaHttpMethod;
  /** Route template with `:param` placeholders filled by the method's positional id arg(s). */
  readonly path: string;
  /** True for a server-sent-events endpoint whose method returns the raw `Response`. */
  readonly stream?: boolean;
}

/** The full public surface, keyed `resource → verb → route`. Kept in stable, reviewable order. */
export const OMEGA_CLIENT_SURFACE = {
  runs: {
    create: { method: "POST", path: "/workspace/conversations" },
    list: { method: "GET", path: "/workspace/conversations" },
    get: { method: "GET", path: "/workspace/conversations/:id" },
    stream: { method: "GET", path: "/workspace/conversations/:id/events", stream: true },
    steer: { method: "POST", path: "/workspace/conversations/:id/messages" },
    controlStatus: { method: "GET", path: "/workspace/conversations/:id/control-status" },
    cancel: { method: "POST", path: "/workspace/conversations/:id/cancel" },
    interrupt: { method: "POST", path: "/workspace/conversations/:id/interrupt" },
    continueRun: { method: "POST", path: "/workspace/conversations/:id/continue" },
    pause: { method: "POST", path: "/workspace/conversations/:id/pause" },
    resume: { method: "POST", path: "/workspace/conversations/:id/resume" },
    stop: { method: "POST", path: "/workspace/conversations/:id/stop" },
    kill: { method: "POST", path: "/workspace/conversations/:id/kill" },
    retry: { method: "POST", path: "/workspace/conversations/:id/retry" },
    taskTree: { method: "GET", path: "/workspace/conversations/:id/tree" },
    proofPack: { method: "GET", path: "/workspace/conversations/:id/proof-pack" },
    evidence: { method: "GET", path: "/workspace/conversations/:id/evidence" },
    browserSession: { method: "GET", path: "/workspace/conversations/:conversationId/browser/session" },
    browserActions: { method: "GET", path: "/workspace/conversations/:conversationId/browser/actions" },
    browserCapture: { method: "GET", path: "/workspace/conversations/:conversationId/browser/captures/:sha" },
    nativeBrowserEvidence: { method: "GET", path: "/workspace/conversations/:conversationId/browser/native-evidence" },
    mintBrowserStreamToken: { method: "POST", path: "/workspace/conversations/:conversationId/browser/stream-token" }
  },
  agents: {
    list: { method: "GET", path: "/os/agents" },
    create: { method: "POST", path: "/os/agents" },
    get: { method: "GET", path: "/os/agents/:name" },
    save: { method: "PUT", path: "/os/agents/:name" },
    deploy: { method: "POST", path: "/os/agents/:name/deploy" },
    deployments: { method: "GET", path: "/os/agents/:name/deployments" },
    deploymentRollbacks: { method: "GET", path: "/os/agents/:name/deployment-rollbacks" },
    deploymentRollback: { method: "GET", path: "/os/agents/:name/deployment-rollbacks/:rollbackId" },
    rollbackDeployment: { method: "POST", path: "/os/agents/:name/deployments/:version/rollback" },
    undeploy: { method: "POST", path: "/os/agents/:name/undeploy" },
    pause: { method: "POST", path: "/os/agents/:name/pause" },
    resume: { method: "POST", path: "/os/agents/:name/resume" },
    remove: { method: "DELETE", path: "/os/agents/:name" },
    capabilities: { method: "GET", path: "/os/agents/:name/capabilities" },
    updateCapabilities: { method: "PUT", path: "/os/agents/:name/capabilities" },
    clearCapabilities: { method: "DELETE", path: "/os/agents/:name/capabilities" },
    revisions: { method: "GET", path: "/os/agents/:name/revisions" },
    rollback: { method: "POST", path: "/os/agents/:name/revisions/:version/rollback" },
    createRun: { method: "POST", path: "/os/agents/:name/runs" },
    listRuns: { method: "GET", path: "/os/agents/:name/runs" },
    getRun: { method: "GET", path: "/os/agents/:name/runs/:runId" },
    streamRun: { method: "GET", path: "/os/agents/:name/runs/:runId/events", stream: true },
    getRunTaskTree: { method: "GET", path: "/os/agents/:name/runs/:runId/tree" },
    getRunProofPack: { method: "GET", path: "/os/agents/:name/runs/:runId/proof-pack" },
    getRunEvidence: { method: "GET", path: "/os/agents/:name/runs/:runId/evidence" },
    exportBundle: { method: "GET", path: "/os/agents/:name/export" },
    importBundle: { method: "POST", path: "/os/agent-imports" }
  },
  keys: {
    list: { method: "GET", path: "/auth/keys" },
    create: { method: "POST", path: "/auth/keys" },
    remove: { method: "DELETE", path: "/auth/keys/:id" },
    rotate: { method: "POST", path: "/auth/keys/:id/rotate" }
  },
  credentials: {
    list: { method: "GET", path: "/workspace/credentials" },
    create: { method: "POST", path: "/workspace/credentials" },
    get: { method: "GET", path: "/workspace/credentials/:credentialId" },
    remove: { method: "DELETE", path: "/workspace/credentials/:credentialId" },
    rotate: { method: "POST", path: "/workspace/credentials/:credentialId/rotate" },
    listBindings: { method: "GET", path: "/workspace/credentials/:credentialId/bindings" },
    createBinding: { method: "POST", path: "/workspace/credentials/:credentialId/bindings" },
    removeBinding: { method: "DELETE", path: "/workspace/credentials/:credentialId/bindings/:bindingId" }
  },
  usage: {
    list: { method: "GET", path: "/billing/accounts/:id/usage" },
    get: { method: "GET", path: "/billing/accounts/:id/usage" },
    subscription: { method: "GET", path: "/billing/accounts/:id/subscription" }
  },
  memory: {
    list: { method: "GET", path: "/os/memory/scopes" },
    scopes: { method: "GET", path: "/os/memory/scopes" },
    graph: { method: "GET", path: "/os/memory/graph" },
    get: { method: "GET", path: "/os/memory/events/:id" },
    lineage: { method: "GET", path: "/os/memory/events/:id/lineage" },
    export: { method: "GET", path: "/os/memory/export" },
    dream: { method: "POST", path: "/os/memory/dream/run" },
    // Called with no body, `scheduleDream` reads the schedule with GET on this path instead.
    scheduleDream: { method: "POST", path: "/os/memory/dream/schedule" },
    dreamHistory: { method: "GET", path: "/os/memory/dream/history" },
    rollbackDream: { method: "POST", path: "/os/memory/dream/:id/rollback" }
  },
  connectors: {
    list: { method: "GET", path: "/os/connectors" },
    get: { method: "GET", path: "/os/connectors/:id" },
    tools: { method: "GET", path: "/os/connectors/:id/tools" },
    oauthStatus: { method: "GET", path: "/os/connectors/:id/oauth" },
    startOAuth: { method: "POST", path: "/os/connectors/:id/oauth/start" },
    remountOAuth: { method: "POST", path: "/os/connectors/:id/oauth/remount" },
    disconnectOAuth: { method: "DELETE", path: "/os/connectors/:id/oauth" },
    apiKeyStatus: { method: "GET", path: "/os/connectors/:id/api-key" },
    connectApiKey: { method: "POST", path: "/os/connectors/:id/api-key/connect" },
    rotateApiKey: { method: "POST", path: "/os/connectors/:id/api-key/rotate" },
    remountApiKey: { method: "POST", path: "/os/connectors/:id/api-key/remount" },
    disconnectApiKey: { method: "DELETE", path: "/os/connectors/:id/api-key" },
    connect: { method: "POST", path: "/os/connectors/:id/connect" },
    test: { method: "POST", path: "/os/connectors/:id/test" },
    build: { method: "POST", path: "/os/connectors/build" },
    remove: { method: "DELETE", path: "/os/connectors/:id" },
    data: { method: "GET", path: "/os/connectors/:id/data" },
    listRecordWebhooks: { method: "GET", path: "/os/connectors/:id/data/webhooks" },
    createRecordWebhook: { method: "POST", path: "/os/connectors/:id/data/webhooks" },
    getRecordWebhook: { method: "GET", path: "/os/connectors/:id/data/webhooks/:subscriptionId" },
    deleteRecordWebhook: { method: "DELETE", path: "/os/connectors/:id/data/webhooks/:subscriptionId" },
    rotateRecordWebhookSecret: {
      method: "POST",
      path: "/os/connectors/:id/data/webhooks/:subscriptionId/signing-secret"
    },
    testRecordWebhook: { method: "POST", path: "/os/connectors/:id/data/webhooks/:subscriptionId/test" },
    sources: { method: "GET", path: "/os/connectors/:id/sources" },
    listSources: { method: "GET", path: "/os/connectors/:id/sources" },
    createSource: { method: "POST", path: "/os/connectors/:id/sources" },
    getSource: { method: "GET", path: "/os/connectors/:id/sources/:sourceId" },
    removeSource: { method: "DELETE", path: "/os/connectors/:id/sources/:sourceId" },
    syncs: { method: "GET", path: "/os/connectors/:id/syncs" },
    listSyncs: { method: "GET", path: "/os/connectors/:id/syncs" },
    startSync: { method: "POST", path: "/os/connectors/:id/syncs" },
    getSync: { method: "GET", path: "/os/connectors/:id/syncs/:syncId" },
    claimSync: { method: "POST", path: "/os/connectors/:id/syncs/:syncId/claim" },
    heartbeatSync: { method: "POST", path: "/os/connectors/:id/syncs/:syncId/heartbeat" },
    commitSync: { method: "POST", path: "/os/connectors/:id/syncs/:syncId/commit" },
    failSync: { method: "POST", path: "/os/connectors/:id/syncs/:syncId/fail" },
    listSyncSchedules: { method: "GET", path: "/os/connectors/:id/sync-schedules" },
    createSyncSchedule: { method: "POST", path: "/os/connectors/:id/sync-schedules" },
    getSyncSchedule: { method: "GET", path: "/os/connectors/:id/sync-schedules/:scheduleId" },
    updateSyncSchedule: { method: "PATCH", path: "/os/connectors/:id/sync-schedules/:scheduleId" },
    deleteSyncSchedule: { method: "DELETE", path: "/os/connectors/:id/sync-schedules/:scheduleId" },
    runSyncSchedule: { method: "POST", path: "/os/connectors/:id/sync-schedules/:scheduleId/run" },
    listSyncScheduleRuns: { method: "GET", path: "/os/connectors/:id/sync-schedules/:scheduleId/runs" },
    records: { method: "GET", path: "/os/connectors/:id/records" },
    listRecords: { method: "GET", path: "/os/connectors/:id/records" },
    ingestRecords: { method: "POST", path: "/os/connectors/:id/records" },
    getRecord: { method: "GET", path: "/os/connectors/:id/records/:recordId" },
    removeRecord: { method: "DELETE", path: "/os/connectors/:id/records/:recordId" },
    emitRecord: { method: "POST", path: "/os/connectors/:id/records/:recordId/emit" },
    listRecordEmissions: { method: "GET", path: "/os/connectors/:id/records/:recordId/emissions" },
    getRecordEmission: { method: "GET", path: "/os/connectors/:id/records/:recordId/emissions/:emissionId" },
    redriveRecordEmission: { method: "POST", path: "/os/connectors/:id/records/:recordId/emissions/:emissionId/redrive" },
    documents: { method: "GET", path: "/os/connectors/:id/documents" },
    listDocuments: { method: "GET", path: "/os/connectors/:id/documents" },
    getDocument: { method: "GET", path: "/os/connectors/:id/documents/:recordId" },
    search: { method: "GET", path: "/os/connectors/:id/search" },
    exportData: { method: "GET", path: "/os/connectors/:id/export" },
    queryData: { method: "POST", path: "/os/connectors/:id/query" },
    replay: { method: "POST", path: "/os/connectors/:id/replay" },
    replays: { method: "GET", path: "/os/connectors/:id/replays" },
    listReplays: { method: "GET", path: "/os/connectors/:id/replays" },
    getReplay: { method: "GET", path: "/os/connectors/:id/replays/:replayId" }
  },
  mcp: {
    list: { method: "GET", path: "/os/mcp" },
    catalog: { method: "GET", path: "/os/mcp/catalog" },
    connect: { method: "POST", path: "/os/mcp/connect" },
    disconnect: { method: "POST", path: "/os/mcp/disconnect" }
  },
  channels: {
    list: { method: "GET", path: "/os/channels" },
    submitEvent: { method: "POST", path: "/os/channels/:channel/events" },
    listEvents: { method: "GET", path: "/os/channels/:channel/events" },
    exportEvents: { method: "GET", path: "/os/channels/:channel/event-export" },
    getEvent: { method: "GET", path: "/os/channels/:channel/events/:event" },
    listEventSchemas: { method: "GET", path: "/os/channels/:channel/schemas" },
    createEventSchema: { method: "POST", path: "/os/channels/:channel/schemas" },
    getEventSchema: { method: "GET", path: "/os/channels/:channel/schemas/:eventType/:version" },
    recordEvent: { method: "POST", path: "/os/channels/:channel/events/record" },
    recordEvents: { method: "POST", path: "/os/channels/:channel/events/batch" },
    listReplays: { method: "GET", path: "/os/channels/:channel/replays" },
    createReplay: { method: "POST", path: "/os/channels/:channel/replays" },
    getReplay: { method: "GET", path: "/os/channels/:channel/replays/:replay" },
    emitEvent: { method: "POST", path: "/os/channels/:channel/events/:event/emit" },
    reemitEvent: { method: "POST", path: "/os/channels/:channel/events/:event/re-emit" },
    deliveries: { method: "GET", path: "/os/channels/:channel/events/:event/deliveries" },
    listDeliveries: { method: "GET", path: "/os/channels/:channel/events/:event/deliveries" },
    redriveDelivery: { method: "POST", path: "/os/channels/:channel/events/:event/deliveries/:delivery/redrive" },
    getDeliverySlo: { method: "GET", path: "/os/channels/:channel/delivery-slo" },
    listAlertPolicies: { method: "GET", path: "/os/channels/:channel/alert-policies" },
    createAlertPolicy: { method: "POST", path: "/os/channels/:channel/alert-policies" },
    getAlertPolicy: { method: "GET", path: "/os/channels/:channel/alert-policies/:policy" },
    disableAlertPolicy: { method: "DELETE", path: "/os/channels/:channel/alert-policies/:policy" },
    listIncidents: { method: "GET", path: "/os/channels/:channel/incidents" },
    getIncident: { method: "GET", path: "/os/channels/:channel/incidents/:incident" },
    acknowledgeIncident: { method: "POST", path: "/os/channels/:channel/incidents/:incident/acknowledge" },
    resolveIncident: { method: "POST", path: "/os/channels/:channel/incidents/:incident/resolve" },
    listIncidentNotifications: { method: "GET", path: "/os/channels/:channel/incidents/:incident/notifications" },
    listSubscriptions: { method: "GET", path: "/os/channels/:channel/subscriptions" },
    createSubscription: { method: "POST", path: "/os/channels/:channel/subscriptions" },
    getSubscription: { method: "GET", path: "/os/channels/:channel/subscriptions/:id" },
    testSubscription: { method: "POST", path: "/os/channels/:channel/subscriptions/:id/test" },
    rotateSubscriptionSecret: { method: "POST", path: "/os/channels/:channel/subscriptions/:id/signing-secret" },
    deleteSubscription: { method: "DELETE", path: "/os/channels/:channel/subscriptions/:id" },
    listManagedRunEvents: { method: "GET", path: "/os/channels/managed-runs/events" },
    getManagedRunEvent: { method: "GET", path: "/os/channels/managed-runs/events/:event" },
    emitManagedRunEvent: { method: "POST", path: "/os/channels/managed-runs/events/:event/emit" },
    managedRunDeliveries: { method: "GET", path: "/os/channels/managed-runs/events/:event/deliveries" },
    redriveManagedRunDelivery: { method: "POST", path: "/os/channels/managed-runs/events/:event/deliveries/:delivery/redrive" },
    listManagedRunSubscriptions: { method: "GET", path: "/os/channels/managed-runs/subscriptions" },
    createManagedRunSubscription: { method: "POST", path: "/os/channels/managed-runs/subscriptions" },
    listManagedTaskEvents: { method: "GET", path: "/os/channels/managed-task-events/events" },
    exportManagedTaskEvents: { method: "GET", path: "/os/channels/managed-task-events/event-export" },
    reemitManagedTaskEvent: { method: "POST", path: "/os/channels/managed-task-events/events/:event/re-emit" }
  },
  sandboxes: {
    list: { method: "GET", path: "/os/sandboxes" },
    get: { method: "GET", path: "/os/sandboxes/:id" }
  },
  // The guest + auth resources (the onboarding wedge). Defined in `./auth.ts`; spread here so the surface
  // lock (`client.test.ts`) and the console's anti-drift guard cover them with no extra wiring.
  ...GUEST_AUTH_CLIENT_SURFACE,
  // Authenticated content-addressed file discovery and bounded content reads (`/files`).
  ...FILES_CLIENT_SURFACE,
  // The deliverable artifacts engine (`/workspace/artifacts`). Defined in `./artifacts.ts`; spread here as
  // an additive block so it never merge-clobbers other lanes editing `client.ts`.
  ...ARTIFACTS_CLIENT_SURFACE,
  // Scheduled tasks (`/workspace/schedules`). Defined in `./schedules.ts`; spread as an additive block.
  ...SCHEDULES_CLIENT_SURFACE,
  // Projects (`/workspace/projects`). Defined in `./projects.ts`; spread as an additive block.
  ...PROJECTS_CLIENT_SURFACE,
  // Library (`/workspace/library`). Defined in `./library.ts`; spread as an additive block.
  ...LIBRARY_CLIENT_SURFACE,
  // Billing (`/billing`). Provider webhooks remain server-to-server and are intentionally not exposed here.
  ...BILLING_CLIENT_SURFACE,
  // Organization membership/policy plus per-workspace governance (`/auth/orgs`, `/auth/workspaces`).
  ...GOVERNANCE_CLIENT_SURFACE,
  // Workspace capabilities, feedback, approvals, and history-preserving conversation forks.
  ...WORKSPACE_ADMIN_CLIENT_SURFACE,
  // Managed runtime administration: processes, browser, sandboxes, memory, workers, devices, repos, and audit.
  ...RUNTIME_ADMIN_CLIENT_SURFACE,
  // Public service discovery and orchestrator probes.
  ...SYSTEM_CLIENT_SURFACE,
  // Password identity lifecycle and session-scoped Console authorization.
  ...IDENTITY_CLIENT_SURFACE,
  // Code-fleet orchestration, realtime receipts, society state, and governed promotions.
  ...COORDINATION_CLIENT_SURFACE,
  // Agent-team rooms (`/workspace/agent-teams`): stop one agent's in-flight reply. Defined in `./teams.ts`.
  ...TEAMS_CLIENT_SURFACE
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/** A resource name on {@link OmegaClient} (e.g. `"runs"`). */
export type OmegaClientResource = keyof typeof OMEGA_CLIENT_SURFACE;
/** A verb on a given resource (e.g. `"create"` on `"runs"`). */
export type OmegaClientVerb<R extends OmegaClientResource> = keyof (typeof OMEGA_CLIENT_SURFACE)[R];

/**
 * Resolve a `resource`/`verb` pair to its route spec, or `undefined` if the surface has no such method.
 * This is the exact predicate the console's anti-drift test uses: a pair that does not resolve here is a
 * method the console must not advertise.
 */
export function resolveOmegaClientRoute(resource: string, verb: string): OmegaClientRouteSpec | undefined {
  const table = (OMEGA_CLIENT_SURFACE as Record<string, Record<string, OmegaClientRouteSpec>>)[resource];
  return table ? table[verb] : undefined;
}

// ----------------------------------------------------------------------------------------------------
// Resource facades. Each is a thin, typed wrapper over the transport keyed to its surface routes above.
// ----------------------------------------------------------------------------------------------------

/** The schema tag carried by every managed workspace SSE event. */
export const OMEGA_WORKSPACE_SCHEMA_VERSION = "omega-workspace/v1" as const;

export type OmegaWorkspaceConversationStatus = "active" | "waiting_approval" | "done" | "error" | "canceled";
export type OmegaWorkspaceConversationMode = "agent" | "society";
export type OmegaRunPhase =
  | "queued"
  | "provisioning"
  | "thinking"
  | "tool"
  | "waiting_approval"
  | "paused"
  | "done"
  | "error"
  | "canceled";

export interface OmegaManagedRunExecution {
  readonly taskId: string;
  readonly agentVersion: number;
  readonly deploymentVersion: number;
  readonly deploymentProcessId?: string;
}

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
  readonly phase?: OmegaRunPhase;
  readonly currentTool?: string;
  readonly currentStep?: string;
  readonly managedExecution?: OmegaManagedRunExecution;
}

export interface OmegaWorkspaceSource {
  readonly url: string;
  readonly title: string;
  readonly via: "web_search" | "browser";
  readonly snippet?: string;
  readonly accessedAt?: string;
}

export interface OmegaWorkspaceMessage {
  readonly id: string;
  readonly conversationId: string;
  readonly role: "user" | "agent" | "system";
  readonly text: string;
  readonly at: string;
  readonly attachments?: readonly OmegaWorkspaceAttachmentManifest[];
  readonly sources?: readonly OmegaWorkspaceSource[];
}

/** A caller-owned Library item selected as immutable context for one workspace turn. */
export interface OmegaWorkspaceAttachmentInput {
  readonly itemId: string;
}

export interface OmegaWorkspaceCreateConversationRequest {
  readonly input: string;
  readonly title?: string;
  /**
   * Drive mode. `"society"` is Team mode: the conversation's turns run through the managed society
   * executor whenever the agent-loop executor is wired (`features.society` on the capability envelope
   * is the honest preflight). Refusals are typed and fail closed before anything durable — 503
   * `society_unavailable` with no executor, 400 `society_unavailable` for explicit Team on an agent
   * whose tool policy excludes delegation, 400 `society_floor` on conversational chit-chat. Multi-agent
   * work also needs no mode — an `"agent"` run delegates to a society on its own when the task has
   * independent workstreams.
   */
  readonly mode?: "agent" | "society";
  readonly agentId?: string;
  /** Optional conversation model from the authenticated workspace roster; omitted inherits its default. */
  readonly modelId?: string;
  /** The first turn uses Chat or Team; omitted uses the governed Agent path. */
  readonly messageMode?: "chat" | "society";
  readonly attachments?: readonly OmegaWorkspaceAttachmentInput[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface OmegaWorkspaceFollowUpRequest {
  readonly input: string;
  /** Available model to persist for this conversation; omission preserves its choice. Part of the retry payload. */
  readonly modelId?: string;
  /**
   * Per-message send mode. `"chat"` answers this one message with a single direct model call — no
   * managed task, no receipts. `"society"` is Team mode: the turn runs through the managed society
   * executor (multiple agents on one task, consolidated at the root). Refusals are typed and fail
   * closed before anything durable — 503 `society_unavailable` with no agent-loop executor, 400
   * `society_unavailable` when the bound agent's tool policy excludes delegation, 400
   * `society_floor` on conversational chit-chat. Omitted = the governed agent-goal turn default.
   */
  readonly mode?: "chat" | "society";
  readonly attachments?: readonly OmegaWorkspaceAttachmentInput[];
}

export interface OmegaWorkspaceFollowUpResponse {
  readonly message: OmegaWorkspaceMessage;
  readonly duplicate: boolean;
}

export interface OmegaWorkspaceCreateConversationResponse {
  readonly schemaVersion: typeof OMEGA_WORKSPACE_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly conversation: OmegaWorkspaceConversation;
  readonly firstMessage: OmegaWorkspaceMessage;
}

export interface OmegaWorkspaceConversationListResponse {
  readonly schemaVersion: typeof OMEGA_WORKSPACE_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly conversations: readonly OmegaWorkspaceConversation[];
  readonly nextCursor?: string;
}

export interface OmegaWorkspaceConversationDetailResponse {
  readonly schemaVersion: typeof OMEGA_WORKSPACE_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly conversation: OmegaWorkspaceConversation;
  readonly messages: readonly OmegaWorkspaceMessage[];
  readonly receipts: readonly OmegaWorkspaceReceipt[];
  readonly artifacts: readonly OmegaWorkspaceArtifact[];
  readonly memoryWrites: readonly OmegaWorkspaceMemoryWrite[];
  readonly pendingApproval?: OmegaWorkspaceApprovalRequest;
  readonly boundProcessId?: string;
}

/** Consumer-safe stream-token input; the server derives the principal and managed task from the conversation. */
export type OmegaConversationBrowserStreamTokenRequest = Pick<OmegaBrowserStreamTokenRequest, "kind" | "refresh">;

export interface OmegaWorkspaceReceipt {
  readonly id: string;
  readonly kind: "proof" | "verification" | "promotion";
  readonly status: "pass" | "fail" | "pending";
  readonly tier?: string;
  readonly producer?: string;
  readonly verifier?: string;
  readonly reasonCodes?: readonly string[];
  readonly at: string;
  readonly detail?: unknown;
}

export interface OmegaWorkspaceArtifact {
  readonly id: string;
  readonly name: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mime?: string;
  readonly at: string;
  readonly downloadUrl?: string;
}

export interface OmegaWorkspaceMemoryWrite {
  readonly id: string;
  readonly seq?: number;
  readonly kind: string;
  readonly tier?: string;
  readonly producer?: string;
  readonly at: string;
}

export interface OmegaWorkspaceBrowserLoginTakeover {
  readonly kind: "browser_login_takeover";
  /** Exact task-owned browser session. Optional only for persisted pre-session-id events. */
  readonly sessionId?: string;
  readonly loginUrl?: string;
  readonly lastScreenshot?: {
    readonly sessionId: string;
    readonly artifactId: string;
    readonly sha256?: string;
  };
  readonly preferredTier?: "cdp" | "vnc";
}

export interface OmegaWorkspaceApprovalRequest {
  readonly id: string;
  readonly conversationId: string;
  readonly title: string;
  readonly detail?: string;
  readonly risk: "low" | "medium" | "high";
  readonly requestedAt: string;
  readonly proposedAction?: { readonly kind: string; readonly summary: string };
  readonly takeover?: OmegaWorkspaceBrowserLoginTakeover;
}

export interface OmegaWorkspaceActivityStep {
  readonly id: string;
  readonly kind: "plan" | "tool" | "sandbox" | "society" | "note";
  readonly title: string;
  readonly status: "start" | "ok" | "error";
  readonly detail?: unknown;
  readonly parentId?: string;
}

/** Fields shared by every strict `omega-workspace/v1` SSE event. */
export interface WorkspaceEventBase {
  readonly schemaVersion: typeof OMEGA_WORKSPACE_SCHEMA_VERSION;
  readonly seq: number;
  readonly conversationId: string;
  readonly at: string;
}

/** The exact managed workspace event taxonomy emitted by the server. */
export type WorkspaceEvent =
  | (WorkspaceEventBase & {
      readonly type: "message_delta";
      readonly messageId: string;
      readonly role: "agent";
      readonly delta: string;
    })
  | (WorkspaceEventBase & { readonly type: "message_complete"; readonly message: OmegaWorkspaceMessage })
  | (WorkspaceEventBase & { readonly type: "activity"; readonly step: OmegaWorkspaceActivityStep })
  | (WorkspaceEventBase & {
      readonly type: "activity_output";
      readonly stepId: string;
      readonly stream: "stdout" | "stderr";
      readonly chunk: string;
      readonly truncated?: true;
    })
  | (WorkspaceEventBase & { readonly type: "receipt"; readonly receipt: OmegaWorkspaceReceipt })
  | (WorkspaceEventBase & { readonly type: "artifact"; readonly artifact: OmegaWorkspaceArtifact })
  | (WorkspaceEventBase & { readonly type: "memory_write"; readonly memoryWrite: OmegaWorkspaceMemoryWrite })
  | (WorkspaceEventBase & { readonly type: "cost"; readonly costUsd: number; readonly tokens: number })
  | (WorkspaceEventBase & { readonly type: "approval_request"; readonly approval: OmegaWorkspaceApprovalRequest })
  | (WorkspaceEventBase & {
      readonly type: "approval_resolved";
      readonly approvalId: string;
      readonly decision: "approve" | "deny";
    })
  | (WorkspaceEventBase & { readonly type: "status"; readonly status: OmegaWorkspaceConversationStatus })
  | (WorkspaceEventBase & { readonly type: "error"; readonly message: string })
  | (WorkspaceEventBase & { readonly type: "done" });

/** Omega-prefixed alias for consumers that namespace imported SDK types. */
export type OmegaWorkspaceEvent = WorkspaceEvent;
export type WorkspaceEventType = WorkspaceEvent["type"];

/** Options for one workspace SSE response. `after` resumes strictly after a durable event id. */
export interface OmegaRunStreamOptions {
  readonly signal?: AbortSignal;
  readonly after?: number;
}

export type OmegaRunStreamEphemeralEvent = Extract<
  WorkspaceEvent,
  { readonly type: "message_delta" | "activity_output" }
>;
export type OmegaRunStreamDurableEvent = Exclude<WorkspaceEvent, OmegaRunStreamEphemeralEvent>;

/** One parsed SSE frame. Only durable frames expose a resumable numeric id. */
export type OmegaRunStreamFrame =
  | { readonly id: number; readonly event: OmegaRunStreamDurableEvent }
  | { readonly id?: never; readonly event: OmegaRunStreamEphemeralEvent };

/** Shared transport used by every resource facade — issues the fetch, applies auth, retries, parses/throws. */
export interface OmegaTransport {
  request<T = unknown>(init: OmegaRequestInit): OmegaApiPromise<T>;
  requestRaw(init: OmegaRequestInit): Promise<Response>;
}

/**
 * The mutable-bearer controller the guest/auth facades drive. A guest mint, an email/OTP verify, and an
 * OAuth exchange each hand back a DIFFERENT bearer the next calls must present; adopting it here lets the
 * lossless guest→account claim happen on ONE client. `OmegaClient` implements this alongside the transport.
 */
export interface OmegaSessionController {
  /** Adopt a bearer (a guest token or a session token) for subsequent authenticated calls. */
  useBearer(token: string): void;
  /** Clear the adopted bearer — revert to the constructor api key (if any). */
  clearBearer(): void;
  /** The currently effective bearer (adopted session bearer, else the constructor key), or `undefined`. */
  currentBearer(): string | undefined;
  /** The resolved daemon base URL (used to build the OAuth authorize URL). */
  apiBaseUrl(): string;
}

const LAST_EVENT_ID_HEADER = "last-event-id";
const WORKSPACE_EVENT_BASE_KEYS = ["schemaVersion", "seq", "conversationId", "at", "type"] as const;

function isAbortSignal(value: unknown): value is AbortSignal {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<AbortSignal>;
  return (
    typeof candidate.aborted === "boolean" &&
    typeof candidate.addEventListener === "function" &&
    typeof candidate.removeEventListener === "function"
  );
}

function normalizeRunStreamOptions(
  value: AbortSignal | OmegaRunStreamOptions | undefined
): OmegaRunStreamOptions {
  if (value === undefined) return {};
  if (isAbortSignal(value)) return { signal: value };
  if (!isJsonObject(value)) {
    throw new TypeError("Omega runs.stream options must be an AbortSignal or an object");
  }
  const unexpected = Object.keys(value).find((key) => key !== "signal" && key !== "after");
  if (unexpected !== undefined) {
    throw new TypeError(`Omega runs.stream option \"${unexpected}\" is not supported`);
  }
  if (value.signal !== undefined && !isAbortSignal(value.signal)) {
    throw new TypeError("Omega runs.stream option \"signal\" must be an AbortSignal");
  }
  if (
    value.after !== undefined &&
    (!Number.isSafeInteger(value.after) || (value.after as number) < 0)
  ) {
    throw new TypeError("Omega runs.stream option \"after\" must be a safe non-negative integer");
  }
  return {
    ...(value.signal !== undefined ? { signal: value.signal } : {}),
    ...(value.after !== undefined ? { after: value.after as number } : {})
  };
}

function workspaceEventObject(value: unknown, label: string): Record<string, unknown> {
  if (!isJsonObject(value)) throw new Error(`${label} must be an object`);
  return value;
}

function workspaceEventArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function workspaceEventExactKeys(
  value: Record<string, unknown>,
  label: string,
  allowed: readonly string[]
): void {
  const allowedKeys = new Set(allowed);
  const unexpected = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unexpected !== undefined) throw new Error(`${label}.${unexpected} is not part of the workspace event contract`);
}

function workspaceEventString(value: unknown, label: string, nonEmpty = false): string {
  if (typeof value !== "string" || (nonEmpty && value.length === 0)) {
    throw new Error(`${label} must be ${nonEmpty ? "a non-empty " : "a "}string`);
  }
  return value;
}

function workspaceEventDate(value: unknown, label: string): void {
  const text = workspaceEventString(value, label, true);
  if (!Number.isFinite(Date.parse(text))) throw new Error(`${label} must be a date-time string`);
}

function workspaceEventNumber(value: unknown, label: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
    throw new Error(`${label} must be a finite number greater than or equal to ${minimum}`);
  }
  return value;
}

function workspaceEventInteger(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new Error(`${label} must be a safe integer greater than or equal to ${minimum}`);
  }
  return value as number;
}

function optionalWorkspaceEventString(value: unknown, label: string): void {
  if (value !== undefined) workspaceEventString(value, label);
}

function validateWorkspaceSource(value: unknown, label: string): void {
  const source = workspaceEventObject(value, label);
  workspaceEventExactKeys(source, label, ["url", "title", "via", "snippet", "accessedAt"]);
  workspaceEventString(source.url, `${label}.url`);
  workspaceEventString(source.title, `${label}.title`);
  if (source.via !== "web_search" && source.via !== "browser") throw new Error(`${label}.via is invalid`);
  optionalWorkspaceEventString(source.snippet, `${label}.snippet`);
  optionalWorkspaceEventString(source.accessedAt, `${label}.accessedAt`);
}

function validateWorkspaceMessage(value: unknown, label: string): void {
  const message = workspaceEventObject(value, label);
  workspaceEventExactKeys(message, label, ["id", "conversationId", "role", "text", "at", "sources"]);
  workspaceEventString(message.id, `${label}.id`, true);
  workspaceEventString(message.conversationId, `${label}.conversationId`, true);
  if (message.role !== "user" && message.role !== "agent" && message.role !== "system") {
    throw new Error(`${label}.role is invalid`);
  }
  workspaceEventString(message.text, `${label}.text`);
  workspaceEventDate(message.at, `${label}.at`);
  if (message.sources !== undefined) {
    for (const [index, source] of workspaceEventArray(message.sources, `${label}.sources`).entries()) {
      validateWorkspaceSource(source, `${label}.sources[${index}]`);
    }
  }
}

function validateWorkspaceReceipt(value: unknown, label: string): void {
  const receipt = workspaceEventObject(value, label);
  workspaceEventExactKeys(receipt, label, [
    "id",
    "kind",
    "status",
    "tier",
    "producer",
    "verifier",
    "reasonCodes",
    "at",
    "detail"
  ]);
  workspaceEventString(receipt.id, `${label}.id`, true);
  if (receipt.kind !== "proof" && receipt.kind !== "verification" && receipt.kind !== "promotion") {
    throw new Error(`${label}.kind is invalid`);
  }
  if (receipt.status !== "pass" && receipt.status !== "fail" && receipt.status !== "pending") {
    throw new Error(`${label}.status is invalid`);
  }
  for (const field of ["tier", "producer", "verifier"] as const) {
    optionalWorkspaceEventString(receipt[field], `${label}.${field}`);
  }
  if (receipt.reasonCodes !== undefined) {
    for (const [index, reason] of workspaceEventArray(receipt.reasonCodes, `${label}.reasonCodes`).entries()) {
      workspaceEventString(reason, `${label}.reasonCodes[${index}]`);
    }
  }
  workspaceEventDate(receipt.at, `${label}.at`);
}

function validateWorkspaceArtifact(value: unknown, label: string): void {
  const artifact = workspaceEventObject(value, label);
  workspaceEventExactKeys(artifact, label, ["id", "name", "sha256", "bytes", "mime", "at", "downloadUrl"]);
  for (const field of ["id", "name", "sha256"] as const) {
    workspaceEventString(artifact[field], `${label}.${field}`, true);
  }
  workspaceEventInteger(artifact.bytes, `${label}.bytes`);
  optionalWorkspaceEventString(artifact.mime, `${label}.mime`);
  workspaceEventDate(artifact.at, `${label}.at`);
  optionalWorkspaceEventString(artifact.downloadUrl, `${label}.downloadUrl`);
}

function validateWorkspaceMemoryWrite(value: unknown, label: string): void {
  const memoryWrite = workspaceEventObject(value, label);
  workspaceEventExactKeys(memoryWrite, label, ["id", "seq", "kind", "tier", "producer", "at"]);
  workspaceEventString(memoryWrite.id, `${label}.id`, true);
  if (memoryWrite.seq !== undefined) workspaceEventInteger(memoryWrite.seq, `${label}.seq`);
  workspaceEventString(memoryWrite.kind, `${label}.kind`);
  optionalWorkspaceEventString(memoryWrite.tier, `${label}.tier`);
  optionalWorkspaceEventString(memoryWrite.producer, `${label}.producer`);
  workspaceEventDate(memoryWrite.at, `${label}.at`);
}

function validateWorkspaceApproval(value: unknown, label: string): void {
  const approval = workspaceEventObject(value, label);
  workspaceEventExactKeys(approval, label, [
    "id",
    "conversationId",
    "title",
    "detail",
    "risk",
    "requestedAt",
    "proposedAction",
    "takeover"
  ]);
  workspaceEventString(approval.id, `${label}.id`, true);
  workspaceEventString(approval.conversationId, `${label}.conversationId`, true);
  workspaceEventString(approval.title, `${label}.title`);
  optionalWorkspaceEventString(approval.detail, `${label}.detail`);
  if (approval.risk !== "low" && approval.risk !== "medium" && approval.risk !== "high") {
    throw new Error(`${label}.risk is invalid`);
  }
  workspaceEventDate(approval.requestedAt, `${label}.requestedAt`);
  if (approval.proposedAction !== undefined) {
    const action = workspaceEventObject(approval.proposedAction, `${label}.proposedAction`);
    workspaceEventExactKeys(action, `${label}.proposedAction`, ["kind", "summary"]);
    workspaceEventString(action.kind, `${label}.proposedAction.kind`);
    workspaceEventString(action.summary, `${label}.proposedAction.summary`);
  }
  if (approval.takeover !== undefined) {
    const takeover = workspaceEventObject(approval.takeover, `${label}.takeover`);
    workspaceEventExactKeys(takeover, `${label}.takeover`, ["kind", "sessionId", "loginUrl", "lastScreenshot", "preferredTier"]);
    if (takeover.kind !== "browser_login_takeover") throw new Error(`${label}.takeover.kind is invalid`);
    optionalWorkspaceEventString(takeover.sessionId, `${label}.takeover.sessionId`);
    optionalWorkspaceEventString(takeover.loginUrl, `${label}.takeover.loginUrl`);
    if (takeover.lastScreenshot !== undefined) {
      const screenshot = workspaceEventObject(takeover.lastScreenshot, `${label}.takeover.lastScreenshot`);
      workspaceEventExactKeys(screenshot, `${label}.takeover.lastScreenshot`, ["sessionId", "artifactId", "sha256"]);
      workspaceEventString(screenshot.sessionId, `${label}.takeover.lastScreenshot.sessionId`, true);
      workspaceEventString(screenshot.artifactId, `${label}.takeover.lastScreenshot.artifactId`, true);
      optionalWorkspaceEventString(screenshot.sha256, `${label}.takeover.lastScreenshot.sha256`);
    }
    if (takeover.preferredTier !== undefined && takeover.preferredTier !== "cdp" && takeover.preferredTier !== "vnc") {
      throw new Error(`${label}.takeover.preferredTier is invalid`);
    }
  }
}

function validateWorkspaceActivity(value: unknown, label: string): void {
  const step = workspaceEventObject(value, label);
  workspaceEventExactKeys(step, label, ["id", "kind", "title", "status", "detail", "parentId"]);
  workspaceEventString(step.id, `${label}.id`, true);
  if (!("plan tool sandbox society note".split(" ") as readonly unknown[]).includes(step.kind)) {
    throw new Error(`${label}.kind is invalid`);
  }
  workspaceEventString(step.title, `${label}.title`);
  if (step.status !== "start" && step.status !== "ok" && step.status !== "error") {
    throw new Error(`${label}.status is invalid`);
  }
  optionalWorkspaceEventString(step.parentId, `${label}.parentId`);
}

function validateWorkspaceEvent(value: unknown, conversationId: string): WorkspaceEvent {
  const event = workspaceEventObject(value, "workspace event");
  const common = WORKSPACE_EVENT_BASE_KEYS;
  if (event.schemaVersion !== OMEGA_WORKSPACE_SCHEMA_VERSION) {
    throw new Error("workspace event.schemaVersion is unsupported");
  }
  workspaceEventInteger(event.seq, "workspace event.seq");
  workspaceEventString(event.conversationId, "workspace event.conversationId", true);
  if (event.conversationId !== conversationId) {
    throw new Error("workspace event.conversationId must match the streamed conversation");
  }
  workspaceEventDate(event.at, "workspace event.at");
  const type = workspaceEventString(event.type, "workspace event.type", true);

  switch (type) {
    case "message_delta":
      workspaceEventExactKeys(event, "workspace event", [...common, "messageId", "role", "delta"]);
      workspaceEventString(event.messageId, "workspace event.messageId", true);
      if (event.role !== "agent") throw new Error("workspace event.role must be agent");
      workspaceEventString(event.delta, "workspace event.delta");
      break;
    case "message_complete":
      workspaceEventExactKeys(event, "workspace event", [...common, "message"]);
      validateWorkspaceMessage(event.message, "workspace event.message");
      if (workspaceEventObject(event.message, "workspace event.message").conversationId !== conversationId) {
        throw new Error("workspace event.message.conversationId must match the streamed conversation");
      }
      break;
    case "activity":
      workspaceEventExactKeys(event, "workspace event", [...common, "step"]);
      validateWorkspaceActivity(event.step, "workspace event.step");
      break;
    case "activity_output":
      workspaceEventExactKeys(event, "workspace event", [...common, "stepId", "stream", "chunk", "truncated"]);
      workspaceEventString(event.stepId, "workspace event.stepId", true);
      if (event.stream !== "stdout" && event.stream !== "stderr") throw new Error("workspace event.stream is invalid");
      workspaceEventString(event.chunk, "workspace event.chunk");
      if (event.truncated !== undefined && event.truncated !== true) {
        throw new Error("workspace event.truncated must be true when present");
      }
      break;
    case "receipt":
      workspaceEventExactKeys(event, "workspace event", [...common, "receipt"]);
      validateWorkspaceReceipt(event.receipt, "workspace event.receipt");
      break;
    case "artifact":
      workspaceEventExactKeys(event, "workspace event", [...common, "artifact"]);
      validateWorkspaceArtifact(event.artifact, "workspace event.artifact");
      break;
    case "memory_write":
      workspaceEventExactKeys(event, "workspace event", [...common, "memoryWrite"]);
      validateWorkspaceMemoryWrite(event.memoryWrite, "workspace event.memoryWrite");
      break;
    case "cost":
      workspaceEventExactKeys(event, "workspace event", [...common, "costUsd", "tokens"]);
      workspaceEventNumber(event.costUsd, "workspace event.costUsd");
      workspaceEventInteger(event.tokens, "workspace event.tokens");
      break;
    case "approval_request":
      workspaceEventExactKeys(event, "workspace event", [...common, "approval"]);
      validateWorkspaceApproval(event.approval, "workspace event.approval");
      if (workspaceEventObject(event.approval, "workspace event.approval").conversationId !== conversationId) {
        throw new Error("workspace event.approval.conversationId must match the streamed conversation");
      }
      break;
    case "approval_resolved":
      workspaceEventExactKeys(event, "workspace event", [...common, "approvalId", "decision"]);
      workspaceEventString(event.approvalId, "workspace event.approvalId", true);
      if (event.decision !== "approve" && event.decision !== "deny") {
        throw new Error("workspace event.decision is invalid");
      }
      break;
    case "status":
      workspaceEventExactKeys(event, "workspace event", [...common, "status"]);
      if (!("active waiting_approval done error canceled".split(" ") as readonly unknown[]).includes(event.status)) {
        throw new Error("workspace event.status is invalid");
      }
      break;
    case "error":
      workspaceEventExactKeys(event, "workspace event", [...common, "message"]);
      workspaceEventString(event.message, "workspace event.message");
      break;
    case "done":
      workspaceEventExactKeys(event, "workspace event", common);
      break;
    default:
      throw new Error(`workspace event.type \"${type}\" is unsupported`);
  }
  return event as unknown as WorkspaceEvent;
}

function runStreamAbortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error("The workspace event stream was aborted");
  error.name = "AbortError";
  return error;
}

function runStreamIsAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function awaitWithRunStreamAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(runStreamAbortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(runStreamAbortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function runStreamValidationError(
  response: Response,
  path: string,
  message: string,
  body?: unknown
): OmegaResponseValidationError {
  return new OmegaResponseValidationError(
    `Omega API GET ${path} returned a malformed workspace event stream: ${message}`,
    body,
    "GET",
    path,
    extractRequestId(response, undefined),
    extractReceipt(response, undefined)
  );
}

async function runStreamApiError(response: Response, path: string): Promise<OmegaApiError> {
  const text = await response.text();
  let body: unknown = undefined;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  let message = `Omega API GET ${path} failed with HTTP ${response.status}`;
  if (isJsonObject(body) && typeof body.message === "string") {
    message = body.message;
  } else if (isJsonObject(body) && isJsonObject(body.error) && typeof body.error.message === "string") {
    message = body.error.message;
  }
  return new OmegaApiError(
    response.status,
    message,
    body,
    "GET",
    path,
    extractRequestId(response, body),
    extractReceipt(response, body)
  );
}

interface RunStreamSseFields {
  eventName?: string;
  id?: string;
  readonly data: string[];
  touched: boolean;
}

function parseRunStreamSseFrame(
  fields: RunStreamSseFields,
  response: Response,
  path: string,
  conversationId: string
): OmegaRunStreamFrame {
  const rawData = fields.data.join("\n");
  if (fields.eventName === undefined || fields.eventName.length === 0) {
    throw runStreamValidationError(response, path, "frame is missing an event field", rawData);
  }
  if (fields.data.length === 0) {
    throw runStreamValidationError(response, path, "frame is missing data", undefined);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    throw runStreamValidationError(response, path, "frame data is not valid JSON", rawData);
  }

  let event: WorkspaceEvent;
  try {
    event = validateWorkspaceEvent(parsed, conversationId);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw runStreamValidationError(response, path, detail, parsed);
  }
  if (fields.eventName !== event.type) {
    throw runStreamValidationError(response, path, "SSE event name must match data.type", parsed);
  }

  if (event.type === "message_delta" || event.type === "activity_output") {
    if (fields.id !== undefined) {
      throw runStreamValidationError(response, path, "ephemeral frames must not carry an id", parsed);
    }
    return { event };
  }
  if (fields.id === undefined || !/^(0|[1-9][0-9]*)$/u.test(fields.id)) {
    throw runStreamValidationError(response, path, "durable frame id must be a canonical non-negative integer", parsed);
  }
  const id = Number(fields.id);
  if (!Number.isSafeInteger(id) || id !== event.seq) {
    throw runStreamValidationError(response, path, "durable frame id must equal data.seq", parsed);
  }
  return { id, event: event as OmegaRunStreamDurableEvent };
}

async function* iterateRunStreamResponse(
  request: () => Promise<Response>,
  path: string,
  conversationId: string,
  signal?: AbortSignal
): AsyncGenerator<OmegaRunStreamFrame, void, unknown> {
  const response = await awaitWithRunStreamAbort(request(), signal);
  if (!response.ok) throw await runStreamApiError(response, path);
  if (response.status !== 200) {
    throw runStreamValidationError(response, path, "HTTP status must be 200");
  }
  if (response.body === null) {
    throw runStreamValidationError(response, path, "response body is missing");
  }
  if (signal !== undefined && runStreamIsAborted(signal)) throw runStreamAbortReason(signal);

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let textBuffer = "";
  let fields: RunStreamSseFields = { data: [], touched: false };
  let finished = false;
  let abortPromise: Promise<never> | undefined;
  let onAbort: (() => void) | undefined;

  const resetFields = (): void => {
    fields = { data: [], touched: false };
  };
  const dispatch = (): OmegaRunStreamFrame | undefined => {
    if (!fields.touched) return undefined;
    const completed = fields;
    resetFields();
    return parseRunStreamSseFrame(completed, response, path, conversationId);
  };
  const processLine = (rawLine: string): OmegaRunStreamFrame | undefined => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) return dispatch();
    if (line.startsWith(":")) return undefined;
    fields.touched = true;
    const colon = line.indexOf(":");
    const name = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (name === "data") fields.data.push(value);
    else if (name === "event") fields.eventName = value;
    else if (name === "id") fields.id = value;
    return undefined;
  };
  const drainLines = (final: boolean): OmegaRunStreamFrame[] => {
    const frames: OmegaRunStreamFrame[] = [];
    for (;;) {
      const newline = textBuffer.indexOf("\n");
      if (newline < 0) break;
      const frame = processLine(textBuffer.slice(0, newline));
      textBuffer = textBuffer.slice(newline + 1);
      if (frame !== undefined) frames.push(frame);
    }
    if (final && textBuffer.length > 0) {
      const frame = processLine(textBuffer);
      textBuffer = "";
      if (frame !== undefined) frames.push(frame);
    }
    if (final) {
      const frame = dispatch();
      if (frame !== undefined) frames.push(frame);
    }
    return frames;
  };

  if (signal !== undefined) {
    abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        const reason = runStreamAbortReason(signal);
        reject(reason);
        void reader.cancel(reason).catch(() => undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  try {
    for (;;) {
      const read = reader.read();
      const result = abortPromise === undefined ? await read : await Promise.race([read, abortPromise]);
      if (result.done) {
        if (signal !== undefined && runStreamIsAborted(signal)) throw runStreamAbortReason(signal);
        finished = true;
        try {
          textBuffer += decoder.decode();
        } catch {
          throw runStreamValidationError(response, path, "stream ended with invalid UTF-8");
        }
        for (const frame of drainLines(true)) yield frame;
        return;
      }
      try {
        textBuffer += decoder.decode(result.value, { stream: true });
      } catch {
        throw runStreamValidationError(response, path, "frame bytes are not valid UTF-8");
      }
      for (const frame of drainLines(false)) yield frame;
    }
  } finally {
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    if (!finished) {
      try {
        await reader.cancel();
      } catch {
        // Preserve the parser/abort error that caused teardown.
      }
    }
    reader.releaseLock();
  }
}

/** Durable runs / conversations — the managed agent run surface (`/workspace/conversations`). */
export class OmegaRunsResource {
  constructor(private readonly t: OmegaTransport) {}
  create<T = OmegaWorkspaceCreateConversationResponse>(
    body: OmegaWorkspaceCreateConversationRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: "/workspace/conversations",
      body,
      ...requestOverrides(options),
      // Creation may dispatch work before its response is lost; keep that outcome explicit for reconciliation.
      maxRetries: 0
    });
  }
  list<T = OmegaWorkspaceConversationListResponse>(query?: OmegaRequestInit["query"]): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: "/workspace/conversations", ...(query ? { query } : {}) });
  }
  get<T = OmegaWorkspaceConversationDetailResponse>(conversationId: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/workspace/conversations/${seg(conversationId)}` });
  }
  /** Open one raw server-sent-events response. The legacy `AbortSignal` argument remains supported. */
  stream(conversationId: string, signal?: AbortSignal): Promise<Response>;
  stream(conversationId: string, options?: OmegaRunStreamOptions): Promise<Response>;
  stream(
    conversationId: string,
    signalOrOptions?: AbortSignal | OmegaRunStreamOptions
  ): Promise<Response> {
    const options = normalizeRunStreamOptions(signalOrOptions);
    return this.t.requestRaw({
      method: "GET",
      path: `/workspace/conversations/${seg(conversationId)}/events`,
      accept: "text/event-stream",
      ...(options.after !== undefined ? { headers: { [LAST_EVENT_ID_HEADER]: String(options.after) } } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      maxRetries: 0
    });
  }
  /** Non-route helper over `stream`: parse one response into strict typed frames without reconnecting. */
  readonly streamEvents = (
    conversationId: string,
    options: OmegaRunStreamOptions = {}
  ): AsyncIterable<OmegaRunStreamFrame> => {
    const normalized = normalizeRunStreamOptions(options);
    const path = `/workspace/conversations/${seg(conversationId)}/events`;
    return iterateRunStreamResponse(
      () => this.stream(conversationId, normalized),
      path,
      conversationId,
      normalized.signal
    );
  };
  steer<T = OmegaWorkspaceFollowUpResponse>(
    conversationId: string,
    body: OmegaWorkspaceFollowUpRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: `/workspace/conversations/${seg(conversationId)}/messages`,
      body,
      ...requestOverrides(options)
    });
  }
  controlStatus<T = OmegaJsonValue>(conversationId: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/workspace/conversations/${seg(conversationId)}/control-status` });
  }
  cancel<T = OmegaJsonValue>(conversationId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control(conversationId, "cancel", undefined, options);
  }
  /**
   * Interrupt this run's own work WITHOUT destroying it, so `continueRun` can pick it up.
   *
   * Task-scoped, unlike {@link pause}, which forwards to the shared kernel process a run is bound to
   * and can suspend unrelated conversations on the same box. Served by the hosted daemon's
   * task-scoped interrupt route.
   */
  interrupt<T = OmegaJsonValue>(conversationId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control(conversationId, "interrupt", undefined, options);
  }
  /**
   * Re-drive the interrupted run, keeping the work it already completed: committed turns come back
   * from the transcript checkpoint and journaled tool calls are replayed rather than re-fired.
   *
   * Named `continueRun` because `continue` is a reserved word. Refused 409 `not_resumable` when there
   * is no parked task — it never silently restarts the goal.
   */
  continueRun<T = OmegaJsonValue>(conversationId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control(conversationId, "continue", undefined, options);
  }
  pause<T = OmegaJsonValue>(conversationId: string, body?: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control(conversationId, "pause", body, options);
  }
  resume<T = OmegaJsonValue>(conversationId: string, body?: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control(conversationId, "resume", body, options);
  }
  stop<T = OmegaJsonValue>(conversationId: string, body?: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control(conversationId, "stop", body, options);
  }
  kill<T = OmegaJsonValue>(conversationId: string, body?: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control(conversationId, "kill", body, options);
  }
  retry<T = OmegaJsonValue>(conversationId: string, body?: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#control(conversationId, "retry", body, options);
  }
  taskTree<T = OmegaRunTaskTreeSnapshot>(conversationId: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/workspace/conversations/${seg(conversationId)}/tree` });
  }
  proofPack<T = OmegaProofPack>(conversationId: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/workspace/conversations/${seg(conversationId)}/proof-pack` });
  }
  evidence<T = OmegaRunEvidenceManifest>(conversationId: string): OmegaApiPromise<T> {
    return this.t.request({
      method: "GET",
      path: `/workspace/conversations/${seg(conversationId)}/evidence`,
      validateResponse: validateRunEvidenceModelRoutingReceipts
    });
  }
  browserSession<T = OmegaBrowserSessionResponse>(
    conversationId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: conversationBrowserPath(conversationId, "session"),
      ...requestOverrides(options)
    });
  }
  browserActions<T = OmegaBrowserActionsResponse>(
    conversationId: string,
    query: OmegaBrowserActionsQuery = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: conversationBrowserPath(conversationId, "actions"),
      query: {
        ...(query.since !== undefined ? { since: query.since } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {})
      },
      ...requestOverrides(options)
    });
  }
  browserCapture<T = OmegaBrowserCaptureResponse>(
    conversationId: string,
    sha: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: conversationBrowserPath(conversationId, `captures/${seg(sha)}`),
      ...requestOverrides(options)
    });
  }
  nativeBrowserEvidence<T = OmegaJsonValue>(
    conversationId: string,
    runId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: conversationBrowserPath(conversationId, "native-evidence"),
      query: { runId },
      ...requestOverrides(options)
    });
  }
  mintBrowserStreamToken<T = OmegaBrowserStreamTokenResponse>(
    conversationId: string,
    body: OmegaConversationBrowserStreamTokenRequest = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: conversationBrowserPath(conversationId, "stream-token"),
      body: {
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(body.refresh !== undefined ? { refresh: body.refresh } : {})
      },
      ...requestOverrides(options)
    });
  }
  #control<T = OmegaJsonValue>(
    conversationId: string,
    verb: string,
    body?: unknown,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: `/workspace/conversations/${seg(conversationId)}/${verb}`,
      ...(body !== undefined ? { body } : {}),
      ...requestOverrides(options)
    });
  }
}

export type OmegaAgentSchemaVersion = "omega-os-agents/v1";
export type OmegaAgentSource = "file" | "api";
export type OmegaAgentStatus = "registered" | "deployed" | "paused" | "error";

export interface OmegaAgentSummary {
  readonly name: string;
  readonly description: string;
  readonly source: OmegaAgentSource;
  readonly status: OmegaAgentStatus;
  readonly processStatus?: string;
  readonly error?: string;
}

export interface OmegaAgentRunCreateResponse {
  readonly schemaVersion: OmegaAgentSchemaVersion;
  readonly generatedAt: string;
  readonly agent: OmegaAgentSummary;
  readonly run: OmegaWorkspaceConversation;
  readonly firstMessage?: OmegaWorkspaceMessage;
}

export interface OmegaAgentRunsResponse {
  readonly schemaVersion: OmegaAgentSchemaVersion;
  readonly generatedAt: string;
  readonly agent: OmegaAgentSummary;
  readonly runs: readonly OmegaWorkspaceConversation[];
  readonly nextCursor?: string;
}

export interface OmegaAgentRunDetailResponse {
  readonly schemaVersion: OmegaAgentSchemaVersion;
  readonly generatedAt: string;
  readonly agent: OmegaAgentSummary;
  readonly run: OmegaWorkspaceConversation;
  readonly messages: readonly OmegaWorkspaceMessage[];
  readonly receipts: readonly OmegaWorkspaceReceipt[];
  readonly artifacts: readonly OmegaWorkspaceArtifact[];
  readonly memoryWrites: readonly OmegaWorkspaceMemoryWrite[];
  readonly pendingApproval?: OmegaWorkspaceApprovalRequest;
  readonly boundProcessId?: string;
}

export interface OmegaManagedModelRoutingRate {
  readonly providerId: string;
  readonly inputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
}

export interface OmegaManagedModelRoutingHardLimits {
  readonly maxRunTokens: true;
  readonly maxRunCostUsd: true;
  readonly maxTokens: number;
  readonly maxCostUsd: number;
  readonly perTask: { readonly maxWallMs: number };
  readonly honorsMaxOutputTokens: true;
  readonly hardInputEstimator: { readonly identity: string; readonly providerId: string };
  readonly deadlineAbort: {
    readonly enforced: true;
    readonly deadlineOrigin: "task_created_at";
    readonly abortsInFlight: true;
    readonly terminalStatus: "failed";
    readonly failureCode: "budget_exceeded";
    readonly retriesAfterDeadline: false;
  };
}

export interface OmegaManagedEffectiveModelRouting {
  readonly schemaVersion: "omega-managed-model-routing/v2";
  readonly source: "daemon_runtime";
  readonly live: true;
  readonly backend: string;
  readonly provider: string;
  readonly model: string;
  readonly providerId: string;
  readonly agentId: string;
  readonly processId: string;
  readonly deploymentVersion: number;
  readonly hardLimits: OmegaManagedModelRoutingHardLimits;
  readonly priceTable: { readonly sha256: string; readonly rates: readonly OmegaManagedModelRoutingRate[] };
}

/** Durable task-scoped v2 model-routing receipt sealed by the daemon. */
export interface OmegaManagedModelRoutingReceipt extends OmegaManagedEffectiveModelRouting {
  readonly taskId: string;
  readonly integrity: OmegaRunEvidenceIntegrity;
}

/** One run/task/agent lineage wrapper around a strict v2 routing receipt. */
export interface OmegaRunEvidenceModelRoutingReceipt {
  readonly runId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly receipt: OmegaManagedModelRoutingReceipt;
}

export interface OmegaAgentDeploymentEntry {
  readonly action: "deployed" | "undeployed" | "rolled_back";
  readonly agentId: string;
  readonly processId: string;
  readonly version: number;
  readonly at: string;
  readonly active: boolean;
  readonly rollbackId?: string;
  readonly fromProcessId?: string;
  readonly fromVersion?: number;
  readonly actor?: string;
  readonly reason?: string;
  readonly processStatus?: string;
  readonly spend?: Readonly<Record<string, OmegaJsonValue>>;
  readonly budget?: Readonly<Record<string, OmegaJsonValue>>;
  /** Present only for the active deployment when daemon-runtime routing is fully hard-enforced. */
  readonly effectiveModelRouting?: OmegaManagedEffectiveModelRouting;
}

export interface OmegaAgentDeploymentsResponse {
  readonly schemaVersion: OmegaAgentSchemaVersion;
  readonly generatedAt: string;
  readonly agent: OmegaAgentSummary;
  readonly deployments: readonly OmegaAgentDeploymentEntry[];
}

export interface OmegaAgentDeploymentRollbackRequest {
  readonly expectedDeploymentVersion: number;
  readonly expectedProcessId: string;
  readonly reason: string;
}

export interface OmegaAgentDeploymentRollbackReceipt {
  readonly protocol: "omega-managed-deployment-rollback/v1";
  readonly rollbackId: string;
  readonly agentId: string;
  readonly status: "completed";
  readonly source: { readonly version: number; readonly processId: string };
  readonly target: { readonly version: number; readonly processId: string };
  readonly actor: string;
  readonly reason: string;
  readonly requestedAt: string;
  readonly completedAt: string;
}

export type OmegaAgentDeploymentRollbackStatus = "requested" | "switched" | "completed" | "failed";

export interface OmegaAgentDeploymentRollbackFailure {
  readonly code: string;
  readonly message: string;
  readonly failedAt: string;
}

export interface OmegaAgentDeploymentRollbackOperation {
  readonly protocol: "omega-managed-deployment-rollback-operation/v1";
  readonly rollbackId: string;
  readonly agentId: string;
  readonly status: OmegaAgentDeploymentRollbackStatus;
  readonly source: { readonly version: number; readonly processId: string };
  readonly target: { readonly version: number; readonly processId: string };
  readonly actor: string;
  readonly reason: string;
  readonly requestedAt: string;
  readonly switchedAt?: string;
  readonly completedAt?: string;
  readonly receipt?: OmegaAgentDeploymentRollbackReceipt;
  readonly failure?: OmegaAgentDeploymentRollbackFailure;
}

export interface OmegaAgentDeploymentRollbackListQuery {
  readonly limit?: number;
}

export interface OmegaAgentDeploymentRollbacksResponse {
  readonly schemaVersion: OmegaAgentSchemaVersion;
  readonly generatedAt: string;
  readonly agent: OmegaAgentSummary;
  readonly rollbacks: readonly OmegaAgentDeploymentRollbackOperation[];
}

export interface OmegaAgentDeploymentRollbackOperationResponse {
  readonly schemaVersion: OmegaAgentSchemaVersion;
  readonly generatedAt: string;
  readonly agent: OmegaAgentSummary;
  readonly rollback: OmegaAgentDeploymentRollbackOperation;
}

export interface OmegaAgentDeploymentRollbackResponse {
  readonly schemaVersion: OmegaAgentSchemaVersion;
  readonly generatedAt: string;
  readonly agent: OmegaAgentSummary;
  readonly rollback: OmegaAgentDeploymentRollbackReceipt;
}

export type OmegaRequiredIdempotencyOptions = Omit<OmegaRequestOptions, "idempotencyKey"> & {
  readonly idempotencyKey: string;
};

export interface OmegaAgentActionResponse extends OmegaAgentSummary {
  readonly schemaVersion: OmegaAgentSchemaVersion;
  readonly generatedAt: string;
  /** True when a deploy POST response was lost/5xx, then reconciled by reading deployed server truth. */
  readonly deployReconciled?: true;
  /** Concise reason for a reconciled deploy response. */
  readonly reconciliationReason?: "lost_response_reconciled";
}

function invalidAgentResponse(message: string): never {
  throw new Error(message);
}

function agentObject(value: unknown, label: string): Record<string, unknown> {
  if (!isJsonObject(value)) invalidAgentResponse(`${label} must be an object`);
  return value;
}

function agentExactKeys(value: Record<string, unknown>, label: string, allowed: readonly string[]): void {
  const allowedKeys = new Set(allowed);
  const unexpected = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unexpected !== undefined) {
    invalidAgentResponse(`${label}.${unexpected} is not part of the public contract`);
  }
}

function agentString(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    invalidAgentResponse(`${label} must be ${allowEmpty ? "a string" : "a non-empty string"}`);
  }
  return value as string;
}

/** Match the daemon's canonical routing-identity bounds before accepting a hash-bearing route receipt. */
function routingAgentString(value: unknown, label: string): string {
  const text = agentString(value, label);
  if (
    text !== text.trim() ||
    new TextEncoder().encode(text).byteLength > 512 ||
    /[\u0000-\u001f\u007f]/u.test(text)
  ) {
    invalidAgentResponse(`${label} must be canonical routing text`);
  }
  return text;
}

function agentTimestamp(value: unknown, label: string): void {
  const timestamp = agentString(value, label);
  if (!Number.isFinite(Date.parse(timestamp))) invalidAgentResponse(`${label} must be a timestamp`);
}

function validateAgentSummary(value: unknown, label: string): void {
  const agent = agentObject(value, label);
  agentString(agent.name, `${label}.name`);
  agentString(agent.description, `${label}.description`, true);
  if (agent.source !== "file" && agent.source !== "api") invalidAgentResponse(`${label}.source is invalid`);
  if (!(agent.status === "registered" || agent.status === "deployed" || agent.status === "paused" || agent.status === "error")) {
    invalidAgentResponse(`${label}.status is invalid`);
  }
  if (agent.processStatus !== undefined) agentString(agent.processStatus, `${label}.processStatus`);
  if (agent.error !== undefined) agentString(agent.error, `${label}.error`);
}

function validateAgentSuccessEnvelope(value: unknown, label: string): Record<string, unknown> {
  const response = agentObject(value, label);
  if (response.schemaVersion !== "omega-os-agents/v1") {
    invalidAgentResponse(`${label}.schemaVersion is unsupported`);
  }
  agentTimestamp(response.generatedAt, `${label}.generatedAt`);
  return response;
}

async function validateAgentDeployment(value: unknown, label: string): Promise<void> {
  const deployment = agentObject(value, label);
  if (deployment.action !== "deployed" && deployment.action !== "undeployed" && deployment.action !== "rolled_back") {
    invalidAgentResponse(`${label}.action is invalid`);
  }
  agentString(deployment.agentId, `${label}.agentId`);
  agentString(deployment.processId, `${label}.processId`);
  if (!Number.isSafeInteger(deployment.version) || (deployment.version as number) < 1) {
    invalidAgentResponse(`${label}.version must be an integer >= 1`);
  }
  agentTimestamp(deployment.at, `${label}.at`);
  if (typeof deployment.active !== "boolean") invalidAgentResponse(`${label}.active must be a boolean`);
  if (deployment.rollbackId !== undefined) agentString(deployment.rollbackId, `${label}.rollbackId`);
  if (deployment.fromProcessId !== undefined) agentString(deployment.fromProcessId, `${label}.fromProcessId`);
  if (deployment.fromVersion !== undefined && (!Number.isSafeInteger(deployment.fromVersion) || (deployment.fromVersion as number) < 1)) {
    invalidAgentResponse(`${label}.fromVersion must be an integer >= 1`);
  }
  if (deployment.actor !== undefined) agentString(deployment.actor, `${label}.actor`);
  if (deployment.reason !== undefined) agentString(deployment.reason, `${label}.reason`);
  if (
    deployment.action === "rolled_back" &&
    (deployment.rollbackId === undefined || deployment.fromProcessId === undefined || deployment.fromVersion === undefined ||
      deployment.actor === undefined || deployment.reason === undefined)
  ) {
    invalidAgentResponse(`${label} is missing rollback lineage fields`);
  }
  if (deployment.processStatus !== undefined) agentString(deployment.processStatus, `${label}.processStatus`);
  if (deployment.spend !== undefined) agentObject(deployment.spend, `${label}.spend`);
  if (deployment.budget !== undefined) agentObject(deployment.budget, `${label}.budget`);
  if (deployment.effectiveModelRouting !== undefined) {
    if (deployment.active !== true) invalidAgentResponse(`${label}.effectiveModelRouting requires an active deployment`);
    await validateManagedEffectiveModelRouting(deployment.effectiveModelRouting, `${label}.effectiveModelRouting`, {
      agentId: deployment.agentId as string,
      processId: deployment.processId as string,
      deploymentVersion: deployment.version as number
    });
  }
}

async function validateManagedEffectiveModelRouting(
  value: unknown,
  label: string,
  expected: { readonly agentId: string; readonly processId: string; readonly deploymentVersion: number },
  additionalKeys: readonly string[] = []
): Promise<Record<string, unknown>> {
  const routing = agentObject(value, label);
  agentExactKeys(routing, label, [
    "schemaVersion", "source", "live", "backend", "provider", "model", "providerId", "agentId", "processId",
    "deploymentVersion", "hardLimits", "priceTable", ...additionalKeys
  ]);
  if (routing.schemaVersion !== "omega-managed-model-routing/v2") invalidAgentResponse(`${label}.schemaVersion is unsupported`);
  if (routing.source !== "daemon_runtime" || routing.live !== true) invalidAgentResponse(`${label} is not daemon-runtime live routing`);
  routingAgentString(routing.backend, `${label}.backend`);
  routingAgentString(routing.provider, `${label}.provider`);
  const model = routingAgentString(routing.model, `${label}.model`);
  const providerId = routingAgentString(routing.providerId, `${label}.providerId`);
  if (model === "canary" || routing.backend === "canary" || routing.provider === "canary") {
    invalidAgentResponse(`${label} must not use a canary route`);
  }
  if (routing.agentId !== expected.agentId || routing.processId !== expected.processId || routing.deploymentVersion !== expected.deploymentVersion) {
    invalidAgentResponse(`${label} does not bind the enclosing deployment`);
  }
  const hardLimits = agentObject(routing.hardLimits, `${label}.hardLimits`);
  agentExactKeys(hardLimits, `${label}.hardLimits`, [
    "maxRunTokens", "maxRunCostUsd", "maxTokens", "maxCostUsd", "perTask", "honorsMaxOutputTokens",
    "hardInputEstimator", "deadlineAbort"
  ]);
  if (hardLimits.maxRunTokens !== true || hardLimits.maxRunCostUsd !== true || hardLimits.honorsMaxOutputTokens !== true) {
    invalidAgentResponse(`${label}.hardLimits is not hard-enforced`);
  }
  positiveAgentInteger(hardLimits.maxTokens, `${label}.hardLimits.maxTokens`);
  positiveAgentNumber(hardLimits.maxCostUsd, `${label}.hardLimits.maxCostUsd`);
  const perTask = agentObject(hardLimits.perTask, `${label}.hardLimits.perTask`);
  agentExactKeys(perTask, `${label}.hardLimits.perTask`, ["maxWallMs"]);
  positiveAgentInteger(perTask.maxWallMs, `${label}.hardLimits.perTask.maxWallMs`, 2_147_483_647);
  const estimator = agentObject(hardLimits.hardInputEstimator, `${label}.hardLimits.hardInputEstimator`);
  agentExactKeys(estimator, `${label}.hardLimits.hardInputEstimator`, ["identity", "providerId"]);
  routingAgentString(estimator.identity, `${label}.hardLimits.hardInputEstimator.identity`);
  if (estimator.providerId !== providerId) invalidAgentResponse(`${label}.hardLimits.hardInputEstimator provider mismatch`);
  const deadline = agentObject(hardLimits.deadlineAbort, `${label}.hardLimits.deadlineAbort`);
  agentExactKeys(deadline, `${label}.hardLimits.deadlineAbort`, [
    "enforced", "deadlineOrigin", "abortsInFlight", "terminalStatus", "failureCode", "retriesAfterDeadline"
  ]);
  if (
    deadline.enforced !== true || deadline.deadlineOrigin !== "task_created_at" || deadline.abortsInFlight !== true ||
    deadline.terminalStatus !== "failed" || deadline.failureCode !== "budget_exceeded" || deadline.retriesAfterDeadline !== false
  ) invalidAgentResponse(`${label}.hardLimits.deadlineAbort is invalid`);
  const priceTable = agentObject(routing.priceTable, `${label}.priceTable`);
  agentExactKeys(priceTable, `${label}.priceTable`, ["sha256", "rates"]);
  if (typeof priceTable.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(priceTable.sha256)) {
    invalidAgentResponse(`${label}.priceTable.sha256 must be a sha256 hex digest`);
  }
  if (!Array.isArray(priceTable.rates) || priceTable.rates.length === 0) {
    invalidAgentResponse(`${label}.priceTable.rates must be non-empty`);
  }
  let physicalRate = false;
  let previousProviderId: string | undefined;
  const providerIds = new Set<string>();
  for (const [index, rate] of priceTable.rates.entries()) {
    const entry = agentObject(rate, `${label}.priceTable.rates[${index}]`);
    agentExactKeys(entry, `${label}.priceTable.rates[${index}]`, ["providerId", "inputPerMillionUsd", "outputPerMillionUsd"]);
    const rateProviderId = routingAgentString(entry.providerId, `${label}.priceTable.rates[${index}].providerId`);
    positiveAgentNumber(entry.inputPerMillionUsd, `${label}.priceTable.rates[${index}].inputPerMillionUsd`);
    positiveAgentNumber(entry.outputPerMillionUsd, `${label}.priceTable.rates[${index}].outputPerMillionUsd`);
    if (providerIds.has(rateProviderId)) {
      invalidAgentResponse(`${label}.priceTable.rates contains a duplicate providerId`);
    }
    if (previousProviderId !== undefined && compareCanonicalRoutingProviderIds(previousProviderId, rateProviderId) >= 0) {
      invalidAgentResponse(`${label}.priceTable.rates must be strictly sorted by providerId`);
    }
    providerIds.add(rateProviderId);
    previousProviderId = rateProviderId;
    physicalRate ||= rateProviderId === providerId;
  }
  if (!physicalRate) invalidAgentResponse(`${label}.priceTable.rates lacks the physical provider`);
  if (priceTable.sha256 !== await canonicalSha256(priceTable.rates, `${label}.priceTable.rates`)) {
    invalidAgentResponse(`${label}.priceTable.sha256 does not match the canonical rates`);
  }
  return routing;
}

function positiveAgentInteger(value: unknown, label: string, maximum?: number): void {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (maximum !== undefined && (value as number) > maximum)) {
    invalidAgentResponse(`${label} must be a positive integer${maximum !== undefined ? ` <= ${maximum}` : ""}`);
  }
}

function positiveAgentNumber(value: unknown, label: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    invalidAgentResponse(`${label} must be a positive number`);
  }
}

const validateAgentDeploymentsResponse = async (value: unknown): Promise<void> => {
  const response = validateAgentSuccessEnvelope(value, "agent deployments response");
  validateAgentSummary(response.agent, "agent deployments response.agent");
  if (!Array.isArray(response.deployments)) {
    invalidAgentResponse("agent deployments response.deployments must be an array");
  }
  for (const [index, deployment] of response.deployments.entries()) {
    await validateAgentDeployment(deployment, `agent deployments response.deployments[${index}]`);
  }
};

async function validateRunEvidenceModelRoutingReceipts(value: unknown): Promise<void> {
  const evidence = agentObject(value, "run evidence response");
  if (evidence.modelRoutingReceipts === undefined) return;
  if (evidence.schemaVersion !== "omega-run-evidence/v1") {
    invalidAgentResponse("run evidence response.schemaVersion is unsupported");
  }
  const runId = agentString(evidence.runId, "run evidence response.runId");
  const agentId = agentString(evidence.agentId, "run evidence response.agentId");
  if (!Array.isArray(evidence.tasks)) {
    invalidAgentResponse("run evidence response.tasks must be an array when routing receipts are present");
  }
  if (!Array.isArray(evidence.modelRoutingReceipts)) {
    invalidAgentResponse("run evidence response.modelRoutingReceipts must be an array");
  }
  if (evidence.modelRoutingReceipts.length === 0) {
    invalidAgentResponse("run evidence response.modelRoutingReceipts must be non-empty when present");
  }
  const tasks = new Map<string, Record<string, unknown>>();
  for (const [index, value] of evidence.tasks.entries()) {
    const task = agentObject(value, `run evidence response.tasks[${index}]`);
    const taskId = agentString(task.taskId, `run evidence response.tasks[${index}].taskId`);
    if (tasks.has(taskId)) invalidAgentResponse(`run evidence response.tasks contains duplicate taskId ${taskId}`);
    tasks.set(taskId, task);
  }
  const receiptTaskIds = new Set<string>();
  for (const [index, value] of evidence.modelRoutingReceipts.entries()) {
    const entry = agentObject(value, `run evidence response.modelRoutingReceipts[${index}]`);
    agentExactKeys(entry, `run evidence response.modelRoutingReceipts[${index}]`, ["runId", "taskId", "agentId", "receipt"]);
    const entryRunId = agentString(entry.runId, `run evidence response.modelRoutingReceipts[${index}].runId`);
    const taskId = agentString(entry.taskId, `run evidence response.modelRoutingReceipts[${index}].taskId`);
    const entryAgentId = agentString(entry.agentId, `run evidence response.modelRoutingReceipts[${index}].agentId`);
    if (entryRunId !== runId || entryAgentId !== agentId) {
      invalidAgentResponse(`run evidence response.modelRoutingReceipts[${index}] does not bind the enclosing run`);
    }
    if (receiptTaskIds.has(taskId)) {
      invalidAgentResponse(`run evidence response.modelRoutingReceipts contains duplicate taskId ${taskId}`);
    }
    receiptTaskIds.add(taskId);
    const task = tasks.get(taskId);
    if (task === undefined) {
      invalidAgentResponse(`run evidence response.modelRoutingReceipts[${index}] references an unknown task`);
    }
    const taskAgentId = agentString(task.agentId, `run evidence response.tasks[${taskId}].agentId`);
    const taskRunId = agentString(task.runId, `run evidence response.tasks[${taskId}].runId`);
    if (taskAgentId !== entryAgentId || taskRunId !== entryRunId) {
      invalidAgentResponse(`run evidence response.modelRoutingReceipts[${index}] does not bind its task lineage`);
    }
    if (!Number.isSafeInteger(task.deploymentVersion) || (task.deploymentVersion as number) < 1) {
      invalidAgentResponse(`run evidence response.tasks[${taskId}].deploymentVersion must be an integer >= 1`);
    }
    const deploymentProcessId = agentString(
      task.deploymentProcessId,
      `run evidence response.tasks[${taskId}].deploymentProcessId`
    );
    await validateManagedModelRoutingReceipt(
      entry.receipt,
      `run evidence response.modelRoutingReceipts[${index}].receipt`,
      {
        taskId,
        agentId: entryAgentId,
        processId: deploymentProcessId,
        deploymentVersion: task.deploymentVersion as number
      }
    );
  }
}

async function validateManagedModelRoutingReceipt(
  value: unknown,
  label: string,
  expected: {
    readonly taskId: string;
    readonly agentId: string;
    readonly processId: string;
    readonly deploymentVersion: number;
  }
): Promise<void> {
  const receipt = await validateManagedEffectiveModelRouting(value, label, expected, ["taskId", "integrity"]);
  if (receipt.taskId !== expected.taskId) {
    invalidAgentResponse(`${label}.taskId does not bind the enclosing task`);
  }
  const integrity = agentObject(receipt.integrity, `${label}.integrity`);
  agentExactKeys(integrity, `${label}.integrity`, ["algorithm", "hash"]);
  if (integrity.algorithm !== "sha256" || typeof integrity.hash !== "string" || !/^[a-f0-9]{64}$/.test(integrity.hash)) {
    invalidAgentResponse(`${label}.integrity must be a sha256 digest`);
  }
  const { integrity: _integrity, ...body } = receipt;
  if (integrity.hash !== await canonicalSha256(body, label)) {
    invalidAgentResponse(`${label}.integrity.hash does not match the canonical receipt`);
  }
}

async function canonicalSha256(value: unknown, label: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) {
    invalidAgentResponse(`${label} cannot be verified because Web Crypto is unavailable`);
  }
  const json = JSON.stringify(canonicalizeRoutingValue(value));
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(json));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function canonicalizeRoutingValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeRoutingValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).sort().map((key) => [key, canonicalizeRoutingValue(record[key])])
    );
  }
  return value;
}

/** Keep receipt validation independent of browser/Node locale settings. */
function compareCanonicalRoutingProviderIds(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

const validateAgentActionResponse = (value: unknown): void => {
  const response = validateAgentSuccessEnvelope(value, "agent action response");
  validateAgentSummary(response, "agent action response");
};

function validateDeploymentPin(value: unknown, label: string): Record<string, unknown> {
  const pin = agentObject(value, label);
  agentExactKeys(pin, label, ["version", "processId"]);
  if (!Number.isSafeInteger(pin.version) || (pin.version as number) < 1) {
    invalidAgentResponse(`${label}.version must be an integer >= 1`);
  }
  agentString(pin.processId, `${label}.processId`);
  return pin;
}

function validateDeploymentRollbackReceipt(value: unknown, label: string): Record<string, unknown> {
  const rollback = agentObject(value, label);
  agentExactKeys(rollback, label, [
    "protocol",
    "rollbackId",
    "agentId",
    "status",
    "source",
    "target",
    "actor",
    "reason",
    "requestedAt",
    "completedAt"
  ]);
  if (rollback.protocol !== "omega-managed-deployment-rollback/v1") {
    invalidAgentResponse(`${label}.protocol is unsupported`);
  }
  agentString(rollback.rollbackId, `${label}.rollbackId`);
  agentString(rollback.agentId, `${label}.agentId`);
  if (rollback.status !== "completed") invalidAgentResponse(`${label}.status is invalid`);
  const source = validateDeploymentPin(rollback.source, `${label}.source`);
  const target = validateDeploymentPin(rollback.target, `${label}.target`);
  agentString(rollback.actor, `${label}.actor`);
  agentString(rollback.reason, `${label}.reason`);
  agentTimestamp(rollback.requestedAt, `${label}.requestedAt`);
  agentTimestamp(rollback.completedAt, `${label}.completedAt`);
  if (Date.parse(rollback.completedAt as string) < Date.parse(rollback.requestedAt as string)) {
    invalidAgentResponse(`${label} completes before it was requested`);
  }
  if ((target.processId as string) === (source.processId as string)) {
    invalidAgentResponse(`${label} reuses the source process as its target`);
  }
  return rollback;
}

function validateDeploymentRollbackOperation(
  value: unknown,
  label: string,
  expectedAgentName: string,
  expectedRollbackId?: string
): Record<string, unknown> {
  const operation = agentObject(value, label);
  agentExactKeys(operation, label, [
    "protocol",
    "rollbackId",
    "agentId",
    "status",
    "source",
    "target",
    "actor",
    "reason",
    "requestedAt",
    "switchedAt",
    "completedAt",
    "receipt",
    "failure"
  ]);
  if (operation.protocol !== "omega-managed-deployment-rollback-operation/v1") {
    invalidAgentResponse(`${label}.protocol is unsupported`);
  }
  agentString(operation.rollbackId, `${label}.rollbackId`);
  agentString(operation.agentId, `${label}.agentId`);
  if (
    operation.status !== "requested" &&
    operation.status !== "switched" &&
    operation.status !== "completed" &&
    operation.status !== "failed"
  ) {
    invalidAgentResponse(`${label}.status is invalid`);
  }
  const source = validateDeploymentPin(operation.source, `${label}.source`);
  const target = validateDeploymentPin(operation.target, `${label}.target`);
  agentString(operation.actor, `${label}.actor`);
  agentString(operation.reason, `${label}.reason`);
  agentTimestamp(operation.requestedAt, `${label}.requestedAt`);
  if (operation.switchedAt !== undefined) agentTimestamp(operation.switchedAt, `${label}.switchedAt`);
  if (operation.completedAt !== undefined) agentTimestamp(operation.completedAt, `${label}.completedAt`);
  if (
    operation.agentId !== expectedAgentName ||
    (expectedRollbackId !== undefined && operation.rollbackId !== expectedRollbackId)
  ) {
    invalidAgentResponse(`${label} does not match the requested agent and rollback id`);
  }
  if ((target.processId as string) === (source.processId as string)) {
    invalidAgentResponse(`${label} reuses the source process as its target`);
  }
  if ((target.version as number) >= (source.version as number)) {
    invalidAgentResponse(`${label}.target.version must be lower than source.version`);
  }
  const requestedMs = Date.parse(operation.requestedAt as string);
  if (operation.switchedAt !== undefined && Date.parse(operation.switchedAt as string) < requestedMs) {
    invalidAgentResponse(`${label} switched before it was requested`);
  }
  if (
    operation.completedAt !== undefined &&
    Date.parse(operation.completedAt as string) < Date.parse((operation.switchedAt ?? operation.requestedAt) as string)
  ) {
    invalidAgentResponse(`${label} completed before its preceding state`);
  }

  if (operation.status === "requested") {
    if (operation.switchedAt !== undefined || operation.completedAt !== undefined || operation.receipt !== undefined || operation.failure !== undefined) {
      invalidAgentResponse(`${label} has fields that are invalid for requested status`);
    }
  } else if (operation.status === "switched") {
    if (operation.switchedAt === undefined || operation.completedAt !== undefined || operation.receipt !== undefined || operation.failure !== undefined) {
      invalidAgentResponse(`${label} has fields that are invalid for switched status`);
    }
  } else if (operation.status === "completed") {
    if (operation.switchedAt === undefined || operation.completedAt === undefined || operation.receipt === undefined || operation.failure !== undefined) {
      invalidAgentResponse(`${label} is missing completed status fields`);
    }
    const receipt = validateDeploymentRollbackReceipt(operation.receipt, `${label}.receipt`);
    const receiptSource = agentObject(receipt.source, `${label}.receipt.source`);
    const receiptTarget = agentObject(receipt.target, `${label}.receipt.target`);
    if (
      receipt.rollbackId !== operation.rollbackId ||
      receipt.agentId !== operation.agentId ||
      receipt.actor !== operation.actor ||
      receipt.reason !== operation.reason ||
      receipt.requestedAt !== operation.requestedAt ||
      receipt.completedAt !== operation.completedAt ||
      receiptSource.version !== source.version ||
      receiptSource.processId !== source.processId ||
      receiptTarget.version !== target.version ||
      receiptTarget.processId !== target.processId
    ) {
      invalidAgentResponse(`${label}.receipt does not match its operation`);
    }
  } else {
    if (
      operation.switchedAt !== undefined ||
      operation.completedAt !== undefined ||
      operation.receipt !== undefined ||
      operation.failure === undefined
    ) {
      invalidAgentResponse(`${label} has fields that are invalid for failed status`);
    }
    const failure = agentObject(operation.failure, `${label}.failure`);
    agentExactKeys(failure, `${label}.failure`, ["code", "message", "failedAt"]);
    agentString(failure.code, `${label}.failure.code`);
    agentString(failure.message, `${label}.failure.message`);
    agentTimestamp(failure.failedAt, `${label}.failure.failedAt`);
    if (Date.parse(failure.failedAt as string) < requestedMs) {
      invalidAgentResponse(`${label}.failure predates the request`);
    }
  }
  return operation;
}

const validateAgentDeploymentRollbackResponse = (
  value: unknown,
  expected?: {
    readonly agentName: string;
    readonly targetVersion: number;
    readonly sourceVersion: number;
    readonly sourceProcessId: string;
  }
): void => {
  const label = "agent deployment rollback response";
  const response = validateAgentSuccessEnvelope(value, label);
  agentExactKeys(response, label, ["schemaVersion", "generatedAt", "agent", "rollback"]);
  validateAgentSummary(response.agent, `${label}.agent`);
  const agent = agentObject(response.agent, `${label}.agent`);
  const rollback = validateDeploymentRollbackReceipt(response.rollback, `${label}.rollback`);
  const source = agentObject(rollback.source, `${label}.rollback.source`);
  const target = agentObject(rollback.target, `${label}.rollback.target`);
  if (
    expected !== undefined &&
    (
      agent.name !== expected.agentName ||
      rollback.agentId !== expected.agentName ||
      source.version !== expected.sourceVersion ||
      source.processId !== expected.sourceProcessId ||
      target.version !== expected.targetVersion
    )
  ) {
    invalidAgentResponse("agent deployment rollback response does not match the requested agent and deployment pins");
  }
};

function validateAgentDeploymentRollbacksResponse(value: unknown, expectedAgentName: string): void {
  const label = "agent deployment rollbacks response";
  const response = validateAgentSuccessEnvelope(value, label);
  agentExactKeys(response, label, ["schemaVersion", "generatedAt", "agent", "rollbacks"]);
  validateAgentSummary(response.agent, `${label}.agent`);
  const agent = agentObject(response.agent, `${label}.agent`);
  agentExactKeys(agent, `${label}.agent`, ["name", "description", "source", "status", "processStatus", "error"]);
  if (agent.name !== expectedAgentName) invalidAgentResponse(`${label}.agent does not match the requested agent`);
  if (!Array.isArray(response.rollbacks)) invalidAgentResponse(`${label}.rollbacks must be an array`);
  if (response.rollbacks.length > 1_000) invalidAgentResponse(`${label}.rollbacks exceeds the public maximum`);
  const ids = new Set<string>();
  let previousRequestedAt = Number.POSITIVE_INFINITY;
  for (const [index, value] of response.rollbacks.entries()) {
    const operation = validateDeploymentRollbackOperation(
      value,
      `${label}.rollbacks[${index}]`,
      expectedAgentName
    );
    if (ids.has(operation.rollbackId as string)) invalidAgentResponse(`${label}.rollbacks contains duplicate rollback ids`);
    ids.add(operation.rollbackId as string);
    const requestedAt = Date.parse(operation.requestedAt as string);
    if (requestedAt > previousRequestedAt) invalidAgentResponse(`${label}.rollbacks must be newest first`);
    previousRequestedAt = requestedAt;
  }
}

function validateAgentDeploymentRollbackOperationResponse(
  value: unknown,
  expectedAgentName: string,
  expectedRollbackId: string
): void {
  const label = "agent deployment rollback operation response";
  const response = validateAgentSuccessEnvelope(value, label);
  agentExactKeys(response, label, ["schemaVersion", "generatedAt", "agent", "rollback"]);
  validateAgentSummary(response.agent, `${label}.agent`);
  const agent = agentObject(response.agent, `${label}.agent`);
  agentExactKeys(agent, `${label}.agent`, ["name", "description", "source", "status", "processStatus", "error"]);
  if (agent.name !== expectedAgentName) invalidAgentResponse(`${label}.agent does not match the requested agent`);
  validateDeploymentRollbackOperation(response.rollback, `${label}.rollback`, expectedAgentName, expectedRollbackId);
}

function deploymentRollbackListQuery(
  query?: OmegaAgentDeploymentRollbackListQuery
): OmegaRequestInit["query"] | undefined {
  if (query === undefined) return undefined;
  if (!isJsonObject(query)) throw new TypeError("Omega agents.deploymentRollbacks query must be an object");
  agentExactKeys(query, "agents.deploymentRollbacks query", ["limit"]);
  if (query.limit === undefined) return undefined;
  if (!Number.isSafeInteger(query.limit) || (query.limit as number) < 1 || (query.limit as number) > 1_000) {
    throw new TypeError("Omega agents.deploymentRollbacks query.limit must be an integer from 1 to 1000");
  }
  return { limit: query.limit as number };
}

function isDeployedAgentActionResponse(value: unknown): value is OmegaAgentActionResponse {
  try {
    validateAgentActionResponse(value);
    return agentObject(value, "agent action response").status === "deployed";
  } catch {
    return false;
  }
}

/** Managed agents (`/os/agents`) — definition CRUD, lifecycle, capabilities, revisions, and deployment lineage. */
export class OmegaAgentsResource {
  constructor(private readonly t: OmegaTransport) {}
  list<T = OmegaJsonValue>(query?: OmegaRequestInit["query"]): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: "/os/agents", ...(query ? { query } : {}) });
  }
  create<T = OmegaJsonValue>(body: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: "/os/agents",
      body,
      ...requestOverrides(options),
      maxRetries: 0
    });
  }
  get<T = OmegaJsonValue>(agentName: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/agents/${seg(agentName)}` });
  }
  save<T = OmegaJsonValue>(agentName: string, body: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "PUT",
      path: `/os/agents/${seg(agentName)}`,
      body,
      ...requestOverrides(options),
      maxRetries: 0
    });
  }
  deploy<T = OmegaAgentActionResponse>(agentName: string, body?: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    const path = `/os/agents/${seg(agentName)}/deploy`;
    const post = this.t.request<T>({
      method: "POST",
      path,
      ...(body !== undefined ? { body } : {}),
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: validateAgentActionResponse
    });
    return new OmegaApiPromise<T>(async () => {
      try {
        return await post.withResponse();
      } catch (error) {
        const shouldReconcile = error instanceof OmegaApiError
          ? error.status >= 500
          : !(error instanceof OmegaResponseValidationError) && options?.signal?.aborted !== true;
        if (!shouldReconcile) {
          throw error;
        }
        try {
          const reconciled = await this.t.request<OmegaAgentActionResponse>({
            method: "GET",
            path: `/os/agents/${seg(agentName)}`,
            maxRetries: 0,
            validateResponse: validateAgentActionResponse
          }).withResponse();
          if (isDeployedAgentActionResponse(reconciled.data)) {
            return {
              ...reconciled,
              data: {
                ...reconciled.data,
                deployReconciled: true,
                reconciliationReason: "lost_response_reconciled"
              } as T
            };
          }
        } catch {
          // Preserve the original ambiguous deploy failure when truth cannot be read or validated.
        }
        throw error;
      }
    });
  }
  deployments<T = OmegaAgentDeploymentsResponse>(agentName: string): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/agents/${seg(agentName)}/deployments`,
      validateResponse: validateAgentDeploymentsResponse
    });
  }
  deploymentRollbacks<T = OmegaAgentDeploymentRollbacksResponse>(
    agentName: string,
    query?: OmegaAgentDeploymentRollbackListQuery
  ): OmegaApiPromise<T> {
    const requestQuery = deploymentRollbackListQuery(query);
    return this.t.request<T>({
      method: "GET",
      path: `/os/agents/${seg(agentName)}/deployment-rollbacks`,
      ...(requestQuery !== undefined ? { query: requestQuery } : {}),
      validateResponse: (value) => validateAgentDeploymentRollbacksResponse(value, agentName)
    });
  }
  deploymentRollback<T = OmegaAgentDeploymentRollbackOperationResponse>(
    agentName: string,
    rollbackId: string
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/agents/${seg(agentName)}/deployment-rollbacks/${seg(rollbackId)}`,
      validateResponse: (value) => validateAgentDeploymentRollbackOperationResponse(value, agentName, rollbackId)
    });
  }
  rollbackDeployment<T = OmegaAgentDeploymentRollbackResponse>(
    agentName: string,
    targetVersion: number,
    body: OmegaAgentDeploymentRollbackRequest,
    options: OmegaRequiredIdempotencyOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/agents/${seg(agentName)}/deployments/${seg(String(targetVersion))}/rollback`,
      body,
      ...requestOverrides(options),
      validateResponse: (value) => validateAgentDeploymentRollbackResponse(value, {
        agentName,
        targetVersion,
        sourceVersion: body.expectedDeploymentVersion,
        sourceProcessId: body.expectedProcessId.trim()
      })
    });
  }
  undeploy<T = OmegaAgentActionResponse>(agentName: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/agents/${seg(agentName)}/undeploy`,
      ...requestOverrides(options),
      // A lost response may follow a completed stop and lineage append. Keep that outcome explicit.
      maxRetries: 0,
      validateResponse: validateAgentActionResponse
    });
  }
  pause<T = OmegaJsonValue>(agentName: string, body?: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: `/os/agents/${seg(agentName)}/pause`,
      ...(body !== undefined ? { body } : {}),
      ...requestOverrides(options),
      maxRetries: 0
    });
  }
  resume<T = OmegaAgentActionResponse>(agentName: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/agents/${seg(agentName)}/resume`,
      ...requestOverrides(options),
      // A lost response may follow the only legal paused -> running transition. Never issue it twice.
      maxRetries: 0,
      validateResponse: validateAgentActionResponse
    });
  }
  remove<T = OmegaJsonValue>(agentName: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "DELETE",
      path: `/os/agents/${seg(agentName)}`,
      ...requestOverrides(options),
      maxRetries: 0
    });
  }
  capabilities<T = OmegaJsonValue>(agentName: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/agents/${seg(agentName)}/capabilities` });
  }
  updateCapabilities<T = OmegaJsonValue>(agentName: string, body: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "PUT",
      path: `/os/agents/${seg(agentName)}/capabilities`,
      body,
      ...requestOverrides(options),
      maxRetries: 0
    });
  }
  clearCapabilities<T = OmegaJsonValue>(agentName: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "DELETE",
      path: `/os/agents/${seg(agentName)}/capabilities`,
      ...requestOverrides(options),
      maxRetries: 0
    });
  }
  revisions<T = OmegaJsonValue>(agentName: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/agents/${seg(agentName)}/revisions` });
  }
  /**
   * Export this agent as a sealed `omega-agent-portability/v1` bundle: the authored definition verbatim, the
   * operator capability narrowing, the revision lineage, the run evidence index, the keyed control-audit
   * segment, an explicit `notCarried` declaration, and an Ed25519 seal whose PUBLIC key travels with it. The
   * bundle carries a model REQUIREMENT and never a provider binding — that is what makes it re-importable
   * into a deployment wired to a different model. `evidence` selects `none | index | packs`.
   */
  exportBundle<T = OmegaJsonValue>(agentName: string, query?: { readonly evidence?: "none" | "index" | "packs" }): OmegaApiPromise<T> {
    return this.t.request({
      method: "GET",
      path: `/os/agents/${seg(agentName)}/export`,
      ...(query?.evidence !== undefined ? { query: { evidence: query.evidence } } : {})
    });
  }
  /**
   * Import an agent from a portability bundle. The server verifies every part digest, the folded content
   * digest, and a REQUIRED Ed25519 seal before anything is written; a tampered bundle is refused with a 400
   * naming the failing check. Not retried: an import is a create.
   */
  importBundle<T = OmegaJsonValue>(
    body: { readonly bundle: unknown; readonly name?: string } | unknown,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: "/os/agent-imports",
      body,
      ...requestOverrides(options),
      maxRetries: 0
    });
  }
  rollback<T = OmegaJsonValue>(agentName: string, version: number, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: `/os/agents/${seg(agentName)}/revisions/${seg(String(version))}/rollback`,
      ...requestOverrides(options),
      maxRetries: 0
    });
  }
  createRun<T = OmegaAgentRunCreateResponse>(agentName: string, body: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: `/os/agents/${seg(agentName)}/runs`,
      body,
      ...requestOverrides(options),
      // Creation may dispatch work before its response is lost; keep that outcome explicit for reconciliation.
      maxRetries: 0
    });
  }
  listRuns<T = OmegaAgentRunsResponse>(agentName: string, query?: OmegaRequestInit["query"]): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/agents/${seg(agentName)}/runs`, ...(query ? { query } : {}) });
  }
  getRun<T = OmegaAgentRunDetailResponse>(agentName: string, runId: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/agents/${seg(agentName)}/runs/${seg(runId)}` });
  }
  getRunTaskTree<T = OmegaRunTaskTreeSnapshot>(agentName: string, runId: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/agents/${seg(agentName)}/runs/${seg(runId)}/tree` });
  }
  getRunProofPack<T = OmegaProofPack>(agentName: string, runId: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/agents/${seg(agentName)}/runs/${seg(runId)}/proof-pack` });
  }
  getRunEvidence<T = OmegaRunEvidenceManifest>(agentName: string, runId: string): OmegaApiPromise<T> {
    return this.t.request({
      method: "GET",
      path: `/os/agents/${seg(agentName)}/runs/${seg(runId)}/evidence`,
      validateResponse: validateRunEvidenceModelRoutingReceipts
    });
  }
  /** Open this agent-scoped run's server-sent-events stream. */
  streamRun(agentName: string, runId: string, signal?: AbortSignal): Promise<Response>;
  streamRun(agentName: string, runId: string, options?: OmegaRunStreamOptions): Promise<Response>;
  streamRun(
    agentName: string,
    runId: string,
    signalOrOptions?: AbortSignal | OmegaRunStreamOptions
  ): Promise<Response> {
    const options = normalizeRunStreamOptions(signalOrOptions);
    return this.t.requestRaw({
      method: "GET",
      path: `/os/agents/${seg(agentName)}/runs/${seg(runId)}/events`,
      accept: "text/event-stream",
      ...(options.after !== undefined ? { headers: { [LAST_EVENT_ID_HEADER]: String(options.after) } } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      maxRetries: 0
    });
  }
}

export type OmegaWorkspaceCredentialKind = "api_key" | "oauth_token" | "generic";
export type OmegaWorkspaceCredentialStatus = "active" | "superseded" | "revoked" | "destroyed";
export type OmegaWorkspaceCredentialTargetKind = "agent" | "environment" | "connector" | "routine";
export type OmegaWorkspaceCredentialSurface = "mcp" | "http" | "sandbox";
export type OmegaWorkspaceCredentialHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
export type OmegaWorkspaceCredentialsSchemaVersion = "omega-workspace-credentials/v1";

/** Read-safe metadata. Secret values and derived secret material are deliberately absent. */
export interface OmegaWorkspaceCredential {
  readonly credentialId: string;
  readonly name: string;
  readonly kind: OmegaWorkspaceCredentialKind;
  readonly status: OmegaWorkspaceCredentialStatus;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt?: string;
  readonly lastUsedAt?: string;
  readonly bindingCount: number;
}

export interface OmegaWorkspaceCredentialBinding {
  readonly bindingId: string;
  readonly credentialId: string;
  readonly targetKind: OmegaWorkspaceCredentialTargetKind;
  readonly targetId: string;
  readonly surface: OmegaWorkspaceCredentialSurface;
  readonly connectorId?: string;
  readonly toolId?: string;
  readonly endpointOrigin?: string;
  readonly httpMethods?: readonly OmegaWorkspaceCredentialHttpMethod[];
  readonly injectionName?: string;
  readonly createdAt: string;
}

export interface OmegaWorkspaceCredentialCreateRequest {
  readonly name: string;
  readonly kind: OmegaWorkspaceCredentialKind;
  /** Write-only secret. It is never returned by this SDK resource. */
  readonly secret: string;
  readonly expiresAt?: string;
}

export interface OmegaWorkspaceCredentialRotateRequest {
  /** Write-only replacement secret. It is never returned by this SDK resource. */
  readonly secret: string;
  readonly expiresAt?: string;
}

export interface OmegaWorkspaceCredentialBindingCreateRequest {
  readonly targetKind: OmegaWorkspaceCredentialTargetKind;
  readonly targetId: string;
  readonly surface: OmegaWorkspaceCredentialSurface;
  readonly connectorId?: string;
  readonly toolId?: string;
  readonly endpointOrigin?: string;
  readonly httpMethods?: readonly OmegaWorkspaceCredentialHttpMethod[];
  readonly injectionName?: string;
}

export interface OmegaWorkspaceCredentialsResponse {
  readonly schemaVersion: OmegaWorkspaceCredentialsSchemaVersion;
  readonly credentials: readonly OmegaWorkspaceCredential[];
  readonly request_id?: string;
  readonly receipt?: OmegaReceiptRef;
}

export interface OmegaWorkspaceCredentialResponse {
  readonly schemaVersion: OmegaWorkspaceCredentialsSchemaVersion;
  readonly credential: OmegaWorkspaceCredential;
  readonly request_id?: string;
  readonly receipt?: OmegaReceiptRef;
}

export interface OmegaWorkspaceCredentialBindingsResponse {
  readonly schemaVersion: OmegaWorkspaceCredentialsSchemaVersion;
  readonly bindings: readonly OmegaWorkspaceCredentialBinding[];
  readonly request_id?: string;
  readonly receipt?: OmegaReceiptRef;
}

export interface OmegaWorkspaceCredentialBindingResponse {
  readonly schemaVersion: OmegaWorkspaceCredentialsSchemaVersion;
  readonly binding: OmegaWorkspaceCredentialBinding;
  readonly request_id?: string;
  readonly receipt?: OmegaReceiptRef;
}

export interface OmegaWorkspaceCredentialDeleteResponse {
  readonly schemaVersion: OmegaWorkspaceCredentialsSchemaVersion;
  readonly deleted: true;
  readonly credentialId: string;
  readonly request_id?: string;
  readonly receipt?: OmegaReceiptRef;
}

export interface OmegaWorkspaceCredentialBindingDeleteResponse {
  readonly schemaVersion: OmegaWorkspaceCredentialsSchemaVersion;
  readonly deleted: true;
  readonly credentialId: string;
  readonly bindingId: string;
  readonly request_id?: string;
  readonly receipt?: OmegaReceiptRef;
}

function invalidWorkspaceCredentialResponse(message: string): never {
  throw new Error(message);
}

function workspaceCredentialExactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) invalidWorkspaceCredentialResponse(`${label}.${key} is not part of the public contract`);
  }
}

function workspaceCredentialString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) invalidWorkspaceCredentialResponse(`${label} must be a non-empty string`);
  return value;
}

function workspaceCredentialTimestamp(value: unknown, label: string): string {
  const timestamp = workspaceCredentialString(value, label);
  if (!Number.isFinite(Date.parse(timestamp))) invalidWorkspaceCredentialResponse(`${label} must be a date-time string`);
  return timestamp;
}

function rejectWorkspaceCredentialProjection(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) rejectWorkspaceCredentialProjection(item);
    return;
  }
  if (!isJsonObject(value)) return;
  for (const [key, item] of Object.entries(value)) {
    const normalized = key.replace(/[-_]/gu, "").toLowerCase();
    if (
      normalized.includes("secret") ||
      normalized.includes("ciphertext") ||
      normalized.includes("fingerprint") ||
      normalized.includes("last4") ||
      normalized === "token" ||
      normalized.endsWith("token")
    ) {
      invalidWorkspaceCredentialResponse("workspace credential response projected forbidden secret material");
    }
    rejectWorkspaceCredentialProjection(item);
  }
}

function workspaceCredentialReceipt(value: unknown, label: string): void {
  if (!isJsonObject(value)) invalidWorkspaceCredentialResponse(`${label} must be an object`);
  workspaceCredentialExactKeys(value, ["auditEntryId", "hash", "previousHash", "recordedAt"], label);
  workspaceCredentialString(value.auditEntryId, `${label}.auditEntryId`);
  workspaceCredentialTimestamp(value.recordedAt, `${label}.recordedAt`);
  if (value.hash !== undefined) workspaceCredentialString(value.hash, `${label}.hash`);
  if (value.previousHash !== undefined && value.previousHash !== null) {
    workspaceCredentialString(value.previousHash, `${label}.previousHash`);
  }
}

function workspaceCredentialMetadata(value: unknown, label: string): void {
  if (!isJsonObject(value)) invalidWorkspaceCredentialResponse(`${label} must be an object`);
  workspaceCredentialExactKeys(
    value,
    ["credentialId", "name", "kind", "status", "version", "createdAt", "updatedAt", "expiresAt", "lastUsedAt", "bindingCount"],
    label
  );
  workspaceCredentialString(value.credentialId, `${label}.credentialId`);
  workspaceCredentialString(value.name, `${label}.name`);
  if (value.kind !== "api_key" && value.kind !== "oauth_token" && value.kind !== "generic") {
    invalidWorkspaceCredentialResponse(`${label}.kind is invalid`);
  }
  if (value.status !== "active" && value.status !== "superseded" && value.status !== "revoked" && value.status !== "destroyed") {
    invalidWorkspaceCredentialResponse(`${label}.status is invalid`);
  }
  if (typeof value.version !== "number" || !Number.isInteger(value.version) || value.version < 1) {
    invalidWorkspaceCredentialResponse(`${label}.version must be an integer >= 1`);
  }
  workspaceCredentialTimestamp(value.createdAt, `${label}.createdAt`);
  workspaceCredentialTimestamp(value.updatedAt, `${label}.updatedAt`);
  if (value.expiresAt !== undefined) workspaceCredentialTimestamp(value.expiresAt, `${label}.expiresAt`);
  if (value.lastUsedAt !== undefined) workspaceCredentialTimestamp(value.lastUsedAt, `${label}.lastUsedAt`);
  if (typeof value.bindingCount !== "number" || !Number.isInteger(value.bindingCount) || value.bindingCount < 0) {
    invalidWorkspaceCredentialResponse(`${label}.bindingCount must be an integer >= 0`);
  }
}

function workspaceCredentialBinding(value: unknown, label: string): void {
  if (!isJsonObject(value)) invalidWorkspaceCredentialResponse(`${label} must be an object`);
  workspaceCredentialExactKeys(
    value,
    ["bindingId", "credentialId", "targetKind", "targetId", "surface", "connectorId", "toolId", "endpointOrigin", "httpMethods", "injectionName", "createdAt"],
    label
  );
  workspaceCredentialString(value.bindingId, `${label}.bindingId`);
  workspaceCredentialString(value.credentialId, `${label}.credentialId`);
  if (value.targetKind !== "agent" && value.targetKind !== "environment" && value.targetKind !== "connector" && value.targetKind !== "routine") {
    invalidWorkspaceCredentialResponse(`${label}.targetKind is invalid`);
  }
  workspaceCredentialString(value.targetId, `${label}.targetId`);
  if (value.surface !== "mcp" && value.surface !== "http" && value.surface !== "sandbox") {
    invalidWorkspaceCredentialResponse(`${label}.surface is invalid`);
  }
  for (const field of ["connectorId", "toolId", "endpointOrigin", "injectionName"] as const) {
    if (value[field] !== undefined) workspaceCredentialString(value[field], `${label}.${field}`);
  }
  if (value.httpMethods !== undefined) {
    if (!Array.isArray(value.httpMethods) || value.httpMethods.some((method) => !["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(method as string))) {
      invalidWorkspaceCredentialResponse(`${label}.httpMethods is invalid`);
    }
  }
  workspaceCredentialTimestamp(value.createdAt, `${label}.createdAt`);
}

function workspaceCredentialEnvelope(value: unknown, label: string, fields: readonly string[]): Record<string, unknown> {
  rejectWorkspaceCredentialProjection(value);
  if (!isJsonObject(value)) invalidWorkspaceCredentialResponse(`${label} must be an object`);
  workspaceCredentialExactKeys(value, ["schemaVersion", ...fields, "request_id", "receipt"], label);
  if (value.schemaVersion !== "omega-workspace-credentials/v1") {
    invalidWorkspaceCredentialResponse(`${label}.schemaVersion is unsupported`);
  }
  if (value.request_id !== undefined) workspaceCredentialString(value.request_id, `${label}.request_id`);
  if (value.receipt !== undefined) workspaceCredentialReceipt(value.receipt, `${label}.receipt`);
  return value;
}

function validateWorkspaceCredentialsResponse(value: unknown): void {
  const response = workspaceCredentialEnvelope(value, "workspace credential list response", ["credentials"]);
  if (!Array.isArray(response.credentials)) invalidWorkspaceCredentialResponse("workspace credential list response.credentials must be an array");
  response.credentials.forEach((credential, index) => workspaceCredentialMetadata(credential, `workspace credential list response.credentials[${index}]`));
}

function validateWorkspaceCredentialResponse(value: unknown): void {
  const response = workspaceCredentialEnvelope(value, "workspace credential response", ["credential"]);
  workspaceCredentialMetadata(response.credential, "workspace credential response.credential");
}

function validateWorkspaceCredentialBindingsResponse(value: unknown): void {
  const response = workspaceCredentialEnvelope(value, "workspace credential bindings response", ["bindings"]);
  if (!Array.isArray(response.bindings)) invalidWorkspaceCredentialResponse("workspace credential bindings response.bindings must be an array");
  response.bindings.forEach((binding, index) => workspaceCredentialBinding(binding, `workspace credential bindings response.bindings[${index}]`));
}

function validateWorkspaceCredentialBindingResponse(value: unknown): void {
  const response = workspaceCredentialEnvelope(value, "workspace credential binding response", ["binding"]);
  workspaceCredentialBinding(response.binding, "workspace credential binding response.binding");
}

function validateWorkspaceCredentialDeleteResponse(value: unknown): void {
  const response = workspaceCredentialEnvelope(value, "workspace credential delete response", ["deleted", "credentialId"]);
  if (response.deleted !== true) invalidWorkspaceCredentialResponse("workspace credential delete response.deleted must be true");
  workspaceCredentialString(response.credentialId, "workspace credential delete response.credentialId");
}

function validateWorkspaceCredentialBindingDeleteResponse(value: unknown): void {
  const response = workspaceCredentialEnvelope(value, "workspace credential binding delete response", ["deleted", "credentialId", "bindingId"]);
  if (response.deleted !== true) invalidWorkspaceCredentialResponse("workspace credential binding delete response.deleted must be true");
  workspaceCredentialString(response.credentialId, "workspace credential binding delete response.credentialId");
  workspaceCredentialString(response.bindingId, "workspace credential binding delete response.bindingId");
}

/** Tenant-owned credentials and their non-secret target bindings (`/workspace/credentials`). */
export class OmegaCredentialsResource {
  constructor(private readonly t: OmegaTransport) {}

  list(): OmegaApiPromise<OmegaWorkspaceCredentialsResponse> {
    return this.t.request({ method: "GET", path: "/workspace/credentials", validateResponse: validateWorkspaceCredentialsResponse });
  }
  create(body: OmegaWorkspaceCredentialCreateRequest, options?: OmegaRequestOptions): OmegaApiPromise<OmegaWorkspaceCredentialResponse> {
    return this.t.request({
      method: "POST",
      path: "/workspace/credentials",
      body,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: validateWorkspaceCredentialResponse
    });
  }
  get(credentialId: string): OmegaApiPromise<OmegaWorkspaceCredentialResponse> {
    return this.t.request({
      method: "GET",
      path: `/workspace/credentials/${seg(credentialId)}`,
      validateResponse: validateWorkspaceCredentialResponse
    });
  }
  remove(credentialId: string, options?: OmegaRequestOptions): OmegaApiPromise<OmegaWorkspaceCredentialDeleteResponse> {
    return this.t.request({
      method: "DELETE",
      path: `/workspace/credentials/${seg(credentialId)}`,
      ...requestOverrides(options),
      validateResponse: validateWorkspaceCredentialDeleteResponse
    });
  }
  rotate(
    credentialId: string,
    body: OmegaWorkspaceCredentialRotateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<OmegaWorkspaceCredentialResponse> {
    return this.t.request({
      method: "POST",
      path: `/workspace/credentials/${seg(credentialId)}/rotate`,
      body,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: validateWorkspaceCredentialResponse
    });
  }
  listBindings(credentialId: string): OmegaApiPromise<OmegaWorkspaceCredentialBindingsResponse> {
    return this.t.request({
      method: "GET",
      path: `/workspace/credentials/${seg(credentialId)}/bindings`,
      validateResponse: validateWorkspaceCredentialBindingsResponse
    });
  }
  createBinding(
    credentialId: string,
    body: OmegaWorkspaceCredentialBindingCreateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<OmegaWorkspaceCredentialBindingResponse> {
    return this.t.request({
      method: "POST",
      path: `/workspace/credentials/${seg(credentialId)}/bindings`,
      body,
      ...requestOverrides(options),
      validateResponse: validateWorkspaceCredentialBindingResponse
    });
  }
  removeBinding(
    credentialId: string,
    bindingId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<OmegaWorkspaceCredentialBindingDeleteResponse> {
    return this.t.request({
      method: "DELETE",
      path: `/workspace/credentials/${seg(credentialId)}/bindings/${seg(bindingId)}`,
      ...requestOverrides(options),
      validateResponse: validateWorkspaceCredentialBindingDeleteResponse
    });
  }
}

/** Console API keys (`/auth/keys`) — list (masked), issue, revoke, rotate. */
export class OmegaKeysResource {
  constructor(private readonly t: OmegaTransport) {}
  list<T = OmegaJsonValue>(): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: "/auth/keys" });
  }
  create<T = OmegaJsonValue>(body?: unknown, options?: OmegaKeysMutationOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: "/auth/keys",
      ...(body !== undefined ? { body } : {}),
      ...keysMutationRequestOverrides(options),
      autoIdempotencyKey: false,
      maxRetries: 0
    });
  }
  remove<T = OmegaJsonValue>(id: string, options?: OmegaKeysMutationOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "DELETE",
      path: `/auth/keys/${seg(id)}`,
      ...keysMutationRequestOverrides(options),
      autoIdempotencyKey: false,
      maxRetries: 0
    });
  }
  rotate<T = OmegaJsonValue>(id: string, options?: OmegaKeysMutationOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: `/auth/keys/${seg(id)}/rotate`,
      ...keysMutationRequestOverrides(options),
      autoIdempotencyKey: false,
      maxRetries: 0
    });
  }
}

/** Billing usage (`/billing/accounts/:id/...`) — metered draw + subscription reads. */
export class OmegaUsageResource {
  constructor(private readonly t: OmegaTransport) {}
  list<T = OmegaJsonValue>(accountId: string, query?: OmegaRequestInit["query"]): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/billing/accounts/${seg(accountId)}/usage`, ...(query ? { query } : {}) });
  }
  get<T = OmegaJsonValue>(accountId: string, query?: OmegaRequestInit["query"]): OmegaApiPromise<T> {
    return this.list(accountId, query);
  }
  subscription<T = OmegaJsonValue>(accountId: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/billing/accounts/${seg(accountId)}/subscription` });
  }
}

/** Governed memory (`/os/memory`) — scope tree, graph, event provenance, export. */
export class OmegaMemoryResource {
  constructor(private readonly t: OmegaTransport) {}
  list<T = OmegaJsonValue>(query?: OmegaRequestInit["query"]): OmegaApiPromise<T> {
    return this.scopes(query);
  }
  scopes<T = OmegaJsonValue>(query?: OmegaRequestInit["query"]): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: "/os/memory/scopes", ...(query ? { query } : {}) });
  }
  graph<T = OmegaJsonValue>(query?: OmegaRequestInit["query"]): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: "/os/memory/graph", ...(query ? { query } : {}) });
  }
  get<T = OmegaJsonValue>(eventId: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/memory/events/${seg(eventId)}` });
  }
  lineage<T = OmegaJsonValue>(eventId: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/memory/events/${seg(eventId)}/lineage` });
  }
  export<T = OmegaJsonValue>(query?: OmegaRequestInit["query"]): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: "/os/memory/export", ...(query ? { query } : {}) });
  }
  dream<T = OmegaJsonValue>(body?: Readonly<Record<string, OmegaJsonValue>>): OmegaApiPromise<T> {
    return this.t.request({ method: "POST", path: "/os/memory/dream/run", body: body ?? {} });
  }
  scheduleDream<T = OmegaJsonValue>(body?: Readonly<Record<string, OmegaJsonValue>>): OmegaApiPromise<T> {
    if (!body || Object.keys(body).length === 0) {
      return this.t.request({ method: "GET", path: "/os/memory/dream/schedule" });
    }
    return this.t.request({ method: "POST", path: "/os/memory/dream/schedule", body });
  }
  dreamHistory<T = OmegaJsonValue>(query?: OmegaRequestInit["query"]): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: "/os/memory/dream/history", ...(query ? { query } : {}) });
  }
  rollbackDream<T = OmegaJsonValue>(dreamId: string): OmegaApiPromise<T> {
    return this.t.request({ method: "POST", path: `/os/memory/dream/${seg(dreamId)}/rollback`, body: {} });
  }
}

/** An agent target is caller-selected because it addresses one managed agent's tool mount. */
export interface OmegaConnectorAgentTarget {
  readonly kind: "agent";
  readonly agentId: string;
}

/** Organization requests deliberately contain no authority-bearing organization identifier. */
export interface OmegaConnectorOrganizationRequestTarget {
  readonly kind: "organization";
  readonly orgId?: never;
}

/** Organization responses identify the organization derived by the authenticated server boundary. */
export interface OmegaConnectorOrganizationTarget {
  readonly kind: "organization";
  readonly orgId: string;
}

export type OmegaConnectorCredentialRequestTarget =
  | OmegaConnectorAgentTarget
  | OmegaConnectorOrganizationRequestTarget;
export type OmegaConnectorCredentialTarget = OmegaConnectorAgentTarget | OmegaConnectorOrganizationTarget;

/** Agent credentials retain data-pull compatibility while also being available to that agent's tool mount. */
export interface OmegaConnectorAgentCapabilities {
  readonly dataSync: true;
  readonly agentTools: true;
}

/** Organization installations are data-only and can never become agent tool authority. */
export interface OmegaConnectorOrganizationCapabilities {
  readonly dataSync: true;
  readonly agentTools: false;
}

export type OmegaConnectorCredentialCapabilities =
  | OmegaConnectorAgentCapabilities
  | OmegaConnectorOrganizationCapabilities;
export type OmegaConnectorAgentBindingState = "pending" | "mounted" | "failed";
export type OmegaConnectorOrganizationInstallationState = "installed" | "attention";
export type OmegaConnectorCredentialState =
  | OmegaConnectorAgentBindingState
  | OmegaConnectorOrganizationInstallationState;

/** Stable credential identity used for reauthorization, rotation, and removal. */
export interface OmegaConnectorBindingRequest {
  readonly bindingId: string;
  readonly agentId?: never;
  readonly target?: never;
}

export interface OmegaConnectorAgentTargetRequest {
  readonly target: OmegaConnectorAgentTarget;
  readonly agentId?: never;
  readonly bindingId?: never;
}

export interface OmegaConnectorOrganizationTargetRequest {
  readonly target: OmegaConnectorOrganizationRequestTarget;
  readonly agentId?: never;
  readonly bindingId?: never;
}

/** Explicit target form for new connector installations. */
export type OmegaConnectorTargetRequest =
  | OmegaConnectorAgentTargetRequest
  | OmegaConnectorOrganizationTargetRequest;

/** Source-compatible shorthand retained for existing agent connector callers. */
export interface OmegaConnectorAgentRequest {
  readonly agentId: string;
  readonly target?: never;
  readonly bindingId?: never;
}

export type OmegaConnectorOAuthSchemaVersion = "omega-os-connector-oauth/v1";
export type OmegaConnectorOAuthMountStatus = OmegaConnectorAgentBindingState;
export type OmegaConnectorOAuthRefreshStatus = "idle" | "succeeded" | "failed" | "not_applicable";

export interface OmegaConnectorOAuthMount {
  readonly status: OmegaConnectorOAuthMountStatus;
  readonly lastAttemptAt?: string;
  readonly lastSuccessAt?: string;
  readonly error?: string;
  readonly boundTools?: readonly string[];
}

export interface OmegaConnectorOAuthRefresh {
  readonly status: OmegaConnectorOAuthRefreshStatus;
  readonly lastAttemptAt?: string;
  readonly lastSuccessAt?: string;
  readonly error?: string;
}

interface OmegaConnectorOAuthBindingBase {
  readonly bindingId: string;
  readonly connectorId: string;
  readonly accountId: string;
  readonly requestedScopes: readonly string[];
  readonly grantedScopes: readonly string[];
  readonly refreshable: boolean;
  readonly expiresAt?: string;
  readonly connectedAt?: string;
  readonly updatedAt?: string;
  readonly refresh: OmegaConnectorOAuthRefresh;
}

export interface OmegaConnectorOAuthAgentBinding extends OmegaConnectorOAuthBindingBase {
  readonly target: OmegaConnectorAgentTarget;
  readonly capabilities: OmegaConnectorAgentCapabilities;
  /** Retained alongside `target.agentId` for legacy response consumers. */
  readonly agentId: string;
  readonly orgId?: string;
  readonly mount: OmegaConnectorOAuthMount;
}

export interface OmegaConnectorOAuthOrganizationBinding extends OmegaConnectorOAuthBindingBase {
  readonly target: OmegaConnectorOrganizationTarget;
  readonly capabilities: OmegaConnectorOrganizationCapabilities;
  readonly state: OmegaConnectorOrganizationInstallationState;
  readonly orgId: string;
  readonly attention?: string;
  readonly agentId?: never;
  readonly mount?: never;
}

export type OmegaConnectorOAuthBinding =
  | OmegaConnectorOAuthAgentBinding
  | OmegaConnectorOAuthOrganizationBinding;
export type OmegaConnectorOAuthStartRequest =
  | OmegaConnectorAgentRequest
  | OmegaConnectorTargetRequest
  | OmegaConnectorBindingRequest;
export type OmegaConnectorOAuthRemountRequest = OmegaConnectorAgentRequest;
export type OmegaConnectorOAuthDisconnectRequest = OmegaConnectorAgentRequest | OmegaConnectorBindingRequest;

export interface OmegaConnectorOAuthStatusResponse {
  readonly schemaVersion: OmegaConnectorOAuthSchemaVersion;
  readonly generatedAt: string;
  readonly connectorId: string;
  readonly auth: "oauth";
  readonly configured: boolean;
  readonly bindings: readonly OmegaConnectorOAuthBinding[];
  readonly request_id?: string;
}

export interface OmegaConnectorOAuthAgentStatusResponse extends Omit<OmegaConnectorOAuthStatusResponse, "bindings"> {
  readonly bindings: readonly OmegaConnectorOAuthAgentBinding[];
}

interface OmegaConnectorOAuthStartResponseBase {
  readonly schemaVersion: OmegaConnectorOAuthSchemaVersion;
  readonly generatedAt: string;
  readonly connectorId: string;
  readonly bindingId: string;
  readonly authorizeUrl: string;
  readonly request_id?: string;
}

export interface OmegaConnectorOAuthAgentStartResponse extends OmegaConnectorOAuthStartResponseBase {
  readonly target: OmegaConnectorAgentTarget;
  readonly agentId: string;
}

export interface OmegaConnectorOAuthOrganizationStartResponse extends OmegaConnectorOAuthStartResponseBase {
  readonly target: OmegaConnectorOrganizationTarget;
  readonly agentId?: never;
}

export type OmegaConnectorOAuthStartResponse =
  | OmegaConnectorOAuthAgentStartResponse
  | OmegaConnectorOAuthOrganizationStartResponse;

export interface OmegaConnectorOAuthRemountResponse {
  readonly schemaVersion: OmegaConnectorOAuthSchemaVersion;
  readonly generatedAt: string;
  readonly ok: true;
  readonly connectorId: string;
  readonly agentId: string;
  readonly remounted: true;
  readonly toolCount?: number;
  readonly boundTools?: readonly string[];
  readonly request_id?: string;
}

interface OmegaConnectorOAuthDisconnectResponseBase {
  readonly schemaVersion: OmegaConnectorOAuthSchemaVersion;
  readonly generatedAt: string;
  readonly ok: true;
  readonly connectorId: string;
  readonly request_id?: string;
}

export interface OmegaConnectorOAuthAgentDisconnectResponse extends OmegaConnectorOAuthDisconnectResponseBase {
  readonly bindingId?: never;
  readonly target?: never;
  readonly agentId: string;
  readonly disconnected: true;
  readonly removed?: never;
}

export interface OmegaConnectorOAuthOrganizationDisconnectResponse extends OmegaConnectorOAuthDisconnectResponseBase {
  readonly target: OmegaConnectorOrganizationTarget;
  readonly bindingId: string;
  readonly agentId?: never;
  readonly disconnected?: never;
  readonly removed: true;
}

export type OmegaConnectorOAuthDisconnectResponse =
  | OmegaConnectorOAuthAgentDisconnectResponse
  | OmegaConnectorOAuthOrganizationDisconnectResponse;

export type OmegaConnectorApiKeySchemaVersion = "omega-os-connector-api-key/v1";
export type OmegaConnectorApiKeyMountStatus = OmegaConnectorAgentBindingState;

/** Public mount state. Credential material and broker internals are deliberately absent. */
export interface OmegaConnectorApiKeyMount {
  readonly status: OmegaConnectorApiKeyMountStatus;
  readonly lastAttemptAt?: string;
  readonly lastSuccessAt?: string;
  readonly error?: string;
  readonly boundTools?: readonly string[];
}

interface OmegaConnectorApiKeyBindingBase {
  readonly bindingId: string;
  readonly connectorId: string;
  readonly accountId: string;
  readonly generation: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OmegaConnectorApiKeyAgentBinding extends OmegaConnectorApiKeyBindingBase {
  readonly target: OmegaConnectorAgentTarget;
  readonly capabilities: OmegaConnectorAgentCapabilities;
  /** Retained alongside `target.agentId` for legacy response consumers. */
  readonly agentId: string;
  readonly orgId?: string;
  readonly mount: OmegaConnectorApiKeyMount;
}

export interface OmegaConnectorApiKeyOrganizationBinding extends OmegaConnectorApiKeyBindingBase {
  readonly target: OmegaConnectorOrganizationTarget;
  readonly capabilities: OmegaConnectorOrganizationCapabilities;
  readonly state: OmegaConnectorOrganizationInstallationState;
  readonly orgId: string;
  readonly attention?: string;
  readonly agentId?: never;
  readonly mount?: never;
}

export type OmegaConnectorApiKeyBinding =
  | OmegaConnectorApiKeyAgentBinding
  | OmegaConnectorApiKeyOrganizationBinding;
export type OmegaConnectorApiKeyStatusQuery =
  { readonly agentId?: string };

export interface OmegaConnectorApiKeyAgentCredentialRequest extends OmegaConnectorAgentRequest {
  /** Accepted once by the daemon. It is never projected in a success response. */
  readonly apiKey: string;
}

export type OmegaConnectorApiKeyAgentTargetCredentialRequest = OmegaConnectorAgentTargetRequest & {
  /** Accepted once by the daemon. It is never projected in a success response. */
  readonly apiKey: string;
};

export type OmegaConnectorApiKeyOrganizationTargetCredentialRequest = OmegaConnectorOrganizationTargetRequest & {
  /** Accepted once by the daemon. It is never projected in a success response. */
  readonly apiKey: string;
};

export type OmegaConnectorApiKeyTargetCredentialRequest =
  | OmegaConnectorApiKeyAgentTargetCredentialRequest
  | OmegaConnectorApiKeyOrganizationTargetCredentialRequest;

export interface OmegaConnectorApiKeyBindingCredentialRequest extends OmegaConnectorBindingRequest {
  /** Accepted once by the daemon. It is never projected in a success response. */
  readonly apiKey: string;
}

/** New connect request: legacy agent shorthand or an explicit agent/organization target. */
export type OmegaConnectorApiKeyCredentialRequest =
  | OmegaConnectorApiKeyAgentCredentialRequest
  | OmegaConnectorApiKeyTargetCredentialRequest;
/** Rotation preserves credential identity and therefore prefers `bindingId`; legacy agent rotation remains accepted. */
export type OmegaConnectorApiKeyRotateRequest =
  | OmegaConnectorApiKeyAgentCredentialRequest
  | OmegaConnectorApiKeyAgentTargetCredentialRequest
  | OmegaConnectorApiKeyBindingCredentialRequest;
export type OmegaConnectorApiKeyAgentRequest = OmegaConnectorAgentRequest;
export type OmegaConnectorApiKeyRemountRequest = OmegaConnectorAgentRequest | OmegaConnectorBindingRequest;
export type OmegaConnectorApiKeyDisconnectRequest = OmegaConnectorAgentRequest | OmegaConnectorBindingRequest;

export interface OmegaConnectorApiKeyStatusResponse {
  readonly schemaVersion: OmegaConnectorApiKeySchemaVersion;
  readonly generatedAt: string;
  readonly connectorId: string;
  readonly auth: "api_key";
  readonly bindings: readonly OmegaConnectorApiKeyBinding[];
  readonly request_id?: string;
}

export interface OmegaConnectorApiKeyAgentStatusResponse extends Omit<OmegaConnectorApiKeyStatusResponse, "bindings"> {
  readonly bindings: readonly OmegaConnectorApiKeyAgentBinding[];
}

interface OmegaConnectorApiKeyMutationResponseBase {
  readonly schemaVersion: OmegaConnectorApiKeySchemaVersion;
  readonly generatedAt: string;
  readonly ok: true;
  readonly accepted: true;
  readonly idempotent: boolean;
  readonly rotated: boolean;
  readonly request_id?: string;
}

export interface OmegaConnectorApiKeyAgentMutationResponse extends OmegaConnectorApiKeyMutationResponseBase {
  readonly connected: boolean;
  readonly binding: OmegaConnectorApiKeyAgentBinding;
}

export interface OmegaConnectorApiKeyOrganizationMutationResponse extends OmegaConnectorApiKeyMutationResponseBase {
  readonly connected?: never;
  readonly installed: true;
  readonly binding: OmegaConnectorApiKeyOrganizationBinding;
}

export type OmegaConnectorApiKeyMutationResponse =
  | OmegaConnectorApiKeyAgentMutationResponse
  | OmegaConnectorApiKeyOrganizationMutationResponse;

export interface OmegaConnectorApiKeyRemountResponse {
  readonly schemaVersion: OmegaConnectorApiKeySchemaVersion;
  readonly generatedAt: string;
  readonly ok: true;
  readonly connectorId: string;
  readonly agentId: string;
  readonly connected: boolean;
  readonly remounted: boolean;
  readonly binding: OmegaConnectorApiKeyAgentBinding;
  readonly request_id?: string;
}

interface OmegaConnectorApiKeyDisconnectResponseBase {
  readonly schemaVersion: OmegaConnectorApiKeySchemaVersion;
  readonly generatedAt: string;
  readonly ok: true;
  readonly connectorId: string;
  readonly disconnected: boolean;
  readonly request_id?: string;
}

export interface OmegaConnectorApiKeyAgentDisconnectResponse extends OmegaConnectorApiKeyDisconnectResponseBase {
  readonly bindingId?: never;
  readonly target?: never;
  readonly agentId: string;
  readonly detached: boolean;
  readonly removed?: never;
}

export interface OmegaConnectorApiKeyOrganizationDisconnectResponse extends OmegaConnectorApiKeyDisconnectResponseBase {
  readonly bindingId: string;
  readonly target: OmegaConnectorOrganizationTarget;
  readonly agentId?: never;
  readonly detached?: never;
  readonly removed: true;
}

export type OmegaConnectorApiKeyDisconnectResponse =
  | OmegaConnectorApiKeyAgentDisconnectResponse
  | OmegaConnectorApiKeyOrganizationDisconnectResponse;

export type OmegaConnectorDataSchemaVersion = "omega-os-connector-data/v1";
export type OmegaConnectorDataJsonObject = Readonly<Record<string, OmegaJsonValue>>;
export type OmegaConnectorDataFailureCode =
  | "validation"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "outcome_unknown"
  | "unavailable"
  | "data_unavailable";

export interface OmegaConnectorDataSuccess {
  readonly schemaVersion: OmegaConnectorDataSchemaVersion;
  readonly generatedAt: string;
  readonly ok: true;
  readonly request_id?: string;
}

export interface OmegaConnectorDataFailure {
  readonly schemaVersion: OmegaConnectorDataSchemaVersion;
  readonly generatedAt: string;
  readonly ok: false;
  readonly code: OmegaConnectorDataFailureCode;
  readonly message: string;
  readonly request_id?: string;
}

/** Trusted account/org scope plus per-call transport overrides for connector record webhooks. */
export interface OmegaConnectorRecordWebhookScopeOptions extends OmegaRequestOptions {
  readonly accountId: string;
  readonly orgId?: string;
}

/** Creates one connector-scoped endpoint. Static headers and caller-selected event filters are not accepted. */
export interface OmegaConnectorRecordWebhookCreateOptions extends OmegaConnectorRecordWebhookScopeOptions {
  readonly url: string;
  readonly description?: string;
  /** Write-only and never projected by list, item, mutation, or probe responses. */
  readonly signingSecret?: string;
  readonly retryPolicy?: OmegaChannelRetryPolicy;
}

export interface OmegaConnectorRecordWebhookRotateSigningSecretOptions
  extends OmegaConnectorRecordWebhookScopeOptions {
  /** Write-only and never projected by a success response. */
  readonly signingSecret: string;
}

/** Read-safe endpoint projection bound only to `connector.record.emitted` in the requested tenant scope. */
export interface OmegaConnectorRecordWebhookSubscription {
  readonly scope: {
    readonly kind: "tenant";
    readonly accountId: string;
    readonly orgId?: string;
  };
  readonly id: string;
  readonly channelId: string;
  readonly url: string;
  readonly status: "active" | "disabled";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly description?: string;
  readonly eventTypes: readonly ["connector.record.emitted"];
  readonly hasSigningSecret?: boolean;
  readonly retryPolicy?: Required<OmegaChannelRetryPolicy>;
}

export interface OmegaConnectorRecordWebhookSubscriptionsResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly ok: true;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly subscriptions: readonly OmegaConnectorRecordWebhookSubscription[];
}

export interface OmegaConnectorRecordWebhookSubscriptionResponse extends OmegaChannelTransportMetadata {
  readonly schemaVersion: OmegaChannelSchemaVersion;
  readonly ok: true;
  readonly generatedAt: string;
  readonly channelId: string;
  readonly subscription: OmegaConnectorRecordWebhookSubscription;
}

export interface OmegaConnectorRecordWebhookCreateResponse
  extends OmegaConnectorRecordWebhookSubscriptionResponse {
  /** False for the durable winner, true when the same scoped key and normalized payload are replayed. */
  readonly duplicate: boolean;
}

export interface OmegaConnectorRecordWebhookTestResponse extends OmegaChannelTestSubscriptionResponse {}

export interface OmegaConnectorDataScope {
  readonly connectorId: string;
  readonly accountId: string;
  readonly orgId?: string;
}

/** Account/org query scope. The index signature preserves the historical raw-query escape hatch. */
export interface OmegaConnectorDataScopeQuery {
  readonly accountId?: string;
  readonly orgId?: string;
  readonly [key: string]: string | number | boolean | undefined;
}

export interface OmegaConnectorDataPageQuery extends OmegaConnectorDataScopeQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface OmegaConnectorRecordFilterQuery extends OmegaConnectorDataPageQuery {
  readonly sourceId?: string;
  readonly type?: string;
  readonly status?: string;
  readonly from?: string;
  readonly to?: string;
}

export interface OmegaConnectorSyncFilterQuery extends OmegaConnectorDataPageQuery {
  readonly sourceId?: string;
  readonly status?: string;
  readonly from?: string;
  readonly to?: string;
}

export interface OmegaConnectorSearchQuery extends OmegaConnectorRecordFilterQuery {
  readonly q: string;
}

/** Connector emission cursors are channel event sequence numbers, not opaque record cursors. */
export interface OmegaConnectorRecordEmissionPageQuery extends OmegaConnectorDataScopeQuery {
  readonly limit?: number;
  readonly cursor?: number;
}

export interface OmegaConnectorDataPage {
  readonly total: number;
  readonly nextCursor?: string;
}

export type OmegaConnectorDataPageResponse<Key extends string, Item> = OmegaConnectorDataSuccess &
  Readonly<Record<Key, readonly Item[]>> & {
    readonly page: OmegaConnectorDataPage;
  };

export type OmegaConnectorSourceStatus = "active" | "paused" | "error";

export interface OmegaConnectorSource extends OmegaConnectorDataScope {
  readonly id: string;
  /** Opaque broker authority reference; never a credential value. */
  readonly grantId: string;
  readonly providerAccountRef: string;
  readonly status: OmegaConnectorSourceStatus;
  readonly retentionDays: number;
  readonly checkpoint?: OmegaJsonValue;
  readonly config: OmegaConnectorDataJsonObject;
  readonly error?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastSyncedAt?: string;
}

export interface OmegaConnectorSourceCreateRequest {
  readonly grantId: string;
  readonly providerAccountRef: string;
  readonly status?: OmegaConnectorSourceStatus;
  readonly retentionDays?: number;
  readonly checkpoint?: OmegaJsonValue;
  readonly config?: OmegaConnectorDataJsonObject;
  readonly error?: string;
  readonly accountId?: string;
  readonly orgId?: string;
}

export interface OmegaConnectorSourceResponse extends OmegaConnectorDataSuccess {
  readonly source: OmegaConnectorSource;
}

export interface OmegaConnectorSourceDeleteResponse extends OmegaConnectorSourceResponse {
  readonly deleted: true;
}

export type OmegaConnectorSourcesResponse = OmegaConnectorDataPageResponse<"sources", OmegaConnectorSource>;

export type OmegaConnectorSyncStatus = "queued" | "running" | "succeeded" | "failed";
export type OmegaConnectorSyncMode = "incremental" | "full";
export type OmegaConnectorDataSyncMode = OmegaConnectorSyncMode;

export interface OmegaConnectorSyncCounts {
  readonly received: number;
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
}

export interface OmegaConnectorSyncError {
  readonly message: string;
  readonly code?: string;
  readonly externalId?: string;
}

/** Public connector sync state. Lease credentials are deliberately absent from this response shape. */
export interface OmegaConnectorSync extends OmegaConnectorDataScope {
  readonly id: string;
  readonly sourceId: string;
  readonly mode: OmegaConnectorSyncMode;
  /** Present when this job was dispatched by a durable connector sync schedule. */
  readonly scheduleId?: string;
  readonly status: OmegaConnectorSyncStatus;
  /** Monotonically increasing fencing generation; zero until the first successful claim. */
  readonly attempt: number;
  readonly leaseOwner?: string;
  readonly leaseClaimedAt?: string;
  readonly heartbeatAt?: string;
  readonly leaseExpiresAt?: string;
  readonly leaseExpiredAt?: string;
  readonly idempotencyKey: string;
  readonly beforeCheckpoint?: OmegaJsonValue;
  readonly afterCheckpoint?: OmegaJsonValue;
  readonly counts: OmegaConnectorSyncCounts;
  readonly errors: readonly OmegaConnectorSyncError[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
}

export interface OmegaConnectorSyncStartRequest {
  readonly sourceId: string;
  /** Defaults to `incremental` when omitted. */
  readonly mode?: OmegaConnectorSyncMode;
  readonly idempotencyKey?: string;
  readonly accountId?: string;
  readonly orgId?: string;
}

export interface OmegaConnectorSyncClaimRequest {
  readonly workerId: string;
  readonly accountId?: string;
  readonly orgId?: string;
}

export interface OmegaConnectorSyncHeartbeatRequest {
  readonly attempt: number;
  readonly accountId?: string;
  readonly orgId?: string;
}

export interface OmegaConnectorRecordInput {
  readonly externalId: string;
  readonly type: string;
  readonly status?: string;
  readonly title?: string;
  readonly content?: string;
  readonly data?: OmegaJsonValue;
  readonly metadata?: OmegaConnectorDataJsonObject;
  readonly occurredAt?: string;
  readonly sourceUpdatedAt?: string;
}

export interface OmegaConnectorRecordsIngestRequest {
  readonly syncId: string;
  readonly attempt: number;
  readonly idempotencyKey?: string;
  readonly records: readonly OmegaConnectorRecordInput[];
  readonly accountId?: string;
  readonly orgId?: string;
}

export interface OmegaConnectorSyncCommitRequest {
  readonly attempt: number;
  readonly checkpoint: OmegaJsonValue;
  readonly idempotencyKey?: string;
  readonly accountId?: string;
  readonly orgId?: string;
}

export interface OmegaConnectorSyncFailRequest {
  readonly attempt: number;
  readonly idempotencyKey?: string;
  readonly errors: readonly OmegaConnectorSyncError[];
  readonly accountId?: string;
  readonly orgId?: string;
}

/**
 * Request options for a fenced connector sync mutation. `syncLease` is sent only as
 * `X-Omega-Sync-Lease`; it is never added to the JSON body.
 */
export interface OmegaConnectorSyncLeaseOptions extends OmegaRequestOptions {
  readonly syncLease: string;
}

export interface OmegaConnectorSyncResponse extends OmegaConnectorDataSuccess {
  readonly sync: OmegaConnectorSync;
}

export interface OmegaConnectorSyncMutationResponse extends OmegaConnectorSyncResponse {
  readonly duplicate: boolean;
}

export type OmegaConnectorSyncsResponse = OmegaConnectorDataPageResponse<"syncs", OmegaConnectorSync>;

/** How often a connector sync schedule fires. Cron expressions are evaluated in the supplied IANA timezone. */
export type OmegaConnectorSyncScheduleCadence =
  | { readonly kind: "interval"; readonly ms: number }
  | { readonly kind: "cron"; readonly expr: string; readonly tz?: string };

export type OmegaConnectorSyncScheduleStatus = "queued" | "skipped";
export type OmegaConnectorSyncScheduleRunStatus = OmegaConnectorSyncScheduleStatus;

/** One durable automatic or manual connector schedule occurrence. */
export interface OmegaConnectorSyncScheduleRun extends OmegaConnectorDataScope {
  readonly id: string;
  readonly scheduleId: string;
  readonly sourceId: string;
  readonly sequence: number;
  readonly scheduledFor: string;
  readonly firedAt: string;
  readonly status: OmegaConnectorSyncScheduleRunStatus;
  readonly mode: OmegaConnectorSyncMode;
  readonly idempotencyKey: string;
  readonly manual: boolean;
  readonly syncId?: string;
  readonly note?: string;
  readonly missedWindows: number;
  readonly previousHash?: string;
  readonly hash: string;
}

/** Durable cadence and latest-run state for one connector source. */
export interface OmegaConnectorSyncSchedule extends OmegaConnectorDataScope {
  readonly id: string;
  readonly sourceId: string;
  readonly title: string;
  readonly cadence: OmegaConnectorSyncScheduleCadence;
  readonly mode: OmegaConnectorSyncMode;
  readonly enabled: boolean;
  readonly nextRunAt: string;
  readonly lastRunAt?: string;
  readonly lastRunStatus?: OmegaConnectorSyncScheduleRunStatus;
  readonly lastSyncId?: string;
  readonly lastRunHash?: string;
  readonly runCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OmegaConnectorSyncScheduleCreateRequest {
  readonly sourceId: string;
  readonly title: string;
  readonly cadence: OmegaConnectorSyncScheduleCadence;
  /** Defaults to `incremental` when omitted. */
  readonly mode?: OmegaConnectorSyncMode;
  readonly enabled?: boolean;
}

export interface OmegaConnectorSyncScheduleUpdateRequest {
  readonly cadence?: OmegaConnectorSyncScheduleCadence;
  readonly title?: string;
  readonly mode?: OmegaConnectorSyncMode;
  readonly enabled?: boolean;
}

export interface OmegaConnectorSyncScheduleFireRequest {
  readonly idempotencyKey?: string;
}

export interface OmegaConnectorSyncScheduleResponse extends OmegaConnectorDataSuccess {
  readonly schedule: OmegaConnectorSyncSchedule;
}

export interface OmegaConnectorSyncScheduleDeleteResponse extends OmegaConnectorSyncScheduleResponse {
  readonly deleted: true;
}

export type OmegaConnectorSyncSchedulesResponse = OmegaConnectorDataPageResponse<
  "schedules",
  OmegaConnectorSyncSchedule
>;

export type OmegaConnectorSyncScheduleRunsResponse = OmegaConnectorDataPageResponse<
  "runs",
  OmegaConnectorSyncScheduleRun
>;

export interface OmegaConnectorSyncScheduleFireResponse extends OmegaConnectorDataSuccess {
  readonly schedule: OmegaConnectorSyncSchedule;
  readonly run: OmegaConnectorSyncScheduleRun;
  /** Present when the queued occurrence produced or replayed a sync job. */
  readonly sync?: OmegaConnectorSync;
  readonly duplicate: boolean;
}

export interface OmegaConnectorRecordsIngestResponse extends OmegaConnectorSyncMutationResponse {
  readonly accepted: number;
}

export interface OmegaConnectorRecordProvenance extends OmegaConnectorDataScope {
  readonly sourceId: string;
  readonly externalId: string;
  readonly syncId: string;
}

export interface OmegaConnectorRecord extends OmegaConnectorDataScope {
  readonly id: string;
  readonly sourceId: string;
  readonly externalId: string;
  readonly type: string;
  readonly status: string;
  readonly title: string;
  readonly content: string;
  readonly data: OmegaJsonValue;
  readonly metadata: OmegaConnectorDataJsonObject;
  readonly occurredAt?: string;
  readonly sourceUpdatedAt?: string;
  readonly ingestedAt: string;
  readonly updatedAt: string;
  readonly version: number;
  readonly checksum: string;
  readonly provenance: OmegaConnectorRecordProvenance;
}

export type OmegaConnectorRecordsResponse = OmegaConnectorDataPageResponse<"records", OmegaConnectorRecord>;
export type OmegaConnectorDocumentsResponse = OmegaConnectorDataPageResponse<"documents", OmegaConnectorRecord>;
export type OmegaConnectorSearchResponse = OmegaConnectorRecordsResponse & { readonly query: string };

export interface OmegaConnectorRecordResponse extends OmegaConnectorDataSuccess {
  readonly record: OmegaConnectorRecord;
}

export interface OmegaConnectorRecordDeleteResponse extends OmegaConnectorRecordResponse {
  readonly deleted: true;
}

export interface OmegaConnectorDocumentResponse extends OmegaConnectorDataSuccess {
  readonly document: OmegaConnectorRecord;
}

export interface OmegaConnectorFieldEquals {
  readonly path: string;
  readonly value: OmegaJsonValue;
}

export interface OmegaConnectorQueryRequest {
  readonly accountId?: string;
  readonly orgId?: string;
  readonly sourceId?: string;
  readonly type?: string;
  readonly status?: string;
  readonly from?: string;
  readonly to?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly q?: string;
  readonly fieldEquals?: OmegaConnectorDataJsonObject | readonly OmegaConnectorFieldEquals[];
}

export interface OmegaConnectorExportPage extends OmegaConnectorDataPage {
  /** Total source bindings when an otherwise empty export is traversing source-only pages. */
  readonly sourceTotal?: number;
}

export interface OmegaConnectorExportBundle {
  readonly schemaVersion: OmegaConnectorDataSchemaVersion;
  readonly kind: "connector-data-export";
  readonly scope: OmegaConnectorDataScope;
  readonly sources: readonly OmegaConnectorSource[];
  readonly records: readonly OmegaConnectorRecord[];
  readonly checksum: string;
}

export interface OmegaConnectorExportResponse extends OmegaConnectorDataSuccess {
  readonly bundle: OmegaConnectorExportBundle;
  readonly page: OmegaConnectorExportPage;
}

export interface OmegaConnectorReplayRequest {
  readonly bundle: OmegaConnectorExportBundle;
  readonly idempotencyKey?: string;
  readonly accountId?: string;
  readonly orgId?: string;
}

export interface OmegaConnectorReplayReceipt extends OmegaConnectorDataScope {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly bundleChecksum: string;
  readonly sourceCount: number;
  readonly recordCount: number;
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly createdAt: string;
}

export interface OmegaConnectorReplayResponse extends OmegaConnectorDataSuccess {
  readonly receipt: OmegaConnectorReplayReceipt;
  readonly duplicate: boolean;
}

export type OmegaConnectorReplaysResponse = OmegaConnectorDataPageResponse<"replays", OmegaConnectorReplayReceipt>;

export interface OmegaConnectorReplayReceiptResponse extends OmegaConnectorDataSuccess {
  readonly replay: OmegaConnectorReplayReceipt;
}

export type OmegaConnectorRecordEventsOverview =
  | { readonly available: false; readonly emissions: number }
  | { readonly available: true; readonly bindingId: string; readonly emissions: number };

export interface OmegaConnectorDataOverview extends OmegaConnectorDataScope {
  readonly sources: number;
  readonly records: number;
  readonly documents: number;
  readonly syncs: Readonly<Record<OmegaConnectorSyncStatus, number>>;
  readonly replays: number;
  readonly latestSyncAt?: string;
  readonly recordEvents: OmegaConnectorRecordEventsOverview;
}

export interface OmegaConnectorDataOverviewResponse extends OmegaConnectorDataSuccess {
  readonly data: OmegaConnectorDataOverview;
}

export interface OmegaConnectorRecordEmitRequest {
  readonly fanout: boolean;
  readonly idempotencyKey?: string;
  readonly accountId?: string;
  readonly orgId?: string;
}

export interface OmegaConnectorRecordEmissionRedriveRequest {
  readonly accountId?: string;
  readonly orgId?: string;
}

export interface OmegaConnectorRecordDeliverySummary {
  readonly total: number;
  readonly pending: number;
  readonly delivered: number;
  readonly failed: number;
}

export interface OmegaConnectorRecordEmission {
  readonly id: string;
  readonly at: string;
  readonly bindingId: string;
  readonly status: "recorded";
  readonly eventType: "connector.record.emitted";
  readonly recordId: string;
  readonly recordVersion: number;
  readonly recordChecksum: string;
  readonly fanoutRequested: boolean;
  readonly deliveries: OmegaConnectorRecordDeliverySummary;
}

export interface OmegaConnectorRecordEmissionResponse extends OmegaConnectorDataSuccess {
  readonly emission: OmegaConnectorRecordEmission;
}

export interface OmegaConnectorRecordEmitResponse extends OmegaConnectorRecordEmissionResponse {
  readonly duplicate: boolean;
}

export type OmegaConnectorRecordEmissionsResponse = OmegaConnectorDataPageResponse<
  "emissions",
  OmegaConnectorRecordEmission
>;

type ConnectorCredentialExpectation =
  | { readonly kind: "any" }
  | { readonly kind: "agent"; readonly agentId: string }
  | { readonly kind: "organization" }
  | { readonly kind: "binding"; readonly bindingId: string };

type ValidatedConnectorTarget =
  | { readonly kind: "agent"; readonly agentId: string }
  | { readonly kind: "organization"; readonly orgId: string };

interface ValidatedConnectorBinding {
  readonly bindingId: string;
  readonly target: ValidatedConnectorTarget;
  readonly state: OmegaConnectorCredentialState;
  readonly mount?: Record<string, unknown>;
}

function invalidConnectorCredentialResponse(message: string): never {
  throw new Error(message);
}

function connectorCredentialObject(value: unknown, label: string): Record<string, unknown> {
  if (!isJsonObject(value)) invalidConnectorCredentialResponse(`${label} must be an object`);
  return value;
}

function connectorCredentialString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    invalidConnectorCredentialResponse(`${label} must be a non-empty string`);
  }
  return value;
}

function connectorCredentialTimestamp(value: unknown, label: string): string {
  const timestamp = connectorCredentialString(value, label);
  if (!Number.isFinite(Date.parse(timestamp))) {
    invalidConnectorCredentialResponse(`${label} must be a date-time string`);
  }
  return timestamp;
}

function connectorCredentialBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") invalidConnectorCredentialResponse(`${label} must be a boolean`);
  return value;
}

function connectorCredentialExactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string
): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      invalidConnectorCredentialResponse(`${label}.${key} is not part of the public contract`);
    }
  }
}

function connectorCredentialStringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    invalidConnectorCredentialResponse(`${label} must contain non-empty strings`);
  }
  return value as readonly string[];
}

function rejectConnectorCredentialProjection(value: unknown, submittedSecret?: string): void {
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    if (isJsonObject(item)) {
      for (const [key, child] of Object.entries(item)) {
        if (isSensitiveJsonField(key)) {
          invalidConnectorCredentialResponse("connector credential response projected secret or token data");
        }
        visit(child);
      }
      return;
    }
    if (
      submittedSecret !== undefined &&
      submittedSecret.length > 0 &&
      typeof item === "string" &&
      item.includes(submittedSecret)
    ) {
      invalidConnectorCredentialResponse("connector credential response reflected the submitted credential");
    }
  };
  visit(value);
}

function connectorCredentialEnvelope(
  value: unknown,
  schemaVersion: OmegaConnectorOAuthSchemaVersion | OmegaConnectorApiKeySchemaVersion,
  label: string,
  allowed: readonly string[],
  submittedSecret?: string
): Record<string, unknown> {
  rejectConnectorCredentialProjection(value, submittedSecret);
  const response = connectorCredentialObject(value, label);
  connectorCredentialExactKeys(response, [...allowed, "request_id"], label);
  if (response.schemaVersion !== schemaVersion) {
    invalidConnectorCredentialResponse(`${label}.schemaVersion is unsupported`);
  }
  connectorCredentialTimestamp(response.generatedAt, `${label}.generatedAt`);
  if (response.request_id !== undefined) connectorCredentialString(response.request_id, `${label}.request_id`);
  return response;
}

function connectorCredentialExpectation(
  request: OmegaConnectorAgentRequest | OmegaConnectorTargetRequest | OmegaConnectorBindingRequest
): ConnectorCredentialExpectation {
  if ("bindingId" in request && request.bindingId !== undefined) {
    return { kind: "binding", bindingId: request.bindingId };
  }
  if ("agentId" in request && request.agentId !== undefined) {
    return { kind: "agent", agentId: request.agentId };
  }
  return request.target.kind === "agent"
    ? { kind: "agent", agentId: request.target.agentId }
    : { kind: "organization" };
}

function connectorCredentialStatusExpectation(
  query?: OmegaConnectorApiKeyStatusQuery
): ConnectorCredentialExpectation {
  if (query?.agentId !== undefined) return { kind: "agent", agentId: query.agentId };
  return { kind: "any" };
}

function validateConnectorResponseTarget(
  value: unknown,
  label: string,
  expected: ConnectorCredentialExpectation
): ValidatedConnectorTarget {
  const target = connectorCredentialObject(value, label);
  if (target.kind === "agent") {
    connectorCredentialExactKeys(target, ["kind", "agentId"], label);
    const agentId = connectorCredentialString(target.agentId, `${label}.agentId`);
    if (expected.kind === "organization") {
      invalidConnectorCredentialResponse(`${label} contradicts the requested organization target`);
    }
    if (expected.kind === "agent" && agentId !== expected.agentId) {
      invalidConnectorCredentialResponse(`${label}.agentId does not match the request`);
    }
    return { kind: "agent", agentId };
  }
  if (target.kind === "organization") {
    connectorCredentialExactKeys(target, ["kind", "orgId"], label);
    const orgId = connectorCredentialString(target.orgId, `${label}.orgId`);
    if (expected.kind === "agent") {
      invalidConnectorCredentialResponse(`${label} contradicts the requested agent target`);
    }
    return { kind: "organization", orgId };
  }
  invalidConnectorCredentialResponse(`${label}.kind is invalid`);
}

function validateConnectorCapabilities(
  value: unknown,
  label: string,
  target: ValidatedConnectorTarget
): void {
  const capabilities = connectorCredentialObject(value, label);
  connectorCredentialExactKeys(capabilities, ["dataSync", "agentTools"], label);
  if (capabilities.dataSync !== true) {
    invalidConnectorCredentialResponse(`${label}.dataSync must be true`);
  }
  const expectedAgentTools = target.kind === "agent";
  if (capabilities.agentTools !== expectedAgentTools) {
    invalidConnectorCredentialResponse(`${label}.agentTools contradicts the credential target`);
  }
}

function validateConnectorMount(value: unknown, label: string): Record<string, unknown> {
  const mount = connectorCredentialObject(value, label);
  connectorCredentialExactKeys(mount, ["status", "lastAttemptAt", "lastSuccessAt", "error", "boundTools"], label);
  if (mount.status !== "pending" && mount.status !== "mounted" && mount.status !== "failed") {
    invalidConnectorCredentialResponse(`${label}.status is invalid`);
  }
  if (mount.lastAttemptAt !== undefined) connectorCredentialTimestamp(mount.lastAttemptAt, `${label}.lastAttemptAt`);
  if (mount.lastSuccessAt !== undefined) connectorCredentialTimestamp(mount.lastSuccessAt, `${label}.lastSuccessAt`);
  if (mount.error !== undefined) connectorCredentialString(mount.error, `${label}.error`);
  if (mount.boundTools !== undefined) connectorCredentialStringArray(mount.boundTools, `${label}.boundTools`);
  return mount;
}

function validateConnectorBindingDiscriminants(
  binding: Record<string, unknown>,
  label: string,
  expectedConnectorId: string,
  expected: ConnectorCredentialExpectation
): ValidatedConnectorBinding {
  const bindingId = connectorCredentialString(binding.bindingId, `${label}.bindingId`);
  if (expected.kind === "binding" && bindingId !== expected.bindingId) {
    invalidConnectorCredentialResponse(`${label}.bindingId does not match the request`);
  }
  if (connectorCredentialString(binding.connectorId, `${label}.connectorId`) !== expectedConnectorId) {
    invalidConnectorCredentialResponse(`${label}.connectorId does not match the request path`);
  }
  connectorCredentialString(binding.accountId, `${label}.accountId`);
  const target = validateConnectorResponseTarget(binding.target, `${label}.target`, expected);
  validateConnectorCapabilities(binding.capabilities, `${label}.capabilities`, target);

  if (target.kind === "agent") {
    const agentId = connectorCredentialString(binding.agentId, `${label}.agentId`);
    if (agentId !== target.agentId) {
      invalidConnectorCredentialResponse(`${label}.agentId contradicts target.agentId`);
    }
    if (binding.orgId !== undefined) connectorCredentialString(binding.orgId, `${label}.orgId`);
    const mount = validateConnectorMount(binding.mount, `${label}.mount`);
    if (binding.state !== undefined) {
      invalidConnectorCredentialResponse(`${label}.state is reserved for organization installations`);
    }
    if (binding.attention !== undefined) {
      invalidConnectorCredentialResponse(`${label}.attention is reserved for organization installations`);
    }
    return { bindingId, target, state: mount.status as OmegaConnectorAgentBindingState, mount };
  }

  if (connectorCredentialString(binding.orgId, `${label}.orgId`) !== target.orgId) {
    invalidConnectorCredentialResponse(`${label}.orgId contradicts target.orgId`);
  }
  if (binding.agentId !== undefined || binding.mount !== undefined) {
    invalidConnectorCredentialResponse(`${label} gives an organization installation an agent mount lifecycle`);
  }
  if (binding.state !== "installed" && binding.state !== "attention") {
    invalidConnectorCredentialResponse(`${label}.state is invalid for an organization installation`);
  }
  if (binding.attention !== undefined) connectorCredentialString(binding.attention, `${label}.attention`);
  return { bindingId, target, state: binding.state };
}

function validateConnectorOAuthRefresh(value: unknown, label: string): void {
  const refresh = connectorCredentialObject(value, label);
  connectorCredentialExactKeys(refresh, ["status", "lastAttemptAt", "lastSuccessAt", "error"], label);
  if (
    refresh.status !== "idle" &&
    refresh.status !== "succeeded" &&
    refresh.status !== "failed" &&
    refresh.status !== "not_applicable"
  ) {
    invalidConnectorCredentialResponse(`${label}.status is invalid`);
  }
  if (refresh.lastAttemptAt !== undefined) connectorCredentialTimestamp(refresh.lastAttemptAt, `${label}.lastAttemptAt`);
  if (refresh.lastSuccessAt !== undefined) connectorCredentialTimestamp(refresh.lastSuccessAt, `${label}.lastSuccessAt`);
  if (refresh.error !== undefined) connectorCredentialString(refresh.error, `${label}.error`);
}

function validateConnectorOAuthBinding(
  value: unknown,
  label: string,
  connectorId: string,
  expected: ConnectorCredentialExpectation
): ValidatedConnectorBinding {
  const binding = connectorCredentialObject(value, label);
  connectorCredentialExactKeys(
    binding,
    [
      "bindingId", "connectorId", "target", "capabilities", "state", "attention", "agentId", "accountId", "orgId",
      "requestedScopes", "grantedScopes", "refreshable", "expiresAt", "connectedAt", "updatedAt", "mount", "refresh"
    ],
    label
  );
  const validated = validateConnectorBindingDiscriminants(binding, label, connectorId, expected);
  connectorCredentialStringArray(binding.requestedScopes, `${label}.requestedScopes`);
  connectorCredentialStringArray(binding.grantedScopes, `${label}.grantedScopes`);
  connectorCredentialBoolean(binding.refreshable, `${label}.refreshable`);
  if (binding.expiresAt !== undefined) connectorCredentialTimestamp(binding.expiresAt, `${label}.expiresAt`);
  if (binding.connectedAt !== undefined) connectorCredentialTimestamp(binding.connectedAt, `${label}.connectedAt`);
  if (binding.updatedAt !== undefined) connectorCredentialTimestamp(binding.updatedAt, `${label}.updatedAt`);
  validateConnectorOAuthRefresh(binding.refresh, `${label}.refresh`);
  return validated;
}

function validateConnectorApiKeyBinding(
  value: unknown,
  label: string,
  connectorId: string,
  expected: ConnectorCredentialExpectation
): ValidatedConnectorBinding {
  const binding = connectorCredentialObject(value, label);
  connectorCredentialExactKeys(
    binding,
    [
      "bindingId", "connectorId", "target", "capabilities", "state", "attention", "agentId", "accountId", "orgId",
      "generation", "createdAt", "updatedAt", "mount"
    ],
    label
  );
  const validated = validateConnectorBindingDiscriminants(binding, label, connectorId, expected);
  if (!Number.isSafeInteger(binding.generation) || (binding.generation as number) < 1) {
    invalidConnectorCredentialResponse(`${label}.generation must be a positive integer`);
  }
  connectorCredentialTimestamp(binding.createdAt, `${label}.createdAt`);
  connectorCredentialTimestamp(binding.updatedAt, `${label}.updatedAt`);
  return validated;
}

function validateUniqueConnectorBindings(
  bindings: unknown,
  label: string,
  validate: (value: unknown, itemLabel: string) => ValidatedConnectorBinding
): void {
  if (!Array.isArray(bindings)) invalidConnectorCredentialResponse(`${label} must be an array`);
  const ids = new Set<string>();
  for (const [index, binding] of bindings.entries()) {
    const validated = validate(binding, `${label}[${index}]`);
    if (ids.has(validated.bindingId)) {
      invalidConnectorCredentialResponse(`${label} must not contain duplicate binding IDs`);
    }
    ids.add(validated.bindingId);
  }
}

function normalizeConnectorCredentialRequest<T extends
  | OmegaConnectorOAuthStartRequest
  | OmegaConnectorOAuthRemountRequest
  | OmegaConnectorOAuthDisconnectRequest
  | OmegaConnectorApiKeyCredentialRequest
  | OmegaConnectorApiKeyRotateRequest
  | OmegaConnectorApiKeyRemountRequest
  | OmegaConnectorApiKeyDisconnectRequest
>(request: T, credential = false): T {
  const label = "connector credential request";
  const value = connectorCredentialObject(request, label);
  const credentialKeys = credential ? ["apiKey"] as const : [];
  if (credential) connectorCredentialString(value.apiKey, `${label}.apiKey`);

  if (typeof value.bindingId === "string") {
    connectorCredentialExactKeys(value, ["bindingId", ...credentialKeys], label);
    connectorCredentialString(value.bindingId, `${label}.bindingId`);
    return { bindingId: value.bindingId, ...(credential ? { apiKey: value.apiKey } : {}) } as unknown as T;
  }
  if (typeof value.agentId === "string") {
    connectorCredentialExactKeys(value, ["agentId", ...credentialKeys], label);
    connectorCredentialString(value.agentId, `${label}.agentId`);
    return { agentId: value.agentId, ...(credential ? { apiKey: value.apiKey } : {}) } as unknown as T;
  }

  connectorCredentialExactKeys(value, ["target", ...credentialKeys], label);
  const target = connectorCredentialObject(value.target, `${label}.target`);
  if (target.kind === "agent") {
    connectorCredentialExactKeys(target, ["kind", "agentId"], `${label}.target`);
    const agentId = connectorCredentialString(target.agentId, `${label}.target.agentId`);
    return {
      target: { kind: "agent", agentId },
      ...(credential ? { apiKey: value.apiKey } : {})
    } as unknown as T;
  }
  if (target.kind === "organization") {
    connectorCredentialExactKeys(target, ["kind"], `${label}.target`);
    return {
      target: { kind: "organization" },
      ...(credential ? { apiKey: value.apiKey } : {})
    } as unknown as T;
  }
  invalidConnectorCredentialResponse(`${label}.target.kind is invalid`);
}

function normalizeConnectorCredentialStatusQuery<T extends
  OmegaConnectorApiKeyStatusQuery
>(query: T | undefined): T | undefined {
  if (query === undefined) return undefined;
  const label = "connector credential status query";
  const value = connectorCredentialObject(query, label);
  connectorCredentialExactKeys(value, ["agentId"], label);
  return value.agentId === undefined
    ? {} as T
    : { agentId: connectorCredentialString(value.agentId, `${label}.agentId`) } as T;
}

function connectorOAuthStatusValidator(
  connectorId: string
): (value: unknown) => void {
  return (value) => {
    const label = "connector OAuth response";
    const response = connectorCredentialEnvelope(
      value,
      "omega-os-connector-oauth/v1",
      label,
      ["schemaVersion", "generatedAt", "connectorId", "auth", "configured", "bindings"]
    );
    if (connectorCredentialString(response.connectorId, `${label}.connectorId`) !== connectorId) {
      invalidConnectorCredentialResponse(`${label}.connectorId does not match the request path`);
    }
    if (response.auth !== "oauth") invalidConnectorCredentialResponse(`${label}.auth must be oauth`);
    connectorCredentialBoolean(response.configured, `${label}.configured`);
    validateUniqueConnectorBindings(response.bindings, `${label}.bindings`, (binding, itemLabel) =>
      validateConnectorOAuthBinding(binding, itemLabel, connectorId, { kind: "any" })
    );
  };
}

function connectorOAuthStartValidator(
  connectorId: string,
  request: OmegaConnectorOAuthStartRequest
): (value: unknown) => void {
  return (value) => {
    const label = "connector OAuth response";
    const response = connectorCredentialEnvelope(
      value,
      "omega-os-connector-oauth/v1",
      label,
      ["schemaVersion", "generatedAt", "connectorId", "bindingId", "target", "agentId", "authorizeUrl"]
    );
    if (connectorCredentialString(response.connectorId, `${label}.connectorId`) !== connectorId) {
      invalidConnectorCredentialResponse(`${label}.connectorId does not match the request path`);
    }
    const expected = connectorCredentialExpectation(request);
    const bindingId = connectorCredentialString(response.bindingId, `${label}.bindingId`);
    if (expected.kind === "binding" && bindingId !== expected.bindingId) {
      invalidConnectorCredentialResponse(`${label}.bindingId does not match the request`);
    }
    const target = validateConnectorResponseTarget(response.target, `${label}.target`, expected);
    if (target.kind === "agent") {
      if (connectorCredentialString(response.agentId, `${label}.agentId`) !== target.agentId) {
        invalidConnectorCredentialResponse(`${label}.agentId contradicts target.agentId`);
      }
    } else if (response.agentId !== undefined) {
      invalidConnectorCredentialResponse(`${label}.agentId is invalid for an organization target`);
    }
    const authorizeUrl = connectorCredentialString(response.authorizeUrl, `${label}.authorizeUrl`);
    try {
      const parsed = new URL(authorizeUrl);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("unsupported protocol");
    } catch {
      invalidConnectorCredentialResponse(`${label}.authorizeUrl must be an absolute HTTP(S) URL`);
    }
  };
}

function connectorOAuthRemountValidator(
  connectorId: string,
  request: OmegaConnectorOAuthRemountRequest
): (value: unknown) => void {
  return (value) => {
    const label = "connector OAuth response";
    const response = connectorCredentialEnvelope(
      value,
      "omega-os-connector-oauth/v1",
      label,
      ["schemaVersion", "generatedAt", "ok", "connectorId", "agentId", "remounted", "toolCount", "boundTools"]
    );
    if (response.ok !== true || response.remounted !== true) {
      invalidConnectorCredentialResponse(`${label} must confirm ok and remounted`);
    }
    if (connectorCredentialString(response.connectorId, `${label}.connectorId`) !== connectorId) {
      invalidConnectorCredentialResponse(`${label}.connectorId does not match the request path`);
    }
    if (connectorCredentialString(response.agentId, `${label}.agentId`) !== request.agentId) {
      invalidConnectorCredentialResponse(`${label}.agentId does not match the request`);
    }
    if (response.toolCount !== undefined && (!Number.isSafeInteger(response.toolCount) || (response.toolCount as number) < 0)) {
      invalidConnectorCredentialResponse(`${label}.toolCount must be a non-negative integer`);
    }
    if (response.boundTools !== undefined) connectorCredentialStringArray(response.boundTools, `${label}.boundTools`);
  };
}

function connectorOAuthDisconnectValidator(
  connectorId: string,
  request: OmegaConnectorOAuthDisconnectRequest
): (value: unknown) => void {
  return (value) => {
    const label = "connector OAuth response";
    const response = connectorCredentialEnvelope(
      value,
      "omega-os-connector-oauth/v1",
      label,
      ["schemaVersion", "generatedAt", "ok", "connectorId", "bindingId", "target", "agentId", "disconnected", "removed"]
    );
    if (response.ok !== true) invalidConnectorCredentialResponse(`${label}.ok must be true`);
    if (connectorCredentialString(response.connectorId, `${label}.connectorId`) !== connectorId) {
      invalidConnectorCredentialResponse(`${label}.connectorId does not match the request path`);
    }
    const expected = connectorCredentialExpectation(request);
    if (response.target !== undefined) {
      const target = validateConnectorResponseTarget(response.target, `${label}.target`, expected);
      if (target.kind !== "organization" || response.removed !== true || response.disconnected !== undefined || response.agentId !== undefined) {
        invalidConnectorCredentialResponse(`${label} has a contradictory organization removal result`);
      }
      const bindingId = connectorCredentialString(response.bindingId, `${label}.bindingId`);
      if (expected.kind !== "binding" || bindingId !== expected.bindingId) {
        invalidConnectorCredentialResponse(`${label}.bindingId does not match the request`);
      }
      return;
    }
    if (response.bindingId !== undefined || response.removed !== undefined || response.disconnected !== true) {
      invalidConnectorCredentialResponse(`${label} has a contradictory agent disconnect result`);
    }
    const agentId = connectorCredentialString(response.agentId, `${label}.agentId`);
    if (expected.kind === "agent" && agentId !== expected.agentId) {
      invalidConnectorCredentialResponse(`${label}.agentId does not match the request`);
    }
  };
}

function connectorApiKeyStatusValidator(
  connectorId: string,
  query?: OmegaConnectorApiKeyStatusQuery
): (value: unknown) => void {
  return (value) => {
    const label = "connector API-key response";
    const response = connectorCredentialEnvelope(
      value,
      "omega-os-connector-api-key/v1",
      label,
      ["schemaVersion", "generatedAt", "connectorId", "auth", "bindings"]
    );
    if (connectorCredentialString(response.connectorId, `${label}.connectorId`) !== connectorId) {
      invalidConnectorCredentialResponse(`${label}.connectorId does not match the request path`);
    }
    if (response.auth !== "api_key") invalidConnectorCredentialResponse(`${label}.auth must be api_key`);
    const expected = connectorCredentialStatusExpectation(query);
    validateUniqueConnectorBindings(response.bindings, `${label}.bindings`, (binding, itemLabel) =>
      validateConnectorApiKeyBinding(binding, itemLabel, connectorId, expected)
    );
  };
}

function connectorApiKeyMutationValidator(
  connectorId: string,
  request: OmegaConnectorApiKeyCredentialRequest | OmegaConnectorApiKeyRotateRequest,
  rotated: boolean
): (value: unknown) => void {
  return (value) => {
    const label = "connector API-key response";
    const response = connectorCredentialEnvelope(
      value,
      "omega-os-connector-api-key/v1",
      label,
      ["schemaVersion", "generatedAt", "ok", "accepted", "connected", "installed", "idempotent", "rotated", "binding"],
      request.apiKey
    );
    if (response.ok !== true || response.accepted !== true) {
      invalidConnectorCredentialResponse(`${label} must confirm ok and accepted`);
    }
    connectorCredentialBoolean(response.idempotent, `${label}.idempotent`);
    const responseRotated = connectorCredentialBoolean(response.rotated, `${label}.rotated`);
    if (!rotated && responseRotated) invalidConnectorCredentialResponse(`${label}.rotated contradicts connect`);
    const expected = connectorCredentialExpectation(request);
    const binding = validateConnectorApiKeyBinding(response.binding, `${label}.binding`, connectorId, expected);
    if (binding.target.kind === "agent") {
      const connected = connectorCredentialBoolean(response.connected, `${label}.connected`);
      if (response.installed !== undefined) {
        invalidConnectorCredentialResponse(`${label}.installed is invalid for an agent binding`);
      }
      if (connected !== (binding.state === "mounted")) {
        invalidConnectorCredentialResponse(`${label}.connected contradicts binding.state`);
      }
    } else if (response.connected !== undefined || response.installed !== true) {
      invalidConnectorCredentialResponse(`${label} has a contradictory organization installation result`);
    }
  };
}

function connectorApiKeyRemountValidator(
  connectorId: string,
  request: OmegaConnectorApiKeyRemountRequest
): (value: unknown) => void {
  return (value) => {
    const label = "connector API-key response";
    const response = connectorCredentialEnvelope(
      value,
      "omega-os-connector-api-key/v1",
      label,
      [
        "schemaVersion", "generatedAt", "ok", "connectorId", "agentId", "connected", "remounted", "binding"
      ]
    );
    if (response.ok !== true) invalidConnectorCredentialResponse(`${label}.ok must be true`);
    if (connectorCredentialString(response.connectorId, `${label}.connectorId`) !== connectorId) {
      invalidConnectorCredentialResponse(`${label}.connectorId does not match the request path`);
    }
    const expected = connectorCredentialExpectation(request);
    const binding = validateConnectorApiKeyBinding(response.binding, `${label}.binding`, connectorId, expected);
    if (binding.target.kind !== "agent") {
      invalidConnectorCredentialResponse(`${label}.binding cannot remount an organization installation`);
    }
    const agentId = connectorCredentialString(response.agentId, `${label}.agentId`);
    if (agentId !== binding.target.agentId) {
      invalidConnectorCredentialResponse(`${label}.agentId does not match binding.target.agentId`);
    }
    const connected = connectorCredentialBoolean(response.connected, `${label}.connected`);
    const remounted = connectorCredentialBoolean(response.remounted, `${label}.remounted`);
    if (connected !== (binding.state === "mounted") || remounted !== connected) {
      invalidConnectorCredentialResponse(`${label} mount outcome contradicts binding.state`);
    }
  };
}

function connectorApiKeyDisconnectValidator(
  connectorId: string,
  request: OmegaConnectorApiKeyDisconnectRequest
): (value: unknown) => void {
  return (value) => {
    const label = "connector API-key response";
    const response = connectorCredentialEnvelope(
      value,
      "omega-os-connector-api-key/v1",
      label,
      [
        "schemaVersion", "generatedAt", "ok", "connectorId", "bindingId", "target", "agentId",
        "disconnected", "detached", "removed"
      ]
    );
    if (response.ok !== true) invalidConnectorCredentialResponse(`${label}.ok must be true`);
    if (connectorCredentialString(response.connectorId, `${label}.connectorId`) !== connectorId) {
      invalidConnectorCredentialResponse(`${label}.connectorId does not match the request path`);
    }
    const expected = connectorCredentialExpectation(request);
    connectorCredentialBoolean(response.disconnected, `${label}.disconnected`);
    if (response.target !== undefined) {
      const target = validateConnectorResponseTarget(response.target, `${label}.target`, expected);
      if (target.kind !== "organization" || response.removed !== true || response.agentId !== undefined || response.detached !== undefined) {
        invalidConnectorCredentialResponse(`${label} has a contradictory organization removal result`);
      }
      const bindingId = connectorCredentialString(response.bindingId, `${label}.bindingId`);
      if (expected.kind !== "binding" || bindingId !== expected.bindingId) {
        invalidConnectorCredentialResponse(`${label}.bindingId does not match the request`);
      }
      return;
    }
    if (response.bindingId !== undefined || response.removed !== undefined) {
      invalidConnectorCredentialResponse(`${label} has a contradictory agent disconnect result`);
    }
    const agentId = connectorCredentialString(response.agentId, `${label}.agentId`);
    if (expected.kind === "agent" && agentId !== expected.agentId) {
      invalidConnectorCredentialResponse(`${label}.agentId does not match the request`);
    }
    connectorCredentialBoolean(response.detached, `${label}.detached`);
  };
}

type ConnectorEntityValidator = (value: unknown, label: string) => void;

function invalidConnectorResponse(message: string): never {
  throw new Error(message);
}

function connectorObject(value: unknown, label: string): Record<string, unknown> {
  if (!isJsonObject(value)) invalidConnectorResponse(`${label} must be an object`);
  return value;
}

function connectorArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) invalidConnectorResponse(`${label} must be an array`);
  return value;
}

function connectorString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) invalidConnectorResponse(`${label} must be a non-empty string`);
  return value;
}

function connectorInteger(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    invalidConnectorResponse(`${label} must be an integer >= ${minimum}`);
  }
  return value as number;
}

function optionalConnectorString(value: unknown, label: string): void {
  if (value !== undefined) connectorString(value, label);
}

function validateConnectorScope(value: unknown, label: string): void {
  const scope = connectorObject(value, label);
  connectorString(scope.connectorId, `${label}.connectorId`);
  connectorString(scope.accountId, `${label}.accountId`);
  optionalConnectorString(scope.orgId, `${label}.orgId`);
}

function connectorSuccess(value: unknown, label: string): Record<string, unknown> {
  const response = connectorObject(value, label);
  if (response.schemaVersion !== "omega-os-connector-data/v1") {
    invalidConnectorResponse(`${label}.schemaVersion is unsupported`);
  }
  connectorString(response.generatedAt, `${label}.generatedAt`);
  if (response.ok !== true) invalidConnectorResponse(`${label}.ok must be true`);
  return response;
}

const validateConnectorSource: ConnectorEntityValidator = (value, label) => {
  const source = connectorObject(value, label);
  validateConnectorScope(source, label);
  connectorString(source.id, `${label}.id`);
  connectorString(source.grantId, `${label}.grantId`);
  connectorString(source.providerAccountRef, `${label}.providerAccountRef`);
  if (!(["active", "paused", "error"] as const).includes(source.status as never)) {
    invalidConnectorResponse(`${label}.status is invalid`);
  }
  connectorInteger(source.retentionDays, `${label}.retentionDays`, 1);
  connectorObject(source.config, `${label}.config`);
  connectorString(source.createdAt, `${label}.createdAt`);
  connectorString(source.updatedAt, `${label}.updatedAt`);
  optionalConnectorString(source.error, `${label}.error`);
  optionalConnectorString(source.lastSyncedAt, `${label}.lastSyncedAt`);
};

const validateConnectorSync: ConnectorEntityValidator = (value, label) => {
  const sync = connectorObject(value, label);
  validateConnectorScope(sync, label);
  connectorString(sync.id, `${label}.id`);
  connectorString(sync.sourceId, `${label}.sourceId`);
  if (!(["incremental", "full"] as const).includes(sync.mode as never)) {
    invalidConnectorResponse(`${label}.mode is invalid`);
  }
  optionalConnectorString(sync.scheduleId, `${label}.scheduleId`);
  if (!(["queued", "running", "succeeded", "failed"] as const).includes(sync.status as never)) {
    invalidConnectorResponse(`${label}.status is invalid`);
  }
  connectorInteger(sync.attempt, `${label}.attempt`);
  connectorString(sync.idempotencyKey, `${label}.idempotencyKey`);
  const counts = connectorObject(sync.counts, `${label}.counts`);
  for (const key of ["received", "created", "updated", "unchanged"] as const) {
    connectorInteger(counts[key], `${label}.counts.${key}`);
  }
  for (const [index, item] of connectorArray(sync.errors, `${label}.errors`).entries()) {
    const error = connectorObject(item, `${label}.errors[${index}]`);
    connectorString(error.message, `${label}.errors[${index}].message`);
    optionalConnectorString(error.code, `${label}.errors[${index}].code`);
    optionalConnectorString(error.externalId, `${label}.errors[${index}].externalId`);
  }
  connectorString(sync.createdAt, `${label}.createdAt`);
  connectorString(sync.updatedAt, `${label}.updatedAt`);
  for (const field of [
    "leaseOwner",
    "leaseClaimedAt",
    "heartbeatAt",
    "leaseExpiresAt",
    "leaseExpiredAt",
    "startedAt",
    "completedAt"
  ] as const) {
    optionalConnectorString(sync[field], `${label}.${field}`);
  }
};

function validateConnectorSyncScheduleCadence(value: unknown, label: string): void {
  const cadence = connectorObject(value, label);
  if (cadence.kind === "interval") {
    connectorInteger(cadence.ms, `${label}.ms`, 1_000);
    return;
  }
  if (cadence.kind === "cron") {
    connectorString(cadence.expr, `${label}.expr`);
    optionalConnectorString(cadence.tz, `${label}.tz`);
    return;
  }
  invalidConnectorResponse(`${label}.kind is invalid`);
}

const validateConnectorSyncSchedule: ConnectorEntityValidator = (value, label) => {
  const schedule = connectorObject(value, label);
  validateConnectorScope(schedule, label);
  for (const field of ["id", "sourceId", "title", "nextRunAt", "createdAt", "updatedAt"] as const) {
    connectorString(schedule[field], `${label}.${field}`);
  }
  validateConnectorSyncScheduleCadence(schedule.cadence, `${label}.cadence`);
  if (!(["incremental", "full"] as const).includes(schedule.mode as never)) {
    invalidConnectorResponse(`${label}.mode is invalid`);
  }
  if (typeof schedule.enabled !== "boolean") invalidConnectorResponse(`${label}.enabled must be a boolean`);
  connectorInteger(schedule.runCount, `${label}.runCount`);
  optionalConnectorString(schedule.lastRunAt, `${label}.lastRunAt`);
  optionalConnectorString(schedule.lastSyncId, `${label}.lastSyncId`);
  if (schedule.lastRunHash !== undefined) {
    const hash = connectorString(schedule.lastRunHash, `${label}.lastRunHash`);
    if (!/^sha256-[a-f0-9]{64}$/u.test(hash)) invalidConnectorResponse(`${label}.lastRunHash must be a SHA-256 hash`);
  }
  if (
    schedule.lastRunStatus !== undefined &&
    !(["queued", "skipped"] as const).includes(schedule.lastRunStatus as never)
  ) {
    invalidConnectorResponse(`${label}.lastRunStatus is invalid`);
  }
};

const validateConnectorSyncScheduleRun: ConnectorEntityValidator = (value, label) => {
  const run = connectorObject(value, label);
  validateConnectorScope(run, label);
  for (const field of ["id", "scheduleId", "sourceId", "scheduledFor", "firedAt"] as const) {
    connectorString(run[field], `${label}.${field}`);
  }
  connectorInteger(run.sequence, `${label}.sequence`, 1);
  if (!(["queued", "skipped"] as const).includes(run.status as never)) {
    invalidConnectorResponse(`${label}.status is invalid`);
  }
  if (!(["incremental", "full"] as const).includes(run.mode as never)) {
    invalidConnectorResponse(`${label}.mode is invalid`);
  }
  connectorString(run.idempotencyKey, `${label}.idempotencyKey`);
  if (typeof run.manual !== "boolean") invalidConnectorResponse(`${label}.manual must be a boolean`);
  optionalConnectorString(run.syncId, `${label}.syncId`);
  optionalConnectorString(run.note, `${label}.note`);
  connectorInteger(run.missedWindows, `${label}.missedWindows`);
  for (const field of ["previousHash", "hash"] as const) {
    if (field === "previousHash" && run[field] === undefined) continue;
    const hash = connectorString(run[field], `${label}.${field}`);
    if (!/^sha256-[a-f0-9]{64}$/u.test(hash)) invalidConnectorResponse(`${label}.${field} must be a SHA-256 hash`);
  }
};

const validateConnectorRecord: ConnectorEntityValidator = (value, label) => {
  const record = connectorObject(value, label);
  validateConnectorScope(record, label);
  for (const field of ["id", "sourceId", "externalId", "type", "status", "checksum", "ingestedAt", "updatedAt"] as const) {
    connectorString(record[field], `${label}.${field}`);
  }
  if (typeof record.title !== "string" || typeof record.content !== "string") {
    invalidConnectorResponse(`${label}.title and ${label}.content must be strings`);
  }
  if (!("data" in record)) invalidConnectorResponse(`${label}.data is required`);
  connectorObject(record.metadata, `${label}.metadata`);
  connectorInteger(record.version, `${label}.version`, 1);
  optionalConnectorString(record.occurredAt, `${label}.occurredAt`);
  optionalConnectorString(record.sourceUpdatedAt, `${label}.sourceUpdatedAt`);
  const provenance = connectorObject(record.provenance, `${label}.provenance`);
  validateConnectorScope(provenance, `${label}.provenance`);
  for (const field of ["sourceId", "externalId", "syncId"] as const) {
    connectorString(provenance[field], `${label}.provenance.${field}`);
  }
};

const validateConnectorReplayReceipt: ConnectorEntityValidator = (value, label) => {
  const receipt = connectorObject(value, label);
  validateConnectorScope(receipt, label);
  for (const field of ["id", "idempotencyKey", "bundleChecksum", "createdAt"] as const) {
    connectorString(receipt[field], `${label}.${field}`);
  }
  for (const field of ["sourceCount", "recordCount", "created", "updated", "unchanged"] as const) {
    connectorInteger(receipt[field], `${label}.${field}`);
  }
};

const validateConnectorEmission: ConnectorEntityValidator = (value, label) => {
  const emission = connectorObject(value, label);
  for (const field of ["id", "at", "bindingId", "recordId", "recordChecksum"] as const) {
    connectorString(emission[field], `${label}.${field}`);
  }
  if (emission.status !== "recorded" || emission.eventType !== "connector.record.emitted") {
    invalidConnectorResponse(`${label} has an invalid status or eventType`);
  }
  connectorInteger(emission.recordVersion, `${label}.recordVersion`, 1);
  if (typeof emission.fanoutRequested !== "boolean") {
    invalidConnectorResponse(`${label}.fanoutRequested must be a boolean`);
  }
  const deliveries = connectorObject(emission.deliveries, `${label}.deliveries`);
  for (const field of ["total", "pending", "delivered", "failed"] as const) {
    connectorInteger(deliveries[field], `${label}.deliveries.${field}`);
  }
};

function validateConnectorPage(value: unknown, label: string, numericCursor = false): void {
  const page = connectorObject(value, label);
  connectorInteger(page.total, `${label}.total`);
  if (page.nextCursor !== undefined) {
    const cursor = connectorString(page.nextCursor, `${label}.nextCursor`);
    if (numericCursor && !/^[1-9]\d*$/u.test(cursor)) {
      invalidConnectorResponse(`${label}.nextCursor must be a positive event sequence number`);
    }
  }
}

function connectorEntityResponseValidator(
  key: string,
  validateEntity: ConnectorEntityValidator,
  options: { readonly deleted?: boolean; readonly duplicate?: boolean; readonly accepted?: boolean } = {}
): (value: unknown) => void {
  return (value) => {
    const response = connectorSuccess(value, "connector response");
    validateEntity(response[key], `connector response.${key}`);
    if (options.deleted && response.deleted !== true) invalidConnectorResponse("connector response.deleted must be true");
    if (options.duplicate && typeof response.duplicate !== "boolean") {
      invalidConnectorResponse("connector response.duplicate must be a boolean");
    }
    if (options.accepted) connectorInteger(response.accepted, "connector response.accepted");
  };
}

function connectorPageResponseValidator(
  key: string,
  validateEntity: ConnectorEntityValidator,
  options: { readonly query?: boolean; readonly numericCursor?: boolean } = {}
): (value: unknown) => void {
  return (value) => {
    const response = connectorSuccess(value, "connector response");
    for (const [index, item] of connectorArray(response[key], `connector response.${key}`).entries()) {
      validateEntity(item, `connector response.${key}[${index}]`);
    }
    validateConnectorPage(response.page, "connector response.page", options.numericCursor);
    if (options.query) connectorString(response.query, "connector response.query");
  };
}

const validateConnectorOverviewResponse = (value: unknown): void => {
  const response = connectorSuccess(value, "connector response");
  const data = connectorObject(response.data, "connector response.data");
  validateConnectorScope(data, "connector response.data");
  for (const field of ["sources", "records", "documents", "replays"] as const) {
    connectorInteger(data[field], `connector response.data.${field}`);
  }
  const syncs = connectorObject(data.syncs, "connector response.data.syncs");
  for (const field of ["queued", "running", "succeeded", "failed"] as const) {
    connectorInteger(syncs[field], `connector response.data.syncs.${field}`);
  }
  const recordEvents = connectorObject(data.recordEvents, "connector response.data.recordEvents");
  if (typeof recordEvents.available !== "boolean") {
    invalidConnectorResponse("connector response.data.recordEvents.available must be a boolean");
  }
  connectorInteger(recordEvents.emissions, "connector response.data.recordEvents.emissions");
  if (recordEvents.available) connectorString(recordEvents.bindingId, "connector response.data.recordEvents.bindingId");
};

const validateConnectorExportResponse = (value: unknown): void => {
  const response = connectorSuccess(value, "connector response");
  const bundle = connectorObject(response.bundle, "connector response.bundle");
  if (bundle.schemaVersion !== "omega-os-connector-data/v1" || bundle.kind !== "connector-data-export") {
    invalidConnectorResponse("connector response.bundle has an unsupported schema or kind");
  }
  validateConnectorScope(bundle.scope, "connector response.bundle.scope");
  for (const [index, source] of connectorArray(bundle.sources, "connector response.bundle.sources").entries()) {
    validateConnectorSource(source, `connector response.bundle.sources[${index}]`);
  }
  for (const [index, record] of connectorArray(bundle.records, "connector response.bundle.records").entries()) {
    validateConnectorRecord(record, `connector response.bundle.records[${index}]`);
  }
  const checksum = connectorString(bundle.checksum, "connector response.bundle.checksum");
  if (!/^[a-f0-9]{64}$/iu.test(checksum)) {
    invalidConnectorResponse("connector response.bundle.checksum must be exactly 64 hexadecimal characters");
  }
  validateConnectorPage(response.page, "connector response.page");
  if (response.page !== null && typeof response.page === "object" && !Array.isArray(response.page)) {
    const sourceTotal = (response.page as Record<string, unknown>).sourceTotal;
    if (sourceTotal !== undefined) connectorInteger(sourceTotal, "connector response.page.sourceTotal");
  }
};

const validateConnectorReplayResponse = connectorEntityResponseValidator("receipt", validateConnectorReplayReceipt, {
  duplicate: true
});
const validateConnectorSourceResponse = connectorEntityResponseValidator("source", validateConnectorSource);
const validateConnectorSourceDeleteResponse = connectorEntityResponseValidator("source", validateConnectorSource, { deleted: true });
const validateConnectorSyncResponse = connectorEntityResponseValidator("sync", validateConnectorSync);
const validateConnectorSyncMutationResponse = connectorEntityResponseValidator("sync", validateConnectorSync, { duplicate: true });
const validateConnectorSyncScheduleResponse = connectorEntityResponseValidator("schedule", validateConnectorSyncSchedule);
const validateConnectorSyncScheduleDeleteResponse = connectorEntityResponseValidator(
  "schedule",
  validateConnectorSyncSchedule,
  { deleted: true }
);
const validateConnectorSyncSchedulesResponse = connectorPageResponseValidator("schedules", validateConnectorSyncSchedule);
const validateConnectorSyncScheduleRunsResponse = connectorPageResponseValidator("runs", validateConnectorSyncScheduleRun);
const validateConnectorSyncScheduleFireResponse = (value: unknown): void => {
  const response = connectorSuccess(value, "connector response");
  validateConnectorSyncSchedule(response.schedule, "connector response.schedule");
  validateConnectorSyncScheduleRun(response.run, "connector response.run");
  if (response.sync !== undefined) validateConnectorSync(response.sync, "connector response.sync");
  if (typeof response.duplicate !== "boolean") {
    invalidConnectorResponse("connector response.duplicate must be a boolean");
  }
};
const validateConnectorIngestResponse = connectorEntityResponseValidator("sync", validateConnectorSync, {
  duplicate: true,
  accepted: true
});
const validateConnectorRecordResponse = connectorEntityResponseValidator("record", validateConnectorRecord);
const validateConnectorRecordDeleteResponse = connectorEntityResponseValidator("record", validateConnectorRecord, { deleted: true });
const validateConnectorDocumentResponse = connectorEntityResponseValidator("document", validateConnectorRecord);
const validateConnectorEmissionResponse = connectorEntityResponseValidator("emission", validateConnectorEmission);
const validateConnectorEmitResponse = connectorEntityResponseValidator("emission", validateConnectorEmission, { duplicate: true });
const validateConnectorSourcesResponse = connectorPageResponseValidator("sources", validateConnectorSource);
const validateConnectorSyncsResponse = connectorPageResponseValidator("syncs", validateConnectorSync);
const validateConnectorRecordsResponse = connectorPageResponseValidator("records", validateConnectorRecord);
const validateConnectorSearchResponse = connectorPageResponseValidator("records", validateConnectorRecord, { query: true });
const validateConnectorDocumentsResponse = connectorPageResponseValidator("documents", validateConnectorRecord);
const validateConnectorEmissionsResponse = connectorPageResponseValidator("emissions", validateConnectorEmission, {
  numericCursor: true
});
const validateConnectorReplaysResponse = connectorPageResponseValidator("replays", validateConnectorReplayReceipt);
const validateConnectorReplayReceiptResponse = connectorEntityResponseValidator("replay", validateConnectorReplayReceipt);

/** Connectors (`/os/connectors`) — catalog/control plus connector-owned data, sync, and retrieval APIs. */
export class OmegaConnectorsResource {
  constructor(private readonly t: OmegaTransport) {}
  list<T = OmegaJsonValue>(): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: "/os/connectors" });
  }
  get<T = OmegaJsonValue>(id: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/connectors/${seg(id)}` });
  }
  tools<T = OmegaJsonValue>(id: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/connectors/${seg(id)}/tools` });
  }
  oauthStatus<T = OmegaConnectorOAuthStatusResponse>(
    id: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/oauth`,
      ...requestOverrides(options),
      validateResponse: connectorOAuthStatusValidator(id)
    });
  }
  startOAuth(
    id: string,
    body: OmegaConnectorOrganizationTargetRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<OmegaConnectorOAuthOrganizationStartResponse>;
  startOAuth(
    id: string,
    body: OmegaConnectorAgentRequest | OmegaConnectorAgentTargetRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<OmegaConnectorOAuthAgentStartResponse>;
  startOAuth<T = OmegaConnectorOAuthStartResponse>(
    id: string,
    body: OmegaConnectorOAuthStartRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T>;
  startOAuth<T = OmegaConnectorOAuthStartResponse>(
    id: string,
    body: OmegaConnectorOAuthStartRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const normalized = normalizeConnectorCredentialRequest(body);
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/oauth/start`,
      body: normalized,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: connectorOAuthStartValidator(id, normalized)
    });
  }
  remountOAuth<T = OmegaConnectorOAuthRemountResponse>(
    id: string,
    body: OmegaConnectorOAuthRemountRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const normalized = normalizeConnectorCredentialRequest(body);
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/oauth/remount`,
      body: normalized,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: connectorOAuthRemountValidator(id, normalized)
    });
  }
  disconnectOAuth(
    id: string,
    body: OmegaConnectorAgentRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<OmegaConnectorOAuthAgentDisconnectResponse>;
  disconnectOAuth<T = OmegaConnectorOAuthDisconnectResponse>(
    id: string,
    body: OmegaConnectorOAuthDisconnectRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T>;
  disconnectOAuth<T = OmegaConnectorOAuthDisconnectResponse>(
    id: string,
    body: OmegaConnectorOAuthDisconnectRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const normalized = normalizeConnectorCredentialRequest(body);
    return this.t.request<T>({
      method: "DELETE",
      path: `/os/connectors/${seg(id)}/oauth`,
      body: normalized,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: connectorOAuthDisconnectValidator(id, normalized)
    });
  }
  apiKeyStatus(
    id: string,
    query: { readonly agentId: string },
    options?: OmegaRequestOptions
  ): OmegaApiPromise<OmegaConnectorApiKeyAgentStatusResponse>;
  apiKeyStatus<T = OmegaConnectorApiKeyStatusResponse>(
    id: string,
    query?: OmegaConnectorApiKeyStatusQuery,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T>;
  apiKeyStatus<T = OmegaConnectorApiKeyStatusResponse>(
    id: string,
    query?: OmegaConnectorApiKeyStatusQuery,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const normalized = normalizeConnectorCredentialStatusQuery(query);
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/api-key`,
      ...(normalized !== undefined
        ? { query: { agentId: normalized.agentId } }
        : {}),
      ...requestOverrides(options),
      validateResponse: connectorApiKeyStatusValidator(id, normalized)
    });
  }
  /** Supplies a one-time hosted-connector API key. The method returns a connector credential mutation response. */
  connectApiKey(
    id: string,
    body: OmegaConnectorApiKeyAgentCredentialRequest | OmegaConnectorApiKeyAgentTargetCredentialRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<OmegaConnectorApiKeyAgentMutationResponse>;
  connectApiKey(
    id: string,
    body: OmegaConnectorApiKeyOrganizationTargetCredentialRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<OmegaConnectorApiKeyOrganizationMutationResponse>;
  connectApiKey<T = OmegaConnectorApiKeyMutationResponse>(
    id: string,
    body: OmegaConnectorApiKeyCredentialRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T>;
  connectApiKey<T = OmegaConnectorApiKeyMutationResponse>(
    id: string,
    body: OmegaConnectorApiKeyCredentialRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const normalized = normalizeConnectorCredentialRequest(body, true);
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/api-key/connect`,
      body: normalized,
      ...connectorApiKeyMutationRequestOverrides(options),
      validateResponse: connectorApiKeyMutationValidator(id, normalized, false)
    });
  }
  /** Replaces an existing hosted-connector API key without exposing either credential generation. */
  rotateApiKey(
    id: string,
    body: OmegaConnectorApiKeyAgentCredentialRequest | OmegaConnectorApiKeyAgentTargetCredentialRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<OmegaConnectorApiKeyAgentMutationResponse>;
  rotateApiKey<T = OmegaConnectorApiKeyMutationResponse>(
    id: string,
    body: OmegaConnectorApiKeyRotateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T>;
  rotateApiKey<T = OmegaConnectorApiKeyMutationResponse>(
    id: string,
    body: OmegaConnectorApiKeyRotateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const normalized = normalizeConnectorCredentialRequest(body, true);
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/api-key/rotate`,
      body: normalized,
      ...connectorApiKeyMutationRequestOverrides(options),
      validateResponse: connectorApiKeyMutationValidator(id, normalized, true)
    });
  }
  remountApiKey<T = OmegaConnectorApiKeyRemountResponse>(
    id: string,
    body: OmegaConnectorApiKeyRemountRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const normalized = normalizeConnectorCredentialRequest(body);
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/api-key/remount`,
      body: normalized,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: connectorApiKeyRemountValidator(id, normalized)
    });
  }
  disconnectApiKey(
    id: string,
    body: OmegaConnectorAgentRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<OmegaConnectorApiKeyAgentDisconnectResponse>;
  disconnectApiKey<T = OmegaConnectorApiKeyDisconnectResponse>(
    id: string,
    body: OmegaConnectorApiKeyDisconnectRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T>;
  disconnectApiKey<T = OmegaConnectorApiKeyDisconnectResponse>(
    id: string,
    body: OmegaConnectorApiKeyDisconnectRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const normalized = normalizeConnectorCredentialRequest(body);
    return this.t.request<T>({
      method: "DELETE",
      path: `/os/connectors/${seg(id)}/api-key`,
      query: {
        agentId: "agentId" in normalized ? normalized.agentId : undefined,
        bindingId: "bindingId" in normalized ? normalized.bindingId : undefined
      },
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: connectorApiKeyDisconnectValidator(id, normalized)
    });
  }
  connect<T = OmegaJsonValue>(id: string, body?: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: `/os/connectors/${seg(id)}/connect`,
      ...(body !== undefined ? { body } : {}),
      ...requestOverrides(options)
    });
  }
  test<T = OmegaJsonValue>(id: string, body?: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request({
      method: "POST",
      path: `/os/connectors/${seg(id)}/test`,
      ...(body !== undefined ? { body } : {}),
      ...requestOverrides(options)
    });
  }
  build<T = OmegaJsonValue>(body: unknown, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request({ method: "POST", path: "/os/connectors/build", body, ...requestOverrides(options) });
  }
  remove<T = OmegaJsonValue>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T>;
  remove<T = OmegaJsonValue>(
    id: string,
    selector: { readonly agent?: string },
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T>;
  remove<T = OmegaJsonValue>(
    id: string,
    selectorOrOptions?: OmegaRequestOptions | { readonly agent?: string },
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const hasSelector =
      options !== undefined ||
      (selectorOrOptions !== undefined && Object.prototype.hasOwnProperty.call(selectorOrOptions, "agent"));
    const selector = hasSelector ? (selectorOrOptions as { readonly agent?: string }) : undefined;
    const requestOptions = hasSelector ? options : (selectorOrOptions as OmegaRequestOptions | undefined);
    return this.t.request({
      method: "DELETE",
      path: `/os/connectors/${seg(id)}`,
      ...(selector?.agent !== undefined ? { query: { agent: selector.agent } } : {}),
      ...requestOverrides(requestOptions)
    });
  }
  data<T = OmegaConnectorDataOverviewResponse>(id: string, query?: OmegaConnectorDataScopeQuery): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/data`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorOverviewResponse
    });
  }
  listRecordWebhooks<T = OmegaConnectorRecordWebhookSubscriptionsResponse>(
    id: string,
    options: OmegaConnectorRecordWebhookScopeOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/data/webhooks`,
      query: connectorRecordWebhookScope(options),
      ...connectorRecordWebhookRequestOverrides(options),
      validateResponse: connectorRecordWebhookSubscriptionsValidator(options)
    });
  }
  createRecordWebhook<T = OmegaConnectorRecordWebhookCreateResponse>(
    id: string,
    options: OmegaConnectorRecordWebhookCreateOptions
  ): OmegaApiPromise<T> {
    const body = {
      ...connectorRecordWebhookScope(options),
      url: options.url,
      ...(options.description !== undefined ? { description: options.description } : {}),
      ...(options.signingSecret !== undefined ? { signingSecret: options.signingSecret } : {}),
      ...(options.retryPolicy !== undefined ? { retryPolicy: options.retryPolicy } : {}),
      ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {})
    };
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/data/webhooks`,
      body,
      ...connectorRecordWebhookRequestOverrides(options),
      validateResponse: connectorRecordWebhookSubscriptionValidator(
        options,
        {
          expectedStatus: "active",
          requireDuplicate: true,
          ...(options.signingSecret !== undefined ? { submittedSecret: options.signingSecret } : {})
        }
      )
    });
  }
  getRecordWebhook<T = OmegaConnectorRecordWebhookSubscriptionResponse>(
    id: string,
    subscriptionId: string,
    options: OmegaConnectorRecordWebhookScopeOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/data/webhooks/${seg(subscriptionId)}`,
      query: connectorRecordWebhookScope(options),
      ...connectorRecordWebhookRequestOverrides(options),
      validateResponse: connectorRecordWebhookSubscriptionValidator(options, { expectedSubscriptionId: subscriptionId })
    });
  }
  deleteRecordWebhook<T = OmegaConnectorRecordWebhookSubscriptionResponse>(
    id: string,
    subscriptionId: string,
    options: OmegaConnectorRecordWebhookScopeOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "DELETE",
      path: `/os/connectors/${seg(id)}/data/webhooks/${seg(subscriptionId)}`,
      body: connectorRecordWebhookScope(options),
      ...connectorRecordWebhookRequestOverrides(options),
      maxRetries: 0,
      validateResponse: connectorRecordWebhookSubscriptionValidator(options, {
        expectedSubscriptionId: subscriptionId,
        expectedStatus: "disabled"
      })
    });
  }
  rotateRecordWebhookSecret<T = OmegaConnectorRecordWebhookSubscriptionResponse>(
    id: string,
    subscriptionId: string,
    options: OmegaConnectorRecordWebhookRotateSigningSecretOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/data/webhooks/${seg(subscriptionId)}/signing-secret`,
      body: { ...connectorRecordWebhookScope(options), signingSecret: options.signingSecret },
      ...connectorRecordWebhookRequestOverrides(options),
      maxRetries: 0,
      validateResponse: connectorRecordWebhookSubscriptionValidator(options, {
        expectedSubscriptionId: subscriptionId,
        submittedSecret: options.signingSecret
      })
    });
  }
  testRecordWebhook<T = OmegaConnectorRecordWebhookTestResponse>(
    id: string,
    subscriptionId: string,
    options: OmegaConnectorRecordWebhookScopeOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/data/webhooks/${seg(subscriptionId)}/test`,
      body: connectorRecordWebhookScope(options),
      ...connectorRecordWebhookRequestOverrides(options),
      maxRetries: 0,
      validateResponse: connectorRecordWebhookTestValidator(options, subscriptionId)
    });
  }
  sources<T = OmegaConnectorSourcesResponse>(id: string, query?: OmegaConnectorDataPageQuery): OmegaApiPromise<T> {
    return this.listSources<T>(id, query);
  }
  listSources<T = OmegaConnectorSourcesResponse>(id: string, query?: OmegaConnectorDataPageQuery): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/sources`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorSourcesResponse
    });
  }
  createSource<T = OmegaConnectorSourceResponse>(
    id: string,
    body: OmegaConnectorSourceCreateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/sources`,
      body,
      ...requestOverrides(options),
      // Source creation has no payload-aware local receipt. Never repeat it after an ambiguous transport failure.
      maxRetries: 0,
      validateResponse: validateConnectorSourceResponse
    });
  }
  getSource<T = OmegaConnectorSourceResponse>(
    id: string,
    sourceId: string,
    query?: OmegaConnectorDataScopeQuery
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/sources/${seg(sourceId)}`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorSourceResponse
    });
  }
  removeSource<T = OmegaConnectorSourceDeleteResponse>(
    id: string,
    sourceId: string,
    query?: OmegaConnectorDataScopeQuery,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "DELETE",
      path: `/os/connectors/${seg(id)}/sources/${seg(sourceId)}`,
      ...(query ? { query } : {}),
      ...requestOverrides(options),
      // A lost response can mean the canonical delete committed. Repeating could collapse that ambiguity into 404.
      maxRetries: 0,
      validateResponse: validateConnectorSourceDeleteResponse
    });
  }
  syncs<T = OmegaConnectorSyncsResponse>(id: string, query?: OmegaConnectorSyncFilterQuery): OmegaApiPromise<T> {
    return this.listSyncs<T>(id, query);
  }
  listSyncs<T = OmegaConnectorSyncsResponse>(id: string, query?: OmegaConnectorSyncFilterQuery): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/syncs`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorSyncsResponse
    });
  }
  startSync<T = OmegaConnectorSyncMutationResponse>(
    id: string,
    body: OmegaConnectorSyncStartRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/syncs`,
      body,
      ...connectorDataIdempotencyOverrides(body, options),
      validateResponse: validateConnectorSyncMutationResponse
    });
  }
  getSync<T = OmegaConnectorSyncResponse>(id: string, syncId: string, query?: OmegaConnectorDataScopeQuery): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/syncs/${seg(syncId)}`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorSyncResponse
    });
  }
  claimSync<T = OmegaConnectorSyncMutationResponse>(
    id: string,
    syncId: string,
    body: OmegaConnectorSyncClaimRequest,
    options: OmegaConnectorSyncLeaseOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/syncs/${seg(syncId)}/claim`,
      body,
      ...syncLeaseRequestOverrides(options),
      validateResponse: validateConnectorSyncMutationResponse
    });
  }
  heartbeatSync<T = OmegaConnectorSyncResponse>(
    id: string,
    syncId: string,
    body: OmegaConnectorSyncHeartbeatRequest,
    options: OmegaConnectorSyncLeaseOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/syncs/${seg(syncId)}/heartbeat`,
      body,
      ...syncLeaseRequestOverrides(options),
      validateResponse: validateConnectorSyncResponse
    });
  }
  commitSync<T = OmegaConnectorSyncMutationResponse>(
    id: string,
    syncId: string,
    body: OmegaConnectorSyncCommitRequest,
    options: OmegaConnectorSyncLeaseOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/syncs/${seg(syncId)}/commit`,
      body,
      ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
      ...syncLeaseRequestOverrides(options),
      validateResponse: validateConnectorSyncMutationResponse
    });
  }
  failSync<T = OmegaConnectorSyncMutationResponse>(
    id: string,
    syncId: string,
    body: OmegaConnectorSyncFailRequest,
    options: OmegaConnectorSyncLeaseOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/syncs/${seg(syncId)}/fail`,
      body,
      ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
      ...syncLeaseRequestOverrides(options),
      validateResponse: validateConnectorSyncMutationResponse
    });
  }
  listSyncSchedules<T = OmegaConnectorSyncSchedulesResponse>(
    id: string,
    query?: OmegaConnectorDataPageQuery
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/sync-schedules`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorSyncSchedulesResponse
    });
  }
  createSyncSchedule<T = OmegaConnectorSyncScheduleResponse>(
    id: string,
    body: OmegaConnectorSyncScheduleCreateRequest,
    query?: OmegaConnectorDataScopeQuery,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/sync-schedules`,
      body,
      ...(query ? { query } : {}),
      ...requestOverrides(options),
      // Creation has no server-side idempotency receipt. Never repeat it after an ambiguous transport failure.
      maxRetries: 0,
      validateResponse: validateConnectorSyncScheduleResponse
    });
  }
  getSyncSchedule<T = OmegaConnectorSyncScheduleResponse>(
    id: string,
    scheduleId: string,
    query?: OmegaConnectorDataScopeQuery
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/sync-schedules/${seg(scheduleId)}`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorSyncScheduleResponse
    });
  }
  updateSyncSchedule<T = OmegaConnectorSyncScheduleResponse>(
    id: string,
    scheduleId: string,
    body: OmegaConnectorSyncScheduleUpdateRequest,
    query?: OmegaConnectorDataScopeQuery,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "PATCH",
      path: `/os/connectors/${seg(id)}/sync-schedules/${seg(scheduleId)}`,
      body,
      ...(query ? { query } : {}),
      ...requestOverrides(options),
      validateResponse: validateConnectorSyncScheduleResponse
    });
  }
  deleteSyncSchedule<T = OmegaConnectorSyncScheduleDeleteResponse>(
    id: string,
    scheduleId: string,
    query?: OmegaConnectorDataScopeQuery,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "DELETE",
      path: `/os/connectors/${seg(id)}/sync-schedules/${seg(scheduleId)}`,
      ...(query ? { query } : {}),
      ...requestOverrides(options),
      // A lost delete response is outcome-ambiguous; do not collapse it into a later not-found response.
      maxRetries: 0,
      validateResponse: validateConnectorSyncScheduleDeleteResponse
    });
  }
  runSyncSchedule<T = OmegaConnectorSyncScheduleFireResponse>(
    id: string,
    scheduleId: string,
    body: OmegaConnectorSyncScheduleFireRequest = {},
    query?: OmegaConnectorDataScopeQuery,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/sync-schedules/${seg(scheduleId)}/run`,
      body,
      ...(query ? { query } : {}),
      ...connectorDataIdempotencyOverrides(body, options),
      validateResponse: validateConnectorSyncScheduleFireResponse
    });
  }
  listSyncScheduleRuns<T = OmegaConnectorSyncScheduleRunsResponse>(
    id: string,
    scheduleId: string,
    query?: OmegaConnectorDataPageQuery
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/sync-schedules/${seg(scheduleId)}/runs`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorSyncScheduleRunsResponse
    });
  }
  records<T = OmegaConnectorRecordsResponse>(id: string, query?: OmegaConnectorRecordFilterQuery): OmegaApiPromise<T> {
    return this.listRecords<T>(id, query);
  }
  listRecords<T = OmegaConnectorRecordsResponse>(id: string, query?: OmegaConnectorRecordFilterQuery): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/records`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorRecordsResponse
    });
  }
  ingestRecords<T = OmegaConnectorRecordsIngestResponse>(
    id: string,
    body: OmegaConnectorRecordsIngestRequest,
    options: OmegaConnectorSyncLeaseOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/records`,
      body,
      ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
      ...syncLeaseRequestOverrides(options),
      validateResponse: validateConnectorIngestResponse
    });
  }
  getRecord<T = OmegaConnectorRecordResponse>(
    id: string,
    recordId: string,
    query?: OmegaConnectorDataScopeQuery
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/records/${seg(recordId)}`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorRecordResponse
    });
  }
  removeRecord<T = OmegaConnectorRecordDeleteResponse>(
    id: string,
    recordId: string,
    query?: OmegaConnectorDataScopeQuery,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "DELETE",
      path: `/os/connectors/${seg(id)}/records/${seg(recordId)}`,
      ...(query ? { query } : {}),
      ...requestOverrides(options),
      // Canonical connector-data deletes are intentionally not retried after any outcome-unknown failure.
      maxRetries: 0,
      validateResponse: validateConnectorRecordDeleteResponse
    });
  }
  emitRecord<T = OmegaConnectorRecordEmitResponse>(
    id: string,
    recordId: string,
    body: OmegaConnectorRecordEmitRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/records/${seg(recordId)}/emit`,
      body,
      ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
      ...requestOverrides(options),
      validateResponse: validateConnectorEmitResponse
    });
  }
  listRecordEmissions<T = OmegaConnectorRecordEmissionsResponse>(
    id: string,
    recordId: string,
    query?: OmegaConnectorRecordEmissionPageQuery
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/records/${seg(recordId)}/emissions`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorEmissionsResponse
    });
  }
  getRecordEmission<T = OmegaConnectorRecordEmissionResponse>(
    id: string,
    recordId: string,
    emissionId: string,
    query?: OmegaConnectorDataScopeQuery
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/records/${seg(recordId)}/emissions/${seg(emissionId)}`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorEmissionResponse
    });
  }
  redriveRecordEmission<T = OmegaConnectorRecordEmissionResponse>(
    id: string,
    recordId: string,
    emissionId: string,
    body: OmegaConnectorRecordEmissionRedriveRequest = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/records/${seg(recordId)}/emissions/${seg(emissionId)}/redrive`,
      body,
      ...requestOverrides(options),
      // Redrive may already have dispatched a webhook when its HTTP response is lost.
      maxRetries: 0,
      validateResponse: validateConnectorEmissionResponse
    });
  }
  documents<T = OmegaConnectorDocumentsResponse>(id: string, query?: OmegaConnectorRecordFilterQuery): OmegaApiPromise<T> {
    return this.listDocuments<T>(id, query);
  }
  listDocuments<T = OmegaConnectorDocumentsResponse>(id: string, query?: OmegaConnectorRecordFilterQuery): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/documents`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorDocumentsResponse
    });
  }
  getDocument<T = OmegaConnectorDocumentResponse>(
    id: string,
    recordId: string,
    query?: OmegaConnectorDataScopeQuery
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/documents/${seg(recordId)}`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorDocumentResponse
    });
  }
  search<T = OmegaConnectorSearchResponse>(id: string, query: OmegaConnectorSearchQuery): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/search`,
      query,
      validateResponse: validateConnectorSearchResponse
    });
  }
  exportData<T = OmegaConnectorExportResponse>(id: string, query?: OmegaConnectorRecordFilterQuery): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/export`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorExportResponse
    });
  }
  queryData<T = OmegaConnectorRecordsResponse>(
    id: string,
    body: OmegaConnectorQueryRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/query`,
      body,
      ...requestOverrides(options),
      validateResponse: validateConnectorRecordsResponse
    });
  }
  replay<T = OmegaConnectorReplayResponse>(
    id: string,
    body: OmegaConnectorReplayRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/connectors/${seg(id)}/replay`,
      body,
      ...connectorDataIdempotencyOverrides(body, options),
      validateResponse: validateConnectorReplayResponse
    });
  }
  replays<T = OmegaConnectorReplaysResponse>(id: string, query?: OmegaConnectorDataPageQuery): OmegaApiPromise<T> {
    return this.listReplays<T>(id, query);
  }
  listReplays<T = OmegaConnectorReplaysResponse>(id: string, query?: OmegaConnectorDataPageQuery): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/replays`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorReplaysResponse
    });
  }
  getReplay<T = OmegaConnectorReplayReceiptResponse>(
    id: string,
    replayId: string,
    query?: OmegaConnectorDataScopeQuery
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/connectors/${seg(id)}/replays/${seg(replayId)}`,
      ...(query ? { query } : {}),
      validateResponse: validateConnectorReplayReceiptResponse
    });
  }
}

function invalidMcpResponse(message: string): never {
  throw new Error(message);
}

function mcpObject(value: unknown, label: string): Record<string, unknown> {
  if (!isJsonObject(value)) invalidMcpResponse(`${label} must be an object`);
  return value;
}

function mcpArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) invalidMcpResponse(`${label} must be an array`);
  return value;
}

function mcpExactKeys(value: Record<string, unknown>, label: string, allowed: readonly string[]): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) invalidMcpResponse(`${label}.${key} is not allowed`);
  }
}

function mcpString(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.trim().length === 0)) {
    invalidMcpResponse(`${label} must be ${allowEmpty ? "a string" : "a non-empty string"}`);
  }
  return value;
}

function mcpTimestamp(value: unknown, label: string): void {
  const timestamp = mcpString(value, label);
  if (!Number.isFinite(Date.parse(timestamp))) invalidMcpResponse(`${label} must be a date-time string`);
}

function mcpStringArray(value: unknown, label: string): readonly unknown[] {
  const items = mcpArray(value, label);
  for (const [index, item] of items.entries()) mcpString(item, `${label}[${index}]`);
  return items;
}

function validateMcpTool(value: unknown, label: string): void {
  const tool = mcpObject(value, label);
  mcpExactKeys(tool, label, ["name", "description"]);
  mcpString(tool.name, `${label}.name`);
  if (tool.description !== undefined) mcpString(tool.description, `${label}.description`, true);
}

function validateMcpMount(value: unknown, label: string): void {
  const mount = mcpObject(value, label);
  mcpExactKeys(mount, label, [
    "serverId",
    "allowlistId",
    "agentId",
    "name",
    "transport",
    "health",
    "trusted",
    "toolCount",
    "boundTools",
    "tools",
    "mountedAt",
    "lastCheckedAt",
    "detachedAt",
    "error"
  ]);
  for (const field of ["serverId", "allowlistId", "agentId", "name"] as const) {
    mcpString(mount[field], `${label}.${field}`);
  }
  if (mount.transport !== "stdio" && mount.transport !== "http") {
    invalidMcpResponse(`${label}.transport is invalid`);
  }
  if (mount.health !== "healthy" && mount.health !== "unhealthy" && mount.health !== "unknown") {
    invalidMcpResponse(`${label}.health is invalid`);
  }
  if (mount.trusted !== undefined && typeof mount.trusted !== "boolean") {
    invalidMcpResponse(`${label}.trusted must be a boolean`);
  }
  if (!Number.isSafeInteger(mount.toolCount) || (mount.toolCount as number) < 0) {
    invalidMcpResponse(`${label}.toolCount must be an integer >= 0`);
  }
  mcpStringArray(mount.boundTools, `${label}.boundTools`);
  if (mount.tools !== undefined) {
    for (const [index, tool] of mcpArray(mount.tools, `${label}.tools`).entries()) {
      validateMcpTool(tool, `${label}.tools[${index}]`);
    }
  }
  mcpTimestamp(mount.mountedAt, `${label}.mountedAt`);
  if (mount.lastCheckedAt !== undefined) mcpTimestamp(mount.lastCheckedAt, `${label}.lastCheckedAt`);
  if (mount.detachedAt !== undefined) mcpTimestamp(mount.detachedAt, `${label}.detachedAt`);
  if (mount.error !== undefined) mcpString(mount.error, `${label}.error`, true);
}

function validateMcpCatalogEntry(value: unknown, label: string): void {
  const entry = mcpObject(value, label);
  mcpExactKeys(entry, label, ["id", "name", "description", "transport", "trusted", "tags"]);
  mcpString(entry.id, `${label}.id`);
  mcpString(entry.name, `${label}.name`);
  mcpString(entry.description, `${label}.description`, true);
  if (entry.transport !== "stdio" && entry.transport !== "http") {
    invalidMcpResponse(`${label}.transport is invalid`);
  }
  if (entry.trusted !== undefined && typeof entry.trusted !== "boolean") {
    invalidMcpResponse(`${label}.trusted must be a boolean`);
  }
  if (entry.tags !== undefined) mcpStringArray(entry.tags, `${label}.tags`);
}

function mcpSuccessEnvelope(value: unknown, label: string, payloadKey: "mounts" | "servers" | "mount"): Record<string, unknown> {
  const response = mcpObject(value, label);
  mcpExactKeys(response, label, ["schemaVersion", "generatedAt", payloadKey]);
  if (response.schemaVersion !== "omega-os-mcp/v1") {
    invalidMcpResponse(`${label}.schemaVersion is unsupported`);
  }
  mcpTimestamp(response.generatedAt, `${label}.generatedAt`);
  return response;
}

const validateMcpListResponse = (value: unknown): void => {
  const response = mcpSuccessEnvelope(value, "MCP list response", "mounts");
  for (const [index, mount] of mcpArray(response.mounts, "MCP list response.mounts").entries()) {
    validateMcpMount(mount, `MCP list response.mounts[${index}]`);
  }
};

const validateMcpCatalogResponse = (value: unknown): void => {
  const response = mcpSuccessEnvelope(value, "MCP catalog response", "servers");
  for (const [index, server] of mcpArray(response.servers, "MCP catalog response.servers").entries()) {
    validateMcpCatalogEntry(server, `MCP catalog response.servers[${index}]`);
  }
};

const validateMcpActionResponse = (value: unknown): void => {
  const response = mcpSuccessEnvelope(value, "MCP action response", "mount");
  validateMcpMount(response.mount, "MCP action response.mount");
};

/** Operator MCP device bus (`/os/mcp`) for allowlisted hotplug mounts. */
export class OmegaMcpResource {
  constructor(private readonly t: OmegaTransport) {}

  list<T = OmegaMcpListResponse>(query?: OmegaMcpListQuery): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/os/mcp",
      ...(query?.agentId !== undefined ? { query: { agentId: query.agentId } } : {}),
      validateResponse: validateMcpListResponse
    });
  }

  catalog<T = OmegaMcpCatalogResponse>(): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/os/mcp/catalog",
      validateResponse: validateMcpCatalogResponse
    });
  }

  connect<T = OmegaMcpActionResponse>(body: OmegaMcpConnectRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: "/os/mcp/connect",
      body,
      ...requestOverrides(options),
      // A lost response can follow a live process spawn and tool mount. Keep that outcome explicit.
      maxRetries: 0,
      validateResponse: validateMcpActionResponse
    });
  }

  disconnect<T = OmegaMcpActionResponse>(
    body: OmegaMcpDisconnectRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: "/os/mcp/disconnect",
      body,
      ...requestOverrides(options),
      // A lost response can follow process teardown and runtime-tool detachment. Never repeat automatically.
      maxRetries: 0,
      validateResponse: validateMcpActionResponse
    });
  }
}

type ChannelEntityValidator = (value: unknown, label: string) => void;

function invalidChannelResponse(message: string): never {
  throw new Error(message);
}

function channelObject(value: unknown, label: string): Record<string, unknown> {
  if (!isJsonObject(value)) invalidChannelResponse(`${label} must be an object`);
  return value;
}

function channelArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) invalidChannelResponse(`${label} must be an array`);
  return value;
}

function channelExactKeys(value: Record<string, unknown>, label: string, allowed: readonly string[]): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) invalidChannelResponse(`${label}.${key} is not part of the public contract`);
  }
}

function channelString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    invalidChannelResponse(`${label} must be a non-empty string`);
  }
  return value;
}

function channelTimestamp(value: unknown, label: string): void {
  const timestamp = channelString(value, label);
  if (!Number.isFinite(Date.parse(timestamp))) invalidChannelResponse(`${label} must be a date-time string`);
}

function validateChannelAuditReceipt(value: unknown, label: string): void {
  const receipt = channelObject(value, label);
  channelExactKeys(receipt, label, ["auditEntryId", "hash", "previousHash", "recordedAt"]);
  channelString(receipt.auditEntryId, `${label}.auditEntryId`);
  optionalChannelString(receipt.hash, `${label}.hash`);
  if (receipt.previousHash !== undefined && receipt.previousHash !== null) {
    channelString(receipt.previousHash, `${label}.previousHash`);
  }
  channelTimestamp(receipt.recordedAt, `${label}.recordedAt`);
}

function channelInteger(value: unknown, label: string, minimum = 0, maximum?: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (maximum !== undefined && (value as number) > maximum)) {
    invalidChannelResponse(`${label} must be an integer from ${minimum}${maximum === undefined ? "" : ` to ${maximum}`}`);
  }
  return value as number;
}

function channelNumber(value: unknown, label: string, minimum = 0, maximum?: number): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < minimum ||
    (maximum !== undefined && value > maximum)
  ) {
    invalidChannelResponse(`${label} must be a finite number from ${minimum}${maximum === undefined ? "" : ` to ${maximum}`}`);
  }
  return value;
}

function optionalChannelString(value: unknown, label: string): void {
  if (value !== undefined) channelString(value, label);
}

function optionalChannelTimestamp(value: unknown, label: string): void {
  if (value !== undefined) channelTimestamp(value, label);
}

function validateChannelStringArray(value: unknown, label: string): void {
  for (const [index, item] of channelArray(value, label).entries()) {
    channelString(item, `${label}[${index}]`);
  }
}

function validateChannelScope(value: unknown, label: string): void {
  const scope = channelObject(value, label);
  if (scope.kind === "tenant") {
    channelString(scope.accountId, `${label}.accountId`);
    optionalChannelString(scope.orgId, `${label}.orgId`);
    optionalChannelString(scope.workspaceId, `${label}.workspaceId`);
    return;
  }
  if (scope.kind === "deployment") {
    channelString(scope.deploymentId, `${label}.deploymentId`);
    return;
  }
  invalidChannelResponse(`${label}.kind is invalid`);
}

function validateChannelSummaryScope(value: unknown, label: string): void {
  const scope = channelObject(value, label);
  validateChannelScope(scope, label);
  channelExactKeys(
    scope,
    label,
    scope.kind === "tenant" ? ["kind", "accountId", "orgId", "workspaceId"] : ["kind", "deploymentId"]
  );
}

function validateChannelSummary(value: unknown, label: string): void {
  const summary = channelObject(value, label);
  channelExactKeys(summary, label, [
    "scope",
    "channelId",
    "events",
    "subscriptions",
    "deliveries",
    "declarations",
    "lastEventAt",
    "lastDeliveryAt"
  ]);
  validateChannelSummaryScope(summary.scope, `${label}.scope`);
  channelString(summary.channelId, `${label}.channelId`);
  channelInteger(summary.events, `${label}.events`);

  const subscriptions = channelObject(summary.subscriptions, `${label}.subscriptions`);
  channelExactKeys(subscriptions, `${label}.subscriptions`, ["total", "active", "disabled"]);
  const subscriptionTotal = channelInteger(subscriptions.total, `${label}.subscriptions.total`);
  const active = channelInteger(subscriptions.active, `${label}.subscriptions.active`);
  const disabled = channelInteger(subscriptions.disabled, `${label}.subscriptions.disabled`);
  if (subscriptionTotal !== active + disabled) {
    invalidChannelResponse(`${label}.subscriptions.total must equal active + disabled`);
  }

  const deliveries = channelObject(summary.deliveries, `${label}.deliveries`);
  channelExactKeys(deliveries, `${label}.deliveries`, ["total", "pending", "delivered", "deadLetter"]);
  const deliveryTotal = channelInteger(deliveries.total, `${label}.deliveries.total`);
  const pending = channelInteger(deliveries.pending, `${label}.deliveries.pending`);
  const delivered = channelInteger(deliveries.delivered, `${label}.deliveries.delivered`);
  const deadLetter = channelInteger(deliveries.deadLetter, `${label}.deliveries.deadLetter`);
  if (deliveryTotal !== pending + delivered + deadLetter) {
    invalidChannelResponse(`${label}.deliveries.total must equal pending + delivered + deadLetter`);
  }

  if (summary.declarations !== undefined) {
    const declarations = channelObject(summary.declarations, `${label}.declarations`);
    channelExactKeys(declarations, `${label}.declarations`, ["total", "activeAgents", "deployedAgents"]);
    const declarationTotal = channelInteger(declarations.total, `${label}.declarations.total`);
    const activeAgents = channelInteger(declarations.activeAgents, `${label}.declarations.activeAgents`);
    const deployedAgents = channelInteger(declarations.deployedAgents, `${label}.declarations.deployedAgents`);
    if (activeAgents > declarationTotal) {
      invalidChannelResponse(`${label}.declarations.activeAgents must be <= total`);
    }
    if (deployedAgents > activeAgents) {
      invalidChannelResponse(`${label}.declarations.deployedAgents must be <= activeAgents`);
    }
  }

  optionalChannelTimestamp(summary.lastEventAt, `${label}.lastEventAt`);
  optionalChannelTimestamp(summary.lastDeliveryAt, `${label}.lastDeliveryAt`);
}

const validateChannelEvent: ChannelEntityValidator = (value, label) => {
  const event = channelObject(value, label);
  validateChannelScope(event.scope, `${label}.scope`);
  for (const field of ["id", "dedupeKey", "agentId", "taskId"] as const) {
    channelString(event[field], `${label}.${field}`);
  }
  channelInteger(event.seq, `${label}.seq`);
  channelTimestamp(event.at, `${label}.at`);
  for (const field of ["channelId", "channelKind", "eventId"] as const) {
    optionalChannelString(event[field], `${label}.${field}`);
  }
  if (event.metadata !== undefined) channelObject(event.metadata, `${label}.metadata`);
  if (event.payload !== undefined) channelObject(event.payload, `${label}.payload`);
};

function validateChannelRetryPolicy(value: unknown, label: string): void {
  const policy = channelObject(value, label);
  const maxAttempts = channelInteger(policy.maxAttempts, `${label}.maxAttempts`, 1, 10);
  const initialDelayMs = channelInteger(policy.initialDelayMs, `${label}.initialDelayMs`, 0, 60_000);
  const maxDelayMs = channelInteger(policy.maxDelayMs, `${label}.maxDelayMs`, 0, 300_000);
  if (maxDelayMs < initialDelayMs) invalidChannelResponse(`${label}.maxDelayMs must be >= initialDelayMs`);
  void maxAttempts;
}

const validateChannelSubscription: ChannelEntityValidator = (value, label) => {
  const subscription = channelObject(value, label);
  validateChannelScope(subscription.scope, `${label}.scope`);
  for (const field of ["id", "channelId", "url", "createdAt", "updatedAt"] as const) {
    channelString(subscription[field], `${label}.${field}`);
  }
  let target: URL;
  try {
    target = new URL(subscription.url as string);
  } catch {
    invalidChannelResponse(`${label}.url must be an absolute URL`);
  }
  if (target!.protocol !== "https:") {
    invalidChannelResponse(`${label}.url must use public HTTPS`);
  }
  if (subscription.status !== "active" && subscription.status !== "disabled") {
    invalidChannelResponse(`${label}.status is invalid`);
  }
  channelTimestamp(subscription.createdAt, `${label}.createdAt`);
  channelTimestamp(subscription.updatedAt, `${label}.updatedAt`);
  optionalChannelString(subscription.description, `${label}.description`);
  optionalChannelString(subscription.agentId, `${label}.agentId`);
  if (subscription.eventTypes !== undefined) validateChannelStringArray(subscription.eventTypes, `${label}.eventTypes`);
  if (subscription.headerNames !== undefined) validateChannelStringArray(subscription.headerNames, `${label}.headerNames`);
  if (subscription.hasSigningSecret !== undefined && typeof subscription.hasSigningSecret !== "boolean") {
    invalidChannelResponse(`${label}.hasSigningSecret must be a boolean`);
  }
  if (subscription.retryPolicy !== undefined) validateChannelRetryPolicy(subscription.retryPolicy, `${label}.retryPolicy`);
};

const validateChannelDelivery: ChannelEntityValidator = (value, label) => {
  const delivery = channelObject(value, label);
  validateChannelScope(delivery.scope, `${label}.scope`);
  for (const field of ["id", "channelId", "subscriptionId", "eventKey", "targetUrl"] as const) {
    channelString(delivery[field], `${label}.${field}`);
  }
  channelTimestamp(delivery.at, `${label}.at`);
  optionalChannelTimestamp(delivery.updatedAt, `${label}.updatedAt`);
  if (!("pending delivered failed dead_letter".split(" ") as readonly unknown[]).includes(delivery.status)) {
    invalidChannelResponse(`${label}.status is invalid`);
  }
  channelInteger(delivery.attempts, `${label}.attempts`);
  if (delivery.cycleAttempt !== undefined) channelInteger(delivery.cycleAttempt, `${label}.cycleAttempt`);
  if (delivery.redriveCount !== undefined) channelInteger(delivery.redriveCount, `${label}.redriveCount`);
  optionalChannelTimestamp(delivery.nextAttemptAt, `${label}.nextAttemptAt`);
  optionalChannelTimestamp(delivery.attemptStartedAt, `${label}.attemptStartedAt`);
  optionalChannelTimestamp(delivery.deadLetteredAt, `${label}.deadLetteredAt`);
  if (
    delivery.deadLetterReason !== undefined &&
    !("retry_exhausted permanent_failure configuration_error".split(" ") as readonly unknown[]).includes(delivery.deadLetterReason)
  ) {
    invalidChannelResponse(`${label}.deadLetterReason is invalid`);
  }
  for (const field of ["triggerEventId", "eventDedupeKey", "providerEventId", "error"] as const) {
    optionalChannelString(delivery[field], `${label}.${field}`);
  }
  if (delivery.statusCode !== undefined) channelInteger(delivery.statusCode, `${label}.statusCode`, 100, 599);
  if (delivery.attemptHistory !== undefined) {
    for (const [index, rawAttempt] of channelArray(delivery.attemptHistory, `${label}.attemptHistory`).entries()) {
      const attempt = channelObject(rawAttempt, `${label}.attemptHistory[${index}]`);
      channelTimestamp(attempt.at, `${label}.attemptHistory[${index}].at`);
      if (attempt.status !== "delivered" && attempt.status !== "failed") {
        invalidChannelResponse(`${label}.attemptHistory[${index}].status is invalid`);
      }
      if (attempt.statusCode !== undefined) {
        channelInteger(attempt.statusCode, `${label}.attemptHistory[${index}].statusCode`, 100, 599);
      }
      optionalChannelString(attempt.error, `${label}.attemptHistory[${index}].error`);
    }
  }
  if (delivery.envelope !== undefined) validateChannelDeliveryEnvelope(delivery.envelope, `${label}.envelope`);
};

function channelResponse(
  value: unknown,
  label: string,
  generatedAt: boolean,
  auditReceipt = true
): Record<string, unknown> {
  const response = channelObject(value, label);
  if (response.schemaVersion !== "os-channels/v1") invalidChannelResponse(`${label}.schemaVersion is unsupported`);
  if (generatedAt) channelTimestamp(response.generatedAt, `${label}.generatedAt`);
  channelString(response.channelId, `${label}.channelId`);
  optionalChannelString(response.request_id, `${label}.request_id`);
  if (auditReceipt && response.receipt !== undefined) {
    validateChannelAuditReceipt(response.receipt, `${label}.receipt`);
  }
  return response;
}

function validateChannelCollection(
  response: Record<string, unknown>,
  key: "items" | "subscriptions" | "deliveries",
  validateEntity: ChannelEntityValidator
): readonly unknown[] {
  const items = channelArray(response[key], `channel response.${key}`);
  for (const [index, item] of items.entries()) validateEntity(item, `channel response.${key}[${index}]`);
  if (key !== "subscriptions") {
    const total = channelInteger(response.total, "channel response.total");
    if (total !== items.length) invalidChannelResponse(`channel response.total must match ${key}.length`);
  }
  return items;
}

function validateChannelDeliveryCounts(value: unknown, deliveries: readonly unknown[]): void {
  const counts = channelObject(value, "channel response.counts");
  const pending = channelInteger(counts.pending, "channel response.counts.pending");
  const delivered = channelInteger(counts.delivered, "channel response.counts.delivered");
  const deadLetter = channelInteger(counts.deadLetter, "channel response.counts.deadLetter");
  if (pending + delivered + deadLetter !== deliveries.length) {
    invalidChannelResponse("channel response.counts must account for every delivery");
  }
}

function validateChannelPage(value: unknown, label: string, expectedLimit: number): number {
  const page = channelObject(value, label);
  channelExactKeys(page, label, ["limit", "hasMore", "nextCursor"]);
  const limit = channelInteger(page.limit, `${label}.limit`, 1, OMEGA_CHANNEL_HISTORY_MAX_LIMIT);
  if (limit !== expectedLimit) invalidChannelResponse(`${label}.limit must match the request`);
  const hasMore = channelBoolean(page.hasMore, `${label}.hasMore`);
  if (hasMore) {
    const nextCursor = channelString(page.nextCursor, `${label}.nextCursor`);
    if (nextCursor.length > 8_192) invalidChannelResponse(`${label}.nextCursor must be at most 8192 characters`);
  } else if (page.nextCursor !== undefined) {
    invalidChannelResponse(`${label}.nextCursor must be absent when hasMore is false`);
  }
  return limit;
}

const validateChannelsResponse = (value: unknown): void => {
  const response = channelObject(value, "channel response");
  channelExactKeys(response, "channel response", [
    "schemaVersion",
    "generatedAt",
    "total",
    "channels",
    "request_id",
    "receipt"
  ]);
  if (response.schemaVersion !== "os-channels/v1") {
    invalidChannelResponse("channel response.schemaVersion is unsupported");
  }
  channelTimestamp(response.generatedAt, "channel response.generatedAt");
  optionalChannelString(response.request_id, "channel response.request_id");
  if (response.receipt !== undefined) validateChannelAuditReceipt(response.receipt, "channel response.receipt");
  const total = channelInteger(response.total, "channel response.total");
  const channels = channelArray(response.channels, "channel response.channels");
  for (const [index, channel] of channels.entries()) {
    validateChannelSummary(channel, `channel response.channels[${index}]`);
  }
  if (total !== channels.length) invalidChannelResponse("channel response.total must match channels.length");
};

const validateChannelSubmitEventResponse = (value: unknown): void => {
  const response = channelResponse(value, "channel response", false);
  if (response.ok !== true) invalidChannelResponse("channel response.ok must be true");
  if (response.status !== "submitted" && response.status !== "deduplicated") {
    invalidChannelResponse("channel response.status is invalid");
  }
  if (typeof response.duplicate !== "boolean") invalidChannelResponse("channel response.duplicate must be a boolean");
  if ((response.status === "deduplicated") !== response.duplicate) {
    invalidChannelResponse("channel response.duplicate must agree with status");
  }
  for (const field of ["taskId", "taskStatus", "triggerEventId", "dedupeKey", "agentId", "eventId"] as const) {
    channelString(response[field], `channel response.${field}`);
  }
};

function validateChannelEventsResponse(value: unknown, expectedLimit: number): void {
  const response = channelResponse(value, "channel response", true);
  optionalChannelString(response.agentId, "channel response.agentId");
  const items = validateChannelCollection(response, "items", validateChannelEvent);
  const limit = validateChannelPage(response.page, "channel response.page", expectedLimit);
  if (items.length > limit) invalidChannelResponse("channel response.items must not exceed page.limit");
}

const validateChannelEventResponse = (value: unknown): void => {
  const response = channelResponse(value, "channel response", true);
  validateChannelEvent(response.event, "channel response.event");
};

const validateChannelSubscriptionsResponse = (value: unknown): void => {
  const response = channelResponse(value, "channel response", true);
  validateChannelCollection(response, "subscriptions", validateChannelSubscription);
};

const validateChannelSubscriptionResponse = (value: unknown): void => {
  const response = channelResponse(value, "channel response", true);
  validateChannelSubscription(response.subscription, "channel response.subscription");
};

const validateChannelTestSubscriptionResponse = (value: unknown): void => {
  const response = channelResponse(value, "channel response", true);
  channelExactKeys(response, "channel response", [
    "schemaVersion",
    "ok",
    "generatedAt",
    "channelId",
    "subscriptionId",
    "event",
    "delivery",
    "request_id",
    "receipt"
  ]);
  if (response.ok !== true) invalidChannelResponse("channel response.ok must be true");
  const channelId = channelString(response.channelId, "channel response.channelId");
  const subscriptionId = channelString(response.subscriptionId, "channel response.subscriptionId");
  validateChannelEvent(response.event, "channel response.event");
  validateChannelDelivery(response.delivery, "channel response.delivery");

  const event = channelObject(response.event, "channel response.event");
  channelExactKeys(event, "channel response.event", [
    "scope", "id", "seq", "at", "dedupeKey", "agentId", "taskId", "channelId", "channelKind", "eventId", "metadata", "payload"
  ]);
  const eventId = channelString(event.id, "channel response.event.id");
  if (event.agentId !== "omega-webhook-probe") invalidChannelResponse("channel response.event.agentId is invalid");
  if (event.channelId !== channelId) invalidChannelResponse("channel response.event.channelId must match channelId");
  if (event.channelKind !== "webhook.probe") invalidChannelResponse("channel response.event.channelKind is invalid");
  if (event.eventId !== "omega.webhook.test") invalidChannelResponse("channel response.event.eventId is invalid");
  if (event.taskId !== eventId) invalidChannelResponse("channel response.event.taskId must match event.id");
  if (event.dedupeKey !== `webhook-probe:${eventId}`) {
    invalidChannelResponse("channel response.event.dedupeKey must identify the probe");
  }

  const metadata = channelObject(event.metadata, "channel response.event.metadata");
  channelExactKeys(metadata, "channel response.event.metadata", ["protocol", "eventType", "synthetic", "subscriptionId"]);
  if (metadata.protocol !== "omega-webhook-probe/v1" || metadata.eventType !== "omega.webhook.test" || metadata.synthetic !== true) {
    invalidChannelResponse("channel response.event.metadata is not a webhook probe");
  }
  if (metadata.subscriptionId !== subscriptionId) {
    invalidChannelResponse("channel response.event.metadata.subscriptionId must match subscriptionId");
  }

  const payload = channelObject(event.payload, "channel response.event.payload");
  channelExactKeys(payload, "channel response.event.payload", ["protocol", "type", "probeId", "channelId", "subscriptionId", "sentAt"]);
  if (payload.protocol !== "omega-webhook-probe/v1" || payload.type !== "omega.webhook.test") {
    invalidChannelResponse("channel response.event.payload is not a webhook probe");
  }
  if (payload.probeId !== eventId || payload.channelId !== channelId || payload.subscriptionId !== subscriptionId) {
    invalidChannelResponse("channel response.event.payload identity must match the response envelope");
  }
  channelTimestamp(payload.sentAt, "channel response.event.payload.sentAt");
  if (payload.sentAt !== event.at) invalidChannelResponse("channel response.event.payload.sentAt must match event.at");

  const delivery = channelObject(response.delivery, "channel response.delivery");
  channelExactKeys(delivery, "channel response.delivery", [
    "scope", "id", "at", "updatedAt", "channelId", "subscriptionId", "eventKey", "targetUrl", "status", "attempts",
    "cycleAttempt", "redriveCount", "nextAttemptAt", "attemptStartedAt", "deadLetteredAt", "deadLetterReason",
    "triggerEventId", "eventDedupeKey", "providerEventId", "statusCode", "error", "attemptHistory", "envelope"
  ]);
  if (delivery.channelId !== channelId || delivery.subscriptionId !== subscriptionId) {
    invalidChannelResponse("channel response.delivery identity must match the response envelope");
  }
  if (delivery.eventKey !== event.dedupeKey || delivery.eventDedupeKey !== event.dedupeKey) {
    invalidChannelResponse("channel response.delivery must reference the probe dedupe key");
  }
  if (delivery.triggerEventId !== eventId || delivery.providerEventId !== event.eventId) {
    invalidChannelResponse("channel response.delivery must reference the probe event");
  }
};

const validateChannelSubscriptionMutationResponse = (value: unknown): void => {
  const response = channelResponse(value, "channel response", true);
  if (response.ok !== true) invalidChannelResponse("channel response.ok must be true");
  validateChannelSubscription(response.subscription, "channel response.subscription");
};

function validateChannelCreateSubscriptionResponse(
  value: unknown,
  httpResponse: Response,
  channelId: string
): void {
  const response = exactChannelResponse(value, channelId, ["ok", "status", "duplicate", "subscription"]);
  if (response.ok !== true) invalidChannelResponse("channel response.ok must be true");
  if (response.status !== "created" && response.status !== "deduplicated") {
    invalidChannelResponse("channel response.status is invalid");
  }
  const duplicate = channelBoolean(response.duplicate, "channel response.duplicate");
  if ((response.status === "deduplicated") !== duplicate) {
    invalidChannelResponse("channel response.duplicate must agree with status");
  }
  if (httpResponse.status !== (duplicate ? 200 : 201)) {
    invalidChannelResponse("channel response status must agree with the HTTP status");
  }

  validateChannelSubscription(response.subscription, "channel response.subscription");
  const subscription = channelObject(response.subscription, "channel response.subscription");
  channelExactKeys(subscription, "channel response.subscription", CHANNEL_SUBSCRIPTION_KEYS);
  channelScopeIdentity(subscription.scope, "channel response.subscription.scope");
  if (subscription.channelId !== channelId) {
    invalidChannelResponse("channel response.subscription.channelId must match the request path");
  }
  if (subscription.status !== "active") {
    invalidChannelResponse("channel response.subscription.status must be active");
  }
}

const validateChannelEmitEventResponse = (value: unknown): void => {
  const response = channelResponse(value, "channel response", true);
  if (response.ok !== true) invalidChannelResponse("channel response.ok must be true");
  validateChannelEvent(response.event, "channel response.event");
  const deliveries = validateChannelCollection(response, "deliveries", validateChannelDelivery);
  validateChannelDeliveryCounts(response.counts, deliveries);
};

function validateChannelDeliveriesResponse(value: unknown, expectedLimit: number): void {
  const response = channelResponse(value, "channel response", true);
  channelString(response.eventKey, "channel response.eventKey");
  const deliveries = validateChannelCollection(response, "deliveries", validateChannelDelivery);
  validateChannelDeliveryCounts(response.counts, deliveries);
  const limit = validateChannelPage(response.page, "channel response.page", expectedLimit);
  if (deliveries.length > limit) invalidChannelResponse("channel response.deliveries must not exceed page.limit");
}

const validateChannelRedriveDeliveryResponse = (value: unknown): void => {
  const response = channelResponse(value, "channel response", true);
  if (response.ok !== true) invalidChannelResponse("channel response.ok must be true");
  channelString(response.eventKey, "channel response.eventKey");
  validateChannelDelivery(response.delivery, "channel response.delivery");
};

const CHANNEL_DELIVERY_SLO_WINDOWS = {
  "24h": { durationMs: 86_400_000, bucketMs: 300_000, bucketCount: 288 },
  "7d": { durationMs: 604_800_000, bucketMs: 3_600_000, bucketCount: 168 },
  "30d": { durationMs: 2_592_000_000, bucketMs: 21_600_000, bucketCount: 120 }
} as const;
const CHANNEL_DELIVERY_SLO_CUSTOM_MIN_MS = 300_000;
const CHANNEL_DELIVERY_SLO_CUSTOM_MAX_MS = 2_592_000_000;
const CHANNEL_DELIVERY_SLO_CUSTOM_MAX_BUCKETS = 288;
const CHANNEL_DELIVERY_SLO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const CHANNEL_DELIVERY_SLO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

function channelTimestampMs(value: unknown, label: string): number {
  const timestamp = channelString(value, label);
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) invalidChannelResponse(`${label} must be a date-time string`);
  return parsed;
}

function channelCanonicalUtcTimestampMs(value: unknown, label: string): number {
  const timestamp = channelString(value, label);
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed) || !CHANNEL_DELIVERY_SLO_TIMESTAMP_PATTERN.test(timestamp)) {
    invalidChannelResponse(`${label} must be a canonical UTC timestamp`);
  }
  if (new Date(parsed).toISOString() !== timestamp) {
    invalidChannelResponse(`${label} must be a canonical UTC timestamp`);
  }
  return parsed;
}

function invalidChannelDeliverySloRequest(message: string): never {
  throw new TypeError(`Omega channels.getDeliverySlo request is invalid: ${message}`);
}

function parseChannelDeliverySloRequestTimestamp(value: unknown, label: string): number {
  if (typeof value !== "string") invalidChannelDeliverySloRequest(`${label} must be a canonical UTC timestamp`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || !CHANNEL_DELIVERY_SLO_TIMESTAMP_PATTERN.test(value)) {
    invalidChannelDeliverySloRequest(`${label} must be a canonical UTC timestamp`);
  }
  if (new Date(parsed).toISOString() !== value) {
    invalidChannelDeliverySloRequest(`${label} must be a canonical UTC timestamp`);
  }
  return parsed;
}

function channelDeliverySloCustomBucketMs(durationMs: number): number {
  if (durationMs <= CHANNEL_DELIVERY_SLO_WINDOWS["24h"].durationMs) return CHANNEL_DELIVERY_SLO_WINDOWS["24h"].bucketMs;
  if (durationMs <= CHANNEL_DELIVERY_SLO_WINDOWS["7d"].durationMs) return CHANNEL_DELIVERY_SLO_WINDOWS["7d"].bucketMs;
  return CHANNEL_DELIVERY_SLO_WINDOWS["30d"].bucketMs;
}

function validateChannelDeliverySloQuery(
  query?: OmegaChannelDeliverySloQuery
): OmegaRequestInit["query"] | undefined {
  if (query === undefined) return undefined;
  if (!isJsonObject(query)) invalidChannelDeliverySloRequest("query must be an object");

  if (query.window === "custom") {
    const allowedKeys = new Set(["window", "from", "to", "subscriptionId"]);
    const unexpected = Object.keys(query).find((key) => !allowedKeys.has(key));
    if (unexpected !== undefined) invalidChannelDeliverySloRequest(`query.${unexpected} is not part of the public contract`);
    const fromMs = parseChannelDeliverySloRequestTimestamp(query.from, "query.from");
    const toMs = parseChannelDeliverySloRequestTimestamp(query.to, "query.to");
    const durationMs = toMs - fromMs;
    if (durationMs <= 0) invalidChannelDeliverySloRequest("query.from must be before query.to");
    if (durationMs < CHANNEL_DELIVERY_SLO_CUSTOM_MIN_MS) {
      invalidChannelDeliverySloRequest("custom window must be at least 5 minutes");
    }
    if (durationMs > CHANNEL_DELIVERY_SLO_CUSTOM_MAX_MS) {
      invalidChannelDeliverySloRequest("custom window must be at most 30 days");
    }
    if (query.subscriptionId !== undefined && (
      typeof query.subscriptionId !== "string" || !CHANNEL_DELIVERY_SLO_ID_PATTERN.test(query.subscriptionId)
    )) {
      invalidChannelDeliverySloRequest("query.subscriptionId must be a safe channel identifier when present");
    }
    return {
      window: "custom",
      from: query.from,
      to: query.to,
      ...(query.subscriptionId !== undefined ? { subscriptionId: query.subscriptionId } : {})
    };
  }

  const allowedKeys = new Set(["window", "subscriptionId"]);
  const unexpected = Object.keys(query).find((key) => !allowedKeys.has(key));
  if (unexpected !== undefined) invalidChannelDeliverySloRequest(`query.${unexpected} is not part of the public contract`);
  if (
    query.window !== undefined &&
    query.window !== "24h" &&
    query.window !== "7d" &&
    query.window !== "30d"
  ) {
    invalidChannelDeliverySloRequest("query.window is unsupported");
  }
  if (query.subscriptionId !== undefined && (
    typeof query.subscriptionId !== "string" || !CHANNEL_DELIVERY_SLO_ID_PATTERN.test(query.subscriptionId)
  )) {
    invalidChannelDeliverySloRequest("query.subscriptionId must be a safe channel identifier when present");
  }
  return {
    ...(query.window !== undefined ? { window: query.window } : {}),
    ...(query.subscriptionId !== undefined ? { subscriptionId: query.subscriptionId } : {})
  };
}

function validateChannelDeliverySloLatency(value: unknown, label: string): Record<string, unknown> {
  const latency = channelObject(value, label);
  channelExactKeys(latency, label, ["samples", "p50", "p95", "p99"]);
  const samples = channelInteger(latency.samples, `${label}.samples`);
  const percentiles = (["p50", "p95", "p99"] as const).map((key) => {
    const raw = latency[key];
    if (raw === null) return null;
    return channelNumber(raw, `${label}.${key}`);
  });
  if (samples === 0 && percentiles.some((percentile) => percentile !== null)) {
    invalidChannelResponse(`${label} percentiles must be null when samples is zero`);
  }
  if (samples > 0 && percentiles.some((percentile) => percentile === null)) {
    invalidChannelResponse(`${label} percentiles must be numbers when samples is positive`);
  }
  const p50 = percentiles[0]!;
  const p95 = percentiles[1]!;
  const p99 = percentiles[2]!;
  if (p50 !== null && p95 !== null && p99 !== null && (p50 > p95 || p95 > p99)) {
    invalidChannelResponse(`${label} percentiles must be ordered p50 <= p95 <= p99`);
  }
  return latency;
}

function validateChannelDeliverySloRate(
  value: unknown,
  good: number,
  eligible: number,
  label: string
): void {
  if (eligible === 0) {
    if (value !== null) invalidChannelResponse(`${label} must be null when eligible is zero`);
    return;
  }
  const rate = channelNumber(value, label, 0, 1);
  if (Math.abs(rate - good / eligible) > Number.EPSILON * 8) {
    invalidChannelResponse(`${label} must equal good / eligible`);
  }
}

function validateChannelDeliverySloCohort(
  value: Record<string, unknown>,
  label: string,
  includeCurrent: boolean
): {
  readonly total: number;
  readonly eligible: number;
  readonly good: number;
  readonly bad: number;
  readonly inFlight: number;
  readonly syntheticExcluded: number;
  readonly legacyWithoutSuccessEvidence: number;
  readonly latencySamples: number;
} {
  const total = channelInteger(value.total, `${label}.total`);
  const eligible = channelInteger(value.eligible, `${label}.eligible`);
  const good = channelInteger(value.good, `${label}.good`);
  const bad = channelInteger(value.bad, `${label}.bad`);
  const inFlight = channelInteger(value.inFlight, `${label}.inFlight`);
  const syntheticExcluded = channelInteger(value.syntheticExcluded, `${label}.syntheticExcluded`);
  const legacyWithoutSuccessEvidence = channelInteger(
    value.legacyWithoutSuccessEvidence,
    `${label}.legacyWithoutSuccessEvidence`
  );
  if (eligible !== good + bad) invalidChannelResponse(`${label}.eligible must equal good + bad`);
  if (eligible + inFlight !== total) invalidChannelResponse(`${label}.eligible + inFlight must equal total`);
  if (legacyWithoutSuccessEvidence > total) {
    invalidChannelResponse(`${label}.legacyWithoutSuccessEvidence must be <= total`);
  }
  validateChannelDeliverySloRate(value.timelyDeliveryRate, good, eligible, `${label}.timelyDeliveryRate`);
  const latency = validateChannelDeliverySloLatency(value.latencyMs, `${label}.latencyMs`);
  const latencySamples = latency.samples as number;
  if (latencySamples > total) invalidChannelResponse(`${label}.latencyMs.samples must be <= total`);

  if (includeCurrent) {
    const current = channelObject(value.current, `${label}.current`);
    channelExactKeys(current, `${label}.current`, ["pending", "delivered", "deadLetter"]);
    const pending = channelInteger(current.pending, `${label}.current.pending`);
    const delivered = channelInteger(current.delivered, `${label}.current.delivered`);
    const deadLetter = channelInteger(current.deadLetter, `${label}.current.deadLetter`);
    if (pending + delivered + deadLetter !== total) {
      invalidChannelResponse(`${label}.current must account for total`);
    }
  }

  return { total, eligible, good, bad, inFlight, syntheticExcluded, legacyWithoutSuccessEvidence, latencySamples };
}

function validateChannelDeliverySloAlert(value: unknown): void {
  const label = "channel delivery SLO response.alert";
  const alert = channelObject(value, label);
  channelExactKeys(alert, label, ["evidence", "verdict", "severity", "breaches"]);
  if (!(alert.evidence === "none" || alert.evidence === "low" || alert.evidence === "sufficient")) {
    invalidChannelResponse(`${label}.evidence is invalid`);
  }
  if (
    !(
      alert.verdict === "insufficient_data" ||
      alert.verdict === "meets" ||
      alert.verdict === "degraded" ||
      alert.verdict === "breached"
    )
  ) {
    invalidChannelResponse(`${label}.verdict is invalid`);
  }
  if (!(alert.severity === "none" || alert.severity === "warning" || alert.severity === "critical")) {
    invalidChannelResponse(`${label}.severity is invalid`);
  }
  const expectedSeverity =
    alert.verdict === "breached" ? "critical" : alert.verdict === "degraded" ? "warning" : "none";
  if (alert.severity !== expectedSeverity) invalidChannelResponse(`${label}.severity must agree with verdict`);
  if ((alert.verdict === "insufficient_data") !== (alert.evidence === "none")) {
    invalidChannelResponse(`${label}.evidence must agree with insufficient_data`);
  }

  const breaches = channelArray(alert.breaches, `${label}.breaches`);
  const expectedBreaches = alert.verdict === "degraded" || alert.verdict === "breached";
  if (expectedBreaches !== (breaches.length > 0)) {
    invalidChannelResponse(`${label}.breaches must agree with verdict`);
  }
  const names = new Set<string>();
  for (const [index, rawBreach] of breaches.entries()) {
    const breachLabel = `${label}.breaches[${index}]`;
    const breach = channelObject(rawBreach, breachLabel);
    channelExactKeys(breach, breachLabel, ["slo", "label", "observed", "threshold", "direction"]);
    if (breach.slo !== "timely_delivery_rate" && breach.slo !== "successful_delivery_p95_ms") {
      invalidChannelResponse(`${breachLabel}.slo is invalid`);
    }
    if (names.has(breach.slo)) invalidChannelResponse(`${label}.breaches must not contain duplicate SLOs`);
    names.add(breach.slo);
    channelString(breach.label, `${breachLabel}.label`);
    channelNumber(breach.observed, `${breachLabel}.observed`);
    const threshold = channelNumber(breach.threshold, `${breachLabel}.threshold`);
    const expectedDirection = breach.slo === "timely_delivery_rate" ? "below" : "above";
    const expectedThreshold = breach.slo === "timely_delivery_rate" ? 0.99 : 10_000;
    if (breach.direction !== expectedDirection) invalidChannelResponse(`${breachLabel}.direction is invalid`);
    if (threshold !== expectedThreshold) invalidChannelResponse(`${breachLabel}.threshold is invalid`);
    if (
      (breach.direction === "below" && (breach.observed as number) >= threshold) ||
      (breach.direction === "above" && (breach.observed as number) <= threshold)
    ) {
      invalidChannelResponse(`${breachLabel}.observed must cross threshold in direction`);
    }
  }
}

function validateChannelDeliverySloResponse(
  value: unknown,
  channelId: string,
  query?: OmegaChannelDeliverySloQuery
): void {
  const label = "channel delivery SLO response";
  const response = channelObject(value, label);
  channelExactKeys(response, label, [
    "schemaVersion",
    "generatedAt",
    "channelId",
    "filter",
    "policy",
    "window",
    "summary",
    "alert",
    "buckets",
    "request_id",
    "receipt"
  ]);
  if (response.schemaVersion !== "os-channels/v1") invalidChannelResponse(`${label}.schemaVersion is unsupported`);
  channelTimestamp(response.generatedAt, `${label}.generatedAt`);
  if (response.channelId !== channelId) invalidChannelResponse(`${label}.channelId must match the request path`);
  optionalChannelString(response.request_id, `${label}.request_id`);
  if (response.receipt !== undefined) validateChannelAuditReceipt(response.receipt, `${label}.receipt`);

  const filter = channelObject(response.filter, `${label}.filter`);
  channelExactKeys(filter, `${label}.filter`, ["subscriptionId"]);
  optionalChannelString(filter.subscriptionId, `${label}.filter.subscriptionId`);
  if (filter.subscriptionId !== query?.subscriptionId) {
    invalidChannelResponse(`${label}.filter.subscriptionId must match the request query`);
  }

  const policy = channelObject(response.policy, `${label}.policy`);
  channelExactKeys(policy, `${label}.policy`, [
    "id",
    "targetTimelyDeliveryRate",
    "deliveryDeadlineMs",
    "maxSuccessfulDeliveryP95Ms",
    "criticalMinEligible",
    "alertWindowMs"
  ]);
  if (
    policy.id !== "omega-webhook-delivery-slo/v1" ||
    policy.targetTimelyDeliveryRate !== 0.99 ||
    policy.deliveryDeadlineMs !== 300_000 ||
    policy.maxSuccessfulDeliveryP95Ms !== 10_000 ||
    policy.criticalMinEligible !== 20 ||
    policy.alertWindowMs !== 86_400_000
  ) {
    invalidChannelResponse(`${label}.policy is unsupported`);
  }

  const window = channelObject(response.window, `${label}.window`);
  channelExactKeys(window, `${label}.window`, ["preset", "from", "to", "bucketMs"]);
  const expectedPreset = query?.window ?? "24h";
  if (window.preset !== expectedPreset) invalidChannelResponse(`${label}.window.preset must match the request query`);
  const from = channelString(window.from, `${label}.window.from`);
  const to = channelString(window.to, `${label}.window.to`);
  const fromMs =
    expectedPreset === "custom"
      ? channelCanonicalUtcTimestampMs(from, `${label}.window.from`)
      : channelTimestampMs(from, `${label}.window.from`);
  const toMs =
    expectedPreset === "custom"
      ? channelCanonicalUtcTimestampMs(to, `${label}.window.to`)
      : channelTimestampMs(to, `${label}.window.to`);
  let expectedBucketCount: number;
  let expectedBucketMs: number;
  let allowShortFinalBucket = false;
  if (expectedPreset === "custom") {
    if (query?.window !== "custom") invalidChannelResponse(`${label}.window.preset must match the request query`);
    if (from !== query.from || to !== query.to) {
      invalidChannelResponse(`${label}.window must match the request query`);
    }
    const durationMs = toMs - fromMs;
    if (durationMs < CHANNEL_DELIVERY_SLO_CUSTOM_MIN_MS || durationMs > CHANNEL_DELIVERY_SLO_CUSTOM_MAX_MS) {
      invalidChannelResponse(`${label}.window duration is invalid`);
    }
    const generatedAtMs = channelTimestampMs(response.generatedAt, `${label}.generatedAt`);
    if (generatedAtMs < toMs) invalidChannelResponse(`${label}.generatedAt must be >= window.to`);
    expectedBucketMs = channelDeliverySloCustomBucketMs(durationMs);
    expectedBucketCount = Math.ceil(durationMs / expectedBucketMs);
    if (expectedBucketCount > CHANNEL_DELIVERY_SLO_CUSTOM_MAX_BUCKETS) {
      invalidChannelResponse(`${label}.buckets exceeds the SDK bound`);
    }
    allowShortFinalBucket = true;
  } else {
    const windowConfig = CHANNEL_DELIVERY_SLO_WINDOWS[expectedPreset];
    if (toMs - fromMs !== windowConfig.durationMs) {
      invalidChannelResponse(`${label}.window must span the selected preset`);
    }
    if (response.generatedAt !== to) invalidChannelResponse(`${label}.generatedAt must equal window.to`);
    expectedBucketMs = windowConfig.bucketMs;
    expectedBucketCount = windowConfig.bucketCount;
  }
  if (window.bucketMs !== expectedBucketMs) invalidChannelResponse(`${label}.window.bucketMs is invalid`);

  const summary = channelObject(response.summary, `${label}.summary`);
  channelExactKeys(summary, `${label}.summary`, [
    "total",
    "eligible",
    "good",
    "bad",
    "inFlight",
    "current",
    "timelyDeliveryRate",
    "latencyMs",
    "syntheticExcluded",
    "legacyWithoutSuccessEvidence"
  ]);
  const validatedSummary = validateChannelDeliverySloCohort(summary, `${label}.summary`, true);
  validateChannelDeliverySloAlert(response.alert);

  const buckets = channelArray(response.buckets, `${label}.buckets`);
  if (buckets.length !== expectedBucketCount) {
    invalidChannelResponse(
      allowShortFinalBucket
        ? `${label}.buckets must contain ${expectedBucketCount} buckets`
        : `${label}.buckets must contain ${expectedBucketCount} fixed buckets`
    );
  }
  const totals = {
    total: 0,
    eligible: 0,
    good: 0,
    bad: 0,
    inFlight: 0,
    syntheticExcluded: 0,
    legacyWithoutSuccessEvidence: 0,
    latencySamples: 0
  };
  let expectedFromMs = fromMs;
  for (const [index, rawBucket] of buckets.entries()) {
    const bucketLabel = `${label}.buckets[${index}]`;
    const bucket = channelObject(rawBucket, bucketLabel);
    channelExactKeys(bucket, bucketLabel, [
      "from",
      "to",
      "total",
      "eligible",
      "good",
      "bad",
      "inFlight",
      "timelyDeliveryRate",
      "latencyMs",
      "syntheticExcluded",
      "legacyWithoutSuccessEvidence"
    ]);
    const bucketFrom = channelString(bucket.from, `${bucketLabel}.from`);
    const bucketTo = channelString(bucket.to, `${bucketLabel}.to`);
    channelTimestamp(bucketFrom, `${bucketLabel}.from`);
    channelTimestamp(bucketTo, `${bucketLabel}.to`);
    const bucketFromMs =
      expectedPreset === "custom"
        ? channelCanonicalUtcTimestampMs(bucketFrom, `${bucketLabel}.from`)
        : channelTimestampMs(bucketFrom, `${bucketLabel}.from`);
    const bucketToMs =
      expectedPreset === "custom"
        ? channelCanonicalUtcTimestampMs(bucketTo, `${bucketLabel}.to`)
        : channelTimestampMs(bucketTo, `${bucketLabel}.to`);
    const bucketDurationMs = bucketToMs - bucketFromMs;
    const isFinalBucket = index === buckets.length - 1;
    if (
      bucketFromMs !== expectedFromMs ||
      bucketDurationMs <= 0 ||
      (!allowShortFinalBucket && bucketDurationMs !== expectedBucketMs) ||
      (allowShortFinalBucket && !isFinalBucket && bucketDurationMs !== expectedBucketMs) ||
      (allowShortFinalBucket && isFinalBucket && bucketDurationMs > expectedBucketMs)
    ) {
      invalidChannelResponse(
        allowShortFinalBucket
          ? `${bucketLabel} must be contiguous and respect window.bucketMs`
          : `${bucketLabel} must be contiguous and exactly window.bucketMs wide`
      );
    }
    expectedFromMs = bucketToMs;
    const cohort = validateChannelDeliverySloCohort(bucket, bucketLabel, false);
    for (const key of Object.keys(totals) as readonly (keyof typeof totals)[]) totals[key] += cohort[key];
  }
  if (expectedFromMs !== toMs) invalidChannelResponse(`${label}.buckets must cover the complete window`);
  for (const key of Object.keys(totals) as readonly (keyof typeof totals)[]) {
    if (totals[key] !== validatedSummary[key]) {
      invalidChannelResponse(`${label}.summary.${key} must match bucket totals`);
    }
  }
}

const CHANNEL_EVENT_KEYS = [
  "scope",
  "id",
  "seq",
  "at",
  "dedupeKey",
  "agentId",
  "taskId",
  "channelId",
  "channelKind",
  "eventId",
  "metadata",
  "payload"
] as const;
const CHANNEL_SUBSCRIPTION_KEYS = [
  "scope",
  "id",
  "channelId",
  "url",
  "status",
  "createdAt",
  "updatedAt",
  "description",
  "agentId",
  "eventTypes",
  "headerNames",
  "hasSigningSecret",
  "retryPolicy"
] as const;
const CHANNEL_DELIVERY_KEYS = [
  "scope",
  "id",
  "at",
  "updatedAt",
  "channelId",
  "subscriptionId",
  "eventKey",
  "targetUrl",
  "status",
  "attempts",
  "cycleAttempt",
  "redriveCount",
  "nextAttemptAt",
  "attemptStartedAt",
  "deadLetteredAt",
  "deadLetterReason",
  "triggerEventId",
  "eventDedupeKey",
  "providerEventId",
  "statusCode",
  "error",
  "attemptHistory",
  "envelope"
] as const;
const CONNECTOR_RECORD_WEBHOOK_EVENT_TYPE = "connector.record.emitted" as const;
const CHANNEL_REPLAY_MAX_EVENTS = 100;
const CHANNEL_EVENT_TYPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CHANNEL_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const CHANNEL_RECORD_EVENT_REQUEST_KEYS = [
  "idempotencyKey",
  "eventType",
  "schemaVersion",
  "payload",
  "metadata",
  "emit",
  "subscriptionId"
] as const;

function invalidChannelRequest(message: string): never {
  throw new TypeError(`Omega channels.recordEvents request is invalid: ${message}`);
}

function rejectUnexpectedChannelRequestKeys(
  value: Record<string, unknown>,
  label: string,
  allowed: readonly string[]
): void {
  const allowedKeys = new Set(allowed);
  const unexpected = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unexpected !== undefined) invalidChannelRequest(`${label}.${unexpected} is not part of the public contract`);
}

function validateChannelRecordEventBatchRequest(
  value: OmegaChannelRecordEventBatchRequest,
  options?: OmegaChannelRecordEventBatchOptions
): void {
  const rawOptions = options as OmegaRequestOptions | undefined;
  const optionHeaders = rawOptions?.headers;
  const hasHeaderKey = Object.keys(optionHeaders ?? {}).some(
    (name) => name.trim().toLowerCase() === IDEMPOTENCY_KEY_HEADER
  );
  if (rawOptions?.idempotencyKey !== undefined || hasHeaderKey) {
    invalidChannelRequest("request-level Idempotency-Key is not accepted; use each event's idempotencyKey");
  }
  if (!isJsonObject(value)) invalidChannelRequest("body must be an object");
  rejectUnexpectedChannelRequestKeys(value, "body", ["events"]);
  if (!Array.isArray(value.events) || value.events.length < 1 || value.events.length > 100) {
    invalidChannelRequest("events must contain 1 through 100 items");
  }

  const idempotencyKeys = new Set<string>();
  for (const [index, rawEvent] of value.events.entries()) {
    const label = `events[${index}]`;
    if (!isJsonObject(rawEvent)) invalidChannelRequest(`${label} must be an object`);
    rejectUnexpectedChannelRequestKeys(rawEvent, label, CHANNEL_RECORD_EVENT_REQUEST_KEYS);

    const rawKey = rawEvent.idempotencyKey;
    const idempotencyKey = typeof rawKey === "string" ? rawKey.trim() : "";
    if (idempotencyKey.length === 0 || idempotencyKey.length > 256 || idempotencyKey.includes("\u0000")) {
      invalidChannelRequest(`${label}.idempotencyKey must be a non-blank string of at most 256 characters`);
    }
    if (idempotencyKeys.has(idempotencyKey)) {
      invalidChannelRequest(`${label}.idempotencyKey duplicates another item key`);
    }
    idempotencyKeys.add(idempotencyKey);

    const eventType = typeof rawEvent.eventType === "string" ? rawEvent.eventType.trim() : "";
    if (!CHANNEL_EVENT_TYPE_PATTERN.test(eventType)) {
      invalidChannelRequest(`${label}.eventType must be a valid event type of at most 128 characters`);
    }
    if (
      !Number.isSafeInteger(rawEvent.schemaVersion) ||
      (rawEvent.schemaVersion as number) < 1 ||
      (rawEvent.schemaVersion as number) > 1_000_000
    ) {
      invalidChannelRequest(`${label}.schemaVersion must be an integer from 1 to 1000000`);
    }
    if (!isJsonObject(rawEvent.payload)) invalidChannelRequest(`${label}.payload must be an object`);
    if (rawEvent.metadata !== undefined && !isJsonObject(rawEvent.metadata)) {
      invalidChannelRequest(`${label}.metadata must be an object when present`);
    }
    if (rawEvent.emit !== undefined && typeof rawEvent.emit !== "boolean") {
      invalidChannelRequest(`${label}.emit must be a boolean when present`);
    }
    if (rawEvent.subscriptionId !== undefined) {
      const subscriptionId =
        typeof rawEvent.subscriptionId === "string" ? rawEvent.subscriptionId.trim() : "";
      if (subscriptionId.length === 0 || subscriptionId.length > 256) {
        invalidChannelRequest(`${label}.subscriptionId must be a non-blank string of at most 256 characters`);
      }
      if (rawEvent.emit !== true) invalidChannelRequest(`${label}.subscriptionId requires emit to be true`);
    }
  }
}

function normalizeChannelCreateSubscriptionRequest(
  body: OmegaChannelCreateSubscriptionRequest
): OmegaChannelCreateSubscriptionRequest {
  const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  if (idempotencyKey.length === 0 || idempotencyKey.length > 256 || idempotencyKey.includes("\u0000")) {
    throw new TypeError(
      "Omega channels.createSubscription request is invalid: idempotencyKey must contain between 1 and 256 characters without NUL"
    );
  }
  return idempotencyKey === body.idempotencyKey ? body : { ...body, idempotencyKey };
}

function rejectConnectorRecordWebhookResponseSecrets(value: unknown, submittedSecret?: string): void {
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    if (isJsonObject(item)) {
      for (const [key, child] of Object.entries(item)) {
        if (key !== "hasSigningSecret" && isSensitiveJsonField(key)) {
          invalidChannelResponse("connector record webhook response projected credential-shaped data");
        }
        visit(child);
      }
      return;
    }
    if (
      submittedSecret !== undefined &&
      submittedSecret.length > 0 &&
      typeof item === "string" &&
      item.includes(submittedSecret)
    ) {
      invalidChannelResponse("connector record webhook response reflected the submitted signing secret");
    }
  };
  visit(value);
}

function validateConnectorRecordWebhookScope(
  value: unknown,
  label: string,
  expected: OmegaConnectorRecordWebhookScopeOptions
): void {
  const scope = channelObject(value, label);
  channelExactKeys(scope, label, ["kind", "accountId", "orgId"]);
  if (scope.kind !== "tenant") invalidChannelResponse(`${label}.kind must be tenant`);
  if (channelString(scope.accountId, `${label}.accountId`) !== expected.accountId) {
    invalidChannelResponse(`${label}.accountId must match the requested connector scope`);
  }
  if (expected.orgId === undefined) {
    if (scope.orgId !== undefined) invalidChannelResponse(`${label}.orgId must be absent`);
  } else if (channelString(scope.orgId, `${label}.orgId`) !== expected.orgId) {
    invalidChannelResponse(`${label}.orgId must match the requested connector scope`);
  }
}

function validateConnectorRecordWebhookSubscription(
  value: unknown,
  label: string,
  channelId: string,
  scope: OmegaConnectorRecordWebhookScopeOptions,
  expected?: {
    readonly expectedSubscriptionId?: string;
    readonly expectedStatus?: "active" | "disabled";
    readonly submittedSecret?: string;
  }
): string {
  const subscription = channelObject(value, label);
  channelExactKeys(subscription, label, [
    "scope",
    "id",
    "channelId",
    "url",
    "status",
    "createdAt",
    "updatedAt",
    "description",
    "eventTypes",
    "hasSigningSecret",
    "retryPolicy"
  ]);
  validateChannelSubscription(subscription, label);
  validateConnectorRecordWebhookScope(subscription.scope, `${label}.scope`, scope);
  const subscriptionId = channelString(subscription.id, `${label}.id`);
  if (expected?.expectedSubscriptionId !== undefined && subscriptionId !== expected.expectedSubscriptionId) {
    invalidChannelResponse(`${label}.id must match the request path`);
  }
  if (expected?.expectedStatus !== undefined && subscription.status !== expected.expectedStatus) {
    invalidChannelResponse(`${label}.status must be ${expected.expectedStatus}`);
  }
  if (expected?.submittedSecret !== undefined && subscription.hasSigningSecret !== true) {
    invalidChannelResponse(`${label}.hasSigningSecret must confirm the write-only secret`);
  }
  if (subscription.channelId !== channelId) {
    invalidChannelResponse(`${label}.channelId must match the response channelId`);
  }
  const target = new URL(subscription.url as string);
  if (target.username.length > 0 || target.password.length > 0 || target.hash.length > 0) {
    invalidChannelResponse(`${label}.url must not contain credentials or a fragment`);
  }
  const eventTypes = channelArray(subscription.eventTypes, `${label}.eventTypes`);
  if (eventTypes.length !== 1 || eventTypes[0] !== CONNECTOR_RECORD_WEBHOOK_EVENT_TYPE) {
    invalidChannelResponse(`${label}.eventTypes must contain only ${CONNECTOR_RECORD_WEBHOOK_EVENT_TYPE}`);
  }
  if (subscription.retryPolicy !== undefined) {
    channelExactKeys(
      channelObject(subscription.retryPolicy, `${label}.retryPolicy`),
      `${label}.retryPolicy`,
      ["maxAttempts", "initialDelayMs", "maxDelayMs"]
    );
  }
  return subscriptionId;
}

function connectorRecordWebhookEnvelope(
  value: unknown,
  fields: readonly ("subscriptions" | "subscription" | "duplicate")[],
  submittedSecret?: string
): Record<string, unknown> {
  rejectConnectorRecordWebhookResponseSecrets(value, submittedSecret);
  const response = channelResponse(value, "connector record webhook response", true);
  channelExactKeys(response, "connector record webhook response", [
    "schemaVersion",
    "ok",
    "generatedAt",
    "channelId",
    ...fields,
    "request_id",
    "receipt"
  ]);
  if (response.ok !== true) invalidChannelResponse("connector record webhook response.ok must be true");
  return response;
}

function connectorRecordWebhookSubscriptionsValidator(
  scope: OmegaConnectorRecordWebhookScopeOptions
): (value: unknown) => void {
  return (value) => {
    const response = connectorRecordWebhookEnvelope(value, ["subscriptions"]);
    const channelId = channelString(response.channelId, "connector record webhook response.channelId");
    const subscriptions = channelArray(response.subscriptions, "connector record webhook response.subscriptions");
    const ids = new Set<string>();
    for (const [index, subscription] of subscriptions.entries()) {
      const id = validateConnectorRecordWebhookSubscription(
        subscription,
        `connector record webhook response.subscriptions[${index}]`,
        channelId,
        scope
      );
      if (ids.has(id)) {
        invalidChannelResponse("connector record webhook response.subscriptions must not contain duplicate ids");
      }
      ids.add(id);
    }
  };
}

function connectorRecordWebhookSubscriptionValidator(
  scope: OmegaConnectorRecordWebhookScopeOptions,
  expected: {
    readonly expectedSubscriptionId?: string;
    readonly expectedStatus?: "active" | "disabled";
    readonly submittedSecret?: string;
    readonly requireDuplicate?: boolean;
  } = {}
): (value: unknown) => void {
  return (value) => {
    const response = connectorRecordWebhookEnvelope(
      value,
      ["subscription", ...(expected.requireDuplicate ? ["duplicate"] as const : [])],
      expected.submittedSecret
    );
    if (expected.requireDuplicate && typeof response.duplicate !== "boolean") {
      invalidChannelResponse("connector record webhook response.duplicate must be a boolean");
    }
    const channelId = channelString(response.channelId, "connector record webhook response.channelId");
    validateConnectorRecordWebhookSubscription(
      response.subscription,
      "connector record webhook response.subscription",
      channelId,
      scope,
      expected
    );
  };
}

function connectorRecordWebhookTestValidator(
  scope: OmegaConnectorRecordWebhookScopeOptions,
  expectedSubscriptionId: string
): (value: unknown) => void {
  return (value) => {
    rejectConnectorRecordWebhookResponseSecrets(value);
    validateChannelTestSubscriptionResponse(value);
    const response = channelObject(value, "connector record webhook response");
    if (response.subscriptionId !== expectedSubscriptionId) {
      invalidChannelResponse("connector record webhook response.subscriptionId must match the request path");
    }
    const event = channelObject(response.event, "connector record webhook response.event");
    const delivery = channelObject(response.delivery, "connector record webhook response.delivery");
    validateConnectorRecordWebhookScope(event.scope, "connector record webhook response.event.scope", scope);
    validateConnectorRecordWebhookScope(delivery.scope, "connector record webhook response.delivery.scope", scope);
  };
}

function channelBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") invalidChannelResponse(`${label} must be a boolean`);
  return value;
}

function channelScopeIdentity(value: unknown, label: string): string {
  const scope = channelObject(value, label);
  validateChannelSummaryScope(scope, label);
  return scope.kind === "tenant"
    ? JSON.stringify([scope.kind, scope.accountId, scope.orgId ?? null, scope.workspaceId ?? null])
    : JSON.stringify([scope.kind, scope.deploymentId]);
}

function requireMatchingChannelScope(actual: string, expected: string | undefined, label: string): void {
  if (expected !== undefined && actual !== expected) {
    invalidChannelResponse(`${label} must match the response scope`);
  }
}

function exactChannelResponse(
  value: unknown,
  expectedChannelId: string,
  fields: readonly string[]
): Record<string, unknown> {
  const response = channelResponse(value, "channel response", true, !fields.includes("receipt"));
  channelExactKeys(response, "channel response", [
    "schemaVersion",
    "generatedAt",
    "channelId",
    ...fields,
    "request_id",
    "receipt"
  ]);
  if (response.channelId !== expectedChannelId) {
    invalidChannelResponse("channel response.channelId must match the request path");
  }
  return response;
}

function validateStrictChannelEvent(
  value: unknown,
  label: string,
  channelId: string,
  expectedScope?: string
): { readonly event: Record<string, unknown>; readonly scope: string } {
  validateChannelEvent(value, label);
  const event = channelObject(value, label);
  channelExactKeys(event, label, CHANNEL_EVENT_KEYS);
  const scope = channelScopeIdentity(event.scope, `${label}.scope`);
  requireMatchingChannelScope(scope, expectedScope, `${label}.scope`);
  if (event.channelId !== channelId) invalidChannelResponse(`${label}.channelId must match the response channelId`);
  return { event, scope };
}

function validateStrictChannelDelivery(
  value: unknown,
  label: string,
  channelId: string,
  expectedScope?: string
): { readonly delivery: Record<string, unknown>; readonly scope: string } {
  validateChannelDelivery(value, label);
  const delivery = channelObject(value, label);
  channelExactKeys(delivery, label, CHANNEL_DELIVERY_KEYS);
  const scope = channelScopeIdentity(delivery.scope, `${label}.scope`);
  requireMatchingChannelScope(scope, expectedScope, `${label}.scope`);
  if (delivery.channelId !== channelId) {
    invalidChannelResponse(`${label}.channelId must match the response channelId`);
  }
  if (delivery.attemptHistory !== undefined) {
    for (const [index, rawAttempt] of channelArray(delivery.attemptHistory, `${label}.attemptHistory`).entries()) {
      channelExactKeys(
        channelObject(rawAttempt, `${label}.attemptHistory[${index}]`),
        `${label}.attemptHistory[${index}]`,
        ["at", "status", "statusCode", "error"]
      );
    }
  }
  if (delivery.envelope !== undefined) validateChannelDeliveryEnvelope(delivery.envelope, `${label}.envelope`);
  return { delivery, scope };
}

function validateChannelDeliveryEnvelope(value: unknown, label: string): void {
  const envelope = channelObject(value, label);
  channelExactKeys(envelope, label, [
    "protocol", "bodySha256", "bodyBytes", "canonicalBody", "targetIdentity", "signatureTimestamp", "headers"
  ]);
  if (envelope.protocol !== "omega-channel-delivery-envelope/v1") {
    invalidChannelResponse(`${label}.protocol is unsupported`);
  }
  for (const field of ["bodySha256", "targetIdentity"] as const) {
    const digest = channelString(envelope[field], `${label}.${field}`);
    if (!/^[a-f0-9]{64}$/u.test(digest)) invalidChannelResponse(`${label}.${field} must be a SHA-256 hex digest`);
  }
  channelInteger(envelope.bodyBytes, `${label}.bodyBytes`);
  optionalChannelString(envelope.canonicalBody, `${label}.canonicalBody`);
  optionalChannelString(envelope.signatureTimestamp, `${label}.signatureTimestamp`);
  const headers = channelObject(envelope.headers, `${label}.headers`);
  for (const [name, headerValue] of Object.entries(headers)) {
    channelString(name, `${label}.headers name`);
    channelString(headerValue, `${label}.headers.${name}`);
    if (/(?:authorization|cookie|credential|secret|token|password|api[-_]?key)/iu.test(name)) {
      invalidChannelResponse(`${label}.headers must not contain credential-shaped names`);
    }
    if (/\bBearer\s+[A-Za-z0-9._~+\/-]+|\b(?:api[-_ ]?key|token|secret|authorization)\s*[:=]/iu.test(headerValue as string)) {
      invalidChannelResponse(`${label}.headers must not contain credential-shaped values`);
    }
  }
}

function validateStrictDeliveryCounts(value: unknown, deliveries: readonly Record<string, unknown>[]): void {
  const counts = channelObject(value, "channel response.counts");
  channelExactKeys(counts, "channel response.counts", ["pending", "delivered", "deadLetter"]);
  const expected = { pending: 0, delivered: 0, deadLetter: 0 };
  for (const delivery of deliveries) {
    if (delivery.status === "pending") expected.pending += 1;
    else if (delivery.status === "delivered") expected.delivered += 1;
    else expected.deadLetter += 1;
  }
  for (const key of ["pending", "delivered", "deadLetter"] as const) {
    const actual = channelInteger(counts[key], `channel response.counts.${key}`);
    if (actual !== expected[key]) {
      invalidChannelResponse(`channel response.counts.${key} must match delivery statuses`);
    }
  }
}

function channelJsonMatches(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => channelJsonMatches(item, right[index]))
    );
  }
  if (!isJsonObject(left) || !isJsonObject(right)) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] && channelJsonMatches(left[key], right[key]))
  );
}

function validateChannelEventSchemaEntity(
  value: unknown,
  label: string,
  channelId: string,
  expected?: {
    readonly eventType?: string;
    readonly version?: number;
    readonly schema?: OmegaChannelJsonObject;
    readonly scope?: string;
  }
): { readonly eventSchema: Record<string, unknown>; readonly scope: string } {
  const eventSchema = channelObject(value, label);
  channelExactKeys(eventSchema, label, [
    "scope",
    "id",
    "channelId",
    "eventType",
    "version",
    "dialect",
    "digest",
    "createdAt",
    "schema"
  ]);
  const scope = channelScopeIdentity(eventSchema.scope, `${label}.scope`);
  requireMatchingChannelScope(scope, expected?.scope, `${label}.scope`);
  channelString(eventSchema.id, `${label}.id`);
  if (eventSchema.channelId !== channelId) invalidChannelResponse(`${label}.channelId must match the response channelId`);
  const eventType = channelString(eventSchema.eventType, `${label}.eventType`);
  if (!CHANNEL_EVENT_TYPE_PATTERN.test(eventType) || eventType.startsWith("omega.")) {
    invalidChannelResponse(`${label}.eventType must be a custom channel event type`);
  }
  const version = channelInteger(eventSchema.version, `${label}.version`, 1, 1_000_000);
  if (eventSchema.dialect !== "https://json-schema.org/draft/2020-12/schema") {
    invalidChannelResponse(`${label}.dialect is unsupported`);
  }
  const digest = channelString(eventSchema.digest, `${label}.digest`);
  if (!CHANNEL_SHA256_PATTERN.test(digest)) invalidChannelResponse(`${label}.digest must be a SHA-256 hex digest`);
  channelTimestamp(eventSchema.createdAt, `${label}.createdAt`);
  channelObject(eventSchema.schema, `${label}.schema`);
  if (expected?.eventType !== undefined && eventType !== expected.eventType) {
    invalidChannelResponse(`${label}.eventType must match the request`);
  }
  if (expected?.version !== undefined && version !== expected.version) {
    invalidChannelResponse(`${label}.version must match the request`);
  }
  if (expected?.schema !== undefined && !channelJsonMatches(eventSchema.schema, expected.schema)) {
    invalidChannelResponse(`${label}.schema must match the registered request schema`);
  }
  return { eventSchema, scope };
}

function validateChannelEventSchemasResponse(value: unknown, channelId: string): void {
  const response = exactChannelResponse(value, channelId, ["total", "items"]);
  const total = channelInteger(response.total, "channel response.total");
  const items = channelArray(response.items, "channel response.items");
  let scope: string | undefined;
  const ids = new Set<string>();
  const versions = new Set<string>();
  for (const [index, item] of items.entries()) {
    const validated = validateChannelEventSchemaEntity(item, `channel response.items[${index}]`, channelId, {
      ...(scope !== undefined ? { scope } : {})
    });
    scope ??= validated.scope;
    const id = validated.eventSchema.id as string;
    const versionKey = `${validated.eventSchema.eventType as string}\u0000${validated.eventSchema.version as number}`;
    if (ids.has(id) || versions.has(versionKey)) {
      invalidChannelResponse("channel response.items must not contain duplicate schema identities");
    }
    ids.add(id);
    versions.add(versionKey);
  }
  if (total !== items.length) invalidChannelResponse("channel response.total must match items.length");
}

function validateChannelEventSchemaResponse(
  value: unknown,
  channelId: string,
  eventType: string,
  version: number
): void {
  const response = exactChannelResponse(value, channelId, ["eventSchema"]);
  validateChannelEventSchemaEntity(response.eventSchema, "channel response.eventSchema", channelId, {
    eventType,
    version
  });
}

function validateChannelCreateEventSchemaResponse(
  value: unknown,
  channelId: string,
  request: OmegaChannelCreateEventSchemaRequest
): void {
  const response = exactChannelResponse(value, channelId, ["ok", "status", "duplicate", "eventSchema"]);
  if (response.ok !== true) invalidChannelResponse("channel response.ok must be true");
  if (response.status !== "created" && response.status !== "deduplicated") {
    invalidChannelResponse("channel response.status is invalid");
  }
  const duplicate = channelBoolean(response.duplicate, "channel response.duplicate");
  if ((response.status === "deduplicated") !== duplicate) {
    invalidChannelResponse("channel response.duplicate must agree with status");
  }
  validateChannelEventSchemaEntity(response.eventSchema, "channel response.eventSchema", channelId, {
    ...request,
    eventType: request.eventType.trim()
  });
}

function validateChannelRecordEventResponse(
  value: unknown,
  channelId: string,
  request: OmegaChannelRecordEventRequest
): void {
  const response = exactChannelResponse(value, channelId, [
    "ok",
    "status",
    "duplicate",
    "event",
    "total",
    "counts",
    "deliveries"
  ]);
  if (response.ok !== true) invalidChannelResponse("channel response.ok must be true");
  if (response.status !== "recorded" && response.status !== "deduplicated") {
    invalidChannelResponse("channel response.status is invalid");
  }
  const duplicate = channelBoolean(response.duplicate, "channel response.duplicate");
  if ((response.status === "deduplicated") !== duplicate) {
    invalidChannelResponse("channel response.duplicate must agree with status");
  }

  const { event, scope } = validateStrictChannelEvent(response.event, "channel response.event", channelId);
  if (event.agentId !== "omega-webhook-api" || event.channelKind !== "webhook.custom" || event.taskId !== event.id) {
    invalidChannelResponse("channel response.event is not a recorded custom webhook event");
  }
  if (!channelJsonMatches(event.payload, request.payload)) {
    invalidChannelResponse("channel response.event.payload must match the request payload");
  }
  const metadata = channelObject(event.metadata, "channel response.event.metadata");
  if (metadata.eventType !== request.eventType.trim()) {
    invalidChannelResponse("channel response.event.metadata.eventType must match the request");
  }
  const binding = channelObject(metadata.omegaWebhook, "channel response.event.metadata.omegaWebhook");
  channelExactKeys(binding, "channel response.event.metadata.omegaWebhook", [
    "protocol",
    "schemaId",
    "schemaVersion",
    "schemaDigest",
    "requestHash"
  ]);
  if (binding.protocol !== "omega-webhook-event/v1") {
    invalidChannelResponse("channel response.event.metadata.omegaWebhook.protocol is unsupported");
  }
  channelString(binding.schemaId, "channel response.event.metadata.omegaWebhook.schemaId");
  if (binding.schemaVersion !== request.schemaVersion) {
    invalidChannelResponse("channel response.event.metadata.omegaWebhook.schemaVersion must match the request");
  }
  for (const field of ["schemaDigest", "requestHash"] as const) {
    const digest = channelString(binding[field], `channel response.event.metadata.omegaWebhook.${field}`);
    if (!CHANNEL_SHA256_PATTERN.test(digest)) {
      invalidChannelResponse(`channel response.event.metadata.omegaWebhook.${field} must be a SHA-256 hex digest`);
    }
  }

  const total = channelInteger(response.total, "channel response.total");
  const rawDeliveries = channelArray(response.deliveries, "channel response.deliveries");
  const deliveries: Record<string, unknown>[] = [];
  for (const [index, item] of rawDeliveries.entries()) {
    const { delivery } = validateStrictChannelDelivery(
      item,
      `channel response.deliveries[${index}]`,
      channelId,
      scope
    );
    if (
      delivery.eventKey !== event.dedupeKey ||
      delivery.triggerEventId !== event.id ||
      delivery.eventDedupeKey !== event.dedupeKey
    ) {
      invalidChannelResponse(`channel response.deliveries[${index}] must reference the recorded event`);
    }
    if (request.subscriptionId !== undefined && delivery.subscriptionId !== request.subscriptionId.trim()) {
      invalidChannelResponse(`channel response.deliveries[${index}].subscriptionId must match the request`);
    }
    deliveries.push(delivery);
  }
  if (total !== deliveries.length) invalidChannelResponse("channel response.total must match deliveries.length");
  if (request.emit !== true && deliveries.length > 0) {
    invalidChannelResponse("channel response.deliveries must be empty when emit was not requested");
  }
  validateStrictDeliveryCounts(response.counts, deliveries);
}

function validateChannelRecordEventBatchResponse(
  value: unknown,
  httpResponse: Response,
  channelId: string,
  request: OmegaChannelRecordEventBatchRequest
): void {
  const response = exactChannelResponse(value, channelId, [
    "ok",
    "status",
    "total",
    "succeeded",
    "failed",
    "recorded",
    "deduplicated",
    "deliveries",
    "results"
  ]);
  if (response.ok !== true) invalidChannelResponse("channel response.ok must be true");
  if (response.status !== "completed" && response.status !== "partial") {
    invalidChannelResponse("channel response.status is invalid");
  }
  if (httpResponse.status !== 200 && httpResponse.status !== 201 && httpResponse.status !== 207) {
    invalidChannelResponse("channel batch response HTTP status must be 200, 201, or 207");
  }

  const total = channelInteger(response.total, "channel response.total", 1, 100);
  const succeeded = channelInteger(response.succeeded, "channel response.succeeded", 0, 100);
  const failed = channelInteger(response.failed, "channel response.failed", 0, 100);
  const recorded = channelInteger(response.recorded, "channel response.recorded", 0, 100);
  const deduplicated = channelInteger(response.deduplicated, "channel response.deduplicated", 0, 100);
  const deliveryTotal = channelInteger(response.deliveries, "channel response.deliveries");
  const results = channelArray(response.results, "channel response.results");
  if (total !== request.events.length || total !== results.length) {
    invalidChannelResponse("channel response.total and results.length must match the request events length");
  }
  if (succeeded + failed !== total) {
    invalidChannelResponse("channel response.succeeded + failed must equal total");
  }
  if (recorded + deduplicated !== succeeded) {
    invalidChannelResponse("channel response.recorded + deduplicated must equal succeeded");
  }

  let actualSucceeded = 0;
  let actualFailed = 0;
  let actualRecorded = 0;
  let actualDeduplicated = 0;
  let actualDeliveries = 0;
  let batchScope: string | undefined;
  const eventIds = new Set<string>();
  const eventDedupeKeys = new Set<string>();
  const deliveryIds = new Set<string>();

  for (const [index, rawResult] of results.entries()) {
    const label = `channel response.results[${index}]`;
    const result = channelObject(rawResult, label);
    const resultIndex = channelInteger(result.index, `${label}.index`, 0, 99);
    if (resultIndex !== index) invalidChannelResponse(`${label}.index must be ordered and contiguous`);
    const idempotencyKey = channelString(result.idempotencyKey, `${label}.idempotencyKey`);
    if (idempotencyKey.length > 256 || idempotencyKey.includes("\u0000")) {
      invalidChannelResponse(`${label}.idempotencyKey is invalid`);
    }
    if (idempotencyKey !== request.events[index]!.idempotencyKey.trim()) {
      invalidChannelResponse(`${label}.idempotencyKey must match the request item`);
    }

    if (result.ok === true) {
      channelExactKeys(result, label, [
        "index",
        "idempotencyKey",
        "ok",
        "status",
        "duplicate",
        "event",
        "total",
        "counts",
        "deliveries"
      ]);
      validateChannelRecordEventResponse(
        {
          schemaVersion: response.schemaVersion,
          generatedAt: response.generatedAt,
          channelId: response.channelId,
          ok: result.ok,
          status: result.status,
          duplicate: result.duplicate,
          event: result.event,
          total: result.total,
          counts: result.counts,
          deliveries: result.deliveries
        },
        channelId,
        request.events[index]!
      );

      actualSucceeded += 1;
      if (result.status === "recorded") actualRecorded += 1;
      else actualDeduplicated += 1;
      actualDeliveries += result.total as number;

      const event = channelObject(result.event, `${label}.event`);
      const scope = channelScopeIdentity(event.scope, `${label}.event.scope`);
      batchScope ??= scope;
      requireMatchingChannelScope(scope, batchScope, `${label}.event.scope`);
      const eventId = event.id as string;
      const eventDedupeKey = event.dedupeKey as string;
      if (eventIds.has(eventId) || eventDedupeKeys.has(eventDedupeKey)) {
        invalidChannelResponse("channel response successful results must reference distinct events");
      }
      eventIds.add(eventId);
      eventDedupeKeys.add(eventDedupeKey);

      for (const [deliveryIndex, rawDelivery] of (result.deliveries as readonly unknown[]).entries()) {
        const delivery = channelObject(rawDelivery, `${label}.deliveries[${deliveryIndex}]`);
        const deliveryId = delivery.id as string;
        if (deliveryIds.has(deliveryId)) {
          invalidChannelResponse("channel response successful results must reference distinct deliveries");
        }
        deliveryIds.add(deliveryId);
      }
    } else if (result.ok === false) {
      channelExactKeys(result, label, ["index", "idempotencyKey", "ok", "code", "message"]);
      channelString(result.code, `${label}.code`);
      channelString(result.message, `${label}.message`);
      actualFailed += 1;
    } else {
      invalidChannelResponse(`${label}.ok must be a boolean discriminant`);
    }
  }

  if (
    succeeded !== actualSucceeded ||
    failed !== actualFailed ||
    recorded !== actualRecorded ||
    deduplicated !== actualDeduplicated ||
    deliveryTotal !== actualDeliveries
  ) {
    invalidChannelResponse("channel response aggregate totals must match the ordered item results");
  }
  const expectedStatus = actualFailed === 0 ? "completed" : "partial";
  if (response.status !== expectedStatus) {
    invalidChannelResponse("channel response.status must agree with the item outcomes");
  }
  const expectedHttpStatus = actualFailed > 0 ? 207 : actualRecorded > 0 ? 201 : 200;
  if (httpResponse.status !== expectedHttpStatus) {
    invalidChannelResponse("channel batch response HTTP status must agree with the item outcomes");
  }
}

function validateChannelReplayReceiptEntity(
  value: unknown,
  label: string,
  channelId: string,
  expected?: {
    readonly replayId?: string;
    readonly scope?: string;
    readonly idempotencyKey?: string;
    readonly request?: OmegaChannelCreateReplayRequest;
  }
): {
  readonly replay: Record<string, unknown>;
  readonly scope: string;
  readonly sourceEventIds: readonly string[];
  readonly replayEventIds: readonly string[];
} {
  const replay = channelObject(value, label);
  channelExactKeys(replay, label, [
    "scope",
    "id",
    "channelId",
    "idempotencyKey",
    "createdAt",
    "from",
    "to",
    "subscriptionId",
    "eventTypes",
    "limit",
    "selected",
    "truncated",
    "sourceEventIds",
    "replayEventIds"
  ]);
  const scope = channelScopeIdentity(replay.scope, `${label}.scope`);
  requireMatchingChannelScope(scope, expected?.scope, `${label}.scope`);
  const id = channelString(replay.id, `${label}.id`);
  if (expected?.replayId !== undefined && id !== expected.replayId) {
    invalidChannelResponse(`${label}.id must match the request path`);
  }
  if (replay.channelId !== channelId) invalidChannelResponse(`${label}.channelId must match the response channelId`);
  const idempotencyKey = channelString(replay.idempotencyKey, `${label}.idempotencyKey`);
  if (idempotencyKey.length > 256 || idempotencyKey.includes("\u0000")) {
    invalidChannelResponse(`${label}.idempotencyKey is invalid`);
  }
  if (expected?.idempotencyKey !== undefined && idempotencyKey !== expected.idempotencyKey.trim()) {
    invalidChannelResponse(`${label}.idempotencyKey must match the request`);
  }
  channelTimestamp(replay.createdAt, `${label}.createdAt`);
  channelTimestamp(replay.from, `${label}.from`);
  channelTimestamp(replay.to, `${label}.to`);
  const fromMs = Date.parse(replay.from as string);
  const toMs = Date.parse(replay.to as string);
  if (toMs <= fromMs || toMs - fromMs > 7 * 24 * 60 * 60 * 1_000) {
    invalidChannelResponse(`${label} must describe a replay window of at most seven days`);
  }
  const subscriptionId = channelString(replay.subscriptionId, `${label}.subscriptionId`);
  if (replay.eventTypes !== undefined) {
    const eventTypes = channelArray(replay.eventTypes, `${label}.eventTypes`);
    if (eventTypes.length < 1 || eventTypes.length > 50) {
      invalidChannelResponse(`${label}.eventTypes must contain between 1 and 50 values`);
    }
    const seen = new Set<string>();
    for (const [index, item] of eventTypes.entries()) {
      const eventType = channelString(item, `${label}.eventTypes[${index}]`);
      if (!CHANNEL_EVENT_TYPE_PATTERN.test(eventType) || seen.has(eventType)) {
        invalidChannelResponse(`${label}.eventTypes must contain unique valid event types`);
      }
      seen.add(eventType);
    }
  }
  const limit = channelInteger(replay.limit, `${label}.limit`, 1, CHANNEL_REPLAY_MAX_EVENTS);
  const selected = channelInteger(replay.selected, `${label}.selected`, 0, limit);
  const truncated = channelBoolean(replay.truncated, `${label}.truncated`);
  if (truncated && selected !== limit) invalidChannelResponse(`${label}.selected must equal limit when truncated`);

  const readReceiptIds = (field: "sourceEventIds" | "replayEventIds"): readonly string[] => {
    const ids = channelArray(replay[field], `${label}.${field}`).map((item, index) =>
      channelString(item, `${label}.${field}[${index}]`)
    );
    if (ids.length !== selected || new Set(ids).size !== ids.length) {
      invalidChannelResponse(`${label}.${field} must contain selected unique ids`);
    }
    return ids;
  };
  const sourceEventIds = readReceiptIds("sourceEventIds");
  const replayEventIds = readReceiptIds("replayEventIds");

  const request = expected?.request;
  if (request !== undefined) {
    if (subscriptionId !== request.subscriptionId.trim()) {
      invalidChannelResponse(`${label}.subscriptionId must match the request`);
    }
    if (Date.parse(request.from) !== fromMs || Date.parse(request.to) !== toMs) {
      invalidChannelResponse(`${label} replay window must match the request`);
    }
    if (limit !== (request.limit ?? 50)) invalidChannelResponse(`${label}.limit must match the request`);
    const requestedTypes =
      request.eventTypes === undefined ? undefined : [...new Set(request.eventTypes.map((eventType) => eventType.trim()))];
    if (requestedTypes !== undefined && !channelJsonMatches(replay.eventTypes, requestedTypes)) {
      invalidChannelResponse(`${label}.eventTypes must match the request`);
    }
    if (requestedTypes === undefined && replay.eventTypes !== undefined) {
      invalidChannelResponse(`${label}.eventTypes must be absent when the request did not filter them`);
    }
  }
  return { replay, scope, sourceEventIds, replayEventIds };
}

function validateChannelReplaysResponse(value: unknown, channelId: string): void {
  const response = exactChannelResponse(value, channelId, ["total", "items"]);
  const total = channelInteger(response.total, "channel response.total");
  const items = channelArray(response.items, "channel response.items");
  let scope: string | undefined;
  const ids = new Set<string>();
  for (const [index, item] of items.entries()) {
    const validated = validateChannelReplayReceiptEntity(item, `channel response.items[${index}]`, channelId, {
      ...(scope !== undefined ? { scope } : {})
    });
    scope ??= validated.scope;
    const id = validated.replay.id as string;
    if (ids.has(id)) invalidChannelResponse("channel response.items must not contain duplicate replay ids");
    ids.add(id);
  }
  if (total !== items.length) invalidChannelResponse("channel response.total must match items.length");
}

function validateChannelReplayResponse(value: unknown, channelId: string, replayId: string): void {
  const response = exactChannelResponse(value, channelId, ["replay"]);
  validateChannelReplayReceiptEntity(response.replay, "channel response.replay", channelId, { replayId });
}

function validateChannelCreateReplayResponse(
  value: unknown,
  channelId: string,
  request: OmegaChannelCreateReplayRequest,
  expectedIdempotencyKey?: string
): void {
  const response = exactChannelResponse(value, channelId, [
    "ok",
    "status",
    "duplicate",
    "receipt",
    "totalEvents",
    "totalDeliveries",
    "counts",
    "events",
    "deliveries"
  ]);
  if (response.ok !== true) invalidChannelResponse("channel response.ok must be true");
  if (response.status !== "created" && response.status !== "deduplicated") {
    invalidChannelResponse("channel response.status is invalid");
  }
  const duplicate = channelBoolean(response.duplicate, "channel response.duplicate");
  if ((response.status === "deduplicated") !== duplicate) {
    invalidChannelResponse("channel response.duplicate must agree with status");
  }
  const receipt = validateChannelReplayReceiptEntity(response.receipt, "channel response.receipt", channelId, {
    ...(expectedIdempotencyKey !== undefined ? { idempotencyKey: expectedIdempotencyKey } : {}),
    request
  });

  const totalEvents = channelInteger(response.totalEvents, "channel response.totalEvents");
  const rawEvents = channelArray(response.events, "channel response.events");
  const eventById = new Map<string, Record<string, unknown>>();
  for (const [index, rawEvent] of rawEvents.entries()) {
    const { event } = validateStrictChannelEvent(
      rawEvent,
      `channel response.events[${index}]`,
      channelId,
      receipt.scope
    );
    const expectedReplayId = receipt.replayEventIds[index];
    const expectedSourceId = receipt.sourceEventIds[index];
    if (event.id !== expectedReplayId || event.channelKind !== "webhook.replay" || event.at !== receipt.replay.createdAt) {
      invalidChannelResponse(`channel response.events[${index}] must match the replay receipt`);
    }
    const metadata = channelObject(event.metadata, `channel response.events[${index}].metadata`);
    const replayMetadata = channelObject(metadata.omegaReplay, `channel response.events[${index}].metadata.omegaReplay`);
    channelExactKeys(replayMetadata, `channel response.events[${index}].metadata.omegaReplay`, [
      "protocol",
      "replayId",
      "sourceEventId",
      "sourceSeq",
      "sourceAt",
      "sourceDedupeKey"
    ]);
    if (
      replayMetadata.protocol !== "omega-webhook-replay/v1" ||
      replayMetadata.replayId !== receipt.replay.id ||
      replayMetadata.sourceEventId !== expectedSourceId
    ) {
      invalidChannelResponse(`channel response.events[${index}].metadata.omegaReplay must match the receipt`);
    }
    channelInteger(replayMetadata.sourceSeq, `channel response.events[${index}].metadata.omegaReplay.sourceSeq`);
    channelTimestamp(replayMetadata.sourceAt, `channel response.events[${index}].metadata.omegaReplay.sourceAt`);
    channelString(replayMetadata.sourceDedupeKey, `channel response.events[${index}].metadata.omegaReplay.sourceDedupeKey`);
    eventById.set(event.id as string, event);
  }
  if (totalEvents !== rawEvents.length || totalEvents !== receipt.replay.selected) {
    invalidChannelResponse("channel response.totalEvents must match events.length and receipt.selected");
  }

  const totalDeliveries = channelInteger(response.totalDeliveries, "channel response.totalDeliveries");
  const rawDeliveries = channelArray(response.deliveries, "channel response.deliveries");
  const deliveries: Record<string, unknown>[] = [];
  for (const [index, rawDelivery] of rawDeliveries.entries()) {
    const { delivery } = validateStrictChannelDelivery(
      rawDelivery,
      `channel response.deliveries[${index}]`,
      channelId,
      receipt.scope
    );
    const event = eventById.get(delivery.triggerEventId as string);
    if (
      event === undefined ||
      delivery.subscriptionId !== receipt.replay.subscriptionId ||
      delivery.eventKey !== event.dedupeKey ||
      delivery.eventDedupeKey !== event.dedupeKey
    ) {
      invalidChannelResponse(`channel response.deliveries[${index}] must reference a replay event and subscription`);
    }
    deliveries.push(delivery);
  }
  if (totalDeliveries !== deliveries.length) {
    invalidChannelResponse("channel response.totalDeliveries must match deliveries.length");
  }
  validateStrictDeliveryCounts(response.counts, deliveries);
}

const CHANNEL_ALERTS_SCHEMA_VERSION = "os-channel-alerts/v1" as const;
const CHANNEL_ALERTS_CLASSIFIER_ID = "omega-webhook-delivery-slo/v1" as const;
const CHANNEL_ALERTS_MAX_PAGE_ITEMS = 1_000;
const CHANNEL_ALERTS_MAX_EVIDENCE_ITEMS = 100;
const CHANNEL_ALERTS_MAX_TRANSITIONS = 100;
const CHANNEL_ALERTS_MAX_NOTIFICATION_DELIVERIES = 1_000;

function channelAlertsResponse(
  value: unknown,
  channelId: string,
  fields: readonly string[],
  label = "channel alerts response"
): Record<string, unknown> {
  const response = channelObject(value, label);
  channelExactKeys(response, label, [
    "schemaVersion",
    "generatedAt",
    "channelId",
    ...fields,
    "request_id",
    "receipt"
  ]);
  if (response.schemaVersion !== CHANNEL_ALERTS_SCHEMA_VERSION) {
    invalidChannelResponse(`${label}.schemaVersion is unsupported`);
  }
  channelTimestamp(response.generatedAt, `${label}.generatedAt`);
  if (response.channelId !== channelId) invalidChannelResponse(`${label}.channelId must match the request path`);
  optionalChannelString(response.request_id, `${label}.request_id`);
  if (response.receipt !== undefined) validateChannelAuditReceipt(response.receipt, `${label}.receipt`);
  return response;
}

function validateChannelAlertsBoundedPage(
  response: Record<string, unknown>,
  key: "items" | "deliveries"
): readonly unknown[] {
  const total = channelInteger(response.total, "channel alerts response.total", 0, CHANNEL_ALERTS_MAX_PAGE_ITEMS);
  const items = channelArray(response[key], `channel alerts response.${key}`);
  if (items.length > CHANNEL_ALERTS_MAX_PAGE_ITEMS) {
    invalidChannelResponse(`channel alerts response.${key} exceeds the SDK bound`);
  }
  if (total !== items.length) invalidChannelResponse(`channel alerts response.total must match ${key}.length`);
  return items;
}

function validateChannelAlertSeverityList(value: unknown, label: string): readonly OmegaChannelAlertSeverity[] {
  const severities = channelArray(value, label);
  if (severities.length < 1 || severities.length > 2) invalidChannelResponse(`${label} must contain 1 through 2 severities`);
  const seen = new Set<string>();
  for (const [index, severity] of severities.entries()) {
    if (severity !== "warning" && severity !== "critical") invalidChannelResponse(`${label}[${index}] is invalid`);
    if (seen.has(severity)) invalidChannelResponse(`${label} must not contain duplicates`);
    seen.add(severity);
  }
  return severities as readonly OmegaChannelAlertSeverity[];
}

function validateChannelAlertPolicy(
  value: unknown,
  label: string,
  channelId: string,
  expected?: {
    readonly policyId?: string;
    readonly status?: OmegaChannelAlertPolicyStatus;
    readonly request?: OmegaChannelAlertPolicyCreateInput;
  }
): void {
  const policy = channelObject(value, label);
  channelExactKeys(policy, label, [
    "id",
    "channelId",
    "name",
    "classifierId",
    "status",
    "monitoredSubscriptionId",
    "notificationSubscriptionId",
    "severities",
    "repeatIntervalMs",
    "createdAt",
    "updatedAt",
    "disabledAt",
    "lastEvaluatedAt"
  ]);
  const id = channelString(policy.id, `${label}.id`);
  if (expected?.policyId !== undefined && id !== expected.policyId) invalidChannelResponse(`${label}.id must match the request path`);
  if (policy.channelId !== channelId) invalidChannelResponse(`${label}.channelId must match the request path`);
  channelString(policy.name, `${label}.name`);
  if (policy.classifierId !== CHANNEL_ALERTS_CLASSIFIER_ID) invalidChannelResponse(`${label}.classifierId is invalid`);
  if (policy.status !== "active" && policy.status !== "disabled") invalidChannelResponse(`${label}.status is invalid`);
  if (expected?.status !== undefined && policy.status !== expected.status) {
    invalidChannelResponse(`${label}.status must match the request filter`);
  }
  optionalChannelString(policy.monitoredSubscriptionId, `${label}.monitoredSubscriptionId`);
  const notificationSubscriptionId = channelString(policy.notificationSubscriptionId, `${label}.notificationSubscriptionId`);
  if (policy.monitoredSubscriptionId !== undefined && policy.monitoredSubscriptionId === notificationSubscriptionId) {
    invalidChannelResponse(`${label}.notificationSubscriptionId must differ from monitoredSubscriptionId`);
  }
  const severities = validateChannelAlertSeverityList(policy.severities, `${label}.severities`);
  channelInteger(policy.repeatIntervalMs, `${label}.repeatIntervalMs`, 60_000, 86_400_000);
  channelTimestamp(policy.createdAt, `${label}.createdAt`);
  channelTimestamp(policy.updatedAt, `${label}.updatedAt`);
  const createdAtMs = Date.parse(policy.createdAt as string);
  if (Date.parse(policy.updatedAt as string) < createdAtMs) {
    invalidChannelResponse(`${label}.updatedAt must be >= createdAt`);
  }
  if (policy.status === "disabled") {
    channelTimestamp(policy.disabledAt, `${label}.disabledAt`);
    if (Date.parse(policy.disabledAt as string) < createdAtMs) {
      invalidChannelResponse(`${label}.disabledAt must be >= createdAt`);
    }
  } else if (policy.disabledAt !== undefined) {
    invalidChannelResponse(`${label}.disabledAt must be absent for active policies`);
  }
  optionalChannelTimestamp(policy.lastEvaluatedAt, `${label}.lastEvaluatedAt`);
  if (expected?.request !== undefined) {
    if (policy.name !== expected.request.name.trim()) invalidChannelResponse(`${label}.name must match the request`);
    const monitoredSubscriptionId = expected.request.monitoredSubscriptionId?.trim();
    if ((monitoredSubscriptionId || undefined) !== policy.monitoredSubscriptionId) {
      invalidChannelResponse(`${label}.monitoredSubscriptionId must match the request`);
    }
    if (policy.notificationSubscriptionId !== expected.request.notificationSubscriptionId.trim()) {
      invalidChannelResponse(`${label}.notificationSubscriptionId must match the request`);
    }
    if (!channelJsonMatches(severities, expected.request.severities)) {
      invalidChannelResponse(`${label}.severities must match the request`);
    }
    if (policy.repeatIntervalMs !== expected.request.repeatIntervalMs) {
      invalidChannelResponse(`${label}.repeatIntervalMs must match the request`);
    }
  }
}

function validateChannelAlertPoliciesResponse(
  value: unknown,
  channelId: string,
  options?: OmegaChannelAlertPolicyListOptions
): void {
  const response = channelAlertsResponse(value, channelId, ["total", "items"]);
  const items = validateChannelAlertsBoundedPage(response, "items");
  const ids = new Set<string>();
  for (const [index, item] of items.entries()) {
    validateChannelAlertPolicy(item, `channel alerts response.items[${index}]`, channelId);
    const policy = channelObject(item, `channel alerts response.items[${index}]`);
    const id = policy.id as string;
    if (ids.has(id)) invalidChannelResponse("channel alerts response.items must not contain duplicate policy ids");
    ids.add(id);
  }
}

function validateChannelAlertPolicyResponse(value: unknown, channelId: string, policyId: string): void {
  const response = channelAlertsResponse(value, channelId, ["policy"]);
  validateChannelAlertPolicy(response.policy, "channel alerts response.policy", channelId, { policyId });
}

function validateChannelAlertPolicyMutationResponse(
  value: unknown,
  channelId: string,
  expected: {
    readonly operation: "create" | "disable";
    readonly policyId?: string;
    readonly request?: OmegaChannelAlertPolicyCreateInput;
  }
): void {
  const response = channelAlertsResponse(
    value,
    channelId,
    expected.operation === "create"
      ? ["ok", "status", "duplicate", "reconciled", "policy"]
      : ["ok", "reconciled", "policy"]
  );
  if (response.ok !== true) invalidChannelResponse("channel alerts response.ok must be true");
  if (response.reconciled !== undefined && typeof response.reconciled !== "boolean") {
    invalidChannelResponse("channel alerts response.reconciled must be a boolean");
  }
  if (expected.operation === "create") {
    if (response.status !== "created" && response.status !== "deduplicated") {
      invalidChannelResponse("channel alerts response.status is invalid");
    }
    if (typeof response.duplicate !== "boolean") invalidChannelResponse("channel alerts response.duplicate must be a boolean");
    if ((response.status === "deduplicated") !== response.duplicate) {
      invalidChannelResponse("channel alerts response.duplicate must agree with status");
    }
  } else if (response.status !== undefined || response.duplicate !== undefined) {
    invalidChannelResponse("channel alerts disable response must not include create status fields");
  }
  validateChannelAlertPolicy(response.policy, "channel alerts response.policy", channelId, {
    ...(expected.policyId !== undefined ? { policyId: expected.policyId } : {}),
    ...(expected.operation === "disable" ? { status: "disabled" as const } : { status: "active" as const }),
    ...(expected.request !== undefined ? { request: expected.request } : {})
  });
}

function isChannelIncidentStatus(value: unknown): value is OmegaChannelIncidentStatus {
  return value === "open" || value === "acknowledged" || value === "resolved";
}

function isChannelDeliveryStatus(value: unknown): value is OmegaChannelDeliveryStatus {
  return value === "pending" || value === "delivered" || value === "failed" || value === "dead_letter";
}

function validateChannelIncidentEvidence(value: unknown, label: string): void {
  const evidence = channelObject(value, label);
  channelExactKeys(evidence, label, [
    "id",
    "kind",
    "label",
    "at",
    "value",
    "subscriptionId",
    "eventKey",
    "deliveryId",
    "status",
    "statusCode",
    "reason"
  ]);
  channelString(evidence.id, `${label}.id`);
  if (
    evidence.kind !== "slo_breach" &&
    evidence.kind !== "delivery" &&
    evidence.kind !== "notification" &&
    evidence.kind !== "system"
  ) {
    invalidChannelResponse(`${label}.kind is invalid`);
  }
  channelString(evidence.label, `${label}.label`);
  optionalChannelTimestamp(evidence.at, `${label}.at`);
  optionalChannelString(evidence.value, `${label}.value`);
  optionalChannelString(evidence.subscriptionId, `${label}.subscriptionId`);
  optionalChannelString(evidence.eventKey, `${label}.eventKey`);
  optionalChannelString(evidence.deliveryId, `${label}.deliveryId`);
  if (evidence.status !== undefined && !isChannelDeliveryStatus(evidence.status)) {
    invalidChannelResponse(`${label}.status is invalid`);
  }
  if (evidence.statusCode !== undefined) channelInteger(evidence.statusCode, `${label}.statusCode`, 100, 599);
  optionalChannelString(evidence.reason, `${label}.reason`);
}

function validateChannelIncidentTransition(
  value: unknown,
  label: string
): { readonly id: string; readonly from?: OmegaChannelIncidentStatus; readonly to: OmegaChannelIncidentStatus; readonly atMs: number } {
  const transition = channelObject(value, label);
  channelExactKeys(transition, label, ["id", "at", "action", "from", "to", "note", "resolution", "idempotencyKey"]);
  const id = channelString(transition.id, `${label}.id`);
  channelTimestamp(transition.at, `${label}.at`);
  if (
    transition.action !== "opened" &&
    transition.action !== "escalated" &&
    transition.action !== "acknowledged" &&
    transition.action !== "resolved"
  ) {
    invalidChannelResponse(`${label}.action is invalid`);
  }
  if (transition.from !== undefined && !isChannelIncidentStatus(transition.from)) invalidChannelResponse(`${label}.from is invalid`);
  if (!isChannelIncidentStatus(transition.to)) invalidChannelResponse(`${label}.to is invalid`);
  const to = transition.to as OmegaChannelIncidentStatus;
  optionalChannelString(transition.note, `${label}.note`);
  optionalChannelString(transition.resolution, `${label}.resolution`);
  optionalChannelString(transition.idempotencyKey, `${label}.idempotencyKey`);
  const from = transition.from as OmegaChannelIncidentStatus | undefined;
  if (transition.action === "opened" && (from !== undefined || to !== "open")) {
    invalidChannelResponse(`${label} must open without a from status`);
  }
  if (transition.action === "escalated" && (from !== "open" || to !== "open")) {
    invalidChannelResponse(`${label} escalation must remain open`);
  }
  if (transition.action === "acknowledged" && (from !== "open" || to !== "acknowledged")) {
    invalidChannelResponse(`${label} acknowledgement transition is invalid`);
  }
  if (
    transition.action === "resolved" &&
    ((from !== "open" && from !== "acknowledged") || to !== "resolved" || transition.resolution === undefined)
  ) {
    invalidChannelResponse(`${label} resolution transition is invalid`);
  }
  if (transition.action !== "resolved" && transition.resolution !== undefined) {
    invalidChannelResponse(`${label}.resolution must be absent unless action is resolved`);
  }
  return { id, ...(from !== undefined ? { from } : {}), to, atMs: Date.parse(transition.at as string) };
}

function validateChannelDeliveryCountsAgainstStatuses(
  counts: unknown,
  statuses: readonly OmegaChannelDeliveryStatus[],
  label: string
): void {
  const record = channelObject(counts, label);
  channelExactKeys(record, label, ["pending", "delivered", "deadLetter"]);
  const pending = channelInteger(record.pending, `${label}.pending`, 0, CHANNEL_ALERTS_MAX_NOTIFICATION_DELIVERIES);
  const delivered = channelInteger(record.delivered, `${label}.delivered`, 0, CHANNEL_ALERTS_MAX_NOTIFICATION_DELIVERIES);
  const deadLetter = channelInteger(record.deadLetter, `${label}.deadLetter`, 0, CHANNEL_ALERTS_MAX_NOTIFICATION_DELIVERIES);
  const expected = statuses.reduce(
    (acc, status) => {
      if (status === "pending") acc.pending += 1;
      else if (status === "delivered") acc.delivered += 1;
      else acc.deadLetter += 1;
      return acc;
    },
    { pending: 0, delivered: 0, deadLetter: 0 }
  );
  if (pending !== expected.pending || delivered !== expected.delivered || deadLetter !== expected.deadLetter) {
    invalidChannelResponse(`${label} must match notification delivery statuses`);
  }
}

function validateChannelIncidentNotificationStatus(value: unknown, label: string): void {
  const status = channelObject(value, label);
  channelExactKeys(status, label, ["status", "total", "counts", "lastDeliveryAt"]);
  if (
    status.status !== "none" &&
    status.status !== "pending" &&
    status.status !== "delivered" &&
    status.status !== "failed" &&
    status.status !== "dead_letter"
  ) {
    invalidChannelResponse(`${label}.status is invalid`);
  }
  const total = channelInteger(status.total, `${label}.total`, 0, CHANNEL_ALERTS_MAX_NOTIFICATION_DELIVERIES);
  const counts = channelObject(status.counts, `${label}.counts`);
  channelExactKeys(counts, `${label}.counts`, ["pending", "delivered", "deadLetter"]);
  const pending = channelInteger(counts.pending, `${label}.counts.pending`, 0, CHANNEL_ALERTS_MAX_NOTIFICATION_DELIVERIES);
  const delivered = channelInteger(counts.delivered, `${label}.counts.delivered`, 0, CHANNEL_ALERTS_MAX_NOTIFICATION_DELIVERIES);
  const deadLetter = channelInteger(counts.deadLetter, `${label}.counts.deadLetter`, 0, CHANNEL_ALERTS_MAX_NOTIFICATION_DELIVERIES);
  if (pending + delivered + deadLetter !== total) invalidChannelResponse(`${label}.total must match counts`);
  if (status.status === "none" && total !== 0) invalidChannelResponse(`${label}.status none requires total 0`);
  if (status.status !== "none" && total === 0) invalidChannelResponse(`${label}.status requires notification evidence`);
  optionalChannelTimestamp(status.lastDeliveryAt, `${label}.lastDeliveryAt`);
}

function validateChannelIncident(
  value: unknown,
  label: string,
  channelId: string,
  expected?: {
    readonly incidentId?: string;
    readonly status?: OmegaChannelIncidentStatus;
    readonly severity?: OmegaChannelAlertSeverity;
    readonly policyId?: string;
  }
): void {
  const incident = channelObject(value, label);
  channelExactKeys(incident, label, [
    "id",
    "channelId",
    "policyId",
    "status",
    "severity",
    "summary",
    "openedAt",
    "updatedAt",
    "lastObservedAt",
    "monitoredSubscriptionId",
    "notificationSubscriptionId",
    "acknowledgedAt",
    "resolvedAt",
    "resolution",
    "evidence",
    "transitions",
    "notificationStatus"
  ]);
  const id = channelString(incident.id, `${label}.id`);
  if (expected?.incidentId !== undefined && id !== expected.incidentId) {
    invalidChannelResponse(`${label}.id must match the request path`);
  }
  if (incident.channelId !== channelId) invalidChannelResponse(`${label}.channelId must match the request path`);
  const policyId = channelString(incident.policyId, `${label}.policyId`);
  if (expected?.policyId !== undefined && policyId !== expected.policyId) {
    invalidChannelResponse(`${label}.policyId must match the request filter`);
  }
  if (
    incident.status !== "open" &&
    incident.status !== "acknowledged" &&
    incident.status !== "resolved"
  ) {
    invalidChannelResponse(`${label}.status is invalid`);
  }
  if (expected?.status !== undefined && incident.status !== expected.status) {
    invalidChannelResponse(`${label}.status must match the request filter`);
  }
  if (incident.severity !== "warning" && incident.severity !== "critical") invalidChannelResponse(`${label}.severity is invalid`);
  if (expected?.severity !== undefined && incident.severity !== expected.severity) {
    invalidChannelResponse(`${label}.severity must match the request filter`);
  }
  channelString(incident.summary, `${label}.summary`);
  channelTimestamp(incident.openedAt, `${label}.openedAt`);
  channelTimestamp(incident.updatedAt, `${label}.updatedAt`);
  channelTimestamp(incident.lastObservedAt, `${label}.lastObservedAt`);
  optionalChannelString(incident.monitoredSubscriptionId, `${label}.monitoredSubscriptionId`);
  optionalChannelString(incident.notificationSubscriptionId, `${label}.notificationSubscriptionId`);
  const openedAtMs = Date.parse(incident.openedAt as string);
  const updatedAtMs = Date.parse(incident.updatedAt as string);
  if (updatedAtMs < openedAtMs) invalidChannelResponse(`${label}.updatedAt must be >= openedAt`);
  if (Date.parse(incident.lastObservedAt as string) < openedAtMs) {
    invalidChannelResponse(`${label}.lastObservedAt must be >= openedAt`);
  }

  if (incident.acknowledgedAt !== undefined) {
    channelTimestamp(incident.acknowledgedAt, `${label}.acknowledgedAt`);
    if (Date.parse(incident.acknowledgedAt as string) < openedAtMs) {
      invalidChannelResponse(`${label}.acknowledgedAt must be >= openedAt`);
    }
  } else if (incident.status === "acknowledged") {
    invalidChannelResponse(`${label}.acknowledgedAt is required for acknowledged incidents`);
  }
  if (incident.resolvedAt !== undefined) {
    channelTimestamp(incident.resolvedAt, `${label}.resolvedAt`);
    if (Date.parse(incident.resolvedAt as string) < openedAtMs) {
      invalidChannelResponse(`${label}.resolvedAt must be >= openedAt`);
    }
  } else if (incident.status === "resolved") {
    invalidChannelResponse(`${label}.resolvedAt is required for resolved incidents`);
  }
  if (incident.status === "resolved") {
    channelString(incident.resolution, `${label}.resolution`);
  } else if (incident.resolution !== undefined) {
    invalidChannelResponse(`${label}.resolution must be absent unless status is resolved`);
  }

  const evidence = channelArray(incident.evidence, `${label}.evidence`);
  if (evidence.length > CHANNEL_ALERTS_MAX_EVIDENCE_ITEMS) {
    invalidChannelResponse(`${label}.evidence exceeds the SDK bound`);
  }
  const evidenceIds = new Set<string>();
  for (const [index, item] of evidence.entries()) {
    validateChannelIncidentEvidence(item, `${label}.evidence[${index}]`);
    const evidenceObject = channelObject(item, `${label}.evidence[${index}]`);
    const evidenceId = evidenceObject.id as string;
    if (evidenceIds.has(evidenceId)) invalidChannelResponse(`${label}.evidence must not contain duplicate ids`);
    evidenceIds.add(evidenceId);
  }

  const transitions = channelArray(incident.transitions, `${label}.transitions`);
  if (transitions.length < 1 || transitions.length > CHANNEL_ALERTS_MAX_TRANSITIONS) {
    invalidChannelResponse(`${label}.transitions must contain 1 through ${CHANNEL_ALERTS_MAX_TRANSITIONS} items`);
  }
  const transitionIds = new Set<string>();
  let expectedFrom: OmegaChannelIncidentStatus | undefined;
  let finalStatus: OmegaChannelIncidentStatus | undefined;
  let previousAt = 0;
  for (const [index, transition] of transitions.entries()) {
    const result = validateChannelIncidentTransition(transition, `${label}.transitions[${index}]`);
    if (transitionIds.has(result.id)) invalidChannelResponse(`${label}.transitions must not contain duplicate ids`);
    transitionIds.add(result.id);
    if (result.from !== expectedFrom) invalidChannelResponse(`${label}.transitions[${index}].from is not contiguous`);
    if (index > 0 && result.atMs < previousAt) {
      invalidChannelResponse(`${label}.transitions must be ordered by at`);
    }
    previousAt = result.atMs;
    expectedFrom = result.to;
    finalStatus = result.to;
  }
  if (finalStatus !== incident.status) invalidChannelResponse(`${label}.status must match the last transition`);
  validateChannelIncidentNotificationStatus(incident.notificationStatus, `${label}.notificationStatus`);
}

function validateChannelIncidentsResponse(
  value: unknown,
  channelId: string,
  options?: OmegaChannelIncidentListOptions
): void {
  const response = channelAlertsResponse(value, channelId, ["total", "filter", "items"]);
  const filter = channelObject(response.filter, "channel alerts response.filter");
  channelExactKeys(filter, "channel alerts response.filter", ["status", "severity", "policyId"]);
  if (options?.status !== undefined && filter.status !== options.status) {
    invalidChannelResponse("channel alerts response.filter.status must match the request");
  }
  if (options?.status === undefined && filter.status !== undefined) {
    invalidChannelResponse("channel alerts response.filter.status must be absent");
  }
  if (options?.severity !== undefined && filter.severity !== options.severity) {
    invalidChannelResponse("channel alerts response.filter.severity must match the request");
  }
  if (options?.severity === undefined && filter.severity !== undefined) {
    invalidChannelResponse("channel alerts response.filter.severity must be absent");
  }
  if (options?.policyId !== undefined && filter.policyId !== options.policyId) {
    invalidChannelResponse("channel alerts response.filter.policyId must match the request");
  }
  if (options?.policyId === undefined && filter.policyId !== undefined) {
    invalidChannelResponse("channel alerts response.filter.policyId must be absent");
  }
  const items = validateChannelAlertsBoundedPage(response, "items");
  const ids = new Set<string>();
  for (const [index, item] of items.entries()) {
    validateChannelIncident(item, `channel alerts response.items[${index}]`, channelId, {
      ...(options?.status !== undefined ? { status: options.status } : {}),
      ...(options?.severity !== undefined ? { severity: options.severity } : {}),
      ...(options?.policyId !== undefined ? { policyId: options.policyId } : {})
    });
    const incident = channelObject(item, `channel alerts response.items[${index}]`);
    const id = incident.id as string;
    if (ids.has(id)) invalidChannelResponse("channel alerts response.items must not contain duplicate incident ids");
    ids.add(id);
  }
}

function validateChannelIncidentResponse(value: unknown, channelId: string, incidentId: string): void {
  const response = channelAlertsResponse(value, channelId, ["incident"]);
  validateChannelIncident(response.incident, "channel alerts response.incident", channelId, { incidentId });
}

function validateChannelIncidentTransitionResponse(
  value: unknown,
  channelId: string,
  incidentId: string,
  expectedTo: OmegaChannelIncidentStatus,
  expectedResolution?: string
): void {
  const response = channelAlertsResponse(value, channelId, ["ok", "reconciled", "incident"]);
  if (response.ok !== true) invalidChannelResponse("channel alerts response.ok must be true");
  if (response.reconciled !== undefined && typeof response.reconciled !== "boolean") {
    invalidChannelResponse("channel alerts response.reconciled must be a boolean");
  }
  validateChannelIncident(response.incident, "channel alerts response.incident", channelId, {
    incidentId,
    status: expectedTo
  });
  const incident = channelObject(response.incident, "channel alerts response.incident");
  const transitions = channelArray(incident.transitions, "channel alerts response.incident.transitions");
  const last = channelObject(transitions[transitions.length - 1], "channel alerts response.incident.transitions[last]");
  if (last.to !== expectedTo) invalidChannelResponse("channel alerts response.incident latest transition must match the operation");
  if (expectedResolution !== undefined && last.resolution !== expectedResolution) {
    invalidChannelResponse("channel alerts response.incident latest transition resolution must match the request");
  }
}

function validateChannelIncidentNotificationDelivery(
  value: unknown,
  label: string,
  channelId: string,
  incidentId: string
): OmegaChannelDeliveryStatus {
  const delivery = channelObject(value, label);
  channelExactKeys(delivery, label, [
    "id",
    "at",
    "updatedAt",
    "channelId",
    "incidentId",
    "subscriptionId",
    "eventKey",
    "status",
    "attempts",
    "statusCode",
    "error"
  ]);
  channelString(delivery.id, `${label}.id`);
  channelTimestamp(delivery.at, `${label}.at`);
  optionalChannelTimestamp(delivery.updatedAt, `${label}.updatedAt`);
  if (delivery.channelId !== channelId) invalidChannelResponse(`${label}.channelId must match the request path`);
  if (delivery.incidentId !== incidentId) invalidChannelResponse(`${label}.incidentId must match the request path`);
  channelString(delivery.subscriptionId, `${label}.subscriptionId`);
  optionalChannelString(delivery.eventKey, `${label}.eventKey`);
  if (!isChannelDeliveryStatus(delivery.status)) invalidChannelResponse(`${label}.status is invalid`);
  channelInteger(delivery.attempts, `${label}.attempts`, 0, 1_000_000);
  if (delivery.statusCode !== undefined) channelInteger(delivery.statusCode, `${label}.statusCode`, 100, 599);
  optionalChannelString(delivery.error, `${label}.error`);
  if (delivery.updatedAt !== undefined && Date.parse(delivery.updatedAt as string) < Date.parse(delivery.at as string)) {
    invalidChannelResponse(`${label}.updatedAt must be >= at`);
  }
  return delivery.status;
}

function validateChannelIncidentNotificationsResponse(
  value: unknown,
  channelId: string,
  incidentId: string
): void {
  const response = channelAlertsResponse(value, channelId, ["incidentId", "total", "counts", "deliveries"]);
  if (response.incidentId !== incidentId) {
    invalidChannelResponse("channel alerts response.incidentId must match the request path");
  }
  const deliveries = validateChannelAlertsBoundedPage(response, "deliveries");
  if (deliveries.length > CHANNEL_ALERTS_MAX_NOTIFICATION_DELIVERIES) {
    invalidChannelResponse("channel alerts response.deliveries exceeds the SDK bound");
  }
  const ids = new Set<string>();
  const statuses: OmegaChannelDeliveryStatus[] = [];
  for (const [index, item] of deliveries.entries()) {
    statuses.push(
      validateChannelIncidentNotificationDelivery(
        item,
        `channel alerts response.deliveries[${index}]`,
        channelId,
        incidentId
      )
    );
    const delivery = channelObject(item, `channel alerts response.deliveries[${index}]`);
    const id = delivery.id as string;
    if (ids.has(id)) invalidChannelResponse("channel alerts response.deliveries must not contain duplicate notification delivery ids");
    ids.add(id);
  }
  validateChannelDeliveryCountsAgainstStatuses(response.counts, statuses, "channel alerts response.counts");
}

function invalidChannelAlertRequest(operation: string, message: string): never {
  throw new TypeError(`Omega channels.${operation} request is invalid: ${message}`);
}

function validateChannelAlertRequestObject(
  value: unknown,
  operation: string,
  allowed: readonly string[]
): Record<string, unknown> {
  if (!isJsonObject(value)) invalidChannelAlertRequest(operation, "body must be an object");
  const forbidden = Object.keys(value).find((key) => key === "scope" || key === "actor" || key === "actorId" || key === "idempotencyKey");
  if (forbidden !== undefined) {
    invalidChannelAlertRequest(operation, `body.${forbidden} must be sent through authenticated request context or options`);
  }
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected !== undefined) invalidChannelAlertRequest(operation, `body.${unexpected} is not part of the public contract`);
  return value;
}

function validateChannelAlertPolicyCreateInput(value: OmegaChannelAlertPolicyCreateInput): void {
  const body = validateChannelAlertRequestObject(value, "createAlertPolicy", [
    "name",
    "monitoredSubscriptionId",
    "notificationSubscriptionId",
    "severities",
    "repeatIntervalMs"
  ]);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length === 0 || name.length > 128 || name.includes("\u0000")) {
    invalidChannelAlertRequest("createAlertPolicy", "body.name must be a non-empty string of at most 128 characters");
  }
  const monitoredSubscriptionId =
    typeof body.monitoredSubscriptionId === "string" ? body.monitoredSubscriptionId.trim() : undefined;
  if (
    body.monitoredSubscriptionId !== undefined &&
    (monitoredSubscriptionId === undefined ||
      monitoredSubscriptionId.length === 0 ||
      monitoredSubscriptionId.length > 256 ||
      monitoredSubscriptionId.includes("\u0000"))
  ) {
    invalidChannelAlertRequest("createAlertPolicy", "body.monitoredSubscriptionId is invalid");
  }
  const notificationSubscriptionId =
    typeof body.notificationSubscriptionId === "string" ? body.notificationSubscriptionId.trim() : "";
  if (
    notificationSubscriptionId.length === 0 ||
    notificationSubscriptionId.length > 256 ||
    notificationSubscriptionId.includes("\u0000")
  ) {
    invalidChannelAlertRequest("createAlertPolicy", "body.notificationSubscriptionId is invalid");
  }
  if (monitoredSubscriptionId !== undefined && monitoredSubscriptionId === notificationSubscriptionId) {
    invalidChannelAlertRequest("createAlertPolicy", "body.notificationSubscriptionId must differ from monitoredSubscriptionId");
  }
  if (!Array.isArray(body.severities) || body.severities.length < 1 || body.severities.length > 2) {
    invalidChannelAlertRequest("createAlertPolicy", "body.severities must contain 1 through 2 severities");
  }
  const severities = new Set<string>();
  for (const [index, severity] of body.severities.entries()) {
    if (severity !== "warning" && severity !== "critical") {
      invalidChannelAlertRequest("createAlertPolicy", `body.severities[${index}] is invalid`);
    }
    if (severities.has(severity)) {
      invalidChannelAlertRequest("createAlertPolicy", "body.severities must not contain duplicates");
    }
    severities.add(severity);
  }
  if (
    typeof body.repeatIntervalMs !== "number" ||
    !Number.isSafeInteger(body.repeatIntervalMs) ||
    body.repeatIntervalMs < 60_000 ||
    body.repeatIntervalMs > 86_400_000
  ) {
    invalidChannelAlertRequest("createAlertPolicy", "body.repeatIntervalMs must be an integer from 60000 through 86400000");
  }
}

function validateChannelIncidentTransitionInput(
  operation: "acknowledgeIncident" | "resolveIncident",
  value: OmegaChannelAcknowledgeIncidentInput | OmegaChannelResolveIncidentInput
): void {
  const body = validateChannelAlertRequestObject(
    value,
    operation,
    operation === "resolveIncident" ? ["resolution", "note"] : ["note"]
  );
  if (
    body.note !== undefined &&
    (typeof body.note !== "string" || body.note.length > 2_000 || body.note.includes("\u0000"))
  ) {
    invalidChannelAlertRequest(operation, "body.note must be a string of at most 2000 characters");
  }
  if (operation === "resolveIncident") {
    if (
      typeof body.resolution !== "string" ||
      body.resolution.trim().length === 0 ||
      body.resolution.trim().length > 512 ||
      body.resolution.includes("\u0000")
    ) {
      invalidChannelAlertRequest(operation, "body.resolution must be a non-empty string of at most 512 characters");
    }
  }
}

/**
 * Managed channels (`/os/channels`) - saved inbound events and durable outbound webhooks.
 *
 * Emission performs one immediate attempt. Retryable failures remain `pending` with `nextAttemptAt` and
 * are dispatched automatically; terminal failures are `dead_letter`. Reads can also return legacy
 * `failed` rows, which remain eligible for explicit redrive.
 */
export class OmegaChannelsResource {
  constructor(private readonly t: OmegaTransport) {}
  list<T = OmegaChannelsResponse>(): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/os/channels",
      validateResponse: validateChannelsResponse
    });
  }
  submitEvent<T = OmegaChannelSubmitEventResponse>(
    channelId: string,
    body: OmegaChannelSubmitEventRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/events`,
      body,
      ...requestOverrides(options),
      validateResponse: validateChannelSubmitEventResponse
    });
  }
  listEvents<T = OmegaChannelEventsResponse>(channelId: string, query?: OmegaChannelEventListQuery): OmegaApiPromise<T> {
    const limit = query?.limit ?? OMEGA_CHANNEL_HISTORY_DEFAULT_LIMIT;
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/events`,
      query: {
        ...(query?.agentId !== undefined ? { agentId: query.agentId } : {}),
        limit,
        ...(query?.cursor !== undefined ? { cursor: query.cursor } : {})
      },
      validateResponse: (value) => validateChannelEventsResponse(value, limit)
    });
  }
  /** Reads a credential-redacted, tenant-scoped export of saved channel events. */
  exportEvents<T = OmegaChannelEventsResponse>(channelId: string, query?: OmegaChannelEventListQuery): OmegaApiPromise<T> {
    const limit = query?.limit ?? OMEGA_CHANNEL_HISTORY_DEFAULT_LIMIT;
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/event-export`,
      query: {
        ...(query?.agentId !== undefined ? { agentId: query.agentId } : {}),
        limit,
        ...(query?.cursor !== undefined ? { cursor: query.cursor } : {})
      },
      validateResponse: (value) => validateChannelEventsResponse(value, limit)
    });
  }
  getEvent<T = OmegaChannelEventResponse>(channelId: string, eventKey: string): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/events/${seg(eventKey)}`,
      validateResponse: validateChannelEventResponse
    });
  }
  listEventSchemas<T = OmegaChannelEventSchemasResponse>(channelId: string): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/schemas`,
      validateResponse: (value) => validateChannelEventSchemasResponse(value, channelId)
    });
  }
  createEventSchema<T = OmegaChannelCreateEventSchemaResponse>(
    channelId: string,
    body: OmegaChannelCreateEventSchemaRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/schemas`,
      body,
      ...requestOverrides(options),
      validateResponse: (value) => validateChannelCreateEventSchemaResponse(value, channelId, body)
    });
  }
  getEventSchema<T = OmegaChannelEventSchemaResponse>(
    channelId: string,
    eventType: string,
    version: number
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/schemas/${seg(eventType)}/${seg(String(version))}`,
      validateResponse: (value) => validateChannelEventSchemaResponse(value, channelId, eventType, version)
    });
  }
  recordEvent<T = OmegaChannelRecordEventResponse>(
    channelId: string,
    body: OmegaChannelRecordEventRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/events/record`,
      body,
      ...bodyIdempotencyOverrides(body, options),
      // Recording may fan out before the response is lost, so automatic retries are outcome-ambiguous.
      maxRetries: 0,
      validateResponse: (value) => validateChannelRecordEventResponse(value, channelId, body)
    });
  }
  /** `recordChannelEventBatch`: records 1 through 100 independently idempotent events in one HTTP request. */
  recordEvents<T = OmegaChannelRecordEventBatchResponse>(
    channelId: string,
    body: OmegaChannelRecordEventBatchRequest,
    options?: OmegaChannelRecordEventBatchOptions
  ): OmegaApiPromise<T> {
    validateChannelRecordEventBatchRequest(body, options);
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/events/batch`,
      body,
      ...requestOverrides(options),
      autoIdempotencyKey: false,
      // Item keys support caller reconciliation, but fanout still makes a repeated transport attempt ambiguous.
      maxRetries: 0,
      validateResponseWithHttp: (value, response) =>
        validateChannelRecordEventBatchResponse(value, response, channelId, body)
    });
  }
  listReplays<T = OmegaChannelReplaysResponse>(channelId: string): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/replays`,
      validateResponse: (value) => validateChannelReplaysResponse(value, channelId)
    });
  }
  createReplay<T = OmegaChannelCreateReplayResponse>(
    channelId: string,
    body: OmegaChannelCreateReplayRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const expectedIdempotencyKey = options?.idempotencyKey ?? body.idempotencyKey;
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/replays`,
      body,
      ...bodyIdempotencyOverrides(body, options),
      // Replay dispatch can reach the receiver before the HTTP outcome is known.
      maxRetries: 0,
      validateResponse: (value) =>
        validateChannelCreateReplayResponse(value, channelId, body, expectedIdempotencyKey)
    });
  }
  getReplay<T = OmegaChannelReplayResponse>(channelId: string, replayId: string): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/replays/${seg(replayId)}`,
      validateResponse: (value) => validateChannelReplayResponse(value, channelId, replayId)
    });
  }
  /** Dispatches one immediate attempt per matching subscription and returns the resulting durable delivery rows. */
  emitEvent<T = OmegaChannelEmitEventResponse>(
    channelId: string,
    eventKey: string,
    body?: OmegaChannelEmitEventRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/events/${seg(eventKey)}/emit`,
      ...(body !== undefined ? { body } : {}),
      ...requestOverrides(options),
      // The receiver may have accepted the webhook before a response is lost. Never add another HTTP attempt.
      maxRetries: 0,
      validateResponse: validateChannelEmitEventResponse
    });
  }
  /** Re-emits a saved event; this is the explicit retry/replay spelling of `emitEvent`. */
  reemitEvent<T = OmegaChannelEmitEventResponse>(
    channelId: string,
    eventKey: string,
    body?: OmegaChannelEmitEventRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/events/${seg(eventKey)}/re-emit`,
      ...(body !== undefined ? { body } : {}),
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: validateChannelEmitEventResponse
    });
  }
  /** Lists stable delivery rows, including automatic retry scheduling and per-attempt history. */
  deliveries<T = OmegaChannelDeliveriesResponse>(
    channelId: string,
    eventKey: string,
    query?: OmegaChannelDeliveryListQuery
  ): OmegaApiPromise<T> {
    return this.listDeliveries<T>(channelId, eventKey, query);
  }
  listDeliveries<T = OmegaChannelDeliveriesResponse>(
    channelId: string,
    eventKey: string,
    query?: OmegaChannelDeliveryListQuery
  ): OmegaApiPromise<T> {
    const limit = query?.limit ?? OMEGA_CHANNEL_HISTORY_DEFAULT_LIMIT;
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/events/${seg(eventKey)}/deliveries`,
      query: {
        limit,
        ...(query?.cursor !== undefined ? { cursor: query.cursor } : {})
      },
      validateResponse: (value) => validateChannelDeliveriesResponse(value, limit)
    });
  }
  /** Redrives only `dead_letter` or legacy `failed` rows; `pending` and `delivered` rows are rejected by the API. */
  redriveDelivery<T = OmegaChannelRedriveDeliveryResponse>(
    channelId: string,
    eventKey: string,
    deliveryId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/events/${seg(eventKey)}/deliveries/${seg(deliveryId)}/redrive`,
      ...requestOverrides(options),
      // A lost response can follow an already accepted receiver delivery. Keep the outcome explicit.
      maxRetries: 0,
      validateResponse: validateChannelRedriveDeliveryResponse
    });
  }
  /** Reads bounded webhook delivery reliability evidence without dispatching, probing, or mutating alert state. */
  getDeliverySlo<T = OmegaChannelDeliverySloResponse>(
    channelId: string,
    query?: OmegaChannelDeliverySloQuery
  ): OmegaApiPromise<T> {
    const requestQuery = validateChannelDeliverySloQuery(query);
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/delivery-slo`,
      ...(requestQuery !== undefined ? { query: requestQuery } : {}),
      validateResponse: (value) => validateChannelDeliverySloResponse(value, channelId, query)
    });
  }
  listAlertPolicies<T = OmegaChannelAlertPoliciesResponse>(
    channelId: string,
    options?: OmegaChannelAlertPolicyListOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/alert-policies`,
      ...requestOverrides(options),
      validateResponse: (value) => validateChannelAlertPoliciesResponse(value, channelId, options)
    });
  }
  createAlertPolicy<T = OmegaChannelAlertPolicyMutationResponse>(
    channelId: string,
    input: OmegaChannelAlertPolicyCreateInput,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    validateChannelAlertPolicyCreateInput(input);
    const body: OmegaChannelAlertPolicyCreateInput = {
      name: input.name.trim(),
      ...(input.monitoredSubscriptionId?.trim()
        ? { monitoredSubscriptionId: input.monitoredSubscriptionId.trim() }
        : {}),
      notificationSubscriptionId: input.notificationSubscriptionId.trim(),
      severities: [...input.severities],
      repeatIntervalMs: input.repeatIntervalMs
    };
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/alert-policies`,
      body,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: (value) =>
        validateChannelAlertPolicyMutationResponse(value, channelId, {
          operation: "create",
          request: body
        })
    });
  }
  getAlertPolicy<T = OmegaChannelAlertPolicyResponse>(
    channelId: string,
    policyId: string,
    options?: OmegaChannelAlertsReadOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/alert-policies/${seg(policyId)}`,
      ...requestOverrides(options),
      validateResponse: (value) => validateChannelAlertPolicyResponse(value, channelId, policyId)
    });
  }
  disableAlertPolicy<T = OmegaChannelAlertPolicyMutationResponse>(
    channelId: string,
    policyId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "DELETE",
      path: `/os/channels/${seg(channelId)}/alert-policies/${seg(policyId)}`,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: (value) =>
        validateChannelAlertPolicyMutationResponse(value, channelId, {
          operation: "disable",
          policyId
        })
    });
  }
  listIncidents<T = OmegaChannelIncidentsResponse>(
    channelId: string,
    options?: OmegaChannelIncidentListOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/incidents`,
      ...(options !== undefined
        ? {
            query: {
              ...(options.status !== undefined ? { status: options.status } : {}),
              ...(options.severity !== undefined ? { severity: options.severity } : {}),
              ...(options.policyId !== undefined ? { policyId: options.policyId } : {})
            }
          }
        : {}),
      ...requestOverrides(options),
      validateResponse: (value) => validateChannelIncidentsResponse(value, channelId, options)
    });
  }
  getIncident<T = OmegaChannelIncidentResponse>(
    channelId: string,
    incidentId: string,
    options?: OmegaChannelAlertsReadOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/incidents/${seg(incidentId)}`,
      ...requestOverrides(options),
      validateResponse: (value) => validateChannelIncidentResponse(value, channelId, incidentId)
    });
  }
  acknowledgeIncident<T = OmegaChannelIncidentTransitionResponse>(
    channelId: string,
    incidentId: string,
    input: OmegaChannelAcknowledgeIncidentInput,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    validateChannelIncidentTransitionInput("acknowledgeIncident", input);
    const note = input.note?.trim();
    const body: OmegaChannelAcknowledgeIncidentInput = {
      ...(note ? { note } : {})
    };
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/incidents/${seg(incidentId)}/acknowledge`,
      body,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: (value) => validateChannelIncidentTransitionResponse(value, channelId, incidentId, "acknowledged")
    });
  }
  resolveIncident<T = OmegaChannelIncidentTransitionResponse>(
    channelId: string,
    incidentId: string,
    input: OmegaChannelResolveIncidentInput,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    validateChannelIncidentTransitionInput("resolveIncident", input);
    const note = input.note?.trim();
    const body: OmegaChannelResolveIncidentInput = {
      resolution: input.resolution.trim(),
      ...(note ? { note } : {})
    };
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/incidents/${seg(incidentId)}/resolve`,
      body,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: (value) =>
        validateChannelIncidentTransitionResponse(value, channelId, incidentId, "resolved", body.resolution)
    });
  }
  listIncidentNotifications<T = OmegaChannelIncidentNotificationsResponse>(
    channelId: string,
    incidentId: string,
    options?: OmegaChannelIncidentNotificationListOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/incidents/${seg(incidentId)}/notifications`,
      ...requestOverrides(options),
      validateResponse: (value) => validateChannelIncidentNotificationsResponse(value, channelId, incidentId)
    });
  }
  listSubscriptions<T = OmegaChannelSubscriptionsResponse>(channelId: string): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/subscriptions`,
      validateResponse: validateChannelSubscriptionsResponse
    });
  }
  /** Creates a subscription; the durable caller key reconciles transient retries to one endpoint. */
  createSubscription<T = OmegaChannelCreateSubscriptionResponse>(
    channelId: string,
    body: OmegaChannelCreateSubscriptionRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    const requestBody = normalizeChannelCreateSubscriptionRequest(body);
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/subscriptions`,
      body: requestBody,
      ...bodyIdempotencyOverrides(requestBody, options),
      validateResponseWithHttp: (value, response) =>
        validateChannelCreateSubscriptionResponse(value, response, channelId)
    });
  }
  getSubscription<T = OmegaChannelSubscriptionResponse>(channelId: string, subscriptionId: string): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/os/channels/${seg(channelId)}/subscriptions/${seg(subscriptionId)}`,
      validateResponse: validateChannelSubscriptionResponse
    });
  }
  testSubscription<T = OmegaChannelTestSubscriptionResponse>(
    channelId: string,
    subscriptionId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/subscriptions/${seg(subscriptionId)}/test`,
      ...requestOverrides(options),
      // The receiver may accept the probe before the response is lost. Never send the probe twice automatically.
      maxRetries: 0,
      validateResponse: validateChannelTestSubscriptionResponse
    });
  }
  rotateSubscriptionSecret<T = OmegaChannelSubscriptionMutationResponse>(
    channelId: string,
    subscriptionId: string,
    body: OmegaChannelRotateSigningSecretRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/os/channels/${seg(channelId)}/subscriptions/${seg(subscriptionId)}/signing-secret`,
      body,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: validateChannelSubscriptionMutationResponse
    });
  }
  deleteSubscription<T = OmegaChannelSubscriptionMutationResponse>(
    channelId: string,
    subscriptionId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "DELETE",
      path: `/os/channels/${seg(channelId)}/subscriptions/${seg(subscriptionId)}`,
      ...requestOverrides(options),
      maxRetries: 0,
      validateResponse: validateChannelSubscriptionMutationResponse
    });
  }
  listManagedRunEvents<T = OmegaChannelEventsResponse>(query?: OmegaChannelEventListQuery): OmegaApiPromise<T> {
    return this.listEvents<T>(OMEGA_MANAGED_RUNS_CHANNEL_ID, query);
  }
  getManagedRunEvent<T = OmegaChannelEventResponse>(eventKey: string): OmegaApiPromise<T> {
    return this.getEvent<T>(OMEGA_MANAGED_RUNS_CHANNEL_ID, eventKey);
  }
  emitManagedRunEvent<T = OmegaChannelEmitEventResponse>(
    eventKey: string,
    body?: OmegaChannelEmitEventRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.emitEvent<T>(OMEGA_MANAGED_RUNS_CHANNEL_ID, eventKey, body, options);
  }
  managedRunDeliveries<T = OmegaChannelDeliveriesResponse>(
    eventKey: string,
    query?: OmegaChannelDeliveryListQuery
  ): OmegaApiPromise<T> {
    return this.deliveries<T>(OMEGA_MANAGED_RUNS_CHANNEL_ID, eventKey, query);
  }
  redriveManagedRunDelivery<T = OmegaChannelRedriveDeliveryResponse>(
    eventKey: string,
    deliveryId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.redriveDelivery<T>(OMEGA_MANAGED_RUNS_CHANNEL_ID, eventKey, deliveryId, options);
  }
  listManagedRunSubscriptions<T = OmegaChannelSubscriptionsResponse>(): OmegaApiPromise<T> {
    return this.listSubscriptions<T>(OMEGA_MANAGED_RUNS_CHANNEL_ID);
  }
  createManagedRunSubscription<T = OmegaChannelCreateSubscriptionResponse>(
    body: OmegaManagedRunCreateSubscriptionRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.createSubscription<T>(OMEGA_MANAGED_RUNS_CHANNEL_ID, body, options);
  }
  listManagedTaskEvents<T = OmegaChannelEventsResponse>(query?: OmegaChannelEventListQuery): OmegaApiPromise<T> {
    return this.listEvents<T>(OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID, query);
  }
  exportManagedTaskEvents<T = OmegaChannelEventsResponse>(query?: OmegaChannelEventListQuery): OmegaApiPromise<T> {
    return this.exportEvents<T>(OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID, query);
  }
  reemitManagedTaskEvent<T = OmegaChannelEmitEventResponse>(
    eventKey: string,
    body?: OmegaChannelEmitEventRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.reemitEvent<T>(OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID, eventKey, body, options);
  }
}

/** Sandboxes (`/os/sandboxes`) — list + inspect governed execution environments. */
export class OmegaSandboxesResource {
  constructor(private readonly t: OmegaTransport) {}
  list<T = OmegaJsonValue>(): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: "/os/sandboxes" });
  }
  get<T = OmegaJsonValue>(id: string): OmegaApiPromise<T> {
    return this.t.request({ method: "GET", path: `/os/sandboxes/${seg(id)}` });
  }
}

/**
 * `OmegaClient` — the real, typed HTTP client for the Omega product API. Construct with a Console API key
 * and call the same routes the console does:
 *
 * ```ts
 * import { OmegaClient } from "@omega/managed-client";
 * const omega = new OmegaClient({ apiKey: process.env.OMEGA_API_KEY ?? "" }); // an empty key sends no Authorization header
 * const run = await omega.runs.create({ agentId, input: "…", mode: "agent" });
 * const agents = await omega.agents.list();
 * ```
 *
 * The client calls an Omega server (a hosted deployment, such as the hosted Future AGI product); the open-source CLI does not
 * serve this API. It is fetch-only and imports nothing from `@omega/core`. Each resource property
 * (`runs`, `agents`, `keys`, `memory`, `channels`, ...) groups the routes under one path. Await a
 * method for the typed body, or call `.withResponse()` on it for the body plus the request id, audit
 * receipt and raw `Response`. Transient failures (HTTP 429, 5xx, network errors, timeouts) are retried
 * up to `maxRetries` times on operations that allow it; a mutation keeps one idempotency key across its
 * retries.
 *
 * @remarks Security: the API key is sent as `Authorization: Bearer <key>` to `baseUrl` on every
 * authenticated call, and the client does not refuse a plain `http` URL. Keep the key on a server, and
 * use an `https` `baseUrl` outside local development. Caller headers named `Authorization`, `Accept`,
 * `Content-Type`, `Idempotency-Key` or `X-Omega-Sync-Lease` are dropped; the client sets those itself.
 * Secrets sent in a request body are redacted from the `body` of the errors it throws.
 *
 * @example
 * ```ts
 * import { OmegaClient } from "@omega/managed-client";
 *
 * const client = new OmegaClient({ baseUrl: BASE_URL, apiKey: API_KEY, fetch: server.fetch });
 * const created = await client.runs.create({ input: "Draft the weekly report" }, { idempotencyKey }).withResponse();
 * created.data.conversation.id; // the new run
 * created.replayed; // true when the server replayed an earlier call with the same key
 * ```
 * Tested in `packages/managed-client/test/offline-contract.test.mjs`, against a fake server built from
 * the client's route table.
 */
export class OmegaClient implements OmegaTransport, OmegaSessionController {
  readonly runs: OmegaRunsResource;
  readonly agents: OmegaAgentsResource;
  readonly keys: OmegaKeysResource;
  /** Tenant-owned credentials and non-secret target bindings (`/workspace/credentials`). */
  readonly credentials: OmegaCredentialsResource;
  readonly usage: OmegaUsageResource;
  readonly memory: OmegaMemoryResource;
  readonly connectors: OmegaConnectorsResource;
  /** Operator-only allowlisted MCP device bus (`/os/mcp`). */
  readonly mcp: OmegaMcpResource;
  readonly channels: OmegaChannelsResource;
  readonly sandboxes: OmegaSandboxesResource;
  /** Guest sessions (`/guest`) — mint a guest, read quota, losslessly claim its chat onto an account. */
  readonly guest: OmegaGuestResource;
  /** Human auth (`/auth`) — email OTP + OAuth social login + session identity. */
  readonly auth: OmegaAuthResource;
  /** Files (`/files`) — scoped listings and bounded, content-addressed byte reads. */
  readonly files: OmegaFilesResource;
  /** Deliverable artifacts (`/workspace/artifacts`) — generate/present/export/list content-addressed deliverables. */
  readonly artifacts: OmegaArtifactsResource;
  /** Scheduled tasks (`/workspace/schedules`) — recurring agent runs with hash-chained, deliverable-linked receipts. */
  readonly schedules: OmegaSchedulesResource;
  /** Projects (`/workspace/projects`) — named containers that group conversations + carry auditable shared context. */
  readonly projects: OmegaProjectsResource;
  /** Library (`/workspace/library`) — a user's persistent, content-addressed knowledge store to ground tasks on. */
  readonly library: OmegaLibraryResource;
  /** Billing (`/billing`) — accounts, metering, entitlements, invoices, and prepaid credits. */
  readonly billing: OmegaBillingResource;
  /** Organizations (`/auth/orgs`) — membership, policy, SSO, domains, playbooks, and repositories. */
  readonly organizations: OmegaOrganizationsResource;
  /** Workspace governance (`/auth/workspaces`) — role grants, settings, and lifecycle. */
  readonly workspaceGovernance: OmegaWorkspaceGovernanceResource;
  /** Workspace administration (`/workspace`) — capabilities, ratings, approvals, and conversation forks. */
  readonly workspaceAdmin: OmegaWorkspaceAdminResource;
  /** OS cockpit and plane snapshots (`/os`). */
  readonly runtime: OmegaRuntimeResource;
  /** Managed process inspection, events, and lifecycle controls. */
  readonly processes: OmegaProcessesResource;
  /** Browser sessions and scoped interactive takeover transports. */
  readonly browser: OmegaBrowserResource;
  /** Sandbox files, lifecycle, services, logs, and preview tokens. */
  readonly sandboxAdmin: OmegaSandboxAdminResource;
  /** Governed memory event, node, recall, timeline, and consolidation administration. */
  readonly memoryAdmin: OmegaMemoryAdminResource;
  /** Managed worker-pool health and resizing. */
  readonly workers: OmegaWorkersResource;
  /** Mounted runtime device inventory. */
  readonly devices: OmegaDevicesResource;
  /** Repository self-improvement runs and global metrics. */
  readonly repoAdmin: OmegaRepoAdminResource;
  /** Privileged authorization audit stream and hash-chain verification. */
  readonly audit: OmegaAuditResource;
  /** Public health, liveness, readiness, and OpenAPI discovery. */
  readonly system: OmegaSystemResource;
  /** Password identity lifecycle and Console authorization. */
  readonly identity: OmegaIdentityResource;
  readonly codeWorktrees: OmegaCodeWorktreesResource;
  readonly codeFleets: OmegaCodeFleetsResource;
  readonly codeIntegrations: OmegaCodeIntegrationsResource;
  readonly codeReviews: OmegaCodeReviewsResource;
  readonly codePromotions: OmegaCodePromotionsResource;
  readonly codePublishes: OmegaCodePublishesResource;
  readonly codeCleanups: OmegaCodeCleanupsResource;
  readonly realtimeSessions: OmegaRealtimeSessionsResource;
  readonly societies: OmegaSocietiesResource;
  readonly promotions: OmegaPromotionsResource;
  /** Agent-team rooms: stop one agent's in-flight reply (`/workspace/agent-teams`). */
  readonly teams: OmegaTeamsResource;

  private readonly baseUrl: string;
  private readonly token: string | undefined;
  /** A bearer adopted at runtime (a guest token, then a session token) — overrides the constructor key. */
  private sessionBearer: string | undefined;
  private readonly doFetch: typeof fetch;
  private readonly extraHeaders: Readonly<Record<string, string>>;
  private readonly maxRetries: number;
  private readonly timeout: number | undefined;

  /**
   * @param options - Client configuration; every field is optional. `apiKey` (or its alias `bearer`)
   *   authenticates, `baseUrl` picks the server (else `OMEGA_BASE_URL`, `location.origin`, then
   *   `http://127.0.0.1:4000`), `fetch` replaces the global one, `headers` go on every request,
   *   `maxRetries` (default 2) and `timeout` (default none) shape each call. See
   *   {@link OmegaClientOptions}.
   * @throws Error when no `fetch` is available: pass `options.fetch` on a runtime without a global
   *   `fetch`.
   */
  constructor(options: OmegaClientOptions = {}) {
    this.baseUrl = resolveBaseUrl(options.baseUrl);
    this.token = options.apiKey ?? options.bearer;
    this.sessionBearer = undefined;
    const injected = options.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (typeof injected !== "function") {
      throw new Error("OmegaClient: no `fetch` available — pass options.fetch on a runtime without a global fetch.");
    }
    this.doFetch = keepCallerHeadersOnHost(injected);
    this.extraHeaders = options.headers ?? {};
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.timeout = options.timeout;
    this.runs = new OmegaRunsResource(this);
    this.agents = new OmegaAgentsResource(this);
    this.keys = new OmegaKeysResource(this);
    this.credentials = new OmegaCredentialsResource(this);
    this.usage = new OmegaUsageResource(this);
    this.memory = new OmegaMemoryResource(this);
    this.connectors = new OmegaConnectorsResource(this);
    this.mcp = new OmegaMcpResource(this);
    this.channels = new OmegaChannelsResource(this);
    this.sandboxes = new OmegaSandboxesResource(this);
    this.guest = new OmegaGuestResource(this);
    this.auth = new OmegaAuthResource(this);
    this.files = new OmegaFilesResource(this);
    this.artifacts = new OmegaArtifactsResource(this);
    this.schedules = new OmegaSchedulesResource(this);
    this.projects = new OmegaProjectsResource(this);
    this.library = new OmegaLibraryResource(this);
    this.billing = new OmegaBillingResource(this);
    this.organizations = new OmegaOrganizationsResource(this);
    this.workspaceGovernance = new OmegaWorkspaceGovernanceResource(this);
    this.workspaceAdmin = new OmegaWorkspaceAdminResource(this);
    this.runtime = new OmegaRuntimeResource(this);
    this.processes = new OmegaProcessesResource(this);
    this.browser = new OmegaBrowserResource(this);
    this.sandboxAdmin = new OmegaSandboxAdminResource(this);
    this.memoryAdmin = new OmegaMemoryAdminResource(this);
    this.workers = new OmegaWorkersResource(this);
    this.devices = new OmegaDevicesResource(this);
    this.repoAdmin = new OmegaRepoAdminResource(this);
    this.audit = new OmegaAuditResource(this);
    this.system = new OmegaSystemResource(this);
    this.identity = new OmegaIdentityResource(this);
    this.codeWorktrees = new OmegaCodeWorktreesResource(this);
    this.codeFleets = new OmegaCodeFleetsResource(this);
    this.codeIntegrations = new OmegaCodeIntegrationsResource(this);
    this.codeReviews = new OmegaCodeReviewsResource(this);
    this.codePromotions = new OmegaCodePromotionsResource(this);
    this.codePublishes = new OmegaCodePublishesResource(this);
    this.codeCleanups = new OmegaCodeCleanupsResource(this);
    this.realtimeSessions = new OmegaRealtimeSessionsResource(this);
    this.societies = new OmegaSocietiesResource(this);
    this.promotions = new OmegaPromotionsResource(this);
    this.teams = new OmegaTeamsResource(this);
  }

  // --- OmegaSessionController: the mutable bearer the guest/auth flows drive (see the interface doc) ---

  /** Adopt a bearer (guest or session token) for subsequent authenticated calls. */
  useBearer(token: string): void {
    this.sessionBearer = token;
  }
  /** Clear the adopted bearer — revert to the constructor api key (if any). */
  clearBearer(): void {
    this.sessionBearer = undefined;
  }
  /** The currently effective bearer (adopted bearer wins over the constructor key), or `undefined`. */
  currentBearer(): string | undefined {
    return this.sessionBearer ?? this.token;
  }
  /** The resolved daemon base URL (for building the OAuth authorize URL). */
  apiBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * The low-level escape hatch `ApiPeek` falls back to for an unmapped route: `omega.request({…})`.
   * Returns an {@link OmegaApiPromise} — await it for the typed data, or `.withResponse()` for the
   * request id + receipt + raw response.
   */
  request<T = unknown>(init: OmegaRequestInit): OmegaApiPromise<T> {
    return new OmegaApiPromise<T>(() => this.#send<T>(init));
  }

  /** Issue a request and return the raw `Response` (used for streams and byte payloads). */
  requestRaw(init: OmegaRequestInit): Promise<Response> {
    return this.#fetchWithRetry(init);
  }

  /** Run a request to completion: parse the body, extract request id + receipt, and throw a typed error. */
  async #send<T>(init: OmegaRequestInit): Promise<OmegaResponse<T>> {
    const response = await this.#fetchWithRetry(init);
    const text = await response.text();
    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    const requestSecrets = collectRequestSecrets(init.body);
    const requestId = extractRequestId(response, parsed);
    const receipt = extractReceipt(response, parsed);
    if (!response.ok) {
      const safeParsed = redactResponseSecrets(parsed, requestSecrets);
      const { requestId, receipt } = extractErrorMetadata(response, safeParsed, requestSecrets);
      const message =
        safeParsed && typeof safeParsed === "object" && "message" in safeParsed && typeof (safeParsed as { message: unknown }).message === "string"
          ? (safeParsed as { message: string }).message
          : `Omega API ${init.method} ${init.path} failed with HTTP ${response.status}`;
      throw new OmegaApiError(response.status, message, safeParsed, init.method, init.path, requestId, receipt);
    }
    if (init.validateResponse !== undefined || init.validateResponseWithHttp !== undefined) {
      try {
        await init.validateResponse?.(parsed);
        await init.validateResponseWithHttp?.(parsed, response);
      } catch (error) {
        const safeParsed = redactResponseSecrets(parsed, requestSecrets);
        const { requestId, receipt } = extractErrorMetadata(response, safeParsed, requestSecrets);
        const detail = error instanceof Error && error.message.length > 0 ? `: ${redactResponseSecrets(error.message, requestSecrets)}` : "";
        throw new OmegaResponseValidationError(
          `Omega API ${init.method} ${init.path} returned a malformed success response${detail}`,
          safeParsed,
          init.method,
          init.path,
          requestId,
          receipt
        );
      }
    }
    return {
      data: parsed as T,
      requestId,
      receipt,
      response,
      replayed: response.headers.get(IDEMPOTENT_REPLAY_HEADER) === "true"
    };
  }

  /**
   * Issue the fetch with bounded retries + backoff on transient failures (429/5xx or a network error). A
   * mutation carries an idempotency key (caller-supplied, or auto-generated once and reused across permitted
   * retries) for server deduplication and reconciliation. Outcome-ambiguous operations disable retries. A
   * caller-initiated abort is never retried; a timeout is retryable when the operation permits it.
   */
  async #fetchWithRetry(init: OmegaRequestInit): Promise<Response> {
    const auth = init.auth ?? true;
    const url = `${this.baseUrl}${init.path}${buildQuery(init.query)}`;
    const hasBody = init.body !== undefined && init.method !== "GET";
    const serializedBody = hasBody ? JSON.stringify(init.body) : undefined;
    const maxRetries = init.maxRetries ?? this.maxRetries;
    const timeout = init.timeout ?? this.timeout;
    const idempotencyKey =
      init.idempotencyKey ??
      (init.autoIdempotencyKey !== false && MUTATION_METHODS.has(init.method) ? generateIdempotencyKey() : undefined);

    const headers = mergeCallerHeaders(this.extraHeaders, init.headers);
    if (init.omegaOrg !== undefined) {
      delete headers[OMEGA_ORG_HEADER];
      if (init.omegaOrg !== null) headers[OMEGA_ORG_HEADER] = init.omegaOrg;
    }
    const bearer = this.currentBearer();
    if (auth && bearer) headers["authorization"] = `Bearer ${bearer}`;
    if (init.accept) headers["accept"] = init.accept;
    if (hasBody) headers["content-type"] = "application/json";
    if (idempotencyKey !== undefined) headers[IDEMPOTENCY_KEY_HEADER] = idempotencyKey;
    if (init.syncLease !== undefined) headers[SYNC_LEASE_HEADER] = init.syncLease;

    for (let attempt = 0; ; attempt += 1) {
      const { signal, cleanup } = this.#requestSignal(init.signal, timeout);
      try {
        const response = await this.doFetch(url, {
          method: init.method,
          headers,
          ...(serializedBody !== undefined ? { body: serializedBody } : {}),
          ...(signal ? { signal } : {})
        });
        cleanup();
        if (attempt < maxRetries && isRetryableStatus(response.status)) {
          await sleep(retryDelayMs(response, attempt));
          continue;
        }
        return response;
      } catch (error) {
        cleanup();
        // A caller-initiated abort is terminal; a timeout / network blip is retryable while budget remains.
        if (init.signal?.aborted === true || attempt >= maxRetries || error instanceof RedirectRefusedError) {
          throw error;
        }
        await sleep(backoffMs(attempt));
      }
    }
  }

  /**
   * Build the effective abort signal for one attempt: the caller's signal, plus a timeout that aborts the
   * attempt. Returns a `cleanup` that clears the timer so a fast response never leaks a pending timeout.
   */
  #requestSignal(
    callerSignal: AbortSignal | undefined,
    timeout: number | undefined
  ): { signal: AbortSignal | undefined; cleanup: () => void } {
    if (timeout === undefined || timeout <= 0) {
      return { signal: callerSignal, cleanup: () => {} };
    }
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeout);
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer);
        callerSignal?.removeEventListener("abort", onAbort);
      }
    };
  }
}

/** The client's own headers. Any other is the caller's. */
const OWN_REQUEST_HEADERS = new Set(["authorization", "accept", "content-type", IDEMPOTENCY_KEY_HEADER, OMEGA_ORG_HEADER]);

/** `injected`, following a redirect only on the same host when it is not the runtime's own or the request has headers of the caller's. */
function keepCallerHeadersOnHost(injected: typeof fetch): typeof fetch {
  const onHost = sameHostFetch(injected);
  return ((input: string | URL | Request, init?: RequestInit) => {
    let callers = !showsEveryKey(injected);
    new Headers(init?.headers).forEach((_value, name) => { if (!OWN_REQUEST_HEADERS.has(name)) callers = true; });
    return callers ? onHost(input, init) : injected(input, init);
  }) as typeof fetch;
}

import { RedirectRefusedError, sameHostFetch, showsEveryKey } from "./same-host-fetch.js";
