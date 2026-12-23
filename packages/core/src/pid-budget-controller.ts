/**
 * pid-budget-controller.ts — CLTH v3.4 Closed-Loop PID Compute, Headless Autonomous Policy,
 * Adaptive Stall-Recovery, Incremental Verification Checkpoints, and Pre-STOP Final Verification.
 *
 * Grounded in classical feedback control theory (Astrom & Murray 2008) and modern frontier
 * reasoning-model runtime economics:
 *   - Headless Autonomous Tool Policy (Empirical Law 4 Closure):
 *       * Identifies non-interactive autonomous sessions so the runtime completely omits
 *         interactive confirmation/planning tools (`omega_plan_action`, `ask_user`, etc.)
 *         from model-visible tool schemas and enables parallel mutating tool batches.
 *   - Exact PID Token-Budget Allocation (P + I + D):
 *       * Proportional (P): smoothly paces per-turn output ceiling across explore -> converge -> wrapup
 *         phases (explicit `deadlineAtMs` or autonomous reference horizon, zero benchmark metadata).
 *       * Integral (I): tracks accumulated unproductive reasoning tokens across stalled/error turns
 *         and dampens rumination toward concrete execution.
 *       * Derivative (D): detects instantaneous reasoning spikes (> 28K tokens) and dampens the next
 *         turn while preserving anti-choke full headroom (`baseCap`) on `finish_reason="length"`.
 *       * Complexity-Adaptive Allocation: protects full headroom for genuinely hard reasoning steps
 *         that yield forward progress while keeping trivial fast-progress tasks lean and loop-free.
 *   - Adaptive Failure-Signature Stall-Recovery:
 *       * Tracks repeated normalized failure signatures (and consecutive non-progress error streaks)
 *         and emits a bounded, KV-cache-prefix-safe append-only stall-recovery directive with cooldown.
 *   - Incremental Verification Checkpoints & Final End-to-End Verification Before STOP:
 *       * Tracks unverified mutation/progress streaks, emits at most 2 lightweight mid-run
 *         verification checkpoints, and requires at most 1 bounded final end-to-end verification
 *         check against acceptance criteria before concluding after unverified edits.
 *   - KV-Cache Prefix Safe: NEVER mutates system prompts or prior transcript messages; all advisories
 *     are strictly append-only suffixes with strict per-run emission caps.
 */

export interface PidBudgetControllerOptions {
  /** Base maximum output tokens per turn during normal exploration/execution. Default 65,536. */
  readonly baseMaxOutputTokens?: number;
  /** Minimum floor for dynamic maxOutputTokens tightening so tool calls are never starved. Default 0.75 * baseMaxOutputTokens (49,152). */
  readonly minMaxOutputTokens?: number;
  /** When true, omits per-turn `maxOutputTokens` clamping entirely (e.g. `OMEGA_MAX_OUTPUT_TOKENS=off`). Default false. */
  readonly disableOutputTokenCap?: boolean;
  /** Optional explicit wall-clock deadline (epoch ms). When absent, autonomous pacing horizons apply. */
  readonly deadlineAtMs?: number;
  /** Run start timestamp (epoch ms). Default `Date.now()`. */
  readonly startedAtMs?: number;
  /** Autonomous soft convergence wall-time horizon in ms when no deadline is provided. Default 1_800_000 (30 min). */
  readonly autonomousConvergenceMs?: number;
  /** Autonomous wrap-up wall-time horizon in ms when no deadline is provided. Default 2_700_000 (45 min). */
  readonly autonomousWrapupMs?: number;
  /** Autonomous turn threshold for convergence pacing. Default 64. */
  readonly autonomousConvergenceTurns?: number;
  /** Autonomous turn threshold for wrap-up pacing. Default 96. */
  readonly autonomousWrapupTurns?: number;
  /** Soft mid-horizon wall-time ms to nudge an unverified headless run to run its first smoke check. Default 600_000 (10 min). Set 0 to disable. */
  readonly earlyUnverifiedCheckpointMs?: number;
  /** Consecutive forward-progress turns before prompting an incremental verification checkpoint. Default 8. */
  readonly verificationCheckpointInterval?: number;
  /** Consecutive non-progress/error turns before emitting stall-recovery advisory. Default 3. */
  readonly stallStreakThreshold?: number;
  /**
   * True when executing in a non-interactive headless autonomous session: omits interactive
   * confirmation/planning tools from model schemas, permits parallel mutating tool calls,
   * and enables bounded final end-to-end verification before STOP.
   * Defaults to `true` when `deadlineAtMs` is omitted, `false` when an explicit `deadlineAtMs` is supplied.
   */
  readonly headlessAutonomous?: boolean;
  /**
   * Emit a one-shot Turn-0 autonomous execution pacing advisory when running without an explicit
   * interactive deadline, preventing headless runs from stalling waiting for human approval.
   * Defaults to `headlessAutonomous`.
   */
  readonly autonomousExecutionAdvisory?: boolean;
  /**
   * Hard cap on pre-STOP final end-to-end verification continuations per run so verification
   * never loops infinitely. Clamped to `[0, 2]`. Default `1`.
   */
  readonly maxFinalVerificationChecks?: number;
}

