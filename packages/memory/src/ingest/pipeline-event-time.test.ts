import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { createBitemporalEnvelope, readBitemporalEnvelope, withBitemporalEnvelope } from "../temporal/envelope.js";
import type { JsonObject } from "../types.js";
import { chunkMemoryDocument } from "./chunk-dispatch.js";
import { ingestChunkedDocument, ingestMemoryDocument, type MemoryIngestOptions } from "./pipeline.js";
import { DEFAULT_INGEST_IMPORTANCE, OMEGA_MEMORY_INGEST_PROTOCOL, type MemoryChunk, type MemoryDocument } from "./types.js";
import { extractMemoryCascade } from "../extract/cascade.js";
import { defaultMemoryOntology } from "../ontology/default-ontology.js";

// All imports exist at BASE; these proposed optional fields must fail by assertion, not collection.
type EventTimeDocument = MemoryDocument & { readonly recordedAt?: string; readonly metadata?: JsonObject };
type EventTimeChunk = MemoryChunk & { readonly recordedAt?: string; readonly metadata?: JsonObject };
type EventTimeOptions = MemoryIngestOptions & { readonly autoEventTime?: boolean; readonly autoEventTimeCoarse?: unknown };
const NOW = "2026-03-03T12:34:56.000Z";
const FACT = "Yesterday I moved to Cedar Hall.";
const FORMAT = { format: "prose", formatEvidence: "declared", formatReason: "synthetic event-time fixture" } as const;

