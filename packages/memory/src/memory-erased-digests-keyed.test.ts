/**
 * fi-security ruling e4aa7fad: the digests an erase leaves in the operation log are not a guess-confirmation oracle.
 *
 * At an erase (and at a tombstone's redaction) the before, after, metadata, actor and payload digests of the erased record, and the
 * receipt's contentSha256, are swapped for HMAC-SHA256 values under a per-field subkey of the store's data key. A store with no data key keeps no
 * content digest. The re-anchor holds no pre-erase link or head in clear: it holds a keyed form of the prior head and one keyed pair per rewritten
 * entry (the keyed old link and the old entry, sealed), so a head recorded before the erase still verifies for a keyed verifier.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as pkg from "./index.js";
import { FileMemoryStore, InMemoryMemoryStore, memoryChainReanchorVerifier, memoryChainReanchorVerifierFor, memoryOperationChain, verifyMemoryOperationChain, type MemoryOperation, type MemoryOperationChain } from "./index.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { canonicalMemoryJson, memoryContentSha256 } from "./stores/memory-store-guards.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const KEY = Buffer.alloc(32, 9);
const CONTENT_CANARY = "Bo keeps ERASURE_CANARY_41 under the stairs";
const TAG_CANARY = "tag-ERASURE_CANARY_42";
const ACTOR = { agentId: "agent-ERASURE_CANARY_43", userId: "user-ERASURE_CANARY_44", metadata: { note: "ERASURE_CANARY_45" } };
const base = { kind: "semantic" as const, scope: "workspace" as const, workspaceId: "w", importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const fast = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const POSTURES = [{ name: "sealed", options: { encryption: { key: KEY.toString("base64") } } }, { name: "clear", options: { encryption: false } }] as const;

const keyedDigest = (field: string, plain: string): string => createHmac("sha256", createHmac("sha256", KEY).update(`omega.memory.erased-digest.v1/${field}`, "utf8").digest()).update(plain, "utf8").digest("hex");
/** The keyed tag a sealed store writes as `keyedDigests` over the retained digests of a stub (the digest keys, sorted, with their values). */
const keyedMark = (digests: Record<string, string>): string => createHmac("sha256", createHmac("sha256", KEY).update("omega.memory.erased-digest.v1/keyedDigests", "utf8").digest()).update(Object.entries(digests).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, value]) => `${key}:${value}`).join("\n"), "utf8").digest("hex");
const anchorsOf = (operations: readonly MemoryOperation[]): MemoryOperation[] => operations.filter((op) => op.metadata?.op === "chain_reanchor");
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const verifyAcross = async (store: object, operations: readonly MemoryOperation[], chain: MemoryOperationChain) =>
  verifyMemoryOperationChain(operations, chain, { prefix: true, reanchor: await memoryChainReanchorVerifier(store) });

async function seeded(options: object) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-erased-digests-"));
  dirs.push(dir);
  const store = new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null, ...options });
  return { store, ...(await populate(store)) };
}

async function populate(store: FileMemoryStore | InMemoryMemoryStore) {
  const ana = await store.put({ ...base, content: "Ana likes tea", tags: ["Ana"] }, { actor: { agentId: "agent-ana" } });
  const bo = await store.put({ ...base, content: CONTENT_CANARY, tags: [TAG_CANARY, "Bo"] }, { actor: ACTOR });
  await store.exportSnapshot();
  const operations = clone(await store.listOperations());
  return { ana, bo, before: operations, recorded: memoryOperationChain(operations) };
}

/** Every nested value of the pre-erase log that mentions Bo, as the strings an attacker would hash: its canonical JSON, and each string field. */
function candidates(before: readonly MemoryOperation[], boId: string): string[] {
  const out = new Set<string>();
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object") { if (typeof value === "string") out.add(value); return; }
    const text = JSON.stringify(value);
    if (text.includes("ERASURE_CANARY") || text.includes(boId)) out.add(canonicalMemoryJson(value as never));
    for (const child of Object.values(value)) visit(child);
  };
  for (const op of before) visit(op);
  for (const value of [ACTOR.agentId, ACTOR.userId, CONTENT_CANARY, boId, TAG_CANARY, canonicalMemoryJson(ACTOR.metadata)]) out.add(value);
  return [...out];
}

