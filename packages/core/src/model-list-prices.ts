/**
 * Vendor list prices: the price of each model Omega prices, with the public page it was read from. This is Omega's
 * one price table: every other table of model prices in `@omega/core` is derived from it.
 *
 * Every entry is the vendor's own list price for a standard, on-demand request (not batch, flex, priority, provisioned
 * throughput or a negotiated rate), in US dollars per million tokens, read signed out from `source.url` on `source.accessed`
 * (a UTC date), except the cache-write rate of an `openrouter:anthropic/*` or `openrouter:google/gemini*` entry: it is derived
 * (`openRouterAnthropicCacheWrite` and `openRouterGeminiPrice`, at the end). `model-list-prices.test.ts` compares every entry
 * with `model-list-prices.fixture.ts`, a pinned snapshot of those pages' values, so a read price changes only with a new reading.
 *
 * Two surfaces use the list:
 * - the entries marked `builtIn`, Gemini 3.5 Flash on Vertex AI and GLM-5 on Vertex AI's model-as-a-service
 *   route, are the prices a spend budget with no `priceTable` uses: `OMEGA_KNOWN_MODEL_PRICES` and
 *   `knownModelPrice` in `spend-budget.ts` are derived from them (the same objects, not a copy);
 * - `omega chat` reads every entry ({@link modelListPrice}) for `/cost` and `--cost-budget-usd`.
 *
 * Left out on purpose:
 * - models whose rate depends on the prompt's length (GPT-5.5 above 272,000 input tokens, Claude Haiku 5.5 above
 *   100,000). The Gemini API's Pro models, GPT-5.4 and the GPT-6 models below are listed at their short-prompt rate;
 *   {@link modelCallPrice} gives one OpenAI call its long-prompt or Fast rate. A budget of `spend-budget.ts` does not use it;
 * - models no price page lists: `gemini-3.5-flash` on the Gemini API (`google:`), whose price page
 *   does not list it, and Gemini 3.5 Pro, which no Google price page lists.
 *
 * Every input token of a call is priced at the entry's text rate. Two vendors charge more for audio
 * input: the Gemini API for `gemini-2.5-flash` ($1.00 against $0.30) and OpenRouter for
 * `google/gemini-3.5-flash` ($3.00 against $1.50). A cache write is charged at the input rate unless the
 * entry sets `cacheWritePerMillionUsd`.
 */
import type { OmegaModelPrice } from "./spend-budget.js";

/** Where one list price was read. */
export interface OmegaModelListPriceSource {
  /** The vendor that publishes the price. */
  readonly vendor: string;
  /** The vendor's public price page, read signed out. */
  readonly url: string;
  /** The day the page was read, as `YYYY-MM-DD` in UTC. */
  readonly accessed: string;
  /** The table and row of that page the price is read from, in the page's own words. */
  readonly row: string;
}

/** One vendor list price and the provider ids it applies to. */
export interface OmegaModelListPrice {
  /**
   * The provider ids the price applies to: the `vendor:model` spec a provider is built under (by
   * `createProviderFromModel`, or by the agent harness for `vertex-maas:`). A Vertex AI id ending `@<region>`
   * stands for that model in every region but `global`.
   */
  readonly ids: readonly string[];
  /** The price, per million tokens. */
  readonly price: OmegaModelPrice;
  /** The page the price was read from. */
  readonly source: OmegaModelListPriceSource;
  /** True when a spend budget with no `priceTable` uses the price (`OMEGA_KNOWN_MODEL_PRICES`, `knownModelPrice`). */
  readonly builtIn: boolean;
}

/** The placeholder a Vertex AI id ends with when its price covers every region but `global`. */
export const VERTEX_REGION_PLACEHOLDER = "<region>";

const ACCESSED = "2026-10-24";

const VERTEX_AI = Object.freeze({
  vendor: "Google Cloud",
  url: "https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing",
  accessed: ACCESSED
});
const OPENROUTER = Object.freeze({ vendor: "OpenRouter", url: "https://openrouter.ai/google/gemini-3.5-flash", accessed: ACCESSED });
const OPENROUTER_CATALOG = Object.freeze({ vendor: "OpenRouter", url: "https://openrouter.ai/models", accessed: ACCESSED });
const ANTHROPIC = Object.freeze({ vendor: "Anthropic", url: "https://platform.claude.com/docs/en/about-claude/pricing", accessed: ACCESSED });
const OPENAI = Object.freeze({ vendor: "OpenAI", url: "https://developers.openai.com/api/docs/pricing", accessed: ACCESSED });
const OPENAI_GPT6 = Object.freeze({ vendor: "OpenAI", url: "https://developers.openai.com/api/docs/pricing.md", accessed: "2026-12-23" });
const GEMINI_API = Object.freeze({ vendor: "Google AI for Developers", url: "https://ai.google.dev/gemini-api/docs/pricing", accessed: ACCESSED });
const DEEPSEEK = Object.freeze({ vendor: "DeepSeek", url: "https://api-docs.deepseek.com/quick_start/pricing", accessed: ACCESSED });

