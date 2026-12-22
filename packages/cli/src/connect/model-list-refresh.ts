/**
 * Live model-list refresh: keeps the /model picker, `omega models` and the `--model` check current as
 * providers ship new models, without waiting for an Omega release.
 *
 * Sources, each settled on its own (one 401 or timeout never drops or overwrites another's list):
 *   - models.dev (https://models.dev/api.json), through `loadModelsDevCatalog` (connect/models-dev.ts);
 *   - the model-listing endpoint of each CONNECTED provider:
 *       openai      GET https://api.openai.com/v1/models                     Authorization: Bearer <API key>
 *       openrouter  GET https://openrouter.ai/api/v1/models                  (a public list: no credential is sent)
 *       google      GET https://generativelanguage.googleapis.com/v1beta/models   x-goog-api-key: <API key>
 *       anthropic   GET https://api.anthropic.com/v1/models                  x-api-key: <API key>
 *       ollama      GET <OLLAMA_HOST or localhost:11434>/api/tags            (connect/local-server-probe.ts)
 *
 * Cadence: the full-screen chat refreshes in the background at launch, at most once per
 * {@link MODEL_LIST_REFRESH_TTL_MS} (6 hours, from `~/.omega/model-list.json`), each request bounded by a
 * short timeout. `/model refresh`, the picker's "↻ refresh model list" row and `omega models refresh`
 * refresh now. `OMEGA_OFFLINE=1` (or `OMEGA_MODELS_DEV_REFRESH=0`) means no request at all: the cached
 * lists are used as they are. The bundled snapshot stays the offline fallback.
 *
 * Credentials: an API key goes only to its own provider's endpoint above, with redirects refused, and is
 * never written to the cache or put in a message. A ChatGPT sign-in (openai OAuth) is never sent here:
 * that route serves the Codex model list (connect/codex-models.ts), which the picker reads from the Codex
 * CLI's own cache each time it opens. A Claude sign-in token is never used; Anthropic lists only with an
 * API key. When OPENAI_BASE_URL or ANTHROPIC_BASE_URL sends the key to another host, that provider's
 * listing is skipped rather than sending the key to a host the chat does not use.
 *
 * "New": a model id a refresh adds to a list that source has answered before. The first answer from
 * each source is a baseline (a provider's endpoint also lists years-old ids, and the bundled snapshot is
 * capped), so nothing is marked until that source answers again. Added ids keep a "new" mark in /model
 * for {@link NEW_MODEL_MARK_MS}. Pricing is never guessed: a model with no known rate shows
 * "price unknown".
 */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ModelLimits } from "@omega/core";
import { readProviderKeyFile } from "./key-file.js";
import { probeLocalServer } from "./local-server-probe.js";
import {
  MODELS_DEV_VENDOR_MAP,
  MODEL_LIST_CACHE_FILE,
  NEW_MODEL_MARK_MS,
  VENDOR_MODEL_CAP,
  catalogModelIdsForVendor,
  loadModelsDevCatalog,
  sanitizeFirstSeen,
  sanitizeProviderListedLimits,
  sanitizeVendorLists,
  setProviderListedModels,
  type ProviderListedModelLimits,
  type VendorCatalog,
} from "./models-dev.js";
import { ollamaHostBaseUrl } from "./ollama-host.js";
import {
  OmegaConnectStore,
  connectHomeDir,
  type ConnectConfig,
  type ConnectVendor,
} from "./store.js";
import { VENDOR_PROFILES, anthropicBaseUrlFromEnv, vendorEnvApiKey } from "./vendor-metadata.js";

/** A refresh at full-screen chat launch runs at most this often (6 hours). */
export const MODEL_LIST_REFRESH_TTL_MS = 6 * 60 * 60 * 1000;

/** Each provider request gives up after this long, so a hung endpoint never holds a refresh. */
export const MODEL_LIST_FETCH_TIMEOUT_MS = 6000;

/** The providers whose own model-listing endpoint a refresh asks. */
export const PROVIDER_LIST_VENDORS = [
  "openai",
  "openrouter",
  "google",
  "anthropic",
  "ollama",
  "lmstudio",
] as const;
export type ProviderListVendor = (typeof PROVIDER_LIST_VENDORS)[number];

/** One source a refresh asks: models.dev or a provider's own endpoint. */
export type ModelListSource = "models.dev" | ProviderListVendor;

