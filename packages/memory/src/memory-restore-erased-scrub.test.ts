/**
 * C4: a restore, an import or a consolidation rollback of a PRE-ERASE bundle writes no erased record's text back.
 *
 * Bo is put (canaries in content, tags, metadata and a link label), plainly deleted, exported in a bundle, then verifiably
 * erased. The bundle no longer holds Bo as a record, so no erased-id refusal fires; its operation log and links still carry Bo's
 * text. Restoring it (plain and with replaceOperations), importing its operations and links, or rolling back a consolidation
 * batch taken before the erase must leave no canary in memory.json, the sidecar, listOperations() or exportSnapshot(), while
 * the non-erased records come back. Synthetic Ana/Bo/Cy; canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, applyFileMemoryConsolidationBatch, rollbackFileMemoryConsolidationBatch } from "./stores/memory.js";
import type { MemoryConsolidationPlan, MemoryRecord } from "./stores/memory.js";

const CANARIES = ["ERASURE_CANARY_41", "ERASURE_CANARY_42", "ERASURE_CANARY_43", "ERASURE_CANARY_44"] as const;
const NO_LEGS = { embedder: null } as const;
const base = { scope: "workspace" as const, workspaceId: "w", kind: "working" as const, importance: 0.4 };
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-restore-erased-scrub-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}

type Store = FileMemoryStore | InMemoryMemoryStore;
/** Ana and Cy stay; Bo carries the four canaries and is plainly deleted before `exportSnapshot`. */
async function seed(store: Store) {
  const ana = await store.put({ ...base, content: "Ana keeps the pottery ledger", tags: ["ana"] });
  const cy = await store.put({ ...base, content: "Cy waters the ferns", tags: ["cy"] });
  const bo = await store.put({ ...base, content: `Bo's note ${CANARIES[0]}`, tags: [CANARIES[1]], metadata: { note: CANARIES[2] } });
  await store.createLink({ sourceId: ana.id, targetId: bo.id, kind: "about", label: CANARIES[3], weight: 0.5 });
  expect(await store.delete(bo.id)).toBe(true);
  return { ana, cy, bo };
}

// v3.8 H3: the 521a7cdd (C4 original) assertions, restored unedited: Bo is placed from his OWN newest store-written record.delete under the
// single-organization gate (fi-security f3235d83 #1 allowed refinement; 28d5a8be; 3a107e45 Q2 conditions 1-4), so the erase verifies true and a restore
// scrubs his own proven-place copies (3a107e45 Q1). Paired negatives (before absent, import-marked, foreign newer): memory-erasure-v38h3-pairs.test.ts.
async function eraseVerified(store: Store, id: string): Promise<void> {
  const receipt = await verifiablyDeleteMemory(store, id);
  expect(receipt.verified).toBe(true);
}

async function sidecarBytes(file: string): Promise<string> {
  const dir = path.dirname(file);
  const names = (await readdir(dir)).filter((name) => name !== path.basename(file));
  return (await Promise.all(names.map((name) => readFile(path.join(dir, name), "utf8").catch(() => "")))).join("\n");
}

async function expectClean(store: Store, file: string | undefined, boId: string, keep: readonly string[]): Promise<void> {
  const surfaces = [
    JSON.stringify(await store.listOperations()),
    JSON.stringify(await store.exportSnapshot())
  ];
  if (file !== undefined) {
    surfaces.push(await readFile(file, "utf8"), await sidecarBytes(file));
    const fresh = new FileMemoryStore(file, NO_LEGS);
    surfaces.push(JSON.stringify(await fresh.listOperations()), JSON.stringify(await fresh.exportSnapshot()));
    expect((await fresh.list()).map((record) => record.id).sort()).toEqual([...keep].sort());
    expect(await fresh.erasedIds()).toContain(boId);
  }
  for (const surface of surfaces) for (const canary of CANARIES) expect(surface).not.toContain(canary);
  expect((await store.list()).map((record) => record.id).sort()).toEqual([...keep].sort());
}

