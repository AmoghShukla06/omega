import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  canonicalMemoryJson, createMemorySnapshotBundle, createMemoryVersionSnapshot, createTenantScopedMemoryStore, memoryContentSha256,
  Mem0Memory, memoryOperationChain, memoryRecordToJson, redactMemoryOperationContent, verifiablyDeleteMemory,
  type JsonObject, type MemoryBundleOperation, type MemoryOperation, type MemoryRecord, type MemorySnapshotBundle
} from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

// Ruling (fi-security, binding): SQLite holds no key, so at erase it DROPS every content-derived value: record, actor and payload
// digests, memv_/memb_ fingerprints and any operationChain hashes or head inside snapshot rows, legacy rows and rows a restore
// re-inserts. It never keys them. The keyed pre-erase-head and forged-pair checks do not apply: SQLite has no chain table, no hash
// column, and its export carries no operationChain. Synthetic fixtures only (Ana, Bo, Cy); no live provider.

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const scratch = async () => { const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-nodigest-")); dirs.push(dir); return join(dir, "mem.db"); };

const AT = "2026-10-01T00:00:00.000Z";
const ADMIN = { userId: "platform-admin" };
const ANA_ACTOR = { agentId: "ana-agent-ERASURE_CANARY_4", userId: "ana-user-ERASURE_CANARY_5", metadata: { note: "ana note ERASURE_CANARY_6" } };
const envelopeKeys = ["id", "kind", "createdAt", "memoryId", "blockId", "linkId"];

type Db = { prepare(sql: string): { run(...values: unknown[]): unknown; all(...values: unknown[]): unknown[] } };
const dbOf = (store: SqliteMemoryStore): Db => (store as unknown as { db: Db }).db;

/** The bytes of the database and its write-ahead files, as one latin1 string a needle can be searched in. */
async function rawBytes(file: string): Promise<string> {
  const parts: Buffer[] = [];
  for (const name of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(name)) parts.push(await readFile(name));
  return Buffer.concat(parts).toString("latin1");
}

const fnv1a32 = (text: string): Buffer => {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(text, "utf8")) { hash ^= byte; hash = Math.imul(hash, 0x01000193) >>> 0; }
  const out = Buffer.alloc(4); out.writeUInt32BE(hash >>> 0); return out;
};
const digestsOf = (text: string): Buffer[] => [
  createHash("sha256").update(text, "utf8").digest(), createHash("sha1").update(text, "utf8").digest(),
  createHash("md5").update(text, "utf8").digest(), fnv1a32(text)
];
/** Every encoding a holder without a key would look for: hex, HEX, base64 and base64url. */
const encodings = (bytes: Buffer): string[] => [bytes.toString("hex"), bytes.toString("hex").toUpperCase(), bytes.toString("base64"), bytes.toString("base64url")];

/** The texts an unkeyed holder hashes for a record: its JSON, each field, and the raw content (canonical and plain JSON forms). */
function subjectsOf(record: MemoryRecord, extra: readonly unknown[] = []): string[] {
  const json = memoryRecordToJson(record);
  const values: unknown[] = [json, record.content, record.tags, record.metadata, record.scope, record.ownerId, record.orgId, record.agentId, record.workspaceId, record.sessionId, ...extra];
  return [...new Set([record.content, ...values.filter((value) => value !== undefined).flatMap((value) => [
    typeof value === "string" ? value : canonicalMemoryJson(value as never), JSON.stringify(value)])])];
}
/** The needles for a set of subjects: every digest of every subject in every encoding. */
const needlesOf = (subjects: readonly string[]): Map<string, string> => {
  const needles = new Map<string, string>();
  for (const subject of subjects) digestsOf(subject).forEach((bytes, i) => encodings(bytes).forEach((needle, j) => needles.set(needle, `${["sha256", "sha1", "md5", "fnv1a32"][i]}/${["hex", "HEX", "base64", "base64url"][j]} of ${subject.slice(0, 40)}`)));
  return needles;
};
const hits = (haystack: string, needles: ReadonlyMap<string, string>): string[] => [...needles].filter(([needle]) => haystack.includes(needle)).map(([, label]) => label);

/** Every 64-hex run (a SHA-256 in hex) in a text. */
const hex64 = (text: string): string[] => text.match(/[0-9a-fA-F]{64}/g) ?? [];

interface Seed { readonly store: SqliteMemoryStore; readonly file: string; readonly ana: MemoryRecord; readonly bo: MemoryRecord; readonly cy: MemoryRecord }

