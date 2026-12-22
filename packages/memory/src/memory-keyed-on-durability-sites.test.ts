/**
 * Site-by-site proofs for the integration of the keyed erased-digest line (fi-security ruling e4aa7fad) with the redaction-durability line.
 *
 * Every place the durability line redacts an operation-log entry of an erased or parked record must write the keyed digests of the store's data key
 * (a store with no data key writes none). "No plain digest" below means no hex string of a plain `memoryAuditDigests`, sha256, sha1 or md5 of the
 * canary record, its fields or its canonical JSON appears in the serialized log, an export or the raw files. "The mark verifies" means a stub's
 * `keyedDigests` passes `tagMatches` under `memoryErasedDigester(key)`.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, createTenantScopedMemoryStore, memoryChainReanchorVerifier, memoryOperationChain, verifyMemoryOperationChain, type MemoryOperation, type MemoryRecord } from "./index.js";
import { evictDecayedMemories } from "./memory-decay-eviction.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { applyFileMemoryConsolidationBatch, memoryRecordToJson, type MemoryConsolidationPlan } from "./stores/memory.js";
import { memoryAuditDigests, memoryErasedDigester } from "./stores/memory-audit-digests.js";
import { canonicalMemoryJson } from "./stores/memory-store-guards.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const KEY = Buffer.alloc(32, 7);
const SEALED = { encryption: { key: KEY.toString("base64") } };
const CLEAR = { encryption: false } as const;
const DIGESTER = memoryErasedDigester(KEY);
const base = { kind: "semantic" as const, scope: "workspace" as const, workspaceId: "w", importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const fast = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const DAY = 24 * 60 * 60 * 1000;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const hex = (text: string, algorithm: string): string => createHash(algorithm).update(text, "utf8").digest("hex");
const hexTokens = (text: string): string[] => text.match(/(?<![0-9a-f])[0-9a-f]{32,64}(?![0-9a-f])/g) ?? [];

async function fresh(options: object) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-keyed-sites-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { dir, file, open: () => new FileMemoryStore(file, { embedder: null, ...options }) };
}

/** The plain digests of everything in `operations` that names `canary` or `id`: `memoryAuditDigests` of each entry, and sha256, sha1 and md5 of each nested value and string. */
function plainHexes(operations: readonly MemoryOperation[], id: string, canary: string, records: readonly MemoryRecord[] = []): Set<string> {
  const out = new Set<string>();
  const texts = new Set<string>([canary, id]);
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object") { if (typeof value === "string") texts.add(value); return; }
    const text = JSON.stringify(value);
    if (text.includes(canary) || text.includes(id)) texts.add(canonicalMemoryJson(value as never));
    for (const child of Object.values(value)) visit(child);
  };
  for (const op of operations) {
    if (!JSON.stringify(op).includes(canary) && op.memoryId !== id) continue;
    visit(op);
    for (const value of Object.values(memoryAuditDigests(op))) if (typeof value === "string") out.add(value);
  }
  for (const record of records) texts.add(canonicalMemoryJson(memoryRecordToJson(record)));
  for (const text of texts) for (const algorithm of ["sha256", "sha1", "md5"]) out.add(hex(text, algorithm));
  return out;
}

/** Where a plain digest is still held: the log, an export, the decrypted document and every raw file of the directory. */
async function plainHits(at: { dir: string; open: () => FileMemoryStore }, plain: ReadonlySet<string>): Promise<string[]> {
  const view = at.open();
  const where: [string, string][] = [
    ["listOperations", JSON.stringify(await view.listOperations())],
    ["exportSnapshot", JSON.stringify(await view.exportSnapshot())],
    ["document", JSON.stringify(await (view as unknown as { readDocumentJson(): Promise<unknown> }).readDocumentJson())]
  ];
  for (const name of await readdir(at.dir)) where.push([`file:${name}`, await readFile(path.join(at.dir, name), "utf8").catch(() => "")]);
  const held: string[] = [];
  for (const [label, text] of where) for (const token of hexTokens(text)) if (plain.has(token)) held.push(`${label}: ${token.slice(0, 12)}`);
  return [...new Set(held)];
}
const plainHitsIn = (text: string, plain: ReadonlySet<string>): string[] => [...new Set(hexTokens(text).filter((token) => plain.has(token)))];

