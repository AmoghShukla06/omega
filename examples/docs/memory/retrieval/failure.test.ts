// Each failure behaves as the page says: a typed throw, two fallbacks to the retrieval order, and a
// search that drops the embedding leg.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryGraphError } from "@omega/memory";
import { main } from "./failure.ts";

test("retrieval failures: throw, fall back, fall back, lexical only", async (t) => {
  t.mock.method(console, "log", () => {});
  const { graphError, selected, fellBack, lexicalOnly } = await main();
  assert.ok(graphError instanceof MemoryGraphError);
  assert.equal(graphError.code, "MEMGRAPH_INVALID_CONFIG");
  assert.equal(selected?.record.content, "Refund approval needs a manager.");
  assert.equal(selected?.selection?.fallback, "full");
  assert.equal(selected?.selection?.error, "selector_error");
  assert.equal(fellBack.length, 1);
  assert.equal(fellBack[0]?.record.content, "Refund approval needs a manager.");
  assert.equal(lexicalOnly.length, 1);
  assert.equal(lexicalOnly[0]?.record.content, "Refund approval needs a manager.");
});
