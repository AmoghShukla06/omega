// @omega/sdk - ubiquitous HTTP/SSE client for Omega Fleet across Console (/os/*),
// Workspace (/workspace/*), and Core Agent Server (/studio/v1/*).
//
// Pure fetch + AbortSignal + Web Crypto client: zero server/daemon imports, safe in Node >= 22
// and browsers. Secrets (API keys, bearer tokens, webhook signing secrets) are redacted from all
// thrown errors and details.

/** Target routing mode for FleetClient. */
export type FleetMode = "auto" | "console" | "workspace" | "studio";

/** Explicit API surface selector for operations that span OS, Workspace, and Studio endpoints. */
export type FleetSurface = "auto" | "os" | "workspace" | "studio";

/** Control target kind for pause/resume operations. */
export type FleetControlTargetKind = "agent" | "run" | "process";

/** Typed error codes produced by FleetClientError. */
export type FleetClientErrorCode =
  | "invalid_url"
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "validation_error"
  | "budget_exceeded"
  | "rate_limited"
  | "server_error"
  | "redirect_refused"
  | "timeout"
  | "aborted"
  | "network_error"
  | "stream_error"
  | (string & {});

/** Configuration options for FleetClient and createFleetClient. */
export interface FleetClientOptions {
  /** Base URL of Omega Console, Workspace daemon, or Agent Server. Defaults to OMEGA_CONSOLE_URL || OMEGA_SERVER_URL || http://127.0.0.1:8787. */
  readonly url?: string;
  /** API key sent as Bearer token. Defaults to OMEGA_API_KEY || OMEGA_TOKEN. */
  readonly apiKey?: string;
  /** Alias for apiKey. */
  readonly token?: string;
  /** Routing mode: "auto" probes Console/OS -> Workspace -> Studio cleanly. Default: "auto". */
  readonly mode?: FleetMode;
  /** Custom fetch implementation (defaults to globalThis.fetch). */
  readonly fetch?: typeof fetch;
  /** Default request timeout in milliseconds. Default: 45_000. */
  readonly timeoutMs?: number;
  /** Maximum bounded retries for idempotent reads and keyed writes on 429/502/503/504/network failures. Default: 2. */
  readonly maxRetries?: number;
  /** Initial retry backoff delay in milliseconds (doubles per attempt). Default: 100. */
  readonly retryBaseDelayMs?: number;
  /** Additional default headers sent on every request. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Per-request options supported across FleetClient methods. */
export interface FleetRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  /** Pass a string key or `true` to auto-generate a UUID Idempotency-Key header. */
  readonly idempotencyKey?: string | boolean;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Normalized Fleet agent record across OS, Workspace Workforce, and Studio surfaces. */
export interface FleetAgent {
  readonly id: string;
  readonly name: string;
  readonly slug?: string;
  readonly status: string;
  readonly role?: string;
  readonly purpose?: string;
  readonly responsibilities?: readonly string[];
  readonly modelId?: string;
  readonly markdown?: string;
  readonly version?: number | string;
  readonly surface?: "os" | "workspace" | "studio";
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly raw: Record<string, unknown>;
}

/** Options for listing Fleet agents. */
export interface FleetAgentListOptions extends FleetRequestOptions {
  readonly includeArchived?: boolean;
  readonly status?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly surface?: FleetSurface;
}

/** Input for creating an OS markdown agent (`POST /os/agents`). */
export interface FleetMarkdownAgentCreateInput {
  readonly markdown: string;
  readonly name?: string;
  readonly deploy?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Input for creating a Workspace Workforce agent (`POST /workspace/workforce/agents`). */
export interface FleetWorkforceAgentCreateInput {
  readonly name: string;
  readonly role: string;
  readonly purpose: string;
  readonly responsibilities: readonly string[] | string;
  readonly workMode?: string;
  readonly connectorBindingIds?: readonly string[];
  readonly modelId?: string;
  readonly markdown?: undefined;
  readonly tools?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Union input for FleetClient.create(). */
export type FleetAgentCreateInput = FleetMarkdownAgentCreateInput | FleetWorkforceAgentCreateInput;

/** A single message or step entry within a Fleet run/conversation. */
export interface FleetRunMessage {
  readonly id: string;
  readonly role?: string;
  readonly content?: unknown;
  readonly step?: number;
  readonly createdAt?: string;
  readonly raw: Record<string, unknown>;
}

/** Normalized Fleet run or workspace conversation record. */
export interface FleetRun {
  readonly id: string;
  readonly agent?: string;
  readonly agentId?: string;
  readonly status: string;
  readonly phase?: string;
  readonly title?: string;
  readonly output?: unknown;
  readonly error?: unknown;
  readonly costUsd?: number;
  readonly tokens?: number;
  readonly messages?: readonly FleetRunMessage[];
  readonly steps?: readonly Record<string, unknown>[];
  readonly checkpoints?: readonly Record<string, unknown>[];
  readonly surface?: "os" | "workspace" | "studio";
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly raw: Record<string, unknown>;
}

/** Options for FleetClient.invoke(). */
export interface FleetInvokeOptions extends FleetRequestOptions {
  /** When true, return immediately after dispatching without waiting for terminal status. */
  readonly async?: boolean;
  /** When true (default unless `async: true`), wait until terminal or waiting-approval status. */
  readonly wait?: boolean;
  readonly title?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly surface?: FleetSurface;
  readonly modelId?: string;
  readonly mode?: "agent" | "society";
  /** Poll interval in milliseconds when waiting on an async run. Default: 150. */
  readonly pollIntervalMs?: number;
}

/** Options for FleetClient.stream(). */
export interface FleetStreamOptions extends FleetRequestOptions {
  readonly title?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly surface?: FleetSurface;
  readonly modelId?: string;
  readonly mode?: "agent" | "society";
  /** Resume an existing run stream instead of starting a new run. */
  readonly runId?: string;
  /** Resume from a specific SSE event id via Last-Event-ID. */
  readonly lastEventId?: string;
  /** Max automatic reconnect attempts on mid-stream drops. Default: 3. */
  readonly maxReconnects?: number;
  /** Delay before reconnecting in milliseconds. Default: 250. */
  readonly reconnectDelayMs?: number;
}

/** One typed event yielded by FleetClient.stream(). */
export interface FleetStreamEvent {
  readonly id?: string;
  readonly event: string;
  readonly type: string;
  readonly runId: string;
  readonly agent?: string;
  readonly data: unknown;
  readonly text?: string;
  readonly status?: string;
  readonly terminal: boolean;
  readonly timestamp?: string;
}

/** AsyncIterable stream handle returned by FleetClient.stream(). */
export interface FleetStream extends AsyncIterable<FleetStreamEvent> {
  /** Run id once created or attached. */
  runId(): string | undefined;
  /** Last SSE event id observed, for manual resume via `lastEventId`. */
  lastEventId(): string | undefined;
  /** Abort the underlying HTTP stream immediately. */
  close(): void;
}

/** Query filters for FleetClient.runs(). */
export interface FleetRunListQuery {
  readonly status?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly offset?: number;
  readonly surface?: FleetSurface;
}

/** One log/observation/process event entry returned by FleetClient.logs(). */
export interface FleetLogEntry {
  readonly id?: string;
  readonly seq?: number;
  readonly type: string;
  readonly level?: string;
  readonly message?: string;
  readonly timestamp?: string;
  readonly data: unknown;
  readonly raw: Record<string, unknown>;
}

/** Options for FleetClient.logs(). */
export interface FleetLogsOptions extends FleetRequestOptions {
  readonly since?: string;
  readonly limit?: number;
  readonly agent?: string;
  readonly surface?: FleetSurface;
}

/** Options for FleetClient.rewind(). */
export interface FleetRewindOptions extends FleetRequestOptions {
  /** 1-based step index or explicit message/checkpoint id. */
  readonly step?: number | string;
  /** Explicit message id to rewind/fork up to (inclusive). */
  readonly upToMessageId?: string;
  /** Explicit checkpoint id (for Studio `/studio/v1/runs/:id/fork`). */
  readonly checkpointId?: string;
  /** Optional replacement input when forking on Studio. */
  readonly input?: unknown;
  readonly surface?: FleetSurface;
}

/** Options for FleetClient.fork(). */
export type FleetForkOptions = FleetRewindOptions;

/** Result returned by FleetClient.rewind() and FleetClient.fork(). */
export interface FleetForkResult {
  readonly runId: string;
  readonly sourceRunId: string;
  readonly conversationId?: string;
  readonly upToMessageId?: string;
  readonly checkpointId?: string;
  readonly status?: string;
  readonly run?: FleetRun;
  readonly raw: Record<string, unknown>;
}

/** Pending or resolved human-in-the-loop approval record. */
export interface FleetApproval {
  readonly id: string;
  readonly runId?: string;
  readonly conversationId?: string;
  readonly agentId?: string;
  readonly status: string;
  readonly tool?: string;
  readonly title?: string;
  readonly reason?: string;
  readonly arguments?: Record<string, unknown>;
  readonly requestedAt?: string;
  readonly decidedAt?: string;
  readonly raw: Record<string, unknown>;
}

/** Query options for FleetClient.approvals(). */
export interface FleetApprovalQuery {
  readonly conversationId?: string;
  readonly runId?: string;
  readonly status?: string;
  readonly state?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly surface?: FleetSurface;
}

/** Options for FleetClient.approve(). */
export interface FleetApproveOptions extends FleetRequestOptions {
  readonly reason?: string;
  /** Edited tool arguments applied when approving. */
  readonly arguments?: Record<string, unknown>;
  /** Free-text response when resolving a prompt/respond approval. */
  readonly response?: string;
  readonly surface?: FleetSurface;
}

/** Options for FleetClient.reject(). */
export interface FleetRejectOptions extends FleetRequestOptions {
  readonly reason: string;
  readonly surface?: FleetSurface;
}

/** Result returned by approve() and reject(). */
export interface FleetApprovalDecision {
  readonly approvalId: string;
  readonly decision: "approve" | "deny";
  readonly status?: string;
  readonly duplicate?: boolean;
  readonly at?: string;
  readonly reason?: string;
  readonly raw: Record<string, unknown>;
}

/** Options for pause() and resume(). */
export interface FleetControlOptions extends FleetRequestOptions {
  readonly targetKind?: FleetControlTargetKind;
  readonly reason?: string;
  readonly surface?: FleetSurface;
}

/** Result returned by pause() and resume(). */
export interface FleetControlResult {
  readonly target: string;
  readonly targetKind: FleetControlTargetKind;
  readonly action: "pause" | "resume";
  readonly status?: string;
  readonly raw: Record<string, unknown>;
}

/** Webhook/event trigger record (`/workspace/triggers`). */
export interface FleetTrigger {
  readonly id: string;
  readonly agentId?: string;
  readonly name?: string;
  readonly url?: string;
  readonly webhookUrl?: string;
  readonly secret?: string;
  readonly enabled?: boolean;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly raw: Record<string, unknown>;
}

/** Input for creating a trigger (either agentId string or structured object). */
export type FleetTriggerCreateInput =
  | string
  | {
      readonly agentId: string;
      readonly name?: string;
      readonly description?: string;
      readonly enabled?: boolean;
      readonly events?: readonly string[];
      readonly metadata?: Readonly<Record<string, unknown>>;
    };

/** Options for signing and firing a trigger webhook. */
export interface FleetTriggerFireOptions extends FleetRequestOptions {
  /** Shared HMAC-SHA256 signing secret (redacted from all error messages). */
  readonly secret: string;
  /** Optional unique event id for replay protection. Auto-generated if omitted. */
  readonly eventId?: string;
  /** Optional Unix timestamp in seconds (or ISO string). Defaults to current Unix seconds. */
  readonly timestamp?: number | string;
}

/** Receipt recorded when a trigger fires. */
export interface FleetTriggerReceipt {
  readonly id?: string;
  readonly triggerId: string;
  readonly eventId?: string;
  readonly runId?: string;
  readonly conversationId?: string;
  readonly status: string;
  readonly duplicate?: boolean;
  readonly receivedAt?: string;
  readonly raw: Record<string, unknown>;
}

/** Options for rotating a trigger secret. */
export interface FleetTriggerRotateOptions extends FleetRequestOptions {
  readonly previousSecretGraceSeconds?: number;
}

/** Result of rotating a trigger signing secret. */
export interface FleetTriggerRotateResult {
  readonly id: string;
  readonly secret?: string;
  readonly rotatedAt?: string;
  readonly graceExpiresAt?: string;
  readonly raw: Record<string, unknown>;
}

/** Triggers sub-client (`fleet.triggers.*`). */
export interface FleetTriggersClient {
  list(agentId?: string, options?: FleetRequestOptions): Promise<FleetTrigger[]>;
  create(input: FleetTriggerCreateInput, options?: FleetRequestOptions): Promise<FleetTrigger>;
  get(id: string, options?: FleetRequestOptions): Promise<FleetTrigger>;
  fire(id: string, payload: unknown, options: FleetTriggerFireOptions): Promise<FleetTriggerReceipt>;
  receipts(id: string, options?: FleetRequestOptions): Promise<FleetTriggerReceipt[]>;
  rotate(id: string, options?: FleetTriggerRotateOptions): Promise<FleetTriggerRotateResult>;
  deletePreviousSecret(id: string, options?: FleetRequestOptions): Promise<FleetDeleteResult>;
  delete(id: string, options?: FleetRequestOptions): Promise<FleetDeleteResult>;
}

/** Structured schedule cadence. */
export type FleetScheduleCadence =
  | { readonly kind: "interval"; readonly ms: number }
  | { readonly kind: "cron"; readonly expr: string; readonly tz?: string };

/** Recurring schedule record (`/workspace/schedules` or `/studio/v1/crons`). */
export interface FleetSchedule {
  readonly id: string;
  readonly title?: string;
  readonly prompt?: string;
  readonly agentId?: string;
  readonly cadence?: FleetScheduleCadence | string;
  readonly enabled: boolean;
  readonly nextRunAt?: string;
  readonly lastRunAt?: string;
  readonly lastRunStatus?: string;
  readonly runCount?: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly raw: Record<string, unknown>;
}

/** Input for creating a schedule. */
export interface FleetScheduleCreateInput {
  readonly prompt: string;
  readonly cadence: FleetScheduleCadence | string;
  readonly title?: string;
  readonly kind?: string;
  readonly enabled?: boolean;
  readonly agentId?: string;
  readonly entry?: string;
  readonly timezone?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Patch payload for updating a schedule. */
export interface FleetScheduleUpdatePatch {
  readonly prompt?: string;
  readonly cadence?: FleetScheduleCadence | string;
  readonly title?: string;
  readonly kind?: string | null;
  readonly enabled?: boolean;
}

/** Single schedule execution record. */
export interface FleetScheduleRun {
  readonly id: string;
  readonly scheduleId: string;
  readonly status: string;
  readonly firedAt?: string;
  readonly conversationId?: string;
  readonly runId?: string;
  readonly raw: Record<string, unknown>;
}

/** Result returned by schedules.runNow(). */
export interface FleetScheduleRunResult {
  readonly schedule?: FleetSchedule;
  readonly run?: FleetScheduleRun;
  readonly runId?: string;
  readonly conversationId?: string;
  readonly duplicate?: boolean;
  readonly raw: Record<string, unknown>;
}

/** Schedules sub-client (`fleet.schedules.*`). */
export interface FleetSchedulesClient {
  list(options?: FleetRequestOptions): Promise<FleetSchedule[]>;
  create(input: FleetScheduleCreateInput, options?: FleetRequestOptions): Promise<FleetSchedule>;
  get(id: string, options?: FleetRequestOptions): Promise<FleetSchedule & { readonly runs?: readonly FleetScheduleRun[] }>;
  update(id: string, patch: FleetScheduleUpdatePatch, options?: FleetRequestOptions): Promise<FleetSchedule>;
  runNow(id: string, options?: FleetRequestOptions): Promise<FleetScheduleRunResult>;
  delete(id: string, options?: FleetRequestOptions): Promise<FleetDeleteResult>;
}

/** Query filters for FleetClient.budgets.get(). */
export interface FleetBudgetQuery {
  readonly agentId?: string;
  readonly runId?: string;
  readonly workspaceId?: string;
}

/** One cost-cap entry inside `/workspace/cost-caps`. */
export interface FleetBudgetCap {
  readonly capId: string;
  readonly label?: string;
  readonly scope?: string;
  /** Limit in usd_micros (1 USD = 1_000_000 micros), or null when unset. */
  readonly limit?: number | null;
  readonly limitUsd?: number | null;
  readonly spentMicros?: number;
  readonly spentUsd?: number;
  readonly raw: Record<string, unknown>;
}

/** One cap change in an `omega-ee/cost-caps-patch/v1` patch. */
export interface FleetBudgetCapChange {
  readonly capId: string;
  /** Limit in usd_micros (integer >= 0), or null to unset. */
  readonly limit: number | null;
}

/** Budget / cost-cap configuration (`/workspace/cost-caps`). */
export interface FleetBudget {
  readonly revision?: string;
  readonly caps?: readonly FleetBudgetCap[];
  readonly dailyLimitUsd?: number | null;
  readonly monthlyLimitUsd?: number | null;
  readonly perRunLimitUsd?: number | null;
  readonly spentTodayUsd?: number;
  readonly spentMonthUsd?: number;
  readonly hardStop?: boolean;
  readonly alertThresholdPct?: number;
  readonly agentId?: string;
  readonly runId?: string;
  readonly updatedAt?: string;
  readonly raw: Record<string, unknown>;
}

/** Patch for updating cost caps (supports canonical `omega-ee/cost-caps-patch/v1` or high-level USD fields). */
export interface FleetBudgetPatch {
  readonly schema?: "omega-ee/cost-caps-patch/v1";
  readonly selection?: { readonly agentId: string | null; readonly runId: string | null };
  readonly expectedRevision?: string;
  readonly changes?: readonly FleetBudgetCapChange[];
  readonly dailyLimitUsd?: number | null;
  readonly monthlyLimitUsd?: number | null;
  readonly perRunLimitUsd?: number | null;
  readonly hardStop?: boolean;
  readonly alertThresholdPct?: number;
  readonly agentId?: string | null;
  readonly runId?: string | null;
  readonly workspaceId?: string;
  readonly [key: string]: unknown;
}

/** Budgets sub-client (`fleet.budgets.*`). */
export interface FleetBudgetsClient {
  get(query?: FleetBudgetQuery, options?: FleetRequestOptions): Promise<FleetBudget>;
  set(patch: FleetBudgetPatch, options?: FleetRequestOptions): Promise<FleetBudget>;
}

/** Result returned by delete operations. */
export interface FleetDeleteResult {
  readonly deleted: boolean;
  readonly id?: string;
  readonly raw: Record<string, unknown>;
}

/** Typed error thrown by FleetClient on HTTP, transport, validation, or stream errors. */
export class FleetClientError extends Error {
  readonly status: number | null;
  readonly code: FleetClientErrorCode;
  readonly details?: Record<string, unknown>;
  readonly path?: string;

