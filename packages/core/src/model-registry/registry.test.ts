import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModelRegistry, createBuiltinModelRegistry } from "./registry.js";
import { modelDescriptorsFromCatalog } from "./catalog-ingest.js";
import { parseModelRef, formatModelRef } from "./model-ref.js";
import { MODEL_CAPABILITY_KEYS } from "./capabilities.js";
import { BUILTIN_ENDPOINTS, BUILTIN_PROVIDERS, CODEX_MODEL_ALLOWLIST } from "./builtin-providers.js";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("I1 — the registry contains no secret", () => {
  it("has no credential-shaped literal in any registry module", () => {
    // The registry is checked in and cached on disk in plaintext BY DESIGN. This asserts that is safe.
    const files = [
      "builtin-providers.ts",
      "builtin-models.ts",
      "builtin-transports.ts",
      "registry.ts"
    ];
    const credentialShaped =
      /\b(sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})/;
    for (const file of files) {
      const source = readFileSync(path.join(here, file), "utf8");
      expect(credentialShaped.test(source), `${file} contains credential-shaped text`).toBe(false);
    }
  });

  it("serializes the whole provider/endpoint table without any secret-bearing field", () => {
    const json = JSON.stringify({ providers: BUILTIN_PROVIDERS, endpoints: BUILTIN_ENDPOINTS });
    expect(json).not.toMatch(/"(apiKey|secret|token|refreshToken|accessToken|password)"\s*:/);
  });
});

