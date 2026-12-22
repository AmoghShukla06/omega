import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import { withoutDurableRunSignal } from "./runs-file-input.js";
import path from "node:path";
import { contextRepairPolicyChanged } from "./context-repair-policy-revisions.js";
import {
  filterAppProofDriftWorkerRuns,
  isAppProofDriftWorkerRunRecord,
  type AppProofBundleDriftWorkerRunFilter,
  type AppProofBundleDriftWorkerRunRecord,
  type AppProofBundleDriftWorkerRunStore
} from "./app-proof-drift-worker.js";
import {
  makeEntry as makeAuditLogEntry,
  selectEntries as selectAuditLogEntries,
  type OmegaAuditLogEntry,
  type OmegaAuditLogFilter,
  type OmegaAuditLogRecordOptions,
  type OmegaAuditLogStore
} from "./audit-log-store.js";
import {
  contextRepairPolicyRecordToJson,
  createContextRepairPolicyRecord,
  planContextRepairPolicyWrite,
  filterContextRepairPolicyRecords,
  reviewContextRepairPolicyRecord,
  type ContextRepairPolicyCreateInput,
  type ContextRepairPolicyRecord,
  type ContextRepairPolicyRecordFilter,
  type ContextRepairPolicyReviewInput,
  type ContextRepairPolicyStore
} from "./contexts.js";
import {
  createOmegaDelegatedWorkArtifactRecord,
  filterOmegaDelegatedWorkArtifactRecords,
  isOmegaDelegatedWorkArtifactRecord,
  omegaDelegatedWorkArtifactRecordToJson,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  type OmegaDelegatedWorkArtifactRecordFilter,
  type OmegaDelegatedWorkArtifactStore
} from "./delegated-work-store.js";
import {
  filterOmegaDurableTaskJournalRecords,
  isOmegaDurableTaskJournalRecord,
  mergeOmegaDurableTaskJournalRecord,
  normalizeOmegaDurableTaskJournalRecord,
  omegaDurableTaskJournalRecordToJson,
  type OmegaDurableTaskJournalFilter,
  type OmegaDurableTaskJournalRecord,
  type OmegaDurableTaskJournalRecordInput,
  type OmegaDurableTaskJournalStore
} from "./durable-task-journal-store.js";
import {
  appProofBundleRecordToJson,
  createAppProofBundleRecord,
  createEvalRunRecord,
  createEvalSuiteRecord,
  createSimulationScenarioRecord,
  createWorkflowEvalRunRecord,
  createWorkflowEvalSuiteRecord,
  evalRunRecordToJson,
  evalSuiteRecordToJson,
  filterAppProofBundleRecords,
  filterEvalRunRecords,
  filterEvalSuiteRecords,
  filterSimulationScenarioRecords,
  filterWorkflowEvalRunRecords,
  filterWorkflowEvalSuiteRecords,
  isAppProofBundleRecord,
  isEvalRunRecord,
  isEvalSuiteRecord,
  isSimulationScenarioRecord,
  isWorkflowEvalRunRecord,
  isWorkflowEvalSuiteRecord,
  latestAppProofBundleRecord,
  latestEvalSuiteRecord,
  latestSimulationScenarioRecord,
  latestWorkflowEvalSuiteRecord,
  normalizePersistedAppProofBundleRecord,
  simulationScenarioRecordToJson,
  workflowEvalRunRecordToJson,
  workflowEvalSuiteRecordToJson,
  type AppProofBundleRecord,
  type AppProofBundleRecordCreateInput,
  type AppProofBundleRecordFilter,
  type EvalRegistry,
  type EvalRunRecord,
  type EvalRunRecordFilter,
  type EvalRunRecordInput,
  type EvalSuiteRecord,
  type EvalSuiteRecordCreateInput,
  type EvalSuiteRecordFilter,
  type SimulationScenarioRecord,
  type SimulationScenarioRecordCreateInput,
  type SimulationScenarioRecordFilter,
  type WorkflowEvalRunRecord,
  type WorkflowEvalRunRecordFilter,
  type WorkflowEvalRunRecordInput,
  type WorkflowEvalSuiteRecord,
  type WorkflowEvalSuiteRecordCreateInput,
  type WorkflowEvalSuiteRecordFilter
} from "./eval-registry.js";
import { createId, nowIso } from "./id.js";
import { runWithColdInitRetry } from "./sqlite-brain-memory.js";
import { createLearningItem, isLearningItem, learningStoreWriteGate, type LearningStore, type LearningStoreOptions } from "./learning.js"; import { stripErrorDerivedTrendGroupKey } from "./learning-trend-key.js";
import {
  filterModelRoutePolicyDriftWorkerRuns,
  isModelRoutePolicyDriftWorkerRunRecord,
  type ModelRoutePolicyDriftWorkerRunFilter,
  type ModelRoutePolicyDriftWorkerRunRecord,
  type ModelRoutePolicyDriftWorkerRunStore
} from "./model-route-drift-worker.js";
import { parseOmegaOperationAuthorization, type OmegaOperationAuthorization } from "./operation-authorization.js";
import {
  filterOnlineEvalWorkerRuns,
  isOnlineEvalWorkerRunRecord,
  type AgentReleaseOnlineEvalWorkerRunFilter,
  type AgentReleaseOnlineEvalWorkerRunRecord,
  type AgentReleaseOnlineEvalWorkerRunStore
} from "./online-eval-worker.js";
import {
  createOmegaProofReceiptRecord,
  filterOmegaProofReceiptRecords,
  isOmegaProofReceiptRecord,
  omegaProofReceiptRecordToJson,
  type OmegaProofReceiptRecord,
  type OmegaProofReceiptRecordCreateInput,
  type OmegaProofReceiptRecordFilter,
  type OmegaProofReceiptStore
} from "./proof-receipt-store.js";
import {
  agentReleaseRecordToJson,
  createAgentReleaseRecord,
  filterAgentReleases,
  isAgentReleaseRecord,
  sortedAgentReleases,
  type AgentReleaseCreateInput,
  type AgentReleaseEnvironment,
  type AgentReleaseFilter,
  type AgentReleaseRecord,
  type AgentReleaseRegistry
} from "./releases.js";
import {
  checkpointDurableRunRecord,
  createDurableRunRecord,
  DurableRunClaimError,
  isDurableRunRecord,
  patchDurableRunRecord,
  parkedDurableRunRecord,
  recoveredDurableRunRecord,
  type DurableRunCheckpoint,
  type DurableRunCreate,
  type DurableRunClaimResult,
  type DurableRunDuplicateCheck,
  type DurableRunPatch,
  type DurableRunRecord,
  type DurableRunStatus,
  type DurableRunStore
} from "./runs.js";
import {
  assertMemorySnapshotBundleIntact, createMemoryBlock,
  assertMemorySnapshotRestoreAllowed, createMemoryLink,
  createMemoryProjection,
  createMemoryRecord, learningItemStoredContent, refuseBlockedMemoryWrites, screenLearningItemWrite, type MemoryStoreWriteGateOption,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  isMemoryRecord, memoryActorOptions, memoryOperationActor, memoryRowReadable, memoryAdministratorFilter, memoryAdministratorWriteAudit, memoryAuditedDeleteCall, memoryRestoreBundle, memoryDeleteAuditEntry, memoryDeleteCallMayDelete, memoryCallerList, memoryCallerQuery, memoryCallerRecord, resolveMemoryTenancy, memoryAdministratorBlock, memoryCallId, checkMemoryHeldTenantIdRewrite, memoryHeldTenantIdRewrite, type MemoryHeldTenantIdRewriteOptions, type MemoryHeldTenantIdTargets,
  memorySnapshotBundleToJson,
  memoryVersionSnapshotToJson,
  updateMemoryBlock,
  type MemoryBlock,
  type MemoryBlockCreateInput,
  type MemoryBlockFilter,
  type MemoryBlockUpdateInput,
  type MemoryConnector,
  type MemoryConnectorDescriptor,
  type MemoryLink,
  type MemoryLinkCreateInput,
  type MemoryOperation,
  type MemoryOperationActor,
  type MemoryOperationFilter,
  type MemoryOperationKind,
  type MemoryProjection,
  type MemoryProjectionOptions,
  type MemorySnapshotBundle,
  type MemorySnapshotExportOptions,
  type MemorySnapshotRestoreOptions,
  type MemoryStoreMutationOptions, type MemoryDeleteOptions, type MemoryListOptions, type MemoryTenancy,
  memoryOperationHasErasureContent, memoryBlockOperationHasContent, type MemoryBlockErasureResult, resolveMemoryStoreWriteGate, stripTombstoneAuditMarks, isTombstoneAuditEntry, tombstoneAuditEntryFields, rekeyTombstoneAuditEntryIds, MEMORY_TOMBSTONE_AUDIT_ENTRY_IDS, MEMORY_ERASED_RECORD_PLACES, erasureEntryWriteGuard, erasureSnapshotEntryWritable, noteErasedRecordPlace, noteErasureOwnDeletePlace, erasureRestoreRelandedIds, MEMORY_RESTORE_RELANDED_KEY,
  type MemoryVersionSnapshot,
  type MemoryVersionSnapshotOptions
} from "@omega/memory/stores";
import type { JsonObject, JsonValue, LearningItem, MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "./types.js";
import { DEFAULT_SQLITE_RECALL_CANDIDATE_LIMIT, searchSqliteMemory, sqliteMemoryLegs, type SqliteMemoryLegs, type SqliteMemoryStoreOptions } from "./sqlite-memory-legs.js"; import type { MemorySelector } from "@omega/memory/machinery";
import type { AgentWorkflowRunStatus } from "./workflow.js"; import { checkedWorkflowThreadId, workflowThreadQuery } from "./workflow-thread-index.js";
import {
  isWorkflowRunRecord,
  normalizeWorkflowRunRecord,
  listWorkflowRunsOrdered, prunedWorkflowRunRecord, workflowThreadPruneKeep, type WorkflowThreadDeletion, type WorkflowThreadPruneQuery,
  type WorkflowRunCandidate,
  type WorkflowRunListQuery,
  workflowRunRecord,
  type WorkflowRunCreate,
  applyCheckpointAppendToRecord,
  type WorkflowRunCheckpointAppend,
  type WorkflowRunExpiryCandidate,
  type WorkflowRunMetadataIndexKey,
  type WorkflowRunRecord,
  type WorkflowRunStore
} from "./workflow-runs.js";

/** Options for the SQLite-backed stores. */
export interface SqliteStoreOptions {
  /**
   * How long a statement waits for a lock held by another connection, in milliseconds, before it
   * fails with "database is locked" (SQLite's busy timeout).
   *
   * @default 5000
   */
  readonly timeoutMs?: number;
  /** Synchronous ownership check on the workflow-run store's connection, inside its write transaction; must throw to refuse and return undefined. */
  readonly workflowRunOwnershipGuard?: (db: SqliteDatabase, id: string, expectedOwner: unknown) => void;
}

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

export class SqliteMemoryStore implements MemoryConnector {
  /** `restoreSnapshot` compares `expectedStateFingerprint` inside its `BEGIN IMMEDIATE` transaction; a consolidation apply may rely on it. */
  readonly restoreChecksExpectedState = true as const;
  private inTransaction = false; private walResidual = false; readonly perSearchSelector = true as const; private readonly ingestSeqState: SqliteIngestSeqState = { next: 0, dataVersion: undefined }; // on this line so no line below it moves

  private constructor(private readonly db: SqliteDatabase, private readonly legs: SqliteMemoryLegs = {}, readonly tenancy: MemoryTenancy = "single-org", private readonly dbPath?: string) { Object.defineProperty(this, Symbol.for("omega.memory.store-write-gate"), { value: resolveMemoryStoreWriteGate(legs.writeGate) ?? false }); Object.defineProperty(this, Symbol.for("omega.memory.guarded-tenant-redaction"), { value: Object.freeze({ read: (id: string) => ({ record: this.memoryRecord(id), operations: this.listOperationsSync() }) }) }); Object.defineProperty(this, MEMORY_ERASED_RECORD_PLACES, { value: () => ({ get: (id: string) => sqliteErasedPlace(this.db, id), set: (id: string, place: readonly string[]) => sqliteNoteErasedPlace(this.db, id, place) }) }); Object.defineProperty(this, Symbol.for("omega.memory.erasureCounts"), { value: () => sqliteErasureCounts(this.db) }); if (dbPath !== undefined) Object.defineProperty(this, Symbol.for("omega.memory.storePath"), { value: dbPath }); /* v3 F2: the place book of the erased ids, in the database */ }

  static async open(databasePath: string, options: SqliteMemoryStoreOptions = {}): Promise<SqliteMemoryStore> {
    const tenancy = resolveMemoryTenancy(options.tenancy), db = await openDatabase(databasePath, options, (opened) => { setupMemorySchema(opened, databasePath); setupSqliteMemoryErasedSchema(opened); }); // checked first
    const resolvedPath = databasePath === ":memory:" || databasePath === "" || databasePath.startsWith("file:") ? undefined : path.resolve(databasePath); return attachSqliteFindLive(new SqliteMemoryStore(db, sqliteMemoryLegs(options), tenancy, resolvedPath), db, tenancy);
  }

  async put(
    record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
    opts?: MemoryStoreMutationOptions
  ): Promise<MemoryRecord> {
    const initial = createMemoryRecord(memoryCallerRecord(record, this.tenancy), this.legs);
    const actorOpts = memoryActorOptions(opts, "put"); // multi-tenant: a record naming no orgId is refused first; S4c round 3: then the actor's ids
    return await enqueueSqliteGroupCommitPut(
      this,
      () => this.transaction.bind(this),
      () => ({ next: this.ingestSeqState.next, dataVersion: this.ingestSeqState.dataVersion }),
      (snap) => { this.ingestSeqState.next = snap.next; this.ingestSeqState.dataVersion = snap.dataVersion; },
      () => {
        let saved = initial;
        if (this.legs.ingestSeq === true) {
          saved = withIngestSeq(
            saved,
            claimSqliteIngestSeq(
              this.ingestSeqState,
              Number(asRow(this.db.prepare("PRAGMA data_version").get()).data_version ?? 0),
              () => this.listRecordsSync()
            )
          );
        }
        this.insertMemoryRecord(saved); // the opt-in ingest sequence, read and stamped inside the write transaction
        this.recordOperation("record.put", {
          ...ownActorOption(actorOpts), // the options' own actor: an inherited one never names the writer
          memoryId: saved.id,
          loggedOrg: ownField(saved, "orgId"),
          after: memoryRecordToJson(saved)
        });
        return saved;
      }
    );
  }

  async search(given: MemoryQuery, selection?: { readonly selector?: MemorySelector; readonly pickLimit?: number }): Promise<MemorySearchResult[]> {
    const query = memoryCallerQuery(given, this.tenancy); // multi-tenant: the query is checked before the database is read
    await flushSqlitePendingPuts(this);
    // A scope-index scan orders by scope/rowid; after ANALYZE the old query can instead choose a table scan, ordered by rowid alone. Inspect its plan without reading records to preserve ties.
    const scopeOrdered = query.scopes.length <= 1 || this.db
      .prepare(`EXPLAIN QUERY PLAN SELECT * FROM omega_memory WHERE scope IN (${query.scopes.map(() => "?").join(", ")})`)
      .all(...query.scopes)
      .some((row) => stringColumn(asRow(row), "detail").includes("omega_memory_scope_idx"));
    const searchSql = memorySearchSql(query, scopeOrdered), limit = this.legs.candidateLimit ?? DEFAULT_SQLITE_RECALL_CANDIDATE_LIMIT;
    const load = () => memoryCandidateRows(searchSql, query, limit, this.db)
      .map(memoryFromRow)
      .filter(memoryRowReadable); // S4c round 3: a row that is not a record is skipped and reported (MemoryUnreadableRecordWarning)
    return searchSqliteMemory(load(), query, this.legs, selection, async () => load());
  }

  async [Symbol.for("omega.memory.applyDreamRollback")](patch: {
    readonly deleteIds: readonly string[];
    readonly restoreUpdated: readonly { readonly id: string; readonly before: MemoryRecord; readonly afterSha256?: string }[];
    readonly restorePurged: readonly MemoryRecord[];
  }): Promise<{ readonly skippedRecordIds: readonly string[] }> {
  for (const id of patch.deleteIds) memoryCallId(id, "applyDreamRollback", "record id"); // the one boundary, before any statement
  for (const item of patch.restoreUpdated) memoryCallId(item.id, "applyDreamRollback", "record id");
  for (const rec of patch.restorePurged) memoryCallId(rec.id, "applyDreamRollback", "record id");
  const stableStringify = (value: unknown): string => {
    if (value === null) return "null";
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
    if (Array.isArray(value)) return "[" + value.map((v) => (v === undefined ? "null" : stableStringify(v))).join(",") + "]";
    if (typeof value === "object") {
      const obj = value as Record<string, unknown>;
      const parts: string[] = [];
      for (const k of Object.keys(obj).sort()) {
        const desc = Object.getOwnPropertyDescriptor(obj, k);
        if (desc === undefined || !Object.hasOwn(desc, "value") || desc.value === undefined) continue;
        parts.push(JSON.stringify(k) + ":" + stableStringify(desc.value));
      }
      return "{" + parts.join(",") + "}";
    }
    return "null";
  };
    const skipped: string[] = [];
    this.transaction(() => {
      for (const id of patch.deleteIds) {
        this.db.prepare("DELETE FROM omega_memory WHERE id = ?").run(id);
      }
      for (const item of patch.restoreUpdated) {
        const curr = this.memoryRecord(item.id);
        const erased = this.db.prepare("SELECT 1 FROM omega_memory_erased_ids WHERE id = ? LIMIT 1").get(item.id) !== undefined;
        if (curr === undefined || erased || (item.afterSha256 !== undefined && createHash("sha256").update(stableStringify(curr)).digest("hex") !== item.afterSha256)) {
          skipped.push(item.id);
          continue;
        }
        this.db.prepare("DELETE FROM omega_memory WHERE id = ?").run(item.id);
        this.insertMemoryRecord(item.before);
      }
      for (const rec of patch.restorePurged) {
        if (this.memoryRecord(rec.id) !== undefined) {
          skipped.push(rec.id);
          continue;
        }
        this.db.prepare("DELETE FROM omega_memory_erased_ids WHERE id = ?").run(rec.id);
        this.insertMemoryRecord(rec);
      }
    });
    return { skippedRecordIds: skipped };
  }


  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    await flushSqlitePendingPuts(this);
    const rows = () => {
      // Push down narrow indexed predicates when identity is supplied and allTenants is not requested.
      const given = options !== null && typeof options === "object";
      const allTenants = given ? ownField(options, "allTenants") : undefined;
      const identity = given ? ownField(options, "identity") : undefined;
      if (allTenants !== true && identity !== null && typeof identity === "object") {
        const clauses: string[] = [];
        const params: unknown[] = [];
        if (scope !== undefined) {
          clauses.push("scope = ?");
          params.push(scope);
        }
        const orgId = ownField(identity, "orgId");
        if (this.tenancy === "multi-tenant" && typeof orgId === "string" && orgId.length > 0) {
          // Include org-less records (org_id IS NULL) and global records so memoryCallerList
          // applies the exact visibility law (e.g. org-less user notes for an org-tagged owner).
          clauses.push("(org_id = ? OR org_id IS NULL OR scope = 'global')");
          params.push(orgId);
        }
        if (clauses.length > 0) {
          return this.db.prepare(`SELECT * FROM omega_memory WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, rowid ASC`).all(...params);
        }
      }
      return scope === undefined
        ? this.db.prepare("SELECT * FROM omega_memory ORDER BY created_at ASC, rowid ASC").all()
        : this.db.prepare("SELECT * FROM omega_memory WHERE scope = ? ORDER BY created_at ASC, rowid ASC").all(scope);
    };
    return memoryCallerList(options, () => rows().map(memoryFromRow).filter(memoryRowReadable), this.tenancy, scope); // S4c round 3: a row that is not a record is reported
  }

  /** Indexed O(session size) lookup of records belonging to `sessionId` (top-level `session_id` or `metadata.sessionId`). */
  async listSessionRecords(
    sessionId: string,
    scope?: MemoryScope,
    options?: MemoryListOptions
  ): Promise<MemoryRecord[]> {
    memoryCallId(sessionId, "listSessionRecords", "sessionId"); await flushSqlitePendingPuts(this); const rows = () => { // the boundary's TypeError before any read, never node:sqlite's
      if (scope !== undefined) {
        return this.db
          .prepare(
            "SELECT * FROM (" +
              "SELECT *, rowid AS _rid FROM omega_memory WHERE scope = ? AND session_id = ? " +
              "UNION " +
              "SELECT *, rowid AS _rid FROM omega_memory WHERE scope = ? AND json_extract(metadata_json, '$.sessionId') = ?" +
              ") ORDER BY created_at ASC, _rid ASC"
          )
          .all(scope, sessionId, scope, sessionId);
      }
      return this.db
        .prepare(
          "SELECT * FROM (" +
            "SELECT *, rowid AS _rid FROM omega_memory WHERE session_id = ? " +
            "UNION " +
            "SELECT *, rowid AS _rid FROM omega_memory WHERE json_extract(metadata_json, '$.sessionId') = ?" +
            ") ORDER BY created_at ASC, _rid ASC"
        )
        .all(sessionId, sessionId);
    };
    return memoryCallerList(options, () => rows().map(memoryFromRow).filter(memoryRowReadable), this.tenancy, scope);
  }

  async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    const call = memoryAuditedDeleteCall(opts, this.tenancy, id), redact = opts?.redactContent === true; sqliteRefuseNulIds([id], "delete"); // the options, read once, and the id (S4c round 2); redactContent is read once, for the erased list and the log entry alike
    // The record, the ownership check, its organization, the log's `before` and the result are all read inside BEGIN IMMEDIATE, so nothing
    // between the check and the delete can move the record to another organization (a restore that re-homes it commits before or after, never between).
    const outcome = this.transaction((): "deleted" | "absent" | "refused" => {
      const existing = this.memoryRecord(id);
      if (existing === undefined) return "absent";
      if (!memoryDeleteCallMayDelete(call, existing)) return "refused";
      this.db.prepare("DELETE FROM omega_memory WHERE id = ?").run(id); if (redact) { rewriteMemoryTextIndexBoundaryKeys(this.db); recordSqliteErasedId(this.db, id, ownField(existing, "orgId")); noteErasedRecordPlace(this, existing, true); noteSqliteErasureCount(this.db, id); } // r5 R-1: only an erasure pays for the rebuild; a plain delete leaves the index-dirty marker set (trigger), and a later erase or listing of the absent id rebuilds while it is set; the erased id is listed in this transaction (P1-1: its place is noted for the redaction that follows); review P0: secure-delete leaves the page-boundary keys
      // `redactContent` logs the delete with no content and no digest of it: SQLite holds no key, so it drops every
      // content-derived value at erase (the in-memory and file stores keep digests, keyed or not).
      this.recordOperation("record.delete", {
        ...memoryDeleteAuditEntry(call),
        memoryId: id, loggedOrg: ownField(existing, "orgId"),
        ...(redact
          ? { metadata: sqliteRedactedMetadata() }
          : { before: memoryRecordToJson(existing) })
      });
      return "deleted";
    });
    if (outcome === "absent") return redact ? this.tombstoneAbsentId(id, call, opts) : false; // an erase of an id with no live record still lists the id
    if (outcome === "refused") return false;
    this.truncateWal(); if (redact) await notifySqliteErasureListeners(this, id, this.dbPath);
    return true;
  }

  /** Fold the WAL into the main file and empty it, so pages from before a delete or redaction do not outlive it. */
  private truncateWal(): void {
    if (this.inTransaction) return;
    // C3: a reader that blocks the checkpoint past a bounded wait leaves the older page images in the WAL; the store reports
    // that as a physical erasure residual instead of certifying the erase. An in-memory database has no WAL and reports none.
    this.walResidual = !checkpointSqliteWal(this.db);
  }
  /** Whether the last delete or redaction left page images in the WAL that a blocked checkpoint could not fold (C3). */
  physicalErasureResidual(): boolean { return this.walResidual; }

  /**
   * Scrub associated audit payloads, including metadata-only rows, keeping only structural audit keys,
   * fingerprints and a `redacted` marker. Rewrites those rows in place, which is the point of an erasure.
   * Returns how many entries it scrubbed; a second call finds none.
   */
  async redactMemoryOperations(memoryId: string, options?: { readonly includeLinks?: boolean }): Promise<number> {
    memoryCallId(memoryId, "redactMemoryOperations", "memoryId"); let newlyListed = false; const scrubbed = this.transaction(() => { const had = this.db.prepare("SELECT 1 AS present FROM omega_memory_erased_ids WHERE id = ? LIMIT 1").get(memoryId) !== undefined; const count = this.redactSqliteOperationRows(memoryId, options); newlyListed = !had && this.db.prepare("SELECT 1 AS present FROM omega_memory_erased_ids WHERE id = ? LIMIT 1").get(memoryId) !== undefined; return count; }); this.truncateWal(); if (newlyListed) await notifySqliteErasureListeners(this, memoryId, this.dbPath); return scrubbed; } /** The scrub itself, in the caller's transaction and without the checkpoint: `redactMemoryOperations` runs it in its own, and a restore runs it in the restore's, so the text is gone in the commit that wrote it. */ private redactSqliteOperationRows(memoryId: string, options?: { readonly includeLinks?: boolean }): number { if (!sqliteTenantRedactionAllowed(options, this.memoryRecord(memoryId), () => this.listOperationsSync())) return 0; if (this.memoryRecord(memoryId) === undefined) { const unlisted = this.db.prepare("SELECT 1 AS present FROM omega_memory_erased_ids WHERE id = ? LIMIT 1").get(memoryId) === undefined; noteErasureOwnDeletePlace(this, memoryId, this.listOperationsSync(), () => this.db.prepare("SELECT * FROM omega_memory").all().map(memoryFromRow), options); if (unlisted) { recordSqliteErasedId(this.db, memoryId, undefined); noteSqliteErasureCount(this.db, memoryId); } } /* v3.8 H5 (review #18486 F-2, 57657cd9 R3(a) class): an erase of an id with no live record that is not on the list lists it, as the in-memory and file stores do, so a restore refuses it; H6 (review #18593 O-1, 57657cd9 R3(b)): first it notes the place its own newest store-written delete gives (the one predicate: the single-organization gate, not through a tenant view, not an import- or restore-carried entry), before the scrub below reduces that delete to a stub, so the snapshot entries of the id's own life are written as the erase of a live record writes them; H7 (review #18710 P-1, fi-security 854904c1): a listed id with no place gets that note too (a tenant view's call lists an id and places nothing), and the note refuses a call through a tenant view and an id that has a place */ // Recheck under BEGIN IMMEDIATE, not through a tenant-filtered list.
      if (this.memoryRecord(memoryId) === undefined) rebuildMemoryTextIndexIfDirty(this.db); return this.scrubSqliteOperationRows([memoryId], options, true); // r5 R-1 (listed id): a record a plain delete removed may keep page-boundary keys, listed or not; the marker decides, not the erased list; P1-1: an erase writes no row of another tenant or scope
  }

  /** One pass over the log for the union of `ids` (an erase passes one, a restore every erased id its bundle names): the rows that hold content of an id, and the digest-only rows that name one, are reduced; then the snapshot entries are rewritten in place. */
  private scrubSqliteOperationRows(ids: readonly string[], options?: { readonly includeLinks?: boolean }, guarded = false, landed?: ReadonlySet<string>): number { // v3.8h (R-9): `landed`, a restore's own rows (its snapshot.restore row and the entries it carried in): no erased text of a listed id lands in them
      const includeLinks = options?.includeLinks === true, exempt = this.tombstoneAuditEntryIdsSync(), named = new Set(ids), cites: MemoryOperation[] = [], erased = new Set([...sqliteErasedIdsWithoutRecord(this.db), ...ids]), held = this.db
        .prepare(`SELECT * FROM omega_memory_operations WHERE (${includeLinks ? "1 = 1" : "memory_id IN (SELECT value FROM json_each(?)) OR kind LIKE 'snapshot.%'"}) OR memory_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid`) // v3.8b (T1): in log order, which the own-row guard walks; a snapshot entry has no memory_id; review P2-1: the whole-row redaction takes it first; the ids with no live record: an earlier erase's rows
        .all(...(includeLinks ? [] : [JSON.stringify(ids)]), JSON.stringify([...erased])), all = held.map(memoryOperationFromRow), guards = guarded ? ids.map((id) => erasureEntryWriteGuard(this, id, sqliteWithoutEraseDeletes(this.db, all), (key) => this.memoryRecord(key), () => this.db.prepare("SELECT * FROM omega_memory").all().map(memoryFromRow), options)) : [], rows = all
        .filter((op) => {
          const mentioned = sqliteHeldStrings(op); // one walk of the row: only an id it holds can be named by it
          if (guarded && op.memoryId === undefined && op.kind.startsWith("snapshot.") && (op.before !== undefined || op.after !== undefined)) return false; const other = op.memoryId !== undefined && !erased.has(op.memoryId); if ((other && !guards.every((mayWrite) => mayWrite(op))) || (guarded && op.memoryId !== undefined && ids.includes(op.memoryId) && guards[ids.indexOf(op.memoryId)]?.(op) === false && landed?.has(op.id) !== true && !(op.kind === "record.delete" && op.before === undefined && sqliteEraseDeleteIds(this.db).has(op.id) && sqliteErasedPlace(this.db, op.memoryId) !== undefined))) return false; // P1-1: a row of another tenant or scope is not written; v3.7 (item 7, b2wn1-sqlite-own-history): the erased id's own rows pass its guard too (another holder's rows, another owner's snapshot); T-1 (r5): another record's own row (Bo's record.put that cites an erased id) is not reduced as a whole; only the embedded copies of the erased id are rewritten in place below; v3.8b (V5, T2): an erase reduces no snapshot row that holds a snapshot as a whole (it held other records, and a restore row it nulled reads as one that dropped them); the copies it may write are rewritten in place below, under the snapshot guard
          if (other && includeLinks && ids.some((id) => mentioned.has(id))) { const cited = sqliteRedactEmbeddedErasedCopies(op, named); if (ids.some((id) => memoryOperationHasErasureContent(cited, id, exempt))) return true; if (cited !== op) cites.push(cited); return false; } // a copy the in-place rewrite cannot reach falls back to the whole-row reduction
          return ids.some((id) => mentioned.has(id) && ((includeLinks && !other) || op.memoryId === id ? memoryOperationHasErasureContent(op, id, exempt) : sqliteSnapshotEntryHoldsRecordContent(op, id))) || sqliteDigestRowToDrop(op, erased, includeLinks, exempt, mentioned);
        }); // the store's own tombstone entries keep their audit fields
      const update = this.db.prepare(
        "UPDATE omega_memory_operations SET before_json = NULL, after_json = NULL, actor_agent_id = NULL, actor_user_id = NULL, metadata_json = ? WHERE id = ?"
      );
      for (const operation of rows) {
        if (isTombstoneAuditEntry(operation, exempt)) { const kept = tombstoneAuditEntryFields(operation); this.db.prepare("UPDATE omega_memory_operations SET before_json = NULL, after_json = NULL, block_id = NULL, link_id = NULL, actor_agent_id = ?, actor_user_id = ?, metadata_json = ? WHERE id = ?").run(kept.actorAgentId ?? null, kept.actorUserId ?? null, JSON.stringify(kept.metadata), operation.id); } else update.run(JSON.stringify(sqliteRedactedMetadata()), operation.id); /* no digest of the removed content or of the actor: SQLite holds no key */
      }
      const rewrite = this.db.prepare("UPDATE omega_memory_operations SET before_json = ?, after_json = ?, metadata_json = ? WHERE id = ?");
      for (const cited of cites) rewrite.run(cited.before === undefined ? null : JSON.stringify(cited.before), cited.after === undefined ? null : JSON.stringify(cited.after), cited.metadata === undefined ? null : JSON.stringify(cited.metadata), cited.id); // T-1 (r5): another record's row keeps its envelope, actor and every other byte
      return rows.length + cites.length + scrubErasedRecordFromSqliteSnapshotEntries(this.db, [...named], guarded ? (log, op, id) => landed?.has(op.id) === true || erasureSnapshotEntryWritable(this, id, sqliteWithoutEraseDeletes(this.db, log), op, (key) => this.memoryRecord(key), () => this.db.prepare("SELECT * FROM omega_memory").all().map(memoryFromRow), options) : undefined); // after the loop: only the snapshot entries the whole-row redaction left (version refs) are rewritten in place
  }

  describe(): MemoryConnectorDescriptor {
    return {
      id: "omega.memory.sqlite",
      name: "Omega SQLite shared memory connector",
      version: "0.2.0",
      capabilities: {
        backend: "sqlite",
        keywordSearch: true,
        vectorSearch: false,
        entityLinking: true,
        relationGraph: true,
        sharedBlocks: true,
        operationLog: true,
        versionedSnapshots: true,
        restorableSnapshots: true,
        transactions: true
      }
    };
  }

  async createBlock(block: MemoryBlockCreateInput, actor?: MemoryOperationActor): Promise<MemoryBlock> {
    const saved = createMemoryBlock(block); actor = memoryOperationActor(actor, "createBlock"); // S4c round 3: the actor's ids through the one boundary
    this.transaction(() => {
      this.insertMemoryBlock(saved);
      this.recordOperation("block.create", { ...(actor !== undefined ? { actor } : {}), blockId: saved.id, after: memoryBlockToJson(saved) });
    });
    return saved;
  }

  async updateBlock(id: string, patch: MemoryBlockUpdateInput, actor?: MemoryOperationActor): Promise<MemoryBlock> {
    patch = memoryAdministratorBlock(patch, "updateBlock"); actor = memoryOperationActor(actor, "updateBlock"); const current = this.memoryBlock(memoryCallId(id, "updateBlock", "block id")); // S4c round 2: the boundary's TypeError, never node:sqlite's
    if (!current) {
      throw new Error(`Unknown memory block: ${id}`);
    }
    if (current.readOnly && patch.content !== undefined && patch.content !== current.content) {
      throw new Error(`Memory block is read-only: ${id}`);
    }
    const updated = updateMemoryBlock(current, patch);
    this.transaction(() => {
      this.updateMemoryBlockRow(updated);
      this.recordOperation("block.update", {
        ...(actor !== undefined ? { actor } : {}),
        blockId: id,
        before: memoryBlockToJson(current),
        after: memoryBlockToJson(updated)
      });
    });
    return updated;
  } /** Delete a block and redact its `block.*` log rows in one transaction, then fold the WAL (`SupportsMemoryBlockErasure`). */ async eraseBlock(id: string): Promise<MemoryBlockErasureResult> { memoryCallId(id, "eraseBlock", "block id"); const result = this.transaction(() => { const found = changedRows(this.db.prepare("DELETE FROM omega_memory_blocks WHERE id = ?").run(id)) > 0; const rows = this.db.prepare("SELECT * FROM omega_memory_operations WHERE block_id = ?").all(id).map(memoryOperationFromRow).filter(memoryBlockOperationHasContent); const update = this.db.prepare("UPDATE omega_memory_operations SET before_json = NULL, after_json = NULL, actor_agent_id = NULL, actor_user_id = NULL, metadata_json = ? WHERE id = ?"); for (const operation of rows) update.run(JSON.stringify(sqliteRedactedMetadata()), operation.id); /* no digest: SQLite holds no key */ return { found, auditEntriesRedacted: rows.length }; }); this.truncateWal(); return result; }

  async listBlocks(filter: MemoryBlockFilter = {}): Promise<MemoryBlock[]> {
    filter = memoryAdministratorFilter(filter, "listBlocks");
    // An indexed miss is an empty array, not a reason to fall back to loading every block.
    const blocks = indexedManagedBlocks(this.db, filter) ?? this.listBlocksSync();
    return blocks.filter((block) => matchesMemoryBlockFilter(block, filter));
  }

  async attachBlock(id: string, agentId: string, actor?: MemoryOperationActor): Promise<MemoryBlock> {
    memoryCallId(agentId, "attachBlock", "agentId"); actor = memoryOperationActor(actor, "attachBlock"); const current = this.memoryBlock(memoryCallId(id, "attachBlock", "block id")); // S4c round 2: before the read
    if (!current) {
      throw new Error(`Unknown memory block: ${id}`);
    }
    const updated = updateMemoryBlock(current, { agentIds: uniqueStrings([...current.agentIds, agentId]) });
    this.transaction(() => {
      this.updateMemoryBlockRow(updated);
      this.recordOperation("block.attach", {
        ...(actor !== undefined ? { actor } : {}),
        blockId: id,
        before: memoryBlockToJson(current),
        after: memoryBlockToJson(updated)
      });
    });
    return updated;
  }

  async detachBlock(id: string, agentId: string, actor?: MemoryOperationActor): Promise<MemoryBlock> {
    memoryCallId(agentId, "detachBlock", "agentId"); actor = memoryOperationActor(actor, "detachBlock"); const current = this.memoryBlock(memoryCallId(id, "detachBlock", "block id")); // S4c round 2: a detach that would remove nothing refuses
    if (!current) {
      throw new Error(`Unknown memory block: ${id}`);
    }
    const updated = updateMemoryBlock(current, { agentIds: current.agentIds.filter((item) => item !== agentId) });
    this.transaction(() => {
      this.updateMemoryBlockRow(updated);
      this.recordOperation("block.detach", {
        ...(actor !== undefined ? { actor } : {}),
        blockId: id,
        before: memoryBlockToJson(current),
        after: memoryBlockToJson(updated)
      });
    });
    return updated;
  }

  async createLink(link: MemoryLinkCreateInput, actor?: MemoryOperationActor): Promise<MemoryLink> {
    const saved = createMemoryLink(link); sqliteRefuseNulIds([saved.sourceId, saved.targetId], "createLink"); actor = memoryOperationActor(actor, "createLink"); // S4c round 3: the actor's ids through the one boundary
    this.transaction(() => {
      this.insertMemoryLink(saved);
      this.recordOperation("link.create", { ...(actor !== undefined ? { actor } : {}), linkId: saved.id, after: memoryLinkToJson(saved) });
    });
    return saved;
  }

  async deleteLink(id: string, actor?: MemoryOperationActor): Promise<boolean> {
    actor = memoryOperationActor(actor, "deleteLink"); const existing = this.memoryLink(memoryCallId(id, "deleteLink", "link id")); // S4c round 2: the id through the one boundary, before the read
    if (!existing) {
      return false;
    }
    this.transaction(() => {
      this.db.prepare("DELETE FROM omega_memory_links WHERE id = ?").run(id);
      this.recordOperation("link.delete", { ...(actor !== undefined ? { actor } : {}), linkId: id, before: memoryLinkToJson(existing) });
    });
    return true;
  }

  async listLinks(): Promise<MemoryLink[]> {
    return this.db
      .prepare("SELECT * FROM omega_memory_links ORDER BY created_at ASC, rowid ASC")
      .all()
      .map(memoryLinkFromRow);
  }

  async listOperations(filter: MemoryOperationFilter = {}): Promise<MemoryOperation[]> {
    filter = memoryAdministratorFilter(filter, "listOperations"); await flushSqlitePendingPuts(this); const operations = this.db // S4c round 2: its record, block, link and actor ids, before the read
      .prepare("SELECT * FROM omega_memory_operations ORDER BY created_at ASC, rowid ASC")
      .all()
      .map(memoryOperationFromRow)
      .filter((operation) => matchesMemoryOperationFilter(operation, filter));
    return operations.slice(Math.max(0, operations.length - (filter.limit ?? operations.length)));
  }

  async project(options: MemoryProjectionOptions = {}): Promise<MemoryProjection> {
    options = memoryAdministratorFilter(options, "project"); return createMemoryProjection({  // S4c repair: its scope and tenant ids through the one boundary, before the database is read
      records: await this.list(ownField(options, "scope"), { allTenants: true }),
      blocks: await this.listBlocks(memoryBlockFilterFromProjection(options)),
      links: await this.listLinks(),
      operations: ownField(options, "includeOperations") === false ? [] : await this.listOperations({ limit: 100 }),
      options
    });
  }

  async snapshot(options: MemoryVersionSnapshotOptions = {}): Promise<MemoryVersionSnapshot> {
    options = memoryAdministratorFilter(options, "snapshot"); const blockFilter = memoryAdministratorFilter(memoryBlockFilterFromProjection(options), "listBlocks"); // S4c repair: its scope and tenant ids through the one boundary, before the database is read
    return this.transaction(() => { // RD-1: the read and the snapshot.create write are one BEGIN IMMEDIATE transaction, with no await between them, so an erase on another connection commits before the read or after the write (its scrub then rewrites the entry), never in between
      const snapshot = createMemoryVersionSnapshot({
        records: this.filteredRecords(options),
        blocks: this.listBlocksSync().filter((block) => matchesMemoryBlockFilter(block, blockFilter)),
        operations: this.listOperationsSync(),
        ...(options.label !== undefined ? { label: options.label } : {}),
        ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
      });
      this.recordOperation("snapshot.create", {
        after: memoryVersionSnapshotToJson(snapshot),
        ...(ownField(options, "metadata") !== undefined ? { metadata: ownField(options, "metadata")! } : {})
      });
      return snapshot;
    });
  }

  async exportSnapshot(options: MemorySnapshotExportOptions = {}): Promise<MemorySnapshotBundle> {
    options = memoryAdministratorFilter(options, "exportSnapshot"); refuseUnappliedExportFilter(options); const snapshot = await this.snapshot(options);  // S4c repair: its scope and tenant ids through the one boundary, before the database is read
    const records = this.filteredRecords(options);
    const blocks = await this.listBlocks(memoryBlockFilterFromProjection(options));
    const links = memoryLinksForSnapshot(await this.listLinks(), records, blocks);
    const operations = ownField(options, "includeOperations") === false ? [] : memoryOperationsForExport(options, await this.listOperations(), { records, blocks, links }, () => ({ recordIds: sqliteHeldIds(this.db, "omega_memory"), blockIds: sqliteHeldIds(this.db, "omega_memory_blocks"), linkIds: sqliteHeldIds(this.db, "omega_memory_links") })); /* a filtered export carries only its scope's entries */ const erased = ownField(options, "scope") === undefined && ownField(options, "agentId") === undefined && ownField(options, "ownerId") === undefined && ownField(options, "workspaceId") === undefined ? await this.erasedIds() : []; // the erased-id list leaves with an unscoped bundle, as the file store's does: ids only, no content; a listed id cannot be shown to belong to a scoped export's owner
    return createMemorySnapshotBundle({
      snapshot,
      records,
      blocks,
      links,
      operations, erasedIds: erased, // always an own list (empty when nothing is erased): the bundle reads no erasedIds through a prototype, and an empty list is sealed as none, so the bundle and its fingerprint keep their shape
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
    });
  }

  async restoreSnapshot(given: MemorySnapshotBundle, options: MemorySnapshotRestoreOptions = {}): Promise<MemoryVersionSnapshot> {
    options = memoryActorOptions(options, "restoreSnapshot"); const bundle = await memoryRestoreBundle(given, options, (entry) => this.transaction(() => this.recordOperation("snapshot.restore", entry))); assertMemorySnapshotBundleIntact(bundle, options); sqliteRefuseNulIds([...bundle.records.map((record) => record.id), ...((ownField(bundle, "erasedIds") as readonly unknown[] | undefined) ?? []), ...(bundle.blocks ?? []).map((block) => block.id), ...(bundle.links ?? []).flatMap((link) => [link.id, link.sourceId, link.targetId]), ...(ownField(options, "replaceOperations") === true ? (bundle.operations ?? []).flatMap((operation) => [operation.id, operation.memoryId, operation.blockId, operation.linkId]) : [])], "restoreSnapshot"); /* S4c: refuse a tampered bundle before anything is deleted; the gate screens the records the restore changes, in the transaction */ let restored: MemoryVersionSnapshot | undefined;
    this.transaction(() => {
      const state = sqliteMemoryRestoreState(this.db); const entry = assertMemorySnapshotRestoreAllowed(state, bundle, options, { operationLog: true }); refuseSqliteErasedIds(this.db, bundle.records, ownField(options, "allowErased") === true, "restore", this.tenancy); refuseBlockedMemoryWrites(this.legs, bundle.records, state.records); // in BEGIN IMMEDIATE; an id on the erased list refuses the whole restore before any write
      const before = createMemoryVersionSnapshot({
        records: this.listRecordsSync(), blocks: this.listBlocksSync(),
        operations: this.listOperationsSync()
      });
      const heldBefore = new Map(before.records.length === 0 ? [] : this.listRecordsSync().map((record) => [record.id, record])), relanded = erasureRestoreRelandedIds(heldBefore, bundle.records), placed = erasureRestorePlaces(heldBefore, bundle.records, bundle.operations); /* v3.8 H3 (item 3, review #18314 R-5): the ids whose live holder this restore replaces with a record of another place, noted on its snapshot.restore entry as the memory stores do */ this.db.prepare("DELETE FROM omega_memory").run(); rewriteMemoryTextIndexBoundaryKeys(this.db); if (ownField(options, "allowErased") === true) forgetSqliteErasedRecords(this.db, bundle.records, this.tenancy); // allowErased takes the restored ids off the list
      this.db.prepare("DELETE FROM omega_memory_blocks").run();
      this.db.prepare("DELETE FROM omega_memory_links").run();
      let landedLog: ReadonlySet<string> | undefined; if (ownField(options, "replaceOperations") === true) { // the restore's own flag: an inherited one never replaces the log
        const priorLog = this.db.prepare("SELECT * FROM omega_memory_operations").all().map(memoryOperationFromRow); this.db.prepare("DELETE FROM omega_memory_operations").run(); const carried = sqliteRestoreCarriedIds(priorLog, bundle.operations.map((operation) => rekeyTombstoneAuditEntryIds(stripTombstoneAuditMarks([structuredClone(operation)]), this.tombstoneAuditEntryIdsSync(), () => createId("memop"))[0]!), priorLog.length + before.records.length > 0); // v3.8f (V4): the entries this store did not write, held in the store's own column
        landedLog = priorLog.length + before.records.length > 0 ? carried.ids : new Set(carried.log.map((operation) => operation.id)); for (const operation of carried.log) { // v3.8h (R-9): the entries this restore lands (into a store that held nothing: every one)
          this.insertMemoryOperation(operation); if (carried.ids.has(operation.id)) this.db.prepare("UPDATE omega_memory_operations SET restore_carried = 1 WHERE id = ?").run(operation.id); // an entry reusing a tombstone audit-entry id gets a fresh one (above); a carried entry is marked in the same transaction
        }
      }
      for (const record of bundle.records) {
        this.insertMemoryRecord(record);
      } this.ingestSeqState.next = Math.max(this.ingestSeqState.next, maxRecordIngestSeq(bundle.records));
      for (const block of bundle.blocks) {
        this.insertMemoryBlock(block);
      }
      for (const link of bundle.links) {
        this.insertMemoryLink(link);
      }
      restored = createMemoryVersionSnapshot({
        records: this.listRecordsSync(),
        blocks: this.listBlocksSync(),
        operations: this.listOperationsSync(),
        label: `restored:${bundle.snapshot.id}`,
        ...(ownField(options, "metadata") !== undefined ? { metadata: ownField(options, "metadata")! } : {})
      });
      this.recordOperation("snapshot.restore", {
        ...(entry.actor !== undefined ? { actor: entry.actor } : {}),
        before: memoryVersionSnapshotToJson(before),
        after: memorySnapshotBundleToJson(entry.bundle), // re-sealed when the bundle did not vouch for its records' orgs
        ...erasureRestorePlacesAudit(sqliteRestoreRelandedAudit(memoryAdministratorWriteAudit(bundle.records, this.tenancy, entry.metadata ?? entry.actor?.metadata), relanded), placed) // multi-tenant: + the global records' ids; R-5: + the relanded ids
      }); this.listCarriedErasedIds(bundle, options); const named = this.erasedIdsWithoutRecord(bundle); this.dropErasedLinks(named); this.scrubErasedInRestore(named, sqliteRestoreLandedRows(this.db, landedLog)); // an erased id leaves the links, the log entries and the snapshot entries the restore wrote, in the restore's own commit: a crash after it leaves none of the text
    });
    this.truncateWal(); return restored!; // fold the pages of the restore into the main file
  }

  close(): void {
    flushSqlitePendingPutsSync(this);
    this.db.close();
  }
  /** S4c round 2: see `InMemoryMemoryStore.rewriteHeldTenantIds`; checked before the database is read, rewritten in one transaction. */ async rewriteHeldTenantIds(id: string, targets: MemoryHeldTenantIdTargets, options: MemoryHeldTenantIdRewriteOptions): Promise<MemoryRecord> { checkMemoryHeldTenantIdRewrite(id, targets, options); return this.transaction(() => { const { record, entry } = memoryHeldTenantIdRewrite({ get: (key: string) => this.memoryRecord(key) }, id, targets, options, memoryRecordToJson); this.db.prepare("UPDATE omega_memory SET scope = ?, owner_id = ?, org_id = ?, workspace_id = ?, agent_id = ?, session_id = ?, updated_at = ?, metadata_json = ?, record_json = ? WHERE id = ?").run(record.scope, ownField(record, "ownerId") ?? null, ownField(record, "orgId") ?? null, ownField(record, "workspaceId") ?? null, ownField(record, "agentId") ?? null, ownField(record, "sessionId") ?? null, record.updatedAt, record.metadata === undefined ? null : JSON.stringify(record.metadata), JSON.stringify(record), record.id); this.recordOperation("record.put", entry); return record; }); } /** Ids erased from this store, in the order they were erased (the erased-id list in `omega_memory_erased_ids`). An administrator's call, like `exportSnapshot`. */ async erasedIds(): Promise<readonly string[]> { return this.db.prepare("SELECT id FROM omega_memory_erased_ids GROUP BY id ORDER BY MIN(rowid) ASC").all().map((row) => stringColumn(asRow(row), "id")); } /** Add ids to the erased-id list (for example the ones an imported bundle carries), for every tenant. An id this store holds live is not listed. */ async recordErasedIds(ids: readonly string[]): Promise<void> { const fresh = sqliteErasedIdList(ids, "recordErasedIds"); this.transaction(() => { let absent = false; for (const id of fresh) if (this.memoryRecord(id) === undefined) { recordSqliteErasedId(this.db, id, undefined, true); absent = true; } if (absent) rebuildMemoryTextIndexIfDirty(this.db); /* r5 R-1 (listed id): once per call; a listed id's text leaves no page-boundary key behind a plain delete */ }); } /** Remove ids from the erased-id list, for every tenant: the explicit re-add, after which a restore or import may carry them again. */ async forgetErasedIds(ids: readonly string[]): Promise<void> { const gone = sqliteErasedIdList(ids, "forgetErasedIds"); this.transaction(() => { for (const id of gone) this.db.prepare("DELETE FROM omega_memory_erased_ids WHERE id = ?").run(id); forgetSqliteErasureCounts(this.db, gone); }); } /** The erased ids among `records`, by id and organization (the ids a restore or import of them would bring back). */ async erasedRecordIdsAmong(records: readonly MemoryRecord[]): Promise<readonly string[]> { if (!Array.isArray(records)) throw new TypeError("erasedRecordIdsAmong takes an array of records."); for (const record of records) { memoryCallId(record?.id, "erasedRecordIdsAmong", "record id"); memoryCallId(ownField(record, "orgId"), "erasedRecordIdsAmong", "orgId"); } return sqliteErasedIdsAmong(this.db, records, this.tenancy); } /** An erase of an id with no live record, from a call that may erase any record: the id is listed with one `record.delete` entry that holds no content. */ /** Every listed id that the bundle names and that holds no live record, once each: the ids a restore must keep out of the log, the snapshot entries and the links. */ private erasedIdsWithoutRecord(bundle: MemorySnapshotBundle): string[] { const { erasedIds: _carried, ...elsewhere } = bundle, held = sqliteHeldStrings(elsewhere); /* one walk of the parsed bundle, as the file store's scrub does: the carried list names every id it holds, so it stays out, and an id with a quote or a control character is found as it is */ /* an erased id is scrubbed whatever organization the erase listed or the bundle's records carry: a record id is the table's primary key, so one id is one record in one organization, and the ids come from the list, never from the bundle */ return [...new Set(this.db.prepare("SELECT id FROM omega_memory_erased_ids").all().map((row) => stringColumn(asRow(row), "id")))].filter((id) => held.has(id) && this.memoryRecord(id) === undefined); } /* only the ids the bundle names */ /** Inside the restore transaction: the restored links that touch a listed id are dropped. */ private dropErasedLinks(named: readonly string[]): void { for (const id of named) this.db.prepare("DELETE FROM omega_memory_links WHERE source_id = ? OR target_id = ?").run(id, id); } /** Inside the restore transaction: the ids the bundle carries as erased (`bundle.erasedIds`, from another store's export) join this store's list, for every organization, except an id the restored records hold (the file store's `restoreSnapshot` does the same). */ private listCarriedErasedIds(bundle: MemorySnapshotBundle, options: MemorySnapshotRestoreOptions): void { /* no rebuild here: the restore rebuilt after it emptied the records, which cleared the index-dirty marker, and removes no record after it */ if (this.tenancy === "multi-tenant" && (ownField(options, "identity") !== undefined || ownField(options, "orgId") !== undefined || ownField(options, "actor") === undefined)) return; /* only an administrator's restore (an own actor, no tenant identity or restoring organization) carries ids: the list holds only ids an erase proved the caller owned, or an administrator listed, never a tenant request's or its bundle's */ for (const id of sqliteErasedIdList(ownField(bundle, "erasedIds") ?? [], "restoreSnapshot")) if (this.memoryRecord(id) === undefined) recordSqliteErasedId(this.db, id, undefined, true); } /** Inside the restore transaction, after the restore wrote its entries: a listed id leaves the log entries and snapshot entries (the scrub of an erase, `redactMemoryOperations`). */ private scrubErasedInRestore(named: readonly string[], landed?: ReadonlySet<string>): void { if (named.length > 0) this.scrubSqliteOperationRows(named, { includeLinks: true }, true, landed); /* one pass over the log for the union of the ids; v3.8 fold (V5 on the restore path, 0537f419 V5 + fi-sec t51231 ruling): every write goes through the one erase guard and the snapshot guard, the ids' own rows and the copies inside other records' rows alike, so a row of another or an unproven organization, or of an id the store holds no place for, is left and counted */ } private async tombstoneAbsentId(id: string, call: ReturnType<typeof memoryAuditedDeleteCall>, opts?: unknown): Promise<boolean> { if (!memoryDeleteCallMayDelete(call, undefined)) return false; let erasedHere = false; this.transaction(() => { if (this.memoryRecord(id) !== undefined) return; rebuildMemoryTextIndexIfDirty(this.db); erasedHere = true; noteSqliteErasureCount(this.db, id); /* r5 R-1 (listed id): before the early return for a listed id too */ if (this.db.prepare("SELECT 1 AS present FROM omega_memory_erased_ids WHERE id = ? LIMIT 1").get(id) !== undefined) return; noteErasureOwnDeletePlace(this, id, this.listOperationsSync(), () => this.db.prepare("SELECT * FROM omega_memory").all().map(memoryFromRow), opts); /* v3.8 H3 (item 2, fi-security 3a107e45): the place the id's own newest delete gives, noted before this erase logs its own content-free delete (which never places) */ recordSqliteErasedId(this.db, id, undefined, true); const { metadata, ...entry } = memoryDeleteAuditEntry(call); const { deletedCount: _removed, ...kept } = metadata ?? {}; this.recordOperation("record.delete", { ...entry, memoryId: id, metadata: kept }); this.db.prepare("INSERT OR IGNORE INTO omega_memory_erase_delete_ids (id) SELECT id FROM omega_memory_operations WHERE kind = 'record.delete' AND memory_id = ? ORDER BY rowid DESC LIMIT 1").run(id); /* v3.8 H3 (item 2): store-held, never from a bundle */ }); this.truncateWal(); if (erasedHere) await notifySqliteErasureListeners(this, id, this.dbPath); return false; }
  private memoryRecord(id: string): MemoryRecord | undefined {
    if (!this.inTransaction) flushSqlitePendingPutsSync(this);
    const row = this.db.prepare("SELECT * FROM omega_memory WHERE id = ?").get(id);
    return row === undefined || row === null ? undefined : memoryFromRow(row);
  }

  private memoryBlock(id: string): MemoryBlock | undefined {
    const row = this.db.prepare("SELECT * FROM omega_memory_blocks WHERE id = ?").get(id);
    return row === undefined || row === null ? undefined : memoryBlockFromRow(row);
  }

  private memoryLink(id: string): MemoryLink | undefined {
    const row = this.db.prepare("SELECT * FROM omega_memory_links WHERE id = ?").get(id);
    return row === undefined || row === null ? undefined : memoryLinkFromRow(row);
  }

  private filteredRecords(options: MemoryProjectionOptions): MemoryRecord[] {
    return this.listRecordsSync(ownField(options, "scope")).filter((record) => matchesProjectionRecord(record, options));
  }

  private listRecordsSync(scope?: MemoryScope): MemoryRecord[] {
    if (!this.inTransaction) flushSqlitePendingPutsSync(this);
    const rows =
      scope === undefined
        ? this.db.prepare("SELECT * FROM omega_memory ORDER BY created_at ASC, rowid ASC").all()
        : this.db.prepare("SELECT * FROM omega_memory WHERE scope = ? ORDER BY created_at ASC, rowid ASC").all(scope);
    return rows.map(memoryFromRow).filter(memoryRowReadable); // S4c round 3: a row that is not a record is reported
  }

  private listBlocksSync(): MemoryBlock[] {
    return this.db
      .prepare("SELECT * FROM omega_memory_blocks ORDER BY created_at ASC, rowid ASC")
      .all()
      .map(memoryBlockFromRow);
  }

  /** The store's own set of tombstone audit-entry ids (the `omega_memory_tombstone_audit_ids` table); an import or a restore adds none. */ async [MEMORY_TOMBSTONE_AUDIT_ENTRY_IDS](): Promise<ReadonlySet<string>> { return this.tombstoneAuditEntryIdsSync(); } private tombstoneAuditEntryIdsSync(): Set<string> { return new Set(this.db.prepare("SELECT id FROM omega_memory_tombstone_audit_ids").all().map((row) => String((row as { id: unknown }).id))); } private listOperationsSync(): MemoryOperation[] {
    flushSqlitePendingPutsSync(this);
    return this.db
      .prepare("SELECT * FROM omega_memory_operations ORDER BY created_at ASC, rowid ASC")
      .all()
      .map(memoryOperationFromRow);
  }

  private insertMemoryRecord(saved: MemoryRecord): void {
    sqliteWriteStatements(this.db).insertMemory
      .run(
        saved.id,
        saved.kind ?? null,
        saved.scope,
        ownField(saved, "ownerId") ?? null,
        ownField(saved, "orgId") ?? null,
        ownField(saved, "workspaceId") ?? null,
        ownField(saved, "agentId") ?? null,
        ownField(saved, "sessionId") ?? null,
        saved.content,
        JSON.stringify(saved.tags),
        saved.importance,
        saved.createdAt,
        saved.updatedAt,
        saved.metadata === undefined ? null : JSON.stringify(saved.metadata),
        // The VERBATIM record — the byte-identity repair (2026-08-07). `memoryFromRow` used to
        // rebuild each record from the columns above, which re-keys it (`id` first where the
        // caller's key order differed) — the conformance kit's first real catch: scores identical,
        // bytes different, 5/5 queries. The columns stay for indexing and SQL reads; the record
        // the store RETURNS is this string, which round-trips or it does not.
        JSON.stringify(saved)
      );
  }

  private insertMemoryBlock(block: MemoryBlock): void {
    this.db
      .prepare(
        `INSERT INTO omega_memory_blocks (
          id, label, content, scope, description, namespace, owner_id, workspace_id, agent_ids_json, tags_json,
          read_only, limit_value, version, created_at, updated_at, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        block.id,
        block.label,
        block.content,
        block.scope,
        block.description ?? null,
        ownField(block, "namespace") ?? null,
        ownField(block, "ownerId") ?? null,
        ownField(block, "workspaceId") ?? null,
        JSON.stringify(block.agentIds),
        JSON.stringify(block.tags),
        block.readOnly ? 1 : 0,
        block.limit ?? null,
        block.version,
        block.createdAt,
        block.updatedAt,
        block.metadata === undefined ? null : JSON.stringify(block.metadata)
      );
  }

  private updateMemoryBlockRow(block: MemoryBlock): void {
    this.db
      .prepare(
        `UPDATE omega_memory_blocks SET
          label = ?, content = ?, scope = ?, description = ?, namespace = ?, owner_id = ?, workspace_id = ?,
          agent_ids_json = ?, tags_json = ?, read_only = ?, limit_value = ?, version = ?, updated_at = ?, metadata_json = ?
        WHERE id = ?`
      )
      .run(
        block.label,
        block.content,
        block.scope,
        block.description ?? null,
        ownField(block, "namespace") ?? null,
        ownField(block, "ownerId") ?? null,
        ownField(block, "workspaceId") ?? null,
        JSON.stringify(block.agentIds),
        JSON.stringify(block.tags),
        block.readOnly ? 1 : 0,
        block.limit ?? null,
        block.version,
        block.updatedAt,
        block.metadata === undefined ? null : JSON.stringify(block.metadata),
        block.id
      );
  }

  private insertMemoryLink(link: MemoryLink): void {
    this.db
      .prepare(
        `INSERT INTO omega_memory_links (
          id, source_id, target_id, kind, label, weight, created_at, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        link.id,
        link.sourceId,
        link.targetId,
        link.kind,
        link.label ?? null,
        link.weight,
        link.createdAt,
        link.metadata === undefined ? null : JSON.stringify(link.metadata)
      );
  }

  private insertMemoryOperation(operation: MemoryOperation): void {
    sqliteWriteStatements(this.db).insertOperation
      .run(
        operation.id,
        operation.kind,
        operation.createdAt,
        operation.actorAgentId ?? null,
        operation.actorUserId ?? null,
        operation.memoryId ?? null,
        operation.blockId ?? null,
        operation.linkId ?? null,
        operation.before === undefined ? null : JSON.stringify(operation.before),
        operation.after === undefined ? null : JSON.stringify(operation.after),
        operation.metadata === undefined ? null : JSON.stringify(operation.metadata)
      );
  }

  private recordOperation(
    kind: MemoryOperationKind,
    input: {
      readonly actor?: MemoryOperationActor;
      readonly memoryId?: string;
      readonly blockId?: string;
      readonly linkId?: string;
      readonly before?: JsonObject;
      readonly after?: JsonObject;
      readonly metadata?: JsonObject; readonly loggedOrg?: unknown; // v3.8 H10: the organization the store stamps beside the entry (its logged_org column), not in its bytes
    }
  ): void {
    const metadata = ownField(input, "metadata") ?? operationActorField(input, "metadata"), loggedOrg: unknown = ownField(input, "loggedOrg"), id = createId("memop"); // own fields only (P-POLL PP-46)
    this.insertMemoryOperation({
      id,
      kind,
      createdAt: new Date().toISOString(),
      ...(operationActorField(input, "agentId") !== undefined ? { actorAgentId: operationActorField(input, "agentId")! } : {}),
      ...(operationActorField(input, "userId") !== undefined ? { actorUserId: operationActorField(input, "userId")! } : {}),
      ...(ownField(input, "memoryId") !== undefined ? { memoryId: ownField(input, "memoryId")! } : {}),
      ...(ownField(input, "blockId") !== undefined ? { blockId: ownField(input, "blockId")! } : {}),
      ...(ownField(input, "linkId") !== undefined ? { linkId: ownField(input, "linkId")! } : {}),
      ...(ownField(input, "before") !== undefined ? { before: ownField(input, "before")! } : {}),
      ...(ownField(input, "after") !== undefined ? { after: ownField(input, "after")! } : {}),
      ...(metadata !== undefined ? { metadata } : {})
    }); if (typeof loggedOrg === "string" && loggedOrg !== "") sqliteWriteStatements(this.db).setOperationLoggedOrg.run(loggedOrg, id); // v3.8 H10 (fi-security H9 ruling 3): the store-side organization of the record the entry logs
  }

  private transaction<T>(body: () => T): T {
    if (this.inTransaction) {
      return body();
    }
    flushSqlitePendingPutsSync(this);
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

export class SqliteLearningStore implements LearningStore {
  private constructor(private readonly db: SqliteDatabase, private readonly writeGate?: MemoryStoreWriteGateOption) {}

  static async open(databasePath: string, options: SqliteStoreOptions & LearningStoreOptions = {}): Promise<SqliteLearningStore> {
    const db = await openDatabase(databasePath, options, setupLearningSchema);
    return new SqliteLearningStore(db, learningStoreWriteGate(options));
  }

  async capture(item: Omit<LearningItem, "id" | "createdAt" | "updatedAt">): Promise<LearningItem> {
    const saved = createLearningItem(screenLearningItemWrite(this.writeGate, item));
    this.upsert(saved);
    return saved;
  }

  storedContent(item: { readonly agentId: string; readonly scope: LearningItem["scope"]; readonly content: string }): string | undefined {
    return learningItemStoredContent(this.writeGate, item);
  }

  async update(item: LearningItem): Promise<LearningItem> {
    const saved = {
      ...screenLearningItemWrite(this.writeGate, item),
      updatedAt: new Date().toISOString()
    };
    this.upsert(saved);
    return saved;
  }

  async list(agentId?: string): Promise<LearningItem[]> {
    const rows =
      agentId === undefined
        ? this.db.prepare("SELECT * FROM omega_learning ORDER BY created_at ASC, rowid ASC").all()
        : this.db.prepare("SELECT * FROM omega_learning WHERE agent_id = ? ORDER BY created_at ASC, rowid ASC").all(agentId);
    return rows.map(learningFromRow).filter(isLearningItem).map(stripErrorDerivedTrendGroupKey);
  }

  async delete(id: string): Promise<boolean> {
    const result = this.db.prepare("DELETE FROM omega_learning WHERE id = ?").run(id);
    return changedRows(result) > 0;
  }

  close(): void {
    this.db.close();
  }

  private upsert(item: LearningItem): void {
    this.db
      .prepare(
        `INSERT INTO omega_learning (
          id, agent_id, scope, status, content, confidence, evidence_count, tags_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          agent_id = excluded.agent_id,
          scope = excluded.scope,
          status = excluded.status,
          content = excluded.content,
          confidence = excluded.confidence,
          evidence_count = excluded.evidence_count,
          tags_json = excluded.tags_json,
          metadata_json = excluded.metadata_json,
          updated_at = excluded.updated_at`
      )
      .run(
        item.id,
        item.agentId,
        item.scope,
        item.status,
        item.content,
        item.confidence,
        item.evidenceCount,
        JSON.stringify(item.tags),
        item.metadata === undefined ? null : JSON.stringify(item.metadata),
        item.createdAt,
        item.updatedAt
      );
  }
}

export class SqliteContextRepairPolicyStore implements ContextRepairPolicyStore {
  private constructor(private readonly db: SqliteDatabase) {}

  static async open(databasePath: string, options: SqliteStoreOptions = {}): Promise<SqliteContextRepairPolicyStore> {
    const db = await openDatabase(databasePath, options, setupContextRepairPolicySchema);
    return new SqliteContextRepairPolicyStore(db);
  }

  async save(input: ContextRepairPolicyCreateInput): Promise<ContextRepairPolicyRecord> {
    const existing = await this.allRecords();
    const record = createContextRepairPolicyRecord(input, existing);
    this.applyWrite(planContextRepairPolicyWrite(record, existing, {
      created: !existing.some((candidate) => candidate.id === record.id)
    }));
    return record;
  }

  async get(id: string): Promise<ContextRepairPolicyRecord | undefined> {
    const row = this.db.prepare("SELECT payload_json FROM omega_context_repair_policies WHERE id = ?").get(id);
    return row === undefined ? undefined : contextRepairPolicyRecordFromRow(row);
  }

  async latest(filter?: ContextRepairPolicyRecordFilter | string): Promise<ContextRepairPolicyRecord | undefined> {
    return filterContextRepairPolicyRecords(await this.allRecords(), filter).at(-1);
  }

  async list(filter?: ContextRepairPolicyRecordFilter | string): Promise<ContextRepairPolicyRecord[]> {
    return filterContextRepairPolicyRecords(await this.allRecords(), filter);
  }

  async review(id: string, input: ContextRepairPolicyReviewInput): Promise<ContextRepairPolicyRecord> {
    const current = await this.get(id);
    if (current === undefined) {
      throw new Error(`Context repair policy not found: ${id}`);
    }
    const reviewed = reviewContextRepairPolicyRecord(current, input);
    this.applyWrite(planContextRepairPolicyWrite(reviewed, await this.allRecords()));
    return reviewed;
  }

  async promote(id: string, input: Omit<ContextRepairPolicyReviewInput, "status"> = {}): Promise<ContextRepairPolicyRecord> {
    return this.review(id, { ...input, status: "promoted" });
  }

  async retire(id: string, input: Omit<ContextRepairPolicyReviewInput, "status"> = {}): Promise<ContextRepairPolicyRecord> {
    return this.review(id, { ...input, status: "retired" });
  }

  /**
   * Promotes one record and retires another in one transaction: both change or neither does (a rollback's two steps;
   * the retire applies to the record as the promotion left it). Throws when either id is unknown.
   */
  async promoteAndRetire(
    promoteId: string,
    promoteInput: Omit<ContextRepairPolicyReviewInput, "status">,
    retireId: string,
    retireInput: Omit<ContextRepairPolicyReviewInput, "status">
  ): Promise<ContextRepairPolicyRecord[]> {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const changed = [{ id: promoteId, input: { ...promoteInput, status: "promoted" as const } }, { id: retireId, input: { ...retireInput, status: "retired" as const } }]
        .map((change) => {
          const row = this.db.prepare("SELECT payload_json FROM omega_context_repair_policies WHERE id = ?").get(change.id);
          if (row === undefined) {
            throw new Error(`Context repair policy not found: ${change.id}`);
          }
          const reviewed = reviewContextRepairPolicyRecord(contextRepairPolicyRecordFromRow(row), change.input);
          this.applyWrite(planContextRepairPolicyWrite(reviewed, this.allRecordsNow()));
          return reviewed;
        });
      this.db.exec("COMMIT;");
      return changed;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private async allRecords(): Promise<ContextRepairPolicyRecord[]> {
    return this.allRecordsNow();
  }

  private allRecordsNow(): ContextRepairPolicyRecord[] {
    return this.db
      .prepare("SELECT payload_json FROM omega_context_repair_policies ORDER BY created_at ASC, id ASC")
      .all()
      .map(contextRepairPolicyRecordFromRow)
      .filter(isContextRepairPolicyRecordLike);
  }

  private applyWrite(plan: ReturnType<typeof planContextRepairPolicyWrite>): void {
    for (const superseded of plan.superseded) {
      this.upsert(superseded);
    }
    this.upsert(plan.record);
    contextRepairPolicyChanged(this, [...plan.superseded, plan.record]);
  }

  private upsert(record: ContextRepairPolicyRecord): void {
    const payload = contextRepairPolicyRecordToJson(record);
    this.db
      .prepare(
        `INSERT INTO omega_context_repair_policies (
          id,
          policy_id,
          version,
          status,
          fingerprint,
          application_id,
          candidate_context_record_id,
          rollback_context_record_id,
          release_id,
          owner_id,
          reviewer_id,
          previous_version_id,
          created_at,
          updated_at,
          payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          policy_id = excluded.policy_id,
          version = excluded.version,
          status = excluded.status,
          fingerprint = excluded.fingerprint,
          application_id = excluded.application_id,
          candidate_context_record_id = excluded.candidate_context_record_id,
          rollback_context_record_id = excluded.rollback_context_record_id,
          release_id = excluded.release_id,
          owner_id = excluded.owner_id,
          reviewer_id = excluded.reviewer_id,
          previous_version_id = excluded.previous_version_id,
          updated_at = excluded.updated_at,
          payload_json = excluded.payload_json`
      )
      .run(
        record.id,
        record.policyId,
        record.version,
        record.status,
        record.fingerprint,
        record.applicationId,
        record.candidateContextRecordId,
        record.rollbackContextRecordId,
        record.releaseId ?? null,
        ownField(record, "ownerId") ?? null,
        record.reviewerId ?? null,
        record.previousVersionId ?? null,
        record.createdAt,
        record.updatedAt,
        JSON.stringify(payload)
      );
  }
}

/**
 * Durable, append-only authorization audit ledger backed by Node's native `node:sqlite`.
 * Mirrors {@link InMemoryOmegaAuditLogStore}/{@link FileOmegaAuditLogStore} byte-for-byte by
 * reusing the shared `makeEntry`/`selectEntries` helpers — same entryId format, same
 * recorded-at-then-entryId tie-break, same filter + limit semantics — so the only difference is
 * the storage substrate. Each row is `(entry_id, recorded_at, authorization_json)`; the filter
 * fields (principalId/decision/resource/action/resourceId) live inside the JSON, so ordering and
 * filtering happen in `selectEntries` after load (not in SQL), keeping behavior identical.
 */
export class SqliteOmegaAuditLogStore implements OmegaAuditLogStore {
  private inTransaction = false;

  private constructor(private readonly db: SqliteDatabase) {}

  static async open(databasePath: string, options: SqliteStoreOptions = {}): Promise<SqliteOmegaAuditLogStore> {
    const db = await openDatabase(databasePath, options, setupAuditLogSchema);
    return new SqliteOmegaAuditLogStore(db);
  }

  async record(
    authorization: OmegaOperationAuthorization,
    options?: OmegaAuditLogRecordOptions
  ): Promise<OmegaAuditLogEntry> {
    return this.transaction(() => {
      // Append-position index = current row count. Computed at record time (not reset per
      // instance) so a fresh instance on the same DB file continues the ledger sequence, and
      // identical decisions (same fingerprint) at different times never collide on entry_id.
      const index = this.count();
      const entry = makeAuditLogEntry(authorization, index, options);
      this.db
        .prepare("INSERT INTO omega_audit_log (entry_id, recorded_at, authorization_json) VALUES (?, ?, ?)")
        .run(entry.entryId, entry.recordedAt, JSON.stringify(entry.authorization));
      return entry;
    });
  }

  async get(entryId: string): Promise<OmegaAuditLogEntry | undefined> {
    const row = this.db.prepare("SELECT * FROM omega_audit_log WHERE entry_id = ?").get(entryId);
    return row === undefined || row === null ? undefined : auditLogEntryFromRow(row);
  }

  async list(filter?: OmegaAuditLogFilter): Promise<OmegaAuditLogEntry[]> {
    const entries = this.db
      .prepare("SELECT * FROM omega_audit_log")
      .all()
      .map(auditLogEntryFromRow);
    return selectAuditLogEntries(entries, filter);
  }

  close(): void {
    this.db.close();
  }

  private count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM omega_audit_log").get();
    return numberColumn(asRow(row), "n");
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

/**
 * Durable release registry backed by Node's native `node:sqlite`.
 *
 * The SQLite table indexes release routing columns while the canonical release
 * payload and filter semantics stay in `releases.ts`, matching the file registry.
 */
export class SqliteAgentReleaseRegistry implements AgentReleaseRegistry {
  private inTransaction = false;

  private constructor(private readonly db: SqliteDatabase) {}

  static async open(databasePath: string, options: SqliteStoreOptions = {}): Promise<SqliteAgentReleaseRegistry> {
    const db = await openDatabase(databasePath, options, setupAgentReleaseRegistrySchema);
    return new SqliteAgentReleaseRegistry(db);
  }

  async createRelease(input: AgentReleaseCreateInput): Promise<AgentReleaseRecord> {
    return this.saveRelease(createAgentReleaseRecord(input));
  }

  async saveRelease(record: AgentReleaseRecord): Promise<AgentReleaseRecord> {
    const release = normalizeSqliteAgentReleaseRecord(record);
    const payload = agentReleaseRecordToJson(release);
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO omega_agent_releases (
            id, agent_id, agent_name, environment, status, created_at, fingerprint, payload_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            agent_id = excluded.agent_id,
            agent_name = excluded.agent_name,
            environment = excluded.environment,
            status = excluded.status,
            created_at = excluded.created_at,
            fingerprint = excluded.fingerprint,
            payload_json = excluded.payload_json
        `)
        .run(
          release.id,
          release.agentId,
          release.agentName,
          release.environment,
          release.status,
          release.createdAt,
          release.fingerprint,
          JSON.stringify(payload)
        );
    });
    return release;
  }

  async getRelease(id: string): Promise<AgentReleaseRecord | undefined> {
    const row = this.db.prepare("SELECT payload_json FROM omega_agent_releases WHERE id = ?").get(id);
    return row === undefined || row === null ? undefined : agentReleaseRecordFromRow(row);
  }

  async latestRelease(agentId: string, environment?: AgentReleaseEnvironment): Promise<AgentReleaseRecord | undefined> {
    const records = await this.listReleases({
      agentId,
      ...(environment !== undefined ? { environment } : {})
    });
    return sortedAgentReleases(records).at(-1);
  }

  async listReleases(filter: AgentReleaseFilter = {}): Promise<AgentReleaseRecord[]> {
    const records = this.db
      .prepare("SELECT payload_json FROM omega_agent_releases ORDER BY agent_id ASC, environment ASC, created_at ASC, rowid ASC")
      .all()
      .map(agentReleaseRecordFromRow);
    return filterAgentReleases(records, filter);
  }

  close(): void {
    this.db.close();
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

type SqliteEvalRegistryRecordKind =
  | "eval_suite"
  | "eval_run"
  | "workflow_eval_suite"
  | "workflow_eval_run"
  | "simulation_scenario"
  | "app_proof_bundle";

interface SqliteEvalRegistryRecordRow {
  readonly kind: SqliteEvalRegistryRecordKind;
  readonly id: string;
  readonly familyId: string;
  readonly suiteRecordId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly workflowId?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly proofId?: string | undefined;
  readonly version?: number | undefined;
  readonly passed?: boolean | undefined;
  readonly createdAt: string;
  readonly fingerprint?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly payload: unknown;
}

/**
 * Durable eval registry backed by Node's native `node:sqlite`.
 *
 * The table stores all eval-registry record families in one typed ledger. SQL
 * columns index the routing fields, while record creation, versioning, filters,
 * sorting, and legacy app-proof normalization stay in `eval-registry.ts`.
 */
export class SqliteEvalRegistry implements EvalRegistry {
  private inTransaction = false;

  private constructor(private readonly db: SqliteDatabase) {}

  static async open(databasePath: string, options: SqliteStoreOptions = {}): Promise<SqliteEvalRegistry> {
    const db = await openDatabase(databasePath, options, setupEvalRegistrySchema);
    return new SqliteEvalRegistry(db);
  }

  async saveSuite(input: EvalSuiteRecordCreateInput): Promise<EvalSuiteRecord> {
    const record = await createEvalSuiteRecord(input, await this.listSuites());
    this.saveRecord(sqliteEvalSuiteRecordRow(record));
    return record;
  }

  async getSuite(id: string): Promise<EvalSuiteRecord | undefined> {
    const row = this.getRecordRow("eval_suite", id);
    return row === undefined ? undefined : evalSuiteRecordFromRow(row);
  }

  async latestSuite(suiteId: string): Promise<EvalSuiteRecord | undefined> {
    return latestEvalSuiteRecord(await this.listSuites(), suiteId);
  }

  async listSuites(filter?: EvalSuiteRecordFilter | string): Promise<EvalSuiteRecord[]> {
    return filterEvalSuiteRecords(this.recordRows("eval_suite").map(evalSuiteRecordFromRow), filter);
  }

  async recordRun(input: EvalRunRecordInput): Promise<EvalRunRecord> {
    const record = createEvalRunRecord(input);
    this.saveRecord(sqliteEvalRunRecordRow(record));
    return record;
  }

  async getRun(id: string): Promise<EvalRunRecord | undefined> {
    const row = this.getRecordRow("eval_run", id);
    return row === undefined ? undefined : evalRunRecordFromRow(row);
  }

  async listRuns(filter?: EvalRunRecordFilter | string): Promise<EvalRunRecord[]> {
    return filterEvalRunRecords(this.recordRows("eval_run").map(evalRunRecordFromRow), filter);
  }

  async saveWorkflowSuite(input: WorkflowEvalSuiteRecordCreateInput): Promise<WorkflowEvalSuiteRecord> {
    const record = await createWorkflowEvalSuiteRecord(input, await this.listWorkflowSuites());
    this.saveRecord(sqliteWorkflowEvalSuiteRecordRow(record));
    return record;
  }

  async getWorkflowSuite(id: string): Promise<WorkflowEvalSuiteRecord | undefined> {
    const row = this.getRecordRow("workflow_eval_suite", id);
    return row === undefined ? undefined : workflowEvalSuiteRecordFromRow(row);
  }

  async latestWorkflowSuite(suiteId: string): Promise<WorkflowEvalSuiteRecord | undefined> {
    return latestWorkflowEvalSuiteRecord(await this.listWorkflowSuites(), suiteId);
  }

  async listWorkflowSuites(filter?: WorkflowEvalSuiteRecordFilter | string): Promise<WorkflowEvalSuiteRecord[]> {
    return filterWorkflowEvalSuiteRecords(this.recordRows("workflow_eval_suite").map(workflowEvalSuiteRecordFromRow), filter);
  }

  async recordWorkflowRun(input: WorkflowEvalRunRecordInput): Promise<WorkflowEvalRunRecord> {
    const record = createWorkflowEvalRunRecord(input);
    this.saveRecord(sqliteWorkflowEvalRunRecordRow(record));
    return record;
  }

  async getWorkflowRun(id: string): Promise<WorkflowEvalRunRecord | undefined> {
    const row = this.getRecordRow("workflow_eval_run", id);
    return row === undefined ? undefined : workflowEvalRunRecordFromRow(row);
  }

  async listWorkflowRuns(filter?: WorkflowEvalRunRecordFilter | string): Promise<WorkflowEvalRunRecord[]> {
    return filterWorkflowEvalRunRecords(this.recordRows("workflow_eval_run").map(workflowEvalRunRecordFromRow), filter);
  }

  async saveSimulationScenario(input: SimulationScenarioRecordCreateInput): Promise<SimulationScenarioRecord> {
    const record = await createSimulationScenarioRecord(input, await this.listSimulationScenarios());
    this.saveRecord(sqliteSimulationScenarioRecordRow(record));
    return record;
  }

  async getSimulationScenario(id: string): Promise<SimulationScenarioRecord | undefined> {
    const row = this.getRecordRow("simulation_scenario", id);
    return row === undefined ? undefined : simulationScenarioRecordFromRow(row);
  }

  async latestSimulationScenario(scenarioId: string): Promise<SimulationScenarioRecord | undefined> {
    return latestSimulationScenarioRecord(await this.listSimulationScenarios(), scenarioId);
  }

  async listSimulationScenarios(filter?: SimulationScenarioRecordFilter | string): Promise<SimulationScenarioRecord[]> {
    return filterSimulationScenarioRecords(this.recordRows("simulation_scenario").map(simulationScenarioRecordFromRow), filter);
  }

  async saveAppProofBundle(input: AppProofBundleRecordCreateInput): Promise<AppProofBundleRecord> {
    const record = await createAppProofBundleRecord(input, await this.listAppProofBundles());
    this.saveRecord(sqliteAppProofBundleRecordRow(record));
    return record;
  }

  async getAppProofBundle(id: string): Promise<AppProofBundleRecord | undefined> {
    const row = this.getRecordRow("app_proof_bundle", id);
    return row === undefined ? undefined : appProofBundleRecordFromRow(row);
  }

  async latestAppProofBundle(bundleId: string): Promise<AppProofBundleRecord | undefined> {
    return latestAppProofBundleRecord(await this.listAppProofBundles(), bundleId);
  }

  async listAppProofBundles(filter?: AppProofBundleRecordFilter | string): Promise<AppProofBundleRecord[]> {
    return filterAppProofBundleRecords(this.recordRows("app_proof_bundle").map(appProofBundleRecordFromRow), filter);
  }

  close(): void {
    this.db.close();
  }

  private saveRecord(record: SqliteEvalRegistryRecordRow): void {
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO omega_eval_registry_records (
            kind, id, family_id, suite_record_id, agent_id, workflow_id, release_id, proof_id,
            version, passed, created_at, fingerprint, tags_json, payload_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(kind, id) DO UPDATE SET
            family_id = excluded.family_id,
            suite_record_id = excluded.suite_record_id,
            agent_id = excluded.agent_id,
            workflow_id = excluded.workflow_id,
            release_id = excluded.release_id,
            proof_id = excluded.proof_id,
            version = excluded.version,
            passed = excluded.passed,
            created_at = excluded.created_at,
            fingerprint = excluded.fingerprint,
            tags_json = excluded.tags_json,
            payload_json = excluded.payload_json
        `)
        .run(
          record.kind,
          record.id,
          record.familyId,
          record.suiteRecordId ?? null,
          ownField(record, "agentId") ?? null,
          record.workflowId ?? null,
          record.releaseId ?? null,
          record.proofId ?? null,
          record.version ?? null,
          record.passed === undefined ? null : record.passed ? 1 : 0,
          record.createdAt,
          record.fingerprint ?? null,
          JSON.stringify(record.tags ?? []),
          JSON.stringify(record.payload)
        );
    });
  }

  private getRecordRow(kind: SqliteEvalRegistryRecordKind, id: string): unknown | undefined {
    const row = this.db
      .prepare("SELECT payload_json FROM omega_eval_registry_records WHERE kind = ? AND id = ?")
      .get(kind, id);
    return row === undefined || row === null ? undefined : row;
  }

  private recordRows(kind: SqliteEvalRegistryRecordKind): unknown[] {
    return this.db
      .prepare("SELECT payload_json FROM omega_eval_registry_records WHERE kind = ? ORDER BY created_at ASC, rowid ASC")
      .all(kind);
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

/**
 * Durable run store backed by Node's native `node:sqlite`.
 *
 * Full run records stay as canonical JSON payloads while status/session/trace
 * columns support worker dispatch, recovery, and operator lists without scanning
 * a mutable JSON file.
 */
export class SqliteDurableRunStore implements DurableRunStore {
  private inTransaction = false;

  private constructor(private readonly db: SqliteDatabase) {}

  static async open(databasePath: string, options: SqliteStoreOptions = {}): Promise<SqliteDurableRunStore> {
    const db = await openDatabase(databasePath, options, setupDurableRunSchema);
    return new SqliteDurableRunStore(db);
  }

  async create(run: DurableRunCreate): Promise<DurableRunRecord> {
    const record = createDurableRunRecord(run);
    this.saveRecord(record);
    return record;
  }

  async get(id: string): Promise<DurableRunRecord | undefined> {
    const row = this.db.prepare("SELECT payload_json, updated_at FROM omega_durable_runs WHERE id = ?").get(id);
    return row === undefined || row === null ? undefined : durableRunRecordFromRow(row);
  }

  async list(status?: DurableRunStatus): Promise<DurableRunRecord[]> {
    const rows = status === undefined
      ? this.db.prepare("SELECT payload_json, updated_at FROM omega_durable_runs ORDER BY created_at ASC, rowid ASC").all()
      : this.db.prepare("SELECT payload_json, updated_at FROM omega_durable_runs WHERE status = ? ORDER BY created_at ASC, rowid ASC").all(status);
    return rows.map(durableRunRecordFromRow);
  }

  async update(id: string, patch: DurableRunPatch): Promise<DurableRunRecord> {
    return this.transaction(() => {
      const record = patchDurableRunRecord(this.requireRunSync(id), patch);
      this.saveRecord(record);
      return record;
    });
  }

  async checkpoint(
    id: string,
    checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">
  ): Promise<DurableRunRecord> {
    return this.transaction(() => {
      const record = checkpointDurableRunRecord(this.requireRunSync(id), checkpoint);
      this.saveRecord(record);
      return record;
    });
  }

  async park(id: string, status: "paused" | "waiting_for_input", reason: string, metadata?: JsonObject): Promise<DurableRunRecord> {
    return this.transaction(() => {
      const parked = parkedDurableRunRecord(this.requireRunSync(id), status, reason, metadata);
      this.saveRecord(parked);
      return parked;
    });
  }

  async heartbeat(id: string, expectedStartedAt: string | undefined): Promise<DurableRunRecord> {
    const updatedAt = nowIso();
    if (expectedStartedAt === undefined) {
      this.db
        .prepare("UPDATE omega_durable_runs SET updated_at = ? WHERE id = ? AND status = 'running' AND started_at IS NULL")
        .run(updatedAt, id);
    } else {
      this.db
        .prepare("UPDATE omega_durable_runs SET updated_at = ? WHERE id = ? AND status = 'running' AND started_at = ?")
        .run(updatedAt, id, expectedStartedAt);
    }
    // The conditional update is the claim fence. Re-read the row so a superseded worker receives the
    // current claim, while a successful heartbeat sees the liveness column rather than stale JSON.
    return this.requireRunSync(id);
  }

  async claim(id: string, patch: DurableRunPatch, expectedStatus?: DurableRunStatus): Promise<DurableRunClaimResult> {
    return this.transaction(() => {
      const current = this.requireRunSync(id);
      if ((current.status !== "queued" && current.status !== "paused" && current.status !== "waiting_for_input") ||
          (expectedStatus !== undefined && current.status !== expectedStatus)) {
        throw new DurableRunClaimError(current.id, current.status);
      }
      const claimed = patchDurableRunRecord(current, patch);
      this.saveRecord(claimed);
      return { previous: current, claimed };
    });
  }

  /** Compare-and-set in one `BEGIN IMMEDIATE` transaction: only one process recovers a given claim. */
  async recoverStale(
    id: string,
    expectedStartedAt: string | undefined,
    checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">,
    patch: DurableRunPatch,
    staleBefore?: number
  ): Promise<DurableRunRecord | undefined> {
    return this.transaction(() => {
      const recovered = recoveredDurableRunRecord(this.requireRunSync(id), expectedStartedAt, checkpoint, patch, staleBefore);
      if (recovered !== undefined) this.saveRecord(recovered);
      return recovered;
    });
  }

  /** Check and create in one `BEGIN IMMEDIATE` transaction: safe across processes on one database. */
  async createIfAbsent(run: DurableRunCreate, isDuplicate: DurableRunDuplicateCheck): Promise<DurableRunRecord | undefined> {
    return this.transaction(() => {
      const records = this.db
        .prepare("SELECT payload_json, updated_at FROM omega_durable_runs ORDER BY created_at ASC, rowid ASC")
        .all()
        .map(durableRunRecordFromRow);
      if (isDuplicate(records)) {
        return undefined;
      }
      const record = createDurableRunRecord(run);
      this.saveRecord(record);
      return record;
    });
  }

  close(): void {
    this.db.close();
  }

  private requireRunSync(id: string): DurableRunRecord {
    const row = this.db.prepare("SELECT payload_json, updated_at FROM omega_durable_runs WHERE id = ?").get(id);
    if (row === undefined || row === null) {
      throw new Error(`Durable run not found: ${id}`);
    }
    return durableRunRecordFromRow(row);
  }

  private saveRecord(record: DurableRunRecord): void {
    const payload = durableRunRecordToJson(record);
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO omega_durable_runs (
            id, agent_id, status, session_id, trace_id, runtime_run_id, runtime_trace_id,
            created_at, updated_at, started_at, ended_at, payload_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            agent_id = excluded.agent_id,
            status = excluded.status,
            session_id = excluded.session_id,
            trace_id = excluded.trace_id,
            runtime_run_id = excluded.runtime_run_id,
            runtime_trace_id = excluded.runtime_trace_id,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            started_at = excluded.started_at,
            ended_at = excluded.ended_at,
            payload_json = excluded.payload_json
        `)
        .run(
          record.id,
          record.agent.id,
          record.status,
          record.sessionId,
          record.traceId,
          record.runtimeRunId ?? null,
          record.runtimeTraceId ?? null,
          record.createdAt,
          record.updatedAt,
          record.startedAt ?? null,
          record.endedAt ?? null,
          JSON.stringify(payload)
        );
    });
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

export class SqliteOmegaDurableTaskJournalStore implements OmegaDurableTaskJournalStore {
  private inTransaction = false;

  private constructor(private readonly db: SqliteDatabase) {}

  static async open(databasePath: string, options: SqliteStoreOptions = {}): Promise<SqliteOmegaDurableTaskJournalStore> {
    const db = await openDatabase(databasePath, options, setupDurableTaskJournalSchema);
    return new SqliteOmegaDurableTaskJournalStore(db);
  }

  async save(input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord): Promise<OmegaDurableTaskJournalRecord> {
    const record = normalizeOmegaDurableTaskJournalRecord(input);
    return this.transaction(() => {
      const current = this.getSync(record.idempotencyKey);
      const next = mergeOmegaDurableTaskJournalRecord(current, record);
      this.saveRecord(next);
      return next;
    });
  }

  async get(idempotencyKey: string): Promise<OmegaDurableTaskJournalRecord | undefined> {
    return this.getSync(idempotencyKey);
  }

  async list(filter: OmegaDurableTaskJournalFilter = {}): Promise<OmegaDurableTaskJournalRecord[]> {
    const rows = this.db.prepare(`
      SELECT payload_json
      FROM omega_durable_task_journal
      ORDER BY created_at ASC, task_id ASC, epoch_id ASC, step_id ASC, idempotency_key ASC
    `).all();
    return filterOmegaDurableTaskJournalRecords(rows.map(durableTaskJournalRecordFromRow), filter);
  }

  close(): void {
    this.db.close();
  }

  private getSync(idempotencyKey: string): OmegaDurableTaskJournalRecord | undefined {
    const row = this.db.prepare("SELECT payload_json FROM omega_durable_task_journal WHERE idempotency_key = ?").get(idempotencyKey);
    return row === undefined || row === null ? undefined : durableTaskJournalRecordFromRow(row);
  }

  private saveRecord(record: OmegaDurableTaskJournalRecord): void {
    const payload = omegaDurableTaskJournalRecordToJson(record);
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO omega_durable_task_journal (
            idempotency_key, record_id, task_id, epoch_id, step_id, step_kind, status,
            identity_fingerprint, fingerprint, created_at, updated_at, payload_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(idempotency_key) DO UPDATE SET
            record_id = excluded.record_id,
            task_id = excluded.task_id,
            epoch_id = excluded.epoch_id,
            step_id = excluded.step_id,
            step_kind = excluded.step_kind,
            status = excluded.status,
            identity_fingerprint = excluded.identity_fingerprint,
            fingerprint = excluded.fingerprint,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            payload_json = excluded.payload_json
        `)
        .run(
          record.idempotencyKey,
          record.recordId,
          record.taskId,
          record.epochId,
          record.stepId,
          record.stepKind,
          record.status,
          record.identityFingerprint,
          record.fingerprint,
          record.createdAt,
          record.updatedAt,
          JSON.stringify(payload)
        );
    });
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

/**
 * Workflow run/checkpoint store backed by Node's native `node:sqlite`.
 *
 * Workflow run payloads are kept whole so resume/evidence semantics stay shared
 * with `workflow-runs.ts`; indexed columns make run history, approval queues,
 * and hosted workflow inspection durable across process restarts. Appended
 * checkpoints live in `omega_workflow_run_checkpoints`; direct SQL updates or
 * deletes on `omega_workflow_runs` that bypass this store must clear matching
 * rows in `omega_workflow_run_checkpoints` too.
 */
export class SqliteWorkflowRunStore implements WorkflowRunStore {
  private inTransaction = false;
  /** The database file this store was opened with; `undefined` for an in-memory database. */
  readonly databasePath: string | undefined;

  private constructor(
    private readonly db: SqliteDatabase,
    private readonly ownershipGuard: SqliteStoreOptions["workflowRunOwnershipGuard"],
    databasePath: string
  ) {
    this.databasePath = databasePath === ":memory:" || databasePath === "" ? undefined : databasePath;
    // Brands the store for `workflowRunStoreToolJournal`, which reads the path without importing this module.
    Object.defineProperty(this, Symbol.for("omega.workflowRunStore.sqliteDatabasePath"), { value: this.databasePath, enumerable: false });
  }

  static async open(databasePath: string, options: SqliteStoreOptions = {}): Promise<SqliteWorkflowRunStore> {
    const { workflowRunOwnershipGuard } = options;
    const db = await openDatabase(databasePath, options, setupWorkflowRunSchema);
    return new SqliteWorkflowRunStore(db, workflowRunOwnershipGuard, databasePath);
  }

  async save(input: WorkflowRunCreate): Promise<WorkflowRunRecord> {
    const record = workflowRunRecord(input);
    this.saveRecord(record);
    return record;
  }

  private hydrateRecord(record: WorkflowRunRecord): WorkflowRunRecord {
    const cpRows = this.db.prepare(
      "SELECT payload_json FROM omega_workflow_run_checkpoints WHERE run_id = ? ORDER BY seq ASC"
    ).all(record.id) as Array<{ payload_json?: unknown }>;
    if (cpRows.length === 0) return record;
    let acc: WorkflowRunRecord = record;
    for (const cpRow of cpRows) {
      if (typeof cpRow.payload_json !== "string") continue;
      const entry = JSON.parse(cpRow.payload_json) as Omit<WorkflowRunCheckpointAppend, "workflow" | "input">;
      acc = applyCheckpointAppendToRecord(acc, {
        ...entry,
        workflow: acc.workflow,
        input: acc.input
      });
    }
    return acc;
  }

  async get(id: string): Promise<WorkflowRunRecord | undefined> {
    const row = this.db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(id);
    return row === undefined || row === null ? undefined : this.hydrateRecord(workflowRunRecordFromRow(row));
  }

  async appendCheckpoint(entry: WorkflowRunCheckpointAppend): Promise<WorkflowRunRecord> {
    return this.transaction(() => {
      const createdAt = entry.createdAt ?? new Date().toISOString();
      const existingRow = this.db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(entry.runId);
      if (existingRow === undefined || existingRow === null || entry.isFirst) {
        const headerRecord = workflowRunRecord({
          workflow: entry.workflow,
          input: entry.input,
          run: {
            id: entry.runId,
            workflowId: entry.workflowId,
            traceId: entry.traceId,
            status: entry.status,
            startedAt: entry.startedAt,
            endedAt: entry.endedAt,
            supersteps: entry.supersteps,
            output: null,
            steps: [],
            checkpoints: [],
            ...(entry.state !== undefined ? { state: entry.state } : {})
          },
          createdAt,
          ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {})
        });
        this.saveRecord(headerRecord, false);
      }
      const seqRow = this.db.prepare(
        "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM omega_workflow_run_checkpoints WHERE run_id = ?"
      ).get(entry.runId) as { max_seq?: number } | undefined;
      const nextSeq = (typeof seqRow?.max_seq === "number" ? seqRow.max_seq : 0) + 1;
      const cpPayload = {
        runId: entry.runId,
        workflowId: entry.workflowId,
        traceId: entry.traceId,
        status: entry.status,
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
        supersteps: entry.supersteps,
        createdAt,
        ...(entry.state !== undefined ? { state: entry.state } : {}),
        ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
        ...(entry.maxCheckpoints !== undefined ? { maxCheckpoints: entry.maxCheckpoints } : {}),
        checkpoint: entry.checkpoint
      };
      this.db.prepare(
        "INSERT OR REPLACE INTO omega_workflow_run_checkpoints (run_id, seq, checkpoint_id, payload_json) VALUES (?, ?, ?, ?)"
      ).run(entry.runId, nextSeq, entry.checkpoint.id, JSON.stringify(cpPayload));
      this.db.prepare(
        "UPDATE omega_workflow_runs SET status = ?, updated_at = ?, ended_at = ?, supersteps = ?, checkpoint_count = checkpoint_count + 1 WHERE id = ?"
      ).run(entry.status, entry.endedAt, entry.endedAt, entry.supersteps, entry.runId);
      const base = this.db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(entry.runId);
      const baseRec = workflowRunRecordFromRow(base);
      return this.hydrateRecord(baseRec);
    });
  }

  async listOrdered(query: WorkflowRunListQuery): Promise<WorkflowRunCandidate[]> {
    return listWorkflowRunsOrdered({ get: async (id) => {
      const raw = this.db.prepare("SELECT id, status, updated_at FROM omega_workflow_runs WHERE id = ?").get(id);
      if (raw === undefined || raw === null) return undefined;
      const row = asRow(raw);
      return { id: stringColumn(row, "id"), status: stringColumn(row, "status") as AgentWorkflowRunStatus, updatedAt: stringColumn(row, "updated_at") };
    } }, query);
  }

  async saveIf(id: string, build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined): Promise<WorkflowRunRecord | undefined> {
    // BEGIN IMMEDIATE takes the write lock before the read, so another connection cannot save between.
    return this.transaction(() => this.saveConditionalRecord(id, build));
  }

  async saveIfOwned(
    id: string,
    expectedOwner: unknown,
    build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined
  ): Promise<WorkflowRunRecord | undefined> {
    return this.transaction(() => {
      if (this.ownershipGuard === undefined) throw new Error("Workflow run ownership guard is not configured");
      const checked: unknown = this.ownershipGuard(this.db, id, expectedOwner);
      if (checked !== undefined) throw new Error("Workflow run ownership guard must be synchronous");
      return this.saveConditionalRecord(id, build);
    });
  }

  private saveConditionalRecord(
    id: string,
    build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined
  ): WorkflowRunRecord | undefined {
    const row = this.db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(id);
    const current = row === undefined || row === null ? undefined : this.hydrateRecord(workflowRunRecordFromRow(row));
    const input = build(current);
    if (input === undefined) return undefined;
    const { run: { id: recordId } } = input;
    if (recordId !== id) {
      throw new Error(`saveIf for run ${id} was given a record for run ${recordId}.`);
    }
    const record = workflowRunRecord(input);
    this.saveRecord(record);
    return record;
  }

  async list(status?: AgentWorkflowRunStatus): Promise<WorkflowRunRecord[]> {
    const rows = status === undefined
      ? this.db.prepare("SELECT payload_json FROM omega_workflow_runs ORDER BY created_at ASC, rowid ASC").all()
      : this.db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE status = ? ORDER BY created_at ASC, rowid ASC").all(status);
    return rows.map((row) => this.hydrateRecord(workflowRunRecordFromRow(row)));
  }

  async findByMetadata(
    key: WorkflowRunMetadataIndexKey,
    value: string,
    options?: { readonly limit?: number }
  ): Promise<WorkflowRunRecord[]> {
    if (key !== "resumedFromCheckpointId" && key !== "adapterInvocationId" && key !== "conversationId") {
      throw new RangeError(`Unsupported metadata index key: ${String(key)}`);
    }
    const limit = options?.limit !== undefined && Number.isSafeInteger(options.limit) && options.limit > 0
      ? options.limit
      : 100;
    const rows = this.db.prepare(
      `SELECT payload_json FROM omega_workflow_runs WHERE json_extract(payload_json, '$.metadata.${key}') = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`
    ).all(value, limit);
    return rows.map((row) => this.hydrateRecord(workflowRunRecordFromRow(row)));
  }

  async listWaitingExpiryCandidates(options?: {
    readonly limit?: number;
    readonly offset?: number;
  }): Promise<readonly WorkflowRunExpiryCandidate[]> {
    const limit = options?.limit !== undefined && Number.isSafeInteger(options.limit) && options.limit > 0
      ? options.limit
      : 200;
    const offset = options?.offset !== undefined && Number.isSafeInteger(options.offset) && options.offset >= 0
      ? options.offset
      : 0;
    const rows = this.db.prepare(
      "SELECT id FROM omega_workflow_runs WHERE status = 'waiting' ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?"
    ).all(limit, offset) as Array<{ id?: unknown }>;
    return rows
      .map((row) => row.id)
      .filter((id): id is string => typeof id === "string")
      .map((id) => ({ id }));
  }

  async listByThread(threadId: string, options?: { readonly limit?: number }): Promise<WorkflowRunRecord[]> {
    const query = workflowThreadQuery(threadId, options);
    // An upsert keeps its rowid, so among runs created in the same millisecond the later first save comes first.
    return this.db.prepare(`SELECT payload_json FROM omega_workflow_runs WHERE json_extract(payload_json, '$.metadata.threadId') = ?
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(query.threadId, query.limit).map((row) => this.hydrateRecord(workflowRunRecordFromRow(row)));
  }

  async deleteByThread(threadId: string): Promise<WorkflowThreadDeletion> {
    const checked = checkedWorkflowThreadId(threadId);
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE json_extract(payload_json, '$.metadata.threadId') = ?").all(checked);
      const hydrated = rows.map((row) => this.hydrateRecord(workflowRunRecordFromRow(row)));
      const checkpoints = hydrated.reduce((sum, record) => sum + record.run.checkpoints.length, 0);
      for (const record of hydrated) {
        this.db.prepare("DELETE FROM omega_workflow_run_checkpoints WHERE run_id = ?").run(record.id);
      }
      this.db.prepare("DELETE FROM omega_workflow_runs WHERE json_extract(payload_json, '$.metadata.threadId') = ?").run(checked);
      return { runs: rows.length, checkpoints };
    });
  }

  async pruneThread(threadId: string, options: WorkflowThreadPruneQuery): Promise<number> {
    const checked = checkedWorkflowThreadId(threadId);
    const keep = workflowThreadPruneKeep(options);
    return this.transaction(() => {
      let removed = 0;
      const rows = this.db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE json_extract(payload_json, '$.metadata.threadId') = ?").all(checked);
      for (const record of rows.map((row) => this.hydrateRecord(workflowRunRecordFromRow(row)))) {
        const pruned = prunedWorkflowRunRecord(record, keep);
        if (pruned === undefined) continue;
        this.db.prepare("DELETE FROM omega_workflow_run_checkpoints WHERE run_id = ?").run(record.id);
        this.db.prepare("UPDATE omega_workflow_runs SET payload_json = ?, checkpoint_count = ? WHERE id = ?")
          .run(JSON.stringify(workflowRunRecordToJson(pruned)), pruned.run.checkpoints.length, record.id);
        removed += record.run.checkpoints.length - pruned.run.checkpoints.length;
      }
      return removed;
    });
  }

  close(): void {
    this.db.close();
  }

  private saveRecord(record: WorkflowRunRecord, preserveDeltaCheckpoints = false): void {
    const payload = workflowRunRecordToJson(record);
    this.transaction(() => {
      if (!preserveDeltaCheckpoints) {
        this.db.prepare("DELETE FROM omega_workflow_run_checkpoints WHERE run_id = ?").run(record.id);
      }
      this.db
        .prepare(`
          INSERT INTO omega_workflow_runs (
            id, workflow_id, trace_id, status, created_at, updated_at, started_at, ended_at,
            supersteps, step_count, checkpoint_count, stream_event_count, payload_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            workflow_id = excluded.workflow_id,
            trace_id = excluded.trace_id,
            status = excluded.status,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            started_at = excluded.started_at,
            ended_at = excluded.ended_at,
            supersteps = excluded.supersteps,
            step_count = excluded.step_count,
            checkpoint_count = excluded.checkpoint_count,
            stream_event_count = excluded.stream_event_count,
            payload_json = excluded.payload_json
        `)
        .run(
          record.id,
          record.workflowId,
          record.traceId,
          record.status,
          record.createdAt,
          record.updatedAt,
          record.startedAt,
          record.endedAt,
          record.run.supersteps,
          record.run.steps.length,
          record.run.checkpoints.length,
          record.streamEvents.length,
          JSON.stringify(payload)
        );
    });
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

type SqliteWorkerRunKind =
  | "agent_release_online_eval"
  | "app_proof_bundle_drift"
  | "model_route_policy_drift";

interface SqliteWorkerRunRecordBase {
  readonly id: string;
  readonly scheduleId: string;
  readonly status: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly attempt: number;
  readonly nextRunAt: string;
  readonly nextRetryAt?: string | undefined;
  readonly fingerprint: string;
}

interface SqliteWorkerRunFilterBase {
  readonly scheduleId?: string | undefined;
  readonly status?: string | undefined;
  readonly limit?: number | undefined;
}

type SqliteWorkerRunRecordGuard<T extends SqliteWorkerRunRecordBase> = (value: unknown) => value is T;
type SqliteWorkerRunSelector<T extends SqliteWorkerRunRecordBase, F extends SqliteWorkerRunFilterBase> = (
  records: readonly T[],
  filter: F
) => T[];

abstract class SqliteWorkerRunStoreBase<
  T extends SqliteWorkerRunRecordBase,
  F extends SqliteWorkerRunFilterBase
> {
  private inTransaction = false;

  protected constructor(
    private readonly db: SqliteDatabase,
    private readonly kind: SqliteWorkerRunKind,
    private readonly isRecord: SqliteWorkerRunRecordGuard<T>,
    private readonly filterRecords: SqliteWorkerRunSelector<T, F>,
    private readonly invalidPayloadMessage: string
  ) {}

  async recordRun(record: T): Promise<T> {
    const payload = sqliteWorkerRunRecordToJson(record);
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO omega_worker_runs (
            kind, id, schedule_id, status, started_at, completed_at, attempt, next_run_at,
            next_retry_at, fingerprint, payload_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(kind, id) DO UPDATE SET
            schedule_id = excluded.schedule_id,
            status = excluded.status,
            started_at = excluded.started_at,
            completed_at = excluded.completed_at,
            attempt = excluded.attempt,
            next_run_at = excluded.next_run_at,
            next_retry_at = excluded.next_retry_at,
            fingerprint = excluded.fingerprint,
            payload_json = excluded.payload_json
        `)
        .run(
          this.kind,
          record.id,
          record.scheduleId,
          record.status,
          record.startedAt,
          record.completedAt,
          record.attempt,
          record.nextRunAt,
          record.nextRetryAt ?? null,
          record.fingerprint,
          JSON.stringify(payload)
        );
    });
    return record;
  }

  async getRun(id: string): Promise<T | undefined> {
    const row = this.db
      .prepare("SELECT payload_json FROM omega_worker_runs WHERE kind = ? AND id = ?")
      .get(this.kind, id);
    return row === undefined || row === null ? undefined : this.recordFromRow(row);
  }

  async listRuns(filter: F = {} as F): Promise<T[]> {
    const records = this.db
      .prepare("SELECT payload_json FROM omega_worker_runs WHERE kind = ? ORDER BY started_at ASC, rowid ASC")
      .all(this.kind)
      .map((row) => this.recordFromRow(row));
    return this.filterRecords(records, filter);
  }

  close(): void {
    this.db.close();
  }

  private recordFromRow(row: unknown): T {
    const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
    if (!this.isRecord(value)) {
      throw new Error(this.invalidPayloadMessage);
    }
    return sqliteWorkerRunRecordToJson(value);
  }

  private transaction<TValue>(body: () => TValue): TValue {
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

export class SqliteAgentReleaseOnlineEvalWorkerRunStore
  extends SqliteWorkerRunStoreBase<AgentReleaseOnlineEvalWorkerRunRecord, AgentReleaseOnlineEvalWorkerRunFilter>
  implements AgentReleaseOnlineEvalWorkerRunStore {
  private constructor(db: SqliteDatabase) {
    super(
      db,
      "agent_release_online_eval",
      isOnlineEvalWorkerRunRecord,
      filterOnlineEvalWorkerRuns,
      "SQLite agent release online-eval worker run payload is invalid."
    );
  }

  static async open(
    databasePath: string,
    options: SqliteStoreOptions = {}
  ): Promise<SqliteAgentReleaseOnlineEvalWorkerRunStore> {
    const db = await openDatabase(databasePath, options, setupWorkerRunSchema);
    return new SqliteAgentReleaseOnlineEvalWorkerRunStore(db);
  }
}

export class SqliteAppProofBundleDriftWorkerRunStore
  extends SqliteWorkerRunStoreBase<AppProofBundleDriftWorkerRunRecord, AppProofBundleDriftWorkerRunFilter>
  implements AppProofBundleDriftWorkerRunStore {
  private constructor(db: SqliteDatabase) {
    super(
      db,
      "app_proof_bundle_drift",
      isAppProofDriftWorkerRunRecord,
      filterAppProofDriftWorkerRuns,
      "SQLite app proof bundle drift worker run payload is invalid."
    );
  }

  static async open(
    databasePath: string,
    options: SqliteStoreOptions = {}
  ): Promise<SqliteAppProofBundleDriftWorkerRunStore> {
    const db = await openDatabase(databasePath, options, setupWorkerRunSchema);
    return new SqliteAppProofBundleDriftWorkerRunStore(db);
  }
}

export class SqliteModelRoutePolicyDriftWorkerRunStore
  extends SqliteWorkerRunStoreBase<ModelRoutePolicyDriftWorkerRunRecord, ModelRoutePolicyDriftWorkerRunFilter>
  implements ModelRoutePolicyDriftWorkerRunStore {
  private constructor(db: SqliteDatabase) {
    super(
      db,
      "model_route_policy_drift",
      isModelRoutePolicyDriftWorkerRunRecord,
      filterModelRoutePolicyDriftWorkerRuns,
      "SQLite model route policy drift worker run payload is invalid."
    );
  }

  static async open(
    databasePath: string,
    options: SqliteStoreOptions = {}
  ): Promise<SqliteModelRoutePolicyDriftWorkerRunStore> {
    const db = await openDatabase(databasePath, options, setupWorkerRunSchema);
    return new SqliteModelRoutePolicyDriftWorkerRunStore(db);
  }
}

/**
 * Durable proof-receipt ledger backed by Node's native `node:sqlite`.
 *
 * This mirrors {@link InMemoryOmegaProofReceiptStore}/{@link FileOmegaProofReceiptStore}
 * semantics: records are normalized through the shared proof-record helper, duplicate ids are
 * idempotent only when the fingerprint matches, and list filters use the same in-memory selector.
 * Indexed columns support direct lookup and future server-side filters without making SQL the
 * source of truth for proof semantics.
 */
export class SqliteOmegaProofReceiptStore implements OmegaProofReceiptStore {
  private inTransaction = false;

  private constructor(private readonly db: SqliteDatabase) {}

  static async open(databasePath: string, options: SqliteStoreOptions = {}): Promise<SqliteOmegaProofReceiptStore> {
    const db = await openDatabase(databasePath, options, setupProofReceiptSchema);
    return new SqliteOmegaProofReceiptStore(db);
  }

  async save(input: OmegaProofReceiptRecordCreateInput | OmegaProofReceiptRecord): Promise<OmegaProofReceiptRecord> {
    const record = normalizeSqliteProofReceiptRecord(refuseEditedSqliteProofReceipt(input));
    const current = await this.get(record.id);
    if (current !== undefined) {
      assertSqliteProofReceiptRecordIdentity(current, record);
      return current;
    }
    const payload = omegaProofReceiptRecordToJson(record);
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO omega_proof_receipts (
            id, protocol, status, passed, surface, source, generated_at, created_at, fingerprint, tags_json, payload_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          record.id,
          record.protocol,
          record.status,
          record.passed ? 1 : 0,
          record.surface,
          record.source ?? null,
          record.generatedAt,
          record.createdAt,
          record.fingerprint,
          JSON.stringify(record.tags),
          JSON.stringify(payload)
        );
    });
    return record;
  }

  async get(id: string): Promise<OmegaProofReceiptRecord | undefined> {
    const row = this.db.prepare("SELECT payload_json FROM omega_proof_receipts WHERE id = ?").get(id);
    return row === undefined || row === null ? undefined : proofReceiptRecordFromRow(row);
  }

  async list(filter?: OmegaProofReceiptRecordFilter): Promise<OmegaProofReceiptRecord[]> {
    const records = this.db
      .prepare("SELECT payload_json FROM omega_proof_receipts ORDER BY created_at ASC, rowid ASC")
      .all()
      .map(proofReceiptRecordFromRow);
    return filterOmegaProofReceiptRecords(records, filter);
  }

  close(): void {
    this.db.close();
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

/**
 * Durable delegated-work artifact ledger backed by Node's native `node:sqlite`.
 *
 * The SQL table indexes the high-value routing/filter columns, but the canonical
 * artifact parsing, summaries, lineage, and fingerprint semantics stay in
 * `delegated-work-store.ts` so file, memory, and SQLite stores cannot drift.
 */
export class SqliteOmegaDelegatedWorkArtifactStore implements OmegaDelegatedWorkArtifactStore {
  private inTransaction = false;

  private constructor(private readonly db: SqliteDatabase) {}

  static async open(databasePath: string, options: SqliteStoreOptions = {}): Promise<SqliteOmegaDelegatedWorkArtifactStore> {
    const db = await openDatabase(databasePath, options, setupDelegatedWorkArtifactSchema);
    return new SqliteOmegaDelegatedWorkArtifactStore(db);
  }

  async save(
    input: OmegaDelegatedWorkArtifactRecordCreateInput | OmegaDelegatedWorkArtifactRecord
  ): Promise<OmegaDelegatedWorkArtifactRecord> {
    const record = normalizeSqliteDelegatedWorkArtifactRecord(input);
    const current = await this.get(record.id);
    if (current !== undefined) {
      assertSqliteDelegatedWorkArtifactRecordIdentity(current, record);
      return current;
    }
    const payload = omegaDelegatedWorkArtifactRecordToJson(record);
    this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO omega_delegated_work_artifacts (
            id, artifact_id, protocol, kind, status, source, plan_id, work_item_id, session_id,
            artifact_created_at, created_at, fingerprint, tags_json, payload_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          record.id,
          record.artifactId,
          record.protocol,
          record.kind,
          record.status,
          record.source ?? null,
          record.planId ?? null,
          record.workItemId ?? null,
          ownField(record, "sessionId") ?? null,
          record.artifactCreatedAt,
          record.createdAt,
          record.fingerprint,
          JSON.stringify(record.tags),
          JSON.stringify(payload)
        );
    });
    return record;
  }

  async get(id: string): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
    const row = this.db.prepare("SELECT payload_json FROM omega_delegated_work_artifacts WHERE id = ?").get(id);
    return row === undefined || row === null ? undefined : delegatedWorkArtifactRecordFromRow(row);
  }

  async list(filter?: OmegaDelegatedWorkArtifactRecordFilter): Promise<OmegaDelegatedWorkArtifactRecord[]> {
    const records = this.db
      .prepare("SELECT payload_json FROM omega_delegated_work_artifacts ORDER BY artifact_created_at ASC, rowid ASC")
      .all()
      .map(delegatedWorkArtifactRecordFromRow);
    return filterOmegaDelegatedWorkArtifactRecords(records, filter);
  }

  close(): void {
    this.db.close();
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

async function openDatabase(
  databasePath: string,
  options: SqliteStoreOptions,
  setupSchema?: (db: SqliteDatabase) => void
): Promise<SqliteDatabase> {
  if (databasePath !== ":memory:") {
    await mkdir(path.dirname(databasePath), { recursive: true });
  }

  const sqlite = (await importNodeSqlite()) as SqliteModule;
  const db = new sqlite.DatabaseSync(databasePath, {
    timeout: options.timeoutMs ?? 5_000,
    defensive: true
  });
  try {
    // Several processes opening the same fresh file at once (queued producers, a worker pool) race on
    // the WAL switch and the CREATE TABLE statements, and SQLite answers the losers "database is locked"
    // immediately, without waiting out the busy timeout. The init steps are idempotent, so retry them
    // on a lock error within a bounded budget (see runWithColdInitRetry in sqlite-brain-memory.ts).
    runWithColdInitRetry(() => {
      db.exec("PRAGMA foreign_keys = ON;");
      // Deleted rows must not linger in freed pages: an erasure that only unlinks a row leaves its bytes on disk.
      db.exec("PRAGMA secure_delete = ON;");
      if (databasePath !== ":memory:") {
        db.exec("PRAGMA journal_mode = WAL;");
      }
      setupSchema?.(db);
    });
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve the initialization error when closing a partially opened database fails.
    }
    throw error;
  }
}

function removeSqliteMigrationBackup(backupPath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      unlinkSync(`${backupPath}${suffix}`);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
}

function assertSqliteIntegrity(db: SqliteDatabase): void {
  const result = db.prepare("PRAGMA integrity_check;").get() as { integrity_check?: unknown } | undefined;
  if (result?.integrity_check !== "ok") {
    throw new Error(`SQLite integrity check failed (${String(result?.integrity_check ?? "no result")})`);
  }
}

async function importNodeSqlite(): Promise<unknown> {
  const moduleName = "node:sqlite";
  try {
    return await import(moduleName);
  } catch (error) {
    throw new Error(
      `SQLite stores require Node's node:sqlite module. Use Node 22.13+ or configure FileMemoryStore/FileLearningStore instead. Cause: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

function hasMemorySchemaTable(db: SqliteDatabase): boolean {
  return ["omega_memory", "omega_memory_operations"].some((name) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
  );
}

function hasSqliteColumn(db: SqliteDatabase, table: string, column: string): boolean {
  return db.prepare(`PRAGMA table_info(${table});`).all().some((entry) => String((entry as { name?: unknown }).name) === column);
}

function hasSqliteIndex(db: SqliteDatabase, index: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(index) !== undefined;
}

function memorySchemaMigrationNeeded(db: SqliteDatabase): boolean {
  const row = db.prepare("PRAGMA user_version;").get() as { user_version?: unknown } | undefined;
  const version = Number(row?.user_version ?? 0);
  const memoryColumns = new Set(db.prepare("PRAGMA table_info(omega_memory);").all().map((entry) => String((entry as { name?: unknown }).name)));
  const operationColumns = new Set(db.prepare("PRAGMA table_info(omega_memory_operations);").all().map((entry) => String((entry as { name?: unknown }).name)));
  const requiredTables = ["omega_memory", "omega_memory_blocks", "omega_memory_links", "omega_memory_operations", "omega_memory_tombstone_audit_ids"];
  const missingTables = requiredTables.some((name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) === undefined);
  const missingColumns = !["org_id", "record_json"].every((column) => memoryColumns.has(column)) ||
    !["restore_carried", "logged_org"].every((column) => operationColumns.has(column));
  const requiredIndexes = [
    "omega_memory_scope_idx", "omega_memory_owner_idx", "omega_memory_workspace_idx", "omega_memory_agent_idx",
    "omega_memory_session_idx", "omega_memory_scope_session_idx", "omega_memory_meta_session_idx",
    "omega_memory_session_owner_idx", "omega_memory_kind_idx", "omega_memory_meta_source_session_idx",
    "omega_memory_session_digest_idx", "omega_memory_blocks_scope_idx", "omega_memory_blocks_workspace_idx",
    "omega_memory_blocks_owner_idx", "omega_memory_blocks_namespace_idx", "omega_memory_links_source_idx",
    "omega_memory_links_target_idx", "omega_memory_links_kind_idx", "omega_memory_operations_kind_idx",
    "omega_memory_operations_memory_idx", "omega_memory_operations_block_idx", "omega_memory_operations_link_idx"
  ];
  const missingIndexes = requiredIndexes.some((name) => !hasSqliteIndex(db, name));
  // Pre-versioned databases already carrying all current tables, columns, and indexes need no write-locking migration.
  if (version === 0 && !missingTables && !missingColumns && !missingIndexes) return false;
  return !Number.isInteger(version) || version !== 4 || missingTables || missingColumns || missingIndexes;
}

function setupMemorySchema(db: SqliteDatabase, databasePath: string): void {
  if (databasePath !== ":memory:" && databasePath !== "" && !databasePath.startsWith("file:")) {
    // Older builds could leave a plaintext pre-migration snapshot after a crash. New migrations
    // are transactional and never create one, so remove that legacy copy before opening the store.
    removeSqliteMigrationBackup(`${databasePath}.pre-migration`);
  }
  const migrationPending = memorySchemaMigrationNeeded(db);
  if (migrationPending) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      if (memorySchemaMigrationNeeded(db)) {
        const stampVersion = hasMemorySchemaTable(db);
        assertSqliteIntegrity(db);
        db.exec(`
    CREATE TABLE IF NOT EXISTS omega_memory (
      id TEXT PRIMARY KEY,
      kind TEXT,
      scope TEXT NOT NULL,
      owner_id TEXT,
      org_id TEXT,
      workspace_id TEXT,
      agent_id TEXT,
      session_id TEXT,
      content TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      importance REAL NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      metadata_json TEXT,
      record_json TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_memory_scope_idx ON omega_memory(scope);
    CREATE INDEX IF NOT EXISTS omega_memory_owner_idx ON omega_memory(owner_id);
    CREATE INDEX IF NOT EXISTS omega_memory_workspace_idx ON omega_memory(workspace_id);
    CREATE INDEX IF NOT EXISTS omega_memory_agent_idx ON omega_memory(agent_id);
    CREATE INDEX IF NOT EXISTS omega_memory_session_idx ON omega_memory(session_id);
    CREATE INDEX IF NOT EXISTS omega_memory_scope_session_idx ON omega_memory(scope, session_id);
    CREATE INDEX IF NOT EXISTS omega_memory_meta_session_idx ON omega_memory(json_extract(metadata_json, '$.sessionId'));
    CREATE INDEX IF NOT EXISTS omega_memory_session_owner_idx ON omega_memory(session_id, owner_id);
    CREATE INDEX IF NOT EXISTS omega_memory_kind_idx ON omega_memory(kind); CREATE INDEX IF NOT EXISTS omega_memory_scope_session_idx ON omega_memory(scope, session_id); CREATE INDEX IF NOT EXISTS omega_memory_meta_session_idx ON omega_memory(json_extract(metadata_json, '$.sessionId'));
    CREATE INDEX IF NOT EXISTS omega_memory_meta_source_session_idx ON omega_memory(json_extract(metadata_json, '$.source.sessionId')) WHERE json_extract(metadata_json, '$.source.sessionId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS omega_memory_session_digest_idx ON omega_memory(owner_id, scope) WHERE json_extract(metadata_json, '$.sessionDigest') IS NOT NULL;
    CREATE TABLE IF NOT EXISTS omega_memory_blocks (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      content TEXT NOT NULL,
      scope TEXT NOT NULL,
      description TEXT,
      namespace TEXT,
      owner_id TEXT,
      workspace_id TEXT,
      agent_ids_json TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      read_only INTEGER NOT NULL,
      limit_value INTEGER,
      version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      metadata_json TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_memory_blocks_scope_idx ON omega_memory_blocks(scope);
    CREATE INDEX IF NOT EXISTS omega_memory_blocks_workspace_idx ON omega_memory_blocks(workspace_id);
    CREATE INDEX IF NOT EXISTS omega_memory_blocks_owner_idx ON omega_memory_blocks(owner_id);
    CREATE INDEX IF NOT EXISTS omega_memory_blocks_namespace_idx ON omega_memory_blocks(namespace);
    CREATE TABLE IF NOT EXISTS omega_memory_links (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      label TEXT,
      weight REAL NOT NULL,
      created_at TEXT NOT NULL,
      metadata_json TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_memory_links_source_idx ON omega_memory_links(source_id);
    CREATE INDEX IF NOT EXISTS omega_memory_links_target_idx ON omega_memory_links(target_id);
    CREATE INDEX IF NOT EXISTS omega_memory_links_kind_idx ON omega_memory_links(kind);
    CREATE TABLE IF NOT EXISTS omega_memory_operations (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL,
      actor_agent_id TEXT,
      actor_user_id TEXT,
      memory_id TEXT,
      block_id TEXT,
      link_id TEXT,
      before_json TEXT,
      after_json TEXT,
      metadata_json TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_memory_operations_kind_idx ON omega_memory_operations(kind);
    CREATE INDEX IF NOT EXISTS omega_memory_operations_memory_idx ON omega_memory_operations(memory_id);
    CREATE INDEX IF NOT EXISTS omega_memory_operations_block_idx ON omega_memory_operations(block_id);
    CREATE INDEX IF NOT EXISTS omega_memory_operations_link_idx ON omega_memory_operations(link_id); CREATE TABLE IF NOT EXISTS omega_memory_tombstone_audit_ids (id TEXT PRIMARY KEY) STRICT; -- additive: the store's own tombstone audit-entry ids
        `);
        migrateMemorySchema(db, stampVersion);
      }
      db.exec("COMMIT;");
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Preserve the migration error when rollback itself cannot run.
      }
      throw error;
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS omega_memory_org_idx ON omega_memory(org_id);");
  setupManagedBlockTagIndex(db);
  setupMemoryTextIndex(db); // v3.8f (V4): the store-held mark of a log row a restore carried in (no bundle or caller reads or writes it)
}

function migrateMemorySchema(db: SqliteDatabase, stampVersion: boolean): void {
  const row = db.prepare("PRAGMA user_version;").get() as { user_version?: unknown } | undefined;
  let version = Number(row?.user_version ?? 0);
  if (!Number.isInteger(version) || version < 0 || version > 4) {
    throw new Error(`Unsupported omega memory schema version: ${String(row?.user_version ?? "unknown")}`);
  }
  // A brand-new database is created with the current schema below. Do not stamp it: the
  // unversioned fresh-file schema is part of the C+ off byte-identity contract. Existing
  // legacy schemas still use the ordered migration ledger.
  if (!stampVersion && version === 0) {
    addMemoryColumnIfMissing(db, "org_id", "ALTER TABLE omega_memory ADD COLUMN org_id TEXT;");
    addMemoryColumnIfMissing(db, "record_json", "ALTER TABLE omega_memory ADD COLUMN record_json TEXT;");
    addMemoryColumnIfMissing(db, "restore_carried", "ALTER TABLE omega_memory_operations ADD COLUMN restore_carried INTEGER;");
    addMemoryColumnIfMissing(db, "logged_org", "ALTER TABLE omega_memory_operations ADD COLUMN logged_org TEXT;");
    return;
  }
  if (version < 1 || !hasSqliteColumn(db, "omega_memory", "org_id")) {
    addMemoryColumnIfMissing(db, "org_id", "ALTER TABLE omega_memory ADD COLUMN org_id TEXT;");
    if (version < 1) { db.exec("PRAGMA user_version = 1;"); version = 1; }
  }
  if (version < 2 || !hasSqliteColumn(db, "omega_memory", "record_json")) {
    addMemoryColumnIfMissing(db, "record_json", "ALTER TABLE omega_memory ADD COLUMN record_json TEXT;");
    if (version < 2) { db.exec("PRAGMA user_version = 2;"); version = 2; }
  }
  if (version < 3 || !hasSqliteColumn(db, "omega_memory_operations", "restore_carried")) {
    addMemoryColumnIfMissing(db, "restore_carried", "ALTER TABLE omega_memory_operations ADD COLUMN restore_carried INTEGER;");
    if (version < 3) { db.exec("PRAGMA user_version = 3;"); version = 3; }
  }
  if (version < 4 || !hasSqliteColumn(db, "omega_memory_operations", "logged_org")) {
    addMemoryColumnIfMissing(db, "logged_org", "ALTER TABLE omega_memory_operations ADD COLUMN logged_org TEXT;");
    if (version < 4) { db.exec("PRAGMA user_version = 4;"); version = 4; }
  }
}

function addMemoryColumnIfMissing(db: SqliteDatabase, column: string, statement: string): void {
  try {
    db.exec(statement);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const duplicate = new RegExp(`duplicate column name:\\s*${column}$`, "i").test(message.trim());
    if (!duplicate) throw error;
  }
}

/**
 * ki6: the lexical candidate index. An FTS5 table over the rows' `content` and `tags_json`, kept in step with
 * `omega_memory` by three triggers, so every write path (put, update, delete, restore) maintains it. It only chooses
 * which rows a search reads when the filters admit more than the candidate limit; ranking still runs the shared law
 * in JavaScript. A database that has none (created before this index) is indexed once, here.
 */
function setupMemoryTextIndex(db: SqliteDatabase): void {
  const existed = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'omega_memory_fts'").get() !== undefined;
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS omega_memory_fts USING fts5(content, tags_json, content='omega_memory', content_rowid='rowid');
    CREATE TRIGGER IF NOT EXISTS omega_memory_fts_ai AFTER INSERT ON omega_memory BEGIN
      INSERT INTO omega_memory_fts(rowid, content, tags_json) VALUES (new.rowid, new.content, new.tags_json);
    END;
    CREATE TRIGGER IF NOT EXISTS omega_memory_fts_ad AFTER DELETE ON omega_memory BEGIN
      INSERT INTO omega_memory_fts(omega_memory_fts, rowid, content, tags_json) VALUES ('delete', old.rowid, old.content, old.tags_json);
    END;
    CREATE TRIGGER IF NOT EXISTS omega_memory_fts_au AFTER UPDATE ON omega_memory BEGIN
      INSERT INTO omega_memory_fts(omega_memory_fts, rowid, content, tags_json) VALUES ('delete', old.rowid, old.content, old.tags_json);
      INSERT INTO omega_memory_fts(rowid, content, tags_json) VALUES (new.rowid, new.content, new.tags_json);
    END;
  `);
  // C2: with FTS5 secure-delete off, a delete writes only a marker and the row's tokens stay in the index segments on disk. An index
  // created without it is rebuilt once, so the segments an earlier delete left behind are rewritten.
  setupMemoryTextIndexDirtyMarker(db, existed);
  const secureDelete = db.prepare("SELECT v FROM omega_memory_fts_config WHERE k = 'secure-delete'").get() as { v?: unknown } | undefined;
  if (!existed || Number(secureDelete?.v) !== 1) rebuildMemoryTextIndexAtOpen(db); // before the flag: an interrupted rebuild runs again
  if (Number(secureDelete?.v) !== 1) { db.exec("INSERT INTO omega_memory_fts(omega_memory_fts, rank) VALUES ('secure-delete', 1);"); if (existed) checkpointSqliteWal(db); } // review P3-5: the upgrade rebuild's new pages sit in the WAL and the old ones in the main file until a checkpoint folds them
}

function setupLearningSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_learning (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      status TEXT NOT NULL,
      content TEXT NOT NULL,
      confidence REAL NOT NULL,
      evidence_count INTEGER NOT NULL,
      tags_json TEXT NOT NULL,
      metadata_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_learning_agent_idx ON omega_learning(agent_id);
    CREATE INDEX IF NOT EXISTS omega_learning_status_idx ON omega_learning(status);
  `);
}

function setupContextRepairPolicySchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_context_repair_policies (
      id TEXT PRIMARY KEY,
      policy_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      application_id TEXT NOT NULL,
      candidate_context_record_id TEXT NOT NULL,
      rollback_context_record_id TEXT NOT NULL,
      release_id TEXT,
      owner_id TEXT,
      reviewer_id TEXT,
      previous_version_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_context_repair_policies_policy_idx ON omega_context_repair_policies(policy_id);
    CREATE INDEX IF NOT EXISTS omega_context_repair_policies_status_idx ON omega_context_repair_policies(status);
    CREATE INDEX IF NOT EXISTS omega_context_repair_policies_application_idx ON omega_context_repair_policies(application_id);
    CREATE INDEX IF NOT EXISTS omega_context_repair_policies_candidate_idx ON omega_context_repair_policies(candidate_context_record_id);
    CREATE INDEX IF NOT EXISTS omega_context_repair_policies_rollback_idx ON omega_context_repair_policies(rollback_context_record_id);
    CREATE INDEX IF NOT EXISTS omega_context_repair_policies_release_idx ON omega_context_repair_policies(release_id);
    CREATE INDEX IF NOT EXISTS omega_context_repair_policies_created_idx ON omega_context_repair_policies(created_at);
  `);
}

function setupAuditLogSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_audit_log (
      entry_id TEXT PRIMARY KEY,
      recorded_at TEXT NOT NULL,
      authorization_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_audit_log_recorded_idx ON omega_audit_log(recorded_at);
  `);
}

function setupAgentReleaseRegistrySchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_agent_releases (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      environment TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_agent_releases_agent_idx ON omega_agent_releases(agent_id);
    CREATE INDEX IF NOT EXISTS omega_agent_releases_environment_idx ON omega_agent_releases(environment);
    CREATE INDEX IF NOT EXISTS omega_agent_releases_status_idx ON omega_agent_releases(status);
    CREATE INDEX IF NOT EXISTS omega_agent_releases_created_idx ON omega_agent_releases(created_at);
  `);
}

function setupEvalRegistrySchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_eval_registry_records (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      family_id TEXT NOT NULL,
      suite_record_id TEXT,
      agent_id TEXT,
      workflow_id TEXT,
      release_id TEXT,
      proof_id TEXT,
      version INTEGER,
      passed INTEGER,
      created_at TEXT NOT NULL,
      fingerprint TEXT,
      tags_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY(kind, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_eval_registry_kind_idx ON omega_eval_registry_records(kind);
    CREATE INDEX IF NOT EXISTS omega_eval_registry_family_idx ON omega_eval_registry_records(kind, family_id);
    CREATE INDEX IF NOT EXISTS omega_eval_registry_suite_record_idx ON omega_eval_registry_records(kind, suite_record_id);
    CREATE INDEX IF NOT EXISTS omega_eval_registry_agent_idx ON omega_eval_registry_records(kind, agent_id);
    CREATE INDEX IF NOT EXISTS omega_eval_registry_workflow_idx ON omega_eval_registry_records(kind, workflow_id);
    CREATE INDEX IF NOT EXISTS omega_eval_registry_release_idx ON omega_eval_registry_records(kind, release_id);
    CREATE INDEX IF NOT EXISTS omega_eval_registry_proof_idx ON omega_eval_registry_records(kind, proof_id);
    CREATE INDEX IF NOT EXISTS omega_eval_registry_passed_idx ON omega_eval_registry_records(kind, passed);
    CREATE INDEX IF NOT EXISTS omega_eval_registry_created_idx ON omega_eval_registry_records(kind, created_at);
  `);
}

function setupDurableRunSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_durable_runs (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      status TEXT NOT NULL,
      session_id TEXT NOT NULL,
      trace_id TEXT NOT NULL,
      runtime_run_id TEXT,
      runtime_trace_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      ended_at TEXT,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_durable_runs_agent_idx ON omega_durable_runs(agent_id);
    CREATE INDEX IF NOT EXISTS omega_durable_runs_status_idx ON omega_durable_runs(status);
    CREATE INDEX IF NOT EXISTS omega_durable_runs_session_idx ON omega_durable_runs(session_id);
    CREATE INDEX IF NOT EXISTS omega_durable_runs_trace_idx ON omega_durable_runs(trace_id);
    CREATE INDEX IF NOT EXISTS omega_durable_runs_created_idx ON omega_durable_runs(created_at);
    CREATE INDEX IF NOT EXISTS omega_durable_runs_updated_idx ON omega_durable_runs(updated_at);
  `);
}

function setupDurableTaskJournalSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_durable_task_journal (
      idempotency_key TEXT PRIMARY KEY,
      record_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      epoch_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      step_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      identity_fingerprint TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_durable_task_journal_task_idx ON omega_durable_task_journal(task_id);
    CREATE INDEX IF NOT EXISTS omega_durable_task_journal_epoch_idx ON omega_durable_task_journal(epoch_id);
    CREATE INDEX IF NOT EXISTS omega_durable_task_journal_step_idx ON omega_durable_task_journal(step_id);
    CREATE INDEX IF NOT EXISTS omega_durable_task_journal_kind_idx ON omega_durable_task_journal(step_kind);
    CREATE INDEX IF NOT EXISTS omega_durable_task_journal_status_idx ON omega_durable_task_journal(status);
    CREATE INDEX IF NOT EXISTS omega_durable_task_journal_identity_idx ON omega_durable_task_journal(identity_fingerprint);
    CREATE INDEX IF NOT EXISTS omega_durable_task_journal_fingerprint_idx ON omega_durable_task_journal(fingerprint);
    CREATE INDEX IF NOT EXISTS omega_durable_task_journal_created_idx ON omega_durable_task_journal(created_at);
  `);
}

function setupWorkflowRunSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_workflow_runs (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      trace_id TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      supersteps INTEGER NOT NULL,
      step_count INTEGER NOT NULL,
      checkpoint_count INTEGER NOT NULL,
      stream_event_count INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_workflow_runs_workflow_idx ON omega_workflow_runs(workflow_id);
    CREATE INDEX IF NOT EXISTS omega_workflow_runs_trace_idx ON omega_workflow_runs(trace_id);
    CREATE INDEX IF NOT EXISTS omega_workflow_runs_status_idx ON omega_workflow_runs(status);
    CREATE INDEX IF NOT EXISTS omega_workflow_runs_created_idx ON omega_workflow_runs(created_at);
    CREATE INDEX IF NOT EXISTS omega_workflow_runs_updated_idx ON omega_workflow_runs(updated_at);
    CREATE TABLE IF NOT EXISTS omega_workflow_run_checkpoints (
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      checkpoint_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (run_id, seq)
    ) STRICT;
  `);
}

function setupWorkerRunSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_worker_runs (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      next_run_at TEXT NOT NULL,
      next_retry_at TEXT,
      fingerprint TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY(kind, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_worker_runs_schedule_idx ON omega_worker_runs(kind, schedule_id);
    CREATE INDEX IF NOT EXISTS omega_worker_runs_status_idx ON omega_worker_runs(kind, status);
    CREATE INDEX IF NOT EXISTS omega_worker_runs_started_idx ON omega_worker_runs(kind, started_at);
    CREATE INDEX IF NOT EXISTS omega_worker_runs_fingerprint_idx ON omega_worker_runs(kind, fingerprint);
  `);
}

function setupProofReceiptSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_proof_receipts (
      id TEXT PRIMARY KEY,
      protocol TEXT NOT NULL,
      status TEXT NOT NULL,
      passed INTEGER NOT NULL,
      surface TEXT NOT NULL,
      source TEXT,
      generated_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_proof_receipts_protocol_idx ON omega_proof_receipts(protocol);
    CREATE INDEX IF NOT EXISTS omega_proof_receipts_status_idx ON omega_proof_receipts(status);
    CREATE INDEX IF NOT EXISTS omega_proof_receipts_passed_idx ON omega_proof_receipts(passed);
    CREATE INDEX IF NOT EXISTS omega_proof_receipts_surface_idx ON omega_proof_receipts(surface);
    CREATE INDEX IF NOT EXISTS omega_proof_receipts_source_idx ON omega_proof_receipts(source);
    CREATE INDEX IF NOT EXISTS omega_proof_receipts_created_idx ON omega_proof_receipts(created_at);
  `);
}

function setupDelegatedWorkArtifactSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_delegated_work_artifacts (
      id TEXT PRIMARY KEY,
      artifact_id TEXT NOT NULL,
      protocol TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      source TEXT,
      plan_id TEXT,
      work_item_id TEXT,
      session_id TEXT,
      artifact_created_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS omega_delegated_work_artifacts_artifact_idx ON omega_delegated_work_artifacts(artifact_id);
    CREATE INDEX IF NOT EXISTS omega_delegated_work_artifacts_protocol_idx ON omega_delegated_work_artifacts(protocol);
    CREATE INDEX IF NOT EXISTS omega_delegated_work_artifacts_kind_idx ON omega_delegated_work_artifacts(kind);
    CREATE INDEX IF NOT EXISTS omega_delegated_work_artifacts_status_idx ON omega_delegated_work_artifacts(status);
    CREATE INDEX IF NOT EXISTS omega_delegated_work_artifacts_source_idx ON omega_delegated_work_artifacts(source);
    CREATE INDEX IF NOT EXISTS omega_delegated_work_artifacts_plan_idx ON omega_delegated_work_artifacts(plan_id);
    CREATE INDEX IF NOT EXISTS omega_delegated_work_artifacts_work_item_idx ON omega_delegated_work_artifacts(work_item_id);
    CREATE INDEX IF NOT EXISTS omega_delegated_work_artifacts_session_idx ON omega_delegated_work_artifacts(session_id);
    CREATE INDEX IF NOT EXISTS omega_delegated_work_artifacts_artifact_created_idx ON omega_delegated_work_artifacts(artifact_created_at);
    CREATE INDEX IF NOT EXISTS omega_delegated_work_artifacts_created_idx ON omega_delegated_work_artifacts(created_at);
  `);
}

function auditLogEntryFromRow(row: unknown): OmegaAuditLogEntry {
  const value = asRow(row);
  return {
    entryId: stringColumn(value, "entry_id"),
    recordedAt: stringColumn(value, "recorded_at"),
    authorization: parseOmegaOperationAuthorization(JSON.parse(stringColumn(value, "authorization_json")))
  };
}

function agentReleaseRecordFromRow(row: unknown): AgentReleaseRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isAgentReleaseRecord(value)) {
    throw new Error("SQLite agent release payload is invalid.");
  }
  return normalizeSqliteAgentReleaseRecord(value);
}

function normalizeSqliteAgentReleaseRecord(record: AgentReleaseRecord): AgentReleaseRecord {
  return agentReleaseRecordToJson(record) as unknown as AgentReleaseRecord;
}

function sqliteEvalSuiteRecordRow(record: EvalSuiteRecord): SqliteEvalRegistryRecordRow {
  const payload = evalSuiteRecordToJson(record);
  return {
    kind: "eval_suite",
    id: record.id,
    familyId: record.suiteId,
    version: record.version,
    createdAt: record.createdAt,
    fingerprint: record.fingerprint,
    tags: record.tags,
    payload
  };
}

function sqliteEvalRunRecordRow(record: EvalRunRecord): SqliteEvalRegistryRecordRow {
  const payload = evalRunRecordToJson(record);
  return {
    kind: "eval_run",
    id: record.id,
    familyId: record.suiteId,
    suiteRecordId: record.suiteRecordId,
    agentId: ownField(record, "agentId"),
    passed: record.passed,
    createdAt: record.createdAt,
    fingerprint: record.suiteFingerprint,
    payload
  };
}

function sqliteWorkflowEvalSuiteRecordRow(record: WorkflowEvalSuiteRecord): SqliteEvalRegistryRecordRow {
  const payload = workflowEvalSuiteRecordToJson(record);
  return {
    kind: "workflow_eval_suite",
    id: record.id,
    familyId: record.suiteId,
    version: record.version,
    createdAt: record.createdAt,
    fingerprint: record.fingerprint,
    tags: record.tags,
    payload
  };
}

function sqliteWorkflowEvalRunRecordRow(record: WorkflowEvalRunRecord): SqliteEvalRegistryRecordRow {
  const payload = workflowEvalRunRecordToJson(record);
  return {
    kind: "workflow_eval_run",
    id: record.id,
    familyId: record.suiteId,
    suiteRecordId: record.suiteRecordId,
    workflowId: record.workflowId,
    passed: record.passed,
    createdAt: record.createdAt,
    fingerprint: record.suiteFingerprint,
    payload
  };
}

function sqliteSimulationScenarioRecordRow(record: SimulationScenarioRecord): SqliteEvalRegistryRecordRow {
  const payload = simulationScenarioRecordToJson(record);
  return {
    kind: "simulation_scenario",
    id: record.id,
    familyId: record.scenarioId,
    version: record.version,
    createdAt: record.createdAt,
    fingerprint: record.fingerprint,
    tags: record.tags,
    payload
  };
}

function sqliteAppProofBundleRecordRow(record: AppProofBundleRecord): SqliteEvalRegistryRecordRow {
  const payload = appProofBundleRecordToJson(record);
  return {
    kind: "app_proof_bundle",
    id: record.id,
    familyId: record.bundleId,
    agentId: ownField(record, "agentId"),
    workflowId: record.workflowId,
    releaseId: record.releaseId,
    proofId: record.proofId,
    version: record.version,
    passed: record.passed,
    createdAt: record.createdAt,
    fingerprint: record.fingerprint,
    tags: record.tags,
    payload
  };
}

function evalSuiteRecordFromRow(row: unknown): EvalSuiteRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isEvalSuiteRecord(value)) {
    throw new Error("SQLite eval suite payload is invalid.");
  }
  return evalSuiteRecordToJson(value);
}

function evalRunRecordFromRow(row: unknown): EvalRunRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isEvalRunRecord(value)) {
    throw new Error("SQLite eval run payload is invalid.");
  }
  return evalRunRecordToJson(value);
}

function workflowEvalSuiteRecordFromRow(row: unknown): WorkflowEvalSuiteRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isWorkflowEvalSuiteRecord(value)) {
    throw new Error("SQLite workflow eval suite payload is invalid.");
  }
  return workflowEvalSuiteRecordToJson(value);
}

function workflowEvalRunRecordFromRow(row: unknown): WorkflowEvalRunRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isWorkflowEvalRunRecord(value)) {
    throw new Error("SQLite workflow eval run payload is invalid.");
  }
  return workflowEvalRunRecordToJson(value);
}

function simulationScenarioRecordFromRow(row: unknown): SimulationScenarioRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isSimulationScenarioRecord(value)) {
    throw new Error("SQLite simulation scenario payload is invalid.");
  }
  return simulationScenarioRecordToJson(value);
}

function appProofBundleRecordFromRow(row: unknown): AppProofBundleRecord {
  const value = normalizePersistedAppProofBundleRecord(JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown);
  if (!isAppProofBundleRecord(value)) {
    throw new Error("SQLite app proof bundle payload is invalid.");
  }
  return appProofBundleRecordToJson(value);
}

function durableRunRecordFromRow(row: unknown): DurableRunRecord {
  const columns = asRow(row);
  const value = JSON.parse(stringColumn(columns, "payload_json")) as unknown;
  if (!isDurableRunRecord(value)) {
    throw new Error("SQLite durable run payload is invalid.");
  }
  const persisted = withoutDurableRunSignal(value);
  return durableRunRecordToJson({
    ...persisted,
    ...(typeof columns.updated_at === "string" ? { updatedAt: columns.updated_at } : {})
  });
}

function durableTaskJournalRecordFromRow(row: unknown): OmegaDurableTaskJournalRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isOmegaDurableTaskJournalRecord(value)) {
    throw new Error("SQLite durable-task journal payload is invalid.");
  }
  return omegaDurableTaskJournalRecordToJson(value);
}

function workflowRunRecordFromRow(row: unknown): WorkflowRunRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isWorkflowRunRecord(value)) {
    throw new Error("SQLite workflow run payload is invalid.");
  }
  return workflowRunRecordToJson(normalizeWorkflowRunRecord(value));
}

function durableRunRecordToJson(record: DurableRunRecord): DurableRunRecord {
  // A caller signal is process-local: never serialize it (it would read back as `{}`).
  return JSON.parse(JSON.stringify(withoutDurableRunSignal(record))) as DurableRunRecord;
}

function workflowRunRecordToJson(record: WorkflowRunRecord): WorkflowRunRecord {
  return JSON.parse(JSON.stringify(record)) as WorkflowRunRecord;
}

function sqliteWorkerRunRecordToJson<T extends SqliteWorkerRunRecordBase>(record: T): T {
  return JSON.parse(JSON.stringify(record)) as T;
}

function proofReceiptRecordFromRow(row: unknown): OmegaProofReceiptRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isOmegaProofReceiptRecord(value)) {
    throw new Error("SQLite proof receipt payload is invalid.");
  }
  return normalizeSqliteProofReceiptRecord(value);
}

function normalizeSqliteProofReceiptRecord(
  input: OmegaProofReceiptRecordCreateInput | OmegaProofReceiptRecord
): OmegaProofReceiptRecord {
  if (isOmegaProofReceiptRecord(input)) {
    const persisted = omegaProofReceiptRecordToJson(input);
    const record = createOmegaProofReceiptRecord({
      id: persisted.id,
      receipt: persisted.receipt,
      tags: [...persisted.tags],
      createdAt: persisted.createdAt,
      ...(persisted.source !== undefined ? { source: persisted.source } : {}),
      ...(persisted.metadata !== undefined ? { metadata: persisted.metadata } : {})
    });
    if (input.fingerprint !== record.fingerprint) {
      throw new Error(
        `Omega proof receipt record fingerprint mismatch for ${input.id}: expected ${record.fingerprint}, received ${input.fingerprint}.`
      );
    }
    return omegaProofReceiptRecordToJson(record);
  }
  return omegaProofReceiptRecordToJson(createOmegaProofReceiptRecord(input));
}

function assertSqliteProofReceiptRecordIdentity(
  current: OmegaProofReceiptRecord,
  next: OmegaProofReceiptRecord
): void {
  if (current.fingerprint !== next.fingerprint) {
    throw new Error(
      `Omega proof receipt record identity conflict for ${next.id}: existing fingerprint ${current.fingerprint} differs from ${next.fingerprint}.`
    );
  }
}

function delegatedWorkArtifactRecordFromRow(row: unknown): OmegaDelegatedWorkArtifactRecord {
  const value = JSON.parse(stringColumn(asRow(row), "payload_json")) as unknown;
  if (!isOmegaDelegatedWorkArtifactRecord(value)) {
    throw new Error("SQLite delegated-work artifact payload is invalid.");
  }
  return normalizeSqliteDelegatedWorkArtifactRecord(value);
}

function normalizeSqliteDelegatedWorkArtifactRecord(
  input: OmegaDelegatedWorkArtifactRecordCreateInput | OmegaDelegatedWorkArtifactRecord
): OmegaDelegatedWorkArtifactRecord {
  if (isOmegaDelegatedWorkArtifactRecord(input)) {
    const persisted = omegaDelegatedWorkArtifactRecordToJson(input);
    const record = createOmegaDelegatedWorkArtifactRecord({
      id: persisted.id,
      artifact: persisted.artifact,
      tags: [...persisted.tags],
      createdAt: persisted.createdAt,
      ...(persisted.source !== undefined ? { source: persisted.source } : {}),
      ...(persisted.metadata !== undefined ? { metadata: persisted.metadata } : {})
    });
    if (input.fingerprint !== record.fingerprint) {
      throw new Error(
        `Omega delegated-work artifact record fingerprint mismatch for ${input.id}: expected ${record.fingerprint}, received ${input.fingerprint}.`
      );
    }
    return omegaDelegatedWorkArtifactRecordToJson(record);
  }
  return omegaDelegatedWorkArtifactRecordToJson(createOmegaDelegatedWorkArtifactRecord(input));
}

function assertSqliteDelegatedWorkArtifactRecordIdentity(
  current: OmegaDelegatedWorkArtifactRecord,
  next: OmegaDelegatedWorkArtifactRecord
): void {
  if (current.fingerprint !== next.fingerprint) {
    throw new Error(
      `Omega delegated-work artifact record identity conflict for ${next.id}: existing fingerprint ${current.fingerprint} differs from ${next.fingerprint}.`
    );
  }
}

/** The query text as an FTS5 MATCH expression: its word tokens, quoted and OR-ed; undefined when it has none. */
function memoryFtsMatch(text: string | undefined): string | undefined {
  const tokens = [...new Set((text ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 32);
  return tokens.length === 0 ? undefined : tokens.map((token) => `"${token}"`).join(" OR ");
}

/**
 * ki6: bound the rows one search reads. `sql` admits rows by scope, identity and kind (`memorySearchSql`). When it admits
 * at most `limit` rows the search is that statement, unchanged, and ranks exactly the rows it always did. Beyond `limit`,
 * the search reads the union of three lists among the admitted rows, each at most `limit` long: the best BM25 matches of
 * the query text (FTS5), the most recently updated rows and the most important rows. The union is still ordered by the
 * original key, so ties break as before. At most 4 x `limit` + 1 rows reach JavaScript however many a query admits (the
 * probe's `limit` + 1, then up to three lists of `limit`).
 */
function memoryCandidateRows(search: { sql: string; params: unknown[]; admitted: string; order: string }, query: MemoryQuery, limit: number, db: SqliteDatabase): unknown[] {
  const { sql, params, admitted, order } = search;
  if (!Number.isFinite(limit)) return db.prepare(sql).all(...params);
  // A table of at most `limit` rows cannot admit more: the statement runs exactly as it always did.
  if (Number(asRow(db.prepare("SELECT count(*) AS n FROM omega_memory").get()).n) <= limit) return db.prepare(sql).all(...params);
  // One more row than the limit says whether the filters admit more than the limit; at most `limit` rows is the whole answer.
  const probe = db.prepare(`${sql} LIMIT ?`).all(...params, limit + 1);
  if (probe.length <= limit) return probe;
  const match = memoryFtsMatch(query.text);
  const lists: { sql: string; params: unknown[] }[] = [
    ...(match === undefined ? [] : [{ sql: `SELECT a.recall_rowid AS pick FROM admitted a JOIN omega_memory_fts f ON f.rowid = a.recall_rowid
      WHERE omega_memory_fts MATCH ? ORDER BY bm25(omega_memory_fts), a.recall_rowid LIMIT ?`, params: [match, limit] }]),
    { sql: "SELECT recall_rowid AS pick FROM admitted ORDER BY updated_at DESC, recall_rowid LIMIT ?", params: [limit] },
    { sql: "SELECT recall_rowid AS pick FROM admitted ORDER BY importance DESC, recall_rowid LIMIT ?", params: [limit] }
  ];
  return db.prepare(`WITH admitted AS MATERIALIZED (${admitted}) SELECT id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id,
      content, tags_json, importance, created_at, updated_at, metadata_json, record_json
      FROM admitted WHERE recall_rowid IN (${lists.map((list) => `SELECT pick FROM (${list.sql})`).join(" UNION ")}) ORDER BY ${order}`)
    .all(...params, ...lists.flatMap((list) => list.params));
}

/**
 * Indexed candidate admission only: searchSqliteMemory still applies the shared admission/ranking
 * law. The indexed columns accompany every verbatim write; legacy rows read these same columns.
 * Keep SQL NULL/empty optional identities consistent with memoryFromRow's legacy reconstruction.
 */
function memorySearchSql(query: MemoryQuery, scopeOrdered: boolean): { sql: string; params: unknown[]; admitted: string; order: string } {
  const filters: string[] = [];
  const filterParams: unknown[] = [];
  if (query.kinds?.length) {
    const kinds = [...new Set(query.kinds)];
    filters.push(`kind IN (${kinds.map(() => "?").join(", ")})`);
    filterParams.push(...kinds);
  }
  // These are the shared law's optional secondary mismatch gates, including on global records.
  // orgId is ONLY a primary gate for org scope; it must not narrow global/shared knowledge. Ids are the query's own (P-POLL B2).
  for (const [column, identity] of [
    ["owner_id", ownField(query, "ownerId")],
    ["workspace_id", ownField(query, "workspaceId")],
    ["agent_id", ownField(query, "agentId")],
    ["session_id", ownField(query, "sessionId")]
  ] as const) {
    if (!identity) continue;
    filters.push(`(${column} IS NULL OR ${column} = '' OR ${column} = ?)`);
    filterParams.push(identity);
  }
  const branches: string[] = [];
  const params: unknown[] = [];
  function branch(scope: MemoryScope, index: string, predicates: string[], identityParams: unknown[]): void {
    // Without INDEXED BY, a kinds filter can make SQLite prefer the kind index across ALL tenants.
    // Separate disjoint scope branches keep every tenant lookup bounded even in a mixed-scope query.
    branches.push(`SELECT rowid AS recall_rowid, * FROM omega_memory INDEXED BY ${index} WHERE ${
      ["scope = ?", ...predicates, ...filters].join(" AND ")
    }`);
    params.push(scope, ...identityParams, ...filterParams);
  }
  for (const [scope, column, identity, index] of [
    ["org", "org_id", ownField(query, "orgId"), "omega_memory_org_idx"],
    ["workspace", "workspace_id", ownField(query, "workspaceId"), "omega_memory_workspace_idx"],
    ["agent", "agent_id", ownField(query, "agentId"), "omega_memory_agent_idx"],
    ["user", "owner_id", ownField(query, "ownerId"), "omega_memory_owner_idx"],
    ["session", "session_id", ownField(query, "sessionId"), "omega_memory_session_owner_idx"]
  ] as const) {
    // A missing primary identity never widens a scoped read; unknown scopes have no branch either.
    if (!query.scopes.includes(scope) || identity === undefined) continue;
    const predicates = [`${column} = ?`];
    const identityParams: unknown[] = [identity];
    // T1: an ordinary query naming no organization reads only rows naming none; a blank legacy column stays a
    // candidate (it reconstructs as absent) and the shared visibility check still decides it. Org scope needs an orgId.
    // fi-security P3: a query naming one reads that organization's rows and rows naming none, never another's.
    const queryOrg = ownField(query, "orgId");
    if (scope !== "org" && !queryOrg) predicates.push("(org_id IS NULL OR org_id = '')");
    else if (scope !== "org") { predicates.push("(org_id IS NULL OR org_id = '' OR org_id = ?)"); identityParams.push(queryOrg); }
    if (scope === "session") {
      // Session ownership is exact, including absence. Empty legacy columns reconstruct as absent.
      if (ownField(query, "ownerId") == null) {
        // Separate disjoint seeks constrain BOTH index columns. An OR can leave owner admission
        // residual, visiting every owner's rows in a shared session even when no row is admitted.
        branch(scope, index, [...predicates, "owner_id IS NULL"], identityParams);
        branch(scope, index, [...predicates, "owner_id = ''"], identityParams);
        continue;
      } else {
        predicates.push("owner_id = ?");
        identityParams.push(ownField(query, "ownerId"));
      }
    }
    branch(scope, index, predicates, identityParams);
  }
  if (query.scopes.includes("global")) {
    branch("global", "omega_memory_scope_idx", [], []);
  }
  const sql = branches.length ? branches.join(" UNION ALL ") : "SELECT rowid AS recall_rowid, * FROM omega_memory WHERE 0";
  // Keep the ordering key inside SQLite: valid 64-bit rowids need not fit a JavaScript number.
  const order = `${scopeOrdered ? "scope, " : ""}recall_rowid`;
  return {
    sql: `SELECT id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id,
      content, tags_json, importance, created_at, updated_at, metadata_json, record_json
      FROM (${sql}) ORDER BY ${order}`,
    params, admitted: sql, order
  };
}

function memoryFromRow(row: unknown): MemoryRecord {
  const value = asRow(row);
  // Prefer the verbatim record (the 2026-08-07 byte-identity repair): rebuilding from columns
  // re-keys the record, which the conformance kit catches as "scores identical, bytes different".
  // Rows written before the repair have no record_json and fall through to the column path.
  const recordJson = nullableStringColumn(value, "record_json");
  if (recordJson !== undefined && recordJson !== "") {
    try {
      const parsed = JSON.parse(recordJson) as Partial<MemoryRecord>;
      if (typeof parsed.id === "string" && typeof parsed.content === "string" && typeof ownField(parsed, "scope") === "string") {
        return parsed as MemoryRecord;
      }
    } catch {
      /* corrupt verbatim column: fall back to the columns below */
    }
  }
  const kind = nullableStringColumn(value, "kind") as MemoryRecord["kind"];
  const ownerId = nullableStringColumn(value, "owner_id");
  const orgId = nullableStringColumn(value, "org_id");
  const workspaceId = nullableStringColumn(value, "workspace_id");
  const agentId = nullableStringColumn(value, "agent_id");
  const sessionId = nullableStringColumn(value, "session_id");
  const metadataJson = nullableStringColumn(value, "metadata_json");
  return {
    id: stringColumn(value, "id"),
    ...(kind ? { kind } : {}),
    scope: stringColumn(value, "scope") as MemoryScope,
    ...(ownerId ? { ownerId } : {}),
    ...(orgId ? { orgId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(agentId ? { agentId } : {}),
    ...(sessionId ? { sessionId } : {}),
    content: stringColumn(value, "content"),
    tags: jsonColumn<string[]>(value, "tags_json", []),
    importance: numberColumn(value, "importance"),
    createdAt: stringColumn(value, "created_at"),
    updatedAt: stringColumn(value, "updated_at"),
    ...(metadataJson ? { metadata: JSON.parse(metadataJson) as JsonObject } : {})
  };
}

function memoryBlockFromRow(row: unknown): MemoryBlock {
  const value = asRow(row);
  const description = nullableStringColumn(value, "description");
  const namespace = nullableStringColumn(value, "namespace");
  const ownerId = nullableStringColumn(value, "owner_id");
  const workspaceId = nullableStringColumn(value, "workspace_id");
  const limit = nullableNumberColumn(value, "limit_value");
  const metadataJson = nullableStringColumn(value, "metadata_json");
  return {
    id: stringColumn(value, "id"),
    label: stringColumn(value, "label"),
    content: stringColumn(value, "content"),
    scope: stringColumn(value, "scope") as MemoryScope,
    ...(description !== undefined ? { description } : {}),
    ...(namespace !== undefined ? { namespace } : {}),
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    agentIds: jsonColumn<string[]>(value, "agent_ids_json", []),
    tags: jsonColumn<string[]>(value, "tags_json", []),
    readOnly: numberColumn(value, "read_only") === 1,
    ...(limit !== undefined ? { limit } : {}),
    version: numberColumn(value, "version"),
    createdAt: stringColumn(value, "created_at"),
    updatedAt: stringColumn(value, "updated_at"),
    ...(metadataJson ? { metadata: JSON.parse(metadataJson) as JsonObject } : {})
  };
}

function memoryLinkFromRow(row: unknown): MemoryLink {
  const value = asRow(row);
  const label = nullableStringColumn(value, "label");
  const metadataJson = nullableStringColumn(value, "metadata_json");
  return {
    id: stringColumn(value, "id"),
    sourceId: stringColumn(value, "source_id"),
    targetId: stringColumn(value, "target_id"),
    kind: stringColumn(value, "kind") as MemoryLink["kind"],
    ...(label !== undefined ? { label } : {}),
    weight: numberColumn(value, "weight"),
    createdAt: stringColumn(value, "created_at"),
    ...(metadataJson ? { metadata: JSON.parse(metadataJson) as JsonObject } : {})
  };
}

function memoryOperationFromRow(row: unknown): MemoryOperation {
  const value = asRow(row);
  const actorAgentId = nullableStringColumn(value, "actor_agent_id");
  const actorUserId = nullableStringColumn(value, "actor_user_id");
  const memoryId = nullableStringColumn(value, "memory_id");
  const blockId = nullableStringColumn(value, "block_id");
  const linkId = nullableStringColumn(value, "link_id");
  const beforeJson = nullableStringColumn(value, "before_json");
  const afterJson = nullableStringColumn(value, "after_json");
  const metadataJson = nullableStringColumn(value, "metadata_json");
  return sqliteRestoreCarriedMark(value, {
    id: stringColumn(value, "id"),
    kind: stringColumn(value, "kind") as MemoryOperationKind,
    createdAt: stringColumn(value, "created_at"),
    ...(actorAgentId !== undefined ? { actorAgentId } : {}),
    ...(actorUserId !== undefined ? { actorUserId } : {}),
    ...(memoryId !== undefined ? { memoryId } : {}),
    ...(blockId !== undefined ? { blockId } : {}),
    ...(linkId !== undefined ? { linkId } : {}),
    ...(beforeJson ? { before: JSON.parse(beforeJson) as JsonObject } : {}),
    ...(afterJson ? { after: JSON.parse(afterJson) as JsonObject } : {}),
    ...(metadataJson ? { metadata: JSON.parse(metadataJson) as JsonObject } : {})
  });
}

function memoryRecordToJson(record: MemoryRecord): JsonObject {
  return cleanObject({
    id: record.id,
    kind: record.kind,
    scope: record.scope,
    ownerId: ownField(record, "ownerId"),
    workspaceId: ownField(record, "workspaceId"),
    agentId: ownField(record, "agentId"),
    sessionId: ownField(record, "sessionId"),
    content: record.content,
    tags: record.tags,
    importance: record.importance,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    metadata: record.metadata
  });
}

function memoryBlockToJson(block: MemoryBlock): JsonObject {
  return cleanObject({
    id: block.id,
    label: block.label,
    content: block.content,
    scope: block.scope,
    description: block.description,
    namespace: ownField(block, "namespace"),
    ownerId: ownField(block, "ownerId"),
    workspaceId: ownField(block, "workspaceId"),
    agentIds: [...block.agentIds],
    tags: [...block.tags],
    readOnly: block.readOnly,
    limit: block.limit,
    version: block.version,
    createdAt: block.createdAt,
    updatedAt: block.updatedAt,
    metadata: block.metadata
  });
}

function memoryLinkToJson(link: MemoryLink): JsonObject {
  return cleanObject({
    id: link.id,
    sourceId: link.sourceId,
    targetId: link.targetId,
    kind: link.kind,
    label: link.label,
    weight: link.weight,
    createdAt: link.createdAt,
    metadata: link.metadata
  });
}

function memoryBlockFilterFromProjection(options: MemoryProjectionOptions): MemoryBlockFilter {
  return cleanObject({
    scope: ownField(options, "scope"),
    agentId: ownField(options, "agentId"),
    ownerId: ownField(options, "ownerId"),
    workspaceId: ownField(options, "workspaceId"),
    namespace: ownField(options, "namespace")
  }) as MemoryBlockFilter;
}

function matchesProjectionRecord(record: MemoryRecord, options: MemoryProjectionOptions): boolean {
  return (
    (ownField(options, "scope") === undefined || record.scope === ownField(options, "scope")) &&
    (ownField(options, "agentId") === undefined || ownField(record, "agentId") === undefined || ownField(record, "agentId") === ownField(options, "agentId")) &&
    (ownField(options, "ownerId") === undefined || ownField(record, "ownerId") === undefined || ownField(record, "ownerId") === ownField(options, "ownerId")) &&
    (ownField(options, "workspaceId") === undefined || ownField(record, "workspaceId") === undefined || ownField(record, "workspaceId") === ownField(options, "workspaceId"))
  );
}

const managedBlockTagPrefix = "omega:working:v1:";

function indexedManagedBlocks(db: SqliteDatabase, filter: MemoryBlockFilter): MemoryBlock[] | undefined {
  const tag = filter.tags?.length === 1 ? filter.tags[0] : undefined;
  if (typeof tag !== "string" || !tag.startsWith(managedBlockTagPrefix)) return undefined;
  // Start with the exact tag, then seek each matching block by primary key, even when the index is empty.
  return db.prepare(`SELECT b.* FROM omega_managed_block_tags t
    CROSS JOIN omega_memory_blocks b ON b.id = t.block_id
    WHERE t.tag = ? ORDER BY b.created_at ASC, b.rowid ASC`).all(tag).map(memoryBlockFromRow);
}

/** Index tag membership, not block content. Backfill old files once; triggers also cover restore and older writers. */
function setupManagedBlockTagIndex(db: SqliteDatabase): void {
  const indexed = () => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'omega_managed_block_tags'").get() !== undefined;
  // r2 R-1: a current schema is a read of sqlite_master with no write lock, so an open behind another writer does not wait.
  if (indexed()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!indexed()) { // checked again under the lock: a concurrent open may have created it
      const membership = `type = 'text' AND value GLOB '${managedBlockTagPrefix}*'`;
      const insertNew = `INSERT OR IGNORE INTO omega_managed_block_tags(tag, block_id)
        SELECT value, new.id FROM json_each(new.tags_json) WHERE ${membership};`;
      db.exec(`
        CREATE TABLE omega_managed_block_tags (tag TEXT NOT NULL, block_id TEXT NOT NULL,
          PRIMARY KEY(tag, block_id)) WITHOUT ROWID;
        CREATE INDEX omega_managed_block_tags_block_idx ON omega_managed_block_tags(block_id);
        INSERT OR IGNORE INTO omega_managed_block_tags(tag, block_id)
          SELECT j.value, b.id FROM omega_memory_blocks b,
            json_each(CASE WHEN json_valid(b.tags_json) THEN b.tags_json ELSE '[]' END) j WHERE ${membership};
        CREATE TRIGGER omega_managed_block_tags_insert AFTER INSERT ON omega_memory_blocks BEGIN
          ${insertNew}
        END;
        CREATE TRIGGER omega_managed_block_tags_update AFTER UPDATE OF tags_json, id ON omega_memory_blocks
          WHEN old.tags_json != new.tags_json OR old.id != new.id BEGIN
          DELETE FROM omega_managed_block_tags WHERE block_id = old.id;
          ${insertNew}
        END;
        CREATE TRIGGER omega_managed_block_tags_delete AFTER DELETE ON omega_memory_blocks BEGIN
          DELETE FROM omega_managed_block_tags WHERE block_id = old.id;
        END;
      `);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function matchesMemoryBlockFilter(block: MemoryBlock, filter: MemoryBlockFilter): boolean {
  if (filter.ids !== undefined && !filter.ids.includes(block.id)) {
    return false;
  }
  if (ownField(filter, "scope") !== undefined && block.scope !== ownField(filter, "scope")) {
    return false;
  }
  if (ownField(filter, "namespace") !== undefined && ownField(block, "namespace") !== ownField(filter, "namespace")) {
    return false;
  }
  if (ownField(filter, "agentId") !== undefined && block.agentIds.length > 0 && !block.agentIds.includes(ownField(filter, "agentId")!)) {
    return false;
  }
  if (ownField(filter, "ownerId") !== undefined && ownField(block, "ownerId") !== undefined && ownField(block, "ownerId") !== ownField(filter, "ownerId")) {
    return false;
  }
  if (ownField(filter, "workspaceId") !== undefined && ownField(block, "workspaceId") !== undefined && ownField(block, "workspaceId") !== ownField(filter, "workspaceId")) {
    return false;
  }
  if (filter.tags?.length && !filter.tags.some((tag) => block.tags.includes(tag))) {
    return false;
  }
  return true;
}

function matchesMemoryOperationFilter(operation: MemoryOperation, filter: MemoryOperationFilter): boolean {
  return (
    (filter.kind === undefined || operation.kind === filter.kind) &&
    (filter.actorAgentId === undefined || operation.actorAgentId === filter.actorAgentId) &&
    (filter.actorUserId === undefined || operation.actorUserId === filter.actorUserId) &&
    (filter.memoryId === undefined || operation.memoryId === filter.memoryId) &&
    (filter.blockId === undefined || operation.blockId === filter.blockId) &&
    (filter.linkId === undefined || operation.linkId === filter.linkId)
  );
}

function memoryLinksForSnapshot(links: readonly MemoryLink[], records: readonly MemoryRecord[], blocks: readonly MemoryBlock[]): MemoryLink[] {
  const visibleIds = new Set([...records.map((record) => record.id), ...blocks.map((block) => block.id)]);
  return links.filter((link) => visibleIds.has(link.sourceId) && visibleIds.has(link.targetId));
}

function learningFromRow(row: unknown): LearningItem {
  const value = asRow(row);
  const metadataJson = nullableStringColumn(value, "metadata_json");
  return {
    id: stringColumn(value, "id"),
    agentId: stringColumn(value, "agent_id"),
    scope: stringColumn(value, "scope") as MemoryScope,
    status: stringColumn(value, "status") as LearningItem["status"],
    content: stringColumn(value, "content"),
    confidence: numberColumn(value, "confidence"),
    evidenceCount: numberColumn(value, "evidence_count"),
    tags: jsonColumn<string[]>(value, "tags_json", []),
    ...(metadataJson ? { metadata: JSON.parse(metadataJson) as JsonObject } : {}),
    createdAt: stringColumn(value, "created_at"),
    updatedAt: stringColumn(value, "updated_at")
  };
}

function contextRepairPolicyRecordFromRow(row: unknown): ContextRepairPolicyRecord {
  const value = asRow(row);
  const raw = JSON.parse(stringColumn(value, "payload_json")) as unknown;
  if (!isContextRepairPolicyRecordLike(raw)) {
    throw new Error("SQLite context repair policy payload is invalid.");
  }
  return raw;
}

function isContextRepairPolicyRecordLike(value: unknown): value is ContextRepairPolicyRecord {
  return isPlainObject(value) &&
    typeof value.id === "string" &&
    typeof value.policyId === "string" &&
    typeof value.version === "number" &&
    typeof ownField(value, "status") === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.applicationId === "string" &&
    typeof value.rehearsalId === "string" &&
    typeof value.planId === "string" &&
    typeof value.comparisonId === "string" &&
    typeof value.before === "string" &&
    typeof value.after === "string" &&
    typeof value.candidateContextRecordId === "string" &&
    typeof value.rollbackContextRecordId === "string" &&
    typeof value.decision === "string" &&
    typeof value.applied === "boolean" &&
    typeof value.applyReady === "boolean" &&
    typeof ownField(value, "dryRun") === "boolean" &&
    Array.isArray(value.evidenceRefs) &&
    isPlainObject(value.policyPatch) &&
    Array.isArray(value.tags) &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string";
}

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

function nullableStringColumn(row: Record<string, unknown>, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

function numberColumn(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  if (typeof value !== "number") {
    throw new Error(`SQLite column ${key} must be a number.`);
  }
  return value;
}

function nullableNumberColumn(row: Record<string, unknown>, key: string): number | undefined {
  const value = row[key];
  return typeof value === "number" ? value : undefined;
}

function jsonColumn<T>(row: Record<string, unknown>, key: string, fallback: T): T {
  const value = row[key];
  if (typeof value !== "string") {
    return fallback;
  }
  return JSON.parse(value) as T;
}

function cleanObject(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

function changedRows(result: unknown): number {
  if (result !== null && typeof result === "object" && "changes" in result) {
    const changes = (result as { changes?: unknown }).changes;
    return typeof changes === "number" ? changes : 0;
  }
  return 0;
}

/**
 * What `restoreSnapshot` compares with `expectedStateFingerprint` (`assertMemorySnapshotRestoreExpectedState`): every
 * record, block and link, read inside the restore's `BEGIN IMMEDIATE` transaction, before its DELETEs. That
 * transaction holds the database's write lock, so no other connection, store object or process can write between the
 * comparison and the restore. A consolidation apply or rollback sets the fingerprint, so two of them at once through
 * two `SqliteMemoryStore.open(file)` objects no longer leave only the later one's state.
 */
function sqliteMemoryRestoreState(db: SqliteDatabase): { records: MemoryRecord[]; blocks: MemoryBlock[]; links: MemoryLink[] } {
  const rows = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY created_at ASC, rowid ASC`).all();
  return {
    records: rows("omega_memory").map(memoryFromRow).filter(isMemoryRecord),
    blocks: rows("omega_memory_blocks").map(memoryBlockFromRow),
    links: rows("omega_memory_links").map(memoryLinkFromRow)
  };
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "./own-fields.js";
// The operation log's own actor (P-POLL B2.4, PP-46): an actor, or an actor's id, only a prototype holds names no writer.
function ownActorOption(opts: MemoryStoreMutationOptions | undefined): { readonly actor?: MemoryOperationActor } {
  const actor = opts == null ? undefined : ownField(opts, "actor");
  return actor !== undefined ? { actor } : {};
}
function operationActorField<K extends keyof MemoryOperationActor>(input: { readonly actor?: MemoryOperationActor }, field: K): MemoryOperationActor[K] | undefined {
  const actor = ownField(input, "actor");
  return actor == null ? undefined : ownField(actor, field);
}

// Private narrowing protocol shared with memory's tenant view; never exposes the audit log.
function sqliteTenantRedactionAllowed(options: object | undefined, record: MemoryRecord | undefined, operations: () => MemoryOperation[]): boolean {
  const guard: unknown = options === undefined ? undefined : Reflect.get(options, Symbol.for("omega.memory.tenant-redaction-guard"));
  return typeof guard !== "function" || guard(record, operations()) === true;
}

// Known issue #80: saving refuses a receipt edited after its digest was recorded, as the file and in-memory proof
// stores do. Reading the database does not, so one bad row cannot make the rest unreadable.
function refuseEditedSqliteProofReceipt<T extends OmegaProofReceiptRecordCreateInput | OmegaProofReceiptRecord>(input: T): T {
  const check = verifyOmegaEvidenceIntegrity((input as { readonly receipt?: unknown }).receipt);
  if (check.state === "mismatch") {
    throw new Error(`Omega proof receipt not saved: ${check.summary}.`);
  }
  return input;
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { verifyOmegaEvidenceIntegrity } from "./evidence-integrity.js";

/**
 * C1: scrub every copy of an erased record from the `snapshot.*` rows of the operation log (they carry whole bundles and version refs
 * but no `memory_id`), to the `{ id, redacted: true }` form the file and in-memory stores use. Mirrors their snapshot scrub: link
 * snapshots are left for the link pass, an embedded log entry naming the record keeps only its redaction envelope, and the row's
 * metadata lists the erased id. Returns how many rows it rewrote; a second call finds none.
 */
function scrubErasedRecordFromSqliteSnapshotEntries(db: SqliteDatabase, memoryIds: readonly string[], mayWrite?: (log: readonly MemoryOperation[], op: MemoryOperation, id: string) => boolean): number { // v3.8b (V5): `mayWrite` (an erase's erasureSnapshotEntryWritable) keeps a row that holds another holder's copy
  const update = db.prepare("UPDATE omega_memory_operations SET before_json = ?, after_json = ?, metadata_json = ? WHERE id = ?");
  const all = new Set([...memoryIds, ...sqliteErasedIdsWithoutRecord(db)]); let ids = all; // the ids erased now and the listed ids with no live record: a row an earlier erase left is cleaned by this one; a live record keeps its entries
  let rewritten = 0;
  const log = db.prepare(`SELECT * FROM omega_memory_operations WHERE kind LIKE 'snapshot.%'${mayWrite === undefined ? "" : " OR memory_id IN (SELECT value FROM json_each(?))"} ORDER BY created_at, rowid`).all(...(mayWrite === undefined ? [] : [JSON.stringify([...all])])).map(memoryOperationFromRow); // v3.8b (V5): in log order, with the ids' own rows the guard places a snapshot entry by
  for (const op of log) {
    if (!op.kind.startsWith("snapshot.")) continue; if (mayWrite !== undefined) { const named = sqliteHeldStrings(op); ids = new Set([...all].filter((id) => named.has(id) && mayWrite(log, op, id))); } // a copy of an id this row may not write is left byte-identical and counted
    const hit = new Set<string>();
    const scrub = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(scrub);
      if (value === null || typeof value !== "object") return value;
      const object = value as Record<string, unknown>;
      if (typeof object.kind === "string" && (object.kind.startsWith("link.") || object.kind.startsWith("snapshot.")) && sqliteHoldsAuditDigest(object)) { // an embedded digest-only link or snapshot entry that names an erased id keeps only its envelope and the marker (review P2-2)
        const named = [...sqliteHeldStrings(object)].find((held) => ids.has(held));
        if (named !== undefined) { hit.add(named); return sqliteRedactedEntry(object); }
      }
      if ("sourceId" in object || "targetId" in object || "linkId" in object || (typeof object.kind === "string" && object.kind.startsWith("link."))) { if (typeof object.kind === "string" && object.kind.startsWith("link.")) { const named = [...sqliteHeldStrings(object)].find((held) => ids.has(held) && memoryOperationHasErasureContent(object as unknown as MemoryOperation, held)); if (named !== undefined) { hit.add(named); return sqliteRedactedEntry(object); } } const end = [object.sourceId, object.targetId].find((held): held is string => typeof held === "string" && ids.has(held)); if (end !== undefined && typeof object.id === "string" && !("kind" in object && typeof object.kind === "string" && object.kind.startsWith("link."))) { hit.add(end); return { id: object.id, redacted: true }; } return object; } // v3.8 fold (item 2): an embedded link entry, and a held link of the bundle, with an end this row may write (that names an id this row may write and holds its content) keeps only its envelope, the link its id, as the whole-row reduction (before v3.8b T2) left them
      if (typeof object.id === "string" && ids.has(object.id) && sqliteHoldsRecordFields(object)) { // a whole record or a version ref (review P3-3: not an object that only holds the id beside a neighbour's data)
        hit.add(object.id);
        return { id: object.id, redacted: true };
      }
      if (typeof object.memoryId === "string" && ids.has(object.memoryId) && (memoryOperationHasErasureContent(object as unknown as MemoryOperation, object.memoryId) || sqliteHoldsAuditDigest(object))) { // an embedded entry naming the record, digest-only ones too
        hit.add(object.memoryId);
        return sqliteRedactedEntry(object);
      }
      return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, scrub(item)]));
    };
    let before = op.before === undefined ? undefined : scrub(op.before) as JsonObject;
    let after = op.after === undefined ? undefined : scrub(op.after) as JsonObject;
    let metadata = op.metadata === undefined ? undefined : scrub(op.metadata) as JsonObject;
    const listed = metadata?.erasedRecordIds, erased = Array.isArray(listed) ? listed.filter((id): id is string => typeof id === "string") : [];
    const covers = hit.size > 0 || erased.some((id) => (op.before === undefined && op.after === undefined ? all : ids).has(id)); // v3.8b (V5): a digest-only row holds no copy of any record, so the guard does not narrow it // only a row that covers an erased id is rewritten beyond that id's own share
    let changed = hit.size > 0;
    if (covers) { // a row that covers an erased record keeps no snapshot or bundle fingerprint and no operation chain of it: its own id, fingerprint and chain fields only, never another record's or the caller's data
      const dropped = sqliteDropOwnSnapshotFingerprints(before, after, metadata);
      changed ||= dropped.some((part, i) => part !== undefined && JSON.stringify(part) !== JSON.stringify([before, after, metadata][i]));
      [before, after, metadata] = dropped;
    }
    if (covers && metadata?.redacted === true) { // a digest-only row (an earlier release's whole-row reduction) that covers an erased id: the digests go, the marker stays
      const kept = Object.fromEntries(Object.entries(metadata).filter(([key]) => !sqliteAuditDigestKeys.has(key)));
      if (Object.keys(kept).length !== Object.keys(metadata).length) { metadata = kept; changed = true; }
    }
    if (!changed) continue;
    update.run(before === undefined ? null : JSON.stringify(before), after === undefined ? null : JSON.stringify(after),
      JSON.stringify(hit.size === 0 ? metadata : { ...(metadata ?? {}), erasedRecordIds: [...erased, ...[...hit].filter((id) => !erased.includes(id))] }), op.id);
    rewritten += 1;
  }
  return rewritten;
}

/**
 * C3: fold the WAL into the main file and empty it, retrying a checkpoint a reader blocks with a short backoff for up to `waitMs`
 * (the busy timeout is lifted for the attempts, so the wait stays bounded). True when the checkpoint completed: not busy, and every
 * frame of the log checkpointed (an in-memory database answers -1 for both).
 */
function checkpointSqliteWal(db: SqliteDatabase, waitMs = 2_000): boolean {
  const timeout = Number((db.prepare("PRAGMA busy_timeout;").get() as { timeout?: unknown } | undefined)?.timeout ?? 0);
  const pause = new Int32Array(new SharedArrayBuffer(4)), deadline = performance.now() + waitMs;
  db.exec("PRAGMA busy_timeout = 0;");
  try {
    for (let delay = 10; ; delay = Math.min(delay * 2, 200)) {
      try {
        const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get() as { busy?: unknown; log?: unknown; checkpointed?: unknown } | undefined;
        if (row !== undefined && Number(row.busy) === 0 && Number(row.log) === Number(row.checkpointed)) return true;
      } catch {
        // a locked database: retried below, and reported as a residual when the wait runs out
      }
      if (performance.now() >= deadline) return false;
      Atomics.wait(pause, 0, 0, delay);
    }
  } finally {
    db.exec(`PRAGMA busy_timeout = ${Number.isFinite(timeout) && timeout >= 0 ? Math.trunc(timeout) : 0};`);
  }
}

/** The open's rebuild and the clear of the index-dirty marker, in one `BEGIN IMMEDIATE`: a delete another connection commits between them would otherwise have its mark cleared while its boundary keys stay in the index. */
function rebuildMemoryTextIndexAtOpen(db: SqliteDatabase): void {
  db.exec("BEGIN IMMEDIATE;");
  try {
    db.exec("INSERT INTO omega_memory_fts(omega_memory_fts) VALUES ('rebuild');");
    clearMemoryTextIndexDirtyMarker(db);
    db.exec("COMMIT;");
  } catch (error) {
    try { db.exec("ROLLBACK;"); } catch { /* no transaction is open */ }
    throw error;
  }
}

/**
 * SQLite r5 R-1: the index-dirty marker, one row in `omega_memory_fts_dirty` that SQLite itself sets on every delete from `omega_memory`
 * while its trigger (`omega_memory_fts_dirty_ad`) is in place: `delete`, a retention purge, a consolidation prune, a restore, an older
 * version of this store or another connection. While it is set, a deleted record's text may still key a leaf page of the index; the full
 * rebuild ({@link rewriteMemoryTextIndexBoundaryKeys}) clears it. The row holds no id and no text. The marker covers the index only (r2
 * R-2): a delete through this store runs with the `secure_delete` pragma on, so the row's bytes leave the freed pages of `mem.db`; a
 * connection that deletes without that pragma leaves them there, and no rebuild of the index reaches them. A database that had the index
 * before the marker table, or whose trigger another connection dropped, gets the row set at the open of this store that creates them,
 * so its first erase of an absent id rebuilds. A store reads the trigger by name: if another connection drops it, deletes a record and
 * creates it again before this store's open or erase sees it missing, that delete leaves no mark (r2 review), so a schema change made
 * outside this store is outside what the marker covers. An update that changes a record's text does not set it: the record stays live, and the erase of a live
 * record rebuilds whatever the marker says. An open that finds the table and the trigger in `sqlite_master` takes no write lock (r2
 * R-1). Otherwise they are created in one BEGIN IMMEDIATE that reads the schema again first, so neither a crash nor a concurrent open
 * leaves the table without the row it needs, and of two concurrent opens one creates them.
 */
function setupMemoryTextIndexDirtyMarker(db: SqliteDatabase, indexExisted: boolean): void {
  if (memoryTextIndexDirtyMarkerInPlace(db)) return; // r2 R-1: a read of the schema, no write lock, so an open behind another writer does not wait for it
  db.exec("BEGIN IMMEDIATE;");
  try {
    if (memoryTextIndexDirtyMarkerInPlace(db)) { db.exec("COMMIT;"); return; } // checked again under the lock: a concurrent open created both
    db.exec(`
      CREATE TABLE IF NOT EXISTS omega_memory_fts_dirty (dirty INTEGER PRIMARY KEY CHECK (dirty = 1)) STRICT;
      CREATE TRIGGER IF NOT EXISTS omega_memory_fts_dirty_ad AFTER DELETE ON omega_memory BEGIN
        INSERT OR IGNORE INTO omega_memory_fts_dirty (dirty) VALUES (1);
      END;
    `);
    if (indexExisted) db.exec("INSERT OR IGNORE INTO omega_memory_fts_dirty (dirty) VALUES (1);"); // r2 E-1: the table or the trigger was missing on an existing index, so a delete since (an older version's, or one made while another connection had dropped the trigger) may have left keys with no mark
    db.exec("COMMIT;");
  } catch (error) {
    try { db.exec("ROLLBACK;"); } catch { /* no transaction is open */ }
    throw error;
  }
}

/** The marker table and its trigger both exist (read from `sqlite_master`, which takes no write lock). */
function memoryTextIndexDirtyMarkerInPlace(db: SqliteDatabase): boolean {
  const row = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE (type = 'table' AND name = 'omega_memory_fts_dirty') OR (type = 'trigger' AND name = 'omega_memory_fts_dirty_ad')").get() as { n?: unknown } | undefined;
  return Number(row?.n) === 2;
}

function clearMemoryTextIndexDirtyMarker(db: SqliteDatabase): void {
  if (db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'omega_memory_fts_dirty'").get() !== undefined) db.prepare("DELETE FROM omega_memory_fts_dirty").run(); // r2 E-1: a table another connection dropped has no mark to clear
}

/**
 * SQLite r5 R-1: the erase or listing of an id with no live record runs the full rebuild while the index-dirty marker is set (a delete since
 * the last rebuild). r2 E-1: a marker table or trigger that another connection dropped while this store was open counts as set, since a
 * delete made without the trigger leaves no mark.
 */
function rebuildMemoryTextIndexIfDirty(db: SqliteDatabase): void {
  if (!memoryTextIndexDirtyMarkerInPlace(db) || db.prepare("SELECT 1 AS present FROM omega_memory_fts_dirty LIMIT 1").get() !== undefined) rewriteMemoryTextIndexBoundaryKeys(db);
}

/**
 * Review P0 of C2: FTS5 `secure-delete` removes a deleted row's entries from the index leaf pages, but each leaf page past a segment's
 * first is keyed in `omega_memory_fts_idx` by a prefix of its first term, and a delete does not rewrite those keys, so a deleted row's
 * token can stay there whole. When any segment spans more than one leaf page (a key that is not empty), the index is rebuilt from the
 * live rows, which rewrites every key; a small index keeps only empty keys and is left as it is. The rebuild decides on the index alone,
 * never on a reading of the erased text, so no text (a U+0000, another segment's term) can hide a key from it.
 * SQLite r5 S-1/R-1: every erasure runs it in its transaction, so the receipt does not rest on FTS5 dropping the keys: a `redactContent`
 * delete of a live record (whatever the marker says), a restore after it empties the records (cheap there: the table is empty), and, while
 * the index-dirty marker is set or its table or trigger is missing (r2 E-1), an administrator's erase of an id with no live record
 * (`tombstoneAbsentId`, listed or not), `redactMemoryOperations` of such an id and `recordErasedIds` (once per call); a tenant's call that
 * the ownership check turns away skips it, and its receipt reads `verified: false` (r2 E-2). A plain delete skips it and leaves the marker
 * set. It clears the marker after a rebuild, and when it finds no key that is not empty: a single-page index is clean either way.
 */
function rewriteMemoryTextIndexBoundaryKeys(db: SqliteDatabase): void {
  if (db.prepare("SELECT 1 AS present FROM omega_memory_fts_idx WHERE length(term) > 0 LIMIT 1").get() !== undefined) {
    db.exec("INSERT INTO omega_memory_fts(omega_memory_fts) VALUES ('rebuild');");
  }
  clearMemoryTextIndexDirtyMarker(db);
}

/**
 * Review P2-1: whether a `snapshot.*` log entry holds a copy of the record's content (a whole record, or an embedded log entry naming it),
 * outside the link objects a record-only scrub leaves alone. The redaction reduces such an entry to digests as a whole, which keeps its link in
 * the operation chain and drops the entry's other records, links and actor fields; an entry that holds only version refs is rewritten in place
 * by {@link scrubErasedRecordFromSqliteSnapshotEntries}, which keeps another record's data.
 */
function sqliteSnapshotEntryHoldsRecordContent(op: MemoryOperation, memoryId: string): boolean {
  if (!op.kind.startsWith("snapshot.")) return false;
  const pending: unknown[] = [op.before, op.after, op.metadata];
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== "object") continue;
    if (Array.isArray(value)) { pending.push(...value); continue; }
    const object = value as Record<string, unknown>;
    if ("sourceId" in object || "targetId" in object || "linkId" in object || (typeof object.kind === "string" && object.kind.startsWith("link."))) continue;
    if (object.id === memoryId && Object.hasOwn(object, "content")) return true;
    if (object.memoryId === memoryId && memoryOperationHasErasureContent(object as unknown as MemoryOperation, memoryId)) return true;
    pending.push(...Object.values(object));
  }
  return false;
}

/**
 * T-1 (r5): another record's log entry (its own `memoryId` is not erased) with each embedded copy of an erased id replaced in place: a
 * record-shaped object or version ref naming it becomes `{ id, redacted: true }`, a link object naming it keeps only its id and the marker,
 * and an embedded log entry naming it keeps its envelope and the marker. Everything else of the entry is kept as it is. Returns the entry
 * itself when nothing names an erased id.
 */
function sqliteRedactEmbeddedErasedCopies(op: MemoryOperation, ids: ReadonlySet<string>): MemoryOperation {
  let changed = false;
  const scrub = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(scrub);
    if (value === null || typeof value !== "object") return value;
    const object = value as Record<string, unknown>;
    if (typeof object.id === "string" && ids.has(object.id) && sqliteHoldsRecordFields(object)) { changed = true; return { id: object.id, redacted: true }; }
    if ((typeof object.sourceId === "string" && ids.has(object.sourceId)) || (typeof object.targetId === "string" && ids.has(object.targetId))) { changed = true; return { ...(typeof object.id === "string" ? { id: object.id } : {}), redacted: true }; }
    if (typeof object.memoryId === "string" && ids.has(object.memoryId) && memoryOperationHasErasureContent(object as unknown as MemoryOperation, object.memoryId)) { changed = true; return sqliteRedactedEntry(object); }
    return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, scrub(item)]));
  };
  const parts = { before: op.before === undefined ? undefined : scrub(op.before), after: op.after === undefined ? undefined : scrub(op.after), metadata: op.metadata === undefined ? undefined : scrub(op.metadata) };
  if (!changed) return op;
  return { ...op, ...(parts.before !== undefined ? { before: parts.before } : {}), ...(parts.after !== undefined ? { after: parts.after } : {}), ...(parts.metadata !== undefined ? { metadata: parts.metadata } : {}) } as MemoryOperation;
}

