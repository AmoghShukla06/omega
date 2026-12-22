/**
 * the shared "too broad" guard for the chat lookup tools (`session_search`, `recall`). A query whose words are
 * all in one closed set of common words (articles, conjunctions, prepositions, auxiliaries), or a query of one
 * character, names no topic: a substring search for "the" lands in every row's header and a recall of "a" ranks noise.
 * The set is closed on purpose; topic words such as "dog", "name" or "me" pass.
 */
import { redactSensitiveText } from "./local-diagnostics.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

/** The closed set of common words. Do not extend it: every added word is a topic some user searches for. */
export const COMMON_QUERY_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "the",
  "and", "or", "but",
  "of", "to", "in", "on", "at", "for", "with", "by", "from",
  "is", "are", "was", "were", "be", "been", "do", "did", "does",
  "it", "this", "that"
]);

/** True when the trimmed query is one character, or every word in it is in {@link COMMON_QUERY_WORDS}. */
export function isTooBroadQuery(query: string): boolean {
  const trimmed = query.trim();
  if (trimmed.length === 0) return false;
  if ([...trimmed].length === 1) return true;
  const words = trimmed.toLowerCase().split(/[^\p{L}\p{N}']+/u).filter((word) => word.length > 0);
  return words.length > 0 && words.every((word) => COMMON_QUERY_WORDS.has(word));
}

/** The refusal kinds of the refusal envelope spec. */
export type RefusalKind = "policy" | "setup" | "trust" | "limit" | "auth" | "input";

/**
 * The refusal envelope: a MEMORY_ code in SCREAMING_SNAKE, the cause and the next step (one sentence each, at most 40
 * words, no secret, no stack trace, no home path), its kind, and optionally a repo-relative docs page and whether the
 * same call can succeed on retry.
 */
export interface RefusalEnvelope {
  readonly kind: RefusalKind;
  readonly code: string;
  readonly cause: string;
  readonly next: string;
  readonly docs?: string;
  readonly retryable?: boolean;
}

/**
 * Local stand-in for the Core `refusal()` constructor, which is not at this base. It builds the same envelope shape;
 * swap each call to the Core constructor once it is available. The cause and the next step pass through the secret
 * scrub and lose terminal escape sequences, so an interpolated part cannot carry a key or repaint a terminal.
 */
export function localRefusal(fields: RefusalEnvelope): RefusalEnvelope {
  const plain = (text: string): string => redactSensitiveText(sanitizeExternalTerminalText(text)).replace(/\s+/gu, " ").trim();
  return {
    kind: fields.kind,
    code: fields.code,
    cause: plain(fields.cause),
    next: plain(fields.next),
    ...(fields.docs !== undefined ? { docs: fields.docs } : {}),
    ...(fields.retryable !== undefined ? { retryable: fields.retryable } : {})
  };
}

/** The code for a lookup refused by {@link isTooBroadQuery}. */
export const MEMORY_QUERY_TOO_BROAD = "MEMORY_QUERY_TOO_BROAD" as const;

/** The envelope for a too-broad lookup; `next` names the step that answers the question instead. */
export function queryTooBroadRefusal(next: string): RefusalEnvelope {
  return localRefusal({
    kind: "input",
    code: MEMORY_QUERY_TOO_BROAD,
    cause: "The query has only common words such as \"the\" or \"a\", so it matches almost every stored line and names no topic.",
    next,
    docs: "https://docs.futureagi.com/docs/omega/chat/sessions-and-context",
    retryable: false
  });
}
