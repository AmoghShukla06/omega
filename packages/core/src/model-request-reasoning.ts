import type { ModelProvider, ModelRequest } from "./types.js";
import { carryProviderRequestMask, maskModelRequestForProvider } from "./provider-secret-mask.js";
import { requestPromptCache } from "./prompt-cache.js";

/** Capture before masking's spread clone; carry values and mask provenance without changing the caller. */
export function maskRequestWithReasoning(request: ModelRequest, minimumBudget = 0): ModelRequest {
  const { reasoningEffort, thinkingBudget } = readRequestReasoning(request, minimumBudget);
  const promptCache = requestPromptCache(request);
  const masked = maskModelRequestForProvider(request);
  return carryProviderRequestMask(masked, {
    ...masked,
    ...(promptCache !== undefined ? { promptCache } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(thinkingBudget !== undefined ? { thinkingBudget } : {})
  });
}

/**
 * The request's speed tier ({@link ModelRequest.speed}), read as an own data field and checked: `"fast"`,
 * `"standard"`, or `undefined` when unset. Any other value is a TypeError, raised before dispatch.
 */
export function readRequestSpeed(request: ModelRequest): "fast" | "standard" | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(request, "speed");
  if (descriptor === undefined) return undefined;
  if (!("value" in descriptor)) throw new TypeError("ModelRequest.speed must be a data property.");
  const value: unknown = descriptor.value;
  if (value === undefined || value === "fast" || value === "standard") return value;
  throw new TypeError('ModelRequest.speed must be "fast" or "standard" when set.');
}

/** Read only own data fields; validate before authentication or provider dispatch. */
export function readRequestReasoning(request: ModelRequest, minimumBudget = 0) {
  const own = (name: "reasoningEffort" | "thinkingBudget"): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(request, name);
    if (descriptor !== undefined && !("value" in descriptor)) {
      throw new TypeError(`ModelRequest.${name} must be a data property.`);
    }
    return descriptor?.value as unknown;
  };
  const reasoningEffort = own("reasoningEffort");
  const thinkingBudget = own("thinkingBudget");
  if (reasoningEffort !== undefined && typeof reasoningEffort !== "string") {
    throw new TypeError("ModelRequest.reasoningEffort must be a string.");
  }
  if (thinkingBudget !== undefined) {
    if (typeof thinkingBudget !== "number") throw new TypeError("ModelRequest.thinkingBudget must be a number.");
    if (!Number.isSafeInteger(thinkingBudget) || thinkingBudget < 0 || (thinkingBudget > 0 && thinkingBudget < minimumBudget)) {
      throw new RangeError(`ModelRequest.thinkingBudget must be zero or a safe integer of at least ${minimumBudget}.`);
    }
  }
  return { reasoningEffort, thinkingBudget };
}

type RequestServiceTier = (request: ModelRequest) => string | undefined;
const requestServiceTierKey = Symbol.for("omega.model-provider.request-service-tier");
type ServiceTierDeclaration = { readonly [requestServiceTierKey]?: RequestServiceTier };

/** Lets a provider say which service tier it asks for with a request, before it sends it. */
export function declareRequestServiceTier(provider: ModelProvider, read: RequestServiceTier): void {
  Object.defineProperty(provider, requestServiceTierKey, { value: read });
}

/** The declaration of {@link declareRequestServiceTier}, as a spread for a wrapper of `provider`. */
export function requestServiceTierDeclaration(provider: ModelProvider): ServiceTierDeclaration {
  const read = (provider as ModelProvider & ServiceTierDeclaration)[requestServiceTierKey];
  return read === undefined ? {} : { [requestServiceTierKey]: read };
}

/**
 * The service tier `provider` asks for when it sends `request` (OpenAI's `service_tier`), or `undefined` when it asks for
 * none or does not say. The vendor may serve another one: the answer names it.
 */
export function modelRequestServiceTier(provider: ModelProvider, request: ModelRequest): string | undefined {
  return requestServiceTierDeclaration(provider)[requestServiceTierKey]?.(request);
}
