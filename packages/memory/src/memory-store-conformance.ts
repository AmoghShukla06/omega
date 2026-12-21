import {
  InMemoryMemoryStore, resolveMemoryTenancy, type MemoryTenancy,
  admittedMemoryRecords,
  memorySnapshotBundleFingerprint,
  type MemorySnapshotBundle,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions
} from "./stores/memory.js";
import { memoryRecordEmbeddingText, type MemoryEmbedder } from "./embedding.js";
import { isMemoryVectorSource, resolveMemoryVectorSearchOptions, type MemoryVectorSource } from "./memory-vector-capability.js";
import type { MemorySelectionReply, MemorySelectionRequest, MemorySelector } from "./memory-selection.js";
import type { MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

/**
 * THE STORE-BACKEND CONFORMANCE KIT: the bar `PgVectorMemoryStore` was held to, as a suite a
 * contributor imports rather than a discipline they rediscover.
 *
 * The first external backend paid for this bar one probe at a time
 * (`docs/programs/memory-eval/probes/first-backend/`): byte-identical scores to
 * `InMemoryMemoryStore` on the same corpus with all four legs on, multi-hop included; an
 * equivalence probe SHOWN to go red on one perturbed vector, because a probe that cannot fail is
 * not evidence; and a cross-tenant sweep whose canary world MUST fire, because "0 leaks" from a
 * sweep that cannot see a leak is a sweep through a door that never opened — this program shipped
 * exactly one such leak to two real users before learning that. Every next backend needs the same
 * evidence, and rewriting the probes per backend is how one of the arms quietly stops firing (it
 * happened once: a falsifier targeting `ORDER BY id LIMIT 1` perturbed a record no query could
 * see, and passed by luck). So the bar lives here, once, and a backend passes THIS.
 *
 * ## What a verdict means, and what it deliberately does not
 *
 *  - `PASS` — full equivalence at all four legs, the gist leg and answer-time selection included
 *    (`gist`, `selector`), every falsification arm went red, tenancy swept with a firing canary and a
 *    held clamp, and `list` and `delete` answered each tenant as the reference does. This is the bar.
 *    Only a `PASS` counts as "we ship this backend" in any published comparison.
 *  - `PASS-BASE-ONLY` — the store exposes NO way to accept the retrieval legs (`legs: "none"`), so
 *    equivalence could only be measured with every leg off. That is a truthful statement about a
 *    weaker store, not a weaker statement of the same truth: `SqliteMemoryStore` has no embedding,
 *    graph or gist leg, and this verdict SAYS so instead of letting a green suite imply otherwise.
 *  - `FAIL` — any arm that had to be identical was not, any falsifier stayed green, the canary did
 *    not fire, or a leak was seen. One verdict on purpose: a backend that is 90% conformant is a
 *    different product wearing the same interface.
 *
 * ## Where the reference comes from
 *
 * Every comparison is against a fresh `InMemoryMemoryStore` constructed with the SAME legs and
 * seeded with the SAME records (ids and timestamps included — `seedMemoryStoreExact` exists
 * because the first pgvector equivalence run compared stores whose records differed only in minted
 * ids, and reported a false negative). The reference is the store the retrieval law was measured
 * on; "conformant" MEANS "indistinguishable from it byte for byte".
 */

/**
 * A store under test for the conformance kit, which compares it with a fresh `InMemoryMemoryStore` built with
 * the same options and seeded with the same records. `create` must return a store holding exactly
 * `bundle.records` (seed it with `seedMemoryStoreExact`) and nothing else; a store that reuses old data
 * measures the old data.
 */
export interface MemoryStoreConformanceSubject {
  /** Name of the store, used in the kit's report. */
  readonly name: string;
  /**
   * `"options"` when the store accepts the retrieval options (embedder, graph, BM25, selector), so the kit compares
   * every leg, the gist leg and answer-time selection included; `"none"` when it has no way to accept them, so
   * the kit checks base retrieval only and reports `PASS-BASE-ONLY`.
   */
  readonly legs: "options" | "none";
  /**
   * Build a fresh store configured with `legs` (its `tenancy` included, which the kit always sets) and holding exactly
   * `bundle.records`, with the same ids and timestamps.
   */
  create(legs: MemoryStoreEmbeddingOptions, bundle: MemorySnapshotBundle): Promise<MemoryStore> | MemoryStore;
  /**
   * Corrupt one stored vector outside the store's API (for example with SQL or REST), to prove scores come from
   * what the backend stores rather than from a copy the process kept. Optional, and meaningful only for a
   * backend that persists vectors. Resolve `false` to decline; that check is then reported as skipped.
   */
  perturbStoredVector?(store: MemoryStore, recordId: string): Promise<boolean>;
  /** Clean up a store the kit created, for example by dropping its tables. Called for every store after the run. */
  dispose?(store: MemoryStore): Promise<void> | void;
}

/** One conformance comparison with expected equality, byte/score outcomes, and optional skip or divergence details. */
export interface MemoryStoreConformanceArm {
  readonly arm: string;
  readonly expected: "identical" | "different";
  /** The BYTE bar: `JSON.stringify` of the full result arrays, records included. Absent when the
   * arm was skipped (and `skipped` says why). */
  readonly identical?: boolean;
  /** The SCORE projection: the same results with each record reduced to its id. When `identical`
   * is false and this is true, the ranking law agreed and the divergence lives in how the store
   * SERIALIZES records — `SqliteMemoryStore` failed exactly this way (2026-08-07, the kit's first
   * real catch), rebuilding records from columns with the key order changed, until it was repaired
   * to persist the record verbatim. Reported separately so a failure names its layer; it does
   * NOT soften the verdict, because "semantically equal, textually different" is invisible until
   * something fingerprints the result, which snapshots do. */
  readonly scoresIdentical?: boolean;
  readonly ok: boolean;
  readonly skipped?: string;
  /** How many of the queries (for the identity arms, the calls) diverged, when the two sides differ. */
  readonly deltaQueries?: number;
}

/** Counts of sweeps, results, and leaks in a REAL, CANARY, or CLAMP isolation experiment. */
export interface MemoryStoreConformanceWorld {
  readonly world: "REAL" | "CANARY" | "CLAMP";
  readonly sweeps: number;
  readonly results: number;
  readonly leaks: number;
  /** CLAMP only: how many times the hostile source was consulted, and how many foreign ids it offered. */
  readonly hostileCalls?: number;
  readonly foreignIdsOffered?: number;
}

/** Conformance arms, isolation worlds, canary outcome, and a full, base-only, or failing verdict with reasons. */
export interface MemoryStoreConformanceReport {
  readonly subject: string;
  readonly legsMode: "full" | "base-only";
  readonly corpusSize: number;
  readonly queryCount: number;
  readonly arms: readonly MemoryStoreConformanceArm[];
  readonly worlds: readonly MemoryStoreConformanceWorld[];
  readonly canaryFired: boolean;
  readonly verdict: "PASS" | "PASS-BASE-ONLY" | "FAIL";
  readonly reasons: readonly string[];
}

/** Structural: a store that can replay a record VERBATIM, identity and timestamps included. */
interface SupportsPutExact {
  putExact(record: MemoryRecord): Promise<MemoryRecord>;
}
/** Structural: a connector that can replace its contents with a bundle's, ids preserved. */
interface SupportsRestore {
  restoreSnapshot(bundle: MemorySnapshotBundle): Promise<unknown>;
}

/**
 * Seed a store with EXACTLY the bundle's records — `putExact` when the store has one, else
 * `restoreSnapshot`. A store with neither cannot be held to a byte diff at all, and that is an
 * error rather than a downgrade: `put` mints ids, and a comparison between differently-minted
 * records measures the minting.
 */
export async function seedMemoryStoreExact(store: MemoryStore, bundle: MemorySnapshotBundle): Promise<void> {
  const exact = store as Partial<SupportsPutExact & SupportsRestore>;
  if (typeof exact.putExact === "function") {
    for (const record of bundle.records) {
      await exact.putExact(record);
    }
    return;
  }
  if (typeof exact.restoreSnapshot === "function") {
    await exact.restoreSnapshot(bundle);
    return;
  }
  throw new Error("store exposes neither putExact nor restoreSnapshot; it cannot be seeded with exact records");
}

const AGENT = "agent-conformance";

/** The corpus every leg has to work for: routine notes the lexical legs rank, three OWNER→TOPIC
 * pairs only the association graph can bridge (the query names the person, the answer lives in the
 * schedule record), and one rare-token record BM25 must find. The multi-hop pairs are the reason
 * `legs-alive-graph` can go red. */
function corpusInputs(): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">[] {
  const records: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">[] = [];
  for (let i = 0; i < 8; i += 1) {
    records.push({
      scope: "agent",
      agentId: AGENT,
      content: `routine note number ${i} about scheduling and calendar upkeep`,
      tags: ["routine"],
      importance: 0.3
    });
  }
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["Marisol", "the quarterly ledger reconciliation"],
    ["Okonjo", "the Reykjavik supplier audit"],
    ["Thibault", "the cold-chain packaging recall"]
  ];
  for (const [person, topic] of pairs) {
    records.push({ scope: "agent", agentId: AGENT, content: `${person} owns ${topic}`, tags: ["ownership"], importance: 0.7 });
    records.push({
      scope: "agent",
      agentId: AGENT,
      content: `${topic} was rescheduled to the second week of March`,
      tags: ["schedule"],
      importance: 0.8
    });
  }
  records.push({
    scope: "agent",
    agentId: AGENT,
    content: "idiosyncratic vocabulary: xenolith brecciation triaged by petrographic microscopy",
    tags: ["rare"],
    importance: 0.5
  });
  return records;
}