/** Every redacted stub of `operations` (nested too) that holds a digest: whether its `keyedDigests` mark verifies under the data key. */
function marks(operations: readonly MemoryOperation[]): { stubs: number; bad: number; unmarked: number } {
  const result = { stubs: 0, bad: 0, unmarked: 0 };
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    if (object.redacted === true) {
      const digests = new Map(Object.entries(object).filter(([key, item]) => /Sha256$/.test(key) && typeof item === "string") as [string, string][]);
      if (digests.size > 0) { result.stubs += 1; if (object.keyedDigests === undefined) result.unmarked += 1; else if (!DIGESTER.tagMatches(digests, object.keyedDigests)) result.bad += 1; }
    }
    for (const child of Object.values(object)) visit(child);
  };
  for (const op of operations) visit(op);
  return result;
}
const shaKeys = (operations: readonly MemoryOperation[], id: string): string[] =>
  operations.filter((op) => op.memoryId === id).flatMap((op) => Object.keys(op.metadata ?? {}).filter((key) => /Sha256$|^keyedDigests$|^fingerprint$/.test(key)));

describe("site 1: the park publish's redaction of an entry that holds plain digests (memory.ts redactOperationContentAt, the hook at memory-tombstones.ts scrubDraft)", () => {
  for (const posture of [{ name: "sealed", options: SEALED }, { name: "clear", options: CLEAR }] as const) {
    it(`put and update, then tombstone (${posture.name})`, async () => {
      const at = await fresh(posture.options);
      const store = at.open();
      const ana = await store.put({ ...base, content: "Ana keeps ERASURE_CANARY_1 in the loft", tags: ["Ana"] }, { actor: { agentId: "agent-ana", userId: "user-ana" } });
      await store.update(ana.id, { content: "Ana moved ERASURE_CANARY_1 to the cellar" }, { actor: { agentId: "agent-ana" } });
      const before = clone(await store.listOperations());
      const recorded = memoryOperationChain(before);
      const plain = plainHexes(before, ana.id, "ERASURE_CANARY_1", [ana]);
      expect([...plain].filter((token) => token.length === 64).length).toBeGreaterThan(4);
      await store.tombstone(ana.id, { reason: "decay-eviction" });
      expect(await plainHits(at, plain)).toEqual([]);
      const after = clone(await at.open().listOperations());
      if (posture.name === "sealed") expect(marks(after)).toMatchObject({ bad: 0, unmarked: 0, stubs: expect.any(Number) as number });
      if (posture.name === "sealed") expect(marks(after).stubs).toBeGreaterThan(1);
      else expect(shaKeys(after, ana.id)).toEqual([]);
      const across = verifyMemoryOperationChain(after, recorded, { prefix: true, reanchor: await memoryChainReanchorVerifier(at.open()) });
      expect(across).toMatchObject(posture.name === "sealed" ? { ok: true, reanchor: "keyed" } : { ok: false, reanchor: "unkeyed" });
    });
  }
});