function document(extra: Partial<EventTimeDocument> = {}): EventTimeDocument {
  return {
    id: "event-time-document", text: FACT, format: "prose",
    binding: { scope: "workspace", workspaceId: "event-time-workspace" },
    provenance: { sourceUri: "synthetic://event-time", channel: "paste", actor: "synthetic-author" },
    ...extra
  };
}
async function ingest(doc = document(), extra: Omit<EventTimeOptions, "store"> = {}) {
  const store = new InMemoryMemoryStore();
  const options: EventTimeOptions = { store, ...extra };
  const put = vi.spyOn(store, "put");
  await ingestMemoryDocument(doc, options);
  const [stored] = await store.list("workspace");
  expect(stored).toBeDefined();
  return { stored: stored!, put };
}
async function ingestChunks(doc: EventTimeDocument, chunks: readonly EventTimeChunk[], extra: Omit<EventTimeOptions, "store"> = {}) {
  const store = new InMemoryMemoryStore();
  const options: EventTimeOptions = { store, ...extra };
  const put = vi.spyOn(store, "put");
  await ingestChunkedDocument(doc, chunks, options, FORMAT);
  return { records: await store.list("workspace"), put };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ingest event-time envelopes", () => {
  it("B2-P1: a dated fact gets an envelope by default", async () => {
    const { stored, put } = await ingest();
    const expected = createBitemporalEnvelope({
      validFrom: "2026-03-02T00:00:00.000Z", recordedAt: NOW, coverage: "asserted"
    });
    expect(readBitemporalEnvelope(put.mock.calls[0]![0].metadata)).toEqual(expected);
    expect(readBitemporalEnvelope(stored.metadata)).toEqual(expected);
    expect(readBitemporalEnvelope(JSON.parse(JSON.stringify(stored.metadata)) as JsonObject)).toEqual(expected);
    expect(stored.content).toBe(FACT);
    expect(stored.metadata).toMatchObject({ ingest: { documentId: "event-time-document", ingestedAt: NOW } });
  });

  it("B2-P2: switch off gives no envelope", async () => {
    const doc = document();
    const [chunk] = chunkMemoryDocument(doc);
    const extraction = await extractMemoryCascade(chunk!.text, { ontology: defaultMemoryOntology(), tags: chunk!.tags });
    const { stored, put } = await ingest(doc, { autoEventTime: false });
    // Complete pre-B2 put shape for this legacy input, independently assembled from the base contract.
    const expected = {
      kind: "semantic", scope: "workspace", workspaceId: "event-time-workspace", content: FACT,
      tags: [...chunk!.tags], importance: DEFAULT_INGEST_IMPORTANCE,
      metadata: {
        entities: extraction.entities.map((entity) => entity.normalizedName),
        ingest: {
          protocol: OMEGA_MEMORY_INGEST_PROTOCOL, documentId: chunk!.documentId, chunkId: chunk!.id,
          chunkIndex: chunk!.index, chunkTotal: chunk!.total, charStart: chunk!.charStart, charEnd: chunk!.charEnd,
          tokenEstimate: chunk!.tokenEstimate, contentHash: chunk!.contentHash, headingPath: [...chunk!.headingPath],
          format: chunk!.format, boundary: chunk!.boundary, rendered: chunk!.rendered, ingestedAt: NOW,
          sourceUri: doc.provenance.sourceUri, channel: doc.provenance.channel, actor: doc.provenance.actor
        },
        extraction: {
          ontologyId: extraction.ontologyId, ontologyVersion: extraction.ontologyVersion,
          entities: extraction.entities.filter((entity) => entity.typeId !== undefined).map((entity) => ({
            id: entity.id, name: entity.name, typeId: entity.typeId ?? null, evidence: entity.typeEvidence ?? null,
            stage: entity.stage, confidence: entity.confidence, aliases: [...entity.aliases]
          })),
          relations: extraction.relations.map((relation) => ({
            subjectId: relation.subjectId, predicate: relation.predicate, objectId: relation.objectId,
            stage: relation.stage, confidence: relation.confidence,
            ...(relation.claimedPredicate !== undefined ? { claimedPredicate: relation.claimedPredicate } : {}),
            ...(relation.demotedReason !== undefined ? { demotedReason: relation.demotedReason } : {})
          })),
          stats: { ...extraction.stats }
        }
      }
    };
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toEqual(expected);
    expect(JSON.stringify(put.mock.calls[0]![0])).toBe(JSON.stringify(expected));
    expect(stored.metadata).not.toHaveProperty("omegaTemporal");
    expect(stored.content).toBe(FACT);
  });

  it("B2-P3: a caller envelope is kept", async () => {
    const envelope = createBitemporalEnvelope({
      validFrom: "2025-01-01T00:00:00.000Z", recordedAt: "2025-01-02T00:00:00.000Z", coverage: "observed"
    });
    const metadata = Object.freeze(withBitemporalEnvelope({ source: "caller", ingest: { documentId: "not-the-id" } }, envelope));
    const { stored } = await ingest(document({ metadata }));
    expect(readBitemporalEnvelope(stored.metadata)).toEqual(envelope);
    expect(stored.metadata).toMatchObject({ source: "caller", ingest: { documentId: "event-time-document" } });
    expect(metadata.ingest).toEqual({ documentId: "not-the-id" });
    expect(metadata.omegaTemporal).toEqual(envelope);
  });

  it("B2-P4: an undated fact gets no envelope", async () => {
    const { stored } = await ingest(document({ text: "I prefer Cedar Hall." }));
    expect(stored.metadata).not.toHaveProperty("omegaTemporal");
  });

  it("B2-P5: the document recording instant anchors the event", async () => {
    const doc = document({ recordedAt: "2026-02-10T08:00:00.000Z" });
    const { stored } = await ingest(doc);
    expect(readBitemporalEnvelope(stored.metadata)).toMatchObject({
      validFrom: "2026-02-09T00:00:00.000Z", recordedAt: "2026-02-10T08:00:00.000Z"
    });
    expect(stored.metadata).toMatchObject({ ingest: { ingestedAt: NOW } });
  });

  it("B2-P6: each chunk recording instant takes precedence over the document", async () => {
    const doc = document({ recordedAt: "2026-01-01T00:00:00.000Z" });
    const [base] = chunkMemoryDocument(doc);
    const chunks: EventTimeChunk[] = [
      { ...base!, total: 2, recordedAt: "2026-02-10T08:00:00.000Z" },
      { ...base!, id: "event-time-document#1", index: 1, total: 2, text: "Yesterday I visited Rowan Hall.",
        recordedAt: "2026-02-12T09:00:00.000Z" }
    ];
    const { put } = await ingestChunks(doc, chunks);
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls.map(([record]) => readBitemporalEnvelope(record.metadata))).toEqual([
      createBitemporalEnvelope({ validFrom: "2026-02-09T00:00:00.000Z", recordedAt: "2026-02-10T08:00:00.000Z", coverage: "asserted" }),
      createBitemporalEnvelope({ validFrom: "2026-02-11T00:00:00.000Z", recordedAt: "2026-02-12T09:00:00.000Z", coverage: "asserted" })
    ]);
  });

  // Replaces r1 B2-P7, which incorrectly treated mtime/Last-Modified as transaction time.
  it("RED2 B2-L2 document sourceUpdatedAt cannot backdate recording or yesterday", async () => {
    const original = document();
    const sourceUpdatedAt = "2026-02-10T08:00:00.000Z";
    const doc = document({ provenance: { ...original.provenance, sourceUpdatedAt } });
    const { stored, put } = await ingest(doc);
    const expected = createBitemporalEnvelope({ validFrom: "2026-03-02T00:00:00.000Z", recordedAt: NOW, coverage: "asserted" });
    expect(readBitemporalEnvelope(put.mock.calls[0]![0].metadata)).toEqual(expected);
    expect(readBitemporalEnvelope(stored.metadata)).toEqual(expected);
    expect(stored.metadata).toMatchObject({ ingest: { ingestedAt: NOW, sourceUpdatedAt } });
  });

  it("RED2 B2-L2 chunk sourceUpdatedAt cannot backdate recording or yesterday", async () => {
    const original = document();
    const doc = document({ provenance: { ...original.provenance, sourceUpdatedAt: "2026-02-10T08:00:00.000Z" } });
    const [chunk] = chunkMemoryDocument(doc);
    const sourceUpdatedAt = "2026-02-12T09:00:00.000Z";
    const { records, put } = await ingestChunks(doc, [{ ...chunk!, provenance: { ...chunk!.provenance, sourceUpdatedAt } }]);
    const expected = createBitemporalEnvelope({ validFrom: "2026-03-02T00:00:00.000Z", recordedAt: NOW, coverage: "asserted" });
    expect(readBitemporalEnvelope(put.mock.calls[0]![0].metadata)).toEqual(expected);
    expect(readBitemporalEnvelope(records[0]!.metadata)).toEqual(expected);
    expect(records[0]!.metadata).toMatchObject({ ingest: { ingestedAt: NOW, sourceUpdatedAt } });
    // A document-only mtime must not be used when a prechunked input lacks its own mtime either.
    const { records: fallback } = await ingestChunks(doc, [{ ...chunk!, provenance: original.provenance }]);
    expect(readBitemporalEnvelope(fallback[0]!.metadata)).toEqual(expected);
  });

  it("B2-P8: a chunk caller envelope wins over document metadata even with proposal off", async () => {
    const envelope = createBitemporalEnvelope({ validFrom: "2024-01-01T00:00:00.000Z", recordedAt: NOW });
    const other = createBitemporalEnvelope({ validFrom: "2025-01-01T00:00:00.000Z", recordedAt: NOW });
    const doc = document({ metadata: withBitemporalEnvelope({ documentNote: "keep" }, other) });
    const [chunk] = chunkMemoryDocument(doc);
    const metadata = Object.freeze(withBitemporalEnvelope({ chunkNote: "keep" }, envelope));
    for (const autoEventTime of [true, false]) {
      const { records } = await ingestChunks(doc, [{ ...chunk!, metadata }], { autoEventTime });
      expect(readBitemporalEnvelope(records[0]!.metadata)).toEqual(envelope);
      expect(records[0]!.metadata).toMatchObject({ documentNote: "keep", chunkNote: "keep" });
    }
  });

  it("B2-P9: invalid anchors, ambiguous, coarse and future phrases get no envelope", async () => {
    for (const doc of [
      document({ recordedAt: "not-an-instant" }),
      document({ text: "Yesterday I moved; two days ago I packed." }),
      document({ text: "Last year I moved." }),
      document({ text: "Tomorrow I move." })
    ]) {
      expect((await ingest(doc)).stored.metadata).not.toHaveProperty("omegaTemporal");
    }
  });

  it("G6-R8 ingest proposes a month envelope only when autoEventTimeCoarse is own-true", async () => {
    const { stored } = await ingest(document({ text: "Last month I moved to Cedar Hall." }), { autoEventTimeCoarse: true });
    const envelope = readBitemporalEnvelope(stored.metadata) as ({ validFromPrecision?: unknown } & ReturnType<typeof readBitemporalEnvelope>);
    expect(envelope?.validFrom).toBe("2026-02-01T00:00:00.000Z");
    expect(envelope?.validFromPrecision).toBe("month");
  });

  it("G6-G5 ingest ignores an inherited or non-true autoEventTimeCoarse", async () => {
    const doc = document({ text: "Last month I moved." });
    const store = new InMemoryMemoryStore();
    // The helper's `{ store, ...extra }` spread drops inherited keys, so the inherited case builds options directly.
    const inherited = Object.assign(Object.create({ autoEventTimeCoarse: true }) as EventTimeOptions, { store });
    await ingestMemoryDocument(doc, inherited);
    const [stored] = await store.list("workspace");
    expect(stored!.metadata).not.toHaveProperty("omegaTemporal");
    for (const autoEventTimeCoarse of ["true", 1]) {
      expect((await ingest(doc, { autoEventTimeCoarse })).stored.metadata).not.toHaveProperty("omegaTemporal");
    }
    // A polluted Object.prototype trap cannot report the flag on a transparent Proxy of the options.
    const polluted = Object.getOwnPropertyDescriptor(Object.prototype, "getOwnPropertyDescriptor");
    Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", {
      configurable: true, writable: true,
      value: (target: object, key: PropertyKey) => key === "autoEventTimeCoarse"
        ? { value: true, writable: true, enumerable: true, configurable: true }
        : Reflect.getOwnPropertyDescriptor(target, key)
    });
    const proxied = new InMemoryMemoryStore();
    try {
      await ingestMemoryDocument(doc, new Proxy<EventTimeOptions>({ store: proxied }, {}));
    } finally {
      if (polluted === undefined) delete (Object.prototype as { getOwnPropertyDescriptor?: unknown }).getOwnPropertyDescriptor;
      else Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", polluted);
    }
    const [fromProxy] = await proxied.list("workspace");
    expect(fromProxy!.metadata).not.toHaveProperty("omegaTemporal");
  });

  it("G6-G6 autoEventTime false wins over autoEventTimeCoarse true", async () => {
    const doc = document({ text: "Last month I moved." });
    expect((await ingest(doc, { autoEventTime: false, autoEventTimeCoarse: true })).stored.metadata).not.toHaveProperty("omegaTemporal");
  });

  it("B2-P10: a proxy-only off switch or timestamp cannot change the proposal", async () => {
    const getTimestamp = vi.fn(() => "1999-01-01T00:00:00.000Z");
    const doc = new Proxy(document(), {
      get(target, key, receiver) {
        return key === "recordedAt" ? getTimestamp() : Reflect.get(target, key, receiver);
      }
    });
    const store = new InMemoryMemoryStore();
    const getFlag = vi.fn(() => false);
    const options = new Proxy<EventTimeOptions>({ store }, {
      get(target, key, receiver) {
        return key === "autoEventTime" ? getFlag() : Reflect.get(target, key, receiver);
      }
    });
    // round 5 (NAMES-1/2/3 snapshot): a Proxy document is refused (snapshot-proxy) before any read through its traps.
    await expect(ingestMemoryDocument(doc, options)).rejects.toMatchObject({ code: "MEMING_WRITE_BLOCKED", details: { blockedBy: ["snapshot-proxy"] } });
    expect(await store.list("workspace")).toHaveLength(0);
    // The options Proxy (not a document) is read as before: its own `autoEventTime` through the descriptor, never the trap.
    await ingestMemoryDocument(document(), options);
    const [stored] = await store.list("workspace");
    expect(readBitemporalEnvelope(stored!.metadata)?.recordedAt).toBe(NOW);
    expect(getTimestamp).not.toHaveBeenCalled();
    expect(getFlag).not.toHaveBeenCalled();
  });

  it("B2-P11: a present null caller envelope is not replaced", async () => {
    const { stored } = await ingest(document({ metadata: { omegaTemporal: null } }));
    expect(stored.metadata).toHaveProperty("omegaTemporal", null);
  });
});

