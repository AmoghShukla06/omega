/**
 * W2-10 — chat session store v2: one file per session record + a derived index + the shared
 * cross-process advisory lock. One concern: durable persistence of chat `DurableRunRecord`s with
 * per-session IO cost O(session), not O(store) — the legacy store was ONE JSON array
 * (`chat-sessions.json`, observed at 185MB) re-written whole on every turn checkpoint. V2 keeps
 * the exact `DurableRunStore` contract (so the fix-pass rebind semantics — `/new`/`/clear` rebind
 * and per-record alias redirects in `session-switch.ts`, keyed by THIS store instance — behave
 * identically) and changes only the layout: `<store>.v2/records/<record-id>.json` (one durable
 * record per file), `<store>.v2/transcripts/<record-id>/<generation>-<segment>.json` (append-only
 * transcript chunks), `<store>.v2/index.json` (derived summary index, always rebuildable from
 * records/), `<store>.v2/migration.json` (one-shot legacy-migration receipt).
 * Fix-pass durability conventions: atomic 0600 tmp+rename writes; corrupt files quarantined to
 * `*.corrupt-<ts>` (kept, never deleted); a corrupt index rebuilds from the record files with a
 * printed proof line. Legacy migration runs on first load, idempotent (skip-existing by record id
 * — never clobbers newer v2 state) and crash-safe (receipt LAST); the legacy file is never touched.
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  checkpointDurableRunRecord,
  createDurableRunRecord,
  isDurableRunRecord,
  patchDurableRunRecord,
  withFileStoreLock,
  renameWithRetry,
  type DurableRunCheckpoint,
  type DurableRunCreate,
  type DurableRunPatch,
  type DurableRunRecord,
  type DurableRunStatus,
  type DurableRunStore,
  type JsonObject,
  type JsonValue
} from "@omega/core";
import { ensureOmegaDirGitignoreFor } from "./omega-dir-gitignore.js";
import { assertHeldSecretAdmission, knownSecretValues, stringifyRedacted } from "../connect/known-secret-values.js";

export const CHAT_SESSION_INDEX_PROTOCOL = "omega-chat-session-index/v1" as const;
export const CHAT_SESSION_MIGRATION_PROTOCOL = "omega-chat-session-store-migration/v1" as const;
export const CHAT_TRANSCRIPT_SEGMENTS_PROTOCOL = "omega-chat-transcript-segments/v1" as const;
export const CHAT_TRANSCRIPT_SEGMENTS_METADATA_KEY = "chatTranscriptSegments" as const;
const STORE_NAME = "chat session store v2";

/** Optional store capability used to append a transcript tail without rewriting the session record. */
export interface ChatTranscriptAppendStore {
  appendTranscript(id: string, transcript: readonly JsonValue[], metadata?: JsonObject): Promise<DurableRunRecord>;
}

interface ChatTranscriptSegmentState {
  readonly protocol: typeof CHAT_TRANSCRIPT_SEGMENTS_PROTOCOL;
  readonly generation: number;
  readonly nextSegment: number;
  readonly messageCount: number;
}

interface ChatTranscriptSegmentFile {
  readonly protocol: typeof CHAT_TRANSCRIPT_SEGMENTS_PROTOCOL;
  readonly generation: number;
  readonly segment: number;
  readonly messages: readonly JsonValue[];
}

/** One derived index row per persisted record — identity summaries only, never transcript content. */
export interface ChatSessionIndexEntry {
  readonly id: string;
  /** Actual file name inside `records/` (normally `chatSessionRecordFileName(id)`). */
  readonly file: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** `metadata.chatSessionId` — the chat identity `--session <id>` stamps (session-controls contract). */
  readonly chatSessionId?: string;
  readonly projectId?: string;
}

interface ChatSessionIndexFile {
  readonly protocol: typeof CHAT_SESSION_INDEX_PROTOCOL;
  readonly updatedAt: string;
  readonly entries: readonly ChatSessionIndexEntry[];
}

/** Capability probe (used by session-controls): resolve a chat session id in O(session), not O(store). */
export interface ChatSessionRecordLookup {
  findBySessionId(sessionId: string): Promise<DurableRunRecord | undefined>;
}

