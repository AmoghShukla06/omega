// the option set the C+ arm was measured with, applied verbatim to the ported code. Store
// and ingest keys go to the stores and the ingest pipeline, retrieval keys to the agent's retrieval
// policy and the store query, assembly keys to the assembly options. The measured config names the
// extractor by a model id; a deterministic stub extractor stands in for that model here. Every key
// is accepted without a refusal and has its documented effect, in retrieve mode (no assembly keys)
// and in assembled mode.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ingestMemoryDocument } from "@omega/memory/ingest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack, type ContextAssemblyOptions } from "./contexts.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { AgentSpec, MemoryQuery, MemoryRecord, RuntimeContext } from "./types.js";

/** The measured option set, byte for byte as reported for the C+ arm. */
const MEASURED = JSON.parse(
  "{\"store\":{\"ingestSeq\":true,\"atomicRecords\":true},\"retrieval\":{\"ingestSeqTieBreak\":true,\"ingestSeqRecency\":true},\"assembly\":{\"factResolve\":true,\"factResolveExtractor\":\"openai/gpt-4o-mini-2024-07-18\",\"factResolveCandidateLimit\":24}}"
) as {
  readonly store: { readonly ingestSeq: boolean; readonly atomicRecords: boolean };
  readonly retrieval: { readonly ingestSeqTieBreak: boolean; readonly ingestSeqRecency: boolean };
  readonly assembly: { readonly factResolve: boolean; readonly factResolveExtractor: string; readonly factResolveCandidateLimit: number };
};

const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const DOC = {
  id: "doc-measured",
  text: "Vaelor Observatory is headquartered in Oren. Vaelor Observatory moved its headquarters to Brava. Vaelor Observatory moved its headquarters to Port Lumen.",
  binding: { scope: "user" as const, ownerId: "u1" },
  provenance: { sourceUri: "doc://notes/measured", channel: "api", actor: "fixture-writer" }
};
const QUESTION = "Where is the Vaelor Observatory headquarters?";

function agentWith(retrieval: Record<string, unknown>): AgentSpec {
  return {
    id: "cplus-measured-agent",
    name: "C+ measured agent",
    instructions: "Answer from memory.",
    model: "unused",
    memory: { enabled: true, scopes: ["user"], topK: 2, retrieval: { mode: "hybrid", ...retrieval } }
  } as AgentSpec;
}

function seqOf(record: MemoryRecord): unknown {
  return (record.metadata as Record<string, unknown> | undefined)?.["ingestSeq"];
}

async function ingestMeasured(store: InMemoryMemoryStore | SqliteMemoryStore): Promise<MemoryRecord[]> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T09:00:00.000Z"));
  const receipt = await ingestMemoryDocument(DOC, { store, atomicRecords: MEASURED.store.atomicRecords });
  vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
  expect(receipt.recordIds).toHaveLength(3);
  const records = await store.list("user", { identity: { ownerId: "u1" } });
  return [...records].sort((a, b) => Number(seqOf(a)) - Number(seqOf(b)));
}

