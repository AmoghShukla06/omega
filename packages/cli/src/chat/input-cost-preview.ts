import type { LocalSandbox, OmegaModelPrice } from "@omega/core";
import { loadPromptFromFile } from "./context-files.js";
import { resolveFileMentions } from "./input-workflow.js";

/** A deliberately conservative, local-only estimate for newly attached prompt content. */
export interface ChatInputCostPreview {
  readonly chars: number;
  readonly tokens: number;
  readonly costUsd?: number;
  readonly priceUnknownReason?: string;
}

/** Character accounting is intentionally stable and provider-independent; the server is authoritative. */
export function estimateInputTokens(chars: number): number {
  return chars <= 0 ? 0 : Math.ceil(chars / 4);
}

export function estimateInputCost(
  chars: number,
  price?: OmegaModelPrice,
  priceUnknownReason?: string,
): ChatInputCostPreview | undefined {
  const tokens = estimateInputTokens(chars);
  if (tokens === 0) {
    return undefined;
  }
  return {
    chars,
    tokens,
    ...(price !== undefined ? { costUsd: (tokens * price.inputPerMillionUsd) / 1_000_000 } : {}),
    ...(price === undefined && priceUnknownReason !== undefined ? { priceUnknownReason } : {}),
  };
}

export function formatInputCostPreview(preview: ChatInputCostPreview): string {
  const cost =
    preview.costUsd === undefined ? "cost unavailable" : `~$${preview.costUsd.toFixed(4)} input`;
  return `attachment · ~${preview.tokens.toLocaleString("en-US")} tokens · ${cost}`;
}

/**
 * Estimates only the content that a pending @mention or /load will add to the next prompt. It never
 * sends a request or mutates the sandbox. A missing/unreadable path simply has no preview, matching
 * the submit path's fail-soft attachment behavior.
 */
export async function previewInputCost(
  input: string,
  sandbox: LocalSandbox,
  price?: OmegaModelPrice,
  priceUnknownReason?: string,
): Promise<ChatInputCostPreview | undefined> {
  const trimmed = input.trim();
  if (/^\/load(?:\s|$)/u.test(trimmed)) {
    const path = trimmed
      .replace(/^\/load\s*/u, "")
      .replace(/(?:^|\s)--json(?=\s|$)/gu, " ")
      .trim();
    if (path.length === 0) {
      return undefined;
    }
    const loaded = await loadPromptFromFile(path, sandbox);
    return loaded.ok ? estimateInputCost(loaded.chars, price, priceUnknownReason) : undefined;
  }
  if (!input.includes("@")) {
    return undefined;
  }
  const resolved = await resolveFileMentions(input, sandbox);
  const attachedChars = Math.max(0, resolved.input.length - input.length);
  return estimateInputCost(attachedChars, price, priceUnknownReason);
}
