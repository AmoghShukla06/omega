// guard cells: with no C+ option set (store ingestSeq, ingest atomicRecords, retrieval
// ingestSeqTieBreak / ingestSeqRecency, pack resolvedFacts), every output below is pinned to the
// bytes the pre-port tree produced on the same synthetic data: stored records, store files, ingest
// receipts, search results, context packs and the answer contract. Ids and clocks are pinned so the
// pins are exact. A pin moves only with a quoted reason.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  buildContextPack,
  explainMemoryRecall,
  ingestMemoryDocument,
  memoryAnswerBasis,
  memoryAnswerContract,
  planMemoryRetrieval,
  renderContextPack,
  type MemoryQuery,
  type MemoryRecord
} from "./index.js";

const PINS: Record<string, string> = {
  storedRecords: "c62598e62e5e932c808999c26c567ca5e30c6353a22be2ad402bd23dbfc90f66",
  fileStoreBytes: "ed80c64d276168598a4cb6958c7ee83a3a7e6f9a2063ba1ad19517f67e8d2ac9",
  // Re-pinned: every ingest receipt now carries contributingStages; stored records stay byte-identical.
  ingestReceipt: "11d6c85b38d9ffbb1173a525daff6a7d9f5ca4413c41ac1629c50370f5789002",
  ingestRecords: "250390a006a926c6d9eabc04916b096eb655437bd8b0c2f9120a7f8963a5475f",
  // Re-pinned after #9 (7c43bd78): search ranks a plain-language newer fact above the one it supersedes (applyImplicitSupersessionRanking); the seed's "moved to" facts re-rank. Write/ingest pins unchanged.
  searchResults: "c1f6fd5776d447a2191ddbc9c7b809639afc0cbf9a659be41ac484317d0334ec",
  // Re-pinned after #9 (7c43bd78): search ranks a plain-language newer fact above the one it supersedes (applyImplicitSupersessionRanking); the seed's "moved to" facts re-rank. Write/ingest pins unchanged.
  contextPacks: "3d17ced7aaaa6e002f6d350905cdc26232331872e871a055f9637f1aa8601023",
  answerContract: "eaca9a654a6c68e67ca303d6c8fbaf29219255c4b69dfcbe48361ec4f9ff35ae",
  answerBasis: "ac04977fa05b706e471a959bdcf3507677a8a7a07a00d347cb532c96517854e7",
  // Re-pinned after #9 (7c43bd78): search ranks a plain-language newer fact above the one it supersedes (applyImplicitSupersessionRanking); the seed's "moved to" facts re-rank. Its explain rows no longer reconcile (arithmeticReconciled false).
  planAndExplain: "a8919e396d0747be42aa342bea6e6e2a636d98e11ec249e0125fe5b082711541"
};

const dirs: string[] = [];
let uuidCounter = 0;

beforeEach(() => {
  uuidCounter = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T09:00:00.000Z"));
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => {
    uuidCounter += 1;
    return `00000000-0000-4000-8000-${uuidCounter.toString(16).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`;
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function stable(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return item;
  });
}

function digest(value: unknown): string {
  return createHash("sha256").update(typeof value === "string" ? value : stable(value)).digest("hex");
}

function pin(name: string, value: unknown): void {
  const actual = digest(value);
  if (process.env.CPLUS_PRINT_PINS === "1") console.log(`PIN ${name} ${actual}`);
  expect.soft(actual, name).toBe(PINS[name]);
}

function hasIngestSeqKey(value: unknown): boolean {
  return /"ingestSeq"/u.test(JSON.stringify(value));
}

const SEED: readonly Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">[] = [
  { scope: "user", ownerId: "u1", content: "The Vaelor Observatory headquarters is in Oren.", tags: ["org"], importance: 0.5 },
  { scope: "user", ownerId: "u1", content: "The Vaelor Observatory headquarters moved to Brava.", tags: ["org"], importance: 0.5 },
  { scope: "user", ownerId: "u1", content: "The Vaelor Observatory headquarters moved to Port Lumen.", tags: ["org"], importance: 0.5 },
  { scope: "user", ownerId: "u1", content: "Mira Talsen prefers green tea in the morning.", tags: ["preference"], importance: 0.7 },
  { scope: "user", ownerId: "u1", content: "Mira Talsen joined the Vaelor Observatory survey team.", tags: [], importance: 0.4,
    metadata: { source: { timestamp: "2026-11-28T08:00:00.000Z", speaker: "user" } } },
  { scope: "user", ownerId: "u2", content: "The Vaelor Observatory headquarters is in Seln.", tags: ["org"], importance: 0.5 }
];

