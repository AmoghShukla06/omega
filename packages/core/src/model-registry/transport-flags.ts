/**
 * The bridge from resolved capabilities to the concrete transport option flags.
 *
 * This function is the D2 fix. Two call sites construct the identical ChatGPT-account Codex endpoint;
 * one set `supportsTemperature: false` and the other did not, because each restated the flags by
 * hand. Now both spread the output of one pure function over one resolved capability set, so they
 * cannot disagree — and a test asserts exactly that.
 *
 * Every flag is derived with the `!== "yes"` test, never `=== "no"`: an UNKNOWN capability must
 * behave like an absent one, which is the whole "unknown is safe by default" rule.
 */
import { unknownModelCapabilitySet, type ModelCapabilitySet } from "./capabilities.js";
import type { EndpointDescriptor } from "./descriptors.js";
import { builtinModelRegistry } from "./registry.js";

/** The `StructuredResponsesOptions` capability flags, derived rather than restated. */
export interface ResponsesTransportFlags {
  readonly honorsMaxOutputTokens: boolean;
  readonly supportsToolChoiceNone: boolean;
  readonly supportsTemperature: boolean;
  readonly store: boolean;
  readonly requireStream: boolean;
  readonly supportsOriginalImageDetail: boolean;
  /** The model reasons, so an unstored request asks for its encrypted reasoning to replay it. */
  readonly reasoningModel: boolean;
  /** The endpoint's pinned `parallel_tool_calls` (`EndpointRequestDefaults`); absent ⇒ no field. */
  readonly parallelToolCalls?: boolean; readonly keepsTurnHints?: true; // Set on every Responses route: a turn hint stays in `input` where shown.
}

/**
 * The Responses-provider options that follow from a model's capability set: whether it honors
 * `maxOutputTokens`, `toolChoice: "none"` and temperature, whether it must stream, and so on.
 * `endpoint` contributes the route's pinned request fields (`requestDefaults`); without it, or for an
 * endpoint that pins none, the flags are the capability-derived set alone.
 */
export function responsesTransportFlags(
  capabilities: ModelCapabilitySet,
  endpoint?: Pick<EndpointDescriptor, "requestDefaults">
): ResponsesTransportFlags {
  const parallelToolCalls = endpoint?.requestDefaults?.parallelToolCalls;
  return {
    honorsMaxOutputTokens: capabilities.honorsMaxOutputTokens.value === "yes",
    supportsToolChoiceNone: capabilities.toolChoiceNone.value === "yes",
    supportsTemperature: capabilities.temperature.value === "yes",
    supportsOriginalImageDetail: capabilities.originalImageDetail.value === "yes",
    reasoningModel: capabilities.reasoning.value === "yes",
    store: capabilities.serverSidePersistence.value === "yes", keepsTurnHints: true,
    // The route refuses a non-streaming POST, so generate() must drain its own stream().
    requireStream: capabilities.nonStreaming.value !== "yes",
    ...(parallelToolCalls !== undefined ? { parallelToolCalls } : {})
  };
}

/**
 * The ChatGPT-account Codex endpoint's transport flags, for a given model.
 *
 * Both construction sites — `connect/backend.ts` (the TUI/chat path) and
 * `code-worker-provider-setup.ts` (the code-worker path) — call THIS function rather than restating
 * capability flags, so it is not possible for one of them to be missing `supportsTemperature: false`
 * again. `provider-capability-parity.test.ts` asserts the two are identical.
 *
 * An unlisted model still resolves: the endpoint and transport layers apply, and every model-level
 * claim comes out `unknown`, which the `!== "yes"` derivation turns into the conservative flag.
 */
export function codexResponsesTransportFlags(model: string): ResponsesTransportFlags {
  const routing = builtinModelRegistry().resolveRoute({
    ref: { providerId: "openai", endpointId: "codex", modelId: model },
    allowUnlistedModel: true
  });
  return routing.ok
    ? responsesTransportFlags(routing.route.capabilities, routing.route.endpoint)
    : responsesTransportFlags(unknownModelCapabilitySet("inferred"));
}

/**
 * Whether the public OpenAI Responses route documents `detail: "original"` for one model.
 *
 * Keep this narrower than {@link responsesTransportFlags}: callers that already have stable public
 * API defaults must not accidentally inherit private-Codex transport choices such as forced
 * streaming or `store: false`. Unknown and unlisted models remain conservative.
 */
export function openAiApiSupportsOriginalImageDetail(model: string): boolean {
  const routing = builtinModelRegistry().resolveRoute({
    ref: { providerId: "openai", endpointId: "api", modelId: model },
    allowUnlistedModel: true
  });
  return routing.ok && routing.route.capabilities.originalImageDetail.value === "yes";
}

/**
 * Whether the public OpenAI API is known to reject `temperature` for `model`. Only a registry `no`
 * counts: an unlisted or unknown model keeps sending the caller's temperature.
 */