/** Ana (the record to erase), Bo (linked to Ana) and Cy (unrelated), with Ana's actor on her writes, a link, and a snapshot. */
async function seedPlain(): Promise<Seed> {
  const file = await scratch();
  const store = await SqliteMemoryStore.open(file);
  const ana = await store.put({ scope: "user", ownerId: "ana", content: "Ana ERASURE_CANARY_1 keeps refunds by card", tags: ["ERASURE_CANARY_2"], metadata: { note: "ERASURE_CANARY_3" }, importance: 0.5 }, { actor: ANA_ACTOR });
  const bo = await store.put({ scope: "user", ownerId: "bo", content: "Bo keeps a plain note", tags: ["bo"], importance: 0.5 });
  const cy = await store.put({ scope: "user", ownerId: "cy", content: "Cy keeps another note", tags: ["cy"], importance: 0.5 });
  await store.createLink({ sourceId: ana.id, targetId: bo.id, kind: "supports" });
  return { store, file, ana, bo, cy };
}

/** Ana as a held record: a row an older release left with a non-primitive org, repaired by the administrator (the one same-id update SQLite has). */
async function seedHeld(): Promise<Seed> {
  const file = await scratch();
  const store = await SqliteMemoryStore.open(file);
  const bo = await store.put({ scope: "user", ownerId: "bo", orgId: "acme", content: "Bo keeps a plain note", tags: ["bo"], importance: 0.5 });
  const cy = await store.put({ scope: "user", ownerId: "cy", orgId: "acme", content: "Cy keeps another note", tags: ["cy"], importance: 0.5 });
  const row = { id: "mem-held-ana", scope: "user", ownerId: "ana", orgId: ["acme"], content: "Ana ERASURE_CANARY_1 keeps refunds by card", tags: ["ERASURE_CANARY_2"], importance: 0.5, createdAt: AT, updatedAt: AT, metadata: { note: "ERASURE_CANARY_3" } };
  dbOf(store).prepare("INSERT INTO omega_memory (id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json) VALUES (?, NULL, 'user', 'ana', 'acme', NULL, NULL, NULL, ?, ?, 0.5, ?, ?, ?, ?)")
    .run(row.id, row.content, JSON.stringify(row.tags), AT, AT, JSON.stringify(row.metadata), JSON.stringify(row));
  await store.rewriteHeldTenantIds(row.id, { orgId: "acme" }, { actor: { ...ADMIN, metadata: { note: "repair note ERASURE_CANARY_7" } } });
  const ana = (await store.list(undefined, { allTenants: true })).find((record) => record.id === row.id)!;
  await store.createLink({ sourceId: ana.id, targetId: bo.id, kind: "supports" });
  return { store, file, ana, bo, cy };
}

const subjectsOfLog = (operations: readonly MemoryOperation[], id: string): unknown[] => operations.filter((op) => op.memoryId === id).flatMap((op) => [op.before, op.after, op.metadata].filter((part) => part !== undefined));

