import { describe, it, expect } from "vitest";
import {
  CATALOG_FIELDS,
  modelDescriptorFromCatalog,
  modelDescriptorsFromCatalog,
  pruneCatalogModelEntry
} from "./catalog-ingest.js";

/** The real models.dev entry for gpt-5.6-terra, verbatim from the catalog on 2026-07-26. */
const TERRA = {
  id: "gpt-5.6-terra",
  name: "GPT-5.6 Terra",
  temperature: false,
  tool_call: true,
  reasoning: true,
  structured_output: true,
  attachment: true,
  modalities: { input: ["text", "image", "pdf"], output: ["text"] },
  limit: { context: 1050000, input: 922000, output: 128000 },
  cost: { input: 1.25, output: 10 },
  last_updated: "2026-07-01",
  release_date: "2026-06-01",
  open_weights: false
};

describe("I12 — the snapshot generator and the parser cannot drift", () => {
  it("prunes to exactly CATALOG_FIELDS, and the parser reads only what the pruner keeps", () => {
    const pruned = pruneCatalogModelEntry(TERRA);
    // Everything kept is declared.
    expect(Object.keys(pruned).every((key) => (CATALOG_FIELDS as readonly string[]).includes(key))).toBe(true);
    // Nothing declared and present upstream is dropped.
    for (const field of CATALOG_FIELDS) {
      if ((TERRA as Record<string, unknown>)[field] !== undefined) {
        expect(pruned).toHaveProperty(field);
      }
    }
    // Fields we do NOT read never enter the snapshot.
    expect(pruned).not.toHaveProperty("release_date");
    expect(pruned).not.toHaveProperty("open_weights");
  });

  it("round-trips generate → parse with no capability lost", () => {
    const direct = modelDescriptorFromCatalog("openai", "gpt-5.6-terra", TERRA, "2026-07-26");
    const viaSnapshot = modelDescriptorFromCatalog(
      "openai",
      "gpt-5.6-terra",
      pruneCatalogModelEntry(TERRA),
      "2026-07-26"
    );
    expect(viaSnapshot).toEqual(direct);
  });
});

describe("the fields we used to throw away", () => {
  const descriptor = modelDescriptorFromCatalog("openai", "gpt-5.6-terra", TERRA, "2026-07-26");

  it("carries temperature=false — the exact fact that would have prevented the outage", () => {
    expect(descriptor.capabilities.temperature?.value).toBe("no");
    expect(descriptor.capabilities.temperature?.source).toBe("catalog");
    expect(descriptor.capabilities.temperature?.note).toContain("2026-07-26");
  });

  it("carries limits, and keeps input distinct from context", () => {
    expect(descriptor.limits.contextTokens?.value).toBe(1_050_000);
    expect(descriptor.limits.inputTokens?.value).toBe(922_000);
    expect(descriptor.limits.outputTokens?.value).toBe(128_000);
  });

  it("derives modality capabilities from modalities.input", () => {
    expect(descriptor.capabilities.visionInput?.value).toBe("yes");
    expect(descriptor.capabilities.audioInput?.value).toBe("no");
    expect(descriptor.capabilities.videoInput?.value).toBe("no");
  });

  it("keeps the cost we already ingested", () => {
    expect(descriptor.price).toEqual({ inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 });
  });

  it("retains lifecycle replacement metadata for migration messages", () => {
    const retired = modelDescriptorFromCatalog(
      "openai",
      "old-model",
      { status: "deprecated", replacement: "current-model", last_updated: "2026-12-01" },
      "2026-12-20",
    );
    expect(retired).toMatchObject({
      status: "deprecated",
      replacement: "current-model",
      lastUpdated: "2026-12-01",
    });
  });
});

describe("absence is not a claim", () => {
  it("emits NO capability for a field the catalog omits", () => {
    const descriptor = modelDescriptorFromCatalog("groq", "mystery", {}, "2026-07-26");
    expect(descriptor.capabilities.temperature).toBeUndefined();
    expect(descriptor.capabilities.toolCalling).toBeUndefined();
    expect(descriptor.limits).toEqual({});
    expect(descriptor.price).toBeUndefined();
  });

  it("ignores a zero-cost pair rather than pricing a route at zero", () => {
    const descriptor = modelDescriptorFromCatalog(
      "ollama",
      "local",
      { cost: { input: 0, output: 0 } },
      "2026-07-26"
    );
    expect(descriptor.price).toBeUndefined();
  });
});

describe("provider folding", () => {
  it("maps an upstream provider id to Omega's own, deterministically ordered", () => {
    const api = {
      alibaba: { models: { "qwen-plus": { temperature: true }, "qwen-max": { temperature: true } } }
    };
    const descriptors = modelDescriptorsFromCatalog(api, "qwen", "alibaba", "2026-07-26");
    expect(descriptors.map((d) => d.id)).toEqual(["qwen-max", "qwen-plus"]);
    expect(descriptors.every((d) => d.providerId === "qwen")).toBe(true);
  });

  it("returns nothing for an unknown upstream provider rather than throwing", () => {
    expect(modelDescriptorsFromCatalog({}, "qwen", "alibaba", "2026-07-26")).toEqual([]);
  });
});