  constructor(
    status: number | null,
    code: FleetClientErrorCode,
    message: string,
    details?: Record<string, unknown>,
    extra: { readonly path?: string; readonly cause?: unknown } = {}
  ) {
    super(message, extra.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = "FleetClientError";
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
    if (extra.path !== undefined) this.path = extra.path;
  }
}

/** Type guard for FleetClientError, optionally narrowing by error code. */
export function isFleetClientError(value: unknown, code?: FleetClientErrorCode): value is FleetClientError {
  return value instanceof FleetClientError && (code === undefined || value.code === code);
}

const DEFAULT_FLEET_URL = "http://127.0.0.1:8787";
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 100;
const MAX_RETRY_DELAY_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 150;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const FALLBACK_STATUSES = new Set([404, 405, 501]);

const SETTLED_RUN_STATUSES = new Set([
  "succeeded",
  "completed",
  "done",
  "failed",
  "error",
  "canceled",
  "cancelled",
  "stopped",
  "waiting_approval",
  "awaiting_approval",
  "waiting",
  "interrupted",
  "paused"
]);

const TERMINAL_STREAM_EVENTS = new Set([
  "done",
  "completed",
  "succeeded",
  "failed",
  "error",
  "canceled",
  "cancelled",
  "stopped",
  "end",
  "run.completed",
  "run.succeeded",
  "run.failed",
  "run.canceled",
  "run.cancelled",
  "conversation.done",
  "conversation.error",
  "studio.end",
  "studio.error"
]);

interface InternalRequestInit {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  readonly path: string;
  readonly query?: Record<string, string | number | boolean | undefined>;
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly idempotencyKey?: string | boolean;
  readonly extraSecrets?: readonly string[];
  readonly omitAuth?: boolean;
}

interface ParsedSseFrame {
  readonly id?: string;
  readonly event: string;
  readonly data: string;
}

class SseLineParser {
  private buffer = "";
  private id: string | undefined;
  private event = "";
  private data: string[] = [];
  private hasData = false;

  constructor(private readonly onFrame: (frame: ParsedSseFrame) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (match === null) return;
      if (match[0] === "\r" && match.index === this.buffer.length - 1) return;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      this.processLine(line);
    }
  }

  finish(): void {
    if (this.buffer.length > 0) {
      this.processLine(this.buffer);
      this.buffer = "";
    }
    this.flush();
  }

  private processLine(line: string): void {
    if (line === "") {
      this.flush();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      this.data.push(value);
      this.hasData = true;
    } else if (field === "event") {
      this.event = value;
    } else if (field === "id" && !value.includes("\0")) {
      this.id = value;
    }
  }

  private flush(): void {
    if (!this.hasData) {
      this.id = undefined;
      this.event = "";
      return;
    }
    const frame: ParsedSseFrame = {
      ...(this.id !== undefined ? { id: this.id } : {}),
      event: this.event || "message",
      data: this.data.join("\n")
    };
    this.id = undefined;
    this.event = "";
    this.data = [];
    this.hasData = false;
    this.onFrame(frame);
  }
}

/**
 * Ubiquitous client for Omega Fleet across Console (/os/*), Workspace (/workspace/*),
 * and Core Agent Server (/studio/v1/*).
 */
export class FleetClient {
  readonly url: string;
  readonly mode: FleetMode;
  readonly triggers: FleetTriggersClient;
  readonly schedules: FleetSchedulesClient;
  readonly budgets: FleetBudgetsClient;

  private readonly token: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly defaultHeaders: Readonly<Record<string, string>>;

