/**
 * Live models.dev catalog layer — the "common model database" that lets every Connect vendor show a
 * REAL model list (with rates) instead of just `[default + type-a-custom-id]`. Mirrors Hermes'
 * `agent/models_dev.py`: a 4-tier resolution that is offline-first and never blocks the picker.
 *
 *   tier 1  BUNDLED snapshot   — {@link MODELS_DEV_SNAPSHOT}, always available, sync (ships in-repo)
 *   tier 2  DISK cache         — a fresh `~/.omega/models-dev.json` (within {@link CATALOG_TTL_MS})
 *   tier 3  NETWORK fetch      — https://models.dev/api.json, then written to the disk cache
 *   tier 4  STALE disk cache   — an expired cache still beats nothing when the network is down
 *
 * HONESTY: bundled/cached ids are REAL ids captured at a known date (see `MODELS_DEV_SNAPSHOT_GENERATED_AT`),
 * not guesses — consistent with the catalog's "no stale guesses" rule. The picker consumes the SYNC
 * accessors ({@link catalogModelIdsForVendor} / {@link catalogRatesForVendor}), which read the bundled
 * snapshot merged with whatever the last async {@link loadModelsDevCatalog} refreshed into memory. So a
 * fresh install shows real lists immediately; a live refresh only widens/updates them.
 */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ModelLimits } from "@omega/core";
import type { ConnectVendor } from "./store.js";
import { connectHomeDir } from "./store.js";
import { MODELS_DEV_SNAPSHOT, type BundledVendorCatalog } from "./models-dev-snapshot.js";

/** models.dev api endpoint (the community catalog of 100+ providers / 4000+ models). */
export const MODELS_DEV_URL = "https://models.dev/api.json";

/** Disk cache filename under the Connect home. */
const CACHE_FILE = "models-dev.json";

/** A disk cache younger than this is served without hitting the network (1 hour). */
export const CATALOG_TTL_MS = 60 * 60 * 1000;

/**
 * Per-vendor sanity bound on a live models.dev refresh. this was 50, applied after an
 * alphabetical sort, so the picker showed OpenRouter's first 50 ids (aion-labs/… to deepseek/…) and no
 * current GPT, Gemini, Llama, Grok or Qwen model was reachable. The bound is now far above any vendor's
 * real catalog, and the picker has a `/` filter for long lists. The bundled offline snapshot
 * (scripts/gen-models-dev-snapshot.mjs) keeps its own smaller cap to bound the bundle size.
 */
export const VENDOR_MODEL_CAP = 5000;

/**
 * Omega Connect vendor id → models.dev provider id. `ollama` is intentionally absent: its models are
 * local tags the user pulls, so there is no remote catalog to map (the picker falls back to the
 * default + custom-id for it). Keep this in sync with `scripts/gen-models-dev-snapshot.mjs`.
 */
export const MODELS_DEV_VENDOR_MAP: Partial<Record<ConnectVendor, string>> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  groq: "groq",
  openrouter: "openrouter",
  xai: "xai",
  deepseek: "deepseek",
  mistral: "mistral",
  qwen: "alibaba",
  moonshot: "moonshotai",
  zai: "zhipuai",
  nvidia: "nvidia",
  together: "togetherai",
  fireworks: "fireworks-ai",
  cerebras: "cerebras",
  perplexity: "perplexity",
  lmstudio: "lmstudio"
};

/** A per-vendor catalog: real model ids + `[inputPer1MUsd, outputPer1MUsd]` rates. */
export type VendorCatalog = BundledVendorCatalog;

/** The raw models.dev api.json shape (only the fields we read). */
interface ModelsDevApi {
  readonly [providerId: string]: {
    readonly models?: {
      readonly [modelId: string]: {
        readonly cost?: { readonly input?: number; readonly output?: number };
      };
    };
  };
}

/**
 * The freshest catalog a completed async load produced this process, per Omega vendor. Seeded empty;
 * the sync accessors merge it OVER the bundled snapshot so a refresh widens/updates the picker without
 * any caller having to thread the result through.
 */
let refreshedCatalog: Partial<Record<ConnectVendor, VendorCatalog>> = {};

function isConnectVendorKey(vendor: string): vendor is ConnectVendor {
  return vendor in MODELS_DEV_VENDOR_MAP || vendor === "ollama";
}

