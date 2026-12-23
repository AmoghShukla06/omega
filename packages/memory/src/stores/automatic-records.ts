/**
 * The bound on the records a chat writes by itself.
 *
 * `omega chat` stores each turn's question, its answer and a one-line task episode without being asked. Nothing removed
 * them, so a project's memory file, which is rewritten and sealed as a whole on every write, grew for as long as the
 * project was used. With `automaticRecordLimit` set, the write that adds such a record also removes the oldest ones past
 * the limit, together with their log entries, so nothing of them stays in the file, nor in what a dream keeps beside it.
 *
 * Only a record that still looks exactly as the chat wrote it is ever removed (see {@link isAutomaticMemoryRecord}).
 */
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_DREAM_LOCK_TTL_MS } from "../dreaming/types.js";
import { ownField } from "../internal/own-fields.js";
import { isQuarantinedMemoryRecord } from "../memory-quarantine.js";
import type { JsonObject, MemoryRecord } from "../types.js";
import type { MemoryLink, MemoryOperation } from "./memory.js";

/** Option of `FileMemoryStore` that bounds the records a chat writes by itself. */
export interface MemoryAutomaticRecordOptions {
  /**
   * The most automatic records kept for one owner, workspace and organization: the turns the runtime writes after a run and
   * the task episodes a chat writes, as long as nothing changed, linked, pinned or reviewed them (a dream that only weighs
   * them again does not count). A new one removes the oldest past this number, or past 1,000 characters of text per allowed
   * record in total, with their log entries and what dreams saved of them. A record anyone asked to keep (`remember`,
   * `omega memory put`, a standing directive) is never removed. The log entry of an automatic record names it without
   * repeating its text.
   *
   * @default no limit
   */
  readonly automaticRecordLimit?: number;
}

/** The text one allowed record may hold on average, so a few long answers cannot make the file large. */
const TEXT_PER_RECORD = 1000;

/** What the runtime's turn writes and the chat's task episodes carry in `metadata`. Any other field was put there by something else. */
const TURN_FIELDS = new Set([
  "runId",
  "turnRole",
  "sessionId",
  "omegaAutomaticWrite",
  "source",
  "provenance",
  "memoryGuard",
]);
const EPISODE_FIELDS = new Set([
  "via",
  "sessionId",
  "status",
  "verifyVerdict",
  "trajectoryId",
  "runId",
  "provenance",
  "memoryGuard",
]);
const EPISODE_TAGS = new Set(["episode", "task-outcome", "verified-outcome", "failure-episode"]);
/** What a dream adds to a record whose weight it changes: most turns, after one dream. That is upkeep, not a reason to keep them. */
const DREAM_WEIGHT_FIELDS = [
  "echoDemotedByDream",
  "echoOf",
  "dreamReweightedBy",
  "dreamReweightReason",
];
/** The writer a dream's log entries name (`DreamingEngine`). */
const DREAM_WRITER = "omega-memory-dreaming";

/** The option as the options' own data: a positive integer, or absent for no limit. */
export function resolveAutomaticRecordLimit(options: object): number | undefined {
  const limit: unknown = ownField(options as MemoryAutomaticRecordOptions, "automaticRecordLimit");
  if (limit === undefined) return undefined;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1)
    throw new TypeError("automaticRecordLimit is a positive integer.");
  return limit;
}

/**
 * Whether `record` is a chat turn or a task episode exactly as the chat wrote it: only the tags and fields those writes set, and
 * never updated or held for review. With `weighedByDream`, the log shows that nothing but a dream updated it.
 */
export function isAutomaticMemoryRecord(record: MemoryRecord, weighedByDream = false): boolean {
  const metadata = ownField(record, "metadata"),
    tags = ownField(record, "tags");
  if (
    metadata === null ||
    typeof metadata !== "object" ||
    !Array.isArray(tags) ||
    (record.updatedAt !== record.createdAt && !weighedByDream) ||
    isQuarantinedMemoryRecord(record)
  )
    return false;
  const only = (allowed: ReadonlySet<string>): boolean =>
    Object.keys(metadata).every(
      (key) => allowed.has(key) || (weighedByDream && DREAM_WEIGHT_FIELDS.includes(key)),
    );
  if (tags.length === 1 && tags[0] === "conversation") {
    return (
      typeof ownField(metadata, "runId") === "string" &&
      (record.scope === "session" || ownField(metadata, "omegaAutomaticWrite") === true) &&
      only(TURN_FIELDS)
    );
  }
  return (
    tags.includes("episode") &&
    tags.every((tag) => EPISODE_TAGS.has(tag)) &&
    ownField(metadata, "via") === "living-memory" &&
    only(EPISODE_FIELDS)
  );
}

/** The log image of an automatic record: which record it is, without the text and metadata the record itself holds. */
export function automaticRecordLogImage(record: JsonObject): JsonObject {
  const { content: _content, metadata: _metadata, ...image } = record;
  return image;
}

/**
 * The ids of the automatic records to remove now that `saved`, one of them, is written: the oldest of the same owner past
 * the limit. A record a link names, or that the log says was more than written and weighed by a dream, is kept.
 */