  constructor(options: FleetClientOptions = {}) {
    const env = readProcessEnv();
    const rawUrl = options.url ?? env?.OMEGA_CONSOLE_URL ?? env?.OMEGA_SERVER_URL ?? DEFAULT_FLEET_URL;
    this.url = normalizeBaseUrl(rawUrl);

    const rawToken = options.apiKey ?? options.token ?? env?.OMEGA_API_KEY ?? env?.OMEGA_TOKEN;
    this.token = rawToken !== undefined && rawToken.trim().length > 0 ? rawToken.trim() : undefined;

    const mode = options.mode ?? "auto";
    if (mode !== "auto" && mode !== "console" && mode !== "workspace" && mode !== "studio") {
      throw new FleetClientError(null, "invalid_request", `Invalid FleetClient mode: ${String(mode)}. Expected auto, console, workspace, or studio.`);
    }
    this.mode = mode;

    const fetchCandidate = options.fetch ?? globalThis.fetch;
    if (typeof fetchCandidate !== "function") {
      throw new FleetClientError(null, "invalid_request", "A fetch implementation is required.");
    }
    this.fetchImpl = fetchCandidate;

    this.timeoutMs = positiveFinite(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
    this.maxRetries = nonNegativeInteger(options.maxRetries, DEFAULT_MAX_RETRIES, "maxRetries");
    this.retryBaseDelayMs = nonNegativeFinite(options.retryBaseDelayMs, DEFAULT_RETRY_BASE_DELAY_MS, "retryBaseDelayMs");
    this.defaultHeaders = sanitizeHeaders(options.headers);

    this.triggers = this.createTriggersClient();
    this.schedules = this.createSchedulesClient();
    this.budgets = this.createBudgetsClient();
  }

  /** List Fleet agents across Console (/os/agents), Workspace (/workspace/workforce), or Studio (/studio/v1/assistants). */
  async list(options: FleetAgentListOptions = {}): Promise<FleetAgent[]> {
    const query = compactQuery({
      includeArchived: options.includeArchived,
      status: options.status,
      limit: options.limit,
      cursor: options.cursor
    });
    const order = this.resolveSurfaceOrder(options.surface, "os");
    return this.trySurfaces(order, async (surface) => {
      if (surface === "os") {
        const res = await this.requestJson({ method: "GET", path: "/os/agents", query, ...reqOpts(options) });
        return extractAgentList(res, "os");
      }
      if (surface === "workspace") {
        try {
          const res = await this.requestJson({ method: "GET", path: "/workspace/workforce", query, ...reqOpts(options) });
          return extractAgentList(res, "workspace");
        } catch (err) {
          if (isFallbackError(err)) {
            const res = await this.requestJson({ method: "GET", path: "/workspace/workforce/agents", query, ...reqOpts(options) });
            return extractAgentList(res, "workspace");
          }
          throw err;
        }
      }
      try {
        const res = await this.requestJson({ method: "GET", path: "/studio/v1/assistants", query, ...reqOpts(options) });
        return extractAgentList(res, "studio");
      } catch (err) {
        if (isFallbackError(err)) {
          const res = await this.requestJson({ method: "GET", path: "/studio/v1/entries", ...reqOpts(options) });
          return extractAgentList(res, "studio");
        }
        throw err;
      }
    });
  }

  /** Inspect one Fleet agent by name, slug, or id. */
  async get(agent: string, options: FleetRequestOptions & { readonly surface?: FleetSurface } = {}): Promise<FleetAgent> {
    const id = requireNonEmpty(agent, "agent");
    const order = this.resolveSurfaceOrder(options.surface, "os");
    return this.trySurfaces(order, async (surface) => {
      if (surface === "os") {
        const res = await this.requestJson({ method: "GET", path: `/os/agents/${seg(id)}`, ...reqOpts(options) });
        return normalizeAgent(unwrapObject(res, ["agent", "data"]), "os", id);
      }
      if (surface === "workspace") {
        const res = await this.requestJson({ method: "GET", path: `/workspace/workforce/agents/${seg(id)}`, ...reqOpts(options) });
        return normalizeAgent(unwrapObject(res, ["agent", "data"]), "workspace", id);
      }
      const res = await this.requestJson({ method: "GET", path: `/studio/v1/assistants/${seg(id)}`, ...reqOpts(options) });
      return normalizeAgent(unwrapObject(res, ["assistant", "preset", "data"]), "studio", id);
    });
  }

  /**
   * Create a Fleet agent.
   * - `{ markdown }` creates a managed OS agent via `POST /os/agents`.
   * - `{ name, role, purpose, responsibilities, modelId? }` creates a Workspace Workforce agent via `POST /workspace/workforce/agents`.
   */
  async create(input: FleetAgentCreateInput, options: FleetRequestOptions = {}): Promise<FleetAgent> {
    if (!isRecord(input)) {
      throw new FleetClientError(null, "invalid_request", "Agent create input must be an object.");
    }
    const hasMarkdown = typeof (input as { markdown?: unknown }).markdown === "string" && (input as { markdown: string }).markdown.trim().length > 0;
    if (hasMarkdown) {
      const mdInput = input as FleetMarkdownAgentCreateInput;
      const body: Record<string, unknown> = {
        markdown: mdInput.markdown,
        ...(mdInput.name !== undefined ? { name: mdInput.name } : {}),
        ...(mdInput.deploy !== undefined ? { deploy: mdInput.deploy } : {}),
        ...(mdInput.metadata !== undefined ? { metadata: mdInput.metadata } : {})
      };
      const res = await this.requestJson({ method: "POST", path: "/os/agents", body, ...reqOpts(options) });
      return normalizeAgent(unwrapObject(res, ["agent", "data"]), "os", mdInput.name);
    }

    const wfInput = input as FleetWorkforceAgentCreateInput;
    const name = requireNonEmpty(wfInput.name, "name");
    if (this.mode === "studio") {
      const res = await this.requestJson({
        method: "POST",
        path: "/studio/v1/assistants",
        body: {
          name,
          description: wfInput.purpose ?? wfInput.role,
          config: {
            ...(wfInput.modelId ? { model: wfInput.modelId } : {}),
            ...(wfInput.tools ? { tools: wfInput.tools } : {}),
            ...(wfInput.metadata ? { metadata: wfInput.metadata } : {})
          }
        },
        ...reqOpts(options)
      });
      return normalizeAgent(unwrapObject(res, ["assistant", "preset", "data"]), "studio", name);
    }

    const responsibilities = Array.isArray(wfInput.responsibilities)
      ? [...wfInput.responsibilities]
      : typeof wfInput.responsibilities === "string"
        ? wfInput.responsibilities.split(/\r?\n|;/).map((s) => s.trim()).filter(Boolean)
        : [];

    const body: Record<string, unknown> = {
      name,
      ...(wfInput.role !== undefined ? { role: wfInput.role } : {}),
      ...(wfInput.purpose !== undefined ? { purpose: wfInput.purpose } : {}),
      responsibilities,
      workMode: wfInput.workMode ?? "on_demand",
      connectorBindingIds: wfInput.connectorBindingIds ? [...wfInput.connectorBindingIds] : [],
      ...(wfInput.modelId !== undefined ? { modelId: wfInput.modelId } : {}),
      ...(wfInput.tools !== undefined ? { tools: wfInput.tools } : {}),
      ...(wfInput.metadata !== undefined ? { metadata: wfInput.metadata } : {})
    };

    if (this.mode === "console") {
      const markdown = synthesizeAgentMarkdown(wfInput, responsibilities);
      const res = await this.requestJson({ method: "POST", path: "/os/agents", body: { name, markdown }, ...reqOpts(options) });
      return normalizeAgent(unwrapObject(res, ["agent", "data"]), "os", name);
    }

    try {
      const res = await this.requestJson({ method: "POST", path: "/workspace/workforce/agents", body, ...reqOpts(options) });
      return normalizeAgent(unwrapObject(res, ["agent", "data"]), "workspace", name);
    } catch (err) {
      if (this.mode === "auto" && isFallbackError(err)) {
        const markdown = synthesizeAgentMarkdown(wfInput, responsibilities);
        const res = await this.requestJson({ method: "POST", path: "/os/agents", body: { name, markdown }, ...reqOpts(options) });
        return normalizeAgent(unwrapObject(res, ["agent", "data"]), "os", name);
      }
      throw err;
    }
  }

  /** Deploy/start a Fleet agent (`POST /os/agents/:name/deploy` or `POST /workspace/workforce/agents/:id/control { action: "start" }`). */
  async deploy(agent: string, options: FleetRequestOptions & { readonly surface?: FleetSurface } = {}): Promise<FleetAgent> {
    const id = requireNonEmpty(agent, "agent");
    const order = this.resolveSurfaceOrder(options.surface, "os");
    return this.trySurfaces(order, async (surface) => {
      if (surface === "os") {
        const res = await this.requestJson({ method: "POST", path: `/os/agents/${seg(id)}/deploy`, body: {}, ...reqOpts(options) });
        return normalizeAgent(unwrapObject(res, ["agent", "deployment", "data"]), "os", id);
      }
      if (surface === "workspace") {
        const res = await this.requestJson({
          method: "POST",
          path: `/workspace/workforce/agents/${seg(id)}/control`,
          body: { action: "start" },
          ...reqOpts(options)
        });
        return normalizeAgent(unwrapObject(res, ["agent", "data"]), "workspace", id);
      }
      const res = await this.requestJson({ method: "GET", path: `/studio/v1/assistants/${seg(id)}`, ...reqOpts(options) });
      return normalizeAgent(unwrapObject(res, ["assistant", "preset", "data"]), "studio", id);
    });
  }

  /**
   * Invoke a Fleet agent.
   * - Defaults to sync/wait mode (`wait: true`), returning once the run settles (terminal status or waiting_approval).
   * - Pass `{ async: true }` or `{ wait: false }` to dispatch and return the run handle immediately.
   */
  async invoke(agent: string, input: string | Record<string, unknown>, options: FleetInvokeOptions = {}): Promise<FleetRun> {
    const agentId = requireNonEmpty(agent, "agent");
    const shouldWait = options.async === true ? false : options.wait !== false;
    const dispatched = await this.dispatchRun(agentId, input, options, !shouldWait);
    if (!shouldWait || isSettledStatus(dispatched.run.status)) {
      return dispatched.run;
    }
    return this.waitForRun(dispatched.run, agentId, dispatched.surface, options);
  }

  /**
   * Stream live SSE events from a Fleet agent run (`AsyncIterable<FleetStreamEvent>`).
   * Supports `AbortSignal` cancellation and `Last-Event-ID` resumption.
   */
  stream(agent: string, input: string | Record<string, unknown>, options: FleetStreamOptions = {}): FleetStream {
    const agentId = requireNonEmpty(agent, "agent");
    const controller = new AbortController();
    let currentRunId = options.runId;
    let currentLastEventId = options.lastEventId;
    let opened = false;

    const onOuterAbort = (): void => controller.abort();
    if (options.signal?.aborted) {
      controller.abort();
    } else {
      options.signal?.addEventListener("abort", onOuterAbort, { once: true });
    }

    const self = this;
    async function* generate(): AsyncGenerator<FleetStreamEvent, void, undefined> {
      try {
        let surface: "os" | "workspace" | "studio" = self.pickPrimarySurface(options.surface);
        if (currentRunId === undefined) {
          const dispatched = await self.dispatchRun(agentId, input, { ...options, signal: controller.signal }, true);
          currentRunId = dispatched.run.id;
          surface = dispatched.surface;
          if (!currentRunId) {
            throw new FleetClientError(null, "stream_error", "Server did not return a run id for streaming.");
          }
        }

        const maxReconnects = nonNegativeInteger(options.maxReconnects, 3, "maxReconnects");
        const reconnectDelayMs = nonNegativeFinite(options.reconnectDelayMs, 250, "reconnectDelayMs");
        let attempt = 0;
        let ended = false;

        while (!ended && !controller.signal.aborted) {
          const streamPath = self.streamPathFor(surface, agentId, currentRunId);
          const headers: Record<string, string> = {
            ...self.defaultHeaders,
            ...sanitizeHeaders(options.headers),
            accept: "text/event-stream"
          };
          if (self.token !== undefined) headers.authorization = `Bearer ${self.token}`;
          if (currentLastEventId !== undefined) headers["last-event-id"] = currentLastEventId;

          let response: Response;
          try {
            response = await self.fetchImpl(self.buildUrl(streamPath), {
              method: "GET",
              headers,
              redirect: "manual",
              signal: controller.signal
            });
          } catch (err) {
            if (controller.signal.aborted) return;
            if (attempt < maxReconnects) {
              attempt += 1;
              await abortableSleep(reconnectDelayMs * attempt, controller.signal);
              continue;
            }
            throw self.wrapTransportError(err, streamPath, []);
          }

          if (isRedirectResponse(response)) {
            throw new FleetClientError(response.status, "redirect_refused", "The server redirected the stream request; redirects are not followed.", undefined, { path: streamPath });
          }

          if (!response.ok) {
            const httpError = self.buildHttpError(response.status, await safeReadText(response), streamPath, []);
            // In auto mode on first attempt, allow fallback between OS and Workspace stream endpoints.
            if (attempt === 0 && (options.surface === undefined || options.surface === "auto") && self.mode === "auto" && isFallbackError(httpError)) {
              const nextSurface = surface === "os" ? "workspace" : surface === "workspace" ? "studio" : undefined;
              if (nextSurface !== undefined) {
                surface = nextSurface;
                continue;
              }
            }
            if (attempt < maxReconnects && RETRYABLE_STATUSES.has(response.status)) {
              attempt += 1;
              await abortableSleep(reconnectDelayMs * attempt, controller.signal);
              continue;
            }
            throw httpError;
          }

          if (response.body === null) {
            return;
          }

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          const queue: FleetStreamEvent[] = [];
          const parser = new SseLineParser((frame) => {
            if (frame.id !== undefined) currentLastEventId = frame.id;
            const parsed = parseStreamFrame(frame, currentRunId!, agentId);
            queue.push(parsed);
          });

          let delivered = false;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value !== undefined) {
                parser.push(decoder.decode(value, { stream: true }));
                while (queue.length > 0) {
                  const ev = queue.shift()!;
                  delivered = true;
                  yield ev;
                  if (ev.terminal) {
                    ended = true;
                    break;
                  }
                }
                if (ended) break;
              }
            }
            if (!ended) {
              parser.push(decoder.decode());
              parser.finish();
              while (queue.length > 0) {
                const ev = queue.shift()!;
                delivered = true;
                yield ev;
                if (ev.terminal) {
                  ended = true;
                  break;
                }
              }
            }
          } catch (err) {
            if (controller.signal.aborted) return;
            if (attempt < maxReconnects) {
              attempt = delivered ? 1 : attempt + 1;
              await abortableSleep(reconnectDelayMs * attempt, controller.signal);
              continue;
            }
            throw self.wrapTransportError(err, streamPath, []);
          } finally {
            try {
              await reader.cancel();
            } catch {
              // ignore cancel errors on already-closed readers
            }
          }

          if (ended || controller.signal.aborted) return;
          // Clean EOF without explicit terminal event: if server closed naturally and we already received data,
          // treat EOF as complete unless caller wants reconnects only on transport drop.
          return;
        }
      } finally {
        options.signal?.removeEventListener("abort", onOuterAbort);
      }
    }

    return {
      runId: () => currentRunId,
      lastEventId: () => currentLastEventId,
      close: () => controller.abort(),
      [Symbol.asyncIterator](): AsyncIterator<FleetStreamEvent> {
        if (opened) {
          throw new FleetClientError(null, "invalid_request", "Fleet stream can only be iterated once. Call stream() again with lastEventId to resume.");
        }
        opened = true;
        return generate();
      }
    };
  }

  /** List runs for an agent or across the workspace/server. */
  async runs(agent?: string, query: FleetRunListQuery = {}, options: FleetRequestOptions = {}): Promise<FleetRun[]> {
    const q = compactQuery({
      status: query.status,
      limit: query.limit,
      cursor: query.cursor,
      offset: query.offset
    });
    const order = this.resolveSurfaceOrder(query.surface, agent !== undefined ? "os" : "workspace");
    return this.trySurfaces(order, async (surface) => {
      if (surface === "os" && agent !== undefined) {
        const res = await this.requestJson({ method: "GET", path: `/os/agents/${seg(agent)}/runs`, query: q, ...reqOpts(options) });
        return extractRunList(res, "os", agent);
      }
      if (surface === "workspace" || (surface === "os" && agent === undefined)) {
        if (agent !== undefined) {
          try {
            const res = await this.requestJson({ method: "GET", path: `/workspace/workforce/agents/${seg(agent)}/runs`, query: q, ...reqOpts(options) });
            return extractRunList(res, "workspace", agent);
          } catch (err) {
            if (!isFallbackError(err)) throw err;
          }
        }
        const wsQuery = agent !== undefined ? { ...q, agentId: agent } : q;
        const res = await this.requestJson({ method: "GET", path: "/workspace/conversations", query: wsQuery, ...reqOpts(options) });
        return extractRunList(res, "workspace", agent);
      }
      const studioQuery = agent !== undefined ? { ...q, entry: agent } : q;
      const res = await this.requestJson({ method: "GET", path: "/studio/v1/runs", query: studioQuery, ...reqOpts(options) });
      return extractRunList(res, "studio", agent);
    });
  }