/** Fold a models.dev api payload into per-Omega-vendor catalogs (ids + rates), capped + deterministic. */
export function foldModelsDevApi(api: ModelsDevApi): Partial<Record<ConnectVendor, VendorCatalog>> {
  const out: Partial<Record<ConnectVendor, VendorCatalog>> = {};
  for (const [vendor, providerId] of Object.entries(MODELS_DEV_VENDOR_MAP)) {
    const models = api[providerId]?.models ?? {};
    const ids = Object.keys(models).sort().slice(0, VENDOR_MODEL_CAP);
    const rates: Record<string, readonly number[]> = {};
    for (const id of ids) {
      const cost = models[id]?.cost ?? {};
      if (typeof cost.input === "number" && typeof cost.output === "number" && (cost.input > 0 || cost.output > 0)) {
        rates[id] = [cost.input, cost.output];
      }
    }
    out[vendor as ConnectVendor] = { models: ids, rates };
  }
  return out;
}

/** The bundled (sync, always-available) catalog for a vendor, or undefined when it has none. */
export function bundledCatalogForVendor(vendor: string): VendorCatalog | undefined {
  return isConnectVendorKey(vendor) ? MODELS_DEV_SNAPSHOT[vendor] : undefined;
}

/**
 * SYNC: known model ids for a vendor — the freshest async refresh if one landed, else the bundled
 * snapshot, else `[]`. Deterministic order. This is what the model picker reads (no await).
 */
export function catalogModelIdsForVendor(vendor: string): readonly string[] {
  if (!isConnectVendorKey(vendor)) {
    return [];
  }
  const live = refreshedCatalog[vendor];
  if (live !== undefined && live.models.length > 0) {
    return withProviderListed(vendor, live.models);
  }
  return withProviderListed(vendor, MODELS_DEV_SNAPSHOT[vendor]?.models ?? []);
}

/**
 * SYNC: `modelId → [inputPer1MUsd, outputPer1MUsd]` for a vendor — freshest refresh else bundled. Used
 * to price the cost guard so the expensive-switch warning fires across all vendors, not just the two
 * hand-priced house models.
 */
export function catalogRatesForVendor(vendor: string): Readonly<Record<string, readonly number[]>> {
  if (!isConnectVendorKey(vendor)) {
    return {};
  }
  const live = refreshedCatalog[vendor];
  if (live !== undefined && Object.keys(live.rates).length > 0) {
    return live.rates;
  }
  return MODELS_DEV_SNAPSHOT[vendor]?.rates ?? {};
}

/** Options for {@link loadModelsDevCatalog} — every side effect is injectable for tests. */
export interface LoadModelsDevOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Injected fetch (defaults to global). A network failure falls through to the stale disk cache. */
  readonly fetch?: typeof fetch;
  /** Injected clock (ms epoch) for TTL math; defaults to Date.now. */
  readonly now?: () => number;
  /** Override the cache directory (defaults to the Connect home). */
  readonly cacheDir?: string;
  /** Force a network refresh even if the disk cache is fresh. */
  readonly force?: boolean;
}

interface DiskCache {
  readonly fetchedAt: number;
  readonly api: ModelsDevApi;
}

/**
 * Load the models.dev catalog with the 4-tier strategy, updating the in-memory refresh cache the sync
 * accessors read. Returns the per-vendor catalogs. NEVER throws — a total failure yields the bundled
 * snapshot folded into the same shape, so callers always get a usable map. Best-effort: intended to be
 * fired (and awaited or not) before opening the model picker.
 */
