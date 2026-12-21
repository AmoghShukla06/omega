/**
 * The redaction durability line (a locked step redacts the operation-log text of erased and parked ids in its own publish) and the keyed
 * re-anchor line (a rewrite that changes a v2 digest appends one MAC'd anchor) together: a redaction made inside a locked step's publish
 * carries its anchor in that same publish, so a head recorded before the rewrite still verifies through the store's verifier.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { access, copyFile, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, memoryChainReanchorVerifier, memoryOperationChain, verifyMemoryOperationChain, type MemoryOperation } from "./index.js"; import { noteErasedRecordPlace } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const TAG_CANARY = "tag-ERASURE_CANARY_61";
const CONTENT_CANARY = "Bo keeps ERASURE_CANARY_62 under the stairs";
const base = { kind: "semantic" as const, scope: "workspace" as const, workspaceId: "w", importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const POSTURES = [{ name: "sealed", options: {} }, { name: "clear", options: { encryption: false } }] as const;
type Internals = { flush(apply: () => void): Promise<void>; erased: Map<string, string> };

const anchorsOf = (operations: readonly MemoryOperation[]) => operations.filter((op) => op.metadata?.op === "chain_reanchor");

async function seeded(options: object) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-durability-reanchor-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file, { embedder: null, ...options });
  const ana = await store.put({ ...base, content: "Ana likes tea", tags: ["Ana"] });
  const bo = await store.put({ ...base, content: CONTENT_CANARY, tags: [TAG_CANARY, "Bo"] });
  await store.exportSnapshot();
  const recorded = memoryOperationChain(await store.listOperations());
  return { file, store, ana, bo, recorded, open: () => new FileMemoryStore(file, { embedder: null, ...options }) };
}

/** What the store's verifier says of the recorded head: keyed (the head verifies) for a sealed store, unkeyed for a store with no data key (it cannot show the entries were not edited). */
async function expectAnchored(store: FileMemoryStore, sealed: boolean, recorded: ReturnType<typeof memoryOperationChain>) {
  const operations = await store.listOperations();
  const verdict = verifyMemoryOperationChain(operations, recorded, { prefix: true, reanchor: await memoryChainReanchorVerifier(store) });
  expect(verifyMemoryOperationChain(operations, recorded, { prefix: true }).ok, "without the anchor the head no longer verifies").toBe(false);
  if (sealed) {
    expect(verdict.ok).toBe(true);
    expect(verdict.reanchor).toBe("keyed");
  } else {
    expect(verdict.reanchor).toBe("unkeyed");
  }
  expect(anchorsOf(operations).every((op) => op.metadata?.macKey === (sealed ? "store" : "label"))).toBe(true);
}

describe.each(POSTURES)("redaction inside a locked step's publish keeps the recorded head verifiable ($name)", ({ name, options }) => {
  const sealed = name === "sealed";

  it("a locked step that finds an erased id with its text in the log redacts it and writes one anchor in the same publish", async () => {
    const at = await seeded(options);
    // The step lists Bo as erased and removes him without redacting his log text (what an erase killed before its redaction leaves): the
    // flush wrapper redacts the erased id's text in this same publish, with its anchor.
    await (at.store as unknown as Internals).flush(() => { (at.store as unknown as Internals).erased.set(at.bo.id, new Date().toISOString()); noteErasedRecordPlace(at.store, (at.store as unknown as { records: Map<string, unknown> }).records.get(at.bo.id), true); (at.store as unknown as { records: Map<string, unknown> }).records.delete(at.bo.id); }); // v3.8 (V3): the place is noted with the id in one step, as an erase notes it (memory.ts:4344)
    const reopened = at.open();
    const operations = await reopened.listOperations();
    expect(JSON.stringify(operations)).not.toContain(TAG_CANARY);
    expect(JSON.stringify(operations)).not.toContain(CONTENT_CANARY);
    expect(anchorsOf(operations).map((op) => op.metadata?.reason)).toEqual(["erase"]);
    await expectAnchored(reopened, sealed, at.recorded);
    await reopened.listTombstones(); // a clean log is not rewritten, and no second anchor appears
    await reopened.put({ ...base, content: "Cy restocks the seed trays", tags: [] });
    expect(anchorsOf(await reopened.listOperations())).toHaveLength(1);
  });

  it("a tombstone parks the record and redacts its log text in one publish with one anchor that says tombstone", async () => {
    const at = await seeded(options);
    await at.store.tombstone(at.bo.id, { reason: "decay-eviction" });
    const reopened = at.open();
    expect(JSON.stringify(await reopened.listOperations())).not.toContain(TAG_CANARY);
    expect(anchorsOf(await reopened.listOperations()).map((op) => op.metadata?.reason)).toEqual(["tombstone"]);
    await expectAnchored(reopened, sealed, at.recorded);
  });
});

describe("the two lines together at the edges", () => {
  it("a clear document with an erased id whose text is still in the log migrates to a sealed store: the first write creates the key and redacts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-durability-migrate-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const clear = new FileMemoryStore(file, { embedder: null, encryption: false });
    const bo = await clear.put({ ...base, content: CONTENT_CANARY, tags: [TAG_CANARY] });
    await clear.exportSnapshot();
    await copyFile(file, `${file}.before`);
    await clear.delete(bo.id, { redactContent: true });
    const erased = JSON.parse(await readFile(file, "utf8")) as { operations: unknown; operationsInMutationOrder?: unknown };
    erased.operations = (JSON.parse(await readFile(`${file}.before`, "utf8")) as { operations: unknown }).operations; // the erase listed the id and was killed before its redaction
    await writeFile(file, JSON.stringify(erased, null, 2));
    expect(await readFile(file, "utf8")).toContain(TAG_CANARY);
    const keyFile = path.join(dir, "new.key");
    const sealed = new FileMemoryStore(file, { embedder: null, migratePlaintext: true, encryption: { keyFile } });
    await sealed.put({ ...base, content: "Cy restocks the seed trays", tags: [] });
    await access(keyFile); // the key was created by the first seal
    expect(JSON.stringify(await sealed.listOperations())).not.toContain(TAG_CANARY);
    expect(await readFile(file, "utf8")).not.toContain(TAG_CANARY);
  });

  it("a damaged clear sidecar beside a legacy sidecar is moved aside and the migration goes on", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-durability-legacy-"));
    dirs.push(dir);
    const real = path.join(dir, "memory.json");
    const x = new FileMemoryStore(real, { embedder: null, encryption: false });
    const ana = await x.put({ ...base, content: "Ana waters the ferns", tags: [] });
    await x.put({ ...base, content: "Bo keeps the key", tags: [] });
    await x.tombstone(ana.id, { reason: "decay-eviction" });
    await symlink("memory.json", path.join(dir, "link.json"));
    await copyFile(`${real}.tombstones.json`, path.join(dir, "link.json.tombstones.json")); // an earlier release's name for it
    await writeFile(`${real}.tombstones.json`, '{ "tombstones": [ {"rec'); // damaged
    const y = new FileMemoryStore(real, { embedder: null, encryption: false });
    expect((await y.listTombstones()).map((entry) => entry.id)).toEqual([ana.id]); // the legacy sidecar was adopted
    expect((await readdir(dir)).filter((name) => name.includes(".damaged-"))).toHaveLength(1);
    expect(await readdir(dir)).not.toContain("link.json.tombstones.json");
  });
});
