import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, open, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import { nowIso } from "./id.js";
import { omegaDurableTaskStepClaimOf } from "./durable-task-claim.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-durable-task-journal-record/v0` is the step-level ledger that sits under
 * durable runs. A durable-task executor can ask for an `idempotencyKey` before
 * running a non-deterministic activity; if a succeeded record already exists, it
 * replays the journaled result instead of re-firing the side effect.
 */
export const OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL = "omega-durable-task-journal-record/v0" as const;

/**
 * `compute`: pure, always re-run on replay. `activity`: a side effect, replayed from the journal once
 * it succeeded. `memory_write`: a governed memory write, replayed once it succeeded.
 */
export type OmegaDurableTaskStepKind = "compute" | "activity" | "memory_write";

/**
 * A step record's status. Legal transitions: `started` → `succeeded` or `failed`, and `succeeded` →
 * `compensated`. Any other change to a saved record is refused.
 */
export type OmegaDurableTaskJournalStatus =
  | "started"
  | "succeeded"
  | "failed"
  | "compensated";

/** What a compensator needs to undo a step: the snapshot taken before it and what it wrote. */
export interface OmegaDurableTaskJournalRollbackRefs {
  /** Id of the snapshot bundle to restore. */
  readonly rollbackBundleId?: string;
  /** Id of the snapshot inside that bundle; checked before restoring. */
  readonly rollbackSnapshotId?: string;
  /** Ids of the memory records the step wrote. */
  readonly memoryRecordIds?: readonly string[];
}

/** One step record to save in a journal. Saving the same idempotency key again updates that record. */
export interface OmegaDurableTaskJournalRecordInput {
  /** The durable task's id. Must be non-blank. */
  readonly taskId: string;
  /** The epoch's id. Must be non-blank. */
  readonly epochId: string;
  /** The step's id. Must be non-blank. */
  readonly stepId: string;
  /** The key the record is stored under; one record per key. Must be non-blank. */
  readonly idempotencyKey: string;
  /** The step's kind. Part of the record's identity. */
  readonly stepKind: OmegaDurableTaskStepKind;
  /** The step's status. Only the legal transitions are accepted on an existing record. */
  readonly status: OmegaDurableTaskJournalStatus;
  /**
   * The step's input. Part of the record's identity: saving the same key with a different input,
   * task, epoch, step or kind is refused as unsafe replay.
   */
  readonly input?: JsonValue;
  /** The step's result (for `succeeded`). */
  readonly result?: JsonValue;
  /** The failure message (for `failed`). */
  readonly error?: string;
  /** Rollback references for a step that can be compensated. */
  readonly rollbackRefs?: OmegaDurableTaskJournalRollbackRefs;
  /** Free-form JSON stored on the record. */
  readonly metadata?: JsonObject;
  /** Record id. Defaults to `dtjr-` plus a hash of the record's identity; an update keeps the first id. */
  readonly recordId?: string;
  /** When the record was created (ISO-8601). Defaults to `updatedAt`; an update keeps the first value. */
  readonly createdAt?: string;
  /** When the record last changed (ISO-8601). Defaults to `createdAt`, else now. */
  readonly updatedAt?: string;
}

export interface OmegaDurableTaskJournalRecord extends OmegaDurableTaskJournalRecordInput {
  readonly protocol: typeof OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL;
  readonly recordId: string;
  /** Stable over task/epoch/step/idempotency key/kind/input. Conflicts indicate unsafe replay. */
  readonly identityFingerprint: string;
  /** Stable over the status/result/error/rollback payload, excluding wall-clock timestamps. */
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Which journal records `list` returns. Every field is an exact-match filter; all must match. */
export interface OmegaDurableTaskJournalFilter {
  /** Only this task's records. */
  readonly taskId?: string;
  /** Only this epoch's records. */
  readonly epochId?: string;
  /** Only this step's records. */
  readonly stepId?: string;
  /** Only the record stored under this key. */
  readonly idempotencyKey?: string;
  /** Only steps of this kind. */
  readonly stepKind?: OmegaDurableTaskStepKind;
  /** Only records in this status. */
  readonly status?: OmegaDurableTaskJournalStatus;
  /** Keep only the last `limit` matching records (ordered by `createdAt`). 0 returns none. */
  readonly limit?: number;
}

/**
 * Where durable-task steps are journaled. Built-in stores: `InMemoryOmegaDurableTaskJournalStore`,
 * `FileOmegaDurableTaskJournalStore` (one JSON file, locked) and `SqliteOmegaDurableTaskJournalStore`.
 */
export interface OmegaDurableTaskJournalStore {
  /**
   * Save a record under its idempotency key. A new key is stored; an existing key is updated only
   * by a legal status transition with the same identity. Throws on an identity conflict or an
   * illegal transition; saving the identical record again returns the stored one.
   */
  save(input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord): Promise<OmegaDurableTaskJournalRecord>;
  /** The record stored under this key, if any. */
  get(idempotencyKey: string): Promise<OmegaDurableTaskJournalRecord | undefined>;
  /** Records matching the filter, ordered by `createdAt`, then task, epoch and step id. */
  list(filter?: OmegaDurableTaskJournalFilter): Promise<OmegaDurableTaskJournalRecord[]>;
  /** Removes matching records (by default, terminal records only) and returns the number removed. */
  prune?(filter?: OmegaDurableTaskJournalPruneFilter): Promise<number>;
}

/** Filter for pruning finished records from a durable task journal store. */
export interface OmegaDurableTaskJournalPruneFilter {
  readonly taskId?: string;
  readonly epochId?: string;
  /** Remove records whose `updatedAt` is at or before this ISO-8601 timestamp. */
  readonly olderThanIso?: string;
  /** When true (default), only prune terminal records (`succeeded`, `failed`, `compensated`). */
  readonly terminalOnly?: boolean;
}

interface OmegaDurableTaskJournalStorePayload {
  readonly version: 1;
  readonly records: readonly OmegaDurableTaskJournalRecord[];
}

/** A journal kept in process memory; lost when the process exits. For tests and single-run tools. */
export class InMemoryOmegaDurableTaskJournalStore implements OmegaDurableTaskJournalStore {
  private readonly records = new Map<string, OmegaDurableTaskJournalRecord>();