  /** Fetch one run/conversation by id (optionally scoped to an OS agent name). */
  async getRun(runId: string, agent?: string, options: FleetRequestOptions & { readonly surface?: FleetSurface } = {}): Promise<FleetRun> {
    const id = requireNonEmpty(runId, "runId");
    const order = this.resolveSurfaceOrder(options.surface, agent !== undefined ? "os" : "workspace");
    return this.trySurfaces(order, async (surface) => {
      if (surface === "os" && agent !== undefined) {
        const res = await this.requestJson({ method: "GET", path: `/os/agents/${seg(agent)}/runs/${seg(id)}`, ...reqOpts(options) });
        return normalizeRun(unwrapObject(res, ["run", "conversation", "data"]), "os", agent, id);
      }
      if (surface === "workspace" || (surface === "os" && agent === undefined)) {
        const res = await this.requestJson({ method: "GET", path: `/workspace/conversations/${seg(id)}`, ...reqOpts(options) });
        return normalizeRun(unwrapObject(res, ["conversation", "run", "data"]), "workspace", agent, id);
      }
      const res = await this.requestJson({ method: "GET", path: `/studio/v1/runs/${seg(id)}`, ...reqOpts(options) });
      return normalizeRun(unwrapObject(res, ["run", "data"]), "studio", agent, id);
    });
  }

  /** Read run observations / process events / step logs. */
  async logs(runId: string, options: FleetLogsOptions = {}): Promise<FleetLogEntry[]> {
    const id = requireNonEmpty(runId, "runId");
    const query = compactQuery({ since: options.since, limit: options.limit });
    const order = this.resolveSurfaceOrder(options.surface, "workspace");
    return this.trySurfaces(order, async (surface) => {
      if (surface === "workspace") {
        const res = await this.requestJson({ method: "GET", path: `/workspace/conversations/${seg(id)}/observations`, query, ...reqOpts(options) });
        return extractLogList(res);
      }
      if (surface === "os") {
        const res = await this.requestJson({ method: "GET", path: `/os/processes/${seg(id)}/events`, query, ...reqOpts(options) });
        return extractLogList(res);
      }
      const res = await this.requestJson({ method: "GET", path: `/studio/v1/runs/${seg(id)}`, ...reqOpts(options) });
      return extractLogList(res);
    });
  }

  /** Rewind a run to a prior step index or message/checkpoint id (creates a forked run from that point). */
  async rewind(runId: string, options: FleetRewindOptions): Promise<FleetForkResult> {
    if (!isRecord(options) || (options.step === undefined && options.upToMessageId === undefined && options.checkpointId === undefined)) {
      throw new FleetClientError(null, "invalid_request", "rewind() requires step, upToMessageId, or checkpointId.");
    }
    return this.fork(runId, options);
  }

  /**
   * Fork (or rewind) a run/conversation at a given step or message id.
   * - Workspace/Console: `POST /workspace/conversations/:id/fork` with `{ upToMessageId }`.
   *   When a numeric `step` is passed, resolves the Nth message/step id from `GET /workspace/conversations/:id` first.
   * - Studio: `POST /studio/v1/runs/:id/fork` with `{ checkpointId?, input? }`.
   */
  async fork(runId: string, options: FleetForkOptions = {}): Promise<FleetForkResult> {
    const id = requireNonEmpty(runId, "runId");
    const order = this.resolveSurfaceOrder(options.surface, "workspace");
    return this.trySurfaces(order, async (surface) => {
      if (surface === "studio") {
        let checkpointId = options.checkpointId;
        if (checkpointId === undefined && options.step !== undefined) {
          if (typeof options.step === "string" && !isNonNegativeIntString(options.step)) {
            checkpointId = options.step.trim();
          } else {
            const stepNum = typeof options.step === "number" ? options.step : Number.parseInt(options.step.trim(), 10);
            checkpointId = await this.resolveStudioCheckpointId(id, stepNum, options);
          }
        }
        const body: Record<string, unknown> = {
          ...(checkpointId !== undefined ? { checkpointId } : {}),
          ...(options.input !== undefined ? { input: options.input } : {})
        };
        const res = await this.requestJson({ method: "POST", path: `/studio/v1/runs/${seg(id)}/fork`, body, ...reqOpts(options) });
        return normalizeForkResult(res, id, undefined, checkpointId);
      }

      let upToMessageId = options.upToMessageId;
      if (upToMessageId === undefined && options.step !== undefined) {
        if (typeof options.step === "string" && !isNonNegativeIntString(options.step)) {
          upToMessageId = options.step.trim();
        } else {
          const stepNum = typeof options.step === "number" ? options.step : Number.parseInt(options.step.trim(), 10);
          upToMessageId = await this.resolveWorkspaceMessageId(id, stepNum, options);
        }
      }
      const body: Record<string, unknown> = {
        ...(upToMessageId !== undefined ? { upToMessageId } : {})
      };
      const res = await this.requestJson({ method: "POST", path: `/workspace/conversations/${seg(id)}/fork`, body, ...reqOpts(options) });
      return normalizeForkResult(res, id, upToMessageId, undefined);
    });
  }

  /** List pending/resolved human-in-the-loop approvals. */
  async approvals(query: FleetApprovalQuery = {}, options: FleetRequestOptions = {}): Promise<FleetApproval[]> {
    const order = this.resolveSurfaceOrder(query.surface, "workspace");
    return this.trySurfaces(order, async (surface) => {
      if (surface === "studio") {
        const res = await this.requestJson({
          method: "GET",
          path: "/studio/v1/approvals",
          query: compactQuery({ runId: query.runId ?? query.conversationId, status: query.status, limit: query.limit, cursor: query.cursor }),
          ...reqOpts(options)
        });
        return extractApprovalList(res);
      }
      const stateParam =
        query.state ??
        (query.status === "decided" || query.status === "resolved" ? "decided" : undefined);
      const res = await this.requestJson({
        method: "GET",
        path: "/workspace/approvals",
        query: compactQuery({
          conversationId: query.conversationId ?? query.runId,
          ...(stateParam !== undefined ? { state: stateParam } : query.status !== undefined ? { status: query.status } : {}),
          limit: query.limit,
          cursor: query.cursor
        }),
        ...reqOpts(options)
      });
      return extractApprovalList(res);
    });
  }

  /** Approve a waiting approval request (optionally editing tool arguments). */
  async approve(approvalId: string, options: FleetApproveOptions = {}): Promise<FleetApprovalDecision> {
    const id = requireNonEmpty(approvalId, "approvalId");
    const order = this.resolveSurfaceOrder(options.surface, "workspace");
    const resolvedKey = resolveIdempotencyKey(options.idempotencyKey);
    return this.trySurfaces(order, async (surface) => {
      if (surface === "studio") {
        const body: Record<string, unknown> = {
          decision: options.arguments !== undefined ? "edit" : options.response !== undefined ? "respond" : "approve",
          ...(options.reason !== undefined ? { reason: options.reason } : {}),
          ...(options.arguments !== undefined ? { edits: options.arguments } : {}),
          ...(options.response !== undefined ? { response: options.response } : {})
        };
        const res = await this.requestJson({ method: "POST", path: `/studio/v1/approvals/${seg(id)}/decide`, body, ...reqOpts(options), ...(resolvedKey ? { idempotencyKey: resolvedKey } : {}) });
        return normalizeApprovalDecision(res, id, "approve", options.reason);
      }
      const body: Record<string, unknown> = {
        decision: options.response !== undefined ? "respond" : "approve",
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
        ...(options.arguments !== undefined ? { arguments: options.arguments } : {}),
        ...(options.response !== undefined ? { response: options.response } : {}),
        ...(resolvedKey !== undefined ? { idempotencyKey: resolvedKey } : {})
      };
      const res = await this.requestJson({ method: "POST", path: `/workspace/approvals/${seg(id)}`, body, ...reqOpts(options), ...(resolvedKey ? { idempotencyKey: resolvedKey } : {}) });
      return normalizeApprovalDecision(res, id, "approve", options.reason);
    });
  }

  /** Reject/deny a waiting approval request with a required reason. */
  async reject(approvalId: string, options: FleetRejectOptions): Promise<FleetApprovalDecision> {
    const id = requireNonEmpty(approvalId, "approvalId");
    const reason = requireNonEmpty(options?.reason, "reason");
    const order = this.resolveSurfaceOrder(options.surface, "workspace");
    const resolvedKey = resolveIdempotencyKey(options.idempotencyKey);
    return this.trySurfaces(order, async (surface) => {
      if (surface === "studio") {
        const body: Record<string, unknown> = { decision: "deny", reason };
        const res = await this.requestJson({ method: "POST", path: `/studio/v1/approvals/${seg(id)}/decide`, body, ...reqOpts(options), ...(resolvedKey ? { idempotencyKey: resolvedKey } : {}) });
        return normalizeApprovalDecision(res, id, "deny", reason);
      }
      const body: Record<string, unknown> = {
        decision: "deny",
        reason,
        ...(resolvedKey !== undefined ? { idempotencyKey: resolvedKey } : {})
      };
      const res = await this.requestJson({ method: "POST", path: `/workspace/approvals/${seg(id)}`, body, ...reqOpts(options), ...(resolvedKey ? { idempotencyKey: resolvedKey } : {}) });
      return normalizeApprovalDecision(res, id, "deny", reason);
    });
  }

  /** Pause an agent, run/conversation, or OS process. */
  async pause(target: string, options: FleetControlOptions = {}): Promise<FleetControlResult> {
    return this.controlTarget(target, "pause", options);
  }

  /** Resume a paused agent, run/conversation, or OS process. */
  async resume(target: string, options: FleetControlOptions = {}): Promise<FleetControlResult> {
    return this.controlTarget(target, "resume", options);
  }

  /** Delete a Fleet agent (`DELETE /os/agents/:name` or `/workspace/workforce/agents/:id` or `/studio/v1/assistants/:id`). */
  async delete(agent: string, options: FleetRequestOptions & { readonly surface?: FleetSurface } = {}): Promise<FleetDeleteResult> {
    const id = requireNonEmpty(agent, "agent");
    const order = this.resolveSurfaceOrder(options.surface, "os");
    return this.trySurfaces(order, async (surface) => {
      const path =
        surface === "os"
          ? `/os/agents/${seg(id)}`
          : surface === "workspace"
            ? `/workspace/workforce/agents/${seg(id)}`
            : `/studio/v1/assistants/${seg(id)}`;
      const res = await this.requestJson({ method: "DELETE", path, ...reqOpts(options) });
      const obj = isRecord(res) ? res : {};
      return {
        deleted: typeof obj.deleted === "boolean" ? obj.deleted : true,
        id: stringOr(obj.id, id),
        raw: obj
      };
    });
  }

  // ── Internal helpers ──────────────────────────────────────────────────────────

  private async controlTarget(target: string, action: "pause" | "resume", options: FleetControlOptions): Promise<FleetControlResult> {
    const id = requireNonEmpty(target, "target");
    const kind: FleetControlTargetKind = options.targetKind ?? "agent";
    const body = options.reason !== undefined ? { reason: options.reason } : {};

    const makeResult = (res: unknown): FleetControlResult => {
      const obj = isRecord(res) ? res : {};
      const status = stringOr(obj.status, undefined);
      return { target: id, targetKind: kind, action, ...(status !== undefined ? { status } : {}), raw: obj };
    };

    if (kind === "process") {
      return makeResult(await this.requestJson({ method: "POST", path: `/os/processes/${seg(id)}/${action}`, body, ...reqOpts(options) }));
    }

    if (kind === "run") {
      const order = this.resolveSurfaceOrder(options.surface, "workspace");
      return this.trySurfaces(order, async (surface) => {
        const path =
          surface === "studio"
            ? `/studio/v1/runs/${seg(id)}/${action}`
            : `/workspace/conversations/${seg(id)}/${action}`;
        return makeResult(await this.requestJson({ method: "POST", path, body, ...reqOpts(options) }));
      });
    }

    // Agent control
    const order = this.resolveSurfaceOrder(options.surface, "os");
    return this.trySurfaces(order, async (surface) => {
      if (surface === "os") {
        return makeResult(await this.requestJson({ method: "POST", path: `/os/agents/${seg(id)}/${action}`, body, ...reqOpts(options) }));
      }
      if (surface === "workspace") {
        return makeResult(
          await this.requestJson({
            method: "POST",
            path: `/workspace/workforce/agents/${seg(id)}/control`,
            body: { action: action === "resume" ? "start" : "pause", ...body },
            ...reqOpts(options)
          })
        );
      }
      return makeResult(await this.requestJson({ method: "POST", path: `/studio/v1/runs/${seg(id)}/${action}`, body, ...reqOpts(options) }));
    });
  }