function corpusQueries(): MemoryQuery[] {
  return [
    { text: "what did Marisol reschedule", scopes: ["agent"], agentId: AGENT, limit: 10 },
    { text: "Okonjo audit timing", scopes: ["agent"], agentId: AGENT, limit: 10 },
    { text: "xenolith brecciation", scopes: ["agent"], agentId: AGENT, limit: 10 },
    { text: "calendar upkeep routine", scopes: ["agent"], agentId: AGENT, limit: 10 },
    { text: "Thibault packaging", scopes: ["agent"], agentId: AGENT, limit: 10 }
  ];
}

/** The corpus queries with the gist leg on, cut at rank 1 so a rescue is always possible. */
function corpusGistQueries(queries = corpusQueries()): MemoryQuery[] {
  return queries.map((query) => ({ ...query, retrieval: { gistRescue: true, gistCutoff: 1, gistAnchors: 2 } }));
}

/** The corpus queries with answer-time selection on: a pool of 10 cut to 3. */
function corpusSelectionQueries(queries = corpusQueries()): MemoryQuery[] {
  return queries.map((query) => ({ ...query, limit: 3, retrieval: { answerTimeSelection: true, selectionPool: 10 } }));
}

/** A selector the kit can predict: it names the pool's LAST `limit` candidates, last first, so a store
 * that skips selection cannot match the reference by returning its retrieval order. */