/** Review P3-3: whether an object that names the erased record by `id` is a copy of it (a record or a version ref), by carrying a field derived from the record. */
function sqliteHoldsRecordFields(object: Record<string, unknown>): boolean {
  return ["tags", "fingerprint", "scope", "kind", "metadata", "content"].some((field) => Object.hasOwn(object, field));
}

/**
 * The erased-id list (ruling 3): ids this store erased, so a restore or import of a bundle exported before the erase cannot bring a
 * record back. One row per id and organization, written in the transaction of the erase; it holds no content, only the id, the
 * organization the record belonged to and the time. A row with `any_tenant = 1` comes from an erase of an id that had no live record
 * (an administrator's call that names no tenant) and covers the id in every organization. Created by the store's open, as the
 * tombstone audit-entry id table is; a database from before it gains the table when this version opens it.
 */
function setupSqliteMemoryErasedSchema(db: SqliteDatabase): void {
  db.exec("CREATE TABLE IF NOT EXISTS omega_memory_erased_ids (id TEXT NOT NULL, org_id TEXT NOT NULL, any_tenant INTEGER NOT NULL, erased_at TEXT NOT NULL, PRIMARY KEY (id, org_id, any_tenant)) STRICT;");
  db.exec("CREATE TABLE IF NOT EXISTS omega_memory_erased_places (id TEXT NOT NULL PRIMARY KEY, place_json TEXT NOT NULL) STRICT; CREATE TABLE IF NOT EXISTS omega_memory_erase_delete_ids (id TEXT NOT NULL PRIMARY KEY) STRICT;"); /* v3.8 H3 (item 2): additive, the ids of the content-free deletes the store logged for an erase of an id with no live record */ // v3 F2: the ids and scope of an erased record, written in the erase's transaction; an id erased before this table has no row and is not placed
  db.exec("CREATE TRIGGER IF NOT EXISTS omega_memory_erased_places_drop AFTER DELETE ON omega_memory_erased_ids BEGIN DELETE FROM omega_memory_erased_places WHERE id = OLD.id; END;"); // an id taken off the erased list (the allowErased re-add, forgetErasedIds) leaves its place with it
}