/** The listing endpoints (the Ollama address comes from OLLAMA_HOST; see local-server-probe.ts). */
export const PROVIDER_MODEL_LIST_URLS = {
  openai: "https://api.openai.com/v1/models",
  openrouter: "https://openrouter.ai/api/v1/models",
  google: "https://generativelanguage.googleapis.com/v1beta/models",
  anthropic: "https://api.anthropic.com/v1/models",
} as const;

/** How many pages a paginated listing (Gemini, Anthropic) may take before it stops. */
const MAX_LIST_PAGES = 5;

/** OpenAI ids that are not chat models (embeddings, speech, images, moderation, legacy completions). */
const OPENAI_NON_CHAT_RE =
  /(?:embedding|moderation|whisper|transcribe|tts|dall-e|gpt-image|chatgpt-image|sora|realtime|babbage|davinci)/iu;

/** What one source did in a refresh. `reason` is an HTTP status, a timeout or why it was skipped: never a body or a key. */
export interface ModelListSourceResult {
  readonly source: ModelListSource;
  readonly status: "ok" | "failed" | "skipped";
  /** How many model ids the source listed (when `ok`). */
  readonly models?: number;
  readonly reason?: string;
  /** True when this was the source's first answer, recorded as the baseline for "new". */
  readonly baseline?: boolean;
}

/** The outcome of {@link refreshModelList}. Never carries a credential. */
export interface ModelListRefreshResult {
  /**
   * `refreshed`: at least one source answered. `failed`: every source asked failed, so the previous list was
   * kept. `cached`: no request was made (the last refresh is younger than the TTL, or the network is off in
   * tests). `offline`: OMEGA_OFFLINE=1 or OMEGA_MODELS_DEV_REFRESH=0.
   */
  readonly status: "refreshed" | "failed" | "cached" | "offline";
  /** Model ids this refresh added, per vendor (only from sources that had answered before). */
  readonly added: Readonly<Partial<Record<ConnectVendor, readonly string[]>>>;
  readonly addedCount: number;
  readonly sources: readonly ModelListSourceResult[];
  /** When the lists in use were last checked against the network (ms epoch), if ever. */
  readonly checkedAt?: number;
}

/** Options for {@link refreshModelList}; every side effect is injectable for tests. */
export interface RefreshModelListOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Injected fetch (defaults to the global one). */
  readonly fetch?: typeof fetch;
  /** Injected clock (ms epoch). */
  readonly now?: () => number;
  /** The Connect home that holds the caches and the stored credentials (defaults to `~/.omega`, profile-scoped). */
  readonly homeDir?: string;
  /**
   * `startup` honors the TTL and asks a local Ollama only when it is configured; `manual` (the /model
   * refresh, the picker row, `omega models refresh`) refreshes now and also asks a local Ollama.
   */
  readonly trigger?: "startup" | "manual";
  /** Per-request timeout (defaults to {@link MODEL_LIST_FETCH_TIMEOUT_MS}). */
  readonly timeoutMs?: number;
}

/** The on-disk cache (`~/.omega/model-list.json`, 0600). It holds model ids and timestamps only. */
interface ModelListCache {
  readonly version: 1;
  /** When a refresh last reached for the network (ms epoch); the TTL counts from here. */
  readonly checkedAt: number;
  /** The last list each provider's endpoint returned. A failed provider keeps its previous entry. */
  readonly providers: Partial<Record<ConnectVendor, readonly string[]>>;
  /** Context/output limits the provider reported for each model, when its listing includes them. */
  readonly limits: ProviderListedModelLimits;
  /** Sources that have answered at least once (their next answer can mark models new). */
  readonly baselined: readonly ModelListSource[];
  /** When a refresh first added each id, per vendor; entries older than the mark window are dropped. */
  readonly firstSeen: Partial<Record<ConnectVendor, Readonly<Record<string, number>>>>;
}

/** Whether a provider answered, and with which ids. */
type Settled =
  | {
      readonly ok: true;
      readonly models: readonly string[];
      readonly limits?: Readonly<Record<string, ModelLimits>>;
    }
  | { readonly ok: false; readonly reason: string };

/** Whether a source answered, and how many ids it listed. */
type SourceOutcome =
  { readonly ok: true; readonly count: number } | { readonly ok: false; readonly reason: string };

/** How a provider will be asked, or why it will not. */
type ListingPlan =
  | { readonly kind: "list"; readonly key?: string; readonly optional?: true }
  | { readonly kind: "skip"; readonly reason: string }
  | { readonly kind: "absent" };

