import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestMemorySource } from "./connector-registry.js";
import { ingestChunkedDocument, ingestMemoryDocument } from "./pipeline.js";
import { ingestMemoryFeed } from "./source-pull.js";
import type { MemoryChunk, MemoryDocument } from "./types.js";

/**
 * round 6, SNAP-1/2/3 (fi-security 8b981305, in-process SDK): every public ingest entry reads the caller's
 * objects once, into a deep-frozen snapshot, FIRST; a document or chunk list that is not an object is refused; the
 * fields a post-screen consumer is handed (`id`, `documentId`, `contentHash`, the provenance fields) are scalars. Each
 * RED stores a key, or reads the caller's object again, at 597aa9a2 and is refused (or reads once and stores only the
 * snapshot) here. Synthetic test keys only, built by concatenation.
 */
const KID = "AKIA" + "QZ7RTW2X9YB4MKVD";
/** The key with a ZWSP in it: the per-chunk screen reads the text as given, so only the whole-text views find it. */
const SPLIT_KID = KID.slice(0, 9) + "​" + KID.slice(9);
const binding = { scope: "workspace" as const, workspaceId: "w1" };
const PLAIN = "The deploy job uploads the build every night and posts a summary to the channel.";
const DECLARED = { format: "prose", formatEvidence: "declared", formatReason: "test" } as never;
const provenance = { sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" };

function newStore() {
  const store = new InMemoryMemoryStore({ writeGate: false });
  return { store, put: vi.spyOn(store, "put") };
}
afterEach(() => { vi.restoreAllMocks(); });
function doc(overrides: Record<string, unknown> = {}): MemoryDocument {
  return { id: "notes", text: PLAIN, binding, provenance, ...overrides } as MemoryDocument;
}
function callerChunk(overrides: Record<string, unknown> = {}): MemoryChunk {
  return { id: "notes#0", documentId: "notes", index: 0, total: 1, text: PLAIN, headingPath: [], charStart: 0, charEnd: PLAIN.length, tokenEstimate: 10,
    contentHash: "0".repeat(64), binding, provenance, tags: [], format: "prose", boundary: "paragraph", rendered: false, metadata: {},
    ...overrides } as unknown as MemoryChunk;
}
async function expectRefused(run: (store: InMemoryMemoryStore) => Promise<unknown>, reason: string): Promise<void> {
  const { store, put } = newStore();
  let caught: { code?: string; message?: string; details?: { blockedBy?: unknown } } | undefined;
  try { await run(store); } catch (error) { caught = { code: (error as { code?: string }).code, message: (error as Error).message, details: (error as { details?: { blockedBy?: unknown } }).details }; }
  expect(caught?.code).toBe("MEMING_WRITE_BLOCKED");
  expect(caught?.details?.blockedBy).toEqual([reason]);
  expect(JSON.stringify(caught)).not.toContain(KID.slice(4, 14));
  expect(put.mock.calls).toHaveLength(0);
  expect(await store.list()).toHaveLength(0);
}
async function storedRecords(run: (store: InMemoryMemoryStore) => Promise<unknown>): Promise<string> {
  const { store } = newStore();
  await run(store);
  const records = await store.list();
  expect(records.length).toBeGreaterThan(0);
  return JSON.stringify(records);
}
const noKey = (stored: string) => {
  expect(stored).not.toContain(KID.slice(4, 14));
  expect(stored).not.toContain(SPLIT_KID.slice(4, 14));
};

describe("SNAP-1: a document or chunk list that is not an object is refused (snapshot-type)", () => {
  /** fi-security's shape: a callable whose own `metadata` accessor answers two reads clean and the third a key. */
  function callable<T extends object>(fields: T, accessorReads?: { count: number }): T {
    const target = function callableDocument() { /* not called */ } as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(fields)) Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
    if (accessorReads !== undefined) {
      Object.defineProperty(target, "metadata", { enumerable: true, configurable: true,
        get() { accessorReads.count += 1; return accessorReads.count <= 2 ? { note: "ok" } : { note: KID }; } });
    }
    return target as T;
  }
  it("a callable document with an own metadata accessor (ingestChunkedDocument)", async () => {
    const reads = { count: 0 };
    await expectRefused((store) => ingestChunkedDocument(callable(doc(), reads), [callerChunk()], { store }, DECLARED), "snapshot-type");
    expect(reads.count).toBe(0);
  });
  it("a callable document (ingestMemoryDocument)", async () => {
    const reads = { count: 0 };
    await expectRefused((store) => ingestMemoryDocument(callable(doc(), reads), { store }), "snapshot-type");
    expect(reads.count).toBe(0);
  });
  it("a callable chunk list (an Array.prototype function with one chunk)", async () => {
    const list = function callableChunks() { /* not called */ } as unknown as Record<string, unknown>;
    Object.setPrototypeOf(list, Array.prototype);
    Object.defineProperty(list, "length", { value: 1 });
    list[0] = callerChunk({ metadata: { note: SPLIT_KID } });
    await expectRefused((store) => ingestChunkedDocument(doc(), list as unknown as MemoryChunk[], { store }, DECLARED), "snapshot-type");
  });
  it("a callable chunk in a plain chunk list", async () => {
    const reads = { count: 0 };
    await expectRefused((store) => ingestChunkedDocument(doc(), [callable(callerChunk(), reads)], { store }, DECLARED), "snapshot-type");
    expect(reads.count).toBe(0);
  });
  it("null, a string and a number as the document, and a plain object as the chunk list", async () => {
    for (const value of [null, "notes", 7]) {
      await expectRefused((store) => ingestChunkedDocument(value as never, [callerChunk()], { store }, DECLARED), "snapshot-type");
      await expectRefused((store) => ingestMemoryDocument(value as never, { store }), "snapshot-type");
    }
    await expectRefused((store) => ingestChunkedDocument(doc(), { 0: callerChunk(), length: 1 } as never, { store }, DECLARED), "snapshot-type");
    await expectRefused((store) => ingestChunkedDocument(doc(), [null] as never, { store }, DECLARED), "snapshot-type");
  });
});

