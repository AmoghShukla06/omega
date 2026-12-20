/**
 * models.dev ingest — the fold from the community catalog into `ModelDescriptor`s.
 *
 * We already download this file (3.2 MB, 172 providers, 5,756 models) and already discard every
 * capability field in it: `foldModelsDevApi` reads only `cost`. The catalog declared
 * `temperature: false` for all four Codex-allowlisted models before the 2026-07-24 outage. This
 * module is where that stops being true.
 *
 * {@link CATALOG_FIELDS} is the single definition the snapshot generator and this parser must both
 * derive from. Kimi Code's equivalent pair has already drifted — their prune allowlist strips
 * `status` and `reasoning_options` while their parser reads both, so a snapshot-fed build silently
 * offers deprecated models. A round-trip test asserts we cannot do that.
 */
import type { ModelCapability, ModelCapabilityKey, ModelLimits } from "./capabilities.js";
import type { ModelDescriptor, ModelPrice, ModelStatus } from "./descriptors.js";

/**
 * Every models.dev model field Omega reads. The snapshot generator prunes to exactly this set; the
 * parser reads exactly this set. Adding a field means adding it here, once.
 */
export const CATALOG_FIELDS = [
  "cost",
  "limit",
  "temperature",
  "tool_call",
  "reasoning",
  "reasoning_options",
  "structured_output",
  "attachment",
  "modalities",
  "status",
  "replacement",
  "experimental",
  "last_updated"
] as const;

export type CatalogField = (typeof CATALOG_FIELDS)[number];

/** The models.dev per-model shape, restricted to {@link CATALOG_FIELDS}. */
export interface CatalogModelEntry {
  readonly cost?: { readonly input?: number; readonly output?: number };
  readonly limit?: {
    readonly context?: number;
    readonly input?: number;
    readonly output?: number;
  };
  readonly temperature?: boolean;
  readonly tool_call?: boolean;
  readonly reasoning?: boolean;
  readonly reasoning_options?: unknown;
  readonly structured_output?: boolean;
  readonly attachment?: boolean;
  readonly modalities?: {
    readonly input?: readonly string[];
    readonly output?: readonly string[];
  };
  readonly status?: string;
  readonly replacement?: string;
  readonly experimental?: boolean;
  readonly last_updated?: string;
}

export interface CatalogProviderEntry {
  readonly models?: Readonly<Record<string, CatalogModelEntry>>;
}

export type CatalogApi = Readonly<Record<string, CatalogProviderEntry>>;

/** Keep only {@link CATALOG_FIELDS} from a raw entry. Used by the snapshot generator and tests. */
export function pruneCatalogModelEntry(raw: Readonly<Record<string, unknown>>): CatalogModelEntry {
  const out: Record<string, unknown> = {};
  for (const field of CATALOG_FIELDS) {
    if (raw[field] !== undefined) out[field] = raw[field];
  }
  return out as CatalogModelEntry;
}

function claim(value: boolean | undefined, note?: string): ModelCapability | undefined {
  if (value === undefined) return undefined;
  return {
    value: value ? "yes" : "no",
    source: "catalog",
    ...(note !== undefined ? { note } : {})
  };
}

function statusOf(raw: string | undefined): ModelStatus | undefined {
  return raw === "deprecated" || raw === "beta" || raw === "alpha" ? raw : undefined;
}

function modalityClaim(
  modalities: readonly string[] | undefined,
  needle: string,
  note: string
): ModelCapability | undefined {
  if (modalities === undefined) return undefined;
  return { value: modalities.includes(needle) ? "yes" : "no", source: "catalog", note };
}

function priceOf(entry: CatalogModelEntry): ModelPrice | undefined {
  const input = entry.cost?.input;
  const output = entry.cost?.output;
  if (typeof input !== "number" || typeof output !== "number") return undefined;
  if (!Number.isFinite(input) || !Number.isFinite(output)) return undefined;
  if (input <= 0 && output <= 0) return undefined;
  return { inputPerMillionUsd: input, outputPerMillionUsd: output };
}

function limitsOf(entry: CatalogModelEntry): ModelLimits {
  const build = (value: number | undefined) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? ({ value, source: "catalog" } as const)
      : undefined;
  const contextTokens = build(entry.limit?.context);
  const inputTokens = build(entry.limit?.input);
  const outputTokens = build(entry.limit?.output);
  return {
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {})
  };
}

/**
 * Fold one catalog entry into a `ModelDescriptor`. Fields absent from the catalog produce NO claim
 * at all (not an `unknown` assertion), so a silent catalog can never override a route fact we know.
 */
export function modelDescriptorFromCatalog(
  providerId: string,
  modelId: string,
  entry: CatalogModelEntry,
  dated: string
): ModelDescriptor {
  const capabilities: Partial<Record<ModelCapabilityKey, ModelCapability>> = {};
  const set = (key: ModelCapabilityKey, value: ModelCapability | undefined): void => {
    if (value !== undefined) capabilities[key] = value;
  };
  const note = `models.dev catalog, ${dated}`;
  set("temperature", claim(entry.temperature, `${note} — temperature`));
  set("toolCalling", claim(entry.tool_call, `${note} — tool_call`));
  set("reasoning", claim(entry.reasoning, `${note} — reasoning`));
  set("structuredOutput", claim(entry.structured_output, `${note} — structured_output`));
  set("fileInput", claim(entry.attachment, `${note} — attachment`));
  const inputs = entry.modalities?.input;
  set("visionInput", modalityClaim(inputs, "image", `${note} — modalities.input`));
  set("audioInput", modalityClaim(inputs, "audio", `${note} — modalities.input`));
  set("videoInput", modalityClaim(inputs, "video", `${note} — modalities.input`));
  if (entry.reasoning_options !== undefined) {
    capabilities.reasoningEffort = { value: "yes", source: "catalog", note: `${note} — reasoning_options` };
  }

  const price = priceOf(entry);
  const status = statusOf(entry.status);
  return {
    id: modelId,
    providerId,
    capabilities,
    limits: limitsOf(entry),
    ...(price !== undefined ? { price } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(typeof entry.replacement === "string" && entry.replacement.length > 0
      ? { replacement: entry.replacement }
      : {}),
    ...(typeof entry.last_updated === "string" ? { lastUpdated: entry.last_updated } : {}),
    source: "catalog"
  };
}

/**
 * Fold a whole models.dev provider block. `catalogProviderId` is the upstream id (`alibaba`,
 * `google-vertex`); `providerId` is Omega's own.
 */
export function modelDescriptorsFromCatalog(
  api: CatalogApi,
  providerId: string,
  catalogProviderId: string,
  dated: string
): readonly ModelDescriptor[] {
  const models = api[catalogProviderId]?.models ?? {};
  return Object.keys(models)
    .sort()
    .map((modelId) => modelDescriptorFromCatalog(providerId, modelId, models[modelId]!, dated));
}