describe("the measured C+ option set applied to the port", () => {
  it("store section: ingestSeq and atomicRecords are accepted by InMemory and SQLite stores and the ingest pipeline", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: MEASURED.store.ingestSeq });
    const inMemory = await ingestMeasured(memory);
    expect(inMemory.map((record) => record.content)).toEqual([
      "Vaelor Observatory is headquartered in Oren.",
      "Vaelor Observatory moved its headquarters to Brava.",
      "Vaelor Observatory moved its headquarters to Port Lumen."
    ]);
    expect(inMemory.map(seqOf)).toEqual([1, 2, 3]);
    expect(inMemory.every((record) => (record.metadata as Record<string, { sourceChunkId?: unknown }>)["atomic"]?.sourceChunkId !== undefined)).toBe(true);

    const dir = await mkdtemp(path.join(tmpdir(), "omega-cplus-measured-"));
    dirs.push(dir);
    const sqlite = await SqliteMemoryStore.open(path.join(dir, "mem.db"), { ingestSeq: MEASURED.store.ingestSeq });
    closers.push(() => sqlite.close());
    const stored = await ingestMeasured(sqlite);
    expect(stored.map(seqOf)).toEqual([1, 2, 3]);
  });

  it("retrieve mode: the retrieval section reaches store search through assembly with no refusal and orders newest-first", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: MEASURED.store.ingestSeq });
    const records = await ingestMeasured(memory);
    const direct = await memory.search({ text: QUESTION, scopes: ["user"], ownerId: "u1", limit: 3, retrieval: { mode: "hybrid", ...MEASURED.retrieval } });
    // The two "moved" statements score alike; the newer one (seq 3) ranks above the older (seq 2).
    const rank = (rows: readonly { record: MemoryRecord }[], id: string) => rows.findIndex((row) => row.record.id === id);
    expect(rank(direct, records[2]!.id)).toBeGreaterThan(-1);
    expect(rank(direct, records[2]!.id)).toBeLessThan(rank(direct, records[1]!.id));

    const seen: MemoryQuery[] = [];
    const search = memory.search.bind(memory);
    vi.spyOn(memory, "search").mockImplementation(async (query, options) => {
      seen.push(query);
      return search(query, options);
    });
    const agent = agentWith(MEASURED.retrieval);
    const context: RuntimeContext = { runId: "r1", traceId: "t1", sessionId: "s1", userId: "u1", agent };
    const recalled: Array<{ error?: unknown }> = [];
    const pack = await assembleContextPack({ memory, agent, context, input: { input: QUESTION, userId: "u1" }, onRecalled: (detail) => recalled.push(detail) });
    expect(recalled.length).toBeGreaterThan(0);
    expect(recalled.every((detail) => detail.error === undefined)).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((query) => query.retrieval?.ingestSeqTieBreak === true && query.retrieval?.ingestSeqRecency === true)).toBe(true);
    expect(rank(pack.entries, records[2]!.id)).toBeGreaterThan(-1);
    expect(rank(pack.entries, records[1]!.id) === -1 || rank(pack.entries, records[2]!.id) < rank(pack.entries, records[1]!.id)).toBe(true);
    expect(pack.resolvedFacts).toBeUndefined();
  });

  it("assembled mode: every assembly key is accepted, the extractor runs once over the widened pool, and assembly keys stay out of store search", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: MEASURED.store.ingestSeq });
    const records = await ingestMeasured(memory);
    const extractor = vi.fn((input: { records: readonly { id: string; content: string }[] }) => ({
      model: MEASURED.assembly.factResolveExtractor,
      claims: input.records.map((record) => ({
        recordId: record.id,
        subject: "Vaelor Observatory",
        attribute: "headquarters",
        value: /Port Lumen/u.test(record.content) ? "Port Lumen" : /Brava/u.test(record.content) ? "Brava" : "Oren"
      }))
    }));
    const seen: MemoryQuery[] = [];
    const search = memory.search.bind(memory);
    vi.spyOn(memory, "search").mockImplementation(async (query, options) => {
      seen.push(query);
      return search(query, options);
    });
    const agent = agentWith(MEASURED.retrieval);
    const context: RuntimeContext = { runId: "r1", traceId: "t1", sessionId: "s1", userId: "u1", agent };
    // The measured config names the extractor by model id; the code takes a callable, so the stub stands in.
    const options = { ...MEASURED.assembly, factResolveExtractor: extractor } as unknown as ContextAssemblyOptions;
    const recalled: Array<{ error?: unknown }> = [];
    const pack = await assembleContextPack({ memory, agent, context, input: { input: QUESTION, userId: "u1" }, options, onRecalled: (detail) => recalled.push(detail) });
    expect(recalled.length).toBeGreaterThan(0);
    expect(recalled.every((detail) => detail.error === undefined)).toBe(true);
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(seen.some((query) => (query.limit ?? 0) >= MEASURED.assembly.factResolveCandidateLimit)).toBe(true);
    for (const query of seen) {
      expect(Object.keys(query)).not.toContain("factResolve");
      expect(Object.keys(query.retrieval ?? {})).not.toEqual(expect.arrayContaining(["factResolve"]));
      expect(Object.keys(query.retrieval ?? {})).not.toEqual(expect.arrayContaining(["factResolveExtractor"]));
      expect(Object.keys(query.retrieval ?? {})).not.toEqual(expect.arrayContaining(["factResolveCandidateLimit"]));
    }
    expect(pack.resolvedFacts).toContain(`current: Port Lumen (newest; [mem:${records[2]!.id}], seq=3, source=fixture-writer)`);
    expect(pack.resolvedFacts).toContain(`superseded: Brava ([mem:${records[1]!.id}], seq=2, source=fixture-writer)`);
    expect(pack.entries.map(({ record }) => record.id)).toContain(records[2]!.id);
    const rendered = renderContextPack(pack);
    expect(rendered.indexOf("Resolved facts")).toBeGreaterThan(-1);
    expect(rendered.indexOf("Resolved facts")).toBeLessThan(rendered.indexOf("Relevant memory"));
  });
});
