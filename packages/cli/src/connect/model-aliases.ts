import type { ConnectVendor } from "./store.js";

/**
 * Model-NAME shorthand → canonical model id, per vendor (M7). This is distinct from the `--backend`/`login`
 * VENDOR aliases in `VENDOR_PROFILES.aliases` (which select a vendor): these map a friendly model nickname a
 * user types (e.g. `/model opus`) to the exact provider model id (`claude-opus-5-5`). Kept small and explicit:
 * only vendors with stable, known ids get shorthands, and a name the table does not list passes through verbatim,
 * so fast-moving catalogs are never guessed. One key is also a real model id: `gpt-5` names `gpt-5.5` here.
 *
 * Matching trims the input and ignores letter case. A name the table does not list is returned unchanged; a listed
 * one comes back as the table's id, even when it already is one in another case (`GPT-4O` becomes `gpt-4o`).
 *
 * `fable` names the newest Claude Fable, Claude Fable 5.1 (`claude-fable-5-1`), whose window Anthropic's pages give as
 * 1M tokens; Claude Fable 5, a legacy model, is reached by its id, `claude-fable-5`. The setup page's table of
 * shorthands (docs/public-docs/chat/setup-and-login.md, "Model shorthands") lists every entry.
 */
const MODEL_ALIASES: Partial<Record<ConnectVendor, Readonly<Record<string, string>>>> = {
  anthropic: {
    opus: "claude-opus-5-5",
    sonnet: "claude-sonnet-5-5",
    haiku: "claude-haiku-5-5",
    // The newest Claude Fable: its page (platform.claude.com/docs/en/models/fable-5-1/overview, read 2026-10-24) gives
    // "Status Active (latest)", and Claude Fable 5's page "Active (legacy)" with "Migrate to Claude Fable 5.1".
    fable: "claude-fable-5-1",
  },
  openai: {
    gpt: "gpt-5.5",
    "gpt-5": "gpt-5.5",
    "gpt5": "gpt-5.5",
    "4o": "gpt-4o",
    "gpt-4o": "gpt-4o",
  },
  google: {
    gemini: "gemini-3.5-flash-lite",
    "gemini-pro": "gemini-2.5-pro",
    "gemini-flash": "gemini-3.5-flash-lite",
  },
  qwen: {
    qwen: "qwen-max",
    "qwen-max": "qwen-max",
    "qwen-plus": "qwen-plus",
    "qwen-turbo": "qwen-turbo",
  },
  moonshot: {
    kimi: "kimi-k2-0711-preview",
    "kimi-k2": "kimi-k2-0711-preview",
  },
  zai: {
    glm: "glm-4.6",
    "glm-4.6": "glm-4.6",
    "glm-4.5": "glm-4.5",
    "glm-air": "glm-4.5-air",
  },
  perplexity: {
    sonar: "sonar",
    "sonar-pro": "sonar-pro",
    "sonar-reasoning": "sonar-reasoning",
  },
};

/**
 * Canonicalize a user-typed model shorthand to the vendor's real model id. Returns the input unchanged when
 * there is no shorthand entry (so an id the table does not list, real or unknown, passes through). Pure + testable.
 */
export function canonicalizeModelAlias(vendor: ConnectVendor, model: string): string {
  const table = MODEL_ALIASES[vendor];
  if (table === undefined) {
    return model;
  }
  const hit = table[model.trim().toLowerCase()];
  return hit ?? model;
}

/** The known model-name shorthands for a vendor (for help/discovery surfaces). */
export function modelAliasNames(vendor: ConnectVendor): readonly string[] {
  return Object.keys(MODEL_ALIASES[vendor] ?? {});
}

/** Distinct canonical model ids reachable via shorthands for a vendor. */
export function modelAliasTargets(vendor: ConnectVendor): readonly string[] {
  return [...new Set(Object.values(MODEL_ALIASES[vendor] ?? {}))];
}
