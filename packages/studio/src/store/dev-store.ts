// The local Studio dev store: one SQLite file (default .omega/studio/studio.sqlite) holding core's run
// records, through a SqliteWorkflowRunStore, beside Studio's own tables: the run index (Studio lifecycle
// statuses and the snapshot at the last durable checkpoint) and the per-run event log. Studio state never
// goes inside a core record. Everything stays on this machine.

import { ASKED_RUN_SCHEMA, sqliteAskedRuns, type StudioAskedRunStore } from "../runs/asked-run-store.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { setupOmegaAgentSessionSchema } from "../chat/omega-agent-sessions.js";
import { setupDeletedThreadIdSchema } from "../threads/deleted-thread-ids.js";
import { InMemoryWorkflowRunStore, SqliteWorkflowChildCheckpointStore, SqliteWorkflowRunStore, type WorkflowChildCheckpointStore, type WorkflowRunStore } from "@omega/core";
import { setupRunGraphSchema, StudioRunGraphStore } from "../drift/run-graphs.js";
import { studioLineage } from "../lineage/lineage-store.js";
import { sqliteRunGraphRecords, sqliteRunLineageRecords } from "../lineage/sqlite-lineage-records.js";
import type { StudioForkRecords, StudioRunGraphRecords, StudioRunLineageRecords } from "../runs/run-store-lineage.js";
import { setupRunPolicySchema, StudioRunPolicies } from "../runs/durability.js";
import { setupPresetSchema, StudioPresetStore } from "../presets/store.js";
import { setupTeamSchema, StudioTeamStore } from "../team/store.js";
import { setupTracingProjectSchema } from "../projects/store.js";
import { sqliteRunProjectMap, type StudioRunProjectMap } from "../projects/run-projects.js";
import { setupPromptSchema, StudioPromptStore } from "../prompts/store.js";
import { setupAnnotationQueueStampColumn } from "../annotation-queues/store.js";
import { StudioEventLog } from "../runs/event-log.js";
import { StudioRunIndex, StudioRunNotices, type StudioRunEventsOptions } from "../runs/run-index.js";
import type { PostgresStudioCronOptions, PostgresStudioCronStore } from "../runs/postgres-crons.js";
import type { StudioRunStore } from "../runs/run-store.js";
import { SqliteStudioRunStore } from "../runs/sqlite-run-store.js";
import { SqliteStudioRunRecords } from "../runs/sqlite-run-store-records.js";
import type { StudioRunRecordsStore } from "../runs/run-store-records.js";
import { SqliteStudioRuntimeLeases } from "../runs/sqlite-runtime-leases.js";
import { setupWriteKeySchema, StudioWriteKeys } from "../idempotency/write-keys.js";
import { setupIdempotencySchema, StudioIdempotencyStore } from "../threads/idempotency.js";
import { setupThreadSchema, StudioThreadStore } from "../threads/thread-store.js";
import { applyStudioRetention, deleteLocalRunRows, deleteStudioRuns, type StudioRetentionPolicy, type StudioRetentionReport } from "./retention.js";
import { assertWalStoreFile, openExistingWalStudioSqlite, openReadOnlyStudioSqlite, openStudioSqlite, readStudioStoreSnapshot, snapshotStudioSqlite, sqliteTransaction, StudioStoreChangedError, type SqliteConnection, type StudioStoreExclusion, type StudioStoreVolume } from "./sqlite.js";
import { copyRuntimeIdentity, guardRevisionOwnership, OWNERSHIP_VERSION, readRevisionEvidence, RevisionOwnership, runtimeKey, setupRevisionOwnership, type ElectionRequest, type RevisionEvidence, type RuntimeIdentity } from "./revision-ownership.js";
import { setupRevisionControl } from "./revision-control.js";
import { SqliteRevisionLedger, type RevisionLedger } from "./revision-ledger.js";
import { setupRevisionDrain } from "./revision-drain.js";
import { setupRevisionRecovery } from "./revision-recovery.js";
import { setupRevisionTickets } from "./revision-tickets.js";
import { revisionOverlapEnabled, setupRevisionWork } from "./revision-work.js";
import { setupRevisionCrons } from "../runs/revision-crons.js";
import type { StudioDatasetStore } from "../datasets/store.js";

export { StudioRunNotices, STUDIO_ANY_CALLBACK_ORIGIN, type StudioRunEventsOptions, type StudioRunNoticeRow, type StudioRunNoticeState } from "../runs/run-index.js";

export { runtimeKey as revisionRuntimeKey, type ElectionRequest, type FloorAnchor, type LedgerEntry, type RevisionEvidence } from "./revision-ownership.js";
export type { StudioStoreExclusion, StudioStoreVolume } from "./sqlite.js";
/** @internal Revision overlap routes (agent-server revision-overlap-control.ts): the admission read and the runtime identity shape. */
export { readRevisionEvidence, type RuntimeIdentity } from "./revision-ownership.js";
export { declareRevisionSidecars, readRevisionDrain, revisionOverlapEligibility, type RevisionDrainState } from "./revision-drain.js";
export { revisionOverlapEnabled } from "./revision-work.js";
export { openPostgresRevisionLedger, type RevisionLedger, type RevisionLedgerOwnership } from "./revision-ledger.js";
export { listAllStudioRunCandidates, listStudioRunCandidates, type StudioRunCandidateFilter, type StudioRunCandidateQuery, type StudioRunCandidatePage, type StudioRunCandidateBudget } from "../runs/run-candidates.js";

/** Where `omega dev` keeps its runs, relative to the project directory. */
export const DEFAULT_STUDIO_STORE_PATH = path.join(".omega", "studio", "studio.sqlite");
const SCHEMA_VERSION = "1";

