/**
 * MCP process supervisor (W3-03 — "MCP servers as supervised processes").
 *
 * PURE state machine — no I/O, no spawn, no timers of its own. It observes the outcomes of the
 * events the caller already performs (a bridge attempt = a real stdio spawn + probe; a call-time
 * transport error = a live child that stopped responding) and derives one deterministic per-server
 * lifecycle: `starting → ready`, `ready → degraded` on a failure, `degraded → restarting` on the
 * next attempt, and `→ dead` when a 3-strike circuit breaker opens. The clock is the ONLY injected
 * impurity, so the whole loop is unit-testable with a fake `now`.
 *
 * The supervisor never spawns anything: the core `McpStdioClient` owns the actual child, and the
 * bridge owns the spawn attempt. This module owns the VERDICT — "do not retry for 60s" — that the
 * bridge reads (`canRetry`) to gate reconnects and the model reads (`tooling_status`) to stop retry
 * loops, plus the lifecycle the `/processes` panel renders per server.
 */

/** The protocol tag stamped on the supervision block of the tooling-status receipt. */
export const MCP_SUPERVISOR_PROTOCOL = "omega-mcp-supervisor/v1" as const;

/**
 * The five real lifecycle states of a supervised MCP server.
 * - `starting`   — a first spawn/probe attempt is in flight (no outcome yet).
 * - `ready`      — the last attempt bridged tools; the server is answering.
 * - `degraded`   — a failure occurred but the breaker has not tripped; a backed-off retry is due.
 * - `restarting` — a retry attempt (after ≥1 failure) is in flight.
 * - `dead`       — the circuit breaker is open after N consecutive strikes; retries are refused
 *                  until the cooldown elapses.
 */
export type McpLifecycleState = "starting" | "ready" | "degraded" | "restarting" | "dead";

/** Restart-with-backoff + circuit-breaker policy. All durations in milliseconds. */
export interface McpSupervisorPolicy {
  /** Consecutive failures that trip the breaker (→ `dead`). */
  readonly maxStrikes: number;
  /** First retry delay; doubles per consecutive failure up to `backoffCapMs`. */
  readonly backoffBaseMs: number;
  /** Ceiling on the exponential backoff delay. */
  readonly backoffCapMs: number;
  /** How long the breaker stays open (retries refused) after it trips. */
  readonly breakerCooldownMs: number;
}

export const DEFAULT_MCP_SUPERVISOR_POLICY: McpSupervisorPolicy = {
  maxStrikes: 3,
  backoffBaseMs: 1_000,
  backoffCapMs: 30_000,
  breakerCooldownMs: 60_000,
};

/** The minimal sink the bridge writes to at every spawn attempt (decoupled from the class). */
export interface McpSupervisorSink {
  /** A spawn/probe attempt is starting (called before the bridge connects). */
  observeAttempt(name: string): void;
  /** The attempt bridged `toolCount` tools — the server is ready. */
  observeReady(name: string, toolCount: number): void;
  /** The attempt failed to connect/probe (a bridge-time failure). */
  observeFailure(name: string, error?: string): void;
  /** A call-time transport error from a live server (mid-session death), counted as a strike. */
  observeRuntimeFailure(name: string, error?: string): void;
  /** Whether a (re)connect attempt is permitted now — false while the breaker's cooldown holds. */
  canRetry(name: string): boolean;
}

/** A per-server lifecycle snapshot for the `/processes` panel. */
export interface McpServerLifecycle {
  readonly name: string;
  readonly state: McpLifecycleState;
  readonly consecutiveFailures: number;
  readonly restarts: number;
  readonly breakerOpen: boolean;
  /** Epoch ms the next retry becomes permitted (only when a retry is scheduled). */
  readonly nextRetryAt?: number;
  /** Whole seconds until a retry is permitted from `now` (0 once the cooldown has elapsed). */
  readonly retryAfterSeconds?: number;
  readonly lastError?: string;
  readonly toolCount?: number;
}

/** The breaker verdict the model reads via `tooling_status`. */
export interface McpBreakerVerdict {
  readonly name: string;
  readonly state: McpLifecycleState;
  readonly breakerOpen: boolean;
  readonly consecutiveFailures: number;
  readonly restarts: number;
  readonly retryAfterSeconds?: number;
  readonly lastError?: string;
  /** A plain-English instruction, e.g. "circuit breaker open — do not retry for 57s". */
  readonly guidance: string;
}