  private async dispatchRun(
    agentId: string,
    input: string | Record<string, unknown>,
    options: FleetInvokeOptions,
    preferAsync: boolean
  ): Promise<{ readonly run: FleetRun; readonly surface: "os" | "workspace" | "studio" }> {
    const order = this.resolveSurfaceOrder(options.surface, "os");
    return this.trySurfaces(order, async (surface) => {
      if (surface === "os") {
        const body: Record<string, unknown> = {
          input,
          ...(options.title !== undefined ? { title: options.title } : {}),
          ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
          ...(options.modelId !== undefined ? { modelId: options.modelId } : {})
        };
        const res = await this.requestJson({ method: "POST", path: `/os/agents/${seg(agentId)}/runs`, body, ...reqOpts(options) });
        return { run: normalizeRun(unwrapObject(res, ["run", "conversation", "data"]), "os", agentId), surface: "os" as const };
      }
      if (surface === "workspace") {
        const body: Record<string, unknown> = {
          agentId,
          input: typeof input === "string" ? input : JSON.stringify(input),
          mode: options.mode ?? "agent",
          ...(typeof input !== "string" ? { payload: input } : {}),
          ...(options.title !== undefined ? { title: options.title } : {}),
          ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
          ...(options.modelId !== undefined ? { modelId: options.modelId } : {})
        };
        const res = await this.requestJson({ method: "POST", path: "/workspace/conversations", body, ...reqOpts(options) });
        return { run: normalizeRun(unwrapObject(res, ["conversation", "run", "data"]), "workspace", agentId), surface: "workspace" as const };
      }
      const studioHeaders: Record<string, string> = {
        ...sanitizeHeaders(options.headers),
        ...(preferAsync ? { prefer: "respond-async" } : {})
      };
      const body: Record<string, unknown> = {
        entry: agentId,
        input,
        ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
      };
      const res = await this.requestJson({ method: "POST", path: "/studio/v1/runs", body, ...reqOpts(options), headers: studioHeaders });
      return { run: normalizeRun(unwrapObject(res, ["run", "data"]), "studio", agentId), surface: "studio" as const };
    });
  }

  private async waitForRun(
    initial: FleetRun,
    agentId: string,
    surface: "os" | "workspace" | "studio",
    options: FleetInvokeOptions
  ): Promise<FleetRun> {
    const pollIntervalMs = positiveFinite(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, "pollIntervalMs");
    const deadlineMs = Date.now() + (options.timeoutMs ?? this.timeoutMs);
    let latest = initial;

    while (!isSettledStatus(latest.status)) {
      if (options.signal?.aborted) {
        throw new FleetClientError(null, "aborted", "Fleet invoke wait was aborted.");
      }
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) {
        throw new FleetClientError(null, "timeout", `Timed out waiting for run ${latest.id} to settle (last status: ${latest.status}).`);
      }
      await abortableSleep(Math.min(pollIntervalMs, remaining), options.signal);
      if (options.signal?.aborted) {
        throw new FleetClientError(null, "aborted", "Fleet invoke wait was aborted.");
      }
      latest = await this.getRun(latest.id, surface === "os" ? agentId : undefined, {
        surface,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        timeoutMs: Math.max(1_000, deadlineMs - Date.now())
      });
    }
    return latest;
  }

  private async resolveWorkspaceMessageId(runId: string, step: number, options: FleetRequestOptions): Promise<string> {
    if (!Number.isInteger(step) || step < 0) {
      throw new FleetClientError(null, "invalid_request", `Invalid rewind step: ${String(step)}. Expected a non-negative integer or message id.`);
    }
    const res = await this.requestJson({ method: "GET", path: `/workspace/conversations/${seg(runId)}`, ...reqOpts(options) });
    const obj = isRecord(res) ? res : {};
    const conv = isRecord(obj.conversation) ? obj.conversation : obj;
    const rawItems = Array.isArray(conv.messages)
      ? conv.messages
      : Array.isArray(obj.messages)
        ? obj.messages
        : Array.isArray(conv.steps)
          ? conv.steps
          : Array.isArray(obj.steps)
            ? obj.steps
            : [];
    const items = rawItems.filter(isRecord);
    if (items.length === 0) {
      throw new FleetClientError(404, "not_found", `Run ${runId} has no messages or steps to rewind to.`);
    }
    const exact = items.find((item) => item.step === step || item.index === step || item.seq === step);
    const chosen = exact ?? (step === 0 ? items[0] : items[step - 1]);
    if (chosen === undefined) {
      throw new FleetClientError(400, "invalid_request", `Step ${step} is out of range for run ${runId} (available: 1..${items.length}).`);
    }
    const msgId = firstString(chosen, ["id", "messageId", "stepId"]);
    if (msgId === undefined) {
      throw new FleetClientError(null, "invalid_request", `Step ${step} in run ${runId} does not have an id.`);
    }
    return msgId;
  }

  private async resolveStudioCheckpointId(runId: string, step: number, options: FleetRequestOptions): Promise<string> {
    if (!Number.isInteger(step) || step < 0) {
      throw new FleetClientError(null, "invalid_request", `Invalid rewind step: ${String(step)}. Expected a non-negative integer or checkpoint id.`);
    }
    let items: Record<string, unknown>[] = [];
    try {
      const res = await this.requestJson({ method: "GET", path: `/studio/v1/runs/${seg(runId)}/checkpoints`, ...reqOpts(options) });
      const obj = isRecord(res) ? res : {};
      const list = Array.isArray(obj.checkpoints) ? obj.checkpoints : Array.isArray(obj.items) ? obj.items : Array.isArray(res) ? res : [];
      items = list.filter(isRecord);
    } catch (err) {
      if (!isFallbackError(err)) throw err;
      const runRes = await this.requestJson({ method: "GET", path: `/studio/v1/runs/${seg(runId)}`, ...reqOpts(options) });
      const obj = isRecord(runRes) ? runRes : {};
      const list = Array.isArray(obj.checkpoints) ? obj.checkpoints : Array.isArray(obj.steps) ? obj.steps : [];
      items = list.filter(isRecord);
    }
    if (items.length === 0) {
      throw new FleetClientError(404, "not_found", `Run ${runId} has no checkpoints to fork from.`);
    }
    const exact = items.find((item) => item.superstep === step || item.step === step);
    const chosen = exact ?? (step === 0 ? items[0] : items[step - 1]);
    if (chosen === undefined) {
      throw new FleetClientError(400, "invalid_request", `Step ${step} is out of range for run ${runId} (available: 1..${items.length}).`);
    }
    const cpId = firstString(chosen, ["checkpointId", "checkpoint_id", "id"]);
    if (cpId === undefined) {
      throw new FleetClientError(null, "invalid_request", `Checkpoint at step ${step} in run ${runId} has no id.`);
    }
    return cpId;
  }

  private createTriggersClient(): FleetTriggersClient {
    return {
      list: async (agentId, options = {}) => {
        const res = await this.requestJson({
          method: "GET",
          path: "/workspace/triggers",
          query: compactQuery({ agentId }),
          ...reqOpts(options)
        });
        return extractTriggerList(res);
      },
      create: async (input, options = {}) => {
        const body = typeof input === "string"
          ? { agentId: requireNonEmpty(input, "agentId") }
          : {
              agentId: requireNonEmpty(input?.agentId, "agentId"),
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.description !== undefined ? { description: input.description } : {}),
              ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
              ...(input.events !== undefined ? { events: input.events } : {}),
              ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
            };
        const res = await this.requestJson({ method: "POST", path: "/workspace/triggers", body, ...reqOpts(options) });
        return normalizeTrigger(unwrapObject(res, ["trigger", "data"]));
      },
      get: async (id, options = {}) => {
        const triggerId = requireNonEmpty(id, "triggerId");
        const res = await this.requestJson({ method: "GET", path: `/workspace/triggers/${seg(triggerId)}`, ...reqOpts(options) });
        return normalizeTrigger(unwrapObject(res, ["trigger", "data"]), triggerId);
      },
      fire: async (id, payload, options) => {
        const triggerId = requireNonEmpty(id, "triggerId");
        const secret = requireNonEmpty(options?.secret, "secret");
        const timestamp = options.timestamp !== undefined ? String(options.timestamp) : String(Math.floor(Date.now() / 1_000));
        const eventId = options.eventId ?? generateUuid();
        const rawBody = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
        const signature = await signWebhookV1(secret, timestamp, triggerId, eventId, rawBody);
        const fireHeaders: Record<string, string> = {
          ...sanitizeHeaders(options.headers),
          "content-type": "application/json",
          "x-omega-event-id": eventId,
          "x-omega-timestamp": timestamp,
          "x-omega-trigger-signature": signature
        };
        const fireOpts = {
          ...reqOpts(options),
          headers: fireHeaders,
          rawBody,
          extraSecrets: [secret],
          omitAuth: true
        };
        const res = await this.requestJson({
          method: "POST",
          path: `/workspace/triggers/${seg(triggerId)}/events`,
          ...fireOpts
        });
        return normalizeTriggerReceipt(unwrapObject(res, ["receipt", "data"]), triggerId, eventId);
      },
      receipts: async (id, options = {}) => {
        const triggerId = requireNonEmpty(id, "triggerId");
        const res = await this.requestJson({ method: "GET", path: `/workspace/triggers/${seg(triggerId)}/receipts`, ...reqOpts(options) });
        return extractTriggerReceiptList(res, triggerId);
      },
      rotate: async (id, options = {}) => {
        const triggerId = requireNonEmpty(id, "triggerId");
        const body: Record<string, unknown> = {
          ...(options.previousSecretGraceSeconds !== undefined
            ? { previousSecretGraceSeconds: options.previousSecretGraceSeconds }
            : {})
        };
        const res = await this.requestJson({ method: "POST", path: `/workspace/triggers/${seg(triggerId)}/rotate`, body, ...reqOpts(options) });
        const obj = unwrapObject(res, ["trigger", "rotation", "data"]);
        return {
          id: firstString(obj, ["id", "triggerId"]) ?? triggerId,
          ...optField("secret", firstString(obj, ["secret", "signingSecret"])),
          ...optField("rotatedAt", firstString(obj, ["rotatedAt", "updatedAt"])),
          ...optField("graceExpiresAt", firstString(obj, ["graceExpiresAt", "previousSecretExpiresAt"])),
          raw: obj
        };
      },
      deletePreviousSecret: async (id, options = {}) => {
        const triggerId = requireNonEmpty(id, "triggerId");
        const res = await this.requestJson({ method: "DELETE", path: `/workspace/triggers/${seg(triggerId)}/previous-secret`, ...reqOpts(options) });
        const obj = isRecord(res) ? res : {};
        return { deleted: typeof obj.deleted === "boolean" ? obj.deleted : true, id: stringOr(obj.id, triggerId), raw: obj };
      },
      delete: async (id, options = {}) => {
        const triggerId = requireNonEmpty(id, "triggerId");
        const res = await this.requestJson({ method: "DELETE", path: `/workspace/triggers/${seg(triggerId)}`, ...reqOpts(options) });
        const obj = isRecord(res) ? res : {};
        return { deleted: typeof obj.deleted === "boolean" ? obj.deleted : true, id: stringOr(obj.id, triggerId), raw: obj };
      }
    };
  }