const hashesOf = (texts: readonly string[]): Map<string, string> => {
  const map = new Map<string, string>();
  for (const text of texts) for (const algorithm of ["sha256", "sha1", "md5"]) map.set(createHash(algorithm).update(text, "utf8").digest("hex"), `${algorithm} of ${text.slice(0, 40)}`);
  return map;
};
/** The hex strings of 32 to 64 characters anywhere in `text`. */
const hexTokens = (text: string): string[] => text.match(/(?<![0-9a-f])[0-9a-f]{32,64}(?![0-9a-f])/g) ?? [];

describe("erased digests: no plain hash of an erased record survives", () => {
  for (const posture of [...POSTURES, { name: "in-memory", options: null }] as const) {
    it(`RED-a: ${posture.name}: the log, an export and the receipt hold no sha256, sha1 or md5 of the erased record or of any field of it`, async () => {
      const memory = posture.options === null ? new InMemoryMemoryStore() : undefined;
      const seed = memory !== undefined ? { store: memory, ...(await populate(memory)) } : await seeded(posture.options!);
      const { store, bo, before } = seed;
      await store.delete(bo.id, { redactContent: true, actor: ACTOR });
      const receipt = await verifiablyDeleteMemory(store, bo.id, fast);
      expect(receipt.verified).toBe(true);
      const exported = await store.exportSnapshot();
      const surfaces = JSON.stringify([await store.listOperations(), exported, receipt]);
      expect(surfaces).not.toContain("ERASURE_CANARY");
      const guesses = hashesOf(candidates(before, bo.id));
      guesses.set(createHash("sha256").update(CONTENT_CANARY, "utf8").digest("hex"), "sha256 of the content"); // the receipt's old contentSha256
      for (const token of hexTokens(surfaces)) expect(guesses.get(token), `${posture.name}: ${token}`).toBeUndefined();
    });
  }

  it("RED-a: the retained digests of an erased record in a sealed store are HMAC-SHA256 under per-field subkeys of the data key", async () => {
    const { store, bo, before } = await seeded(POSTURES[0].options);
    await store.delete(bo.id, { redactContent: true, actor: ACTOR });
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = await store.listOperations();
    const put = operations.find((op) => op.kind === "record.put" && op.memoryId === bo.id)!;
    const preAfter = before.find((op) => op.kind === "record.put" && op.memoryId === bo.id)!.after!;
    const digests = {
      afterSha256: keyedDigest("afterSha256", memoryContentSha256(preAfter)),
      metadataSha256: keyedDigest("metadataSha256", memoryContentSha256(ACTOR.metadata)),
      actorAgentIdSha256: keyedDigest("actorAgentIdSha256", memoryContentSha256(ACTOR.agentId)),
      actorUserIdSha256: keyedDigest("actorUserIdSha256", memoryContentSha256(ACTOR.userId))
    };
    expect(put.metadata).toEqual({ redacted: true, keyedDigests: keyedMark(digests), ...digests });
    const deleted = operations.find((op) => op.kind === "record.delete" && op.memoryId === bo.id)!; // the delete entry's own plain beforeSha256 is swapped too
    expect(deleted.metadata).toMatchObject({ redacted: true, keyedDigests: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(deleted.metadata!.beforeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(deleted.metadata!.beforeSha256).not.toBe(memoryContentSha256(JSON.parse(JSON.stringify(preAfter))));
    expect(new Set([put.metadata!.afterSha256, put.metadata!.metadataSha256, put.metadata!.actorAgentIdSha256, put.metadata!.actorUserIdSha256]).size, "one label per field").toBe(4);
  });

  it("RED-a: a store with no data key keeps no content digest for an erased record, and the receipt carries no contentSha256", async () => {
    for (const make of [async () => (await seeded(POSTURES[1].options)), async () => { const store = new InMemoryMemoryStore(); return { store, ...(await populate(store)) }; }]) {
      const { store, bo } = await make();
      await store.delete(bo.id, { redactContent: true, actor: ACTOR });
      const receipt = await verifiablyDeleteMemory(store, bo.id, fast);
      expect(receipt.contentSha256).toBeUndefined();
      for (const op of (await store.listOperations()).filter((entry) => entry.memoryId === bo.id)) expect(op.metadata, op.kind).toEqual({ redacted: true });
    }
  });

  it("RED-a: the receipt of a sealed store carries the keyed content digest, not the plain one", async () => {
    const { store, bo } = await seeded(POSTURES[0].options);
    const receipt = await verifiablyDeleteMemory(store, bo.id, fast);
    const plain = createHash("sha256").update(CONTENT_CANARY).digest("hex");
    expect(receipt.contentSha256).toBe(keyedDigest("contentSha256", plain));
    expect(receipt.contentSha256).not.toBe(plain);
  });

  it("a second erase pass leaves the keyed digests as they are and appends no anchor", async () => {
    const { store, bo } = await seeded(POSTURES[0].options);
    await verifiablyDeleteMemory(store, bo.id, fast);
    const once = clone(await store.listOperations());
    await store.redactMemoryOperations(bo.id);
    expect(await store.listOperations()).toEqual(once);
    expect(anchorsOf(once)).toHaveLength(1);
  });
});

describe("erased digests: the anchor holds no pre-erase link in clear and a keyed head still verifies", () => {
  it("RED-e: the anchor and its pairs are value-free: no id, tag, canary, actor, plain head or pre-erase link", async () => {
    for (const posture of POSTURES) {
      const { store, bo, ana, before } = await seeded(posture.options);
      await store.delete(bo.id, { redactContent: true, actor: ACTOR });
      const preErase = memoryOperationChain(clone(await store.listOperations())); // every link of the log as it was just before the erase
      await verifiablyDeleteMemory(store, bo.id, fast);
      const anchors = anchorsOf(await store.listOperations());
      expect(anchors, posture.name).toHaveLength(1);
      const text = JSON.stringify(anchors);
      for (const secret of [bo.id, ana.id, TAG_CANARY, "ERASURE_CANARY", "Bo keeps", "Ana likes", ACTOR.agentId, ACTOR.userId, ...preErase.hashes, ...preErase.hashes.map((hash) => hash.slice(0, 32))]) expect(text, `${posture.name}: ${secret}`).not.toContain(secret);
      for (const op of before) expect(text, posture.name).not.toContain(op.id);
      const keys = Object.keys(anchors[0]!.metadata!).sort();
      expect(keys, posture.name).toEqual(posture.name === "sealed"
        ? ["count", "lastRewritten", "mac", "macKey", "newHead", "op", "pairs", "priorHeadMac", "reason"]
        : ["count", "lastRewritten", "mac", "macKey", "newHead", "op", "reason"]);
    }
  });

  it("RED-b: a head recorded before the erase verifies keyed when the erase rewrote an entry written after that head (P3-1)", async () => {
    const { store, bo, recorded } = await seeded(POSTURES[0].options); // the head covers the first snapshot entry, which holds Bo
    await store.exportSnapshot(); // a second snapshot entry holding Bo, written after the head
    await verifiablyDeleteMemory(store, bo.id, fast);
    const operations = await store.listOperations();
    const verdict = await verifyAcross(store, operations, recorded);
    expect(verdict.ok).toBe(true);
    expect(verdict.reanchor).toBe("keyed");
    expect(verifyMemoryOperationChain(operations, recorded, { prefix: true }).ok, "without the anchors the head no longer verifies").toBe(false);
  });

  it("RED-b: a head recorded before two erases verifies when the second rewrote entries written after it", async () => {
    const { store, bo, recorded } = await seeded(POSTURES[0].options);
    const cy = await store.put({ ...base, content: "Cy hides the boathouse key ERASURE_CANARY_46", tags: ["tag-ERASURE_CANARY_47"] });
    await store.exportSnapshot();
    await verifiablyDeleteMemory(store, bo.id, fast);
    const between = memoryOperationChain(await store.listOperations());
    await verifiablyDeleteMemory(store, cy.id, fast);
    const operations = await store.listOperations();
    expect(anchorsOf(operations)).toHaveLength(2);
    for (const [name, head] of [["between", between], ["before both", recorded]] as const) {
      const verdict = await verifyAcross(store, operations, head);
      expect(verdict.ok, name).toBe(true);
      expect(verdict.reanchor, name).toBe("keyed");
    }
    expect(JSON.stringify(operations)).not.toContain("ERASURE_CANARY");
  });

  it("a head recorded before two erases that each rewrote entries inside it verifies, and an entry edited after them does not", async () => {
    const { store, bo, ana, recorded } = await seeded(POSTURES[0].options);
    await store.exportSnapshot();
    const before = memoryOperationChain(await store.listOperations()); // covers Ana and Bo in two snapshot entries
    await verifiablyDeleteMemory(store, bo.id, fast);
    await verifiablyDeleteMemory(store, ana.id, fast);
    const operations = await store.listOperations();
    expect(anchorsOf(operations)).toHaveLength(2);
    for (const head of [recorded, before]) expect((await verifyAcross(store, operations, head)).ok).toBe(true);
    const tampered = operations.map((op, index) => index === 0 ? { ...op, metadata: { ...(op.metadata ?? {}), editedBy: "attacker" } } : op);
    expect((await verifyAcross(store, tampered, recorded)).ok).toBe(false);
  });

  it("RED-b: a tombstone's redaction keeps the same promise", async () => {
    const { store, bo, recorded } = await seeded(POSTURES[0].options);
    await store.exportSnapshot();
    await store.tombstone(bo.id, { reason: "decay-eviction" });
    const operations = await store.listOperations();
    expect(anchorsOf(operations).map((op) => op.metadata?.reason)).toEqual(["tombstone"]);
    expect((await verifyAcross(store, operations, recorded)).reanchor).toBe("keyed");
    expect((await verifyAcross(store, operations, recorded)).ok).toBe(true);
  });

  describe("RED-c: a forged pair does not verify", () => {
    async function erased() {
      const seed = await seeded(POSTURES[0].options);
      await seed.store.exportSnapshot();
      await verifiablyDeleteMemory(seed.store, seed.bo.id, fast);
      const operations = await seed.store.listOperations();
      const anchor = anchorsOf(operations)[0]!;
      const pairs = anchor.metadata!.pairs as { at: number; old: string; sealed: string }[];
      expect(pairs.length, "one pair per rewritten entry").toBeGreaterThan(1);
      expect((await verifyAcross(seed.store, operations, seed.recorded)).ok, "the genuine log verifies").toBe(true);
      const withPairs = (next: unknown): MemoryOperation[] => operations.map((op) => op === anchor ? { ...anchor, metadata: { ...anchor.metadata!, pairs: next } } as MemoryOperation : op);
      return { ...seed, operations, anchor, pairs, withPairs };
    }
    const flip = (text: string): string => `${text.slice(0, 5)}${text[5] === "A" ? "B" : "A"}${text.slice(6)}`;

    it("a pair with a changed keyed link, a changed index or a changed sealed entry fails under the anchor's MAC", async () => {
      const { store, recorded, pairs, withPairs } = await erased();
      for (const [name, next] of [
        ["wrong HMAC", pairs.map((pair, index) => index === 0 ? { ...pair, old: "0".repeat(64) } : pair)],
        ["wrong sealed entry", pairs.map((pair, index) => index === 0 ? { ...pair, sealed: flip(pair.sealed) } : pair)],
        ["moved index", pairs.map((pair, index) => index === 0 ? { ...pair, at: pair.at + 1 } : pair)],
        ["swapped pairs", pairs.map((pair, index) => index === 0 ? { ...pairs[1]!, at: pair.at } : index === 1 ? { ...pairs[0]!, at: pair.at } : pair)],
        ["dropped pair", pairs.slice(1)],
        ["added pair", [...pairs, pairs[0]]]
      ] as const) expect((await verifyAcross(store, withPairs(next), recorded)).ok, name).toBe(false);
    });

    it("a pair under a re-minted MAC with the wrong key, and a pair taken from another store, fail", async () => {
      const { store, recorded, operations, anchor } = await erased();
      const other = await seeded({ encryption: { key: Buffer.alloc(32, 3).toString("base64") } });
      await other.store.exportSnapshot();
      await verifiablyDeleteMemory(other.store, other.bo.id, fast);
      const foreign = anchorsOf(await other.store.listOperations())[0]!;
      const grafted = operations.map((op) => op === anchor ? { ...foreign, id: anchor.id, createdAt: anchor.createdAt } as MemoryOperation : op);
      expect((await verifyAcross(store, grafted, recorded)).ok, "another store's anchor").toBe(false);
      expect((await verifyAcross(other.store, operations, recorded)).ok, "this store's log under another key").toBe(false);
      const verdict = verifyMemoryOperationChain(operations, recorded, { prefix: true, reanchor: memoryChainReanchorVerifierFor(Buffer.alloc(32, 3)) });
      expect(verdict.ok).toBe(false);
    });
  });

  it("RED-d: a verifier with no data key never gives ok: true, and says unkeyed, for a keyed log and a clear one", async () => {
    const sealed = await seeded(POSTURES[0].options);
    await verifiablyDeleteMemory(sealed.store, sealed.bo.id, fast);
    const clear = await seeded(POSTURES[1].options);
    await verifiablyDeleteMemory(clear.store, clear.bo.id, fast);
    const memory = new InMemoryMemoryStore();
    const seededMemory = await populate(memory);
    await verifiablyDeleteMemory(memory, seededMemory.bo.id, fast);
    for (const [name, operations, recorded] of [["sealed log", await sealed.store.listOperations(), sealed.recorded], ["clear log", await clear.store.listOperations(), clear.recorded], ["in-memory log", await memory.listOperations(), seededMemory.recorded]] as const) {
      const verdict = verifyMemoryOperationChain(operations, recorded, { prefix: true, reanchor: memoryChainReanchorVerifierFor(undefined) });
      expect(verdict.ok, name).toBe(false);
      expect(verdict.reanchor, name).toBe("unkeyed");
    }
  });

  for (const posture of [...POSTURES, { name: "in-memory", options: null }] as const) {
    it(`RED-g: ${posture.name}: a correct guess of an erased snapshot payload cannot be re-linked against any value in an anchor or a pair`, async () => {
      const memory = posture.options === null ? new InMemoryMemoryStore() : undefined;
      const { store, bo, before } = memory !== undefined ? { store: memory, ...(await populate(memory)) } : await seeded(posture.options!);
      await verifiablyDeleteMemory(store, bo.id, fast);
      const operations = await store.listOperations();
      const anchorIndex = operations.findIndex((op) => op.metadata?.op === "chain_reanchor");
      const stored = new Set(hexTokens(JSON.stringify(anchorsOf(operations))));
      // the attacker holds the log and an export, guesses the snapshot payload exactly (here: the real one), and re-links it through every
      // entry up to the anchor, as the chain would have hashed the log before the erase
      const guessed = operations.slice(0, anchorIndex).map((op, index) => before[index]?.kind.startsWith("snapshot.") ? before[index]! : op);
      const relinked = memoryOperationChain(guessed);
      const current = memoryOperationChain(operations.slice(0, anchorIndex)).hashes; // a link that depends on the guess differs from the log's own link at that index
      relinked.hashes.forEach((link, index) => { if (link !== current[index]) expect(stored.has(link), `${posture.name}: a re-linked guess is stored in an anchor`).toBe(false); });
      for (const link of memoryOperationChain(before).hashes) expect(stored.has(link), `${posture.name}: a pre-erase link is stored`).toBe(false);
      expect(stored.has(memoryOperationChain(before).head!), "the pre-erase head").toBe(false);
    });
  }

  it("RED-f: a re-anchor written by the previous release (a clear priorHead, plain digests) still verifies for the store's key", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-erased-digests-legacy-"));
    dirs.push(dir);
    const store = new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null, encryption: { key: Buffer.alloc(32, 7).toString("base64") } });
    const legacy = JSON.parse(await readFile(fileURLToPath(new URL("../test-fixtures/reanchor-a0-legacy.json", import.meta.url)), "utf8")) as { operations: MemoryOperation[]; recorded: MemoryOperationChain };
    const operations = legacy.operations;
    const recorded = legacy.recorded;
    expect(anchorsOf(operations)[0]!.metadata).toHaveProperty("priorHead");
    const verdict = await verifyAcross(store, operations, recorded);
    expect(verdict.ok).toBe(true);
    expect(verdict.reanchor).toBe("keyed");
    const forged = operations.map((op) => op.metadata?.op === "chain_reanchor" ? { ...op, metadata: { ...op.metadata, priorHead: "1".repeat(64) } } : op);
    expect((await verifyAcross(store, forged, recorded)).ok).toBe(false);
    expect((await verifyAcross(new FileMemoryStore(path.join(dir, "other.json"), { embedder: null, encryption: { key: Buffer.alloc(32, 8).toString("base64") } }), operations, recorded)).ok).toBe(false);
  });
});

