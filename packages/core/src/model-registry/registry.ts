/**
 * The registry: the ONE place provider identity, route facts and model facts meet, and the only
 * component that answers "what can this route actually do?".
 *
 * Every consumer — the TUI, the code-worker, the daemon, the managed router — asks the registry
 * instead of restating flags in a constructor call. That is the whole fix for the class of defect
 * where `supportsTemperature: false` was set at one Codex construction site and absent at the other.
 *
 * The registry is pure data plus pure functions. It performs no I/O and it cannot hold a secret.
 */
import {
  resolveModelCapabilities,
  meetLimits,
  type ModelCapability,
  type ModelCapabilityClaims,
  type ModelCapabilityKey,
  type ModelCapabilitySet,
  type ModelLimits
} from "./capabilities.js";
import {
  constraintsToModelCapabilities,
  type ModelCapabilityObservation,
  type EndpointDescriptor,
  type ModelDescriptor,
  type ModelPrice,
  type ModelStatus,
  type ProviderDescriptor,
  type TransportKind
} from "./descriptors.js";
import { TRANSPORT_CAPABILITIES } from "./builtin-transports.js";
import { BUILTIN_ENDPOINTS, BUILTIN_PROVIDERS } from "./builtin-providers.js";
import { BUILTIN_MODELS } from "./builtin-models.js";
import { endpointRefKey, type ModelRef } from "./model-ref.js";

/** Mutable while a layer is being assembled; frozen into a `ModelCapabilitySet` by the resolver. */
type MutableClaims = Partial<Record<ModelCapabilityKey, ModelCapability>>;

/** A fully resolved route. Everything downstream reads this and nothing else. */
export interface ResolvedRoute {
  readonly ref: Required<Pick<ModelRef, "providerId" | "endpointId" | "modelId">>;
  readonly provider: ProviderDescriptor;
  readonly endpoint: EndpointDescriptor;
  readonly transport: TransportKind;
  readonly capabilities: ModelCapabilitySet;
  readonly limits: ModelLimits;
  readonly price?: ModelPrice;
  readonly status?: ModelStatus;
  /** False when no descriptor exists for this model id — every capability is `unknown`. */
  readonly modelKnown: boolean;
}

export type RouteResolution =
  | { readonly ok: true; readonly route: ResolvedRoute }
  | {
      readonly ok: false;
      readonly code: "unknown_provider" | "unknown_endpoint" | "model_not_allowed" | "model_retired";
      readonly message: string;
    };

export interface ResolveRouteOptions {
  readonly ref: ModelRef;
  /** Narrowing-only user overrides. A `"yes"` here cannot widen; the meet forbids it. */
  readonly userOverrides?: Partial<Readonly<Record<ModelCapabilityKey, "no">>>;
  /** Allow a route to a `deprecated` model (an explicit user decision, never the default). */
  readonly allowDeprecated?: boolean;
  /**
   * Resolve even when the endpoint's `modelAllowlist` does not list the model. Used by paths that
   * must preserve today's "an explicit `/model <id>` is attempted and the provider's own 400
   * explains it" behaviour: the capability set still resolves, conservatively, from the endpoint and
   * transport layers with every model-level claim `unknown`.
   */
  readonly allowUnlistedModel?: boolean;
}

function providerKey(descriptor: ProviderDescriptor): readonly string[] {
  return [descriptor.id, ...descriptor.aliases].map((value) => value.toLowerCase());
}

/**
 * The model catalog: providers (with aliases), their endpoints, and model descriptors layered per
 * provider. It resolves a model reference to a route with a capability set.
 */
export class ModelRegistry {
  private readonly providersById = new Map<string, ProviderDescriptor>();
  private readonly providersByAlias = new Map<string, string>();
  private readonly endpointsByProvider = new Map<string, EndpointDescriptor[]>();
  private readonly modelsByProvider = new Map<string, Map<string, ModelDescriptor[]>>();
  private readonly observations = new Map<string, ModelCapabilityObservation[]>();

