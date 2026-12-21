import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { forgetLocalServerProbes, probeLocalServer } from "../../connect/local-server-probe.js";
import { CONNECT_VENDORS, VENDOR_PROFILES } from "../../connect/backend.js";
import { canonicalizeModelAlias, modelAliasNames } from "../../connect/model-aliases.js";
import { catalogModelsForVendor, modelsForVendor, modelRowsForVendor, isCustomModelEntry, CUSTOM_MODEL_ENTRY } from "./model-catalog.js";
import { resetProviderListedModels, setProviderListedModels } from "../../connect/models-dev.js";
import type { UsageVolume } from "../model-cost.js";

describe("modelsForVendor (derived from the connect tables — no hand-written list)", () => {
  it("lists the caller's default first, then derived models, then the custom sentinel", () => {
    const rows = modelsForVendor("anthropic", "claude-sonnet-4-6");
    expect(rows[0]).toBe("claude-sonnet-4-6");          // default first
    expect(rows).toContain("claude-opus-4-8");           // derived from the alias table
    expect(rows[rows.length - 1]).toBe(CUSTOM_MODEL_ENTRY);
  });

  it("dedupes when the default is already derived", () => {
    const rows = modelsForVendor("openai", "gpt-5.5");
    expect(rows.filter((r) => r === "gpt-5.5")).toHaveLength(1);
  });

  it("openai on the Codex (oauth) path lists ONLY Codex-supported models, not the full api-key catalog", () => {
    // The ChatGPT-account backend rejects gpt-4o and the -pro variants ("not supported when using
    // Codex with a ChatGPT account"), so the picker must not offer them on that path.
    // Hermetic: point CODEX_HOME at an empty directory so the static floor alone decides the rows.
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = mkdtempSync(path.join(tmpdir(), "omega-empty-codex-"));
    let rows: readonly string[];
    try {
      rows = modelsForVendor("openai", "gpt-5.6-terra", "oauth");
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
    }
    expect(rows).toEqual([
      "gpt-5.6-terra",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-luna",
      "gpt-5.5",
      CUSTOM_MODEL_ENTRY
    ]);
    expect(rows).not.toContain("gpt-5.5-pro");
    expect(rows).not.toContain("gpt-4o");
  });

  it("openai on the api-key path keeps the full catalog (those -pro models DO work with an API key)", () => {
    const rows = modelsForVendor("openai", "gpt-4o", "apiKey");
    expect(rows).toContain("gpt-4o");
    expect(rows).toContain("gpt-5.5-pro"); // real OpenAI API model — valid with a key, just not on Codex
  });

  it("always includes the vendor's CURRENT VENDOR_PROFILES default, even under a caller override", () => {
    for (const vendor of CONNECT_VENDORS) {
      const rows = modelsForVendor(vendor, "operator-override-model");
      expect(rows[0]).toBe("operator-override-model");
      expect(rows).toContain(VENDOR_PROFILES[vendor].defaultModel);
    }
  });

  it("alias-less vendors still lead with the real defaults, then their models.dev catalog, then custom entry", () => {
    const rows = modelsForVendor("groq", "llama-3.3-70b");
    expect(rows[0]).toBe("llama-3.3-70b");                       // caller default first
    expect(rows).toContain(VENDOR_PROFILES.groq.defaultModel);   // connect default present
    expect(rows[rows.length - 1]).toBe(CUSTOM_MODEL_ENTRY);      // custom sentinel last
    // groq has no alias table but DOES have a models.dev catalog now, so the picker offers real ids
    // (a dated snapshot, not guesses) — more than just [default, default, custom].
    expect(rows.length).toBeGreaterThan(3);
    expect(rows).toContain("openai/gpt-oss-20b");           // a real groq id from models.dev
  });

  it("unknown vendors fall back to the caller default + custom entry (no guesses)", () => {
    expect(modelsForVendor("acme-ai", "acme-1")).toEqual(["acme-1", CUSTOM_MODEL_ENTRY]);
  });

  it("isCustomModelEntry recognises the sentinel", () => {
    expect(isCustomModelEntry(CUSTOM_MODEL_ENTRY)).toBe(true);
    expect(isCustomModelEntry("claude-opus-4-8")).toBe(false);
  });
});

describe("catalogModelsForVendor (agreement with /model by construction)", () => {
  it("leads with the canonical shorthand targets (so /model shorthands still resolve), then the models.dev catalog", () => {
    for (const vendor of CONNECT_VENDORS) {
      const aliasTargets = [...new Set(modelAliasNames(vendor).map((n) => canonicalizeModelAlias(vendor, n)))];
      const rows = catalogModelsForVendor(vendor);
      // The alias targets remain a PREFIX (unchanged agreement with /model); models.dev ids extend it.
      expect(rows.slice(0, aliasTargets.length)).toEqual(aliasTargets);
      expect(rows.length).toBeGreaterThanOrEqual(aliasTargets.length);
    }
  });

  it("returns nothing for a vendor Connect doesn't know", () => {
    expect(catalogModelsForVendor("acme-ai")).toEqual([]);
  });
});

