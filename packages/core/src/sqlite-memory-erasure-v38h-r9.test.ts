import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  verifiablyDeleteMemory,
  type MemoryConnector,
  type MemorySnapshotBundle,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8h (review #18314 R-9): an ordinary single-tenant user's backup restored after an erase. A default store (no tenancy option):
// put Ana, plain delete, export the backup, erase Ana, restore the backup. Ana's erased text must land in NO log row after the restore:
// not her own record.put / record.delete rows, not the restore's own snapshot.restore row, not any row (REL and V37 parity), and the
// re-verify must not read verified:true while any row holds it. Synthetic names; canary ERASURE_CANARY_V38H_*; no network.

const ANA = "Ana keeps ERASURE_CANARY_V38H_R9";
const BO = "Bo keeps a plain note";
const base = {
  scope: "agent" as const,
  kind: "semantic" as const,
  agentId: "a1",
  tags: [],
  importance: 0.5,
};
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omega-v38h-r9-"));
  dirs.push(dir);
  return dir;
}
async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir))
    if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}

type Kind = "sqlite-memory" | "sqlite-file" | "inmemory" | "file";
type Store = MemoryConnector & { close?: () => void };
async function openStore(kind: Kind, dir: string): Promise<Store> {
  if (kind === "sqlite-memory") return SqliteMemoryStore.open(":memory:");
  if (kind === "sqlite-file") return SqliteMemoryStore.open(join(dir, "mem.db"));
  if (kind === "inmemory") return new InMemoryMemoryStore();
  return new FileMemoryStore(join(dir, "memory.json"), { encryption: false });
}
const reopenable = (kind: Kind): boolean => kind === "sqlite-file" || kind === "file";
const clone = (bundle: MemorySnapshotBundle): MemorySnapshotBundle =>
  JSON.parse(JSON.stringify(bundle)) as MemorySnapshotBundle;

interface Outcome {
  readonly rows: readonly string[];
  readonly verified: boolean;
  readonly files: readonly string[];
}
type Variant = "plain" | "reopen" | "two-backups" | "live-erase";
async function r9(
  kind: Kind,
  replaceOperations: boolean,
  variant: Variant,
): Promise<Outcome & { readonly landed: readonly string[] }> {
  const dir = await freshDir();
  let store = await openStore(kind, dir);
  await store.put({ ...base, content: BO });
  const ana = await store.put({ ...base, content: ANA });
  const first = clone(await store.exportSnapshot());
  if (variant !== "live-erase") await store.delete(ana.id); // a plain delete: the log still holds the record
  const exported = clone(await store.exportSnapshot()),
    backup =
      variant === "live-erase"
        ? { ...exported, records: exported.records.filter((record) => record.id !== ana.id) }
        : exported; // live-erase: a backup of the log, Ana's record left out (a proven place: Ana is live at her erase)
  await verifiablyDeleteMemory(store, ana.id, FAST);
  const kept = (await store.listOperations({ limit: 10_000 }))
    .map((op) => JSON.stringify(op))
    .filter((op) => op.includes("ERASURE_CANARY_V38H_R9")); // what the erase itself left (review R-3, the memory-side guard)
  if (variant === "reopen" && reopenable(kind)) {
    store.close?.();
    store = await openStore(kind, dir);
  }
  if (variant === "two-backups")
    await store
      .restoreSnapshot(first, { replaceOperations, allowFingerprintMismatch: true })
      .catch(() => undefined); // the older backup holds Ana live: an erased id refuses it
  await store.restoreSnapshot(backup, { replaceOperations, allowFingerprintMismatch: true });
  if (variant === "two-backups")
    await store.restoreSnapshot(backup, { replaceOperations, allowFingerprintMismatch: true });
  const after = await store.listOperations({ limit: 10_000 });
  const landed = after
    .filter(
      (op) =>
        JSON.stringify(op).includes("ERASURE_CANARY_V38H_R9") && !kept.includes(JSON.stringify(op)),
    )
    .map((op) => `${op.kind}${op.memoryId === ana.id ? ":ana" : ""}`);
  const rows = after
    .filter((op) => JSON.stringify(op).includes("ERASURE_CANARY_V38H_R9"))
    .map((op) => `${op.kind}${op.memoryId === ana.id ? ":ana" : ""}`);
  const verified = (await verifiablyDeleteMemory(store, ana.id, FAST)).verified;
  store.close?.();
  return {
    rows,
    verified,
    files: reopenable(kind) ? await filesContaining(dir, "ERASURE_CANARY_V38H_R9") : [],
    landed,
  };
}

// Columns (REL 1cc1eca8 | V37 521a7cdd | fold 85a9be6d | v3.8h head), by kind; "lands" = the restore writes the erased text into a row:
// SQLite (:memory: and file): lands 0 | 0 | 10/10 plain-delete cells | 0. File: 0 | 0 | 0 | 0. In-memory: OPEN, memory-side (packages/memory/src
// restore path: the restore's own snapshot.restore row holds the text at the fold and here; it.skip below, writer H2).
// REL parity in full (no row holds the text, the re-verify reads verified:true): the live-erase cells pass at REL, V37 and here; at the fold the
// SQLite replaceOperations:true cells read verified:false. After a PLAIN delete, the erase itself (not the restore) leaves Ana's own record.put
// and record.delete (review R-3: the memory-side erase guard holds no place for the id); that half is OPEN for packages/memory/src (it.skip).
const KINDS: readonly Kind[] = ["sqlite-memory", "sqlite-file", "file", "inmemory"];
const VARIANTS = ["plain", "reopen", "two-backups", "live-erase"] as const;
const OPEN_MEMORY_SIDE = (kind: Kind): boolean => kind === "inmemory"; // the in-memory store's restore scrub is packages/memory/src (OPEN, writer H2)
describe("v3.8h R-9: a backup restored after an erase writes the erased text into no row", () => {
  for (const kind of KINDS)
    for (const variant of VARIANTS)
      for (const replaceOperations of [false, true]) {
        if (variant === "reopen" && !reopenable(kind)) continue;
        it(`${kind} ${variant} replaceOperations ${replaceOperations}: the restore lands no erased text in any row`, async () => {
          const outcome = await r9(kind, replaceOperations, variant);
          expect(outcome.landed, "the restore wrote the erased text into a row").toEqual([]);
        });
      }
});

describe("v3.8h R-9: REL parity, an erase then a backup restore leaves no row holding the text and re-verifies true", () => {
  for (const kind of KINDS)
    for (const variant of VARIANTS)
      for (const replaceOperations of [false, true]) {
        if (variant === "reopen" && !reopenable(kind)) continue;
        // OPEN (review R-3, packages/memory/src, writer H2): after a plain delete the erase guard places no id, so the erase leaves Ana's own entries.
        it(`${kind} ${variant} replaceOperations ${replaceOperations}`, async () => {
          const outcome = await r9(kind, replaceOperations, variant);
          expect({ rows: outcome.rows, verified: outcome.verified, files: outcome.files }).toEqual({
            rows: [],
            verified: true,
            files: [],
          });
        });
      }
});