/** Note, in the caller's transaction, the place (a scope and the organization, owner, workspace, agent and session ids: no content) of the erased record `id`. */
function sqliteNoteErasedPlace(db: SqliteDatabase, id: string, place: readonly string[]): void {
  db.prepare("INSERT OR REPLACE INTO omega_memory_erased_places (id, place_json) VALUES (?, ?)").run(id, JSON.stringify(place));
}

/** The place noted for the erased record `id`, or `undefined` when the database holds none or a row that is not a place. */
function sqliteErasedPlace(db: SqliteDatabase, id: string): string[] | undefined {
  const row = db.prepare("SELECT place_json FROM omega_memory_erased_places WHERE id = ?").get(id);
  if (row === undefined) return undefined;
  try {
    const held: unknown = JSON.parse(stringColumn(asRow(row), "place_json"));
    return Array.isArray(held) && held.length === 6 && held.every((part) => typeof part === "string") ? held as string[] : undefined;
  } catch {
    return undefined;
  }
}

/** List `id` as erased for `orgId` (none: the empty organization), or for every organization with `anyTenant`. The first time stays. */
function recordSqliteErasedId(db: SqliteDatabase, id: string, orgId: unknown, anyTenant = false): void {
  const everywhere = anyTenant || (orgId !== undefined && orgId !== null && typeof orgId !== "string"); // an organization that is not a string (a damaged record) lists the id for every organization
  db.prepare("INSERT OR IGNORE INTO omega_memory_erased_ids (id, org_id, any_tenant, erased_at) VALUES (?, ?, ?, ?)").run(id, everywhere ? "" : ((orgId as string | undefined | null) ?? ""), everywhere ? 1 : 0, new Date().toISOString());
}