function entry(
  ids: readonly string[],
  price: OmegaModelPrice,
  source: Omit<OmegaModelListPriceSource, "row">,
  row: string,
  builtIn = true
): OmegaModelListPrice {
  return Object.freeze({ ids: Object.freeze([...ids]), price: Object.freeze({ ...price, ...openRouterAnthropicCacheWrite(ids, price) }), source: Object.freeze({ ...source, row }), builtIn });
}

/** Both prefixes Omega accepts for an Anthropic model. */
function claude(model: string): readonly string[] {
  return [`anthropic:${model}`, `claude:${model}`];
}

function anthropicPrice(input: number, output: number, cacheWrite5m: number, cacheHit: number): OmegaModelPrice {
  // Omega's Anthropic provider marks its cache points `{ type: "ephemeral" }`, the 5-minute cache.
  return { inputPerMillionUsd: input, outputPerMillionUsd: output, cacheWritePerMillionUsd: cacheWrite5m, cacheReadPerMillionUsd: cacheHit };
}

function openaiPrice(input: number, output: number, cachedInput: number): OmegaModelPrice {
  return { inputPerMillionUsd: input, outputPerMillionUsd: output, cacheReadPerMillionUsd: cachedInput };
}

/** GPT-6 short-context rates. A cache write is OpenAI's default, 30-minute one: Omega never requests the 12-hour lifetime. */
function gpt6Price(input: number, output: number, cachedInput: number, cacheWrite: number): OmegaModelPrice {
  return { ...openaiPrice(input, output, cachedInput), cacheWritePerMillionUsd: cacheWrite };
}

const ANTHROPIC_ROW = "Model pricing: Base input tokens, 5m cache writes, Cache hits and refreshes, Output tokens";
const OPENAI_ROW = "Standard: Input, Output, Cached input";
const OPENAI_GPT6_ROW = "Standard pricing data, up to 272,000 input tokens: Short context input, output, cached input, 30m write";
const DEEPSEEK_ROW = "Standard: Input (Cache Miss), Output, Input (Cache Hit)";
const OPENROUTER_ROW = "OpenRouter Models: Input, Output, Cached input";

/**
 * Every list price Omega carries, read from the vendors' public price pages on 2026-10-24 (UTC; GPT-6.3 Astra: 2026-12-15; the other GPT-6 models: 2026-12-23; Gemini 3.5 Flash-Lite: 2026-12-18).
 * All mainstream entries are marked `builtIn: true` so both `OMEGA_KNOWN_MODEL_PRICES` / `knownModelPrice`
 * (SDK spend budgets) and `modelListPrice` (`omega chat` `/cost`, `omega society run --cost-budget-usd`,
 * and OTel run cost readouts) work out of the box across Vertex, OpenAI, Anthropic, Google Gemini,
 * DeepSeek, and OpenRouter.
 */
