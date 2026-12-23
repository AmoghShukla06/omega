/**
 * @module harness-os/deliverables/doc/spec
 *
 * `generateDocSpec` — drive a {@link ModelProvider} (the house Vertex Gemini provider in production) to produce
 * a structured {@link DocSpec} from a brief. The provider is INJECTED, never constructed here, so this module
 * is model-agnostic and hermetically testable with a stub provider.
 *
 * Determinism: the call runs at `temperature: 0`. The model is still not byte-stable across calls, so the
 * PROVABLE guarantee is downstream — once a spec exists, its render is a pure, re-verifiable function of it
 * (see `./render.ts` + `./store.ts`). Here we just extract JSON and normalize it into a valid spec.
 */

import type { AgentSpec, JsonObject, ModelProvider, ModelRequest } from "../../../types.js";
import { askForJsonObject, type JsonObjectReply } from "../json-reply.js";
import { DocError } from "./errors.js";
import { normalizeDocSpec } from "./normalize.js";
import { docSystemPrompt, docUserPrompt } from "./prompt.js";
import type { DocGenerationInput, DocSpec } from "./types.js";

/** Options for {@link generateDocSpec}. */
export interface GenerateDocSpecOptions {
  /** Abort signal forwarded to the model call. */
  readonly signal?: AbortSignal;
  /** Sampling temperature. Default 0 (deterministic-ish). */
  readonly temperature?: number;
}

/** The minimal agent spec the provider requires; the document instruction lives in the system message. */
const DOC_AGENT: AgentSpec = {
  id: "omega-doc-architect",
  name: "Omega Document Architect",
  instructions: "Generate structured long-form documents as strict JSON.",
  model: "gemini-3.5-flash"
};

/**
 * Generate + normalize a {@link DocSpec} from an input brief using the injected provider. Throws
 * {@link DocError} `generation_failed` only when neither the reply nor the one repair reply holds a JSON object — a
 * merely-messy object is repaired by the normalizer.
 */
export async function generateDocSpec(
  provider: ModelProvider,
  input: DocGenerationInput,
  options: GenerateDocSpecOptions = {}
): Promise<DocSpec> {
  const prompt = input.prompt?.trim();
  if (prompt === undefined || prompt.length === 0) {
    throw new DocError("generation_failed", "A non-empty prompt is required to generate a document.");
  }
  const request: ModelRequest = {
    agent: DOC_AGENT,
    messages: [
      { role: "system", content: docSystemPrompt() },
      { role: "user", content: docUserPrompt(input) }
    ],
    tools: [],
    modalities: ["text"],
    temperature: options.temperature ?? 0,
    // A structured JSON document needs no chain-of-thought; keep the call cheap + closer to deterministic.
    reasoningEffort: "",
    ...(options.signal !== undefined ? { signal: options.signal } : {})
  };

  // One repair turn when the reply holds no complete JSON object (prose, or an object cut off at the output cap).
  let reply: JsonObjectReply;
  try {
    reply = await askForJsonObject(provider, request, extractJsonObject);
  } catch (error) {
    throw new DocError("generation_failed", `Document model call failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { text, parsed } = reply;
  if (parsed === undefined) {
    throw new DocError("generation_failed", "The model did not return a JSON document object.", { sample: text.slice(0, 240) });
  }
  return normalizeDocSpec(parsed, { input, generator: provider.id });
}

/**
 * Extract the first balanced top-level JSON object from a model response, tolerating a stray ```json fence,
 * leading prose, or trailing text. Returns undefined when no parseable object is present. Module-internal
 * (deck already exports this name; a collision at the package barrel would break declaration emit).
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
