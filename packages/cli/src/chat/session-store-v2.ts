/**
 * W2-10 — chat session store v2: one file per session record + a derived index + the shared
 * cross-process advisory lock. One concern: durable persistence of chat `DurableRunRecord`s with
 * per-session IO cost O(session), not O(store) — the legacy store was ONE JSON array
 * (`chat-sessions.json`, observed at 185MB) re-written whole on every turn checkpoint. V2 keeps
 * the exact `DurableRunStore` contract (so the fix-pass rebind semantics — `/new`/`/clear` rebind
 * and per-record alias redirects in `session-switch.ts`, keyed by THIS store instance — behave
 * identically) and changes only the layout: `<store>.v2/records/<record-id>.json` (one durable
 * record per file), `<store>.v2/index.json` (derived summary index, always rebuildable from
 * records/), `<store>.v2/migration.json` (one-shot legacy-migration receipt).
 * Fix-pass durability conventions: atomic 0600 tmp+rename writes; corrupt files quarantined to
 * `*.corrupt-<ts>` (kept, never deleted); a corrupt index rebuilds from the record files with a
 * printed proof line. Legacy migration runs on first load, idempotent (skip-existing by record id
 * — never clobbers newer v2 state) and crash-safe (receipt LAST); the legacy file is never touched.
 */
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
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
  type Message
} from "@omega/core";
import { ensureOmegaDirGitignoreFor } from "./omega-dir-gitignore.js";
import { chatSessionFirstMessage } from "./session-first-message.js";
import { countTranscriptTurns, validCompactedTurns } from "./transcript-turns.js";
import { assertHeldSecretAdmission, createRedactionMemo, knownSecretValues, sameSecretValues, stringifyRedacted } from "../connect/known-secret-values.js";
import { ownField } from "../own-fields.js";

export const CHAT_SESSION_INDEX_PROTOCOL = "omega-chat-session-index/v1" as const;
export const CHAT_SESSION_SEARCH_INDEX_PROTOCOL = "omega-chat-session-search-index/v3" as const;
export const CHAT_SESSION_MIGRATION_PROTOCOL = "omega-chat-session-store-migration/v1" as const;
const STORE_NAME = "chat session store v2";

/** One derived index row per persisted record — identity summaries only, never transcript content. */
export interface ChatSessionIndexEntry {
  readonly id: string;
  /** Actual file name inside `records/` (normally `chatSessionRecordFileName(id)`). */
  readonly file: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Content revision used to keep derived indexes incremental and stale-safe. */
  readonly revision: string;
  /** Bytes in the record file, for callers that need list sizing without opening records. */
  readonly size: number;
  /** When the record file was last written, in ms. A row whose size or time differs from the file's is out of date. */
  readonly mtimeMs?: number;
  /** Number of user-visible turns, including turns folded into compact summaries. */
  readonly turns: number;
  /** `metadata.chatSessionId` — the chat identity `--session <id>` stamps (session-controls contract). */
  readonly chatSessionId?: string;
  readonly projectId?: string;
  readonly userId?: string;
  readonly title?: string;
  /** The picker's label: the first question asked, one bounded line; `""` when there is none. */
  readonly firstMessage: string;
}

interface ChatSessionIndexFile {
  readonly protocol: typeof CHAT_SESSION_INDEX_PROTOCOL;
  readonly updatedAt: string;
  readonly entries: readonly ChatSessionIndexEntry[];
}

interface ChatSessionSearchIndexEntry {
  readonly file: string;
  readonly revision: string;
  /** The small number that stands for this record in the gram lists. */
  readonly slot: number;
  readonly chatSessionId?: string;
  readonly projectId?: string;
  readonly userId?: string;
}

/**
 * The inverted text index: each lowercased 3-character gram, as itself, maps to the slots of the
 * records containing it. Grams are not hashed (a 3-character input hides nothing) and are stored once,
 * so the file stays near the size of the text it indexes.
 */
