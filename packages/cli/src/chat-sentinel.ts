/**
 * `chat-sentinel` — the pure, legible SELF-AWARENESS engine for `omega chat`.
 *
 * This is the detection core of the "chat > Hermes" differentiator. Where an
 * ambient self-improving agent hides its self-correction, Omega makes the agent's
 * predicament VISIBLE and VERIFIABLE: the chat turn loop feeds the sentinel one
 * `ChatTurnSignal` per turn, and the sentinel emits a one-line legible status plus a
 * concrete intervention recommendation the moment the agent starts LOOPING (repeating
 * the same action), DEAD-ENDING (no new progress), or BURNING COST without progress.
 * The user can then SEE the trouble and intervene (e.g. type `/stop`) rather than
 * watching an opaque agent thrash.
 *
 * The lead wires `observe(...)` into the turn loop and renders `status.summary` /
 * `status.recommendation`. This module owns ONLY the detection logic.
 *
 * Design constraints (mirroring `runtime-curiosity.ts`):
 *   - PURE + DETERMINISTIC: no wall-clock reads, no RNG. Identical option + identical
 *     `observe(...)` sequence ⇒ identical final status. All state is the running streaks
 *     and accumulators — there is no hidden time-dependent behavior.
 *   - FAIL-SOFT: `observe(...)` NEVER throws. Adversarial inputs (NaN / Infinity /
 *     negative tokens or cost) are clamped to sane non-negative finite values rather
 *     than corrupting the running totals or crashing the chat loop.
 *   - `exactOptionalPropertyTypes`-safe: optional fields (`recommendation`) are attached
 *     via conditional spread, never set to `undefined` explicitly.
 *   - DEFAULT-OFF posture preserved at the call site: a chat loop that never constructs a
 *     `ChatSentinel` is byte-identical to today.
 */

export const OMEGA_CHAT_SENTINEL_PROTOCOL = "omega-chat-sentinel/v0" as const;

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

/** One turn's worth of signals, fed to the sentinel by the chat turn loop. */
export interface ChatTurnSignal {
  readonly turn: number;
  /** Stable signature of the turn's action (e.g. the tool call name+args, or "" for a plain reply). */
  readonly actionSignature: string;
  /** True when the turn produced NEW progress (new successful tool result / new file / changed state). */
  readonly progressed: boolean;
  /** Tokens spent this turn (input+output), if known. */
  readonly tokens?: number;
  /** Optional money cost this turn in USD, if known. */
  readonly costUsd?: number;
  /**
   * Why some or all of this turn has no USD figure (`chat/turn-cost.ts`: `billed by your plan, not per token`,
   * `the gateway reported no cost for this call`, `price unknown for this model`). This can accompany `costUsd`
   * for the known portion of a mixed settlement. A USD budget cannot count the unpriced portion, and the sentinel
   * says so ({@link SentinelStatus.costBudgetNotice}) without discarding the known dollars.
   */
  readonly costUnpricedReason?: string;
}

export type SentinelLevel = "ok" | "notice" | "warn" | "alert";

export interface SentinelStatus {
  readonly level: SentinelLevel;
  /** consecutive turns repeating the same action signature. */
  readonly repeatStreak: number;
  /** consecutive turns with no new progress. */
  readonly stallStreak: number;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
  /** A one-line, human-readable legible status for the chat UI (always set). */
  readonly summary: string;
  /** A concrete intervention recommendation when level >= warn, else undefined. */
  readonly recommendation?: string;
  /**
   * Set on the first turn with an unpriced portion for a reason while a USD budget is configured:
   * {@link costBudgetUncountedNotice} of that reason. The level is at least `notice` then, so the surface shows it:
   * a USD cap that cannot count a route's turns is said, never silently left uncapped.
   */
  readonly costBudgetNotice?: string;
}