export type PidBudgetPhase = "explore" | "converge" | "wrapup";

export type PidAdvisoryKind =
  | "autonomous_execution"
  | "truncation_break"
  | "stall_recovery"
  | "incremental_checkpoint"
  | "final_verification"
  | "convergence"
  | "wrapup";

export interface PidTurnObservation {
  readonly turn: number;
  readonly nowMs?: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly hadError: boolean;
  readonly madeProgress: boolean;
  /** True when the turn hit `finish_reason="length"` / `"max_tokens"` output truncation. */
  readonly truncated?: boolean;
  /** Optional normalized failure signature (e.g., error class + command family) for stall-recovery. */
  readonly failureSignature?: string;
  /** Optional command/tool family label for diagnostics. */
  readonly commandFamily?: string;
  /** True when this turn completed an explicit passing verification check (resets unverified edit state). */
  readonly verifiedCheckpoint?: boolean;
  /** True when this turn mutated workspace files or ran a state-changing command. */
  readonly mutatedWorkspace?: boolean;
}

export interface PidControlTelemetry {
  readonly proportionalTerm: number;
  readonly integralTerm: number;
  readonly derivativeTerm: number;
  readonly complexityTier: "lean" | "standard" | "deep";
  readonly consecutiveStallTurns: number;
  readonly progressTurnsSinceCheckpoint: number;
  readonly verifiedCheckpoints: number;
}

export interface PidTurnDecision {
  readonly phase: PidBudgetPhase;
  /** Recommended per-turn `maxOutputTokens` ceiling, or `undefined` when output clamping is disabled. */
  readonly maxOutputTokens?: number;
  /** Optional append-only suffix advisory emitted strictly under per-run caps. */
  readonly advisory?: string;
  /** Structured tag identifying the advisory reason when `advisory` is present. */
  readonly advisoryKind?: PidAdvisoryKind;
  /** Continuous PID and CLTH v3.4.1 state telemetry. */
  readonly pidTelemetry?: PidControlTelemetry;
}

export interface PidBudgetTelemetrySnapshot {
  readonly turnsObserved: number;
  readonly productiveTurns: number;
  readonly errorTurns: number;
  readonly totalOutputTokens: number;
  readonly totalReasoningTokens: number;
  readonly emaReasoningTokens: number;
  readonly unproductiveReasoningIntegral: number;
  readonly consecutiveStallTurns: number;
  readonly repeatedSignatureHits: number;
  readonly verifiedCheckpoints: number;
  readonly stallRecoveriesSent: number;
  readonly checkpointAdvisoriesSent: number;
  readonly finalVerificationChecksSent: number;
  readonly mutatedSinceLastVerification: boolean;
}

const DEFAULT_BASE_MAX_OUTPUT_TOKENS = 65_536;
const DEFAULT_AUTONOMOUS_CONVERGENCE_MS = 1_800_000;
const DEFAULT_AUTONOMOUS_WRAPUP_MS = 2_700_000;
const DEFAULT_AUTONOMOUS_CONVERGENCE_TURNS = 64;
const DEFAULT_AUTONOMOUS_WRAPUP_TURNS = 96;
const DEFAULT_EARLY_UNVERIFIED_CHECKPOINT_MS = 600_000;
const DEFAULT_VERIFICATION_CHECKPOINT_INTERVAL = 8;
const DEFAULT_STALL_STREAK_THRESHOLD = 3;
const REASONING_SPIKE_THRESHOLD = 28_000;
const UNPRODUCTIVE_REASONING_INTEGRAL_CAP = 72_000;
const MAX_STALL_RECOVERIES_PER_RUN = 3;
const MAX_CHECKPOINT_ADVISORIES_PER_RUN = 2;
const STALL_ADVISORY_COOLDOWN_TURNS = 4;

