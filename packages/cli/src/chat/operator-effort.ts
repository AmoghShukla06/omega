/**
 * The native reasoning-effort ladder, lowest first. Not every model offers every rung: the levels a model
 * takes come from its effort profile (`model-effort-profile.ts`), and a level it lacks falls back to its
 * closest lower rung.
 */
export type ChatNativeReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type ChatEffortAlias = "fast" | "balanced" | "deep" | "auto" | "ultracode";
/** Explicitly disable provider reasoning. The request wrapper maps this to an empty effort field. */
export type ChatEffortMode = ChatNativeReasoningEffort | ChatEffortAlias | "off";

export const CHAT_NATIVE_REASONING_EFFORTS: readonly ChatNativeReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"] as const;

export function normalizeChatEffortMode(value: string): ChatNativeReasoningEffort | "off" | undefined {
  switch (value.trim().toLowerCase()) {
    case "off":
    case "none":
      return "off";
    case "low":
    case "fast":
      return "low";
    case "medium":
    case "balanced":
    case "auto":
      return "medium";
    case "high":
    case "deep":
      return "high";
    case "xhigh":
    case "ultracode":
      return "xhigh";
    case "max":
      return "max";
    default:
      return undefined;
  }
}

/** Canonical native level for calculations that cannot represent the disabled setting. */
export function canonicalChatEffortMode(value: string): ChatNativeReasoningEffort {
  const normalized = normalizeChatEffortMode(value);
  return normalized === "off" || normalized === undefined ? "medium" : normalized;
}

/** Canonical operator setting, preserving an explicit request to disable reasoning. */
export function canonicalChatEffortSetting(value: string): ChatNativeReasoningEffort | "off" {
  const normalized = normalizeChatEffortMode(value);
  return normalized ?? "medium";
}

export function isEffortMode(value: string): value is ChatEffortMode {
  return normalizeChatEffortMode(value) !== undefined;
}

export function effectiveChatEffort(input: {
  readonly fastMode: boolean;
  readonly effort: ChatEffortMode;
}): ChatNativeReasoningEffort | "off" {
  return input.fastMode ? "low" : canonicalChatEffortSetting(input.effort);
}

export const CHAT_EFFORT_ARGUMENT_SPEC = {
  valid: ["off", "none", "low", "medium", "high", "xhigh", "max", "fast", "balanced", "deep", "--json"] as const,
  examples: ["/effort", "/effort off", "/effort high", "/effort max", "/effort xhigh --json"] as const,
  expected: "expected off|low|medium|high|xhigh|max"
};

// ── W2-18: HUD effort chip · alt+, / alt+. stepping · budget amber ────────────────────────────────
//
// Pure decisions for the always-on effort surface. "medium" is the default the HUD stays silent on —
// a chip only earns a slot when the operator has DELIBERATELY moved off it (`effort xhigh`). Stepping
// with alt+, / alt+. walks the native ladder and reports when it hits an edge instead of silently
// no-op'ing. The chip goes amber when continuing at the current effort projects the session's spend
// across its cost budget — a *forecast*, not a post-hoc alarm, so the operator can ease off first.

/**
 * Relative per-turn cost weight of each native effort (medium = the 1.0 baseline). Higher effort burns
 * more reasoning tokens, so the projected marginal turn scales roughly geometrically. Used only for the
 * budget forecast — deliberately coarse; its one hard property is monotonicity (deeper effort ⇒ larger
 * projected turn ⇒ amber sooner), which is exactly the signal the operator needs.
 */
export const EFFORT_COST_WEIGHT: Readonly<Record<ChatNativeReasoningEffort, number>> = {
  low: 0.5,
  medium: 1,
  high: 2,
  xhigh: 4,
  max: 8
};

/**
 * HUD chip text for the current effort, or `undefined` when the chip should stay hidden. The chip is
 * shown ONLY when the effective effort is not the default "medium" (an aliased/blank/unknown value
 * resolves to "medium" and hides the chip too — the HUD never advertises effort noise).
 */
export function effortChipLabel(effort: string | undefined): string | undefined {
  const canonical = normalizeChatEffortMode((effort ?? "").trim());
  if (canonical === undefined || canonical === "off" || canonical === "medium") {
    return undefined;
  }
  return `effort ${canonical}`;
}

export type EffortStepDirection = "up" | "down";

export interface EffortStepOutcome {
  readonly from: ChatNativeReasoningEffort;
  readonly to: ChatNativeReasoningEffort;
  /** True when the step actually moved (false at a ladder boundary). */
  readonly changed: boolean;
  /** True when already at the edge in the requested direction. */
  readonly atBoundary: boolean;
  /** One-line transcript feedback (the boundary notice, or a `↑/↓ effort → …` step line). */
  readonly feedback: string;
}

