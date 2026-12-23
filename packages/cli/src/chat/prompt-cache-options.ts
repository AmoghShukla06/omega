import { deriveStickyPromptCacheKey } from "@omega/core";
import { CHAT_ALPHA_PARITY_COST_OPTIONS } from "./omega-runtime.js";

/** Keep interactive chat surfaces on the same sticky prompt-cache and overflow policy. */
export function chatPromptCacheOptions(sessionId: string) {
  const refillFraction = CHAT_ALPHA_PARITY_COST_OPTIONS.contextOverflowRefillFraction;
  return {
    promptCacheKey: deriveStickyPromptCacheKey(sessionId),
    ...(refillFraction !== undefined ? { contextOverflowRefillFraction: refillFraction } : {}),
    ...(CHAT_ALPHA_PARITY_COST_OPTIONS.cacheSafeOverflowTrim
      ? { cacheSafeOverflowTrim: true }
      : {}),
  };
}