  async save(input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord): Promise<OmegaDurableTaskJournalRecord> {
    const record = normalizeOmegaDurableTaskJournalRecord(input);
    const current = this.records.get(record.idempotencyKey);
    const next = mergeOmegaDurableTaskJournalRecord(current, record);
    this.records.set(next.idempotencyKey, next);
    return next;
  }

  async get(idempotencyKey: string): Promise<OmegaDurableTaskJournalRecord | undefined> {
    return this.records.get(idempotencyKey);
  }

  async list(filter?: OmegaDurableTaskJournalFilter): Promise<OmegaDurableTaskJournalRecord[]> {
    return filterOmegaDurableTaskJournalRecords(Array.from(this.records.values()), filter);
  }

  async prune(filter?: OmegaDurableTaskJournalPruneFilter): Promise<number> {
    return pruneJournalRecordMap(this.records, filter);
  }
}

/**
 * A journal kept in one JSON file. Every call takes a file lock, and writes go to a temporary file
 * that is renamed into place, so concurrent processes and crashes cannot corrupt it. A missing file
 * reads as an empty journal.
 */
function matchesPruneFilter(
  record: OmegaDurableTaskJournalRecord,
  filter: OmegaDurableTaskJournalPruneFilter | undefined
): boolean {
  const terminalOnly = filter?.terminalOnly ?? true;
  if (terminalOnly && record.status === "started") return false;
  if (filter?.taskId !== undefined && record.taskId !== filter.taskId) return false;
  if (filter?.epochId !== undefined && record.epochId !== filter.epochId) return false;
  if (filter?.olderThanIso !== undefined) {
    const cutoff = Date.parse(filter.olderThanIso);
    const updated = Date.parse(record.updatedAt);
    if (!Number.isFinite(cutoff) || !Number.isFinite(updated) || updated > cutoff) return false;
  }
  return true;
}

function pruneJournalRecordMap(
  records: Map<string, OmegaDurableTaskJournalRecord>,
  filter?: OmegaDurableTaskJournalPruneFilter
): number {
  let removed = 0;
  for (const [key, record] of records.entries()) {
    if (matchesPruneFilter(record, filter)) {
      records.delete(key);
      removed += 1;
    }
  }
  return removed;
}

function parseFastJournalRecord(item: unknown): OmegaDurableTaskJournalRecord | undefined {
  if (!isJsonObject(item)) return undefined;
  const protocol = ownField(item, "protocol");
  const recordId = ownField(item, "recordId");
  const identityFingerprint = ownField(item, "identityFingerprint");
  const fingerprint = ownField(item, "fingerprint");
  const idempotencyKey = ownField(item, "idempotencyKey");
  const taskId = ownField(item, "taskId");
  const epochId = ownField(item, "epochId");
  const stepId = ownField(item, "stepId");
  const stepKind = ownField(item, "stepKind");
  const status = ownField(item, "status");
  const createdAt = ownField(item, "createdAt");
  const updatedAt = ownField(item, "updatedAt");
  if (
    protocol === OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL
    && typeof recordId === "string"
    && typeof identityFingerprint === "string"
    && typeof fingerprint === "string"
    && typeof idempotencyKey === "string"
    && typeof taskId === "string"
    && typeof epochId === "string"
    && typeof stepId === "string"
    && typeof stepKind === "string"
    && typeof status === "string"
    && typeof createdAt === "string"
    && typeof updatedAt === "string"
  ) {
    return item as unknown as OmegaDurableTaskJournalRecord;
  }
  if (!isOmegaDurableTaskJournalRecordLike(item)) return undefined;
  return normalizeOmegaDurableTaskJournalRecord(item);
}

export interface FileOmegaDurableTaskJournalStoreOptions {
  /**
   * Cap on completed-epoch (`succeeded`/`compensated`) records before a save prunes older ones. Default: `4096`
   * (pass `Infinity` to disable). Under a finite cap, epochs paused at a step boundary or waiting on approval without a pending record can be evicted once older than `minTerminalRecordAgeMs`.
   */
  readonly maxTerminalRecords?: number;
  /**
   * Minimum age, by `updatedAt`, before a record from a completed epoch may be pruned automatically, so a run that
   * crashed or is waiting still finds the results of the calls it already made when it resumes. Default: 24 hours.
   */
  readonly minTerminalRecordAgeMs?: number;
  /** Number of overwritten/superseded append lines before compacting the JSONL file. Default: 1024. */
  readonly autoCompactDeadLines?: number;
}

const DEFAULT_MAX_TERMINAL_JOURNAL_RECORDS = 4096;
const DEFAULT_AUTO_COMPACT_DEAD_LINES = 1024;
const DEFAULT_MIN_TERMINAL_JOURNAL_RECORD_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Append-only JSONL journal store with an in-memory index and incremental tail sync.
 * Transparently reads and migrates legacy v1 JSON (`{ version: 1, records: [...] }`) files on first write.
 * By default (`maxTerminalRecords = 4096`), a save prunes the oldest completed-epoch records older than
 * `minTerminalRecordAgeMs` once over the cap; every `autoCompactDeadLines` superseded lines, a save rewrites the file whole.
 */
export class FileOmegaDurableTaskJournalStore implements OmegaDurableTaskJournalStore {
  private readonly records = new Map<string, OmegaDurableTaskJournalRecord>();
  private readonly maxTerminalRecords: number;
  private readonly minTerminalRecordAgeMs: number;
  private readonly autoCompactDeadLines: number;
  private deadLinesSinceCompact = 0;
  private nextEvictionCheckSize = 0;
  private loaded = false;
  private legacyFormat = false;
  private dirEnsured = false;
  private lastIno: number | undefined;
  private lastSize = 0;
  /** The file ends in part of a line: a save in progress, or one that stopped. Only a sync under the file lock can tell which. */
  private hasTornTail = false;
  /** A whole line that is not a record; the next rewrite leaves it out. */
  private hasBadLine = false;
  private inProcessQueue: Promise<void> = Promise.resolve();