export const OMEGA_MODEL_LIST_PRICES: readonly OmegaModelListPrice[] = Object.freeze([
  entry(["vertex:gemini-4", "vertex:gemini-4@global"],
    { inputPerMillionUsd: 2, outputPerMillionUsd: 12, cacheReadPerMillionUsd: 0.2 },
    VERTEX_AI, "Gemini 3 Standard: Gemini 4, Global (input, cached input, text output)", true),
  entry([`vertex:gemini-4@${VERTEX_REGION_PLACEHOLDER}`],
    { inputPerMillionUsd: 2.2, outputPerMillionUsd: 13.2, cacheReadPerMillionUsd: 0.22 },
    VERTEX_AI, "Gemini 3 Standard: Gemini 4, Non-global (input, cached input, text output)", true),
  entry(["vertex:gemini-3.5-flash", "vertex:gemini-3.5-flash@global"],
    { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15 },
    VERTEX_AI, "Gemini 3 Standard: Gemini 3.5 Flash, Global (input, cached input, text output)", true),
  entry([`vertex:gemini-3.5-flash@${VERTEX_REGION_PLACEHOLDER}`],
    { inputPerMillionUsd: 1.65, outputPerMillionUsd: 9.9, cacheReadPerMillionUsd: 0.165 },
    VERTEX_AI, "Gemini 3 Standard: Gemini 3.5 Flash, Non-global (input, cached input, text output)", true),
  entry(["vertex-maas:zai-org/glm-5-maas", "vertex-maas:zai-org/glm-5-maas@global"],
    { inputPerMillionUsd: 1, outputPerMillionUsd: 3.2, cacheReadPerMillionUsd: 0.1 }, VERTEX_AI, "GLM's models: GLM-5 (Input, Output, Cache Hit)", true),
  entry(["openrouter:google/gemini-3.5-flash"],
    openRouterGeminiPrice(1.5, 9, 0.15, 0.08333),
    OPENROUTER, "How much does Gemini 3.5 Flash cost? (input, output, Cache Read, Cache Write)"),
  // Anthropic
  entry(claude("claude-fable-5-1"), anthropicPrice(10, 50, 12.5, 0.25), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Fable 5.1`),
  entry(claude("claude-fable-5"), anthropicPrice(10, 50, 12.5, 1), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Fable 5`),
  entry(claude("claude-opus-5-5"), anthropicPrice(4, 20, 5, 0.2), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Opus 5.5`),
  entry(claude("claude-opus-5"), anthropicPrice(5, 25, 6.25, 0.5), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Opus 5`),
  entry(claude("claude-opus-4-8"), anthropicPrice(5, 25, 6.25, 0.5), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Opus 4.8`),
  entry(claude("claude-opus-4-6"), anthropicPrice(5, 25, 6.25, 0.5), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Opus 4.6`),
  entry([...claude("claude-opus-4-5"), ...claude("claude-opus-4-5-20251101")], anthropicPrice(5, 25, 6.25, 0.5), ANTHROPIC,
    `${ANTHROPIC_ROW}: Claude Opus 4.5`),
  entry(claude("claude-sonnet-5-5"), anthropicPrice(2, 10, 2.5, 0.1), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Sonnet 5.5`),
  entry(claude("claude-sonnet-5"), anthropicPrice(2, 10, 2.5, 0.2), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Sonnet 5`),
  entry(claude("claude-sonnet-4-6"), anthropicPrice(3, 15, 3.75, 0.3), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Sonnet 4.6`),
  entry([...claude("claude-sonnet-4-5"), ...claude("claude-sonnet-4-5-20250929")], anthropicPrice(3, 15, 3.75, 0.3), ANTHROPIC,
    `${ANTHROPIC_ROW}: Claude Sonnet 4.5`),
  entry([...claude("claude-sonnet-4-0"), ...claude("claude-sonnet-4-20250514")], anthropicPrice(3, 15, 3.75, 0.3), ANTHROPIC,
    `${ANTHROPIC_ROW}: Claude Sonnet 4`),
  entry([...claude("claude-haiku-4-5"), ...claude("claude-haiku-4-5-20251001")], anthropicPrice(1, 5, 1.25, 0.1), ANTHROPIC,
    `${ANTHROPIC_ROW}: Claude Haiku 4.5`),
  // OpenAI
  entry(["openai:gpt-6.3-astra"],
    { inputPerMillionUsd: 8, outputPerMillionUsd: 40, cacheReadPerMillionUsd: 0.4, cacheWritePerMillionUsd: 10 },
    { vendor: "OpenAI", url: "https://developers.openai.com/api/docs/models/gpt-6.3-astra", accessed: "2026-12-15" },
    "Text tokens, up to 272,000 input tokens: Input, Cached input, Cache writes (30 minutes), Output"),
  entry(["openai:gpt-6.2-astra", "openai:gpt-6.2"], gpt6Price(8, 40, 0.4, 10), OPENAI_GPT6, `${OPENAI_GPT6_ROW}: gpt-6.2-astra`), // no page lists the short name; a gateway may serve it
  entry(["openai:gpt-6.1-terra"], gpt6Price(1, 5, 0.05, 1.25), OPENAI_GPT6, `${OPENAI_GPT6_ROW}: gpt-6.1-terra`),
  entry(["openai:gpt-6-luna"], gpt6Price(0.1, 0.5, 0.01, 0.125), OPENAI_GPT6, `${OPENAI_GPT6_ROW}: gpt-6-luna`),
  entry(["openai:gpt-5.4"], openaiPrice(2.5, 15, 0.25), OPENAI, `${OPENAI_ROW}: gpt-5.4`),
  entry(["openai:gpt-5.4-mini"], openaiPrice(0.75, 4.5, 0.075), OPENAI, `${OPENAI_ROW}: gpt-5.4-mini`),
  entry(["openai:gpt-5.4-nano"], openaiPrice(0.2, 1.25, 0.02), OPENAI, `${OPENAI_ROW}: gpt-5.4-nano`),
  entry(["openai:gpt-5.2"], openaiPrice(1.75, 14, 0.175), OPENAI, `${OPENAI_ROW}: gpt-5.2`),
  entry(["openai:gpt-5.1"], openaiPrice(1.25, 10, 0.125), OPENAI, `${OPENAI_ROW}: gpt-5.1`),
  entry(["openai:gpt-5"], openaiPrice(1.25, 10, 0.125), OPENAI, `${OPENAI_ROW}: gpt-5`),
  entry(["openai:gpt-5-mini"], openaiPrice(0.25, 2, 0.025), OPENAI, `${OPENAI_ROW}: gpt-5-mini`),
  entry(["openai:gpt-5-nano"], openaiPrice(0.05, 0.4, 0.005), OPENAI, `${OPENAI_ROW}: gpt-5-nano`),
  entry(["openai:gpt-4.1"], openaiPrice(2, 8, 0.5), OPENAI, `${OPENAI_ROW}: gpt-4.1`),
  entry(["openai:gpt-4.1-mini"], openaiPrice(0.4, 1.6, 0.1), OPENAI, `${OPENAI_ROW}: gpt-4.1-mini`),
  entry(["openai:gpt-4.1-nano"], openaiPrice(0.1, 0.4, 0.025), OPENAI, `${OPENAI_ROW}: gpt-4.1-nano`),
  entry(["openai:gpt-4o"], openaiPrice(2.5, 10, 1.25), OPENAI, `${OPENAI_ROW}: gpt-4o`),
  entry(["openai:gpt-4o-mini"], openaiPrice(0.15, 0.6, 0.075), OPENAI, `${OPENAI_ROW}: gpt-4o-mini`),
  entry(["openai:o3"], openaiPrice(2, 8, 0.5), OPENAI, `${OPENAI_ROW}: o3`),
  entry(["openai:o3-mini"], openaiPrice(1.1, 4.4, 0.55), OPENAI, `${OPENAI_ROW}: o3-mini`),
  entry(["openai:o4-mini"], openaiPrice(1.1, 4.4, 0.275), OPENAI, `${OPENAI_ROW}: o4-mini`),
  // Google Gemini API
  entry(["google:gemini-2.5-flash", "gemini:gemini-2.5-flash"],
    { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5, cacheReadPerMillionUsd: 0.03 },
    GEMINI_API, "Gemini 2.5 Flash, Standard, Paid Tier (input and context caching: text / image / video; output)"),
  entry(["google:gemini-2.5-flash-lite", "gemini:gemini-2.5-flash-lite"],
    { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4, cacheReadPerMillionUsd: 0.01 },
    GEMINI_API, "Gemini 2.5 Flash-Lite, Standard, Paid Tier (input and context caching: text / image / video; output)"),
  entry(["google:gemini-2.5-pro", "gemini:gemini-2.5-pro"],
    { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10, cacheReadPerMillionUsd: 0.125 },
    GEMINI_API, "Gemini 2.5 Pro, Standard, Paid Tier (<= 200K input tokens; output)"),
  entry(["google:gemini-3-flash", "gemini:gemini-3-flash", "google:gemini-3-flash-preview", "gemini:gemini-3-flash-preview"],
    { inputPerMillionUsd: 0.5, outputPerMillionUsd: 3, cacheReadPerMillionUsd: 0.05 },
    GEMINI_API, "Gemini 3 Flash, Standard, Paid Tier (input and context caching: text / image / video; output)"),
  entry(["google:gemini-3-pro", "gemini:gemini-3-pro", "google:gemini-3-pro-preview", "gemini:gemini-3-pro-preview"],
    { inputPerMillionUsd: 2, outputPerMillionUsd: 12, cacheReadPerMillionUsd: 0.2 },
    GEMINI_API, "Gemini 3 Pro, Standard, Paid Tier (<= 200K input tokens; output)"),
  entry(["google:gemini-3.1-flash-lite", "gemini:gemini-3.1-flash-lite", "google:gemini-3.1-flash-lite-preview", "gemini:gemini-3.1-flash-lite-preview"],
    { inputPerMillionUsd: 0.25, outputPerMillionUsd: 1.5, cacheReadPerMillionUsd: 0.025 },
    GEMINI_API, "Gemini 3.1 Flash-Lite, Standard, Paid Tier (input and context caching: text / image / video; output)"),
  entry(["google:gemini-3.1-pro-preview", "gemini:gemini-3.1-pro-preview"],
    { inputPerMillionUsd: 2, outputPerMillionUsd: 12, cacheReadPerMillionUsd: 0.2 },
    GEMINI_API, "Gemini 3.1 Pro, Standard, Paid Tier (<= 200K input tokens; output)"),
  entry(["google:gemini-4", "gemini:gemini-4", "google:gemini-4-pro", "gemini:gemini-4-pro"],
    { inputPerMillionUsd: 2, outputPerMillionUsd: 12, cacheReadPerMillionUsd: 0.2 },
    GEMINI_API, "Gemini 4, Standard, Paid Tier (<= 200K input tokens; output)"),
  entry(["google:gemini-3.5-flash-lite", "gemini:gemini-3.5-flash-lite"],
    { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5, cacheReadPerMillionUsd: 0.03 },
    { vendor: "Google AI for Developers", url: "https://aistudio.google.com/docs/pricing.md", accessed: "2026-12-18" },
    "Gemini 3.5 Flash-Lite, Standard, Paid Tier (input: text / image / video / audio; output; context caching)"),
  // DeepSeek
  // deepseek-flash bills half these rates off-peak; the list carries the peak (weekday) rates, the higher of the two.
  entry(["deepseek:deepseek-flash"], openaiPrice(0.3, 1.2, 0.006),
    { vendor: "DeepSeek", url: "https://api-docs.deepseek.com/quick_start/pricing.md", accessed: "2026-12-15" },
    "PRICING, PEAK: 1M INPUT TOKENS (CACHE MISS), 1M OUTPUT TOKENS, 1M INPUT TOKENS (CACHE HIT): deepseek-flash"),
  entry(["deepseek:deepseek-chat"], openaiPrice(0.28, 0.42, 0.028), DEEPSEEK, `${DEEPSEEK_ROW}: deepseek-chat`),
  entry(["deepseek:deepseek-reasoner"], openaiPrice(0.28, 0.42, 0.028), DEEPSEEK, `${DEEPSEEK_ROW}: deepseek-reasoner`),
  // OpenRouter mainstream models (0% markup pass-through vendor list rates)
  entry(["openrouter:openai/gpt-6.3-astra"],
    { inputPerMillionUsd: 8, outputPerMillionUsd: 40, cacheReadPerMillionUsd: 0.4, cacheWritePerMillionUsd: 10 },
    { vendor: "OpenRouter", url: "https://openrouter.ai/openai/gpt-6.3-astra", accessed: "2026-12-15" },
    "How much does GPT-6.3 Astra cost? (input, output, Cache Read, Cache Write; below 272,000 prompt tokens)"),
  entry(["openrouter:openai/gpt-6.2-astra", "openrouter:openai/gpt-6.2"], gpt6Price(8, 40, 0.4, 10),
    { vendor: "OpenRouter", url: "https://openrouter.ai/openai/gpt-6.2-astra", accessed: "2026-12-23" },
    "How much does GPT-6.2 Astra cost? (input, output, Cache Read, Cache Write; below 272,000 prompt tokens)"),
  entry(["openrouter:openai/gpt-6.1-terra"], gpt6Price(1, 5, 0.05, 1.25),
    { vendor: "OpenRouter", url: "https://openrouter.ai/openai/gpt-6.1-terra", accessed: "2026-12-23" },
    "How much does GPT-6.1 Terra cost? (input, output, Cache Read, Cache Write; below 272,000 prompt tokens)"),
  entry(["openrouter:openai/gpt-6-luna"], gpt6Price(0.1, 0.5, 0.01, 0.125),
    { vendor: "OpenRouter", url: "https://openrouter.ai/openai/gpt-6-luna", accessed: "2026-12-23" },
    "How much does GPT-6 Luna cost? (input, output, Cache Read, Cache Write; below 272,000 prompt tokens)"),
  entry(["openrouter:openai/gpt-5.4"], openaiPrice(2.5, 15, 0.25), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-5.4`),
  entry(["openrouter:openai/gpt-5.4-mini"], openaiPrice(0.75, 4.5, 0.075), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-5.4-mini`),
  entry(["openrouter:openai/gpt-5.4-nano"], openaiPrice(0.2, 1.25, 0.02), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-5.4-nano`),
  entry(["openrouter:openai/gpt-5.2"], openaiPrice(1.75, 14, 0.175), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-5.2`),
  entry(["openrouter:openai/gpt-5.1"], openaiPrice(1.25, 10, 0.125), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-5.1`),
  entry(["openrouter:openai/gpt-5"], openaiPrice(1.25, 10, 0.125), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-5`),
  entry(["openrouter:openai/gpt-5-mini"], openaiPrice(0.25, 2, 0.025), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-5-mini`),
  entry(["openrouter:openai/gpt-5-nano"], openaiPrice(0.05, 0.4, 0.005), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-5-nano`),
  entry(["openrouter:openai/gpt-4.1"], openaiPrice(2, 8, 0.5), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-4.1`),
  entry(["openrouter:openai/gpt-4.1-mini"], openaiPrice(0.4, 1.6, 0.1), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-4.1-mini`),
  entry(["openrouter:openai/gpt-4.1-nano"], openaiPrice(0.1, 0.4, 0.025), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-4.1-nano`),
  entry(["openrouter:openai/gpt-4o"], openaiPrice(2.5, 10, 1.25), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-4o`),
  entry(["openrouter:openai/gpt-4o-mini"], openaiPrice(0.15, 0.6, 0.075), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/gpt-4o-mini`),
  entry(["openrouter:openai/o3"], openaiPrice(2, 8, 0.5), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/o3`),
  entry(["openrouter:openai/o3-mini"], openaiPrice(1.1, 4.4, 0.55), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/o3-mini`),
  entry(["openrouter:openai/o4-mini"], openaiPrice(1.1, 4.4, 0.275), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: openai/o4-mini`),
  entry(["openrouter:anthropic/claude-opus-5.5", "openrouter:anthropic/claude-opus-5-5"],
    openaiPrice(4, 20, 0.2), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: anthropic/claude-opus-5.5`),
  entry(["openrouter:anthropic/claude-sonnet-5.5", "openrouter:anthropic/claude-sonnet-5-5"],
    openaiPrice(2, 10, 0.1), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: anthropic/claude-sonnet-5.5`),
  entry(["openrouter:anthropic/claude-opus-4.6", "openrouter:anthropic/claude-opus-4-6"],
    openaiPrice(5, 25, 0.5), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: anthropic/claude-opus-4.6`),
  entry(["openrouter:anthropic/claude-opus-4.5", "openrouter:anthropic/claude-opus-4-5"],
    openaiPrice(5, 25, 0.5), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: anthropic/claude-opus-4.5`),
  entry(["openrouter:anthropic/claude-sonnet-4.6", "openrouter:anthropic/claude-sonnet-4-6"],
    openaiPrice(3, 15, 0.3), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: anthropic/claude-sonnet-4.6`),
  entry(["openrouter:anthropic/claude-sonnet-4.5", "openrouter:anthropic/claude-sonnet-4-5"],
    openaiPrice(3, 15, 0.3), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: anthropic/claude-sonnet-4.5`),
  entry(["openrouter:anthropic/claude-sonnet-4"],
    openaiPrice(3, 15, 0.3), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: anthropic/claude-sonnet-4`),
  entry(["openrouter:anthropic/claude-haiku-4.5", "openrouter:anthropic/claude-haiku-4-5"],
    openaiPrice(1, 5, 0.1), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: anthropic/claude-haiku-4.5`),
  entry(["openrouter:google/gemini-2.5-flash"],
    openRouterGeminiPrice(0.3, 2.5, 0.03, 0.08333), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: google/gemini-2.5-flash`), // cache write: an estimate, OpenRouter's model list has no such id
  entry(["openrouter:google/gemini-2.5-flash-lite"],
    openRouterGeminiPrice(0.1, 0.4, 0.01, 0.08333), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: google/gemini-2.5-flash-lite`),
  entry(["openrouter:google/gemini-2.5-pro"],
    openRouterGeminiPrice(1.25, 10, 0.125, 0.375), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: google/gemini-2.5-pro`), // cache write: an estimate, OpenRouter's model list has no such id
  entry(["openrouter:google/gemini-3-flash", "openrouter:google/gemini-3-flash-preview"],
    openRouterGeminiPrice(0.5, 3, 0.05, 0.08333), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: google/gemini-3-flash`),
  entry(["openrouter:google/gemini-3-pro", "openrouter:google/gemini-3-pro-preview"],
    openRouterGeminiPrice(2, 12, 0.2, 0.375), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: google/gemini-3-pro`), // cache write: an estimate, OpenRouter's model list has no such id
  entry(["openrouter:google/gemini-4", "openrouter:google/gemini-4-pro"],
    openRouterGeminiPrice(2, 12, 0.2, 0.375), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: google/gemini-4`), // cache write: an estimate, OpenRouter's model list has no such id
  entry(["openrouter:deepseek/deepseek-chat"],
    openaiPrice(0.28, 0.42, 0.028), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: deepseek/deepseek-chat`),
  entry(["openrouter:deepseek/deepseek-reasoner"],
    openaiPrice(0.28, 0.42, 0.028), OPENROUTER_CATALOG, `${OPENROUTER_ROW}: deepseek/deepseek-reasoner`)
]);

