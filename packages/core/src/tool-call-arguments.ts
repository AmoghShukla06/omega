// A tool call's arguments as the JSON object a tool takes, read from what the provider returned: one concern,
// with no import beyond types, so every provider adapter can use it without an import cycle.

import type { JsonObject } from "./types.js";

const CONTROL_PROTOCOL_MARKERS = [
  "<|im_start|>", "<|im_end|>", "<|start_header_id|>", "<|end_header_id|>", "<|eot_id|>", "<|eom_id|>",
  "<|assistant|>", "<|user|>", "<|system|>", "<|tool|>", "<|start|>", "<|end|>", "<|channel|>",
  "<|message|>", "<|recipient|>", "<|call|>", "<|return|>", "<|python_tag|>", "<|constrain|>",
  "<|begin_of_text|>", "<|end_of_text|>", "<|endoftext|>", "<|tool_call|>", "<|tool_calls|>",
  "<|start_of_tool_call|>", "<|end_of_tool_call|>", "<|start_of_function_call|>", "<|end_of_function_call|>",
  "[INST]", "[/INST]", "<<SYS>>", "<</SYS>>", "[TOOL_CALL]", "[/TOOL_CALL]", "[TOOL_CALLS]", "[/TOOL_CALLS]", "[AVAILABLE_TOOLS]", "[/AVAILABLE_TOOLS]",
  "<tool_call>", "</tool_call>", "<function_call>", "</function_call>", "</function>",
  "<|START_OF_TURN_TOKEN|>", "<|END_OF_TURN_TOKEN|>", "<|CHATBOT_TOKEN|>", "<|USER_TOKEN|>", "<|SYSTEM_TOKEN|>",
  "<|START_OF_FUNCTION_CALL|>", "<|END_OF_FUNCTION_CALL|>", "<start_of_turn>", "<end_of_turn>",
  "<start_of_function_call>", "<end_of_function_call>", "<｜tool▁calls▁begin｜>", "<｜tool▁calls▁end｜>",
  "<｜tool▁call▁begin｜>", "<｜tool▁call▁argument▁begin｜>", "<｜tool▁call▁argument▁end｜>", "<｜tool▁call▁end｜>"
] as const;

const FUNCTION_MARKER = /^<function=[^>\r\n]{1,128}>$/u;
export const CONTROL_PROTOCOL_ARGUMENTS_ERROR =
  "arguments contain chat-template or tool-protocol control text; re-send the call without protocol markers";

// These fields are the payload a user is asking Omega to write, find, replace, or run. A protocol token is
// data there, not evidence that the model escaped its tool-call envelope. Keys are compared without case,
// "_" or "-", so oldText, old_text and old-text are one key.
const CONTENT_ARGUMENT_KEYS = new Set([
  "content", "contents", "body", "text", "note", "notes", "patch", "code", "command", "cmd", "stdin", "args", "html", "template",
  "oldstring", "newstring", "oldstr", "newstr", "oldtext", "newtext", "filetext", "inserttext", "find", "replace",
  "pattern", "glob", "query", "q", "search", "searchtext", "sql", "soql", "sosl", "jql", "cql", "hogql", "filterbyformula"
]);

function isContentArgumentKey(key: string): boolean {
  return CONTENT_ARGUMENT_KEYS.has(key.toLowerCase().replace(/[_-]/gu, ""));
}

function isStructuralProtocolSuffix(value: string): boolean {
  const suffix = value.trimStart();
  if (/^(?:assistant|user|system|tool|function|function_call|call|return)\b/iu.test(suffix)) return true;
  if (["\\", "[", "{", "<"].some((opener) => suffix.startsWith(opener))) return true;
  return CONTROL_PROTOCOL_MARKERS.some((marker) => suffix.startsWith(marker));
}

function looksLikeControlProtocolText(value: string): boolean {
  const text = value.trim();
  // A marker embedded in a command, prompt, or prose is valid user data. Only a marker
  // that starts the whole value can be the provider's leaked envelope.
  const marker = CONTROL_PROTOCOL_MARKERS.find((candidate) => text.startsWith(candidate));
  if (marker !== undefined) {
    const suffix = text.slice(marker.length);
    if (suffix.trim() === "" || isStructuralProtocolSuffix(suffix)) return true;
  }
  return FUNCTION_MARKER.test(text);
}

function containsControlProtocolMarker(value: unknown): boolean {
  // Provider objects are normally JSON, but native adapters can hand us shared or cyclic objects. Keep
  // this traversal iterative so a deeply nested provider response cannot exhaust the JavaScript stack.
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (looksLikeControlProtocolText(current)) return true;
      continue;
    }
    if (current === null || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const item of current) pending.push(item);
      continue;
    }
    for (const [key, child] of Object.entries(current)) {
      if (!isContentArgumentKey(key)) pending.push(child);
    }
  }
  return false;
}

function safeArguments(value: JsonObject): { arguments: JsonObject; argumentsError?: string } {
  return containsControlProtocolMarker(value)
    ? { arguments: {}, argumentsError: CONTROL_PROTOCOL_ARGUMENTS_ERROR }
    : { arguments: value };
}

/**
 * A tool call's arguments as a JSON object, plus `argumentsError` when the provider sent text that is not
 * one or when an otherwise-valid object contains leaked chat-template/tool-protocol text. An object
 * (Ollama's native API sends one) is kept as it is when it is safe. Empty or whitespace-only text means no
 * arguments and is not an error. The runtime answers a call that carries `argumentsError` with a tool error
 * naming the problem, so the model can re-issue the call; running the tool with `{}` instead used to surface
 * as a misleading "missing field" denial, or ran the tool on its defaults.
 */
export function toolCallArguments(value: unknown): { arguments: JsonObject; argumentsError?: string } {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return safeArguments(value as JsonObject);
  }
  if (typeof value !== "string" || value.trim() === "") {
    return { arguments: {} };
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return safeArguments(parsed as JsonObject);
    }
    return { arguments: {}, argumentsError: `arguments must be a JSON object, got ${Array.isArray(parsed) ? "an array" : typeof parsed}` };
  } catch (error) {
    return { arguments: {}, argumentsError: `arguments are not valid JSON (${(error as Error).message}; ${value.length} characters)` };
  }
}