// RED2 is against r1 + its supplied proposer; every expansion below is an independently named case.
describe("RED2 B2 ingest safety", () => {
  it("RED2 B2-L1 ingest abstains on the day before yesterday", async () => {
    const text = "The day before yesterday I moved to Cedar Hall.";
    const { stored, put } = await ingest(document({ text }));
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0].metadata).not.toHaveProperty("omegaTemporal");
    expect(stored.metadata).not.toHaveProperty("omegaTemporal");
    expect(stored.content).toBe(text);
  });

  for (const level of ["document", "chunk"] as const) {
    for (const shape of ["non-enumerable-own", "caller-prototype"] as const) {
      for (const autoEventTime of [true, false]) {
        for (const valueKind of ["envelope", "null"] as const) {
          it(`RED2 B2-L3 ingest ${level} ${shape} ${valueKind} autoEventTime=${autoEventTime}`, async () => {
            const envelope = createBitemporalEnvelope({ validFrom: "2025-01-01T00:00:00.000Z", recordedAt: NOW });
            const other = createBitemporalEnvelope({ validFrom: "2024-01-01T00:00:00.000Z", recordedAt: NOW });
            const value = valueKind === "null" ? null : withBitemporalEnvelope({}, envelope).omegaTemporal!;
            const holder = Object.freeze(Object.defineProperty({}, "omegaTemporal", { value, enumerable: false }));
            const metadata = (shape === "non-enumerable-own" ? holder : Object.freeze(Object.create(holder))) as JsonObject;
            const descriptor = Object.getOwnPropertyDescriptor(metadata, "omegaTemporal");
            const prototype = Object.getPrototypeOf(metadata);
            const doc = document({ metadata: level === "document" ? metadata : withBitemporalEnvelope({}, other) });
            const [chunk] = chunkMemoryDocument(doc);
            const result = level === "document"
              ? await ingest(doc, { autoEventTime })
              : await ingestChunks(doc, [{ ...chunk!, metadata }], { autoEventTime });
            const outgoing = result.put.mock.calls[0]![0].metadata!;
            expect(Object.hasOwn(outgoing, "omegaTemporal")).toBe(true);
            expect(outgoing.omegaTemporal).toEqual(value);
            const stored = "stored" in result ? result.stored : result.records[0]!;
            expect(stored.metadata).toHaveProperty("omegaTemporal", value);
            expect(JSON.parse(JSON.stringify(stored.metadata))).toHaveProperty("omegaTemporal", value);
            expect(Object.getOwnPropertyDescriptor(metadata, "omegaTemporal")).toEqual(descriptor);
            expect(Object.getPrototypeOf(metadata)).toBe(prototype);
          });
        }
      }
    }
  }
});