/**
 * The ids among `records` that are on the erased list, once each, in record order. The match is on the id alone, in either tenancy: a
 * record id is the table's primary key, so a bundle that changes a record's organization is still the erased record, and the list's
 * organization column cannot be dodged by an `orgId` edit.
 */
function sqliteErasedIdsAmong(db: SqliteDatabase, records: readonly MemoryRecord[], _tenancy: string): string[] {
  const listed = db.prepare("SELECT 1 AS present FROM omega_memory_erased_ids WHERE id = ? LIMIT 1");
  const hit = new Set<string>();
  for (const record of records) if (!hit.has(record.id) && listed.get(record.id) !== undefined) hit.add(record.id);
  return [...hit];
}

/** Refuse a restore or import that would bring back an id this store erased, unless the caller explicitly re-adds it. The message is the file store's: a count and the bundle's own ids, no record text. */
function refuseSqliteErasedIds(db: SqliteDatabase, records: readonly MemoryRecord[], allow: boolean, operation: "import" | "restore" | "consolidation", tenancy: string): void {
  if (allow) return;
  const hit = sqliteErasedIdsAmong(db, records, tenancy);
  if (hit.length > 0) {
    throw new Error(`Memory ${operation} refused: ${hit.length} record id(s) were erased from this store (${hit.slice(0, 5).join(", ")}${hit.length > 5 ? ", ..." : ""}); nothing was ${operation === "import" ? "imported" : operation === "restore" ? "restored" : "applied"}. Pass allowErased: true to bring them back on purpose.`);
  }
}