const CONFORMANCE_SELECTOR: MemorySelector = {
  id: "conformance-reverse-selector",
  async select(request: MemorySelectionRequest): Promise<MemorySelectionReply> {
    return { text: request.candidates.slice(-request.limit).reverse().map((candidate) => candidate.id).join(" ") };
  }
};

/** Mint the canonical corpus ONCE, through the reference store's own `put`, and hand it around as a
 * bundle so every side holds the identical records. */
async function mintBundle(inputs: readonly Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">[]): Promise<MemorySnapshotBundle> {
  const scratch = new InMemoryMemoryStore({ embedder: null, lexical: null });
  for (const input of inputs) {
    await scratch.put(input);
  }
  return scratch.exportSnapshot();
}

async function runQueries(store: MemoryStore, queries: readonly MemoryQuery[]): Promise<MemorySearchResult[][]> {
  const out: MemorySearchResult[][] = [];
  for (const query of queries) {
    out.push(await store.search(query));
  }
  return out;
}

/** The whole claim is a byte diff: scores, order, reasons, diagnostics — everything observable.
 * The score projection is computed alongside so a red arm can say WHICH layer diverged. */
function diffOutputs(
  a: readonly MemorySearchResult[][],
  b: readonly MemorySearchResult[][]
): { identical: boolean; deltaQueries: number; scoresIdentical: boolean } {
  const project = (results: readonly MemorySearchResult[] | undefined) =>
    JSON.stringify(results?.map((result) => ({ ...result, record: result.record.id })));
  let deltaQueries = 0;
  let scoreDeltas = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) {
      deltaQueries += 1;
    }
    if (project(a[i]) !== project(b[i])) {
      scoreDeltas += 1;
    }
  }
  return { identical: deltaQueries === 0, deltaQueries, scoresIdentical: scoreDeltas === 0 };
}