export async function loadModelsDevCatalog(
  options: LoadModelsDevOptions = {}
): Promise<Partial<Record<ConnectVendor, VendorCatalog>>> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetch ?? fetch;
  const dir = options.cacheDir ?? connectHomeDir(options.env);
  const cachePath = path.join(dir, CACHE_FILE);

  // Only hit the real network from the DEFAULT global fetch outside tests/offline — a caller that
  // injects `options.fetch` (the tests) always exercises the network tier, so it stays deterministic
  // and hermetic. This is what keeps the fire-and-forget App-mount refresh from making a live request
  // under vitest (which would hang the sandbox) or when the operator opted out.
  const offline = env.OMEGA_OFFLINE === "1" || env.OMEGA_MODELS_DEV_REFRESH === "0";
  const allowNetwork = options.fetch !== undefined || (env.VITEST === undefined && !offline);

  // Tier 2: a fresh disk cache short-circuits the network.
  if (options.force !== true) {
    const cached = await readDiskCache(cachePath);
    if (cached !== undefined && now() - cached.fetchedAt < CATALOG_TTL_MS) {
      return adopt(foldModelsDevApi(cached.api));
    }
  }

  // Tier 3: network fetch (bounded by a timeout so a hung network never dangles), then persist.
  if (allowNetwork) {
    try {
      const res = await fetchImpl(MODELS_DEV_URL, networkInit());
      if (res.ok) {
        const api = (await res.json()) as ModelsDevApi;
        await writeDiskCache(cachePath, dir, { fetchedAt: now(), api });
        return adopt(foldModelsDevApi(api));
      }
    } catch {
      // fall through to stale cache / bundled
    }
  }

  // Tier 4: a stale disk cache still beats nothing.
  const stale = await readDiskCache(cachePath);
  if (stale !== undefined) {
    return adopt(foldModelsDevApi(stale.api));
  }

  // Tier 1: bundled snapshot (folded into the same shape).
  return adopt(bundledAsCatalog());
}

/** Reset the in-memory refresh cache (tests). */
export function resetModelsDevRefreshCache(): void {
  refreshedCatalog = {};
}

/** Bound the network fetch so a hung request never dangles (best-effort; older runtimes omit the signal). */
function networkInit(): RequestInit {
  try {
    return { signal: AbortSignal.timeout(8000) };
  } catch {
    return {};
  }
}

function adopt(catalog: Partial<Record<ConnectVendor, VendorCatalog>>): Partial<Record<ConnectVendor, VendorCatalog>> {
  refreshedCatalog = catalog;
  return catalog;
}

function bundledAsCatalog(): Partial<Record<ConnectVendor, VendorCatalog>> {
  const out: Partial<Record<ConnectVendor, VendorCatalog>> = {};
  for (const vendor of Object.keys(MODELS_DEV_VENDOR_MAP) as ConnectVendor[]) {
    const snap = MODELS_DEV_SNAPSHOT[vendor];
    if (snap !== undefined) {
      out[vendor] = snap;
    }
  }
  return out;
}

async function readDiskCache(cachePath: string): Promise<DiskCache | undefined> {
  try {
    const parsed = JSON.parse(await readFile(cachePath, "utf8")) as Partial<DiskCache>;
    if (typeof parsed.fetchedAt === "number" && parsed.api !== undefined && typeof parsed.api === "object") {
      return { fetchedAt: parsed.fetchedAt, api: parsed.api };
    }
  } catch {
    // missing / malformed cache → undefined
  }
  return undefined;
}

async function writeDiskCache(cachePath: string, dir: string, cache: DiskCache): Promise<void> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Private like every other file under ~/.omega. `mode` only applies on create, so an
    // existing cache written 0664 by an older release is repaired with an explicit chmod.
    await writeFile(cachePath, JSON.stringify(cache), { encoding: "utf8", mode: 0o600 });
    await chmod(cachePath, 0o600);
  } catch {
    // cache write is best-effort; the in-memory refresh already applies for this process
  }
}

// ---------------------------------------------------------------------------------------------
// Provider-listed models and "new" marks (filled by connect/model-list-refresh.ts)
// ---------------------------------------------------------------------------------------------
//
// models.dev is one source. A connected provider's own model-listing endpoint can name ids models.dev
// does not list yet; connect/model-list-refresh.ts fetches those lists and hands them here. The sync
// accessor above appends them after the catalog ids, so the /model picker, `omega models` and the
// `--model` check all see them. Nothing in this section touches the network.

/** Disk cache of the provider lists and new-model marks, under the Connect home (written 0600). */
export const MODEL_LIST_CACHE_FILE = "model-list.json";

/** How long a model a refresh added keeps its "new" mark in /model (7 days). */
export const NEW_MODEL_MARK_MS = 7 * 24 * 60 * 60 * 1000;

/** Model ids each provider's own endpoint listed at the last refresh, per Omega vendor. */
let providerListedModels: Partial<Record<ConnectVendor, readonly string[]>> = {};
/** Context/output limits reported by the active provider account or local server, per model. */
export type ProviderListedModelLimits = Partial<Record<ConnectVendor, Readonly<Record<string, ModelLimits>>>>;
let providerListedModelLimits: ProviderListedModelLimits = {};
/** When a refresh first added each model id (ms epoch), per Omega vendor. */
let newModelFirstSeen: Partial<Record<ConnectVendor, Readonly<Record<string, number>>>> = {};
/** False until a refresh or the disk cache has filled the two maps above in this process. */
let providerListsLoaded = false;
/** Providers whose authenticated model list is an entitlement signal, rather than a public catalog. */
const ACCOUNT_ENTITLEMENT_VENDORS = new Set<ConnectVendor>(["openai", "google", "anthropic"]);