describe("modelRowsForVendor (provider entitlement)", () => {
  afterEach(() => resetProviderListedModels());

  it("marks models missing from an authenticated provider list, but not from a public list", () => {
    setProviderListedModels({ openai: ["gpt-5.5"] }, {});

    const openai = modelRowsForVendor("openai", "gpt-5.5");
    expect(openai.find((row) => row.id === "gpt-5.5")?.unavailableReason).toBeUndefined();
    expect(openai.find((row) => row.id === "gpt-5.5-pro")?.unavailableReason).toBe("not listed for this account");

    const openrouter = modelRowsForVendor("openrouter", "openai/gpt-4o");
    expect(openrouter[0]?.unavailableReason).toBeUndefined();
  });

  it("counts an alias as listed when the provider lists a dated release of it", () => {
    const aliases = catalogModelsForVendor("anthropic").filter((id) => !/-\d{8}$/u.test(id));
    expect(aliases.length).toBeGreaterThan(0);
    setProviderListedModels({ anthropic: aliases.map((id) => `${id}-20250929`) }, {});
    const rows = modelRowsForVendor("anthropic", aliases[0]!, undefined, undefined, "apiKey", {});
    for (const id of aliases) {
      expect(rows.find((row) => row.id === id)?.unavailableReason, id).toBeUndefined();
    }
  });

  it("never applies a cached list to a sign-in route or a custom base URL", () => {
    setProviderListedModels({ anthropic: ["claude-haiku-4-5-20251001"], openai: ["gpt-5.5"] }, {});
    const oauth = modelRowsForVendor("anthropic", "claude-sonnet-4-5", undefined, undefined, "oauth", {});
    expect(oauth.every((row) => row.unavailableReason === undefined)).toBe(true);
    const routed = modelRowsForVendor("openai", "gpt-5.5", undefined, undefined, "apiKey", { OPENAI_BASE_URL: "https://proxy.example/v1" });
    expect(routed.every((row) => row.unavailableReason === undefined)).toBe(true);
  });
});

describe("modelRowsForVendor (cost column from the operator's meter — W3-10)", () => {
  const volume: UsageVolume = { totalTokens: 100_000_000 };

  it("keeps the same id order as modelsForVendor and flags the custom sentinel", () => {
    const rows = modelRowsForVendor("google", VENDOR_PROFILES.google.defaultModel);
    expect(rows.map((r) => r.id)).toEqual(modelsForVendor("google", VENDOR_PROFILES.google.defaultModel));
    expect(rows[rows.length - 1]).toMatchObject({ id: CUSTOM_MODEL_ENTRY, custom: true });
    expect(rows[rows.length - 1]?.cost).toBeUndefined();
  });

  it("annotates a priced model with a ≈ $/day cost when volume is supplied", () => {
    // gemini-2.5-flash at the Gemini API's list price: 0.8*0.30 + 0.2*2.50 = 0.74 per million blended.
    const rows = modelRowsForVendor("google", "gemini-2.5-flash", volume);
    const flash = rows.find((r) => r.id === "gemini-2.5-flash");
    expect(flash?.cost?.label).toBe("≈ $10.57/day");
    expect(flash?.cost?.provisional).toBe(false);
  });

  it("shows NO cost without a usage volume (never invents a figure)", () => {
    const rows = modelRowsForVendor("google", "gemini-3.5-flash");
    expect(rows.every((r) => r.cost === undefined)).toBe(true);
  });

  it("shows NO cost for a model with no known rate, even with volume", () => {
    // A model id in neither the house mirror nor the models.dev catalog stays unpriced (never invented).
    const rows = modelRowsForVendor("anthropic", "claude-unlisted-experimental", volume);
    expect(rows.find((r) => r.id === "claude-unlisted-experimental")?.cost).toBeUndefined();
  });

  it("now prices a models.dev-listed model the vendor list prices don't cover (cost guard fires across vendors)", () => {
    // o3 has no vendor list price in Omega's cited list; models.dev prices it ($2/$8 per M), so the
    // picker can still quote it at the operator's volume, marked provisional.
    const rows = modelRowsForVendor("openai", "o3", volume);
    const o3 = rows.find((r) => r.id === "o3");
    expect(o3?.cost?.label).toMatch(/^≈ \$\d/);
    expect(o3?.cost?.provisional).toBe(true);
    // gpt-4o has one: OpenAI's own page wins over the catalog, and is not provisional.
    expect(modelRowsForVendor("openai", "gpt-4o", volume).find((r) => r.id === "gpt-4o")?.cost?.provisional).toBe(false);
  });
});

/**
 * TUI-B06 (audit FR-02): the Ollama row's model list showed the profile default `llama3.3` whatever the server
 * had. Once a probe has found the server, the list is the models it has installed.
 */
describe("a probed local server lists its installed models", () => {
  afterEach(() => forgetLocalServerProbes());
  const tags = (names: readonly string[]): typeof fetch =>
    (async () => new Response(JSON.stringify({ models: names.map((name) => ({ name })) }), { status: 200 })) as typeof fetch;

  it("before any probe: the profile default and the custom row", () => {
    expect(modelsForVendor("ollama", "llama3.3")).toEqual(["llama3.3", CUSTOM_MODEL_ENTRY]);
  });

  it("after a probe that listed models: those models (the default first when installed), then the custom row", async () => {
    await probeLocalServer("ollama", { env: {}, fetch: tags(["stub-model:latest", "llama3.3:latest"]) });
    expect(modelsForVendor("ollama", "llama3.3")).toEqual(["llama3.3:latest", "stub-model:latest", CUSTOM_MODEL_ENTRY]);
    expect(modelRowsForVendor("ollama", "stub-model:latest").map((row) => row.id)).toEqual(["stub-model:latest", "llama3.3:latest", CUSTOM_MODEL_ENTRY]);
    expect(modelsForVendor("anthropic", "claude-sonnet-4-6")[0]).toBe("claude-sonnet-4-6");
  });

  it("a server that was not running keeps the usual rows", async () => {
    await probeLocalServer("ollama", { env: {}, fetch: (async () => { throw new Error("refused"); }) as typeof fetch });
    expect(modelsForVendor("ollama", "llama3.3")).toEqual(["llama3.3", CUSTOM_MODEL_ENTRY]);
  });
});