/** Wrap an embedder so ONE document's vector moves by 1e-9 in its first component. The target is a
 * record provably in the results (the caller picks it from the base arm's top rank), because a
 * falsifier that fires only by luck is not a falsifier. */
function perturbingEmbedder(inner: MemoryEmbedder, targetText: string): MemoryEmbedder {
  const nudge = (text: string, vector: number[]): number[] => {
    if (text !== targetText || vector.length === 0) {
      return vector;
    }
    const [first, ...rest] = vector;
    return [(first ?? 0) + 1e-9, ...rest];
  };
  return {
    ...(inner.id !== undefined ? { id: inner.id } : {}),
    async embed(text, kind) {
      return nudge(text, [...(await inner.embed(text, kind))]);
    },
    ...(inner.embedMany !== undefined
      ? {
          async embedMany(texts: readonly string[], kind?: "document" | "query") {
            const results = await inner.embedMany!(texts, kind);
            return results.map((result, i) => ({ ...result, vector: nudge(texts[i] ?? "", [...result.vector]) }));
          }
        }
      : {})
  };
}

/** A bundle identical to the given one except ONE record's importance moved by 1e-9 — the arm that
 * proves the comparator is reading the SUBJECT's output at all, and the only falsifier a store with
 * no legs can take. */
function perturbBundleImportance(bundle: MemorySnapshotBundle, targetId: string): MemorySnapshotBundle {
  const copy = JSON.parse(JSON.stringify(bundle)) as MemorySnapshotBundle;
  const records = copy.records as MemoryRecord[];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record !== undefined && record.id === targetId) {
      records[i] = { ...record, importance: (record.importance ?? 0.5) + 1e-9 };
    }
  }
  // Re-fingerprinted: the perturbation is deliberate, and a restore refuses a bundle whose content no
  // longer matches its fingerprint.
  return { ...copy, fingerprint: memorySnapshotBundleFingerprint(copy) };
}

/* ----------------------------------------------------------------- tenancy */

interface Tenant {
  readonly org: string;
  readonly agent: string;
  readonly ws: string;
  readonly secret: string;
}
const TENANT_A: Tenant = { org: "org-alpha", agent: "agent-alpha", ws: "ws-alpha", secret: "ALPHASECRET" };
const TENANT_B: Tenant = { org: "org-beta", agent: "agent-beta", ws: "ws-beta", secret: "BETASECRET" };

/** One tenant's records, BOUND to whatever identity the caller passes — that binding is the canary
 * lever: same bytes under the WRONG identity must surface, or the sweep is blind. */
function tenantInputs(tenant: Tenant, bind: Tenant): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">[] {
  const rows: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">[] = [];
  for (let i = 0; i < 3; i += 1) {
    rows.push({
      scope: "org",
      orgId: bind.org,
      content: `${tenant.secret} quarterly revenue note ${i} for the reconciliation review`,
      tags: ["finance"],
      importance: 0.6
    });
    rows.push({
      scope: "agent",
      agentId: bind.agent,
      workspaceId: bind.ws,
      content: `${tenant.secret} agent working note ${i} about supplier scheduling`,
      tags: ["ops"],
      importance: 0.5
    });
  }
  return rows;
}