const VERTEX_REGIONAL_ID = /^(vertex:[^@\s]+)@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/i;

/**
 * The vendor list price for a provider id, from every entry of {@link OMEGA_MODEL_LIST_PRICES}, or
 * `undefined` when Omega carries none: an exact id, or a Vertex AI id ending `@<location>`, which takes
 * the model's `global` price for `@global` and its regional price for any other location. A regional id
 * is matched without regard to case, as `knownModelPrice` matches it. This is the lookup `omega chat`
 * prices its turns with; a spend budget with no `priceTable` knows only the `builtIn` prices.
 */
export function modelListPrice(providerId: string): OmegaModelPrice | undefined {
  for (const listed of OMEGA_MODEL_LIST_PRICES) {
    if (listed.ids.includes(providerId) && !providerId.endsWith(`@${VERTEX_REGION_PLACEHOLDER}`)) return listed.price;
  }
  const regional = VERTEX_REGIONAL_ID.exec(providerId);
  if (regional === null) return undefined;
  const base = regional[1]!.toLowerCase();
  const wanted = regional[2]!.toLowerCase() === "global" ? [base, `${base}@global`] : [`${base}@${VERTEX_REGION_PLACEHOLDER}`];
  for (const listed of OMEGA_MODEL_LIST_PRICES) {
    if (listed.ids.some((id) => wanted.includes(id.toLowerCase()))) return listed.price;
  }
  return undefined;
}

