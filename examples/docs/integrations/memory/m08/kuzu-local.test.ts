// CI does not install `kuzu`. The first test checks the error the example raises without it. The
// rest serve the in-process stand-in (stand-ins-kuzu-local.ts) wherever `import("kuzu")` runs, so the
// example runs end to end through the store's real code: open() creates the two node tables, each
// record is a row holding its exact JSON, and the graph leg reaches the launch record through
// "Project Atlas".
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { KuzuLocalMemoryStore, MemoryStoreOptionalDependencyError } from "@omega/memory";
import { main } from "./kuzu-local.ts";
import { databases, opened } from "./stand-ins-kuzu-local.ts";
import { standInKuzu } from "./stand-ins-optional-package.ts";
import { pageOutputAfter } from "../live-output.ts";

test("without kuzu, open throws a named error with the install line", async () => {
  const error = await main("/tmp/omega-docs-kuzu-absent").then(
    () => assert.fail("opened without the package"),
    (caught: unknown) => caught
  );
  assert.ok(error instanceof MemoryStoreOptionalDependencyError);
  assert.equal(error.reason, "absent");
  assert.equal(error.packageName, "kuzu");
  assert.equal(error.certifiedVersion, "0.11.3");
  assert.equal(error.installCommand, "npm install kuzu@0.11.3");
  assert.match(error.message, /^KuzuLocalMemoryStore requires the optional package kuzu, which is not installed\./);
});

test("with kuzu in place, the graph leg reaches the second record", async (t) => {
  standInKuzu();
  const log = t.mock.method(console, "log", () => {});
  const hits = await main("./omega-kuzu");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/kuzu-local.md", "examples/docs/integrations/memory/m08/kuzu-local.ts"), "prints what the page shows");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "9.50 Priya Raman leads Project Atlas.",
    "2.80 Project Atlas ships to customers in October."
  ]);
  assert.match(hits[1]!.reason ?? "", /1 hop away via "project atlas"/);
  assert.deepEqual(opened, [{ path: resolve("./omega-kuzu"), bufferManagerSize: 0, enableCompression: true, readOnly: false, maxDBSize: 0 }]);
  const tables = databases.get("./omega-kuzu")!;
  assert.deepEqual([...tables.keys()], ["OmegaRecord", "OmegaVector"]);
  const rows = [...tables.get("OmegaRecord")!.rows.values()];
  assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3]);
  for (const row of rows) {
    const text = String(row.document);
    assert.equal(text, JSON.stringify(JSON.parse(text)), "the record is one exact JSON string");
  }
});

test("a reopened store continues the insertion order, and describes itself as exact-only", async (t) => {
  standInKuzu();
  t.mock.method(console, "log", () => {});
  await main("./omega-kuzu-reopen");
  const reopened = await KuzuLocalMemoryStore.open("./omega-kuzu-reopen");
  await reopened.put({ scope: "global", content: "Fourth.", tags: [], importance: 0.5 });
  const rows = [...databases.get("./omega-kuzu-reopen")!.get("OmegaRecord")!.rows.values()];
  assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3, 4]);
  const described = reopened.describe();
  assert.equal(described.retrievalMode, "exact");
  assert.equal(described.capabilities.vectorSearch, true);
  assert.equal(described.capabilities.relationGraph, false, "the graph leg is off on this store");
  assert.equal(described.capabilities.operationLog, false);
  assert.equal(described.capabilities.sharedBlocks, false);
  await reopened.close();
});