  /** @param filePath the journal file; its directory is created on the first save. */
  constructor(private readonly filePath: string, options: FileOmegaDurableTaskJournalStoreOptions = {}) {
    this.maxTerminalRecords = options.maxTerminalRecords === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : typeof options.maxTerminalRecords === "number" && Number.isFinite(options.maxTerminalRecords) && options.maxTerminalRecords > 0
        ? Math.floor(options.maxTerminalRecords)
        : DEFAULT_MAX_TERMINAL_JOURNAL_RECORDS;
    this.autoCompactDeadLines = typeof options.autoCompactDeadLines === "number" && Number.isFinite(options.autoCompactDeadLines) && options.autoCompactDeadLines > 0
      ? Math.floor(options.autoCompactDeadLines)
      : DEFAULT_AUTO_COMPACT_DEAD_LINES;
    this.minTerminalRecordAgeMs = typeof options.minTerminalRecordAgeMs === "number" && Number.isFinite(options.minTerminalRecordAgeMs) && options.minTerminalRecordAgeMs >= 0
      ? options.minTerminalRecordAgeMs
      : DEFAULT_MIN_TERMINAL_JOURNAL_RECORD_AGE_MS;
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.inProcessQueue;
    let release!: () => void;
    this.inProcessQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(fn).finally(() => {
      release();
    });
  }

  async save(input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord): Promise<OmegaDurableTaskJournalRecord> {
    return withFileStoreLock(this.filePath, "durable task journal store", () => this.runExclusive(async () => {
      await this.syncUnlocked();
      const record = normalizeOmegaDurableTaskJournalRecord(input);
      const next = this.placeUnlocked(record);
      // The size check is updated inside evictExcessTerminalUnlocked to avoid skipping the cap boundary
      // when active records pushed records.size past maxTerminalRecords before completedCount exceeded it.
      const prunedExcess = this.records.size > this.maxTerminalRecords && this.records.size >= this.nextEvictionCheckSize
        && this.evictExcessTerminalUnlocked() > 0;
      if (!this.needsRewrite() && !prunedExcess && this.deadLinesSinceCompact < this.autoCompactDeadLines) {
        await this.appendUnlocked(next);
        return next;
      }
      // A rewrite starts from the whole file, read again under the lock: see loadUnlocked.
      await this.loadUnlocked();
      const kept = this.placeUnlocked(record);
      if (prunedExcess) this.evictExcessTerminalUnlocked();
      await this.compactUnlocked();
      return kept;
    }));
  }

  async get(idempotencyKey: string): Promise<OmegaDurableTaskJournalRecord | undefined> {
    return this.runExclusive(async () => {
      await this.syncUnlocked();
      return this.records.get(idempotencyKey);
    });
  }

