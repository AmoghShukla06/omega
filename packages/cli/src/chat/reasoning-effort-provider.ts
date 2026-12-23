import {
  keepInternalCallsOnGenerate,
  memorySelectionProviderDeclaration,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  projectModelRequestForProviderToolResultMedia,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "@omega/core";
import {
  canonicalChatEffortSetting,
  type ChatNativeReasoningEffort
} from "./operator-effort.js";
import { chatModelEffortProfile, fitEffortToProfile, openAiAuthModeFromProvider, type ChatEffortRoute } from "./model-effort-profile.js";

export interface ChatReasoningEffortProviderOptions {
  readonly getEffort: () => string;
  readonly getModel: () => string;
  readonly getProviderId?: () => string;
  /**
   * The route the model is served on (vendor, auth, base URL), so the effort and speed tier fit what the vendor
   * takes there. Absent: the model and provider id alone decide, and no route-only level (Anthropic `max` on its
   * own API) is held back.
   */
  readonly getRoute?: () => Omit<ChatEffortRoute, "model" | "providerId">;
  /**
   * True once the operator has picked a level. A model that has always run on its own default (the gpt-6
   * family) is sent a level only then. Absent: never picked.
   */
  readonly getEffortChosen?: () => boolean;
  /**
   * The speed tier to ask for (`ModelRequest.speed`): `"fast"`, `"standard"`, or undefined for the provider's own
   * default. Sent only when the route offers a fast tier, and never on a strict release route.
   */
  readonly getSpeed?: () => "fast" | "standard" | undefined;
  /** Strict release routes own the effective effort and may not honor a caller-provided override. */
  readonly overrideExplicitRequestEffort?: boolean;
  /** Explicit launch-time effort (--effort / OMEGA_REASONING_EFFORT) forwarded on generic gateway routes. */
  readonly getExplicitWireEffort?: () => ChatNativeReasoningEffort | undefined;
  /**
   * Declare the inner route's limits on the wrapper, so the runtime sizes each turn against the
   * route window. Chat sets it only while automatic folds are on; omitted, the wrapper declares no
   * limits and context fitting matches a chat started with folds off.
   */
  readonly forwardLimits?: boolean;
}

export function createChatReasoningEffortProvider(
  inner: ModelProvider,
  options: ChatReasoningEffortProviderOptions
): ModelProvider {
  // The provider's own route identity is the route this wrapper's requests take, so it says how OpenAI is reached
  // (subscription backend or API) ahead of what the caller passes.
  const providerAuthMode = openAiAuthModeFromProvider(inner);
  const route = (): ChatEffortRoute => {
    const given = options.getRoute?.() ?? {};
    const authMode = providerAuthMode ?? given.authMode;
    return {
      model: options.getModel(),
      providerId: options.getProviderId?.() ?? inner.id,
      ...given,
      ...(authMode !== undefined ? { authMode } : {})
    };
  };
  const withSpeed = (request: ModelRequest, current: ChatEffortRoute): ModelRequest => {
    if (options.getSpeed === undefined || options.overrideExplicitRequestEffort === true || request.speed !== undefined) {
      return request;
    }
    const speed = options.getSpeed();
    if (speed === undefined || chatModelEffortProfile(current).fast === undefined) return request;
    return { ...request, speed };
  };
  const withEffort = (request: ModelRequest): ModelRequest => {
    const current = route();
    const sped = withSpeed(request, current);
    if (sped.reasoningEffort !== undefined && options.overrideExplicitRequestEffort !== true) {
      return sped;
    }
    const effort = resolveRouteReasoningEffort(options.getEffort(), current, options.getEffortChosen?.() === true)
      ?? options.getExplicitWireEffort?.();
    return effort === undefined ? sped : { ...sped, reasoningEffort: effort };
  };
  const spendBinding = inner[OMEGA_MODEL_PROVIDER_SPEND_BINDING];
  const wrapped: ModelProvider = {
    id: inner.id,
    ...(options.forwardLimits === true && inner.limits !== undefined ? { limits: inner.limits } : {}),
    get supports() { return inner.supports; },
    get toolResultMedia() { return inner.toolResultMedia; },
    ...(options.overrideExplicitRequestEffort !== true && inner.capabilities !== undefined ? { capabilities: inner.capabilities } : {}),
    ...(inner.requestModel !== undefined ? { requestModel: inner.requestModel } : {}),
    ...(inner.billingSource !== undefined ? { billingSource: inner.billingSource } : {}),
    ...(inner.cacheWriteTtl !== undefined ? { cacheWriteTtl: inner.cacheWriteTtl } : {}),
    ...(inner.keepsTurnHints !== undefined ? { keepsTurnHints: inner.keepsTurnHints } : {}),
    ...(inner.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: inner.honorsMaxOutputTokens } : {}),
    ...(inner.hardBudget !== undefined ? { hardBudget: inner.hardBudget } : {}),
    ...(inner.billing !== undefined ? { billing: inner.billing } : {}),
    ...(spendBinding !== undefined ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: spendBinding } : {}),
    // Keep the pricing identity; forward only the selector's effort evidence. A strict wrapper
    // can replace explicit effort, so its selector must retain generic output headroom.
    ...memorySelectionProviderDeclaration(inner, options.overrideExplicitRequestEffort !== true),
    generate: (request) => (options.callProvider?.() ?? inner).generate(
      projectModelRequestForProviderToolResultMedia(inner, withEffort(request))
    )
  };
  if (inner.stream !== undefined) {
    const stream = (request: ModelRequest) => (options.callProvider?.() ?? inner).stream!(request);
    (wrapped as { stream?: ModelProvider["stream"] }).stream = async function* (request): AsyncIterable<ModelStreamEvent> {
      yield* stream(projectModelRequestForProviderToolResultMedia(inner, withEffort(request)));
    };
  }
  return keepInternalCallsOnGenerate(inner, wrapped);
}

