/**
 * W1-01 — the context ledger: a PURE token account of what the next model call will carry, split
 * into the four segments that actually fill a chat prompt (system/instructions · pinned files ·
 * conversation history · tool schemas).
 *
 * Counts start as chars/4 estimates and are RECONCILED to provider-reported usage when a turn
 * confirms real numbers: a single-call turn's reported prompt+completion tokens are the ground
 * truth for the whole assembled context, so the ledger anchors a scale ratio to them (multi-call
 * runs report SUMMED prompt tokens across calls — not a context size — and are ignored). Until
 * the first reconcile every figure is an estimate and surfaces with a `~` label.
 *
 * The ledger also owns the one-shot 80%/95% pressure warnings the TUI prints. Each fires once
 * per crossing and re-arms when pressure falls back below its threshold (e.g. after `/compact`
 * folds older turns), so a session that fills up again warns again — truthfully.
 */

import { modelContextWindow, type ModelProvider } from "@omega/core";
import { overlaySessionContextWindow } from "../../connect/model-registry-overlay.js";

/** The classic ~4-chars-per-token estimation fallback. */
const CHARS_PER_TOKEN = 4;

/** Context window when the model matches no known vendor family (tokens). */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

/**
 * Vendor-family default context windows. Deliberately small and conservative: only families with
 * a well-known published window are listed; everything else takes the 128k fallback. First match
 * wins (most-specific first).
 */
const CONTEXT_WINDOWS: ReadonlyArray<{ readonly match: RegExp; readonly tokens: number }> = [
  { match: /gemini/i, tokens: 1_048_576 },
  { match: /claude|opus|sonnet|haiku/i, tokens: 200_000 },
  { match: /gpt-4\.1/i, tokens: 1_047_576 },
  { match: /gpt-5|codex/i, tokens: 400_000 },
  { match: /grok/i, tokens: 131_072 },
  { match: /deepseek/i, tokens: 65_536 }, // vendor-documented 64k
];

/**
 * A window set in the model registry overlay (`omega models edit <id> --context <tokens>`) for this model under the
 * session's `vendor` wins: it is the person's statement about the deployment they use. Otherwise prefer the bound
 * deployment's window, and without a known route, retain the chat display-model fallback.
 */
export function contextWindowForModel(model: string, provider?: ModelProvider, vendor?: string): number {
  const overlay = overlaySessionContextWindow(model, provider, vendor); // read each call, so an edit applies at once
  if (overlay !== undefined) return overlay;
  if (provider !== undefined) {
    const route = modelContextWindow(provider);
    if (route.source !== "default") return route.tokens;
  }
  for (const entry of CONTEXT_WINDOWS) {
    if (entry.match.test(model)) { return entry.tokens; }
  }
  return DEFAULT_CONTEXT_WINDOW;
}

/** chars/4 estimate, rounded up; never negative. */
export function estimateTokensFromChars(chars: number): number {
  return chars <= 0 ? 0 : Math.ceil(chars / CHARS_PER_TOKEN);
}

/** chars/4 estimate for a text. */
export function estimateTextTokens(text: string): number {
  return estimateTokensFromChars(text.length);
}

/** Raw character counts per prompt segment (the caller measures; the ledger estimates). */
export interface ContextLedgerCharCounts {
  readonly system: number;
  readonly pins: number;
  readonly history: number;
  readonly toolSchemas: number;
}

/** Per-segment token counts. `estimated` is true until provider usage confirms (→ `~` labels). */
export interface ContextLedgerComposition {
  readonly system: number;
  readonly pins: number;
  readonly history: number;
  readonly toolSchemas: number;
  readonly estimated: boolean;
}

export interface ContextLedgerSnapshot {
  /** Total tokens the next call is expected to carry (reconciled when confirmed). */
  readonly used: number;
  /** The model's context window (tokens). */
  readonly max: number;
  /** Rounded fill percentage (used/max). */
  readonly pct: number;
  /** True until `reconcile` has anchored the estimate to provider-reported usage. */
  readonly estimated: boolean;
  readonly composition: ContextLedgerComposition;
}