/**
 * What the sentinel says when `--cost-budget-usd` cannot count a turn's dollars, for the reason the turn has no USD
 * figure: `--cost-budget-usd cannot count dollars for this route (billed by your plan, not per token); only the
 * token budget can warn on it (--token-budget).` The flag ends the sentence: the TUI's credential screen
 * (`local-diagnostics.ts`) blanks the word after any `--…token…` flag.
 */
export function costBudgetUncountedNotice(reason: string): string {
  return `--cost-budget-usd cannot count dollars for this route (${reason}); only the token budget can warn on it (--token-budget).`;
}

export interface ChatSentinelOptions {
  /** repeatStreak at/above which to warn (same action over and over). Default 3. */
  readonly loopWarnAt?: number;
  /** stallStreak at/above which to warn (no progress). Default 4. */
  readonly stallWarnAt?: number;
  /** cumulative token budget; crossing it escalates the level. Optional. */
  readonly tokenBudget?: number;
  /** cumulative USD budget; crossing it escalates. Optional. */
  readonly costBudgetUsd?: number;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

/** Default repeatStreak at/above which the sentinel warns the user about a loop. */
export const DEFAULT_LOOP_WARN_AT = 3;
/** Default stallStreak at/above which the sentinel warns the user about a dead-end. */
export const DEFAULT_STALL_WARN_AT = 4;
/** Fraction of a budget at/above which the sentinel raises a "notice" early warning. */
const BUDGET_NOTICE_FRACTION = 0.8;

// ---------------------------------------------------------------------------
// Sanitization helpers (fail-soft, pure)
// ---------------------------------------------------------------------------

/**
 * Clamp an optionally-present numeric signal to a finite, non-negative value.
 * NaN / Infinity / negative / missing ⇒ 0. This is the fail-soft guard that keeps a
 * corrupt token/cost reading from poisoning the running totals or NaN-propagating into
 * the budget comparisons (NaN comparisons would silently never trip a budget).
 */
function sanitizeNonNegative(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  return value;
}

/**
 * Clamp a positive threshold/budget option to a finite value >= 1 (thresholds) or a
 * finite value > 0 (budgets). A non-finite or non-positive override falls back to the
 * provided default so a misconfigured option cannot disable detection or divide-by-zero.
 */
function sanitizeThreshold(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  if (value < 1) return fallback;
  return Math.floor(value);
}

/**
 * Sanitize an optional budget: a finite, strictly-positive number, else undefined
 * (= no budget). Guards against NaN/Infinity/<=0 budgets that would otherwise make every
 * turn "exceed" or "approach" a bogus budget.
 */
function sanitizeBudget(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value)) return undefined;
  if (value <= 0) return undefined;
  return value;
}

/**
 * GATE-CMP-008 — the ONE definition of "this session is over its budget", shared by the sentinel's
 * own level computation and by any surface that has to TELL the user their cap engaged. A surface
 * cannot read the breach off `level` alone: `alert` is also raised by (loop AND stall), which is a
 * different predicament with a different remedy. Pure; a `undefined` budget is never exceeded.
 */
export function sentinelBudgetExceeded(
  totals: { readonly totalTokens: number; readonly totalCostUsd: number },
  budgets: { readonly tokenBudget?: number | undefined; readonly costBudgetUsd?: number | undefined }
): boolean {
  const tokenBudget = sanitizeBudget(budgets.tokenBudget);
  const costBudgetUsd = sanitizeBudget(budgets.costBudgetUsd);
  return (
    (tokenBudget !== undefined && totals.totalTokens > tokenBudget) ||
    (costBudgetUsd !== undefined && totals.totalCostUsd > costBudgetUsd)
  );
}

// ---------------------------------------------------------------------------
// Summary / recommendation rendering (pure)
// ---------------------------------------------------------------------------

/** Render a token count compactly: 12345 → "12.3k tok", 980 → "980 tok". */
function formatTokens(total: number): string {
  if (total >= 1000) {
    return `${(total / 1000).toFixed(1)}k tok`;
  }
  return `${Math.round(total)} tok`;
}

