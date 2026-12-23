/**
 * The numeric limits a route declares about itself, read from the built-in catalog.
 *
 * ONE place answers "how many tokens can this route produce?" for a provider class, so no class restates a
 * number. The answer matters beyond documentation: with no declared `outputTokens`, a hard spend budget
 * reserves, and sends as the request's `max_tokens`, a flat 1,024 (`model-output-reserve.ts`). A thinking
 * model spends that on reasoning: measured on `openrouter:google/gemini-3.5-flash` on a routed `omega os serve`
 * boot (2026-10-25), 842-982 of about 1,020 completion tokens went to reasoning, the executed verifier could parse
 * none of its 12 contract replies (11 cut off, 1 a canned error line), and every routed chat failed closed.
 *
 * An unknown route resolves to `undefined`, never to a guess, so its flat default stays byte-identical.
 *
 * OpenRouter routing variants (`openai/gpt-5.5:nitro`) read their base model's limits: OpenRouter documents that
 * a routing variant changes only provider ordering or eligibility and that the model's metadata is the base
 * model's (https://openrouter.ai/docs/guides/routing/model-variants/overview, read 2026-11-18). Catalog variants
 * (`:free`, `:batch`, `:thinking`, `:extended`) are separate catalog entries whose limits can differ, so they
 * are kept, and any other suffix is left alone.
 */
import type { ModelLimits } from "./capabilities.js";
import { BUILTIN_MODELS } from "./builtin-models.js";
import { builtinModelRegistry } from "./registry.js";

/**
 * OpenRouter's documented routing variants. Each changes only how a request is routed; the model's
 * context length, capabilities and parameters are the base model's.
 */
const OPENROUTER_ROUTING_VARIANTS: ReadonlySet<string> = new Set(["nitro", "floor", "exacto", "online"]);

/** The route a limits lookup is for: the model id sent on the wire, and the registry provider when known. */
export interface RouteModelLimitsQuery {
  /** The model id as the route spells it, such as `gemini-3.5-flash` or OpenRouter's `google/gemini-3.5-flash`. */
  readonly modelId: string;
  /** The registry provider (or alias) that serves the route, such as `openrouter` or `google`. */
  readonly providerId?: string;
}

/**
 * The limits a route declares, in this order:
 *
 *   1. the registry route for `providerId` and `modelId`, when the registry knows that model there (so a
 *      descriptor for the route itself, an OpenRouter-specific one included, always wins);
 *   2. otherwise, for a `<vendor>/<model>` id (how OpenRouter and other OpenAI-compatible hosts name another
 *      vendor's model), the built-in descriptor of `<model>` whose provider is exactly `<vendor>`:
 *      `google/gemini-3.5-flash` reads Google's `gemini-3.5-flash`;
 *   3. otherwise `undefined`.
 *
 * A descriptor that declares no limit at all counts as not knowing, so it never turns into an empty
 * declaration.
 *
 * On the OpenRouter route (`providerId` resolves to `openrouter`), both steps first drop OpenRouter routing
 * variants from the id (`openai/gpt-5.5:nitro:exacto` reads `openai/gpt-5.5`), keeping any catalog variant
 * (`openai/gpt-5.5:free:nitro` reads `openai/gpt-5.5:free`). The id sent on the wire is unchanged.
 */
export function routeModelLimits(query: RouteModelLimitsQuery): ModelLimits | undefined {
  const registry = builtinModelRegistry();
  // Only OpenRouter defines these suffixes: another host, or a route that names no provider, keeps the id as is.
  const modelId = query.providerId !== undefined && registry.provider(query.providerId)?.id === "openrouter"
    ? withoutOpenRouterRoutingVariants(query.modelId)
    : query.modelId;
  if (query.providerId !== undefined) {
    const resolved = registry.resolveRoute({
      ref: { providerId: query.providerId, modelId },
      // Reading what a route can produce is not a choice of route: an unlisted or deprecated model the
      // caller already chose keeps the same limits.
      allowUnlistedModel: true,
      allowDeprecated: true
    });
    if (resolved.ok && resolved.route.modelKnown && declaresAnyLimit(resolved.route.limits)) {
      return resolved.route.limits;
    }
  }
  const slash = modelId.indexOf("/");
  if (slash > 0 && slash < modelId.length - 1) {
    const vendor = modelId.slice(0, slash);
    const model = modelId.slice(slash + 1);
    const limits = BUILTIN_MODELS.find((descriptor) => descriptor.id === model && descriptor.providerId === vendor)?.limits;
    if (limits !== undefined && declaresAnyLimit(limits)) {
      return limits;
    }
  }
  return undefined;
}

/**
 * The id with OpenRouter routing variants dropped, following OpenRouter's resolution rule: split on `:`, keep
 * the first segment and every segment that is not a routing variant. Matching is exact and case-sensitive, so
 * an unknown suffix is never treated as a variant.
 */
export function withoutOpenRouterRoutingVariants(modelId: string): string {
  const [base, ...suffixes] = modelId.split(":");
  if (base === undefined || base === "" || suffixes.length === 0) {
    return modelId;
  }
  return [base, ...suffixes.filter((suffix) => !OPENROUTER_ROUTING_VARIANTS.has(suffix))].join(":");
}

function declaresAnyLimit(limits: ModelLimits): boolean {
  return limits.contextTokens !== undefined || limits.inputTokens !== undefined || limits.outputTokens !== undefined;
}
