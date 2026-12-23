import type { JsonObject, JsonValue, Message, ToolCall } from "./types.js";

/**
 * Interleaved reasoning on Chat Completions routes.
 *
 * Some reasoning models served over Chat Completions return their thinking as a `reasoning_content` string next to
 * `content` and `tool_calls`, and expect it back on that assistant message in the following requests of a tool loop,
 * so the model resumes from its own reasoning instead of re-deriving it each turn. GLM-5 is one: its models.dev entry
 * says `interleaved: { field: "reasoning_content" }`, and OpenCode replays the field for such models. On Vertex
 * model-as-a-service (probed 2026-10-18) GLM-5 returns it with tool calls, streamed (`delta.reasoning_content`) and
 * not (`message.reasoning_content`). Omega's Chat Completions provider dropped it.
 *
 * The text rides on the first tool call's `providerMetadata.chatCompletions.reasoningContent`, the seam Anthropic
 * thinking and Responses reasoning use, so it survives the runtime's transcript and session checkpoints. A provider
 * captures and replays it unless it opts out with `replayReasoningContent: false`; it is not sent as a tool call's `extra_content`, not on a tool
 * message, and not to another vendor.
 */
export const CHAT_COMPLETIONS_REPLAY_METADATA_KEY = "chatCompletions";

/** The reasoning one response carried, in the field it came in. */
export interface ChatCompletionsReasoningCapture {
  /** `reasoning_details`, an array that may be empty, unmodified and in order. */
  readonly details?: readonly JsonValue[];
  /** `reasoning`, a string. */
  readonly reasoning?: string;
  /** `reasoning_content`, a string. */
  readonly reasoningContent?: string;
  /** The request origin (base URL and model id) that returned this reasoning. Echoed only back to that origin. */
  readonly origin?: string;
}

/**
 * Picks the one reasoning field a response carried: `reasoning_details` (an array, even an empty one), else a
 * non-empty `reasoning` string, else a non-empty `reasoning_content` string. It keys on what the response carried, not
 * on the provider.
 */
export function pickChatCompletionsReasoning(found: {
  readonly details?: readonly JsonValue[] | undefined;
  readonly reasoning?: string | undefined;
  readonly reasoningContent?: string | undefined;
}): ChatCompletionsReasoningCapture | undefined {
  if (found.details !== undefined) return { details: found.details };
  if (typeof found.reasoning === "string" && found.reasoning.length > 0) return { reasoning: found.reasoning };
  if (typeof found.reasoningContent === "string" && found.reasoningContent.length > 0) return { reasoningContent: found.reasoningContent };
  return undefined;
}

/**
 * The tool calls with the captured reasoning attached to the first one; unchanged when there is no call or nothing to
 * keep. The details are the blocks the route returned, in order and untouched, because it wants the whole sequence
 * back unmodified.
 */
export function withChatCompletionsReasoning(
  toolCalls: ToolCall[],
  capture: ChatCompletionsReasoningCapture | undefined,
  origin?: string
): ToolCall[] {
  const [first, ...rest] = toolCalls;
  if (first === undefined || capture === undefined) {
    return toolCalls;
  }
  const existing = isJsonObject(first.providerMetadata) ? first.providerMetadata : {};
  return [{
    ...first,
    providerMetadata: {
      ...existing,
      [CHAT_COMPLETIONS_REPLAY_METADATA_KEY]: {
        ...(capture.details !== undefined ? { reasoningDetails: [...capture.details] } : {}),
        ...(capture.reasoning !== undefined ? { reasoning: capture.reasoning } : {}),
        ...(capture.reasoningContent !== undefined ? { reasoningContent: capture.reasoningContent } : {}),
        ...(origin !== undefined ? { reasoningOrigin: origin } : {})
      }
    }
  }, ...rest];
}

/** The reasoning captured with these tool calls, in the field it came in, or undefined when none carries any. */
export function chatCompletionsReasoningCaptureOf(toolCalls: readonly ToolCall[] | undefined): ChatCompletionsReasoningCapture | undefined {
  for (const call of toolCalls ?? []) {
    const meta = isJsonObject(call.providerMetadata) ? call.providerMetadata[CHAT_COMPLETIONS_REPLAY_METADATA_KEY] : undefined;
    if (!isJsonObject(meta)) continue;
    const found = pickChatCompletionsReasoning({
      ...(Array.isArray(meta.reasoningDetails) ? { details: meta.reasoningDetails } : {}),
      ...(typeof meta.reasoning === "string" ? { reasoning: meta.reasoning } : {}),
      ...(typeof meta.reasoningContent === "string" ? { reasoningContent: meta.reasoningContent } : {})
    });
    if (found !== undefined) return typeof meta.reasoningOrigin === "string" ? { ...found, origin: meta.reasoningOrigin } : found;
  }
  return undefined;
}