/** Take the ids of `records` off the erased list (the `allowErased` re-add), by id alone. */
function forgetSqliteErasedRecords(db: SqliteDatabase, records: readonly MemoryRecord[], _tenancy: string): void {
  const forget = db.prepare("DELETE FROM omega_memory_erased_ids WHERE id = ?");
  for (const record of records) forget.run(record.id);
  forgetSqliteErasureCounts(db, records.map((record) => record.id));
}

/** Validate a list of ids for the erased list: an array of non-empty strings, each through the one id boundary, copied without repeats. */
function sqliteErasedIdList(ids: readonly string[], operation: string): string[] {
  if (!Array.isArray(ids)) throw new TypeError(`${operation} takes an array of non-empty record id strings.`);
  for (const id of ids) memoryCallId(id, operation, "record id");
  if (ids.some((id) => typeof id !== "string" || id === "")) throw new TypeError(`${operation} takes an array of non-empty record id strings.`);
  sqliteRefuseNulIds(ids, operation);
  return [...new Set(ids)];
}

/** Every string a value holds, once each: the values of its objects and arrays, not their keys. A restore asks it which erased ids its bundle names. */
function sqliteHeldStrings(value: unknown): Set<string> {
  const held = new Set<string>(), pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === "string") held.add(next);
    else if (next !== null && typeof next === "object") for (const child of Object.values(next)) pending.push(child);
  }
  return held;
}