export interface ChatSessionStoreV2Options {
  /** Receives one-line proof notices (migration, corrupt-index rebuild, quarantines). Default: stderr. */
  readonly notify?: (line: string) => void;
}

/** The v2 root directory (`<store minus .json>.v2`) derived from the configured legacy store path. */
export function chatSessionStoreV2Root(storePath: string): string {
  const resolved = path.resolve(storePath);
  return resolved.endsWith(".json") ? `${resolved.slice(0, -".json".length)}.v2` : `${resolved}.v2`;
}

/** Deterministic record-id → file name mapping (collision-proofed with a hash suffix when sanitized). */
export function chatSessionRecordFileName(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]+/g, "-");
  return safe === id ? `${safe}.json` : `${safe}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}.json`;
}

/** Directory containing append-only transcript chunks for one durable record. */
export function chatSessionTranscriptSegmentsDir(root: string, id: string): string {
  return path.join(root, "transcripts", chatSessionRecordFileName(id).slice(0, -".json".length));
}

/** Derive the index row for a record (mirrors session-controls' metadata key contract). */
export function chatSessionIndexEntry(record: DurableRunRecord): ChatSessionIndexEntry {
  const meta: JsonObject = record.metadata ?? {};
  const chatSessionId = typeof meta["chatSessionId"] === "string" ? meta["chatSessionId"] : undefined;
  const projectId = typeof meta["projectId"] === "string" ? meta["projectId"] : undefined;
  return {
    id: record.id,
    file: chatSessionRecordFileName(record.id),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(chatSessionId !== undefined ? { chatSessionId } : {}),
    ...(projectId !== undefined ? { projectId } : {})
  };
}

export class ChatSessionStoreV2 implements DurableRunStore, ChatSessionRecordLookup, ChatTranscriptAppendStore {
  private readonly legacyPath: string;
  private readonly root: string;
  private readonly recordsDir: string;
  private readonly transcriptsDir: string;
  private readonly indexPath: string;
  private readonly migrationPath: string;
  private readonly notify: (line: string) => void;
  private ready = false;
  /** Retain earlier values and include credentials resolved after this store opened. */
  private secretValues: Promise<string[]> | undefined;

  constructor(storePath: string, options: ChatSessionStoreV2Options = {}) {
    this.legacyPath = path.resolve(storePath);
    this.root = chatSessionStoreV2Root(storePath);
    this.recordsDir = path.join(this.root, "records");
    this.transcriptsDir = path.join(this.root, "transcripts");
    this.indexPath = path.join(this.root, "index.json");
    this.migrationPath = path.join(this.root, "migration.json");
    this.notify = options.notify ?? ((line) => { process.stderr.write(`${line}\n`); });
  }