interface ServerState {
  name: string;
  state: McpLifecycleState;
  consecutiveFailures: number;
  attempts: number;
  breakerOpen: boolean;
  // Mutable internal fields are reset to undefined on transitions, so they explicitly admit it
  // (the public `McpServerLifecycle`/`McpBreakerVerdict` shapes stay strict-optional).
  nextRetryAt: number | undefined;
  lastError: string | undefined;
  toolCount: number | undefined;
  everReady: boolean;
}

const key = (name: string): string => name.trim().toLowerCase();

function clip(error: string | undefined): string | undefined {
  if (error === undefined) return undefined;
  const one = error.replace(/\s+/gu, " ").trim();
  return one.length > 140 ? `${one.slice(0, 137)}…` : one;
}

/** Exponential backoff for the Nth consecutive failure, capped. Pure and deterministic. */
export function mcpBackoffDelayMs(
  failures: number,
  policy: McpSupervisorPolicy = DEFAULT_MCP_SUPERVISOR_POLICY,
): number {
  if (failures <= 0) return 0;
  const raw = policy.backoffBaseMs * 2 ** (failures - 1);
  return Math.min(policy.backoffCapMs, raw);
}

/** Whole seconds until `nextRetryAt`, never negative. */
function secondsUntil(nextRetryAt: number | undefined, now: number): number | undefined {
  if (nextRetryAt === undefined) return undefined;
  return Math.max(0, Math.ceil((nextRetryAt - now) / 1000));
}

/** Build the plain-English verdict guidance for one server. Pure. */
export function mcpBreakerGuidance(input: {
  readonly state: McpLifecycleState;
  readonly consecutiveFailures: number;
  readonly retryAfterSeconds?: number;
  readonly toolCount?: number;
  readonly lastError?: string;
}): string {
  const retry = input.retryAfterSeconds ?? 0;
  const errTail = input.lastError !== undefined && input.lastError.length > 0 ? ` — last error: ${input.lastError}` : "";
  switch (input.state) {
    case "ready":
      return input.toolCount !== undefined
        ? `ready — ${input.toolCount} tool${input.toolCount === 1 ? "" : "s"} bridged`
        : "ready";
    case "starting":
      return "starting — awaiting first response from the server";
    case "restarting":
      return `restarting — retry attempt in flight after ${input.consecutiveFailures} failure${input.consecutiveFailures === 1 ? "" : "s"}`;
    case "degraded":
      return `degraded after ${input.consecutiveFailures} consecutive failure${input.consecutiveFailures === 1 ? "" : "s"} — retry in ${retry}s${errTail}`;
    case "dead":
      return retry > 0
        ? `circuit breaker open — do not retry for ${retry}s (${input.consecutiveFailures} consecutive failures)${errTail}`
        : `circuit breaker cooldown elapsed — one retry permitted (${input.consecutiveFailures} prior failures)${errTail}`;
  }
}

/**
 * A live map of supervised MCP servers. The class is a thin stateful holder over pure transitions;
 * the clock is injected so tests drive backoff/cooldown deterministically.
 */
export class McpProcessSupervisor implements McpSupervisorSink {
  private readonly servers = new Map<string, ServerState>();
  private readonly policy: McpSupervisorPolicy;
  private readonly now: () => number;

  constructor(options: { readonly policy?: McpSupervisorPolicy; readonly now?: () => number } = {}) {
    this.policy = options.policy ?? DEFAULT_MCP_SUPERVISOR_POLICY;
    this.now = options.now ?? (() => Date.now());
  }

  private ensure(name: string): ServerState {
    const k = key(name);
    let s = this.servers.get(k);
    if (s === undefined) {
      s = { name, state: "starting", consecutiveFailures: 0, attempts: 0, breakerOpen: false, nextRetryAt: undefined, lastError: undefined, toolCount: undefined, everReady: false };
      this.servers.set(k, s);
    } else {
      s.name = name;
    }
    return s;
  }

  observeAttempt(name: string): void {
    const s = this.ensure(name);
    s.attempts += 1;
    // A retry after a prior failure is a restart; a clean first/again attempt is a start. Either way
    // an attempt is proceeding, so any open breaker is treated as half-open (this trial decides it).
    s.state = s.consecutiveFailures > 0 ? "restarting" : "starting";
    s.breakerOpen = false;
    s.nextRetryAt = undefined;
  }

  observeReady(name: string, toolCount: number): void {
    const s = this.ensure(name);
    if (s.attempts === 0) s.attempts = 1;
    s.state = "ready";
    s.consecutiveFailures = 0;
    s.breakerOpen = false;
    s.nextRetryAt = undefined;
    s.lastError = undefined;
    s.toolCount = toolCount;
    s.everReady = true;
  }