  async list(filter?: OmegaDurableTaskJournalFilter): Promise<OmegaDurableTaskJournalRecord[]> {
    return this.runExclusive(async () => {
      await this.syncUnlocked();
      return filterOmegaDurableTaskJournalRecords(Array.from(this.records.values()), filter);
    });
  }

  async prune(filter?: OmegaDurableTaskJournalPruneFilter): Promise<number> {
    return withFileStoreLock(this.filePath, "durable task journal store", () => this.runExclusive(async () => {
      await this.syncUnlocked();
      if (pruneJournalRecordMap(this.records, filter) === 0 && !this.needsRewrite()) {
        return 0;
      }
      await this.loadUnlocked();
      const removed = pruneJournalRecordMap(this.records, filter);
      await this.compactUnlocked();
      return removed;
    }));
  }

  private async ensureDirUnlocked(): Promise<void> {
    if (this.dirEnsured) return;
    await mkdir(path.dirname(path.resolve(this.filePath)), { recursive: true });
    this.dirEnsured = true;
  }

  private applyLine(line: string, allowMalformedTail = false): boolean {
    const trimmed = line.trim();
    if (trimmed.length === 0) return true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch (error) {
      if (allowMalformedTail) return false;
      throw error;
    }
    const record = parseFastJournalRecord(parsed);
    if (record === undefined) return !allowMalformedTail;
    const current = this.records.get(record.idempotencyKey);
    this.records.set(record.idempotencyKey, current === undefined ? record : mergeOmegaDurableTaskJournalRecord(current, record));
    return true;
  }

  /** Adds one record to the index the way the file's own lines are added; counts the line it supersedes. */
  private placeUnlocked(record: OmegaDurableTaskJournalRecord): OmegaDurableTaskJournalRecord {
    const current = this.records.get(record.idempotencyKey);
    const next = mergeOmegaDurableTaskJournalRecord(current, record);
    this.records.set(next.idempotencyKey, next);
    if (current !== undefined) this.deadLinesSinceCompact += 1;
    return next;
  }

  private needsRewrite(): boolean {
    return this.legacyFormat || this.hasTornTail || this.hasBadLine;
  }

  /**
   * Applies the lines in `bytes`, which start at `offset` of the file. `lastSize` moves past whole lines only. What follows the
   * last newline may be a line another process is still writing, so it stays unread: the next sync reads it again, finished.
   */
  private applyBytes(bytes: Buffer, offset: number): void {
    const wholeEnd = bytes.lastIndexOf(0x0a) + 1;
    for (const line of bytes.subarray(0, wholeEnd).toString("utf8").split("\n")) {
      if (!this.applyLine(line, true)) this.hasBadLine = true;
    }
    this.lastSize = offset + wholeEnd;
    const tail = bytes.subarray(wholeEnd).toString("utf8");
    this.hasTornTail = tail.trim().length > 0;
    // A record that only lacks its newline counts; reading it again changes nothing.
    this.applyLine(tail, true);
  }

  private forgetFile(): void {
    this.records.clear();
    this.legacyFormat = false;
    this.hasTornTail = false;
    this.hasBadLine = false;
    this.lastIno = undefined;
    this.lastSize = 0;
  }

  /** Brings the index up to the file. `get` and `list` call this without the file lock, so a save may be half written. */
  private async syncUnlocked(): Promise<void> {
    if (this.loaded && this.lastIno !== undefined) {
      const seen = await stat(this.filePath).catch(ignoreMissingFile);
      if (seen !== undefined && seen.ino === this.lastIno && seen.size === this.lastSize) {
        this.hasTornTail = false;
        return;
      }
      const file = seen === undefined ? undefined : await open(this.filePath, "r").catch(ignoreMissingFile);
      try {
        // The size and the bytes come from one open file, so a rewrite in between cannot mix two of them.
        const st = await file?.stat();
        if (file !== undefined && st !== undefined && !this.legacyFormat && st.ino === this.lastIno && st.size > this.lastSize) {
          const bytes = Buffer.allocUnsafe(st.size - this.lastSize);
          const { bytesRead } = await file.read(bytes, 0, bytes.length, this.lastSize);
          this.applyBytes(bytes.subarray(0, bytesRead), this.lastSize);
          // A bad line can mean another file: a rewrite can be given the old inode number again. Read it all then.
          if (!this.hasBadLine) return;
        }
      } finally {
        await file?.close();
      }
    }
    await this.loadUnlocked();
  }

