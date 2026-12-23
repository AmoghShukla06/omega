/**
 * Hand-curated model facts that must hold with NO network and NO catalog.
 *
 * The 2026-07-24 outage was `temperature` sent to a model that rejects it. The fix must therefore
 * never depend on a models.dev fetch succeeding: these descriptors ship in the repo, are the
 * `builtin` layer of the meet, and are the reason both Codex construction sites now resolve the
 * identical capability set whether or not the catalog is reachable.
 *
 * Every number below was read out of the models.dev catalog on 2026-07-26 and is quoted in the note,
 * so a reviewer can check it rather than trust it.
 */
import type { ModelCapability, ModelCapabilityKey } from "./capabilities.js";
import type { ModelDescriptor } from "./descriptors.js";
import { CODEX_MODEL_ALLOWLIST } from "./builtin-providers.js";

const CATALOG_DATE = "2026-07-26";
const OPENAI_IMAGE_DETAIL_DOCS_DATE = "2026-08-24";
/**
 * Explicit model facts from the OpenAI image-input documentation. Deliberately independent from
 * endpoint allowlists: adding a model to Codex routing must not silently grant a request-shaping
 * capability that has not been documented for that model.
 */
const OPENAI_ORIGINAL_IMAGE_DETAIL_MODELS: ReadonlySet<string> = new Set([
  "gpt-5.4",
  "gpt-5.4-pro",
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.6-terra",
  "gpt-5.6-sol",
  "gpt-5.6-luna",
  // The ChatGPT-account Codex backend's own model catalog (models_cache.json, fetched 2026-09-23)
  // declares supports_image_detail_original: true for the gpt-6 family.
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna"
]);
const OPENAI_NON_ORIGINAL_IMAGE_DETAIL_MODELS: ReadonlySet<string> = new Set([
  "gpt-5.4-mini",
  "gpt-5.4-nano",
]);

function builtin(value: "yes" | "no", note: string): ModelCapability {
  return { value, source: "builtin", note };
}

/**
 * The gpt-5.5/5.6 family. `temperature: no` is a MODEL fact — it holds on the public Responses API
 * and on the private Codex route alike, which is exactly why it does not live on the endpoint.
 */
const GPT_5_FAMILY_CAPABILITIES: Partial<Record<ModelCapabilityKey, ModelCapability>> = {
  temperature: builtin(
    "no",
    `models.dev ${CATALOG_DATE}: temperature=false — 400 "Unsupported parameter: temperature"`
  ),
  toolCalling: builtin("yes", `models.dev ${CATALOG_DATE}: tool_call=true`),
  reasoning: builtin("yes", `models.dev ${CATALOG_DATE}: reasoning=true`),
  structuredOutput: builtin("yes", `models.dev ${CATALOG_DATE}: structured_output=true`),
  visionInput: builtin("yes", `models.dev ${CATALOG_DATE}: modalities.input includes image`),
  fileInput: builtin("yes", `models.dev ${CATALOG_DATE}: attachment=true`),
  audioInput: builtin("no", `models.dev ${CATALOG_DATE}: modalities.input = [text, image, pdf]`),
  videoInput: builtin("no", `models.dev ${CATALOG_DATE}: modalities.input = [text, image, pdf]`)
};

const GPT_5_FAMILY_LIMITS = {
  contextTokens: { value: 1_050_000, source: "builtin" as const },
  inputTokens: { value: 922_000, source: "builtin" as const },
  outputTokens: { value: 128_000, source: "builtin" as const }
};

function gpt5Model(id: string): ModelDescriptor {
  return {
    id,
    providerId: "openai",
    capabilities: {
      ...GPT_5_FAMILY_CAPABILITIES,
      ...(OPENAI_ORIGINAL_IMAGE_DETAIL_MODELS.has(id)
        ? { originalImageDetail: openAiOriginalImageDetailCapability() }
        : OPENAI_NON_ORIGINAL_IMAGE_DETAIL_MODELS.has(id)
          ? { originalImageDetail: openAiNonOriginalImageDetailCapability(id) }
          : {})
    },
    limits: GPT_5_FAMILY_LIMITS,
    source: "builtin"
  };
}

const GPT_OSS_CATALOG_DATE = "2026-12-22";
/**
 * Hosted gpt-oss routes. The model reads text only, and a host answers a request that carries an image with a 400 or a
 * 404, so image input is a definite `no` here rather than unknown.
 */
const TEXT_ONLY_ROUTES: readonly (readonly [providerId: string, modelId: string])[] = [
  ["groq", "openai/gpt-oss-120b"],
  ["groq", "openai/gpt-oss-20b"],
  ["openrouter", "openai/gpt-oss-120b"],
  ["openrouter", "openai/gpt-oss-20b"],
  ["cerebras", "gpt-oss-120b"],
  ["baseten", "openai/gpt-oss-120b"]
];