export interface StudioDevStoreOptions {
  /** The SQLite file, or `:memory:` for a store that lasts only as long as this process. */
  readonly location: string;
  /**
   * Core run records. Default: a SqliteWorkflowRunStore on the same file (an InMemoryWorkflowRunStore for
   * `:memory:`). A caller store is composed as given; the dev store never closes it.
   */
  readonly runs?: WorkflowRunStore;
  /** The store's clock (retention ages, idempotency expiry); default: the system clock. */
  readonly clock?: () => Date;
  /**
   * The server sends run events (`omega serve` with a run events address): every attempt's final state is written
   * with its run notice (runs/run-index.ts), copying this revision and environment. Without it nothing is queued.
   */
  readonly runEvents?: StudioRunEventsOptions;
  /**
   * Lease liveness on the SQLite store: recovery asks the runtime lease of a legacy owner's incarnation whether it is alive, instead
   * of probing its PID (runs/runtime-leases.ts). Default off and set by no server; a run store URL always has it on (postgres-run-store.ts).
   */
  readonly runtimeLeaseLiveness?: boolean;
  /**
   * A run store on another database (`omega serve --run-store-url`): `runStore` and `records` (run index,
   * events, threads, idempotency and write keys, notices) are this store, not the SQLite file's. HYBRID: datasets are
   * shared on the run store too; experiments, evaluators, presets, and the copy of each run's policy only this server reads stay on the SQLite file; with `graphs`, `lineage` and `forks` the run graph and lineage move too. Pass core's
   * run records on the same database as `runs`. The caller opens it; `close` (when given) runs when this store closes.
   * `runProjects` is its run → tracing project map, kept beside its runs (the projects themselves stay on the SQLite file).
   */
  readonly runStore?: StudioRunRecordsStore & {
    readonly runProjects: StudioRunProjectMap;
    readonly askedRuns?: StudioAskedRunStore;
    close?(): Promise<void>;
    /**
     * Each run's recorded graph and lineage, and the fork and thread copy writes that carry them, on the run store's database. Absent:
     * the SQLite file's, which a fork and a thread copy do not use with a URL.
     */
    readonly graphs?: StudioRunGraphRecords;
    readonly lineage?: StudioRunLineageRecords;
    readonly forks?: StudioForkRecords;
    /** The managed-revision gates on the database that holds these runs (`openPostgresRevisionLedger`); closed with this store. Absent: the SQLite file's ledger. */
    readonly revisionLedger?: RevisionLedger & { close?(): Promise<void> };
    /** Opens a server's cron store on the database that holds these runs (the run store's `crons`). Absent: crons are not available with this run store. */
    readonly crons?: (options: PostgresStudioCronOptions) => PostgresStudioCronStore;
    /** Datasets shared with the run store's replicas. */
    readonly datasets?: StudioDatasetStore;
  };
}

/** One prepared exact-V observation: evidence for host guards, never an execution or election grant. */
export interface ManagedStoreEvidence extends RevisionEvidence {
  readonly mode: "live" | "closed";
  readonly volume: StudioStoreVolume;
  readonly schema: string;
}

export class StudioDevStore {
  private closed = false;
  readonly revisionOwnership: RevisionOwnership;
  /** The managed-revision ledger gates behind one async interface (revision-ledger.ts): the run store URL's database when the store has one, else this store's SQLite file. */
  readonly revisionLedger: RevisionLedger;
  readonly writeKeys: StudioWriteKeys;
  /** Run presets: named, versioned run configurations per entry. */
  readonly presets: StudioPresetStore;
  /** Which agents an entry carries are on its team: stored members, applied to every later run of the entry. */
  readonly team: StudioTeamStore;
  /** Prompt versions and tag pointers, keyed by the stamp key of the scope that owns them. */
  readonly prompts: StudioPromptStore;
  /**
   * Where the checkpoints of a nested workflow's descendants are kept, by child run id: the runs started here write it, and the
   * history, state and state-write routes read a grandchild's checkpoints from it. In this store's own SQLite file, so deleting
   * a run and retention remove them with it.
   */
  readonly childCheckpoints: WorkflowChildCheckpointStore;
  readonly askedRuns: StudioAskedRunStore | undefined;
  /**
   * The run index, run claims and run event log behind the async seam (runs/run-store.ts): what callers use. `index` and
   * `events` are its synchronous SQLite core, for the writes that stay synchronous this slice.
   */
  readonly runStore: StudioRunStore;
  /**
   * The run store with its threads, idempotency keys, write keys and run notices behind the same async seam
   * (runs/run-store-records.ts, A7 slice b): the SQLite classes above, unchanged. What the run store contract runs on.
   */
  readonly records: StudioRunRecordsStore;
  /**
   * Which tracing project each run was recorded into, kept beside the runs: this SQLite file's studio_run_projects, or the
   * run store's own map with a run store URL (Postgres). The projects themselves are always this file's (projects/store.ts).
   */
  readonly runProjects: StudioRunProjectMap;
  /** Each run's recorded graph and lineage behind the async seam (runs/run-store-lineage.ts): the run store URL's database when the store has one, else this store's SQLite file. */
  readonly graphRecords: StudioRunGraphRecords;
  readonly lineageRecords: StudioRunLineageRecords;
  /** The fork and thread copy writes of the run store URL's database; absent without one (those surfaces then write the SQLite file themselves). */
  readonly forkRecords: StudioForkRecords | undefined;
  /**
   * Set only on a store from openForAdmission: the admission claim its own CAS committed (none before it), and its child
   * checkpoint store, which migrate() opens once that claim is found current.
   */
  private readonly admission: { claim: AdmissionClaim | undefined; readonly children: AdmissionChildCheckpoints } | undefined;

