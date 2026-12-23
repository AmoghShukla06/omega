import { forwardedCountTokens } from "./model-token-count.js";
import { isOneKeyFailoverForbidden, OneKeyGatewayRefusalError } from "./one-key-gateway.js";
import { maskModelRequestForProvider, refreshProviderRequestMask, isProviderMaskRefusal } from "./provider-secret-mask.js";
import { isModelTransportFinal, isTransientModelError } from "./model-retry.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { createOneKeyGatewayReplayScope, isOneKeyReplayForbidden } from "./one-key-gateway-evidence.js";
import { isDeniedToolUnavailableError } from "./denied-tool-unavailable.js";
import { ownField } from "./own-fields.js";
import { projectModelRequestForProviderToolResultMedia } from "./model-provider-media.js";
import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  type ModelProvider, type ModelRequest, type ModelStreamEvent
} from "./types.js";

// Only nested fallback wrappers share this channel; independent calls always start fresh.
type FallbackContext = Map<OneKeyGatewayRefusalError, ModelProvider["billingSource"]>;
interface FallbackCalls {
  generate(request: ModelRequest, context: FallbackContext): ReturnType<ModelProvider["generate"]>;
  stream?(request: ModelRequest, context: FallbackContext): AsyncIterable<ModelStreamEvent>;
}
const fallbackCalls = new WeakMap<ModelProvider, FallbackCalls>();

function generateAttempt(provider: ModelProvider, request: ModelRequest, context: FallbackContext): ReturnType<ModelProvider["generate"]> {
  const nested = fallbackCalls.get(provider);
  return nested === undefined ? ownField(provider, "generate")!.call(provider, request) : nested.generate(request, context);
}

/** One failed provider attempt, retaining identity and the original thrown value. */
/** Id of the provider whose attempt failed. */
export interface ModelFallbackFailure {
  /** The value that provider threw, unchanged. */
  readonly providerId: string;
  readonly error: unknown;
}

/** A transition to the next provider; attempt 1 is the first fallback after the primary. */
export interface ModelFallbackInfo {
  /** Id of the provider that just failed. */
  readonly from: string;
  /** Id of the provider tried next. */
  readonly to: string;
  /** The error that triggered this fallback. */
  readonly error: unknown;
  /** 1-based fallback number; 1 is the first fallback after the primary. */
  readonly attempt: number;
}

/** Classification and observation hooks for {@link withModelFallbacks}. */
export interface ModelFallbackOptions {
  /** Defaults to isTransientModelError; cannot override cancellation or transport finality. */
  readonly shouldFallback?: (error: unknown) => boolean;
  /** Called for every eligible failed provider, including the last one. A thrown callback stops the chain. */
  readonly onFailure?: (failure: ModelFallbackFailure) => void;
  /** Called before the next attempt. A thrown callback error stops the chain. */
  readonly onFallback?: (info: ModelFallbackInfo) => void;
}

/** Exhausted eligible attempts. The public message never includes provider ids or error payloads. */
export class ModelFallbackError extends AggregateError {
  /** Every failed attempt, in order. */
  readonly failures: readonly ModelFallbackFailure[];

  /** Retain ordered failures and expose their original errors through AggregateError.errors. */
  constructor(failures: readonly ModelFallbackFailure[]) {
    const entries = failures.map((failure) => Object.freeze({
      providerId: ownField(failure, "providerId")!, error: ownField(failure, "error")
    }));
    super(entries.map((failure) => failure.error), "All model providers failed.");
    this.name = "ModelFallbackError";
    this.failures = Object.freeze(entries);
  }
}

/**
 * Try the primary, then fallbacks in order on eligible failures, once per provider per call.
 * Declarations and id describe the primary, not the union of possible routes.
 * The default classifier is isTransientModelError: client context-length/unsupported-model
 * errors (400/404) do not trigger fallback. Abort, transport-final and explicit unsafe-replay
 * decisions remain terminal even with a custom predicate. Noneligible errors propagate unchanged;
 * exhausting eligible failures throws ModelFallbackError, including with no fallbacks.
 *
 * Streaming is exposed only when the primary streams. Any emitted event (including raw/started)
 * forbids fallback. An empty successful stream is success. A generate-only fallback emits one
 * completed event with metadata.fallback=true. Hooks are synchronous and their errors propagate.
 */
