import { describe, expect, it, vi } from "vitest";

import {
  FACT_RESOLVE_PROTOCOL,
  InMemoryMemoryStore,
  buildContextPack,
  classifyFactResolutionIntent,
  createModelFactResolveExtractor,
  memoryAnswerContract,
  parseFactResolveResponse,
  renderContextPack,
  resolveRecalledFacts,
  type MemoryRecord
} from "./index.js";

function makeRecord(
  id: string,
  content: string,
  opts: { updatedAt?: string; seq?: number; metadata?: MemoryRecord["metadata"] } = {}
): MemoryRecord {
  const ts = opts.updatedAt ?? "2026-11-30T12:00:00.000Z";
  return {
    id,
    scope: "user",
    ownerId: "u1",
    kind: "semantic",
    content,
    tags: [],
    importance: 0.5,
    createdAt: ts,
    updatedAt: ts,
    metadata: {
      ...(opts.metadata ?? {}),
      ...(opts.seq === undefined ? {} : { ingestSeq: opts.seq })
    }
  };
}

describe("classifyFactResolutionIntent", () => {
  it("routes current-state questions to current without false positives on modifiers or titles", () => {
    expect(classifyFactResolutionIntent("What is the headquarters of Vaelor Observatory?")).toBe("current");
    expect(classifyFactResolutionIntent("Who is currently the director of the institute founded in 1995?")).toBe("current");
    expect(classifyFactResolutionIntent("Which country is All Saints Conservatory located in?")).toBe("current");
    expect(classifyFactResolutionIntent("Who composed Every Dawn?")).toBe("current");
    expect(classifyFactResolutionIntent("")).toBe("current");
  });

  it("routes historical, temporal-replay and aggregate questions without suppressing older values", () => {
    expect(classifyFactResolutionIntent("What was the original headquarters of Vaelor Observatory?")).toBe("history");
    expect(classifyFactResolutionIntent("Who was the previous director before the latest move?")).toBe("history");
    expect(classifyFactResolutionIntent("Where did Meridian Relay operate in 2019?")).toBe("history");
    expect(classifyFactResolutionIntent("What is the headquarters of Vaelor Observatory?", { asOf: { validTime: "2025-01-01T00:00:00.000Z" } })).toBe("history");

    expect(classifyFactResolutionIntent("How many cities has Solari Foundry operated in?")).toBe("aggregate");
    expect(classifyFactResolutionIntent("List all previous headquarters of Vaelor Observatory.")).toBe("history");
    expect(classifyFactResolutionIntent("List all headquarters of Vaelor Observatory.")).toBe("aggregate");
    expect(classifyFactResolutionIntent("Summarize all the recorded locations of Meridian Relay.")).toBe("aggregate");
  });
});