/**
 * SQLite holds no key, so an erase drops every content-derived value and never keys one: the audit keys a store with a key keeps in
 * `metadata` (record, actor and payload digests) are not written, and the legacy ones are removed. Single source for the shape.
 */
const sqliteAuditDigestKeys: ReadonlySet<string> = new Set(["beforeSha256", "afterSha256", "metadataSha256", "payloadSha256", "actorAgentIdSha256", "actorUserIdSha256"]);
/** The envelope an erased entry keeps (the shared `memoryAuditEnvelopeKeys`, which the package does not export). */
const sqliteAuditEnvelopeKeys: readonly string[] = ["id", "kind", "createdAt", "memoryId", "blockId", "linkId"];
/** The metadata of an erased entry: the marker alone, no digest of the content, of the actor or of the payload. */
function sqliteRedactedMetadata(): JsonObject { return { redacted: true }; }
/** An erased entry: its envelope keys and `{ redacted: true }`. */
function sqliteRedactedEntry(entry: object): MemoryOperation {
  return { ...Object.fromEntries(Object.entries(entry).filter(([key]) => sqliteAuditEnvelopeKeys.includes(key))), metadata: sqliteRedactedMetadata() } as unknown as MemoryOperation;
}
/** Whether an entry's metadata holds a digest an earlier release (or a store with a key) wrote. */
function sqliteHoldsAuditDigest(entry: object): boolean {
  const metadata = (entry as { metadata?: unknown }).metadata;
  return metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) && Object.keys(metadata).some((key) => sqliteAuditDigestKeys.has(key));
}
/** Whether an erase rewrites a log entry for its digests alone: it names an erased id, or it is a link entry that holds an erased id (a link entry of two live records is not touched). `mentioned` is every string the entry holds. */
function sqliteDigestRowToDrop(entry: MemoryOperation, erased: ReadonlySet<string>, includeLinks: boolean, exempt: ReadonlySet<string>, mentioned: ReadonlySet<string>): boolean {
  if (!sqliteHoldsAuditDigest(entry) || isTombstoneAuditEntry(entry, exempt) || entry.kind.startsWith("snapshot.")) return false; // a snapshot entry is the snapshot scrub's
  return entry.memoryId !== undefined ? erased.has(entry.memoryId) : includeLinks && entry.kind.startsWith("link.") && [...erased].some((id) => mentioned.has(id));
}
/**
 * The parts of a snapshot row (before, after, metadata) without the row's OWN version snapshot or bundle fingerprint: the `id` and
 * `fingerprint` of the version snapshot or bundle at the root of `before`/`after` (and the one in its `snapshot` field), the bundle's
 * `operationChain`, and the exact ids of those roots wherever else the row repeats them (a label that names one). Another record's text,
 * a caller's metadata and a caller's own object with a `memv_` id are not the row's own and stay.
 */
