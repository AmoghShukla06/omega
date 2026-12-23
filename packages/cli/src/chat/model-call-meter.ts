import {
  carryModelProviderDefaults,
  keepInternalCallsOnGenerate,
  modelProviderDeclaration,
  modelRequestServiceTier,
  normalizeModelUsage,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelUsage,
} from "@omega/core";
import { openGatewayCallBilling } from "./gateway-billed-cost.js";
import {
  markCallUsage,
  ModelCallAccount,
  readWithin,
  reportedUsage,
  withCallTotal,
  type ModelCallRecord,
  type ModelCallTerms,
} from "./model-call-account.js";

/** What prices one physical call. */
export interface ModelCallPricing extends Pick<ModelCallRecord, "providerId" | "model" | "route"> {
  /** What the call asks for, known before it is sent. A finished call's usage carries what it got, and that wins. */
  readonly call?: ModelCallTerms;
}

/** The chat's active provider id, `--model` and route. */
export interface ModelCallContext {
  readonly providerId: string;
  readonly model: string;
  readonly route?: ModelProvider["route"];
}

/**
 * The identity a physical call is priced by. The lead (the leaf the chat's active provider id names) keeps the
 * chat's own provider id and `--model`; any other leaf (a delegate, verifier or fallback on another model) is
 * priced by its own id, wire model and route, never by the lead's. With `request`, the service tier it asks for is read
 * too.
 */
export function modelCallPricing(
  leaf: ModelProvider,
  context: ModelCallContext,
  request?: ModelRequest,
): ModelCallPricing {
  const serviceTier = request === undefined ? undefined : modelRequestServiceTier(leaf, request);
  const call =
    request === undefined ? {} : { call: serviceTier === undefined ? {} : { serviceTier } };
  if (leaf.id === context.providerId) {
    const route = leaf.route ?? context.route;
    return {
      providerId: context.providerId,
      model: context.model,
      ...(route !== undefined ? { route } : {}),
      ...call,
    };
  }
  return {
    providerId: leaf.id,
    model: leaf.requestModel ?? leaf.route?.modelId ?? leaf.id,
    ...(leaf.route !== undefined ? { route: leaf.route } : {}),
    ...call,
  };
}

export interface ModelCallMeterOptions {
  readonly getContext: () => ModelCallContext;
  /** Runs before each physical call is sent; it may throw to refuse the call. */
  readonly beforeCall?: (pricing: ModelCallPricing) => void;
  /** Told each finished call. `call` is undefined when an answered call reported no usage. */
  readonly onCall?: (call: ModelCallRecord | undefined, pricing: ModelCallPricing) => void;
  /** Told a call no open {@link ModelCallAccount} counted: it was sent outside every one, or finished after its own settled. */
  readonly onUnowned?: (call: ModelCallRecord) => void;
}

export interface ModelCallMeter {
  /** `provider` with every physical call it makes counted once, each leaf of a router or fallback on its own. */
  readonly wrapProvider: (provider: ModelProvider) => ModelProvider;
}

/**
 * Counts model calls at the one place every one of them passes: around each physical provider, inside retries,
 * fallbacks and every wrapper above. `/cost`, the session budgets and `--max-budget-usd` all read these records, so
 * the dollars shown and the dollars capped cannot differ, and usage that a run's output or error repeats is not a call.
 */
