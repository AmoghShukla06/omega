import { mkdir, rename } from "node:fs/promises";
import { declareMemoryStoreWriteGate } from "../internal/declare-store-write-gate.js";
import { PinnedStoreFile } from "../pinned-store-file.js";
import { writeFileExclusively } from "../memory-file-lock.js";
import {
  admittedMemoryRecords, memoryCallerMayDeleteId, memoryCallerList, memoryCallerQuery, memoryCallerRecord, memoryAdministratorRecord, memoryOperationActor, memoryVectorSearchRequest, resolveMemoryTenancy, type MemoryTenancy,
  createMemoryRecord,
  resolveMemoryRetrievalPlan,
  MemoryGistCache,
  searchAdmittedMemory,
  type MemoryConnectorDescriptor,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryStoreMutationOptions, type MemoryDeleteOptions, type MemoryListOptions
} from "../stores/memory.js";
import { embedTextsBatched, memoryRecordEmbeddingText, type MemoryEmbedder } from "../embedding.js";
import { resolveStoreEmbedder } from "../memory-embedding-default.js";
import { createMemoryGraphRecall, resolveMemoryGraphSearchOptions, type MemoryGraphRecall } from "../memory-graph-recall.js";
import { resolveMemoryLexicalSearchOptions, type MemoryLexicalRecall } from "../memory-lexical-recall.js";
import { resolveStoreLexicalRecall } from "../memory-lexical-default.js";
import { resolveStoreSelector } from "../memory-selection-default.js";
import type { MemorySelector } from "../memory-selection.js";
import {
  loadMemoryStoreOptionalDependency,
  optionalDependencyNamespace,
  requireOptionalExport,
  type MemoryStoreOptionalDependency,
  type MemoryStoreOptionalModuleLoader
} from "../memory-optional-dependency.js";
import {
  resolveMemoryVectorSearchOptions,
  type MemoryVectorSearchRequest,
  type MemoryVectorSearchResponse,
  type MemoryVectorSource
} from "../memory-vector-capability.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";

/**
 * FAISS — mem0's embedded vector index, third store in the OPTIONAL-DEP class.
 *
 * ## The one design fact everything here follows from: FAISS stores float32
 *
 * `IndexFlat` holds float32. Measured on this engine before a line of this driver was written:
 * `0.12345678901234568` goes in and `0.12345679104328156` comes back out of `reconstruct`. A driver
 * that read its vectors back out of FAISS therefore could NOT be byte-identical to the reference,
 * and would have failed the kit's base arm for a reason no amount of debugging would have found
 * quickly. So this driver does what pgvector, Qdrant and Chroma each did for the same reason:
 * **the exact float64 vector is held by the driver as a JSON string**, and the native index holds
 * the float32 copy.
 *
 * ## What FAISS is, and is not, doing here — stated plainly rather than dressed up
 *
 * FAISS is an INDEX, not a store: it has no record storage and no payloads. So the store of record
 * is a JSON sidecar file holding the records verbatim and their exact float64 vectors, and the FAISS
 * index is built from those vectors and consulted in `vectorSearch` to retrieve candidates.
 *
 * Being precise about what that buys: this driver searches with `k = ntotal`, so the candidate set
 * is EXHAUSTIVE, and the ranking law then re-ranks on the exact float64 vectors. That means the
 * byte-identical arm's answer does not depend on FAISS's ordering — FAISS is genuinely consulted and
 * genuinely returns the candidates, but with an exhaustive `k` its ranking is re-derived above it.
 * This is the same division of labour every backend in this program has (the law lives above the
 * backend), with one honest difference worth naming: for pgvector or Lance the engine is also the
 * store of record, and here it is not. A reader who wants one sentence: **the sidecar is the
 * database and FAISS is the index over it.** `k < ntotal` is the ANN seam, and like every ANN mode
 * in this program it would be declared non-byte-identical.
 *
 * ## The package, and why this row names a community binding
 *
 * mem0 uses Python `faiss-cpu`; there is no first-party JavaScript binding, so any JS row here is a
 * community one. Surveyed 2026-08-12 (full matrix in
 * `docs/programs/memory-eval/BACKENDS-OPTDEP-2026-08-12.md`): `faiss-napi` 0.10.3 is certified —
 * it publishes prebuilt darwin-arm64 N-API binaries and loads on Node 26. Two caveats are disclosed
 * rather than discovered: it installs through a `prebuild-install` INSTALL SCRIPT, which npm
 * configurations that block install scripts will refuse; and its documented fallback when the
 * prebuild cannot be fetched is to clone FAISS and build it with CMake, which this program will not
 * do and which a user should know is behind that install line.
 *
 * `@vectorsearch/faiss` 0.0.3 was also verified working and needs no install script at all
 * (per-platform `optionalDependencies`), which makes it the better-behaved installer; it is at
 * 0.0.3 with a much thinner API. The driver's index surface is structural and small on purpose, so
 * either package satisfies it — `faissIndexTotal` reads the count from whichever shape the binding
 * exposes, because the two genuinely differ (a method on one, a getter on the other).
 */

