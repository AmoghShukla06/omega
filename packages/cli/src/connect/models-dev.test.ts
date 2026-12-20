import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CATALOG_TTL_MS,
  MODELS_DEV_VENDOR_MAP,
  bundledCatalogForVendor,
  catalogModelIdsForVendor,
  catalogRatesForVendor,
  foldModelsDevApi,
  loadModelsDevCatalog,
  resetModelsDevRefreshCache
} from "./models-dev.js";

const FAKE_API = {
  anthropic: {
    models: {
      "claude-live-1": { cost: { input: 3, output: 15 } },
      "claude-live-2": { cost: { input: 1, output: 5 } }
    }
  },
  alibaba: {
    models: { "qwen-live": { cost: { input: 0.5, output: 1.5 } } }
  },
  // a provider with a model that has no cost — it must appear in ids but not in rates
  groq: {
    models: { "groq-free": {} }
  }
} as const;

function fakeFetch(body: unknown, ok = true): typeof fetch {
  return (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;
}

afterEach(() => {
  resetModelsDevRefreshCache();
});

describe("foldModelsDevApi", () => {
  it("maps models.dev provider ids to Omega vendors, capping + pricing", () => {
    const folded = foldModelsDevApi(FAKE_API);
    expect(folded.anthropic?.models).toEqual(["claude-live-1", "claude-live-2"]);
    expect(folded.qwen?.models).toEqual(["qwen-live"]); // alibaba → qwen
    expect(folded.anthropic?.rates["claude-live-1"]).toEqual([3, 15]);
    // a model with no cost is listed but unrated
    expect(folded.groq?.models).toEqual(["groq-free"]);
    expect(folded.groq?.rates["groq-free"]).toBeUndefined();
  });
});

describe("foldModelsDevApi catalog size", () => {
  it("keeps a large vendor catalog whole instead of the alphabetical first 50 ids", () => {
    const models: Record<string, { cost: { input: number; output: number } }> = {};
    for (let i = 0; i < 400; i += 1) models[`aaa-vendor/model-${String(i).padStart(3, "0")}`] = { cost: { input: 1, output: 2 } };
    models["openai/gpt-5.5"] = { cost: { input: 1, output: 2 } };
    models["google/gemini-3-pro"] = { cost: { input: 1, output: 2 } };
    const folded = foldModelsDevApi({ openrouter: { models } });
    expect(folded.openrouter?.models).toHaveLength(402);
    expect(folded.openrouter?.models).toContain("openai/gpt-5.5");
    expect(folded.openrouter?.models).toContain("google/gemini-3-pro");
  });
});

describe("bundled snapshot (offline-first tier 1)", () => {
  it("every mapped vendor has real bundled ids available synchronously", () => {
    for (const vendor of Object.keys(MODELS_DEV_VENDOR_MAP)) {
      const bundled = bundledCatalogForVendor(vendor);
      expect(bundled, `${vendor} should have a bundled catalog`).toBeDefined();
      expect(bundled!.models.length).toBeGreaterThan(0);
    }
  });

  it("catalogModelIdsForVendor serves the bundled snapshot before any load", () => {
    resetModelsDevRefreshCache();
    expect(catalogModelIdsForVendor("anthropic").length).toBeGreaterThan(0);
    // ollama has no models.dev provider → empty (its models are local tags)
    expect(catalogModelIdsForVendor("ollama")).toEqual([]);
  });
});

describe("loadModelsDevCatalog (4-tier)", () => {
  it("tier 3: fetches the network, writes the disk cache, and updates the sync accessors", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "modelsdev-net-"));
    const folded = await loadModelsDevCatalog({ fetch: fakeFetch(FAKE_API), now: () => 1000, cacheDir: dir, force: true });
    expect(folded.anthropic?.models).toEqual(["claude-live-1", "claude-live-2"]);
    // the sync accessor now reflects the live refresh, not the bundled snapshot
    expect(catalogModelIdsForVendor("anthropic")).toEqual(["claude-live-1", "claude-live-2"]);
    expect(catalogRatesForVendor("anthropic")["claude-live-1"]).toEqual([3, 15]);
    // the disk cache was written
    const cache = JSON.parse(readFileSync(path.join(dir, "models-dev.json"), "utf8")) as { fetchedAt: number };
    expect(cache.fetchedAt).toBe(1000);
  });

  it.skipIf(process.platform === "win32")("writes the disk cache 0600 and repairs an existing group-writable cache", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "modelsdev-mode-"));
    const cachePath = path.join(dir, "models-dev.json");
    await loadModelsDevCatalog({ fetch: fakeFetch(FAKE_API), now: () => 1000, cacheDir: dir, force: true });
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
    // a cache left 0664 by an older release is tightened on the next write
    chmodSync(cachePath, 0o664);
    resetModelsDevRefreshCache();
    await loadModelsDevCatalog({ fetch: fakeFetch(FAKE_API), now: () => 2000, cacheDir: dir, force: true });
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
  });

  it("uses OMEGA_CACHE_DIR for the default disk cache", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "modelsdev-paths-"));
    const cacheDir = path.join(root, "cache");
    try {
      await loadModelsDevCatalog({
        env: { OMEGA_CACHE_DIR: cacheDir, OMEGA_CONFIG_DIR: path.join(root, "config") },
        fetch: fakeFetch(FAKE_API),
        now: () => 1000,
        force: true
      });
      expect(existsSync(path.join(cacheDir, "models-dev.json"))).toBe(true);
      expect(existsSync(path.join(root, "config", "models-dev.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tier 2: a fresh disk cache short-circuits the network", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "modelsdev-fresh-"));
    writeFileSync(path.join(dir, "models-dev.json"), JSON.stringify({ fetchedAt: 5000, api: FAKE_API }));
    let fetched = false;
    const spyFetch = (async () => { fetched = true; return { ok: true, json: async () => ({}) }; }) as unknown as typeof fetch;
    const folded = await loadModelsDevCatalog({ fetch: spyFetch, now: () => 5000 + CATALOG_TTL_MS - 1, cacheDir: dir });
    expect(fetched).toBe(false);
    expect(folded.anthropic?.models).toEqual(["claude-live-1", "claude-live-2"]);
  });

  it("tier 4: a network failure falls back to a stale disk cache", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "modelsdev-stale-"));
    writeFileSync(path.join(dir, "models-dev.json"), JSON.stringify({ fetchedAt: 0, api: FAKE_API }));
    const deadFetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    // now is well past the TTL so tier 2 is skipped; network throws; stale cache is used
    const folded = await loadModelsDevCatalog({ fetch: deadFetch, now: () => CATALOG_TTL_MS * 10, cacheDir: dir });
    expect(folded.qwen?.models).toEqual(["qwen-live"]);
  });

  it("total failure (no network, no cache) still yields the bundled snapshot", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "modelsdev-none-"));
    const deadFetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    const folded = await loadModelsDevCatalog({ fetch: deadFetch, now: () => 0, cacheDir: dir });
    // bundled anthropic ids are real captured ids (non-empty)
    expect(folded.anthropic?.models.length).toBeGreaterThan(0);
  });
});
