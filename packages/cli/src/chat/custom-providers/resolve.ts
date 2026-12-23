import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  createOpenAIAdaptiveProvider,
  isResponsesPreferredModel,
  resolveOpenAIApiMode,
  type ModelProvider,
} from "@omega/core";
import { loadCustomProviders } from "./with-overlay.js";
import { liveOverlayModelLimits, overlayBackendUnavailable, overlayModelRoute, overlayProviderHeaders, overlayProviderKey } from "../../connect/model-registry-providers.js";
import type { CustomProviderDef } from "./types.js";

export type CustomProviderBackendResolution =
  | {
      readonly ok: true;
      readonly provider: ModelProvider;
      readonly model: string;
      readonly definition: CustomProviderDef;
      readonly source: "env";
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface ResolveCustomProviderBackendOptions {
  readonly vendor: string;
  readonly model?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  /** The wall-clock limit of each model call (`totalTimeoutMs`); the chat passes its client default. */
  readonly totalTimeoutMs?: number;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly read?: (path: string) => string;
}

export async function resolveCustomProviderBackend(
  options: ResolveCustomProviderBackendOptions,
): Promise<CustomProviderBackendResolution> {
  const env = options.env ?? process.env;
  const definition = loadCustomProviders(env, options.read)
    .find((provider) => provider.id.toLowerCase() === options.vendor.toLowerCase());
  if (definition === undefined) {
    return { ok: false, reason: (options.read === undefined ? overlayBackendUnavailable(options.vendor, env) : undefined) ?? `unknown custom provider: ${options.vendor}` };
  }
  // A model registry overlay provider's key: its stored account, or none (keyless); an env-var key is read below. Never logged.
  const overlayKey = definition.source === "models.json" && (definition.keyless === true || definition.credentialRef !== undefined) ? await overlayProviderKey(definition, env) : undefined;
  if (overlayKey !== undefined && !overlayKey.ok) {
    return { ok: false, reason: overlayKey.reason };
  }
  const key = overlayKey !== undefined && overlayKey.ok ? overlayKey.key : env[definition.apiKeyEnv]?.trim();
  if (!key && definition.keyless !== true) {
    return { ok: false, reason: `${definition.label} is not configured; set ${definition.apiKeyEnv}.` };
  }
  const defaultHeaders = overlayProviderHeaders(definition, env);
  // The overlay entry for this model: its window and output limit become the route's limits (so budgets and
  // /compact size against them), and its default effort is sent when a request names none.
  const route = definition.source === "models.json" ? overlayModelRoute(definition.id, options.model ?? definition.defaultModel) : undefined;
  const model = options.model ?? definition.defaultModel;
  const capabilities = { ...definition.capabilities, ...route?.capabilities };
  const apiMode = resolveOpenAIApiMode(env);
  const useAdaptiveResponses =
    definition.kind !== "anthropic" &&
    (apiMode === "responses" || (apiMode === "auto" && isResponsesPreferredModel(model)));
  const provider = definition.kind === "anthropic"
    ? new AnthropicMessagesProvider({
        id: model,
        model,
        authMode: "apiKey",
        token: () => key ?? "",
        ...(definition.baseUrl !== undefined ? { baseUrl: definition.baseUrl } : {}),
        ...(defaultHeaders !== undefined ? { defaultHeaders } : {}),
        // The provider refuses a named tool_choice and disable_parallel_tool_use unless baseUrl is Anthropic's own API.
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
          ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
          ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}), ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      })
    : useAdaptiveResponses
      ? createOpenAIAdaptiveProvider({
          id: model,
          model,
          baseUrl: definition.baseUrl ?? "",
          apiKey: key ?? "",
          apiMode,
          ...(defaultHeaders !== undefined ? { defaultHeaders } : {}),
          ...(route?.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
          ...(capabilities.temperature !== undefined ? { supportsTemperature: capabilities.temperature } : {}),
          ...(capabilities.tokenParameter !== undefined ? { outputTokenParameter: capabilities.tokenParameter } : {}),
          ...(capabilities.toolChoice !== undefined ? { supportsToolChoice: capabilities.toolChoice } : {}),
          ...(capabilities.strictTools !== undefined ? { strictTools: capabilities.strictTools } : {}),
          ...(capabilities.reasoningField !== undefined ? { reasoningField: capabilities.reasoningField } : {}),
          env,
          keepsTurnHints: true,
          ...(/gemini/iu.test(model) ? { thoughtSignatureFallback: true } : {}),
          ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
          ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
          ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
          ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        })
      : new ChatCompletionsCompatibleProvider({
          id: model,
          model,
          baseUrl: definition.baseUrl ?? "",
          apiKey: key ?? "",
          ...(defaultHeaders !== undefined ? { defaultHeaders } : {}),
          ...(route?.limits !== undefined ? { limits: liveOverlayModelLimits(definition.id, model, route.limits) } : {}), // read at each request: a /model edit reaches the next one
          ...(route?.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
          ...(capabilities.temperature !== undefined ? { supportsTemperature: capabilities.temperature } : {}),
          ...(capabilities.tokenParameter !== undefined ? { outputTokenParameter: capabilities.tokenParameter } : {}),
          ...(capabilities.toolChoice !== undefined ? { supportsToolChoice: capabilities.toolChoice } : {}),
          ...(capabilities.strictTools !== undefined ? { strictTools: capabilities.strictTools } : {}),
          ...(capabilities.reasoningField !== undefined ? { reasoningField: capabilities.reasoningField } : {}),
          keepsTurnHints: true,
          // Gemini 3.x rejects replayed function calls whose first content block lacks a
          // thought_signature — Omega's synthesized workflow tool calls have none. The provider's
          // fallback fills the documented bypass sentinel for unsigned calls only; scoped to
          // gemini-model ids so other OpenAI-compatible endpoints see byte-identical requests.
          ...(/gemini/iu.test(model) ? { thoughtSignatureFallback: true } : {}),
          ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
          ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
          ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}), ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        });
  return {
    ok: true,
    provider,
    model,
    definition,
    source: "env",
  };
}
