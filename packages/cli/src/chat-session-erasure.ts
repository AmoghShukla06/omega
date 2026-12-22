/**
 * (S8): the saved chat sessions `omega memory erase --transcripts` erases, with one value-free receipt per session.
 *
 * The store is the one `omega chat` writes (chat/session-controls.ts `resolveSessionStorePath`): `.omega/chat-sessions.json`
 * relative to the current folder, or `--session-store <path>`. The chat keeps one file per session record beside it
 * (chat/session-store-v2.ts: `<store>.v2/records/<record>.json` and a derived `index.json`) and leaves the single-file store
 * an older chat wrote in place. An erase removes the selected record files, their index rows and their rows in that older
 * file, under the store's own lock.
 *
 * Selection (the same OR as the record selection, read from the fields the chat stamps on a session record):
 *  - `--user <id>`: a session whose metadata `userId` is that id (chat/chat-user-id.ts CHAT_SESSION_USER_METADATA_KEY);
 *  - `--workspace-id <project>`: a session of that chat project (its `projectId`);
 *  - `--sessions a,b`: a session with one of those chat session ids that names no other user, and, with `--workspace-id`,
 *    no other project. A session id is not unique across users, so a session id alone does not reach a user's session.
 *
 * A receipt is verified when the record is gone, the session does not load for its project and user, and no stored row
 * holds its transcript: no other session record whose transcript carries the same messages in the same order, no index row
 * naming its record, and no other file in the store folder (a quarantined copy, a stray temporary file) holding the text of
 * one of its messages. A holder is named by session id or file name; no transcript text is on a line or in a receipt.
 *
 * Which sessions hold a receipt follows the record copy scope (fi-security ruling (A) on session holders): a session
 * the erasure could own (the same user, or no user in the same project or session) is named; another user's session holds it
 * only when it derives from the erased session (its fork lineage reaches it, so it carries the erased session's turns), and
 * the line and the receipt then give {@link CHAT_SESSION_DERIVED_HOLDER_REASON} with no session id and no user; another
 * user's session that carries the same text on its own is not counted and not named.
 *
 * A `--sessions` id reaches a session with no user, as a session id reaches a memory record with no owner.
 */
import { chmod, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDurableRunRecord, renameWithRetry, withFileStoreLock, type DurableRunRecord, type JsonObject, type Message } from "@omega/core";
import { CHAT_SESSION_USER_METADATA_KEY } from "./chat/chat-user-id.js";
import { CHAT_SESSION_METADATA_KEY, countTurns, loadSessionTranscript, restoreTranscript } from "./chat/session-controls.js";
import { CHAT_SESSION_INDEX_PROTOCOL, ChatSessionStoreV2, chatSessionRecordFileName, chatSessionStoreV2Root, LinkedChatSessionStoreError, refuseLinkedChatSessionStore } from "./chat/session-store-v2.js";
import { TOOL_OUTPUT_DIRECTORY, savedToolOutputFiles, toolOutputSessionDirectory } from "./chat/tui/tool-output-artifacts.js";

/** The session store `omega chat` writes when no `--session-store` is given, relative to the current folder. */
export const DEFAULT_CHAT_SESSION_STORE = ".omega/chat-sessions.json";
export const CHAT_SESSION_ERASURE_PROTOCOL = "omega-chat-session-erasure/v1" as const;
/** The name the session store's own lock reports (chat/session-store-v2.ts STORE_NAME). */
const STORE_NAME = "chat session store v2";
/** Holders named on one line before the count of the rest. */
const SHOWN_HOLDERS = 3;
/** A message shorter than this is not looked for in a file that is not a session record: a short reply is too common to name a copy. */
const RAW_MATCH_MIN = 8;

export interface ChatSessionEraseSelection {
  readonly ownerId?: string;
  readonly workspaceId?: string;
  readonly sessionIds?: readonly string[];
}