/** Refreshes run one at a time, so a manual refresh never races the launch refresh's cache write. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * True when OMEGA_OFFLINE=1 or OMEGA_MODELS_DEV_REFRESH=0: no model-list request of any kind, the same
 * switches the models.dev catalog has always honored.
 */
export function modelListOffline(env: NodeJS.ProcessEnv): boolean {
  return env.OMEGA_OFFLINE === "1" || env.OMEGA_MODELS_DEV_REFRESH === "0";
}

/**
 * Refresh the model list, or load the cached one when no request is due. NEVER throws; a total failure
 * keeps the previous list and says so. The lists it lands in are read synchronously by the picker
 * (`catalogModelIdsForVendor`, `isNewCatalogModel`), so a caller may fire it and forget it.
 */
export function refreshModelList(
  options: RefreshModelListOptions = {},
): Promise<ModelListRefreshResult> {
  const run = queue.then(() => runRefresh(options));
  queue = run.catch(() => undefined);
  return run.catch(
    (): ModelListRefreshResult => ({ status: "failed", added: {}, addedCount: 0, sources: [] }),
  );
}

async function runRefresh(options: RefreshModelListOptions): Promise<ModelListRefreshResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const dir = options.homeDir ?? connectHomeDir(env);
  const cache = await readModelListCache(dir);
  const firstSeen = pruneFirstSeen(cache?.firstSeen ?? {}, now());

  // Land what is already on disk first (no network): the models.dev cache and the provider lists. This
  // is also the "before" list a refresh compares against.
  await loadModelsDevCatalog({ env, cacheDir: dir, fetch: cacheOnlyFetch });
  setProviderListedModels(cache?.providers ?? {}, firstSeen, cache?.limits ?? {});

  if (modelListOffline(env)) {
    return { status: "offline", added: {}, addedCount: 0, sources: [], ...checked(cache) };
  }
  // Only the default global fetch outside tests reaches the real network; an injected fetch (tests)
  // always does, so a test stays hermetic and the App-mount refresh never makes a live request under vitest.
  if (options.fetch === undefined && env.VITEST !== undefined) {
    return { status: "cached", added: {}, addedCount: 0, sources: [], ...checked(cache) };
  }
  const trigger = options.trigger ?? "startup";
  if (
    trigger === "startup" &&
    cache !== undefined &&
    now() - cache.checkedAt < MODEL_LIST_REFRESH_TTL_MS
  ) {
    return { status: "cached", added: {}, addedCount: 0, sources: [], checkedAt: cache.checkedAt };
  }

  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? MODEL_LIST_FETCH_TIMEOUT_MS;
  const vendors = listVendors();
  const before = new Map(
    vendors.map((vendor) => [vendor, new Set(catalogModelIdsForVendor(vendor))]),
  );
  const baselinedBefore = new Set<ModelListSource>(cache?.baselined ?? []);

  const plans = await planProviderListings(env, dir, trigger);
  // Every source in parallel; each settles on its own and none can reject (both callees never throw).
  const [modelsDev, providerResults] = await Promise.all([
    refreshModelsDev(env, dir, fetchImpl),
    Promise.all(
      plans.map(async ({ vendor, plan }) => ({
        vendor,
        plan,
        settled:
          plan.kind === "list"
            ? await listProviderModels(vendor, plan.key, env, fetchImpl, timeoutMs)
            : undefined,
      })),
    ),
  ]);

  const providers: Partial<Record<ConnectVendor, readonly string[]>> = {
    ...(cache?.providers ?? {}),
  };
  const limits: ProviderListedModelLimits = { ...(cache?.limits ?? {}) };
  const sources: ModelListSourceResult[] = [];
  const baselined = new Set(baselinedBefore);
  sources.push(sourceResult("models.dev", modelsDev.outcome, baselinedBefore));
  if (modelsDev.outcome.ok) baselined.add("models.dev");
  for (const { vendor, plan, settled } of providerResults) {
    if (plan.kind === "skip") {
      sources.push({ source: vendor, status: "skipped", reason: plan.reason });
      continue;
    }
    if (settled === undefined) continue;
    if (plan.kind === "list" && plan.optional === true && !settled.ok) continue;
    sources.push(
      sourceResult(
        vendor,
        settled.ok ? { ok: true, count: settled.models.length } : settled,
        baselinedBefore,
      ),
    );
    if (settled.ok) {
      providers[vendor] = settled.models;
      if (settled.limits !== undefined) limits[vendor] = settled.limits;
      baselined.add(vendor);
    }
  }
  setProviderListedModels(providers, firstSeen, limits);

  // "New": in the list now, not before, and named by a source that had answered before.
  const stamp = now();
  const added: Partial<Record<ConnectVendor, readonly string[]>> = {};
  let addedCount = 0;
  const nextFirstSeen: Partial<Record<ConnectVendor, Readonly<Record<string, number>>>> = {
    ...firstSeen,
  };
  for (const vendor of vendors) {
    const was = before.get(vendor) ?? new Set<string>();
    const fromModelsDev = new Set(
      baselinedBefore.has("models.dev") ? (modelsDev.catalog[vendor]?.models ?? []) : [],
    );
    const fromProvider = new Set(
      isProviderListVendor(vendor) && baselinedBefore.has(vendor) ? (providers[vendor] ?? []) : [],
    );
    const fresh = catalogModelIdsForVendor(vendor).filter(
      (id) => !was.has(id) && (fromModelsDev.has(id) || fromProvider.has(id)),
    );
    if (fresh.length === 0) continue;
    added[vendor] = fresh;
    addedCount += fresh.length;
    nextFirstSeen[vendor] = {
      ...(nextFirstSeen[vendor] ?? {}),
      ...Object.fromEntries(fresh.map((id) => [id, stamp])),
    };
  }
  setProviderListedModels(providers, nextFirstSeen, limits);

  const anyOk = sources.some((source) => source.status === "ok");
  await writeModelListCache(dir, {
    version: 1,
    checkedAt: stamp,
    providers,
    limits,
    baselined: [...baselined].sort(),
    firstSeen: nextFirstSeen,
  });
  return { status: anyOk ? "refreshed" : "failed", added, addedCount, sources, checkedAt: stamp };
}