describe("SNAP-2: every public entry takes its snapshot first (a read-counting prototype getter is read once)", () => {
  it("ingestMemoryDocument: a class whose `text` getter is benign on the first read and holds a split key after", async () => {
    let reads = 0;
    class Doc {
      readonly id = "notes"; readonly binding = binding; readonly provenance = provenance;
      get text() { reads += 1; return reads === 1 ? PLAIN : `${PLAIN}\n${SPLIT_KID}\n${PLAIN}`; }
    }
    const stored = await storedRecords((store) => ingestMemoryDocument(new Doc() as unknown as MemoryDocument, { store }));
    expect(reads).toBe(1);
    noKey(stored);
  });
  it("ingestMemoryDocument: the getter gives the chunker (the second read) the split key and every other read benign text", async () => {
    let reads = 0;
    class Doc {
      readonly id = "notes"; readonly binding = binding; readonly provenance = provenance;
      get text() { reads += 1; return reads === 2 ? `${PLAIN}\n${SPLIT_KID}\n${PLAIN}` : PLAIN; }
    }
    const stored = await storedRecords((store) => ingestMemoryDocument(new Doc() as unknown as MemoryDocument, { store }));
    expect(reads).toBe(1);
    noKey(stored);
  });
  it("ingestMemorySource: a spec whose `title` getter is benign on the first read and a split key after", async () => {
    let reads = 0;
    class Spec {
      readonly id = "runbook"; readonly binding = binding; readonly actor = "ops";
      get title() { reads += 1; return reads === 1 ? "Queue runbook" : `Queue runbook ${SPLIT_KID}`; }
    }
    const stored = await storedRecords((store) => ingestMemorySource({ uri: "file:///runbook.txt", text: PLAIN }, new Spec() as never, { store }));
    expect(reads).toBe(1);
    noKey(stored);
  });
  it("ingestMemorySource: a source whose `text` getter is benign on the first read and a split key after", async () => {
    let reads = 0;
    class Source {
      readonly uri = "file:///runbook.txt";
      get text() { reads += 1; return reads === 1 ? PLAIN : `${PLAIN}\n${SPLIT_KID}\n${PLAIN}`; }
    }
    const stored = await storedRecords((store) => ingestMemorySource(new Source() as never, { id: "runbook", binding, actor: "ops" }, { store }));
    expect(reads).toBe(1);
    noKey(stored);
  });
  it("ingestMemoryFeed: a spec whose `actor` getter is benign on the first read and a split key after", async () => {
    let reads = 0;
    class FeedSpec {
      readonly feedId = "notes"; readonly binding = binding;
      get actor() { reads += 1; return reads === 1 ? "ops" : `ops ${SPLIT_KID}`; }
    }
    const puller = { id: "p1", sourceKind: "test", async *pull() { yield { key: "a", source: { uri: "file:///a.txt", text: PLAIN } }; } };
    const stored = await storedRecords((store) => ingestMemoryFeed(puller as never, new FeedSpec() as never, { store }));
    expect(reads).toBe(1);
    noKey(stored);
  });
  it("a Proxy or an own accessor on a source or a spec is refused before anything is read", async () => {
    let reads = 0;
    const source = { uri: "file:///runbook.txt", get text() { reads += 1; return PLAIN; } };
    await expectRefused((store) => ingestMemorySource(source, { id: "runbook", binding, actor: "ops" }, { store }), "snapshot-accessor");
    await expectRefused((store) => ingestMemorySource(new Proxy({ uri: "file:///r.txt", text: PLAIN }, {}), { id: "runbook", binding, actor: "ops" }, { store }), "snapshot-proxy");
    await expectRefused((store) => ingestMemorySource({ uri: "file:///r.txt", text: PLAIN }, new Proxy({ id: "runbook", binding, actor: "ops" }, {}), { store }), "snapshot-proxy");
    expect(reads).toBe(0);
  });
});