  private createSchedulesClient(): FleetSchedulesClient {
    return {
      list: async (options = {}) => {
        const order = this.resolveSurfaceOrder(undefined, "workspace");
        return this.trySurfaces(order, async (surface) => {
          const path = surface === "studio" ? "/studio/v1/crons" : "/workspace/schedules";
          const res = await this.requestJson({ method: "GET", path, ...reqOpts(options) });
          return extractScheduleList(res);
        });
      },
      create: async (input, options = {}) => {
        if (!isRecord(input)) {
          throw new FleetClientError(null, "invalid_request", "Schedule create input must be an object.");
        }
        const idempotencyKey = resolveIdempotencyKey(options.idempotencyKey) ?? generateUuid();
        const order = this.resolveSurfaceOrder(undefined, "workspace");
        return this.trySurfaces(order, async (surface) => {
          if (surface === "studio") {
            const scheduleExpr = typeof input.cadence === "string"
              ? input.cadence
              : input.cadence?.kind === "cron"
                ? input.cadence.expr
                : String(input.cadence);
            const res = await this.requestJson({
              method: "POST",
              path: "/studio/v1/crons",
              body: {
                schedule: scheduleExpr,
                entry: input.entry ?? input.agentId,
                input: input.prompt,
                ...(input.timezone ? { timezone: input.timezone } : {}),
                ...(input.metadata ? { metadata: input.metadata } : {})
              },
              ...reqOpts(options),
              idempotencyKey
            });
            return normalizeSchedule(unwrapObject(res, ["cron", "schedule", "data"]));
          }
          const res = await this.requestJson({
            method: "POST",
            path: "/workspace/schedules",
            body: input,
            ...reqOpts(options),
            idempotencyKey
          });
          return normalizeSchedule(unwrapObject(res, ["schedule", "data"]));
        });
      },
      get: async (id, options = {}) => {
        const scheduleId = requireNonEmpty(id, "scheduleId");
        const order = this.resolveSurfaceOrder(undefined, "workspace");
        return this.trySurfaces(order, async (surface) => {
          const path = surface === "studio" ? `/studio/v1/crons/${seg(scheduleId)}` : `/workspace/schedules/${seg(scheduleId)}`;
          const res = await this.requestJson({ method: "GET", path, ...reqOpts(options) });
          const obj = isRecord(res) ? res : {};
          const schedule = normalizeSchedule(unwrapObject(obj, ["schedule", "cron", "data"]), scheduleId);
          const rawRuns = Array.isArray(obj.runs) ? obj.runs.filter(isRecord).map((r) => normalizeScheduleRun(r, scheduleId)) : undefined;
          return rawRuns !== undefined ? { ...schedule, runs: rawRuns } : schedule;
        });
      },
      update: async (id, patch, options = {}) => {
        const scheduleId = requireNonEmpty(id, "scheduleId");
        const order = this.resolveSurfaceOrder(undefined, "workspace");
        return this.trySurfaces(order, async (surface) => {
          const path = surface === "studio" ? `/studio/v1/crons/${seg(scheduleId)}` : `/workspace/schedules/${seg(scheduleId)}`;
          const res = await this.requestJson({ method: "PATCH", path, body: patch, ...reqOpts(options) });
          return normalizeSchedule(unwrapObject(res, ["schedule", "cron", "data"]), scheduleId);
        });
      },
      runNow: async (id, options = {}) => {
        const scheduleId = requireNonEmpty(id, "scheduleId");
        const idempotencyKey = resolveIdempotencyKey(options.idempotencyKey) ?? generateUuid();
        const order = this.resolveSurfaceOrder(undefined, "workspace");
        return this.trySurfaces(order, async (surface) => {
          const path = surface === "studio" ? `/studio/v1/crons/${seg(scheduleId)}/run` : `/workspace/schedules/${seg(scheduleId)}/run`;
          const res = await this.requestJson({
            method: "POST",
            path,
            body: { idempotencyKey },
            ...reqOpts(options),
            idempotencyKey
          });
          const obj = isRecord(res) ? res : {};
          const runObj = isRecord(obj.run) ? normalizeScheduleRun(obj.run, scheduleId) : undefined;
          const scheduleObj = isRecord(obj.schedule) ? normalizeSchedule(obj.schedule, scheduleId) : undefined;
          return {
            ...optField("schedule", scheduleObj),
            ...optField("run", runObj),
            ...optField("runId", runObj?.id ?? firstString(obj, ["runId", "run_id"])),
            ...optField("conversationId", runObj?.conversationId ?? firstString(obj, ["conversationId"])),
            ...optField("duplicate", typeof obj.duplicate === "boolean" ? obj.duplicate : undefined),
            raw: obj
          };
        });
      },
      delete: async (id, options = {}) => {
        const scheduleId = requireNonEmpty(id, "scheduleId");
        const order = this.resolveSurfaceOrder(undefined, "workspace");
        return this.trySurfaces(order, async (surface) => {
          const path = surface === "studio" ? `/studio/v1/crons/${seg(scheduleId)}` : `/workspace/schedules/${seg(scheduleId)}`;
          const res = await this.requestJson({ method: "DELETE", path, ...reqOpts(options) });
          const obj = isRecord(res) ? res : {};
          return { deleted: typeof obj.deleted === "boolean" ? obj.deleted : true, id: stringOr(obj.id, scheduleId), raw: obj };
        });
      }
    };
  }

  private createBudgetsClient(): FleetBudgetsClient {
    const getBudget = async (query: FleetBudgetQuery = {}, options: FleetRequestOptions = {}): Promise<FleetBudget> => {
      const res = await this.requestJson({
        method: "GET",
        path: "/workspace/cost-caps",
        query: compactQuery({ agentId: query.agentId, runId: query.runId, workspaceId: query.workspaceId }),
        ...reqOpts(options)
      });
      return normalizeBudget(unwrapObject(res, ["budget", "costCaps", "costCap", "data"]));
    };

    return {
      get: getBudget,
      set: async (patch, options = {}) => {
        if (!isRecord(patch)) {
          throw new FleetClientError(null, "invalid_request", "Budget patch must be an object.");
        }
        let body: Record<string, unknown> = patch;
        const isStructuredPatch = patch.schema === "omega-ee/cost-caps-patch/v1" || Array.isArray(patch.changes);
        if (isStructuredPatch) {
          const selection = isRecord(patch.selection)
            ? {
                agentId: typeof patch.selection.agentId === "string" ? patch.selection.agentId : null,
                runId: typeof patch.selection.runId === "string" ? patch.selection.runId : null
              }
            : {
                agentId: typeof patch.agentId === "string" ? patch.agentId : null,
                runId: typeof patch.runId === "string" ? patch.runId : null
              };
          let expectedRevision = typeof patch.expectedRevision === "string" ? patch.expectedRevision : undefined;
          if (expectedRevision === undefined) {
            const current = await getBudget(
              {
                ...(selection.agentId !== null ? { agentId: selection.agentId } : {}),
                ...(selection.runId !== null ? { runId: selection.runId } : {})
              },
              options
            );
            expectedRevision = current.revision ?? "";
          }
          body = {
            schema: "omega-ee/cost-caps-patch/v1",
            selection,
            expectedRevision,
            changes: Array.isArray(patch.changes) ? patch.changes : []
          };
        }

        try {
          const res = await this.requestJson({ method: "PATCH", path: "/workspace/cost-caps", body, ...reqOpts(options) });
          return normalizeBudget(unwrapObject(res, ["budget", "costCaps", "costCap", "data"]));
        } catch (err) {
          // If a live hosted server expects the structured cost-caps patch v1 contract and caller passed friendly USD fields,
          // read current caps + revision and map matching capIds automatically.
          if (
            !isStructuredPatch &&
            err instanceof FleetClientError &&
            (err.status === 400 || err.status === 422) &&
            (patch.dailyLimitUsd !== undefined || patch.monthlyLimitUsd !== undefined || patch.perRunLimitUsd !== undefined)
          ) {
            const agentId = typeof patch.agentId === "string" ? patch.agentId : null;
            const runId = typeof patch.runId === "string" ? patch.runId : null;
            const current = await getBudget(
              { ...(agentId !== null ? { agentId } : {}), ...(runId !== null ? { runId } : {}) },
              options
            );
            const changes = mapFriendlyBudgetToCapChanges(patch, current.caps ?? []);
            if (changes.length > 0 && current.revision !== undefined) {
              const res = await this.requestJson({
                method: "PATCH",
                path: "/workspace/cost-caps",
                body: {
                  schema: "omega-ee/cost-caps-patch/v1",
                  selection: { agentId, runId },
                  expectedRevision: current.revision,
                  changes
                },
                ...reqOpts(options)
              });
              return normalizeBudget(unwrapObject(res, ["budget", "costCaps", "costCap", "data"]));
            }
          }
          if (err instanceof FleetClientError && err.status === 405) {
            const res = await this.requestJson({ method: "PUT", path: "/workspace/cost-caps", body, ...reqOpts(options) });
            return normalizeBudget(unwrapObject(res, ["budget", "costCaps", "costCap", "data"]));
          }
          throw err;
        }
      }
    };
  }

  private pickPrimarySurface(surface?: FleetSurface): "os" | "workspace" | "studio" {
    if (surface !== undefined && surface !== "auto") return surface;
    if (this.mode === "console") return "os";
    if (this.mode === "workspace") return "workspace";
    if (this.mode === "studio") return "studio";
    return "os";
  }

  private resolveSurfaceOrder(
    requested: FleetSurface | undefined,
    autoPrimary: "os" | "workspace"
  ): readonly ("os" | "workspace" | "studio")[] {
    if (requested !== undefined && requested !== "auto") {
      return [requested];
    }
    if (this.mode === "console") return ["os", "workspace"];
    if (this.mode === "workspace") return ["workspace"];
    if (this.mode === "studio") return ["studio"];
    return autoPrimary === "os" ? ["os", "workspace", "studio"] : ["workspace", "os", "studio"];
  }

  private streamPathFor(surface: "os" | "workspace" | "studio", agent: string, runId: string): string {
    if (surface === "os") return `/os/agents/${seg(agent)}/runs/${seg(runId)}/events`;
    if (surface === "workspace") return `/workspace/conversations/${seg(runId)}/events`;
    return `/studio/v1/runs/${seg(runId)}/stream`;
  }

  private async trySurfaces<T>(
    surfaces: readonly ("os" | "workspace" | "studio")[],
    fn: (surface: "os" | "workspace" | "studio") => Promise<T>
  ): Promise<T> {
    let lastError: unknown;
    for (let i = 0; i < surfaces.length; i += 1) {
      const surface = surfaces[i]!;
      try {
        return await fn(surface);
      } catch (err) {
        lastError = err;
        const hasMore = i < surfaces.length - 1;
        if (hasMore && isFallbackError(err)) {
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  private buildUrl(path: string, query?: Record<string, string | number | boolean | undefined>): string {
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    const full = new URL(this.url + cleanPath);
    if (query !== undefined) {
      for (const [key, val] of Object.entries(query)) {
        if (val !== undefined) full.searchParams.set(key, String(val));
      }
    }
    return full.toString();
  }

  private async requestJson(init: InternalRequestInit): Promise<unknown> {
    const extraSecrets = init.extraSecrets ?? [];
    const idempotencyKey = resolveIdempotencyKey(init.idempotencyKey);
    const headers: Record<string, string> = {
      ...this.defaultHeaders,
      ...sanitizeHeaders(init.headers),
      accept: "application/json"
    };
    if (!init.omitAuth && this.token !== undefined && !hasHeaderCaseInsensitive(headers, "authorization")) {
      headers.authorization = `Bearer ${this.token}`;
    }
    if (idempotencyKey !== undefined) {
      headers["idempotency-key"] = idempotencyKey;
    }

    let payload: string | undefined;
    if (init.rawBody !== undefined) {
      payload = init.rawBody;
      if (!hasHeaderCaseInsensitive(headers, "content-type")) {
        headers["content-type"] = "application/json";
      }
    } else if (init.body !== undefined) {
      payload = JSON.stringify(init.body);
      if (!hasHeaderCaseInsensitive(headers, "content-type")) {
        headers["content-type"] = "application/json";
      }
    }

    const canRetry = init.method === "GET" || init.method === "HEAD" || idempotencyKey !== undefined;
    const maxRetries = canRetry ? nonNegativeInteger(init.maxRetries, this.maxRetries, "maxRetries") : 0;
    const timeoutMs = positiveFinite(init.timeoutMs, this.timeoutMs, "timeoutMs");
    const targetUrl = this.buildUrl(init.path, init.query);

    for (let attempt = 0; ; attempt += 1) {
      if (init.signal?.aborted) {
        throw new FleetClientError(null, "aborted", "Request was aborted.", undefined, { path: init.path });
      }
      const attemptController = new AbortController();
      const timer = setTimeout(() => attemptController.abort(new Error("timeout")), timeoutMs);
      const onOuterAbort = (): void => attemptController.abort(init.signal?.reason ?? new Error("aborted"));
      init.signal?.addEventListener("abort", onOuterAbort, { once: true });

      try {
        const response = await this.fetchImpl(targetUrl, {
          method: init.method,
          headers,
          redirect: "manual",
          signal: attemptController.signal,
          ...(payload !== undefined ? { body: payload } : {})
        });

        if (isRedirectResponse(response)) {
          throw new FleetClientError(
            response.status,
            "redirect_refused",
            "The server redirected the request; redirects are not followed.",
            undefined,
            { path: init.path }
          );
        }

        const text = await safeReadText(response);
        if (response.ok) {
          if (text.trim().length === 0) return {};
          try {
            return JSON.parse(text) as unknown;
          } catch {
            return { text };
          }
        }

        if (attempt < maxRetries && RETRYABLE_STATUSES.has(response.status)) {
          const delayMs = retryDelayMs(attempt, this.retryBaseDelayMs, response.headers.get("retry-after"));
          clearTimeout(timer);
          init.signal?.removeEventListener("abort", onOuterAbort);
          await abortableSleep(delayMs, init.signal);
          continue;
        }

        throw this.buildHttpError(response.status, text, init.path, extraSecrets);
      } catch (err) {
        clearTimeout(timer);
        init.signal?.removeEventListener("abort", onOuterAbort);

        if (err instanceof FleetClientError) throw err;
        if (init.signal?.aborted) {
          throw new FleetClientError(null, "aborted", "Request was aborted.", undefined, { path: init.path, cause: err });
        }
        const timedOut = attemptController.signal.aborted;
        if (attempt < maxRetries) {
          const delayMs = retryDelayMs(attempt, this.retryBaseDelayMs, null);
          await abortableSleep(delayMs, init.signal);
          continue;
        }
        if (timedOut) {
          throw new FleetClientError(null, "timeout", `Request to ${init.path} timed out after ${timeoutMs}ms.`, undefined, { path: init.path, cause: err });
        }
        throw this.wrapTransportError(err, init.path, extraSecrets);
      } finally {
        clearTimeout(timer);
        init.signal?.removeEventListener("abort", onOuterAbort);
      }
    }
  }

  private secretsToMask(extra: readonly string[]): string[] {
    const out: string[] = [];
    if (this.token !== undefined && this.token.length > 0) out.push(this.token);
    for (const item of extra) {
      if (item.length > 0) out.push(item);
    }
    return out;
  }

  private buildHttpError(status: number, rawText: string, path: string, extraSecrets: readonly string[]): FleetClientError {
    const secrets = this.secretsToMask(extraSecrets);
    let parsed: unknown;
    try {
      parsed = rawText.trim().length > 0 ? JSON.parse(rawText) : undefined;
    } catch {
      parsed = undefined;
    }

    const obj = isRecord(parsed) ? parsed : undefined;
    const nested = obj !== undefined && isRecord(obj.error) ? obj.error : undefined;
    const serverCode =
      firstString(nested ?? {}, ["code", "reason"]) ??
      firstString(obj ?? {}, ["code", "reason"]) ??
      (obj?.error === ROUTE_NOT_IN_MANIFEST_CODE ? ROUTE_NOT_IN_MANIFEST_CODE : undefined);
    const serverMessage =
      firstString(nested ?? {}, ["message", "detail"]) ??
      firstString(obj ?? {}, ["message", "detail"]) ??
      (typeof obj?.error === "string" ? obj.error : undefined) ??
      (rawText.trim().length > 0 ? rawText.trim().slice(0, 500) : undefined);

    const code = (serverCode !== undefined ? maskText(serverCode, secrets) : defaultCodeForStatus(status)) as FleetClientErrorCode;
    const message = maskText(serverMessage ?? `HTTP ${status} on ${path}`, secrets);
    const detailsSource = nested ?? obj;
    const details = detailsSource !== undefined ? (maskUnknown(detailsSource, secrets) as Record<string, unknown>) : undefined;
    return new FleetClientError(status, code, message, details, { path });
  }

  private wrapTransportError(err: unknown, path: string, extraSecrets: readonly string[]): FleetClientError {
    const secrets = this.secretsToMask(extraSecrets);
    const rawMsg = err instanceof Error ? err.message : String(err);
    return new FleetClientError(null, "network_error", maskText(`Network request to ${path} failed: ${rawMsg}`, secrets), undefined, {
      path,
      cause: err
    });
  }
}

/** Factory helper for creating a FleetClient. */
export function createFleetClient(options: FleetClientOptions = {}): FleetClient {
  return new FleetClient(options);
}

// ── Normalizers & Utilities ─────────────────────────────────────────────────────

function readProcessEnv(): Record<string, string | undefined> | undefined {
  return typeof process === "undefined" ? undefined : (process.env as Record<string, string | undefined> | undefined);
}

function normalizeBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    if (typeof raw !== "string" || raw.trim().length === 0) throw new TypeError("empty url");
    parsed = new URL(raw.trim());
  } catch {
    throw new FleetClientError(null, "invalid_url", "FleetClient requires a valid http:// or https:// base URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new FleetClientError(null, "invalid_url", "FleetClient URL must use http or https.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new FleetClientError(null, "invalid_url", "FleetClient URL must not embed credentials; pass apiKey or token instead.");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function positiveFinite(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new FleetClientError(null, "invalid_request", `${name} must be a finite positive number.`);
  }
  return value;
}

function nonNegativeFinite(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new FleetClientError(null, "invalid_request", `${name} must be a finite non-negative number.`);
  }
  return value;
}

function nonNegativeInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new FleetClientError(null, "invalid_request", `${name} must be a non-negative integer.`);
  }
  return value;
}

function requireNonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new FleetClientError(null, "invalid_request", `${label} must be a non-empty string.`);
  }
  return value.trim();
}