/** Load the cached lists into memory without any request (for `omega models` and tests). Never throws. */
export async function loadCachedModelList(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly homeDir?: string;
    readonly now?: () => number;
  } = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const dir = options.homeDir ?? connectHomeDir(env);
  try {
    const cache = await readModelListCache(dir);
    setProviderListedModels(
      cache?.providers ?? {},
      pruneFirstSeen(cache?.firstSeen ?? {}, (options.now ?? Date.now)()),
      cache?.limits ?? {},
    );
  } catch {
    // the catalog alone stands
  }
}

// ---------------------------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------------------------

/** Every vendor whose list a refresh can change: the models.dev-mapped vendors plus Ollama. */
function listVendors(): readonly ConnectVendor[] {
  return [...(Object.keys(MODELS_DEV_VENDOR_MAP) as ConnectVendor[]), "ollama"];
}

/**
 * A fetch that never reaches the network, so `loadModelsDevCatalog` serves its disk cache (fresh or
 * stale) or the bundled snapshot. The launch refresh uses it inside the TTL.
 */
const cacheOnlyFetch: typeof fetch = () => Promise.reject(new Error("model list: cache only"));

/** Refresh models.dev now; on failure `loadModelsDevCatalog` keeps the stale disk cache or the snapshot. */
async function refreshModelsDev(
  env: NodeJS.ProcessEnv,
  dir: string,
  fetchImpl: typeof fetch,
): Promise<{
  readonly outcome: SourceOutcome;
  readonly catalog: Partial<Record<ConnectVendor, VendorCatalog>>;
}> {
  let outcome: { ok: boolean; reason: string } = { ok: false, reason: "network error" };
  const recording: typeof fetch = async (input, init) => {
    try {
      const response = await fetchImpl(input, init);
      outcome = response.ok
        ? { ok: true, reason: "" }
        : { ok: false, reason: `HTTP ${response.status}` };
      // A body that is not JSON sends `loadModelsDevCatalog` to its stale cache: count that as a failure too.
      const json = async (): Promise<unknown> => {
        try {
          return (await response.json()) as unknown;
        } catch (error) {
          outcome = { ok: false, reason: "unreadable answer" };
          throw error;
        }
      };
      return { ok: response.ok, status: response.status, json } as unknown as Response;
    } catch (error) {
      outcome = { ok: false, reason: failureReason(error) };
      throw error;
    }
  };
  const catalog = await loadModelsDevCatalog({ env, cacheDir: dir, fetch: recording, force: true });
  if (!outcome.ok) {
    return { outcome: { ok: false, reason: outcome.reason }, catalog };
  }
  const count = Object.values(catalog).reduce((sum, entry) => sum + (entry?.models.length ?? 0), 0);
  return { outcome: { ok: true, count }, catalog };
}

