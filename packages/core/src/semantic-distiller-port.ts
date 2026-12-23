/**
 * SemanticDistillerPort — episodic → semantic lesson recoding.
 *
 * Deep build #4 (CLS consolidation): provides the model-coupled recoding that
 * transforms raw episodic memory entries into durable semantic lessons — turning
 * many raw failed-command episodes into one lesson like "X approach fails because
 * Y; prefer Z". This is the upgrade over tag-clustering in reconcileMemory.
 *
 * Ships TWO bound impls behind the identical interface:
 *   - createSemanticDistillerMock(fixtures)       — deterministic; zero spend; CI default
 *   - createSemanticDistillerFromProvider(...)    — real adapter over ModelProvider.generate
 */
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// ---------------------------------------------------------------------------
// Port interface
// ---------------------------------------------------------------------------

export interface DistilledLesson {
  /** The durable semantic lesson extracted from the episodes. */
  readonly lesson: string;
  /** The episode ids that were consumed to produce this lesson. */
  readonly sourceIds: readonly string[];
  /** Importance weight in [0, 1] — how strongly this lesson should be retained. */
  readonly importance: number;
}

export interface SemanticDistillerPort {
  /** Stable identity for diagnostics / determinism. */
  readonly id: string;
  /**
   * Distill a cluster of episodic memory entries into durable semantic lessons.
   *
   * @param episodes  The episodic entries to recode (each has a stable id + content text).
   * @param goal      The agent's current goal (used to weight importance).
   * @returns         One or more distilled lessons, each carrying the source episode ids.
   */
  distill(
    episodes: { id: string; content: string }[],
    goal: string
  ): Promise<DistilledLesson[]>;
}

// ---------------------------------------------------------------------------
// Fixture shape for the mock
// ---------------------------------------------------------------------------

/**
 * Fixture map keyed by the sorted episode ids joined with "|" → DistilledLesson[].
 * Unknown episode clusters fall back to a safe single-lesson default.
 */
export type SemanticDistillerFixtures = Record<string, DistilledLesson[]>;

/** Produce the stable fixture key for a set of episodes. */
export function distillerFixtureKey(episodes: { id: string }[]): string {
  return episodes
    .map((e) => e.id)
    .slice()
    .sort()
    .join("|");
}

// ---------------------------------------------------------------------------
// 1. Deterministic mock (zero spend — used by ALL unit tests)
// ---------------------------------------------------------------------------

/**
 * Returns a deterministic mock SemanticDistillerPort.
 *
 * Lookup key: sorted episode ids joined with "|". Missing clusters fall back to a
 * single generic lesson so tests surface unfixtured cases explicitly.
 *
 * determinism: same episode id set → identical lesson on every call.
 */
export function createSemanticDistillerMock(
  fixtures: SemanticDistillerFixtures
): SemanticDistillerPort {
  return {
    id: "semantic-distiller.mock",
    async distill(
      episodes: { id: string; content: string }[],
      _goal: string
    ): Promise<DistilledLesson[]> {
      const key = distillerFixtureKey(episodes);
      const fixtured = fixtures[key];
      if (fixtured !== undefined) {
        return fixtured;
      }
      // Safe fail-closed default: a single low-importance generic lesson
      return [
        {
          lesson: "mock: no fixture for this episode cluster",
          sourceIds: episodes.map((e) => e.id),
          importance: 0.1
        }
      ];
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

function clamp01(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

/**
 * Provider-backed SemanticDistillerPort.
 *
 * Builds a structured-output ModelRequest asking the provider to distill episodic
 * entries into semantic lessons, parses the JSON array response, and fails closed
 * to a safe single-lesson default on any parse failure — never throws.
 */
export function createSemanticDistillerFromProvider(
  provider: ModelProvider,
  judgeAgent: AgentSpec
): SemanticDistillerPort {
  return {
    id: `semantic-distiller.provider.${provider.id}`,
    async distill(
      episodes: { id: string; content: string }[],
      goal: string
    ): Promise<DistilledLesson[]> {
      const episodeLines = episodes
        .map((e) => `[${e.id}] ${e.content}`)
        .join("\n");

      const prompt = [
        "You are a memory consolidation agent.",
        "",
        `Goal context: ${goal}`,
        "",
        "Episodic memory entries to consolidate:",
        episodeLines,
        "",
        "Distill these episodes into durable semantic lessons.",
        "Return ONLY a JSON array of lesson objects:",
        '[{ "lesson": "<lesson text>", "sourceIds": ["<ep-id>", ...], "importance": <0-1> }, ...]',
        "Each lesson should cover at least one episode. sourceIds must be a subset of the provided episode ids."
      ].join("\n");

      const request: ModelRequest = {
        agent: judgeAgent,
        messages: [{ role: "user", content: prompt }],
        tools: [],
        modalities: ["text"]
      };

      const allIds = episodes.map((e) => e.id);

      let response: ModelResponse;
      try {
        response = await generateViaStream(provider, request, { stream: spendBudgetLedgerForProvider(provider) === undefined });
      } catch {
        return failClosed(allIds);
      }

      const text = extractText(response.content);
      const parsed = tryParseJson(text);
      if (!Array.isArray(parsed) || parsed.length === 0) {
        return failClosed(allIds);
      }

      const results: DistilledLesson[] = [];
      for (const item of parsed) {
        if (typeof item !== "object" || item === null) continue;
        const obj = item as Record<string, unknown>;
        const lesson = typeof obj["lesson"] === "string" ? obj["lesson"] : "";
        if (lesson.length === 0) continue;
        const rawIds = Array.isArray(obj["sourceIds"])
          ? (obj["sourceIds"] as unknown[]).filter((id): id is string => typeof id === "string")
          : [];
        const sourceIds = rawIds.length > 0 ? rawIds : allIds;
        results.push({
          lesson,
          sourceIds,
          importance: clamp01(obj["importance"])
        });
      }

      return results.length > 0 ? results : failClosed(allIds);
    }
  };
}

function failClosed(allIds: string[]): DistilledLesson[] {
  return [
    {
      lesson: "consolidation-failed: no lesson could be extracted from episodes",
      sourceIds: allIds,
      importance: 0
    }
  ];
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { spendBudgetLedgerForProvider } from "./spend-budget.js";
import { generateViaStream } from "./streaming.js";