describe("SQLite erase drops every content-derived value (R1: an unkeyed holder's oracle)", () => {
  it.each([["a put record", seedPlain], ["a repaired held record", seedHeld]] as const)("%s: no hash, fingerprint or digest of the erased record is found in the database, the WAL, the log or an export", { timeout: 60_000 }, async (_name, seed) => {
    const { store, file, ana, bo } = await seed();
    try {
      await store.snapshot();
      const bundleBefore = await store.exportSnapshot();
      const before = await store.listOperations();
      const subjects = [...subjectsOf(ana, subjectsOfLog(before, ana.id)), ...before.filter((op) => op.memoryId === ana.id).flatMap((op) => [canonicalMemoryJson(op as never), JSON.stringify(op)])];
      const needles = needlesOf(subjects);
      for (const entry of bundleBefore.records.filter((record) => record.id === ana.id)) for (const text of subjectsOf(entry)) needlesOf([text]).forEach((label, needle) => needles.set(needle, label));
      const receipt = await verifiablyDeleteMemory(store, ana.id, { actor: ANA_ACTOR });
      expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
      const bytes = await rawBytes(file);
      const ops = await store.listOperations();
      const after = await store.exportSnapshot();
      for (const [where, haystack] of [["database or WAL bytes", bytes], ["listOperations", JSON.stringify(ops)], ["exportSnapshot", JSON.stringify({ ...after, id: undefined, fingerprint: undefined })]] as const) {
        expect(hits(haystack, needles), `a hash of Ana found in the ${where}`).toEqual([]);
        expect(hex64(haystack), `a 64-hex digest remains in the ${where}`).toEqual([]);
        expect(haystack, `the ${where} keeps a *Sha256 key`).not.toMatch(/Sha256"/);
      }
      expect(after.operationChain, "an export carries no operationChain").toBeUndefined();
      // Bo and Cy are not Ana: their own entries stay as they were.
      expect(ops.find((op) => op.memoryId === bo.id && op.kind === "record.put")?.after).toMatchObject({ content: bo.content });
      // The chain-link recompute: nothing in the log or the file is a hash a chain over the earlier log would hold.
      const chain = memoryOperationChain(before);
      for (const hash of [...chain.hashes, chain.head]) expect(`${bytes}${JSON.stringify(ops)}`.includes(hash), "a chain hash of the earlier log remains").toBe(false);
    } finally { store.close(); }
  });
});

describe("SQLite erase keeps the redaction shape digest-free and pinned to the envelope (item 1)", () => {
  it("a redacted entry holds the envelope keys and metadata { redacted: true }, nothing else", { timeout: 60_000 }, async () => {
    const { store, ana } = await seedPlain();
    try {
      const reference = redactMemoryOperationContent({ id: "x", kind: "record.put", createdAt: AT, memoryId: "m", blockId: "b", linkId: "l", before: { a: 1 }, after: { b: 2 } } as MemoryOperation);
      expect(Object.keys(reference).filter((key) => key !== "metadata").sort(), "the shared envelope").toEqual([...envelopeKeys].sort());
      expect(await verifiablyDeleteMemory(store, ana.id, { actor: ANA_ACTOR })).toMatchObject({ verified: true });
      const redacted = (await store.listOperations({ memoryId: ana.id }));
      expect(redacted.map((op) => op.kind)).toEqual(expect.arrayContaining(["record.put", "record.delete"]));
      for (const op of redacted) {
        expect(Object.keys(op).filter((key) => key !== "metadata").every((key) => envelopeKeys.includes(key)), `keys of ${op.kind}: ${Object.keys(op)}`).toBe(true);
        expect(op.metadata, `metadata of ${op.kind}`).toEqual({ redacted: true });
      }
      expect(await store.redactMemoryOperations(ana.id, { includeLinks: true }), "a second pass").toBe(0);
    } finally { store.close(); }
  });

  it("the repair entry of a held record reads as an ADD in the mem0 history once redacted (item 8)", { timeout: 60_000 }, async () => {
    const { store, ana } = await seedHeld();
    try {
      const before = (await store.listOperations({ memoryId: ana.id })).filter((op) => op.kind === "record.put");
      expect(before.some((op) => op.metadata?.["tenantIdRepair"] !== undefined)).toBe(true);
      expect(await verifiablyDeleteMemory(store, ana.id)).toMatchObject({ verified: true });
      const after = (await store.listOperations({ memoryId: ana.id })).filter((op) => op.kind === "record.put");
      expect(after.length).toBe(before.length);
      const history = await new Mem0Memory(store).history(ana.id);
      expect(history.map((entry) => entry.event), "a redacted SQLite repair entry classifies ADD").toEqual(["ADD", "DELETE"]); // the repair is the only put entry: the held row was written by an older release
      expect(after.every((op) => op.before === undefined && JSON.stringify(op.metadata) === JSON.stringify({ redacted: true }))).toBe(true);
    } finally { store.close(); }
  });
});

/** A database shaped by an earlier release: whole-row-reduced snapshot rows and digest-only rows for an id erased then, with seeded digests. */
async function seedLegacy(): Promise<{ store: SqliteMemoryStore; file: string; ana: MemoryRecord; goneId: string; seeded: string[] }> {
  const { store, file, ana } = await seedPlain();
  const goneId = "mem-erased-earlier";
  const sha = (text: string) => createHash("sha256").update(text).digest("hex"), seeded = [sha("legacy-before"), sha("legacy-after"), sha("legacy-actor"), "1a2b3c4d", "5e6f7a8b"];
  const insert = dbOf(store).prepare("INSERT INTO omega_memory_operations (id, kind, created_at, actor_agent_id, actor_user_id, memory_id, block_id, link_id, before_json, after_json, metadata_json) VALUES (?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?)");
  insert.run("legacy-put", "record.put", AT, goneId, null, null, JSON.stringify({ redacted: true, afterSha256: seeded[1], metadataSha256: seeded[0] }));
  insert.run("legacy-del", "record.delete", AT, goneId, null, null, JSON.stringify({ redacted: true, beforeSha256: seeded[0], actorAgentIdSha256: seeded[2], payloadSha256: seeded[1] }));
  insert.run("legacy-fnv", "record.temporal", AT, goneId, null, null, JSON.stringify({ redacted: true, beforeSha256: seeded[3], afterSha256: seeded[4] }));
  insert.run("legacy-snap", "snapshot.restore", AT, null, null, null, JSON.stringify({ redacted: true, beforeSha256: seeded[0], afterSha256: seeded[1], erasedRecordIds: [goneId] }));
  insert.run("legacy-snapshot-ref", "snapshot.create", AT, null, null, JSON.stringify({ id: "memv_deadbeef", fingerprint: "deadbeef", records: [{ id: goneId, redacted: true }, { id: ana.id, fingerprint: "0badf00d", tags: [] }], operationChain: { version: 2, hashes: [seeded[0], seeded[1]], head: seeded[1] } }), JSON.stringify({ erasedRecordIds: [goneId] }));
  dbOf(store).prepare("INSERT OR IGNORE INTO omega_memory_erased_ids (id, org_id, any_tenant, erased_at) VALUES (?, '', 1, ?)").run(goneId, AT);
  return { store, file, ana, goneId, seeded };
}

describe("SQLite erase cleans legacy rows (R2)", () => {
  it("the next erase clears an earlier release's digests; a second pass finds none and writes the same bytes, also after reopen", { timeout: 60_000 }, async () => {
    const { store, file, ana, goneId, seeded } = await seedLegacy();
    let reopened: SqliteMemoryStore | undefined;
    try {
      expect(await verifiablyDeleteMemory(store, ana.id)).toMatchObject({ verified: true }); // v3.8b T1: the own-row guard walks the log in order (created_at, rowid), so Ana's rows after the seeded restore row are hers
      const log = JSON.stringify(await store.listOperations());
      for (const digest of [...seeded, "memv_deadbeef", "deadbeef"]) expect(log, `legacy value ${digest} left in the log`).not.toContain(digest);
      expect((await store.listOperations({ memoryId: goneId })).map((op) => op.metadata), "the legacy rows").toEqual(Array(3).fill({ redacted: true }));
      const bytes = await rawBytes(file);
      for (const digest of [...seeded, "memv_deadbeef", "deadbeef"]) expect(bytes, `legacy value ${digest} left in the file`).not.toContain(digest);
      const rows = () => JSON.stringify(dbOf(store).prepare("SELECT * FROM omega_memory_operations ORDER BY id").all());
      const once = rows();
      expect(await store.redactMemoryOperations(ana.id, { includeLinks: true })).toBe(0);
      expect(await store.redactMemoryOperations(goneId, { includeLinks: true })).toBe(0);
      expect(rows(), "identical bytes").toBe(once);
      store.close();
      reopened = await SqliteMemoryStore.open(file);
      expect(await reopened.redactMemoryOperations(goneId, { includeLinks: true })).toBe(0);
      expect(JSON.stringify(dbOf(reopened).prepare("SELECT * FROM omega_memory_operations ORDER BY id").all())).toBe(once);
    } finally { reopened?.close(); try { store.close(); } catch { /* closed above */ } }
  });
});

describe("SQLite erase drops snapshot fingerprints (R3)", () => {
  it("a memv_/memb_ id or fingerprint recomputed from a guess does not match what the file, the log or an export holds", { timeout: 60_000 }, async () => {
    const { store, file, ana, bo, cy } = await seedPlain();
    try {
      const version = await store.snapshot();
      const bundle = await store.exportSnapshot();
      const ops = await store.listOperations();
      const guesses = new Set<string>([version.id, version.fingerprint, bundle.id, bundle.fingerprint, bundle.snapshot.id, bundle.snapshot.fingerprint]);
      for (const records of [[ana, bo, cy], [ana, bo], [ana], [ana, cy]]) for (let i = 0; i <= ops.length; i += 1) {
        const guess = createMemoryVersionSnapshot({ records, blocks: [], operations: ops.slice(0, i) });
        guesses.add(guess.id); guesses.add(guess.fingerprint);
      }
      for (const record of [ana]) for (const ref of createMemoryVersionSnapshot({ records: [record], blocks: [] }).records) guesses.add(ref.fingerprint);
      expect(await verifiablyDeleteMemory(store, ana.id)).toMatchObject({ verified: true });
      const bytes = await rawBytes(file), log = JSON.stringify(await store.listOperations()), exported = JSON.stringify(await store.exportSnapshot());
      const anaOnly = [...guesses];
      const current = await store.snapshot(); // a fresh id over the surviving records is not a guess about Ana
      for (const guess of anaOnly) {
        if (guess === current.id || guess === current.fingerprint) continue;
        for (const [where, haystack] of [["file", bytes], ["log", log]] as const) expect(haystack.includes(guess), `${guess} (a snapshot id or fingerprint covering Ana) found in the ${where}`).toBe(false);
      }
      expect(exported, "the export holds no record or ref of Ana").not.toContain(ana.content);
      expect(JSON.parse(exported).records.map((record: MemoryRecord) => record.id), "the export holds no record of Ana").not.toContain(ana.id);
      expect(JSON.parse(log).filter((op: MemoryOperation) => op.kind.startsWith("snapshot.")).map((op: MemoryOperation) => op.after?.["records"] ?? op.after).flat().filter((ref: JsonObject | undefined) => ref?.["id"] === bo.id).length, "Bo's own refs are kept").toBeGreaterThan(0);
    } finally { store.close(); }
  });
});

describe("SQLite deletion receipt (R4)", () => {
  // The receipt is returned to the caller and is not written to the SQLite file. SQLite holds no key, so the keyed receipt rule leaves `contentSha256` out
  // (the receipt surfaces are pinned in sqlite-memory-receipt.test.ts). This test pins the file and the log: the plain content sha256 of the erased record is in neither.
  it("the plain content sha256 of the erased record is not in the file or the log", { timeout: 60_000 }, async () => {
    const { store, file, ana } = await seedPlain();
    try {
      const plain = createHash("sha256").update(ana.content).digest("hex");
      await verifiablyDeleteMemory(store, ana.id);
      expect(await rawBytes(file)).not.toContain(plain);
      expect(JSON.stringify(await store.listOperations())).not.toContain(plain);
    } finally { store.close(); }
  });
});

/** A bundle of another store (Ana, Bo, Cy; the log of Ana's writes), exported with the operation chain, as a SQLite store may be asked to restore. */
async function foreignBundle(includeOperationChain: boolean): Promise<{ bundle: MemorySnapshotBundle; ana: MemoryRecord }> {
  const file = await scratch();
  const other = await SqliteMemoryStore.open(file);
  try {
    const ana = await other.put({ scope: "user", ownerId: "ana", content: "Ana ERASURE_CANARY_1 keeps refunds by card", tags: ["ERASURE_CANARY_2"], importance: 0.5 }, { actor: ANA_ACTOR });
    await other.put({ scope: "user", ownerId: "bo", content: "Bo keeps a plain note", tags: ["bo"], importance: 0.5 });
    await other.put({ scope: "user", ownerId: "cy", content: "Cy keeps another note", tags: ["cy"], importance: 0.5 });
    const exported = await other.exportSnapshot();
    return { bundle: includeOperationChain ? createMemorySnapshotBundle({ ...exported, includeOperationChain: true }) : exported, ana }; // the SQLite export carries no chain; another store's bundle may
  } finally { other.close(); }
}

describe("SQLite erase drops the operation chain a restored bundle carried (R5)", () => {
  it("a bundle built with includeOperationChain, restored then erased, leaves no chain hash or head in the file, the log or an export", { timeout: 60_000 }, async () => {
    const { bundle, ana } = await foreignBundle(true);
    expect(bundle.operationChain, "the bundle carries a chain").toBeDefined();
    const file = await scratch();
    const store = await SqliteMemoryStore.open(file);
    try {
      await store.restoreSnapshot(bundle, { replaceOperations: true, actor: ADMIN });
      expect(await rawBytes(file), "the restore wrote the chain (the precondition)").toContain(bundle.operationChain!.head);
      const guessed = memoryOperationChain(await store.listOperations());
      expect(await verifiablyDeleteMemory(store, ana.id)).toMatchObject({ verified: true });
      const bytes = await rawBytes(file), log = JSON.stringify(await store.listOperations()), exported = await store.exportSnapshot({ includeOperationChain: true });
      for (const hash of [...bundle.operationChain!.hashes, bundle.operationChain!.head, ...guessed.hashes, guessed.head]) {
        expect(bytes.includes(hash), `chain hash ${hash.slice(0, 12)} in the file`).toBe(false);
        expect(log.includes(hash), `chain hash ${hash.slice(0, 12)} in the log`).toBe(false);
      }
      expect(JSON.stringify(dbOf(store).prepare("SELECT before_json, after_json, metadata_json FROM omega_memory_operations").all())).not.toContain("operationChain");
      expect(exported.operationChain === undefined || exported.operations.every((op) => op.memoryId !== ana.id), "an export names no chain over Ana's entries").toBe(true);
      expect(hex64(bytes), "no 64-hex digest remains").toEqual([]);
    } finally { store.close(); }
  });
});

describe("SQLite restore after an erase brings back no digest, fingerprint or chain hash (R6)", () => {
  it.each([[true, true], [true, false], [false, true], [false, false]] as const)("replaceOperations %s, operationChain %s", { timeout: 60_000 }, async (replaceOperations, withChain) => {
    const { store, file, ana, bo } = await seedPlain();
    try {
      const pre = await store.exportSnapshot();
      const plainRecord = memoryContentSha256(memoryRecordToJson(ana)), plainContent = createHash("sha256").update(ana.content).digest("hex");
      expect(await verifiablyDeleteMemory(store, ana.id)).toMatchObject({ verified: true });
      // The bundle an older release exported: no record for Ana, her log entries as digest-only stubs, the chain over them.
      const stub = (op: MemoryOperation): MemoryBundleOperation => ({ id: `${op.id}-legacy`, kind: op.kind, createdAt: op.createdAt, memoryId: ana.id,
        metadata: { redacted: true, beforeSha256: plainRecord, afterSha256: plainContent, actorAgentIdSha256: memoryContentSha256(ANA_ACTOR.agentId) } }) as MemoryBundleOperation;
      const operations = [...(await store.listOperations()).filter((op) => op.memoryId !== ana.id && !op.kind.startsWith("snapshot.")), ...pre.operations.filter((op) => op.memoryId === ana.id).map(stub)];
      const bundle = createMemorySnapshotBundle({ snapshot: pre.snapshot, records: pre.records.filter((record) => record.id === bo.id), blocks: [], links: [], operations, erasedIds: [ana.id], includeOperationChain: withChain });
      const chain = withChain ? memoryOperationChain(operations) : undefined;
      await store.restoreSnapshot(bundle, { replaceOperations, actor: ADMIN, allowErased: false });
      const needles = [plainRecord, plainContent, memoryContentSha256(ANA_ACTOR.agentId), bundle.id, bundle.fingerprint, bundle.snapshot.id, bundle.snapshot.fingerprint, ...(chain === undefined ? [] : [...chain.hashes, chain.head])];
      const bytes = await rawBytes(file), log = JSON.stringify(await store.listOperations());
      for (const needle of needles) {
        expect(bytes.includes(needle), `${needle.slice(0, 16)} (a digest, fingerprint or chain hash for Ana) found in the database or WAL bytes`).toBe(false);
        expect(log.includes(needle), `${needle.slice(0, 16)} found in the log`).toBe(false);
      }
      expect(dbOf(store).prepare("SELECT 1 AS present FROM omega_memory_operations WHERE memory_id = ? AND metadata_json LIKE '%Sha256%'").all(ana.id), "a digest row for Ana").toEqual([]);
      expect(await store.redactMemoryOperations(ana.id, { includeLinks: true }), "a second pass").toBe(0);
    } finally { store.close(); }
  });
});

describe("SQLite erase through the tenant view drops the same values (item 3)", () => {
  it("a tenant-scoped erase leaves no digest of Ana in the file", { timeout: 60_000 }, async () => {
    const file = await scratch();
    const store = await SqliteMemoryStore.open(file, { tenancy: "multi-tenant" });
    try {
      const identity = { orgId: "acme", ownerId: "ana" };
      const view = createTenantScopedMemoryStore(store, identity, { tenancy: "multi-tenant" });
      const ana = await view.put({ scope: "user", orgId: "acme", ownerId: "ana", content: "Ana ERASURE_CANARY_1 keeps refunds by card", tags: ["ERASURE_CANARY_2"], importance: 0.5 }, { actor: ANA_ACTOR });
      const subjects = subjectsOf(ana);
      await store.snapshot();
      await verifiablyDeleteMemory(view, ana.id);
      const bytes = await rawBytes(file);
      expect(hits(bytes, needlesOf(subjects)), "a hash of Ana in the file").toEqual([]);
      expect(hex64(bytes), "a 64-hex digest remains in the file").toEqual([]);
    } finally { store.close(); }
  });
});