  private constructor(
    readonly location: string,
    readonly runs: WorkflowRunStore,
    readonly index: StudioRunIndex,
    readonly events: StudioEventLog,
    /** Threads and the thread and entry of every run started through /studio/v1. */
    readonly threads: StudioThreadStore,
    readonly idempotency: StudioIdempotencyStore,
    /** The graph (entry and node fingerprints) each run started on. */
    readonly runGraphs: StudioRunGraphStore,
    readonly clock: () => Date,
    private readonly db: SqliteConnection,
    private readonly ownedRuns: SqliteWorkflowRunStore | undefined,
    /** The run notice queue: queued only when the store was opened with run events, read by the server's sender. */
    readonly notices: StudioRunNotices,
    /** What each run was started with (durability, multitask, on-disconnect, delay, webhook) and rollback tombstones. */
    readonly policies: StudioRunPolicies = new StudioRunPolicies(db),
    runtimeLeaseLiveness = false,
    private readonly external?: NonNullable<StudioDevStoreOptions["runStore"]>,
    admission = false
  ) {
    this.askedRuns = external === undefined ? sqliteAskedRuns(db) : external.askedRuns;
    // Core's SQLite child checkpoint store creates its tables when it opens: a store opened for admission opens it in migrate().
    const children = admission ? new AdmissionChildCheckpoints() : undefined;
    this.admission = children === undefined ? undefined : { claim: undefined, children };
    this.childCheckpoints = children ?? new SqliteWorkflowChildCheckpointStore(db, location === ":memory:" ? {} : { location });
    this.presets = new StudioPresetStore(db);
    this.team = new StudioTeamStore(db);
    this.prompts = new StudioPromptStore(db);
    this.writeKeys = new StudioWriteKeys(db, clock);
    if (external !== undefined) {
      this.runStore = { index: external.index, events: external.events };
      this.records = {
        index: external.index, events: external.events, threads: external.threads, idempotency: external.idempotency, writeKeys: external.writeKeys, notices: external.notices,
        ...(external.chatStarts === undefined ? {} : { chatStarts: external.chatStarts }),
        ...(external.interrupts === undefined ? {} : { interrupts: external.interrupts }), ...(external.deletion === undefined ? {} : { deletion: external.deletion }),
        ...(external.policies === undefined ? {} : { policies: external.policies }), ...(external.retention === undefined ? {} : { retention: external.retention }),
        ...(external.evaluations === undefined ? {} : { evaluations: external.evaluations })
      };
    } else {
      this.runStore = new SqliteStudioRunStore(index, events, runtimeLeaseLiveness ? { leases: new SqliteStudioRuntimeLeases(db) } : {});
      const records = new SqliteStudioRunRecords({ db, threads, idempotency, writeKeys: this.writeKeys, notices });
      this.records = { index: this.runStore.index, events: this.runStore.events, ...records };
    }
    this.runProjects = external === undefined ? sqliteRunProjectMap(db) : external.runProjects;
    this.graphRecords = external?.graphs ?? sqliteRunGraphRecords(runGraphs);
    this.lineageRecords = external?.lineage ?? sqliteRunLineageRecords(() => studioLineage(this));
    this.forkRecords = external?.forks;
    if (this.admission === undefined) {
      this.revisionOwnership = new RevisionOwnership(db);
      this.revisionLedger = external?.revisionLedger ?? new SqliteRevisionLedger(db, location);
    } else {
      const state = this.admission;
      // The CAS through this store's gates (or its ledger's, which share them) records the claim it committed.
      this.revisionOwnership = new AdmissionRevisionOwnership(db, (claim) => { state.claim = claim; });
      this.revisionLedger = new SqliteRevisionLedger(db, location, this.revisionOwnership);
    }
  }

  /** Studio's own connection to the store, for feature tables kept beside the run index (interrupts, keys). */
  get sqlite(): SqliteConnection { return this.db; }

  /**
   * Opens a server's cron store on the run store URL's database: schedules, firings and claims shared by every server on it. Undefined without a URL
   * (a server's crons are then the SQLite file's) and for a run store that has none.
   */
  get cronRecords(): ((options: PostgresStudioCronOptions) => PostgresStudioCronStore) | undefined { return this.external?.crons; }

  /** The shared dataset catalog, when this server was opened with a Postgres run store URL. */
  get remoteDatasets(): StudioDatasetStore | undefined { return this.external?.datasets; }

  /** True when the run path is on another database (`runStore` was given): the SQLite run tables are not used. */
  get runStoreExternal(): boolean { return this.external !== undefined; }

  /** True when core's run records are in this store's own file, so a run can be deleted whole. */
  get ownsCoreRecords(): boolean { return this.ownedRuns !== undefined; }

  /** Applies retention now (30 days or 2 GB); keeps unfinished runs and all append-only Omega Agents history. */
  applyRetention(policy?: StudioRetentionPolicy): StudioRetentionReport {
    return applyStudioRetention(this.db, {
      ownsCoreRecords: this.ownsCoreRecords, now: this.clock(), location: this.location, ...(policy === undefined ? {} : { policy })
    });
  }

  /**
   * Applies retention to a run store URL's database: the aged runs are selected and deleted in Postgres, one transaction for the
   * pass (a managed owner's, given its `runtime`, under its revision lock), then the rows only this server's file keeps for them
   * (policy copy, graph, breakpoints, nested checkpoints) are removed, best effort. Two servers may run it at once: each aged run
   * is deleted by one of them. Without a run store URL it is `applyRetention`.
   */
  async applyRetentionOnUrl(policy?: StudioRetentionPolicy, runtime?: RuntimeIdentity): Promise<StudioRetentionReport> {
    const retention = this.records.retention;
    if (!this.runStoreExternal || retention === undefined) return this.applyRetention(policy);
    const report = await retention.apply({ now: this.clock(), policy, runtime });
    if (report.deletedRunIds.length > 0) {
      try { this.deleteLocalRunRows(report.deletedRunIds); } catch { console.warn("studio_retention_local_rows_failed", { runs: report.deletedRunIds.length }); }
    }
    return report;
  }

  /** Deletes runs whole; external records are kept. withinTransaction requires the caller to hold this SQLite connection's write transaction. */
  deleteRuns(runIds: readonly string[], withinTransaction = false): { readonly deleted: readonly string[]; readonly kept: readonly string[] } {
    return deleteStudioRuns(this.db, runIds, this.ownsCoreRecords, withinTransaction);
  }

  /** Removes the local rows (graph, lineage, policy, nested checkpoints) of runs deleted from a run store URL's database; best effort, after that delete. */
  deleteLocalRunRows(runIds: readonly string[]): void {
    deleteLocalRunRows(this.db, runIds);
  }