describe("C4: restoring a pre-erase bundle writes no erased record's text back", () => {
  for (const replaceOperations of [false, true]) {
    it(`file store: restoreSnapshot of a pre-erase bundle (replaceOperations: ${replaceOperations}) leaves no canary of the erased record`, async () => {
      const file = await filePath();
      const store = new FileMemoryStore(file, NO_LEGS);
      const { ana, cy, bo } = await seed(store);
      const bundle = await store.exportSnapshot();
      expect(JSON.stringify(bundle)).toContain(CANARIES[0]); // the pre-erase bundle carries Bo's text in its operations
      await eraseVerified(store, bo.id);
      for (const canary of CANARIES) expect(await readFile(file, "utf8")).not.toContain(canary);
      await store.restoreSnapshot(bundle, replaceOperations ? { replaceOperations: true } : {});
      await expectClean(store, file, bo.id, [ana.id, cy.id]);
      expect((await store.get(ana.id))?.content).toBe("Ana keeps the pottery ledger");
    });

    it(`in-memory store: restoreSnapshot of a pre-erase bundle (replaceOperations: ${replaceOperations}) leaves no canary of the erased record`, async () => {
      const store = new InMemoryMemoryStore(NO_LEGS);
      const { ana, cy, bo } = await seed(store);
      const bundle = await store.exportSnapshot();
      await eraseVerified(store, bo.id);
      await store.restoreSnapshot(bundle, replaceOperations ? { replaceOperations: true } : {});
      await expectClean(store, undefined, bo.id, [ana.id, cy.id]);
    });
  }

  it("file store: importPortableState of a pre-erase bundle (erased ids carried) into a fresh store leaves no canary of the erased record", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const { ana, cy, bo } = await seed(store);
    const bundle = await store.exportSnapshot();
    await eraseVerified(store, bo.id);
    const target = await filePath();
    const fresh = new FileMemoryStore(target, NO_LEGS);
    await fresh.importPortableState({ records: bundle.records, blocks: bundle.blocks, links: bundle.links, operations: bundle.operations, erasedIds: [bo.id] });
    await expectClean(fresh, target, bo.id, [ana.id, cy.id]);
  });

  it("file store: importPortableState into the erasing store (no erased ids carried) leaves no canary of the erased record", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const { ana, cy, bo } = await seed(store);
    const bundle = await store.exportSnapshot();
    await eraseVerified(store, bo.id);
    // Its own erased list scrubs the incoming log entries (fresh entry ids, so none collides with the held ones).
    await store.importPortableState({ records: [], blocks: [], links: [], operations: bundle.operations.map((op, index) => ({ ...op, id: `memop_c4_${index}` })) });
    await expectClean(store, file, bo.id, [ana.id, cy.id]);
  });

  it("in-memory store: importPortableState into the erasing store leaves no canary of the erased record", async () => {
    const store = new InMemoryMemoryStore(NO_LEGS);
    const { ana, cy, bo } = await seed(store);
    const bundle = await store.exportSnapshot();
    await eraseVerified(store, bo.id);
    await store.importPortableState({ records: [], blocks: [], links: [], operations: bundle.operations.map((op, index) => ({ ...op, id: `memop_c4_${index}` })) });
    await expectClean(store, undefined, bo.id, [ana.id, cy.id]);
  });

  it("file store: rollbackFileMemoryConsolidationBatch taken before the erase leaves no canary of the erased record", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const { ana, cy, bo } = await seed(store);
    const plan = {
      id: "plan_c4", fingerprint: "fp_c4", generatedAt: "2030-01-01T00:00:00.000Z", sourceBundleId: "bundle_c4", sourceSnapshotId: "snapshot_c4", status: "ready",
      summary: {}, gates: [], rollback: {},
      actions: [{
        id: "act_archive_0", kind: "archive_working_memory", phase: "mutate", priority: "high", label: "Archive", detail: "",
        dependsOnActionIds: [], recordIds: [cy.id], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
        proposedMutation: { kind: "archive_record", recordId: cy.id, fromKind: "working", targetKind: "episodic", preserveProvenance: true }
      }]
    } as unknown as MemoryConsolidationPlan;
    const result = await applyFileMemoryConsolidationBatch(store, plan, [{
      actionId: "act_archive_0", kind: "archive_record" as const, recordId: cy.id, transform: (current: MemoryRecord) => ({ ...current, kind: "episodic" as const })
    }]);
    await eraseVerified(store, bo.id);
    await rollbackFileMemoryConsolidationBatch(store, result);
    await expectClean(store, file, bo.id, [ana.id, cy.id]);
    expect((await store.get(cy.id))?.kind).toBe("working");
  });

  it("SEC-1: a record another store object erases while a restore runs leaves no tag or fingerprint in the restore's before snapshot", async () => {
    const file = await filePath();
    const a = new FileMemoryStore(file, NO_LEGS);
    const ana = await a.put({ ...base, content: "Ana keeps the pottery ledger", tags: ["ana"] });
    const old = await a.exportSnapshot({ includeOperations: false });
    const bo = await a.put({ ...base, content: `Bo's note ${CANARIES[0]}`, tags: [CANARIES[1]], metadata: { note: CANARIES[2] } });
    const b = new FileMemoryStore(file, NO_LEGS);
    const original = a.listBlocks.bind(a);
    let erased = false;
    (a as unknown as { listBlocks: typeof a.listBlocks }).listBlocks = async (...args: Parameters<typeof a.listBlocks>) => {
      const blocks = await original(...args);
      if (!erased) { erased = true; await eraseVerified(b, bo.id); } // between the restore's unlocked read and its locked write
      return blocks;
    };
    await a.restoreSnapshot(old);
    expect(erased).toBe(true);
    const fresh = new FileMemoryStore(file, NO_LEGS);
    const log = JSON.stringify(await fresh.listOperations());
    for (const canary of CANARIES) expect(log).not.toContain(canary);
    const restores = (await fresh.listOperations()).filter((op) => op.kind === "snapshot.restore");
    expect(JSON.stringify(restores.map((op) => op.before ?? {}))).not.toContain(CANARIES[1]);
    expect((await fresh.list()).map((record) => record.id)).toEqual([ana.id]);
  });
});
