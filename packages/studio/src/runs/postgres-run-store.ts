// The Postgres run store (A7 slices a1 and b): the run index, run claims, run event log and runtime leases of runs/run-store.ts,
// the threads, idempotency and write keys and run notices of runs/run-store-records.ts, and the runs' tracing projects,
// The Postgres run store: the run index, run claims, run event log and runtime leases of runs/run-store.ts,
// and the threads, idempotency and write keys and run notices of runs/run-store-records.ts,
// on one Postgres schema shared by every replica, so a run claimed, fenced or recovered through one replica is seen the
// same by all. Lease liveness is always on: a legacy owner's run is recovered when its incarnation's lease ended, never
// while it runs (runs/runtime-leases.ts).
//
// A run store URL opens it: `omega serve --run-store-url` (or its environment variable) reaches createPostgresStudioRunStore
// through runs/run-store-url.ts, beside core's run records; datasets and the rest stay on the local file. The attempt
// recorder writes through this store's own promises, which core's runner awaits as its event hook
// (runs/async-checkpoint-persistence.ts). The package exports it only from its testing entry.

import { postgresAskedRuns, type StudioAskedRunStore } from "./asked-run-store.js";
import { revisionOverlapEnabled } from "../store/revision-work.js";
import { barrierPool, openPostgresPool, postgresAdmin, postgresSchemaName, type PostgresContentBarrier, type PostgresPool } from "./postgres-connection.js";
import { PostgresStudioCronStore, type PostgresStudioCronOptions } from "./postgres-crons.js";
import { PostgresStudioChatStarts } from "./postgres-run-chat-starts.js";
import { PostgresStudioInterruptStore } from "./postgres-interrupts.js";
import { PostgresStudioRunDeletion } from "./postgres-run-delete.js";
import { PostgresStudioRunEventStore } from "./postgres-run-events.js";
import { PostgresStudioRunPolicyStore } from "./postgres-run-policies.js";
import { PostgresStudioRunEvaluations } from "./postgres-run-evaluations.js";
import { PostgresStudioRunRetention } from "./postgres-run-retention.js";
import { PostgresStudioRunIndexStore } from "./postgres-run-index.js";
import { PostgresStudioIdempotencyKeys, PostgresStudioWriteKeyStore } from "./postgres-run-keys.js";
import { PostgresStudioForkStore, PostgresStudioRunGraphStore, PostgresStudioRunLineageStore } from "./postgres-run-lineage.js";
import { PostgresStudioRunNoticeStore } from "./postgres-run-notices.js";
import { PostgresStudioRunProjectMap } from "./postgres-run-projects.js";
import { PostgresStudioThreadsStore } from "./postgres-run-threads.js";
import { PostgresStudioDatasets } from "../datasets/postgres-store.js";
import { migratePostgresRunStore } from "./postgres-schema.js";
import type { StudioRunEventsOptions } from "./run-index.js";
import type { StudioRunRecords } from "./run-store-records.js";
import type { StudioRunStore } from "./run-store.js";

export { PostgresStudioRunStoreError } from "./postgres-connection.js";
export { POSTGRES_RUN_STORE_SCHEMA_VERSION } from "./postgres-schema.js";

/** OMEGA_DEPLOY_REVISION_OVERLAP as the one reader (store/revision-work.ts) says: on by default. */
export function postgresRunStoreRevisionOverlap(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return revisionOverlapEnabled(env);
}

export interface PostgresStudioRunStoreOptions {
  /** The schema holding the store's tables, created when missing (default `omega_studio`). */
  readonly schema?: string;
  /** Connections in this handle's pool (default 10). */
  readonly max?: number;
  /** The store's clock for idempotency-key expiry (default: the system clock). */
  readonly clock?: () => Date;
  /** The environment whose run notices this store's server sends: what `notices.due` and `pendingCount` look at (default: the run events', else none). */
  readonly environment?: string;
  /** Given, the write that ends an attempt queues its run notice in the same transaction, as the SQLite store opened with run events does. */
  readonly runEvents?: StudioRunEventsOptions;
}