/** Render a USD cost compactly with two decimals, e.g. 0.05 → "$0.05". */
function formatCost(total: number): string {
  return `$${total.toFixed(2)}`;
}

/**
 * Build the always-present one-line legible status. Compact, glanceable, and honest:
 * it surfaces the loop streak, the stall streak, and the running spend so the user can
 * SEE the agent's predicament at a glance.
 */
/** The one-line summary. The dollars appear only once a turn had a USD figure: an unpriced session shows no "$0.00". */
function renderSummary(
  repeatStreak: number,
  stallStreak: number,
  totalTokens: number,
  totalCostUsd: number,
  costKnown: boolean
): string {
  const parts: string[] = [];
  if (repeatStreak >= 2) {
    parts.push(`↻ same action ×${repeatStreak}`);
  }
  if (stallStreak >= 1) {
    parts.push(`no progress ×${stallStreak}`);
  }
  if (parts.length === 0) {
    parts.push("on track");
  }
  parts.push(formatTokens(totalTokens));
  if (costKnown) {
    parts.push(formatCost(totalCostUsd));
  }
  return parts.join(" · ");
}

/**
 * Build a concrete, actionable intervention recommendation. Only called when
 * `level >= warn`. The most acute condition wins: an active budget breach is the most
 * urgent (it costs money), then a loop (fixation), then a stall (dead-end).
 */
function renderRecommendation(
  repeatStreak: number,
  stallStreak: number,
  loopWarnAt: number,
  stallWarnAt: number,
  budgetExceeded: boolean
): string {
  if (budgetExceeded) {
    return "Token/cost budget exceeded — pausing is advised. Type /stop to halt, or raise the budget.";
  }
  if (repeatStreak >= loopWarnAt) {
    return `You've repeated the same action ${repeatStreak}×. Try a different approach, or type /stop.`;
  }
  // stallStreak >= stallWarnAt is the only remaining warn trigger.
  return `No progress in ${stallStreak} turns — consider a fresh angle or narrowing the goal, or type /stop.`;
}

// ---------------------------------------------------------------------------
// Level computation (pure)
// ---------------------------------------------------------------------------

interface LevelInputs {
  readonly repeatStreak: number;
  readonly stallStreak: number;
  readonly loopWarnAt: number;
  readonly stallWarnAt: number;
  readonly budgetExceeded: boolean;
  readonly budgetApproaching: boolean;
}

/**
 * Compute the sentinel level from the running streaks + budget state.
 *
 *   - "alert": (loop AND stall) — the agent is fixating AND getting nowhere, the clearest
 *     "stuck" signature — OR any budget exceeded (real money/tokens are being burned).
 *   - "warn":  loop OR stall at/above its threshold.
 *   - "notice": within 1 turn of a warn threshold, or at/above 80% of a budget — an early
 *     heads-up before the user needs to act.
 *   - "ok":    none of the above.
 */
function computeLevel(inputs: LevelInputs): SentinelLevel {
  const { repeatStreak, stallStreak, loopWarnAt, stallWarnAt, budgetExceeded, budgetApproaching } =
    inputs;

  const looping = repeatStreak >= loopWarnAt;
  const stalling = stallStreak >= stallWarnAt;

  if ((looping && stalling) || budgetExceeded) {
    return "alert";
  }
  if (looping || stalling) {
    return "warn";
  }

  const nearLoop = repeatStreak >= loopWarnAt - 1 && repeatStreak >= 1;
  const nearStall = stallStreak >= stallWarnAt - 1 && stallStreak >= 1;
  if (nearLoop || nearStall || budgetApproaching) {
    return "notice";
  }

  return "ok";
}

// ---------------------------------------------------------------------------
// ChatSentinel
// ---------------------------------------------------------------------------

/**
 * Pure, deterministic, fail-soft chat self-awareness engine. Fed one `ChatTurnSignal`
 * per turn via `observe(...)`; emits a legible `SentinelStatus`. The chat loop renders
 * `status.summary` always and `status.recommendation` when present.
 */