describe("review findings: swaps the first pass missed, imports, snapshot fingerprints and the digester's reach", () => {
  const flushOperations = async (store: FileMemoryStore, change: (operations: MemoryOperation[]) => void): Promise<void> =>
    (store as unknown as { flush(change: () => void): Promise<void> }).flush(() => change((store as unknown as { operations: MemoryOperation[] }).operations));

  it("the package does not export the digester factory that unwraps a tenant view", () => {
    expect("memoryStoreErasedDigester" in pkg).toBe(false);
  });

  it("a plain stub that a redactContent delete wrote after an earlier erase pass is swapped by the next pass", async () => {
    const { store, bo } = await seeded(POSTURES[0].options);
    expect(await store.redactMemoryOperations(bo.id), "the first pass").toBeGreaterThan(0);
    await store.delete(bo.id, { redactContent: true });
    const plain = (await store.listOperations()).find((op) => op.kind === "record.delete" && op.memoryId === bo.id)!;
    expect(plain.metadata!.keyedDigests, "the delete wrote a plain digest").toBeUndefined();
    await store.redactMemoryOperations(bo.id);
    const swapped = (await store.listOperations()).find((op) => op.kind === "record.delete" && op.memoryId === bo.id)!;
    expect(swapped.metadata).toMatchObject({ redacted: true, keyedDigests: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(swapped.metadata!.beforeSha256).not.toBe(plain.metadata!.beforeSha256);
    expect(anchorsOf(await store.listOperations()), "the swap changed the chain, so it is anchored").toHaveLength(2);
  });

  it("a link stub holding a plain digest is swapped by an includeLinks erase", async () => {
    for (const posture of POSTURES) {
      const { store, bo } = await seeded(posture.options);
      await flushOperations(store, (operations) => { operations.push({ id: "memop_old_link", kind: "link.delete", createdAt: "2026-01-01T00:00:00.000Z", linkId: "link_old", metadata: { redacted: true, beforeSha256: "a".repeat(64) } } as MemoryOperation); });
      await store.redactMemoryOperations(bo.id, { includeLinks: true });
      const stub = (await store.listOperations()).find((op) => op.id === "memop_old_link")!;
      expect(stub.metadata, posture.name).toEqual(posture.name === "sealed" ? { redacted: true, keyedDigests: keyedMark({ beforeSha256: keyedDigest("beforeSha256", "a".repeat(64)) }), beforeSha256: keyedDigest("beforeSha256", "a".repeat(64)) } : { redacted: true });
    }
  });

  it("an import into a sealed file store scrubs an erased id with the store's keyed digests, and into an in-memory store with none", async () => {
    const source = await seeded(POSTURES[1].options);
    const operations = clone(await source.store.listOperations());
    const records = (await source.store.list()).filter((record) => record.id !== source.bo.id);
    const dir = await mkdtemp(path.join(tmpdir(), "omega-erased-digests-import-"));
    dirs.push(dir);
    for (const target of [new FileMemoryStore(path.join(dir, "m.json"), { embedder: null, encryption: { key: Buffer.alloc(32, 4).toString("base64") } }), new InMemoryMemoryStore()]) {
      await target.importPortableState({ records, blocks: [], links: [], operations, erasedIds: [source.bo.id] });
      // v3.8g (0537f419 V5 + f3235d83 ruling 1): the carried id holds no place in the target, so the import's scrub writes none of Bo's own incoming
      // entries (counted): his put lands as it came. Before v3.8g the scrub rewrote it (was: a redacted stub with keyed digests, none on the in-memory store).
      const put = (await target.listOperations()).find((op) => op.kind === "record.put" && op.memoryId === source.bo.id)!;
      expect(put).toEqual(operations.find((op) => op.kind === "record.put" && op.memoryId === source.bo.id));
      expect(JSON.stringify((await target.listOperations()).filter((op) => op.memoryId !== source.bo.id && !op.kind.startsWith("snapshot."))), "the text reached another record's entry").not.toContain("ERASURE_CANARY"); // the snapshot.create entry's copy of Bo is counted too (0537f419 V5)
    }
  });

  for (const posture of [...POSTURES, { name: "in-memory", options: null }] as const) {
    it(`RED-h: ${posture.name}: the fingerprint and id of a snapshot entry that held the erased record do not survive the erase`, async () => {
      const memory = posture.options === null ? new InMemoryMemoryStore() : undefined;
      const { store, bo } = memory !== undefined ? { store: memory, ...(await populate(memory)) } : await seeded(posture.options!);
      await store.exportSnapshot();
      const held = clone(await store.listOperations()).filter((op) => op.kind.startsWith("snapshot."));
      const tokens = held.flatMap((op) => { const after = op.after as { fingerprint?: string; id?: string } | undefined; return [after?.fingerprint, after?.id].filter((value): value is string => typeof value === "string"); });
      expect(tokens.length, "the snapshot entries carry a fingerprint and an id").toBeGreaterThan(1);
      await verifiablyDeleteMemory(store, bo.id, fast);
      const text = JSON.stringify(await store.listOperations());
      for (const token of tokens) expect(text, `${posture.name}: ${token}`).not.toContain(token);
    });
  }
});