  async create(run: DurableRunCreate): Promise<DurableRunRecord> {
    await this.ensureReady();
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const record = createDurableRunRecord(run);
      await this.writeRecordLocked(record);
      return record;
    });
  }

  /** O(1) record lookup: the file name is derived from the id; transcript chunks are hydrated separately. */
  async get(id: string): Promise<DurableRunRecord | undefined> {
    await this.ensureReady();
    return this.readRecordFile(chatSessionRecordFileName(id), true);
  }

  /** O(store) by contract (returns full records) — reads record files directly, never trusts the index. */
  async list(status?: DurableRunStatus): Promise<DurableRunRecord[]> {
    await this.ensureReady();
    const records: DurableRunRecord[] = [];
    for (const file of await this.listRecordFiles()) {
      const record = await this.readRecordFile(file, true);
      if (record !== undefined && (!status || record.status === status)) {
        records.push(record);
      }
    }
    return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Append the transcript tail to a small per-session chunk and keep only the cursor in the record.
   * A shorter history (normally `/compact`) starts a new generation; ordinary turns never rewrite
   * the already persisted transcript.
   */
  async appendTranscript(
    id: string,
    transcript: readonly JsonValue[],
    metadata?: JsonObject
  ): Promise<DurableRunRecord> {
    await this.ensureReady();
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const current = await this.requireRecordLocked(id);
      const currentMetadata = current.metadata ?? {};
      const previous = parseTranscriptSegmentState(currentMetadata[CHAT_TRANSCRIPT_SEGMENTS_METADATA_KEY]);
      const reset = previous !== undefined && transcript.length < previous.messageCount;
      const generation = previous === undefined ? 1 : reset ? previous.generation + 1 : previous.generation;
      const nextSegment = previous === undefined || reset ? 0 : previous.nextSegment;
      const chunk = previous === undefined || reset
        ? transcript
        : transcript.slice(previous.messageCount);
      let writtenNextSegment = nextSegment;
      if (chunk.length > 0) {
        const segmentDir = chatSessionTranscriptSegmentsDir(this.root, id);
        await mkdir(segmentDir, { recursive: true, mode: 0o700 });
        await chmod(segmentDir, 0o700).catch(() => undefined);
        await this.writeJsonAtomic(path.join(segmentDir, transcriptSegmentFileName(generation, nextSegment)), {
          protocol: CHAT_TRANSCRIPT_SEGMENTS_PROTOCOL,
          generation,
          segment: nextSegment,
          messages: chunk
        } satisfies ChatTranscriptSegmentFile);
        writtenNextSegment += 1;
      }

      const nextState: ChatTranscriptSegmentState = {
        protocol: CHAT_TRANSCRIPT_SEGMENTS_PROTOCOL,
        generation,
        nextSegment: writtenNextSegment,
        messageCount: transcript.length
      };
      const nextMetadata: JsonObject = {
        ...currentMetadata,
        ...(metadata ?? {}),
        [CHAT_TRANSCRIPT_SEGMENTS_METADATA_KEY]: nextState as unknown as JsonValue
      };
      delete nextMetadata["transcript"];
      const metadataChanged = metadata !== undefined && Object.keys(metadata).length > 0;
      const needsRecordWrite = previous === undefined || reset || chunk.length > 0 || metadataChanged;
      if (!needsRecordWrite) {
        return this.hydrateTranscript(current);
      }
      const updated = {
        ...patchDurableRunRecord(current, { metadata: nextMetadata }),
        metadata: nextMetadata
      };
      await this.writeRecordLocked(updated);
      // Return the compatibility-shaped record, including the transcript assembled from chunks.
      return this.hydrateTranscript(updated);
    });
  }

  async update(id: string, patch: DurableRunPatch): Promise<DurableRunRecord> {
    return this.mutateRecord(id, (current) => patchDurableRunRecord(current, patch));
  }

  async checkpoint(id: string, checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">): Promise<DurableRunRecord> {
    return this.mutateRecord(id, (current) => checkpointDurableRunRecord(current, checkpoint));
  }

  /**
   * O(session): index lookup → one record file read; the newest record wins when several carry the
   * same chat session id (the legacy list-scan's ordering). A miss reconciles the index against the
   * record files once and retries, so a stale index can never fork a session identity.
   */
  async findBySessionId(sessionId: string): Promise<DurableRunRecord | undefined> {
    await this.ensureReady();
    const found = await this.lookupBySessionId(sessionId);
    if (found !== undefined) {
      return found;
    }
    await withFileStoreLock(this.indexPath, STORE_NAME, () => this.reconcileIndexLocked());
    return this.lookupBySessionId(sessionId);
  }

  private async mutateRecord(id: string, mutate: (current: DurableRunRecord) => DurableRunRecord): Promise<DurableRunRecord> {
    await this.ensureReady();
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const updated = mutate(await this.requireRecordLocked(id));
      await this.writeRecordLocked(updated);
      return updated;
    });
  }

  private async lookupBySessionId(sessionId: string): Promise<DurableRunRecord | undefined> {
    const read = await this.readIndex();
    if (!read.ok) {
      // Unreadable index → miss; findBySessionId's locked reconcile pass rebuilds it, then retries.
      return undefined;
    }
    const entry = read.index.entries
      .filter((row) => row.chatSessionId === sessionId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    return entry === undefined ? undefined : this.readRecordFile(entry.file, true);
  }

  /** First-load gate: dirs, one-shot legacy migration, and an index that parses (lock held once). */
  private async ensureReady(): Promise<void> {
    if (this.ready) {
      return;
    }
    await withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      await this.ensureDirsLocked();
      await this.migrateLegacyLocked();
      const read = await this.readIndex();
      if (!read.ok) {
        await this.rebuildIndexLocked(read.reason);
      }
    });
    this.ready = true;
  }

  private async ensureDirsLocked(): Promise<void> {
    await mkdir(this.recordsDir, { recursive: true, mode: 0o700 });
    await mkdir(this.transcriptsDir, { recursive: true, mode: 0o700 });
    // mkdir's mode is unreliable (umask/recursive quirks) — tighten explicitly (owner-only transcripts).
    for (const dir of [path.dirname(this.root), this.root, this.recordsDir, this.transcriptsDir]) {
      await chmod(dir, 0o700).catch(() => undefined);
    }
    // Transcripts are the first thing chat writes into `<workspace>/.omega/` (even a launch-and-quit
    // creates this store), so this is where the self-ignoring `.omega/.gitignore` lands.
    ensureOmegaDirGitignoreFor(this.root);
  }

  /**
   * Copy each legacy record to its per-record file unless that file already exists (never clobbers
   * newer v2 state), rebuild the index, write the receipt LAST. Unreadable legacy → reported, kept.
   */
  private async migrateLegacyLocked(): Promise<void> {
    if (await fileExists(this.migrationPath)) {
      return;
    }
    let legacyRecords: DurableRunRecord[] = [];
    let outcome: "legacy_store" | "no_legacy_store" | "legacy_unreadable" = "legacy_store";
    try {
      const parsed = JSON.parse(await readFile(this.legacyPath, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        legacyRecords = parsed.filter(isDurableRunRecord);
      } else {
        outcome = "legacy_unreadable";
      }
    } catch (error) {
      outcome = isMissingFileError(error) ? "no_legacy_store" : "legacy_unreadable";
    }
    let migrated = 0;
    let skipped = 0;
    for (const record of legacyRecords) {
      const file = chatSessionRecordFileName(record.id);
      if (await fileExists(path.join(this.recordsDir, file))) {
        skipped += 1;
        continue;
      }
      await this.writeJsonAtomic(path.join(this.recordsDir, file), record);
      migrated += 1;
    }
    if (migrated > 0) {
      await this.rebuildIndexLocked("missing");
    }
    await this.writeJsonAtomic(this.migrationPath, {
      protocol: CHAT_SESSION_MIGRATION_PROTOCOL,
      migratedAt: new Date().toISOString(),
      source: this.legacyPath,
      outcome, migrated, skipped
    });
    if (outcome === "legacy_unreadable") {
      this.notify(`▲ legacy session store ${path.basename(this.legacyPath)} unreadable — left untouched; starting per-session store empty`);
    } else if (migrated > 0) {
      this.notify(`↺ migrated ${migrated} session record${migrated === 1 ? "" : "s"} from ${path.basename(this.legacyPath)} to the per-session store (original kept)`);
    }
  }

  /** Write one record file atomically, then upsert its index row (lock held by the caller). */
  private async writeRecordLocked(record: DurableRunRecord): Promise<void> {
    if (!this.ready) {
      await this.ensureDirsLocked();
    }
    const file = chatSessionRecordFileName(record.id);
    const targetPath = path.join(this.recordsDir, file);
    try {
      await this.writeJsonAtomic(targetPath, record);
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      await this.ensureDirsLocked();
      await this.writeJsonAtomic(targetPath, record);
    }
    const read = await this.readIndex();
    const index = read.ok ? read.index : await this.rebuildIndexLocked(read.reason);
    const kept = index.entries.filter((row) => row.id !== record.id);
    await this.writeIndexLocked([...kept, { ...chatSessionIndexEntry(record), file }]);
  }

  private async requireRecordLocked(id: string): Promise<DurableRunRecord> {
    const record = await this.readRecordFile(chatSessionRecordFileName(id));
    if (record === undefined) {
      throw new Error(`Durable run not found: ${id}`);
    }
    return record;
  }

  /** Read + validate one record file; a corrupt file is quarantined (kept) and reported, never thrown. */
  private async readRecordFile(file: string, hydrateTranscript = false): Promise<DurableRunRecord | undefined> {
    const filePath = path.join(this.recordsDir, file);
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
      if (isDurableRunRecord(parsed)) {
        return hydrateTranscript ? this.hydrateTranscript(parsed) : parsed;
      }
    } catch (error) {
      if (isMissingFileError(error)) {
        return undefined;
      }
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }
    const quarantined = await quarantineFile(filePath);
    const tail = quarantined !== undefined ? `quarantined to ${path.basename(quarantined)}` : "skipped (quarantine failed)";
    this.notify(`▲ session record ${file} unreadable — ${tail}`);
    return undefined;
  }

  private async hydrateTranscript(record: DurableRunRecord): Promise<DurableRunRecord> {
    const state = parseTranscriptSegmentState(record.metadata?.[CHAT_TRANSCRIPT_SEGMENTS_METADATA_KEY]);
    if (state === undefined) {
      return record;
    }
    const messages = await this.readTranscriptSegments(record.id, state);
    if (messages === undefined) {
      return record;
    }
    return {
      ...record,
      metadata: { ...(record.metadata ?? {}), transcript: [...messages] }
    };
  }

  private async readTranscriptSegments(
    id: string,
    state: ChatTranscriptSegmentState
  ): Promise<readonly JsonValue[] | undefined> {
    const segmentDir = chatSessionTranscriptSegmentsDir(this.root, id);
    let files: string[];
    try {
      files = (await readdir(segmentDir))
        .filter((name) => name.startsWith(`${state.generation}-`) && name.endsWith(".json"))
        .sort();
    } catch (error) {
      if (isMissingFileError(error)) {
        return state.messageCount === 0 ? [] : undefined;
      }
      throw error;
    }
    const messages: JsonValue[] = [];
    for (const file of files) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(path.join(segmentDir, file), "utf8"));
      } catch (error) {
        if (isMissingFileError(error)) continue;
        if (error instanceof SyntaxError) {
          this.notify(`▲ transcript segment ${file} unreadable — skipped`);
          return undefined;
        }
        throw error;
      }
      if (!isTranscriptSegmentFile(parsed, state)) {
        this.notify(`▲ transcript segment ${file} invalid — skipped`);
        return undefined;
      }
      messages.push(...parsed.messages);
      if (messages.length >= state.messageCount) {
        break;
      }
    }
    if (messages.length < state.messageCount) {
      this.notify(`▲ transcript segments for ${id} incomplete — using the available record metadata`);
      return undefined;
    }
    return messages.slice(0, state.messageCount);
  }

  private async listRecordFiles(): Promise<string[]> {
    try {
      return (await readdir(this.recordsDir)).filter((name) => name.endsWith(".json")).sort();
    } catch (error) {
      if (isMissingFileError(error)) {
        return [];
      }
      throw error;
    }
  }

  private async readIndex(): Promise<{ ok: true; index: ChatSessionIndexFile } | { ok: false; reason: "missing" | "corrupt" }> {
    try {
      const parsed = JSON.parse(await readFile(this.indexPath, "utf8")) as unknown;
      return isIndexFile(parsed) ? { ok: true, index: parsed } : { ok: false, reason: "corrupt" };
    } catch (error) {
      return { ok: false, reason: isMissingFileError(error) ? "missing" : "corrupt" };
    }
  }

  /**
   * Rebuild the derived index from the record files (the records are the truth). A CORRUPT index
   * is quarantined and the rebuild prints its proof line; a merely missing one rebuilds silently.
   */
  private async rebuildIndexLocked(reason: "missing" | "corrupt"): Promise<ChatSessionIndexFile> {
    const quarantined = reason === "corrupt" ? await quarantineFile(this.indexPath) : undefined;
    const entries: ChatSessionIndexEntry[] = [];
    for (const file of await this.listRecordFiles()) {
      const record = await this.readRecordFile(file);
      if (record !== undefined) {
        entries.push({ ...chatSessionIndexEntry(record), file });
      }
    }
    await this.ensureDirsLocked();
    const index = await this.writeIndexLocked(entries);
    if (reason === "corrupt") {
      const tail = quarantined !== undefined ? ` — corrupt index quarantined to ${path.basename(quarantined)}` : "";
      this.notify(`↻ session index rebuilt from ${entries.length} record file${entries.length === 1 ? "" : "s"}${tail}`);
    }
    return index;
  }

  /** Cheap stale-index repair: add rows for unindexed record files, drop rows whose file vanished. */
  private async reconcileIndexLocked(): Promise<void> {
    const read = await this.readIndex();
    if (!read.ok) {
      await this.rebuildIndexLocked(read.reason);
      return;
    }
    const files = new Set(await this.listRecordFiles());
    const known = new Set(read.index.entries.map((row) => row.file));
    const kept = read.index.entries.filter((row) => files.has(row.file));
    const added: ChatSessionIndexEntry[] = [];
    for (const file of files) {
      if (!known.has(file)) {
        const record = await this.readRecordFile(file);
        if (record !== undefined) {
          added.push({ ...chatSessionIndexEntry(record), file });
        }
      }
    }
    if (added.length > 0 || kept.length !== read.index.entries.length) {
      await this.writeIndexLocked([...kept, ...added]);
    }
  }

  private async writeIndexLocked(entries: readonly ChatSessionIndexEntry[]): Promise<ChatSessionIndexFile> {
    const index: ChatSessionIndexFile =
      { protocol: CHAT_SESSION_INDEX_PROTOCOL, updatedAt: new Date().toISOString(), entries };
    await this.writeJsonAtomic(this.indexPath, index);
    return index;
  }

  /** Fix-pass write convention: 0600 tmp + rename, never a partial file at the final path. */
  private async writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    // A key typed into a prompt or printed by a tool must not outlive the turn in a plaintext file: each string is
    // masked by shape and by the values of the keys this process holds (env and connect store).
    // Reconnect/rotation can resolve credentials after this store's first write.
    // Keep the old snapshot as well: refreshing must never remove protection.
    this.secretValues = Promise.all([this.secretValues ?? Promise.resolve([]), knownSecretValues()])
      .then(([previous, current]) => [...new Set([...previous, ...current])]);
    const values = await this.secretValues;
    assertHeldSecretAdmission();
    const text = `${stringifyRedacted(value, values, 2)}\n`;
    assertHeldSecretAdmission();
    await writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => undefined);
    try {
      await renameWithRetry(tmpPath, filePath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

function transcriptSegmentFileName(generation: number, segment: number): string {
  return `${generation}-${String(segment).padStart(12, "0")}.json`;
}

function parseTranscriptSegmentState(value: unknown): ChatTranscriptSegmentState | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  return entry.protocol === CHAT_TRANSCRIPT_SEGMENTS_PROTOCOL &&
    isNonNegativeSafeInteger(entry.generation) && entry.generation > 0 &&
    isNonNegativeSafeInteger(entry.nextSegment) &&
    isNonNegativeSafeInteger(entry.messageCount)
    ? {
        protocol: CHAT_TRANSCRIPT_SEGMENTS_PROTOCOL,
        generation: entry.generation,
        nextSegment: entry.nextSegment,
        messageCount: entry.messageCount
      }
    : undefined;
}

function isTranscriptSegmentFile(value: unknown, state: ChatTranscriptSegmentState): value is ChatTranscriptSegmentFile {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return entry.protocol === CHAT_TRANSCRIPT_SEGMENTS_PROTOCOL &&
    entry.generation === state.generation && isNonNegativeSafeInteger(entry.segment) &&
    Array.isArray(entry.messages);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isIndexFile(value: unknown): value is ChatSessionIndexFile {
  const obj = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
  if (obj === undefined || obj.protocol !== CHAT_SESSION_INDEX_PROTOCOL || !Array.isArray(obj.entries)) {
    return false;
  }
  return obj.entries.every((row) => row !== null && typeof row === "object" && !Array.isArray(row) &&
    ["id", "file", "createdAt", "updatedAt"].every((key) => typeof (row as Record<string, unknown>)[key] === "string"));
}

async function quarantineFile(filePath: string): Promise<string | undefined> {
  const target = `${filePath}.corrupt-${Date.now()}`;
  return rename(filePath, target).then(() => target, () => undefined);
}

async function fileExists(filePath: string): Promise<boolean> {
  return stat(filePath).then(() => true, () => false);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