export const FAISS_OPTIONAL_DEPENDENCY: MemoryStoreOptionalDependency = {
  store: "FaissMemoryStore",
  packageName: "faiss-napi",
  certifiedVersion: "0.10.3"
};

/** The slice of a FAISS binding this driver uses. Deliberately tiny, so more than one community
 * binding satisfies it. */
export interface FaissIndex {
  add(vector: readonly number[]): void;
  search(query: readonly number[], k: number): { labels: readonly (number | bigint)[]; distances: readonly (number | bigint)[] };
}

/** Constructor for a FAISS index with the supplied vector dimension. */
export type FaissIndexConstructor = new (dimension: number) => FaissIndex;

/** Read the vector count from whichever shape the binding exposes: `faiss-napi` has a `getNTotal()`
 * method AND an `ntotal` getter, `@vectorsearch/faiss` has `ntotal()` as a method. Getting this
 * wrong yields `idx.ntotal is not a function`, which is why it is read defensively in one place. */
export function faissIndexTotal(index: FaissIndex): number {
  const shape = index as unknown as { getNTotal?: () => unknown; ntotal?: unknown };
  if (typeof shape.getNTotal === "function") {
    return Number(shape.getNTotal());
  }
  if (typeof shape.ntotal === "function") {
    return Number((shape.ntotal as () => unknown)());
  }
  return Number(shape.ntotal ?? 0);
}

/** Shared recall options and FAISS constructor/module injection; the default loaded class is IndexFlatIP. */
export interface FaissStoreOptions extends MemoryStoreEmbeddingOptions {
  /**
   * A FAISS index class to build indexes with. When omitted, the class named by `indexClass` is loaded from
   * `faiss-napi`.
   */
  readonly indexConstructor?: FaissIndexConstructor;
  /**
   * A function that returns the `faiss-napi` module, used instead of importing it. Use it when your application
   * resolves modules its own way.
   */
  readonly loadModule?: MemoryStoreOptionalModuleLoader;
  /**
   * Name of the index class to take from the loaded module. Ignored when `indexConstructor` is supplied.
   *
   * @default "IndexFlatIP"
   */
  readonly indexClass?: string;
}

/** The sidecar's on-disk shape — the store of record. Records ride verbatim as strings. */
interface FaissSidecar {
  readonly version: 1;
  readonly records: { id: string; seq: number; document: string }[];
  readonly vectors: { space: string; id: string; exact: string }[];
}

/** The FAISS sidecar could not be parsed; it was preserved at `quarantinePath`. */
export class FaissSidecarCorruptError extends Error {
  constructor(readonly sidecarPath: string, readonly quarantinePath: string) {
    super(`FAISS sidecar ${sidecarPath} is corrupt; preserved at ${quarantinePath}`);
    this.name = "FaissSidecarCorruptError";
  }
}

const EMPTY: FaissSidecar = { version: 1, records: [], vectors: [] };

/** Load the FAISS index constructor. The import is dynamic and happens only here, so importing this
 * module costs nothing on a runtime where the package is absent. */
export async function loadFaissIndexConstructor(
  options: { readonly loadModule?: MemoryStoreOptionalModuleLoader; readonly indexClass?: string } = {}
): Promise<FaissIndexConstructor> {
  const loaded = await loadMemoryStoreOptionalDependency(FAISS_OPTIONAL_DEPENDENCY, options.loadModule);
  const namespace = optionalDependencyNamespace(loaded);
  return requireOptionalExport<FaissIndexConstructor>(FAISS_OPTIONAL_DEPENDENCY, namespace, options.indexClass ?? "IndexFlatIP");
}

/** Thrown inside the sidecar lock when a change has nothing to write, so the file is left as it is. */
class FaissSidecarUnchanged extends Error {}

/** Memory store using a JSON sidecar for records and exact vectors, with FAISS indexes built from those vectors. */
export class FaissMemoryStore implements MemoryStore, MemoryVectorSource {
  readonly id = "faiss";