function textOnlyModel([providerId, id]: readonly [providerId: string, modelId: string]): ModelDescriptor {
  return {
    id,
    providerId,
    capabilities: {
      visionInput: builtin("no", `models.dev ${GPT_OSS_CATALOG_DATE}: modalities.input = [text]`)
    },
    limits: {},
    source: "builtin"
  };
}

function openAiNonOriginalImageDetailCapability(id: string): ModelCapability {
  return builtin(
    "no",
    `OpenAI image-input docs ${OPENAI_IMAGE_DETAIL_DOCS_DATE}: ${id} supports low, high, and auto but not original`
  );
}

function openAiOriginalImageDetailCapability(): ModelCapability {
  return builtin(
    "yes",
    `OpenAI image-input docs ${OPENAI_IMAGE_DETAIL_DOCS_DATE}: documented gpt-5.4+ model accepts detail=original`
  );
}

function originalImageDetailModel(id: string): ModelDescriptor {
  return {
    id,
    providerId: "openai",
    // Accepting the image-only `detail=original` request shape is also direct proof that the model
    // accepts image input. Keep that implication in the descriptor so route surfaces cannot claim
    // original-detail support while simultaneously treating vision as unknown.
    capabilities: {
      visionInput: builtin(
        "yes",
        `OpenAI image-input docs ${OPENAI_IMAGE_DETAIL_DOCS_DATE}: documented model accepts image input`
      ),
      originalImageDetail: openAiOriginalImageDetailCapability()
    },
    limits: {},
    source: "builtin"
  };
}

function nonOriginalImageDetailModel(id: string): ModelDescriptor {
  return {
    id,
    providerId: "openai",
    capabilities: {
      visionInput: builtin(
        "yes",
        `OpenAI image-input docs ${OPENAI_IMAGE_DETAIL_DOCS_DATE}: ${id} accepts image input with low, high, or auto detail`
      ),
      originalImageDetail: openAiNonOriginalImageDetailCapability(id)
    },
    limits: {},
    source: "builtin"
  };
}

/**
 * In-repo model overlay. Deliberately small: the catalog is the bulk source. What is here is what we
 * have paid for in production incidents, plus the house default so it is selectable offline.
 */
export const BUILTIN_MODELS: readonly ModelDescriptor[] = Object.freeze([
  ...CODEX_MODEL_ALLOWLIST.map(gpt5Model),
  ...[...OPENAI_ORIGINAL_IMAGE_DETAIL_MODELS]
    .filter((id) => !CODEX_MODEL_ALLOWLIST.includes(id))
    .map(originalImageDetailModel),
  ...[...OPENAI_NON_ORIGINAL_IMAGE_DETAIL_MODELS]
    .filter((id) => !CODEX_MODEL_ALLOWLIST.includes(id))
    .map(nonOriginalImageDetailModel),
  ...TEXT_ONLY_ROUTES.map(textOnlyModel),
  {
    id: "gpt-5",
    providerId: "openai",
    capabilities: {
      ...GPT_5_FAMILY_CAPABILITIES,
      originalImageDetail: builtin(
        "no",
        `OpenAI image-input docs ${OPENAI_IMAGE_DETAIL_DOCS_DATE}: gpt-5 supports low, high, and auto but not original`
      ),
      fileInput: builtin("yes", `models.dev ${CATALOG_DATE}: attachment=true`),
      videoInput: builtin("no", `models.dev ${CATALOG_DATE}: modalities.input = [text, image]`)
    },
    limits: {
      contextTokens: { value: 400_000, source: "builtin" },
      inputTokens: { value: 272_000, source: "builtin" },
      outputTokens: { value: 128_000, source: "builtin" }
    },
    source: "builtin"
  },
  {
    // The house default. It had no Connect vendor and no catalog entry in Omega, so no user could
    // ever select it; it is a default, not a limit.
    id: "gemini-3.5-flash",
    providerId: "google",
    capabilities: {
      temperature: builtin("yes", `models.dev ${CATALOG_DATE}: temperature=true`),
      toolCalling: builtin("yes", `models.dev ${CATALOG_DATE}: tool_call=true`),
      reasoning: builtin("yes", `models.dev ${CATALOG_DATE}: reasoning=true`),
      structuredOutput: builtin("yes", `models.dev ${CATALOG_DATE}: structured_output=true`),
      visionInput: builtin("yes", `models.dev ${CATALOG_DATE}: modalities.input includes image`),
      audioInput: builtin("yes", `models.dev ${CATALOG_DATE}: modalities.input includes audio`),
      videoInput: builtin("yes", `models.dev ${CATALOG_DATE}: modalities.input includes video`),
      fileInput: builtin("yes", `models.dev ${CATALOG_DATE}: attachment=true`)
    },
    limits: {
      contextTokens: { value: 1_048_576, source: "builtin" },
      outputTokens: { value: 65_536, source: "builtin" }
    },
    price: { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 },
    source: "builtin"
  }
]);