function parsePositiveIntEnv(value: string | undefined): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Resolve general-purpose `PidBudgetControllerOptions` from environment variables so explicit
 * caller ceilings (`OMEGA_MAX_OUTPUT_TOKENS`) and autonomous pacing horizons
 * (`OMEGA_AUTONOMOUS_CONVERGENCE_MS`, `OMEGA_AUTONOMOUS_WRAPUP_MS`,
 * `OMEGA_AUTONOMOUS_CONVERGENCE_TURNS`, `OMEGA_AUTONOMOUS_WRAPUP_TURNS`) are honored cleanly
 * without hard-clamping frontier models or prematurely wrapping up long-horizon tasks.
 */
export function resolvePidBudgetControllerOptionsFromEnv(
  env: Readonly<Record<string, string | undefined>> = {},
  overrides: PidBudgetControllerOptions = {}
): PidBudgetControllerOptions {
  const rawMaxOut = env.OMEGA_MAX_OUTPUT_TOKENS?.trim();
  let envBaseMax: number | undefined;
  let envMinMax: number | undefined;
  let envDisableCap = false;
  if (rawMaxOut) {
    const lower = rawMaxOut.toLowerCase();
    if (lower === "off" || lower === "none" || lower === "0") {
      envDisableCap = true;
    } else {
      const parsed = parsePositiveIntEnv(rawMaxOut);
      if (parsed !== undefined) {
        envBaseMax = parsed;
        envMinMax = Math.max(2_048, Math.round(parsed * 0.75));
      }
    }
  }
  const envConvMs = parsePositiveIntEnv(env.OMEGA_AUTONOMOUS_CONVERGENCE_MS);
  const envWrapMs = parsePositiveIntEnv(env.OMEGA_AUTONOMOUS_WRAPUP_MS);
  const envConvTurns = parsePositiveIntEnv(env.OMEGA_AUTONOMOUS_CONVERGENCE_TURNS);
  const envWrapTurns = parsePositiveIntEnv(env.OMEGA_AUTONOMOUS_WRAPUP_TURNS);
  const rawEarlyCk = env.OMEGA_EARLY_UNVERIFIED_CHECKPOINT_MS?.trim().toLowerCase();
  const envEarlyCkMs = rawEarlyCk === "0" || rawEarlyCk === "off" || rawEarlyCk === "none"
    ? 0
    : parsePositiveIntEnv(env.OMEGA_EARLY_UNVERIFIED_CHECKPOINT_MS);
  const envWallBudgetMs = parsePositiveIntEnv(env.OMEGA_WALL_BUDGET_MS);
  const baseStartedAtMs = overrides.startedAtMs ?? Date.now();
  const scaledConvMs = envConvMs ?? (envWallBudgetMs !== undefined ? Math.max(30_000, Math.round(envWallBudgetMs * 0.65)) : undefined);
  const scaledWrapMs = envWrapMs ?? (envWallBudgetMs !== undefined ? Math.max(60_000, Math.round(envWallBudgetMs * 0.85)) : undefined);
  const scaledEarlyCkMs = envEarlyCkMs ?? (envWallBudgetMs !== undefined ? Math.max(60_000, Math.round(envWallBudgetMs * 0.35)) : undefined);

  return {
    ...(envBaseMax !== undefined ? { baseMaxOutputTokens: envBaseMax } : {}),
    ...(envMinMax !== undefined ? { minMaxOutputTokens: envMinMax } : {}),
    ...(envDisableCap ? { disableOutputTokenCap: true } : {}),
    ...(envWallBudgetMs !== undefined ? { startedAtMs: baseStartedAtMs, deadlineAtMs: baseStartedAtMs + envWallBudgetMs, headlessAutonomous: true } : {}),
    ...(scaledConvMs !== undefined ? { autonomousConvergenceMs: scaledConvMs } : {}),
    ...(scaledWrapMs !== undefined ? { autonomousWrapupMs: scaledWrapMs } : {}),
    ...(envConvTurns !== undefined ? { autonomousConvergenceTurns: envConvTurns } : {}),
    ...(envWrapTurns !== undefined ? { autonomousWrapupTurns: envWrapTurns } : {}),
    ...(scaledEarlyCkMs !== undefined ? { earlyUnverifiedCheckpointMs: scaledEarlyCkMs } : {}),
    ...overrides
  };
}

function normalizeFailureSignature(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .toLowerCase()
    .replace(/\b0x[0-9a-f]+\b/gu, "<hex>")
    .replace(/\b\d+\b/gu, "<n>")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 140) : undefined;
}

