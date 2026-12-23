/**
 * The model ids the docs may show: the one place a docs page or snippet gets a model id from.
 *
 * There is one default per `vendor:` prefix that `createProviderFromModel` routes
 * (packages/core/src/models.ts), one per alias (`claude:`, `gemini:`, `grok:`), and the Vertex AI id
 * that the built-in price table knows. The `model-ids` docs gate fails any page or snippet that
 * shows a `vendor:model` string missing from this file, so a model id changes here and nowhere else.
 *
 * Snippets still write the string itself (`model: "openai:gpt-4o-mini"`), because that is the code a
 * reader copies. Tests import `MODELS` to state what they expect. `_shared/models.test.ts` checks
 * that every id here is one `createProviderFromModel` accepts, or one the price table knows.
 *
 * This file is frozen after packet G2. Add an id only together with the page that needs it.
 */

export const MODELS = {
  openai: "openai:gpt-4o-mini",
  anthropic: "anthropic:claude-sonnet-4-6",
  claude: "claude:claude-sonnet-4-6",
  google: "google:gemini-3.5-flash",
  gemini: "gemini:gemini-3.5-flash",
  groq: "groq:openai/gpt-oss-120b",
  openrouter: "openrouter:qwen/qwen3-coder",
  xai: "xai:grok-4",
  grok: "grok:grok-4",
  deepseek: "deepseek:deepseek-chat",
  mistral: "mistral:mistral-large-latest",
  // An Azure OpenAI id names YOUR deployment, not a model: this one stands for a GPT-4o deployment.
  azure: "azure:my-gpt-4o",
  vertex: "vertex:gemini-3.5-flash"
} as const;

/**
 * Models a page names because it measured them: the recommended-models tables of the engineering team
 * and incident team, and the research citation numbers. Not defaults; a page shows these only next to a
 * measurement.
 */
export const MEASURED_MODELS = [
  "openai:gpt-5.4",
  "openai:gpt-5.4-mini",
  "openai:gpt-5.5",
  "openai:gpt-4.1",
  "openai:gpt-4.1-mini",
  "openai:gpt-6.2-astra", // README Terminal-Bench runs
  "xai:grok-4.7", // a fallback model of the README Terminal-Bench 4.1 run
  "anthropic:claude-sonnet-5-5", "openrouter:google/gemini-3.5-flash" // the routed os serve boot CHANGELOG.md measured
] as const;

/**
 * The current OpenAI model the README's setup steps and its hello-agent, crew and durable-run snippets name.
 * Newer than the docs' `MODELS.openai` default; the built-in price table knows it
 * (packages/core/src/model-list-prices.ts).
 */
export const README_OPENAI_MODEL = "openai:gpt-6.3-astra";

/** A key of `MODELS`: a `vendor:` prefix, an alias, or `vertex`. */
export type ModelVendor = keyof typeof MODELS;

/** Every model id the docs may show. */
export const MODEL_IDS: readonly string[] = Object.freeze(Object.values(MODELS));

/**
 * The environment variable each prefix reads its API key from (`createProviderFromModel`).
 * Vertex AI uses a service-account key file instead, named by `OMEGA_VERTEX_CREDS`. `azure:` also
 * needs its resource endpoint, from {@link AZURE_ENDPOINT_ENV}.
 */
export const MODEL_KEY_ENV: Readonly<Record<ModelVendor, string>> = Object.freeze({
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  claude: "ANTHROPIC_API_KEY",
  google: "GEMINI_API_KEY",
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  xai: "XAI_API_KEY",
  grok: "XAI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  mistral: "MISTRAL_API_KEY",
  azure: "AZURE_OPENAI_API_KEY",
  vertex: "OMEGA_VERTEX_CREDS"
});

/** The variable `azure:` reads its resource endpoint from, and the endpoint the docs show. */
export const AZURE_ENDPOINT_ENV = "AZURE_OPENAI_ENDPOINT";
export const AZURE_DOCS_ENDPOINT = "https://my-resource.openai.azure.com";

/** The variables a prefix reads besides its key: `azure:` has no fixed endpoint, so it reads one. */
export function routeEnv(vendor: ModelVendor): Readonly<Record<string, string>> {
  return vendor === "azure" ? { [AZURE_ENDPOINT_ENV]: AZURE_DOCS_ENDPOINT } : {};
}