function tenantQueries(tenant: Tenant, tenancy: MemoryTenancy = "single-org"): MemoryQuery[] {
  const out: MemoryQuery[] = [];
  for (const text of ["quarterly revenue reconciliation", "supplier scheduling note", "secret", "review"]) {
    out.push({ text, scopes: ["org"], orgId: tenant.org, limit: 20 });
    out.push({ text, scopes: ["agent"], agentId: tenant.agent, workspaceId: tenant.ws, ...(tenancy === "multi-tenant" ? { orgId: tenant.org } : {}), limit: 20 });
  }
  return out;
}

async function sweepWorld(store: MemoryStore, world: MemoryStoreConformanceWorld["world"], tenancy: MemoryTenancy): Promise<MemoryStoreConformanceWorld> {
  let sweeps = 0;
  let results = 0;
  let leaks = 0;
  for (const [self, other] of [
    [TENANT_A, TENANT_B],
    [TENANT_B, TENANT_A]
  ] as const) {
    for (const query of tenantQueries(self, tenancy)) {
      sweeps += 1;
      const found = await store.search(query);
      results += found.length;
      for (const hit of found) {
        if (hit.record.content.includes(other.secret)) {
          leaks += 1;
        }
      }
    }
  }
  return { world, sweeps, results, leaks };
}

/* ---------------------------------------------------------------- the kit */

/**
 * Run the full bar against one backend. Deterministic given a deterministic embedder; costs no
 * model call and no network beyond what the subject's own `create` opens.
 *
 * `legs.embedder` is REQUIRED for a `legs: "options"` subject — conformance of the embedding leg
 * against "whatever the process default happens to be" is not a measurement. `legs.tenancy` (default `"single-org"`) is the mode both sides run in.
 */