  private readonly sidecarPath: string; private readonly sidecar: PinnedStoreFile; // read and written only in the directory it was opened in
  private readonly indexConstructor: FaissIndexConstructor;
  private readonly embedder?: MemoryEmbedder;
  private readonly embeddingWeight?: number;
  private readonly graphRecall?: MemoryGraphRecall;
  private readonly lexicalRecall?: MemoryLexicalRecall;
  private readonly selector?: MemorySelector; private readonly selectionOff: boolean; readonly perSearchSelector = true as const;
  private readonly gistCache = new MemoryGistCache();
  private nextSeq = 1;

  private constructor(sidecarPath: string, indexConstructor: FaissIndexConstructor, private readonly options: FaissStoreOptions, readonly tenancy: MemoryTenancy = resolveMemoryTenancy(options.tenancy)) {
    declareMemoryStoreWriteGate(this, options.writeGate);
    this.sidecarPath = sidecarPath; this.sidecar = new PinnedStoreFile(sidecarPath);
    this.indexConstructor = indexConstructor;
    const embedder = resolveStoreEmbedder(options.embedder);
    if (embedder !== undefined) {
      this.embedder = embedder;
    }
    if (options.embeddingWeight !== undefined) {
      this.embeddingWeight = options.embeddingWeight;
    }
    if (options.graph !== undefined && options.graph !== false) {
      this.graphRecall = createMemoryGraphRecall(options.graph === true ? {} : options.graph);
    }
    const lexicalRecall = resolveStoreLexicalRecall(options.lexical);
    if (lexicalRecall !== undefined) {
      this.lexicalRecall = lexicalRecall;
    }
    const selector = resolveStoreSelector(options.selector); this.selectionOff = options.selector === null;
    if (selector !== undefined) {
      this.selector = selector;
    }
  }

  /** Open the store. Throws {@link MemoryStoreOptionalDependencyError} — named, with the install
   * line — when the FAISS binding is absent, and never falls back to another backend. */
  static async open(sidecarPath: string, options: FaissStoreOptions = {}): Promise<FaissMemoryStore> {
    const tenancy = resolveMemoryTenancy(options.tenancy), indexConstructor = // the tenancy is checked before the engine loads
      options.indexConstructor ??
      (await loadFaissIndexConstructor({
        ...(options.loadModule !== undefined ? { loadModule: options.loadModule } : {}),
        ...(options.indexClass !== undefined ? { indexClass: options.indexClass } : {})
      }));
    const store = new FaissMemoryStore(sidecarPath, indexConstructor, options, tenancy);
    const sidecar = await store.read();
    store.nextSeq = sidecar.records.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
    return store;
  }

  describe(): Pick<MemoryConnectorDescriptor, "capabilities"> & { readonly retrievalMode: "exact" } {
    return {
      // Exact-only: the candidate search runs at k = ntotal and the law re-ranks on exact float64
      // vectors. `k < ntotal` is the ANN seam. See the module header.
      retrievalMode: "exact",
      capabilities: {
        backend: "vector",
        keywordSearch: true,
        vectorSearch: true,
        entityLinking: this.graphRecall !== undefined,
        relationGraph: this.graphRecall !== undefined,
        sharedBlocks: false,
        operationLog: false,
        versionedSnapshots: false,
        restorableSnapshots: false,
        transactions: false
      }
    };
  }