  static async open(options: StudioDevStoreOptions): Promise<StudioDevStore> {
    const location = options.location === ":memory:" ? ":memory:" : path.resolve(options.location);
    const db = await openStudioSqlite(location);
    let ownedRuns: SqliteWorkflowRunStore | undefined;
    try {
      setupStudioSchema(db);
      const { runs: configuredRuns } = options;
      if (configuredRuns === undefined && location !== ":memory:" && !Object.hasOwn(options, "runStore")) {
        ownedRuns = await SqliteWorkflowRunStore.open(location, { workflowRunOwnershipGuard: guardRevisionOwnership });
      }
      const runs = configuredRuns ?? ownedRuns ?? new InMemoryWorkflowRunStore();
      const clock = options.clock ?? (() => new Date());
      const notices = new StudioRunNotices(db, options.runEvents);
      return new StudioDevStore(
        // Recovery reads core's saved record only when core's records are in this file (the store opened them itself).
        location, runs, new StudioRunIndex(db, notices, {
          coreRecords: ownedRuns !== undefined, revisionOverlap: revisionOverlapEnabled(),
          ...(options.runtimeLeaseLiveness === true ? { runtimeLeases: new SqliteStudioRuntimeLeases(db) } : {})
        }), new StudioEventLog(db), new StudioThreadStore(db),
        new StudioIdempotencyStore(db, clock),
        new StudioRunGraphStore(db), clock, db, ownedRuns, notices, new StudioRunPolicies(db, notices), options.runtimeLeaseLiveness === true,
        Object.hasOwn(options, "runStore") ? options.runStore : undefined
      );
    } catch (error) {
      ownedRuns?.close();
      db.close();
      throw error;
    }
  }