export class ChatSentinel {
  private readonly loopWarnAt: number;
  private readonly stallWarnAt: number;
  private readonly tokenBudget: number | undefined;
  private readonly costBudgetUsd: number | undefined;

  private repeatStreak = 0;
  private stallStreak = 0;
  private totalTokens = 0;
  private totalCostUsd = 0;
  /** Turns that reported a USD figure; until one has, the summary shows no dollars. */
  private pricedTurns = 0;
  /** The unpriced reasons already announced under a USD budget, each once per session. */
  private readonly announcedUnpricedReasons = new Set<string>();
  /** The notice for THIS observe, when its turn is the first unpriced one for its reason under a USD budget. */
  private costBudgetNotice: string | undefined = undefined;
  /** Previous turn's action signature, for loop detection. Empty string = none yet / plain reply. */
  private lastSignature: string | undefined = undefined;
  private _status: SentinelStatus;

  constructor(options?: ChatSentinelOptions) {
    this.loopWarnAt = sanitizeThreshold(options?.loopWarnAt, DEFAULT_LOOP_WARN_AT);
    this.stallWarnAt = sanitizeThreshold(options?.stallWarnAt, DEFAULT_STALL_WARN_AT);
    this.tokenBudget = sanitizeBudget(options?.tokenBudget);
    this.costBudgetUsd = sanitizeBudget(options?.costBudgetUsd);
    this._status = this.render();
  }

  /** The current legible status (the same object returned by the last `observe`). */
  get status(): SentinelStatus {
    return this._status;
  }

  /** Seed cumulative billed totals restored from a durable chat session record. */
  seedBaseline(input: { readonly totalTokens: number; readonly totalCostUsd: number; readonly priced?: boolean }): void {
    // A sentinel instance survives `/resume`; baseline restoration is a new session boundary for
    // all per-session state, not just the two cumulative billed figures.
    this.reset();
    this.totalTokens = sanitizeNonNegative(input.totalTokens);
    this.totalCostUsd = sanitizeNonNegative(input.totalCostUsd);
    this.pricedTurns = input.priced === true ? 1 : 0;
    this._status = this.render();
  }

  /** Add settled side-lane spend without changing loop or stall detection state. */
  observeSpend(input: {
    readonly tokens?: number;
    readonly costUsd?: number;
    readonly costUnpricedReason?: string;
  }): SentinelStatus {
    try {
      this.totalTokens += sanitizeNonNegative(input.tokens);
      this.totalCostUsd += sanitizeNonNegative(input.costUsd);
      if (typeof input.costUsd === "number") {
        this.pricedTurns += 1;
      }
      this.costBudgetNotice = undefined;
      const reason = typeof input.costUnpricedReason === "string" ? input.costUnpricedReason : undefined;
      if (this.costBudgetUsd !== undefined && reason !== undefined && !this.announcedUnpricedReasons.has(reason)) {
        this.announcedUnpricedReasons.add(reason);
        this.costBudgetNotice = costBudgetUncountedNotice(reason);
      }
      this._status = this.render();
      return this._status;
    } catch {
      return this._status;
    }
  }

  /** Reset cumulative billed totals and loop state for `/new` and `/clear`. */
  reset(): void {
    this.repeatStreak = 0;
    this.stallStreak = 0;
    this.totalTokens = 0;
    this.totalCostUsd = 0;
    this.pricedTurns = 0;
    this.announcedUnpricedReasons.clear();
    this.costBudgetNotice = undefined;
    this.lastSignature = undefined;
    this._status = this.render();
  }