  /**
   * Indexes providers by id and alias, endpoints by provider, and model descriptors by provider and
   * model id.
   */
  constructor(input: {
    readonly providers: readonly ProviderDescriptor[];
    readonly endpoints: readonly EndpointDescriptor[];
    readonly models: readonly ModelDescriptor[];
    readonly observations?: readonly ModelCapabilityObservation[];
  }) {
    for (const provider of input.providers) {
      this.providersById.set(provider.id, provider);
      for (const alias of providerKey(provider)) this.providersByAlias.set(alias, provider.id);
    }
    for (const endpoint of input.endpoints) {
      const list = this.endpointsByProvider.get(endpoint.providerId) ?? [];
      list.push(endpoint);
      this.endpointsByProvider.set(endpoint.providerId, list);
    }
    for (const model of input.models) this.addModel(model);
    for (const observation of input.observations ?? []) {
      const key = `${observation.endpointRef}::${observation.modelId}`;
      const list = this.observations.get(key) ?? [];
      list.push(observation);
      this.observations.set(key, list);
    }
  }

  private addModel(model: ModelDescriptor): void {
    const byId = this.modelsByProvider.get(model.providerId) ?? new Map<string, ModelDescriptor[]>();
    const layers = byId.get(model.id) ?? [];
    layers.push(model);
    byId.set(model.id, layers);
    this.modelsByProvider.set(model.providerId, byId);
  }

  /** Every provider, in declaration order. */
  listProviders(): readonly ProviderDescriptor[] {
    return [...this.providersById.values()];
  }

  /** Canonical provider id for an id or alias, or undefined. */
  providerId(candidate: string): string | undefined {
    return this.providersByAlias.get(candidate.trim().toLowerCase());
  }

  /** The provider for an id or alias (case-insensitive), or `undefined`. */
  provider(candidate: string): ProviderDescriptor | undefined {
    const id = this.providerId(candidate);
    return id === undefined ? undefined : this.providersById.get(id);
  }

  /** The endpoints of a provider, in declaration order. */
  listEndpoints(providerId: string): readonly EndpointDescriptor[] {
    return this.endpointsByProvider.get(providerId) ?? [];
  }

  /** The endpoint ids of a provider. */
  endpointIds(providerId: string): readonly string[] {
    return this.listEndpoints(providerId).map((endpoint) => endpoint.id);
  }

  /** One endpoint of a provider, or `undefined`. */
  endpoint(providerId: string, endpointId: string): EndpointDescriptor | undefined {
    return this.listEndpoints(providerId).find((candidate) => candidate.id === endpointId);
  }

  /** Model ids known for a provider, sorted, excluding deprecated ones unless asked. */
  listModelIds(providerId: string, options: { readonly includeDeprecated?: boolean } = {}): readonly string[] {
    const byId = this.modelsByProvider.get(providerId);
    if (byId === undefined) return [];
    const ids: string[] = [];
    for (const [id, layers] of byId) {
      const status = layers.find((layer) => layer.status !== undefined)?.status;
      if (status === "deprecated" && options.includeDeprecated !== true) continue;
      ids.push(id);
    }
    return ids.sort();
  }

  /** Every descriptor layer known for one model of a provider, in the order they were added. */
  modelLayers(providerId: string, modelId: string): readonly ModelDescriptor[] {
    return this.modelsByProvider.get(providerId)?.get(modelId) ?? [];
  }

  /** A registry with additional model descriptors (catalog ingest) layered in. */
  withModels(models: readonly ModelDescriptor[]): ModelRegistry {
    return new ModelRegistry({
      providers: this.listProviders(),
      endpoints: [...this.endpointsByProvider.values()].flat(),
      models: [...this.allModels(), ...models],
      observations: this.allObservations()
    });
  }

  /** A registry with learned, negative-only observations layered in. */
  withObservations(observations: readonly ModelCapabilityObservation[]): ModelRegistry {
    return new ModelRegistry({
      providers: this.listProviders(),
      endpoints: [...this.endpointsByProvider.values()].flat(),
      models: this.allModels(),
      observations: [...this.allObservations(), ...observations]
    });
  }

  private allModels(): readonly ModelDescriptor[] {
    const out: ModelDescriptor[] = [];
    for (const byId of this.modelsByProvider.values()) {
      for (const layers of byId.values()) out.push(...layers);
    }
    return out;
  }

  private allObservations(): readonly ModelCapabilityObservation[] {
    return [...this.observations.values()].flat();
  }

