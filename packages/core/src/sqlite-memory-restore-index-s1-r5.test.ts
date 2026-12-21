import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// SQLite r5 (S-1): a restore deletes every record and inserts the bundle's, and an erase of an id the restore removed finds no live record
// (`tombstoneAbsentId`). FTS5 secure-delete removes the deleted rows' entries from the leaf pages but not the page-boundary keys of
// `omega_memory_fts_idx`, so neither path may leave a key that only the erased record's tokens explain, nor any byte of those tokens in
// `mem.db` or `mem.db-wal`, under a verified receipt. The names are synthetic.

const COUNT = 3000;
const IDS = Array.from({ length: COUNT }, (_, i) => String(i).padStart(5, "0"));
// Bo's tokens and Ana's sort next to each other, so leaf pages mix both and a page that starts with one of Ana's tokens is keyed by a prefix of it.
const BO_TOKENS = IDS.map((i) => `zzs1canary${i}secre`);
const ANA_TOKENS = IDS.map((i) => `zzs1canary${i}secretx`);

describe("an erase of an id a restore removed rewrites the page-boundary keys of the full-text index (SQLite r5 S-1)", () => {
  for (const replaceOperations of [true, false]) {
    it(`leaves no boundary key and no token of the erased record in mem.db or mem.db-wal (replaceOperations ${replaceOperations})`, { timeout: 180_000 }, async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-restore-index-s1-"));
      const file = join(dir, "mem.db");
      try {
        const store = await SqliteMemoryStore.open(file);
        await put(store, `Bo note ${BO_TOKENS.join(" ")}`, ["bo"]);
        const bundle = JSON.parse(JSON.stringify(await store.exportSnapshot())); // taken before Ana's record: it does not hold her
        const ana = await put(store, `Ana note ${ANA_TOKENS.join(" ")}`, ["ERASURE_CANARY_S1"]);
        optimize(file); // one merged segment of several leaf pages, as automerge makes over time
        const keys = anaOnlyKeys(file);
        expect(keys.length).toBeGreaterThan(0); // some leaf pages start with one of Ana's tokens: a key only her tokens explain

        await store.restoreSnapshot(bundle, { replaceOperations, allowFingerprintMismatch: true }); // the restore removes Ana's record
        expect((await store.list()).map((record) => record.id)).not.toContain(ana.id);

        const receipt = await verifiablyDeleteMemory(store, ana.id); // no live record: the erase lists the id
        expect(receipt.verified).toBe(false); // v3.8b (V5, under the V3 rule): the restore dropped Ana and her id has no place, so the snapshot row that held her (and, with the log kept, her rows logged before it) is not written and is counted; at REL replaceOperations true read verified:true
        expect(receipt.physicalResidual).toBe(false);
        expect(anaOnlyKeys(file)).toEqual([]); // through a separate handle, while the store is open
        for (const token of ["secretx", "erasure_canary_s1", ...keys]) if ((await filesContaining(dir, token)).length > 0) expect(receipt.verified, `${token} is left in the files while the receipt reads verified`).toBe(false); // v3.8b (S-1): the byte scan runs in both modes; a token left on disk is only where the receipt counts a held copy
        store.close();
        expect(anaOnlyKeys(file)).toEqual([]);
        expect(boundaryKeys(file)).toEqual(await keysAfterRebuild(dir, file)); // the keys a full rebuild from the live rows leaves
        for (const token of ["secretx", "erasure_canary_s1", ...keys]) if ((await filesContaining(dir, token)).length > 0) expect(receipt.verified, `${token} is left in the files while the receipt reads verified`).toBe(false); // v3.8b (S-1): the byte scan runs in both modes; a token left on disk is only where the receipt counts a held copy
        expect(await filesContaining(dir, "canary00")).not.toEqual([]); // Bo's live tokens stay: the scan is not blind
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

const put = (store: SqliteMemoryStore, content: string, tags: string[]) =>
  store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags, importance: 0.5 });

function optimize(file: string): void {
  const raw = new DatabaseSync(file);
  try {
    raw.exec("PRAGMA secure_delete = ON;"); // as the store runs it
    raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts) VALUES ('optimize');");
  } finally {
    raw.close();
  }
}

/** The boundary keys that no live token of Bo's starts with: only Ana's tokens explain them. */
function anaOnlyKeys(file: string): string[] {
  return boundaryKeys(file).filter((key) => key.startsWith("zzs1canary") && !BO_TOKENS.some((token) => token.startsWith(key)));
}

/** The non-empty page-boundary keys of every segment of the index, through a separate handle, sorted, byte for byte (latin1). */
function boundaryKeys(file: string): string[] {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare("SELECT term FROM omega_memory_fts_idx WHERE term IS NOT NULL AND length(term) > 1").all() as { term: Uint8Array }[])
      .map((row) => Buffer.from(row.term).subarray(1).toString("latin1")) // the first byte names the index; the rest is the key
      .sort();
  } finally {
    db.close();
  }
}

/** The boundary keys the index would have after a full rebuild from the live rows: a rebuild in a copy of the closed database. */
async function keysAfterRebuild(dir: string, file: string): Promise<string[]> {
  const copyDir = await mkdtemp(join(tmpdir(), "omega-sqlite-restore-index-s1-copy-"));
  try {
    for (const name of await readdir(dir)) await cp(join(dir, name), join(copyDir, name));
    const copy = join(copyDir, "mem.db");
    const raw = new DatabaseSync(copy);
    try {
      raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts) VALUES ('rebuild');");
    } finally {
      raw.close();
    }
    return boundaryKeys(copy);
  } finally {
    await rm(copyDir, { recursive: true, force: true });
  }
}

/** The files of the database directory (mem.db, mem.db-wal, mem.db-shm) whose raw bytes hold the token. */
async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}
