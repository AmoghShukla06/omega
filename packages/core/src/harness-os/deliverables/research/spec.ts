/**
 * @module harness-os/deliverables/research/spec
 *
 * `generateResearchSpec` — drive a {@link ModelProvider} (the house Vertex Gemini provider in production) to
 * produce a structured {@link ResearchSpec} from a research brief. The provider is INJECTED, never constructed
 * here, so this module is model-agnostic and hermetically testable with a stub provider.
 *
 * Determinism: the call runs at `temperature: 0`. The model is still not byte-stable across calls, so the
 * PROVABLE guarantee is downstream — once a spec exists, its render is a pure, re-verifiable function of it
 * (see `./render.ts`). Here we just extract JSON and normalize it into a valid, consolidated report spec.
 */

import type { AgentSpec, ContentPart, JsonObject, ModelProvider, ModelRequest } from "../../../types.js";
import { ResearchError } from "./errors.js";
import { normalizeResearchSpec } from "./normalize.js";
import { researchSystemPrompt, researchUserPrompt } from "./prompt.js";
import type { ResearchGenerationInput, ResearchSpec } from "./types.js";

/** Options for {@link generateResearchSpec}. */
export interface GenerateResearchSpecOptions {
  /** Abort signal forwarded to the model call. */
  readonly signal?: AbortSignal;
  /** Sampling temperature. Default 0 (deterministic-ish). */
  readonly temperature?: number;
  /**
   * Native reasoning effort for the model call. A deep report benefits from planning, so this defaults to
   * `"low"` (a light budget) rather than the doc engine's empty string. Set `""` to disable.
   */
  readonly reasoningEffort?: string;
}

/** The minimal agent spec the provider requires; the research instruction lives in the system message. */
const RESEARCH_AGENT: AgentSpec = {
  id: "omega-research-analyst",
  name: "Omega Research Analyst",
  instructions: "Investigate a question and produce a structured, citation-grounded research report as strict JSON.",
  model: "gemini-3.5-flash"
};

/**
 * Generate + normalize a {@link ResearchSpec} from an input brief using the injected provider. Throws
 * {@link ResearchError} `generation_failed` only when the model returns no extractable JSON object at all — a
 * merely-messy object is repaired + consolidated by the normalizer.
 */
export async function generateResearchSpec(
  provider: ModelProvider,
  input: ResearchGenerationInput,
  options: GenerateResearchSpecOptions = {}
): Promise<ResearchSpec> {
  const prompt = input.prompt?.trim();
  if (prompt === undefined || prompt.length === 0) {
    throw new ResearchError("generation_failed", "A non-empty prompt is required to generate a research report.");
  }
  const request: ModelRequest = {
    agent: RESEARCH_AGENT,
    messages: [
      { role: "system", content: researchSystemPrompt() },
      { role: "user", content: researchUserPrompt(input) }
    ],
    tools: [],
    modalities: ["text"],
    temperature: options.temperature ?? 0,
    reasoningEffort: options.reasoningEffort ?? "low",
    ...(options.signal !== undefined ? { signal: options.signal } : {})
  };

  let text: string;
  try {
    const response = await provider.generate(request);
    text = contentToText(response.content);
  } catch (error) {
    throw new ResearchError(
      "generation_failed",
      `Research model call failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const parsed = extractJsonObject(text);
  if (parsed === undefined) {
    throw new ResearchError("generation_failed", "The model did not return a JSON research object.", { sample: text.slice(0, 240) });
  }
  return normalizeResearchSpec(parsed, { input, generator: provider.id });
}

/** Flatten a model response `content` (string or content parts) to text. */
function contentToText(content: string | ContentPart[]): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("");
  }
  return "";
}

/**
 * Extract the first balanced top-level JSON object from a model response, tolerating a stray ```json fence,
 * leading prose, or trailing text. Returns undefined when no parseable object is present. Module-internal (the
 * doc/deck engines already export this name; a collision at the package barrel would break declaration emit).
 */
function extractJsonObject(text: string): JsonObject | undefined {
  const stripped = stripCodeFence(text);
  const direct = tryParseObject(stripped);
  if (direct !== undefined) {
    return direct;
  }
  const start = stripped.indexOf("{");
  if (start < 0) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return tryParseObject(stripped.slice(start, i + 1));
      }
    }
  }
  return undefined;
}

function stripCodeFence(text: string): string {
  const fence = /```(?:json)?\s*(?!\s)([\s\S]*?)```/i.exec(text);
  return fence !== null ? fence[1]!.trim() : text.trim();
}

function tryParseObject(text: string): JsonObject | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return isRecord(value) ? (value as JsonObject) : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