  observeFailure(name: string, error?: string): void {
    this.recordFailure(this.ensure(name), error);
  }

  observeRuntimeFailure(name: string, error?: string): void {
    // A live server that fails a call is a real strike, but it is not a spawn attempt — so it does
    // not bump the attempt/restart counter. Everything else (backoff, breaker) is identical.
    this.recordFailure(this.ensure(name), error);
  }

  private recordFailure(s: ServerState, error?: string): void {
    const now = this.now();
    s.consecutiveFailures += 1;
    const clipped = clip(error);
    if (clipped !== undefined) s.lastError = clipped;
    if (s.consecutiveFailures >= this.policy.maxStrikes) {
      s.state = "dead";
      s.breakerOpen = true;
      s.nextRetryAt = now + this.policy.breakerCooldownMs;
    } else {
      s.state = "degraded";
      s.breakerOpen = false;
      s.nextRetryAt = now + mcpBackoffDelayMs(s.consecutiveFailures, this.policy);
    }
  }

  canRetry(name: string): boolean {
    const s = this.servers.get(key(name));
    if (s === undefined || s.nextRetryAt === undefined) return true;
    return this.now() >= s.nextRetryAt;
  }

  /** The current lifecycle for one server, or undefined if never observed. */
  lifecycle(name: string): McpServerLifecycle | undefined {
    const s = this.servers.get(key(name));
    return s === undefined ? undefined : this.toLifecycle(s);
  }

  /** Every tracked server's lifecycle, sorted by name for deterministic rendering. */
  lifecycles(): McpServerLifecycle[] {
    return [...this.servers.values()]
      .map((s) => this.toLifecycle(s))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The breaker verdict for one server, or undefined if never observed. */
  verdict(name: string): McpBreakerVerdict | undefined {
    const s = this.servers.get(key(name));
    return s === undefined ? undefined : this.toVerdict(s);
  }

  /** Every tracked server's verdict, sorted by name. */
  verdicts(): McpBreakerVerdict[] {
    return [...this.servers.values()]
      .map((s) => this.toVerdict(s))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Forget one server (a forced manual reconnect) or all (test reset). */
  reset(name?: string): void {
    if (name === undefined) this.servers.clear();
    else this.servers.delete(key(name));
  }

  private toLifecycle(s: ServerState): McpServerLifecycle {
    const now = this.now();
    const retryAfterSeconds = secondsUntil(s.nextRetryAt, now);
    return {
      name: s.name,
      state: s.state,
      consecutiveFailures: s.consecutiveFailures,
      restarts: Math.max(0, s.attempts - 1),
      breakerOpen: s.breakerOpen,
      ...(s.nextRetryAt !== undefined ? { nextRetryAt: s.nextRetryAt } : {}),
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      ...(s.lastError !== undefined ? { lastError: s.lastError } : {}),
      ...(s.toolCount !== undefined ? { toolCount: s.toolCount } : {}),
    };
  }

  private toVerdict(s: ServerState): McpBreakerVerdict {
    const now = this.now();
    const retryAfterSeconds = secondsUntil(s.nextRetryAt, now);
    return {
      name: s.name,
      state: s.state,
      breakerOpen: s.breakerOpen,
      consecutiveFailures: s.consecutiveFailures,
      restarts: Math.max(0, s.attempts - 1),
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      ...(s.lastError !== undefined ? { lastError: s.lastError } : {}),
      guidance: mcpBreakerGuidance({
        state: s.state,
        consecutiveFailures: s.consecutiveFailures,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        ...(s.toolCount !== undefined ? { toolCount: s.toolCount } : {}),
        ...(s.lastError !== undefined ? { lastError: s.lastError } : {}),
      }),
    };
  }
}

/**
 * Seed a supervisor from a batch of bridge outcomes (the startup diagnostics). Each diagnostic is
 * one real spawn attempt: `imported` → ready, anything else → failure. Used once for the startup
 * bridge, which runs inside the tool runtime without a supervisor in scope.
 */
export function ingestMcpBridgeOutcomes(
  sink: McpSupervisorSink,
  diagnostics: readonly {
    readonly name: string;
    readonly status: string;
    readonly toolCount: number;
    readonly error?: string;
    readonly connecting?: true;
  }[],
): void {
  for (const d of diagnostics) {
    sink.observeAttempt(d.name);
    if (d.connecting === true) continue; // still starting: neither ready nor a strike
    if (d.status === "imported") sink.observeReady(d.name, d.toolCount);
    else sink.observeFailure(d.name, d.error);
  }
}