  /**
   * Resolve a reference to a route with an effective capability set. The layers, met in order:
   * `builtin(model) → catalog(model) → transport → endpoint → probe → user`.
   * `no` is absorbing at every step, so nothing here can widen anything.
   */
  resolveRoute(options: ResolveRouteOptions): RouteResolution {
    const provider = this.provider(options.ref.providerId);
    if (provider === undefined) {
      return {
        ok: false,
        code: "unknown_provider",
        message: `Unknown provider "${options.ref.providerId}". Known: ${this.listProviders().map((p) => p.id).join(", ")}.`
      };
    }
    const endpointId = options.ref.endpointId ?? provider.defaultEndpointId;
    const endpoint = this.endpoint(provider.id, endpointId);
    if (endpoint === undefined) {
      return {
        ok: false,
        code: "unknown_endpoint",
        message: `Provider "${provider.id}" has no endpoint "${endpointId}". Known: ${this.endpointIds(provider.id).join(", ")}.`
      };
    }
    const modelId = options.ref.modelId;
    if (
      endpoint.modelAllowlist !== undefined &&
      !endpoint.modelAllowlist.includes(modelId) &&
      options.allowUnlistedModel !== true
    ) {
      return {
        ok: false,
        code: "model_not_allowed",
        message: `${provider.id}/${endpoint.id} accepts only ${endpoint.modelAllowlist.join(", ")} — "${modelId}" is not one of them.`
      };
    }

    const layers = this.modelLayers(provider.id, modelId);
    const lifecycle = layers.find((layer) => layer.status !== undefined);
    if (lifecycle?.status === "deprecated" && options.allowDeprecated !== true) {
      const suggestedReplacement = lifecycle.replacement ?? this.listModelIds(provider.id)[0];
      const replacement = suggestedReplacement === undefined
        ? "a current model"
        : `"${suggestedReplacement}"`;
      return {
        ok: false,
        code: "model_retired",
        message: `"${modelId}" is marked deprecated in the catalog. Pick ${replacement} instead.`
      };
    }

    const builtinLayer: MutableClaims = {};
    const catalogLayer: MutableClaims = {};
    let limits: ModelLimits = {};
    let price: ModelPrice | undefined;
    for (const layer of layers) {
      Object.assign(layer.source === "builtin" ? builtinLayer : catalogLayer, layer.capabilities);
      limits = meetLimits(limits, layer.limits);
      price ??= layer.price;
    }

    const probeLayer: MutableClaims = {};
    for (const observation of this.observations.get(
      `${endpointRefKey(provider.id, endpoint.id)}::${modelId}`
    ) ?? []) {
      probeLayer[observation.capability] = {
        value: "no",
        source: "probe",
        observedAt: observation.observedAt,
        note: observation.note
      };
    }

    const userLayer: MutableClaims = {};
    for (const [key, value] of Object.entries(options.userOverrides ?? {})) {
      if (value === "no") {
        userLayer[key as ModelCapabilityKey] = {
          value: "no",
          source: "user",
          note: "disabled by an explicit user override"
        } satisfies ModelCapability;
      }
    }

    const capabilities = resolveModelCapabilities([
      builtinLayer,
      catalogLayer,
      TRANSPORT_CAPABILITIES[endpoint.transport],
      constraintsToModelCapabilities(endpoint.constraints, "endpoint"),
      probeLayer,
      userLayer
    ]);

    return {
      ok: true,
      route: {
        ref: { providerId: provider.id, endpointId: endpoint.id, modelId },
        provider,
        endpoint,
        transport: endpoint.transport,
        capabilities,
        limits,
        ...(price !== undefined ? { price } : {}),
        ...(lifecycle?.status !== undefined ? { status: lifecycle.status } : {}),
        modelKnown: layers.length > 0
      }
    };
  }
}

/** The in-repo registry. No network, no disk — correct offline, which the temperature fix requires. */
export function createBuiltinModelRegistry(): ModelRegistry {
  return new ModelRegistry({
    providers: BUILTIN_PROVIDERS,
    endpoints: BUILTIN_ENDPOINTS,
    models: BUILTIN_MODELS
  });
}

let sharedRegistry: ModelRegistry | undefined;

/** Process-wide builtin registry. Cheap to build; cached because every surface asks for it. */
export function builtinModelRegistry(): ModelRegistry {
  sharedRegistry ??= createBuiltinModelRegistry();
  return sharedRegistry;
}