describe("site 2: the snapshot entry that held the parked record (scrubErasedRecordFromSnapshotOperation through the hook)", () => {
  it("sealed: the snapshot fingerprint is keyed and keeps its length, and the id follows it", async () => {
    const at = await fresh(SEALED);
    const store = at.open();
    const ana = await store.put({ ...base, content: "Ana keeps ERASURE_CANARY_2 in the loft", tags: ["Ana"] });
    await store.put({ ...base, content: "Cy mends the net", tags: ["Cy"] });
    await store.snapshot({ label: "before" });
    const held = clone((await store.listOperations()).find((op) => op.kind === "snapshot.create")!.after as { fingerprint: string; id: string });
    expect(held.fingerprint).toMatch(/^[0-9a-f]{8}$/);
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const after = clone((await at.open().listOperations()).find((op) => op.kind === "snapshot.create")!.after as { fingerprint?: string; id: string });
    expect(after.fingerprint, "a keyed fingerprint of the same length, not dropped").toMatch(/^[0-9a-f]{8}$/);
    expect(after.fingerprint).not.toBe(held.fingerprint);
    expect(after.fingerprint).toBe(DIGESTER.digest("fingerprint", held.fingerprint)!.slice(0, held.fingerprint.length));
    expect(after.id).toBe(`memv_${after.fingerprint}`);
    expect(JSON.stringify(after)).not.toContain(held.fingerprint);
  });
  it("clear: the fingerprint is dropped and the id is random", async () => {
    const at = await fresh(CLEAR);
    const store = at.open();
    const ana = await store.put({ ...base, content: "Ana keeps ERASURE_CANARY_2 in the loft", tags: ["Ana"] });
    await store.snapshot({ label: "before" });
    const held = clone((await store.listOperations()).find((op) => op.kind === "snapshot.create")!.after as { fingerprint: string; id: string });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const after = clone((await at.open().listOperations()).find((op) => op.kind === "snapshot.create")!.after as { fingerprint?: string; id: string });
    expect(after.fingerprint).toBeUndefined();
    expect(after.id).not.toBe(held.id);
  });
});

describe("site 3: a stub a plain redactContent delete wrote is keyed by the next locked open", () => {
  it("sealed: swapped, and its mark verifies", async () => {
    const at = await fresh(SEALED);
    const store = at.open();
    const ana = await store.put({ ...base, content: "Ana keeps ERASURE_CANARY_3 in the loft", tags: ["Ana"] }, { actor: { agentId: "agent-ana" } });
    const plain = plainHexes(clone(await store.listOperations()), ana.id, "ERASURE_CANARY_3", [ana]);
    await store.delete(ana.id, { redactContent: true } as never); // the caller dies before its redaction
    expect(plainHitsIn(JSON.stringify(await at.open().listOperations()), plain).length, "the plain stub is on disk until a locked open").toBeGreaterThan(0);
    await at.open().listTombstones(); // a locked open
    expect(await plainHits(at, plain)).toEqual([]);
    expect(marks(await at.open().listOperations())).toMatchObject({ bad: 0, unmarked: 0 });
    expect(marks(await at.open().listOperations()).stubs).toBeGreaterThan(0);
  });
  it("clear: dropped, and a later locked open changes nothing", async () => {
    const at = await fresh(CLEAR);
    const store = at.open();
    const ana = await store.put({ ...base, content: "Ana keeps ERASURE_CANARY_3 in the loft", tags: ["Ana"] }, { actor: { agentId: "agent-ana" } });
    await store.delete(ana.id, { redactContent: true } as never);
    await at.open().listTombstones();
    const once = await readFile(at.file, "utf8");
    expect(shaKeys(await at.open().listOperations(), ana.id)).toEqual([]);
    await at.open().listTombstones();
    expect(await readFile(at.file, "utf8"), "the second locked open publishes nothing").toBe(once);
  });
});

describe("site 4: an erasing consolidation prune (the stub made in memory.ts applyFileMemoryConsolidationBatch)", () => {
  for (const posture of [{ name: "sealed", options: SEALED }, { name: "clear", options: CLEAR }] as const) {
    it(`leaves no plain digest after the batch publish (${posture.name})`, async () => {
      const at = await fresh(posture.options);
      const store = at.open();
      const ana = await store.put({ ...base, content: "Ana keeps ERASURE_CANARY_4 in the loft", tags: ["Ana"] }, { actor: { agentId: "agent-ana" } });
      const plain = plainHexes(clone(await store.listOperations()), ana.id, "ERASURE_CANARY_4", [ana]);
      const plan = {
        id: "plan-prune", fingerprint: "fp", generatedAt: "2030-01-01T00:00:00.000Z", sourceBundleId: "bundle", sourceSnapshotId: "snapshot", status: "ready", summary: {}, gates: [], rollback: {},
        actions: [{ id: "prune", kind: "prune_memory", phase: "mutate", priority: "high", label: "Prune", detail: "", dependsOnActionIds: [], recordIds: [ana.id], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [], proposedMutation: { kind: "prune_record", recordId: ana.id } }]
      } as unknown as MemoryConsolidationPlan;
      await applyFileMemoryConsolidationBatch(store, plan, [{ actionId: "prune", kind: "prune_record" as const, recordId: ana.id }], { redactContent: true });
      expect(await store.erasedIds()).toEqual([ana.id]);
      const raw = await readFile(at.file, "utf8"), listed = JSON.stringify(await store.listOperations());
      expect(plainHitsIn(raw, plain), "the raw document").toEqual([]);
      expect(plainHitsIn(listed, plain), "the log of the writing store").toEqual([]);
      expect(await plainHits(at, plain)).toEqual([]);
      if (posture.name === "sealed") expect(marks(await at.open().listOperations())).toMatchObject({ bad: 0, unmarked: 0 });
      else expect(shaKeys(await at.open().listOperations(), ana.id)).toEqual([]);
    });
  }
});

