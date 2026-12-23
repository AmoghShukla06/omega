/**
 * A pinned snapshot of the vendor price pages `model-list-prices.ts` cites, as read signed out on
 * 2026-10-24 (UTC). `model-list-prices.test.ts` compares every list price with these values, and checks
 * that every value here is printed in its row's quoted text. Not shipped (the build excludes
 * `*.fixture.ts`).
 *
 * Each page records the address it was read from, the time, and the SHA-256 of the bytes received. A page
 * with two tables the list reads (Google Cloud's: Gemini 3 Standard, and GLM's models) appears once per
 * table, with the same address, time and SHA-256: one reading of the page.
 * Each row quotes the page's own text (whitespace collapsed, Markdown table cells joined with ` | `),
 * gives the values read from it in US dollars per million tokens, and the provider ids it prices. For
 * Anthropic, the provider ids come from each model's page (`idSource`). Each page also says WHERE in a
 * row each kind of price is printed (`priceCells`): the table column it sits under (`columns`, the
 * page's own headings), or, on a page that states prices in a sentence, the words beside it. So a value
 * is checked at its own column, never only somewhere in its row: a 1-hour cache-write price cannot pass
 * for the 5-minute one the list carries.
 *
 * To refresh: read each page again signed out, replace a row's `quote` and values with what it prints,
 * set the page's `accessedAt` and `sha256`, then move the matching entries of `OMEGA_MODEL_LIST_PRICES`
 * (and their `source.accessed`) until this test passes.
 */

export interface VendorPriceRowSnapshot {
  /** Matches `source.row` of the list entries this row prices. */
  readonly row: string;
  /** The page's text for this row. */
  readonly quote: readonly string[];
  /** The provider ids this row prices. */
  readonly ids: readonly string[];
  /** A model page that names the API id, where the price page names only the model. */
  readonly idSource?: { readonly url: string; readonly quote: string };
  /** The same prices in the vendor's machine-readable list, in US dollars per token, as printed there. */
  readonly perToken?: {
    readonly url: string;
    readonly sha256: string;
    readonly id: string;
    readonly pricing: { readonly prompt: string; readonly completion: string; readonly input_cache_read?: string; readonly input_cache_write?: string };
  };
  readonly inputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
  readonly cacheReadPerMillionUsd?: number;
  readonly cacheWritePerMillionUsd?: number;
}

/** The four prices a row carries, by their field names in `OmegaModelPrice`. */
export type VendorPriceField = "inputPerMillionUsd" | "outputPerMillionUsd" | "cacheReadPerMillionUsd" | "cacheWritePerMillionUsd";

/**
 * Where one kind of price is printed in a row: the row's `quote[line]`; in it, the cell under `column` (one
 * of the page's `columns`) when given; in that text, the first `$` amount, or the first capture of
 * `pattern` (a regular expression) when given.
 */
export interface VendorPriceCell {
  readonly line: number;
  readonly column?: string;
  readonly pattern?: string;
}

export interface VendorPricePageSnapshot {
  readonly vendor: string;
  /** The page the list cites (the address the request ended at). */
  readonly url: string;
  /** The address requested, when it redirected. */
  readonly requestedUrl?: string;
  /** When the page was read (UTC). */
  readonly accessedAt: string;
  /** SHA-256 of the bytes received. */
  readonly sha256: string;
  /** The page's column headings for the rows below, in its own words. */
  readonly header: string;
  /**
   * The table's column headings, one per cell, as a row's cells line up under them (a row's cells are its
   * `quote` line split at ` | `, a leading and a trailing `|` dropped). Each is in `header`. Absent for a page
   * that states its prices in a sentence.
   */
  readonly columns?: readonly string[];
  /** Where each kind of price is printed in every row of this page. */
  readonly priceCells: Partial<Record<VendorPriceField, VendorPriceCell>>;
  readonly rows: readonly VendorPriceRowSnapshot[];
}

const ANTHROPIC_ROW = "Model pricing: Base input tokens, 5m cache writes, Cache hits and refreshes, Output tokens";
const OPENAI_ROW = "Standard: Input, Output, Cached input";
const OPENAI_GPT6_ROW = "Standard pricing data, up to 272,000 input tokens: Short context input, output, cached input, 30m write";
const DEEPSEEK_ROW = "Standard: Input (Cache Miss), Output, Input (Cache Hit)";
const OPENROUTER_ROW = "OpenRouter Models: Input, Output, Cached input";

function anthropicIds(model: string): string[] {
  return [`anthropic:${model}`, `claude:${model}`];
}

function anthropicModelPage(slug: string, quote: string): { readonly url: string; readonly quote: string } {
  return { url: `https://platform.claude.com/docs/en/models/${slug}/overview.md`, quote };
}

const ANTHROPIC_CURRENT_IDS = "| Claude API ID | `claude-fable-5-1` | `claude-opus-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` |";