  /**
   * Feed one turn; returns the updated legible status. NEVER throws.
   *
   * Loop detection: a non-empty `actionSignature` equal to the previous turn's extends the
   * repeat streak; a different (or empty) signature resets it to 1 (or 0 for an empty/plain
   * reply, which is not a repeatable action). Stall detection: `!progressed` extends the
   * stall streak; `progressed` resets it to 0. Token/cost are sanitized then accumulated.
   */
  observe(signal: ChatTurnSignal): SentinelStatus {
    try {
      const sig = typeof signal.actionSignature === "string" ? signal.actionSignature : "";

      // Loop / repeat streak.
      if (sig.length === 0) {
        // A plain reply is not a repeatable action — it breaks any active loop streak.
        this.repeatStreak = 0;
        this.lastSignature = "";
      } else if (sig === this.lastSignature) {
        this.repeatStreak += 1;
        this.lastSignature = sig;
      } else {
        // First time we see this action (or it changed): streak of 1 occurrence.
        this.repeatStreak = 1;
        this.lastSignature = sig;
      }

      // Stall streak.
      if (signal.progressed === true) {
        this.stallStreak = 0;
      } else {
        this.stallStreak += 1;
      }

      // Spend accumulation (fail-soft clamp).
      this.totalTokens += sanitizeNonNegative(signal.tokens);
      this.totalCostUsd += sanitizeNonNegative(signal.costUsd);
      if (typeof signal.costUsd === "number") {
        this.pricedTurns += 1;
      }
      // A settlement can contain known dollars and an unpriced call. Announce the missing price independently;
      // the known portion above still counts exactly once, including when this reason was announced before.
      const reason = typeof signal.costUnpricedReason === "string" ? signal.costUnpricedReason : undefined;
      this.costBudgetNotice = undefined;
      if (this.costBudgetUsd !== undefined && reason !== undefined && !this.announcedUnpricedReasons.has(reason)) {
        this.announcedUnpricedReasons.add(reason);
        this.costBudgetNotice = costBudgetUncountedNotice(reason);
      }

      this._status = this.render();
      return this._status;
    } catch {
      // Fail-soft: the sentinel is an advisory observer. A detection failure must never
      // break the chat turn loop — return the last good status unchanged.
      return this._status;
    }
  }

  /** Recompute the status snapshot from the current running state. Pure given state. */
  private render(): SentinelStatus {
    const budgetExceeded = sentinelBudgetExceeded(
      { totalTokens: this.totalTokens, totalCostUsd: this.totalCostUsd },
      { tokenBudget: this.tokenBudget, costBudgetUsd: this.costBudgetUsd }
    );

    const budgetApproaching =
      (this.tokenBudget !== undefined &&
        this.totalTokens >= this.tokenBudget * BUDGET_NOTICE_FRACTION) ||
      (this.costBudgetUsd !== undefined &&
        this.totalCostUsd >= this.costBudgetUsd * BUDGET_NOTICE_FRACTION);

    const computed = computeLevel({
      repeatStreak: this.repeatStreak,
      stallStreak: this.stallStreak,
      loopWarnAt: this.loopWarnAt,
      stallWarnAt: this.stallWarnAt,
      budgetExceeded,
      budgetApproaching
    });
    const level: SentinelLevel = computed === "ok" && this.costBudgetNotice !== undefined ? "notice" : computed;

    const summary = renderSummary(
      this.repeatStreak,
      this.stallStreak,
      this.totalTokens,
      this.totalCostUsd,
      this.pricedTurns > 0
    );

    const base: SentinelStatus = {
      level,
      repeatStreak: this.repeatStreak,
      stallStreak: this.stallStreak,
      totalTokens: this.totalTokens,
      totalCostUsd: this.totalCostUsd,
      summary,
      ...(this.costBudgetNotice !== undefined ? { costBudgetNotice: this.costBudgetNotice } : {})
    };

    if (level === "warn" || level === "alert") {
      const recommendation = renderRecommendation(
        this.repeatStreak,
        this.stallStreak,
        this.loopWarnAt,
        this.stallWarnAt,
        budgetExceeded
      );
      return { ...base, recommendation };
    }

    return base;
  }
}