/** Replace the provider-listed ids and new-model marks the sync accessors read. */
export function setProviderListedModels(
  lists: Partial<Record<ConnectVendor, readonly string[]>>,
  firstSeen: Partial<Record<ConnectVendor, Readonly<Record<string, number>>>>,
  limits: ProviderListedModelLimits = {}
): void {
  providerListedModels = lists;
  providerListedModelLimits = limits;
  newModelFirstSeen = firstSeen;
  providerListsLoaded = true;
}

/**
 * SYNC: the ids a vendor's own endpoint listed at the last refresh, or `[]`. The first read in a process
 * that has not refreshed yet reads `~/.omega/model-list.json` once, so `omega chat --model <id>` and
 * `omega models` know a provider-listed id before any refresh runs in that process. Under vitest the
 * disk is left alone (tests load it explicitly), as the network tier is.
 */
export function providerListedModelIds(vendor: string): readonly string[] {
  ensureProviderListsLoaded();
  return isConnectVendorKey(vendor) ? (providerListedModels[vendor] ?? []) : [];
}

/** A listed id that is the row's id or a dated or versioned release of it (`claude-sonnet-4-5-20250929`). */
function listedAs(listed: string, modelId: string): boolean {
  return listed === modelId ||
    (listed.startsWith(`${modelId}-`) && /^(?:\d{8}|\d{3}|latest)$/u.test(listed.slice(modelId.length + 1)));
}

/**
 * Whether the provider's authenticated listing says this model is callable. `false` is a hint for the
 * picker's label, never a block: `undefined` whenever the cached list may not describe the credential
 * and route in use now — no entitlement-aware listing for this vendor, a sign-in (OAuth) route, a
 * custom `<VENDOR>_BASE_URL`, or a list cut at {@link VENDOR_MODEL_CAP}. An alias row counts as listed
 * when a dated release of it is.
 */
export function providerModelAvailability(
  vendor: string,
  modelId: string,
  authMode?: "oauth" | "apiKey",
  env: NodeJS.ProcessEnv = process.env,
): boolean | undefined {
  ensureProviderListsLoaded();
  // A sign-in route has its own entitlements (ChatGPT's Codex allowlist, Claude's subscription), and
  // the list may have been fetched with an API key: it must not annotate those rows.
  if (authMode === "oauth") return undefined;
  if (!isConnectVendorKey(vendor) || !ACCOUNT_ENTITLEMENT_VENDORS.has(vendor)) return undefined;
  if ((env[`${vendor.toUpperCase()}_BASE_URL`] ?? "").trim() !== "") return undefined;
  if (!Object.hasOwn(providerListedModels, vendor)) return undefined;
  const listed = providerListedModels[vendor] ?? [];
  if (listed.length >= VENDOR_MODEL_CAP) return undefined;
  return listed.some((id) => listedAs(id, modelId));
}

function ensureProviderListsLoaded(): void {
  if (!providerListsLoaded && process.env.VITEST === undefined) {
    loadProviderListsFromDisk();
  }
}

/** Context/output limits from the active provider account or server, or undefined when it shared no metadata. */
export function providerListedLimits(vendor: string, modelId: string): ModelLimits | undefined {
  if (!providerListsLoaded && process.env.VITEST === undefined) loadProviderListsFromDisk();
  return isConnectVendorKey(vendor) ? providerListedModelLimits[vendor]?.[modelId] : undefined;
}

/** True when a refresh added `modelId` to `vendor`'s list less than {@link NEW_MODEL_MARK_MS} ago. */
export function isNewCatalogModel(vendor: string, modelId: string, now: number = Date.now()): boolean {
  if (!isConnectVendorKey(vendor)) {
    return false;
  }
  const firstSeen = newModelFirstSeen[vendor]?.[modelId];
  return typeof firstSeen === "number" && now - firstSeen >= 0 && now - firstSeen < NEW_MODEL_MARK_MS;
}

/** Forget the provider-listed ids and marks (tests). */
export function resetProviderListedModels(): void {
  providerListedModels = {};
  providerListedModelLimits = {};
  newModelFirstSeen = {};
  providerListsLoaded = false;
}

