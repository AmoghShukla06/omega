/**
 * BriefSynthesizerPort — compressed fresh-start brief + frame-shift on stuck.
 *
 * Deep build #6 (fresh-start / incubation): provides the model-coupled synthesis
 * that recodes a compacted transcript + recalled lessons into a compressed brief
 * (goal, keyFacts, lessonsLearned, frameShift) for a clean-slate re-approach.
 * The frameShift is the genuinely new piece — the model is asked to propose a
 * DIFFERENT approach than the one that got stuck.
 *
 * Ships TWO bound impls behind the identical interface:
 *   - createBriefSynthesizerMock(fixtures)       — deterministic; zero spend; CI default
 *   - createBriefSynthesizerFromProvider(...)    — real adapter over ModelProvider.generate
 */
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import { spendBudgetLedgerForProvider } from "./spend-budget.js";
import { generateViaStream } from "./streaming.js";

// ---------------------------------------------------------------------------
// Port interface
// ---------------------------------------------------------------------------

export interface SynthesizedBrief {
  /** Key facts the agent must carry into the fresh start. */
  readonly keyFacts: readonly string[];
  /** Lessons learned from the failed attempt (for the fresh-start seed). */
  readonly lessonsLearned: readonly string[];
  /**
   * A deliberate frame-shift: a different approach the agent should try,
   * explicitly NOT the one that got stuck.
   */
  readonly frameShift: string;
}

export interface BriefSynthesizerPort {
  /** Stable identity for diagnostics / determinism. */
  readonly id: string;
  /**
   * Synthesize a compressed fresh-start brief from the stuck context.
   *
   * @param input  The stuck context: current goal, recalled lessons, stuck reason,
   *               and a pre-compacted summary of the transcript's key events.
   * @returns      A compressed brief: key facts, lessons, and a frame-shift.
   */
  synthesize(input: {
    goal: string;
    lessons: readonly string[];
    stuckReason: string;
    compactionSummary: string;
  }): Promise<SynthesizedBrief>;
}

// ---------------------------------------------------------------------------
// Fixture shape for the mock
// ---------------------------------------------------------------------------

/**
 * Fixture map keyed by `${goal}::${stuckReason}` → SynthesizedBrief.
 * Unknown keys fall back to a minimal safe default.
 */
export type BriefSynthesizerFixtures = Record<string, SynthesizedBrief>;

// ---------------------------------------------------------------------------
// 1. Deterministic mock (zero spend — used by ALL unit tests)
// ---------------------------------------------------------------------------

/**
 * Returns a deterministic mock BriefSynthesizerPort.
 *
 * Lookup key: `${goal}::${stuckReason}`. Missing keys fall back to a safe
 * minimal brief so tests surface unfixtured cases.
 *
 * determinism: same (goal, stuckReason) → identical brief on every call.
 */
export function createBriefSynthesizerMock(
  fixtures: BriefSynthesizerFixtures
): BriefSynthesizerPort {
  return {
    id: "brief-synthesizer.mock",
    async synthesize(input: {
      goal: string;
      lessons: readonly string[];
      stuckReason: string;
      compactionSummary: string;
    }): Promise<SynthesizedBrief> {
      const key = `${input.goal}::${input.stuckReason}`;
      const fixtured = fixtures[key];
      if (fixtured !== undefined) {
        return fixtured;
      }
      // Safe fail-closed default: minimal brief preserving goal
      return {
        keyFacts: [`goal: ${input.goal}`],
        lessonsLearned: input.lessons.slice(0, 3),
        frameShift: "mock: try a different approach than the one that got stuck"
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

/** Safe default when parsing fails (fail-closed). */
function failClosedBrief(goal: string, lessons: readonly string[]): SynthesizedBrief {
  return {
    keyFacts: [`goal: ${goal}`],
    lessonsLearned: lessons.slice(0, 3),
    frameShift: "synthesis-failed: retry with a different approach"
  };
}

/**
 * Provider-backed BriefSynthesizerPort.
 *
 * Builds a structured-output ModelRequest asking the provider to synthesize a
 * compressed fresh-start brief with a deliberate frame-shift. Parses the JSON
 * response and fails closed to a minimal brief on any parse failure — never
 * throws into the hot loop.
 */
export function createBriefSynthesizerFromProvider(
  provider: ModelProvider,
  judgeAgent: AgentSpec
): BriefSynthesizerPort {
  return {
    id: `brief-synthesizer.provider.${provider.id}`,
    async synthesize(input: {
      goal: string;
      lessons: readonly string[];
      stuckReason: string;
      compactionSummary: string;
    }): Promise<SynthesizedBrief> {
      const lessonsText =
        input.lessons.length > 0
          ? input.lessons.map((l, i) => `${i + 1}. ${l}`).join("\n")
          : "(no prior lessons)";

      const prompt = [
        "You are a fresh-start synthesizer for an AI agent that got stuck.",
        "",
        `Goal: ${input.goal}`,
        `Stuck reason: ${input.stuckReason}`,
        "",
        "Transcript summary (key events from the stuck attempt):",
        input.compactionSummary,
        "",
        "Recalled lessons from prior runs:",
        lessonsText,
        "",
        "Synthesize a compressed fresh-start brief for the agent to re-approach.",
        "The frameShift MUST propose a DIFFERENT approach than the one that got stuck.",
        "",
        "Return ONLY a JSON object with these exact fields:",
        '{ "keyFacts": ["<fact>", ...], "lessonsLearned": ["<lesson>", ...], "frameShift": "<different approach>" }',
        "keyFacts: 3-7 essential facts the agent must know.",
        "lessonsLearned: 1-5 lessons from the stuck attempt.",
        "frameShift: one clear sentence describing a NEW approach."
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
        return failClosedBrief(input.goal, input.lessons);
      }

      const text = extractText(response.content);
      const parsed = tryParseJson(text);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return failClosedBrief(input.goal, input.lessons);
      }
      const obj = parsed as Record<string, unknown>;

      const keyFacts = Array.isArray(obj["keyFacts"])
        ? (obj["keyFacts"] as unknown[]).filter((f): f is string => typeof f === "string")
        : [];
      const lessonsLearned = Array.isArray(obj["lessonsLearned"])
        ? (obj["lessonsLearned"] as unknown[]).filter((l): l is string => typeof l === "string")
        : [];
      const frameShift =
        typeof obj["frameShift"] === "string" && obj["frameShift"].length > 0
          ? obj["frameShift"]
          : "retry with a different approach";

      if (keyFacts.length === 0) {
        return failClosedBrief(input.goal, input.lessons);
      }

      return { keyFacts, lessonsLearned, frameShift };
    }
  };
}