  /**
   * Reads the whole file again (the first load, and a file another process rewrote). Every rewrite calls it first, under the file
   * lock, so what this instance misread or missed earlier can never remove a step another process saved.
   */
  private async loadUnlocked(): Promise<void> {
    this.loaded = false; // until the read is complete, so a failed one is tried again
    const file = await open(this.filePath, "r").catch(ignoreMissingFile);
    this.forgetFile();
    if (file === undefined) {
      this.loaded = true;
      return;
    }

    let ino: number;
    let bytes: Buffer;
    try {
      ino = (await file.stat()).ino;
      bytes = await file.readFile();
    } finally {
      await file.close();
    }
    const content = bytes.toString("utf8");
    const trimmed = content.trim();

    if (holdsJournalLines(trimmed)) {
      this.applyBytes(bytes, 0);
    } else {
      let raw: unknown;
      try {
        raw = JSON.parse(content) as unknown;
      } catch (error) {
        if (error instanceof SyntaxError && trimmed.startsWith("{") && !trimmed.includes("\n")) {
          this.hasTornTail = true; // only part of a first line: `loaded` stays false, so the next sync reads the file again
          return;
        }
        throw error;
      }
      const source = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(ownField(raw, "records"))
          ? (ownField(raw, "records") as unknown[])
          : [];
      for (const item of source) {
        if (!isOmegaDurableTaskJournalRecordLike(item)) continue;
        const record = normalizeOmegaDurableTaskJournalRecord(item);
        const current = this.records.get(record.idempotencyKey);
        this.records.set(record.idempotencyKey, mergeOmegaDurableTaskJournalRecord(current, record));
      }
      this.legacyFormat = true;
      this.lastSize = bytes.length;
    }

    this.loaded = true;
    this.lastIno = ino;
  }

  private async appendUnlocked(record: OmegaDurableTaskJournalRecord): Promise<void> {
    await this.ensureDirUnlocked();
    const line = `${JSON.stringify(omegaDurableTaskJournalRecordToJson(record))}\n`;
    await appendFile(this.filePath, line, "utf8");
    if (this.lastIno === undefined) {
      const st = await stat(this.filePath);
      this.lastIno = st.ino;
      this.lastSize = st.size;
    } else {
      this.lastSize += Buffer.byteLength(line, "utf8");
    }
    this.loaded = true;
  }

  private async compactUnlocked(): Promise<void> {
    const resolvedPath = path.resolve(this.filePath);
    await this.ensureDirUnlocked();
    const tmpPath = `${resolvedPath}.${process.pid}.${randomUUID()}.tmp`;
    const sorted = sortedOmegaDurableTaskJournalRecords(Array.from(this.records.values()));
    const lines = sorted.map((r) => JSON.stringify(omegaDurableTaskJournalRecordToJson(r))).join("\n");
    const payload = lines.length > 0 ? `${lines}\n` : "";
    await writeFile(tmpPath, payload, "utf8");
    await rename(tmpPath, resolvedPath);
    const st = await stat(resolvedPath);
    this.lastIno = st.ino;
    this.lastSize = st.size;
    this.legacyFormat = false;
    this.hasTornTail = false;
    this.hasBadLine = false;
    this.loaded = true;
    this.deadLinesSinceCompact = 0;
  }

  /**
   * Drops the oldest records of completed epochs (every step `succeeded` or `compensated`) older than the minimum age
   * until three quarters of the cap remain; epochs with any `started` or `failed` step are kept intact.
   */
  private evictExcessTerminalUnlocked(): number {
    const epochKey = (record: OmegaDurableTaskJournalRecord): string =>
      `${JSON.stringify(record.taskId)}\0${JSON.stringify(record.epochId)}`;
    const incompleteEpochs = new Set<string>();
    for (const record of this.records.values()) {
      if (record.status !== "succeeded" && record.status !== "compensated") {
        incompleteEpochs.add(epochKey(record));
      }
    }
    const eligible: OmegaDurableTaskJournalRecord[] = [];
    let completedCount = 0;
    const cutoff = Date.now() - this.minTerminalRecordAgeMs;
    for (const record of this.records.values()) {
      if (record.status !== "succeeded" && record.status !== "compensated") continue;
      if (incompleteEpochs.has(epochKey(record))) continue;
      completedCount += 1;
      const updated = Date.parse(record.updatedAt);
      if (Number.isFinite(updated) && updated <= cutoff) eligible.push(record);
    }
    const quarterCap = Math.max(1, Math.floor(this.maxTerminalRecords / 4));
    if (completedCount <= this.maxTerminalRecords) { this.nextEvictionCheckSize = this.records.size + (this.maxTerminalRecords + 1 - completedCount); return 0; }
    if (eligible.length === 0) { this.nextEvictionCheckSize = this.records.size + quarterCap; return 0; }
    eligible.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.idempotencyKey.localeCompare(b.idempotencyKey));
    const toRemove = Math.min(eligible.length, completedCount - Math.max(1, Math.floor(this.maxTerminalRecords * 0.75)));
    for (let index = 0; index < toRemove; index += 1) this.records.delete(eligible[index]!.idempotencyKey);
    const remaining = completedCount - toRemove;
    this.nextEvictionCheckSize = this.records.size + (remaining <= this.maxTerminalRecords ? this.maxTerminalRecords + 1 - remaining : quarterCap); return toRemove;
  }
}

