import { composeProviderText, carryProviderRequestMask } from "./provider-secret-mask.js"; import type {
  ContentPart,
  JsonObject,
  Message,
  Modality,
  ModelProvider,
  ModelRequest
} from "./types.js";

/**
 * A tool-result media contract is satisfied only by the intersection of the model's input
 * modalities and the transport's tool-role preservation capability. Both declarations are
 * required so wrappers and custom providers fail closed when the latter is absent.
 */
export function providerSupportsToolResultMedia(
  provider: ModelProvider,
  required: readonly Modality[]
): boolean {
  if (required.length === 0) return true;
  const supported = new Set(provider.supports);
  const toolResultMedia = new Set(provider.toolResultMedia ?? []);
  // A `search_result` is text with a source: the transport's declaration is enough, with no input modality to match.
  return required.every((modality) => (modality === "search_result" || supported.has(modality)) && toolResultMedia.has(modality));
}

/**
 * Project a request immediately before provider egress. Unsupported content becomes explicit text
 * placeholders while assistant tool calls and tool-result ids remain untouched. The persistent
 * runtime transcript and caller-owned request are never mutated, so switching back to a capable
 * provider can still replay the original pixels.
 */
export function projectModelRequestForProviderToolResultMedia(
  provider: ModelProvider,
  request: ModelRequest
): ModelRequest {
  let messagesChanged = false;
  // The pending user input (no reply after it yet) is never projected: its media must still reach the
  // modality check and fail closed on a provider that cannot read it. Only history is made safe.
  const lastReply = request.messages.map((message) => message.role).lastIndexOf("assistant");
  const messages = request.messages.map((message, index) => {
    if (typeof message.content === "string" ||
      (message.role !== "tool" && message.role !== "user" && message.role !== "assistant") ||
      (message.role === "user" && index > lastReply)) return message;

    const supportsPart = message.role === "tool"
      ? (part: ContentPart) => part.type === "text" || providerSupportsToolResultMedia(provider, [part.type])
      : (part: ContentPart) => !isToolResultMediaPart(part) || provider.supports.includes(part.type);
    const unsupported = message.content.some((part) => !supportsPart(part));
    if (!unsupported) return message;

    messagesChanged = true;
    const hasSupportedStructuredPart = message.content.some(
      (part) => part.type !== "text" && supportsPart(part)
    );
    if (message.role === "tool" && !hasSupportedStructuredPart) {
      return {
        ...message,
        content: composeProviderText(message, message.content
          .map((part) => part.type === "text" ? part.text : projectedPartText(part))
          , "\n")
      };
    }

    return {
      ...message,
      content: message.content.map((part): ContentPart =>
        part.type === "text" || supportsPart(part) ? part : { type: "text", text: projectedPartText(part) }
      )
    };
  });

  let toolsChanged = false;
  const requestTools = request.tools ?? [];
  const tools = requestTools.filter((tool) => {
    const required = toolResultMediaRequirementFromSchema(tool.metadata);
    const admitted = providerSupportsToolResultMedia(provider, required);
    if (!admitted) toolsChanged = true;
    return admitted;
  });

  return messagesChanged || toolsChanged
    ? carryProviderRequestMask(request, { ...request, messages, ...(toolsChanged ? { tools } : {}) })
    : request;
}

/**
 * What a provider that cannot carry a part receives in its place: a `search_result` is text, so it goes
 * as its text blocks; any other part goes as the media placeholder. This preserves the existing
 * one-line notice for tool results and applies the same safe marker to historical user/assistant media.
 */
function projectedPartText(
  part: Exclude<ContentPart, { readonly type: "text" }>
): string {
  if (part.type === "search_result") {
    return composeProviderText(part, [part.content.map((block) => block.text).join("\n")]);
  }
  return toolResultMediaPlaceholder(part);
}

export function toolResultMediaPlaceholder(part: Exclude<ContentPart, { readonly type: "text" }>, why = "unsupported transport"): string {
  // Never preserve `url`: it may itself be a multi-megabyte data URL and would defeat projection.
  // Runtime callers can also be untyped JavaScript, so neither the discriminant nor MIME label is
  // trusted. Canonicalize both to a bounded vocabulary instead of turning a malicious metadata
  // field into a text-channel exfiltration path.
  const rawType = (part as { readonly type?: unknown }).type;
  const type = rawType === "image" || rawType === "audio" || rawType === "video" ||
    rawType === "file" || rawType === "event"
    ? rawType
    : "media";
  const rawMimeType = (part as { readonly mimeType?: unknown }).mimeType;
  const mimeType = typeof rawMimeType === "string" &&
    rawMimeType.length <= 127 &&
    /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,94}$/.test(rawMimeType)
    ? rawMimeType
    : "unknown";
  return composeProviderText(part, [`[${type}:${mimeType} omitted: ${why}]`]);
}

/** Why a tool-result media block was replaced after a provider refused the request that carried it. */
export const TOOL_RESULT_MEDIA_REFUSED = "the model provider refused media in tool results";

/**
 * HTTP statuses that read as "this request's content was refused" (400 bad request, 402 payment required, which some
 * relays return for media they will not carry, 413 too large, 415 unsupported media). 401, 403, 404 and 429 are about
 * the caller, the route or the rate, not the content, so stripping media would not change the answer. A status here
 * is necessary, not sufficient: the runtime still honours the one-key gateway's replay veto, so on that gateway only a
 * generic (no-code) 400 it marks undispatched degrades, and a gateway 402, 413, 415 or coded 400 fails the run.
 */
export function isToolResultMediaRefusalStatus(status: number | undefined): status is 400 | 402 | 413 | 415 {
  return status === 400 || status === 402 || status === 413 || status === 415;
}

/**
 * Replace every image, audio, video or file part inside a tool message with a short text note. Other messages,
 * text and event parts, tool-call ids and message order stay as they are; an unchanged message keeps its identity.
 */
export function stripToolResultMedia(
  messages: readonly Message[],
  why = TOOL_RESULT_MEDIA_REFUSED
): { readonly messages: Message[]; readonly replaced: number } {
  let replaced = 0;
  const out = messages.map((message) => {
    if (message.role !== "tool" || typeof message.content === "string") return message;
    if (!message.content.some(isToolResultMediaPart)) return message;
    return {
      ...message,
      content: message.content.map((part): ContentPart => {
        if (!isToolResultMediaPart(part)) return part;
        replaced += 1;
        return { type: "text", text: toolResultMediaPlaceholder(part, why) };
      })
    };
  });
  return { messages: out, replaced };
}

function isToolResultMediaPart(part: ContentPart): part is Exclude<ContentPart, { readonly type: "text" | "event" }> {
  return part.type === "image" || part.type === "audio" || part.type === "video" || part.type === "file";
}

/** Safe text-only rendering for direct provider serializers that cannot carry tool-result media. */
export function toolResultMessageToSafeText(message: Message): string {
  if (typeof message.content === "string") return composeProviderText(message, [message.content]);
  return composeProviderText(message, message.content
    .map((part) => part.type === "text" ? part.text : projectedPartText(part))
    , "\n");
}

function toolResultMediaRequirementFromSchema(metadata: JsonObject | undefined): Modality[] {
  const annotations = metadata?.annotations;
  if (!isJsonObject(annotations)) return [];
  const resultMedia = annotations.resultMedia;
  if (!Array.isArray(resultMedia)) return [];
  return resultMedia.filter((value): value is Modality =>
    value === "text" || value === "image" || value === "audio" || value === "video" || value === "file" || value === "event"
  );
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
