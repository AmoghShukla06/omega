/**
 * ChunkerPort — dense semantic recoding of raw items into Cowan-limit chunks.
 *
 * Deep build #5 (semantic chunking): provides the model-coupled recoding that
 * compresses N raw turns/items into ONE dense meaning-bearing chunk that raises
 * information-per-slot (not lossy truncation, not string.join). This enables the
 * Cowan ~4-chunk limit to carry far more than 4 raw items.
 *
 * Ships TWO bound impls behind the identical interface:
 *   - createChunkerMock(fixtures)          — deterministic; zero spend; CI default
 *   - createChunkerFromProvider(...)       — real adapter over ModelProvider.generate
 */
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import { spendBudgetLedgerForProvider } from "./spend-budget.js";
import { generateViaStream } from "./streaming.js";

// ---------------------------------------------------------------------------
// Port interface
// ---------------------------------------------------------------------------

export interface RecodeChunk {
  /** The dense meaning-bearing chunk text. */
  readonly chunk: string;
  /** The item ids whose content this chunk covers. */
  readonly coversIds: readonly string[];
  /** Estimated token cost of the chunk (for attention-budget accounting). */
  readonly estTokens: number;
}

export interface ChunkerPort {
  /** Stable identity for diagnostics / determinism. */
  readonly id: string;
  /**
   * Recode a list of raw items into a dense semantic chunk within a token budget.
   *
   * @param items      Raw items, each with a stable id and text content.
   * @param goal       The agent's current goal (used to weight what to keep).
   * @param maxTokens  Maximum estimated tokens the resulting chunk may use.
   * @returns          A single dense chunk covering the input items.
   */
  recode(
    items: { id: string; text: string }[],
    goal: string,
    maxTokens: number
  ): Promise<RecodeChunk>;
}

// ---------------------------------------------------------------------------
// Fixture shape for the mock
// ---------------------------------------------------------------------------

/**
 * Fixture map keyed by sorted item ids joined with "|" → RecodeChunk.
 * Unknown item sets fall back to a concatenated-first-sentences default.
 */
export type ChunkerFixtures = Record<string, RecodeChunk>;

/** Produce the stable fixture key for a set of items. */
export function chunkerFixtureKey(items: { id: string }[]): string {
  return items
    .map((i) => i.id)
    .slice()
    .sort()
    .join("|");
}

// ---------------------------------------------------------------------------
// 1. Deterministic mock (zero spend — used by ALL unit tests)
// ---------------------------------------------------------------------------

/**
 * Returns a deterministic mock ChunkerPort.
 *
 * Lookup key: sorted item ids joined with "|". Missing item sets fall back to a
 * concatenated-first-sentences chunk so tests surface unfixtured cases.
 *
 * determinism: same item id set → identical chunk on every call.
 */
export function createChunkerMock(fixtures: ChunkerFixtures): ChunkerPort {
  return {
    id: "chunker.mock",
    async recode(
      items: { id: string; text: string }[],
      _goal: string,
      _maxTokens: number
    ): Promise<RecodeChunk> {
      const key = chunkerFixtureKey(items);
      const fixtured = fixtures[key];
      if (fixtured !== undefined) {
        return fixtured;
      }
      // Deterministic fallback: first sentence (or first 80 chars) of each item, concatenated
      const fallbackChunk = items
        .map((item) => {
          const firstSentence = item.text.split(/[.!?]/)[0] ?? item.text;
          return firstSentence.slice(0, 80).trim();
        })
        .filter(Boolean)
        .join(" | ");
      return {
        chunk: fallbackChunk || "(empty)",
        coversIds: items.map((i) => i.id),
        estTokens: Math.ceil(fallbackChunk.length / 4)
      };
    }
  };
}

// ---------------------------------------------------------------------------
// 2. Provider-backed adapter (real LLM judgment — live agent only)
// ---------------------------------------------------------------------------

/**
 * Extracts plain text from a ModelResponse.content (string | ContentPart[]).
 */
function extractText(content: ModelResponse["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p): p is { type: "text"; text: string } & typeof p => p.type === "text" && "text" in p)
    .map((p) => (p as { type: "text"; text: string }).text)
    .join("");
}

/**
 * Attempt to parse JSON from model output. Returns null on failure (never throws).
 */
function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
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

/** Rough token estimate: ~4 chars per token. */
function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Provider-backed ChunkerPort.
 *
 * Builds a structured-output ModelRequest asking the provider to compress the
 * raw items into one dense chunk within the token budget. Parses the JSON response
 * and fails closed to a concatenated-first-sentences fallback on parse failure —
 * never throws into the hot loop.
 */
export function createChunkerFromProvider(
  provider: ModelProvider,
  judgeAgent: AgentSpec
): ChunkerPort {
  return {
    id: `chunker.provider.${provider.id}`,
    async recode(
      items: { id: string; text: string }[],
      goal: string,
      maxTokens: number
    ): Promise<RecodeChunk> {
      const itemLines = items.map((i) => `[${i.id}] ${i.text}`).join("\n");
      const allIds = items.map((i) => i.id);

      const prompt = [
        "You are a semantic chunker for an AI agent's working memory.",
        "",
        `Goal: ${goal}`,
        `Token budget: ${maxTokens} tokens (~${maxTokens * 4} characters)`,
        "",
        "Raw items to compress:",
        itemLines,
        "",
        "Compress these items into ONE dense, meaning-bearing chunk.",
        "Preserve goal-relevant information. Do NOT simply truncate.",
        "",
        "Return ONLY a JSON object with these exact fields:",
        '{ "chunk": "<compressed text>", "coversIds": ["<id>", ...], "estTokens": <integer> }',
        "coversIds must be a subset of the provided item ids."
      ].join("\n");

      const request: ModelRequest = {
        agent: judgeAgent,
        messages: [{ role: "user", content: prompt }],
        tools: [],
        modalities: ["text"]
      };

      let response: ModelResponse;
      try {
        response = await generateViaStream(provider, request, { stream: spendBudgetLedgerForProvider(provider) === undefined });
      } catch {
        return fallbackChunk(items, allIds);
      }

      const text = extractText(response.content);
      const parsed = tryParseJson(text);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return fallbackChunk(items, allIds);
      }
      const obj = parsed as Record<string, unknown>;
      const chunk = typeof obj["chunk"] === "string" && obj["chunk"].length > 0
        ? obj["chunk"]
        : null;
      if (chunk === null) {
        return fallbackChunk(items, allIds);
      }
      const rawIds = Array.isArray(obj["coversIds"])
        ? (obj["coversIds"] as unknown[]).filter((id): id is string => typeof id === "string")
        : [];
      const coversIds = rawIds.length > 0 ? rawIds : allIds;
      const estTokens =
        typeof obj["estTokens"] === "number" && Number.isFinite(obj["estTokens"])
          ? Math.max(1, Math.round(obj["estTokens"]))
          : estimateTokens(chunk);

      return { chunk, coversIds, estTokens };
    }
  };
}

function fallbackChunk(
  items: { id: string; text: string }[],
  allIds: string[]
): RecodeChunk {
  const text = items
    .map((i) => {
      const first = i.text.split(/[.!?]/)[0] ?? i.text;
      return first.slice(0, 80).trim();
    })
    .filter(Boolean)
    .join(" | ");
  const chunk = text || "(empty)";
  return {
    chunk,
    coversIds: allIds,
    estTokens: estimateTokens(chunk)
  };
}