function sqliteDropOwnSnapshotFingerprints(before: JsonObject | undefined, after: JsonObject | undefined, metadata: JsonObject | undefined): [JsonObject | undefined, JsonObject | undefined, JsonObject | undefined] {
  const own = new Set<string>(), isRoot = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as Record<string, unknown>).id === "string" && /^mem[vb]_[0-9a-f]+$/.test((value as Record<string, unknown>).id as string) && Object.hasOwn(value, "fingerprint");
  const rootsOf = (part: JsonObject | undefined): Record<string, unknown>[] => part === undefined ? [] : [part, (part as Record<string, unknown>).snapshot].filter(isRoot);
  for (const part of [before, after]) for (const root of rootsOf(part)) own.add(root.id as string);
  const strip = (part: JsonObject | undefined, roots: boolean): JsonObject | undefined => {
    if (part === undefined) return undefined;
    const mark = new Set<unknown>(roots ? rootsOf(part) : []);
    const walk = (value: unknown, root: boolean): unknown => {
      if (typeof value === "string") return [...own].reduce((text, id) => text.split(id).join("redacted"), value);
      if (Array.isArray(value)) return value.map((item) => walk(item, false));
      if (value === null || typeof value !== "object") return value;
      const entry = value as Record<string, unknown>;
      if (typeof entry.kind === "string" && entry.kind.startsWith("snapshot.")) for (const nested of [entry.before, entry.after, (entry.before as Record<string, unknown> | undefined)?.snapshot, (entry.after as Record<string, unknown> | undefined)?.snapshot]) if (isRoot(nested)) mark.add(nested); // a store-written snapshot entry copied into a bundle's log: its own id and fingerprint go too
      const isOwn = mark.has(value) || root;
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !(isOwn && (key === "id" || key === "fingerprint" || key === "operationChain"))).map(([key, item]) => [key, walk(item, false)]));
    };
    return walk(part, false) as JsonObject;
  };
  return [strip(before, true), strip(after, true), strip(metadata, false)];
}

/** The ids on the erased list that no live record holds: the ids a sweep may rewrite the log for. */
function sqliteErasedIdsWithoutRecord(db: SqliteDatabase): string[] {
  return db.prepare("SELECT id FROM omega_memory_erased_ids WHERE id NOT IN (SELECT id FROM omega_memory)").all().map((row) => stringColumn(asRow(row), "id"));
}

/** Refuse a record id that holds U+0000: SQLite text ends there, so the erased-id list would keep and match its prefix. The error names no id and no text. */
function sqliteRefuseNulIds(ids: readonly unknown[], operation: string): void {
  if (ids.some((id) => typeof id === "string" && id.includes("\u0000"))) throw new TypeError(`${operation} refused: a record id holds U+0000, which a record id cannot hold; nothing was written.`);
}

/**
 * (the core SQLite store's copy of `@omega/memory`'s, as `matchesProjectionRecord` above is): an `exportSnapshot` given `orgId` or `sessionId` is refused, before the store is read or logged. The export
 * filters records by `scope`, `agentId`, `ownerId` and `workspaceId` only, so such a bundle would carry every
 * organization's (or session's) records and log under the one it names.
 */
function refuseUnappliedExportFilter(options: MemorySnapshotExportOptions): void {
  for (const field of ["orgId", "sessionId"] as const) {
    if (options !== null && typeof options === "object" && ownField(options as Record<string, unknown>, field) !== undefined) {
      throw new TypeError(`exportSnapshot does not filter by ${field}: it filters by scope, agentId, ownerId, workspaceId and namespace, so a bundle for one ${field === "orgId" ? "organization" : "session"} would carry the others' records and log. Nothing was exported.`);
    }
  }
}

/** Whether an export names a filter (`scope`, `agentId`, `ownerId`, `workspaceId` or `namespace`); with none it is the operator's whole-store export. */
function memoryExportIsFiltered(options: MemoryProjectionOptions): boolean {
  return (["scope", "agentId", "ownerId", "workspaceId", "namespace"] as const).some((field) => ownField(options, field) !== undefined);
}

/**
 * the log entries an `exportSnapshot` carries. With no filter that is the store's whole log, as given. With a
 * filter, an entry is carried only when it belongs to the exported scope, by the records' own admission
 * (`matchesProjectionRecord`, blocks by the block filter):
 * - each record, block or link id it names is one the bundle carries, or one the store does not hold (deleted) whose
 *   full image in the entry's `before` or `after` passes the filter (a link: both of its ends are carried);
 * - each `before` and `after` it holds passes the filter, so a record's history from another workspace stays out;
 * - no string in it is the id of a record, block or link the store holds and the bundle does not carry.
 * An entry that names no record, block or link (`snapshot.create`, `snapshot.restore`) is left out.
 */