export class PostgresStudioRunStore implements StudioRunStore, StudioRunRecords {
  readonly index: PostgresStudioRunIndexStore;
  readonly askedRuns: StudioAskedRunStore;
  readonly events: PostgresStudioRunEventStore;
  readonly threads: PostgresStudioThreadsStore;
  readonly idempotency: PostgresStudioIdempotencyKeys;
  readonly writeKeys: PostgresStudioWriteKeyStore;
  readonly notices: PostgresStudioRunNoticeStore;
  /** The tracing project each run was recorded into (the projects themselves stay in the dev store's SQLite file). */
  readonly runProjects: PostgresStudioRunProjectMap;
  /** The chat start reservation: one transaction over the thread's reservation and runs (postgres-run-chat-starts.ts). */
  readonly chatStarts: PostgresStudioChatStarts;
  /** Each run's recorded graph and lineage, and the fork and thread copy writes that carry them (postgres-run-lineage.ts). */
  readonly graphs: PostgresStudioRunGraphStore;
  readonly lineage: PostgresStudioRunLineageStore;
  readonly forks: PostgresStudioForkStore;
  readonly interrupts: PostgresStudioInterruptStore;
  readonly deletion: PostgresStudioRunDeletion;
  /** Each run's policy, written with the run's start and read by every server (postgres-run-policies.ts). */
  readonly policies: PostgresStudioRunPolicyStore;
  /** Retention on this database: aged runs are selected and deleted here, in one transaction per pass (postgres-run-retention.ts). */
  readonly retention: PostgresStudioRunRetention;
  /** The evaluations of runs, read and listed by every server (postgres-run-evaluations.ts). */
  readonly evaluations: PostgresStudioRunEvaluations;
  /** Datasets and immutable dataset versions shared by every server on this run store. */
  readonly datasets: PostgresStudioDatasets;
  /**
   * What this handle's writes of run content wait on first (postgres-connection.ts barrierPool): the server sets it to its shared mask
   * set's barrier (postgres-secret-masks.ts), so no event or checkpoint is stored before the mask of a value it may carry.
   */
  readonly contentBarrier: PostgresContentBarrier;
  private closed = false;

  constructor(private readonly pool: PostgresPool, options: Pick<PostgresStudioRunStoreOptions, "clock" | "environment" | "runEvents"> = {}, revisionOverlap = false,
    contentBarrier: PostgresContentBarrier = {}) {
    this.contentBarrier = contentBarrier;
    const clock = options.clock ?? (() => new Date());
    this.notices = new PostgresStudioRunNoticeStore(pool, options.environment, options.runEvents);
    this.index = new PostgresStudioRunIndexStore(pool, revisionOverlap, this.notices);
    this.askedRuns = postgresAskedRuns(pool);
    this.events = new PostgresStudioRunEventStore(pool);
    this.threads = new PostgresStudioThreadsStore(pool);
    this.idempotency = new PostgresStudioIdempotencyKeys(pool, clock);
    this.writeKeys = new PostgresStudioWriteKeyStore(pool);
    this.runProjects = new PostgresStudioRunProjectMap(pool);
    this.chatStarts = new PostgresStudioChatStarts(pool);
    this.graphs = new PostgresStudioRunGraphStore(pool);
    this.lineage = new PostgresStudioRunLineageStore(pool);
    this.forks = new PostgresStudioForkStore(pool);
    this.interrupts = new PostgresStudioInterruptStore(pool);
    this.deletion = new PostgresStudioRunDeletion(pool);
    this.policies = new PostgresStudioRunPolicyStore(pool, options.runEvents?.held);
    this.retention = new PostgresStudioRunRetention(pool, this.deletion);
    this.evaluations = new PostgresStudioRunEvaluations(pool, this.writeKeys);
    this.datasets = new PostgresStudioDatasets(pool);
  }

  /**
   * The cron store of one server on this database (postgres-crons.ts): its schedules, firing ledger and claims are shared by every server on
   * the schema. `options.runtime` makes it a managed revision's, whose writes go through the revision gate.
   */
  crons(options: PostgresStudioCronOptions = {}): PostgresStudioCronStore {
    return new PostgresStudioCronStore(this.pool, this.writeKeys, options);
  }

  /** Ends this handle's pool. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }
}

/**
 * Opens one handle (its own pool) on the store in `schema` of the database at `url`, applying any migration it lacks.
 * The URL is used to connect only: it is never logged or put in an error.
 */
export async function createPostgresStudioRunStore(url: string, options: PostgresStudioRunStoreOptions = {}): Promise<PostgresStudioRunStore> {
  if (typeof url !== "string" || url.length === 0) throw new Error("The Postgres run store needs a database URL.");
  const schema = postgresSchemaName(options.schema ?? "omega_studio");
  const max = options.max ?? 10;
  if (!Number.isSafeInteger(max) || max < 1 || max > 100) throw new Error("A Postgres run store pool holds 1 to 100 connections.");
  const pool = await openPostgresPool(url, schema, max);
  try {
    await migratePostgresRunStore(pool, schema);
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
  const contentBarrier: PostgresContentBarrier = {};
  return new PostgresStudioRunStore(barrierPool(pool, contentBarrier), options, postgresRunStoreRevisionOverlap(), contentBarrier);
}

/** Drops a store's schema and everything in it (tests: each contract case uses its own schema). */
export function dropPostgresStudioRunStoreSchema(url: string, schema: string): Promise<void> {
  return postgresAdmin(url, `DROP SCHEMA IF EXISTS "${postgresSchemaName(schema)}" CASCADE`, "drop its schema");
}
