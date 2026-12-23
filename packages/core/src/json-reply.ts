/**
 * Pull one JSON value out of a model reply, for `runJson`.
 *
 * Strict first: the whole reply (or a reply that is exactly one fenced block) must parse, and when it does
 * it is the answer. Only when it does not, the fallback candidates run in order: each fenced block in the
 * reply that parses (```json or a bare ```), then each balanced `{...}` or `[...]` span in the prose that
 * parses, scanned with awareness of JSON strings so a brace inside a string does not end the span. The
 * scan never starts inside a span that parsed, so a nested value is not a candidate of its own. With
 * `options.accept` (runJson passes its schema check), the first fallback candidate it accepts wins, so a
 * `[1]` citation marker before the real object is skipped; otherwise the first that parses wins. Schema
 * validation still runs on whatever is extracted.
 */
import type { JsonValue } from "./types.js";

/** Where the JSON came from: the whole reply, a fenced block inside it, or a bare span inside prose. */
export type JsonReplySource = "whole" | "fence" | "span";

export type JsonReplyExtraction =
  | { readonly ok: true; readonly value: JsonValue; readonly source: JsonReplySource }
  | { readonly ok: false; readonly error: string };

/** Options for {@link extractJsonFromReply}. */
export interface JsonReplyExtractionOptions {
  /** Picks among the fallback candidates: the first it returns true for wins. */
  readonly accept?: (value: JsonValue) => boolean;
}

const WHOLE_FENCE = /^```(?:json)?\s*(?!\s)(|[\s\S]*?\S)\s*```$/i;
const ANY_FENCE = /```(?:json)?[^\S\n]*(?![^\S\n])\n?([\s\S]*?)```/gi;
// Bounds the span scan so a long reply full of braces cannot make extraction quadratic for long.
const MAX_SPAN_STARTS = 64;

export function extractJsonFromReply(reply: string, options: JsonReplyExtractionOptions = {}): JsonReplyExtraction {
  const trimmed = reply.trim();
  const whole = WHOLE_FENCE.exec(trimmed)?.[1]?.trim() ?? trimmed;
  const strict = tryParse(whole);
  if (strict.ok) return { ok: true, value: strict.value, source: "whole" };

  let first: JsonReplyExtraction | undefined;
  for (const candidate of fallbackCandidates(trimmed)) {
    if (options.accept === undefined) return candidate;
    if (options.accept(candidate.value)) return candidate;
    first ??= candidate;
  }
  return first ?? { ok: false, error: strict.error };
}

type JsonReplyCandidate = Extract<JsonReplyExtraction, { ok: true }>;

// Each fenced block that parses, then each top-level balanced span that parses, in reply order.
function* fallbackCandidates(trimmed: string): Generator<JsonReplyCandidate> {
  for (const match of trimmed.matchAll(ANY_FENCE)) {
    const fenced = tryParse((match[1] ?? "").trim());
    if (fenced.ok) yield { ok: true, value: fenced.value, source: "fence" };
  }

  let starts = 0;
  for (let index = 0; index < trimmed.length && starts < MAX_SPAN_STARTS; index += 1) {
    const char = trimmed[index];
    if (char !== "{" && char !== "[") continue;
    starts += 1;
    const end = balancedEnd(trimmed, index);
    if (end === -1) continue;
    const span = tryParse(trimmed.slice(index, end + 1));
    if (!span.ok) continue;
    yield { ok: true, value: span.value, source: "span" };
    // Never start inside a span that parsed: its nested values are part of it, not candidates.
    index = end;
  }
}

function tryParse(text: string): { ok: true; value: JsonValue } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) as JsonValue };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// Index of the bracket that closes the one at `start`, or -1. Brackets inside JSON strings are skipped.
function balancedEnd(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") stack.push("}");
    else if (char === "[") stack.push("]");
    else if (char === "}" || char === "]") {
      if (stack.pop() !== char) return -1;
      if (stack.length === 0) return index;
    }
  }
  return -1;
}