function memoryOperationsForExport(
  options: MemoryProjectionOptions,
  operations: readonly MemoryOperation[],
  exported: { readonly records: readonly MemoryRecord[]; readonly blocks: readonly MemoryBlock[]; readonly links: readonly MemoryLink[] },
  held: () => { readonly recordIds: Iterable<string>; readonly blockIds: Iterable<string>; readonly linkIds: Iterable<string> }
): MemoryOperation[] {
  if (!memoryExportIsFiltered(options)) return [...operations];
  const recordIds = new Set(exported.records.map((record) => record.id));
  const blockIds = new Set(exported.blocks.map((block) => block.id));
  const linkIds = new Set(exported.links.map((link) => link.id));
  const { recordIds: heldRecords, blockIds: heldBlocks, linkIds: heldLinks } = held();
  const heldRecordIds = new Set(heldRecords), heldBlockIds = new Set(heldBlocks), heldLinkIds = new Set(heldLinks);
  const outside = new Set([...[...heldRecordIds].filter((id) => !recordIds.has(id)), ...[...heldBlockIds].filter((id) => !blockIds.has(id)), ...[...heldLinkIds].filter((id) => !linkIds.has(id))]);
  const blockFilter = memoryBlockFilterFromProjection(options);
  const images = (operation: MemoryOperation): unknown[] => [ownField(operation, "before"), ownField(operation, "after")].filter((image) => image !== undefined);
  const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  const recordImagePasses = (image: unknown): boolean => isObject(image) && matchesProjectionRecord(image as unknown as MemoryRecord, options);
  const blockImagePasses = (image: unknown): boolean => isObject(image) && Array.isArray(ownField(image, "agentIds")) && matchesMemoryBlockFilter(image as unknown as MemoryBlock, blockFilter);
  const fullImage = (image: unknown, id: string): boolean => isObject(image) && ownField(image, "id") === id && typeof ownField(image, "scope") === "string";
  const namesOutside = (value: unknown): boolean => {
    if (typeof value === "string") return outside.has(value);
    if (Array.isArray(value)) return value.some(namesOutside);
    if (isObject(value)) return Object.keys(value).some((key) => outside.has(key) || namesOutside(ownField(value, key)));
    return false;
  };
  return operations.filter((operation) => {
    const memoryId = ownField(operation, "memoryId"), blockId = ownField(operation, "blockId"), linkId = ownField(operation, "linkId");
    if (memoryId === undefined && blockId === undefined && linkId === undefined) return false;
    const before = ownField(operation, "before"), after = ownField(operation, "after");
    if (memoryId !== undefined) {
      if (!images(operation).every(recordImagePasses)) return false;
      if (!recordIds.has(memoryId) && (heldRecordIds.has(memoryId) || ![before, after].some((image) => fullImage(image, memoryId) && typeof ownField(image, "content") === "string"))) return false;
    } else if (blockId !== undefined) {
      if (!images(operation).every(blockImagePasses)) return false;
      if (!blockIds.has(blockId) && (heldBlockIds.has(blockId) || ![before, after].some((image) => fullImage(image, blockId)))) return false;
    }
    if (linkId !== undefined && !linkIds.has(linkId)) {
      if (heldLinkIds.has(linkId)) return false;
      const carried = (id: unknown): boolean => typeof id === "string" && (recordIds.has(id) || blockIds.has(id));
      const ends = [before, after].filter((image): image is JsonObject => isObject(image));
      if (ends.length === 0 || !ends.every((link) => carried(ownField(link, "sourceId")) && carried(ownField(link, "targetId")))) return false;
    }
    return !namesOutside(operation);
  });
}

/** Every id a table holds (the ids a filtered export keeps out of its log entries). */
function sqliteHeldIds(db: SqliteDatabase, table: "omega_memory" | "omega_memory_blocks" | "omega_memory_links"): string[] {
  return db.prepare(`SELECT id FROM ${table}`).all().map((row) => stringColumn(asRow(row), "id"));
}

/** v3.8f (V4 for restores): the marker the erase guard reads (`erasureImportedEntry`): a non-enumerable symbol, so no JSON, spread or export carries it. */
const SQLITE_RESTORE_CARRIED = Symbol.for("omega.memory.restore-carried-entry");

/** A row the store marked as carried in by a restore (`restore_carried = 1`) gives an entry the guard treats as unattributable for writes. */
function sqliteRestoreCarriedMark(row: Record<string, unknown>, operation: MemoryOperation): MemoryOperation {
  if (row.restore_carried !== null && row.restore_carried !== undefined && row.restore_carried !== 0) Object.defineProperty(operation, SQLITE_RESTORE_CARRIED, { value: true }); markLoggedRowOrg(operation, row.logged_org); // v3.8 H10: the organization the store stamped as it logged the row
  return operation;
}

/**
 * The ids of the restored entries (`log`) that are not, byte for byte, one of the store's own entries before the restore (`prior`, less the rows a
 * restore carried in). `held`: the store held a log row or a record before the restore; a restore into an empty store marks nothing.
 */
function sqliteRestoreCarriedIds(prior: readonly MemoryOperation[], log: readonly MemoryOperation[], held: boolean): { readonly log: readonly MemoryOperation[]; readonly ids: ReadonlySet<string> } {
  const ids = new Set<string>(); if (!held) return { log, ids };
  const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : value !== null && typeof value === "object" ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(ownField(value, key))}`).join(",")}}` : typeof value === "string" ? JSON.stringify(value) : String(value); // own fields, key-sorted, no toJSON
  const own = new Set(prior.filter((entry) => (entry as unknown as Record<symbol, unknown>)[SQLITE_RESTORE_CARRIED] !== true).map(canonical));
  for (const entry of log) if (!own.has(canonical(entry))) ids.add(entry.id);
  return { log, ids };
}

/**
 * v3.8h (review #18314 R-9): the rows a restore wrote itself, in its own transaction: its `snapshot.restore` row (the last one logged) and
 * the entries it carried in (`carried`: not byte-identical to one of the store's own entries before it; every entry it wrote, into a store that held no
 * log entry and no record). A listed id's erased text never lands in
 * them: the restore's scrub reduces that id's own carried rows and its copies inside the restore's own row. A row the store held before the
 * restore, and another record's row, still pass the erase guard (left byte-identical and counted when it does not place them).
 */
function sqliteRestoreLandedRows(db: SqliteDatabase, carried: ReadonlySet<string> | undefined): ReadonlySet<string> {
  const row = db.prepare("SELECT id FROM omega_memory_operations WHERE kind = 'snapshot.restore' ORDER BY rowid DESC LIMIT 1").get();
  return new Set([...(carried ?? []), ...(row === undefined ? [] : [stringColumn(asRow(row), "id")])]);
}

/**
 * v3.8 H3 (item 2, fi-security 3a107e45 "the SQLite stub delete"): the log `operations` as the erase guards read it, without the content-free
 * `record.delete` rows this store logged itself for an erase of an id with no live record (`tombstoneAbsentId`; ids held in the store's own
 * `omega_memory_erase_delete_ids` table, never read from a bundle). Such a row deleted no record: it is never the newest delete that places an id, and it
 * closes no life, so a stub of it read back after the scrub (or after a reopen) does not turn the record's own honest delete into "another holder's".
 * A row of a held id that carries a `before` snapshot is kept (a crafted row under a held id places nothing it does not prove itself).
 */
function sqliteWithoutEraseDeletes(db: SqliteDatabase, operations: readonly MemoryOperation[]): MemoryOperation[] {
  const held = sqliteEraseDeleteIds(db);
  return held.size === 0 ? [...operations] : operations.filter((op) => !(held.has(op.id) && op.kind === "record.delete" && op.before === undefined));
}
/** The ids of the content-free deletes this store logged for an erase of an id with no live record (its own, store-held; the erase reduces them as its own rows). */
function sqliteEraseDeleteIds(db: SqliteDatabase): ReadonlySet<string> {
  return new Set(db.prepare("SELECT id FROM omega_memory_erase_delete_ids").all().map((row) => String((row as { id: unknown }).id)));
}
/** v3.8 H3 (item 3, R-5): a restore entry's audit metadata plus the ids whose live holder the restore replaced in place (`MEMORY_RESTORE_RELANDED_KEY`, the memory stores' key); unchanged when there are none. */
function sqliteRestoreRelandedAudit(audit: { readonly metadata?: JsonObject }, relanded: readonly string[]): { readonly metadata?: JsonObject } {
  return relanded.length === 0 ? audit : { ...audit, metadata: { ...(audit.metadata ?? {}), [MEMORY_RESTORE_RELANDED_KEY]: [...relanded] } };
}
import { erasureRestorePlaces, erasureRestorePlacesAudit, markLoggedRowOrg } from "@omega/memory/stores"; // v3.8 H10 (fi-security H9 ruling 2): the restore entry's own stamp of the places it lands; at the end so that no line above moves

// the opt-in ingest sequence helpers; imported at the end so that no line above moves.
import { maxRecordIngestSeq, withIngestSeq } from "@omega/memory/ingest";

/** The opt-in ingest sequence of one store connection: the last number it gave, and the database `data_version` it last read. */
interface SqliteIngestSeqState { next: number; dataVersion: number | undefined }

/**
 * The next ingest sequence number for a write on this connection. When the database changed since this connection
 * last looked (`PRAGMA data_version` moved, as on a write by a sibling connection), the highest stored sequence is
 * read first, so the numbers stay monotonic across connections, reopens and restores.
 */
function claimSqliteIngestSeq(state: SqliteIngestSeqState, version: number, listRecords: () => readonly MemoryRecord[]): number {
  if (state.dataVersion === undefined || state.dataVersion !== version) {
    state.next = Math.max(state.next, maxRecordIngestSeq(listRecords()));
    state.dataVersion = version;
  }
  state.next += 1;
  return state.next;
}

/** Increment the content-free erasure count for `id` inside an active write transaction (lazily creating the table). */
function noteSqliteErasureCount(db: SqliteDatabase, id: string): void {
  db.exec("CREATE TABLE IF NOT EXISTS omega_memory_erasure_counts (id TEXT NOT NULL PRIMARY KEY, erase_count INTEGER NOT NULL) STRICT;");
  db.prepare("INSERT INTO omega_memory_erasure_counts (id, erase_count) VALUES (?, 1) ON CONFLICT(id) DO UPDATE SET erase_count = omega_memory_erasure_counts.erase_count + 1").run(id);
}

/** Read persisted per-id erasure counts, or an empty map when no erasure count table has been created yet. */
function sqliteErasureCounts(db: SqliteDatabase): Map<string, number> {
  const counts = new Map<string, number>();
  const exists = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'omega_memory_erasure_counts'").get() !== undefined;
  if (!exists) return counts;
  for (const row of db.prepare("SELECT id, erase_count FROM omega_memory_erasure_counts").all()) {
    const id = stringColumn(asRow(row), "id");
    const count = Number((row as { erase_count?: unknown }).erase_count);
    if (Number.isInteger(count) && count >= 1) counts.set(id, count);
  }
  return counts;
}

/** Remove erased-id counts when the corresponding ids are forgotten via allowErased / forgetErasedIds. */
function forgetSqliteErasureCounts(db: SqliteDatabase, ids: readonly string[]): void {
  if (ids.length === 0) return;
  const exists = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'omega_memory_erasure_counts'").get() !== undefined;
  if (!exists) return;
  const del = db.prepare("DELETE FROM omega_memory_erasure_counts WHERE id = ?");
  for (const id of ids) del.run(id);
}

/** Notify store, path, and receipt-file erasure listeners sequentially (deferred until enclosing erase finishes). */
async function notifySqliteErasureListeners(store: object, id: string, dbPath: string | undefined): Promise<void> {
  const run = async (): Promise<void> => {
    const errors: unknown[] = [];
    const storeListeners = (store as unknown as Record<symbol, unknown>)[Symbol.for("omega.memory.erasureListeners")];
    if (storeListeners instanceof Set) {
      for (const listener of [...storeListeners]) {
        if (typeof listener === "function") {
          try { await (listener as (erasedId: string) => unknown)(id); } catch (error) { errors.push(error); }
        }
      }
    }
    if (dbPath !== undefined) {
      const resolved = path.resolve(dbPath);
      const pathMap = (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("omega.memory.pathReceiptScrubbers")];
      if (pathMap instanceof Map) {
        const pathListeners = pathMap.get(resolved);
        if (pathListeners instanceof Set) {
          for (const listener of [...pathListeners]) {
            if (typeof listener === "function") {
              try { await (listener as (erasedId: string) => unknown)(id); } catch (error) { errors.push(error); }
            }
          }
        }
      }
      const fileScrubbers = (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("omega.memory.fileErasureScrubbers")];
      if (fileScrubbers instanceof Set) {
        for (const scrubber of [...fileScrubbers]) {
          if (typeof scrubber === "function") {
            try { await (scrubber as (storePath: string, erasedId: string, receiptKeyStore?: object) => unknown)(resolved, id, store); } catch (error) { errors.push(error); }
          }
        }
      }
    }
    if (errors.length > 0) {
      const flat = errors.flatMap((err) => (err instanceof AggregateError ? err.errors : [err]));
      const detail = flat.map((err) => (err instanceof Error ? err.message : String(err))).join("; ");
      const out = new Error(`Failed to scrub erased record from dream receipt(s) after completing the store erase: ${detail}`, { cause: flat[0] });
      out.name = "DreamReceiptScrubError";
      Object.assign(out, { code: "MEMORY_DREAM_RECEIPT_SCRUB_FAILED", errors: flat });
      throw out;
    }
  };
  const enqueue = (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("omega.memory.enqueueDeferredErasureScrub")];
  if (typeof enqueue === "function" && (enqueue as (task: () => Promise<void>) => boolean)(run)) return;
  await run();
}

const SQLITE_MEMORY_FIND_LIVE_SYMBOL = Symbol.for("omega.memory.findLive");

type SqliteBoundedLiveOrder = "asc" | "desc";

interface SqliteBoundedLivePageWindow {
  readonly limit: number | undefined;
  readonly offset: number;
  readonly order: SqliteBoundedLiveOrder;
}

interface SqliteBoundedQueryInternal {
  readonly scope?: MemoryScope;
  readonly sessionId?: string;
  readonly content?: string;
  readonly trimmedContent?: string;
  readonly hasSessionDigest?: boolean;
  readonly ids?: readonly string[];
  readonly identity?: MemoryListOptions["identity"];
  readonly allTenants?: boolean;
  readonly limit?: number;
  readonly offset?: number;
  readonly order?: SqliteBoundedLiveOrder;
}

function validateSqliteBoundedLivePageOptions(query: object): SqliteBoundedLivePageWindow {
  const limit = ownField(query, "limit");
  if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0)) {
    throw new TypeError("A memory findLive takes limit as a positive integer.");
  }
  const offset = ownField(query, "offset");
  if (offset !== undefined && (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)) {
    throw new TypeError("A memory findLive takes offset as a non-negative integer.");
  }
  const order = ownField(query, "order");
  if (order !== undefined && order !== "asc" && order !== "desc") {
    throw new TypeError("A memory findLive takes order as 'asc' or 'desc'.");
  }
  return {
    limit: limit as number | undefined,
    offset: (offset as number | undefined) ?? 0,
    order: (order as SqliteBoundedLiveOrder | undefined) ?? "asc"
  };
}

function applySqliteBoundedLiveWindow<T>(records: readonly T[], page: SqliteBoundedLivePageWindow): T[] {
  const ordered = page.order === "desc" ? [...records].reverse() : records;
  if (page.limit !== undefined) {
    return ordered.slice(page.offset, page.offset + page.limit);
  }
  if (page.offset > 0) {
    return ordered.slice(page.offset);
  }
  return page.order === "desc" ? (ordered as T[]) : [...ordered];
}

const SQLITE_SCOPE_BINDING_COLUMNS = [
  ["user", "ownerId", "owner_id"],
  ["workspace", "workspaceId", "workspace_id"],
  ["org", "orgId", "org_id"],
  ["agent", "agentId", "agent_id"],
  ["session", "sessionId", "session_id"]
] as const;

function sqliteIdentityBindingClause(
  identity: unknown,
  scope: MemoryScope | undefined
): { readonly sql: string; readonly params: readonly string[]; readonly includesScope: boolean } | undefined {
  if (scope === "global") return { sql: "scope = 'global'", params: [], includesScope: true };
  if (identity === null || typeof identity !== "object") return undefined;
  if (scope !== undefined) {
    for (const [candidateScope, field, column] of SQLITE_SCOPE_BINDING_COLUMNS) {
      if (candidateScope !== scope) continue;
      const id: unknown = ownField(identity as Record<string, unknown>, field);
      if (id === undefined) return { sql: "1 = 0", params: [], includesScope: true };
      if (typeof id !== "string") return undefined;
      return { sql: `scope = ? AND ${column} = ?`, params: [scope, id], includesScope: true };
    }
    return undefined;
  }
  const selects = ["SELECT rowid FROM omega_memory WHERE scope = 'global'"];
  const params: string[] = [];
  for (const [candidateScope, field, column] of SQLITE_SCOPE_BINDING_COLUMNS) {
    const id: unknown = ownField(identity as Record<string, unknown>, field);
    if (id === undefined) continue;
    if (typeof id !== "string") return undefined;
    selects.push(`SELECT rowid FROM omega_memory WHERE ${column} = ? AND scope = '${candidateScope}'`);
    params.push(id);
  }
  if (params.length === 0) return { sql: "scope = 'global'", params: [], includesScope: false };
  return { sql: `rowid IN (${selects.join(" UNION ALL ")})`, params, includesScope: false };
}

function attachSqliteFindLive(store: SqliteMemoryStore, db: SqliteDatabase, tenancy: MemoryTenancy): SqliteMemoryStore {
  Object.defineProperty(
    store,
    SQLITE_MEMORY_FIND_LIVE_SYMBOL,
    Object.assign(Object.create(null), {
      value: (query: SqliteBoundedQueryInternal) => findLiveSqliteMemoryStore(store, db, tenancy, query),
      configurable: true
    })
  );
  return store;
}

const SQLITE_PUT_GROUP_COMMIT_MAX_BATCH = 32;

interface SqlitePreparedWriteStatements {
  readonly insertMemory: ReturnType<SqliteDatabase["prepare"]>;
  readonly insertOperation: ReturnType<SqliteDatabase["prepare"]>;
  readonly setOperationLoggedOrg: ReturnType<SqliteDatabase["prepare"]>;
}

const sqliteWriteStatementCache = new WeakMap<SqliteDatabase, SqlitePreparedWriteStatements>();
const sqliteQueryStatementCache = new WeakMap<SqliteDatabase, Map<string, ReturnType<SqliteDatabase["prepare"]>>>();

function sqlitePreparedQuery(db: SqliteDatabase, sql: string): ReturnType<SqliteDatabase["prepare"]> {
  let cache = sqliteQueryStatementCache.get(db);
  if (cache === undefined) {
    cache = new Map();
    sqliteQueryStatementCache.set(db, cache);
  }
  let stmt = cache.get(sql);
  if (stmt === undefined) {
    stmt = db.prepare(sql);
    if (cache.size >= 64) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(sql, stmt);
  }
  return stmt;
}

function sqliteWriteStatements(db: SqliteDatabase): SqlitePreparedWriteStatements {
  let cached = sqliteWriteStatementCache.get(db);
  if (cached === undefined) {
    cached = {
      insertMemory: db.prepare(
        `INSERT INTO omega_memory (
          id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      insertOperation: db.prepare(
        `INSERT INTO omega_memory_operations (
          id, kind, created_at, actor_agent_id, actor_user_id, memory_id, block_id, link_id, before_json, after_json, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      setOperationLoggedOrg: db.prepare("UPDATE omega_memory_operations SET logged_org = ? WHERE id = ?")
    };
    sqliteWriteStatementCache.set(db, cached);
  }
  return cached;
}

interface SqlitePendingPutJob {
  readonly execute: () => MemoryRecord;
  readonly resolve: (record: MemoryRecord) => void;
  readonly reject: (error: unknown) => void;
  readonly settled: Promise<void>;
}

interface SqlitePutGroupCommitState {
  readonly pending: SqlitePendingPutJob[];
  timer: ReturnType<typeof setImmediate> | undefined;
  draining: boolean;
  runTransaction: <T>(body: () => T) => T;
  saveIngestSeq: () => SqliteIngestSeqState;
  restoreIngestSeq: (snap: SqliteIngestSeqState) => void;
}

const sqlitePutGroupState = new WeakMap<object, SqlitePutGroupCommitState>();

function executeSqlitePutBatch(state: SqlitePutGroupCommitState, batch: readonly SqlitePendingPutJob[]): void {
  if (batch.length === 0) return;
  if (batch.length === 1) {
    const job = batch[0]!;
    const snap = state.saveIngestSeq();
    try {
      const saved = state.runTransaction(() => job.execute());
      job.resolve(saved);
    } catch (error) {
      state.restoreIngestSeq(snap);
      job.reject(error);
    }
    return;
  }
  const batchSnap = state.saveIngestSeq();
  try {
    const results = state.runTransaction(() => {
      const out: MemoryRecord[] = [];
      for (const job of batch) out.push(job.execute());
      return out;
    });
    for (let i = 0; i < batch.length; i += 1) {
      batch[i]!.resolve(results[i]!);
    }
  } catch {
    // Rollback occurred for the multi-item batch; isolate each write in its own transaction so one failure never fails sibling writers.
    state.restoreIngestSeq(batchSnap);
    for (const job of batch) {
      const itemSnap = state.saveIngestSeq();
      try {
        const saved = state.runTransaction(() => job.execute());
        job.resolve(saved);
      } catch (itemError) {
        state.restoreIngestSeq(itemSnap);
        job.reject(itemError);
      }
    }
  }
}

function scheduleSqlitePutDrain(state: SqlitePutGroupCommitState): void {
  if (state.timer !== undefined || state.pending.length === 0) return;
  state.timer = setImmediate(() => {
    state.timer = undefined;
    if (state.draining || state.pending.length === 0) return;
    state.draining = true;
    try {
      const batch = state.pending.splice(0, SQLITE_PUT_GROUP_COMMIT_MAX_BATCH);
      executeSqlitePutBatch(state, batch);
    } finally {
      state.draining = false;
    }
    if (state.pending.length > 0) {
      scheduleSqlitePutDrain(state);
    }
  });
}

async function flushSqlitePendingPuts(store: object): Promise<void> {
  const state = sqlitePutGroupState.get(store);
  if (state === undefined || state.pending.length === 0) return;
  const barrier = state.pending[state.pending.length - 1]!;
  scheduleSqlitePutDrain(state);
  await barrier.settled;
}

function flushSqlitePendingPutsSync(store: object): void {
  const state = sqlitePutGroupState.get(store);
  if (state === undefined || state.draining || state.pending.length === 0) return;
  if (state.timer !== undefined) {
    clearImmediate(state.timer);
    state.timer = undefined;
  }
  state.draining = true;
  try {
    while (state.pending.length > 0) {
      const batch = state.pending.splice(0, SQLITE_PUT_GROUP_COMMIT_MAX_BATCH);
      executeSqlitePutBatch(state, batch);
    }
  } finally {
    state.draining = false;
  }
}

function enqueueSqliteGroupCommitPut(
  store: object,
  getRunTransaction: () => <T>(body: () => T) => T,
  saveIngestSeq: () => SqliteIngestSeqState,
  restoreIngestSeq: (snap: SqliteIngestSeqState) => void,
  execute: () => MemoryRecord
): Promise<MemoryRecord> {
  let state = sqlitePutGroupState.get(store);
  if (state === undefined) {
    state = {
      pending: [],
      timer: undefined,
      draining: false,
      runTransaction: getRunTransaction(),
      saveIngestSeq,
      restoreIngestSeq
    };
    sqlitePutGroupState.set(store, state);
  }
  let markSettled!: () => void;
  const settled = new Promise<void>((done) => {
    markSettled = done;
  });
  return new Promise<MemoryRecord>((resolve, reject) => {
    state.pending.push({
      execute,
      resolve: (record) => {
        resolve(record);
        markSettled();
      },
      reject: (error) => {
        reject(error);
        markSettled();
      },
      settled
    });
    scheduleSqlitePutDrain(state);
  });
}

async function findLiveSqliteMemoryStore(
  store: SqliteMemoryStore,
  db: SqliteDatabase,
  tenancy: MemoryTenancy,
  query: SqliteBoundedQueryInternal
): Promise<MemoryRecord[]> {
  const scope = ownField(query, "scope");
  const sessionId = ownField(query, "sessionId");
  const content = ownField(query, "content");
  const trimmedContent = ownField(query, "trimmedContent");
  const hasSessionDigest = ownField(query, "hasSessionDigest");
  const ids = ownField(query, "ids");
  const allTenants = ownField(query, "allTenants");
  const identity = ownField(query, "identity");
  const page = validateSqliteBoundedLivePageOptions(query);
  if (sessionId !== undefined) memoryCallId(sessionId, "findLive", "sessionId");
  if (content !== undefined && typeof content !== "string") {
    throw new TypeError("A memory findLive compares content as a string.");
  }
  if (trimmedContent !== undefined && typeof trimmedContent !== "string") {
    throw new TypeError("A memory findLive compares trimmedContent as a string.");
  }
  if (hasSessionDigest !== undefined && typeof hasSessionDigest !== "boolean") {
    throw new TypeError("A memory findLive compares hasSessionDigest as a boolean.");
  }
  let uniqueIds: string[] | undefined;
  if (ids !== undefined) {
    if (!Array.isArray(ids)) {
      throw new TypeError("A memory findLive takes ids as an array of strings.");
    }
    const seen = new Set<string>();
    uniqueIds = [];
    for (const id of ids) {
      memoryCallId(id, "findLive", "record id");
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }
  }
  const load = async (): Promise<MemoryRecord[]> => {
    await flushSqlitePendingPuts(store);
    const filterTrimmed = (records: MemoryRecord[]): MemoryRecord[] =>
      trimmedContent === undefined
        ? records
        : records.filter((record) => typeof record.content === "string" && record.content.trim() === trimmedContent);
    if (uniqueIds !== undefined) {
      if (uniqueIds.length === 0) return [];
      const extraClauses: string[] = [];
      const extraParams: unknown[] = [];
      if (scope !== undefined) {
        extraClauses.push("scope = ?");
        extraParams.push(scope);
      }
      if (content !== undefined) {
        extraClauses.push("content = ?");
        extraParams.push(content);
      }
      if (hasSessionDigest === true) {
        extraClauses.push("json_extract(metadata_json, '$.sessionDigest') IS NOT NULL");
      }
      const extraSql = extraClauses.length > 0 ? ` AND ${extraClauses.join(" AND ")}` : "";
      const rows: Record<string, unknown>[] = [];
      for (let i = 0; i < uniqueIds.length; i += 400) {
        const chunk = uniqueIds.slice(i, i + 400);
        const placeholders = chunk.map(() => "?").join(", ");
        const sql = `SELECT * FROM omega_memory WHERE id IN (${placeholders})${extraSql} ORDER BY created_at ASC, rowid ASC`;
        rows.push(...(sqlitePreparedQuery(db, sql).all(...chunk, ...extraParams) as Record<string, unknown>[]));
      }
      return filterTrimmed(rows.map(memoryFromRow).filter(memoryRowReadable));
    }
    if (sessionId !== undefined) {
      const extraClauses: string[] = [];
      const extraParams: unknown[] = [];
      if (scope !== undefined) {
        extraClauses.push("scope = ?");
        extraParams.push(scope);
      }
      if (content !== undefined) {
        extraClauses.push("content = ?");
        extraParams.push(content);
      }
      if (hasSessionDigest === true) {
        extraClauses.push("json_extract(metadata_json, '$.sessionDigest') IS NOT NULL");
      }
      if (identity !== undefined && allTenants !== true) {
        const orgId = ownField(identity, "orgId");
        if (tenancy === "multi-tenant" && typeof orgId === "string" && orgId.length > 0) {
          extraClauses.push("(org_id = ? OR org_id IS NULL OR scope = 'global')");
          extraParams.push(orgId);
        }
      }
      const extraSql = extraClauses.length > 0 ? ` AND ${extraClauses.join(" AND ")}` : "";
      const sql =
        `SELECT * FROM omega_memory WHERE session_id = ?${extraSql} ` +
        `UNION ALL ` +
        `SELECT * FROM omega_memory WHERE json_extract(metadata_json, '$.sessionId') = ? AND session_id IS NULL${extraSql} ` +
        `UNION ALL ` +
        `SELECT * FROM omega_memory WHERE json_extract(metadata_json, '$.source.sessionId') = ? AND (session_id IS NULL OR session_id != ?) AND (json_extract(metadata_json, '$.sessionId') IS NULL OR json_extract(metadata_json, '$.sessionId') != ?)${extraSql} ORDER BY created_at ASC, id ASC`;
      const unionParams = [sessionId, ...extraParams, sessionId, ...extraParams, sessionId, sessionId, sessionId, ...extraParams];
      return filterTrimmed(
        (sqlitePreparedQuery(db, sql).all(...unionParams) as Record<string, unknown>[]).map(memoryFromRow).filter(memoryRowReadable)
      );
    }
    const clauses: string[] = [];
    const params: unknown[] = [];
    const binding = allTenants === true
      ? (scope === "global" ? { sql: "scope = 'global'", params: [] as readonly string[], includesScope: true } : undefined)
      : sqliteIdentityBindingClause(identity, scope);
    if (binding !== undefined) {
      clauses.push(binding.sql);
      params.push(...binding.params);
      if (scope !== undefined && !binding.includesScope) {
        clauses.push("scope = ?");
        params.push(scope);
      }
    } else if (scope !== undefined) {
      clauses.push("scope = ?");
      params.push(scope);
    }
    if (content !== undefined) {
      clauses.push("content = ?");
      params.push(content);
    }
    if (hasSessionDigest === true) {
      clauses.push("json_extract(metadata_json, '$.sessionDigest') IS NOT NULL");
    }
    if (identity !== undefined && allTenants !== true) {
      const orgId = ownField(identity, "orgId");
      if (tenancy === "multi-tenant" && typeof orgId === "string" && orgId.length > 0) {
        clauses.push("(org_id = ? OR org_id IS NULL OR scope = 'global')");
        params.push(orgId);
      }
      if (hasSessionDigest === true) {
        const ownerId = ownField(identity, "ownerId");
        if (typeof ownerId === "string" && ownerId.length > 0) {
          clauses.push("(owner_id = ? OR owner_id IS NULL)");
          params.push(ownerId);
        }
      }
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const sql = `SELECT * FROM omega_memory${where} ORDER BY created_at ASC, rowid ASC`;
    return filterTrimmed(
      (sqlitePreparedQuery(db, sql).all(...params) as Record<string, unknown>[]).map(memoryFromRow).filter(memoryRowReadable)
    );
  };
  const opts: MemoryListOptions = {
    ...(identity !== undefined ? { identity } : {}),
    ...(allTenants !== undefined ? { allTenants } : {})
  };
  const listed = await memoryCallerList(opts, load, tenancy, scope);
  return applySqliteBoundedLiveWindow(listed, page);
}