export class PidBudgetController {
  private readonly baseCap: number;
  private readonly minCap: number;
  private readonly disableOutputTokenCap: boolean;
  /** Whether the caller chose the output cap. The built-in one is left out on a route that refuses capped requests. */
  private readonly outputCapChosen: boolean;
  private readonly spikeThreshold: number;
  private readonly unproductiveIntegralCap: number;
  private readonly startedAtMs: number;
  private readonly deadlineAtMs: number | undefined;
  private readonly autonomousConvergenceMs: number;
  private readonly autonomousWrapupMs: number;
  private readonly autonomousConvergenceTurns: number;
  private readonly autonomousWrapupTurns: number;
  private readonly earlyUnverifiedCheckpointMs: number;
  private readonly verificationCheckpointInterval: number;
  private readonly stallStreakThreshold: number;
  private readonly headlessAutonomous: boolean;
  private readonly autonomousExecutionAdvisoryEnabled: boolean;
  private readonly maxFinalVerificationChecks: number;

  private unproductiveReasoningIntegral = 0;
  private lastCallSpiked = false;
  private consecutiveTruncations = 0;
  private truncationAdvisoryPending = false;
  private autonomousExecutionAdvisorySent = false;
  private earlyUnverifiedCheckpointSent = false;
  private convergenceAdvisorySent = false;
  private wrapupAdvisorySent = false;

  // CLTH v3.4 Adaptive Stall-Recovery, Incremental Checkpoint, Final Verification & Exact PID state
  private turnsObserved = 0;
  private productiveTurns = 0;
  private errorTurns = 0;
  private totalOutputTokens = 0;
  private totalReasoningTokens = 0;
  private emaReasoningTokens = 0;
  private lastReasoningTokens = 0;
  private prevReasoningTokens = 0;
  private consecutiveStallTurns = 0;
  private progressTurnsSinceCheckpoint = 0;
  private verifiedCheckpoints = 0;
  private hasMutations = false;
  private mutatedSinceLastVerification = false;
  private finalVerificationChecksSent = 0;
  private readonly failureSignatureCounts = new Map<string, number>();
  private repeatedSignatureHits = 0;
  private pendingStallSignature: string | undefined;
  private stallAdvisoryPending = false;
  private stallRecoveriesSent = 0;
  private lastStallAdvisoryTurn = -10;
  private checkpointAdvisoriesSent = 0;

  constructor(options: PidBudgetControllerOptions = {}) {
    this.baseCap = Math.max(2_048, Math.floor(options.baseMaxOutputTokens ?? DEFAULT_BASE_MAX_OUTPUT_TOKENS));
    const defaultMinCap = Math.max(2_048, Math.round(this.baseCap * 0.75));
    this.minCap = Math.min(this.baseCap, Math.max(2_048, Math.floor(options.minMaxOutputTokens ?? defaultMinCap)));
    this.disableOutputTokenCap = options.disableOutputTokenCap === true;
    this.outputCapChosen = options.baseMaxOutputTokens !== undefined;
    this.spikeThreshold = Math.max(REASONING_SPIKE_THRESHOLD, Math.round(this.baseCap * 0.85));
    this.unproductiveIntegralCap = Math.max(UNPRODUCTIVE_REASONING_INTEGRAL_CAP, Math.round(this.baseCap * 2.2));
    this.startedAtMs = options.startedAtMs ?? Date.now();
    this.deadlineAtMs = options.deadlineAtMs;
    this.autonomousConvergenceMs = Math.max(30_000, Math.floor(options.autonomousConvergenceMs ?? DEFAULT_AUTONOMOUS_CONVERGENCE_MS));
    this.autonomousWrapupMs = Math.max(this.autonomousConvergenceMs + 30_000, Math.floor(options.autonomousWrapupMs ?? DEFAULT_AUTONOMOUS_WRAPUP_MS));
    this.autonomousConvergenceTurns = Math.max(8, Math.floor(options.autonomousConvergenceTurns ?? DEFAULT_AUTONOMOUS_CONVERGENCE_TURNS));
    this.autonomousWrapupTurns = Math.max(this.autonomousConvergenceTurns + 4, Math.floor(options.autonomousWrapupTurns ?? DEFAULT_AUTONOMOUS_WRAPUP_TURNS));
    this.earlyUnverifiedCheckpointMs = options.earlyUnverifiedCheckpointMs === 0
      ? 0
      : Math.max(60_000, Math.floor(options.earlyUnverifiedCheckpointMs ?? DEFAULT_EARLY_UNVERIFIED_CHECKPOINT_MS));
    this.verificationCheckpointInterval = Math.max(
      3,
      Math.floor(options.verificationCheckpointInterval ?? DEFAULT_VERIFICATION_CHECKPOINT_INTERVAL)
    );
    this.stallStreakThreshold = Math.max(
      2,
      Math.floor(options.stallStreakThreshold ?? DEFAULT_STALL_STREAK_THRESHOLD)
    );
    this.headlessAutonomous = options.headlessAutonomous ?? (options.deadlineAtMs === undefined);
    this.autonomousExecutionAdvisoryEnabled =
      options.autonomousExecutionAdvisory ?? this.headlessAutonomous;
    this.maxFinalVerificationChecks = Math.min(
      2,
      Math.max(0, Math.floor(options.maxFinalVerificationChecks ?? 1))
    );
  }