/** Catalog ids first, then the provider-only ids in the provider's order (deduplicated). */
function withProviderListed(vendor: ConnectVendor, catalog: readonly string[]): readonly string[] {
  const listed = providerListedModelIds(vendor);
  if (listed.length === 0) {
    return catalog;
  }
  const known = new Set(catalog);
  const extra = listed.filter((id) => !known.has(id));
  return extra.length === 0 ? catalog : [...catalog, ...extra];
}

/** Read the provider lists and marks once from the disk cache; a missing or malformed file leaves them empty. */
function loadProviderListsFromDisk(): void {
  providerListsLoaded = true;
  try {
    const parsed = JSON.parse(readFileSync(path.join(connectHomeDir(), MODEL_LIST_CACHE_FILE), "utf8")) as {
      providers?: unknown;
      limits?: unknown;
      firstSeen?: unknown;
    };
    providerListedModels = sanitizeVendorLists(parsed.providers);
    providerListedModelLimits = sanitizeProviderListedLimits(parsed.limits);
    newModelFirstSeen = sanitizeFirstSeen(parsed.firstSeen);
  } catch {
    // no cache yet, or unreadable: the catalog alone stands
  }
}

/** Keep only `{ vendor: string[] }` entries for known vendors, each id a non-empty string. */
export function sanitizeVendorLists(value: unknown): Partial<Record<ConnectVendor, readonly string[]>> {
  const out: Partial<Record<ConnectVendor, readonly string[]>> = {};
  if (value === null || typeof value !== "object") {
    return out;
  }
  for (const [vendor, ids] of Object.entries(value as Record<string, unknown>)) {
    if (!isConnectVendorKey(vendor) || !Array.isArray(ids)) {
      continue;
    }
    const clean = [...new Set(ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))];
    out[vendor] = clean.slice(0, VENDOR_MODEL_CAP);
  }
  return out;
}

/** Keep only provider-reported positive token limits, stamping their provenance as `provider`. */
export function sanitizeProviderListedLimits(value: unknown): ProviderListedModelLimits {
  const out: ProviderListedModelLimits = {};
  if (value === null || typeof value !== "object") return out;
  for (const [vendor, entries] of Object.entries(value as Record<string, unknown>)) {
    if (!isConnectVendorKey(vendor) || entries === null || typeof entries !== "object") continue;
    const clean: Record<string, ModelLimits> = {};
    for (const [id, raw] of Object.entries(entries as Record<string, unknown>)) {
      if (id.trim().length === 0 || raw === null || typeof raw !== "object") continue;
      const record = raw as Record<string, unknown>;
      const positive = (key: string): number | undefined => {
        const candidate = record[key];
        const value = candidate !== null && typeof candidate === "object"
          ? (candidate as { value?: unknown }).value
          : candidate;
        return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
      };
      const context = positive("contextTokens");
      const input = positive("inputTokens");
      const output = positive("outputTokens");
      if (context === undefined && input === undefined && output === undefined) continue;
      clean[id] = {
        ...(context !== undefined ? { contextTokens: { value: context, source: "provider" } } : {}),
        ...(input !== undefined ? { inputTokens: { value: input, source: "provider" } } : {}),
        ...(output !== undefined ? { outputTokens: { value: output, source: "provider" } } : {})
      };
    }
    if (Object.keys(clean).length > 0) out[vendor] = clean;
  }
  return out;
}

/** Keep only `{ vendor: { id: msEpoch } }` entries for known vendors. */
export function sanitizeFirstSeen(value: unknown): Partial<Record<ConnectVendor, Readonly<Record<string, number>>>> {
  const out: Partial<Record<ConnectVendor, Readonly<Record<string, number>>>> = {};
  if (value === null || typeof value !== "object") {
    return out;
  }
  for (const [vendor, marks] of Object.entries(value as Record<string, unknown>)) {
    if (!isConnectVendorKey(vendor) || marks === null || typeof marks !== "object") {
      continue;
    }
    const clean: Record<string, number> = {};
    for (const [id, at] of Object.entries(marks as Record<string, unknown>)) {
      if (id.trim().length > 0 && typeof at === "number" && Number.isFinite(at)) {
        clean[id] = at;
      }
    }
    out[vendor] = clean;
  }
  return out;
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { readFileSync } from "node:fs";