/** One selected session, as the screen and the dry run show it. */
export interface ChatSessionMatch {
  readonly sessionId: string;
  readonly recordId: string;
  readonly turns: number;
  /** The files of long tool output saved for it, relative to the store folder; they are erased with the session. */
  readonly savedOutputs?: readonly string[];
}

/** The receipt of one erased session: ids, counts and verdicts, no transcript text. */
export interface ChatSessionErasureReceipt {
  readonly kind: "chat-session";
  readonly protocol: typeof CHAT_SESSION_ERASURE_PROTOCOL;
  readonly sessionId: string;
  readonly recordId: string;
  readonly turnsRemoved: number;
  /** The record file is gone from the store. */
  readonly erased: boolean;
  /** The session still loads for its project and user. */
  readonly loads: boolean;
  /** The stored rows holding its transcript: other sessions by session id, other files by file name or {@link CHAT_SESSION_UNNAMED_FILE_HOLDER}. */
  readonly heldBy: readonly string[];
  /** Present when a session of another user derived from this one holds its transcript; it names no session and no user. */
  readonly heldReason?: typeof CHAT_SESSION_DERIVED_HOLDER_REASON;
  readonly verified: boolean;
  readonly reason: string;
  readonly requestedBy: string;
  readonly erasedAt: string;
}

/**
 * The session records of the store at `storePath`, read without opening the store, so a dry run writes nothing (opening it
 * makes its folder and copies the single-file store's rows into it): every record file of the per-session folder, then each
 * row of the single-file store whose id no record file holds (a row the one-shot copy did not carry over).
 */
export async function listChatSessionRecords(storePath: string): Promise<DurableRunRecord[]> {
  const recordsDir = path.join(chatSessionStoreV2Root(storePath), "records");
  const byId = new Map<string, DurableRunRecord>();
  for (const name of (await names(recordsDir)).filter((file) => file.endsWith(".json"))) {
    const record = await readJson(path.join(recordsDir, name));
    if (isDurableRunRecord(record) && !byId.has(record.id)) byId.set(record.id, record);
  }
  const legacy = await readJson(storePath);
  if (Array.isArray(legacy)) for (const row of legacy) if (isDurableRunRecord(row) && !byId.has(row.id)) byId.set(row.id, row);
  return [...byId.values()]
    .filter((record) => metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) !== undefined)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/** Whether `record` (a chat session record) is selected; see the module comment. */
export function chatSessionEraseSelects(record: DurableRunRecord, selection: ChatSessionEraseSelection): boolean {
  const sessionId = metadataString(record.metadata, CHAT_SESSION_METADATA_KEY);
  if (sessionId === undefined) return false;
  const userId = nonEmpty(metadataString(record.metadata, CHAT_SESSION_USER_METADATA_KEY));
  const projects = projectIds(record);
  const ofProject = (workspaceId: string): boolean => projects.length > 0 && projects.every((project) => project === workspaceId);
  if (selection.ownerId !== undefined && userId === selection.ownerId) return true;
  if (selection.workspaceId !== undefined && ofProject(selection.workspaceId)) return true;
  return (selection.sessionIds ?? []).includes(sessionId)
    && (userId === undefined || userId === selection.ownerId)
    && (selection.workspaceId === undefined || projects.length === 0 || ofProject(selection.workspaceId));
}

export function chatSessionMatch(record: DurableRunRecord): ChatSessionMatch {
  return { sessionId: metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) ?? "", recordId: record.id, turns: countTurns(restoreTranscript(record)) };
}

/**
 * {@link chatSessionMatch} with the saved output files the erase removes too, or why this store cannot be erased from: a
 * folder of it is a link ({@link refuseLinkedChatSessionStore}). A dry run asks the same, so it answers as the erase would.
 */
