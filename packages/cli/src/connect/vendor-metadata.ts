import { configuredOAuthProviderIds } from "./providers.js";
import type { ConnectVendor } from "./store.js";

/**
 * Zero-dependency per-vendor metadata table. Kept separate from `backend.ts` (which imports
 * `@omega/core` model providers) so lightweight CLI commands (`omega login`, `omega doctor`,
 * `omega gateway`, help rendering) never load the 1,600-module `@omega/core` graph just to
 * look up vendor names, aliases, or API-key env vars.
 */
export interface VendorProfile {
  readonly label: string;
  readonly defaultModel: string;
  readonly apiKeyEnv: string;
  /**
   * Vertex uses the Google Cloud ADC file/token flow rather than an API key; a subscription vendor signs in
   * only with its OAuth login, so no API-key environment variable makes it ready.
   */
  readonly authKind?: "adc" | "subscription";
  /** Additional API-key env var aliases checked after `apiKeyEnv` (e.g. `ANTHROPIC_AUTH_TOKEN`). */
  readonly apiKeyEnvAliases?: readonly string[];
  readonly modelEnv: string;
  readonly kind: "anthropic" | "openai-responses" | "openai-compatible" | "vertex";
  /** Base URL for `openai-compatible` vendors (the chat-completions endpoint). */
  readonly baseUrl?: string;
  /** Extra `--backend`/`login` aliases beyond the vendor id itself. */
  readonly aliases?: readonly string[];
  /** A LOCAL, keyless server (Ollama / LM Studio): no API key is required. */
  readonly keyless?: boolean;
}