export function createOmegaDurableTaskJournalRecord(
  input: OmegaDurableTaskJournalRecordInput
): OmegaDurableTaskJournalRecord {
  const inputField = ownField(input, "input"), metadataField = ownField(input, "metadata"), resultField = ownField(input, "result");
  const at = optionalText(ownField(input, "updatedAt")) ?? optionalText(ownField(input, "createdAt")) ?? nowIso();
  const createdAt = optionalText(ownField(input, "createdAt")) ?? at;
  const normalizedInput = inputField !== undefined ? cleanObject(inputField) : undefined;
  const rollbackRefs = normalizeRollbackRefs(ownField(input, "rollbackRefs"));
  const metadata = metadataField !== undefined ? cleanObject<JsonObject>(metadataField) : undefined;
  const identityShape = durableTaskJournalIdentityShape({
    taskId: requiredText(input.taskId, "taskId"),
    epochId: requiredText(input.epochId, "epochId"),
    stepId: requiredText(input.stepId, "stepId"),
    idempotencyKey: requiredText(input.idempotencyKey, "idempotencyKey"),
    stepKind: normalizeStepKind(input.stepKind),
    ...(normalizedInput !== undefined ? { input: normalizedInput } : {})
  });
  const identityFingerprint = stableFingerprint(identityShape);
  const shape = cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL,
    ...identityShape,
    status: normalizeJournalStatus(input.status),
    result: resultField !== undefined ? cleanObject(resultField) : undefined,
    error: optionalText(ownField(input, "error")),
    rollbackRefs,
    metadata
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject<OmegaDurableTaskJournalRecord>({
    ...(shape as unknown as OmegaDurableTaskJournalRecordInput),
    protocol: OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL,
    recordId: optionalText(ownField(input, "recordId")) ?? `dtjr-${identityFingerprint.slice(0, 16)}`,
    identityFingerprint,
    fingerprint,
    createdAt,
    updatedAt: at
  });
}

export function omegaDurableTaskJournalRecordToJson(
  record: OmegaDurableTaskJournalRecord
): OmegaDurableTaskJournalRecord {
  return cleanObject<OmegaDurableTaskJournalRecord>({
    protocol: OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL,
    recordId: record.recordId,
    taskId: record.taskId,
    epochId: record.epochId,
    stepId: record.stepId,
    idempotencyKey: record.idempotencyKey,
    stepKind: record.stepKind,
    status: record.status,
    input: ownField(record, "input"),
    result: ownField(record, "result"),
    error: ownField(record, "error"),
    rollbackRefs: ownField(record, "rollbackRefs"),
    metadata: ownField(record, "metadata"),
    identityFingerprint: record.identityFingerprint,
    fingerprint: record.fingerprint,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  });
}

export function filterOmegaDurableTaskJournalRecords(
  records: readonly OmegaDurableTaskJournalRecord[],
  filter: OmegaDurableTaskJournalFilter = {}
): OmegaDurableTaskJournalRecord[] {
  const filtered = sortedOmegaDurableTaskJournalRecords(records).filter((record) => {
    if (ownField(filter, "taskId") !== undefined && record.taskId !== ownField(filter, "taskId")) return false;
    if (ownField(filter, "epochId") !== undefined && record.epochId !== ownField(filter, "epochId")) return false;
    if (ownField(filter, "stepId") !== undefined && record.stepId !== ownField(filter, "stepId")) return false;
    if (ownField(filter, "idempotencyKey") !== undefined && record.idempotencyKey !== ownField(filter, "idempotencyKey")) return false;
    if (ownField(filter, "stepKind") !== undefined && record.stepKind !== ownField(filter, "stepKind")) return false;
    if (ownField(filter, "status") !== undefined && record.status !== ownField(filter, "status")) return false;
    return true;
  });
  if (ownField(filter, "limit") === undefined) return filtered;
  const limit = Math.max(0, Math.floor(ownField(filter, "limit")!));
  return limit === 0 ? [] : filtered.slice(-limit);
}

export function isOmegaDurableTaskJournalRecord(value: unknown): value is OmegaDurableTaskJournalRecord {
  return isOmegaDurableTaskJournalRecordLike(value)
    && value.protocol === OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL
    && typeof value.identityFingerprint === "string"
    && typeof value.fingerprint === "string";
}

export function normalizeOmegaDurableTaskJournalRecord(
  input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord
): OmegaDurableTaskJournalRecord {
  const record = createOmegaDurableTaskJournalRecord(input);
  if (isOmegaDurableTaskJournalRecord(input)) {
    if (input.identityFingerprint !== record.identityFingerprint) {
      throw new Error(
        `Omega durable-task journal record identity fingerprint mismatch for ${input.idempotencyKey}: expected ${record.identityFingerprint}, received ${input.identityFingerprint}.`
      );
    }
    if (input.fingerprint !== record.fingerprint) {
      throw new Error(
        `Omega durable-task journal record fingerprint mismatch for ${input.idempotencyKey}: expected ${record.fingerprint}, received ${input.fingerprint}.`
      );
    }
  }
  return omegaDurableTaskJournalRecordToJson(record);
}

