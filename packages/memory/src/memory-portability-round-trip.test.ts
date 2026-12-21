/**
 * A portable bundle moves the whole store: records with their timestamps, memory blocks, links and the
 * operation log, with new ids (every reference rewritten) or, with `preserveIds`, the source ids. A store
 * reached only through `put` still takes the records, and says what it left behind.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryOperation, type MemoryStore } from "./stores/memory.js";
import { createBitemporalEnvelope, readBitemporalEnvelope } from "./temporal/index.js";
import {
  exportPortableMemoryBundleFromStore,
  OMEGA_PORTABLE_MEMORY_PROTOCOL,
  OMEGA_PORTABLE_MEMORY_PROTOCOL_V2,
  verifyPortableMemoryBundle
} from "./memory-portability.js";
import { captureMemoryRecallProbes, importPortableMemoryBundle, verifyPortableMemoryRecall } from "./memory-portability-transfer.js";

const acme = { scope: "workspace" as const, workspaceId: "acme", tags: [] };

async function fixture() {
  const source = new InMemoryMemoryStore();
  const first = await source.put({ ...acme, content: "review invoices", importance: 0.8 });
  const second = await source.put({ ...acme, content: "review payments", importance: 0.6, metadata: { derivedFrom: [first.id] } });
  // A record whose text happens to be another record's id: text is never rewritten.
  await source.put({ ...acme, content: first.id, importance: 0.1 });
  await source.applyTemporalEnvelope(second.id, createBitemporalEnvelope({
    validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z", supersedes: first.id, coverage: "asserted"
  }));
  const block = await source.createBlock({ scope: "workspace", workspaceId: "acme", label: "policy", content: "review first", agentIds: ["billing"] });
  await source.createLink({ sourceId: second.id, targetId: block.id, kind: "supports" });
  const probes = await captureMemoryRecallProbes(source, [{ text: "review", scopes: ["workspace"], workspaceId: "acme" }]);
  const bundle = await exportPortableMemoryBundleFromStore(source, { exporterId: "fixture", recallProbes: probes });
  return { source, first, bundle };
}

const byId = <T extends { readonly id: string }>(items: readonly T[]): T[] => [...items].sort((a, b) => a.id.localeCompare(b.id));
const importEntries = (operations: readonly MemoryOperation[]) => operations.filter((operation) => operation.metadata?.portableImport !== undefined);
const sharedIds = (left: readonly { readonly id: string }[], right: readonly { readonly id: string }[]) =>
  left.filter((item) => right.some((other) => other.id === item.id));

describe("portable memory complete round trips", () => {
  it.each([true, false])("preserveIds=%s carries records, blocks, links and the log through a file-store restart", async (preserveIds) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-portable-round-trip-"));
    try {
      const { source, first, bundle } = await fixture();
      expect(bundle.protocol).toBe(OMEGA_PORTABLE_MEMORY_PROTOCOL_V2);
      const file = path.join(dir, "destination.json");
      const target = new FileMemoryStore(file);
      const existing = await target.put({ scope: "global", content: "unrelated", tags: [], importance: 0.1 });
      const result = await importPortableMemoryBundle(bundle, target, { preserveIds, now: () => "2026-10-02T00:00:00.000Z" });
      expect(result).toMatchObject({ refused: false, imported: 3, carried: { blocks: 1, links: 1, operations: bundle.operations.length } });
      expect(result.notCarried).toBeUndefined();

      const restarted = new FileMemoryStore(file);
      const all = await restarted.list();
      expect(all.some((record) => record.id === existing.id)).toBe(true);
      const records = all.filter((record) => record.id !== existing.id);
      const [blocks, links, operations] = [await restarted.listBlocks(), await restarted.listLinks(), await restarted.listOperations()];
      const sourceRecords = await source.list();

      // Everything arrived, timestamps included, and every reference resolves in the target.
      expect(records.map((record) => [record.content, record.createdAt]).sort()).toEqual(
        sourceRecords.map((record) => [record.content, record.createdAt]).sort()
      );
      expect(blocks).toHaveLength(1);
      expect(links).toHaveLength(1);
      expect(links[0]?.targetId).toBe(blocks[0]?.id);
      const successor = records.find((record) => record.content === "review payments")!;
      expect(links[0]?.sourceId).toBe(successor.id);
      const predecessor = records.find((record) => record.content === "review invoices")!;
      expect(readBitemporalEnvelope(successor.metadata)?.supersedes).toBe(predecessor.id);
      expect(successor.metadata?.derivedFrom).toEqual([predecessor.id]);
      expect(records.some((record) => record.content === first.id)).toBe(true);
      expect((await verifyPortableMemoryRecall(bundle, restarted)).ok).toBe(true);
      expect(result.idMap?.[first.id]).toBe(predecessor.id);

      // The log: the target's own put, the carried history, and one import entry per record, block and link.
      const entries = importEntries(operations);
      expect(entries.map((operation) => operation.kind).sort()).toEqual(["block.create", "link.create", "record.put", "record.put", "record.put"]);
      expect(entries.every((operation) => operation.createdAt === "2026-10-02T00:00:00.000Z")).toBe(true);
      expect(entries.every((operation) => (operation.metadata?.portableImport as { bundleHash?: string }).bundleHash === bundle.seal.bundleHash)).toBe(true);
      const carried = operations.filter((operation) => !entries.includes(operation) && operation.memoryId !== existing.id);
      expect(carried.map((operation) => operation.kind)).toEqual(bundle.operations.map((operation) => operation.kind));
      const liveIds = new Set([...all, ...blocks, ...links].map((item) => item.id));
      for (const operation of operations) {
        for (const id of [operation.memoryId, operation.blockId, operation.linkId]) {
          if (id !== undefined) expect(liveIds.has(id)).toBe(true);
        }
        const afterId = (operation.after as { id?: unknown } | undefined)?.id;
        if (typeof afterId === "string") expect(afterId).toBe(operation.memoryId ?? operation.blockId ?? operation.linkId);
      }

      if (preserveIds) {
        expect(byId(records)).toEqual(byId(sourceRecords));
        expect(blocks).toEqual(await source.listBlocks());
        expect(links).toEqual(await source.listLinks());
        expect(byId(carried.map(unmarked))).toEqual(byId(bundle.operations)); // v3.8 (V4): the store marks each entry it appends to a held log
        expect(Object.entries(result.idMap ?? {}).every(([from, to]) => from === to)).toBe(true);
      } else {
        expect(sharedIds(records, sourceRecords)).toEqual([]);
        expect(sharedIds(blocks, await source.listBlocks())).toEqual([]);
        expect(sharedIds(links, await source.listLinks())).toEqual([]);
        expect(sharedIds(carried, bundle.operations)).toEqual([]);
      }
      // What arrived exports and verifies again.
      expect(verifyPortableMemoryBundle(await exportPortableMemoryBundleFromStore(restarted, { exporterId: "moved" })).ok).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses preserved-id collisions and put-only stores before writing anything", async () => {
    const { source, bundle } = await fixture();
    const before = { records: await source.list(), blocks: await source.listBlocks(), operations: await source.listOperations() };
    await expect(importPortableMemoryBundle(bundle, source, { preserveIds: true })).rejects.toThrow(/collision/iu);
    expect({ records: await source.list(), blocks: await source.listBlocks(), operations: await source.listOperations() }).toEqual(before);

    const simple = new InMemoryMemoryStore();
    const putOnly: MemoryStore = {
      put: simple.put.bind(simple),
      list: simple.list.bind(simple),
      search: simple.search.bind(simple),
      delete: simple.delete.bind(simple)
    };
    await expect(importPortableMemoryBundle(bundle, putOnly, { preserveIds: true })).rejects.toThrow(/importPortableState/u);
    expect(await simple.list()).toEqual([]);
    // Without preserveIds a put-only store still takes the records, and the result names what stayed behind.
    const result = await importPortableMemoryBundle(bundle, putOnly);
    expect(result).toMatchObject({ refused: false, imported: 3, notCarried: ["blocks", "links", "operations"] });
    expect(await simple.list()).toHaveLength(3);
  });

  it("keeps a concurrent write to the destination file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-portable-concurrent-"));
    try {
      const { bundle } = await fixture();
      const file = path.join(dir, "destination.json");
      const writer = new FileMemoryStore(file);
      await writer.put({ scope: "global", content: "warm-up", tags: [], importance: 0.1 });
      await Promise.all([
        importPortableMemoryBundle(bundle, new FileMemoryStore(file)),
        writer.put({ scope: "global", content: "written meanwhile", tags: [], importance: 0.1 })
      ]);
      const contents = (await new FileMemoryStore(file).list()).map((record) => record.content);
      expect(contents).toEqual(expect.arrayContaining(["warm-up", "written meanwhile", "review invoices", "review payments"]));
      expect(contents).toHaveLength(5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["import first", "put first"])(
    "keeps a put made on the same file store during an import (%s)",
    async (order) => {
      const { bundle } = await fixture();
      // One trial passes by luck often enough to hide the race, so repeat it.
      for (let trial = 0; trial < 8; trial += 1) {
        const dir = await mkdtemp(path.join(tmpdir(), "omega-portable-same-instance-"));
        try {
          const file = path.join(dir, "destination.json");
          const store = new FileMemoryStore(file);
          await store.put({ scope: "global", content: "warm-up", tags: [], importance: 0.1 });
          const importing = () => importPortableMemoryBundle(bundle, store);
          const putting = () => store.put({ scope: "global", content: "written meanwhile", tags: [], importance: 0.1 });
          await (order === "import first" ? Promise.all([importing(), putting()]) : Promise.all([putting(), importing()]));
          await store.put({ scope: "global", content: "written after", tags: [], importance: 0.1 });

          const expected = ["warm-up", "written meanwhile", "written after", "review invoices", "review payments"];
          const inStore = (await store.list()).map((record) => record.content);
          const onDisk = (await new FileMemoryStore(file).list()).map((record) => record.content);
          expect(inStore).toEqual(expect.arrayContaining(expected));
          expect(onDisk).toEqual(expect.arrayContaining(expected));
          expect(onDisk).toHaveLength(6);
          expect((await new FileMemoryStore(file).listBlocks())).toHaveLength(1);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    },
    // Each trial fsyncs several writes; under a full parallel run that takes longer than the default 5 s.
    60_000
  );

  it("a refused import into a file store leaves the file and the instance as they were", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-portable-refused-"));
    try {
      const { bundle } = await fixture();
      const file = path.join(dir, "destination.json");
      const store = new FileMemoryStore(file);
      await importPortableMemoryBundle(bundle, store, { preserveIds: true });
      const before = { records: await store.list(), blocks: await store.listBlocks(), operations: await store.listOperations() };
      // The same ids again: a collision, refused before anything is written.
      await expect(importPortableMemoryBundle(bundle, store, { preserveIds: true })).rejects.toThrow(/collision/iu);
      expect({ records: await store.list(), blocks: await store.listBlocks(), operations: await store.listOperations() }).toEqual(before);
      const reopened = new FileMemoryStore(file);
      expect({ records: await reopened.list(), blocks: await reopened.listBlocks(), operations: await reopened.listOperations() }).toEqual(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("seals blocks and links (v2), keeps a store without them on v1, and refuses edited or mislabelled bundles", async () => {
    const { bundle } = await fixture();
    const edited = JSON.parse(JSON.stringify(bundle));
    edited.blocks[0].content = "unreviewed";
    const target = new InMemoryMemoryStore();
    expect(await importPortableMemoryBundle(edited, target)).toMatchObject({ refused: true, imported: 0 });
    expect(await target.list()).toEqual([]);
    const duplicate = JSON.parse(JSON.stringify(bundle));
    duplicate.entries.push(duplicate.entries[0]);
    expect(verifyPortableMemoryBundle(duplicate).ok).toBe(false);
    const withoutLinks = JSON.parse(JSON.stringify(bundle));
    delete withoutLinks.links;
    expect(verifyPortableMemoryBundle(withoutLinks).violations[0]?.code).toBe("malformed_bundle");

    const plain = new InMemoryMemoryStore();
    await plain.put({ ...acme, content: "only a record", importance: 0.5 });
    const v1 = await exportPortableMemoryBundleFromStore(plain, { exporterId: "plain" });
    expect(v1.protocol).toBe(OMEGA_PORTABLE_MEMORY_PROTOCOL);
    expect("blocks" in v1 || "links" in v1).toBe(false);
    expect(verifyPortableMemoryBundle(v1).ok).toBe(true);
    expect(verifyPortableMemoryBundle({ ...v1, blocks: [], links: [] }).violations[0]?.code).toBe("malformed_bundle");
  });
});

/** An appended log entry without the store's import mark (v3.8, V4): `metadata.omegaImportedEntry` is the store's, not the bundle's. */
function unmarked<T extends { metadata?: unknown }>(operation: T): T {
  const metadata = operation.metadata as Record<string, unknown> | undefined;
  if (metadata === undefined || !Object.hasOwn(metadata, "omegaImportedEntry")) return operation;
  const { omegaImportedEntry: _mark, ...rest } = metadata; void _mark;
  return { ...operation, ...(Object.keys(rest).length > 0 ? { metadata: rest } : { metadata: undefined }) } as T;
}