/**
 * Step the native reasoning effort one rung. `up` = deeper (toward the top rung), `down` = faster (toward low).
 * `ladder` is the rungs the current model offers (default: the whole native ladder), so stepping never lands
 * on a level the model would not take; a current level the ladder lacks starts from its closest lower rung.
 * At the top/bottom rung it does not wrap — it returns `changed:false, atBoundary:true` with a plain
 * notice so the keypress produces honest feedback rather than a silent no-op.
 */
export function stepChatEffort(
  current: string | undefined,
  direction: EffortStepDirection,
  ladder: readonly ChatNativeReasoningEffort[] = CHAT_NATIVE_REASONING_EFFORTS
): EffortStepOutcome {
  const order = ladder.length > 0 ? ladder : CHAT_NATIVE_REASONING_EFFORTS;
  const wanted = canonicalChatEffortMode(current ?? "medium");
  const wantedRank = CHAT_NATIVE_REASONING_EFFORTS.indexOf(wanted);
  const from = order.includes(wanted)
    ? wanted
    : [...order].reverse().find((level) => CHAT_NATIVE_REASONING_EFFORTS.indexOf(level) < wantedRank) ?? order[0]!;
  const index = order.indexOf(from);
  const next = index + (direction === "up" ? 1 : -1);
  if (next < 0 || next >= order.length) {
    const edge = direction === "up" ? "deepest" : "fastest";
    return {
      from,
      to: from,
      changed: false,
      atBoundary: true,
      feedback: `already at the ${edge} effort (${from}) — /effort sets it exactly`
    };
  }
  const to = order[next]!;
  const arrow = direction === "up" ? "↑" : "↓";
  const gloss = direction === "up" ? "deeper reasoning, more tokens" : "faster, fewer tokens";
  return {
    from,
    to,
    changed: true,
    atBoundary: false,
    feedback: `${arrow} effort → ${to} (${gloss})`
  };
}

export interface EffortSpendProjection {
  readonly effort: ChatNativeReasoningEffort;
  /** Session spend so far (USD). */
  readonly spentUsd: number;
  /** The session cost budget the projection is measured against (USD). */
  readonly budgetUsd: number;
  /** Spend-so-far + one more turn at the current effort (USD). */
  readonly projectedUsd: number;
  /** True when the projection meets or crosses the budget. */
  readonly overBudget: boolean;
}

/**
 * Forecast whether one more turn at the current effort would carry the session's spend across its cost
 * budget. Returns `undefined` when there is no positive budget to measure against. The marginal turn is
 * the session's average turn cost scaled by the effort weight relative to medium — so raising effort
 * raises the projection (and the amber), which is the whole point.
 */
export function projectEffortSpend(input: {
  readonly effort: string | undefined;
  readonly spentUsd: number;
  readonly turns: number;
  readonly budgetUsd: number | undefined;
}): EffortSpendProjection | undefined {
  const budgetUsd = input.budgetUsd;
  if (budgetUsd === undefined || !Number.isFinite(budgetUsd) || budgetUsd <= 0) {
    return undefined;
  }
  const effort = canonicalChatEffortMode(input.effort ?? "medium");
  const spentUsd = Number.isFinite(input.spentUsd) ? Math.max(0, input.spentUsd) : 0;
  const turns = Number.isFinite(input.turns) ? Math.max(0, Math.floor(input.turns)) : 0;
  const avgTurnUsd = turns > 0 ? spentUsd / turns : 0;
  const marginalUsd = avgTurnUsd * (EFFORT_COST_WEIGHT[effort] / EFFORT_COST_WEIGHT.medium);
  const projectedUsd = spentUsd + marginalUsd;
  return { effort, spentUsd, budgetUsd, projectedUsd, overBudget: projectedUsd >= budgetUsd };
}

/**
 * True when the (visible, non-medium) effort chip should render amber: the chip is showing AND the
 * spend forecast at that effort crosses the session cost budget. Medium (hidden chip) never ambers.
 */
export function effortChipAmber(input: {
  readonly effort: string | undefined;
  readonly spentUsd: number;
  readonly turns: number;
  readonly budgetUsd: number | undefined;
}): boolean {
  if (effortChipLabel(input.effort) === undefined) {
    return false;
  }
  const projection = projectEffortSpend(input);
  return projection !== undefined && projection.overBudget;
}

/** Parse a session cost budget (USD) from a raw string. Positive + finite → the number; else undefined. */
export function parseSessionCostBudgetUsd(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const value = Number.parseFloat(raw.trim());
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * The session cost budget from the environment: `OMEGA_CHAT_COST_BUDGET_USD` (chat-specific) then
 * `OMEGA_COST_BUDGET_USD` (general). Undefined when neither is a positive number — the effort chip then
 * simply never ambers. (Wiring the `--cost-budget-usd` launch flag through to the TUI status is a
 * separate seam owned by the controller/entry.)
 */
export function sessionCostBudgetFromEnv(env: NodeJS.ProcessEnv): number | undefined {
  return parseSessionCostBudgetUsd(env.OMEGA_CHAT_COST_BUDGET_USD) ?? parseSessionCostBudgetUsd(env.OMEGA_COST_BUDGET_USD);
}
