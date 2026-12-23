/**
 * sqlite-brain-memory.ts
 *
 * Protocol: `omega-brain-memory/v0` (the SAME contract as `brain-memory.ts`).
 *
 * The headline of the v2 memory layer: a DURABLE, DB-backed ACTIVATION memory
 * backend. It unifies the two parallel systems that previously could not meet:
 *   - the SMART retrieval (`brain-memory.ts`: ACT-R activation, spreading,
 *     base-level, Hebbian edges) which had NO durable store (in-memory only,
 *     plus a JSON-blob rewrite-on-every-write side-channel); and
 *   - the DURABLE store (`sqlite.ts` `SqliteMemoryStore`: typed records,
 *     transactions, indexes) which had NO activation (lexical rerank only).
 *
 * This is the BRIDGE: it ports the ACT-R activation logic of `brain-memory.ts`
 * onto Node's native `node:sqlite`, implementing the SAME `OmegaMemoryBackend`
 * contract (`memory-backend.ts`) so it is pluggable behind the same interface as
 * the BM25 / dense-vector baselines, and survives process restarts.
 *
 * ACT-R master template (Anderson), unchanged from the in-memory port:
 *   activation(item, query)
 *     = wBase  * baseLevel(recency, frequency)   // B_i = ln(Σ Δt^-d), d≈0.5 — power-law (not exponential)
 *     + wSpread* spreading(query -> item via the ASSOCIATION graph / shared tags)
 *     + wRel   * relevance(query, item)          // lexical overlap; cosine when an embedder/embedding is present
 *     + wImp   * importance(item)                // amygdala salience tag
 *   then * decayed strength, threshold-gated at tau (variable count <= k, NEVER fixed top-k).
 *
 * Durable schema (the spreading graph + ACT-R use-log live in their OWN tables,
 * NOT a JSON blob):
 *   - `memories`(id, content, metadata_json, importance, strength, created_at,
 *      last_used_at, use_count, embedding_json nullable)
 *   - `tags`(memory_id, tag) — indexed; the sparse hippocampal address layer
 *   - `assoc_edges`(src_id, dst_id, weight) — the spreading graph (Hebbian)
 *   - `uses`(memory_id, ts) — the ACT-R base-level timestamp list per item
 *
 * Brain mechanisms made durable here:
 *   - ACT-R ACTIVATION: base-level power-law decay over the `uses` table +
 *     spreading over `assoc_edges` + partial-match relevance + importance.
 *   - HIPPOCAMPAL INDEXING: `tags` is the sparse address; spreading seeds from
 *     tag overlap and walks one hop over `assoc_edges`.
 *   - TESTING EFFECT (a use IS a write): `retrieve` and `reinforce` APPEND a row
 *     to `uses`, bump `use_count`/`last_used_at`, and write Hebbian co-retrieval
 *     edges — so the durable store self-tunes over a lifetime.
 *   - EBBINGHAUS: `decay` applies power-law forgetting to `strength` from
 *     `last_used_at`, pruning items below the floor (forgetting is a FEATURE).
 *
 * Design invariants (match the in-memory port):
 *   - DETERMINISTIC: no Math.random; the clock is injected via `now`; the
 *     similarity port is lexical by default or the injected `embed` fn; identical
 *     inputs -> identical output.
 *   - ADDITIVE: matches the node:sqlite patterns of `sqlite.ts` (lazy import,
 *     STRICT DDL, prepared statements, transactions) but is a NEW module that
 *     does not touch `sqlite.ts` or `memory.ts`.
 *   - DEFAULT-OFF: nothing constructs this unless explicitly wired.
 */

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { assertValidBackendItem } from "./brain-memory.js";
import { createId } from "./id.js";
import {
  OMEGA_MEMORY_BACKEND_PROTOCOL,
  type MemoryBackendHit,
  type MemoryBackendItem,
  type MemoryBackendStats,
  type MemoryScoreBreakdown,
  type OmegaMemoryBackend
} from "@omega/memory/machinery";
import { cosineSimilarity } from "@omega/memory/machinery";
import type { JsonObject, MemoryRecord } from "./types.js";