describe("the Codex route resolves its capabilities from data, offline", () => {
  const registry = createBuiltinModelRegistry();

  it("resolves temperature=no for every Codex-allowlisted model with NO catalog and NO network", () => {
    for (const modelId of CODEX_MODEL_ALLOWLIST) {
      const resolution = registry.resolveRoute({
        ref: { providerId: "openai", endpointId: "codex", modelId }
      });
      expect(resolution.ok).toBe(true);
      if (!resolution.ok) return;
      expect(resolution.route.capabilities.temperature.value).toBe("no");
      // The refusal must be able to quote WHY, not just "unsupported".
      expect(resolution.route.capabilities.temperature.note).toContain("temperature=false");
    }
  });

  it("proves original image detail only for documented models and leaves unknown routes conservative", () => {
    const documentedOriginalDetailModels = new Set([
      "gpt-5.4",
      "gpt-5.4-pro",
      "gpt-5.5",
      "gpt-5.5-pro",
      "gpt-5.6-terra",
      "gpt-5.6-sol",
      "gpt-5.6-luna",
      // Declared by the Codex backend's model catalog (supports_image_detail_original), 2026-09-23.
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna"
    ]);

    for (const modelId of CODEX_MODEL_ALLOWLIST) {
      const resolution = registry.resolveRoute({
        ref: { providerId: "openai", endpointId: "codex", modelId }
      });
      expect(resolution.ok).toBe(true);
      if (!resolution.ok) continue;
      expect(resolution.route.capabilities.originalImageDetail.value).toBe(
        documentedOriginalDetailModels.has(modelId) ? "yes" : "unknown"
      );
    }

    for (const modelId of documentedOriginalDetailModels) {
      const resolution = registry.resolveRoute({
        ref: { providerId: "openai", endpointId: "api", modelId },
        allowUnlistedModel: true
      });
      expect(resolution.ok).toBe(true);
      if (!resolution.ok) continue;
      expect(resolution.route.capabilities.visionInput.value).toBe("yes");
      expect(resolution.route.capabilities.originalImageDetail.value).toBe("yes");
      expect(resolution.route.capabilities.originalImageDetail.note).toContain("detail=original");
    }

    for (const modelId of ["gpt-5.4-mini", "gpt-5.4-nano"]) {
      const resolution = registry.resolveRoute({
        ref: { providerId: "openai", endpointId: "api", modelId },
        allowUnlistedModel: true
      });
      expect(resolution.ok).toBe(true);
      if (!resolution.ok) continue;
      expect(resolution.route.capabilities.visionInput.value).toBe("yes");
      expect(resolution.route.capabilities.originalImageDetail.value).toBe("no");
      expect(resolution.route.capabilities.originalImageDetail.note).toContain("but not original");
    }

    const older = registry.resolveRoute({
      ref: { providerId: "openai", endpointId: "api", modelId: "gpt-5" }
    });
    expect(older.ok).toBe(true);
    if (older.ok) expect(older.route.capabilities.originalImageDetail.value).toBe("no");

    const unknown = registry.resolveRoute({
      ref: { providerId: "openai", endpointId: "codex", modelId: "unlisted-model" },
      allowUnlistedModel: true
    });
    expect(unknown.ok).toBe(true);
    if (unknown.ok) expect(unknown.route.capabilities.originalImageDetail.value).toBe("unknown");
  });

  it("carries every endpoint constraint that cost us a 400", () => {
    const resolution = registry.resolveRoute({
      ref: { providerId: "openai", endpointId: "codex", modelId: "gpt-5.6-terra" }
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    const caps = resolution.route.capabilities;
    expect(caps.honorsMaxOutputTokens.value).toBe("no");
    expect(caps.toolChoiceNone.value).toBe("no");
    expect(caps.serverSidePersistence.value).toBe("no");
    expect(caps.nonStreaming.value).toBe("no");
    // `nonStreaming: no` is NOT the inverse of `streaming` — the route still streams happily.
    expect(caps.streaming.value).toBe("yes");
  });

  it("keeps temperature a MODEL fact: it is `no` on the public Responses route too", () => {
    // This is the property that makes the two construction sites unable to drift: the endpoint
    // descriptor never mentions temperature, yet both routes resolve it identically from the model.
    const codex = registry.resolveRoute({
      ref: { providerId: "openai", endpointId: "codex", modelId: "gpt-5.5" }
    });
    const api = registry.resolveRoute({
      ref: { providerId: "openai", endpointId: "api", modelId: "gpt-5.5" }
    });
    expect(codex.ok && api.ok).toBe(true);
    if (!codex.ok || !api.ok) return;
    expect(api.route.capabilities.temperature.value).toBe("no");
    expect(codex.route.capabilities.temperature.value).toBe("no");
    // …while the ENDPOINT facts differ, which is exactly the split the two tables exist for.
    expect(api.route.capabilities.nonStreaming.value).toBe("yes");
    expect(codex.route.capabilities.nonStreaming.value).toBe("no");
  });

  it("refuses a model the Codex route does not accept", () => {
    const resolution = registry.resolveRoute({
      ref: { providerId: "openai", endpointId: "codex", modelId: "gpt-4o" }
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.code).toBe("model_not_allowed");
  });
});

describe("unknown is safe by default", () => {
  const registry = createBuiltinModelRegistry();

  it("resolves an uncatalogued model with `unknown` everywhere the transport does not speak", () => {
    const resolution = registry.resolveRoute({
      ref: { providerId: "openrouter", modelId: "some-vendor/never-seen-model" }
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.route.modelKnown).toBe(false);
    expect(resolution.route.capabilities.visionInput.value).toBe("unknown");
    expect(resolution.route.capabilities.reasoning.value).toBe("unknown");
    // …but nothing is optimistically `yes` at the model layer.
    for (const key of MODEL_CAPABILITY_KEYS) {
      const capability = resolution.route.capabilities[key];
      if (capability.value === "yes") expect(capability.source).toBe("transport");
    }
  });

  it("has no limits for an uncatalogued model, which forces the conservative floor", () => {
    const resolution = registry.resolveRoute({
      ref: { providerId: "groq", modelId: "not-a-real-model" }
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.route.limits.contextTokens).toBeUndefined();
  });
});

describe("catalog layering", () => {
  it("lets the catalog fill a model we did not hand-curate, without widening a builtin `no`", () => {
    const api = {
      openai: {
        models: {
          "gpt-5.5": { temperature: true, limit: { context: 999 } },
          "gpt-4.1": { temperature: true, tool_call: true, limit: { context: 128000, output: 16384 } }
        }
      }
    };
    const registry = createBuiltinModelRegistry().withModels(
      modelDescriptorsFromCatalog(api, "openai", "openai", "2026-07-26")
    );
    const curated = registry.resolveRoute({
      ref: { providerId: "openai", endpointId: "api", modelId: "gpt-5.5" }
    });
    expect(curated.ok).toBe(true);
    if (!curated.ok) return;
    // The catalog claims `true`; the builtin says `no`; the meet keeps `no`.
    expect(curated.route.capabilities.temperature.value).toBe("no");
    // …and the narrower of the two limits wins.
    expect(curated.route.limits.contextTokens?.value).toBe(999);

    const fresh = registry.resolveRoute({
      ref: { providerId: "openai", endpointId: "api", modelId: "gpt-4.1" }
    });
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) return;
    expect(fresh.route.capabilities.temperature.value).toBe("yes");
    expect(fresh.route.modelKnown).toBe(true);
  });

  it("refuses a deprecated model with its replacement unless explicitly allowed", () => {
    const api = { groq: { models: { "old-model": { status: "deprecated", replacement: "current-model" } } } };
    const registry = createBuiltinModelRegistry().withModels(
      modelDescriptorsFromCatalog(api, "groq", "groq", "2026-07-26")
    );
    const blocked = registry.resolveRoute({ ref: { providerId: "groq", modelId: "old-model" } });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.code).toBe("model_retired");
    expect(blocked.message).toContain('Pick "current-model" instead');
    expect(blocked.message).not.toContain("allow-deprecated");
    const allowed = registry.resolveRoute({
      ref: { providerId: "groq", modelId: "old-model" },
      allowDeprecated: true
    });
    expect(allowed.ok).toBe(true);
    expect(registry.listModelIds("groq")).not.toContain("old-model");
    expect(registry.listModelIds("groq", { includeDeprecated: true })).toContain("old-model");
  });
});

describe("learned observations narrow, and only narrow", () => {
  // A catalog layer that grants temperature, so the probe has something to narrow.
  const catalogued = () =>
    createBuiltinModelRegistry().withModels(
      modelDescriptorsFromCatalog(
        {
          groq: {
            models: {
              "openai/gpt-oss-20b": { temperature: true },
              "llama-3.1-8b": { temperature: true }
            }
          }
        },
        "groq",
        "groq",
        "2026-07-26"
      )
    );

  it("applies a probe `no` scoped to one endpoint+model", () => {
    const registry = catalogued().withObservations([
      {
        endpointRef: "groq/api",
        modelId: "openai/gpt-oss-20b",
        capability: "temperature",
        value: "no",
        observedAt: "2026-07-26T00:00:00.000Z",
        note: 'observed 400 naming "temperature"'
      }
    ]);
    const probed = registry.resolveRoute({
      ref: { providerId: "groq", modelId: "openai/gpt-oss-20b" }
    });
    const other = registry.resolveRoute({ ref: { providerId: "groq", modelId: "llama-3.1-8b" } });
    expect(probed.ok && other.ok).toBe(true);
    if (!probed.ok || !other.ok) return;
    expect(probed.route.capabilities.temperature.value).toBe("no");
    expect(probed.route.capabilities.temperature.source).toBe("probe");
    // Scoped: the sibling model on the same endpoint is untouched.
    expect(other.route.capabilities.temperature.value).toBe("yes");
  });
});

describe("provider surface", () => {
  const registry = builtinModelRegistry();

  it("knows all 35 Connect vendors plus a selectable Vertex route", () => {
    const ids = registry.listProviders().map((provider) => provider.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "anthropic",
        "openai",
        "google",
        "groq",
        "openrouter",
        "xai",
        "deepseek",
        "mistral",
        "qwen",
        "moonshot",
        "zai",
        "nvidia",
        "together",
        "fireworks",
        "cerebras",
        "perplexity",
        "ollama",
        "lmstudio",
        "huggingface",
        "deepinfra",
        "sambanova",
        "clova",
        "github-copilot",
        "opencode"
      ])
    );
    expect(ids).toHaveLength(35);
    // The house default was previously unselectable: no Connect vendor, no catalog entry.
    expect(registry.endpointIds("google")).toEqual(expect.arrayContaining(["api", "vertex"]));
    const vertex = registry.resolveRoute({
      ref: { providerId: "google", endpointId: "vertex", modelId: "gemini-3.5-flash" }
    });
    expect(vertex.ok).toBe(true);
    if (!vertex.ok) return;
    expect(vertex.route.capabilities.visionInput.value).toBe("yes");
    expect(vertex.route.price?.inputPerMillionUsd).toBe(1.5);
  });

  it("resolves aliases to canonical provider ids", () => {
    expect(registry.providerId("claude")).toBe("anthropic");
    expect(registry.providerId("gemini")).toBe("google");
    expect(registry.providerId("kimi")).toBe("moonshot");
    expect(registry.providerId("nope")).toBeUndefined();
  });
});

describe("model reference parsing", () => {
  const registry = builtinModelRegistry();
  const options = {
    providerIds: (candidate: string) => registry.providerId(candidate),
    endpointIds: (providerId: string) => registry.endpointIds(providerId)
  };

  it("parses the canonical three-segment form", () => {
    const parsed = parseModelRef("openai/codex/gpt-5.6-terra", options);
    expect(parsed).toEqual({
      kind: "ref",
      ref: { providerId: "openai", endpointId: "codex", modelId: "gpt-5.6-terra" }
    });
  });

  it("parses the two-segment form as the provider default endpoint", () => {
    const parsed = parseModelRef("anthropic/claude-sonnet-4-6", options);
    expect(parsed).toEqual({
      kind: "ref",
      ref: { providerId: "anthropic", modelId: "claude-sonnet-4-6" }
    });
  });

  it("keeps a bare model id bare — today's `/model gpt-4o` must not change meaning", () => {
    expect(parseModelRef("gpt-4o", options)).toEqual({ kind: "bare", modelId: "gpt-4o" });
  });

  it("does not mistake a slash INSIDE a model id for an endpoint", () => {
    // `meta-llama` is not a provider, so the whole string stays a bare model id.
    expect(parseModelRef("meta-llama/Llama-3.3-70B-Instruct-Turbo", options)).toEqual({
      kind: "bare",
      modelId: "meta-llama/Llama-3.3-70B-Instruct-Turbo"
    });
    // `openrouter` IS a provider, and `openai` is not one of its endpoints, so the rest is the model.
    expect(parseModelRef("openrouter/openai/gpt-4o-mini", options)).toEqual({
      kind: "ref",
      ref: { providerId: "openrouter", modelId: "openai/gpt-4o-mini" }
    });
  });

  it("round-trips through formatModelRef", () => {
    expect(formatModelRef({ providerId: "openai", endpointId: "codex", modelId: "gpt-5.5" })).toBe(
      "openai/codex/gpt-5.5"
    );
    expect(formatModelRef({ providerId: "groq", modelId: "openai/gpt-oss-20b" })).toBe(
      "groq/openai/gpt-oss-20b"
    );
  });
});
