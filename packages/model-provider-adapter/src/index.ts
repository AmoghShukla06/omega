import {
  OMEGA_MODEL_PROVIDER_CONFORMANCE_KIT_PROTOCOL, maskModelRequestForProvider,
  projectModelRequestForProviderToolResultMedia,
  runModelProviderConformanceKit,
  type JsonObject,
  type JsonValue,
  type Modality,
  type ModelProvider,
  type ModelProviderConformanceKitOptions,
  type ModelProviderConformanceKitResult,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";

export { OMEGA_MODEL_PROVIDER_CONFORMANCE_KIT_PROTOCOL };
export type { ModelProviderConformanceKitResult };

export interface OmegaModelProviderAdapterDescriptor {
  readonly id: string;
  readonly supports: readonly Modality[];
  readonly toolResultMedia?: readonly Modality[];
  readonly providerKind?: string;
  readonly providerModel?: string;
  readonly credentialRef?: string;
  readonly packageId?: string;
  readonly adapterFamily?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaModelProviderGenerateContext {
  readonly request: ModelRequest;
  readonly descriptor: OmegaModelProviderAdapterDescriptor;
}

export interface OmegaModelProviderStreamContext {
  readonly request: ModelRequest;
  readonly descriptor: OmegaModelProviderAdapterDescriptor;
}

/**
 * The `ModelProvider` declaration fields (`honorsMaxOutputTokens`, `hardBudget`, `billing`, `capabilities`,
 * `limits`, `route`, `holdsConversation`) are forwarded unchanged onto the adapter. A hard spend budget refuses, before
 * dispatch, any provider that lacks `honorsMaxOutputTokens: true`, a `hardBudget` input estimator, or a
 * price (`billing: "free"` or a price-table entry), so an adapter around a real route must pass that
 * route's declarations through. Omitted fields stay absent: the adapter never claims what it was not given.
 */
export interface OmegaModelProviderAdapterConfig extends Pick<
  ModelProvider,
  "honorsMaxOutputTokens" | "hardBudget" | "billing" | "capabilities" | "limits" | "route" | "holdsConversation"
> {
  readonly id: string;
  readonly supports?: readonly Modality[];
  readonly toolResultMedia?: readonly Modality[];
  readonly providerKind?: string;
  readonly providerModel?: string;
  readonly credentialRef?: string;
  readonly packageId?: string;
  readonly adapterFamily?: string;
  readonly metadata?: JsonObject;
  generate(context: OmegaModelProviderGenerateContext): Promise<ModelResponse>;
  stream?(context: OmegaModelProviderStreamContext): AsyncIterable<ModelStreamEvent>;
}

export interface OmegaModelProviderAdapter extends ModelProvider {
  readonly descriptor: OmegaModelProviderAdapterDescriptor;
}

export interface OmegaModelProviderConformanceKitOptions extends Omit<
  ModelProviderConformanceKitOptions,
  "providerKind" | "providerModel" | "credentialRef" | "packageId" | "adapterFamily" | "forbiddenSubstrings" | "releaseEvidence" | "proofReceipt" | "metadata"
> {
  readonly providerKind?: string;
  readonly providerModel?: string;
  readonly credentialRef?: string;
  readonly packageId?: string;
  readonly adapterFamily?: string;
  readonly forbiddenSubstrings?: readonly string[];
  readonly redactionSecrets?: readonly string[];
  readonly releaseEvidence?: ModelProviderConformanceKitOptions["releaseEvidence"];
  readonly proofReceipt?: ModelProviderConformanceKitOptions["proofReceipt"];
  readonly metadata?: JsonObject;
}

/**
 * Wraps your own `generate` (and optional `stream`) functions as a model provider with a descriptor.
 * The spend-budget declarations you pass (`honorsMaxOutputTokens`, `hardBudget`, `billing`) are
 * forwarded as given and never invented, so pass them through from the route you wrap or a hard spend
 * budget refuses the provider. `supports` defaults to `["text"]`.
 */
export function createOmegaModelProviderAdapter(config: OmegaModelProviderAdapterConfig): OmegaModelProviderAdapter {
  const descriptor = compact({
    id: config.id,
    supports: [...(config.supports ?? ["text"])],
    ...(config.toolResultMedia !== undefined ? { toolResultMedia: [...config.toolResultMedia] } : {}),
    providerKind: config.providerKind,
    providerModel: config.providerModel,
    credentialRef: config.credentialRef,
    packageId: config.packageId,
    adapterFamily: config.adapterFamily,
    metadata: mergeJsonObjects(config.metadata, {
      ...(config.packageId !== undefined ? { concreteProviderPackage: config.packageId } : {}),
      ...(config.adapterFamily !== undefined ? { adapterFamily: config.adapterFamily } : {}),
      ...(config.credentialRef !== undefined ? { credentialRef: config.credentialRef } : {})
    })
  }) as unknown as OmegaModelProviderAdapterDescriptor;
  const adapter: OmegaModelProviderAdapter = {
    id: config.id,
    supports: descriptor.supports,
    ...(descriptor.toolResultMedia !== undefined ? { toolResultMedia: descriptor.toolResultMedia } : {}),
    ...(config.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: config.honorsMaxOutputTokens } : {}),
    ...(config.hardBudget !== undefined ? { hardBudget: config.hardBudget } : {}),
    ...(config.capabilities !== undefined ? { capabilities: config.capabilities } : {}),
    ...(config.limits !== undefined ? { limits: config.limits } : {}),
    ...(config.route !== undefined ? { route: config.route } : {}),
    ...(config.billing !== undefined ? { billing: config.billing } : {}), ...(config.holdsConversation !== undefined ? { holdsConversation: config.holdsConversation } : {}),
    descriptor,
    async generate(request) {
      return await config.generate({
        request: projectModelRequestForProviderToolResultMedia(adapter, maskModelRequestForProvider(request)),
        descriptor
      });
    }
  };
  if (config.stream !== undefined) {
    Object.assign(adapter, {
      stream(request: ModelRequest) {
        return config.stream!({
          request: projectModelRequestForProviderToolResultMedia(adapter, maskModelRequestForProvider(request)),
          descriptor
        });
      }
    });
  }
  return adapter;
}

/**
 * Turns adapter-level kit options into core conformance kit options, filling provider kind, model,
 * package id and adapter family from the adapter's descriptor when they are not given.
 */
export function createOmegaModelProviderConformanceKitOptions(
  options: OmegaModelProviderConformanceKitOptions
): ModelProviderConformanceKitOptions {
  const {
    provider,
    providerKind,
    providerModel,
    credentialRef,
    packageId,
    adapterFamily,
    forbiddenSubstrings,
    redactionSecrets,
    releaseEvidence,
    proofReceipt,
    metadata,
    ...rest
  } = options;
  const descriptor = modelProviderAdapterDescriptor(provider);
  const inferredPackageId = packageId ?? descriptor?.packageId ?? jsonMetadataString(descriptor?.metadata, "concreteProviderPackage");
  const inferredAdapterFamily = adapterFamily ?? descriptor?.adapterFamily ?? jsonMetadataString(descriptor?.metadata, "adapterFamily");
  const inferredCredentialRef = credentialRef ?? descriptor?.credentialRef ?? jsonMetadataString(descriptor?.metadata, "credentialRef");
  const kitMetadata = mergeJsonObjects(descriptor?.metadata, metadata, {
    conformanceKitSource: "@omega/model-provider-adapter",
    ...(inferredPackageId !== undefined ? { concreteProviderPackage: inferredPackageId } : {}),
    ...(inferredAdapterFamily !== undefined ? { adapterFamily: inferredAdapterFamily } : {})
  });
  const releaseMetadata = mergeJsonObjects(releaseEvidence?.metadata, {
    ...(inferredPackageId !== undefined ? { package: inferredPackageId } : {}),
    ...(inferredAdapterFamily !== undefined ? { adapterFamily: inferredAdapterFamily } : {})
  });
  const proofMetadata = mergeJsonObjects(proofReceipt?.metadata, {
    ...(inferredPackageId !== undefined ? { package: inferredPackageId } : {}),
    ...(inferredAdapterFamily !== undefined ? { adapterFamily: inferredAdapterFamily } : {})
  });
  const kitOptions = compact({
    ...rest,
    provider,
    providerKind: providerKind ?? descriptor?.providerKind,
    providerModel: providerModel ?? descriptor?.providerModel,
    credentialRef: inferredCredentialRef,
    packageId: inferredPackageId,
    adapterFamily: inferredAdapterFamily,
    releaseEvidence: releaseEvidence !== undefined || Object.keys(releaseMetadata).length > 0
      ? compact({ ...releaseEvidence, metadata: releaseMetadata })
      : undefined,
    proofReceipt: proofReceipt !== undefined || Object.keys(proofMetadata).length > 0
      ? compact({ ...proofReceipt, metadata: proofMetadata })
      : undefined,
    metadata: kitMetadata
  }) as unknown as ModelProviderConformanceKitOptions;
  // The core kit reads this after the smoke call. Callback credentials may rotate during that call,
  // so keep the caller's collection live until evidence is checked and redacted.
  return {
    ...kitOptions,
    get forbiddenSubstrings() {
      return uniqueStrings([...(forbiddenSubstrings ?? []), ...(redactionSecrets ?? [])]);
    }
  };
}

/**
 * Runs the provider conformance kit on an adapter: a smoke call plus the required-modality check, with
 * a report, release evidence and a proof receipt.
 */
export async function runOmegaModelProviderConformanceKit(
  options: OmegaModelProviderConformanceKitOptions
): Promise<ModelProviderConformanceKitResult> {
  return await runModelProviderConformanceKit(createOmegaModelProviderConformanceKitOptions(options));
}

/** True when the provider carries an adapter descriptor. */
export function isOmegaModelProviderAdapter(value: ModelProvider): value is OmegaModelProviderAdapter {
  return isObject(value) && isObject((value as { readonly descriptor?: unknown }).descriptor);
}

function modelProviderAdapterDescriptor(provider: ModelProvider): OmegaModelProviderAdapterDescriptor | undefined {
  return isOmegaModelProviderAdapter(provider) ? provider.descriptor : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function jsonMetadataString(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function mergeJsonObjects(...objects: readonly (JsonObject | undefined)[]): JsonObject {
  const merged: Record<string, JsonValue> = {};
  for (const object of objects) {
    if (object === undefined) continue;
    for (const [key, value] of Object.entries(object)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
// Provider masking is imported at the top with the other core values.
