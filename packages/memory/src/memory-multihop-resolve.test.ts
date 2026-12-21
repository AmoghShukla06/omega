// bounded multi-hop fact resolution tests (memory layer).
// Synthetic fixtures only, zero benchmark names, deterministic clocks and extractors.
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  buildFactResolvePrompt,
  createModelFactResolveExtractor,
  parseFactResolveReply,
  reprojectMultiHopResolvedFacts,
  resolveMultiHopFacts,
  type FactResolveExtractInput,
  type FactResolveExtractor,
  type MemoryQuery,
  type MemoryRecord
} from "./index.js";

const SAME_DAY = "2026-11-30T12:00:00.000Z";

function makeRecord(
  id: string,
  content: string,
  opts: { updatedAt?: string; seq?: number; metadata?: MemoryRecord["metadata"] } = {}
): MemoryRecord {
  const ts = opts.updatedAt ?? SAME_DAY;
  return {
    id,
    scope: "user",
    ownerId: "u1",
    content,
    tags: [],
    importance: 0.5,
    createdAt: ts,
    updatedAt: ts,
    ...(opts.seq !== undefined || opts.metadata !== undefined
      ? {
          metadata: {
            ...(opts.metadata ?? {}),
            ...(opts.seq !== undefined ? { ingestSeq: opts.seq } : {})
          }
        }
      : {})
  };
}

describe("MH-2: buildFactResolvePrompt and parseFactResolveReply", () => {
  const sampleRecords = [
    makeRecord("mem_1", "Vaelor Observatory is affiliated with Brava Institute.", { seq: 1 })
  ];

  it("keeps buildFactResolvePrompt byte-identical when allowFollowUp is omitted, false, inherited, or an accessor", () => {
    const base = buildFactResolvePrompt({ query: "Who directs Vaelor Observatory?", records: sampleRecords });
    expect(buildFactResolvePrompt({ query: "Who directs Vaelor Observatory?", records: sampleRecords, allowFollowUp: false })).toBe(base);

    const inherited = Object.assign(Object.create({ allowFollowUp: true }), {
      query: "Who directs Vaelor Observatory?",
      records: sampleRecords
    }) as FactResolveExtractInput;
    expect(buildFactResolvePrompt(inherited)).toBe(base);

    const getter = vi.fn(() => true);
    const accessor = Object.defineProperty(
      { query: "Who directs Vaelor Observatory?", records: sampleRecords },
      "allowFollowUp",
      { enumerable: true, get: getter }
    ) as FactResolveExtractInput;
    expect(buildFactResolvePrompt(accessor)).toBe(base);
    expect(getter).not.toHaveBeenCalled();

    const multi = buildFactResolvePrompt({
      query: "Who directs the organization that Vaelor Observatory is affiliated with?",
      records: sampleRecords,
      allowFollowUp: true
    });
    expect(multi).not.toBe(base);
    expect(multi).toContain("followUp");
    expect(multi).toContain("bridgeSubject");
    expect(multi).toContain("bridgeAttribute");
    expect(multi).toContain("targetAttribute");
  });

  it("parses valid followUp, tracks parseStatus (ok/empty/unparseable), and rejects getters/malformed followUp", () => {
    const admitted = new Set(["mem_1"]);

    const okReply = parseFactResolveReply(
      JSON.stringify({
        claims: [{ recordId: "mem_1", subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }],
        followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" }
      }),
      admitted
    );
    expect(okReply.parseStatus).toBe("ok");
    expect(okReply.claims).toHaveLength(1);
    expect(okReply.followUp).toEqual({
      bridgeSubject: "Vaelor Observatory",
      bridgeAttribute: "affiliation",
      targetAttribute: "director"
    });

    const emptyReply = parseFactResolveReply(JSON.stringify({ claims: [] }), admitted);
    expect(emptyReply.parseStatus).toBe("empty");
    expect(emptyReply.claims).toEqual([]);

    const nullFollowUp = parseFactResolveReply(
      JSON.stringify({
        claims: [{ recordId: "mem_1", subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }],
        followUp: null
      }),
      admitted
    );
    expect(nullFollowUp.parseStatus).toBe("ok");
    expect(nullFollowUp.claims).toHaveLength(1);
    expect(nullFollowUp.followUp).toBeUndefined();

    const badReply = parseFactResolveReply("not valid json at all", admitted);
    expect(badReply.parseStatus).toBe("unparseable");
    expect(badReply.claims).toEqual([]);

    // Throwing getter on followUp must never be invoked.
    const getter = vi.fn(() => { throw new Error("followUp getter ran"); });
    const withGetter = {
      claims: [{ recordId: "mem_1", subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }],
      followUp: Object.defineProperty(
        { bridgeAttribute: "affiliation", targetAttribute: "director" },
        "bridgeSubject",
        { enumerable: true, get: getter }
      )
    };
    const parsedGetter = parseFactResolveReply(withGetter, admitted);
    expect(getter).not.toHaveBeenCalled();
    expect(parsedGetter.claims).toHaveLength(1);
    expect(parsedGetter.followUp).toBeUndefined();

    // Control characters / newlines in followUp are dropped.
    const withControl = parseFactResolveReply(
      {
        claims: [{ recordId: "mem_1", subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }],
        followUp: { bridgeSubject: "Vaelor\nInjected", bridgeAttribute: "affiliation", targetAttribute: "director" }
      },
      admitted
    );
    expect(withControl.followUp).toBeUndefined();
  });
});