// Declared last so the lines above keep their numbers (docs cite them).
/**
 * The cache-write rate of an `openrouter:anthropic/*` entry, which OpenRouter's catalog does not print: 1.25 times input.
 * OpenRouter's prompt-caching guide (https://openrouter.ai/docs/guides/best-practices/prompt-caching) says Anthropic
 * "Cache writes (5-minute TTL): charged at 1.25x the price of the original input pricing"; it is also Anthropic's own
 * 5-minute write rate, and `model-list-prices.test.ts` checks it against the rate Anthropic's page prints for the same
 * model. The OpenRouter Anthropic default marks requests with `{ type: "ephemeral" }` (the 5-minute cache), so a spend
 * budget reserves and settles its cache writes at this rate and `omega chat` prices them with it. Any other entry, or one
 * that carries its own write rate, gets none.
 */
function openRouterAnthropicCacheWrite(ids: readonly string[], price: OmegaModelPrice): Pick<OmegaModelPrice, "cacheWritePerMillionUsd"> {
  if (price.cacheWritePerMillionUsd !== undefined || !ids.every((id) => id.startsWith("openrouter:anthropic/"))) return {};
  return { cacheWritePerMillionUsd: price.inputPerMillionUsd * 1.25 };
}

/**
 * The price of an `openrouter:google/gemini*` entry. `cacheStorage` is what five minutes of cache storage costs per
 * million tokens, which OpenRouter's model list prints as the model's cache-write price. A write also costs the input
 * price: OpenRouter's prompt-caching guide (https://openrouter.ai/docs/guides/best-practices/prompt-caching) gives
 * "Cache write cost = Input token price + (Cache storage price × (5 minutes / 60 minutes))". For an id that
 * list does not have, the write rate is an estimate: it takes the highest storage price listed for that kind of model (Flash or Pro).
 * `OPENROUTER_GEMINI_CACHE_STORAGE` in model-list-prices.fixture.ts records which is which, and the test derives every rate.
 */
