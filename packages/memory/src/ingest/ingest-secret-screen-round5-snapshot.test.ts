import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestChunkedDocument, ingestMemoryDocument } from "./pipeline.js";
import type { MemoryChunk, MemoryDocument } from "./types.js";

/**
 * round 5, NAMES-1/2/3 (fi-security ca58011a, in-process SDK): the ingest reads a caller's document and chunks
 * once, into a plain-data snapshot (snapshot.ts), and screens and writes only that. Each RED stores the key at
 * ff85b333 and is refused here with one value-free reason code, nothing stored. The benign set is stored. Synthetic test
 * keys only, built by concatenation.
 */
const KID = "AKIA" + "QZ7RTW2X9YB4MKVD";
const binding = { scope: "workspace" as const, workspaceId: "w1" };
const PLAIN = "The deploy job uploads the build every night and posts a summary to the channel.";
const DECLARED = { format: "prose", formatEvidence: "declared", formatReason: "test" } as never;

function newStore() {
  const store = new InMemoryMemoryStore({ writeGate: false });
  return { store, put: vi.spyOn(store, "put") };
}
afterEach(() => { vi.restoreAllMocks(); });
function doc(overrides: Record<string, unknown> = {}): MemoryDocument {
  return { id: "notes", text: PLAIN, binding, provenance: { sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" }, ...overrides } as MemoryDocument;
}
function callerChunk(overrides: Record<string, unknown> = {}): MemoryChunk {
  return { id: "notes#0", documentId: "notes", index: 0, total: 1, text: PLAIN, headingPath: [], charStart: 0, charEnd: PLAIN.length, tokenEstimate: 10,
    contentHash: "0".repeat(64), binding, provenance: doc().provenance, tags: [], format: "prose", boundary: "paragraph", rendered: false, metadata: {},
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

describe("NAMES-1: a typed array, Buffer or DataView in metadata, with an own string property holding a key", () => {
  for (const [name, make] of [["Uint8Array", () => new Uint8Array(4)], ["Buffer", () => Buffer.from("abc")], ["DataView", () => new DataView(new ArrayBuffer(8))]] as const) {
    it(`${name} (snapshot-type)`, async () => {
      const blob = make() as unknown as Record<string, unknown>;
      blob.note = KID;
      await expectRefused((store) => ingestMemoryDocument(doc({ metadata: { blob } }), { store }), "snapshot-type");
    });
  }
});

describe("NAMES-2: a Set or a custom iterable in tags or headingPath, holding a key", () => {
  it("a chunk's tags as a Set (snapshot-type)", async () => {
    await expectRefused((store) => ingestChunkedDocument(doc(), [callerChunk({ tags: new Set(["ops", KID]) })], { store }, DECLARED), "snapshot-type");
  });
  it("a chunk's headingPath as a Set (snapshot-type)", async () => {
    await expectRefused((store) => ingestChunkedDocument(doc(), [callerChunk({ headingPath: new Set(["Intro", KID]) })], { store }, DECLARED), "snapshot-type");
  });
  it("a chunk's headingPath as a custom iterable (snapshot-iterable)", async () => {
    const headingPath = { *[Symbol.iterator]() { yield "Intro"; yield KID; } };
    await expectRefused((store) => ingestChunkedDocument(doc(), [callerChunk({ headingPath })], { store }, DECLARED), "snapshot-iterable");
  });
  it("a document's tags as a Set, and as a custom iterable", async () => {
    await expectRefused((store) => ingestMemoryDocument(doc({ tags: new Set(["ops", KID]) }), { store }), "snapshot-type");
    await expectRefused((store) => ingestMemoryDocument(doc({ tags: { *[Symbol.iterator]() { yield KID; } } }), { store }), "snapshot-iterable");
  });
  it("a Map in metadata (snapshot-type)", async () => {
    await expectRefused((store) => ingestMemoryDocument(doc({ metadata: { m: new Map([["k", KID]]) } }), { store }), "snapshot-type");
  });
});

describe("NAMES-3: an accessor that answers the screen's reads alike and a key on a later read", () => {
  it("an own metadata getter: `ok` twice, then a key (stored at ff85b333)", async () => {
    let reads = 0;
    const metadata = { get note() { reads += 1; return reads <= 2 ? "ok" : KID; } };
    await expectRefused((store) => ingestMemoryDocument(doc({ metadata }), { store }), "snapshot-accessor");
    expect(reads).toBe(0);
  });
  it("an own unit label getter: `row 1` six times, then a key (stored at ff85b333)", async () => {
    let reads = 0;
    const unit = { type: "row", ordinal: 1, get label() { reads += 1; return reads <= 6 ? "row 1" : KID; } };
    await expectRefused((store) => ingestChunkedDocument(doc(), [callerChunk({ unit })], { store }, DECLARED), "snapshot-accessor");
    expect(reads).toBe(0);
  });
  it("a class's prototype getter (P-POLL H4 shape) is read once: the snapshot holds that read, the key is never read", async () => {
    let reads = 0;
    class Metadata { get note() { reads += 1; return reads <= 1 ? "ok" : KID; } }
    const stored = await storedRecords((store) => ingestMemoryDocument(doc({ metadata: new Metadata() }), { store }));
    expect(reads).toBe(1);
    expect(stored).not.toContain(KID);
  });
  it("a Proxy document, chunk or nested object (snapshot-proxy)", async () => {
    await expectRefused((store) => ingestMemoryDocument(new Proxy(doc(), {}), { store }), "snapshot-proxy");
    await expectRefused((store) => ingestChunkedDocument(doc(), [callerChunk({ unit: new Proxy({ type: "row", ordinal: 1, label: KID }, {}) })], { store }, DECLARED), "snapshot-proxy");
    await expectRefused((store) => ingestMemoryDocument(doc({ metadata: Object.create(new Proxy({ note: KID }, {})) }), { store }), "snapshot-proxy");
  });
});

describe("NAMES snapshot benign: no false refusals", () => {
  it("a class-instance document with plain data", async () => {
    class Note { id = "notes"; text = PLAIN; binding = binding; provenance = { sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" }; metadata = { team: "ops" }; }
    await storedRecords((store) => ingestMemoryDocument(new Note() as unknown as MemoryDocument, { store }));
  });
  it("a deeply frozen document and chunk", async () => {
    const freeze = <T>(value: T): T => { if (value !== null && typeof value === "object") { for (const child of Object.values(value)) freeze(child); Object.freeze(value); } return value; };
    await storedRecords((store) => ingestMemoryDocument(freeze(doc({ metadata: { team: "ops", nested: { list: [1, 2, 3] } }, tags: ["ops"] })), { store }));
    await storedRecords((store) => ingestChunkedDocument(freeze(doc()), [freeze(callerChunk({ headingPath: ["Intro"], tags: ["ops"] }))], { store }, DECLARED));
  });
  it("null-prototype documents, provenance, binding and metadata", async () => {
    const bare = <T extends object>(value: T): T => Object.assign(Object.create(null) as T, value);
    await storedRecords((store) => ingestMemoryDocument(bare({ ...doc(), binding: bare(binding), provenance: bare(doc().provenance!), metadata: bare({ team: "ops" }) }) as MemoryDocument, { store }));
  });
  it("a Date in metadata is refused with a word (snapshot-type); the record store refuses a Date too (it defines toJSON)", async () => {
    await expectRefused((store) => ingestMemoryDocument(doc({ metadata: { reviewedAt: new Date("2026-11-01T10:00:00.000Z") } }), { store }), "snapshot-type");
  });
  it("large plain metadata: 5,000 keys nested, a 20,000-string array, a shared object and a cycle-free DAG", async () => {
    const wide: Record<string, string> = {};
    for (let k = 0; k < 5_000; k += 1) wide[`field_${k}`] = `value ${k}`;
    const shared = { team: "ops" };
    const metadata = { source: { export: { rows: wide } }, list: Array.from({ length: 20_000 }, (_, k) => `item ${k}`), a: shared, b: shared };
    await storedRecords((store) => ingestMemoryDocument(doc({ metadata }), { store }));
  }, 60_000);
  it("an Object.create base and a class whose fields are prototype getters (P-POLL H4 shapes) read as before", async () => {
    const base = Object.create({ id: "notes", text: PLAIN, binding, provenance: doc().provenance }) as MemoryDocument;
    await storedRecords((store) => ingestMemoryDocument(base, { store }));
    class Model { get id() { return "notes"; } get text() { return PLAIN; } get binding() { return binding; } get provenance() { return doc().provenance; } }
    await storedRecords((store) => ingestMemoryDocument(new Model() as unknown as MemoryDocument, { store }));
  });
  it("sparse arrays, undefined fields and an array's own named property", async () => {
    const tags = ["ops", "infra"] as string[] & { note?: string };
    tags.note = "ignored";
    await storedRecords((store) => ingestMemoryDocument(doc({ title: undefined, tags, metadata: { gaps: [1, , 3] } }), { store }));
  });
});