export function mergeOmegaDurableTaskJournalRecord(
  current: OmegaDurableTaskJournalRecord | undefined,
  next: OmegaDurableTaskJournalRecord
): OmegaDurableTaskJournalRecord {
  if (current === undefined) {
    return next;
  }
  if (current.identityFingerprint !== next.identityFingerprint) {
    throw new Error(
      `Omega durable-task journal identity conflict for ${next.idempotencyKey}: existing identity ${current.identityFingerprint} differs from ${next.identityFingerprint}.`
    );
  }
  if (current.fingerprint === next.fingerprint) {
    return current;
  }
  const retryingPreExecutionMediaDenial =
    current.status === "failed" &&
    (current.metadata?.providerToolResultMediaDenied === true || isSuspendedToolCall(current.metadata)) &&
    next.status === "started";
  // A workflow tool step's pause (workflow-tool-node-journal.ts) is claimed again by compare-and-swap on its claim id: the
  // new claim names the claim it read, so a blind or stale re-claim, or a second concurrent one, is refused. The journal
  // stores in this tree (in-memory, file, SQLite and the run journal) merge inside their own lock or transaction, so the
  // swap is atomic in each.
  const reclaimingToolNodePause = current.status === "failed" && next.status === "started" && current.metadata?.workflowToolNodePause === true;
  if (reclaimingToolNodePause) {
    const read = next.metadata?.journalReclaimOf;
    if (typeof read !== "string" || read !== current.metadata?.journalClaimId) {
      throw new Error(
        `Omega durable-task journal transition conflict for ${next.idempotencyKey}: a paused step is claimed again only by the claim it read.`
      );
    }
  }
  if (retryingPreExecutionMediaDenial && typeof current.metadata?.journalClaimId === "string" &&
      next.metadata !== undefined && Object.hasOwn(next.metadata, "journalReclaimOf") &&
      next.metadata.journalReclaimOf !== current.metadata.journalClaimId) {
    throw new Error(
      `Omega durable-task journal transition conflict for ${next.idempotencyKey}: reclaim claim does not match current journalClaimId.`
    );
  }
  const reclaimingJournalClaim =
    current.status === "started" &&
    next.status === "started" &&
    typeof current.metadata?.journalClaimId === "string" &&
    typeof next.metadata?.journalReclaimOf === "string" &&
    next.metadata.journalReclaimOf === current.metadata.journalClaimId;
  if (isLegalJournalTransition(current.status, next.status) || retryingPreExecutionMediaDenial || isStepClaimTakeover(current, next) || reclaimingToolNodePause || reclaimingJournalClaim) {
    return {
      ...next,
      recordId: current.recordId,
      createdAt: current.createdAt
    };
  }
  throw new Error(
    `Omega durable-task journal transition conflict for ${next.idempotencyKey}: cannot replace ${current.status} with ${next.status}.`
  );
}

function sortedOmegaDurableTaskJournalRecords(
  records: readonly OmegaDurableTaskJournalRecord[]
): OmegaDurableTaskJournalRecord[] {
  return [...records].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt)
    || a.taskId.localeCompare(b.taskId)
    || a.epochId.localeCompare(b.epochId)
    || a.stepId.localeCompare(b.stepId)
    || a.idempotencyKey.localeCompare(b.idempotencyKey)
  );
}

/**
 * A `started` record may be replaced by another `started` record only when the new record carries a claim that
 * names the claim it takes over (or the current record has no claim and the new one names none). Two drivers that
 * read the same record then cannot both take it: the second names a claim that is no longer the current one.
 */
function isStepClaimTakeover(current: OmegaDurableTaskJournalRecord, next: OmegaDurableTaskJournalRecord): boolean {
  if (current.status !== "started" || next.status !== "started") return false;
  const nextClaim = omegaDurableTaskStepClaimOf(next.metadata);
  if (nextClaim === undefined) return false;
  const currentClaim = omegaDurableTaskStepClaimOf(current.metadata);
  if (currentClaim !== undefined) {
    return nextClaim.takesOver === currentClaim.id;
  }
  // If the current started record already holds a driver journalClaimId (e.g. a resumed call),
  // a claim naming nothing (`takesOver === undefined`) cannot overwrite it unless it explicitly
  // matches `journalReclaimOf` against the record it read.
  const currentJournalClaimId =
    current.metadata !== undefined && Object.hasOwn(current.metadata, "journalClaimId")
      ? current.metadata.journalClaimId
      : undefined;
  if (typeof currentJournalClaimId === "string") {
    const reclaimOf =
      next.metadata !== undefined && Object.hasOwn(next.metadata, "journalReclaimOf")
        ? next.metadata.journalReclaimOf
        : undefined;
    return typeof reclaimOf === "string" && reclaimOf === currentJournalClaimId;
  }
  return nextClaim.takesOver === undefined;
}

/** A call that paused the run with a ToolSuspension (tool-suspension.ts): its resumed run may claim the step again. */
export function isSuspendedToolCall(metadata: JsonObject | undefined): boolean {
  const state = metadata !== undefined && Object.hasOwn(metadata, "toolSuspension") ? metadata.toolSuspension : undefined;
  return typeof state === "object" && state !== null && !Array.isArray(state);
}