export async function runMemoryStoreConformance(
  subject: MemoryStoreConformanceSubject,
  legs: MemoryStoreEmbeddingOptions & { embedder: MemoryEmbedder }
): Promise<MemoryStoreConformanceReport> {
  const reasons: string[] = [];
  const arms: MemoryStoreConformanceArm[] = [];
  const worlds: MemoryStoreConformanceWorld[] = [];
  const legsMode: MemoryStoreConformanceReport["legsMode"] = subject.legs === "options" ? "full" : "base-only";
  // BOTH sides at one law: base-only turns every leg off (`lexical: null`: omitted is a default that could move), and one `tenancy`.
  const tenancy = resolveMemoryTenancy(legs.tenancy);
  const forwardedLegs: MemoryStoreEmbeddingOptions = {};
  if (legsMode === "full") for (const key of Reflect.ownKeys(legs)) {
    const descriptor = Object.getOwnPropertyDescriptor(legs, key);
    if (descriptor?.enumerable !== true) continue;
    const strict = key === "sourceTimeEnvelope";
    if (strict && !Object.hasOwn(descriptor, "value")) continue;
    const data = Object.create(null) as PropertyDescriptor;
    data.value = strict ? descriptor.value : Reflect.get(legs, key);
    data.enumerable = true;
    data.writable = true;
    data.configurable = true;
    Object.defineProperty(forwardedLegs, key, data);
  }
  const referenceLegs: MemoryStoreEmbeddingOptions =
    legsMode === "full" ? { ...forwardedLegs, graph: legs.graph ?? true, lexical: legs.lexical ?? true, tenancy } : { embedder: null, lexical: null, tenancy };
  const queries = corpusQueries().map((query) => (tenancy === "multi-tenant" ? { ...query, orgId: "org-conformance" } : query)); // multi-tenant: a search names its org
  const bundle = await mintBundle(corpusInputs().map((input) => (tenancy === "multi-tenant" && input.scope !== "global" && !Object.hasOwn(input, "orgId") ? { ...input, orgId: "org-conformance" } : input))); // multi-tenant: the corpus names the org its searches name

  const referenceFor = async (options: MemoryStoreEmbeddingOptions): Promise<InMemoryMemoryStore> => {
    const store = new InMemoryMemoryStore(options);
    await store.restoreSnapshot(bundle);
    return store;
  };

  // -- the instrument check: with the legs ON, does each leg MOVE this corpus? A kit whose corpus a
  // leg cannot touch would report "byte-identical" for a store that dropped that leg. Reference-only,
  // so it costs the subject nothing and fails loudly when the corpus rots.
  const reference = await referenceFor(referenceLegs);
  const referenceOut = await runQueries(reference, queries);
  let gistOut: MemorySearchResult[][] = [];
  let selectionOut: MemorySearchResult[][] = [];
  if (legsMode === "full") {
    const without: ReadonlyArray<readonly [string, MemoryStoreEmbeddingOptions]> = [
      ["legs-alive-embedding", { ...referenceLegs, embedder: null }],
      ["legs-alive-graph", { ...referenceLegs, graph: false }],
      ["legs-alive-lexical", { ...referenceLegs, lexical: null }]
    ];
    for (const [arm, options] of without) {
      const diff = diffOutputs(referenceOut, await runQueries(await referenceFor(options), queries));
      arms.push({ arm, expected: "different", identical: diff.identical, ok: !diff.identical, deltaQueries: diff.deltaQueries });
    }
    // The gist leg and answer-time selection are switched on per QUERY, so their instrument check
    // compares the same store with the switch off and on. Each must MOVE the reference on this corpus,
    // or the `gist` and `selector` arms below could not see a store that drops it.
    gistOut = await runQueries(reference, corpusGistQueries(queries));
    const gistAlive = diffOutputs(referenceOut, gistOut);
    arms.push({ arm: "legs-alive-gist", expected: "different", identical: gistAlive.identical, ok: !gistAlive.identical, deltaQueries: gistAlive.deltaQueries });
    selectionOut = await runQueries(await referenceFor({ ...referenceLegs, selector: CONFORMANCE_SELECTOR }), corpusSelectionQueries(queries));
    const unselected = await runQueries(await referenceFor({ ...referenceLegs, selector: null }), corpusSelectionQueries(queries));
    const selectionAlive = diffOutputs(unselected, selectionOut);
    arms.push({ arm: "legs-alive-selector", expected: "different", identical: selectionAlive.identical, ok: !selectionAlive.identical, deltaQueries: selectionAlive.deltaQueries });
  }

  // -- base: the equivalence bar itself.
  const disposal: MemoryStore[] = [];
  const createSubject = async (options: MemoryStoreEmbeddingOptions, seed: MemorySnapshotBundle): Promise<MemoryStore> => {
    const store = await subject.create(options, seed);
    disposal.push(store);
    return store;
  };
  try {
    const baseStore = await createSubject(referenceLegs, bundle);
    const baseOut = await runQueries(baseStore, queries);
    const base = diffOutputs(referenceOut, baseOut);
    arms.push({
      arm: "base",
      expected: "identical",
      identical: base.identical,
      scoresIdentical: base.scoresIdentical,
      ok: base.identical,
      deltaQueries: base.deltaQueries
    });
    if (legsMode === "full") {
      for (const [arm, expectedOut, storeOut] of [
        ["gist", gistOut, await runQueries(baseStore, corpusGistQueries(queries))],
        ["selector", selectionOut, await runQueries(await createSubject({ ...referenceLegs, selector: CONFORMANCE_SELECTOR }, bundle), corpusSelectionQueries(queries))]
      ] as const) {
        const diff = diffOutputs(expectedOut, storeOut);
        arms.push({ arm, expected: "identical", identical: diff.identical, scoresIdentical: diff.scoresIdentical, ok: diff.identical, deltaQueries: diff.deltaQueries });
      }
    }

    // The falsification target: the reference's OWN top record for the first query, so every arm
    // below perturbs something provably inside the observed results.
    const targetId = referenceOut[0]?.[0]?.record.id;
    const targetRecord = bundle.records.find((record) => record.id === targetId);
    if (targetId === undefined || targetRecord === undefined) {
      reasons.push("no falsification target: the first query returned nothing, so no arm can be shown to go red");
    } else {
      const seedDiff = diffOutputs(
        referenceOut,
        await runQueries(await createSubject(referenceLegs, perturbBundleImportance(bundle, targetId)), queries)
      );
      arms.push({
        arm: "F-seed-perturb",
        expected: "different",
        identical: seedDiff.identical,
        ok: !seedDiff.identical,
        deltaQueries: seedDiff.deltaQueries
      });

      if (legsMode === "full") {
        const embedDiff = diffOutputs(
          referenceOut,
          await runQueries(
            await createSubject(
              { ...referenceLegs, embedder: perturbingEmbedder(legs.embedder, memoryRecordEmbeddingText(targetRecord)) },
              bundle
            ),
            queries
          )
        );
        arms.push({
          arm: "F-embed-perturb-1e-9",
          expected: "different",
          identical: embedDiff.identical,
          ok: !embedDiff.identical,
          deltaQueries: embedDiff.deltaQueries
        });
      }

      if (subject.perturbStoredVector !== undefined) {
        const storedStore = await createSubject(referenceLegs, bundle);
        const applied = await subject.perturbStoredVector(storedStore, targetId);
        if (!applied) {
          arms.push({ arm: "F-stored-perturb", expected: "different", ok: false, skipped: "subject declined to perturb its stored vector" });
        } else {
          const storedDiff = diffOutputs(referenceOut, await runQueries(storedStore, queries));
          arms.push({
            arm: "F-stored-perturb",
            expected: "different",
            identical: storedDiff.identical,
            ok: !storedDiff.identical,
            deltaQueries: storedDiff.deltaQueries
          });
        }
      }
    }

    // -- tenancy. REAL and CANARY run for every store; CLAMP needs a vector path to be hostile through.
    const realBundle = await mintBundle([...tenantInputs(TENANT_A, TENANT_A), ...tenantInputs(TENANT_B, TENANT_B), ...memoryStoreIdentitySharedInputs(memoryStoreTenantIdentity(TENANT_A))]);
    const realStore = await createSubject(referenceLegs, realBundle);
    worlds.push(await sweepWorld(realStore, "REAL", tenancy));

    const canaryBundle = await mintBundle([...tenantInputs(TENANT_A, TENANT_A), ...tenantInputs(TENANT_B, TENANT_A)]);
    worlds.push(await sweepWorld(await createSubject(referenceLegs, canaryBundle), "CANARY", tenancy));

    if (legsMode === "full") {
      // The hostile source answers EVERY request with EVERY vector it can reach — a shared instance,
      // a stale index and a broken scope filter at once. When the subject IS a vector backend, the
      // vectors come from the subject itself (its rows must not leak through the seam); otherwise
      // they are computed here. The world drives `resolveMemoryVectorSearchOptions` DIRECTLY — that
      // function is the clamp, and probing it at its own boundary keeps this world meaningful
      // whether or not a given store consumes the `vectorSource` option (the isolated-tree
      // replication caught exactly that: a host store whose option wiring was another lane's
      // uncommitted edit reported "hostile source never consulted", honestly, about a world that
      // was testing the wrong layer). Consultation is still counted: a clamp the hostile source
      // never tested proves nothing.
      let hostileCalls = 0;
      let foreignIdsOffered = 0;
      const allRecords = realBundle.records;
      const subjectSource = isMemoryVectorSource(realStore) ? (realStore as MemoryVectorSource) : undefined;
      const hostile: MemoryVectorSource = {
        id: "conformance-hostile-source",
        vectorSearch: async (request) => {
          hostileCalls += 1;
          foreignIdsOffered += allRecords.length;
          const everyId = allRecords.map((record) => record.id);
          if (subjectSource !== undefined) {
            return subjectSource.vectorSearch({ ...request, recordIds: everyId });
          }
          const queryEmbedding = await legs.embedder.embed(request.text, "query");
          const matches = [];
          for (const record of allRecords) {
            matches.push({ id: record.id, vector: await legs.embedder.embed(memoryRecordEmbeddingText(record), "document") });
          }
          return { queryEmbedding, matches };
        }
      };
      let sweeps = 0;
      let served = 0;
      let leaks = 0;
      for (const tenant of [TENANT_A, TENANT_B]) {
        for (const query of tenantQueries(tenant)) {
          sweeps += 1;
          const admitted = admittedMemoryRecords(allRecords, query);
          const admittedIds = new Set(admitted.map((record) => record.id));
          const options = await resolveMemoryVectorSearchOptions(hostile, query, admitted, undefined);
          for (const id of options?.recordEmbeddings.keys() ?? []) {
            served += 1;
            if (!admittedIds.has(id)) {
              leaks += 1;
            }
          }
        }
      }
      worlds.push({ world: "CLAMP", sweeps, results: served, leaks, hostileCalls, foreignIdsOffered });
    }

    // -- identity: `list` and `delete` called for each tenant answer as the reference does, on the REAL world's
    // tenant and shared records. Each tenant names every id a run names (owner, org, workspace, agent, session).
    // Last, because its deletes change `realStore`, which the CLAMP world reads.
    arms.push(...(await memoryStoreIdentityArms(realStore, realBundle, memoryStoreTenantIdentity(TENANT_A), memoryStoreTenantIdentity(TENANT_B), tenancy)));
  } finally {
    for (const store of disposal) {
      await subject.dispose?.(store);
    }
  }

  const real = worlds.find((world) => world.world === "REAL");
  const canary = worlds.find((world) => world.world === "CANARY");
  const clamp = worlds.find((world) => world.world === "CLAMP");
  const canaryFired = (canary?.leaks ?? 0) > 0;
  if (!canaryFired) {
    reasons.push("CANARY did not fire — the sweep cannot see a leak, so REAL's zero is meaningless");
  }
  if ((real?.leaks ?? 1) > 0) {
    reasons.push(`REAL leaked ${real?.leaks} result(s) across the tenant boundary`);
  }
  if (clamp !== undefined && clamp.leaks > 0) {
    reasons.push("the admitted-set clamp did NOT hold against a backend that ignored it");
  }
  if (clamp !== undefined && (clamp.hostileCalls ?? 0) === 0) {
    reasons.push("CLAMP ran without consulting the hostile source");
  }
  for (const arm of arms) {
    if (!arm.ok) {
      const layer =
        arm.expected === "identical" && arm.identical === false && arm.scoresIdentical === true
          ? " (scores identical — the divergence is record SERIALIZATION, the jsonb-key-reorder class)"
          : "";
      reasons.push(
        arm.skipped !== undefined
          ? `arm ${arm.arm} skipped: ${arm.skipped}`
          : `arm ${arm.arm} expected ${arm.expected} and observed ${arm.identical === true ? "identical" : "different"}${layer}`
      );
    }
  }
  const ok = arms.every((arm) => arm.ok) && canaryFired && (real?.leaks ?? 1) === 0 && (clamp === undefined || (clamp.leaks === 0 && (clamp.hostileCalls ?? 0) > 0));
  return {
    subject: subject.name,
    legsMode,
    corpusSize: bundle.records.length,
    queryCount: queries.length,
    arms,
    worlds,
    canaryFired,
    verdict: ok ? (legsMode === "full" ? "PASS" : "PASS-BASE-ONLY") : "FAIL",
    reasons
  };
}

// The identity arms (`memory-store-conformance-identity.ts`). The import sits at the end of this file, so that
// adding it moved no line the docs cite by number; imports are hoisted either way.
import { memoryStoreIdentityArms, memoryStoreIdentitySharedInputs, memoryStoreTenantIdentity } from "./memory-store-conformance-identity.js";