async function seeded(store: InMemoryMemoryStore | FileMemoryStore): Promise<MemoryRecord[]> {
  const saved: MemoryRecord[] = [];
  for (const [index, record] of SEED.entries()) {
    vi.setSystemTime(new Date(Date.parse("2026-11-30T09:00:00.000Z") + index * 60_000));
    saved.push(await store.put(record));
  }
  vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
  return saved;
}

const QUERIES: readonly MemoryQuery[] = [
  { text: "Where is the Vaelor Observatory headquarters?", scopes: ["user"], ownerId: "u1", limit: 5 },
  { text: "Where is the Vaelor Observatory headquarters?", scopes: ["user"], ownerId: "u1", limit: 5, retrieval: { mode: "hybrid", termSpecificity: true } },
  { text: "Where was the Vaelor Observatory headquarters originally?", scopes: ["user"], ownerId: "u1", limit: 5, retrieval: { mode: "hybrid", rankFusion: "rrf" } },
  { text: "What does Mira Talsen drink?", scopes: ["user"], ownerId: "u1", limit: 3, retrieval: { mode: "keyword" } },
  { text: "Vaelor Observatory headquarters", scopes: ["user"], ownerId: "u1", limit: 5, retrieval: { mode: "exact" } }
];

describe("C+ options absent: outputs pinned to the pre-port bytes", () => {
  it("write path: stored records, snapshot and FileMemoryStore bytes gain no ingestSeq or other new field", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null });
    const saved = await seeded(store);
    expect(saved.some(hasIngestSeqKey)).toBe(false);
    const listed = await store.list("user", { ownerId: "u1" });
    expect(hasIngestSeqKey(listed)).toBe(false);
    pin("storedRecords", { saved, listed, snapshot: await store.exportSnapshot() });

    const dir = await mkdtemp(path.join(tmpdir(), "omega-cplus-off-"));
    dirs.push(dir);
    const filePath = path.join(dir, "store.json");
    const fileStore = new FileMemoryStore(filePath, { embedder: null, selector: null, encryption: false });
    await seeded(fileStore);
    const bytes = await readFile(filePath, "utf8");
    expect(bytes.includes("ingestSeq")).toBe(false);
    pin("fileStoreBytes", bytes);
  });

  it("ingest path: receipts and stored chunk records match with atomicRecords absent", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null });
    const doc = {
      id: "doc-off",
      text: "Vaelor Observatory is in Oren. Vaelor Observatory moved to Brava.\n\n- Survey lead: Mira Talsen\n- Survey site: Port Lumen",
      binding: { scope: "workspace" as const, workspaceId: "ws-1" },
      provenance: { sourceUri: "doc://notes/off", channel: "api", actor: "fixture-writer" }
    };
    const receipt = await ingestMemoryDocument(doc, { store });
    const records = await store.list("workspace", { identity: { workspaceId: "ws-1" } });
    expect(records).toHaveLength(receipt.recordIds.length);
    expect(hasIngestSeqKey(records)).toBe(false);
    expect(JSON.stringify(records).includes("\"atomic\"")).toBe(false);
    pin("ingestReceipt", receipt);
    pin("ingestRecords", records);
  });

  it("read path: search results, context packs, answer contract, basis, planner and explain match", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null });
    const saved = await seeded(store);
    const searches = [];
    for (const query of QUERIES) searches.push(await store.search(query));
    expect(searches[0]!.length).toBeGreaterThanOrEqual(3);
    pin("searchResults", searches);

    const packs = [];
    for (const results of searches) {
      for (const options of [{}, { answerFromRecalledEvidence: true }, { tokenBudget: 60 }, { sessionGroupedContext: true }, { recordTimes: true }]) {
        const pack = buildContextPack(results, { query: "Where is the Vaelor Observatory headquarters?", ...options });
        expect("resolvedFacts" in pack || "resolvedFactsOmitted" in pack).toBe(false);
        packs.push({ pack, rendered: renderContextPack(pack) });
      }
    }
    pin("contextPacks", packs);

    pin("answerContract", [
      memoryAnswerContract(),
      memoryAnswerContract("factual-recall"),
      memoryAnswerContract("supported-inference", true)
    ]);
    pin("answerBasis", saved.map((record) => memoryAnswerBasis(record)));

    const plans = QUERIES.map((query) => planMemoryRetrieval(query.text, query.retrieval ?? {}, "auto"));
    const explanations = [];
    for (const query of QUERIES) explanations.push(await explainMemoryRecall(store, query, { now: () => "2026-11-30T12:00:00.000Z" }));
    pin("planAndExplain", { plans, explanations });
  });
});