export interface ContextLedger {
  /** Bind the context window to the active model under the session's vendor (call whenever either may have changed). */
  setModel(model: string, provider?: ModelProvider, vendor?: string): void;
  /** Replace the per-segment raw character counts (call whenever prompt inputs changed). */
  setCharCounts(counts: ContextLedgerCharCounts): void;
  /** Replace the authoritative prompt-token floor reported by the latest model call. */
  reportTurnPromptTokens(tokens: number): void;
  /** Forget provider usage from the previous context boundary (compaction/session replacement). */
  invalidateReportedPromptTokens(): void;
  /**
   * Anchor the estimate to provider-reported usage. `reportedContextTokens` should be the turn's
   * prompt+completion total (the completion joins history, so both fill the next call's context).
   * Only single-call turns anchor — a multi-call run reports SUMMED prompt tokens, which is not a
   * context size. Zero/negative reports are ignored.
   */
  reconcile(reportedContextTokens: number, modelCalls: number): void;
  snapshot(): ContextLedgerSnapshot;
  /**
   * One-shot pressure warnings: returns the 80% or 95% line exactly once per upward crossing
   * (95% supersedes 80% when both cross in one step), re-arming when pressure falls back below
   * the threshold. Returns undefined when nothing new crossed.
   */
  takeThresholdWarning(): string | undefined;
}

/** Clamp the reconcile ratio so one weird usage report can't zero or explode the ledger. */
const RATIO_MIN = 0.25;
const RATIO_MAX = 4;

export function createContextLedger(): ContextLedger {
  let counts: ContextLedgerCharCounts = { system: 0, pins: 0, history: 0, toolSchemas: 0 };
  let max = DEFAULT_CONTEXT_WINDOW;
  // Estimate→actual scale, anchored by reconcile(). 1 (pure chars/4) until a turn confirms.
  let ratio = 1;
  let confirmed = false;
  let warned80 = false;
  let warned95 = false;
  let turnPromptTokensFloor = 0;
  let modelIdentity: string | undefined;

  const rawEstimate = (): number =>
    estimateTokensFromChars(counts.system) +
    estimateTokensFromChars(counts.pins) +
    estimateTokensFromChars(counts.history) +
    estimateTokensFromChars(counts.toolSchemas);

  const scaled = (chars: number): number => Math.round(estimateTokensFromChars(chars) * ratio);

  const snapshot = (): ContextLedgerSnapshot => {
    const composition: ContextLedgerComposition = {
      system: scaled(counts.system),
      pins: scaled(counts.pins),
      history: scaled(counts.history),
      toolSchemas: scaled(counts.toolSchemas),
      estimated: !confirmed,
    };
    const estimatedUsed = composition.system + composition.pins + composition.history + composition.toolSchemas;
    const used = Math.max(estimatedUsed, turnPromptTokensFloor);
    return {
      used,
      max,
      pct: max > 0 ? Math.round((used / max) * 100) : 0,
      estimated: !confirmed,
      composition,
    };
  };

  return {
    setModel(model: string, provider?: ModelProvider, vendor?: string): void {
      const nextMax = contextWindowForModel(model, provider, vendor);
      const nextIdentity = `${model}\u0000${provider?.id ?? ""}\u0000${vendor ?? ""}\u0000${nextMax}`;
      if (modelIdentity !== undefined && modelIdentity !== nextIdentity) {
        turnPromptTokensFloor = 0;
      }
      modelIdentity = nextIdentity;
      max = nextMax;
    },
    setCharCounts(next: ContextLedgerCharCounts): void {
      counts = next;
    },
    reportTurnPromptTokens(tokens: number): void {
      if (!Number.isFinite(tokens) || tokens <= 0) return;
      turnPromptTokensFloor = Math.round(tokens);
    },
    invalidateReportedPromptTokens(): void {
      turnPromptTokensFloor = 0;
    },
    reconcile(reportedContextTokens: number, modelCalls: number): void {
      if (modelCalls !== 1 || reportedContextTokens <= 0) { return; }
      const raw = rawEstimate();
      if (raw <= 0) { return; }
      ratio = Math.min(RATIO_MAX, Math.max(RATIO_MIN, reportedContextTokens / raw));
      confirmed = true;
    },
    snapshot,
    takeThresholdWarning(): string | undefined {
      const snap = snapshot();
      const pctExact = snap.max > 0 ? (snap.used / snap.max) * 100 : 0;
      if (pctExact >= 95) {
        if (warned95) { return undefined; }
        warned95 = true;
        warned80 = true; // 95 supersedes — never follow with the milder line
        return `■ context ${snap.pct}% — the next turn may hit the limit; /compact now is strongly advised`;
      }
      warned95 = false; // fell back below 95 → re-arm
      if (pctExact >= 80) {
        if (warned80) { return undefined; }
        warned80 = true;
        return `▲ context ${snap.pct}% full — /compact folds older turns into a summary · /compact --dry-run previews`;
      }
      warned80 = false; // fell back below 80 → re-arm
      return undefined;
    },
  };
}