export async function chatSessionMatchesWithOutputs(storePath: string, records: readonly DurableRunRecord[]): Promise<ChatSessionMatch[] | string> {
  const root = chatSessionStoreV2Root(storePath);
  try {
    await refuseLinkedChatSessionStore(root);
  } catch (error) {
    if (error instanceof LinkedChatSessionStoreError) return error.message;
    throw error;
  }
  return records.map((record) => {
    const match = chatSessionMatch(record);
    const files = savedToolOutputFiles(path.join(root, TOOL_OUTPUT_DIRECTORY), match.sessionId, record);
    return files.length === 0 ? match : { ...match, savedOutputs: files.map((file) => path.relative(root, file)) };
  });
}

/** The receipt file of a session record: `<recordId>.json`, or the store's own safe file name for an id that is not one. */
export function chatSessionReceiptFile(receiptDir: string, recordId: string): string {
  const plain = path.basename(recordId) === recordId && recordId !== "." && recordId !== ".." && /^[A-Za-z0-9._-]+$/u.test(recordId);
  return path.join(receiptDir, plain ? `${recordId}.json` : chatSessionRecordFileName(recordId));
}

/**
 * Erase `records` from the store at `storePath` under its lock (the record files, their index rows and their rows in the
 * single-file store), then read the store back for each one and write its receipt to `receiptDir`.
 */
export async function eraseChatSessions(
  storePath: string,
  records: readonly DurableRunRecord[],
  receiptDir: string,
  options: { readonly reason: string; readonly requestedBy: string }
): Promise<ChatSessionErasureReceipt[]> {
  if (records.length === 0) return [];
  const root = chatSessionStoreV2Root(storePath);
  const recordsDir = path.join(root, "records");
  const indexPath = path.join(root, "index.json");
  const ids = new Set(records.map((record) => record.id));
  await withFileStoreLock(indexPath, STORE_NAME, async () => {
    await refuseLinkedChatSessionStore(root);
    for (const record of records) await rm(path.join(recordsDir, chatSessionRecordFileName(record.id)), { force: true });
    // A record file stored under another name goes too: each remaining record file is read for its id.
    for (const name of (await names(recordsDir)).filter((file) => file.endsWith(".json"))) {
      const stored = await readJson(path.join(recordsDir, name));
      if (isDurableRunRecord(stored) && ids.has(stored.id)) await rm(path.join(recordsDir, name), { force: true });
    }
    // A record file stored under another name (a row of the index names its file) goes too.
    const index = await readJson(indexPath);
    const rows = isObject(index) && Array.isArray(index["entries"]) ? index["entries"].filter(isObject) : undefined;
    if (rows !== undefined) {
      for (const row of rows) {
        if (typeof row["id"] === "string" && ids.has(row["id"]) && typeof row["file"] === "string" && path.basename(row["file"]) === row["file"]) {
          await rm(path.join(recordsDir, row["file"]), { force: true });
        }
      }
      const kept = rows.filter((row) => !(typeof row["id"] === "string" && ids.has(row["id"])));
      if (kept.length !== rows.length) await writeJsonAtomic(indexPath, { protocol: CHAT_SESSION_INDEX_PROTOCOL, updatedAt: new Date().toISOString(), entries: kept });
    }
    // The complete long tool outputs a session saved beside the store go with it: the files the dry run names, then the
    // session's own folder (a folder that is a link is removed as a link; what it points at stays).
    const toolOutputRoot = path.join(root, TOOL_OUTPUT_DIRECTORY);
    for (const record of records) {
      const sessionId = chatSessionMatch(record).sessionId;
      for (const file of savedToolOutputFiles(toolOutputRoot, sessionId, record)) await rm(file, { force: true });
      if (sessionId !== "") await rm(toolOutputSessionDirectory(toolOutputRoot, sessionId), { recursive: true, force: true });
    }
    // The derived search index names record ids: drop it, and the store rebuilds it from the remaining records.
    await rm(path.join(root, "search-index.json"), { force: true });
    // The single-file store an older chat wrote: its rows of these records go, the rest stay as they were.
    const legacy = await readJson(storePath);
    if (Array.isArray(legacy)) {
      const kept = legacy.filter((row) => !(isObject(row) && typeof row["id"] === "string" && ids.has(row["id"])));
      if (kept.length !== legacy.length) await writeJsonAtomic(storePath, kept);
    }
  });
  const stored = await storedRows(storePath);
  const fresh = openStore(storePath);
  const erasedAt = new Date().toISOString();
  const receipts: ChatSessionErasureReceipt[] = [];
  for (const record of records) {
    const match = chatSessionMatch(record);
    const erased = (await fresh.get(record.id)) === undefined && !stored.records.some((row) => row.id === record.id);
    const projects = projectIds(record);
    const userId = nonEmpty(metadataString(record.metadata, CHAT_SESSION_USER_METADATA_KEY));
    const loaded = await loadSessionTranscript(fresh, match.sessionId, projects.length === 1 ? projects[0] : undefined, userId);
    const loads = loaded.ok && loaded.recordId === record.id;
    const { heldBy, derived } = holdersOf(record, stored, records);
    const receipt: ChatSessionErasureReceipt = {
      kind: "chat-session",
      protocol: CHAT_SESSION_ERASURE_PROTOCOL,
      sessionId: match.sessionId,
      recordId: record.id,
      turnsRemoved: match.turns,
      erased,
      loads,
      heldBy,
      ...(derived ? { heldReason: CHAT_SESSION_DERIVED_HOLDER_REASON } : {}),
      verified: erased && !loads && heldBy.length === 0 && !derived,
      reason: options.reason,
      requestedBy: options.requestedBy,
      erasedAt
    };
    const file = chatSessionReceiptFile(receiptDir, record.id);
    await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
    await chmod(file, 0o644);
    receipts.push(receipt);
  }
  return receipts;
}

