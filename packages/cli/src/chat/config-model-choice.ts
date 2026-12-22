/**
 * The backend and model a chat config file names: which text is accepted.
 *
 * The project file (`.omega/chat.config.json`) comes with the repository, and both names are printed before the
 * directory is trusted: the header, the status line, the resume command. A name that holds a terminal escape sequence
 * or another control character is therefore not a name: it is left out when the file is read, so no surface has to
 * clean it, and the load reports which key was ignored without repeating its value.
 */
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import type { ChatConfigDiagnostic, ChatConfigDiagnosticSource } from "./config.js";

/** True for one line of text with no control character, escape sequence or bidirectional mark. */
export function isPlainConfigName(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\n") && !value.includes("\t") && sanitizeExternalTerminalText(value) === value;
}

/** One warning for each of `backend` and `model` that {@link isPlainConfigName} refuses. `raw` is the file as parsed. */
export function configNameDiagnostics(
  raw: Record<string, unknown> | undefined,
  source: ChatConfigDiagnosticSource,
  file: string
): ChatConfigDiagnostic[] {
  if (raw === undefined) return [];
  const chat = raw["chat"] !== null && typeof raw["chat"] === "object" ? (raw["chat"] as Record<string, unknown>) : raw;
  return (["backend", "model"] as const)
    .filter((key) => typeof chat[key] === "string" && !isPlainConfigName(chat[key]))
    .map((key) => ({
      code: "invalid-shape",
      source,
      file,
      path: key,
      message: `${source} chat config "${key}" ignored because it holds control characters.`
    }));
}