describe("SNAP-3: the fields a post-screen consumer is handed are scalars, and the snapshot is frozen", () => {
  it("an object-valued contentHash the contextSidecar mutates after the screen is refused (snapshot-scalar)", async () => {
    const contentHash = { value: "0".repeat(64) };
    const contextSidecar = (input: { chunks: { originalContentHash: unknown }[] }) => {
      try { (input.chunks[0]!.originalContentHash as { value: string }).value = KID; } catch { /* frozen */ }
      return null;
    };
    await expectRefused((store) => ingestChunkedDocument(doc(), [callerChunk({ contentHash })], { store, contextSidecar } as never, DECLARED), "snapshot-scalar");
  });
  it("an object-valued chunk id, document id or provenance field is refused (snapshot-scalar)", async () => {
    await expectRefused((store) => ingestChunkedDocument(doc(), [callerChunk({ id: { value: "notes#0" } })], { store }, DECLARED), "snapshot-scalar");
    await expectRefused((store) => ingestChunkedDocument(doc({ id: ["notes"] }), [callerChunk()], { store }, DECLARED), "snapshot-scalar");
    await expectRefused((store) => ingestChunkedDocument(doc({ provenance: { ...provenance, sourceUri: { href: "file:///notes.txt" } } }), [callerChunk()], { store }, DECLARED), "snapshot-scalar");
    await expectRefused((store) => ingestChunkedDocument(doc(), [callerChunk({ provenance: { ...provenance, actor: { name: "ana" } } })], { store }, DECLARED), "snapshot-scalar");
    await expectRefused((store) => ingestMemoryDocument(doc({ provenance: { ...provenance, channel: ["upload"] } }), { store }), "snapshot-scalar");
  });
  it("a contextSidecar that mutates what it is handed changes nothing stored: the store holds the screened values", async () => {
    let mutated = 0;
    const contextSidecar = (input: { binding: Record<string, unknown>; chunks: Record<string, unknown>[] }) => {
      for (const target of [input.binding, ...input.chunks]) {
        for (const key of Object.keys(target)) {
          try { target[key] = KID; mutated += 1; } catch { /* frozen */ }
        }
      }
      return null;
    };
    const stored = await storedRecords((store) => ingestChunkedDocument(doc(), [callerChunk({ metadata: { note: "ok", nested: { deep: ["a"] } } })], { store, contextSidecar } as never, DECLARED));
    expect(mutated).toBeGreaterThan(0);
    noKey(stored);
  });
});