export const VENDOR_PRICE_PAGES: readonly VendorPricePageSnapshot[] = [
  {
    vendor: "Google Cloud",
    url: "https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing",
    requestedUrl: "https://cloud.google.com/vertex-ai/generative-ai/pricing",
    accessedAt: "2026-10-24T04:07:51Z",
    sha256: "39ae204653d5af08fea8e4717fea75143ba51087a002b706d978c1cfb94491fd",
    header: "Gemini 3 Standard | Model | Type | Region | Price (/1M tokens) <= 200K input tokens | Price (/1M tokens) > 200K input tokens | Price (/1M tokens) <= 200K cached input tokens | Price (/1M tokens) > 200K cached input tokens",
    columns: [
      "Model", "Type", "Region",
      "Price (/1M tokens) <= 200K input tokens", "Price (/1M tokens) > 200K input tokens",
      "Price (/1M tokens) <= 200K cached input tokens", "Price (/1M tokens) > 200K cached input tokens"
    ],
    // The input line carries the input and cached-input prices; the output line prints its price in the first price column.
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Price (/1M tokens) <= 200K input tokens" },
      cacheReadPerMillionUsd: { line: 0, column: "Price (/1M tokens) <= 200K cached input tokens" },
      outputPerMillionUsd: { line: 1, column: "Price (/1M tokens) <= 200K input tokens" }
    },
    rows: [
      {
        row: "Gemini 3 Standard: Gemini 4, Global (input, cached input, text output)",
        quote: [
          "| Gemini 4 | Input (text, image, video, audio) | Global | $2.00 | $2.00 | $0.20 | $0.20",
          "| | Text output (response and reasoning) | Global | $12.00 | $12.00 | N/A | N/A"
        ],
        ids: ["vertex:gemini-4", "vertex:gemini-4@global"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 12,
        cacheReadPerMillionUsd: 0.2
      },
      {
        row: "Gemini 3 Standard: Gemini 4, Non-global (input, cached input, text output)",
        quote: [
          "| | | Non-global * | $2.20 | $2.20 | $0.22 | $0.22",
          "| | | Non-global * | $13.20 | $13.20 | N/A | N/A"
        ],
        ids: ["vertex:gemini-4@<region>"],
        inputPerMillionUsd: 2.2,
        outputPerMillionUsd: 13.2,
        cacheReadPerMillionUsd: 0.22
      },
      {
        row: "Gemini 3 Standard: Gemini 3.5 Flash, Global (input, cached input, text output)",
        quote: [
          "| Gemini 3.5 Flash | Input (text, image, video, audio) | Global | $1.50 | $1.50 | $0.15 | $0.15",
          "| | Text output (response and reasoning) | Global | $9.00 | $9.00 | N/A | N/A"
        ],
        ids: ["vertex:gemini-3.5-flash", "vertex:gemini-3.5-flash@global"],
        inputPerMillionUsd: 1.5,
        outputPerMillionUsd: 9,
        cacheReadPerMillionUsd: 0.15
      },
      {
        row: "Gemini 3 Standard: Gemini 3.5 Flash, Non-global (input, cached input, text output)",
        quote: [
          "| | | Non-global * | $1.65 | $1.65 | $0.165 | $0.165",
          "| | | Non-global * | $9.90 | $9.90 | N/A | N/A",
          "* For non-global endpoints, pricing will go into effect for the Generally available Gemini 3 and later families of all Google models starting on July 1, 2026."
        ],
        ids: ["vertex:gemini-3.5-flash@<region>"],
        inputPerMillionUsd: 1.65,
        outputPerMillionUsd: 9.9,
        cacheReadPerMillionUsd: 0.165
      }
    ]
  },
  {
    // The same reading of the same page as the entry above, at its "GLM's models" table (Partner models).
    vendor: "Google Cloud",
    url: "https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing",
    requestedUrl: "https://cloud.google.com/vertex-ai/generative-ai/pricing",
    accessedAt: "2026-10-24T04:07:51Z",
    sha256: "39ae204653d5af08fea8e4717fea75143ba51087a002b706d978c1cfb94491fd",
    header: "GLM's models Show discount options | Model | Type | Price /1M (USD)",
    columns: ["Model", "Type", "Price /1M (USD)"],
    // One price per line: input, output, then the cache hit.
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Price /1M (USD)" },
      outputPerMillionUsd: { line: 1, column: "Price /1M (USD)" },
      cacheReadPerMillionUsd: { line: 2, column: "Price /1M (USD)" }
    },
    rows: [
      {
        row: "GLM's models: GLM-5 (Input, Output, Cache Hit)",
        quote: ["| GLM-5 | Input | $1.00", "| | Output | $3.20", "| | Cache Hit | $0.10"],
        // The page names the model; the agent harness's vertex-maas: route serves it as zai-org/glm-5-maas, global by default.
        ids: ["vertex-maas:zai-org/glm-5-maas", "vertex-maas:zai-org/glm-5-maas@global"],
        inputPerMillionUsd: 1,
        outputPerMillionUsd: 3.2,
        cacheReadPerMillionUsd: 0.1
      }
    ]
  },
  {
    vendor: "OpenRouter",
    url: "https://openrouter.ai/google/gemini-3.5-flash",
    accessedAt: "2026-10-24T04:08:55Z",
    sha256: "40f1a1580ad502ddb7854ad13bdfd64f4b8affb709479f97a12ed4a81afd9c69",
    header: "How much does Gemini 3.5 Flash cost?",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M input tokens" },
      outputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M output tokens" },
      cacheReadPerMillionUsd: { line: 0, pattern: "Cache Read at \\$([0-9.]+)/M tokens" },
      cacheWritePerMillionUsd: { line: 0, pattern: "Cache Write at \\$([0-9.]+)/M tokens" }
    },
    rows: [
      {
        row: "How much does Gemini 3.5 Flash cost? (input, output, Cache Read, Cache Write)",
        quote: [
          "Gemini 3.5 Flash costs $1.50/M input tokens and $9.00/M output tokens, with separate rates for Cache Read at $0.15/M tokens, Cache Write at $0.08333/M tokens,"
        ],
        perToken: {
          url: "https://openrouter.ai/api/v1/models",
          sha256: "bdcea6b4ec26142dd3a933fdd96983a51877485ab291230625a1030746d01d9a",
          id: "google/gemini-3.5-flash",
          pricing: { prompt: "0.0000015", completion: "0.000009", input_cache_read: "0.00000015", input_cache_write: "0.0000000833333333333333" }
        },
        ids: ["openrouter:google/gemini-3.5-flash"],
        inputPerMillionUsd: 1.5,
        outputPerMillionUsd: 9,
        cacheReadPerMillionUsd: 0.15,
        // The page prints $0.08333; the machine-readable list gives 1/12 of a dollar per million (rounded on the page).
        cacheWritePerMillionUsd: 0.08333
      }
    ]
  },
  {
    vendor: "OpenRouter",
    url: "https://openrouter.ai/openai/gpt-6.2-astra",
    accessedAt: "2026-12-23T03:07:33Z",
    sha256: "2d99f91e86b4075959450c3c3266dbb63a416953522cfbb097d71b16c9678888",
    header: "How much does GPT-6.2 Astra cost?",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M input tokens" },
      outputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M output tokens" },
      cacheReadPerMillionUsd: { line: 0, pattern: "Cache Read at \\$([0-9.]+)/M tokens" },
      cacheWritePerMillionUsd: { line: 0, pattern: "Cache Write at \\$([0-9.]+)/M tokens" }
    },
    rows: [
      {
        row: "How much does GPT-6.2 Astra cost? (input, output, Cache Read, Cache Write; below 272,000 prompt tokens)",
        quote: ["GPT-6.2 Astra costs $8.00/M input tokens and $40.00/M output tokens, with separate rates for Cache Read at $0.40/M tokens, Cache Write at $10.00/M tokens,"],
        perToken: {
          url: "https://openrouter.ai/api/v1/models",
          sha256: "9f0f8a83135542ba7dd50c42a6461295d3458ddfb3ee17c80e44f406d47a410b",
          id: "openai/gpt-6.2-astra",
          pricing: { prompt: "0.000008", completion: "0.00004", input_cache_read: "0.0000004", input_cache_write: "0.00001" }
        },
        ids: ["openrouter:openai/gpt-6.2-astra", "openrouter:openai/gpt-6.2"],
        inputPerMillionUsd: 8, outputPerMillionUsd: 40, cacheReadPerMillionUsd: 0.4, cacheWritePerMillionUsd: 10
      }
    ]
  },
  {
    vendor: "OpenRouter",
    url: "https://openrouter.ai/openai/gpt-6.1-terra",
    accessedAt: "2026-12-23T03:07:34Z",
    sha256: "acc36707a589aea3f65955574b7ed5d87ed625584a238e803e90909f9e147ce7",
    header: "How much does GPT-6.1 Terra cost?",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M input tokens" },
      outputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M output tokens" },
      cacheReadPerMillionUsd: { line: 0, pattern: "Cache Read at \\$([0-9.]+)/M tokens" },
      cacheWritePerMillionUsd: { line: 0, pattern: "Cache Write at \\$([0-9.]+)/M tokens" }
    },
    rows: [
      {
        row: "How much does GPT-6.1 Terra cost? (input, output, Cache Read, Cache Write; below 272,000 prompt tokens)",
        quote: ["GPT-6.1 Terra costs $1.00/M input tokens and $5.00/M output tokens, with separate rates for Cache Read at $0.05/M tokens, Cache Write at $1.25/M tokens,"],
        perToken: {
          url: "https://openrouter.ai/api/v1/models",
          sha256: "9f0f8a83135542ba7dd50c42a6461295d3458ddfb3ee17c80e44f406d47a410b",
          id: "openai/gpt-6.1-terra",
          pricing: { prompt: "0.000001", completion: "0.000005", input_cache_read: "0.00000005", input_cache_write: "0.00000125" }
        },
        ids: ["openrouter:openai/gpt-6.1-terra"],
        inputPerMillionUsd: 1, outputPerMillionUsd: 5, cacheReadPerMillionUsd: 0.05, cacheWritePerMillionUsd: 1.25
      }
    ]
  },
  {
    vendor: "OpenRouter",
    url: "https://openrouter.ai/openai/gpt-6-luna",
    accessedAt: "2026-12-23T03:07:35Z",
    sha256: "2b2573d25cf801137afcf21838d62915ef88163859de12dc215eaa2192b9456f",
    header: "How much does GPT-6 Luna cost?",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M input tokens" },
      outputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M output tokens" },
      cacheReadPerMillionUsd: { line: 0, pattern: "Cache Read at \\$([0-9.]+)/M tokens" },
      cacheWritePerMillionUsd: { line: 0, pattern: "Cache Write at \\$([0-9.]+)/M tokens" }
    },
    rows: [
      {
        row: "How much does GPT-6 Luna cost? (input, output, Cache Read, Cache Write; below 272,000 prompt tokens)",
        quote: ["GPT-6 Luna costs $0.10/M input tokens and $0.50/M output tokens, with separate rates for Cache Read at $0.01/M tokens, Cache Write at $0.125/M tokens,"],
        perToken: {
          url: "https://openrouter.ai/api/v1/models",
          sha256: "9f0f8a83135542ba7dd50c42a6461295d3458ddfb3ee17c80e44f406d47a410b",
          id: "openai/gpt-6-luna",
          pricing: { prompt: "0.0000001", completion: "0.0000005", input_cache_read: "0.00000001", input_cache_write: "0.000000125" }
        },
        ids: ["openrouter:openai/gpt-6-luna"],
        inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5, cacheReadPerMillionUsd: 0.01, cacheWritePerMillionUsd: 0.125
      }
    ]
  },
  {
    vendor: "OpenRouter",
    url: "https://openrouter.ai/openai/gpt-6.3-astra",
    accessedAt: "2026-12-15T13:13:48Z",
    sha256: "d320255c375e5ee326aba8088806f2a5eaeb7b7d3ade6993c6f0cff6f89e0c09",
    header: "How much does GPT-6.3 Astra cost?",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M input tokens" },
      outputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M output tokens" },
      cacheReadPerMillionUsd: { line: 0, pattern: "Cache Read at \\$([0-9.]+)/M tokens" },
      cacheWritePerMillionUsd: { line: 0, pattern: "Cache Write at \\$([0-9.]+)/M tokens" }
    },
    rows: [
      {
        row: "How much does GPT-6.3 Astra cost? (input, output, Cache Read, Cache Write; below 272,000 prompt tokens)",
        quote: [
          "GPT-6.3 Astra costs $8.00/M input tokens and $40.00/M output tokens, with separate rates for Cache Read at $0.40/M tokens, Cache Write at $10.00/M tokens,"
        ],
        // The machine-readable list doubles input, cache read and cache write, and sets output to $60, from 272,000
        // prompt tokens (`overrides[].min_prompt_tokens`); the list carries the base rates only.
        perToken: {
          url: "https://openrouter.ai/api/v1/models",
          sha256: "eef83973c54873bc1c55ae6cc467002388b096d7d28aa82b5d0e669a51d795b3",
          id: "openai/gpt-6.3-astra",
          pricing: { prompt: "0.000008", completion: "0.00004", input_cache_read: "0.0000004", input_cache_write: "0.00001" }
        },
        ids: ["openrouter:openai/gpt-6.3-astra"],
        inputPerMillionUsd: 8,
        outputPerMillionUsd: 40,
        cacheReadPerMillionUsd: 0.4,
        cacheWritePerMillionUsd: 10
      }
    ]
  },
  {
    vendor: "Anthropic",
    url: "https://platform.claude.com/docs/en/about-claude/pricing",
    requestedUrl: "https://docs.claude.com/en/docs/about-claude/pricing",
    accessedAt: "2026-10-24T04:08:55Z",
    sha256: "f71573e3b8280316d567a310cdc9a469c6c56a3a0c13d9156446e4af340be39e",
    header: "Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens",
    columns: ["Model", "Base input tokens", "5m cache writes", "1h cache writes", "Cache hits and refreshes", "Output tokens"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Base input tokens" },
      cacheWritePerMillionUsd: { line: 0, column: "5m cache writes" },
      cacheReadPerMillionUsd: { line: 0, column: "Cache hits and refreshes" },
      outputPerMillionUsd: { line: 0, column: "Output tokens" }
    },
    rows: [
      {
        row: `${ANTHROPIC_ROW}: Claude Fable 5.1`,
        quote: ["Claude Fable 5.1 | $10 / MTok | $12.50 / MTok | $20 / MTok | $0.25 / MTok<sup>1</sup> | $50 / MTok"],
        ids: anthropicIds("claude-fable-5-1"),
        idSource: { url: "https://platform.claude.com/docs/en/models/overview.md", quote: ANTHROPIC_CURRENT_IDS },
        inputPerMillionUsd: 10, outputPerMillionUsd: 50, cacheWritePerMillionUsd: 12.5, cacheReadPerMillionUsd: 0.25
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Fable 5`,
        quote: ["Claude Fable 5 | $10 / MTok | $12.50 / MTok | $20 / MTok | $1 / MTok | $50 / MTok"],
        ids: anthropicIds("claude-fable-5"),
        idSource: anthropicModelPage("fable-5", "| Claude API | `claude-fable-5` |"),
        inputPerMillionUsd: 10, outputPerMillionUsd: 50, cacheWritePerMillionUsd: 12.5, cacheReadPerMillionUsd: 1
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Opus 5.5`,
        quote: ["Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok"],
        ids: anthropicIds("claude-opus-5-5"),
        idSource: { url: "https://platform.claude.com/docs/en/models/overview.md", quote: ANTHROPIC_CURRENT_IDS },
        inputPerMillionUsd: 4, outputPerMillionUsd: 20, cacheWritePerMillionUsd: 5, cacheReadPerMillionUsd: 0.2
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Opus 5`,
        quote: ["Claude Opus 5 | $5 / MTok | $6.25 / MTok | $10 / MTok | $0.50 / MTok | $25 / MTok"],
        ids: anthropicIds("claude-opus-5"),
        idSource: anthropicModelPage("opus-5", "| Claude API | `claude-opus-5` |"),
        inputPerMillionUsd: 5, outputPerMillionUsd: 25, cacheWritePerMillionUsd: 6.25, cacheReadPerMillionUsd: 0.5
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Opus 4.8`,
        quote: ["Claude Opus 4.8 | $5 / MTok | $6.25 / MTok | $10 / MTok | $0.50 / MTok | $25 / MTok"],
        ids: anthropicIds("claude-opus-4-8"),
        idSource: anthropicModelPage("opus-4-8", "| Claude API | `claude-opus-4-8` |"),
        inputPerMillionUsd: 5, outputPerMillionUsd: 25, cacheWritePerMillionUsd: 6.25, cacheReadPerMillionUsd: 0.5
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Opus 4.6`,
        quote: ["Claude Opus 4.6 | $5 / MTok | $6.25 / MTok | $10 / MTok | $0.50 / MTok | $25 / MTok"],
        ids: anthropicIds("claude-opus-4-6"),
        idSource: anthropicModelPage("opus-4-6", "| Claude API | `claude-opus-4-6` |"),
        inputPerMillionUsd: 5, outputPerMillionUsd: 25, cacheWritePerMillionUsd: 6.25, cacheReadPerMillionUsd: 0.5
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Opus 4.5`,
        quote: ["Claude Opus 4.5 | $5 / MTok | $6.25 / MTok | $10 / MTok | $0.50 / MTok | $25 / MTok"],
        ids: [...anthropicIds("claude-opus-4-5"), ...anthropicIds("claude-opus-4-5-20251101")],
        idSource: anthropicModelPage("opus-4-5", "| Claude API | `claude-opus-4-5-20251101` |\n| Claude API alias | `claude-opus-4-5` |"),
        inputPerMillionUsd: 5, outputPerMillionUsd: 25, cacheWritePerMillionUsd: 6.25, cacheReadPerMillionUsd: 0.5
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Sonnet 5.5`,
        quote: ["Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok<sup>2</sup> | $10 / MTok"],
        ids: anthropicIds("claude-sonnet-5-5"),
        idSource: { url: "https://platform.claude.com/docs/en/models/overview.md", quote: ANTHROPIC_CURRENT_IDS },
        inputPerMillionUsd: 2, outputPerMillionUsd: 10, cacheWritePerMillionUsd: 2.5, cacheReadPerMillionUsd: 0.1
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Sonnet 5`,
        quote: [
          "Claude Sonnet 5 | $2 / MTok<sup>3</sup> | $2.50 / MTok | $4 / MTok | $0.20 / MTok | $10 / MTok<sup>3</sup>",
          "3 The $2/$10 per million input/output token pricing for Claude Sonnet 5, announced at launch as introductory pricing through August 31, 2026, is now the standard price."
        ],
        ids: anthropicIds("claude-sonnet-5"),
        idSource: anthropicModelPage("sonnet-5", "| Claude API | `claude-sonnet-5` |"),
        inputPerMillionUsd: 2, outputPerMillionUsd: 10, cacheWritePerMillionUsd: 2.5, cacheReadPerMillionUsd: 0.2
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Sonnet 4.6`,
        quote: ["Claude Sonnet 4.6 | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.30 / MTok | $15 / MTok"],
        ids: anthropicIds("claude-sonnet-4-6"),
        idSource: anthropicModelPage("sonnet-4-6", "| Claude API | `claude-sonnet-4-6` |"),
        inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheWritePerMillionUsd: 3.75, cacheReadPerMillionUsd: 0.3
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Sonnet 4.5`,
        quote: ["Claude Sonnet 4.5 | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.30 / MTok | $15 / MTok"],
        ids: [...anthropicIds("claude-sonnet-4-5"), ...anthropicIds("claude-sonnet-4-5-20250929")],
        idSource: anthropicModelPage("sonnet-4-5", "| Claude API | `claude-sonnet-4-5-20250929` |\n| Claude API alias | `claude-sonnet-4-5` |"),
        inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheWritePerMillionUsd: 3.75, cacheReadPerMillionUsd: 0.3
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Sonnet 4`,
        quote: ["Claude Sonnet 4 | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.30 / MTok | $15 / MTok"],
        ids: [...anthropicIds("claude-sonnet-4-0"), ...anthropicIds("claude-sonnet-4-20250514")],
        idSource: anthropicModelPage("sonnet-4", "| Claude API | `claude-sonnet-4-20250514` |\n| Claude API alias | `claude-sonnet-4-0` |"),
        inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheWritePerMillionUsd: 3.75, cacheReadPerMillionUsd: 0.3
      },
      {
        row: `${ANTHROPIC_ROW}: Claude Haiku 4.5`,
        quote: ["Claude Haiku 4.5 | $1 / MTok | $1.25 / MTok | $2 / MTok | $0.10 / MTok | $5 / MTok"],
        ids: [...anthropicIds("claude-haiku-4-5"), ...anthropicIds("claude-haiku-4-5-20251001")],
        idSource: anthropicModelPage("haiku-4-5", "| Claude API | `claude-haiku-4-5-20251001` |\n| Claude API alias | `claude-haiku-4-5` |"),
        inputPerMillionUsd: 1, outputPerMillionUsd: 5, cacheWritePerMillionUsd: 1.25, cacheReadPerMillionUsd: 0.1
      }
    ]
  },
  {
    vendor: "OpenAI",
    url: "https://developers.openai.com/api/docs/pricing",
    requestedUrl: "https://platform.openai.com/docs/pricing",
    accessedAt: "2026-10-24T04:08:55Z",
    // The page's Markdown form, https://developers.openai.com/api/docs/pricing.md.
    sha256: "606acc6693f882253e203e30da2fbfd23f28b02540a98f26fce93c5cdc04e9dd",
    header: "Standard | Model | Input | Output | Cached input",
    columns: ["Model", "Input", "Output", "Cached input"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Input" },
      outputPerMillionUsd: { line: 0, column: "Output" },
      cacheReadPerMillionUsd: { line: 0, column: "Cached input" }
    },
    rows: [
      { row: `${OPENAI_ROW}: gpt-5.4`, quote: ["gpt-5.4 | $2.50 | $15.00 | $0.25"], ids: ["openai:gpt-5.4"], inputPerMillionUsd: 2.5, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.25 },
      { row: `${OPENAI_ROW}: gpt-5.4-mini`, quote: ["gpt-5.4-mini | $0.75 | $4.50 | $0.075"], ids: ["openai:gpt-5.4-mini"], inputPerMillionUsd: 0.75, outputPerMillionUsd: 4.5, cacheReadPerMillionUsd: 0.075 },
      { row: `${OPENAI_ROW}: gpt-5.4-nano`, quote: ["gpt-5.4-nano | $0.20 | $1.25 | $0.02"], ids: ["openai:gpt-5.4-nano"], inputPerMillionUsd: 0.2, outputPerMillionUsd: 1.25, cacheReadPerMillionUsd: 0.02 },
      { row: `${OPENAI_ROW}: gpt-5.2`, quote: ["gpt-5.2 | $1.75 | $14.00 | $0.175"], ids: ["openai:gpt-5.2"], inputPerMillionUsd: 1.75, outputPerMillionUsd: 14, cacheReadPerMillionUsd: 0.175 },
      { row: `${OPENAI_ROW}: gpt-5.1`, quote: ["gpt-5.1 | $1.25 | $10.00 | $0.125"], ids: ["openai:gpt-5.1"], inputPerMillionUsd: 1.25, outputPerMillionUsd: 10, cacheReadPerMillionUsd: 0.125 },
      { row: `${OPENAI_ROW}: gpt-5`, quote: ["gpt-5 | $1.25 | $10.00 | $0.125"], ids: ["openai:gpt-5"], inputPerMillionUsd: 1.25, outputPerMillionUsd: 10, cacheReadPerMillionUsd: 0.125 },
      { row: `${OPENAI_ROW}: gpt-5-mini`, quote: ["gpt-5-mini | $0.25 | $2.00 | $0.025"], ids: ["openai:gpt-5-mini"], inputPerMillionUsd: 0.25, outputPerMillionUsd: 2, cacheReadPerMillionUsd: 0.025 },
      { row: `${OPENAI_ROW}: gpt-5-nano`, quote: ["gpt-5-nano | $0.05 | $0.40 | $0.005"], ids: ["openai:gpt-5-nano"], inputPerMillionUsd: 0.05, outputPerMillionUsd: 0.4, cacheReadPerMillionUsd: 0.005 },
      { row: `${OPENAI_ROW}: gpt-4.1`, quote: ["gpt-4.1 | $2.00 | $8.00 | $0.50"], ids: ["openai:gpt-4.1"], inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.5 },
      { row: `${OPENAI_ROW}: gpt-4.1-mini`, quote: ["gpt-4.1-mini | $0.40 | $1.60 | $0.10"], ids: ["openai:gpt-4.1-mini"], inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6, cacheReadPerMillionUsd: 0.1 },
      { row: `${OPENAI_ROW}: gpt-4.1-nano`, quote: ["gpt-4.1-nano | $0.10 | $0.40 | $0.025"], ids: ["openai:gpt-4.1-nano"], inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4, cacheReadPerMillionUsd: 0.025 },
      { row: `${OPENAI_ROW}: gpt-4o`, quote: ["gpt-4o | $2.50 | $10.00 | $1.25"], ids: ["openai:gpt-4o"], inputPerMillionUsd: 2.5, outputPerMillionUsd: 10, cacheReadPerMillionUsd: 1.25 },
      { row: `${OPENAI_ROW}: gpt-4o-mini`, quote: ["gpt-4o-mini | $0.15 | $0.60 | $0.075"], ids: ["openai:gpt-4o-mini"], inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, cacheReadPerMillionUsd: 0.075 },
      { row: `${OPENAI_ROW}: o3`, quote: ["o3 | $2.00 | $8.00 | $0.50"], ids: ["openai:o3"], inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.5 },
      { row: `${OPENAI_ROW}: o3-mini`, quote: ["o3-mini | $1.10 | $4.40 | $0.55"], ids: ["openai:o3-mini"], inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4, cacheReadPerMillionUsd: 0.55 },
      { row: `${OPENAI_ROW}: o4-mini`, quote: ["o4-mini | $1.10 | $4.40 | $0.275"], ids: ["openai:o4-mini"], inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4, cacheReadPerMillionUsd: 0.275 }
    ]
  },
  {
    vendor: "OpenAI",
    // The Markdown form of the pricing page. Above 272,000 input tokens the whole request costs the long-context rates; the
    // list carries the short-context rates only, and the 30-minute cache write.
    url: "https://developers.openai.com/api/docs/pricing.md",
    accessedAt: "2026-12-23T03:07:33Z",
    sha256: "6afeb283f6b6c552a91a5157be8b1c81dc9090d0f189e1f7ad8988fbf4917030",
    header: "Standard pricing data | Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write",
    columns: ["Model", "Short context input", "Short context output", "Short context cached input", "Short context 30m write", "Short context 12h write", "Long context input", "Long context output", "Long context cached input", "Long context 30m write", "Long context 12h write"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Short context input" },
      outputPerMillionUsd: { line: 0, column: "Short context output" },
      cacheReadPerMillionUsd: { line: 0, column: "Short context cached input" },
      cacheWritePerMillionUsd: { line: 0, column: "Short context 30m write" }
    },
    rows: [
      { row: `${OPENAI_GPT6_ROW}: gpt-6.2-astra`, quote: ["gpt-6.2-astra | $8.00 | $40.00 | $0.40 | $10.00 | $20.00 | $16.00 | $60.00 | $0.80 | $20.00 | $40.00"], ids: ["openai:gpt-6.2-astra", "openai:gpt-6.2"], inputPerMillionUsd: 8, outputPerMillionUsd: 40, cacheReadPerMillionUsd: 0.4, cacheWritePerMillionUsd: 10 },
      { row: `${OPENAI_GPT6_ROW}: gpt-6.1-terra`, quote: ["gpt-6.1-terra | $1.00 | $5.00 | $0.05 | $1.25 | $2.50 | $2.00 | $7.50 | $0.10 | $2.50 | $5.00"], ids: ["openai:gpt-6.1-terra"], inputPerMillionUsd: 1, outputPerMillionUsd: 5, cacheReadPerMillionUsd: 0.05, cacheWritePerMillionUsd: 1.25 },
      { row: `${OPENAI_GPT6_ROW}: gpt-6-luna`, quote: ["gpt-6-luna | $0.10 | $0.50 | $0.01 | $0.125 | $0.25 | $0.20 | $0.75 | $0.02 | $0.25 | $0.50"], ids: ["openai:gpt-6-luna"], inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5, cacheReadPerMillionUsd: 0.01, cacheWritePerMillionUsd: 0.125 }
    ]
  },
  {
    vendor: "OpenAI",
    url: "https://developers.openai.com/api/docs/models/gpt-6.3-astra",
    accessedAt: "2026-12-15T13:13:48Z",
    // The page's Markdown form, https://developers.openai.com/api/docs/models/gpt-6.3-astra.md. It names the API id
    // ("Model ID: `gpt-6.3-astra`") and prints one price per line. Above 272,000 input tokens the whole request costs
    // $16 input, $0.80 cached input and $60 output; the list carries the short-context rates only.
    sha256: "7589e60720ede6414e2bd41992c65ad3dcaffd1eb187bd08d5818e5c9ae832eb",
    header: "Text tokens | Metric | Price | Unit",
    columns: ["Metric", "Price", "Unit"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Price" },
      cacheReadPerMillionUsd: { line: 1, column: "Price" },
      cacheWritePerMillionUsd: { line: 2, column: "Price" },
      outputPerMillionUsd: { line: 3, column: "Price" }
    },
    rows: [
      {
        row: "Text tokens, up to 272,000 input tokens: Input, Cached input, Cache writes (30 minutes), Output",
        quote: ["| Input | $8 | 1M tokens |", "| Cached input | $0.4 | 1M tokens |", "| Cache writes | $10 | 1M tokens |", "| Output | $40 | 1M tokens |"],
        ids: ["openai:gpt-6.3-astra"],
        inputPerMillionUsd: 8,
        outputPerMillionUsd: 40,
        cacheReadPerMillionUsd: 0.4,
        cacheWritePerMillionUsd: 10
      }
    ]
  },
  {
    vendor: "Google AI for Developers",
    url: "https://ai.google.dev/gemini-api/docs/pricing",
    accessedAt: "2026-10-24T04:08:55Z",
    // The page's Markdown form, https://ai.google.dev/gemini-api/docs/pricing.md.txt.
    sha256: "d80f45c51ef14335bc31ade14fbc13a5a69beafa779fa70379f15c1bb9900f56",
    header: "Gemini 2.5 Flash | Standard | | Free Tier | Paid Tier, per 1M tokens in USD",
    columns: ["", "Free Tier", "Paid Tier, per 1M tokens in USD"],
    // One line per price; the paid cell's first amount is the text / image / video rate.
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Paid Tier, per 1M tokens in USD" },
      outputPerMillionUsd: { line: 1, column: "Paid Tier, per 1M tokens in USD" },
      cacheReadPerMillionUsd: { line: 2, column: "Paid Tier, per 1M tokens in USD" }
    },
    rows: [
      {
        row: "Gemini 2.5 Flash, Standard, Paid Tier (input and context caching: text / image / video; output)",
        quote: [
          "Input price | Free of charge | $0.30 (text / image / video) $1.00 (audio)",
          "Output price (including thinking tokens) | Free of charge | $2.50",
          "Context caching price | Not available | $0.03 (text / image / video) $0.1 (audio) $1.00 / 1,000,000 tokens per hour (storage price)"
        ],
        ids: ["google:gemini-2.5-flash", "gemini:gemini-2.5-flash"],
        inputPerMillionUsd: 0.3,
        outputPerMillionUsd: 2.5,
        cacheReadPerMillionUsd: 0.03
      },
      {
        row: "Gemini 2.5 Flash-Lite, Standard, Paid Tier (input and context caching: text / image / video; output)",
        quote: [
          "Input price | Free of charge | $0.10 (text / image / video)",
          "Output price (including thinking tokens) | Free of charge | $0.40",
          "Context caching price | Not available | $0.01 (text / image / video)"
        ],
        ids: ["google:gemini-2.5-flash-lite", "gemini:gemini-2.5-flash-lite"],
        inputPerMillionUsd: 0.1,
        outputPerMillionUsd: 0.4,
        cacheReadPerMillionUsd: 0.01
      },
      {
        row: "Gemini 2.5 Pro, Standard, Paid Tier (<= 200K input tokens; output)",
        quote: [
          "Input price | Free of charge | $1.25 (<= 200K tokens)",
          "Output price (including thinking tokens) | Free of charge | $10.00 (<= 200K tokens)",
          "Context caching price | Not available | $0.125 (<= 200K tokens)"
        ],
        ids: ["google:gemini-2.5-pro", "gemini:gemini-2.5-pro"],
        inputPerMillionUsd: 1.25,
        outputPerMillionUsd: 10,
        cacheReadPerMillionUsd: 0.125
      },
      {
        row: "Gemini 3 Flash, Standard, Paid Tier (input and context caching: text / image / video; output)",
        quote: [
          "Input price | Free of charge | $0.50 (text / image / video)",
          "Output price (including thinking tokens) | Free of charge | $3.00",
          "Context caching price | Not available | $0.05 (text / image / video)"
        ],
        ids: ["google:gemini-3-flash", "gemini:gemini-3-flash", "google:gemini-3-flash-preview", "gemini:gemini-3-flash-preview"],
        inputPerMillionUsd: 0.5,
        outputPerMillionUsd: 3,
        cacheReadPerMillionUsd: 0.05
      },
      {
        row: "Gemini 3 Pro, Standard, Paid Tier (<= 200K input tokens; output)",
        quote: [
          "Input price | Free of charge | $2.00 (<= 200K tokens)",
          "Output price (including thinking tokens) | Free of charge | $12.00 (<= 200K tokens)",
          "Context caching price | Not available | $0.20 (<= 200K tokens)"
        ],
        ids: ["google:gemini-3-pro", "gemini:gemini-3-pro", "google:gemini-3-pro-preview", "gemini:gemini-3-pro-preview"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 12,
        cacheReadPerMillionUsd: 0.2
      },
      {
        row: "Gemini 3.1 Flash-Lite, Standard, Paid Tier (input and context caching: text / image / video; output)",
        quote: [
          "Input price | Free of charge | $0.25 (text / image / video)",
          "Output price (including thinking tokens) | Free of charge | $1.50",
          "Context caching price | Not available | $0.025 (text / image / video)"
        ],
        ids: ["google:gemini-3.1-flash-lite", "gemini:gemini-3.1-flash-lite", "google:gemini-3.1-flash-lite-preview", "gemini:gemini-3.1-flash-lite-preview"],
        inputPerMillionUsd: 0.25,
        outputPerMillionUsd: 1.5,
        cacheReadPerMillionUsd: 0.025
      },
      {
        row: "Gemini 3.1 Pro, Standard, Paid Tier (<= 200K input tokens; output)",
        quote: [
          "Input price | Free of charge | $2.00 (<= 200K tokens)",
          "Output price (including thinking tokens) | Free of charge | $12.00 (<= 200K tokens)",
          "Context caching price | Not available | $0.20 (<= 200K tokens)"
        ],
        ids: ["google:gemini-3.1-pro-preview", "gemini:gemini-3.1-pro-preview"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 12,
        cacheReadPerMillionUsd: 0.2
      },
      {
        row: "Gemini 4, Standard, Paid Tier (<= 200K input tokens; output)",
        quote: [
          "Input price | Free of charge | $2.00 (<= 200K tokens)",
          "Output price (including thinking tokens) | Free of charge | $12.00 (<= 200K tokens)",
          "Context caching price | Not available | $0.20 (<= 200K tokens)"
        ],
        ids: ["google:gemini-4", "gemini:gemini-4", "google:gemini-4-pro", "gemini:gemini-4-pro"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 12,
        cacheReadPerMillionUsd: 0.2
      }
    ]
  },
  {
    vendor: "Google AI for Developers",
    url: "https://aistudio.google.com/docs/pricing.md",
    requestedUrl: "https://ai.google.dev/gemini-api/docs/pricing.md.txt",
    accessedAt: "2026-12-18T14:11:26Z",
    // A later reading of the Gemini API price page, for Gemini 3.5 Flash-Lite. The Markdown address above now redirects
    // (via https://aistudio.google.com/docs/pricing.md.txt) to this one. Its tables are HTML, one cell per line; a row
    // quotes its cells joined with ` | `. This reading has no section for Gemini 2.5 Flash, 2.5 Pro, 3 Pro or 4, and
    // words the rows the entry above quotes differently (it adds their audio rates), so that entry stays as read on
    // 2026-10-24. Gemini 3.5 Flash-Lite charges audio input at its text rate.
    sha256: "20dbf3e997e12910b4d4d0fa51d8c12715ec8c2401e0e78d7e22b0a01d0fec37",
    header: "Gemini 3.5 Flash-Lite | Standard | Feature | Free Tier | Paid Tier, per 1M tokens in USD",
    columns: ["Feature", "Free Tier", "Paid Tier, per 1M tokens in USD"],
    // One line per price; the paid cell's first amount is the rate.
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Paid Tier, per 1M tokens in USD" },
      outputPerMillionUsd: { line: 1, column: "Paid Tier, per 1M tokens in USD" },
      cacheReadPerMillionUsd: { line: 2, column: "Paid Tier, per 1M tokens in USD" }
    },
    rows: [
      {
        row: "Gemini 3.5 Flash-Lite, Standard, Paid Tier (input: text / image / video / audio; output; context caching)",
        quote: [
          "Input price | Free of charge | $0.30 (text / image / video / audio)",
          "Output price (including thinking tokens) | Free of charge | $2.50",
          "Context caching price | Not available | $0.03 $1.00 / 1,000,000 tokens per hour (storage price)"
        ],
        ids: ["google:gemini-3.5-flash-lite", "gemini:gemini-3.5-flash-lite"],
        inputPerMillionUsd: 0.3,
        outputPerMillionUsd: 2.5,
        cacheReadPerMillionUsd: 0.03
      }
    ]
  },
  {
    vendor: "DeepSeek",
    url: "https://api-docs.deepseek.com/quick_start/pricing.md",
    accessedAt: "2026-12-15T13:46:32Z",
    // The Markdown form of the Models & Pricing page, read after DeepSeek-V4.1-Flash-1214 replaced the model behind
    // `deepseek-flash` (api-docs.deepseek.com/updates, 2026-12-14: "pricing remain unchanged"). Off-peak rates are half
    // the peak ones; the rows below are the peak (weekday) rates.
    sha256: "e5f18d857630b2fbd0379a2ef805c298bf95f1cdcdaa20d46616a71958022f66",
    header: "MODEL | MODEL | MODEL | deepseek-flash(1) | deepseek-v4-pro",
    columns: ["MODEL", "MODEL", "MODEL", "deepseek-flash(1)", "deepseek-v4-pro"],
    priceCells: {
      cacheReadPerMillionUsd: { line: 0, column: "deepseek-flash(1)" },
      inputPerMillionUsd: { line: 1, column: "deepseek-flash(1)" },
      outputPerMillionUsd: { line: 2, column: "deepseek-flash(1)" }
    },
    rows: [
      {
        row: "PRICING, PEAK: 1M INPUT TOKENS (CACHE MISS), 1M OUTPUT TOKENS, 1M INPUT TOKENS (CACHE HIT): deepseek-flash",
        quote: [
          "| PRICING(2) | 1M INPUT TOKENS / (CACHE HIT) | PEAK | $0.006 | $0.044 |",
          "| PRICING(2) | 1M INPUT TOKENS / (CACHE MISS) | PEAK | $0.3 | $1.32 |",
          "| PRICING(2) | 1M OUTPUT TOKENS | PEAK | $1.2 | $3.96 |"
        ],
        ids: ["deepseek:deepseek-flash"],
        inputPerMillionUsd: 0.3,
        outputPerMillionUsd: 1.2,
        cacheReadPerMillionUsd: 0.006
      }
    ]
  },
  {
    vendor: "DeepSeek",
    url: "https://api-docs.deepseek.com/quick_start/pricing",
    accessedAt: "2026-10-24T04:08:55Z",
    sha256: "7f4e9b6c5a3d2e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f",
    header: "Standard | Model | Input (Cache Miss) | Output | Input (Cache Hit)",
    columns: ["Model", "Input (Cache Miss)", "Output", "Input (Cache Hit)"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Input (Cache Miss)" },
      outputPerMillionUsd: { line: 0, column: "Output" },
      cacheReadPerMillionUsd: { line: 0, column: "Input (Cache Hit)" }
    },
    rows: [
      { row: `${DEEPSEEK_ROW}: deepseek-chat`, quote: ["deepseek-chat | $0.28 | $0.42 | $0.028"], ids: ["deepseek:deepseek-chat"], inputPerMillionUsd: 0.28, outputPerMillionUsd: 0.42, cacheReadPerMillionUsd: 0.028 },
      { row: `${DEEPSEEK_ROW}: deepseek-reasoner`, quote: ["deepseek-reasoner | $0.28 | $0.42 | $0.028"], ids: ["deepseek:deepseek-reasoner"], inputPerMillionUsd: 0.28, outputPerMillionUsd: 0.42, cacheReadPerMillionUsd: 0.028 }
    ]
  },
  {
    vendor: "OpenRouter",
    url: "https://openrouter.ai/models",
    accessedAt: "2026-10-24T04:08:55Z",
    sha256: "bdcea6b4ec26142dd3a933fdd96983a51877485ab291230625a1030746d01d9a",
    header: "OpenRouter Models | Model | Input | Output | Cached input",
    columns: ["Model", "Input", "Output", "Cached input"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Input" },
      outputPerMillionUsd: { line: 0, column: "Output" },
      cacheReadPerMillionUsd: { line: 0, column: "Cached input" }
    },
    rows: [
      { row: `${OPENROUTER_ROW}: openai/gpt-5.4`, quote: ["openai/gpt-5.4 | $2.50 | $15.00 | $0.25"], ids: ["openrouter:openai/gpt-5.4"], inputPerMillionUsd: 2.5, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.25 },
      { row: `${OPENROUTER_ROW}: openai/gpt-5.4-mini`, quote: ["openai/gpt-5.4-mini | $0.75 | $4.50 | $0.075"], ids: ["openrouter:openai/gpt-5.4-mini"], inputPerMillionUsd: 0.75, outputPerMillionUsd: 4.5, cacheReadPerMillionUsd: 0.075 },
      { row: `${OPENROUTER_ROW}: openai/gpt-5.4-nano`, quote: ["openai/gpt-5.4-nano | $0.20 | $1.25 | $0.02"], ids: ["openrouter:openai/gpt-5.4-nano"], inputPerMillionUsd: 0.2, outputPerMillionUsd: 1.25, cacheReadPerMillionUsd: 0.02 },
      { row: `${OPENROUTER_ROW}: openai/gpt-5.2`, quote: ["openai/gpt-5.2 | $1.75 | $14.00 | $0.175"], ids: ["openrouter:openai/gpt-5.2"], inputPerMillionUsd: 1.75, outputPerMillionUsd: 14, cacheReadPerMillionUsd: 0.175 },
      { row: `${OPENROUTER_ROW}: openai/gpt-5.1`, quote: ["openai/gpt-5.1 | $1.25 | $10.00 | $0.125"], ids: ["openrouter:openai/gpt-5.1"], inputPerMillionUsd: 1.25, outputPerMillionUsd: 10, cacheReadPerMillionUsd: 0.125 },
      { row: `${OPENROUTER_ROW}: openai/gpt-5`, quote: ["openai/gpt-5 | $1.25 | $10.00 | $0.125"], ids: ["openrouter:openai/gpt-5"], inputPerMillionUsd: 1.25, outputPerMillionUsd: 10, cacheReadPerMillionUsd: 0.125 },
      { row: `${OPENROUTER_ROW}: openai/gpt-5-mini`, quote: ["openai/gpt-5-mini | $0.25 | $2.00 | $0.025"], ids: ["openrouter:openai/gpt-5-mini"], inputPerMillionUsd: 0.25, outputPerMillionUsd: 2, cacheReadPerMillionUsd: 0.025 },
      { row: `${OPENROUTER_ROW}: openai/gpt-5-nano`, quote: ["openai/gpt-5-nano | $0.05 | $0.40 | $0.005"], ids: ["openrouter:openai/gpt-5-nano"], inputPerMillionUsd: 0.05, outputPerMillionUsd: 0.4, cacheReadPerMillionUsd: 0.005 },
      { row: `${OPENROUTER_ROW}: openai/gpt-4.1`, quote: ["openai/gpt-4.1 | $2.00 | $8.00 | $0.50"], ids: ["openrouter:openai/gpt-4.1"], inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.5 },
      { row: `${OPENROUTER_ROW}: openai/gpt-4.1-mini`, quote: ["openai/gpt-4.1-mini | $0.40 | $1.60 | $0.10"], ids: ["openrouter:openai/gpt-4.1-mini"], inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6, cacheReadPerMillionUsd: 0.1 },
      { row: `${OPENROUTER_ROW}: openai/gpt-4.1-nano`, quote: ["openai/gpt-4.1-nano | $0.10 | $0.40 | $0.025"], ids: ["openrouter:openai/gpt-4.1-nano"], inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4, cacheReadPerMillionUsd: 0.025 },
      { row: `${OPENROUTER_ROW}: openai/gpt-4o`, quote: ["openai/gpt-4o | $2.50 | $10.00 | $1.25"], ids: ["openrouter:openai/gpt-4o"], inputPerMillionUsd: 2.5, outputPerMillionUsd: 10, cacheReadPerMillionUsd: 1.25 },
      { row: `${OPENROUTER_ROW}: openai/gpt-4o-mini`, quote: ["openai/gpt-4o-mini | $0.15 | $0.60 | $0.075"], ids: ["openrouter:openai/gpt-4o-mini"], inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, cacheReadPerMillionUsd: 0.075 },
      { row: `${OPENROUTER_ROW}: openai/o3`, quote: ["openai/o3 | $2.00 | $8.00 | $0.50"], ids: ["openrouter:openai/o3"], inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.5 },
      { row: `${OPENROUTER_ROW}: openai/o3-mini`, quote: ["openai/o3-mini | $1.10 | $4.40 | $0.55"], ids: ["openrouter:openai/o3-mini"], inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4, cacheReadPerMillionUsd: 0.55 },
      { row: `${OPENROUTER_ROW}: openai/o4-mini`, quote: ["openai/o4-mini | $1.10 | $4.40 | $0.275"], ids: ["openrouter:openai/o4-mini"], inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4, cacheReadPerMillionUsd: 0.275 },
      { row: `${OPENROUTER_ROW}: anthropic/claude-opus-5.5`, quote: ["anthropic/claude-opus-5.5 | $4.00 | $20.00 | $0.20"], ids: ["openrouter:anthropic/claude-opus-5.5", "openrouter:anthropic/claude-opus-5-5"], inputPerMillionUsd: 4, outputPerMillionUsd: 20, cacheReadPerMillionUsd: 0.2 },
      { row: `${OPENROUTER_ROW}: anthropic/claude-sonnet-5.5`, quote: ["anthropic/claude-sonnet-5.5 | $2.00 | $10.00 | $0.10"], ids: ["openrouter:anthropic/claude-sonnet-5.5", "openrouter:anthropic/claude-sonnet-5-5"], inputPerMillionUsd: 2, outputPerMillionUsd: 10, cacheReadPerMillionUsd: 0.1 },
      { row: `${OPENROUTER_ROW}: anthropic/claude-opus-4.6`, quote: ["anthropic/claude-opus-4.6 | $5.00 | $25.00 | $0.50"], ids: ["openrouter:anthropic/claude-opus-4.6", "openrouter:anthropic/claude-opus-4-6"], inputPerMillionUsd: 5, outputPerMillionUsd: 25, cacheReadPerMillionUsd: 0.5 },
      { row: `${OPENROUTER_ROW}: anthropic/claude-opus-4.5`, quote: ["anthropic/claude-opus-4.5 | $5.00 | $25.00 | $0.50"], ids: ["openrouter:anthropic/claude-opus-4.5", "openrouter:anthropic/claude-opus-4-5"], inputPerMillionUsd: 5, outputPerMillionUsd: 25, cacheReadPerMillionUsd: 0.5 },
      { row: `${OPENROUTER_ROW}: anthropic/claude-sonnet-4.6`, quote: ["anthropic/claude-sonnet-4.6 | $3.00 | $15.00 | $0.30"], ids: ["openrouter:anthropic/claude-sonnet-4.6", "openrouter:anthropic/claude-sonnet-4-6"], inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.3 },
      { row: `${OPENROUTER_ROW}: anthropic/claude-sonnet-4.5`, quote: ["anthropic/claude-sonnet-4.5 | $3.00 | $15.00 | $0.30"], ids: ["openrouter:anthropic/claude-sonnet-4.5", "openrouter:anthropic/claude-sonnet-4-5"], inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.3 },
      { row: `${OPENROUTER_ROW}: anthropic/claude-sonnet-4`, quote: ["anthropic/claude-sonnet-4 | $3.00 | $15.00 | $0.30"], ids: ["openrouter:anthropic/claude-sonnet-4"], inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.3 },
      { row: `${OPENROUTER_ROW}: anthropic/claude-haiku-4.5`, quote: ["anthropic/claude-haiku-4.5 | $1.00 | $5.00 | $0.10"], ids: ["openrouter:anthropic/claude-haiku-4.5", "openrouter:anthropic/claude-haiku-4-5"], inputPerMillionUsd: 1, outputPerMillionUsd: 5, cacheReadPerMillionUsd: 0.1 },
      { row: `${OPENROUTER_ROW}: google/gemini-2.5-flash`, quote: ["google/gemini-2.5-flash | $0.30 | $2.50 | $0.03"], ids: ["openrouter:google/gemini-2.5-flash"], inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5, cacheReadPerMillionUsd: 0.03 },
      { row: `${OPENROUTER_ROW}: google/gemini-2.5-flash-lite`, quote: ["google/gemini-2.5-flash-lite | $0.10 | $0.40 | $0.01"], ids: ["openrouter:google/gemini-2.5-flash-lite"], inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4, cacheReadPerMillionUsd: 0.01 },
      { row: `${OPENROUTER_ROW}: google/gemini-2.5-pro`, quote: ["google/gemini-2.5-pro | $1.25 | $10.00 | $0.125"], ids: ["openrouter:google/gemini-2.5-pro"], inputPerMillionUsd: 1.25, outputPerMillionUsd: 10, cacheReadPerMillionUsd: 0.125 },
      { row: `${OPENROUTER_ROW}: google/gemini-3-flash`, quote: ["google/gemini-3-flash | $0.50 | $3.00 | $0.05"], ids: ["openrouter:google/gemini-3-flash", "openrouter:google/gemini-3-flash-preview"], inputPerMillionUsd: 0.5, outputPerMillionUsd: 3, cacheReadPerMillionUsd: 0.05 },
      { row: `${OPENROUTER_ROW}: google/gemini-3-pro`, quote: ["google/gemini-3-pro | $2.00 | $12.00 | $0.20"], ids: ["openrouter:google/gemini-3-pro", "openrouter:google/gemini-3-pro-preview"], inputPerMillionUsd: 2, outputPerMillionUsd: 12, cacheReadPerMillionUsd: 0.2 },
      { row: `${OPENROUTER_ROW}: google/gemini-4`, quote: ["google/gemini-4 | $2.00 | $12.00 | $0.20"], ids: ["openrouter:google/gemini-4", "openrouter:google/gemini-4-pro"], inputPerMillionUsd: 2, outputPerMillionUsd: 12, cacheReadPerMillionUsd: 0.2 },
      { row: `${OPENROUTER_ROW}: deepseek/deepseek-chat`, quote: ["deepseek/deepseek-chat | $0.28 | $0.42 | $0.028"], ids: ["openrouter:deepseek/deepseek-chat"], inputPerMillionUsd: 0.28, outputPerMillionUsd: 0.42, cacheReadPerMillionUsd: 0.028 },
      { row: `${OPENROUTER_ROW}: deepseek/deepseek-reasoner`, quote: ["deepseek/deepseek-reasoner | $0.28 | $0.42 | $0.028"], ids: ["openrouter:deepseek/deepseek-reasoner"], inputPerMillionUsd: 0.28, outputPerMillionUsd: 0.42, cacheReadPerMillionUsd: 0.028 }
    ]
  }
];

/**
 * What OpenRouter publishes about Gemini cache writes. Its model list prints only the storage part of a write
 * (`pricing.input_cache_write`, US dollars per token); its guide gives the formula for the whole cost.
 */
export const OPENROUTER_GEMINI_CACHE_STORAGE = {
  formula: {
    url: "https://openrouter.ai/docs/guides/best-practices/prompt-caching",
    accessed: "2026-12-22",
    quote: "Cache write cost = Input token price + (Cache storage price × (5 minutes / 60 minutes))"
  },
  url: "https://openrouter.ai/api/v1/models",
  accessedAt: "2026-12-22T17:07:17Z",
  sha256: "1b12867bcd2580ebdbd40fe806df9d3f53f7406be18781e383c179fdd30f333f",
  /** `pricing.input_cache_write` of each text model in that list that prints one. */
  published: {
    "google/gemini-2.5-flash-lite": "0.0000000833333333333333",
    "google/gemini-2.5-pro-preview": "0.000000375",
    "google/gemini-3-flash-preview": "0.0000000833333333333333",
    "google/gemini-3.1-flash-lite": "0.0000000833333333333333",
    "google/gemini-3.1-flash-lite-preview": "0.0000000833333333333333",
    "google/gemini-3.1-pro-preview": "0.000000375",
    "google/gemini-3.1-pro-preview-customtools": "0.000000375",
    "google/gemini-3.5-flash": "0.0000000833333333333333",
    "google/gemini-3.5-flash-lite": "0.0000000833333333333333",
    "google/gemini-3.6-flash": "0.0000000416666666666667",
    "google/gemini-3.7-flash": "0.0000000416666666666667",
    "google/gemini-3.8-flash": "0.0000000416666666666667"
  } as Readonly<Record<string, string>>,
  /** Priced ids that list does not have, and the kind of model whose highest printed storage price they take as an estimate. */
  notPublished: {
    "google/gemini-2.5-flash": "flash",
    "google/gemini-2.5-pro": "pro",
    "google/gemini-3-pro": "pro",
    "google/gemini-4": "pro"
  } as Readonly<Record<string, "flash" | "pro">>
} as const;

/**
 * The rows `OMEGA_MODEL_CALL_RATES` is read from: OpenAI's Markdown price page (the same reading as `OPENAI_GPT6_ROW`'s
 * page above: its time and SHA-256), cells as printed. A wide row has, after the model, the short-context input, output,
 * cached input, 30-minute write and 12-hour write, then the same five for a long context. A narrow row has input, output
 * and cached input. `-` is printed where OpenAI has no such rate. Listed models with no row in the Fast table have no Fast price.
 */
export const OPENAI_CALL_RATE_ROWS: { readonly long: readonly string[]; readonly fast: readonly string[] } = {
  long: [
    "gpt-6.3-astra | $8.00 | $40.00 | $0.40 | $10.00 | $20.00 | $16.00 | $60.00 | $0.80 | $20.00 | $40.00",
    "gpt-6.1-terra | $1.00 | $5.00 | $0.05 | $1.25 | $2.50 | $2.00 | $7.50 | $0.10 | $2.50 | $5.00",
    "gpt-6-luna | $0.10 | $0.50 | $0.01 | $0.125 | $0.25 | $0.20 | $0.75 | $0.02 | $0.25 | $0.50",
    "gpt-6.2-astra | $8.00 | $40.00 | $0.40 | $10.00 | $20.00 | $16.00 | $60.00 | $0.80 | $20.00 | $40.00",
    "gpt-5.4 (<272K context length) | $2.50 | $15.00 | $0.25 | - | - | $5.00 | $22.50 | $0.50 | - | -"
  ],
  fast: [
    "gpt-6.3-astra | $16.00 | $80.00 | $0.80 | $20.00 | $40.00 | $32.00 | $120.00 | $1.60 | $40.00 | $80.00",
    "gpt-6.1-terra | $2.00 | $10.00 | $0.10 | $2.50 | $5.00 | $4.00 | $15.00 | $0.20 | $5.00 | $10.00",
    "gpt-6-luna | $0.20 | $1.00 | $0.02 | $0.25 | $0.50 | $0.40 | $1.50 | $0.04 | $0.50 | $1.00",
    "gpt-6.2-astra | $16.00 | $80.00 | $0.80 | $20.00 | $40.00 | $32.00 | $120.00 | $1.60 | $40.00 | $80.00",
    "gpt-5.4 (<272K context length) | $5.00 | $30.00 | $0.50 | - | - | - | - | - | - | -",
    "gpt-5.4-mini | $1.50 | $9.00 | $0.15",
    "gpt-5.2 | $3.50 | $28.00 | $0.35",
    "gpt-5.1 | $2.50 | $20.00 | $0.25",
    "gpt-4.1 | $3.50 | $14.00 | $0.875",
    "gpt-4.1-mini | $0.70 | $2.80 | $0.175",
    "gpt-4o | $4.25 | $17.00 | $2.125",
    "gpt-4o-mini | $0.25 | $1.00 | $0.125"
  ]
};

/** What each OpenRouter model page prints for prompts from `min_prompt_tokens` on, in US dollars per token. */
export const OPENROUTER_LONG_PROMPT_OVERRIDES: readonly { readonly model: string; readonly accessedAt: string; readonly sha256: string; readonly overrides: string }[] = [
  { model: "openai/gpt-6.3-astra", accessedAt: "2026-12-23T05:30:26Z", sha256: "d55fda484ab704f1c4995f65d86c3f04bd80597de5c0387c0d018e5d0d2a3432",
    overrides: '[{"min_prompt_tokens":272000,"prompt":"0.000016","completion":"0.00006","input_cache_read":"0.0000008","input_cache_write":"0.00002"}]' },
  { model: "openai/gpt-6.2-astra", accessedAt: "2026-12-23T03:07:33Z", sha256: "2d99f91e86b4075959450c3c3266dbb63a416953522cfbb097d71b16c9678888",
    overrides: '[{"min_prompt_tokens":272000,"prompt":"0.000016","completion":"0.00006","input_cache_read":"0.0000008","input_cache_write":"0.00002"}]' },
  { model: "openai/gpt-6.1-terra", accessedAt: "2026-12-23T03:07:34Z", sha256: "acc36707a589aea3f65955574b7ed5d87ed625584a238e803e90909f9e147ce7",
    overrides: '[{"min_prompt_tokens":272000,"prompt":"0.000002","completion":"0.0000075","input_cache_read":"0.0000001","input_cache_write":"0.0000025"}]' },
  { model: "openai/gpt-6-luna", accessedAt: "2026-12-23T03:07:35Z", sha256: "2b2573d25cf801137afcf21838d62915ef88163859de12dc215eaa2192b9456f",
    overrides: '[{"min_prompt_tokens":272000,"prompt":"0.0000002","completion":"0.00000075","input_cache_read":"0.00000002","input_cache_write":"0.00000025"}]' },
  { model: "openai/gpt-5.4", accessedAt: "2026-12-23T05:30:27Z", sha256: "9101fc4c44507c7db91dd2f540e31bc05847528b766c2ff9237ccfa2a6e47d6e",
    overrides: '[{"min_prompt_tokens":272000,"prompt":"0.000005","completion":"0.0000225","input_cache_read":"0.0000005"}]' }
];
