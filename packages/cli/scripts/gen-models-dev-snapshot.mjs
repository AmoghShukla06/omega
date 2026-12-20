#!/usr/bin/env node
/**
 * Regenerate `src/connect/models-dev-snapshot.ts` — the bundled, offline-first tier-1 model catalog.
 *
 * Fetches https://models.dev/api.json, maps each Omega Connect vendor to its models.dev provider id,
 * and writes a compact snapshot of REAL model ids + USD/1M rates (capped per vendor). This is the
 * always-available fallback; `models-dev.ts` refreshes it live at runtime.
 *
 *   node scripts/gen-models-dev-snapshot.mjs [YYYY-MM-DD]
 *
 * The optional date arg stamps `MODELS_DEV_SNAPSHOT_GENERATED_AT` (defaults to today, UTC).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const MODELS_DEV_URL = "https://models.dev/api.json";
const CAP = 150;

// Omega Connect vendor id -> models.dev provider id. `ollama` has no models.dev provider (local tags).
const VENDOR_MAP = {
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

const here = path.dirname(fileURLToPath(import.meta.url));
const outFile = path.join(here, "..", "src", "connect", "models-dev-snapshot.ts");
const vendorMetaSrc = readFileSync(path.join(here, "..", "src", "connect", "vendor-metadata.ts"), "utf8");
const vendorDefaults = Object.fromEntries(
  [...vendorMetaSrc.matchAll(/^\s{2}([a-z0-9_]+):\s*\{[\s\S]*?defaultModel:\s*"([^"]+)"/gm)].map((m) => [m[1], m[2]])
);

const generatedAt = process.argv[2] ?? new Date().toISOString().slice(0, 10);

const res = await fetch(MODELS_DEV_URL);
if (!res.ok) {
  throw new Error(`models.dev fetch failed: ${res.status} ${res.statusText}`);
}
const catalog = await res.json();

const snapshot = {};
for (const [vendor, providerId] of Object.entries(VENDOR_MAP)) {
  const models = catalog[providerId]?.models ?? {};
  const rankModel = (id) => {
    const entry = models[id] ?? {};
    const release = typeof entry.release_date === "string" ? entry.release_date : "";
    const lower = id.toLowerCase();
    const flagship = /claude-(?:opus|sonnet|haiku)-4|gpt-5|o3|o4|gemini-2\.5|gemini-3|deepseek/u.test(lower) ? 1 : 0;
    return [flagship, release, id];
  };
  const sorted = Object.keys(models)
    .sort((a, b) => {
      const ra = rankModel(a);
      const rb = rankModel(b);
      if (ra[0] !== rb[0]) return rb[0] - ra[0];
      if (ra[1] !== rb[1]) return rb[1].localeCompare(ra[1]);
      return a.localeCompare(b);
    });
  const ids = sorted.slice(0, CAP);
  const pinnedDefault = vendorDefaults[vendor];
  if (pinnedDefault && !ids.includes(pinnedDefault)) {
    ids.push(pinnedDefault);
  }
  const rates = {};
  const lifecycle = {};
  for (const id of ids) {
    const entry = models[id] ?? {};
    const cost = entry.cost ?? {};
    const input = cost.input;
    const output = cost.output;
    if (typeof input === "number" && typeof output === "number" && (input > 0 || output > 0)) {
      rates[id] = [Math.round(input * 1e4) / 1e4, Math.round(output * 1e4) / 1e4];
    }
    if (entry.status === "stable" || entry.status === "beta" || entry.status === "alpha" || entry.status === "deprecated") {
      lifecycle[id] = {
        status: entry.status,
        ...(typeof entry.last_updated === "string" ? { lastUpdated: entry.last_updated } : {}),
        ...(typeof entry.replacement === "string" && entry.replacement.length > 0 ? { replacement: entry.replacement } : {})
      };
    }
  }
  snapshot[vendor] = { models: ids, rates, ...(Object.keys(lifecycle).length > 0 ? { lifecycle } : {}) };
}

const body = `/**
 * BUNDLED models.dev snapshot — offline-first tier 1 for the model catalog (mirrors Hermes'
 * models_dev.py bundled snapshot). These are REAL model ids + USD/1M rates captured from
 * https://models.dev/api.json on the date below — a dated snapshot, NOT a guess. The live
 * fetch in models-dev.ts refreshes them; this is the always-available fallback when offline.
 *
 * GENERATED — do not hand-edit. Regenerate with scripts/gen-models-dev-snapshot.mjs.
 * Per-vendor lists are capped at ${CAP} ids to keep the picker + bundle bounded.
 */

export const MODELS_DEV_SNAPSHOT_GENERATED_AT = ${JSON.stringify(generatedAt)};

/** \`[inputPer1MUsd, outputPer1MUsd]\` per model id (a 2-element pair by convention). */
export interface BundledModelLifecycle {
  readonly status: "stable" | "beta" | "alpha" | "deprecated";
  readonly lastUpdated?: string;
  readonly replacement?: string;
}

export interface BundledVendorCatalog {
  readonly models: readonly string[];
  readonly rates: Readonly<Record<string, readonly number[]>>;
  readonly lifecycle?: Readonly<Record<string, BundledModelLifecycle>>;
}

export const MODELS_DEV_SNAPSHOT: Readonly<Record<string, BundledVendorCatalog>> = ${JSON.stringify(snapshot, null, 0)};
`;

writeFileSync(outFile, body, "utf8");
const total = Object.values(snapshot).reduce((n, v) => n + v.models.length, 0);
console.log(`wrote ${outFile} — ${Object.keys(snapshot).length} vendors, ${total} model ids, stamped ${generatedAt}`);
