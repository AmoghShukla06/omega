/**
 * RelevanceJudgePort — goal-relevance admission judgment per candidate item.
 *
 * Deep build #1 (ingest-gate): provides the model-coupled judgment that
 * determines whether a candidate memory item is admitted verbatim, compressed
 * to a summary, replaced by a pointer, or rejected outright from the working
 * context window.
 *
 * Ships TWO bound impls behind the identical interface:
 *   - createRelevanceJudgeMock(fixtures)      — deterministic; zero spend; CI default
 *   - createRelevanceJudgeFromProvider(...)   — real adapter over ModelProvider.generate
 */
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import { generateViaStream } from "./streaming.js";

// ---------------------------------------------------------------------------
// Port interface
// ---------------------------------------------------------------------------

export type RelevanceRecommendation = "admit-full" | "summarize" | "pointer" | "reject";

export interface RelevanceJudgment {
  /** Graded similarity to the goal in [0, 1]. */
  readonly similarity: number;
  /** Uncertainty reduction toward the goal in [0, 1]. */
  readonly informationValue: number;
  /** Source reliability estimate in [0, 1]. */
  readonly reliability: number;
  /** Admission disposition for the item. */
  readonly recommendation: RelevanceRecommendation;
}

export interface RelevanceJudgePort {
  /** Stable identity for diagnostics / determinism. */
  readonly id: string;
  /**
   * Judge a single candidate item for admission to the working context window.
   *
   * @param goal      The agent's current goal (used as the relevance anchor).
   * @param item      The candidate: a stable id, its text content, and provenance metadata.
   * @returns         Structured judgment — similarity, informationValue, reliability,
   *                  and an admission recommendation.
   */
  judge(
    goal: string,
    item: { id: string; text: string; provenance: string }
  ): Promise<RelevanceJudgment>;
}

// ---------------------------------------------------------------------------
// Fixture shape for the mock
// ---------------------------------------------------------------------------

/** Fixture map keyed by item.id → RelevanceJudgment. Unknown ids fall back to safe defaults. */
export type RelevanceJudgeFixtures = Record<string, RelevanceJudgment>;

// ---------------------------------------------------------------------------
// 1. Deterministic mock (zero spend — used by ALL unit tests)
// ---------------------------------------------------------------------------

/**
 * Returns a deterministic mock RelevanceJudgePort.
 *
 * Look up is keyed by `item.id`. Missing ids fall back to a safe "reject" default
 * so tests surface unfixtured cases rather than silently admit unexpected items.
 *
 * determinism: same (goal, item.id) → identical RelevanceJudgment on every call.
 */
export function createRelevanceJudgeMock(fixtures: RelevanceJudgeFixtures): RelevanceJudgePort {
  return {
    id: "relevance-judge.mock",
    async judge(
      _goal: string,
      item: { id: string; text: string; provenance: string }
    ): Promise<RelevanceJudgment> {
      const fixtured = fixtures[item.id];
      if (fixtured !== undefined) {
        return fixtured;
      }
      // Safe fail-closed default: reject unknown items
      return {
        similarity: 0,
        informationValue: 0,
        reliability: 0,
        recommendation: "reject"
      };
    }
  };
}

// ---------------------------------------------------------------------------
// 2. Provider-backed adapter (real LLM judgment — live agent only)
// ---------------------------------------------------------------------------

/**
 * Extracts plain text from a ModelResponse.content (string | ContentPart[]).
 * Reuses the same pattern as runtime.ts lines 628/941.
 */
function extractText(content: ModelResponse["content"]): string {
  if (typeof content === "string") return content;
  const parts = content;
  const textParts = parts
    .filter((p): p is { type: "text"; text: string } & typeof p => p.type === "text" && "text" in p)
    .map((p) => (p as { type: "text"; text: string }).text);
  return textParts.join("");
}

/**
 * Attempt to parse a JSON object from model text output.
 * Handles both bare JSON and ```json fenced blocks.
 * Returns null on any parse failure (never throws).
 */
function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  // Try direct parse first
  try {
    return JSON.parse(trimmed);
  } catch {
    // Try to extract from a ```json ... ``` block
    const fenced = trimmed.match(/```(?:json)?\s*(?!\s)([\s\S]*?)```/);
    if (fenced?.[1] !== undefined) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** Safe default when parsing fails (fail-closed). */
const RELEVANCE_FAIL_CLOSED: RelevanceJudgment = {
  similarity: 0,
  informationValue: 0,
  reliability: 0,
  recommendation: "reject"
};

/**
 * Clamp a number to [0, 1] or default to 0 if not finite.
 */
function clamp01(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function isValidRecommendation(v: unknown): v is RelevanceRecommendation {
  return v === "admit-full" || v === "summarize" || v === "pointer" || v === "reject";
}

/**
 * Provider-backed RelevanceJudgePort.
 *
 * Builds a structured-output ModelRequest asking the provider to score the
 * candidate item, parses the JSON response, and fails closed to a safe
 * "reject" default on any parse failure — never throws into the hot loop.
 */
export function createRelevanceJudgeFromProvider(
  provider: ModelProvider,
  judgeAgent: AgentSpec
): RelevanceJudgePort {
  return {
    id: `relevance-judge.provider.${provider.id}`,
    async judge(
      goal: string,
      item: { id: string; text: string; provenance: string }
    ): Promise<RelevanceJudgment> {
      const prompt = [
        "You are a relevance judge for an AI agent's working memory.",
        "",
        `Goal: ${goal}`,
        `Item id: ${item.id}`,
        `Provenance: ${item.provenance}`,
        `Content: ${item.text}`,
        "",
        "Score this item for admission to the working context window.",
        "Return ONLY a JSON object with these exact fields:",
        '{ "similarity": <0-1>, "informationValue": <0-1>, "reliability": <0-1>, "recommendation": "admit-full"|"summarize"|"pointer"|"reject" }'
      ].join("\n");

      const request: ModelRequest = {
        agent: judgeAgent,
        messages: [{ role: "user", content: prompt }],
        tools: [],
        modalities: ["text"]
      };

      let response: ModelResponse;
      try {
        response = await generateViaStream(provider, request);
      } catch {
        return RELEVANCE_FAIL_CLOSED;
      }

      const text = extractText(response.content);
      const parsed = tryParseJson(text);
      if (parsed === null || typeof parsed !== "object" || parsed === null) {
        return RELEVANCE_FAIL_CLOSED;
      }
      const obj = parsed as Record<string, unknown>;
      const recommendation = isValidRecommendation(obj["recommendation"])
        ? obj["recommendation"]
        : "reject";

      return {
        similarity: clamp01(obj["similarity"]),
        informationValue: clamp01(obj["informationValue"]),
        reliability: clamp01(obj["reliability"]),
        recommendation
      };
    }
  };
}