/** Which providers are connected and how each will be asked. Unconnected providers are left out. */
async function planProviderListings(
  env: NodeJS.ProcessEnv,
  dir: string,
  trigger: "startup" | "manual",
): Promise<readonly { readonly vendor: ProviderListVendor; readonly plan: ListingPlan }[]> {
  let config: ConnectConfig | undefined;
  try {
    config = await new OmegaConnectStore({ env, dir }).load();
  } catch {
    // An unreadable store (loose permissions, malformed) lists nothing from it; env keys and key files still count.
  }
  const out: { vendor: ProviderListVendor; plan: ListingPlan }[] = [];
  for (const vendor of PROVIDER_LIST_VENDORS) {
    const plan = await planProviderListing(vendor, env, dir, config, trigger);
    if (plan.kind !== "absent") out.push({ vendor, plan });
  }
  return out;
}

async function planProviderListing(
  vendor: ProviderListVendor,
  env: NodeJS.ProcessEnv,
  dir: string,
  config: ConnectConfig | undefined,
  trigger: "startup" | "manual",
): Promise<ListingPlan> {
  const stored = config?.credentials[vendor];
  if (vendor === "ollama" || vendor === "lmstudio") {
    // Keyless and local: ask when configured, and on every manual refresh so a newly started local
    // server can teach Omega its installed models and context limits.
    if (stored !== undefined || (vendor === "ollama" && ollamaHostBaseUrl(env) !== undefined)) return { kind: "list" };
    return trigger === "manual" ? { kind: "list", optional: true } : { kind: "absent" };
  }
  const fileKey = async (): Promise<string | undefined> =>
    await readProviderKeyFile(dir, vendor, VENDOR_PROFILES[vendor].aliases ?? []);
  const storedKey =
    stored?.authMode === "apiKey" ? stored.secret.reveal().trim() || undefined : undefined;
  if (vendor === "openrouter") {
    // OpenRouter's model list is public, so no credential is sent; a connected account is what asks for it.
    const connected =
      vendorEnvApiKey(vendor, env) !== undefined ||
      stored !== undefined ||
      (await fileKey()) !== undefined;
    return connected ? { kind: "list" } : { kind: "absent" };
  }
  if (vendor === "openai") {
    if (env.OPENAI_BASE_URL?.trim()) {
      return { kind: "skip", reason: "OPENAI_BASE_URL is set, so the key belongs to that host" };
    }
    if (stored?.authMode === "oauth") {
      return {
        kind: "skip",
        reason: "ChatGPT sign-in uses the Codex model list (read from the Codex CLI's cache)",
      };
    }
    const key = vendorEnvApiKey(vendor, env)?.value ?? (await fileKey()) ?? storedKey;
    return key !== undefined ? { kind: "list", key } : { kind: "absent" };
  }
  if (vendor === "anthropic") {
    if (anthropicBaseUrlFromEnv(env) !== undefined) {
      return { kind: "skip", reason: "ANTHROPIC_BASE_URL is set, so the key belongs to that host" };
    }
    // An Anthropic API key only. ANTHROPIC_AUTH_TOKEN is a bearer token for other hosts, and a Claude
    // sign-in token (stored OAuth, or an sk-ant-oat value) is never sent anywhere by Omega.
    const envKey = vendorEnvApiKey(vendor, env);
    const key =
      (envKey?.envVar === VENDOR_PROFILES.anthropic.apiKeyEnv ? envKey.value : undefined) ??
      (await fileKey()) ??
      storedKey;
    if (key === undefined) {
      return { kind: "absent" };
    }
    return key.startsWith("sk-ant-oat")
      ? { kind: "skip", reason: "a Claude sign-in token is never used; add an Anthropic API key" }
      : { kind: "list", key };
  }
  const key = vendorEnvApiKey(vendor, env)?.value ?? (await fileKey()) ?? storedKey;
  return key !== undefined ? { kind: "list", key } : { kind: "absent" };
}

