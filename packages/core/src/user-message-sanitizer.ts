/**
 * Normalize user-authored message text before it enters a transcript or a provider request.
 *
 * Strings that come from a terminal, argv, JSONL, or an SDK caller can contain bytes that are not
 * valid message text. Keep ordinary whitespace (including tabs, newlines, and carriage returns),
 * but remove NUL, terminal control bytes, and C1 controls. Lone UTF-16 surrogates are replaced
 * explicitly; they are the string-level representation of malformed UTF-8 after decoding and must
 * never reach a provider as an unpaired code unit.
 */
import type { ContentPart, Message } from "./types.js";

/** One text with the characters {@link sanitizeUserMessageText} removed or replaced, and how many of each. */
export interface SanitizedUserMessageText {
  readonly text: string;
  readonly removedControlCharacters: number;
  readonly replacedInvalidUnicode: number;
  readonly changed: boolean;
}

/** One message's content after {@link sanitizeUserMessageContent}, and what was removed or replaced. */
export interface SanitizedUserMessageContent {
  readonly content: string | ContentPart[];
  readonly removedControlCharacters: number;
  readonly replacedInvalidUnicode: number;
  readonly changed: boolean;
}

/** A message list after {@link sanitizeUserMessages}: user messages cleaned, every other message unchanged. */
export interface SanitizedUserMessages {
  readonly messages: Message[];
  readonly removedControlCharacters: number;
  readonly replacedInvalidUnicode: number;
  readonly changed: boolean;
}

function isUnsafeControl(codePoint: number): boolean {
  // Preserve horizontal tab, line feed, and carriage return: they are message whitespace. Every
  // other C0 byte, DEL, and C1 byte is removed rather than handed to a provider or transcript.
  return (
    codePoint <= 0x08 ||
    (codePoint >= 0x0b && codePoint <= 0x0c) ||
    (codePoint >= 0x0e && codePoint <= 0x1f) ||
    codePoint === 0x7f ||
    (codePoint >= 0x80 && codePoint <= 0x9f)
  );
}

/** Remove NUL, terminal control and C1 control characters and replace lone surrogates, keeping tabs and newlines. */
export function sanitizeUserMessageText(text: string): SanitizedUserMessageText {
  let output = "";
  let removedControlCharacters = 0;
  let replacedInvalidUnicode = 0;
  let changed = false;
  let copiedThrough = 0;

  for (let index = 0; index < text.length; ) {
    const codeUnit = text.charCodeAt(index);
    const isHighSurrogate = codeUnit >= 0xd800 && codeUnit <= 0xdbff;
    const isLowSurrogate = codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
    if (isHighSurrogate || isLowSurrogate) {
      const hasPair =
        isHighSurrogate &&
        index + 1 < text.length &&
        text.charCodeAt(index + 1) >= 0xdc00 &&
        text.charCodeAt(index + 1) <= 0xdfff;
      if (hasPair) {
        index += 2;
        continue;
      }
      if (copiedThrough < index) output += text.slice(copiedThrough, index);
      output += "\ufffd";
      replacedInvalidUnicode += 1;
      changed = true;
      index += 1;
      copiedThrough = index;
      continue;
    }
    if (isUnsafeControl(codeUnit)) {
      if (copiedThrough < index) output += text.slice(copiedThrough, index);
      removedControlCharacters += 1;
      changed = true;
      index += 1;
      copiedThrough = index;
      continue;
    }
    index += 1;
  }

  if (!changed)
    return { text, removedControlCharacters: 0, replacedInvalidUnicode: 0, changed: false };
  output += text.slice(copiedThrough);
  return { text: output, removedControlCharacters, replacedInvalidUnicode, changed: true };
}

function sanitizeContentPart(part: ContentPart): {
  readonly part: ContentPart;
  readonly removedControlCharacters: number;
  readonly replacedInvalidUnicode: number;
  readonly changed: boolean;
} {
  if (part.type !== "text")
    return { part, removedControlCharacters: 0, replacedInvalidUnicode: 0, changed: false };
  const sanitized = sanitizeUserMessageText(part.text);
  return sanitized.changed
    ? {
        part: { ...part, text: sanitized.text },
        removedControlCharacters: sanitized.removedControlCharacters,
        replacedInvalidUnicode: sanitized.replacedInvalidUnicode,
        changed: true,
      }
    : { part, removedControlCharacters: 0, replacedInvalidUnicode: 0, changed: false };
}

/** {@link sanitizeUserMessageText} over a message's text content, string or text parts; other parts are kept. */
export function sanitizeUserMessageContent(
  content: string | ContentPart[],
): SanitizedUserMessageContent {
  if (typeof content === "string") {
    const sanitized = sanitizeUserMessageText(content);
    return {
      content: sanitized.text,
      removedControlCharacters: sanitized.removedControlCharacters,
      replacedInvalidUnicode: sanitized.replacedInvalidUnicode,
      changed: sanitized.changed,
    };
  }
  let changed = false;
  let removedControlCharacters = 0;
  let replacedInvalidUnicode = 0;
  const parts = content.map((part) => {
    const sanitized = sanitizeContentPart(part);
    removedControlCharacters += sanitized.removedControlCharacters;
    replacedInvalidUnicode += sanitized.replacedInvalidUnicode;
    changed ||= sanitized.changed;
    return sanitized.part;
  });
  return {
    content: changed ? parts : content,
    removedControlCharacters,
    replacedInvalidUnicode,
    changed,
  };
}

/** {@link sanitizeUserMessageContent} over every user message of a list. */
export function sanitizeUserMessages(messages: readonly Message[]): SanitizedUserMessages {
  let changed = false;
  let removedControlCharacters = 0;
  let replacedInvalidUnicode = 0;
  const sanitizedMessages = messages.map((message) => {
    if (message.role !== "user") return message;
    const sanitized = sanitizeUserMessageContent(message.content);
    removedControlCharacters += sanitized.removedControlCharacters;
    replacedInvalidUnicode += sanitized.replacedInvalidUnicode;
    if (!sanitized.changed) return message;
    changed = true;
    return { ...message, content: sanitized.content };
  });
  return {
    messages: changed ? sanitizedMessages : [...messages],
    removedControlCharacters,
    replacedInvalidUnicode,
    changed,
  };
}

/** A one-line notice of what a sanitization removed or replaced, or `undefined` when it changed nothing. */
export function formatUserMessageSanitizationNotice(
  result: Pick<SanitizedUserMessageText, "removedControlCharacters" | "replacedInvalidUnicode">,
): string | undefined {
  const parts: string[] = [];
  if (result.removedControlCharacters > 0)
    parts.push(
      `${result.removedControlCharacters} control ${result.removedControlCharacters === 1 ? "character" : "characters"} removed`,
    );
  if (result.replacedInvalidUnicode > 0)
    parts.push(
      `${result.replacedInvalidUnicode} invalid Unicode ${result.replacedInvalidUnicode === 1 ? "code unit" : "code units"} replaced`,
    );
  return parts.length > 0
    ? `Unsafe input sanitized before sending: ${parts.join("; ")}.`
    : undefined;
}