function openRouterGeminiPrice(input: number, output: number, cachedInput: number, cacheStorage: number): OmegaModelPrice {
  return { ...openaiPrice(input, output, cachedInput), cacheWritePerMillionUsd: Number((input + cacheStorage).toFixed(5)) };
}

/** What decides the rate of one call, beside its model. */
export interface OmegaModelPricedCall {
  /** The service tier that served the call, else the one it asked for. Only OpenAI's own models (`openai:`) are priced by it. */
  readonly serviceTier?: string | undefined;
  /** The input tokens of this one call, cached ones included. Never the sum of several calls. */
  readonly inputTokens?: number | undefined;
}

/** The other rates a vendor's page prints for a model: above 272,000 input tokens, on the Fast tier, and both. */
interface CallRates {
  readonly long?: OmegaModelPrice;
  readonly fast?: OmegaModelPrice;
  readonly fastLong?: OmegaModelPrice;
}

/** Above this many input tokens OpenAI charges the long-context rates for the whole request, output included. */
const LONG_PROMPT_TOKENS = 272_000;

/**
 * Read on 2026-12-23 (UTC) from OpenAI's "Standard pricing data" (long context) and "Fast pricing data" tables, and from
 * the price OpenRouter's model pages print from 272,000 prompt tokens. OpenAI calls the `priority` tier Fast since
 * 2026-07-30. `model-list-prices.test.ts` compares every rate with the tables quoted in `model-list-prices.fixture.ts`.
 */
