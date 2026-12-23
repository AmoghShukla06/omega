import type { ChatInputCostPreview } from "./input-cost-preview.js";

// In a file of its own: the first chat screen draws the message box, and input-cost-preview.ts loads `@omega/core`.
export function formatInputCostPreview(preview: ChatInputCostPreview): string {
  const cost =
    preview.costUsd === undefined ? "cost unavailable" : `~$${preview.costUsd.toFixed(4)} input`;
  return `attachment · ~${preview.tokens.toLocaleString("en-US")} tokens · ${cost}`;
}