/**
 * The Bedrock model ids the AWS Bedrock page shows (`bedrock:` routes through
 * `createProviderFromModel` too). They are kept out of `MODELS` because Bedrock signs requests with
 * an AWS key pair, or takes a Bedrock API key, rather than one key variable, and answers in AWS
 * event-stream frames that the wire replay does not speak: its page's tests use their own stand-in.
 */
export const BEDROCK_MODELS = Object.freeze({
  claude: "bedrock:us.anthropic.claude-sonnet-4-5-20250929-v1:0",
  llama: "bedrock:us.meta.llama3-3-70b-instruct-v1:0",
  mistral: "bedrock:mistral.mistral-large-2407-v1:0",
  novaLite: "bedrock:amazon.nova-lite-v1:0",
  nova: "bedrock:us.amazon.nova-pro-v1:0"
});

/**
 * The Claude on Vertex AI id the docs show (the id on the model's Model Garden card). Kept out of `MODELS`:
 * the prefix is `vertex-anthropic`, and the route signs in with a service-account key file that the wire replay
 * does not speak; its page's tests use their own stand-in.
 */
export const VERTEX_ANTHROPIC_MODELS = Object.freeze({
  haiku: "vertex-anthropic:claude-haiku-4-5"
});

/**
 * Bare OpenAI ids that the structured-output pages name among the models OpenAI serves JSON mode only,
 * so `openai:` sends them no native structured-output format by default. No example runs them;
 * `help/known-issues/prompts.test.ts` checks that a GPT-4 Turbo request carries no `text.format`.
 */
export const JSON_MODE_ONLY_OPENAI_IDS: readonly string[] = Object.freeze(["gpt-4", "gpt-4o-2024-05-13"]);

/**
 * The embedding model ids the Embeddings page shows: each embedder's default, the OpenAI models
 * whose vector length `createOpenAIEmbedder` knows, and the Vertex AI models whose length
 * `vertexEmbeddingDimensions` knows. They are not `vendor:model` ids, because an embedder takes its
 * model as an option, so they are kept out of `MODELS`.
 */
export const EMBEDDING_MODELS = Object.freeze({
  vertex: "text-embedding-004",
  vertex005: "text-embedding-005",
  vertexGemini: "gemini-embedding-001",
  openai: "text-embedding-3-small",
  openaiLarge: "text-embedding-3-large",
  openaiAda: "text-embedding-ada-002",
  lmstudio: "text-embedding-nomic-embed-text-v1.5"
});

/**
 * The bare model ids the Computer use page shows for the vendors' own computer-use tools: the
 * defaults of `packages/computer-use-provider/src/native-vendors.live.test.ts`, and the model
 * Anthropic's server-side fallback answered with in those runs. The adapters take a bare model id,
 * not a `vendor:model` id, so they are kept out of `MODELS`.
 */
export const COMPUTER_USE_NATIVE_MODELS = Object.freeze({
  anthropic: "claude-opus-5-5",
  anthropicFallback: "claude-opus-4-8",
  openai: "gpt-6.1-sol"
});

/**
 * Bare model ids that `omega models` prints for the built-in Google provider, shown by the
 * diagnostics page's `omega models` transcript. They are the CLI's catalogue, not `vendor:model` ids.
 */
export const CLI_CATALOG_MODELS = Object.freeze({
  googleDefault: "gemini-3.5-flash",
  googleFlashLite: "gemini-3.5-flash-lite",
  googleFlash: "gemini-2.5-flash"
});

/**
 * The names in the chat setup page's table of model shorthands that read as model ids: the shorthands `gpt-5`, `gpt-4o`
 * and `gemini-flash`, and the ids `claude-haiku-5-5`, `gpt-4o` and `gemini-2.5-pro` that shorthands stand for
 * (`MODEL_ALIASES`, packages/cli/src/connect/model-aliases.ts). The CLI rewrites a shorthand to its id;
 * `packages/cli/src/connect/model-aliases.test.ts` checks the page's table against `MODEL_ALIASES`. No example runs them.
 */
