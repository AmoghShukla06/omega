import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8 writer H6, delta review #18593 O-1 (fi-security: P2 REGRESSION, 57657cd9 R3(b): an ordinary own round trip that verifies at REL must
// verify): on a SqliteMemoryStore, exportSnapshot, a plain delete, redactMemoryOperations(id), then verifiablyDeleteMemory gave verified:false on every
// retry ("still names the erased id or holds its text") though no table held the canary. What still named the id: the export's own snapshot.create
// row (its manifest ref of the record). The redaction scrubbed the id's own rows first, reducing the placing plain delete to a stub, so the snapshot
// guard found no place for the id and left the row counted. The redaction of an id with no live record notes the place its own newest store-written
// delete gives (the one predicate: the single-organization gate, not through a tenant view) before the scrub, as the erase of an id with no live
// record does (H3). Paired negatives stay counted (verified:false): an organization on a record (the single-org gate off) and another org's copy of
// the text left in a log row.
// Evidence class: deterministic fixtures through public entry points (SqliteMemoryStore put, delete, exportSnapshot, redactMemoryOperations,
// listOperations; verifiablyDeleteMemory); the another-org row is one crafted log row (the store's own state is trusted). No model, no network.
// Synthetic canaries only.

const CANARY = "ZZV38H6_O1_SQLITE_SYNTH_CANARY";
const base = {
  scope: "agent" as const,
  kind: "semantic" as const,
  agentId: "a1",
  tags: [] as string[],
  importance: 0.5,
};
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "sqlite-memory" | "sqlite-file";
type Db = {
  prepare(sql: string): { all(...args: unknown[]): unknown[]; run(...args: unknown[]): unknown };
};
async function open(kind: Kind): Promise<SqliteMemoryStore> {
  let store: SqliteMemoryStore;
  if (kind === "sqlite-memory") store = await SqliteMemoryStore.open(":memory:");
  else {
    const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38h6-o1-"));
    dirs.push(dir);
    store = await SqliteMemoryStore.open(join(dir, "mem.db"));
  }
  stores.push(store);
  return store;
}
const dbOf = (store: SqliteMemoryStore): Db => (store as unknown as { db: Db }).db;
/** Every row of every table that holds the canary, as `table: row` strings. */
function tablesHolding(store: SqliteMemoryStore): string[] {
  const db = dbOf(store),
    out: string[] = [];
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name: string }[])
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all())
      if (JSON.stringify(row).includes(CANARY)) out.push(`${name}: ${JSON.stringify(row)}`);
  return out;
}
type Variant =
  "own" | "org on the record (single-org gate off)" | "another org's copy left in a log row";

/** Bo and Ana put; exportSnapshot; Ana plainly deleted; redactMemoryOperations(Ana); then the variant's residual; then verifiablyDeleteMemory twice (a retry). */
async function roundTrip(kind: Kind, variant: Variant) {
  const store = await open(kind);
  const org = variant === "org on the record (single-org gate off)" ? { orgId: "acme" } : {};
  await store.put({ ...base, ...org, content: "Bo keeps a plain note" });
  const ana = await store.put({ ...base, ...org, content: `Ana keeps ${CANARY}` });
  await store.exportSnapshot();
  expect(await store.delete(ana.id), "fixture: the plain delete").toBe(true);
  await store.redactMemoryOperations(ana.id);
  if (variant === "another org's copy left in a log row") {
    const at = new Date().toISOString();
    dbOf(store)
      .prepare(
        "INSERT INTO omega_memory_operations (id, kind, created_at, memory_id, after_json) VALUES (?, 'record.put', ?, ?, ?)",
      )
      .run(
        "memop_h6_o1_globex_copy",
        at,
        ana.id,
        JSON.stringify({
          ...base,
          id: ana.id,
          orgId: "globex",
          content: `Ana keeps ${CANARY}`,
          createdAt: at,
          updatedAt: at,
        }),
      );
  }
  const first = await verifiablyDeleteMemory(store, ana.id, FAST);
  const retry = await verifiablyDeleteMemory(store, ana.id, FAST);
  return { store, anaId: ana.id, first, retry };
}

describe("delta review #18593 O-1 (v3.8 H6) SQLite: export, plain delete, redact, then verifiablyDeleteMemory verifies an ordinary own round trip", () => {
  for (const kind of ["sqlite-memory", "sqlite-file"] as const) {
    it(`h6 o1 RED [${kind}] [own round trip]: verified:true on the first call and on a retry; no table holds the canary`, async () => {
      const { store, first, retry } = await roundTrip(kind, "own");
      expect(tablesHolding(store), "a table holds the canary").toEqual([]);
      expect(first, "the own round trip").toMatchObject({
        verified: true,
        auditContentResidual: false,
      });
      expect(retry.verified, "the retry").toBe(true);
    });
    it(`h6 o1 paired negative [${kind}] [org on the record (single-org gate off)]: stays verified:false (counted)`, async () => {
      const { first, retry } = await roundTrip(kind, "org on the record (single-org gate off)");
      expect(first.verified).toBe(false);
      expect(retry.verified).toBe(false);
    });
    it(`h6 o1 paired negative [${kind}] [another org's copy left in a log row]: stays verified:false and the copy keeps its bytes`, async () => {
      const { store, first, retry } = await roundTrip(kind, "another org's copy left in a log row");
      expect(first.verified).toBe(false);
      expect(retry.verified).toBe(false);
      expect(
        tablesHolding(store).filter(
          (row) => row.includes("memop_h6_o1_globex_copy") && row.includes("globex"),
        ),
        "another org's copy was written",
      ).toHaveLength(1);
    });
  }
});
