/**
 * Layer the models.dev catalog into the registry.
 *
 * We already download this file and already throw away everything in it except `cost`
 * (`connect/models-dev.ts:foldModelsDevApi` reads only `cost`, and the snapshot generator keeps only
 * `cost`). The catalog declared `temperature: false` for all four Codex-allowlisted models BEFORE the
 * 2026-07-24 outage. This module is the consumer that makes the rest of the file count.
 *
 * The offline-first tiering already implemented in `connect/models-dev.ts` is reused verbatim
 * (bundled snapshot → disk cache → network → stale cache), so nothing here can block a picker or a
 * chat launch on the network.
 *
 * KNOWN SIMPLIFICATION, stated rather than hidden: catalog models are keyed by PROVIDER, not by
 * endpoint, so `google` and `google-vertex` are folded into the single `google` provider as a union.
 * Their id sets overlap almost entirely and the meet keeps the narrower claim, so a wrong-endpoint
 * claim can only ever make us MORE conservative. Per-endpoint model sets are a later refinement.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  builtinModelRegistry,
  modelDescriptorsFromCatalog,
  type CatalogApi,
  type ModelDescriptor,
  type ModelRegistry
} from "@omega/core";
import { connectCacheDir } from "../connect/store.js";

const CACHE_FILE = "models-dev.json";

/** Endpoint-specific upstream catalogs folded into their Omega provider. */
const EXTRA_CATALOG_SOURCES: Readonly<Record<string, readonly string[]>> = {
  google: ["google-vertex"]
};

export interface CatalogRegistryOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Override the cache directory (defaults to the profile-scoped cache directory). */
  readonly cacheDir?: string;
  /** Pre-loaded catalog payload; skips all I/O. */
  readonly api?: CatalogApi;
  /** Date string stamped into every capability note, so a refusal can quote its source. */
  readonly dated?: string;
}

/** Read the models.dev disk cache written by `loadModelsDevCatalog`. Never throws. */
export async function readCatalogCache(
  options: CatalogRegistryOptions = {}
): Promise<{ readonly api: CatalogApi; readonly fetchedAt: number } | undefined> {
  const dir = options.cacheDir ?? connectCacheDir(options.env);
  try {
    const parsed = JSON.parse(await readFile(path.join(dir, CACHE_FILE), "utf8")) as {
      fetchedAt?: number;
      api?: CatalogApi;
    };
    if (typeof parsed.fetchedAt === "number" && parsed.api !== undefined) {
      return { api: parsed.api, fetchedAt: parsed.fetchedAt };
    }
  } catch {
    // A missing or malformed cache is not an error; the builtin registry stands alone.
  }
  return undefined;
}

/** Fold a catalog payload into `ModelDescriptor`s for every provider Omega knows. */
export function catalogModelDescriptors(api: CatalogApi, dated: string): readonly ModelDescriptor[] {
  const out: ModelDescriptor[] = [];
  for (const provider of builtinModelRegistry().listProviders()) {
    const sources = [
      ...(provider.catalogProviderId !== undefined ? [provider.catalogProviderId] : []),
      ...(EXTRA_CATALOG_SOURCES[provider.id] ?? [])
    ];
    for (const source of sources) {
      out.push(...modelDescriptorsFromCatalog(api, provider.id, source, dated));
    }
  }
  return out;
}

/**
 * The registry every CLI surface should use: builtin facts first, catalog layered under them.
 *
 * Builtin claims WIN over catalog claims when they disagree, because the meet keeps the narrower
 * value and our builtin entries exist precisely to record a route we have seen fail.
 */
export async function catalogBackedRegistry(
  options: CatalogRegistryOptions = {}
): Promise<{ readonly registry: ModelRegistry; readonly source: "catalog" | "builtin"; readonly models: number }> {
  const cached = options.api !== undefined ? { api: options.api, fetchedAt: Date.now() } : await readCatalogCache(options);
  if (cached === undefined) {
    return { registry: builtinModelRegistry(), source: "builtin", models: 0 };
  }
  const dated = options.dated ?? new Date(cached.fetchedAt).toISOString().slice(0, 10);
  const descriptors = catalogModelDescriptors(cached.api, dated);
  return {
    registry: builtinModelRegistry().withModels(descriptors),
    source: "catalog",
    models: descriptors.length
  };
}