export function surplusAutomaticRecords(
  saved: MemoryRecord,
  limit: number,
  held: {
    readonly records: Iterable<MemoryRecord>;
    readonly links: Iterable<MemoryLink>;
    readonly operations: readonly MemoryOperation[];
  },
): ReadonlySet<string> {
  const used = new Set<string | undefined>([saved.id]),
    weighed = new Set<string | undefined>();
  for (const link of held.links) used.add(link.sourceId).add(link.targetId);
  for (const operation of held.operations)
    if (operation.kind === "record.update" && operation.actorAgentId === DREAM_WRITER)
      weighed.add(operation.memoryId);
    else if (operation.kind !== "record.put") used.add(operation.memoryId);
  const sameOwner = (record: MemoryRecord): boolean =>
    (["orgId", "ownerId", "workspaceId"] as const).every(
      (field) => ownField(record, field) === ownField(saved, field),
    );
  const newestFirst = [...held.records]
    .filter(
      (record) =>
        !used.has(record.id) &&
        sameOwner(record) &&
        isAutomaticMemoryRecord(record, weighed.has(record.id)),
    )
    .reverse()
    .sort((left, right) =>
      left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0,
    );
  const surplus = new Set<string>();
  let kept = 1,
    text = saved.content.length;
  for (const record of newestFirst) {
    if (kept < limit && text + record.content.length <= limit * TEXT_PER_RECORD) {
      kept += 1;
      text += record.content.length;
    } else surplus.add(record.id);
  }
  return surplus;
}

/**
 * The operation log without the records in `removed`: their own entries go, and the entry of a snapshot no longer names them.
 * That entry also loses its fingerprint, and the id made from it: it is a hash over all the records it held, so it would
 * still confirm a guess of what a removed one said.
 */
export function logWithoutRecords(
  operations: readonly MemoryOperation[],
  removed: ReadonlySet<string>,
): MemoryOperation[] {
  const withoutThem = (snapshot: JsonObject | undefined): JsonObject | undefined => {
    const held = snapshot === undefined ? undefined : ownField(snapshot, "records");
    if (snapshot === undefined || !Array.isArray(held)) return snapshot;
    const left = held.filter((entry) => !removed.has((entry as { id?: string } | null)?.id ?? ""));
    if (left.length === held.length) return snapshot;
    const { fingerprint, ...rest } = snapshot;
    return {
      ...rest,
      ...(fingerprint === undefined ? {} : { id: `memv_${randomUUID().slice(0, 8)}` }),
      records: left,
    };
  };
  return operations
    .filter((operation) => operation.memoryId === undefined || !removed.has(operation.memoryId))
    .map((operation) => {
      if (!operation.kind.startsWith("snapshot.")) return operation;
      const before = withoutThem(operation.before),
        after = withoutThem(operation.after);
      if (before === operation.before && after === operation.after) return operation;
      return { ...operation, ...(before && { before }), ...(after && { after }) };
    });
}

/**
 * Take `surplus` out of the copies kept outside the store's document: the read log, the receipts of dreams and the copy of
 * the store each dream saves for its undo. Called before the write that removes the records is published. A crash in between
 * leaves records without a copy; the other order would leave copies of records that no erase can name any more.
 *
 * Returns whether all of them are clean. They are not while a dream runs, which is about to save such a copy, or when a file
 * cannot be read; the caller then keeps the records, and its next write tries again.
 */
export async function forgetSurplusCopies(
  store: object,
  storePath: string,
  surplus: ReadonlySet<string>,
  readLog?: { erase(ids: ReadonlySet<string>): Promise<void> },
): Promise<boolean> {
  const file = path.resolve(storePath);
  try {
    const dreaming = await changedAt(`${file}.dream.lock`);
    if (dreaming !== undefined && Date.now() - dreaming <= DEFAULT_DREAM_LOCK_TTL_MS) return false;
    await readLog?.erase(surplus);
    const own = (store as Record<symbol, unknown>)[Symbol.for("omega.memory.erasureListeners")];
    if (own instanceof Set)
      for (const listener of own as Set<(id: string) => unknown>)
        for (const id of surplus) await listener(id);
    const elsewhere = (globalThis as unknown as Record<symbol, unknown>)[
      Symbol.for("omega.memory.pathReceiptScrubbers")
    ];
    const registered: unknown = elsewhere instanceof Map ? elsewhere.get(file) : undefined;
    for (const receipts of [
      `${file}.dreams.json`,
      ...(registered instanceof Set ? (registered as Set<unknown>) : []),
    ]) {
      if (typeof receipts !== "string") continue;
      if (
        (await changedAt(receipts)) === undefined &&
        (await changedAt(`${receipts}.undo`)) === undefined
      )
        continue;
      const { FileDreamReceiptStore } = await import("../dreaming/engine.js"); // only once there was a dream
      const dreams = new FileDreamReceiptStore(receipts, { keyStore: store });
      await (dreams as unknown as Record<symbol, (ids: ReadonlySet<string>) => Promise<void>>)[
        Symbol.for("omega.memory.dreamReceiptStore.forgetTrimmed")
      ]!(surplus);
    }
    return true;
  } catch {
    return false;
  }
}

/** When `file` was last written, or absent when there is no such file. */
async function changedAt(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