describe("DOCS-5: a Proxy prototype that answers as an Object.prototype is refused (snapshot-proxy)", () => {
  it("a document whose prototype is such a Proxy", async () => {
    const shaped = Object.create(null) as Record<string, unknown>;
    for (const name of ["isPrototypeOf", "propertyIsEnumerable", "__lookupGetter__"]) shaped[name] = () => false;
    shaped.metadata = { note: SPLIT_KID };
    const document = Object.assign(Object.create(new Proxy(shaped, {})) as object, doc());
    await expectRefused((store) => ingestMemoryDocument(document as MemoryDocument, { store }), "snapshot-proxy");
    await expectRefused((store) => ingestChunkedDocument(doc(), [Object.assign(Object.create(new Proxy(shaped, {})) as object, callerChunk())] as never, { store }, DECLARED), "snapshot-proxy");
  });
});

describe("SNAP-1 benign (lead steer): the object shapes round 5 accepts are accepted", () => {
  const shapes: Record<string, () => MemoryDocument> = {
    "JSON.parse output": () => JSON.parse(JSON.stringify(doc({ metadata: { note: "ok", rows: [1, 2] }, tags: ["ops"] }))) as MemoryDocument,
    "a cross-realm plain object (node:vm)": () => runInNewContext(`({ id: "notes", text: ${JSON.stringify(PLAIN)}, binding: { scope: "workspace", workspaceId: "w1" },
      provenance: { sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" }, metadata: { note: "ok" }, tags: ["ops"] })`) as MemoryDocument,
    "a null-prototype object": () => Object.assign(Object.create(null) as object, doc({ metadata: Object.assign(Object.create(null) as object, { note: "ok" }) })) as MemoryDocument,
    "a class instance": () => {
      class Doc { readonly id = "notes"; readonly text = PLAIN; readonly binding = binding; readonly provenance = provenance; get title() { return "Notes"; } }
      return new Doc() as unknown as MemoryDocument;
    },
    "an Object.create base": () => Object.create(doc({ metadata: { note: "ok" } })) as MemoryDocument
  };
  for (const [name, make] of Object.entries(shapes)) {
    it(`${name}: ingestMemoryDocument and ingestChunkedDocument store it`, async () => {
      expect(await storedRecords((store) => ingestMemoryDocument(make(), { store }))).toContain("notes");
      expect(await storedRecords((store) => ingestChunkedDocument(make(), [callerChunk()], { store }, DECLARED))).toContain("notes");
    });
  }
  it("JSON.parse, cross-realm, null-prototype, class and Object.create specs and sources: ingestMemorySource stores them", async () => {
    const specs = [
      JSON.parse(JSON.stringify({ id: "runbook", binding, actor: "ops", tags: ["ops"] })),
      runInNewContext(`({ id: "runbook", binding: { scope: "workspace", workspaceId: "w1" }, actor: "ops" })`),
      Object.assign(Object.create(null) as object, { id: "runbook", binding, actor: "ops" }),
      new (class { readonly id = "runbook"; readonly binding = binding; get actor() { return "ops"; } })(),
      Object.create({ id: "runbook", binding, actor: "ops" })
    ];
    const sources = [
      JSON.parse(JSON.stringify({ uri: "file:///runbook.txt", text: PLAIN })),
      runInNewContext(`({ uri: "file:///runbook.txt", text: ${JSON.stringify(PLAIN)} })`),
      Object.assign(Object.create(null) as object, { uri: "file:///runbook.txt", text: PLAIN }),
      new (class { readonly uri = "file:///runbook.txt"; get text() { return PLAIN; } })(),
      Object.create({ uri: "file:///runbook.txt", text: PLAIN })
    ];
    for (let k = 0; k < specs.length; k += 1) {
      expect(await storedRecords((store) => ingestMemorySource(sources[k], specs[k], { store }))).toContain("runbook");
    }
  });
  it("a frozen caller document and a contextSidecar that returns a proposal are stored as before", async () => {
    const frozen = Object.freeze(doc({ metadata: Object.freeze({ note: "ok" }) }));
    const contextSidecar = (input: { chunks: { chunkId: string; text: string }[] }) => ({ narrative: "A nightly deploy note.", keys: ["deploy"], supports: [{ chunkId: input.chunks[0]!.chunkId, start: 0, end: 10 }] });
    const stored = await storedRecords((store) => ingestMemoryDocument(frozen, { store, contextSidecar }));
    expect(stored).toContain("A nightly deploy note.");
  });
});
