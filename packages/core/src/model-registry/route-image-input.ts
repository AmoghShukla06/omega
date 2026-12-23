/**
 * Whether a hosted route is known not to read images, read from the built-in catalog.
 *
 * Only a registry `no` counts. A model the registry does not list keeps taking images: the provider then answers for it.
 */
import type { ModelProvider } from "../types.js";
import { builtinModelRegistry } from "./registry.js";
import { withoutOpenRouterRoutingVariants } from "./route-limits.js";

/** `vendor` is a registry provider id or alias, and `model` the id sent on the wire. An OpenRouter routing variant (`:nitro`) reads its base model. */
export function routeRefusesImages(vendor: string, model: string): boolean {
  const registry = builtinModelRegistry();
  const providerId = registry.providerId(vendor);
  if (providerId === undefined) return false;
  const routing = registry.resolveRoute({
    ref: {
      providerId,
      modelId: providerId === "openrouter" ? withoutOpenRouterRoutingVariants(model) : model,
    },
    allowUnlistedModel: true,
    allowDeprecated: true,
  });
  return routing.ok && routing.route.capabilities.visionInput.value === "no";
}

/**
 * Take `image` out of what a provider just built from `modelSpec` supports, when its model is known not to read images.
 * `modelSpec` is `vendor:model`, or `futureagi:vendor/model` for a gateway catalogue id.
 */
export function withKnownImageInput(modelSpec: string, provider: ModelProvider): ModelProvider {
  const [, vendor, model] = /^(?:futureagi:(?=[^/]+\/))?([^:/]+)[:/](.+)$/su.exec(modelSpec) ?? [];
  if (vendor === undefined || model === undefined || !routeRefusesImages(vendor, model))
    return provider;
  return Object.assign(provider, {
    supports: provider.supports.filter((modality) => modality !== "image"),
  });
}