function sanitizeHeaders(headers?: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers === undefined) return out;
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

/** One URL path segment. "", "." and ".." are refused: the URL parser drops them, so the request would go to a parent route. */
function seg(value: string): string {
  if (value === "" || value === "." || value === "..") {
    throw new FleetClientError(null, "invalid_request", 'An id must not be empty, "." or "..".');
  }
  return encodeURIComponent(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRedirectResponse(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

const ROUTE_NOT_IN_MANIFEST_CODE = "route_not_in_manifest";

function isFallbackError(err: unknown): boolean {
  if (!(err instanceof FleetClientError) || err.status === null) return false;
  if (FALLBACK_STATUSES.has(err.status)) return true;
  return err.status === 403 && err.code === ROUTE_NOT_IN_MANIFEST_CODE;
}

function isSettledStatus(status: string): boolean {
  return SETTLED_RUN_STATUSES.has(status.toLowerCase());
}

function isNonNegativeIntString(value: string): boolean {
  return /^\d+$/.test(value.trim());
}

function compactQuery(record: Record<string, string | number | boolean | undefined>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function reqOpts(options?: FleetRequestOptions): Partial<InternalRequestInit> {
  if (options === undefined) return {};
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}

function resolveIdempotencyKey(value: string | boolean | undefined): string | undefined {
  if (value === undefined || value === false) return undefined;
  if (value === true) return generateUuid();
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new FleetClientError(null, "invalid_request", "idempotencyKey must be a non-empty string.");
  }
  return trimmed;
}

function generateUuid(): string {
  if (typeof globalThis.crypto !== "undefined") {
    if (typeof globalThis.crypto.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
    if (typeof globalThis.crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
      bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
      const hex = bytesToHex(bytes);
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  }
  throw new FleetClientError(
    null,
    "crypto_unavailable",
    "Web Crypto API is required to generate cryptographic identifiers.",
  );
}

function decodeTriggerSecretKey(secret: string): Uint8Array {
  if (secret.length > 0 && secret.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(secret)) {
    const out = new Uint8Array(secret.length / 2);
    for (let i = 0; i < secret.length; i += 2) {
      out[i / 2] = Number.parseInt(secret.slice(i, i + 2), 16);
    }
    return out;
  }
  return new TextEncoder().encode(secret);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return bytesToHex(new Uint8Array(digest));
}

async function signWebhookV1(
  secret: string,
  timestamp: string,
  triggerId: string,
  eventId: string,
  rawBody: string
): Promise<string> {
  const encoder = new TextEncoder();
  const bodyHashHex = await sha256Hex(encoder.encode(rawBody));
  const fields = ["signed-webhook-v1", timestamp, triggerId, eventId, bodyHashHex];
  const encodedFields = fields.map((v) => encoder.encode(v));
  const totalBytes = encodedFields.reduce((acc, buf) => acc + 4 + buf.byteLength, 0);
  const framed = new Uint8Array(totalBytes);
  const view = new DataView(framed.buffer);
  let offset = 0;
  for (const buf of encodedFields) {
    view.setUint32(offset, buf.byteLength, false);
    offset += 4;
    framed.set(buf, offset);
    offset += buf.byteLength;
  }
  const keyBytes = decodeTriggerSecretKey(secret);
  const keyCopy = new Uint8Array(keyBytes.byteLength);
  keyCopy.set(keyBytes);
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    keyCopy,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, framed);
  return bytesToHex(new Uint8Array(sig));
}

function retryDelayMs(attempt: number, baseMs: number, retryAfterHeader: string | null): number {
  if (retryAfterHeader !== null) {
    const secs = Number(retryAfterHeader);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.round(secs * 1_000));
    }
  }
  return Math.min(MAX_RETRY_DELAY_MS, baseMs * Math.pow(2, attempt));
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function defaultCodeForStatus(status: number): FleetClientErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 402) return "budget_exceeded";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "validation_error";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "invalid_request";
}

function secretVariants(secrets: readonly string[]): string[] {
  const set = new Set<string>();
  for (const s of secrets) {
    if (!s) continue;
    set.add(s);
    try {
      set.add(encodeURIComponent(s));
    } catch {
      // ignore encoding errors
    }
    try {
      const escaped = JSON.stringify(s).slice(1, -1);
      if (escaped) set.add(escaped);
    } catch {
      // ignore
    }
  }
  return [...set].sort((a, b) => b.length - a.length);
}

function maskText(text: string, secrets: readonly string[]): string {
  const variants = secretVariants(secrets);
  let out = text;
  for (const v of variants) {
    if (v.length > 0 && out.includes(v)) {
      out = out.split(v).join("[redacted]");
    }
  }
  return out;
}

function maskUnknown(value: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0) return value;
  if (typeof value === "string") return maskText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => maskUnknown(item, secrets));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[maskText(k, secrets)] = maskUnknown(v, secrets);
    }
    return out;
  }
  return value;
}

function unwrapObject(res: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(res)) return {};
  for (const key of keys) {
    const candidate = res[key];
    if (isRecord(candidate)) return candidate;
  }
  return res;
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