// ---------------------------------------------------------------------------
// node:sqlite shims (same shapes used in sqlite.ts)
// ---------------------------------------------------------------------------

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteModule {
  readonly DatabaseSync: new (databasePath: string, options?: { timeout?: number; defensive?: boolean }) => SqliteDatabase;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** A pluggable text embedder. Sync or async; deterministic; no network assumed. */
export interface SqliteBrainEmbed {
  (text: string): number[] | Promise<number[]>;
}

/** Activation-term weights (match `BrainMemoryWeights` in brain-memory.ts). */
export interface SqliteBrainMemoryWeights {
  /** Weight on the ACT-R base-level (recency*frequency) term. Default 1. */
  readonly wBase?: number;
  /** Weight on the spreading-activation (association-graph) term. Default 1. */
  readonly wSpread?: number;
  /** Weight on the partial-match relevance term. Default 1. */
  readonly wRel?: number;
  /** Weight on the importance (salience) term. Default 0.5. */
  readonly wImp?: number;
}

export interface SqliteBrainMemoryOptions {
  /** Activation-term weights. */
  readonly weights?: SqliteBrainMemoryWeights;
  /**
   * Optional embedder. When present, `relevance` is cosine similarity over the
   * embedding (semantic); when absent, `relevance` is lexical Jaccard overlap.
   * Embeddings are computed once on `store` and persisted in `embedding_json`.
   */
  readonly embed?: SqliteBrainEmbed;
  /**
   * Injected clock (epoch ms). DETERMINISM: defaults to wall-clock only when
   * omitted. Tests inject a controllable clock so base-level decay is exact.
   */
  readonly now?: () => number;
  /**
   * ACT-R base-level decay exponent `d` (power-law, NOT exponential). ~0.5 in the
   * literature. Higher = faster forgetting. Default 0.5.
   */
  readonly decayExponent?: number;
  /**
   * Retrieval threshold `tau`: candidates with activation <= tau are not hits.
   * Default 0 (any positive activation is a hit). Raise to be more selective.
   */
  readonly tau?: number;
  /**
   * Strength floor below which `decay()` prunes an item (Ebbinghaus self-prune).
   * Default 0.05.
   */
  readonly strengthFloor?: number;
  /** SQLite busy timeout in ms. Default 5000. */
  readonly timeoutMs?: number;
  /**
   * Surprise-gated importance — the amygdala-salience seam (mirrors the in-memory
   * `BrainMemoryBackend.surpriseImportance`). When `true` AND a `store` item
   * provides no explicit `importance`, importance is derived from SURPRISE =
   * novelty = `1 − the maximum relevance to any existing memory` (a `−log p(event)`
   * proxy via the same relevance port used for retrieval — lexical, or cosine when
   * an `embed` fn is present). A near-duplicate write is unsurprising → low
   * importance → allowed to decay; a novel / model-violating write is surprising →
   * high importance → seeds higher encoding strength → protected. Default `false`
   * (byte-identical to the flat-0.5 default). No new component — reuses the relevance
   * computation already present here.
   */
  readonly surpriseImportance?: boolean;
}

// ---------------------------------------------------------------------------
// Defaults (match brain-memory.ts)
// ---------------------------------------------------------------------------

const DEFAULT_DECAY_EXPONENT = 0.5;
const DEFAULT_TAU = 0;
const DEFAULT_STRENGTH_FLOOR = 0.05;
const DEFAULT_WEIGHTS: Required<SqliteBrainMemoryWeights> = {
  wBase: 1,
  wSpread: 1,
  wRel: 1,
  wImp: 0.5
};
/** Reinforcement strength bump per confirmed-useful recall (testing effect). */
const REINFORCE_BUMP = 0.25;
/** Multiplicative strength loss per `decay()` step on unreinforced items. */
const DECAY_FACTOR = 0.5;
/** Hebbian edge increment when two items are co-stored or co-retrieved. */
const HEBBIAN_BUMP = 1;
/**
 * Number of most-recently-stored items a fresh `store` wires a Hebbian
 * co-occurrence edge to (the "recently-co-stored" neighbourhood). This is the
 * episodic "what happened around the same time" link, complementary to the
 * tag-overlap co-occurrence links.
 */
const COSTORE_WINDOW = 4;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/g)
    .filter(Boolean);
}

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function round6(n: number): number {
  return Number(n.toFixed(6));
}