  /** True when running in non-interactive headless autonomous mode (omits confirmation tools, allows parallel mutations). */
  isHeadlessAutonomousMode(): boolean {
    return this.headlessAutonomous;
  }

  /** True when workspace mutations occurred after the most recent passing verification check. */
  hasUnverifiedMutations(): boolean {
    return this.hasMutations && this.mutatedSinceLastVerification;
  }

  /** Remaining wall-clock budget in milliseconds when an explicit deadline is active. */
  remainingDeadlineMs(nowMs: number = Date.now()): number | undefined {
    if (this.deadlineAtMs === undefined) return undefined;
    return Math.max(0, this.deadlineAtMs - nowMs);
  }

  /**
   * True when remaining wall-clock budget safely permits a bounded post-stop verification nudge
   * (prevents trapping near-deadline runs in verification loops that exhaust their session limit).
   */
  hasSufficientDeadlineForFinalVerification(nowMs: number = Date.now()): boolean {
    if (this.deadlineAtMs === undefined || this.deadlineAtMs <= this.startedAtMs) return true;
    const totalMs = this.deadlineAtMs - this.startedAtMs;
    const reserveMs = Math.min(90_000, Math.max(30_000, Math.round(totalMs * 0.15)));
    return this.deadlineAtMs - nowMs >= reserveMs;
  }

  /**
   * True when remaining wall-clock time is inside the final graceful-shutdown cushion so the runtime
   * can flush final summary output cleanly instead of being hard-killed mid-turn by an external runner.
   */
  shouldForceGracefulConclude(nowMs: number = Date.now()): boolean {
    if (this.deadlineAtMs === undefined || this.deadlineAtMs <= this.startedAtMs) return false;
    const totalMs = this.deadlineAtMs - this.startedAtMs;
    const reserveMs = Math.min(45_000, Math.max(15_000, Math.round(totalMs * 0.05)));
    return this.deadlineAtMs - nowMs <= reserveMs;
  }

  /** True when the runtime should request one bounded final end-to-end verification before STOP. */
  shouldRequestFinalVerification(): boolean {
    return (
      this.headlessAutonomous &&
      this.hasMutations &&
      this.mutatedSinceLastVerification &&
      this.finalVerificationChecksSent < this.maxFinalVerificationChecks
    );
  }

  /** Mark final verification as already satisfied by an external pre-finish verifier to prevent double-prompting. */
  markFinalVerificationCompleted(): void {
    this.finalVerificationChecksSent = Math.max(this.finalVerificationChecksSent, this.maxFinalVerificationChecks);
  }

  /**
   * Consume one bounded pre-STOP final end-to-end verification prompt (strictly capped per run).
   * Returns `undefined` when no unverified mutations remain or the per-run cap has been reached.
   */
  consumeFinalVerificationPrompt(_turn: number): string | undefined {
    if (!this.shouldRequestFinalVerification()) return undefined;
    this.finalVerificationChecksSent += 1;
    return (
      "[CLTH v3.4 FINAL VERIFICATION] Before concluding, run one concrete end-to-end verification check against EVERY acceptance criterion in the user's request after your latest edit: " +
      "(1) Execute a real command verifying exact output paths, file types/formats, permissions, exit codes, numerical/functional outputs, and edge cases (do not rely on memory or pre-edit checks). " +
      "(2) Confirm any required background server, daemon, or VM is running in a detached session (`setsid`) so teardown cleanup cannot terminate it and responds on its live port/socket, and confirm no unrelated workspace files were accidentally altered. " +
      "If any check fails, fix and re-verify before concluding; once verified, present your concise final answer."
    );
  }

  /**
   * Explicitly record an incremental verification checkpoint outcome (resets unverified edit streak).
   */
  recordVerificationCheckpoint(_turn: number, passed: boolean): void {
    this.progressTurnsSinceCheckpoint = 0;
    if (passed) {
      this.verifiedCheckpoints += 1;
      this.mutatedSinceLastVerification = false;
      this.consecutiveStallTurns = 0;
      this.unproductiveReasoningIntegral = Math.floor(this.unproductiveReasoningIntegral * 0.4);
    }
  }

