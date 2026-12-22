// Both sizes reach Kuzu's Database constructor, `(path, bufferPoolSize, true, false,
// maxDatabaseSize)`, in bytes. Omitted, both are passed as 0. With `database` or `connection` given,
// the store opens no database, so the sizes are not used at all.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { KuzuLocalMemoryStore, openKuzuLocalDatabase } from "@omega/memory";
import { opened } from "../../stand-ins-kuzu-local.ts";
import { standInKuzu } from "../../stand-ins-optional-package.ts";
import { main } from "./sizes.ts";

standInKuzu();

test("the sizes reach the Database constructor in bytes", async () => {
  assert.equal(await main("./omega-kuzu-sized"), 1);
  assert.deepEqual(opened.at(-1), {
    path: resolve("./omega-kuzu-sized"),
    bufferManagerSize: 268435456,
    enableCompression: true,
    readOnly: false,
    maxDBSize: 1073741824
  });
});

test("omitted, both sizes are passed as 0", async () => {
  const store = await KuzuLocalMemoryStore.open("./omega-kuzu-default");
  await store.close();
  const { bufferManagerSize, maxDBSize } = opened.at(-1)!;
  assert.deepEqual({ bufferManagerSize, maxDBSize }, { bufferManagerSize: 0, maxDBSize: 0 });
});

test("with database or connection given, the sizes are ignored", async () => {
  const database = await openKuzuLocalDatabase("./omega-kuzu-shared");
  const before = opened.length;
  const sizes = { bufferPoolSize: 1, maxDatabaseSize: 1 };
  await (await KuzuLocalMemoryStore.open("./omega-kuzu-shared", { ...sizes, database })).close();
  await (await KuzuLocalMemoryStore.open("./omega-kuzu-shared", { ...sizes, connection: database.connect() })).close();
  assert.equal(opened.length, before, "no Database was opened for either store");
});