function stringOr<T>(value: unknown, fallback: T): string | T {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function extractArray(res: unknown, keys: readonly string[]): Record<string, unknown>[] {
  if (Array.isArray(res)) return res.filter(isRecord);
  if (isRecord(res)) {
    for (const key of keys) {
      const candidate = res[key];
      if (Array.isArray(candidate)) return candidate.filter(isRecord);
    }
  }
  return [];
}

function optField<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

function normalizeAgent(obj: Record<string, unknown>, surface: "os" | "workspace" | "studio", fallbackName?: string): FleetAgent {
  const name = firstString(obj, ["name", "slug", "label", "id"]) ?? fallbackName ?? "unknown";
  const id = firstString(obj, ["id", "agentId", "name", "slug"]) ?? name;
  const responsibilities = Array.isArray(obj.responsibilities)
    ? obj.responsibilities.filter((x): x is string => typeof x === "string")
    : undefined;
  return {
    id,
    name,
    ...optField("slug", firstString(obj, ["slug"])),
    status: firstString(obj, ["status", "state", "deploymentStatus"]) ?? "ready",
    ...optField("role", firstString(obj, ["role"])),
    ...optField("purpose", firstString(obj, ["purpose", "description"])),
    ...optField("responsibilities", responsibilities),
    ...optField("modelId", firstString(obj, ["modelId", "model"])),
    ...optField("markdown", typeof obj.markdown === "string" ? obj.markdown : undefined),
    ...optField("version", typeof obj.version === "number" || typeof obj.version === "string" ? obj.version : undefined),
    surface,
    ...optField("createdAt", firstString(obj, ["createdAt", "created_at"])),
    ...optField("updatedAt", firstString(obj, ["updatedAt", "updated_at"])),
    raw: obj
  };
}

function extractAgentList(res: unknown, surface: "os" | "workspace" | "studio"): FleetAgent[] {
  return extractArray(res, ["agents", "workforce", "items", "presets", "assistants", "entries"]).map((item) =>
    normalizeAgent(item, surface)
  );
}

function normalizeRun(
  obj: Record<string, unknown>,
  surface: "os" | "workspace" | "studio",
  fallbackAgent?: string,
  fallbackId?: string
): FleetRun {
  const id = firstString(obj, ["id", "runId", "run_id", "conversationId"]) ?? fallbackId ?? "";
  const rawMessages = Array.isArray(obj.messages) ? obj.messages.filter(isRecord) : undefined;
  const messages: FleetRunMessage[] | undefined = rawMessages?.map((m, idx) => ({
    id: firstString(m, ["id", "messageId"]) ?? `msg_${idx + 1}`,
    ...optField("role", firstString(m, ["role"])),
    ...(m.content !== undefined ? { content: m.content } : {}),
    ...optField("step", typeof m.step === "number" ? m.step : undefined),
    ...optField("createdAt", firstString(m, ["createdAt", "created_at"])),
    raw: m
  }));
  return {
    id,
    ...optField("agent", firstString(obj, ["agent", "agentName", "entryId", "entry"]) ?? fallbackAgent),
    ...optField("agentId", firstString(obj, ["agentId", "agent_id"])),
    status: firstString(obj, ["status", "state"]) ?? "running",
    ...optField("phase", firstString(obj, ["phase"])),
    ...optField("title", firstString(obj, ["title"])),
    ...(obj.output !== undefined ? { output: obj.output } : obj.result !== undefined ? { output: obj.result } : {}),
    ...(obj.error !== undefined ? { error: obj.error } : {}),
    ...optField("costUsd", numberOrUndefined(obj.costUsd)),
    ...optField("tokens", numberOrUndefined(obj.tokens)),
    ...optField("messages", messages),
    ...optField("steps", Array.isArray(obj.steps) ? obj.steps.filter(isRecord) : undefined),
    ...optField("checkpoints", Array.isArray(obj.checkpoints) ? obj.checkpoints.filter(isRecord) : undefined),
    surface,
    ...optField("createdAt", firstString(obj, ["createdAt", "created_at"])),
    ...optField("updatedAt", firstString(obj, ["updatedAt", "updated_at"])),
    raw: obj
  };
}

function extractRunList(res: unknown, surface: "os" | "workspace" | "studio", fallbackAgent?: string): FleetRun[] {
  return extractArray(res, ["runs", "conversations", "items"]).map((item) => normalizeRun(item, surface, fallbackAgent));
}

function extractLogList(res: unknown): FleetLogEntry[] {
  const list = extractArray(res, ["observations", "events", "logs", "steps", "items"]);
  return list.map((item) => ({
    ...optField("id", firstString(item, ["id", "eventId"])),
    ...optField("seq", typeof item.seq === "number" ? item.seq : undefined),
    type: firstString(item, ["type", "kind", "event"]) ?? "log",
    ...optField("level", firstString(item, ["level", "severity"])),
    ...optField("message", firstString(item, ["message", "summary", "text", "content"])),
    ...optField("timestamp", firstString(item, ["timestamp", "at", "createdAt", "created_at"])),
    data: item.data ?? item,
    raw: item
  }));
}

function normalizeForkResult(
  res: unknown,
  sourceRunId: string,
  upToMessageId: string | undefined,
  checkpointId: string | undefined
): FleetForkResult {
  const obj = isRecord(res) ? res : {};
  const inner = isRecord(obj.conversation) ? obj.conversation : isRecord(obj.run) ? obj.run : obj;
  const runId = firstString(inner, ["id", "runId", "conversationId"]) ?? firstString(obj, ["runId", "id", "conversationId"]) ?? "";
  const surface: "workspace" | "studio" = checkpointId !== undefined ? "studio" : "workspace";
  return {
    runId,
    sourceRunId,
    ...(surface === "workspace" ? { conversationId: runId } : {}),
    ...optField("upToMessageId", upToMessageId),
    ...optField("checkpointId", checkpointId),
    ...optField("status", firstString(inner, ["status"])),
    run: normalizeRun(inner, surface, undefined, runId),
    raw: obj
  };
}

function extractApprovalList(res: unknown): FleetApproval[] {
  return extractArray(res, ["approvals", "items"]).map((item) => ({
    id: firstString(item, ["id", "approvalId"]) ?? "",
    ...optField("runId", firstString(item, ["runId", "run_id"])),
    ...optField("conversationId", firstString(item, ["conversationId", "conversation_id"])),
    ...optField("agentId", firstString(item, ["agentId", "agent"])),
    status: firstString(item, ["status", "state"]) ?? "pending",
    ...optField("tool", firstString(item, ["tool", "toolName"])),
    ...optField("title", firstString(item, ["title", "summary"])),
    ...optField("reason", firstString(item, ["reason"])),
    ...optField("arguments", isRecord(item.arguments) ? item.arguments : undefined),
    ...optField("requestedAt", firstString(item, ["requestedAt", "createdAt"])),
    ...optField("decidedAt", firstString(item, ["decidedAt", "resolvedAt"])),
    raw: item
  }));
}

function normalizeApprovalDecision(
  res: unknown,
  approvalId: string,
  decision: "approve" | "deny",
  reason?: string
): FleetApprovalDecision {
  const obj = isRecord(res) ? res : {};
  return {
    approvalId: firstString(obj, ["approvalId", "id"]) ?? approvalId,
    decision: obj.decision === "approve" || obj.decision === "deny" ? obj.decision : decision,
    ...optField("status", firstString(obj, ["status"])),
    ...optField("duplicate", typeof obj.duplicate === "boolean" ? obj.duplicate : undefined),
    ...optField("at", firstString(obj, ["at", "decidedAt"])),
    ...optField("reason", reason ?? firstString(obj, ["reason"])),
    raw: obj
  };
}

function normalizeTrigger(obj: Record<string, unknown>, fallbackId?: string): FleetTrigger {
  return {
    id: firstString(obj, ["id", "triggerId"]) ?? fallbackId ?? "",
    ...optField("agentId", firstString(obj, ["agentId", "agent"])),
    ...optField("name", firstString(obj, ["name"])),
    ...optField("url", firstString(obj, ["url", "webhookUrl"])),
    ...optField("webhookUrl", firstString(obj, ["webhookUrl", "url"])),
    ...optField("secret", firstString(obj, ["secret", "signingSecret"])),
    ...optField("enabled", typeof obj.enabled === "boolean" ? obj.enabled : undefined),
    ...optField("createdAt", firstString(obj, ["createdAt"])),
    ...optField("updatedAt", firstString(obj, ["updatedAt"])),
    raw: obj
  };
}

function extractTriggerList(res: unknown): FleetTrigger[] {
  return extractArray(res, ["triggers", "items"]).map((item) => normalizeTrigger(item));
}

function normalizeTriggerReceipt(obj: Record<string, unknown>, triggerId: string, fallbackEventId?: string): FleetTriggerReceipt {
  return {
    ...optField("id", firstString(obj, ["id", "receiptId"])),
    triggerId: firstString(obj, ["triggerId"]) ?? triggerId,
    ...optField("eventId", firstString(obj, ["eventId"]) ?? fallbackEventId),
    ...optField("runId", firstString(obj, ["runId", "run_id"])),
    ...optField("conversationId", firstString(obj, ["conversationId"])),
    status: firstString(obj, ["status"]) ?? "accepted",
    ...optField("duplicate", typeof obj.duplicate === "boolean" ? obj.duplicate : undefined),
    ...optField("receivedAt", firstString(obj, ["receivedAt", "createdAt", "at"])),
    raw: obj
  };
}

function extractTriggerReceiptList(res: unknown, triggerId: string): FleetTriggerReceipt[] {
  return extractArray(res, ["receipts", "deliveries", "items"]).map((item) => normalizeTriggerReceipt(item, triggerId));
}

function normalizeSchedule(obj: Record<string, unknown>, fallbackId?: string): FleetSchedule {
  return {
    id: firstString(obj, ["id", "scheduleId", "cronId"]) ?? fallbackId ?? "",
    ...optField("title", firstString(obj, ["title", "name"])),
    ...optField("prompt", firstString(obj, ["prompt"])),
    ...optField("agentId", firstString(obj, ["agentId", "entry"])),
    ...(obj.cadence !== undefined
      ? { cadence: obj.cadence as FleetScheduleCadence | string }
      : typeof obj.schedule === "string"
        ? { cadence: obj.schedule }
        : {}),
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : typeof obj.paused === "boolean" ? !obj.paused : true,
    ...optField("nextRunAt", firstString(obj, ["nextRunAt"])),
    ...optField("lastRunAt", firstString(obj, ["lastRunAt"])),
    ...optField("lastRunStatus", firstString(obj, ["lastRunStatus"])),
    ...optField("runCount", typeof obj.runCount === "number" ? obj.runCount : undefined),
    ...optField("createdAt", firstString(obj, ["createdAt"])),
    ...optField("updatedAt", firstString(obj, ["updatedAt"])),
    raw: obj
  };
}

function extractScheduleList(res: unknown): FleetSchedule[] {
  return extractArray(res, ["schedules", "crons", "items"]).map((item) => normalizeSchedule(item));
}

function normalizeScheduleRun(obj: Record<string, unknown>, scheduleId: string): FleetScheduleRun {
  return {
    id: firstString(obj, ["id", "runId"]) ?? "",
    scheduleId: firstString(obj, ["scheduleId"]) ?? scheduleId,
    status: firstString(obj, ["status"]) ?? "fired",
    ...optField("firedAt", firstString(obj, ["firedAt", "createdAt"])),
    ...optField("conversationId", firstString(obj, ["conversationId"])),
    ...optField("runId", firstString(obj, ["runId", "id"])),
    raw: obj
  };
}

function mapFriendlyBudgetToCapChanges(
  patch: FleetBudgetPatch,
  caps: readonly FleetBudgetCap[]
): FleetBudgetCapChange[] {
  const changes: FleetBudgetCapChange[] = [];
  const toMicros = (usd: number | null): number | null => (usd === null ? null : Math.max(0, Math.round(usd * 1_000_000)));
  const pickCap = (needles: readonly string[]): string | undefined => {
    for (const cap of caps) {
      const hay = `${cap.capId} ${cap.label ?? ""} ${cap.scope ?? ""}`.toLowerCase();
      if (needles.some((n) => hay.includes(n))) return cap.capId;
    }
    return undefined;
  };
  if (patch.dailyLimitUsd !== undefined) {
    const capId = pickCap(["daily", "day"]) ?? "daily";
    changes.push({ capId, limit: toMicros(patch.dailyLimitUsd) });
  }
  if (patch.monthlyLimitUsd !== undefined) {
    const capId = pickCap(["monthly", "month"]) ?? "monthly";
    changes.push({ capId, limit: toMicros(patch.monthlyLimitUsd) });
  }
  if (patch.perRunLimitUsd !== undefined) {
    const capId = pickCap(["run", "per_run", "per-run"]) ?? "per_run";
    changes.push({ capId, limit: toMicros(patch.perRunLimitUsd) });
  }
  return changes;
}

function normalizeBudget(obj: Record<string, unknown>): FleetBudget {
  const rawCaps = Array.isArray(obj.caps) ? obj.caps.filter(isRecord) : undefined;
  const caps: FleetBudgetCap[] | undefined = rawCaps?.map((c) => {
    const limit = c.limit === null ? null : numberOrUndefined(c.limit);
    const spentMicros = numberOrUndefined(c.spent ?? c.spentMicros ?? c.used);
    return {
      capId: firstString(c, ["capId", "id"]) ?? "",
      ...optField("label", firstString(c, ["label", "name"])),
      ...optField("scope", firstString(c, ["scope"])),
      ...(limit !== undefined ? { limit, limitUsd: limit === null ? null : limit / 1_000_000 } : {}),
      ...(spentMicros !== undefined ? { spentMicros, spentUsd: spentMicros / 1_000_000 } : {}),
      raw: c
    };
  });
  return {
    ...optField("revision", firstString(obj, ["revision", "expectedRevision"])),
    ...optField("caps", caps),
    ...(obj.dailyLimitUsd === null || typeof obj.dailyLimitUsd === "number" ? { dailyLimitUsd: obj.dailyLimitUsd } : {}),
    ...(obj.monthlyLimitUsd === null || typeof obj.monthlyLimitUsd === "number" ? { monthlyLimitUsd: obj.monthlyLimitUsd } : {}),
    ...(obj.perRunLimitUsd === null || typeof obj.perRunLimitUsd === "number" ? { perRunLimitUsd: obj.perRunLimitUsd } : {}),
    ...optField("spentTodayUsd", numberOrUndefined(obj.spentTodayUsd)),
    ...optField("spentMonthUsd", numberOrUndefined(obj.spentMonthUsd)),
    ...optField("hardStop", typeof obj.hardStop === "boolean" ? obj.hardStop : undefined),
    ...optField("alertThresholdPct", numberOrUndefined(obj.alertThresholdPct)),
    ...optField("agentId", firstString(obj, ["agentId"])),
    ...optField("runId", firstString(obj, ["runId"])),
    ...optField("updatedAt", firstString(obj, ["updatedAt"])),
    raw: obj
  };
}

function parseStreamFrame(frame: ParsedSseFrame, runId: string, agent: string): FleetStreamEvent {
  let parsed: unknown = frame.data;
  try {
    parsed = JSON.parse(frame.data) as unknown;
  } catch {
    parsed = frame.data;
  }
  const obj = isRecord(parsed) ? parsed : undefined;
  const eventType = firstString(obj ?? {}, ["type", "event"]) ?? frame.event;
  const status = firstString(obj ?? {}, ["status"]);
  const text =
    firstString(obj ?? {}, ["delta", "text", "content", "token", "message"]) ??
    (typeof parsed === "string" ? parsed : undefined);
  const terminal =
    TERMINAL_STREAM_EVENTS.has(frame.event.toLowerCase()) ||
    TERMINAL_STREAM_EVENTS.has(eventType.toLowerCase()) ||
    (status !== undefined && isSettledStatus(status) && (eventType.includes("done") || eventType.includes("complete") || eventType.includes("end") || eventType.includes("status") || eventType.includes("error")));

  return {
    ...optField("id", frame.id),
    event: frame.event,
    type: eventType,
    runId: firstString(obj ?? {}, ["runId", "conversationId"]) ?? runId,
    agent,
    data: parsed,
    ...optField("text", text),
    ...optField("status", status),
    terminal,
    ...optField("timestamp", firstString(obj ?? {}, ["timestamp", "at"]))
  };
}

function synthesizeAgentMarkdown(input: FleetWorkforceAgentCreateInput, responsibilities: readonly string[]): string {
  const lines = [
    "---",
    `name: ${input.name}`,
    ...(input.role ? [`role: ${input.role}`] : []),
    ...(input.modelId ? [`model: ${input.modelId}`] : []),
    "---",
    "",
    `# ${input.name}`,
    "",
    input.purpose ?? "",
    ...(responsibilities.length > 0 ? ["", "## Responsibilities", ...responsibilities.map((r) => `- ${r}`)] : [])
  ];
  return lines.join("\n").trim() + "\n";
}