export function withModelFallbacks(
  primary: ModelProvider,
  fallbacks: readonly ModelProvider[],
  options: ModelFallbackOptions = {}
): ModelProvider {
  const providers = [primary, ...fallbacks];
  // Options are opt-in own claims, never inherited defaults.
  const shouldFallback = (Object.hasOwn(options, "shouldFallback") ? options.shouldFallback : undefined) ?? isTransientModelError;
  const onFailure = Object.hasOwn(options, "onFailure") ? options.onFailure : undefined;
  const onFallback = Object.hasOwn(options, "onFallback") ? options.onFallback : undefined;
  const normalizedOptions: ModelFallbackOptions = {
    shouldFallback,
    ...(onFailure === undefined ? {} : { onFailure }),
    ...(onFallback === undefined ? {} : { onFallback }),
  };

  const billingSource = (provider: ModelProvider | undefined): ModelProvider["billingSource"] =>
    provider === undefined ? undefined : ownField(provider, "billingSource");

  function checkBilling(provider: ModelProvider | undefined, context: FallbackContext): void {
    for (const [refusal, from] of context) {
      if (isOneKeyFailoverForbidden(refusal, { from, to: billingSource(provider) })) throw refusal;
    }
  }

  function failed(error: unknown, index: number, request: ModelRequest, failures: ModelFallbackFailure[], context: FallbackContext): void {
    const signal = ownField(request, "signal");
    signal?.throwIfAborted();
    if (terminal(error)) throw error;
    const next = providers[index + 1];
    // Retain the physical origin even when the same refusal crosses a composite boundary.
    for (const refusal of velocityRefusals(error)) {
      if (!context.has(refusal)) context.set(refusal, billingSource(providers[index]));
    }
    checkBilling(next, context);
    if (isOneKeyFailoverForbidden(error, {
      from: billingSource(providers[index]), to: billingSource(next)
    })) throw error;
    const eligible = shouldFallback(error);
    signal?.throwIfAborted();
    // A predicate can itself attach a terminal decision; never undo it.
    if (!eligible || terminal(error)) throw error;
    const from = ownField(providers[index]!, "id")!;
    const failure = { providerId: from, error };
    onFailure?.(failure);
    failures.push(failure);
    if (next === undefined) throw new ModelFallbackError(failures);
    onFallback?.({ from, to: ownField(next, "id")!, error, attempt: index + 1 });
    signal?.throwIfAborted();
    if (terminal(error)) throw error;
  }

  const calls: FallbackCalls = {
    async generate(request, context) {
      request = maskModelRequestForProvider(request);
      const failures: ModelFallbackFailure[] = [];
      for (const [index, provider] of providers.entries()) {
        ownField(request, "signal")?.throwIfAborted();
        checkBilling(provider, context);
        if (index > 0) request = refreshProviderRequestMask(request);
        const scope = createOneKeyGatewayReplayScope();
        try {
          const response = await scope.run(() => generateAttempt(provider, projectModelRequestForProviderToolResultMedia(provider, request), context));
          ownField(request, "signal")?.throwIfAborted();
          return response;
        } catch (error) {
          failed(scope.failure(error), index, request, failures, context);
        }
      }
      throw new ModelFallbackError(failures);
    }
  };
  const wrapped: ModelProvider = {
    id: ownField(primary, "id")!,
    get supports() { return ownField(primary, "supports")!; },
    [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => withModelFallbacks(map(primary), providers.slice(1).map(map), normalizedOptions),
    generate: (request) => calls.generate(request, new Map()),
    ...forwardedCountTokens(primary)
  };
  // Preserve class declarations, but never claims supplied by Object.prototype.
  for (const key of [
    "capabilities", "limits", "route", "billingSource", "toolResultMedia", "honorsMaxOutputTokens",
    "hardBudget", "billing", "smokeContract"
  ] as const) {
    const value = ownField(primary, key);
    if (value !== undefined) Object.defineProperty(wrapped, key, { value, enumerable: true, configurable: true });
  }
  // A hard budget reserves before it knows which member answers, so declare the costliest cache-write lifetime:
  // "1h" if any member writes one-hour entries, else the primary's own declaration.
  const cacheWriteTtl = providers.some((member) => ownField(member, "cacheWriteTtl") === "1h") ? "1h" : ownField(primary, "cacheWriteTtl");
  if (cacheWriteTtl !== undefined) Object.defineProperty(wrapped, "cacheWriteTtl", { value: cacheWriteTtl, enumerable: true, configurable: true });
  if (ownField(primary, "stream") !== undefined) calls.stream = async function* (request, context): AsyncIterable<ModelStreamEvent> {
    request = maskModelRequestForProvider(request);
    const failures: ModelFallbackFailure[] = [];
    for (const [index, provider] of providers.entries()) {
      ownField(request, "signal")?.throwIfAborted();
      checkBilling(provider, context);
      if (index > 0) request = refreshProviderRequestMask(request);
      const scope = createOneKeyGatewayReplayScope();
      let emitted = false;
      try {
        const stream = ownField(provider, "stream");
        if (stream === undefined) {
          const response = await scope.run(() => generateAttempt(provider, projectModelRequestForProviderToolResultMedia(provider, request), context));
          ownField(request, "signal")?.throwIfAborted();
          emitted = true;
          yield { kind: "model.stream.completed", response, metadata: { fallback: true } };
        } else {
          const source = () => {
            const projected = projectModelRequestForProviderToolResultMedia(provider, request);
            const nested = fallbackCalls.get(provider);
            return nested?.stream === undefined ? stream.call(provider, projected) : nested.stream(projected, context);
          };
          for await (const event of scope.iterate(scope.run(source))) {
            ownField(request, "signal")?.throwIfAborted();
            emitted = true;
            yield event;
          }
        }
        ownField(request, "signal")?.throwIfAborted();
        return;
      } catch (caught) {
        const error = scope.failure(caught);
        if (emitted) throw error;
        failed(error, index, request, failures, context);
      }
    }
    throw new ModelFallbackError(failures);
  };
  if (calls.stream !== undefined) wrapped.stream = (request) => withStreamCutResendChain(() => calls.stream!(request, new Map()));
  fallbackCalls.set(wrapped, calls);
  return wrapped;
}

// Bound both graph visits and aggregate fan-out; sparse arrays cannot supply inherited refusals.
function* velocityRefusals(error: unknown): Iterable<OneKeyGatewayRefusalError> {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  for (let index = 0; index < pending.length && index < 8; index++) {
    const entry = pending[index];
    if (entry === null || (typeof entry !== "object" && typeof entry !== "function") || seen.has(entry)) continue;
    seen.add(entry);
    if (entry instanceof OneKeyGatewayRefusalError && ownField(entry, "gatewayCode") === "managed_spend_velocity") yield entry;
    const cause = ownField(entry, "cause");
    if (cause !== undefined && pending.length < 8) pending.push(cause);
    const errors = ownField(entry, "errors");
    if (Array.isArray(errors)) {
      for (let i = 0; i < Math.min(ownField(errors, "length")!, 8) && pending.length < 8; i++) {
        if (Object.hasOwn(errors, i)) pending.push(ownField(errors, i));
      }
    }
  }
}

function terminal(error: unknown): boolean {
  if (isProviderMaskRefusal(error) || isDeniedToolUnavailableError(error) || isOneKeyFailoverForbidden(error) || isModelTransportFinal(error) || isOneKeyReplayForbidden(error)) return true;
  const dispatched = modelRequestDispatchState(error);
  if (dispatched === true || dispatched === "unknown") return true;
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry === null || (typeof entry !== "object" && typeof entry !== "function") || seen.has(entry)) continue;
    seen.add(entry);
    if (isProviderMaskRefusal(entry) || ownField(entry, "name") === "AbortError" || ownField(entry, "replaySafe") === false) return true;
    const code = ownField(entry, "code");
    if (typeof code === "string" && ["ABORT_ERR", "ERR_ABORTED", "UND_ERR_ABORTED"].includes(code.toUpperCase())) return true;
    pending.push(ownField(entry, "cause"));
    const errors = ownField(entry, "errors");
    if (Array.isArray(errors)) pending.push(...errors);
  }
  return false;
}
// One stream-cut resend per call chain across fallbacks. Imported last so the line numbers above stay put.
import { withStreamCutResendChain } from "./model-stream-cut-resend.js";
