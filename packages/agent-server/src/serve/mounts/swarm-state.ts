// The hub's own durable state, in SQLite beside its queue: the result of every settled member (so the queue can forget
// settled work), the operator's holds, pauses, steer notes and receipts, the transcript index and the swarm tokens.
// Every read goes to the database, so a restarted hub, or a second server on the same file, sees the same state.

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { ArtifactFS, WorkQueueItem } from "@omega/core";

type ArtifactRef = Awaited<ReturnType<ArtifactFS["put"]>>;

type SqlValue = string | number | null;

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: SqlValue[]): { readonly changes: number | bigint };
    get(...params: SqlValue[]): Record<string, unknown> | undefined;
    all(...params: SqlValue[]): Record<string, unknown>[];
  };
  close(): void;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS omega_swarm_results (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    swarm_id   TEXT NOT NULL,
    task_key   TEXT NOT NULL,
    item_id    TEXT NOT NULL UNIQUE,
    node_id    TEXT NOT NULL,
    subtask_id TEXT NOT NULL,
    squad      TEXT NOT NULL,
    state      TEXT NOT NULL,
    at         INTEGER NOT NULL,
    on_board   INTEGER NOT NULL,
    item_json  TEXT NOT NULL,
    UNIQUE (swarm_id, task_key)
  );
  CREATE INDEX IF NOT EXISTS omega_swarm_results_by_seq ON omega_swarm_results (swarm_id, seq);
  CREATE INDEX IF NOT EXISTS omega_swarm_results_unboarded ON omega_swarm_results (seq) WHERE on_board = 0;
  CREATE TABLE IF NOT EXISTS omega_swarm_parked (
    swarm_id TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
    PRIMARY KEY (swarm_id, kind, target)
  );
  CREATE TABLE IF NOT EXISTS omega_swarm_steer (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    swarm_id TEXT NOT NULL, task_key TEXT NOT NULL, actor TEXT NOT NULL, note TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS omega_swarm_steer_by_task ON omega_swarm_steer (swarm_id, task_key, id);
  CREATE TABLE IF NOT EXISTS omega_swarm_receipts (
    swarm_id TEXT NOT NULL, seq INTEGER NOT NULL, receipt_json TEXT NOT NULL, events_json TEXT NOT NULL,
    PRIMARY KEY (swarm_id, seq)
  );
  CREATE TABLE IF NOT EXISTS omega_swarm_transcripts (
    swarm_id TEXT NOT NULL, artifact_id TEXT NOT NULL, ref_json TEXT NOT NULL,
    PRIMARY KEY (swarm_id, artifact_id)
  );
  CREATE TABLE IF NOT EXISTS omega_swarm_tokens (swarm_id TEXT PRIMARY KEY, digest TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS omega_swarm_tokens_by_digest ON omega_swarm_tokens (digest);
`;

/** One SQLite connection with cached statements. Without a path it is private to this process. */
export class SwarmDatabase {
  private readonly db: SqliteDatabase;
  private closed = false;
  private readonly statements = new Map<string, ReturnType<SqliteDatabase["prepare"]>>();

  constructor(databasePath = ":memory:") {
    if (databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true });
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
      readonly DatabaseSync: new (path: string, options?: { timeout?: number }) => SqliteDatabase;
    };
    this.db = new DatabaseSync(databasePath, { timeout: 5_000 });
    // The queue syncs every transition to the same file, and a sync covers all writes before it. What this connection
    // writes is therefore never lost ahead of the transition that follows it, and never waits for the disk itself.
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec(SCHEMA);
  }

  private statement(sql: string): ReturnType<SqliteDatabase["prepare"]> {
    const known = this.statements.get(sql);
    if (known !== undefined) return known;
    const statement = this.db.prepare(sql);
    this.statements.set(sql, statement);
    return statement;
  }

  run(sql: string, ...params: SqlValue[]): number {
    return Number(this.statement(sql).run(...params).changes);
  }

  get(sql: string, ...params: SqlValue[]): Record<string, unknown> | undefined {
    return this.statement(sql).get(...params);
  }

  all(sql: string, ...params: SqlValue[]): Record<string, unknown>[] {
    return this.statement(sql).all(...params);
  }

  /** Everything `work` writes is stored together or not at all; `synced` also waits until it survives a power cut. */
  transaction<T>(work: () => T, synced = false): T {
    if (synced) this.db.exec("PRAGMA synchronous = FULL");
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const out = work();
        this.db.exec("COMMIT");
        return out;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      if (synced) this.db.exec("PRAGMA synchronous = NORMAL");
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/** A settled member as the hub keeps it after the queue forgot it. `sequence` only ever grows, across restarts too. */
export interface SwarmSettledItem {
  readonly sequence: number;
  readonly at: number;
  readonly item: WorkQueueItem;
}

/** Where a settled item belongs: the columns a control or a board row finds it by. */
export interface SwarmSettledPlace {
  readonly swarmId: string;
  readonly nodeId: string;
  readonly subtaskId: string;
  readonly squad: string;
}

const settledOf = (row: Record<string, unknown>): SwarmSettledItem => ({
  sequence: Number(row.seq),
  at: Number(row.at),
  item: JSON.parse(String(row.item_json)) as WorkQueueItem,
});

/** One row per member: its latest settled attempt. A member that runs again gives its old row up. */
export class SwarmResultStore {
  constructor(private readonly db: SwarmDatabase) {}

  /** Keep a settled item; undefined when it is already kept. */
  add(
    place: SwarmSettledPlace,
    item: WorkQueueItem,
    at: number,
    onBoard: boolean,
  ): SwarmSettledItem | undefined {
    return this.db.transaction(() => {
      if (this.has(item.id)) return undefined;
      this.forget(place.swarmId, item.idempotencyKey);
      this.db.run(
        `INSERT INTO omega_swarm_results
           (swarm_id, task_key, item_id, node_id, subtask_id, squad, state, at, on_board, item_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        place.swarmId,
        item.idempotencyKey,
        item.id,
        place.nodeId,
        place.subtaskId,
        place.squad,
        item.state,
        at,
        onBoard ? 1 : 0,
        JSON.stringify(item),
      );
      const row = this.db.get("SELECT last_insert_rowid() AS seq");
      return { sequence: Number(row?.seq), at, item };
    });
  }

  has(itemId: string): boolean {
    return (
      this.db.get("SELECT 1 AS found FROM omega_swarm_results WHERE item_id = ?", itemId) !==
      undefined
    );
  }

  forget(swarmId: string, taskKey: string): void {
    this.db.run(
      "DELETE FROM omega_swarm_results WHERE swarm_id = ? AND task_key = ?",
      swarmId,
      taskKey,
    );
  }

  done(swarmId: string, taskKey: string): SwarmSettledItem | undefined {
    const row = this.db.get(
      "SELECT * FROM omega_swarm_results WHERE swarm_id = ? AND task_key = ? AND state = 'done'",
      swarmId,
      taskKey,
    );
    return row === undefined ? undefined : settledOf(row);
  }

  after(swarmId: string, sequence: number): readonly SwarmSettledItem[] {
    return this.db
      .all(
        "SELECT * FROM omega_swarm_results WHERE swarm_id = ? AND seq > ? ORDER BY seq",
        swarmId,
        sequence,
      )
      .map(settledOf);
  }

  /** The settled members a control names: a squad, or a member by key, item id, `node/subtask` or subtask id. */
  find(
    swarmId: string,
    scope: "member" | "squad",
    target: string,
    nodeId?: string,
  ): readonly SwarmSettledItem[] {
    const rows =
      scope === "squad"
        ? this.db.all(
            "SELECT * FROM omega_swarm_results WHERE swarm_id = ? AND squad = ? ORDER BY seq",
            swarmId,
            target,
          )
        : this.db.all(
            `SELECT * FROM omega_swarm_results WHERE swarm_id = ?
               AND (? IN (task_key, item_id, node_id || '/' || subtask_id)
                 OR (subtask_id = ? AND node_id = COALESCE(?, node_id)))
             ORDER BY seq`,
            swarmId,
            target,
            target,
            nodeId ?? null,
          );
    return rows.map(settledOf);
  }

  /** Settled members whose board row is not written yet. */
  unboarded(): readonly SwarmSettledItem[] {
    return this.db
      .all("SELECT * FROM omega_swarm_results WHERE on_board = 0 ORDER BY seq LIMIT 1000")
      .map(settledOf);
  }

  boarded(sequence: number): void {
    this.db.run("UPDATE omega_swarm_results SET on_board = 1 WHERE seq = ?", sequence);
  }

  addTranscript(swarmId: string, ref: ArtifactRef): void {
    this.db.run(
      "INSERT OR REPLACE INTO omega_swarm_transcripts (swarm_id, artifact_id, ref_json) VALUES (?, ?, ?)",
      swarmId,
      ref.id,
      JSON.stringify(ref),
    );
  }

  transcript(swarmId: string, artifactId: string): ArtifactRef | undefined {
    const row = this.db.get(
      "SELECT ref_json FROM omega_swarm_transcripts WHERE swarm_id = ? AND artifact_id = ?",
      swarmId,
      artifactId,
    );
    return row === undefined ? undefined : (JSON.parse(String(row.ref_json)) as ArtifactRef);
  }

  setToken(swarmId: string, digest: string): void {
    this.db.run(
      "INSERT OR REPLACE INTO omega_swarm_tokens (swarm_id, digest) VALUES (?, ?)",
      swarmId,
      digest,
    );
  }

  /** Whether any swarm has this token: enough to read a request body, never enough to act on a swarm. */
  hasToken(digest: string): boolean {
    return (
      this.db.get("SELECT 1 AS found FROM omega_swarm_tokens WHERE digest = ? LIMIT 1", digest) !==
      undefined
    );
  }
}