/** Lexical Jaccard overlap in [0,1] (the embedding-free relevance default). */
function lexicalSimilarity(query: string, itemText: string): number {
  const q = new Set(tokenize(query));
  const d = new Set(tokenize(itemText));
  if (q.size === 0 || d.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const t of q) {
    if (d.has(t)) {
      intersection += 1;
    }
  }
  const union = q.size + d.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * COLD-INIT RACE HARDENING.
 *
 * When N processes open the SAME fresh DB simultaneously, the first connection's
 * `PRAGMA journal_mode = WAL` switch (and the subsequent schema-create / `BEGIN
 * IMMEDIATE` upgrades) returns `SQLITE_BUSY` ("database is locked", errcode 5)
 * to the others *immediately, bypassing the busy_timeout handler* — so the
 * `timeout:` connection option alone does NOT serialize a concurrent cold init.
 * We therefore wrap the (idempotent) init sequence in a bounded retry-on-lock
 * loop so concurrent cold opens serialize instead of failing. Validated with a
 * shared sqlite brain under 8 concurrent worker_threads (fresh DB, no
 * pre-create): the unwrapped path intermittently produces 1 OPEN-FAIL; the
 * wrapped path produces 0 across many runs.
 */
const COLD_INIT_RETRY_BUDGET_MS = 2_000;

/** Match the lock/busy errors SQLite raises during a concurrent cold init. */
function isSqliteLockError(error: unknown): boolean {
  if (error === null || typeof error !== "object") {
    return false;
  }
  const e = error as { message?: unknown; errstr?: unknown };
  const text = `${typeof e.message === "string" ? e.message : ""} ${typeof e.errstr === "string" ? e.errstr : ""}`;
  return /locked|busy/i.test(text);
}

/**
 * Sleep for `ms` on this thread. `node:sqlite` is SYNCHRONOUS (DatabaseSync), so
 * the back-off *between* synchronous lock-failing execs must not release the
 * event loop, which would interleave more writers. The thread sleeps instead of
 * spinning, so a process that waits for a held file uses no CPU. The waits are
 * small (single-digit to ~70ms) and only occur on the rare cold-init collision.
 */
function sleepSync(ms: number): void {
  // Nothing ever wakes this address, so the wait always lasts its whole time.
  if (ms > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }
}

/**
 * Run `body` (an idempotent init step: WAL switch / `CREATE TABLE IF NOT EXISTS`
 * / counter upsert), retrying on `SQLITE_BUSY`/"database is locked" with a
 * bounded, jittered backoff up to ~2s total, then rethrowing the last error
 * (fail-closed: a non-lock error, or a lock that outlasts the budget, surfaces).
 *
 * DETERMINISM NOTE: the file's "no Math.random" invariant governs retrieval
 * *scoring*, not open-timing. To de-synchronise colliding processes WITHOUT
 * `Math.random`, the backoff jitter is derived from `process.pid` so distinct
 * processes fail at distinct offsets and do not re-collide in lockstep.
 *
 * @internal Exported for tests (the natural cold-init race is scheduler/load
 * dependent and cannot be made deterministic from outside the library; fault-
 * injecting `body` here is the deterministic discriminator for the retry logic).
 * `budgetMs` defaults to the production budget so both real callers are unchanged.
 */
export function runWithColdInitRetry<T>(body: () => T, budgetMs: number = COLD_INIT_RETRY_BUDGET_MS): T {
  const deadline = Date.now() + budgetMs;
  const pid = typeof process !== "undefined" && typeof process.pid === "number" ? process.pid : 1;
  let attempt = 0;
  for (;;) {
    try {
      return body();
    } catch (error) {
      if (!isSqliteLockError(error) || Date.now() >= deadline) {
        throw error;
      }
      const base = 5 + Math.min(50, attempt * 8);
      const jitter = (pid % 7) * 3;
      sleepSync(base + jitter);
      attempt += 1;
    }
  }
}

async function importNodeSqlite(): Promise<SqliteModule> {
  const moduleName = "node:sqlite";
  try {
    return (await import(moduleName)) as unknown as SqliteModule;
  } catch (error) {
    throw new Error(
      `SqliteBrainMemoryBackend requires Node's node:sqlite module. Use Node 22.13+ or the in-memory BrainMemoryBackend instead. Cause: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function openDatabase(databasePath: string, timeoutMs: number): Promise<SqliteDatabase> {
  if (databasePath !== ":memory:") {
    await mkdir(path.dirname(databasePath), { recursive: true });
  }
  const sqlite = await importNodeSqlite();
  const db = new sqlite.DatabaseSync(databasePath, { timeout: timeoutMs, defensive: true });
  db.exec("PRAGMA foreign_keys = ON;");
  if (databasePath !== ":memory:") {
    // The WAL switch is where a concurrent COLD init collides (SQLITE_BUSY,
    // bypassing busy_timeout). Retry-on-lock so N simultaneous cold opens
    // serialize instead of failing. WAL is sticky once set; on a re-open of an
    // already-WAL DB this is a cheap no-op.
    runWithColdInitRetry(() => {
      db.exec("PRAGMA journal_mode = WAL;");
    });
  }
  return withStatementCache(db);
}

function setupBrainMemorySchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      metadata_json TEXT,
      importance REAL NOT NULL,
      strength REAL NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at INTEGER NOT NULL,
      use_count INTEGER NOT NULL,
      embedding_json TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS tags (
      memory_id TEXT NOT NULL,
      tag TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS brain_tags_tag_idx ON tags(tag);
    CREATE INDEX IF NOT EXISTS brain_tags_memory_idx ON tags(memory_id);
    CREATE TABLE IF NOT EXISTS assoc_edges (
      src_id TEXT NOT NULL,
      dst_id TEXT NOT NULL,
      weight REAL NOT NULL,
      PRIMARY KEY (src_id, dst_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS brain_assoc_src_idx ON assoc_edges(src_id);
    CREATE INDEX IF NOT EXISTS brain_assoc_dst_idx ON assoc_edges(dst_id);
    CREATE TABLE IF NOT EXISTS uses (
      memory_id TEXT NOT NULL,
      ts INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS brain_uses_memory_idx ON uses(memory_id);
    CREATE TABLE IF NOT EXISTS brain_meta (
      key TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    ) STRICT;
  `);
}

function asRow(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("SQLite row must be an object.");
  }
  return value as Record<string, unknown>;
}

function stringColumn(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string") {
    throw new Error(`SQLite column ${key} must be a string.`);
  }
  return value;
}

