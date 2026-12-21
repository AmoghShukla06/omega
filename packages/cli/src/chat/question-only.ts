/**
 * tell a question-only chat turn from one that states something worth keeping.
 *
 * A turn that only asks ("What is the vault code for agent a00911? Answer with the code only.") adds no fact to the
 * project. Stored as a workspace record, or turned into a task episode, it shares the next similar question's words
 * better than the fact that answers it, and in a shared project such copies fill every recall slot. Callers use this to
 * keep those turns in the session transcript only.
 */

const ANSWER_FORMAT_DIRECTIVE_RE = /^(?:answer|reply|respond|output|return|give|keep|be|write|provide)\b[^.!?]*\b(?:only|short|brief|concise|sentence|code|number|word|words|json|verbatim|directly)\b/i;
// Without a "?", only a wh-word followed by an auxiliary ("what is", "how do", "who's") reads as a question.
// A bare auxiliary start is not enough: "Do not deploy on Fridays." and "Will owns payments." are statements.
const INTERROGATIVE_START_RE = /^(?:(?:what|who|where|when|why|how|which|whose)(?:'s|\s+(?:is|are|was|were|do|does|did|can|could|would|will|should|has|have|had)\b)|tell\s+me\b|ask\s*:)/i;
const EXPLICIT_MEMORY_STATEMENT_RE = /^(?:please\s+)?(?:remember|note\s+that|keep\s+in\s+mind|store\s+this|save\s+this|for\s+future\s+sessions|fyi)\b/i;
const EXPLICIT_MEMORY_CORRECTION_RE = /^(?:correction\b[^:]{0,40}:|update\b[^:]{0,40}:|actually[,:\s]|scratch\s+that\b)/i;
const STATEMENT_INSIDE_RE = /\b(?:is\s+now|changed\s+to|remember\s+that|note\s+that)\b/i;

/**
 * True when the text only asks (questions, plus optional answer-format directives such as "Answer with the code only.")
 * and states nothing new. Empty text counts as question-only: it has nothing to store.
 */
export function isQuestionOnlyUserInput(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (EXPLICIT_MEMORY_STATEMENT_RE.test(trimmed) || EXPLICIT_MEMORY_CORRECTION_RE.test(trimmed)) return false;
  const sentences = trimmed
    .split(/(?<=[.!?])\s+|\r?\n+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const substantive = sentences.filter((sentence) => !ANSWER_FORMAT_DIRECTIVE_RE.test(sentence));
  // Only format directives ("Answer briefly.") and no question: that is an instruction, not a question.
  if (substantive.length === 0) return false;
  return substantive.every((sentence) => {
    if (STATEMENT_INSIDE_RE.test(sentence)) return false;
    if (sentence.endsWith("?")) return true;
    if (/^ask\s*:/iu.test(sentence)) return true;
    return INTERROGATIVE_START_RE.test(sentence) && !/[,:;]/u.test(sentence);
  });
}
