/**
 * Browser answer grounding — a hard, programmatic evidence gate.
 *
 * Live WebArena runs showed the model reading customer names off a windowed
 * dashboard widget and then FABRICATING `firstname.lastname@example.com`
 * emails that never appeared in any page data. Every existing check was
 * advisory prose or same-model self-review, so the fabricated answer settled
 * unchallenged four runs in a row.
 *
 * This module keeps a bounded ledger of identifier-like tokens the model has
 * actually seen — extracted from browser tool results and from the user's own
 * task text — and checks the draft answer against it before the turn settles.
 * The check is pure string work: no model in the loop, so it cannot fail open
 * on provider errors.
 *
 * V1 grounds EMAILS only: they are unambiguous to extract, they were the
 * observed fabrication class, and false positives are near-zero. The
 * extraction seam is deliberately narrow so new identifier classes (SKUs,
 * order ids) can be added with their own precision review.
 */

const EMAIL_RE = /[A-Za-z0-9][A-Za-z0-9._%+-]*(?:@[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,})?/gu; // a run without an address is read once
const MAX_LEDGER_VALUES = 20_000;

export interface BrowserGroundingLedger {
  /** Extract identifier tokens from observed page text and remember them. */
  record(text: string): void;
  /**
   * Extract identifier tokens the MODEL sent into the browser (typed text,
   * form fills, query arguments). A site echoing a model-typed value back
   * ("Search results for 'x@example.com'") must not launder it into observed
   * evidence, so a token grounds only when it was observed strictly before
   * the model first injected it.
   */
  recordInjected(text: string): void;
  /** True when the token (normalized) was observed before any injection. */
  has(token: string): boolean;
  readonly size: number;
  readonly truncated: boolean;
}

function normalizeIdentifier(token: string): string {
  return token.trim().toLowerCase();
}

export function extractIdentifierTokens(text: string): string[] {
  const value = String(text ?? "");
  if (value.length === 0) return [];
  const tokens = new Set<string>();
  for (const match of value.matchAll(EMAIL_RE)) {
    if (match[0].includes("@")) tokens.add(normalizeIdentifier(match[0]));
  }
  return [...tokens];
}

export function createBrowserGroundingLedger(): BrowserGroundingLedger {
  const observedAt = new Map<string, number>();
  const injectedAt = new Map<string, number>();
  let clock = 0;
  let truncated = false;
  return {
    record(text: string): void {
      clock += 1;
      for (const token of extractIdentifierTokens(text)) {
        if (observedAt.size >= MAX_LEDGER_VALUES) { truncated = true; return; }
        if (!observedAt.has(token)) observedAt.set(token, clock);
      }
    },
    recordInjected(text: string): void {
      clock += 1;
      for (const token of extractIdentifierTokens(text)) {
        if (injectedAt.size >= MAX_LEDGER_VALUES) { truncated = true; return; }
        if (!injectedAt.has(token)) injectedAt.set(token, clock);
      }
    },
    has(token: string): boolean {
      const key = normalizeIdentifier(token);
      const seen = observedAt.get(key);
      if (seen === undefined) return false;
      const injected = injectedAt.get(key);
      return injected === undefined || seen < injected;
    },
    get size(): number { return observedAt.size; },
    get truncated(): boolean { return truncated; },
  };
}

export interface GroundingGateResult {
  /** Identifier tokens in the answer that never appeared in observed data. */
  readonly ungrounded: readonly string[];
}

/**
 * Check a draft answer against the ledger. When the ledger overflowed we
 * cannot prove absence, so the gate reports nothing rather than guess.
 */
export function groundingGate(ledger: BrowserGroundingLedger, answer: string): GroundingGateResult {
  if (ledger.truncated) return { ungrounded: [] };
  const ungrounded = extractIdentifierTokens(answer).filter((token) => !ledger.has(token));
  return { ungrounded };
}

export function groundingRevisionInstruction(ungrounded: readonly string[]): string {
  return [
    "Answer grounding check failed.",
    `These identifier(s) in your answer did not appear in any data read from the site this session: ${ungrounded.join(", ")}.`,
    "They are very likely constructed, not real.",
    "First re-check whether the entities you selected are even correct for the question; a value that cannot be found anywhere usually means the underlying answer is wrong, not hidden.",
    "Read true values only from pages where they are displayed (for example the record's grid row or detail view).",
    "If you cannot find a value rendered on any page within a few navigations, REMOVE it from the answer instead of guessing or retrying the same page.",
    "Reply with the corrected final answer only, in the exact response format the task requires.",
  ].join(" ");
}

export function groundingGateReceipt(ungrounded: readonly string[]): string {
  return `Answer grounding: ${ungrounded.length} identifier(s) in the draft answer never appeared in page data (${ungrounded.join(", ")}). Asking the agent to re-derive them from the site.`;
}

export function groundingUnresolvedReceipt(ungrounded: readonly string[]): string {
  return `Answer grounding warning: the final answer still contains ${ungrounded.length} identifier(s) never observed in page data (${ungrounded.join(", ")}).`;
}