function numberColumn(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  if (typeof value !== "number") {
    throw new Error(`SQLite column ${key} must be a number.`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// The durable, DB-backed activation backend
// ---------------------------------------------------------------------------

interface MemoryRow {
  readonly id: string;
  readonly content: string;
  readonly metadata: JsonObject | undefined;
  readonly importance: number;
  readonly strength: number;
  readonly createdAt: string;
  readonly lastUsedAt: number;
  readonly useCount: number;
  readonly embedding: number[] | undefined;
}

export class SqliteBrainMemoryBackend implements OmegaMemoryBackend {
  readonly backend = "sqlite-brain";

  private inTransaction = false;

  private readonly weights: Required<SqliteBrainMemoryWeights>;
  private readonly embed: SqliteBrainEmbed | undefined;
  private readonly clock: () => number;
  private readonly decayExponent: number;
  private readonly tau: number;
  private readonly strengthFloor: number;
  private readonly surpriseImportance: boolean;

  private constructor(private readonly db: SqliteDatabase, options: SqliteBrainMemoryOptions) {
    this.weights = {
      ...DEFAULT_WEIGHTS,
      ...stripUndefined(options.weights)
    };
    this.embed = options.embed;
    this.clock = options.now ?? (() => Date.now());
    this.decayExponent = options.decayExponent ?? DEFAULT_DECAY_EXPONENT;
    this.tau = options.tau ?? DEFAULT_TAU;
    this.strengthFloor = options.strengthFloor ?? DEFAULT_STRENGTH_FLOOR;
    this.surpriseImportance = options.surpriseImportance ?? false;
  }

  /** Open (and lazily migrate) a durable activation store. `:memory:` is allowed for tests. */
  static async open(databasePath: string, options: SqliteBrainMemoryOptions = {}): Promise<SqliteBrainMemoryBackend> {
    const db = await openDatabase(databasePath, options.timeoutMs ?? 5_000);
    // Schema-create + counter-seed are the rest of the cold-init sequence that can
    // collide under concurrent fresh opens (CREATE TABLE / BEGIN IMMEDIATE
    // upgrade). Both are idempotent (IF NOT EXISTS / ON CONFLICT DO NOTHING), so
    // the whole sequence is safe to retry-on-lock. Together with the WAL retry in
    // openDatabase this removes the pre-create dependency: N cold opens serialize.
    runWithColdInitRetry(() => {
      setupBrainMemorySchema(db);
    });
    const backend = new SqliteBrainMemoryBackend(db, options);
    runWithColdInitRetry(() => {
      backend.ensureCounters();
    });
    return backend;
  }

  close(): void {
    this.db.close();
  }

  // --- store --------------------------------------------------------------

  async store(item: MemoryBackendItem): Promise<MemoryRecord> {
    assertValidBackendItem(item);
    const nowMs = this.clock();
    const createdAt = item.createdAt ?? new Date(nowMs).toISOString();
    const id = item.id ?? createId("mem");
    const tags = item.tags ? [...item.tags] : [];

    const embedding = this.embed ? await Promise.resolve(this.embed([item.content, ...tags].join(" "))) : undefined;

    // Importance: caller-supplied wins; else surprise-gated novelty when enabled
    // (amygdala-salience seam); else the flat 0.5 default (byte-identical when
    // surpriseImportance is off). Surprise = 1 − max relevance to any existing
    // memory, computed over the SAME relevance port used at retrieval time (cosine
    // when embeddings are present, else lexical Jaccard).
    const importance =
      item.importance ?? (this.surpriseImportance ? this.surpriseFor(item.content, embedding) : 0.5);
    // Importance (amygdala tagging) seeds encoding strength: salient items start
    // higher, so they survive more decay rounds before pruning.
    const strength = clamp01(0.5 + importance * 0.5);

    const record: MemoryRecord = {
      id,
      kind: "episodic",
      scope: "agent",
      content: item.content,
      tags,
      importance,
      createdAt,
      updatedAt: createdAt,
      ...(item.metadata !== undefined ? { metadata: item.metadata } : {})
    };

    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO memories (
            id, content, metadata_json, importance, strength, created_at, last_used_at, use_count, embedding_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          item.content,
          item.metadata === undefined ? null : JSON.stringify(item.metadata),
          importance,
          strength,
          createdAt,
          nowMs,
          1,
          embedding === undefined ? null : JSON.stringify(embedding)
        );

      const tagSet = new Set(tags.map((t) => t.toLowerCase()));
      const insertTag = this.db.prepare("INSERT INTO tags (memory_id, tag) VALUES (?, ?)");
      for (const tag of tagSet) {
        insertTag.run(id, tag);
      }

      // First use-event = the write itself (encoding is a retrieval-able event).
      this.db.prepare("INSERT INTO uses (memory_id, ts) VALUES (?, ?)").run(id, nowMs);

      // Hebbian co-occurrence: wire an edge to every existing item sharing a tag
      // (the hippocampal sparse-address overlap) ...
      const peers = new Set<string>();
      if (tagSet.size > 0) {
        const placeholders = [...tagSet].map(() => "?").join(", ");
        const rows = this.db
          .prepare(`SELECT DISTINCT memory_id FROM tags WHERE tag IN (${placeholders}) AND memory_id != ?`)
          .all(...tagSet, id);
        for (const row of rows) {
          peers.add(stringColumn(asRow(row), "memory_id"));
        }
      }
      // ... AND to the most-recently-stored items (episodic "same time" link), so
      // associative completion works even with no shared tag.
      const recent = this.db
        .prepare("SELECT id FROM memories WHERE id != ? ORDER BY last_used_at DESC, id DESC LIMIT ?")
        .all(id, COSTORE_WINDOW);
      for (const row of recent) {
        peers.add(stringColumn(asRow(row), "id"));
      }
      for (const peer of peers) {
        this.associateInTx(id, peer, HEBBIAN_BUMP);
      }

      this.bumpCounter("total_writes", 1);
    });

    return record;
  }

  /**
   * Declare an explicit, bidirectional, additive association edge. The
   * load-bearing link that powers multi-hop pattern completion when lexical/dense
   * overlap is absent. Returns false if either id is unknown.
   */
  async associate(idA: string, idB: string, weight = HEBBIAN_BUMP): Promise<boolean> {
    if (idA === idB) return false;
    if (!this.exists(idA) || !this.exists(idB)) {
      return false;
    }
    this.transaction(() => {
      this.associateInTx(idA, idB, weight);
    });
    return true;
  }

  private associateInTx(idA: string, idB: string, weight: number): void {
    if (idA === idB) return;
    const upsert = this.db.prepare(
      `INSERT INTO assoc_edges (src_id, dst_id, weight) VALUES (?, ?, ?)
       ON CONFLICT(src_id, dst_id) DO UPDATE SET weight = weight + excluded.weight`
    );
    upsert.run(idA, idB, weight);
    upsert.run(idB, idA, weight);
  }

  // --- retrieve -----------------------------------------------------------

  async retrieve(query: string, k: number): Promise<MemoryBackendHit[]> {
    if (k <= 0 || this.liveCount() === 0) {
      return [];
    }
    const nowMs = this.clock();
    const queryEmbedding = this.embed ? await Promise.resolve(this.embed(query)) : undefined;

    const rows = this.allMemoryRows();
    const queryTerms = new Set(tokenize(query));

    // Spreading-activation sources: items whose sparse address (tags) overlaps the
    // query terms. Fan-based attenuation: a term linking to many items spreads less.
    const sources = new Map<string, number>(); // sourceId -> attention weight W_j
    if (queryTerms.size > 0) {
      const placeholders = [...queryTerms].map(() => "?").join(", ");
      const tagRows = this.db
        .prepare(`SELECT tag, memory_id FROM tags WHERE tag IN (${placeholders})`)
        .all(...queryTerms);
      const byTag = new Map<string, string[]>();
      for (const raw of tagRows) {
        const row = asRow(raw);
        const tag = stringColumn(row, "tag");
        const memoryId = stringColumn(row, "memory_id");
        const list = byTag.get(tag);
        if (list === undefined) byTag.set(tag, [memoryId]);
        else list.push(memoryId);
      }
      for (const ids of byTag.values()) {
        const fan = ids.length;
        const wj = 1 / (1 + Math.log(1 + fan));
        for (const sid of ids) {
          sources.set(sid, Math.max(sources.get(sid) ?? 0, wj));
        }
      }
    }

    // Edge lookups for the one-hop spread. Cache outgoing fan per source.
    const fanCache = new Map<string, number>();
    const edgeWeight = (candidateId: string, sourceId: string): number => {
      const row = cachedStatement(
        this.db, "SELECT weight FROM assoc_edges WHERE src_id = ? AND dst_id = ?"
      ).get(candidateId, sourceId);
      if (row === undefined || row === null) return 0;
      return numberColumn(asRow(row), "weight");
    };
    const fanOf = (sourceId: string): number => {
      const cached = fanCache.get(sourceId);
      if (cached !== undefined) return cached;
      const row = this.db.prepare("SELECT COUNT(*) AS n FROM assoc_edges WHERE src_id = ?").get(sourceId);
      const fan = row === undefined || row === null ? 1 : numberColumn(asRow(row), "n");
      const value = fan <= 0 ? 1 : fan;
      fanCache.set(sourceId, value);
      return value;
    };

    const out: MemoryBackendHit[] = [];
    for (const row of rows) {
      const baseLevel = this.baseLevel(row.id, nowMs);
      const spreading = this.spreading(row.id, sources, edgeWeight, fanOf);
      const relevance = this.relevance(query, queryEmbedding, row);
      const importance = row.importance;

      const composite =
        this.weights.wBase * baseLevel +
        this.weights.wSpread * spreading +
        this.weights.wRel * relevance +
        this.weights.wImp * importance;

      // Strength gates the activation (Ebbinghaus / stigmergic evaporation).
      const score = composite * row.strength;
      if (score <= this.tau) {
        continue; // THRESHOLD-GATE at tau.
      }

      const breakdown: MemoryScoreBreakdown = {
        baseLevel: round6(this.weights.wBase * baseLevel),
        spreading: round6(this.weights.wSpread * spreading),
        partialMatch: round6(this.weights.wRel * relevance),
        importance: round6(this.weights.wImp * importance),
        strength: round6(row.strength)
      };
      out.push({
        id: row.id,
        content: row.content,
        tags: this.tagsFor(row.id),
        importance: row.importance,
        score,
        breakdown,
        ...(row.metadata !== undefined ? { metadata: row.metadata } : {})
      });
    }

    out.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; // deterministic tiebreak
    });
    const hits = out.slice(0, k);

    // RETRIEVAL IS A WRITE-BACK (testing effect): record a use on every returned
    // item AND Hebbian-strengthen co-retrieved pairs so future spreading surfaces
    // this neighbourhood more readily.
    if (hits.length > 0) {
      this.transaction(() => {
        const recordUse = this.db.prepare("INSERT INTO uses (memory_id, ts) VALUES (?, ?)");
        const bumpUse = this.db.prepare(
          "UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?"
        );
        for (const hit of hits) {
          recordUse.run(hit.id, nowMs);
          bumpUse.run(nowMs, hit.id);
        }
        for (let i = 0; i < hits.length; i += 1) {
          for (let j = i + 1; j < hits.length; j += 1) {
            this.associateInTx(hits[i]!.id, hits[j]!.id, HEBBIAN_BUMP);
          }
        }
        this.bumpCounter("total_reinforcements", hits.length);
      });
    }

    return hits;
  }

  /**
   * ACT-R base-level: B_i = ln(Σ_k (Δt_k)^-d), power-law (NOT exponential) decay
   * over every use-event in the `uses` table, logistic-squashed to [0,1) so it
   * combines cleanly with the other [0,1] terms. Many recent uses -> high; one old
   * use -> low.
   */
  private baseLevel(id: string, nowMs: number): number {
    const rows = cachedStatement(this.db, "SELECT ts FROM uses WHERE memory_id = ?").all(id);
    let sum = 0;
    for (const raw of rows) {
      const ts = numberColumn(asRow(raw), "ts");
      const ageMs = Math.max(1, nowMs - ts);
      sum += Math.pow(ageMs, -this.decayExponent);
    }
    if (sum <= 0) {
      return 0;
    }
    const b = Math.log(sum);
    return 1 / (1 + Math.exp(-b));
  }

  /**
   * Spreading activation: Σ_j W_j * S_ji over query-seeded source items j that are
   * associatively linked to candidate i. S_ji is fan-attenuated. The associative,
   * NON-similarity signal — surfaces items connected to what's active even with
   * zero text overlap (pattern completion).
   */
  private spreading(
    candidateId: string,
    sources: ReadonlyMap<string, number>,
    edgeWeight: (candidateId: string, sourceId: string) => number,
    fanOf: (sourceId: string) => number
  ): number {
    if (sources.size === 0) {
      return 0;
    }
    let total = 0;
    // Direct seeding: the candidate's own tags matched the query.
    const selfWeight = sources.get(candidateId);
    if (selfWeight !== undefined) {
      total += selfWeight;
    }
    // One-hop spread along association edges from each source into this candidate.
    for (const [sourceId, wj] of sources) {
      if (sourceId === candidateId) continue;
      const edge = edgeWeight(candidateId, sourceId);
      if (edge <= 0) continue;
      const fan = fanOf(sourceId);
      const sji = edge / (1 + Math.log(1 + fan));
      total += wj * sji;
    }
    return total <= 0 ? 0 : total / (1 + total);
  }

  /** Partial-match relevance: cosine over the stored embedding if present, else lexical Jaccard. */
  private relevance(query: string, queryEmbedding: number[] | undefined, row: MemoryRow): number {
    if (queryEmbedding !== undefined && row.embedding !== undefined) {
      const sim = cosineSimilarity(queryEmbedding, row.embedding);
      return sim > 0 ? sim : 0;
    }
    return lexicalSimilarity(query, row.content + " " + this.tagsFor(row.id).join(" "));
  }

  /**
   * Surprise-gated novelty (the amygdala-salience seam): `1 − max relevance to any
   * existing memory`, over the SAME relevance port used at retrieval time. No
   * existing memory ⇒ maximal surprise (1). `contentEmbedding` is the already-
   * computed embedding of the new content (reused so we never embed twice). Only
   * consulted from `store` when `surpriseImportance` is on and no explicit
   * importance was supplied. Deterministic.
   */
  private surpriseFor(content: string, contentEmbedding: number[] | undefined): number {
    let nearest = 0;
    for (const row of this.allMemoryRows()) {
      const sim = this.relevance(content, contentEmbedding, row);
      if (sim > nearest) nearest = sim;
    }
    return clamp01(1 - nearest);
  }

  // --- reinforce / forget / decay ----------------------------------------

  async reinforce(id: string): Promise<boolean> {
    if (!this.exists(id)) {
      return false;
    }
    const nowMs = this.clock();
    this.transaction(() => {
      // Testing effect / spaced repetition: append a use-event (raises base-level)
      // and bump strength toward permanence (bends the decay curve).
      const row = asRow(this.db.prepare("SELECT strength FROM memories WHERE id = ?").get(id));
      const strength = clamp01(numberColumn(row, "strength") + REINFORCE_BUMP);
      this.db.prepare("INSERT INTO uses (memory_id, ts) VALUES (?, ?)").run(id, nowMs);
      this.db
        .prepare("UPDATE memories SET strength = ?, use_count = use_count + 1, last_used_at = ? WHERE id = ?")
        .run(strength, nowMs, id);
      this.bumpCounter("total_reinforcements", 1);
    });
    return true;
  }

  /**
   * Forget (hard-prune) an item or every item matching a predicate. Tears down its
   * tags, association edges, and use-log so spreading stays clean. Returns false
   * if nothing was removed.
   */
  async forget(target: string | ((record: MemoryRecord) => boolean)): Promise<boolean> {
    if (typeof target === "string") {
      if (!this.exists(target)) {
        return false;
      }
      this.transaction(() => {
        this.removeInTx(target);
        this.bumpCounter("total_forgotten", 1);
      });
      return true;
    }
    const ids: string[] = [];
    for (const row of this.allMemoryRows()) {
      if (target(this.rowToRecord(row))) {
        ids.push(row.id);
      }
    }
    if (ids.length === 0) {
      return false;
    }
    this.transaction(() => {
      for (const id of ids) {
        this.removeInTx(id);
      }
      this.bumpCounter("total_forgotten", ids.length);
    });
    return true;
  }

  /**
   * Ebbinghaus / stigmergic-evaporation decay: every item loses a fraction of
   * strength; any item below the floor is pruned (forgetting is a FEATURE).
   * Importance-seeded and recently-used items survive longer. Returns ids pruned.
   *
   * When `elapsedMs` is supplied, decay is power-law scaled by how long each item
   * has been idle since `last_used_at`; otherwise a single flat `DECAY_FACTOR`
   * step is applied (matching the in-memory port's default).
   */
  async decay(elapsedMs?: number): Promise<string[]> {
    const nowMs = this.clock();
    const pruned: string[] = [];
    this.transaction(() => {
      const rows = this.allMemoryRows();
      const update = this.db.prepare("UPDATE memories SET strength = ? WHERE id = ?");
      for (const row of rows) {
        let nextStrength: number;
        if (elapsedMs !== undefined) {
          // Power-law forgetting curve over idle time: longer idle -> more loss.
          const idleMs = Math.max(1, (nowMs - row.lastUsedAt) + Math.max(0, elapsedMs));
          const retention = Math.pow(idleMs, -this.decayExponent);
          nextStrength = clamp01(row.strength * (DECAY_FACTOR + (1 - DECAY_FACTOR) * retention));
        } else {
          nextStrength = row.strength * DECAY_FACTOR;
        }
        if (nextStrength < this.strengthFloor) {
          this.removeInTx(row.id);
          pruned.push(row.id);
        } else {
          update.run(nextStrength, row.id);
        }
      }
      if (pruned.length > 0) {
        this.bumpCounter("total_forgotten", pruned.length);
      }
    });
    return pruned;
  }

  private removeInTx(id: string): void {
    this.db.prepare("DELETE FROM tags WHERE memory_id = ?").run(id);
    this.db.prepare("DELETE FROM uses WHERE memory_id = ?").run(id);
    this.db.prepare("DELETE FROM assoc_edges WHERE src_id = ? OR dst_id = ?").run(id, id);
    this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
  }

  // --- stats --------------------------------------------------------------

  async stats(): Promise<MemoryBackendStats> {
    const aggRow = asRow(
      this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(strength), 0) AS s FROM memories").get()
    );
    const count = numberColumn(aggRow, "n");
    const strengthSum = numberColumn(aggRow, "s");
    return {
      protocol: OMEGA_MEMORY_BACKEND_PROTOCOL,
      backend: this.backend,
      count,
      totalWrites: this.counter("total_writes"),
      totalReinforcements: this.counter("total_reinforcements"),
      totalForgotten: this.counter("total_forgotten"),
      meanStrength: count === 0 ? 0 : strengthSum / count
    };
  }

  /**
   * Read-only snapshot of the full live population as `MemoryRecord`s (the typed
   * shape `reconcileMemory` / consolidation consume — carries kind/scope/tags/
   * importance/createdAt/updatedAt). ADDITIVE and side-effect-free: unlike
   * `retrieve`, this records NO use-event and writes NO Hebbian edges, so it is
   * safe to call from the offline consolidation / rest-cycle step. Deterministic
   * (rows ordered by creation time, with equal timestamps in insertion order).
   */
  async allRecords(): Promise<MemoryRecord[]> {
    return this.allMemoryRows().map((row) => this.rowToRecord(row));
  }

  // --- internals ----------------------------------------------------------

  private exists(id: string): boolean {
    const row = this.db.prepare("SELECT 1 AS x FROM memories WHERE id = ?").get(id);
    return row !== undefined && row !== null;
  }

  private liveCount(): number {
    const row = asRow(this.db.prepare("SELECT COUNT(*) AS n FROM memories").get());
    return numberColumn(row, "n");
  }

  private allMemoryRows(): MemoryRow[] {
    const rows = this.db.prepare("SELECT * FROM memories ORDER BY created_at ASC, rowid ASC").all();
    return rows.map((raw) => this.parseMemoryRow(asRow(raw)));
  }

  private parseMemoryRow(row: Record<string, unknown>): MemoryRow {
    const metadataRaw = row["metadata_json"];
    const embeddingRaw = row["embedding_json"];
    return {
      id: stringColumn(row, "id"),
      content: stringColumn(row, "content"),
      metadata: typeof metadataRaw === "string" ? (JSON.parse(metadataRaw) as JsonObject) : undefined,
      importance: numberColumn(row, "importance"),
      strength: numberColumn(row, "strength"),
      createdAt: stringColumn(row, "created_at"),
      lastUsedAt: numberColumn(row, "last_used_at"),
      useCount: numberColumn(row, "use_count"),
      embedding: typeof embeddingRaw === "string" ? (JSON.parse(embeddingRaw) as number[]) : undefined
    };
  }

  private rowToRecord(row: MemoryRow): MemoryRecord {
    return {
      id: row.id,
      kind: "episodic",
      scope: "agent",
      content: row.content,
      tags: this.tagsFor(row.id),
      importance: row.importance,
      createdAt: row.createdAt,
      updatedAt: row.createdAt,
      ...(row.metadata !== undefined ? { metadata: row.metadata } : {})
    };
  }

  private tagsFor(id: string): string[] {
    const rows = cachedStatement(this.db, "SELECT tag FROM tags WHERE memory_id = ? ORDER BY tag ASC").all(id);
    return rows.map((raw) => stringColumn(asRow(raw), "tag"));
  }

  private ensureCounters(): void {
    this.transaction(() => {
      const insert = this.db.prepare(
        "INSERT INTO brain_meta (key, value) VALUES (?, 0) ON CONFLICT(key) DO NOTHING"
      );
      insert.run("total_writes");
      insert.run("total_reinforcements");
      insert.run("total_forgotten");
    });
  }

  private counter(key: string): number {
    const row = this.db.prepare("SELECT value FROM brain_meta WHERE key = ?").get(key);
    return row === undefined || row === null ? 0 : numberColumn(asRow(row), "value");
  }

  private bumpCounter(key: string, by: number): void {
    this.db
      .prepare("INSERT INTO brain_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = value + ?")
      .run(key, by, by);
  }

  private transaction<T>(body: () => T): T {
    if (this.inTransaction) {
      return body();
    }
    this.db.exec("BEGIN IMMEDIATE;");
    this.inTransaction = true;
    try {
      const result = body();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }
}