function reasoningDetailChars(detail: JsonValue): number {
  if (typeof detail === "string") return detail.length;
  if (isJsonObject(detail)) {
    let textChars = 0;
    if (typeof detail.text === "string") textChars += detail.text.length;
    if (typeof detail.summary === "string") textChars += detail.summary.length;
    if (typeof detail.thinking === "string") textChars += detail.thinking.length;
    if (typeof detail.data === "string") textChars += detail.data.length;
    if (textChars > 0) return textChars;
  }
  return JSON.stringify(detail).length;
}

/**
 * Characters of captured reasoning an assistant message carries; 0 for any other message. Context estimators add
 * it, because a provider that replays the reasoning sends it as input. The reasoning is counted and not cut.
 *
 * `pickChatCompletionsReasoning` echoes at most one field (`reasoning_details`, else `reasoning`, else
 * `reasoning_content`), so we measure the single active logical reasoning text without double-counting duplicate
 * fields or JSON-escaping wrapper overhead.
 */
export function replayedReasoningChars(message: Message): number {
  if (message.role !== "assistant") return 0;
  for (const call of message.toolCalls ?? []) {
    const meta = isJsonObject(call.providerMetadata) ? call.providerMetadata[CHAT_COMPLETIONS_REPLAY_METADATA_KEY] : undefined;
    if (!isJsonObject(meta)) continue;
    let maxChars = 0;
    if (typeof meta.reasoningContent === "string") maxChars = Math.max(maxChars, meta.reasoningContent.length);
    if (typeof meta.reasoning === "string") maxChars = Math.max(maxChars, meta.reasoning.length);
    if (Array.isArray(meta.reasoningDetails) && meta.reasoningDetails.length > 0) {
      let detailChars = 0;
      for (let i = 0; i < meta.reasoningDetails.length; i += 1) detailChars += reasoningDetailChars(meta.reasoningDetails[i]!);
      maxChars = Math.max(maxChars, detailChars);
    }
    if (maxChars > 0) return maxChars;
  }
  return 0;
}

/**
 * Shallow copy of an assistant message with `providerMetadata.chatCompletions` reasoning removed
 * from its `toolCalls`, preserving all other `providerMetadata` keys and returning the original
 * message untouched when it carries no captured Chat Completions reasoning.
 */
export function withoutChatCompletionsReasoning(message: Message): Message {
  if (message.role !== "assistant" || message.toolCalls === undefined || message.toolCalls.length === 0) {
    return message;
  }
  let changed = false;
  const toolCalls = message.toolCalls.map((call) => {
    if (!isJsonObject(call.providerMetadata) || !Object.hasOwn(call.providerMetadata, CHAT_COMPLETIONS_REPLAY_METADATA_KEY)) {
      return call;
    }
    changed = true;
    const { [CHAT_COMPLETIONS_REPLAY_METADATA_KEY]: _dropped, ...restMeta } = call.providerMetadata;
    if (Object.keys(restMeta).length === 0) {
      const { providerMetadata: _empty, ...restCall } = call;
      return restCall;
    }
    return { ...call, providerMetadata: restMeta };
  });
  return changed ? { ...message, toolCalls } : message;
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The origin a request is sent to, as the key of a reasoning capture: the base URL and the model id. The URL is
 * normalised (lower-case scheme and host, default port dropped, repeated and trailing slashes dropped) and keeps no
 * userinfo, query or fragment, so two spellings of one endpoint match and no credential reaches a stored
 * transcript. An unparsable URL falls back to its trimmed text with the userinfo and query cut out by pattern.
 */
export function normalizedRequestOrigin(baseUrl: string, model: string): string {
  let origin: string;
  try {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
    origin = `${url.protocol}//${url.host}${path}`;
  } catch {
    origin = baseUrl.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, "$1").replace(/[?#].*$/, "").replace(/\/{2,}/g, (run, at: number) => (at > 0 && baseUrl.slice(Math.max(0, at - 1), at) === ":" ? run : "/")).replace(/\/+$/, "");
  }
  return `${origin}|${model}`;
}

/**
 * DeepSeek's thinking models answer 400 to a request with `tools` when an assistant message has no
 * `reasoning_content`, also when that message called no tool (api-docs.deepseek.com/guides/thinking_mode, read
 * 2026-12-23). Omega keeps the reasoning of tool calls only, so on DeepSeek's own API every other assistant message
 * gets an empty one, which is what OpenCode sends too. `deepseek-chat` does not think and `deepseek-reasoner` refused
 * the field: their requests stay as they were. `on` is false for a request without tools, where the field is ignored.
 */
export function withDeepSeekReasoningField<T>(on: boolean, route: { readonly baseUrl: string; readonly model: string }, messages: T): T {
  if (!on || /^deepseek-(?:chat|reasoner)$/.test(route.model) || !isDeepSeekApi(route.baseUrl) || !Array.isArray(messages)) return messages;
  return messages.map((message: JsonObject) =>
    message.role === "assistant" && message.reasoning_content === undefined ? { ...message, reasoning_content: "" } : message) as T;
}

function isDeepSeekApi(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === "api.deepseek.com";
  } catch {
    return false;
  }
}
