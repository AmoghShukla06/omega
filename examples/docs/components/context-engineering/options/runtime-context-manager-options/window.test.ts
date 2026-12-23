// The window group: a manager given `model` budgets for the route's window, `windowMax` wins over it, and an
// unknown model gets the 180,000-token default. No model is called.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./window.ts";

test("the window comes from windowMax, else from the model's catalog entry or family, else the default", async () => {
  const { fromModel, capped, unknown, families } = await main();
  assert.deepEqual(fromModel, { tokens: 1_048_576, source: "catalog", model: "vertex:gemini-3.5-flash" });
  assert.deepEqual(capped, { tokens: 100_000, source: "option", model: "vertex:gemini-3.5-flash" });
  assert.deepEqual(unknown, { tokens: 180_000, source: "default", model: "groq:openai/gpt-oss-120b" });
  assert.deepEqual(
    families.map((window) => [window.model, window.tokens, window.source]),
    [
      ["anthropic:claude-sonnet-4-6", 200_000, "family"],
      ["openai:gpt-4o-mini", 128_000, "family"],
      ["xai:grok-4.3", 131_072, "family"],
      ["deepseek:deepseek-flash", 1_000_000, "family"]
    ]
  );
});