  snapshot(): PidBudgetTelemetrySnapshot {
    return {
      turnsObserved: this.turnsObserved,
      productiveTurns: this.productiveTurns,
      errorTurns: this.errorTurns,
      totalOutputTokens: this.totalOutputTokens,
      totalReasoningTokens: this.totalReasoningTokens,
      emaReasoningTokens: Math.round(this.emaReasoningTokens),
      unproductiveReasoningIntegral: this.unproductiveReasoningIntegral,
      consecutiveStallTurns: this.consecutiveStallTurns,
      repeatedSignatureHits: this.repeatedSignatureHits,
      verifiedCheckpoints: this.verifiedCheckpoints,
      stallRecoveriesSent: this.stallRecoveriesSent,
      checkpointAdvisoriesSent: this.checkpointAdvisoriesSent,
      finalVerificationChecksSent: this.finalVerificationChecksSent,
      mutatedSinceLastVerification: this.mutatedSinceLastVerification
    };
  }

  observeTurn(observation: PidTurnObservation): void {
    const outTok = Math.max(0, observation.outputTokens);
    const reasoning = Math.max(0, observation.reasoningTokens ?? Math.floor(outTok * 0.75));
    const truncated = observation.truncated === true;

    this.turnsObserved += 1;
    this.totalOutputTokens += outTok;
    this.totalReasoningTokens += reasoning;
    this.prevReasoningTokens = this.lastReasoningTokens;
    this.lastReasoningTokens = reasoning;
    this.emaReasoningTokens = this.turnsObserved === 1
      ? reasoning
      : 0.35 * reasoning + 0.65 * this.emaReasoningTokens;

    this.lastCallSpiked = !truncated && (reasoning >= this.spikeThreshold || outTok >= this.spikeThreshold);
    if (truncated) {
      this.consecutiveTruncations += 1;
      this.truncationAdvisoryPending = true;
    } else {
      this.consecutiveTruncations = 0;
    }

    if (observation.hadError) {
      this.errorTurns += 1;
    }

    const sig = normalizeFailureSignature(
      observation.failureSignature ?? (observation.hadError && observation.commandFamily ? `${observation.commandFamily}:error` : undefined)
    );

    if (observation.mutatedWorkspace === true) {
      this.hasMutations = true;
      this.mutatedSinceLastVerification = true;
    }

    if (truncated || observation.hadError || !observation.madeProgress) {
      this.consecutiveStallTurns += 1;
      this.unproductiveReasoningIntegral = Math.min(
        this.unproductiveIntegralCap * 2,
        this.unproductiveReasoningIntegral + reasoning
      );

      let repeatedSig = false;
      if (sig !== undefined) {
        const prev = this.failureSignatureCounts.get(sig) ?? 0;
        const next = prev + 1;
        this.failureSignatureCounts.set(sig, next);
        if (next >= 2) {
          repeatedSig = true;
          this.repeatedSignatureHits += 1;
          this.pendingStallSignature = sig;
        }
      }

      if (
        !truncated &&
        this.stallRecoveriesSent < MAX_STALL_RECOVERIES_PER_RUN &&
        observation.turn - this.lastStallAdvisoryTurn >= STALL_ADVISORY_COOLDOWN_TURNS &&
        (repeatedSig || this.consecutiveStallTurns >= this.stallStreakThreshold)
      ) {
        this.stallAdvisoryPending = true;
      }
      // A read-only passing verification command (`madeProgress: false`, `hadError: false`, `verifiedCheckpoint: true`)
      // still satisfies post-mutation verification cleanly without counting as a stall.
      if (!truncated && !observation.hadError && observation.verifiedCheckpoint === true) {
        this.recordVerificationCheckpoint(observation.turn, true);
        this.stallAdvisoryPending = false;
      }
    } else {
      this.productiveTurns += 1;
      this.consecutiveStallTurns = 0;
      this.pendingStallSignature = undefined;
      // Decay integral smoothly on verified forward progress.
      this.unproductiveReasoningIntegral = Math.floor(this.unproductiveReasoningIntegral * 0.5);
      if (observation.mutatedWorkspace !== false && observation.verifiedCheckpoint !== true) {
        this.hasMutations = true;
        this.mutatedSinceLastVerification = true;
      }
      if (observation.verifiedCheckpoint === true) {
        this.recordVerificationCheckpoint(observation.turn, true);
      } else {
        this.progressTurnsSinceCheckpoint += 1;
      }
    }
  }

