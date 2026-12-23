import { setTimeout as wait } from "node:timers/promises";
import { isTransientModelError } from "./model-retry.js";
import { chainCacheWriteTtl, modelProviderDeclaration } from "./model-provider-declaration.js";
import { modelProviderTurnHintsDeclaration } from "./model-provider-turn-hints.js";
import { requiredModalitiesForRequest, unsupportedModalities } from "./models.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { isOneKeyReplayForbidden, toolRetryOneKeyForbidden } from "./one-key-gateway-evidence.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, OMEGA_MODEL_PROVIDER_SPEND_BINDING, type ModelProvider, type ToolResult } from "./types.js";

/**
 * Retry failed read-only or idempotent tools through the runtime's approved-call callback.
 * `maxAttempts` includes the first call; `backoffMs` receives the failed attempt number (starting at 1).
 * Defaults to two attempts, no delay and the shared transient-error classifier. Honors run cancellation.
 * Retries are physical attempts of one logical tool call, not additional model-requested calls.
 * Place last in the middleware list so earlier result transforms also process successful retries.
 */
export function toolRetryMiddleware(options: {
  maxAttempts?: number; retryOn?: (result: ToolResult) => boolean; backoffMs?: (attempt: number) => number;
} = {}): RuntimeMiddleware {
  const maxAttempts = options.maxAttempts ?? 2;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new RangeError("maxAttempts must be a positive safe integer");
  const retryOn = options.retryOn ?? ((result: ToolResult) => isTransientModelError(new Error(result.error ?? "")));
  return {
    name: "tool-retry",
    async afterTool(result, context) {
      let attempts = 1;
      context.signal?.throwIfAborted();
      // A tool execution that may have sent a one-key model request ends the retrying; asked before `retryOn`, which can only narrow it.
      while (!result.ok && attempts < maxAttempts && context.retry !== undefined && !toolRetryOneKeyForbidden(context.retry) && retryOn(result)) {
        const delay = options.backoffMs?.(attempts) ?? 0;
        if (!Number.isFinite(delay) || delay < 0 || delay > 2_147_483_647) throw new RangeError("backoffMs must return a finite timer delay");
        if (delay > 0) await wait(delay, undefined, context.signal === undefined ? {} : { signal: context.signal }).catch(error => {
          context.signal?.throwIfAborted(); throw error;
        });
        context.signal?.throwIfAborted();
        // A child of the failed attempt can send a one-key request during the wait: read the record again.
        if (toolRetryOneKeyForbidden(context.retry)) break;
        result = await context.retry();
        attempts++;
        context.signal?.throwIfAborted();
      }
      return { ...result, metadata: { ...result.metadata, attempts } };
    }
  };
}

/**
 * Try providers in order, starting with the primary on every call; await each provider's own retries.
 * Uses the shared transient-error classifier unless `retryOn` overrides it. Requires a primary.
 * `supports` is the primary's: a fallback that cannot take a request's content, such as an image, is passed over.
 * Non-streaming by design: never replay delivered stream events. Successful switches set response
 * metadata `fallbackFrom` (primary id) and `fallbackTo`; the runtime records them in `model.responded`.
 */
export function withModelFallback(providers: readonly ModelProvider[], options: { retryOn?: (error: unknown) => boolean } = {}): ModelProvider {
  const chain = [...providers], primary = chain[0];
  if (primary === undefined) throw new RangeError("withModelFallback requires at least one provider");
  const retryOn = options.retryOn ?? isTransientModelError;
  // Keep the existing primary declaration, except hints are an all-child claim.
  const { keepsTurnHints: _primaryTurnHints, ...declaration } = modelProviderDeclaration(primary);
  return {
    id: primary.id,
    ...declaration,
    ...chainCacheWriteTtl(primary, chain),
    ...modelProviderTurnHintsDeclaration(chain),
    get supports() { return primary.supports; },
    get toolResultMedia() { return primary.toolResultMedia?.filter(modality => chain.every(provider => provider.toolResultMedia?.includes(modality))); },
    honorsMaxOutputTokens: chain.every(provider => provider.honorsMaxOutputTokens === true),
    billing: chain.every(provider => provider.billing === "free") ? "free" : "paid",
    billingSource: chain.every(provider => provider.billingSource === primary.billingSource) ? primary.billingSource ?? "unknown" : "unknown",
    ...(primary[OMEGA_MODEL_PROVIDER_SPEND_BINDING] !== undefined && chain.every(provider => provider[OMEGA_MODEL_PROVIDER_SPEND_BINDING] === primary[OMEGA_MODEL_PROVIDER_SPEND_BINDING])
      ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: primary[OMEGA_MODEL_PROVIDER_SPEND_BINDING] } : {}),
    [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: map => withModelFallback(chain.map(map), options),
    async generate(request) {
      const modalities = requiredModalitiesForRequest(request);
      const able = chain.filter(provider => provider === primary || unsupportedModalities(provider, modalities).length === 0);
      for (const [index, provider] of able.entries()) {
        request.signal?.throwIfAborted();
        try {
          const response = await provider.generate(request);
          request.signal?.throwIfAborted();
          return index === 0 ? response : { ...response, metadata: { ...response.metadata, fallbackFrom: primary.id, fallbackTo: provider.id } };
        } catch (error) {
          request.signal?.throwIfAborted();
          const dispatched = modelRequestDispatchState(error);
          if (dispatched === true || dispatched === "unknown" || isOneKeyReplayForbidden(error)) throw error;
          if (index === able.length - 1 || !retryOn(error)) throw error;
        }
      }
      throw new Error("No model provider available");
    }
  };
}