export function openAiApiRefusesTemperature(model: string): boolean {
  const routing = builtinModelRegistry().resolveRoute({
    ref: { providerId: "openai", endpointId: "api", modelId: model },
    allowUnlistedModel: true
  });
  return routing.ok && routing.route.capabilities.temperature.value === "no";
}

/** The chat-completions transport's capability-derived options. */
export interface ChatCompletionsTransportFlags {
  /** `null` opts out of `stream_options` entirely for strict servers. */
  readonly streamOptions?: null;
  /**
   * Preserve image-bearing tool outputs through a standard multimodal user-message bridge. Absent
   * unless the concrete route proves image input support; unknown is deliberately disabled.
   */
  readonly toolResultImageBridge?: "user-message";
  /** Absent for unknown detail syntax; standard excludes original, original admits every level. */
  readonly imageDetailPolicy?: "standard" | "original";
}

/**
 * The Chat Completions provider options that follow from a model's capability set, for example omitting
 * `stream_options` for a route that cannot stream.
 */
export function chatCompletionsTransportFlags(
  capabilities: ModelCapabilitySet
): ChatCompletionsTransportFlags {
  // Streaming usage reporting is an OpenAI extension; a route that cannot stream at all must not be
  // sent `stream_options`.
  return {
    ...(capabilities.streaming.value === "yes" ? {} : { streamOptions: null }),
    ...(capabilities.visionInput.value === "yes"
      ? { toolResultImageBridge: "user-message" as const }
      : {}),
    ...(capabilities.visionInput.value === "yes" && capabilities.originalImageDetail.value === "yes"
      ? { imageDetailPolicy: "original" as const }
      : capabilities.visionInput.value === "yes" && capabilities.originalImageDetail.value === "no"
        ? { imageDetailPolicy: "standard" as const }
        : {})
  };
}

/**
 * Whether a hand-routed `vendor:model` spec on an OpenAI-compatible endpoint is documented to read
 * images, so a tool's screenshot can reach it through the user-message bridge. The registry has no
 * descriptor for most hosted model ids, so this reads the vendor's own naming: every Gemini model takes
 * image input; xAI takes it from grok-4 on and on the `-vision` models, but not grok-3 or the code
 * models. OpenRouter is listed by maker and line; Groq and Fireworks by the lines models.dev lists with image
 * input. Anything else (Mistral, DeepSeek, a local server) stays unbridged, because there one id can be a vision
 * model or a text model and unknown must behave like "no".
 */
export function hostedChatRouteReadsImages(vendor: string, model: string): boolean {
  const id = model.toLowerCase().replace(/^models\//, "");
  switch (vendor.toLowerCase()) {
    case "google":
    case "gemini":
      return id.startsWith("gemini-");
    case "xai":
    case "grok":
      return /^grok-([4-9]|\d{2,})/.test(id) || id.includes("vision");
    case "groq":
      // Groq's image-input lines on models.dev (2026-10): the Qwen 3.6+ 27B models. Its other ids are text-only.
      return /^qwen\/qwen3\.([6-9]|\d{2,})-\d+b$/.test(id);
    case "fireworks":
    case "fireworks-ai":
      // Fireworks' image-input lines on models.dev (2026-10), under `accounts/fireworks/models/` or `/routers/`.
      return /^accounts\/fireworks\/(models|routers)\/(kimi-k3|kimi-latest|kimi-fast-latest|ember-|inkling|glm-5p3-flash|glm-flash-latest|qwen3p8-max|qwen-max-latest|deepseek-v4p1-flash|deepseek-flash-latest)/.test(id);
    case "openrouter":
      // A gateway: the id is `<maker>/<model>`, and only a maker's multimodal lines are listed.
      return /^(openai\/(gpt-4o|gpt-4\.1|gpt-5)|anthropic\/claude|google\/gemini|x-ai\/grok-([4-9]|\d{2,})|deepseek\/deepseek-v4|qwen\/qwen[^/]*(?:vl|3\.[6-9])|moonshotai\/kimi-k(?:2\.[5-9]|3)|z-ai\/glm-[^/]*(?:v|vision|5\.[2-9]))/.test(id);
    default:
      return false;
  }
}

/**
 * Whether an unprefixed or gateway-routed model id supports multimodal image inputs (for example
 * `deepseek/deepseek-v4.1-flash-1214`, `claude-*`, `gpt-5*`, `gemini-*`, `grok-4+`), enabling tool-result
 * image bridging (`view_image` and image `file_read`). Runtime media fallback degrades cleanly to text
 * if a particular endpoint rejects image parts.
 */
export function gatewayRouteReadsImages(model: string): boolean {
  const id = model.trim().toLowerCase();
  if (!id) return false;
  if (id.includes("/")) {
    return hostedChatRouteReadsImages("openrouter", id);
  }
  return /^(gemini-|claude-|gpt-(?:4o|4\.1|5)|grok-(?:[4-9]|\d{2,})|deepseek-v4|kimi-k(?:2\.[5-9]|3)|qwen[^/]*(?:vl|3\.[6-9]))/.test(id);
}