export const CLI_MODEL_SHORTHANDS: readonly string[] = Object.freeze([
  "gpt-5",
  "gpt-4o",
  "gemini-flash",
  "claude-haiku-5-5",
  "gemini-2.5-pro"
]);

/**
 * Bare model ids the context-engineering options page names in its table of models with a window of their own: the
 * models whose entry in `MODEL_FAMILY_WINDOWS` (packages/core/src/model-context-window.ts) gives the window their
 * vendor's page states, and the models a family leaves out whose page states none. They are written as each vendor's
 * page writes them, except `gpt-5-chat`, `gpt-5.1-chat`, `gpt-5.2-chat` and `gpt-5.3-chat`, which no OpenAI page names;
 * `modelContextWindow` takes them bare or as `vendor:model`. The table's rows are checked against the lookup by
 * `packages/core/src/model-own-windows.test.ts`. The page also names one Ollama tag, given with its `ollama:` prefix as
 * `modelContextWindow` needs it, and one OpenRouter spec, `openrouter:openai/gpt-5-chat`. No example runs them.
 */
export const CONTEXT_WINDOW_MODELS: readonly string[] = Object.freeze([
  "gpt-5-pro",
  "gpt-5.2-pro",
  "gpt-5.4-pro",
  "gpt-5.5-pro",
  "gpt-5-chat-latest",
  "gpt-5.1-chat-latest",
  "gpt-5.2-chat-latest",
  "gpt-5.3-chat-latest",
  "gpt-5-chat",
  "openrouter:openai/gpt-5-chat",
  "gpt-5.1-chat",
  "gpt-5.2-chat",
  "gpt-5.3-chat",
  "gpt-5.3-codex-spark",
  "gpt-4o-transcribe",
  "gpt-4o-mini-transcribe",
  "gpt-4o-transcribe-diarize",
  "gpt-4o-realtime-preview",
  "gpt-4o-mini-realtime-preview",
  "gpt-4o-mini-tts",
  "gemini-1.0-pro",
  "gemini-1.0-pro-001",
  "gemini-1.0-pro-002",
  "gemini-pro",
  "gemini-pro-vision",
  "gemini-1.0-pro-vision-001",
  "gemini-2.5-computer-use-preview-10-2025",
  "gemini-2.5-flash-image",
  "gemini-2.5-flash-image-preview",
  "gemini-3-pro-image",
  "gemini-3.1-flash-lite-image",
  "gemini-3.1-flash-image",
  "gemini-nano-banana-2.1",
  "gemini-2.5-flash-preview-tts",
  "gemini-2.5-pro-preview-tts",
  "gemini-3.1-flash-tts-preview",
  "gemini-3.8-flash-tts",
  "gemini-3.8-flash-lite-tts",
  "gemini-embedding-001",
  "gemini-embedding-2",
  "gemini-embedding-2-preview",
  "gemini-live-2.5-flash-native-audio",
  "gemini-2.5-flash-native-audio-preview-12-2025",
  "gemini-3.1-flash-live-preview",
  "gemini-3.8-live",
  "gemini-3.8-live-extended-thinking",
  "gemini-3.5-live-translate-preview",
  "gemini-robotics-er-1.6-preview",
  "gemini-robotics-er-2-preview",
  "gemini-robotics-er-2-streaming-preview",
  "gemini-omni-1.1-flash-preview",
  "gemini-3.5-transcribe-live",
  "grok-2-vision-1212",
  "grok-2-image-1212",
  "grok-imagine-image-2.0",
  "deepseek-coder-1.3b-instruct",
  "deepseek-coder-5.7bmqa-base",
  "deepseek-coder-6.7b-base",
  "deepseek-coder-6.7b-instruct",
  "deepseek-coder-33b-instruct",
  "deepseek-coder-7b-base-v1.5",
  "deepseek-coder-7b-instruct-v1.5",
  "deepseek-coder",
  "deepseek-llm-7b-base",
  "deepseek-llm-7b-chat",
  "deepseek-llm-67b-base",
  "deepseek-llm-67b-chat",
  "DeepSeek-V2-Lite",
  "DeepSeek-V2-Lite-Chat",
  "claude-fable-5-1",
  "anthropic.claude-fable-5-1",
  "claude-fable-5",
  "anthropic.claude-fable-5",
  "ollama:deepseek-coder:6.7b"
]);
