/**
 * The first user message a saved chat session shows in the resume picker, derived in one place so the
 * session index and the full record scan give the same label.
 */
import {
  replaceControlCharsWithSpaces,
  sanitizeExternalTerminalText,
} from "./terminal-text-sanitizer.js";
import { opensTranscriptTurn } from "./transcript-turns.js";

/** The longest first user message a session summary carries (the picker shows about 60 of it). */
export const CHAT_SESSION_FIRST_MESSAGE_MAX_LENGTH = 120;

/**
 * The first question asked in a persisted transcript, as one display line: a `/compact` summary or a
 * steering row is not one; escape sequences and control characters are removed (the text is shown in
 * the terminal), whitespace runs collapsed, and the line bounded.
 */
export function chatSessionFirstMessage(transcript: unknown): string | undefined {
  if (!Array.isArray(transcript)) return undefined;
  for (const entry of transcript) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const content = row["content"];
    if (
      row["role"] !== "user" ||
      typeof content !== "string" ||
      !opensTranscriptTurn({ role: "user", content })
    )
      continue;
    const line = replaceControlCharsWithSpaces(sanitizeExternalTerminalText(content))
      .replace(/\s+/gu, " ")
      .trim();
    if (line.length > 0)
      return Array.from(line).slice(0, CHAT_SESSION_FIRST_MESSAGE_MAX_LENGTH).join("");
  }
  return undefined;
}