interface ChatSessionSearchIndexFile {
  readonly protocol: typeof CHAT_SESSION_SEARCH_INDEX_PROTOCOL;
  readonly updatedAt: string;
  readonly entries: Readonly<Record<string, ChatSessionSearchIndexEntry>>;
  readonly grams: Readonly<Record<string, readonly number[]>>;
}

export interface ChatSessionSearchCandidates {
  readonly records: readonly DurableRunRecord[];
  readonly sessionsSearched: number;
  /** False means the query used the intentionally safe full-scan fallback. */
  readonly indexed: boolean;
}

/** Capability probe (used by session-controls): resolve a chat session id in O(session), not O(store). */
export interface ChatSessionRecordLookup {
  findBySessionId(sessionId: string): Promise<DurableRunRecord | undefined>;
}

/** Capability probe for list/search surfaces: avoids loading every transcript file. */
export interface ChatSessionIndexLookup {
  listSessionIndexEntries(): Promise<readonly ChatSessionIndexEntry[]>;
  searchCandidates(query: string, projectId?: string, userId?: string): Promise<ChatSessionSearchCandidates>;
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

/** Derive the index row for a record (mirrors session-controls' metadata key contract). */
export function chatSessionIndexEntry(record: DurableRunRecord): Omit<ChatSessionIndexEntry, "size"> & { readonly size?: number } {
  const meta: JsonObject = Object.assign(Object.create(null) as JsonObject, record.metadata ?? {});
  const chatSessionId = typeof meta["chatSessionId"] === "string" ? meta["chatSessionId"] : undefined;
  const projectId = typeof meta["projectId"] === "string" ? meta["projectId"] : undefined;
  const userId = typeof meta["userId"] === "string" && meta["userId"].length > 0 ? meta["userId"] : undefined;
  const title = typeof meta["sessionTitle"] === "string" && meta["sessionTitle"].trim().length > 0
    ? meta["sessionTitle"].trim().slice(0, 120)
    : undefined;
  const turns = countTranscriptTurns(indexedTranscript(record));
  const firstMessage = chatSessionFirstMessage(meta["transcript"]) ?? "";
  return {
    id: record.id,
    file: chatSessionRecordFileName(record.id),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: recordRevision(record),
    turns: turns.live + turns.summarized,
    firstMessage,
    ...(chatSessionId !== undefined ? { chatSessionId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(title !== undefined ? { title } : {})
  } as Omit<ChatSessionIndexEntry, "size"> & { readonly size?: number };
}

/** A folder of the session store is a symbolic link; the message names it relative to the store's parent. */
export class LinkedChatSessionStoreError extends Error {}

/**
 * Throws when a folder of the store at `root` is a symbolic link. A checked-in `.omega` can carry one, and the store would
 * then read, quarantine (rename), chmod and erase files elsewhere: refused before anything is touched.
 */
export async function refuseLinkedChatSessionStore(root: string): Promise<void> {
  for (const dir of [root, path.join(root, "records"), path.join(root, TOOL_OUTPUT_DIRECTORY)]) {
    const linked = await lstat(dir).then((info) => info.isSymbolicLink(), (error: unknown) => {
      if (isMissingFileError(error)) return false;
      throw error;
    });
    // The folder by its name in `.omega` only: an error message reaches crash reports, a local path never should.
    if (linked) throw new LinkedChatSessionStoreError(`chat session store folder ${path.relative(path.dirname(root), dir)} is a symbolic link; refusing to use it. Remove the link to start a fresh store.`);
  }
}

export class ChatSessionStoreV2 implements DurableRunStore, ChatSessionRecordLookup, ChatSessionIndexLookup {
  private readonly legacyPath: string;
  private readonly root: string;
  private readonly recordsDir: string;
  private readonly indexPath: string;
  private readonly searchIndexPath: string;
  private readonly migrationPath: string;
  private readonly notify: (line: string) => void;
  private ready = false;
  /** Retain earlier values and include credentials resolved after this store opened. */
  private secretValues: Promise<string[]> | undefined;
  /** Masked forms kept between writes, so a write scans the new strings, not the whole chat. The index has its own: the two alternate. */
  private readonly recordMemo = createRedactionMemo();
  private readonly indexMemo = createRedactionMemo();
  /** The record file this store wrote last: its masked text and the values it was masked with (see {@link holdsMetadata}). */
  private lastRecordWrite: { readonly filePath: string; readonly text: string; readonly values: readonly string[] } | undefined;

  constructor(storePath: string, options: ChatSessionStoreV2Options = {}) {
    this.legacyPath = path.resolve(storePath);
    this.root = chatSessionStoreV2Root(storePath);
    this.recordsDir = path.join(this.root, "records");
    this.indexPath = path.join(this.root, "index.json");
    this.searchIndexPath = path.join(this.root, "search-index.json");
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

  /** O(1): the file name is derived from the id — no index read, no other records touched. */
  async get(id: string): Promise<DurableRunRecord | undefined> {
    await this.ensureReady();
    return this.readRecordFile(chatSessionRecordFileName(id));
  }

  /** O(store) by contract (returns full records) — reads record files directly, never trusts the index. */
  async list(status?: DurableRunStatus): Promise<DurableRunRecord[]> {
    await this.ensureReady();
    const records: DurableRunRecord[] = [];
    for (const file of await this.listRecordFiles()) {
      const record = await this.readRecordFile(file);
      if (record !== undefined && (!status || record.status === status)) {
        records.push(record);
      }
    }
    return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * List identity and picker fields without opening a transcript record whose row is up to date. The rows are checked
   * against the names, sizes and times of the record files first: a turn writes its record and then the index, so a crash
   * or a full disk between the two leaves an old row, or none for a new session.
   */
  async listSessionIndexEntries(): Promise<readonly ChatSessionIndexEntry[]> {
    await this.ensureReady();
    let read = await this.readIndex();
    if (!read.ok || indexNeedsSummaryFields(read.index?.entries) || indexIsOutOfDate(read.index.entries, await this.statRecordFiles())) {
      await withFileStoreLock(this.indexPath, STORE_NAME, async () => {
        const current = await this.readIndex();
        if (!current.ok || indexNeedsSummaryFields(current.index?.entries)) {
          await this.rebuildIndexLocked("missing");
        } else {
          await this.reconcileIndexLocked();
        }
      });
      read = await this.readIndex();
    }
    return read.ok
      ? read.index.entries.slice().sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      : [];
  }

  /**
   * Return only records whose indexed text can contain a query. Queries shorter than three characters
   * deliberately use the authoritative full scan because an n-gram index cannot safely narrow them.
   */
  async searchCandidates(query: string, projectId?: string, userId?: string): Promise<ChatSessionSearchCandidates> {
    await this.ensureReady();
    const index = await this.listSessionIndexEntries();
    const eligible = index.filter((row) => row.chatSessionId !== undefined &&
      (projectId === undefined || row.projectId === projectId) &&
      sameOptionalUser(Object.hasOwn(row, "userId") ? row.userId : undefined, userId));
    const normalized = query.trim().toLowerCase();
    if (normalized.length < SEARCH_GRAM_LENGTH) {
      return { records: await this.list(), sessionsSearched: eligible.length, indexed: false };
    }
    let search: { ok: true; index: ChatSessionSearchIndexFile } | { ok: false };
    try {
      search = await this.readSearchIndex();
      if (!search.ok || searchIndexNeedsRefresh(search.index, index)) {
        await withFileStoreLock(this.indexPath, STORE_NAME, async () => {
          const current = await this.readIndex();
          if (current.ok) await this.ensureSearchIndexLocked(current.index);
        });
        search = await this.readSearchIndex();
      }
    } catch {
      // An index that cannot be built or written (a full disk, a store past V8's string limit) must
      // never turn a search into "0 sessions searched": the authoritative scan still finds the hits.
      search = { ok: false };
    }
    if (!search.ok) {
      return { records: await this.list(), sessionsSearched: eligible.length, indexed: false };
    }
    const idsBySlot = new Map<number, string>();
    for (const [id, entry] of Object.entries(search.index.entries)) idsBySlot.set(entry.slot, id);
    let candidateSlots: Set<number> | undefined;
    for (const gram of stringGrams(normalized)) {
      const slots = new Set(Object.hasOwn(search.index.grams, gram) ? search.index.grams[gram] : []);
      candidateSlots = candidateSlots === undefined ? slots : intersectSlots(candidateSlots, slots);
      if (candidateSlots.size === 0) break;
    }
    const eligibleIds = new Set(eligible.map((row) => row.id));
    const records: DurableRunRecord[] = [];
    for (const slot of candidateSlots ?? []) {
      const id = idsBySlot.get(slot);
      if (id === undefined || !eligibleIds.has(id)) continue;
      const entry = search.index.entries[id];
      const record = entry === undefined ? undefined : await this.readRecordFile(entry.file);
      if (record !== undefined) records.push(record);
    }
    return { records, sessionsSearched: eligible.length, indexed: true };
  }

  async update(id: string, patch: DurableRunPatch): Promise<DurableRunRecord> {
    return this.mutateRecord(id, (current) => patchDurableRunRecord(current, patch));
  }

  /**
   * Whether a write of `metadata` would change nothing but `updatedAt`: the file on disk is the one this store wrote last,
   * masked with every credential known now, and holds exactly these values. False once another window wrote the record or
   * a credential was learned, because that write masks the whole record again.
   */
  async holdsMetadata(id: string, metadata: JsonObject): Promise<boolean> {
    const filePath = path.join(this.recordsDir, chatSessionRecordFileName(id));
    const last = this.lastRecordWrite;
    if (last === undefined || last.filePath !== filePath || !sameSecretValues(last.values, await this.currentSecretValues())) {
      return false;
    }
    const text = await readFile(filePath, "utf8").catch(() => undefined);
    if (text !== last.text) {
      return false;
    }
    const held = (JSON.parse(text) as DurableRunRecord).metadata ?? {};
    return Object.entries(metadata).every(([key, value]) => isDeepStrictEqual(ownField(held, key), value));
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
    return entry === undefined ? undefined : this.readRecordFile(entry.file);
  }

  /** First-load gate: dirs, one-shot legacy migration, and an index that parses (lock held once). */
  private async ensureReady(): Promise<void> {
    if (this.ready) {
      return;
    }
    await withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      await this.ensureDirsLocked();
      await this.migrateLegacyLocked();
      let read = await this.readIndex();
      if (!read.ok) {
        read = { ok: true, index: await this.rebuildIndexLocked(read.reason) };
      } else if (indexNeedsSummaryFields(read.index.entries)) {
        read = { ok: true, index: await this.rebuildIndexLocked("missing") };
      }
    });
    this.ready = true;
  }

  private async ensureDirsLocked(): Promise<void> {
    await mkdir(this.recordsDir, { recursive: true, mode: 0o700 });
    await refuseLinkedChatSessionStore(this.root);
    // mkdir's mode is unreliable (umask/recursive quirks) — tighten explicitly (owner-only transcripts).
    for (const dir of [path.dirname(this.root), this.root, this.recordsDir]) {
      // Never through a link: chmod would change the folder it points at.
      if (!(await lstat(dir).then((info) => info.isSymbolicLink(), () => true))) await chmod(dir, 0o700).catch(() => undefined);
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
    let written: string;
    try {
      written = await this.writeJsonAtomic(targetPath, record);
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      await this.ensureDirsLocked();
      written = await this.writeJsonAtomic(targetPath, record);
    }
    const read = await this.readIndex();
    const index = read.ok ? read.index : await this.rebuildIndexLocked(read.reason);
    // The row is cut from the masked record on disk: a label cut from the raw one could end inside a key and keep its start.
    const entry = await this.indexEntryForRecord(JSON.parse(written) as DurableRunRecord, file);
    const kept = index.entries.filter((row) => row.id !== entry.id && row.file !== file);
    // The search index is refreshed when a search needs it, so a turn's write stays O(session).
    await this.writeIndexLocked([...kept, entry]);
  }

  private async requireRecordLocked(id: string): Promise<DurableRunRecord> {
    const record = await this.readRecordFile(chatSessionRecordFileName(id));
    if (record === undefined) {
      throw new Error(`Durable run not found: ${id}`);
    }
    return record;
  }

  /**
   * Read + validate one record file; a corrupt file is quarantined (kept) and reported, never thrown. Only a plain
   * record file name inside `records/` is read: a name from the index that leads elsewhere is a miss, never opened.
   */
  private async readRecordFile(file: string): Promise<DurableRunRecord | undefined> {
    if (!isRecordFileName(file)) {
      return undefined;
    }
    const filePath = path.join(this.recordsDir, file);
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
      if (isDurableRunRecord(parsed)) {
        return parsed;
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
        entries.push(await this.indexEntryForRecord(record, file));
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

  /** Cheap stale-index repair: read again the record files that have no up-to-date row, drop rows whose file vanished. */
  private async reconcileIndexLocked(): Promise<void> {
    const read = await this.readIndex();
    if (!read.ok) {
      await this.rebuildIndexLocked(read.reason);
      return;
    }
    const files = await this.statRecordFiles();
    const kept = read.index.entries.filter((row) => rowMatchesFile(row, files.get(row.file)));
    const upToDate = new Set(kept.map((row) => row.file));
    const added: ChatSessionIndexEntry[] = [];
    for (const file of files.keys()) {
      if (!upToDate.has(file)) {
        const record = await this.readRecordFile(file);
        if (record !== undefined) {
          added.push(await this.indexEntryForRecord(record, file));
        }
      }
    }
    if (added.length > 0 || kept.length !== read.index.entries.length) {
      await this.writeIndexLocked([...kept, ...added]);
    }
  }

  /** Size and time of every record file, by name. */
  private async statRecordFiles(): Promise<ReadonlyMap<string, RecordFileStat>> {
    const files = new Map<string, RecordFileStat>();
    await Promise.all((await this.listRecordFiles()).map(async (file) => {
      const info = await stat(path.join(this.recordsDir, file)).catch(() => undefined); // removed since it was listed
      if (info !== undefined) files.set(file, { size: info.size, mtimeMs: info.mtimeMs });
    }));
    return files;
  }

  private async indexEntryForRecord(record: DurableRunRecord, file: string): Promise<ChatSessionIndexEntry> {
    const entry = chatSessionIndexEntry(record);
    const { size, mtimeMs } = await stat(path.join(this.recordsDir, file)).catch(() => ({ size: 0, mtimeMs: 0 }));
    return { ...entry, file, size, mtimeMs };
  }

  private async writeIndexLocked(entries: readonly ChatSessionIndexEntry[]): Promise<ChatSessionIndexFile> {
    const index: ChatSessionIndexFile =
      { protocol: CHAT_SESSION_INDEX_PROTOCOL, updatedAt: new Date().toISOString(), entries };
    await this.writeJsonAtomic(this.indexPath, index);
    return index;
  }

  private async readSearchIndex(): Promise<{ ok: true; index: ChatSessionSearchIndexFile } | { ok: false }> {
    try {
      const parsed = JSON.parse(await readFile(this.searchIndexPath, "utf8")) as unknown;
      return isSearchIndexFile(parsed) ? { ok: true, index: parsed } : { ok: false };
    } catch {
      return { ok: false };
    }
  }

  private async ensureSearchIndexLocked(index: ChatSessionIndexFile): Promise<void> {
    const current = await this.readSearchIndex();
    if (!current.ok || searchIndexNeedsRefresh(current.index, index.entries)) {
      await this.rebuildSearchIndexLocked(index, current.ok ? current.index : undefined);
    }
  }

  /**
   * Rows whose file and revision are unchanged keep their grams; only changed records are read again,
   * and a changed record's old slot is taken out of every gram list first. A removed record (erase,
   * delete) rebuilds the index from the remaining records.
   */
  private async rebuildSearchIndexLocked(
    index: ChatSessionIndexFile,
    previous?: ChatSessionSearchIndexFile
  ): Promise<ChatSessionSearchIndexFile> {
    const expected = new Set(index.entries.map((row) => row.id));
    const base = previous !== undefined && Object.keys(previous.entries).every((id) => expected.has(id)) ? previous : undefined;
    const entries: Record<string, ChatSessionSearchIndexEntry> = { ...(base?.entries ?? {}) };
    const grams: Record<string, number[]> = {};
    for (const [gram, slots] of Object.entries(base?.grams ?? {})) grams[gram] = [...slots];
    let nextSlot = Object.values(entries).reduce((highest, entry) => Math.max(highest, entry.slot + 1), 0);
    const staleSlots = new Set<number>();
    const added: Array<{ readonly slot: number; readonly grams: readonly string[] }> = [];
    for (const row of index.entries) {
      const kept = Object.hasOwn(entries, row.id) ? entries[row.id] : undefined;
      if (kept?.file === row.file && kept.revision === row.revision) continue;
      if (kept !== undefined) staleSlots.add(kept.slot);
      const record = await this.readRecordFile(row.file);
      if (record === undefined) {
        delete entries[row.id];
        continue;
      }
      const slot = kept?.slot ?? nextSlot++;
      entries[row.id] = searchIndexEntry(record, row.file, slot);
      added.push({ slot, grams: searchGrams(record) });
    }
    if (staleSlots.size > 0) {
      for (const [gram, slots] of Object.entries(grams)) {
        const remaining = slots.filter((slot) => !staleSlots.has(slot));
        if (remaining.length > 0) grams[gram] = remaining;
        else delete grams[gram];
      }
    }
    for (const record of added) {
      for (const gram of record.grams) (grams[gram] ??= []).push(record.slot);
    }
    const next: ChatSessionSearchIndexFile = {
      protocol: CHAT_SESSION_SEARCH_INDEX_PROTOCOL,
      updatedAt: new Date().toISOString(),
      entries,
      grams
    };
    // Compact: indenting every slot of every gram list would make the derived file several times larger.
    await this.writeJsonAtomic(this.searchIndexPath, next, 0);
    return next;
  }

  /** Every credential value known now, and every one this store has masked before. */
  private currentSecretValues(): Promise<string[]> {
    // Reconnect/rotation can resolve credentials after this store's first write.
    // Keep the old snapshot as well: refreshing must never remove protection.
    this.secretValues = Promise.all([this.secretValues ?? Promise.resolve([]), knownSecretValues()])
      .then(([previous, current]) => [...new Set([...previous, ...current])]);
    return this.secretValues;
  }

  /** Fix-pass write convention: 0600 tmp + rename, never a partial file at the final path. Returns the masked text written. */
  private async writeJsonAtomic(filePath: string, value: unknown, space = 2): Promise<string> {
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    // A key typed into a prompt or printed by a tool must not outlive the turn in a plaintext file: each string is
    // masked by shape and by the values of the keys this process holds (env and connect store).
    const values = await this.currentSecretValues();
    assertHeldSecretAdmission();
    // The derived search index gets no memo: it would push the chat's own strings out of the record's.
    const memo = filePath === this.indexPath ? this.indexMemo : filePath === this.searchIndexPath ? undefined : this.recordMemo;
    const text = `${stringifyRedacted(value, values, space, memo)}\n`;
    assertHeldSecretAdmission();
    await writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => undefined);
    try {
      await renameWithRetry(tmpPath, filePath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
    if (memo === this.recordMemo) {
      this.lastRecordWrite = { filePath, text, values };
    }
    return text;
  }
}

const SEARCH_GRAM_LENGTH = 3;

/**
 * Read-only listing for callers that only look (tab completion, `--continue`, archive export):
 * the records `list()` would return, without creating, locking, migrating or quarantining
 * anything. A missing store reads as empty and an unreadable file is skipped; `onUnreadable` is
 * called once for each. A store not yet migrated also shows its legacy records, the ones its first
 * real open would copy in.
 */
export async function peekChatSessionRecords(storePath: string, onUnreadable?: () => void): Promise<DurableRunRecord[]> {
  const root = chatSessionStoreV2Root(storePath);
  const recordsDir = path.join(root, "records");
  const files = await readdir(recordsDir).then(
    (names) => names.filter((name) => name.endsWith(".json")),
    (error: unknown) => { if (isMissingFileError(error)) return []; throw error; }
  );
  const records: DurableRunRecord[] = [];
  for (const file of files) {
    const record = await peekJson(path.join(recordsDir, file));
    if (isDurableRunRecord(record)) records.push(record);
    else if (record !== PEEK_MISSING) onUnreadable?.();
  }
  if (!(await fileExists(path.join(root, "migration.json")))) {
    const legacy = await peekJson(path.resolve(storePath));
    if (!Array.isArray(legacy) && legacy !== PEEK_MISSING) onUnreadable?.();
    const present = new Set(files);
    for (const record of Array.isArray(legacy) ? legacy : []) {
      if (!isDurableRunRecord(record)) { onUnreadable?.(); continue; }
      const file = chatSessionRecordFileName(record.id);
      if (!present.has(file)) {
        present.add(file);
        records.push(record);
      }
    }
  }
  return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const PEEK_MISSING = Symbol("no file");

/** The file's JSON, {@link PEEK_MISSING} when there is no file, or undefined when it cannot be read or parsed. */
async function peekJson(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    return isMissingFileError(error) ? PEEK_MISSING : undefined;
  }
}

function isIndexFile(value: unknown): value is ChatSessionIndexFile {
  const obj = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
  if (obj === undefined || obj.protocol !== CHAT_SESSION_INDEX_PROTOCOL || !Array.isArray(obj.entries)) {
    return false;
  }
  return obj.entries.every((row) => row !== null && typeof row === "object" && !Array.isArray(row) &&
    ["id", "file", "createdAt", "updatedAt"].every((key) => typeof (row as Record<string, unknown>)[key] === "string") &&
    isRecordFileName((row as Record<string, unknown>)["file"] as string));
}

/** A record file name as `records/` holds it: one plain `.json` name, no folder part, so it cannot name a file elsewhere. */
function isRecordFileName(file: string): boolean {
  return /^[^/\\\0]+\.json$/.test(file);
}

interface RecordFileStat {
  readonly size: number;
  readonly mtimeMs: number;
}

/** Whether a row was made from the file as it is now. A row an older version wrote has no time, so its file is read once more. */
function rowMatchesFile(row: ChatSessionIndexEntry, file: RecordFileStat | undefined): boolean {
  return file !== undefined && row.size === file.size && row.mtimeMs === file.mtimeMs;
}

function indexIsOutOfDate(entries: readonly ChatSessionIndexEntry[], files: ReadonlyMap<string, RecordFileStat>): boolean {
  return entries.length !== files.size || entries.some((row) => !rowMatchesFile(row, files.get(row.file)));
}

function indexNeedsSummaryFields(entries: readonly ChatSessionIndexEntry[] | undefined): boolean {
  return entries === undefined || entries.some((row) =>
    typeof row.revision !== "string" || typeof row.size !== "number" || !Number.isFinite(row.size) ||
    typeof row.turns !== "number" || !Number.isFinite(row.turns) || typeof row.firstMessage !== "string");
}

function isSearchIndexFile(value: unknown): value is ChatSessionSearchIndexFile {
  const obj = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
  return obj !== undefined && obj.protocol === CHAT_SESSION_SEARCH_INDEX_PROTOCOL &&
    obj.entries !== null && typeof obj.entries === "object" && !Array.isArray(obj.entries) &&
    Object.values(obj.entries).every((entry) =>
      entry !== null && typeof entry === "object" && typeof (entry as Record<string, unknown>).slot === "number") &&
    obj.grams !== null && typeof obj.grams === "object" && !Array.isArray(obj.grams);
}

function searchIndexNeedsRefresh(
  search: ChatSessionSearchIndexFile,
  expected: readonly ChatSessionIndexEntry[],
  ignoredId?: string
): boolean {
  const expectedIds = new Set(expected.map((row) => row.id));
  for (const row of expected) {
    const indexed = search.entries[row.id];
    if (indexed === undefined || indexed.file !== row.file || indexed.revision !== row.revision) return true;
  }
  for (const id of Object.keys(search.entries)) {
    if (!expectedIds.has(id) && id !== ignoredId) return true;
  }
  return ignoredId === undefined
    ? Object.keys(search.entries).length !== expected.length
    : Object.keys(search.entries).length > expected.length + 1;
}

function searchIndexEntry(record: DurableRunRecord, file: string, slot: number): ChatSessionSearchIndexEntry {
  const meta: JsonObject = Object.assign(Object.create(null) as JsonObject, record.metadata ?? {});
  const chatSessionId = typeof meta["chatSessionId"] === "string" ? meta["chatSessionId"] : undefined;
  const projectId = typeof meta["projectId"] === "string" ? meta["projectId"] : undefined;
  const userId = typeof meta["userId"] === "string" && meta["userId"].length > 0 ? meta["userId"] : undefined;
  return {
    file,
    revision: recordRevision(record),
    slot,
    ...(chatSessionId !== undefined ? { chatSessionId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(userId !== undefined ? { userId } : {})
  };
}

/** Every distinct gram of the text a search can match in this record. */
function searchGrams(record: DurableRunRecord): string[] {
  const meta = record.metadata ?? {};
  return stringGrams([
    record.id,
    typeof meta["chatSessionId"] === "string" ? meta["chatSessionId"] : undefined,
    typeof meta["projectId"] === "string" ? meta["projectId"] : undefined,
    typeof meta["sessionTitle"] === "string" ? meta["sessionTitle"] : undefined,
    ...stringValues(meta),
    ...indexedTranscript(record).flatMap(searchedSummaryText)
  ].filter((value): value is string => value !== undefined).join("\n").toLowerCase());
}

/**
 * A `/compact` summary is stored as one JSON string (`"` as `\"`, curly quotes as `\u201c`), but the
 * search matches it decoded and sanitized (session-search.ts); index that text too.
 */
function searchedSummaryText(message: Message): string[] {
  if (message.role !== "user" || typeof message.content !== "string") return [];
  const text = sanitizeExternalTerminalText(readableCompactSummary(message.content) ?? message.content);
  return text === message.content ? [] : [text];
}

function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((entry) => stringValues(entry));
  if (value !== null && typeof value === "object") return Object.values(value).flatMap((entry) => stringValues(entry));
  return [];
}

function stringGrams(value: string): string[] {
  if (value.length < SEARCH_GRAM_LENGTH) return [];
  const grams = new Set<string>();
  for (let index = 0; index <= value.length - SEARCH_GRAM_LENGTH; index += 1) {
    grams.add(value.slice(index, index + SEARCH_GRAM_LENGTH));
  }
  return [...grams];
}

function intersectSlots(left: Set<number>, right: Set<number>): Set<number> {
  const result = new Set<number>();
  for (const slot of left) if (right.has(slot)) result.add(slot);
  return result;
}

function sameOptionalUser(left: string | undefined, right: string | undefined): boolean {
  const normalize = (value: string | undefined): string | undefined => value === undefined || value.length === 0 ? undefined : value;
  return normalize(left) === normalize(right);
}

function recordRevision(record: DurableRunRecord): string {
  return createHash("sha256")
    .update(`${record.updatedAt}\u0000${JSON.stringify(record.metadata ?? null)}`)
    .digest("hex");
}

function indexedTranscript(record: DurableRunRecord): Message[] {
  const raw = record.metadata?.["transcript"];
  if (!Array.isArray(raw)) return [];
  const messages: Message[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const object = entry as Record<string, unknown>;
    const role = object["role"];
    const content = object["content"];
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") continue;
    const compactedTurns = validCompactedTurns(object["compactedTurns"]);
    messages.push({
      role,
      content,
      ...(compactedTurns !== undefined ? { metadata: { omegaCompactedTurns: compactedTurns } } : {})
    });
  }
  return messages;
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

// Imported last (imports are hoisted) so the line numbers above stay put for the docs that cite them.
import { readableCompactSummary } from "./auto-compaction.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { TOOL_OUTPUT_DIRECTORY } from "./tui/tool-output-artifacts.js";