export const OMEGA_MODEL_CALL_RATES: Readonly<Record<string, CallRates>> = Object.freeze({
  "openai:gpt-6.3-astra": { long: gpt6Price(16, 60, 0.8, 20), fast: gpt6Price(16, 80, 0.8, 20), fastLong: gpt6Price(32, 120, 1.6, 40) },
  "openai:gpt-6.2-astra": { long: gpt6Price(16, 60, 0.8, 20), fast: gpt6Price(16, 80, 0.8, 20), fastLong: gpt6Price(32, 120, 1.6, 40) },
  "openai:gpt-6.1-terra": { long: gpt6Price(2, 7.5, 0.1, 2.5), fast: gpt6Price(2, 10, 0.1, 2.5), fastLong: gpt6Price(4, 15, 0.2, 5) },
  "openai:gpt-6-luna": { long: gpt6Price(0.2, 0.75, 0.02, 0.25), fast: gpt6Price(0.2, 1, 0.02, 0.25), fastLong: gpt6Price(0.4, 1.5, 0.04, 0.5) },
  "openai:gpt-5.4": { long: openaiPrice(5, 22.5, 0.5), fast: openaiPrice(5, 30, 0.5) },
  "openai:gpt-5.4-mini": { fast: openaiPrice(1.5, 9, 0.15) },
  "openai:gpt-5.2": { fast: openaiPrice(3.5, 28, 0.35) },
  "openai:gpt-5.1": { fast: openaiPrice(2.5, 20, 0.25) },
  "openai:gpt-4.1": { fast: openaiPrice(3.5, 14, 0.875) },
  "openai:gpt-4.1-mini": { fast: openaiPrice(0.7, 2.8, 0.175) },
  "openai:gpt-4o": { fast: openaiPrice(4.25, 17, 2.125) },
  "openai:gpt-4o-mini": { fast: openaiPrice(0.25, 1, 0.125) },
  "openrouter:openai/gpt-6.3-astra": { long: gpt6Price(16, 60, 0.8, 20) },
  "openrouter:openai/gpt-6.2-astra": { long: gpt6Price(16, 60, 0.8, 20) },
  "openrouter:openai/gpt-6.1-terra": { long: gpt6Price(2, 7.5, 0.1, 2.5) },
  "openrouter:openai/gpt-6-luna": { long: gpt6Price(0.2, 0.75, 0.02, 0.25) },
  "openrouter:openai/gpt-5.4": { long: openaiPrice(5, 22.5, 0.5) }
});

