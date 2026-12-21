import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import type { JsonObject } from "./index.js";

type Store = {
  put(ns: readonly string[], key: string, value: JsonObject): Promise<void>;
  search(prefix: readonly string[], options?: { filter?: JsonObject; limit?: number; offset?: number }): Promise<unknown[]>;
  listNamespaces(options?: { prefix?: readonly string[]; suffix?: readonly string[]; maxDepth?: number; limit?: number; offset?: number }): Promise<string[][]>;
  close?(): void;
};
const { InMemoryWorkflowStore, SqliteWorkflowStore } = core as unknown as {
  InMemoryWorkflowStore: new () => Store;
  SqliteWorkflowStore: new (options: { path: string }) => Store;
};

const dir = mkdtempSync(join(tmpdir(), "omega-workflow-store-scale-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());
let files = 0;

/** 1,000 items across 5 tenants x 10 kinds x 4 buckets, each with a distinct write time order. */
async function seed(store: Store): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    await store.put([`tenant${i % 5}`, `kind${Math.floor(i / 5) % 10}`, `b${Math.floor(i / 50) % 4}`], `k${i}`, { n: i, even: i % 2 === 0 });
  }
}

// Seeding is 1,000 durable commits (each put is its own BEGIN IMMEDIATE ... COMMIT, about 4 fsyncs in rollback-journal
// mode): about 3.4 s alone on a fleet VM and 6.3 s to 6.7 s inside the full `vitest run memory sqlite ingest` run, where
// other files share the disk. Each of the two tests below seeded its own file, so each spent its whole 5 s
// default on setup. They only read, so they share one seeded pair, built once here. The seed took 14.1 s when that run
// shared the VM with a full cli `src/chat` run and a second core run (load average about 25 on 8 vCPUs); the 60 s
// budget for the disk-bound seed is over 4x that measurement.
const SEED_BUDGET_MS = 60_000;
let memory: Store, sqlite: Store;
beforeAll(async () => {
  memory = new InMemoryWorkflowStore(); sqlite = new SqliteWorkflowStore({ path: join(dir, `seeded-${files++}.db`) });
  await seed(memory); await seed(sqlite);
}, SEED_BUDGET_MS);
afterAll(() => sqlite.close?.());

describe("SqliteWorkflowStore at scale", () => {
  it("returns the same search and namespace results as InMemoryWorkflowStore on 1,000 items", async () => {
    const keys = (items: unknown[]) => (items as { namespace: string[]; key: string; value: JsonObject }[]).map((i) => [i.namespace, i.key, i.value]);
    for (const prefix of [[], ["tenant1"], ["tenant1", "kind3"], ["tenant1", "kind3", "b3"], ["tenant1", "kind"], ["nope"]]) {
      for (const options of [{}, { limit: 7 }, { limit: 5, offset: 3 }, { filter: { even: true }, limit: 20 }, { filter: { n: 13 } }]) {
        expect(keys(await sqlite.search(prefix, options))).toEqual(keys(await memory.search(prefix, options)));
      }
    }
    for (const options of [{}, { prefix: ["tenant2"] }, { suffix: ["b1"] }, { prefix: ["tenant2"], suffix: ["b1"] }, { maxDepth: 2 }, { maxDepth: 1, limit: 3, offset: 1 }, { prefix: ["tenant9"] }]) {
      expect(await sqlite.listNamespaces(options)).toEqual(await memory.listNamespaces(options));
    }
  });

  it("reads only the rows under the prefix from SQL, not the whole table", async () => {
    const store = sqlite;
    let rows = 0;
    const all = StatementSync.prototype.all;
    vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...args: unknown[]) {
      const result = all.apply(this, args as never) as unknown[];
      rows += result.length;
      return result;
    });
    const found = await store.search(["tenant1", "kind3"], { limit: 5 });
    expect(found).toHaveLength(5);
    expect(rows).toBeLessThanOrEqual(20); // 1,000 items; only 20 live under tenant1/kind3
    rows = 0;
    await store.listNamespaces({ prefix: ["tenant1"] });
    expect(rows).toBeLessThanOrEqual(40); // distinct namespaces only: at most 10 kinds x 4 buckets under a tenant
  });

  it("waits for a locked file instead of failing at once (busy_timeout)", () => {
    const sql: string[] = [];
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, text: string) {
      sql.push(text);
      return exec.call(this, text);
    });
    new SqliteWorkflowStore({ path: join(dir, `busy-${files++}.db`) }).close?.();
    expect(sql.some((text) => /busy_timeout\s*=\s*[1-9]\d*/i.test(text))).toBe(true);
  });

  it("names the path in the error for a file that cannot be opened", () => {
    const bad = join(dir, "missing-directory", "store.db");
    expect(() => new SqliteWorkflowStore({ path: bad })).toThrow(/SqliteWorkflowStore could not open/);
    expect(() => new SqliteWorkflowStore({ path: bad })).toThrow(/missing-directory/);
  });
});