function stripUndefined<T extends object>(obj: T | undefined): Partial<T> {
  if (obj === undefined) {
    return {};
  }
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Prepared-statement reuse for the per-row retrieve queries
// ---------------------------------------------------------------------------

// Declared last so the lines above keep their numbers (docs cite them).

/**
 * Statements reused per open handle, keyed by SQL text. `retrieve` scores every
 * live row and asks the same three questions per row (its uses, an edge weight,
 * its tags); preparing each statement once per handle instead of once per row is
 * the whole saving. Only fixed SQL goes here: the `IN (...)` lists vary per query.
 */
const statementCaches = new WeakMap<SqliteDatabase, Map<string, SqliteStatement>>();

/** A lone transaction-control statement leaves the schema alone, so it keeps the cache. */
const TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK|END|SAVEPOINT|RELEASE)\b[^;]*;?\s*$/i;

/**
 * Wrap a freshly opened handle so its cached statements never outlive it or its
 * schema. `close()` drops them before closing, so nothing can run a finalized
 * statement. Any `exec()` other than transaction control (schema setup, a
 * migration, a PRAGMA) drops them as well. SQLite already re-prepares a
 * statement after a schema change; dropping keeps that explicit.
 */
function withStatementCache(raw: SqliteDatabase): SqliteDatabase {
  const handle: SqliteDatabase = {
    exec(sql: string): void {
      if (!TRANSACTION_CONTROL.test(sql)) {
        statementCaches.delete(handle);
      }
      raw.exec(sql);
    },
    prepare(sql: string): SqliteStatement {
      return raw.prepare(sql);
    },
    close(): void {
      statementCaches.delete(handle);
      raw.close();
    }
  };
  return handle;
}

/**
 * The cached statement for `sql` on `db`, prepared on first use. After `close()`
 * the cache is gone, so this prepares again and fails exactly as before.
 */
function cachedStatement(db: SqliteDatabase, sql: string): SqliteStatement {
  const cache = statementCaches.get(db);
  const cached = cache?.get(sql);
  if (cached !== undefined) {
    return cached;
  }
  const statement = db.prepare(sql);
  if (cache === undefined) {
    statementCaches.set(db, new Map([[sql, statement]]));
  } else {
    cache.set(sql, statement);
  }
  return statement;
}
