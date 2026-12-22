// The request carries temperature 0 and 4096 output tokens by default, and the tuned values when set;
// the selection evidence names the provider id, or the `id` option. A provider that throws gives the
// retrieval order with fallback "full" and the code `provider_error`, and is called once: no retry.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_MEMORY_SELECTION_MAX_OUTPUT_TOKENS } from "@omega/memory";
import { main } from "./model-selector.ts";

test("ModelMemorySelectorOptions shape the model call and the evidence", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, calls } = await main();
  assert.equal(DEFAULT_MEMORY_SELECTION_MAX_OUTPUT_TOKENS, 4096);
  assert.equal(runs["defaults"],
    "Refund emails use the billing template.  selector=scripted-model fallback=none temperature=0 maxOutputTokens=4096");
  assert.equal(runs["tuned"],
    "Refund emails use the billing template.  selector=reranker-v2 fallback=none temperature=0.2 maxOutputTokens=32");
  // The first record is the head of the retrieval order; equal scores follow the content-hash tie-break.
  assert.match(runs["provider down"]!,
    /^Refund approval over 500 USD also needs finance\. {2}selector=scripted-model fallback=full .*\n +error=provider_error$/);
  assert.equal(calls, 3);
});