/** `chat session dana-1 erased · 2 turns removed · verified ✓`, with what failed when it does not verify. */
export function summarizeChatSessionErasure(receipt: ChatSessionErasureReceipt, show: (value: string) => string): string {
  const parts = [`chat session ${show(receipt.sessionId)} ${receipt.erased ? "erased" : "NOT erased"}`, `${turnWords(receipt.turnsRemoved)} removed`];
  if (receipt.loads) parts.push("STILL LOADS ⚠");
  if (receipt.heldBy.length > 0) {
    const more = receipt.heldBy.length > SHOWN_HOLDERS ? ` and ${receipt.heldBy.length - SHOWN_HOLDERS} more` : "";
    parts.push(`held by ${receipt.heldBy.slice(0, SHOWN_HOLDERS).map(show).join(", ")}${more}`);
  }
  if (receipt.heldReason !== undefined) parts.push(CHAT_SESSION_DERIVED_HOLDER_REASON); // no session id, no user, no count
  parts.push(receipt.verified ? "verified ✓" : "VERIFY FAILED ✗");
  return parts.join(" · ");
}

/** The dry run's line for a selected session: `chat session dana-1 · 2 turns`. */
export function chatSessionMatchLine(match: ChatSessionMatch, show: (value: string) => string): string {
  return `chat session ${show(match.sessionId)} · ${turnWords(match.turns)}`;
}

/** The dry run's lines for the saved output of a selected session: `chat session dana-1 · saved output tool-output/…/….txt`. */
export function chatSessionOutputLines(match: ChatSessionMatch, show: (value: string) => string): string[] {
  return (match.savedOutputs ?? []).map((file) => `chat session ${show(match.sessionId)} · saved output ${show(file)}`);
}

/** `2 chat sessions erased, 2 verified · ` for the count line. */
export function chatSessionCountWords(receipts: readonly ChatSessionErasureReceipt[]): string {
  const erased = receipts.filter((receipt) => receipt.erased).length;
  return `${erased} chat session${erased === 1 ? "" : "s"} erased, ${receipts.filter((receipt) => receipt.verified).length} verified · `;
}

function turnWords(turns: number): string {
  return `${turns} turn${turns === 1 ? "" : "s"}`;
}