describe("resolveMultiHopFacts (T1-T6, T8)", () => {
  async function seedLargeTwoHopStore() {
    const store = new InMemoryMemoryStore({
      embedder: null,
      selector: null,
      ingestSeq: true,
      clock: () => SAME_DAY
    });
    const r1Old = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Vaelor Observatory is affiliated with Oren Lab.",
      tags: [],
      importance: 0.5
    });
    const r2Stale = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Oren Lab is directed by Kora Nelm.",
      tags: [],
      importance: 0.5
    });
    const r2Old = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Brava Institute is directed by Daro Seln.",
      tags: [],
      importance: 0.5
    });
    for (let i = 0; i < 500; i += 1) {
      await store.put({
        scope: "user",
        ownerId: "u1",
        content: `Survey station S-${i} recorded wind speed ${i % 40} knots on ridge ${i % 17}.`,
        tags: [],
        importance: 0.5
      });
    }
    const rZeroOverlapHop1 = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Mirel Kest founded Northgate Hall.",
      tags: [],
      importance: 0.5
    });
    for (let i = 500; i < 1200; i += 1) {
      await store.put({
        scope: "user",
        ownerId: "u1",
        content: `Archive parcel P-${i} holds mineral samples from sector ${i % 23}.`,
        tags: [],
        importance: 0.5
      });
    }
    const r1New = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Vaelor Observatory is affiliated with Brava Institute.",
      tags: [],
      importance: 0.5
    });
    for (let i = 1200; i < 1600; i += 1) {
      await store.put({
        scope: "user",
        ownerId: "u1",
        content: `Harbor buoy B-${i} reported tide height ${i % 12} meters.`,
        tags: [],
        importance: 0.5
      });
    }
    const rZeroOverlapHop2 = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Northgate Hall displays a silver heron on its crest.",
      tags: [],
      importance: 0.5
    });
    for (let i = 1600; i < 1800; i += 1) {
      await store.put({
        scope: "user",
        ownerId: "u1",
        content: `Relay node N-${i} synced ledger block ${i}.`,
        tags: [],
        importance: 0.5
      });
    }
    const r2New = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Brava Institute is directed by Talis Venn.",
      tags: [],
      importance: 0.5
    });
    for (let i = 1800; i < 2150; i += 1) {
      await store.put({
        scope: "user",
        ownerId: "u1",
        content: `Telemetry log L-${i} noted ambient pressure ${980 + (i % 40)} hPa.`,
        tags: [],
        importance: 0.5
      });
    }
    return { store, r1Old, r1New, r2Stale, r2Old, r2New, rZeroOverlapHop1, rZeroOverlapHop2 };
  }

  it("T1: resolves chained updates across >2100 records where Hop-1 changed, following newest bridge only", async () => {
    const { store, r1New, r2New } = await seedLargeTwoHopStore();
    const seenQueries: MemoryQuery[] = [];
    const origSearch = store.search.bind(store);
    vi.spyOn(store, "search").mockImplementation(async (q, opts) => {
      seenQueries.push(q);
      return origSearch(q, opts);
    });

    const extractor = vi.fn<FactResolveExtractor>(({ query, records, allowFollowUp }) => {
      if (query.includes("Vaelor Observatory")) {
        const claims = records.flatMap((record) => {
          const m = /^Vaelor Observatory is affiliated with ([^.]+)\./u.exec(record.content);
          return m ? [{ recordId: record.id, subject: "Vaelor Observatory", attribute: "affiliation", value: m[1]! }] : [];
        });
        return {
          claims,
          ...(allowFollowUp
            ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" } }
            : {})
        };
      }
      const claims = records.flatMap((record) => {
        const m = /^(Brava Institute|Oren Lab) is directed by ([^.]+)\./u.exec(record.content);
        return m ? [{ recordId: record.id, subject: m[1]!, attribute: "director", value: m[2]! }] : [];
      });
      return { claims };
    });

    const query: MemoryQuery = {
      text: "Who directs the organization that Vaelor Observatory is affiliated with?",
      scopes: ["user"],
      ownerId: "u1",
      limit: 24,
      retrieval: { mode: "hybrid", ingestSeqTieBreak: true, ingestSeqRecency: true }
    };

    // RED baseline at maxHops=1: misses Talis Venn.
    const hop1Only = await resolveMultiHopFacts({ store, query, extractor, maxHops: 1, candidateLimit: 24 });
    expect(hop1Only.diagnostics.searchesIssued).toBe(1);
    expect(hop1Only.diagnostics.stopReason).toBe("disabled");
    expect(hop1Only.resolved?.text).not.toContain("Talis Venn");

    seenQueries.length = 0;
    extractor.mockClear();

    // GREEN at maxHops=2: issues 2 searches, bridges on Brava Institute (not Oren Lab), resolves Talis Venn.
    const multi = await resolveMultiHopFacts({ store, query, extractor, maxHops: 2, candidateLimit: 24 });
    expect(multi.diagnostics.searchesIssued).toBe(2);
    expect(multi.diagnostics.extractorCalls).toBe(2);
    expect(multi.diagnostics.hopsResolved).toBe(2);
    expect(multi.diagnostics.followUpProposed).toBe(true);
    expect(multi.diagnostics.followUpTriggered).toBe(true);
    expect(multi.diagnostics.stopReason).toBe("max-hops");
    expect(multi.diagnostics.resolvedFactsPresent).toBe(true);
    expect(seenQueries).toHaveLength(2);
    expect(seenQueries[1]!.text).toContain("Brava Institute");
    expect(seenQueries[1]!.text).not.toContain("Oren Lab");
    expect(seenQueries[1]!.entities).toEqual(["Brava Institute"]);
    expect(multi.resolved?.text).toContain(`Step 1 (bridge): Vaelor Observatory | affiliation — current: Brava Institute (newest; [mem:${r1New.id}]`);
    expect(multi.resolved?.text).toContain(`Step 2 (final answer): Brava Institute | director — current: Talis Venn (newest; [mem:${r2New.id}]`);
    expect(multi.resolved?.text).not.toContain("current: Kora Nelm");
    expect(multi.resolved?.text).not.toContain("current: Daro Seln");
    // Primary citations promoted: Step 2 primary at index 0, Step 1 primary at index 1.
    expect(multi.results[0]!.record.id).toBe(r2New.id);
    expect(multi.results[1]!.record.id).toBe(r1New.id);
  });

  it("T2: retrieves Hop-2 record sharing zero lexical words with the original question across >2100 records", async () => {
    const { store, rZeroOverlapHop1, rZeroOverlapHop2 } = await seedLargeTwoHopStore();
    const extractor = vi.fn<FactResolveExtractor>(({ query, records, allowFollowUp }) => {
      if (query.includes("Mirel Kest")) {
        const claims = records.flatMap((r) => {
          const m = /^Mirel Kest founded ([^.]+)\./u.exec(r.content);
          return m ? [{ recordId: r.id, subject: "Mirel Kest", attribute: "founded", value: m[1]! }] : [];
        });
        return {
          claims,
          ...(allowFollowUp
            ? { followUp: { bridgeSubject: "Mirel Kest", bridgeAttribute: "founded", targetAttribute: "emblem" } }
            : {})
        };
      }
      const claims = records.flatMap((r) => {
        const m = /^Northgate Hall displays a ([^.]+?) on its crest\./u.exec(r.content);
        return m ? [{ recordId: r.id, subject: "Northgate Hall", attribute: "emblem", value: m[1]! }] : [];
      });
      return { claims };
    });

    const query: MemoryQuery = {
      text: "What is the emblem of the sanctuary founded by Mirel Kest?",
      scopes: ["user"],
      ownerId: "u1",
      limit: 24,
      retrieval: { mode: "hybrid", ingestSeqTieBreak: true }
    };

    const oneHop = await resolveMultiHopFacts({ store, query, extractor, maxHops: 1, candidateLimit: 24 });
    expect(oneHop.results.some((r) => r.record.id === rZeroOverlapHop2.id)).toBe(false);

    const twoHop = await resolveMultiHopFacts({ store, query, extractor, maxHops: 2, candidateLimit: 24 });
    expect(twoHop.diagnostics.hopsResolved).toBe(2);
    expect(twoHop.diagnostics.hop2NewRecordCount).toBeGreaterThan(0);
    expect(twoHop.resolved?.text).toContain("Step 1 (bridge): Mirel Kest | founded — current: Northgate Hall");
    expect(twoHop.resolved?.text).toContain("Step 2 (final answer): Northgate Hall | emblem — current: silver heron");
    expect(twoHop.results[0]!.record.id).toBe(rZeroOverlapHop2.id);
    expect(twoHop.results[1]!.record.id).toBe(rZeroOverlapHop1.id);
  });

  it("T3: stops and flags contested Hop-1 bridges (cross-source and tied order) with zero Hop-2 calls", async () => {
    // (a) Cross-source conflict
    const crossStore = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => SAME_DAY });
    await crossStore.put({
      scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Oren Lab.", tags: [], importance: 0.5,
      metadata: { source: { sourceUri: "doc://ledger-a" } }
    });
    await crossStore.put({
      scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Brava Institute.", tags: [], importance: 0.5,
      metadata: { source: { sourceUri: "doc://ledger-b" } }
    });
    await crossStore.put({
      scope: "user", ownerId: "u1", content: "Brava Institute is directed by Talis Venn.", tags: [], importance: 0.5
    });

    const extractor = vi.fn<FactResolveExtractor>(({ records, allowFollowUp }) => ({
      claims: records.flatMap((r) => {
        const m = /^Vaelor Observatory is affiliated with ([^.]+)\./u.exec(r.content);
        return m ? [{ recordId: r.id, subject: "Vaelor Observatory", attribute: "affiliation", value: m[1]! }] : [];
      }),
      ...(allowFollowUp
        ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" } }
        : {})
    }));

    const resCross = await resolveMultiHopFacts({
      store: crossStore,
      query: { text: "Who directs Vaelor Observatory's affiliation?", scopes: ["user"], ownerId: "u1", limit: 10 },
      extractor,
      maxHops: 2
    });
    expect(resCross.diagnostics.searchesIssued).toBe(1);
    expect(resCross.diagnostics.extractorCalls).toBe(1);
    expect(resCross.diagnostics.stopReason).toBe("contested-bridge");
    expect(resCross.diagnostics.hop1BridgeContested).toBe(true);
    expect(resCross.diagnostics.followUpTriggered).toBe(false);
    expect(resCross.resolved?.text).toContain("conflicting (cross-source)");

    // (b) Unsequenced identical-timestamp tie (freeze clock so both puts share exact ms timestamp)
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SAME_DAY));
    const tiedStore = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: false });
    await tiedStore.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Oren Lab.", tags: [], importance: 0.5 });
    await tiedStore.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Brava Institute.", tags: [], importance: 0.5 });
    vi.useRealTimers();

    extractor.mockClear();
    const resTied = await resolveMultiHopFacts({
      store: tiedStore,
      query: { text: "Who directs Vaelor Observatory's affiliation?", scopes: ["user"], ownerId: "u1", limit: 10 },
      extractor,
      maxHops: 2
    });
    expect(resTied.diagnostics.searchesIssued).toBe(1);
    expect(resTied.diagnostics.extractorCalls).toBe(1);
    expect(resTied.diagnostics.stopReason).toBe("contested-bridge");
    expect(resTied.diagnostics.hop1BridgeContested).toBe(true);
    expect(resTied.resolved?.text).toContain("conflicting (tied order)");
  });

  it("T4: single-hop with maxHops=2 issues zero extra calls and renders byte-identical single-hop format", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => SAME_DAY });
    await store.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory headquarters is Oren.", tags: [], importance: 0.5 });
    await store.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory headquarters is Port Lumen.", tags: [], importance: 0.5 });

    const extractor = vi.fn<FactResolveExtractor>(({ records }) => ({
      claims: records.flatMap((r) => {
        const m = /^Vaelor Observatory headquarters is ([^.]+)\./u.exec(r.content);
        return m ? [{ recordId: r.id, subject: "Vaelor Observatory", attribute: "headquarters", value: m[1]! }] : [];
      })
    }));

    const query: MemoryQuery = { text: "What is the headquarters of Vaelor Observatory?", scopes: ["user"], ownerId: "u1", limit: 10 };
    const single = await resolveMultiHopFacts({ store, query, extractor, maxHops: 1 });
    extractor.mockClear();
    const multi = await resolveMultiHopFacts({ store, query, extractor, maxHops: 2 });

    expect(multi.diagnostics.searchesIssued).toBe(1);
    expect(multi.diagnostics.extractorCalls).toBe(1);
    expect(multi.diagnostics.followUpProposed).toBe(false);
    expect(multi.diagnostics.followUpTriggered).toBe(false);
    expect(multi.diagnostics.stopReason).toBe("no-followup");
    expect(multi.resolved?.text).toBe(single.resolved?.text);
  });

  it("T5: enforces strict tenancy isolation and asOf time-travel bridging across hops", async () => {
    // (a) Tenant isolation: Hop-2 record belongs to u2, query has ownerId: u1.
    const tenantStore = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => SAME_DAY });
    await tenantStore.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Brava Institute.", tags: [], importance: 0.5 });
    await tenantStore.put({ scope: "user", ownerId: "u2", content: "Brava Institute is directed by Secret U2 Director.", tags: [], importance: 0.5 });

    const seenQueries: MemoryQuery[] = [];
    const origSearch = tenantStore.search.bind(tenantStore);
    vi.spyOn(tenantStore, "search").mockImplementation(async (q, o) => {
      seenQueries.push(q);
      return origSearch(q, o);
    });

    const extractor: FactResolveExtractor = ({ query, records, allowFollowUp }) => {
      if (query.includes("Vaelor")) {
        return {
          claims: records.map((r) => ({ recordId: r.id, subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" })),
          ...(allowFollowUp ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" } } : {})
        };
      }
      return { claims: [] };
    };

    const tenantRes = await resolveMultiHopFacts({
      store: tenantStore,
      query: { text: "Who directs Vaelor Observatory's affiliation?", scopes: ["user"], ownerId: "u1", limit: 10 },
      extractor,
      maxHops: 2
    });
    expect(seenQueries).toHaveLength(2);
    expect(seenQueries[1]!.ownerId).toBe("u1");
    expect(tenantRes.diagnostics.hop2NewRecordCount).toBe(0);
    expect(tenantRes.diagnostics.stopReason).toBe("no-hop-claims");
    expect(tenantRes.diagnostics.hopsResolved).toBe(1);
    expect(JSON.stringify(tenantRes)).not.toContain("Secret U2 Director");

    // (a2) True empty-hop: Hop-2 store search yields 0 admitted records for ownerId u1 (only u2 holds a match).
    const emptyHopStore = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => SAME_DAY });
    await emptyHopStore.put({ scope: "user", ownerId: "u2", content: "Brava Institute is directed by Secret U2 Director.", tags: [], importance: 0.5 });
    const hop1OnlyRecord = (await tenantStore.search({ text: "Vaelor Observatory", scopes: ["user"], ownerId: "u1", limit: 5 }))[0]!.record;
    const emptyHopRes = await resolveMultiHopFacts({
      store: emptyHopStore,
      query: { text: "Who directs Vaelor Observatory's affiliation?", scopes: ["user"], ownerId: "u1", limit: 10 },
      initialResults: [{ record: hop1OnlyRecord, score: 1 }],
      extractor,
      maxHops: 2
    });
    expect(emptyHopRes.diagnostics.stopReason).toBe("empty-hop");
    expect(emptyHopRes.diagnostics.hopsResolved).toBe(1);
    expect(JSON.stringify(emptyHopRes)).not.toContain("Secret U2 Director");

    // (b) asOf time-travel bridging: Hop-1 changed after asOf, Hop-2 also has post-asOf update.
    // Stamp deterministic write times matching source timestamps so bi-temporal recordedAt <= transactionTime holds.
    vi.useFakeTimers();
    const asOfStore = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, sourceTimeEnvelope: true });
    vi.setSystemTime(new Date("2024-06-01T00:00:00.000Z"));
    await asOfStore.put({
      scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Oren Lab.", tags: [], importance: 0.5,
      metadata: { source: { timestamp: "2024-06-01T00:00:00.000Z" } }
    });
    vi.setSystemTime(new Date("2024-08-01T00:00:00.000Z"));
    await asOfStore.put({
      scope: "user", ownerId: "u1", content: "Oren Lab is directed by Kora Nelm.", tags: [], importance: 0.5,
      metadata: { source: { timestamp: "2024-08-01T00:00:00.000Z" } }
    });
    vi.setSystemTime(new Date("2025-06-01T00:00:00.000Z"));
    await asOfStore.put({
      scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Brava Institute.", tags: [], importance: 0.5,
      metadata: { source: { timestamp: "2025-06-01T00:00:00.000Z" } }
    });
    vi.setSystemTime(new Date("2025-07-01T00:00:00.000Z"));
    await asOfStore.put({
      scope: "user", ownerId: "u1", content: "Oren Lab is directed by PostAsOf Director.", tags: [], importance: 0.5,
      metadata: { source: { timestamp: "2025-07-01T00:00:00.000Z" } }
    });
    vi.useRealTimers();

    const asOfExtractor: FactResolveExtractor = ({ query, records, allowFollowUp }) => {
      if (query.includes("Vaelor")) {
        return {
          claims: records.flatMap((r) => {
            const m = /^Vaelor Observatory is affiliated with ([^.]+)\./u.exec(r.content);
            return m ? [{ recordId: r.id, subject: "Vaelor Observatory", attribute: "affiliation", value: m[1]! }] : [];
          }),
          ...(allowFollowUp ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" } } : {})
        };
      }
      return {
        claims: records.flatMap((r) => {
          const m = /^Oren Lab is directed by ([^.]+)\./u.exec(r.content);
          return m ? [{ recordId: r.id, subject: "Oren Lab", attribute: "director", value: m[1]! }] : [];
        })
      };
    };

    const asOfRes = await resolveMultiHopFacts({
      store: asOfStore,
      query: {
        text: "Who directs the organization that Vaelor Observatory is affiliated with?",
        scopes: ["user"],
        ownerId: "u1",
        asOf: { validTime: "2025-01-01T00:00:00.000Z", transactionTime: "2025-01-01T00:00:00.000Z" },
        limit: 10
      },
      extractor: asOfExtractor,
      maxHops: 2
    });
    expect(asOfRes.diagnostics.hopsResolved).toBe(2);
    expect(asOfRes.resolved?.text).toContain("Oren Lab");
    expect(asOfRes.resolved?.text).toContain("Kora Nelm");
    expect(asOfRes.resolved?.text).not.toContain("Brava Institute");
    expect(asOfRes.resolved?.text).not.toContain("PostAsOf Director");
  });

  it("T6: fails open cleanly on ungrounded bridge, cycle, timeout, and Hop-2 search error", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => SAME_DAY });
    await store.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Brava Institute.", tags: [], importance: 0.5 });
    await store.put({ scope: "user", ownerId: "u1", content: "Brava Institute is affiliated with Vaelor Observatory.", tags: [], importance: 0.5 });

    const baseQuery: MemoryQuery = { text: "What is Vaelor Observatory affiliated with?", scopes: ["user"], ownerId: "u1", limit: 10 };

    // (a) Ungrounded bridge
    const ungrounded = await resolveMultiHopFacts({
      store,
      query: baseQuery,
      extractor: ({ records, allowFollowUp }) => ({
        claims: [{ recordId: records[0]!.id, subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }],
        ...(allowFollowUp ? { followUp: { bridgeSubject: "Unknown Corp", bridgeAttribute: "affiliation", targetAttribute: "director" } } : {})
      }),
      maxHops: 2
    });
    expect(ungrounded.diagnostics.stopReason).toBe("ungrounded-bridge");
    expect(ungrounded.diagnostics.hopsResolved).toBe(1);
    expect(ungrounded.resolved?.text).toContain("Brava Institute");

    // (a2) Subject-grounded attribute phrasing fallback recovers minor phrasing drift
    const phrased = await resolveMultiHopFacts({
      store,
      query: baseQuery,
      extractor: ({ query, records, allowFollowUp }) => {
        if (allowFollowUp) {
          const hit = records.find((r) => r.content.startsWith("Vaelor"))!;
          return {
            claims: [{ recordId: hit.id, subject: "Vaelor Observatory", attribute: "affiliated institute", value: "Brava Institute" }],
            followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "partner" }
          };
        }
        const hit = records.find((r) => r.content.startsWith("Brava"))!;
        return {
          claims: hit ? [{ recordId: hit.id, subject: "Brava Institute", attribute: "partner", value: "Vaelor Observatory" }] : []
        };
      },
      maxHops: 2
    });
    expect(phrased.diagnostics.hopsResolved).toBe(2);
    expect(phrased.diagnostics.followUpTriggered).toBe(true);

    // (a3) Hop-1 bridgeQuery recovery when compound query misses Step-1 records
    const bqStore = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => SAME_DAY });
    const bqR1 = await bqStore.put({ scope: "user", ownerId: "u1", content: "Zora works at Vexel Corp.", tags: [], importance: 0.5 });
    const bqR2 = await bqStore.put({ scope: "user", ownerId: "u1", content: "Vexel Corp headquarters is in Solara.", tags: [], importance: 0.5 });
    const bqDummy = await bqStore.put({ scope: "user", ownerId: "u1", content: "General headquarters announcement.", tags: [], importance: 0.5 });
    const bqRes = await resolveMultiHopFacts({
      store: bqStore,
      query: { text: "What is the headquarters of Zora's employer?", scopes: ["user"], ownerId: "u1", limit: 10 },
      initialResults: [{ record: bqDummy, score: 1, signals: { mode: "keyword" } }],
      extractor: ({ records, allowFollowUp }) => {
        if (allowFollowUp) {
          const r1 = records.find((r) => r.id === bqR1.id);
          if (!r1) return { claims: [], bridgeQuery: "Zora works" };
          return {
            claims: [{ recordId: r1.id, subject: "Zora", attribute: "employer", value: "Vexel Corp" }],
            followUp: { bridgeSubject: "Zora", bridgeAttribute: "employer", targetAttribute: "headquarters" }
          };
        }
        const r2 = records.find((r) => r.id === bqR2.id);
        return {
          claims: r2 ? [{ recordId: r2.id, subject: "Vexel Corp", attribute: "headquarters", value: "Solara" }] : []
        };
      },
      maxHops: 2
    });
    expect(bqRes.diagnostics.hopsResolved).toBe(2);
    expect(bqRes.resolved?.text).toContain("Solara");

    // (a4) verifyBridge completeness search catches a newer update missed by Hop-1 compound recall
    const vbStore = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => SAME_DAY });
    const vbOld = await vbStore.put({ scope: "user", ownerId: "u1", content: "Zora employer is OldCo.", tags: [], importance: 0.5 });
    const vbOldHq = await vbStore.put({ scope: "user", ownerId: "u1", content: "OldCo headquarters is OldCity.", tags: [], importance: 0.5 });
    const vbNew = await vbStore.put({ scope: "user", ownerId: "u1", content: "Zora employer is NewCo.", tags: [], importance: 0.5 });
    const vbNewHq = await vbStore.put({ scope: "user", ownerId: "u1", content: "NewCo headquarters is NewCity.", tags: [], importance: 0.5 });
    const vbRes = await resolveMultiHopFacts({
      store: vbStore,
      query: { text: "What is the headquarters of Zora's employer?", scopes: ["user"], ownerId: "u1", limit: 10 },
      initialResults: [{ record: vbOld, score: 1, signals: { mode: "keyword" } }],
      extractor: ({ query, records, allowFollowUp }) => {
        if (allowFollowUp) {
          return {
            claims: [{ recordId: vbOld.id, subject: "Zora", attribute: "employer", value: "OldCo" }],
            followUp: { bridgeSubject: "Zora", bridgeAttribute: "employer", targetAttribute: "headquarters" }
          };
        }
        if (query.includes("Zora")) {
          const hit = records.find((r) => r.id === vbNew.id);
          return { claims: hit ? [{ recordId: hit.id, subject: "Zora", attribute: "employer", value: "NewCo" }] : [] };
        }
        const hq = records.find((r) => r.id === vbNewHq.id) ?? records.find((r) => r.id === vbOldHq.id);
        return {
          claims: hq ? [{ recordId: hq.id, subject: hq.id === vbNewHq.id ? "NewCo" : "OldCo", attribute: "headquarters", value: hq.id === vbNewHq.id ? "NewCity" : "OldCity" }] : []
        };
      },
      maxHops: 2,
      verifyBridge: true
    });
    expect(vbRes.diagnostics.hopsResolved).toBe(2);
    expect(vbRes.resolved?.text).toContain("NewCo");
    expect(vbRes.resolved?.text).toContain("NewCity");
    expect(vbRes.resolved?.text).not.toContain("OldCity");

    // (a5) verifyBridge pure-entity search catches synonym-phrased updates on BOTH Hop-1 and Hop-2
    // even when attribute phrasing differs ("workplace" vs "employer") and distractors share attribute words
    const synStore = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, lexicalWhenUnembedded: true, clock: () => SAME_DAY });
    const synOld = await synStore.put({ scope: "user", ownerId: "u1", content: "Kaelen's employer is OldLab.", tags: [], importance: 0.5 });
    const synOldHq = await synStore.put({ scope: "user", ownerId: "u1", content: "NovaGrid headquarters is Duskport.", tags: [], importance: 0.5 });
    for (let i = 0; i < 30; i += 1) {
      await synStore.put({ scope: "user", ownerId: "u1", content: `DistractorCorp${i} headquarters is City${i}.`, tags: [], importance: 0.5 });
    }
    const synNew = await synStore.put({ scope: "user", ownerId: "u1", content: "Kaelen joined NovaGrid.", tags: [], importance: 0.5 });
    const synNewHq = await synStore.put({ scope: "user", ownerId: "u1", content: "NovaGrid relocated its base to Sunhaven.", tags: [], importance: 0.5 });
    const synRes = await resolveMultiHopFacts({
      store: synStore,
      query: { text: "What is the headquarters of Kaelen's employer?", scopes: ["user"], ownerId: "u1", limit: 10 },
      initialResults: [{ record: synOld, score: 1, signals: { mode: "keyword" } }],
      extractor: ({ query, records, allowFollowUp }) => {
        if (allowFollowUp) {
          return {
            claims: [{ recordId: synOld.id, subject: "Kaelen", attribute: "employer", value: "OldLab" }],
            followUp: { bridgeSubject: "Kaelen", bridgeAttribute: "employer", targetAttribute: "headquarters" }
          };
        }
        if (query.includes("Kaelen")) {
          const hit = records.find((r) => r.id === synNew.id);
          // Deliberately emit a different attribute label ("workplace") to verify canonical merge into "employer"
          return { claims: hit ? [{ recordId: hit.id, subject: "Kaelen", attribute: "workplace", value: "NovaGrid" }] : [] };
        }
        const claims = [];
        if (records.some((r) => r.id === synOldHq.id)) claims.push({ recordId: synOldHq.id, subject: "NovaGrid", attribute: "headquarters", value: "Duskport" });
        if (records.some((r) => r.id === synNewHq.id)) claims.push({ recordId: synNewHq.id, subject: "NovaGrid", attribute: "headquarters", value: "Sunhaven" });
        return { claims };
      },
      maxHops: 2,
      candidateLimit: 12,
      verifyBridge: true,
      timeoutMs: 60_000
    });
    expect(synRes.diagnostics.hopsResolved).toBe(2);
    expect(synRes.resolved?.text).toContain("Step 1 (bridge): Kaelen | employer — current: NovaGrid");
    expect(synRes.resolved?.text).toContain("Step 2 (final answer): NovaGrid | headquarters — current: Sunhaven");

    // (b) Cycle A -> B -> A at maxHops: 3
    const cycle = await resolveMultiHopFacts({
      store,
      query: baseQuery,
      extractor: ({ query, records, allowFollowUp }) => {
        if (query.includes("Vaelor")) {
          const hit = records.find((r) => r.content.startsWith("Vaelor"))!;
          return {
            claims: [{ recordId: hit.id, subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }],
            ...(allowFollowUp ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "partner" } } : {})
          };
        }
        const hit = records.find((r) => r.content.startsWith("Brava"))!;
        return {
          claims: [{ recordId: hit.id, subject: "Brava Institute", attribute: "partner", value: "Vaelor Observatory" }],
          ...(allowFollowUp ? { followUp: { bridgeSubject: "Brava Institute", bridgeAttribute: "partner", targetAttribute: "director" } } : {})
        };
      },
      maxHops: 3
    });
    expect(cycle.diagnostics.stopReason).toBe("cycle");
    expect(cycle.diagnostics.hopsResolved).toBe(2);

    // (c) Timeout on hanging Hop-2 extractor
    const timedOut = await resolveMultiHopFacts({
      store,
      query: baseQuery,
      extractor: async ({ query, records, allowFollowUp }) => {
        if (query.includes("Vaelor")) {
          const hit = records.find((r) => r.content.startsWith("Vaelor"))!;
          return {
            claims: [{ recordId: hit.id, subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }],
            ...(allowFollowUp ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" } } : {})
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { claims: [] };
      },
      maxHops: 2,
      timeoutMs: 40
    });
    expect(timedOut.diagnostics.stopReason).toBe("timeout");
    expect(timedOut.diagnostics.hopsResolved).toBe(1);
    expect(timedOut.resolved?.text).toContain("Brava Institute");

    // (d) Hop-2 store.search throws
    let searchCount = 0;
    const origSearch = store.search.bind(store);
    const flakyStore = {
      search: async (q: MemoryQuery) => {
        searchCount += 1;
        if (searchCount === 2) throw new Error("transient backend failure");
        return origSearch(q);
      }
    };
    const searchErr = await resolveMultiHopFacts({
      store: flakyStore,
      query: baseQuery,
      extractor: ({ records, allowFollowUp }) => {
        const hit = records.find((r) => r.content.startsWith("Vaelor"))!;
        return {
          claims: [{ recordId: hit.id, subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }],
          ...(allowFollowUp ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" } } : {})
        };
      },
      maxHops: 2
    });
    expect(searchErr.diagnostics.stopReason).toBe("search-error");
    expect(searchErr.diagnostics.hopsResolved).toBe(1);
    expect(searchErr.resolved?.text).toContain("Brava Institute");
  });

  it("T8: preserves parity on Hop 2, stops on multi-valued bridge, and tracks value-free parse diagnostics", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => SAME_DAY });
    const h1 = await store.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Brava Institute.", tags: [], importance: 0.5 });
    const h2a = await store.put({
      scope: "user", ownerId: "u1", content: "Brava Institute is directed by Daro Seln.", tags: [], importance: 0.5,
      metadata: { source: { sourceUri: "doc://source-a" } }
    });
    const h2b = await store.put({
      scope: "user", ownerId: "u1", content: "Brava Institute is directed by Talis Venn.", tags: [], importance: 0.5,
      metadata: { source: { sourceUri: "doc://source-b" } }
    });

    // (a) Hop-2 cross-source conflict -> Step 2 (final) conflicting, NOT (final answer)
    const contestedHop2 = await resolveMultiHopFacts({
      store,
      query: { text: "Who directs Vaelor Observatory's affiliation?", scopes: ["user"], ownerId: "u1", limit: 10 },
      extractor: ({ query, allowFollowUp }) => {
        if (query.includes("Vaelor")) {
          return {
            claims: [{ recordId: h1.id, subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }],
            ...(allowFollowUp ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" } } : {})
          };
        }
        return {
          claims: [
            { recordId: h2a.id, subject: "Brava Institute", attribute: "director", value: "Daro Seln" },
            { recordId: h2b.id, subject: "Brava Institute", attribute: "director", value: "Talis Venn" }
          ]
        };
      },
      maxHops: 2
    });
    expect(contestedHop2.diagnostics.hop2Contested).toBe(true);
    expect(contestedHop2.resolved?.text).toContain("Step 2 (final): Brava Institute | director — conflicting (cross-source)");
    expect(contestedHop2.resolved?.text).not.toContain("(final answer)");

    // (b) Multi-valued Hop-1 bridge -> stops with ambiguous-bridge
    const multiValStore = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => SAME_DAY });
    const mv = await multiValStore.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory partners with Brava Institute and Oren Lab.", tags: [], importance: 0.5 });
    const ambiguous = await resolveMultiHopFacts({
      store: multiValStore,
      query: { text: "Who directs Vaelor Observatory's partners?", scopes: ["user"], ownerId: "u1", limit: 10 },
      extractor: ({ allowFollowUp }) => ({
        claims: [
          { recordId: mv.id, subject: "Vaelor Observatory", attribute: "partner", value: "Brava Institute", cardinality: "multi" },
          { recordId: mv.id, subject: "Vaelor Observatory", attribute: "partner", value: "Oren Lab", cardinality: "multi" }
        ],
        ...(allowFollowUp ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "partner", targetAttribute: "director" } } : {})
      }),
      maxHops: 2
    });
    expect(ambiguous.diagnostics.stopReason).toBe("ambiguous-bridge");
    expect(ambiguous.diagnostics.searchesIssued).toBe(1);

    // (c) Unparseable Hop-2 via createModelFactResolveExtractor -> value-free parse failure count & zero content leakage
    let callIdx = 0;
    const modelExtractor = createModelFactResolveExtractor({
      complete: () => {
        callIdx += 1;
        if (callIdx === 1) {
          return JSON.stringify({
            claims: [{ recordId: h1.id, subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }],
            followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" }
          });
        }
        return "<<< MALFORMED NON-JSON OUTPUT >>>";
      },
      model: "stub-t0"
    });
    const parseFail = await resolveMultiHopFacts({
      store,
      query: { text: "Who directs Vaelor Observatory's affiliation?", scopes: ["user"], ownerId: "u1", limit: 10 },
      extractor: modelExtractor,
      maxHops: 2
    });
    expect(parseFail.diagnostics.extractorParseFailures).toBe(1);
    expect(parseFail.diagnostics.hopsResolved).toBe(1);
    expect(parseFail.diagnostics.stopReason).toBe("no-hop-claims");
    const serializedDiag = JSON.stringify(parseFail.diagnostics);
    expect(serializedDiag).not.toContain("Vaelor");
    expect(serializedDiag).not.toContain("Brava");
    expect(serializedDiag).not.toContain("MALFORMED");
  });

  it("reprojectMultiHopResolvedFacts preserves Step 1 -> Step 2 structure and compacts superseded previews with zero calls", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => SAME_DAY });
    const r1Old = await store.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Oren Lab.", tags: [], importance: 0.5 });
    const r1New = await store.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Brava Institute.", tags: [], importance: 0.5 });
    const r2Old = await store.put({ scope: "user", ownerId: "u1", content: "Brava Institute is directed by Daro Seln.", tags: [], importance: 0.5 });
    const r2New = await store.put({ scope: "user", ownerId: "u1", content: "Brava Institute is directed by Talis Venn.", tags: [], importance: 0.5 });

    const out = await resolveMultiHopFacts({
      store,
      query: { text: "Who directs Vaelor Observatory's affiliation?", scopes: ["user"], ownerId: "u1", limit: 10 },
      extractor: ({ query, allowFollowUp }) =>
        query.includes("Vaelor")
          ? {
              claims: [
                { recordId: r1Old.id, subject: "Vaelor Observatory", attribute: "affiliation", value: "Oren Lab" },
                { recordId: r1New.id, subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }
              ],
              ...(allowFollowUp ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" } } : {})
            }
          : {
              claims: [
                { recordId: r2Old.id, subject: "Brava Institute", attribute: "director", value: "Daro Seln" },
                { recordId: r2New.id, subject: "Brava Institute", attribute: "director", value: "Talis Venn" }
              ]
            },
      maxHops: 2
    });
    expect(out.steps).toHaveLength(2);

    const bridgeCompact = reprojectMultiHopResolvedFacts({
      steps: out.steps,
      records: [r2New, r1New, r2Old, r1Old],
      compactSuperseded: "bridge-only"
    })!;
    expect(bridgeCompact.text).toContain("Step 1 (bridge): Vaelor Observatory | affiliation — current: Brava Institute");
    expect(bridgeCompact.text).not.toContain("Oren Lab");
    expect(bridgeCompact.text).toContain("Step 2 (final answer): Brava Institute | director — current: Talis Venn");
    expect(bridgeCompact.text).toContain("Daro Seln");

    const allCompact = reprojectMultiHopResolvedFacts({
      steps: out.steps,
      records: [r2New, r1New],
      compactSuperseded: "all-current"
    })!;
    expect(allCompact.text).toContain("Step 1 (bridge): Vaelor Observatory | affiliation — current: Brava Institute");
    expect(allCompact.text).toContain("Step 2 (final answer): Brava Institute | director — current: Talis Venn");
    expect(allCompact.text).not.toContain("superseded:");
    expect(allCompact.citedRecordIds).toEqual([r2New.id, r1New.id]);
  });

  it("T9: resolves 3-hop chain with verifyBridge, balanced entity-attribute interleave, and proper-noun Hop-1 fallback", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => SAME_DAY });
    const r1 = await store.put({ scope: "user", ownerId: "u1", content: "Kestrel Archive is funded by Halcyon Trust.", tags: [], importance: 0.5 });
    const r2Old = await store.put({ scope: "user", ownerId: "u1", content: "Halcyon Trust has headquarters in Velora.", tags: [], importance: 0.5 });
    const r2New = await store.put({ scope: "user", ownerId: "u1", content: "Halcyon Trust has headquarters in Sornis.", tags: [], importance: 0.5 });
    const r3 = await store.put({ scope: "user", ownerId: "u1", content: "Sornis has mayor Elenya Mar.", tags: [], importance: 0.5 });
    // Flood Sornis with 40 newer unrelated records so pure-entity recency alone would evict the mayor record if not interleaved.
    for (let i = 0; i < 40; i++) {
      await store.put({ scope: "user", ownerId: "u1", content: `Sornis hosts seasonal festival #${i} in the harbor district.`, tags: [], importance: 0.5 });
    }

    const extractor = vi.fn<FactResolveExtractor>(({ query, records, allowFollowUp }) => {
      if (query.includes("Kestrel Archive") && !query.includes("Step 1:")) {
        const claims = records.flatMap((r) => {
          const m = /^Kestrel Archive is funded by ([^.]+)\./u.exec(r.content);
          return m ? [{ recordId: r.id, subject: "Kestrel Archive", attribute: "funder", value: m[1]! }] : [];
        });
        // Simulate Hop-1 omitting bridgeQuery when records are empty (tests deterministic proper-noun fallback).
        if (claims.length === 0) return { claims: [] };
        return {
          claims,
          ...(allowFollowUp ? { followUp: { bridgeSubject: "Kestrel Archive", bridgeAttribute: "funder", targetAttribute: "headquarters" } } : {})
        };
      }
      if (query.includes("Halcyon Trust")) {
        const claims = records.flatMap((r) => {
          const m = /^Halcyon Trust has headquarters in ([^.]+)\./u.exec(r.content);
          return m ? [{ recordId: r.id, subject: "Halcyon Trust", attribute: "headquarters", value: m[1]! }] : [];
        });
        return {
          claims,
          ...(allowFollowUp ? { followUp: { bridgeSubject: "Halcyon Trust", bridgeAttribute: "headquarters", targetAttribute: "mayor" } } : {})
        };
      }
      const claims = records.flatMap((r) => {
        const m = /^Sornis has mayor ([^.]+)\./u.exec(r.content);
        return m ? [{ recordId: r.id, subject: "Sornis", attribute: "mayor", value: m[1]! }] : [];
      });
      return { claims };
    });

    const res = await resolveMultiHopFacts({
      store,
      query: { text: "Who is the mayor of the headquarters of Kestrel Archive's funder?", scopes: ["user"], ownerId: "u1", limit: 16 },
      extractor,
      maxHops: 3,
      candidateLimit: 16,
      verifyBridge: true
    });

    expect(res.diagnostics.hopsResolved).toBe(3);
    expect(res.resolved?.text).toContain(`Step 1 (bridge): Kestrel Archive | funder — current: Halcyon Trust`);
    expect(res.resolved?.text).toContain(`Step 2 (bridge): Halcyon Trust | headquarters — current: Sornis`);
    expect(res.resolved?.text).toContain(`Step 3 (final answer): Sornis | mayor — current: Elenya Mar (newest; [mem:${r3.id}]`);
    expect(res.results[0]!.record.id).toBe(r3.id);
    expect(res.results.some((h) => h.record.id === r2New.id)).toBe(true);
    expect(res.results.some((h) => h.record.id === r1.id)).toBe(true);
    expect(res.resolved?.text).not.toContain(`current: Velora`);
    void r2Old;
  });

  it("T10: decompose-then-resolve planHops chains 2-hop/3-hop single-hop lookups cleanly and bypasses single-hop questions", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, lexicalWhenUnembedded: true, clock: () => SAME_DAY });
    const r1Old = await store.put({ scope: "user", ownerId: "u1", content: "Mira works at OldForge.", tags: [], importance: 0.5 });
    const r2Old = await store.put({ scope: "user", ownerId: "u1", content: "Sunbeam Labs is headquartered in Oldport.", tags: [], importance: 0.5 });
    for (let i = 0; i < 35; i += 1) {
      await store.put({ scope: "user", ownerId: "u1", content: `Distractor${i} is headquartered in City${i} with mayor Person${i}.`, tags: [], importance: 0.5 });
    }
    const r1New = await store.put({ scope: "user", ownerId: "u1", content: "Mira joined Sunbeam Labs.", tags: [], importance: 0.5 });
    const r2New = await store.put({ scope: "user", ownerId: "u1", content: "Sunbeam Labs relocated its headquarters to Veridia.", tags: [], importance: 0.5 });
    const r3 = await store.put({ scope: "user", ownerId: "u1", content: "Veridia's mayor is Nadia Cho.", tags: [], importance: 0.5 });

    const seenPrompts: string[] = [];
    const modelExtractor = createModelFactResolveExtractor({
      complete: (prompt) => {
        seenPrompts.push(prompt);
        if (prompt.startsWith("Decompose QUESTION into an ordered list")) {
          if (prompt.includes("mayor of the headquarters")) {
            return JSON.stringify({
              hops: [
                { subject: "Mira", attribute: "employer" },
                { attribute: "headquarters" },
                { attribute: "mayor" }
              ]
            });
          }
          return JSON.stringify({ hops: [] });
        }
        const parsed = JSON.parse(prompt.slice(prompt.lastIndexOf("{\"question\":"))) as { question: string; records: { recordId?: string; ref?: number; content: string }[] };
        const q = parsed.question;
        const claims: { recordId?: string; ref?: number; subject: string; attribute: string; value: string; cardinality: string }[] = [];
        for (const rec of parsed.records) {
          const idPart = rec.ref !== undefined ? { ref: rec.ref } : { recordId: rec.recordId! };
          if (q.includes("Mira") && rec.content.startsWith("Mira ")) {
            const val = rec.content.includes("Sunbeam Labs") ? "Sunbeam Labs" : "OldForge";
            // Deliberately emit synonym attribute "company" and "multi" on sequential records to verify bridge recovery
            claims.push({ ...idPart, subject: "Mira", attribute: "company", value: val, cardinality: "multi" });
          } else if (q.includes("Sunbeam Labs") && rec.content.startsWith("Sunbeam Labs ")) {
            const val = rec.content.includes("Veridia") ? "Veridia" : "Oldport";
            claims.push({ ...idPart, subject: "Sunbeam Labs", attribute: "headquarters", value: val, cardinality: "single" });
          } else if (q.includes("Veridia") && rec.content.startsWith("Veridia")) {
            claims.push({ ...idPart, subject: "Veridia", attribute: "mayor", value: "Nadia Cho", cardinality: "single" });
          }
        }
        return JSON.stringify({ claims });
      },
      model: "stub-planner"
    });

    // (a) 3-hop planned chain resolves updated newest values at every hop with zero allowFollowUp confusion
    const mh = await resolveMultiHopFacts({
      store,
      query: { text: "Who is the mayor of the headquarters of Mira's employer?", scopes: ["user"], ownerId: "u1", limit: 20 },
      extractor: modelExtractor,
      maxHops: 3,
      candidateLimit: 20,
      verifyBridge: true
    });
    expect(mh.diagnostics.hopsResolved).toBe(3);
    expect(mh.diagnostics.stopReason).toBe("max-hops");
    expect(mh.resolved?.text).toContain("Step 1 (bridge): Mira | company — current: Sunbeam Labs");
    expect(mh.resolved?.text).toContain("Step 2 (bridge): Sunbeam Labs | headquarters — current: Veridia");
    expect(mh.resolved?.text).toContain("Step 3 (final answer): Veridia | mayor — current: Nadia Cho");
    expect(mh.results[0]!.record.id).toBe(r3.id);
    // Verify none of the extraction prompts saw distractor-only pools or allowFollowUp multi-hop overload
    const extractionPrompts = seenPrompts.slice(1);
    expect(extractionPrompts.every((p) => !p.includes("followUp"))).toBe(true);
    void r1Old; void r1New; void r2Old; void r2New;

    // (b) Single-hop question returns hops:[] -> cleanly bypasses planned chaining with followUpTriggered=false
    const sh = await resolveMultiHopFacts({
      store,
      query: { text: "What is Mira's current employer?", scopes: ["user"], ownerId: "u1", limit: 20 },
      extractor: modelExtractor,
      maxHops: 3,
      candidateLimit: 20,
      verifyBridge: true
    });
    expect(sh.diagnostics.hopsResolved).toBe(1);
    expect(sh.diagnostics.followUpTriggered).toBe(false);
    expect(sh.resolved?.text).toContain("Sunbeam Labs");
  });

  it("T11: normalizes inverse-relation bridge claims and expands qualified bridge aliases across hops without cycle or SH dilution", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, lexicalWhenUnembedded: true, clock: () => SAME_DAY });
    await store.put({ scope: "user", ownerId: "u1", content: "Aurora Systems acquired Startup Zeta in 2024.", tags: [], importance: 0.5 });
    await store.put({ scope: "user", ownerId: "u1", content: "Aurora Systems, Inc. moved its headquarters to Springfield, Illinois.", tags: [], importance: 0.5 });
    await store.put({ scope: "user", ownerId: "u1", content: "Springfield elected Marcus Bell as mayor.", tags: [], importance: 0.5 });

    const modelExtractor = createModelFactResolveExtractor({
      complete: (prompt) => {
        if (prompt.startsWith("Decompose QUESTION into an ordered list")) {
          return JSON.stringify({
            hops: [
              { subject: "Startup Zeta", attribute: "acquirer", question: "Which company acquired Startup Zeta?" },
              { attribute: "headquarters", question: "Where is {{PREV}} headquartered?" },
              { attribute: "mayor", question: "Who is the mayor of {{PREV}}?" }
            ]
          });
        }
        const parsed = JSON.parse(prompt.slice(prompt.lastIndexOf("{\"question\":"))) as { question: string; records: { ref: number; content: string }[] };
        const q = parsed.question;
        const claims: { ref: number; subject: string; attribute: string; value: string; cardinality: string }[] = [];
        for (const rec of parsed.records) {
          if (q.includes("Startup Zeta") && rec.content.includes("acquired Startup Zeta")) {
            // Simulate extractor emitting inverse order (subject=Aurora Systems, value=Startup Zeta).
            claims.push({ ref: rec.ref, subject: "Aurora Systems", attribute: "acquired", value: "Startup Zeta", cardinality: "single" });
          } else if (q.includes("Aurora Systems") && rec.content.includes("Springfield, Illinois")) {
            claims.push({ ref: rec.ref, subject: "Aurora Systems", attribute: "headquarters", value: "Springfield, Illinois", cardinality: "single" });
          } else if (q.includes("Springfield") && rec.content.includes("Marcus Bell")) {
            claims.push({ ref: rec.ref, subject: "Springfield", attribute: "mayor", value: "Marcus Bell", cardinality: "single" });
          }
        }
        return JSON.stringify({ claims });
      },
      model: "stub-v22"
    });

    const mh = await resolveMultiHopFacts({
      store,
      query: { text: "Who is the mayor of the headquarters city of the company that acquired Startup Zeta?", scopes: ["user"], ownerId: "u1", limit: 20 },
      extractor: modelExtractor,
      maxHops: 3,
      candidateLimit: 20,
      verifyBridge: true
    });
    expect(mh.diagnostics.hopsResolved).toBe(3);
    expect(mh.diagnostics.stopReason).toBe("max-hops");
    expect(mh.resolved?.text).toContain("Aurora Systems");
    expect(mh.resolved?.text).toContain("Springfield, Illinois");
    expect(mh.resolved?.text).toContain("Marcus Bell");
  });
});
