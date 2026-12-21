import type { ModelRequest } from "./types.js";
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