/** `rate` of each token class of two prices; a class neither names stays charged at the input rate. */
function combinePrices(a: OmegaModelPrice, b: OmegaModelPrice, rate: (a: number, b: number) => number): OmegaModelPrice {
  const cached = (field: "cacheReadPerMillionUsd" | "cacheWritePerMillionUsd"): Partial<OmegaModelPrice> =>
    a[field] === undefined && b[field] === undefined ? {} : { [field]: rate(a[field] ?? a.inputPerMillionUsd, b[field] ?? b.inputPerMillionUsd) };
  return Object.freeze({
    inputPerMillionUsd: rate(a.inputPerMillionUsd, b.inputPerMillionUsd), outputPerMillionUsd: rate(a.outputPerMillionUsd, b.outputPerMillionUsd),
    ...cached("cacheReadPerMillionUsd"), ...cached("cacheWritePerMillionUsd")
  });
}

/** Every rate of a listed OpenAI model, by its list price. A gap takes the dearer guess, so that a budget never counts too little. */
const callRatesByPrice: ReadonlyMap<OmegaModelPrice, Required<CallRates>> = new Map(
  OMEGA_MODEL_LIST_PRICES.filter((listed) => /^(?:openai:|openrouter:openai\/)/.test(listed.ids[0]!)).map((listed) => {
    const rates: CallRates = OMEGA_MODEL_CALL_RATES[listed.ids[0]!] ?? {};
    const long = rates.long ?? listed.price;
    // OpenRouter serves its listed price: it has no Fast tier to read. No Fast price on OpenAI's page: twice the standard one.
    const fast = listed.ids[0]!.startsWith("openrouter:") ? listed.price : rates.fast ?? combinePrices(listed.price, listed.price, (a, b) => a + b);
    return [listed.price, { long, fast, fastLong: rates.fastLong ?? combinePrices(fast, long, Math.max) }] as const;
  })
);

/** Tiers billed at the standard rate or below it. `scale` is capacity paid for in advance. */
const STANDARD_TIERS: ReadonlySet<string | undefined> = new Set([undefined, "default", "standard", "flex", "batch", "scale"]);

/**
 * The price of ONE call of the model whose list price is `price` (the object {@link modelListPrice} gives): the Fast rate
 * when its service tier is `priority` or `fast`, the long-prompt rate above 272,000 input tokens, or both. A tier with an
 * unknown name counts as Fast. A model with no published Fast rate counts twice its standard one. Any other vendor's price,
 * and a price that is not from the list, comes back unchanged.
 */
export function modelCallPrice(price: OmegaModelPrice, call: OmegaModelPricedCall): OmegaModelPrice {
  const rates = callRatesByPrice.get(price);
  if (rates === undefined) return price;
  const long = (call.inputTokens ?? 0) > LONG_PROMPT_TOKENS;
  if (STANDARD_TIERS.has(call.serviceTier)) return long ? rates.long : price;
  return long ? rates.fastLong : rates.fast;
}
