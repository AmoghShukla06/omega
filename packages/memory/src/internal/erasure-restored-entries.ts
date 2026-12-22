import { ownField } from "./own-fields.js";

/**
 * v3.8f (V4 for restores, fi-security 0537f419): the store-held set of the log entries a whole-store restore with `replaceOperations`
 * carried in and this store did not write.
 *
 * The set is held on the entry objects the store keeps (a module-private `WeakSet`), not on the entries' bytes: a bundle or a caller can neither read
 * nor write it, and the entries stay byte-identical (the operation-chain verify and an honest restore's output are untouched). A file store writes the
 * ids of the marked entries under {@link MEMORY_FILE_RESTORE_CARRIED_KEY} in the same document write as the restored log, and marks them again when it
 * reads the document, so a fresh handle sees the same set. An id the store lists marks every entry under it, so a crafted entry reusing an own entry's id
 * leaves both unattributable (fail closed).
 *
 * The erase guard treats a marked entry as unattributable for writes: it is counted and not written (see `erasureImportedEntry`).
 */
const carried = new WeakSet<object>();

/** The document key of a file store's set (ids of the log entries a restore carried in). Absent while no restore carried one in. */
export const MEMORY_FILE_RESTORE_CARRIED_KEY = "restoreCarriedEntryIds";

/** Whether `entry` is one the store marked as carried in by a restore: held in this module's set, or (core's `SqliteMemoryStore`, from its own column) by the non-enumerable symbol {@link RESTORE_CARRIED_MARK} it sets on the row's entry. */
export function erasureRestoreCarriedEntry(entry: unknown): boolean {
  return entry !== null && typeof entry === "object" && (carried.has(entry) || Object.getOwnPropertyDescriptor(entry, RESTORE_CARRIED_MARK)?.value === true);
}

/** The marker a store that reads its log from rows sets on an entry it holds as restore-carried; no JSON, spread or export carries a non-enumerable symbol. */
const RESTORE_CARRIED_MARK = Symbol.for("omega.memory.restore-carried-entry");

function entryKey(entry: unknown): string | undefined {
  try {
    return canonicalEntry(entry);
  } catch {
    return undefined;
  }
}

/** A key-sorted rendering of an entry's own fields (no `toJSON`, no inherited field): two entries with the same bytes give the same key. */
function canonicalEntry(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalEntry).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalEntry(ownField(value, key))}`).join(",")}}`;
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/**
 * At a restore that replaced the log: mark each entry of `after` (the new log, the store's own objects) that is not, byte for byte, one of the store's
 * own entries of `before` (the log it held before the restore, less the entries a restore carried in). `held`: the store held a log entry or a record
 * before the restore; a restore into an empty store (a migration, or a fresh in-memory handle) marks nothing, as an import into an empty store does
 * (v3.8 V4). Returns `after`.
 */
export function markRestoreCarriedEntries<T extends readonly unknown[]>(before: readonly unknown[], after: T, held: boolean): T {
  if (!held) return after;
  const own = new Set<string>(), listed = new Set<string>();
  for (const entry of before) if (erasureRestoreCarriedEntry(entry)) { const id = entry !== null && typeof entry === "object" ? ownField(entry, "id") : undefined; if (typeof id === "string") listed.add(id); }
  for (const entry of before) {
    const id = entry !== null && typeof entry === "object" ? ownField(entry, "id") : undefined;
    if (erasureRestoreCarriedEntry(entry) || (typeof id === "string" && listed.has(id))) continue;
    const key = entryKey(entry); if (key !== undefined) own.add(key);
  }
  const marked = new Set<string>();
  for (const entry of after) {
    if (entry === null || typeof entry !== "object") continue;
    const key = entryKey(entry), id = ownField(entry, "id");
    if (key === undefined || !own.has(key)) { carried.add(entry); if (typeof id === "string") marked.add(id); }
  }
  for (const entry of after) { const id = entry !== null && typeof entry === "object" ? ownField(entry, "id") : undefined; if (typeof id === "string" && marked.has(id)) carried.add(entry as object); } // an own id a carried entry reuses: both unattributable
  return after;
}

/** The ids of the marked entries of `operations`, for the file document (`{}` when none). */
export function restoreCarriedDocumentField(operations: readonly unknown[]): { readonly [MEMORY_FILE_RESTORE_CARRIED_KEY]?: readonly string[] } {
  const ids = new Set<string>();
  for (const entry of operations) if (erasureRestoreCarriedEntry(entry)) { const id = ownField(entry as object, "id"); if (typeof id === "string") ids.add(id); }
  return ids.size > 0 ? { [MEMORY_FILE_RESTORE_CARRIED_KEY]: [...ids] } : {};
}

/**
 * At a read of a file document: mark the entries of `operations` whose id the document lists under {@link MEMORY_FILE_RESTORE_CARRIED_KEY}. A key that
 * is not a list of strings (a damaged document) marks every entry: unknown provenance is unattributable. Returns `operations`.
 */
export function adoptRestoreCarriedEntries<T extends readonly unknown[]>(raw: unknown, operations: T): T {
  const listed: unknown = raw !== null && typeof raw === "object" && Object.hasOwn(raw, MEMORY_FILE_RESTORE_CARRIED_KEY) ? (raw as Record<string, unknown>)[MEMORY_FILE_RESTORE_CARRIED_KEY] : undefined;
  if (listed === undefined) return operations;
  const all = !Array.isArray(listed) || listed.some((id) => typeof id !== "string"), ids = new Set(all ? [] : listed as string[]);
  for (const entry of operations) if (entry !== null && typeof entry === "object" && (all || ids.has(ownField(entry, "id") as string))) carried.add(entry);
  return operations;
}