  private classifyComplexityTier(): "lean" | "standard" | "deep" {
    if (this.turnsObserved >= 3 && this.errorTurns === 0 && this.emaReasoningTokens < 3_500 && this.productiveTurns >= 2) {
      return "lean";
    }
    if (this.emaReasoningTokens >= 12_000 || this.turnsObserved >= 14 || this.errorTurns >= 3) {
      return "deep";
    }
    return "standard";
  }

  /**
   * Compute the CLTH v3.3 PID-paced output token ceiling and optional append-only suffix advisory for `turn`.
   */
  planTurn(turn: number, nowMs: number = Date.now()): PidTurnDecision {
    const elapsedMs = Math.max(0, nowMs - this.startedAtMs);
    let phase: PidBudgetPhase = "explore";
    let progressFraction = 0;

    if (this.deadlineAtMs !== undefined && this.deadlineAtMs > this.startedAtMs) {
      const totalMs = this.deadlineAtMs - this.startedAtMs;
      progressFraction = Math.min(1, elapsedMs / totalMs);
      if (progressFraction >= 0.75 || turn >= this.autonomousWrapupTurns) {
        phase = "wrapup";
      } else if (progressFraction >= 0.50 || turn >= this.autonomousConvergenceTurns) {
        phase = "converge";
      }
    } else {
      progressFraction = Math.min(1, Math.max(elapsedMs / this.autonomousWrapupMs, turn / this.autonomousWrapupTurns));
      if (elapsedMs >= this.autonomousWrapupMs || turn >= this.autonomousWrapupTurns) {
        phase = "wrapup";
      } else if (elapsedMs >= this.autonomousConvergenceMs || turn >= this.autonomousConvergenceTurns) {
        phase = "converge";
      }
    }

    const complexityTier = this.classifyComplexityTier();

    // Continuous normalized PID control terms for telemetry & exact allocation:
    const proportionalTerm = Number(progressFraction.toFixed(4));
    const integralTerm = Number(
      Math.min(1, this.unproductiveReasoningIntegral / this.unproductiveIntegralCap).toFixed(4)
    );
    const derivativeDelta = Math.max(0, this.lastReasoningTokens - this.prevReasoningTokens);
    const derivativeTerm = Number(Math.min(1, derivativeDelta / this.spikeThreshold).toFixed(4));

    // Proportional scaling by phase: preserve a safe baseCap -> 0.875x -> 0.75x window so frontier
    // thinking models keep headroom to finish reasoning and emit tool calls without truncation loops.
    let cap = this.baseCap;
    if (phase === "converge") {
      cap = Math.round(this.baseCap * 0.875);
    } else if (phase === "wrapup") {
      cap = Math.round(this.baseCap * 0.75);
    } else if (complexityTier === "lean") {
      // Trivial / smooth-progress tasks get a clean crisp ceiling (0.875x) so the model does not
      // over-ruminate on solved steps while staying well above minCap.
      cap = Math.round(this.baseCap * 0.875);
    }

    // Integral dampening when accumulated unproductive reasoning is high or active stall streak persists.
    if (
      this.unproductiveReasoningIntegral >= this.unproductiveIntegralCap ||
      this.consecutiveStallTurns >= this.stallStreakThreshold
    ) {
      cap = Math.min(cap, Math.round(this.baseCap * 0.75));
    }

    // Derivative dampening immediately after a single-call reasoning spike.
    if (this.lastCallSpiked) {
      cap = Math.min(cap, Math.round(this.baseCap * 0.75));
    }

    // Anti-choke truncation recovery: never shrink maxOutputTokens below baseCap after
    // finish_reason="length" (shrinking starves thinking models into a positive-feedback
    // truncation loop); keep full baseCap headroom and rely on the action-first suffix advisory.
    if (this.consecutiveTruncations >= 1) {
      cap = this.baseCap;
    }

    const maxOutputTokens = this.disableOutputTokenCap
      ? undefined
      : Math.max(this.minCap, Math.min(this.baseCap, cap));

    let advisory: string | undefined;
    let advisoryKind: PidAdvisoryKind | undefined;

    if (this.truncationAdvisoryPending) {
      this.truncationAdvisoryPending = false;
      advisoryKind = "truncation_break";
      advisory =
        "[BUDGET PACING — BREAK REASONING LOOP] Multiple consecutive turns hit output truncation while thinking without completing a tool call. " +
        "Stop exhaustive mental simulation: keep internal reasoning brief (<15 lines) and IMMEDIATELY run a small concrete tool call (write a minimal script/edit or run a quick test) to verify incrementally.";
    } else if (turn === 0 && this.autonomousExecutionAdvisoryEnabled && !this.autonomousExecutionAdvisorySent) {
      this.autonomousExecutionAdvisorySent = true;
      advisoryKind = "autonomous_execution";
      advisory =
        "[CLTH v3.4 AUTONOMOUS EXECUTION] Non-interactive autonomous session with all required workspace tools pre-approved. " +
        "Execute concrete shell and file tools directly (batch independent tool calls in parallel when helpful), " +
        "launch any background server or daemon that must persist after exit in a detached session (`setsid <cmd> </dev/null >/tmp/svc.log 2>&1 &`) so session teardown does not kill it, " +
        "verify deliverables end-to-end after your final edit (exact paths, types/formats, live endpoints, numerical checks, and untouched unrelated files), " +
        "and never pause waiting for user confirmation.";
    } else if (this.stallAdvisoryPending) {
      this.stallAdvisoryPending = false;
      this.stallRecoveriesSent += 1;
      this.lastStallAdvisoryTurn = turn;
      advisoryKind = "stall_recovery";
      const sigHint = this.pendingStallSignature
        ? ` Repeated failure signature: "${this.pendingStallSignature}".`
        : "";
      advisory =
        `[BUDGET PACING — STALL RECOVERY] Detected ${this.consecutiveStallTurns} consecutive stalled/failing turns.${sigHint} ` +
        "Stop repeating the same hypothesis. Inspect the minimal failing root cause (exact error, inputs, file state), pivot to an orthogonal strategy or roll back to the last clean state, and verify with one targeted command.";
    } else if (phase === "wrapup" && !this.wrapupAdvisorySent) {
      this.wrapupAdvisorySent = true;
      this.convergenceAdvisorySent = true;
      advisoryKind = "wrapup";
      advisory =
        `[BUDGET PACING — WRAP-UP] This run has been active for ${Math.round(elapsedMs / 1000)}s (${turn} turns). ` +
        "Avoid speculative rewrites. Finalize remaining spec requirements, run one clean end-to-end verification check proving deliverables work, and conclude concisely.";
    } else if (phase === "converge" && !this.convergenceAdvisorySent) {
      this.convergenceAdvisorySent = true;
      advisoryKind = "convergence";
      advisory =
        `[BUDGET PACING — CONVERGENCE] This run has reached ${Math.round(elapsedMs / 1000)}s (${turn} turns). ` +
        "Keep reasoning concise, batch independent shell/file checks together, and focus directly on closing any remaining acceptance requirements.";
    } else if (
      this.headlessAutonomous &&
      phase === "explore" &&
      this.earlyUnverifiedCheckpointMs > 0 &&
      !this.earlyUnverifiedCheckpointSent &&
      elapsedMs >= this.earlyUnverifiedCheckpointMs &&
      this.verifiedCheckpoints === 0 &&
      this.turnsObserved >= 8 &&
      this.checkpointAdvisoriesSent < MAX_CHECKPOINT_ADVISORIES_PER_RUN
    ) {
      this.earlyUnverifiedCheckpointSent = true;
      this.progressTurnsSinceCheckpoint = 0;
      this.checkpointAdvisoriesSent += 1;
      advisoryKind = "incremental_checkpoint";
      advisory =
        `[BUDGET PACING — INCREMENTAL CHECKPOINT] This run has reached ${Math.round(elapsedMs / 1000)}s (${turn} turns) with no passing verification checkpoint yet. ` +
        "Pause deep exploration, build or run one concrete end-to-end smoke check right now, persist working artifacts cleanly, and verify your progress incrementally.";
    } else if (
      this.progressTurnsSinceCheckpoint >= this.verificationCheckpointInterval &&
      this.checkpointAdvisoriesSent < MAX_CHECKPOINT_ADVISORIES_PER_RUN
    ) {
      this.progressTurnsSinceCheckpoint = 0;
      this.checkpointAdvisoriesSent += 1;
      advisoryKind = "incremental_checkpoint";
      advisory =
        `[BUDGET PACING — INCREMENTAL CHECKPOINT] You have completed ${this.verificationCheckpointInterval} consecutive mutating turns without an intermediate verification check. ` +
        "Run one fast, non-destructive verification command right now against the core spec requirement before making further edits, and keep any temporary scratch files clean.";
    }

    return {
      phase,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(advisory !== undefined && advisoryKind !== undefined ? { advisory, advisoryKind } : {}),
      pidTelemetry: {
        proportionalTerm,
        integralTerm,
        derivativeTerm,
        complexityTier,
        consecutiveStallTurns: this.consecutiveStallTurns,
        progressTurnsSinceCheckpoint: this.progressTurnsSinceCheckpoint,
        verifiedCheckpoints: this.verifiedCheckpoints
      }
    };
  }
}