describe("parseFactResolveResponse and createModelFactResolveExtractor", () => {
  it("parses strict JSON, fenced JSON and prose-wrapped JSON while grounding to admittedRecordIds", async () => {
    const admitted = new Set(["mem_1", "mem_2"]);
    const wrapped = [
      "Here are the extracted claims:",
      "```json",
      JSON.stringify({
        claims: [
          { recordId: "mem_1", subject: "Vaelor Observatory", attribute: "headquarters", value: "Oren" },
          { recordId: "mem_999", subject: "Vaelor Observatory", attribute: "headquarters", value: "Hallucinated" },
          { recordId: "mem_2", subject: "Vaelor Observatory", attribute: "headquarters", value: "Brava" }
        ]
      }),
      "```",
      "Done."
    ].join("\n");
    expect(parseFactResolveResponse(wrapped, admitted)).toEqual([
      { recordId: "mem_1", subject: "Vaelor Observatory", attribute: "headquarters", value: "Oren" },
      { recordId: "mem_2", subject: "Vaelor Observatory", attribute: "headquarters", value: "Brava" }
    ]);

    const proseWrapped = `Result: {"claims":[{"recordId":"mem_1","subject":"Vaelor","attribute":"city","value":"Oren"}]} (end)`;
    expect(parseFactResolveResponse(proseWrapped, admitted)).toHaveLength(1);

    const complete = vi.fn(async () => wrapped);
    const extractor = createModelFactResolveExtractor({ complete, model: "fixture-t0" });
    const out = await extractor({
      query: "What is the headquarters of Vaelor Observatory?",
      records: [
        makeRecord("mem_1", "The headquarters of Vaelor Observatory is Oren.", { seq: 1 }),
        makeRecord("mem_2", "The headquarters of Vaelor Observatory is Brava.", { seq: 2 })
      ]
    });
    expect(out.model).toBe("fixture-t0");
    expect(out.claims).toHaveLength(2);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("ignores non-data accessors on claim objects without invoking getters", () => {
    const getter = vi.fn(() => { throw new Error("claim getter ran"); });
    const malicious = Object.defineProperty({ subject: "X", attribute: "y", value: "z" }, "recordId", {
      enumerable: true,
      get: getter
    });
    expect(parseFactResolveResponse({ claims: [malicious] }, new Set(["mem_1"]))).toEqual([]);
    expect(getter).not.toHaveBeenCalled();
  });
});

describe("resolveRecalledFacts", () => {
  it("resolves same-day updates newest-first by ingestSeq regardless of retrieval rank and normalizes bucket keys", async () => {
    // Deliberately place the oldest record at rank 0 and the newest at rank 2.
    const rOld = makeRecord("mem_1", "The headquarters of Vaelor Observatory is Oren. Other Guild noted Noise.", { seq: 10 });
    const rMid = makeRecord("mem_2", "Vaelor Observatory maintains its headquarters in Brava.", { seq: 50 });
    const rNew = makeRecord("mem_3", "Official filings list Port Lumen as the headquarters of The Vaelor Observatory.", { seq: 120 });

    const resolved = await resolveRecalledFacts({
      query: "What is the headquarters of Vaelor Observatory?",
      records: [rOld, rMid, rNew],
      extractor: () => ({
        model: "stub-t0",
        claims: [
          { recordId: "mem_1", subject: "Vaelor Observatory", attribute: "headquarters", value: "Oren", cardinality: "single" },
          { recordId: "mem_2", subject: "Vaelor Observatory", attribute: "headquarters:", value: "Brava", cardinality: "single" },
          { recordId: "mem_3", subject: "The Vaelor Observatory", attribute: "headquarters", value: "Port Lumen", cardinality: "single" },
          { recordId: "mem_1", subject: "Other Guild", attribute: "unrelated", value: "Noise" }
        ]
      })
    });

    expect(resolved).toBeDefined();
    expect(resolved!.protocol).toBe(FACT_RESOLVE_PROTOCOL);
    expect(resolved!.intent).toBe("current");
    expect(resolved!.groups).toHaveLength(2);
    // Query-relevant group comes first.
    expect(resolved!.groups[0]!.subject).toContain("Vaelor Observatory");
    expect(resolved!.groups[0]!.current?.value).toBe("Port Lumen");
    expect(resolved!.groups[0]!.current?.recordId).toBe("mem_3");
    expect(resolved!.groups[0]!.superseded.map((c) => c.value)).toEqual(["Brava", "Oren"]);
    expect(resolved!.citedRecordIds[0]).toBe("mem_3");
    expect(resolved!.text).toContain("current: Port Lumen (newest; [mem:mem_3], seq=120); superseded: Brava ([mem:mem_2], seq=50), Oren ([mem:mem_1], seq=10)");
  });

  it("retains every value oldest-to-newest for history and aggregate queries", async () => {
    const records = [
      makeRecord("mem_3", "Newest Seln", { seq: 90 }),
      makeRecord("mem_1", "Initial Oren", { seq: 10 }),
      makeRecord("mem_2", "Middle Brava", { seq: 40 })
    ];
    const extractor = () => ({
      claims: [
        { recordId: "mem_3", subject: "Solari Relay", attribute: "director", value: "Seln" },
        { recordId: "mem_1", subject: "Solari Relay", attribute: "director", value: "Oren" },
        { recordId: "mem_2", subject: "Solari Relay", attribute: "director", value: "Brava" }
      ]
    });

    const hist = await resolveRecalledFacts({
      query: "Who was the original director of Solari Relay?",
      records,
      extractor
    });
    expect(hist?.intent).toBe("history");
    expect(hist?.groups[0]?.current).toBeUndefined();
    expect(hist?.groups[0]?.history.map((c) => c.value)).toEqual(["Oren", "Brava", "Seln"]);
    expect(hist?.text).toContain("Oren ([mem:mem_1], seq=10) [earliest] -> Brava ([mem:mem_2], seq=40) -> Seln ([mem:mem_3], seq=90) [latest]");

    const agg = await resolveRecalledFacts({
      query: "How many directors has Solari Relay had?",
      records,
      extractor
    });
    expect(agg?.intent).toBe("aggregate");
    expect(agg?.groups[0]?.history.map((c) => c.value)).toEqual(["Oren", "Brava", "Seln"]);
  });

  it("keeps strict weak ordering over mixed dated and undated claims and flags cross-source or unorderable ties", async () => {
    // Mixed dated + undated with ingestSeq must stay transitive and resolve by ingestSeq cleanly.
    const a = makeRecord("mem_a", "In 2020 headquarters was Oren.", { seq: 30, metadata: { source: { timestamp: "2020-01-01T00:00:00.000Z" } } });
    const b = makeRecord("mem_b", "Headquarters is Brava.", { seq: 20 });
    const c = makeRecord("mem_c", "In 2025 headquarters was Seln.", { seq: 10, metadata: { source: { timestamp: "2025-01-01T00:00:00.000Z" } } });
    const mixed = await resolveRecalledFacts({
      query: "What is the headquarters of Meridian Archive?",
      records: [a, b, c],
      extractor: () => ({
        claims: [
          { recordId: "mem_a", subject: "Meridian Archive", attribute: "headquarters", value: "Oren", cardinality: "single" },
          { recordId: "mem_b", subject: "Meridian Archive", attribute: "headquarters", value: "Brava", cardinality: "single" },
          { recordId: "mem_c", subject: "Meridian Archive", attribute: "headquarters", value: "Seln", cardinality: "single" }
        ]
      })
    });
    // brief, Required 1: "mark a group CONTESTED ("mixed dated and undated provenance") when it
    // mixes dated and undated claims, unless the undated claims share a source with the dated ones and
    // their record order agrees. Keep the comparator a strict weak order; only the contested decision
    // changes." These claims carry no source, so the group is contested; the order stays the same strict
    // weak order (recorded day, then ingestSeq). Paired RED: memory-fact-resolve-conflict.test.ts.
    expect(mixed?.groups[0]?.contested).toBe(true);
    expect(mixed?.groups[0]?.current).toBeUndefined();
    expect(mixed?.groups[0]?.history.map((c) => c.recordId)).toEqual(["mem_c", "mem_b", "mem_a"]);
    expect(mixed?.text).toContain("conflicting (mixed dated and undated provenance)");

    // Cross-source conflict on same calendar day is flagged honestly.
    const s1 = makeRecord("mem_s1", "Alpha", { seq: 1, metadata: { source: { sourceUri: "doc://source-a" } } });
    const s2 = makeRecord("mem_s2", "Beta", { seq: 2, metadata: { source: { sourceUri: "doc://source-b" } } });
    const cross = await resolveRecalledFacts({
      query: "What is the status of Kestrel Guild?",
      records: [s1, s2],
      extractor: () => ({
        claims: [
          { recordId: "mem_s1", subject: "Kestrel Guild", attribute: "status", value: "Alpha", cardinality: "single" },
          { recordId: "mem_s2", subject: "Kestrel Guild", attribute: "status", value: "Beta", cardinality: "single" }
        ]
      })
    });
    expect(cross?.groups[0]?.contested).toBe(true);
    expect(cross?.text).toContain("conflicting (cross-source)");

    // Unsequenced identical timestamp tie is flagged as tied order rather than guessed.
    const t1 = makeRecord("mem_t1", "Alpha");
    const t2 = makeRecord("mem_t2", "Beta");
    const tied = await resolveRecalledFacts({
      query: "What is the status of Kestrel Guild?",
      records: [t1, t2],
      extractor: () => ({
        claims: [
          { recordId: "mem_t1", subject: "Kestrel Guild", attribute: "status", value: "Alpha", cardinality: "single" },
          { recordId: "mem_t2", subject: "Kestrel Guild", attribute: "status", value: "Beta", cardinality: "single" }
        ]
      })
    });
    expect(tied?.groups[0]?.contested).toBe(true);
    expect(tied?.text).toContain("conflicting (tied order)");
  });

  it("fails open on extractor errors and abort signals", async () => {
    const rec = makeRecord("mem_1", "Fact", { seq: 1 });
    expect(await resolveRecalledFacts({
      query: "What is X?",
      records: [rec],
      extractor: () => { throw new Error("provider timeout"); }
    })).toBeUndefined();

    const controller = new AbortController();
    controller.abort();
    const extractor = vi.fn(() => ({ claims: [{ recordId: "mem_1", subject: "X", attribute: "a", value: "1" }] }));
    expect(await resolveRecalledFacts({
      query: "What is X?",
      records: [rec],
      extractor,
      signal: controller.signal
    })).toBeUndefined();
    expect(extractor).not.toHaveBeenCalled();
  });
});

describe("buildContextPack resolvedFacts and memoryAnswerContract sameSourceNewestWins", () => {
  it("renders resolvedFacts before raw memories, aligns headers, enforces budget and keeps default-off byte-identical", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true });
    await store.put({ scope: "user", ownerId: "u1", content: "The headquarters of Vaelor Observatory is Oren.", tags: [], importance: 0.5 });
    const newest = await store.put({ scope: "user", ownerId: "u1", content: "The headquarters of Vaelor Observatory is Brava.", tags: [], importance: 0.5 });
    const hits = await store.search({ text: "headquarters Vaelor Observatory", scopes: ["user"], ownerId: "u1", limit: 5 });

    const resolvedText = `Resolved facts:\n- Vaelor Observatory | headquarters — current: Brava (newest; [mem:${newest.id}], seq=2)`;
    const packOff = buildContextPack(hits, { query: "What is the headquarters of Vaelor Observatory?", answerFromRecalledEvidence: true });
    const packOn = buildContextPack(hits, { query: "What is the headquarters of Vaelor Observatory?", answerFromRecalledEvidence: true, resolvedFacts: resolvedText });

    const renderedOff = renderContextPack(packOff);
    const renderedOn = renderContextPack(packOn);
    expect(renderedOff).toContain("resolve conflicts from evidence, not import order");
    expect(renderedOn).toContain("same-source updates: newest is current; across sources a conflict is flagged; a multi-valued fact keeps every listed value"); // Research ruling: on the C+ path the header reads "same-source updates: newest is current; across sources a conflict is flagged"; ruling: "a multi-valued fact keeps every listed value".
    expect(renderedOn.indexOf("Resolved facts:")).toBeLessThan(renderedOn.indexOf("Relevant memory"));
    expect(packOn.version.fingerprint).not.toBe(packOff.version.fingerprint);

    const tight = buildContextPack(hits, {
      query: "What is the headquarters of Vaelor Observatory?",
      answerFromRecalledEvidence: true,
      resolvedFacts: resolvedText,
      tokenBudget: packOff.totalEstimatedTokens
    });
    expect(tight.resolvedFacts).toBeUndefined();
    expect(tight.resolvedFactsOmitted).toBe("budget");

    // Default contract stays byte-identical; opt-in sameSourceNewestWins updates conflict wording.
    const defaultContract = memoryAnswerContract("factual-recall", false);
    const alignedContract = memoryAnswerContract("factual-recall", false, { sameSourceNewestWins: true });
    expect(defaultContract).toContain("A newer write alone does not settle conflicting facts.");
    expect(alignedContract).not.toContain("A newer write alone does not settle conflicting facts.");
    expect(alignedContract).toContain("For same-key, same-source updates, the newest record is current unless the question asks for history or past values");
    expect(memoryAnswerContract("factual-recall", false, { sameSourceNewestWins: false })).toBe(defaultContract);
  });
});