export function createModelCallMeter(options: ModelCallMeterOptions): ModelCallMeter {
  const metered = new WeakSet<ModelProvider>();

  const openCall = (leaf: ModelProvider, request: ModelRequest) => {
    const context = options.getContext();
    const pricing = modelCallPricing(leaf, context, request);
    const { call: asked, ...identity } = pricing;
    options.beforeCall?.(pricing);
    const account = ModelCallAccount.current();
    const billing = openGatewayCallBilling();
    let finished = false;
    return {
      run: billing.run,
      finish(reported: ModelUsage | undefined, completed: boolean, response?: unknown): void {
        if (finished) return;
        finished = true;
        // A gateway can bill a call whose tokens it does not report: its cost still counts.
        const usage = reported ?? (billing.billed() ? {} : undefined);
        if (usage === undefined) {
          if (completed) options.onCall?.(undefined, pricing);
          return;
        }
        const own = withCallTotal({ ...usage });
        billing.attach(own);
        markCallUsage(own, { ...asked, ...servedTier(response) });
        const call: ModelCallRecord = {
          usage: own,
          completed,
          ...identity,
          ...(leaf.id !== context.providerId ? { otherProvider: true as const } : {}),
          ...servedModel(response),
          agentId: typeof request.agent?.id === "string" ? request.agent.id : "other",
        };
        options.onCall?.(call, pricing);
        if (account?.count(call) !== true) options.onUnowned?.(call);
      },
    };
  };

  const wrapLeaf = (leaf: ModelProvider): ModelProvider => {
    if (metered.has(leaf)) return leaf;
    const spendBinding = leaf[OMEGA_MODEL_PROVIDER_SPEND_BINDING];
    const wrapped: ModelProvider = {
      id: leaf.id,
      get supports() {
        return leaf.supports;
      },
      get toolResultMedia() {
        return leaf.toolResultMedia;
      },
      // The meter is on every route of the chat, so the route must still say everything it says about itself.
      ...modelProviderDeclaration(leaf),
      ...(leaf.honorsMaxOutputTokens !== undefined
        ? { honorsMaxOutputTokens: leaf.honorsMaxOutputTokens }
        : {}),
      ...(leaf.hardBudget !== undefined ? { hardBudget: leaf.hardBudget } : {}),
      ...(leaf.billing !== undefined ? { billing: leaf.billing } : {}),
      ...(spendBinding !== undefined ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: spendBinding } : {}),
      ...(leaf.smokeContract !== undefined ? { smokeContract: leaf.smokeContract } : {}),
      ...(leaf.countTokens !== undefined ? { countTokens: leaf.countTokens.bind(leaf) } : {}),
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => wrapLeaf(map(leaf)),
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const call = openCall(leaf, request);
        try {
          const response = await call.run(() => leaf.generate(request));
          call.finish(tokensReported(response.usage), true, response);
          return response;
        } catch (error) {
          call.finish(tokensReported(errorUsage(error, request)), false);
          throw error;
        }
      },
    };

    if (leaf.stream !== undefined) {
      const innerStream = leaf.stream.bind(leaf);
      (wrapped as { stream?: ModelProvider["stream"] }).stream = async function* (
        request: ModelRequest,
      ): AsyncIterable<ModelStreamEvent> {
        const call = openCall(leaf, request);
        const reading = createStreamUsageReading();
        let completed = false;
        try {
          for await (const event of readWithin(call.run, () => innerStream(request))) {
            reading.accept(event);
            // Counted before the event is passed on, so a cap it reaches stops the next call.
            if (event.kind === "model.stream.completed")
              call.finish(reading.usage(), true, event.response);
            yield event;
          }
          completed = true;
        } catch (error) {
          call.finish(tokensReported(errorUsage(error, request)) ?? reading.usage(), false);
          throw error;
        } finally {
          // The reader stopped early (an interrupt), or the stream ended with no completed event.
          call.finish(reading.usage(), completed);
        }
      };
    }

    carryModelProviderDefaults(leaf, wrapped);
    const result = keepInternalCallsOnGenerate(leaf, wrapped);
    metered.add(result);
    return result;
  };

  return {
    wrapProvider(provider) {
      if (metered.has(provider)) return provider;
      const physicalMap = Object.hasOwn(provider, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP)
        ? provider[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]
        : undefined;
      if (typeof physicalMap !== "function") return wrapLeaf(provider);
      const mapped = physicalMap((leaf) => wrapLeaf(leaf));
      metered.add(mapped);
      return mapped;
    },
  };
}

/** Errors a call threw without usage. Shared by every meter: usage found on one of them later is not a call's. */
const errorsWithoutUsage = new WeakSet<object>();

/**
 * The usage a provider reported with the error its call failed with. Core writes a failed run's total onto the error it
 * rethrows, and one error can end several calls: the reason a stop was given reaches every call in flight, and a
 * provider can throw a stored error again. Neither says what this call used, so neither gives any usage.
 */
function errorUsage(error: unknown, request: ModelRequest): ModelUsage | undefined {
  if (error === null || typeof error !== "object" || errorsWithoutUsage.has(error))
    return undefined;
  if (request.signal?.aborted === true && request.signal.reason === error) return undefined;
  const usage = reportedUsage(
    Object.hasOwn(error, "usage") ? (error as { usage?: unknown }).usage : undefined,
  );
  if (usage === undefined) errorsWithoutUsage.add(error);
  return usage;
}

function servedModel(response: unknown): { readonly servedModel?: string } {
  const model = field(field(response, "raw"), "model");
  return typeof model === "string" && model.length > 0 && model.length <= 200
    ? { servedModel: model }
    : {};
}

/** The service tier the vendor says served the call (OpenAI's `service_tier`), whether or not the request named one. */
function servedTier(response: unknown): ModelCallTerms {
  const serviceTier = field(field(response, "raw"), "service_tier");
  return typeof serviceTier === "string" ? { serviceTier } : {};
}

/** `value`'s usage when it counts tokens. A reading with a price or a total alone cannot be metered. */
function tokensReported(value: unknown): ModelUsage | undefined {
  const usage = reportedUsage(value);
  if (usage === undefined) return undefined;
  return usage.inputTokens === undefined &&
    usage.outputTokens === undefined &&
    usage.reasoningTokens === undefined
    ? undefined
    : usage;
}

/**
 * The latest usage a stream reported. Each reading replaces the one before it (providers send running counts, not
 * increments). A provider hands over the call's usage on its completed event; until then the vendor's own events say
 * what was billed so far (Anthropic's `message_start` counts the prompt), so a stream that is cut or stopped still
 * counts what it reported.
 */
function createStreamUsageReading(): {
  accept(event: ModelStreamEvent): void;
  usage(): ModelUsage | undefined;
} {
  let reported: ModelUsage | undefined;
  let wire: Record<string, unknown> | undefined;
  return {
    accept(event) {
      const own =
        tokensReported(field(event, "usage")) ??
        tokensReported(field(field(event, "response"), "usage"));
      if (own !== undefined) {
        reported = own;
        return;
      }
      const raw = field(event, "raw");
      for (const usage of [
        field(field(raw, "message"), "usage"),
        field(field(raw, "response"), "usage"),
        field(raw, "usage"),
        tokensReported(raw),
      ]) {
        if (usage !== null && typeof usage === "object") wire = { ...wire, ...usage };
      }
    },
    usage: () => reported ?? tokensReported(normalizeModelUsage(wire)),
  };
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}
