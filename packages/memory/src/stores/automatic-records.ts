/**
 * The bound on the records a chat writes by itself.
 *
 * `omega chat` stores each turn's question, its answer and a one-line task episode without being asked. Nothing removed
 * them, so a project's memory file, which is rewritten and sealed as a whole on every write, grew for as long as the
 * project was used. With `automaticRecordLimit` set, the write that adds such a record also removes the oldest ones past
 * the limit, together with their log entries, so nothing of them stays in the file.
 *
 * Only a record that still looks exactly as the chat wrote it is ever removed (see {@link isAutomaticMemoryRecord}).
 */
import { ownField } from "../internal/own-fields.js";
import { isQuarantinedMemoryRecord } from "../memory-quarantine.js";
import type { JsonObject, MemoryRecord } from "../types.js";
import type { MemoryLink, MemoryOperation } from "./memory.js";

/** Option of `FileMemoryStore` that bounds the records a chat writes by itself. */
export interface MemoryAutomaticRecordOptions {
  /**
   * The most automatic records kept for one owner, workspace and organization: the turns the runtime writes after a run and
   * the task episodes a chat writes, as long as nothing changed, linked, pinned or reviewed them. A new one removes the
   * oldest past this number, or past 1,000 characters of text per allowed record in total, with their log entries. A record
   * anyone asked to keep (`remember`, `omega memory put`, a standing directive) is never removed. The log entry of an
   * automatic record names it without repeating its text.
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

/** The option as the options' own data: a positive integer, or absent for no limit. */
export function resolveAutomaticRecordLimit(options: object): number | undefined {
  const limit: unknown = ownField(options as MemoryAutomaticRecordOptions, "automaticRecordLimit");
  if (limit === undefined) return undefined;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1)
    throw new TypeError("automaticRecordLimit is a positive integer.");
  return limit;
}

/** Whether `record` is a chat turn or a task episode exactly as the chat wrote it: only the tags and fields those writes set, and never updated or held for review. */
export function isAutomaticMemoryRecord(record: MemoryRecord): boolean {
  const metadata = ownField(record, "metadata"),
    tags = ownField(record, "tags");
  if (
    metadata === null ||
    typeof metadata !== "object" ||
    !Array.isArray(tags) ||
    record.updatedAt !== record.createdAt ||
    isQuarantinedMemoryRecord(record)
  )
    return false;
  const only = (allowed: ReadonlySet<string>): boolean =>
    Object.keys(metadata).every((key) => allowed.has(key));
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
 * the limit. A record a link names, or that the log says was more than written, is kept.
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
  const used = new Set<string | undefined>([saved.id]);
  for (const link of held.links) used.add(link.sourceId).add(link.targetId);
  for (const operation of held.operations)
    if (operation.kind !== "record.put") used.add(operation.memoryId);
  const sameOwner = (record: MemoryRecord): boolean =>
    (["orgId", "ownerId", "workspaceId"] as const).every(
      (field) => ownField(record, field) === ownField(saved, field),
    );
  const newestFirst = [...held.records]
    .filter(
      (record) => !used.has(record.id) && sameOwner(record) && isAutomaticMemoryRecord(record),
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