/** Ask one provider's endpoint for its model ids. Never throws. */
export async function listProviderModels(
  vendor: ProviderListVendor,
  key: string | undefined,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  timeoutMs: number = MODEL_LIST_FETCH_TIMEOUT_MS,
): Promise<Settled> {
  try {
    switch (vendor) {
      case "ollama":
      case "lmstudio": {
        const probe = await probeLocalServer(vendor, {
          env,
          fetch: fetchImpl,
          timeoutMs: Math.min(timeoutMs, 2000),
          ...(vendor === "ollama" ? { includeModelDetails: true } : {})
        });
        if (!probe.running) return { ok: false, reason: "not running" };
        if (!probe.listed) {
          const status = Object.hasOwn(probe, "status") ? probe.status : undefined;
          const reason = status !== undefined ? `HTTP ${status}` : "unreadable answer";
          return { ok: false, reason };
        }
        return {
          ok: true,
          models: capped(probe.models),
          ...(probe.limits !== undefined ? { limits: probe.limits } : {})
        };
      }
      case "openrouter": {
        const body = await getJson(fetchImpl, PROVIDER_MODEL_LIST_URLS.openrouter, {}, timeoutMs);
        return body.ok ? modelsFrom(dataModels(body.value)) : body;
      }
      case "openai": {
        if (key === undefined) return { ok: false, reason: "no API key" };
        const body = await getJson(
          fetchImpl,
          PROVIDER_MODEL_LIST_URLS.openai,
          { authorization: `Bearer ${key}` },
          timeoutMs,
        );
        return body.ok
          ? modelsFrom(dataModels(body.value)?.filter((row) => !OPENAI_NON_CHAT_RE.test(row.id)))
          : body;
      }
      case "google": {
        if (key === undefined) return { ok: false, reason: "no API key" };
        const rows: ListedModel[] = [];
        let pageToken: string | undefined;
        for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
          const url = `${PROVIDER_MODEL_LIST_URLS.google}?pageSize=1000${pageToken !== undefined ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
          const body = await getJson(fetchImpl, url, { "x-goog-api-key": key }, timeoutMs);
          if (!body.ok) return body;
          const parsed = geminiPage(body.value);
          if (parsed === undefined) return { ok: false, reason: "unreadable answer" };
          rows.push(...parsed.models);
          pageToken = parsed.nextPageToken;
          if (pageToken === undefined) break;
        }
        return modelsFrom(rows);
      }
      case "anthropic": {
        if (key === undefined) return { ok: false, reason: "no API key" };
        const rows: ListedModel[] = [];
        let afterId: string | undefined;
        for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
          const url = `${PROVIDER_MODEL_LIST_URLS.anthropic}?limit=1000${afterId !== undefined ? `&after_id=${encodeURIComponent(afterId)}` : ""}`;
          const body = await getJson(
            fetchImpl,
            url,
            { "x-api-key": key, "anthropic-version": "2023-06-01" },
            timeoutMs,
          );
          if (!body.ok) return body;
          const pageModels = dataModels(body.value);
          if (pageModels === undefined) return { ok: false, reason: "unreadable answer" };
          rows.push(...pageModels);
          const record = body.value as { has_more?: unknown; last_id?: unknown };
          afterId =
            record.has_more === true && typeof record.last_id === "string"
              ? record.last_id
              : undefined;
          if (afterId === undefined) break;
        }
        return modelsFrom(rows);
      }
    }
  } catch (error) {
    return { ok: false, reason: failureReason(error) };
  }
}

/** GET a JSON body with a timeout, refusing redirects (a key never follows one to another host). */
async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Readonly<Record<string, string>>,
  timeoutMs: number,
): Promise<
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string }
> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, reason: `HTTP ${response.status}` };
    }
    try {
      return { ok: true, value: (await response.json()) as unknown };
    } catch {
      return { ok: false, reason: "unreadable answer" };
    }
  } catch (error) {
    return { ok: false, reason: controller.signal.aborted ? "timed out" : failureReason(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** A provider model row with optional account/server-reported token limits. */
type ListedModel = { readonly id: string; readonly limits?: ModelLimits };

/** `data[].id` of an OpenAI-style list body, retaining any standard context-limit fields. */
function dataModels(body: unknown): readonly ListedModel[] | undefined {
  const data = body !== null && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) return undefined;
  return data.flatMap((row) => {
    if (row === null || typeof row !== "object") return [];
    const record = row as Record<string, unknown>;
    const id = record.id;
    if (typeof id !== "string" || id.trim().length === 0) return [];
    const limits = providerLimits(record);
    return limits === undefined ? [{ id: id.trim() }] : [{ id: id.trim(), limits }];
  });
}

/** Convert provider/model registry fields to provenance-preserving limits. */
function providerLimits(record: Record<string, unknown>): ModelLimits | undefined {
  const number = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
    }
    return undefined;
  };
  const context = number("context_length", "contextLength", "max_context_length", "context_window", "max_model_len", "maxContextLength");
  const input = number("input_tokens", "inputTokenLimit", "max_input_tokens", "maxInputTokens");
  const output = number("output_tokens", "outputTokenLimit", "max_output_tokens", "maxOutputTokens");
  if (context === undefined && input === undefined && output === undefined) return undefined;
  return {
    ...(context !== undefined ? { contextTokens: { value: context, source: "provider" as const } } : {}),
    ...(input !== undefined ? { inputTokens: { value: input, source: "provider" as const } } : {}),
    ...(output !== undefined ? { outputTokens: { value: output, source: "provider" as const } } : {})
  };
}

/** One page of Gemini's models.list: model rows that generate content (`models/` stripped), and the next page token. */
function geminiPage(
  body: unknown,
): { readonly models: readonly ListedModel[]; readonly nextPageToken?: string } | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const record = body as { models?: unknown; nextPageToken?: unknown };
  if (record.models !== undefined && !Array.isArray(record.models)) return undefined;
  const models = (Array.isArray(record.models) ? record.models : []).flatMap((row) => {
    if (row === null || typeof row !== "object") return [];
    const entry = row as Record<string, unknown>;
    const methods = Array.isArray(entry.supportedGenerationMethods)
      ? entry.supportedGenerationMethods
      : undefined;
    if (methods !== undefined && !methods.includes("generateContent")) return [];
    if (typeof entry.name !== "string" || entry.name.trim().length === 0) return [];
    const id = entry.name.trim().replace(/^models\//u, "");
    const limits = providerLimits(entry);
    return limits === undefined ? [{ id }] : [{ id, limits }];
  });
  const next =
    typeof record.nextPageToken === "string" && record.nextPageToken.length > 0
      ? record.nextPageToken
      : undefined;
  return next !== undefined ? { models, nextPageToken: next } : { models };
}

/** Sorted (the HTTP endpoints return no useful order), deduplicated and capped like the catalog. */
function modelsFrom(rows: readonly ListedModel[] | undefined): Settled {
  if (rows === undefined) return { ok: false, reason: "unreadable answer" };
  const byId = new Map<string, ModelLimits>();
  for (const row of rows) {
    if (row.limits !== undefined) byId.set(row.id, row.limits);
  }
  const models = capped(rows.map((row) => row.id).sort());
  const limits = Object.fromEntries(models.flatMap((id) => byId.has(id) ? [[id, byId.get(id)!]] : []));
  return Object.keys(limits).length > 0 ? { ok: true, models, limits } : { ok: true, models };
}

/** Model ids deduplicated, in order, at most {@link VENDOR_MODEL_CAP} of them (whole ids, never a cut string). */
function capped(ids: readonly string[]): readonly string[] {
  return [...new Set(ids)].slice(0, VENDOR_MODEL_CAP);
}

/** A short, value-free reason for a failed request (never the error message, which may echo a URL). */
function failureReason(error: unknown): string {
  const name =
    error !== null && typeof error === "object" ? (error as { name?: unknown }).name : undefined;
  return name === "TimeoutError" || name === "AbortError" ? "timed out" : "network error";
}

function sourceResult(
  source: ModelListSource,
  outcome: SourceOutcome,
  baselinedBefore: ReadonlySet<ModelListSource>,
): ModelListSourceResult {
  if (!outcome.ok) {
    return { source, status: "failed", reason: outcome.reason };
  }
  return {
    source,
    status: "ok",
    models: outcome.count,
    ...(baselinedBefore.has(source) ? {} : { baseline: true }),
  };
}

function isProviderListVendor(vendor: string): vendor is ProviderListVendor {
  return (PROVIDER_LIST_VENDORS as readonly string[]).includes(vendor);
}

// ---------------------------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------------------------

function checked(cache: ModelListCache | undefined): { readonly checkedAt?: number } {
  return cache !== undefined ? { checkedAt: cache.checkedAt } : {};
}

function pruneFirstSeen(
  firstSeen: Partial<Record<ConnectVendor, Readonly<Record<string, number>>>>,
  now: number,
): Partial<Record<ConnectVendor, Readonly<Record<string, number>>>> {
  const out: Partial<Record<ConnectVendor, Readonly<Record<string, number>>>> = {};
  for (const [vendor, marks] of Object.entries(firstSeen) as [
    ConnectVendor,
    Readonly<Record<string, number>>,
  ][]) {
    const kept = Object.entries(marks).filter(([, at]) => now - at < NEW_MODEL_MARK_MS);
    if (kept.length > 0) out[vendor] = Object.fromEntries(kept);
  }
  return out;
}

const SOURCES: readonly ModelListSource[] = ["models.dev", ...PROVIDER_LIST_VENDORS];

async function readModelListCache(dir: string): Promise<ModelListCache | undefined> {
  try {
    const parsed = JSON.parse(
      await readFile(path.join(dir, MODEL_LIST_CACHE_FILE), "utf8"),
    ) as Partial<Record<keyof ModelListCache, unknown>>;
    if (typeof parsed.checkedAt !== "number" || !Number.isFinite(parsed.checkedAt))
      return undefined;
    return {
      version: 1,
      checkedAt: parsed.checkedAt,
      providers: sanitizeVendorLists(parsed.providers),
      limits: sanitizeProviderListedLimits(parsed.limits),
      baselined: Array.isArray(parsed.baselined)
        ? SOURCES.filter((source) => (parsed.baselined as unknown[]).includes(source))
        : [],
      firstSeen: sanitizeFirstSeen(parsed.firstSeen),
    };
  } catch {
    return undefined;
  }
}

async function writeModelListCache(dir: string, cache: ModelListCache): Promise<void> {
  const file = path.join(dir, MODEL_LIST_CACHE_FILE);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Private like every other file under ~/.omega; `mode` applies only on create, so chmod repairs an older file.
    await writeFile(file, `${JSON.stringify(cache)}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(file, 0o600);
  } catch {
    // best-effort: the in-memory lists already apply for this process
  }
}

// ---------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------

/** How many added ids the one-line summary names before "and N more". */
const NAMED_ADDED = 6;

/** The text `/model refresh`, the picker row and `omega models refresh` show for a result. */
export function formatModelListRefresh(result: ModelListRefreshResult): string {
  if (result.status === "offline") {
    return "model list not refreshed: offline mode (OMEGA_OFFLINE=1 or OMEGA_MODELS_DEV_REFRESH=0) makes no network request; the cached list is shown.";
  }
  if (result.status === "cached") {
    return "model list not refreshed: no request was made; the cached list is shown.";
  }
  const lines: string[] = [];
  if (result.status === "failed") {
    lines.push("model list refresh failed: kept the previous list.");
  } else {
    const names = Object.values(result.added).flatMap((ids) => ids ?? []);
    const shown = names.slice(0, NAMED_ADDED).join(", ");
    const more = names.length > NAMED_ADDED ? ` and ${names.length - NAMED_ADDED} more` : "";
    lines.push(
      result.addedCount > 0
        ? `model list updated: +${result.addedCount} new (${shown}${more})`
        : "model list updated: +0 new",
    );
  }
  const parts = result.sources.map((source) => {
    if (source.status === "ok") return `${source.source} ok`;
    if (source.status === "skipped")
      return `${source.source} skipped (${source.reason ?? "not asked"})`;
    return `${source.source} failed (${source.reason ?? "error"}; kept its previous list)`;
  });
  if (parts.length > 0) lines.push(`  ${parts.join(" · ")}`);
  const baseline = result.sources
    .filter((source) => source.baseline === true)
    .map((source) => source.source);
  if (baseline.length > 0) {
    lines.push(
      `  first answer from ${baseline.join(", ")}: kept as the baseline; models they add later are marked new in /model`,
    );
  }
  return lines.join("\n");
}

/** `omega models refresh [--json]`: refresh now and print the result. Exit 0, 1 when every source failed, 2 on a usage error. */
export async function modelsRefreshCommand(
  args: readonly string[],
  io: {
    readonly stdout?: { write(chunk: string): void };
    readonly stderr?: { write(chunk: string): void };
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<number> {
  const unknown = args.filter((arg) => arg !== "--json");
  if (unknown.length > 0) {
    (io.stderr ?? process.stderr).write(
      `omega models refresh: unknown argument ${unknown[0]}. Usage: omega models refresh [--json]\n`,
    );
    return 2;
  }
  const result = await refreshModelList({
    trigger: "manual",
    ...(io.env !== undefined ? { env: io.env as NodeJS.ProcessEnv } : {}),
  });
  (io.stdout ?? process.stdout).write(
    args.includes("--json")
      ? `${JSON.stringify(result, null, 2)}\n`
      : `${formatModelListRefresh(result)}\n`,
  );
  return result.status === "failed" ? 1 : 0;
}