export const VENDOR_PROFILES: Record<ConnectVendor, VendorProfile> = {
  anthropic: {
    label: "Anthropic (Claude)",
    defaultModel: "claude-opus-5-5",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    apiKeyEnvAliases: ["ANTHROPIC_AUTH_TOKEN"],
    modelEnv: "OMEGA_ANTHROPIC_MODEL",
    kind: "anthropic",
    aliases: ["claude"]
  },
  openai: {
    label: "OpenAI",
    defaultModel: "gpt-4o",
    apiKeyEnv: "OPENAI_API_KEY",
    modelEnv: "OMEGA_OPENAI_MODEL",
    kind: "openai-responses",
    aliases: ["codex", "gpt"]
  },
  "openai-chatgpt": {
    label: "ChatGPT subscription (token sharing)",
    defaultModel: "gpt-5.6-terra",
    apiKeyEnv: "OPENAI_API_KEY",
    modelEnv: "OMEGA_OPENAI_MODEL",
    kind: "openai-responses",
    authKind: "subscription",
    aliases: ["chatgpt-subscription"]
  },
  google: {
    label: "Google (Gemini)",
    defaultModel: "gemini-3.5-flash-lite",
    apiKeyEnv: "GEMINI_API_KEY",
    modelEnv: "OMEGA_GOOGLE_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    aliases: ["gemini"]
  },
  groq: {
    label: "Groq",
    defaultModel: "openai/gpt-oss-120b",
    apiKeyEnv: "GROQ_API_KEY",
    modelEnv: "OMEGA_GROQ_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.groq.com/openai/v1"
  },
  openrouter: {
    label: "OpenRouter",
    defaultModel: "openai/gpt-4o-mini",
    apiKeyEnv: "OPENROUTER_API_KEY",
    modelEnv: "OMEGA_OPENROUTER_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1"
  },
  poe: {
    label: "Poe",
    defaultModel: "Claude-Sonnet-4.5",
    apiKeyEnv: "POE_API_KEY",
    modelEnv: "OMEGA_POE_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.poe.com/v1"
  },
  xai: {
    label: "xAI (Grok)",
    defaultModel: "grok-4.3",
    apiKeyEnv: "XAI_API_KEY",
    modelEnv: "OMEGA_XAI_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.x.ai/v1",
    aliases: ["grok"]
  },
  deepseek: {
    label: "DeepSeek",
    defaultModel: "deepseek-chat",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    modelEnv: "OMEGA_DEEPSEEK_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1"
  },
  mistral: {
    label: "Mistral",
    defaultModel: "mistral-large-latest",
    apiKeyEnv: "MISTRAL_API_KEY",
    modelEnv: "OMEGA_MISTRAL_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.mistral.ai/v1"
  },
  qwen: {
    label: "Qwen (Alibaba)",
    defaultModel: "qwen-max",
    apiKeyEnv: "DASHSCOPE_API_KEY",
    modelEnv: "OMEGA_QWEN_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    aliases: ["dashscope", "alibaba", "tongyi"]
  },
  moonshot: {
    label: "Moonshot (Kimi)",
    defaultModel: "kimi-k2-0711-preview",
    apiKeyEnv: "MOONSHOT_API_KEY",
    modelEnv: "OMEGA_MOONSHOT_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.moonshot.ai/v1",
    aliases: ["kimi"]
  },
  zai: {
    label: "Z.AI (GLM)",
    defaultModel: "glm-4.6",
    apiKeyEnv: "ZAI_API_KEY",
    modelEnv: "OMEGA_ZAI_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.z.ai/api/paas/v4",
    aliases: ["glm", "zhipu"]
  },
  nvidia: {
    label: "NVIDIA NIM",
    defaultModel: "meta/llama-3.3-70b-instruct",
    apiKeyEnv: "NVIDIA_API_KEY",
    modelEnv: "OMEGA_NVIDIA_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    aliases: ["nim", "nemotron"]
  },
  together: {
    label: "Together AI",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    apiKeyEnv: "TOGETHER_API_KEY",
    modelEnv: "OMEGA_TOGETHER_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.together.xyz/v1",
    aliases: ["togetherai"]
  },
  fireworks: {
    label: "Fireworks AI",
    defaultModel: "accounts/fireworks/models/gpt-oss-120b",
    apiKeyEnv: "FIREWORKS_API_KEY",
    modelEnv: "OMEGA_FIREWORKS_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    aliases: ["fireworksai"]
  },
  cerebras: {
    label: "Cerebras",
    defaultModel: "gpt-oss-120b",
    apiKeyEnv: "CEREBRAS_API_KEY",
    modelEnv: "OMEGA_CEREBRAS_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.cerebras.ai/v1"
  },
  perplexity: {
    label: "Perplexity",
    defaultModel: "sonar",
    apiKeyEnv: "PERPLEXITY_API_KEY",
    modelEnv: "OMEGA_PERPLEXITY_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.perplexity.ai",
    aliases: ["pplx", "sonar"]
  },
  ollama: {
    label: "Ollama (local)",
    defaultModel: "llama3.3",
    apiKeyEnv: "OLLAMA_API_KEY",
    modelEnv: "OMEGA_OLLAMA_MODEL",
    kind: "openai-compatible",
    baseUrl: "http://localhost:11434/v1",
    keyless: true
  },
  lmstudio: {
    label: "LM Studio (local)",
    defaultModel: "local-model",
    apiKeyEnv: "LMSTUDIO_API_KEY",
    modelEnv: "OMEGA_LMSTUDIO_MODEL",
    kind: "openai-compatible",
    baseUrl: "http://localhost:1234/v1",
    keyless: true,
    aliases: ["lm-studio", "lms"]
  },
  huggingface: {
    label: "Hugging Face",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct",
    apiKeyEnv: "HF_TOKEN",
    modelEnv: "OMEGA_HUGGINGFACE_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://router.huggingface.co/v1",
    aliases: ["hf"]
  },
  baseten: {
    label: "Baseten",
    defaultModel: "openai/gpt-oss-120b",
    apiKeyEnv: "BASETEN_API_KEY",
    modelEnv: "OMEGA_BASETEN_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://inference.baseten.co/v1"
  },
  nebius: {
    label: "Nebius Token Factory",
    defaultModel: "google/gemma-3-27b-it",
    apiKeyEnv: "NEBIUS_API_KEY",
    modelEnv: "OMEGA_NEBIUS_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.tokenfactory.nebius.com/v1"
  },
  upstage: {
    label: "Upstage (Solar)",
    defaultModel: "solar-pro2",
    apiKeyEnv: "UPSTAGE_API_KEY",
    modelEnv: "OMEGA_UPSTAGE_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.upstage.ai/v1/solar",
    aliases: ["solar"]
  },
  ai21: {
    label: "AI21 Labs (Jamba)",
    defaultModel: "jamba-mini",
    apiKeyEnv: "AI21_API_KEY",
    modelEnv: "OMEGA_AI21_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.ai21.com/studio/v1",
    aliases: ["jamba"]
  },
  siliconflow: {
    label: "SiliconFlow",
    defaultModel: "Qwen/Qwen2.5-7B-Instruct",
    apiKeyEnv: "SILICONFLOW_API_KEY",
    modelEnv: "OMEGA_SILICONFLOW_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.siliconflow.com/v1"
  },
  sarvam: {
    label: "Sarvam AI",
    defaultModel: "sarvam-30b",
    apiKeyEnv: "SARVAM_API_KEY",
    modelEnv: "OMEGA_SARVAM_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.sarvam.ai/v1"
  },
  deepinfra: {
    label: "Deep Infra",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    apiKeyEnv: "DEEPINFRA_API_KEY",
    modelEnv: "OMEGA_DEEPINFRA_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.deepinfra.com/v1/openai",
    aliases: ["deep-infra"]
  },
  sambanova: {
    label: "SambaNova",
    defaultModel: "Meta-Llama-3.3-70B-Instruct",
    apiKeyEnv: "SAMBANOVA_API_KEY",
    modelEnv: "OMEGA_SAMBANOVA_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.sambanova.ai/v1",
    aliases: ["sambanova-cloud"]
  },
  aimlapi: {
    label: "AI/ML API",
    defaultModel: "google/gemma-3-4b-it",
    apiKeyEnv: "AIMLAPI_API_KEY",
    modelEnv: "OMEGA_AIMLAPI_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.aimlapi.com/v1",
    aliases: ["aiml"]
  },
  clova: {
    label: "Naver CLOVA Studio",
    defaultModel: "HCX-005",
    apiKeyEnv: "CLOVASTUDIO_API_KEY",
    modelEnv: "OMEGA_CLOVA_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://clovastudio.stream.ntruss.com/v1/openai",
    aliases: ["naver", "clovastudio", "hyperclova"]
  },
  featherless: {
    label: "Featherless AI",
    defaultModel: "meta-llama/Meta-Llama-3.1-8B-Instruct",
    apiKeyEnv: "FEATHERLESS_API_KEY",
    modelEnv: "OMEGA_FEATHERLESS_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.featherless.ai/v1"
  },
  telnyx: {
    label: "Telnyx Inference",
    defaultModel: "zai-org/GLM-5.3-Flash",
    apiKeyEnv: "TELNYX_API_KEY",
    modelEnv: "OMEGA_TELNYX_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.telnyx.com/v2/ai/openai"
  },
  apertis: {
    label: "Apertis",
    defaultModel: "gpt-4o-mini",
    apiKeyEnv: "APERTIS_API_KEY",
    modelEnv: "OMEGA_APERTIS_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.apertis.ai/v1"
  },
  doubleword: {
    label: "Doubleword",
    defaultModel: "openai/gpt-oss-20b",
    apiKeyEnv: "DOUBLEWORD_API_KEY",
    modelEnv: "OMEGA_DOUBLEWORD_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.doubleword.ai/v1"
  },
  "github-copilot": {
    label: "GitHub Copilot",
    defaultModel: "gpt-4o",
    apiKeyEnv: "GITHUB_TOKEN",
    modelEnv: "OMEGA_GITHUB_COPILOT_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.githubcopilot.com",
    aliases: ["copilot", "github"]
  },
  "snowflake-cortex": {
    label: "Snowflake Cortex",
    defaultModel: "llama3.1-70b",
    apiKeyEnv: "SNOWFLAKE_CORTEX_PAT",
    modelEnv: "OMEGA_SNOWFLAKE_CORTEX_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://${SNOWFLAKE_ACCOUNT}.snowflakecomputing.com/api/v2/cortex/v1"
  },
  opencode: {
    label: "OpenCode",
    defaultModel: "big-pickle",
    apiKeyEnv: "OPENCODE_API_KEY",
    modelEnv: "OMEGA_OPENCODE_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://opencode.ai/zen/v1"
  },
  vertex: {
    label: "Google Vertex AI (gcloud ADC)",
    defaultModel: "gemini-3.5-flash",
    apiKeyEnv: "GOOGLE_APPLICATION_CREDENTIALS",
    modelEnv: "OMEGA_AGENT_LOOP_MODEL",
    kind: "vertex",
    authKind: "adc",
    aliases: ["vertex-ai", "gcp-vertex"]
  },
  azure: {
    label: "Azure OpenAI / AI Services",
    defaultModel: "azure-deployment",
    apiKeyEnv: "AZURE_OPENAI_API_KEY",
    modelEnv: "AZURE_OPENAI_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://{resource}.openai.azure.com",
    aliases: ["azure-openai", "azure-ai"]
  },
  gitlab: {
    label: "GitLab Duo / Agent Platform",
    defaultModel: "duo-chat",
    apiKeyEnv: "GITLAB_TOKEN",
    modelEnv: "OMEGA_GITLAB_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://cloud.gitlab.com/ai/v1/proxy/openai/v1"
  },
  digitalocean: {
    label: "DigitalOcean GenAI",
    defaultModel: "openai-gpt-oss-120b",
    apiKeyEnv: "DIGITALOCEAN_ACCESS_TOKEN",
    apiKeyEnvAliases: ["DIGITALOCEAN_API_KEY", "DO_INFERENCE_API_KEY"],
    modelEnv: "OMEGA_DIGITALOCEAN_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://inference.do-ai.run/v1",
    aliases: ["do-genai", "do-ai"]
  }
};