/**
 * The effort the wrapper sends on a route: the requested level fitted to the levels the model takes there (its
 * closest lower level when it lacks the one asked for), or undefined when it takes none — or, for a model that
 * has always run on its own default, when no level has been picked yet.
 */
function resolveRouteReasoningEffort(effort: string, route: ChatEffortRoute, chosen: boolean): ChatNativeReasoningEffort | "" | undefined {
  const requested = canonicalChatEffortSetting(effort);
  if (requested === "off") return "";
  const profile = chatModelEffortProfile(route);
  if (!profile.sendsWhenUnset && !chosen) return undefined;
  return fitEffortToProfile(requested, profile)?.level;
}

/**
 * The native effort the operator-effort wrapper sends for `effort` on `model`: the level fitted to the model's
 * effort profile (`model-effort-profile.ts`), or undefined when the model takes none or runs on its own default
 * until a level is picked.
 */
export function resolveChatNativeReasoningEffort(input: {
  readonly effort: string;
  readonly model: string;
  readonly providerId?: string;
}): ChatNativeReasoningEffort | "" | undefined {
  return resolveRouteReasoningEffort(input.effort, { model: input.model, ...(input.providerId !== undefined ? { providerId: input.providerId } : {}) }, false);
}

/**
 * The native effort an internal caller may request EXPLICITLY for its own call (the chat skeptic),
 * or `undefined` when the route takes none — in which case the request must carry no effort at all,
 * because the wrapper passes an explicit effort through untouched and a route without one rejects it.
 * Unlike the wrapper's own default, this covers models that otherwise run on their own default (the
 * gpt-6 family: the Codex catalog lists low…max for every gpt-6 row).
 */
export function resolveChatRequestedReasoningEffort(input: {
  readonly effort: string;
  readonly model: string;
  readonly providerId?: string;
}): ChatNativeReasoningEffort | "" | undefined {
  return resolveRouteReasoningEffort(input.effort, { model: input.model, ...(input.providerId !== undefined ? { providerId: input.providerId } : {}) }, true);
}
/** Where a call goes, merged into the `ChatReasoningEffortProviderOptions` declared above (declared here so the lines above do not move). */
export interface ChatReasoningEffortProviderOptions {
  /** Read at each call: another provider for the same route that takes the call (a retrying copy, inside a society). Undefined: the wrapped one. */
  readonly callProvider?: () => ModelProvider | undefined;
}