interface StoredRows {
  /** Every session record the store folder and the single-file store hold, with where each was read. */
  readonly records: ReadonlyArray<DurableRunRecord & { readonly from: string }>;
  /** The record ids an index row names. */
  readonly indexed: ReadonlySet<string>;
  /** Every other file of the store folder, by name, with its text. */
  readonly other: ReadonlyArray<{ readonly name: string; readonly text: string }>;
}

/** Everything the store keeps on disk after the erase: the single-file store, the folder's files and its record files. */
async function storedRows(storePath: string): Promise<StoredRows> {
  const root = chatSessionStoreV2Root(storePath);
  const records: Array<DurableRunRecord & { readonly from: string }> = [];
  const indexed = new Set<string>();
  const other: Array<{ name: string; text: string }> = [];
  const files = [
    { file: storePath, name: path.basename(storePath) },
    ...(await names(root)).map((name) => ({ file: path.join(root, name), name })),
    ...(await names(path.join(root, "records"))).map((name) => ({ file: path.join(root, "records", name), name }))
  ];
  for (const { file, name } of files) {
    const text = await readFile(file, "utf8").catch(() => undefined);
    if (text === undefined) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    if (isDurableRunRecord(parsed)) { records.push({ ...parsed, from: name }); continue; }
    if (Array.isArray(parsed) && parsed.every(isDurableRunRecord)) { records.push(...parsed.map((row) => ({ ...row, from: name }))); continue; }
    if (isObject(parsed) && parsed["protocol"] === CHAT_SESSION_INDEX_PROTOCOL && Array.isArray(parsed["entries"])) {
      for (const row of parsed["entries"]) if (isObject(row) && typeof row["id"] === "string") indexed.add(row["id"]);
      continue;
    }
    if (isObject(parsed) && typeof parsed["protocol"] === "string" && parsed["protocol"].startsWith("omega-chat-session-store-migration/")) continue;
    other.push({ name, text });
  }
  return { records, indexed, other };
}

/**
 * The stored rows that hold `erased`'s transcript, by session id (a session record) or file name (any other file), and whether
 * another user's session derived from it holds it (`derived`). a session record that carries the transcript counts
 * only when the erasure could own it ({@link sessionCouldOwn}), and is then named; another user's session counts only when it
 * derives from the erased session ({@link derivedFromErased}), and is then not named; any other is not counted or named.
 * `removed`: the records this erase removed, where a fork's lineage is looked up too.
 */
function holdersOf(erased: DurableRunRecord, stored: StoredRows, removed: readonly DurableRunRecord[]): { heldBy: string[]; derived: boolean } {
  const transcript = restoreTranscript(erased);
  const holders = new Set<string>();
  const subject = sessionPlace(erased);
  const pool: DurableRunRecord[] = [...stored.records, ...removed.filter((record) => !stored.records.some((row) => row.id === record.id))];
  let derived = false;
  for (const row of stored.records) {
    if (row.id === erased.id) { holders.add(fileHolder(`record file ${row.from}`, row.from, subject, pool)); continue; }
    const rowTranscript = transcript.length > 0 ? restoreTranscript(row) : undefined;
    if (rowTranscript !== undefined && !sessionCouldOwn(subject, sessionPlace(row))) { derived ||= derivedHolder(row, rowTranscript, erased, transcript, subject.owner, pool); continue; }
      const sessionId = metadataString(row.metadata, CHAT_SESSION_METADATA_KEY);
    if (rowTranscript !== undefined && holdsRun(rowTranscript, transcript)) {
      holders.add(sessionId !== undefined ? `session ${sessionId}` : fileHolder(`record file ${row.from}`, row.from, subject, pool)); }
  }
  if (stored.indexed.has(erased.id)) holders.add("index.json");
  const texts = transcript.map((message) => typeof message.content === "string" ? message.content : "").filter((text) => text.length >= RAW_MATCH_MIN);
  for (const file of stored.other) {
    if (file.text.includes(erased.id) || texts.some((text) => file.text.includes(text) || file.text.includes(JSON.stringify(text).slice(1, -1)))) holders.add(fileHolder(`file ${file.name}`, file.name, subject, pool));
  }
  return { heldBy: [...holders], derived };
}