/** All vendor ids Connect knows (native + OpenAI-compatible). */
// Vertex is a native local backend with a separate google/vertex registry route. Keep it out of the
// OpenAI-compatible provider list while exposing it to auth and backend argument resolution.
export const CONNECT_VENDORS = Object.keys(VENDOR_PROFILES).filter((vendor) => vendor !== "vertex") as readonly ConnectVendor[];
export const NATIVE_CONNECT_VENDORS = ["vertex"] as const satisfies readonly ConnectVendor[];
/** Single-source total count of built-in Omega Connect vendors (cloud + local). */
export const CONNECT_VENDOR_COUNT = CONNECT_VENDORS.length;
/** Single-source count of cloud Connect vendors (excluding keyless local servers). */
export const CONNECT_CLOUD_VENDOR_COUNT = CONNECT_VENDORS.filter((vendor) => VENDOR_PROFILES[vendor].keyless !== true).length;

/** Default model per vendor (overridable by `--model` or the vendor's `OMEGA_*_MODEL`). */
export const DEFAULT_MODELS: Record<ConnectVendor, string> = Object.fromEntries(
  CONNECT_VENDORS.map((vendor) => [vendor, VENDOR_PROFILES[vendor].defaultModel])
) as Record<ConnectVendor, string>;

/** Env var holding a vendor's API key (the Mode C fallback when no stored credential exists). */
export const API_KEY_ENV: Record<ConnectVendor, string> = Object.fromEntries(
  CONNECT_VENDORS.map((vendor) => [vendor, VENDOR_PROFILES[vendor].apiKeyEnv])
) as Record<ConnectVendor, string>;

