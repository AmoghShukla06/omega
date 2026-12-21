// Each fix on the Memory troubleshooting page, run: the failure is gone and the fix does what the page says.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defineHarness } from "@omega/core";
import { createMemoryEventLog, createMemoryScopeRef, FileMemoryStore, MemoryFileLockError } from "@omega/memory";
import { main as eventLog } from "./fix-event-log.ts";
import { main as lock, putWithRetry } from "./fix-lock.ts";
import { main as processMemory } from "./fix-process-memory.ts";
import { main as promotion } from "./fix-promotion.ts";
import { main as tenant } from "./fix-tenant.ts";
import { main as repair } from "./repair-envelope.ts";
import { poisonedStore } from "./what-you-see.ts";

function dir(t: { after: (fn: () => void) => void }): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "omega-hl2-memory-")));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("fix-tenant: the record is stored, and a search that names the owner finds it", async (t) => {
  const file = join(dir(t), "memory.json");
  assert.deepEqual(await tenant(file), ["Prefers answers in French"]);
  const other = await new FileMemoryStore(file).search({ text: "french", scopes: ["user"], ownerId: "bob" });
  assert.equal(other.length, 0);
});

test("repair-envelope: search works again, both records survive, and a backup is left", async (t) => {
  const file = await poisonedStore(dir(t));
  const { repaired, store } = await repair(file);
  assert.equal(repaired, 1);
  assert.ok(existsSync(`${file}.bak`));
  const hits = await store.search({ text: "staging", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Staging deploys first"]);
  assert.equal((await store.list()).length, 2);
});

test("fix-lock: a lock error is retried, and any other error is thrown at once", async (t) => {
  const file = join(dir(t), "memory.json");
  const store = new FileMemoryStore(file);
  const put = store.put.bind(store);
  let calls = 0;
  store.put = async (record) => {
    calls += 1;
    if (calls === 1) throw new MemoryFileLockError("Timed out after 30000 ms waiting for the memory file lock; refusing to write without it.", file);
    return put(record);
  };
  const stored = await lock(store);
  assert.equal(calls, 2);
  assert.equal(stored.content, "Deploys run on Fridays");
  store.put = async () => { throw new Error("disk full"); };
  await assert.rejects(putWithRetry(store, stored), { message: "disk full" });
});

test("fix-event-log: a healthy log opens; a damaged one refuses to open instead of dropping lines", async (t) => {
  const filePath = join(dir(t), "events.jsonl");
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const log = createMemoryEventLog({ filePath });
  for (const text of ["one", "two", "three"]) log.append({ kind: "observe", scope, producer: { id: "desk", source: "user" }, content: { text } });
  assert.equal(eventLog(filePath), 3);
  const lines = readFileSync(filePath, "utf8").trimEnd().split("\n");
  writeFileSync(filePath, `${lines[0]}\n{"broken\n${lines[2]}\n`);
  assert.throws(() => eventLog(filePath), (error: Error & { code?: string }) => error.code === "MEV_CORRUPT_PERSISTENCE");
});

test("fix-promotion and fix-process-memory: the claim is durable, and the second run reads the first run's note", async (t) => {
  const root = dir(t);
  const harness = await defineHarness({ name: "desk", rootDir: join(root, "state"), sandboxOptions: { baseDir: root }, sandbox: "local" }).start();
  t.after(() => harness.stop());
  assert.equal(await promotion(harness), "durable");
  assert.deepEqual(await processMemory(harness), { first: [], second: ["the build cache lives in .cache/"] });
});