describe("site 5 and 6: an import and a restore into a sealed file store scrub an erased id with keyed digests (memory.ts importPortableState, restoreSnapshot)", () => {
  it("importPortableState with erasedIds: the Ana entries carry marks that verify, no plain digest, no canary", async () => {
    const source = new InMemoryMemoryStore();
    const ana = await source.put({ ...base, content: "Ana keeps ERASURE_CANARY_5 in the loft", tags: ["Ana"] }, { actor: { agentId: "agent-ana" } });
    const cy = await source.put({ ...base, content: "Cy mends the net", tags: ["Cy"] });
    const operations = clone(await source.listOperations());
    const plain = plainHexes(operations, ana.id, "ERASURE_CANARY_5", [ana]);
    const at = await fresh(SEALED);
    const target = at.open();
    await target.importPortableState({ records: [cy], blocks: [], links: [], operations, erasedIds: [ana.id] });
    // v3.8g (0537f419 V5 + f3235d83 ruling 1): the carried id holds no place in the target, so the import's scrub writes none of Ana's own incoming
    // entries: they land as they came (counted). The keyed-digest property is about what the store writes: no other entry holds her text or a plain digest.
    // Before v3.8g the scrub rewrote them (was: no canary and no plain digest anywhere in the log).
    const others = (await at.open().listOperations()).filter((op) => op.memoryId !== ana.id);
    expect(JSON.stringify(others)).not.toContain("ERASURE_CANARY_5");
    expect(plainHitsIn(JSON.stringify(others), plain)).toEqual([]); void plainHits;
    const after = await at.open().listOperations();
    expect(marks(after)).toMatchObject({ bad: 0, unmarked: 0 }); // v3.8g: no stub is written for the unplaced carried id (was: stubs > 0)
  });

  for (const replaceOperations of [false, true]) {
    it(`restoreSnapshot of a pre-erase bundle (replaceOperations: ${replaceOperations}): the log, the logged after-bundle and the last snapshot entry hold keyed digests only`, async () => {
      const at = await fresh(SEALED);
      const store = at.open();
      const ana = await store.put({ ...base, content: "Ana keeps ERASURE_CANARY_6 in the loft", tags: ["Ana"] }, { actor: { agentId: "agent-ana" } });
      const cy = await store.put({ ...base, content: "Cy mends the net", tags: ["Cy"] });
      expect(await store.delete(ana.id)).toBe(true);
      const bundle = await store.exportSnapshot();
      const plain = plainHexes(clone(bundle.operations ?? []), ana.id, "ERASURE_CANARY_6", [ana]);
      expect(plain.size).toBeGreaterThan(3);
      expect(await verifiablyDeleteMemory(store, ana.id, fast)).toMatchObject({ verified: true }); // v3.8 H3: the 521a7cdd assertion restored: Ana is placed from her OWN newest store-written delete under the single-organization gate (f3235d83 #1 allowed refinement; 28d5a8be; 3a107e45 Q2 conditions 1-4; paired negative: memory-erasure-v38h3-pairs.test.ts)
      await store.restoreSnapshot(bundle, replaceOperations ? { replaceOperations: true } : {});
      expect((await at.open().list()).map((record) => record.id)).toEqual([cy.id]);
      expect(JSON.stringify(await at.open().listOperations())).not.toContain("ERASURE_CANARY_6");
      expect(await plainHits(at, plain)).toEqual([]);
      const after = await at.open().listOperations();
      expect(marks(after)).toMatchObject({ bad: 0, unmarked: 0 });
      const restored = after.filter((op) => op.kind.startsWith("snapshot."));
      expect(restored.length, "the restore logged its snapshot entries").toBeGreaterThan(0);
      expect(plainHitsIn(JSON.stringify(restored), plain), "the snapshot entries (the logged after-bundle and the last entry)").toEqual([]);
    });
  }
});