export const MODEL_ENV: Record<ConnectVendor, string> = Object.fromEntries(
  CONNECT_VENDORS.map((vendor) => [vendor, VENDOR_PROFILES[vendor].modelEnv])
) as Record<ConnectVendor, string>;

/** The vendor a `--backend` flag selects. "echo"/"gateway" are handled by the chat loop's other branches. */
export function vendorForBackend(backend: string | undefined): ConnectVendor | undefined {
  if (backend === undefined) {
    return undefined;
  }
  const needle = backend.trim().toLowerCase();
  const builtin = [...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS].find(
    (vendor) => vendor === needle || (VENDOR_PROFILES[vendor].aliases ?? []).includes(needle)
  );
  return builtin ?? configuredOAuthProviderIds().find((vendor) => vendor === needle);
}

/** All API-key env var names accepted for `vendor`, primary first. */
export function vendorApiKeyEnvNames(vendor: ConnectVendor): readonly string[] {
  const profile = VENDOR_PROFILES[vendor];
  if (profile === undefined || profile.authKind === "subscription") return [];
  return profile.apiKeyEnvAliases !== undefined && profile.apiKeyEnvAliases.length > 0
    ? [profile.apiKeyEnv, ...profile.apiKeyEnvAliases]
    : [profile.apiKeyEnv];
}

/** First non-empty API-key env var set for `vendor` (checks primary then aliases, e.g. `ANTHROPIC_AUTH_TOKEN`). */
export function vendorEnvApiKey(
  vendor: ConnectVendor,
  env: Readonly<Record<string, string | undefined>>
): { readonly envVar: string; readonly value: string } | undefined {
  for (const name of vendorApiKeyEnvNames(vendor)) {
    const raw = Object.hasOwn(env, name) ? env[name] : undefined;
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed.length > 0) {
      return { envVar: name, value: trimmed };
    }
  }
  return undefined;
}

/** Normalize an Anthropic base URL so `AnthropicMessagesProvider` appends `/v1/messages` without double `/v1`. */
export function normalizeAnthropicBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  return trimmed.replace(/\/v1(?:\/messages)?$/iu, "");
}

/** Configured `ANTHROPIC_BASE_URL` override (normalized), or `undefined` when unset/blank. */
export function anthropicBaseUrlFromEnv(
  env: Readonly<Record<string, string | undefined>>
): string | undefined {
  const raw = Object.hasOwn(env, "ANTHROPIC_BASE_URL") ? env["ANTHROPIC_BASE_URL"] : undefined;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length === 0) return undefined;
  return normalizeAnthropicBaseUrl(trimmed);
}