  /**
   * Opens an existing managed store for the admission CAS without changing it: no schema setup, no core record store, no
   * DDL or DML. It checks that every object the CAS reads and writes (the schema version, the lease, admission, ledger,
   * floor and base tables, the append-only ledger triggers, the ownership version and `studio_runs.owner_runtime`) is
   * already there, and throws before writing anything when one is missing. A store that cannot answer the CAS is never
   * migrated here: opening it with `open()` is the only way to bring it up to date.
   *
   * Contract: openForAdmission runs no schema setup; call migrate() only after the admission CAS succeeded.
   * Use it for `revisionOwnership` and `sqlite`; core's run records are not opened (`runs` is an empty in-memory store), and
   * `childCheckpoints` refuses every call before migrate() (core's SQLite child checkpoint store creates its tables when it opens).
   * The CAS that `revisionOwnership.activate` (or `revisionLedger.ownership.activate`) commits on this store is its claim.
   */
  static async openForAdmission(options: Pick<StudioDevStoreOptions, "location" | "clock">): Promise<StudioDevStore> {
    if (options.location === ":memory:") throw new Error("Admission needs an existing store file, not :memory:");
    const location = path.resolve(options.location);
    // Read the header first (no SQLite open): a missing, empty, non-SQLite or non-WAL file is refused before anything can write.
    assertWalStoreFile(location);
    const db = await openExistingWalStudioSqlite(location);
    try {
      assertAdmissionObjects(db);
      const clock = options.clock ?? (() => new Date());
      const notices = new StudioRunNotices(db, undefined);
      return new StudioDevStore(
        location, new InMemoryWorkflowRunStore(), new StudioRunIndex(db, notices, { coreRecords: false }), new StudioEventLog(db),
        new StudioThreadStore(db), new StudioIdempotencyStore(db, clock), new StudioRunGraphStore(db), clock, db, undefined, notices,
        new StudioRunPolicies(db, notices), false, undefined, true
      );
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /**
   * Brings a store opened with `openForAdmission` up to the current schema, exactly as `open()` does, and opens its child
   * checkpoint store. In the same IMMEDIATE transaction as the schema setup, it checks before any DDL and before commit
   * that the claim this store's CAS committed (deployment, identity, generation) is the current admission and has a live
   * lease. A store without that authority throws and writes nothing.
   * Idempotent; on a store from `open()` it changes nothing and needs no claim.
   */
  migrate(): void {
    if (this.closed) throw new Error("Studio dev store is closed");
    const admission = this.admission;
    if (admission === undefined) {
      setupStudioSchema(this.db);
      return;
    }
    const claim = admission.claim;
    if (claim === undefined) {
      throw new Error("Studio store opened for admission holds no admission claim: migrate() runs only after this store's own admission CAS committed; nothing was written");
    }
    let opened: SqliteWorkflowChildCheckpointStore | undefined;
    setupStudioSchema(this.db, {
      check: () => {
        const row = this.db.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(claim.deploymentId);
        if (row === undefined || row.generation !== claim.generation || row.identity !== claim.identity) {
          throw new Error("Studio store admission claim lost: the current admission is not the one this store's CAS committed, so migrate() refused; nothing was written");
        }
        const lease = this.db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE deployment_id = ? AND identity = ?
          AND phase = 'active' AND expires_at > CAST(unixepoch('subsec') * 1000 AS INTEGER)`).get(claim.deploymentId, claim.identity);
        if (lease === undefined) {
          throw new Error("Studio store admission claim has no live lease, so migrate() refused; nothing was written");
        }
      },
      // Inside the same transaction: core's child checkpoint tables are created under the claim check too.
      then: () => { if (!admission.children.opened) opened = new SqliteWorkflowChildCheckpointStore(this.db, { location: this.location }); }
    });
    if (opened !== undefined) admission.children.attach(opened);
  }

  /**
   * Says whether an existing store (live, or cleanly closed with no -wal/-shm) is ready for this code, needs migration first, or is refused. Reads the store
   * read-only and changes nothing. `setupStudioSchema` adds objects and columns under an unchanged schema_version, so a
   * matching version alone does not make a store ready: the answer compares the store with what a fresh store has.
   * "needs-migration" is not a refusal; it lists the missing objects and columns by name (never a value), and
   * `openForAdmission` then `migrate()` (after the admission CAS) brings the store up. "refused" is a store this code
   * must not touch: no store file, a half-present WAL (one of -wal/-shm), no schema_version, or a schema_version other than this code's
   * (a newer one says so).
   *
   * The version and the whole schema shape come from one state of the store (readStudioStoreSnapshot): a live store is read
   * in one read transaction; a cleanly closed one is read without locks and then checked for a writer. A writer that opened
   * a closed store, or closed or replaced a live one, at any point between the side-file probe and the last read makes the
   * answer "refused" with a reason that says so (it is not "ready" or "needs-migration" read from a state that is gone).
   */
  static async checkReadiness(options: Pick<StudioDevStoreOptions, "location">): Promise<StudioStoreReadiness> {
    const refused = (reason: string): StudioStoreReadiness => ({ state: "refused", reason });
    if (options.location === ":memory:") return refused("a :memory: store is not a managed store");
    let expected: SchemaShape;
    try {
      expected = await freshSchemaShape();
    } catch {
      return refused("the store could not be read");
    }
    try {
      return await readStudioStoreSnapshot(path.resolve(options.location), (db) => {
        try {
          return readinessOf(db, expected);
        } catch {
          return refused("the store could not be read");
        }
      });
    } catch (error) {
      return refused(error instanceof StudioStoreChangedError ? error.message : "no readable store file");
    }
  }

  static async openCandidate(options: Pick<StudioDevStoreOptions, "location">) {
    const db = await openReadOnlyStudioSqlite(path.resolve(options.location));
    try {
      if (db.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value !== SCHEMA_VERSION) throw new Error(`Incompatible candidate schema (expects ${SCHEMA_VERSION})`);
      db.prepare("SELECT r.owner_runtime, l.identity, l.deployment_id, l.sequence, l.expires_at, l.phase, a.deployment_id, a.generation, a.identity FROM studio_runs r, studio_runtime_leases l, studio_admission a LIMIT 0").all();
      const index = new StudioRunIndex(db);
      return { getRun: (id: string) => index.get(id), close: () => db.close() };
    } catch (error) {
      db.close();
      throw error;
    }
  }
  /**
   * Non-electing preparation of an existing managed store: schema, admission owner/G, floor anchor/ticket and the complete
   * ledger from one read transaction. No core open, CREATE/migration, DML, lease or activation; a missing, unsupported or
   * inconsistent store throws rather than reading as empty. Typed evidence only, not election authority.
   */
  static async prepareExistingManaged(options: { readonly location: string; readonly deploymentId: string; readonly mode: "live" | "closed";
    readonly exclusion?: StudioStoreExclusion }): Promise<ManagedStoreEvidence> {
    const own = (key: string): unknown => Object.hasOwn(options, key) ? (options as unknown as Record<string, unknown>)[key] : undefined;
    const location = own("location"), deploymentId = own("deploymentId"), mode = own("mode");
    if (typeof location !== "string" || location === ":memory:" || typeof deploymentId !== "string" || (mode !== "live" && mode !== "closed")) {
      throw new Error("Managed preparation needs own file location, deployment and mode");
    }
    const snapshot = await snapshotStudioSqlite(path.resolve(location), mode, own("exclusion") as StudioStoreExclusion | undefined);
    try {
      const schema = snapshot.db.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value;
      if (schema !== SCHEMA_VERSION) throw new Error(`Incompatible managed store schema (expects ${SCHEMA_VERSION})`);
      return Object.freeze({ mode, volume: snapshot.volume, schema, ...readRevisionEvidence(snapshot.db, deploymentId) });
    } finally { snapshot.release(); }
  }
  /** Closes Studio's connection and the core store it opened itself. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } finally {
      this.ownedRuns?.close();
      void this.external?.close?.().catch(() => undefined);
      void this.external?.revisionLedger?.close?.().catch(() => undefined);
    }
  }
}

/** What `StudioDevStore.checkReadiness` says about an existing store. Names only; never a value from the store. */
export type StudioStoreReadiness =
  | { readonly state: "ready" }
  /** The store is a supported older shape: `missing` names each object (`table x`, `index x`, `trigger x`) and column (`column table.name`) the current schema adds. Not a refusal. */
  | { readonly state: "needs-migration"; readonly missing: readonly string[] }
  | { readonly state: "refused"; readonly reason: string };

/** The readiness answer for one snapshot of a store: its schema_version, then its shape against a fresh store's. */
function readinessOf(db: SqliteConnection, expected: SchemaShape): StudioStoreReadiness {
  const refused = (reason: string): StudioStoreReadiness => ({ state: "refused", reason });
  let version: unknown;
  try {
    version = db.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value;
  } catch {
    return refused("the store has no readable schema_version");
  }
  if (typeof version !== "string") return refused("the store has no schema_version");
  if (version !== SCHEMA_VERSION) {
    return refused(Number(version) > Number(SCHEMA_VERSION)
      ? `the store schema is newer than this code supports (expects ${SCHEMA_VERSION})`
      : `the store schema cannot be migrated by this code (expects ${SCHEMA_VERSION})`);
  }
  const actual = readSchemaShape(db);
  const missing: string[] = [];
  for (const object of expected.objects) {
    if (!actual.objects.some((candidate) => candidate.type === object.type && candidate.name === object.name)) missing.push(`${object.type} ${object.name}`);
  }
  for (const [table, columns] of expected.columns) {
    const present = actual.columns.get(table);
    if (present !== undefined) for (const column of columns) if (!present.includes(column)) missing.push(`column ${table}.${column}`);
  }
  return missing.length === 0 ? { state: "ready" } : { state: "needs-migration", missing };
}

interface SchemaShape {
  readonly objects: readonly { readonly type: string; readonly name: string; readonly sql: string }[];
  readonly columns: ReadonlyMap<string, readonly string[]>;
}

function readSchemaShape(db: SqliteConnection): SchemaShape {
  const objects = db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()
    .map((row) => ({ type: String(row.type), name: String(row.name), sql: String(row.sql) }));
  const columns = new Map<string, readonly string[]>();
  for (const object of objects) {
    if (object.type === "table") columns.set(object.name, db.prepare(`PRAGMA table_info("${object.name.replaceAll('"', '""')}")`).all().map((column) => String(column.name)));
  }
  return { objects, columns };
}

let freshShape: Promise<SchemaShape> | undefined;
/** The shape `setupStudioSchema` gives a new store, read once per process from an in-memory one. */
function freshSchemaShape(): Promise<SchemaShape> {
  freshShape ??= (async () => {
    const db = await openStudioSqlite(":memory:");
    try {
      setupStudioSchema(db);
      return readSchemaShape(db);
    } finally { db.close(); }
  })();
  return freshShape;
}

/**
 * A hash of everything the schema setup creates or alters in a new store, with the SCHEMA_VERSION it runs under.
 * A test pins this fingerprint together with the version, so no schema change goes in unnoticed. SCHEMA_VERSION is the
 * compatibility epoch, not a change counter: any other version, older included, is refused, so bumping it strands every
 * existing store.
 * - An additive change (a new table, index or trigger, or a column that is nullable or has a default, added by guarded DDL
 *   that migrate() applies to an existing store with its rows kept) keeps the version: re-pin the fingerprint and add a
 *   readiness test showing a store without the new objects reads needs-migration, then ready after migrate().
 *   checkReadiness finds the missing objects by shape.
 * - Any other change (drop, rename, type change, a new NOT NULL column without a default, a tighter CHECK or UNIQUE, a data
 *   rewrite) bumps SCHEMA_VERSION.
 */
export async function studioSchemaFingerprint(): Promise<{ readonly version: string; readonly fingerprint: string }> {
  const shape = await freshSchemaShape();
  // Each field is a string, so JSON.stringify only sees primitives and never consults a toJSON; joining the rows by
  // hand gives the same bytes as stringifying the array of arrays, so the pinned fingerprint is unchanged.
  const rows = shape.objects.map(({ type, name, sql }) => `[${JSON.stringify(type)},${JSON.stringify(name)},${JSON.stringify(sql)}]`);
  const fingerprint = createHash("sha256").update(`[${rows.join(",")}]`).digest("hex");
  return { version: SCHEMA_VERSION, fingerprint };
}

/** What the admission CAS reads and writes; each must exist before it runs (see openForAdmission). */
const ADMISSION_TABLES = ["studio_meta", "studio_runs", "studio_runtime_leases", "studio_admission", "studio_admission_ledger",
  "studio_admission_floor", "studio_admission_base", "studio_revision_ownership"] as const;
const ADMISSION_TRIGGERS = ["studio_admission_ledger_update", "studio_admission_ledger_delete", "studio_admission_ledger_insert",
  "studio_admission_insert", "studio_admission_update"] as const;

function assertAdmissionObjects(db: SqliteConnection): void {
  const exists = (type: "table" | "trigger", name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?").get(type, name) !== undefined;
  const missing = [
    ...ADMISSION_TABLES.filter((name) => !exists("table", name)).map((name) => `table ${name}`),
    ...ADMISSION_TRIGGERS.filter((name) => !exists("trigger", name)).map((name) => `trigger ${name}`)
  ];
  if (!missing.includes("table studio_runs") && !db.prepare("PRAGMA table_info(studio_runs)").all().some((column) => column.name === "owner_runtime")) {
    missing.push("column studio_runs.owner_runtime");
  }
  if (missing.length > 0) throw new Error(`Studio store is not ready for admission (missing ${missing.join(", ")}); nothing was written`);
  if (db.prepare("SELECT version FROM studio_revision_ownership").get()?.version !== OWNERSHIP_VERSION) {
    throw new Error("Studio store is not ready for admission (unsupported revision ownership schema); nothing was written");
  }
  if (db.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value !== SCHEMA_VERSION) {
    throw new Error(`Studio store is not ready for admission (unsupported schema version; expects ${SCHEMA_VERSION}); nothing was written`);
  }
}

/**
 * In one IMMEDIATE transaction, check admission, set up the schema, run any child checkpoint DDL via `then`,
 * and check admission again before commit.
 */
function setupStudioSchema(db: SqliteConnection, admission?: { readonly check: () => void; readonly then: () => void }): void {
  sqliteTransaction(db, () => {
    admission?.check();
    db.exec(`
      CREATE TABLE IF NOT EXISTS studio_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      -- studio_cron_processes: one heartbeat row per running cron process (process TEXT PRIMARY KEY NOT NULL, server TEXT NOT NULL, seen_at
      -- INTEGER NOT NULL, epoch milliseconds). Created here with every store, so a version 1 store made before it existed has it on open.
      CREATE TABLE IF NOT EXISTS studio_cron_processes (process TEXT PRIMARY KEY NOT NULL, server TEXT NOT NULL, seen_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS studio_chat_starts (thread_id TEXT PRIMARY KEY, pid INTEGER NOT NULL, server TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS studio_runs (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        status TEXT NOT NULL,
        owner_pid INTEGER,
        owner_server TEXT,
        owner_attempt TEXT,
        attempt INTEGER NOT NULL,
        execution_id TEXT,
        trace_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        interrupted_at TEXT,
        last_checkpoint_id TEXT,
        core_claim_id TEXT,
        workflow_json TEXT NOT NULL,
        input_json TEXT NOT NULL,
        breakpoints_json TEXT,
        steps_json TEXT NOT NULL,
        checkpoints_json TEXT NOT NULL,
        start_metadata_json TEXT
      );
      CREATE INDEX IF NOT EXISTS studio_runs_by_status ON studio_runs (status);
      ${ASKED_RUN_SCHEMA}
      CREATE TABLE IF NOT EXISTS studio_run_events (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (run_id, seq)
      ) WITHOUT ROWID;
      -- The webhook a run's request named (never shown in a view), and the run notice queue (runs/run-index.ts):
      -- one notice per run attempt and kind, its bytes written once, kept apart so a deleted run loses no notice.
      CREATE TABLE IF NOT EXISTS studio_run_webhooks (
        run_id TEXT PRIMARY KEY,
        webhook TEXT,
        context_json TEXT,
        created_at TEXT NOT NULL
      );
    `);
    const noticeColumns = db.prepare("PRAGMA table_info(studio_run_notices)").all();
    const rebuildNotices = noticeColumns.length > 0 && !noticeColumns.some((column) => column.name === "kind");
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${rebuildNotices ? "studio_run_notices_next" : "studio_run_notices"} (
        notice_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        environment TEXT NOT NULL,
        body TEXT NOT NULL,
        state TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0,
        next_try_at TEXT NOT NULL,
        last_status INTEGER,
        last_code TEXT,
        event_id TEXT,
        webhook_status TEXT,
        created_at TEXT NOT NULL,
        settled_at TEXT,
        kind TEXT NOT NULL DEFAULT 'end',
        UNIQUE (run_id, attempt, kind)
      );
    `);
    if (rebuildNotices) {
      db.exec(`
        INSERT INTO studio_run_notices_next (notice_id, run_id, attempt, environment, body, state, tries,
          next_try_at, last_status, last_code, event_id, webhook_status, created_at, settled_at)
        SELECT notice_id, run_id, attempt, environment, body, state, tries,
          next_try_at, last_status, last_code, event_id, webhook_status, created_at, settled_at FROM studio_run_notices;
        DROP TABLE studio_run_notices;
        ALTER TABLE studio_run_notices_next RENAME TO studio_run_notices;
      `);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS studio_run_notices_due ON studio_run_notices (state, environment, next_try_at);
    `);
    setupRevisionOwnership(db);
    setupRevisionWork(db);
    setupRevisionControl(db);
    setupRevisionTickets(db);
    setupRevisionRecovery(db);
    setupRevisionDrain(db);
    // The serving incarnation of a legacy owner (StudioRunOwner.incarnation), read by lease liveness (runs/runtime-leases.ts).
    if (!db.prepare("PRAGMA table_info(studio_runs)").all().some((column) => column.name === "owner_incarnation")) {
      db.exec("ALTER TABLE studio_runs ADD COLUMN owner_incarnation TEXT");
    }
    // The serving incarnation of a chat-start reservation, read like the run owner's (chat/send.ts).
    if (!db.prepare("PRAGMA table_info(studio_chat_starts)").all().some((column) => column.name === "incarnation")) {
      db.exec("ALTER TABLE studio_chat_starts ADD COLUMN incarnation TEXT");
    }
    setupThreadSchema(db);
    setupOmegaAgentSessionSchema(db);
    setupDeletedThreadIdSchema(db);
    setupIdempotencySchema(db);
    setupTracingProjectSchema(db);
    setupWriteKeySchema(db);
    setupRunGraphSchema(db);
    setupRunPolicySchema(db);
    setupPresetSchema(db);
    setupTeamSchema(db);
    setupPromptSchema(db);
    // Crons on a deployment (runs/crons.ts) and the record of each firing (one per cron and scheduled time, so one
    // time never fires twice). Deleting a thread deletes its crons: foreign keys are on (store/sqlite.ts).
    db.exec(`
      CREATE TABLE IF NOT EXISTS studio_crons (
        id TEXT PRIMARY KEY,
        thread_id TEXT REFERENCES studio_threads(id) ON DELETE CASCADE,
        entry_id TEXT NOT NULL,
        schedule TEXT NOT NULL,
        timezone TEXT NOT NULL,
        request_json TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0,
        next_run_at TEXT,
        last_run_at TEXT,
        last_run_id TEXT,
        last_skipped_at TEXT,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS studio_crons_due ON studio_crons (paused, next_run_at);
      CREATE TABLE IF NOT EXISTS studio_cron_firings (
        cron_id TEXT NOT NULL,
        scheduled_at TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        run_id TEXT,
        state TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (cron_id, scheduled_at)
      );
      CREATE INDEX IF NOT EXISTS studio_cron_firings_by_state ON studio_cron_firings (state, created_at);
    `);
    const cronColumns = new Set(db.prepare("PRAGMA table_info(studio_crons)").all().map(column => column.name));
    for (const column of ["dispatch_tenant", "dispatch_request", "owner_json", "thread_stamp_json", "creator_scope"]) if (!cronColumns.has(column)) db.exec(`ALTER TABLE studio_crons ADD COLUMN ${column} TEXT`);
    // studio_crons.enabled_at: nullable TEXT, when a cron was first enabled; backfilled with created_at, null for a cron created paused
    // that has not been resumed.
    if (!cronColumns.has("enabled_at")) {
      db.exec("ALTER TABLE studio_crons ADD COLUMN enabled_at TEXT");
      db.exec("UPDATE studio_crons SET enabled_at = created_at WHERE enabled_at IS NULL");
    }
    // Additive migration: old firings retain their original keep behavior.
    const firingColumns = new Set(db.prepare("PRAGMA table_info(studio_cron_firings)").all().map((column) => String(column.name)));
    // studio_cron_firings.claimant: nullable TEXT, the server process that made a claim as `<server>/<process>`; null for a claim made before
    // the column or by a store given no identity.
    if (!firingColumns.has("claimant")) db.exec("ALTER TABLE studio_cron_firings ADD COLUMN claimant TEXT");
    for (const column of ["on_run_completed", "cleanup_thread_id", "cleaned_at", "cleanup_ready_at"]) {
      if (!firingColumns.has(column)) {
        db.exec(`ALTER TABLE studio_cron_firings ADD COLUMN ${column} TEXT`);
        // Before early intent recording, a saved cleanup thread always meant the run was known terminal.
        if (column === "cleanup_ready_at") db.exec("UPDATE studio_cron_firings SET cleanup_ready_at = created_at WHERE cleanup_thread_id IS NOT NULL");
      }
    }
    db.exec("CREATE INDEX IF NOT EXISTS studio_cron_cleanup_pending ON studio_cron_firings (state) WHERE on_run_completed = 'delete' AND cleaned_at IS NULL");
    // Capture terminal evidence in the run's write, including unacknowledged firings and pre-upgrade retention.
    for (const [name, event, run] of [["settled", "AFTER UPDATE OF status", "NEW"], ["retained", "BEFORE DELETE", "OLD"]]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS studio_cron_run_${name} ${event} ON studio_runs BEGIN
        UPDATE studio_cron_firings SET run_id = COALESCE(run_id, ${run}.id),
          cleanup_thread_id = COALESCE(cleanup_thread_id, (SELECT thread_id FROM studio_run_links WHERE run_id = ${run}.id)),
          cleanup_ready_at = CASE WHEN ${run}.status IN ('succeeded', 'failed', 'cancelled') THEN ${run}.updated_at ELSE NULL END
        WHERE on_run_completed = 'delete' AND cleaned_at IS NULL AND (${run}.status IN ('succeeded', 'failed', 'cancelled') OR cleanup_ready_at IS NOT NULL)
          AND (run_id = ${run}.id OR (run_id IS NULL AND (cleanup_thread_id = (SELECT thread_id FROM studio_run_links WHERE run_id = ${run}.id)
            OR idempotency_key IN (SELECT key FROM studio_idempotency WHERE resource_id = ${run}.id))));
        END;`);
    }
    setupRevisionCrons(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS studio_annotation_queues (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        queue_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS studio_annotation_queue_items (
        id TEXT PRIMARY KEY,
        queue_id TEXT NOT NULL REFERENCES studio_annotation_queues(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        added_at TEXT NOT NULL,
        reviewed_at TEXT,
        reviewer TEXT,
        note TEXT,
        claimed_by TEXT,
        claimed_until TEXT,
        UNIQUE (queue_id, run_id)
      );
      CREATE INDEX IF NOT EXISTS studio_annotation_queue_items_by_status ON studio_annotation_queue_items (queue_id, status, added_at);
      CREATE INDEX IF NOT EXISTS studio_annotation_queue_items_by_run ON studio_annotation_queue_items (run_id);
    `);
    setupAnnotationQueueStampColumn(db);
    // Public run share links (shares/): only the SHA-256 of a token is kept, beside the redacted snapshot the link serves.
    db.exec(`
      CREATE TABLE IF NOT EXISTS studio_run_shares (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        thread_id TEXT,
        token_sha256 TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        actor TEXT NOT NULL,
        access_count INTEGER NOT NULL DEFAULT 0,
        snapshot TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS studio_run_shares_by_run ON studio_run_shares (run_id, created_at);
    `);
    const row = db.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get();
    if (row === undefined) db.prepare("INSERT INTO studio_meta (key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
    else if (row.value !== SCHEMA_VERSION) {
      throw new Error(`Studio dev store schema version is not supported by this omega dev (expects ${SCHEMA_VERSION}).`);
    }
    admission?.then();
    admission?.check();
  });
}

/** The admission a store opened for admission won: its deployment, its runtime's key and the generation its CAS committed. */
interface AdmissionClaim { readonly deploymentId: string; readonly identity: string; readonly generation: number }

/** The ownership gates of a store opened for admission: a CAS that commits through them is that store's claim. */
class AdmissionRevisionOwnership extends RevisionOwnership {
  constructor(db: SqliteConnection, private readonly won: (claim: AdmissionClaim) => void) { super(db); }

  override activate(identity: RuntimeIdentity, generation: number, sequence: number, registerMilliseconds?: number, election?: ElectionRequest): number {
    const runtime = copyRuntimeIdentity(identity);
    const committed = super.activate(runtime, generation, sequence, registerMilliseconds, election);
    const key = runtimeKey(runtime);
    if (key === null) throw new Error("Revision ownership lost");
    this.won({ deploymentId: runtime.deploymentId, identity: key, generation: committed });
    return committed;
  }
}

/**
 * The child checkpoint store of a store opened for admission. Core's SQLite store creates its tables when it opens, so this one
 * refuses every call before migrate() (after the admission CAS) has opened it, and then hands each call to it.
 */
class AdmissionChildCheckpoints implements WorkflowChildCheckpointStore {
  /** The store file, as core's SQLite store gives it to a worker; undefined before migrate() opened that store. */
  location: string | undefined = undefined;
  private store: SqliteWorkflowChildCheckpointStore | undefined = undefined;

  get opened(): boolean { return this.store !== undefined; }

  attach(store: SqliteWorkflowChildCheckpointStore): void {
    this.store = store;
    this.location = store.location;
  }

  private target(): SqliteWorkflowChildCheckpointStore {
    if (this.store === undefined) throw new Error("The child checkpoint store of a store opened for admission opens in migrate(), after its admission CAS");
    return this.store;
  }

  async recordChild(...args: Parameters<WorkflowChildCheckpointStore["recordChild"]>): Promise<void> { return this.target().recordChild(...args); }
  async appendChildCheckpoints(...args: Parameters<NonNullable<WorkflowChildCheckpointStore["appendChildCheckpoints"]>>): Promise<void> {
    return this.target().appendChildCheckpoints(...args);
  }
  async linkCheckpoints(...args: Parameters<WorkflowChildCheckpointStore["linkCheckpoints"]>): Promise<void> { return this.target().linkCheckpoints(...args); }
  async childCheckpoints(...args: Parameters<WorkflowChildCheckpointStore["childCheckpoints"]>): ReturnType<WorkflowChildCheckpointStore["childCheckpoints"]> {
    return this.target().childCheckpoints(...args);
  }
  async childRunId(...args: Parameters<WorkflowChildCheckpointStore["childRunId"]>): ReturnType<WorkflowChildCheckpointStore["childRunId"]> { return this.target().childRunId(...args); }
  async deleteRun(...args: Parameters<WorkflowChildCheckpointStore["deleteRun"]>): Promise<void> { return this.target().deleteRun(...args); }
  async size(): Promise<number> { return this.target().size(); }
}
