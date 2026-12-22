// "Migrate from LangChain": a tool that keeps its Zod schema, passed as `schema`. The page says tool() derives the JSON Schema when
// you call it. The repo pins a Zod with the Standard JSON Schema hook (zod 4), so the example must load and derive its schema; a Zod
// without the hook (3.25) makes tool() throw a TypeError, which this test now reports as a failure instead of accepting.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolRegistry, type ToolExecutionContext } from "@omega/core";
import { searchDatabase } from "./standard-schema-tool.ts";

const context = { runId: "standard-schema-tool" } as ToolExecutionContext;

test("the tool derives its input schema from the Zod schema and runs a valid call", async () => {
  assert.equal(searchDatabase.name, "search_database");
  assert.deepEqual(searchDatabase.inputSchema.required, ["query"]);
  assert.deepEqual(Object.keys(searchDatabase.inputSchema.properties as Record<string, unknown>).sort(), ["limit", "query"]);
  const registry = new ToolRegistry({ validateInput: true }).register(searchDatabase);
  const ok = await registry.execute("search_database", { query: "boots", callId: "call-1" }, context);
  assert.equal(ok.ok, true);
  assert.equal(ok.content, "Found 10 results for 'boots'");
  const bad = await registry.execute("search_database", { query: "boots", limit: "5", callId: "call-2" }, context);
  assert.equal(bad.ok, false);
});