/** Whether `history` carries every message of `run` (role and text) in the same order, one after the other. */
function holdsRun(history: readonly Message[], run: readonly Message[]): boolean {
  for (let start = 0; start + run.length <= history.length; start += 1) {
    if (run.every((message, offset) => history[start + offset]!.role === message.role && history[start + offset]!.content === message.content)) return true;
  }
  return false;
}

function openStore(storePath: string): ChatSessionStoreV2 {
  return new ChatSessionStoreV2(storePath, { notify: () => undefined });
}

function projectIds(record: DurableRunRecord): string[] {
  const fromMetadata = metadataString(record.metadata, "projectId");
  return [...new Set([fromMetadata, record.input.workspaceId].filter((value): value is string => value !== undefined))];
}

function metadataString(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.length === 0 ? undefined : value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readJson(file: string): Promise<unknown> {
  try { return JSON.parse(await readFile(file, "utf8")) as unknown; } catch { return undefined; }
}

async function names(dir: string): Promise<string[]> {
  return (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
}

/** 0600 temporary file and rename, the store's own write convention: no partial file at the final path. */
async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}.erase.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(temporary, 0o600).catch(() => undefined);
  try {
    await renameWithRetry(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

// ---- follow-up a (fi-security ruling (A) covers session holders; the fix is scope): appended so no line above moves ----

/** The on-screen and receipt wording for a holder that is another user's session derived from the erased one. */
export const CHAT_SESSION_DERIVED_HOLDER_REASON = "a transcript derived from the erased record still holds the erased text";
/** The session-record metadata key a fork records its base session in (chat/session-controls.ts createForkedSession). */
const FORKED_FROM_METADATA_KEY = "forkedFrom";

/** Where a session record sits for the copy scope: its user ("" for none), its one project ("" for none) and its session id. */
interface SessionPlace {
  readonly owner: string;
  readonly workspace: string;
  readonly session: string;
  /** false when the record names two different projects, so its place cannot be told. */
  readonly placed: boolean;
}

function sessionPlace(record: DurableRunRecord): SessionPlace {
  const projects = projectIds(record);
  return {
    owner: nonEmpty(metadataString(record.metadata, CHAT_SESSION_USER_METADATA_KEY)) ?? "",
    workspace: projects.length === 1 ? projects[0]! : "",
    session: metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) ?? "",
    placed: projects.length <= 1
  };
}

/**
 * Whether the erasure of a session at `erased` could own a session at `other`: the record rule of
 * packages/memory erasureCouldOwn (memory-audit-erasure-copy.ts) on a session's own fields, which carry no org: the same user
 * (two sessions with no user have the same, absent user), or no user in the erased session's project or session. A session
 * with no user whose place cannot be told counts, as a record whose place cannot be told counts there.
 */
function sessionCouldOwn(erased: SessionPlace, other: SessionPlace): boolean {
  if (other.owner === erased.owner) return true;
  if (other.owner !== "") return false;
  return !other.placed || (erased.workspace !== "" && other.workspace === erased.workspace) || (erased.session !== "" && other.session === erased.session);
}

/** Whether two session records can share a project: they name a project in common, or either names none (its place cannot be told). */
function sameProject(left: DurableRunRecord, right: DurableRunRecord): boolean {
  const ours = projectIds(left), theirs = projectIds(right);
  return ours.length === 0 || theirs.length === 0 || theirs.some((project) => ours.includes(project));
}

/**
 * Whether `row` derives from the erased session record: its fork lineage (the `forkedFrom` a fork records, followed through the
 * forks in between, read from the stored rows and the records this erase removed) reaches the erased record. A fork starts from
 * the base session's turns, so it holds them: the shared chat of the ruling. A session id is unique per user in a project, so
 * a fork's base is the session of that id of the fork's own user when there is one, as the chat looks it up; otherwise every
 * session of that id in its project is followed, so the check fails closed and still names no one.
 */
function derivedFromErased(row: DurableRunRecord, erased: DurableRunRecord, pool: readonly DurableRunRecord[]): boolean {
  const seen = new Set<string>([row.id]);
  const queue: DurableRunRecord[] = [row];
  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    const from = metadataString(current.metadata, FORKED_FROM_METADATA_KEY);
    if (from === undefined) continue;
    const named = pool.filter((candidate) => candidate.id !== current!.id && metadataString(candidate.metadata, CHAT_SESSION_METADATA_KEY) === from && sameProject(candidate, current!));
    const owner = sessionPlace(current).owner;
    const own = named.filter((candidate) => sessionPlace(candidate).owner === owner);
    for (const base of own.length > 0 ? own : named) {
      if (base.id === erased.id) return true;
      if (!seen.has(base.id)) { seen.add(base.id); queue.push(base); }
    }
  }
  return false;
}

// ---- (fi-security ruling on store files): appended so no line above moves ----

/** The on-screen and receipt wording for a store file that holds the erased text and whose name is not shown. */
export const CHAT_SESSION_UNNAMED_FILE_HOLDER = "a file in the store folder";

/**
 * `label` (the holder that names the file `name`), or {@link CHAT_SESSION_UNNAMED_FILE_HOLDER} when the name could carry
 * something of another user: the session id, the user id or the record id (or its record file name) of a session record the
 * store knows (`known`: the stored rows and the records this erase removed) that the erasure could not own
 * ({@link sessionCouldOwn}). The match ignores case, so the check fails closed. The file still holds the receipt; only its
 * name is left out, of the line, --json and the receipt alike.
 */
function fileHolder(label: string, name: string, subject: SessionPlace, known: readonly DurableRunRecord[]): string {
  const shown = name.toLowerCase();
  for (const record of known) {
    const place = sessionPlace(record);
    if (sessionCouldOwn(subject, place)) continue;
    const marks = [place.session, place.owner, record.id, chatSessionRecordFileName(record.id).replace(/\.json$/u, "")];
    if (marks.some((mark) => mark.length > 0 && shown.includes(mark.toLowerCase()))) return CHAT_SESSION_UNNAMED_FILE_HOLDER;
  }
  return label;
}

// ---- (creation-time turn author): appended so no line above moves ----
import { chatTurnAuthorOf } from "./chat/session-controls.js";

function derivedHolder(
  row: DurableRunRecord,
  rowTranscript: readonly Message[],
  erased: DurableRunRecord,
  erasedTranscript: readonly Message[],
  erasedOwner: string,
  pool: readonly DurableRunRecord[]
): boolean {
  return (holdsRun(rowTranscript, erasedTranscript) && derivedFromErased(row, erased, pool))
    || holdsAuthoredErasedTurn(rowTranscript, erasedTranscript, erasedOwner);
}

/**
 * Whether `other` holds a USER-role turn whose creation-time author equals `erasedOwner` and whose text equals an erased
 * USER-role turn of at least {@link RAW_MATCH_MIN} characters. Assistant turns, turns authored by another user,
 * and unauthored turns from before authors were recorded do not match. Report-only: the caller sets the derived flag and
 * no path edits or deletes the other user's session.
 */
function holdsAuthoredErasedTurn(other: readonly Message[], erased: readonly Message[], erasedOwner: string): boolean {
  if (erasedOwner.length === 0) return false;
  const erasedUserTexts = new Set<string>();
  for (const message of erased) {
    if (message.role !== "user" || typeof message.content !== "string" || message.content.length < RAW_MATCH_MIN) continue;
    const author = chatTurnAuthorOf(message);
    if (author !== undefined && author !== erasedOwner) continue;
    erasedUserTexts.add(message.content);
  }
  if (erasedUserTexts.size === 0) return false;
  return other.some((message) =>
    message.role === "user" && typeof message.content === "string" && chatTurnAuthorOf(message) === erasedOwner && erasedUserTexts.has(message.content)
  );
}