function isLegalJournalTransition(
  current: OmegaDurableTaskJournalStatus,
  next: OmegaDurableTaskJournalStatus
): boolean {
  if (current === "started" && (next === "succeeded" || next === "failed")) return true;
  if (current === "succeeded" && next === "compensated") return true;
  return false;
}

function durableTaskJournalIdentityShape(input: {
  readonly taskId: string;
  readonly epochId: string;
  readonly stepId: string;
  readonly idempotencyKey: string;
  readonly stepKind: OmegaDurableTaskStepKind;
  readonly input?: JsonValue;
}): JsonObject {
  return cleanObject<JsonObject>({
    taskId: input.taskId,
    epochId: input.epochId,
    stepId: input.stepId,
    idempotencyKey: input.idempotencyKey,
    stepKind: input.stepKind,
    input: input.input
  });
}

function normalizeRollbackRefs(
  refs: OmegaDurableTaskJournalRollbackRefs | undefined
): OmegaDurableTaskJournalRollbackRefs | undefined {
  if (refs === undefined) return undefined;
  return cleanObject<OmegaDurableTaskJournalRollbackRefs>({
    rollbackBundleId: optionalText(ownField(refs, "rollbackBundleId")),
    rollbackSnapshotId: optionalText(ownField(refs, "rollbackSnapshotId")),
    memoryRecordIds: ownField(refs, "memoryRecordIds") !== undefined ? uniqueStrings(ownField(refs, "memoryRecordIds")!) : undefined
  });
}

function isOmegaDurableTaskJournalRecordLike(value: unknown): value is OmegaDurableTaskJournalRecord {
  return isJsonObject(value)
    && value.protocol === OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL
    && typeof value.recordId === "string"
    && typeof value.taskId === "string"
    && typeof value.epochId === "string"
    && typeof value.stepId === "string"
    && typeof value.idempotencyKey === "string"
    && isStepKind(value.stepKind)
    && isJournalStatus(value.status)
    && typeof value.createdAt === "string"
    && typeof value.updatedAt === "string"
    && (ownField(value, "input") === undefined || isJsonValue(ownField(value, "input")))
    && (ownField(value, "result") === undefined || isJsonValue(ownField(value, "result")))
    && (ownField(value, "error") === undefined || typeof ownField(value, "error") === "string")
    && (ownField(value, "rollbackRefs") === undefined || isRollbackRefs(ownField(value, "rollbackRefs")))
    && (ownField(value, "metadata") === undefined || isJsonObject(ownField(value, "metadata")));
}

function isRollbackRefs(value: unknown): value is OmegaDurableTaskJournalRollbackRefs {
  return isJsonObject(value)
    && (ownField(value, "rollbackBundleId") === undefined || typeof ownField(value, "rollbackBundleId") === "string")
    && (ownField(value, "rollbackSnapshotId") === undefined || typeof ownField(value, "rollbackSnapshotId") === "string")
    && (ownField(value, "memoryRecordIds") === undefined || (Array.isArray(ownField(value, "memoryRecordIds")) && (ownField(value, "memoryRecordIds") as unknown[]).every((id) => typeof id === "string")));
}

function normalizeStepKind(kind: OmegaDurableTaskStepKind): OmegaDurableTaskStepKind {
  if (!isStepKind(kind)) {
    throw new Error(`Omega durable-task journal requires a valid stepKind.`);
  }
  return kind;
}

function normalizeJournalStatus(status: OmegaDurableTaskJournalStatus): OmegaDurableTaskJournalStatus {
  if (!isJournalStatus(status)) {
    throw new Error(`Omega durable-task journal requires a valid status.`);
  }
  return status;
}

function isStepKind(value: unknown): value is OmegaDurableTaskStepKind {
  return value === "compute" || value === "activity" || value === "memory_write";
}

function isJournalStatus(value: unknown): value is OmegaDurableTaskJournalStatus {
  return value === "started" || value === "succeeded" || value === "failed" || value === "compensated";
}

function requiredText(value: string, field: string): string {
  const trimmed = optionalText(value);
  if (trimmed === undefined) {
    throw new Error(`Omega durable-task journal requires a non-empty ${field}.`);
  }
  return trimmed;
}

function optionalText(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))).sort();
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, cleanObject(item)])
  ) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return Number.isFinite(value as number) || typeof value !== "number";
  }
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isJsonObject(value) && Object.values(value).every(isJsonValue);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ignoreMissingFile(error: unknown): undefined {
  if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  throw error;
}

/** Tells JSONL (or an empty file) from a legacy v1 JSON file (`{ version: 1, records: [...] }` or `[...]`). */
function holdsJournalLines(trimmed: string): boolean {
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith("[")) return false;
  try {
    const first = JSON.parse(trimmed.split("\n", 1)[0]!) as unknown;
    return isJsonObject(first)
      && !Array.isArray(ownField(first, "records"))
      && ownField(first, "protocol") === OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL;
  } catch {
    // Multi-line legacy pretty-printed JSON starts with "{" alone on line 1
    return false;
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "./own-fields.js";