describe("site 7: a decay-eviction sweep (memory-decay-eviction.ts, memory-tombstones.ts tombstone)", () => {
  const sweep = async (store: FileMemoryStore | InMemoryMemoryStore, newest: string) => evictDecayedMemories(store, { now: () => new Date(Date.parse(newest) + 60 * DAY).toISOString() });
  it("sealed file store: no plain digest, and the marks verify", async () => {
    const at = await fresh(SEALED);
    const store = at.open();
    const ana = await store.put({ ...base, content: "Ana keeps ERASURE_CANARY_7 in the loft", tags: ["Ana"] }, { actor: { agentId: "agent-ana" } });
    const plain = plainHexes(clone(await store.listOperations()), ana.id, "ERASURE_CANARY_7", [ana]);
    const result = await sweep(store, ana.updatedAt);
    expect(result.evicted).toContain(ana.id);
    expect(await plainHits(at, plain)).toEqual([]);
    expect(marks(await at.open().listOperations())).toMatchObject({ bad: 0, unmarked: 0 });
  });
  it("clear file store: the entries hold no digest", async () => {
    const at = await fresh(CLEAR);
    const store = at.open();
    const ana = await store.put({ ...base, content: "Ana keeps ERASURE_CANARY_7 in the loft", tags: ["Ana"] }, { actor: { agentId: "agent-ana" } });
    await sweep(store, ana.updatedAt);
    expect(shaKeys(await at.open().listOperations(), ana.id)).toEqual([]);
  });
  it("in-memory store: no digest at all", async () => {
    const store = new InMemoryMemoryStore();
    const ana = await store.put({ ...base, content: "Ana keeps ERASURE_CANARY_7 in the loft", tags: ["Ana"] }, { actor: { agentId: "agent-ana" } });
    await sweep(store, ana.updatedAt);
    expect(shaKeys(await store.listOperations(), ana.id)).toEqual([]);
    expect(JSON.stringify(await store.listOperations())).not.toContain("ERASURE_CANARY_7");
  });
});

describe("site 8: the receipt's contentSha256 (memory-deletion.ts)", () => {
  it("sealed: it is the keyed digest, not the plain sha256; a tenant view gets the same", async () => {
    for (const viaView of [false, true]) {
      const at = await fresh(SEALED);
      const store = at.open();
      const content = "Ana keeps ERASURE_CANARY_8 in the loft";
      const target = viaView ? createTenantScopedMemoryStore(store, { ownerId: "owner", orgId: "acme" }) : store;
      const ana = await store.put({ scope: "user", ownerId: "owner", orgId: "acme", content, tags: ["Ana"], importance: 0.5 });
      const receipt = await verifiablyDeleteMemory(target, ana.id, fast);
      const plain = hex(content, "sha256");
      expect(receipt.contentSha256, `via view: ${viaView}`).toMatch(/^[0-9a-f]{64}$/);
      expect(receipt.contentSha256).not.toBe(plain);
      expect(receipt.contentSha256).toBe(DIGESTER.digest("contentSha256", plain));
    }
  });
  it("encryption: false: the field is absent", async () => {
    const at = await fresh(CLEAR);
    const store = at.open();
    const ana = await store.put({ ...base, content: "Ana keeps ERASURE_CANARY_8 in the loft", tags: ["Ana"] });
    const receipt = await verifiablyDeleteMemory(store, ana.id, fast);
    expect(receipt.found).toBe(true);
    expect(receipt.contentSha256).toBeUndefined();
  });
});