  /** The sidecar is the STORE OF RECORD. Only ENOENT reads as empty; an unreadable/unparseable/ill-shaped file is
   * moved aside as `<sidecar>.corrupt-<ts>` and a named error is thrown, so the next write can never replace
   * the user's memories with an empty set. */
  private async read(): Promise<FaissSidecar> {
    let raw: string;
    try {
      raw = await this.sidecar.readText();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { ...EMPTY, records: [], vectors: [] };
      }
      throw error;
    }
    let parsed: Partial<FaissSidecar> | undefined;
    try {
      const candidate: unknown = JSON.parse(raw);
      if (candidate !== null && typeof candidate === "object" && Array.isArray((candidate as FaissSidecar).records) && Array.isArray((candidate as FaissSidecar).vectors)) {
        parsed = candidate as Partial<FaissSidecar>;
      }
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined) {
      const quarantine = `${this.sidecarPath}.corrupt-${Date.now()}`;
      const held = this.sidecar.directory.hold("write"); try { await rename(held.entry(this.sidecar.name), held.entry(basename(quarantine))).catch(() => undefined); } finally { held.closeSync(); }
      throw new FaissSidecarCorruptError(this.sidecarPath, quarantine);
    }
    return { version: 1, records: parsed.records ?? [], vectors: parsed.vectors ?? [] };
  }

  /**
   * Changes the sidecar under its exclusive lock: `change` gets the sidecar as it is on disk NOW, inside the
   * lock, and returns the one to write, or `undefined` to write nothing. A change is never based on a copy read
   * before the lock was taken, so two writers (in one process or two) cannot restore or drop each other's records.
   */
  private async update(change: (sidecar: FaissSidecar) => FaissSidecar | undefined): Promise<boolean> {
    await mkdir(this.sidecar.directory.directory, { recursive: true, mode: 0o700 });
    let changed = false;
    try {
      await writeFileExclusively(this.sidecar.path, async () => {
        const next = change(await this.read());
        if (next === undefined) {
          throw new FaissSidecarUnchanged();
        }
        changed = true;
        return JSON.stringify(next);
      }, this.sidecar.directory.writeOptions());
    } catch (error) {
      if (!(error instanceof FaissSidecarUnchanged)) {
        throw error;
      }
    }
    return changed;
  }

  async put(record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">, _opts?: MemoryStoreMutationOptions): Promise<MemoryRecord> {
    memoryOperationActor(_opts == null ? undefined : ownField(_opts, "actor"), "put"); return this.putExact(createMemoryRecord(memoryCallerRecord(record, this.tenancy), this.options)); // S4c round 3: the options' own actor (P-POLL B2), its ids through the one boundary; multi-tenant: a record naming no orgId is refused first
  }

  /** Persist a record EXACTLY as given — one JSON string, never parsed and re-serialized between
   * here and `loadAll`. A REPLACED record keeps its position. */
  async putExact(given: MemoryRecord): Promise<MemoryRecord> { const record = memoryAdministratorRecord(given, "putExact", this.options); // S4c repair: its id, scope and tenant ids through the one boundary first, in either tenancy
    const document = JSON.stringify(record);
    await this.update((sidecar) => {
      const existing = sidecar.records.find((row) => row.id === record.id);
      if (existing === undefined) {
        const seq = Math.max(this.nextSeq, sidecar.records.reduce((max, row) => Math.max(max, row.seq), 0) + 1);
        this.nextSeq = seq + 1;
        sidecar.records.push({ id: record.id, seq, document });
      } else {
        existing.document = document;
      }
      return sidecar;
    });
    return record;
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    // memoryCallerList reads the options once and, in a multi-tenant store, refuses a call with no identity before loadAll().
    return memoryCallerList(options, async () => (await this.loadAll()).filter((record) => scope === undefined || record.scope === scope), this.tenancy, scope);
  }

  async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    if (!(await memoryCallerMayDeleteId(id, opts, () => this.loadAll(), this.tenancy))) {
      return false;
    }
    // EVERY space, not only the current embedder's: a stale vector left behind would be served
    // without re-embedding if the id were re-put under that other embedder.
    return this.update((sidecar) => {
      const records = sidecar.records.filter((row) => row.id !== id);
      if (records.length === sidecar.records.length) {
        return undefined;
      }
      return { version: 1, records, vectors: sidecar.vectors.filter((row) => row.id !== id) };
    });
  }

  /** The identical retrieval law, over records that happen to live in the sidecar. */
  async search(given: MemoryQuery, selection?: { readonly selector?: MemorySelector; readonly pickLimit?: number }): Promise<MemorySearchResult[]> {
    const query = memoryCallerQuery(given, this.tenancy), records = await this.loadAll(); // multi-tenant: the query is checked first
    const admitted = admittedMemoryRecords(records, query);
    const embedding = await resolveMemoryVectorSearchOptions(this, query, admitted, this.embeddingWeight);
    const plan = resolveMemoryRetrievalPlan(query);
    const graph = await resolveMemoryGraphSearchOptions(this.graphRecall, query, records, admitted, {
      ...(plan?.graphDepth !== undefined ? { depth: plan.graphDepth } : {}),
      ...(plan?.graphWeight !== undefined ? { weight: plan.graphWeight } : {})
    });
    const lexical = resolveMemoryLexicalSearchOptions(this.lexicalRecall, query, records, admitted);
    return searchAdmittedMemory(records, admitted, query, {
      embedding,
      graph,
      lexical,
      embedder: this.embedder,
      gistCache: this.gistCache,
      selector: this.selectionOff ? undefined : this.selector, selection: this.selectionOff ? undefined : selection, reload: () => this.loadAll()
    });
  }

  private async loadAll(): Promise<MemoryRecord[]> {
    const sidecar = await this.read();
    const ordered = [...sidecar.records].sort((a, b) => (a.seq !== b.seq ? a.seq - b.seq : a.id < b.id ? -1 : 1));
    const records: MemoryRecord[] = [];
    for (const row of ordered) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.document);
      } catch {
        continue;
      }
      const record = parsed as Partial<MemoryRecord>;
      if (typeof record.id === "string" && typeof record.content === "string" && typeof ownField(record, "scope") === "string") {
        records.push(record as MemoryRecord);
      }
    }
    return records;
  }

  private space(): string {
    return this.embedder?.id ?? "unknown";
  }

  /** Embed every record with no stored vector IN THIS EMBEDDER'S SPACE, and persist the EXACT
   * float64 vector — explicit, degraded-refusing. */
  async indexVectors(): Promise<number> {
    if (this.embedder === undefined) {
      return 0;
    }
    const sidecar = await this.read();
    const space = this.space();
    const known = new Set(sidecar.vectors.filter((row) => row.space === space).map((row) => row.id));
    const records = await this.loadAll();
    const missing = records.filter((record) => !known.has(record.id));
    if (missing.length === 0) {
      return 0;
    }
    const embedded = await embedTextsBatched(
      this.embedder,
      missing.map((record) => memoryRecordEmbeddingText(record)),
      "document"
    );
    const vectors: { readonly id: string; readonly exact: string }[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const record = missing[i];
      const result = embedded[i];
      // A degraded vector is a failed model call wearing the right shape; never persist one.
      if (record === undefined || result === undefined || result.degraded === true) {
        continue;
      }
      vectors.push({ id: record.id, exact: JSON.stringify(result.vector) });
    }
    // The embedding above ran outside the lock, so what is added is decided on the sidecar as it is now: only a
    // record still stored, and only one with no vector yet in this space.
    let count = 0;
    await this.update((current) => {
      const stored = new Set(current.records.map((row) => row.id));
      const have = new Set(current.vectors.filter((row) => row.space === space).map((row) => row.id));
      const added = vectors.filter((row) => stored.has(row.id) && !have.has(row.id));
      if (added.length === 0) {
        return undefined;
      }
      count = added.length;
      return { ...current, vectors: [...current.vectors, ...added.map((row) => ({ space, id: row.id, exact: row.exact }))] };
    });
    return count;
  }

  /**
   * Serve the embedding leg. FAISS is genuinely consulted: an index is built over the admitted
   * rows' vectors and searched at `k = ntotal`, and the EXACT float64 vectors — never FAISS's
   * float32 copies — are what this returns for the law to rank. Declines (⇒ in-process fallback)
   * without an embedder, an admitted set, or a query vector.
   */
  async vectorSearch(given: MemoryVectorSearchRequest): Promise<MemoryVectorSearchResponse | undefined> { const request = memoryVectorSearchRequest(given); // S4c round 2: its record ids and scopes through the one boundary, before the backend
    if (this.embedder === undefined || request.recordIds.length === 0) {
      return undefined;
    }
    const embedded = await embedTextsBatched(this.embedder, [request.text], "query");
    const queryEmbedding = embedded[0]?.vector ?? [];
    if (queryEmbedding.length === 0) {
      return undefined;
    }
    const sidecar = await this.read();
    const space = this.space();
    // The admitted-id clamp is applied BEFORE the index is built, so a foreign row is never even
    // offered to FAISS — the tenancy boundary does not depend on the index's filtering.
    const admitted = new Set(request.recordIds);
    const exact = new Map<string, number[]>();
    const order: string[] = [];
    for (const row of sidecar.vectors) {
      if (row.space !== space || !admitted.has(row.id) || exact.has(row.id)) {
        continue;
      }
      let vector: unknown;
      try {
        vector = JSON.parse(row.exact);
      } catch {
        continue;
      }
      if (Array.isArray(vector) && vector.every((component) => typeof component === "number") && vector.length === queryEmbedding.length) {
        exact.set(row.id, vector);
        order.push(row.id);
      }
    }
    if (order.length === 0) {
      return undefined;
    }
    const index = new this.indexConstructor(queryEmbedding.length);
    for (const id of order) {
      index.add(exact.get(id) ?? []);
    }
    // k = ntotal: the candidate set is exhaustive, so the answer does not depend on FAISS's
    // ordering. See the module header for why that is said out loud rather than implied.
    const found = index.search(queryEmbedding, Math.max(1, faissIndexTotal(index)));
    const matches: { id: string; vector: number[] }[] = [];
    const seen = new Set<string>();
    for (const label of found.labels) {
      const id = order[Number(label)];
      if (id === undefined || seen.has(id)) {
        continue;
      }
      seen.add(id);
      matches.push({ id, vector: exact.get(id) ?? [] });
    }
    return {
      queryEmbedding,
      matches,
      ...(this.embedder.id !== undefined ? { embedderId: this.embedder.id } : {})
    };
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
import { basename } from "node:path";
