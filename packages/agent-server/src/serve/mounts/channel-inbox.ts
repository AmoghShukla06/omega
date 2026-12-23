import { types as utilTypes } from "node:util";
import { dropAttachedClaim, fileNotSentNotice, linkSafeName, withNotSentNotice, type FileNotSent, type OutboundFile } from "@omega/gateway";
import type { StudioDevStore } from "@omega/studio";
import { agentAnswer, channelFilename, splitReplyOutput } from "./channel-files.js";

/** The channels an inbox records admissions for. */
export type InboxChannel = "slack" | "gmail" | "teams" | "telegram" | "whatsapp";
/** One provider event to admit: its identity (channel, installation, event id, aliases), its conversation and payload. */
export interface ChannelInboxInput<T> {
  readonly channel: InboxChannel; readonly installation: string; readonly eventId: string;
  readonly threadKey: string; readonly payload: T; readonly aliases?: readonly string[];
  /** What the channel saw of the delivery: the provider's retry number, and the duplicate deliveries dropped before the run started. */
  readonly delivery?: { readonly slackRetry?: number; readonly duplicatesDropped?: number };
}
/** An admitted event and its progress: run attempt, run, committed reply text, and delivery state. */
export interface ChannelInboxItem<T = unknown> extends ChannelInboxInput<T> {
  readonly state: "admitted" | "delivered" | "dead-lettered"; readonly createdAt: number; readonly updatedAt: number;
  readonly runId?: string; readonly threadId?: string;
  /** False on new admissions; true is committed before POST. Absent on legacy, unstamped admissions. */
  readonly runAttempted?: boolean;
  readonly failure?: "run_identity_missing";
  /**
   * Final provider-ready text, committed before sending so replay does not depend on Studio run retention. The files a
   * content-part output carries are committed beside it (see {@link ChannelInbox.outputFiles}).
   */
  readonly output?: string;
  /** The recorded reply is a server-written ending for a failed or cancelled run, not agent output. */
  readonly ending?: true;
  /** The recorded reply is explicitly agent output, not a legacy reply of unknown kind. */
  readonly agentOutput?: true;
  /** Whether the committed output includes a server-written notice for files held back before delivery. Written on every reply with files; absent is treated as unknown when nothing has been sent. */
  readonly outputHasFileNotice?: boolean;
  /**
   * The run input committed with the run attempt when it is not the message text alone (a Slack message with the earlier
   * messages of its thread before it). A retry or a restart sends this input again and reads nothing new.
   */
  readonly input?: string;
}
/** The cursor holding how many chunks of an item's final reply, then how many of its files, the platform has accepted (see sendReplyChunks). */
export const replyProgressKey = (item: Pick<ChannelInboxItem, "installation" | "eventId">): string => `sent:${item.installation}:${item.eventId}`;
/** The cursor holding where an item's live reply preview lives: `{"id","mode"}` once a placeholder was accepted (see channel-stream). */
export const replyPreviewKey = (item: Pick<ChannelInboxItem, "installation" | "eventId">): string => `preview:${item.installation}:${item.eventId}`;
/** The cursor holding what a reply's refused files leave for the next file (see sendReplyChunks), per item. */
export const replyCarryKey = (item: Pick<ChannelInboxItem, "installation" | "eventId">): string => `carry:${item.installation}:${item.eventId}`;
/** The cursor holding the format and attachment-claim policy for a separate Slack reply. */
export const slackReplyPlanKey = (item: Pick<ChannelInboxItem, "installation" | "eventId">): string => `slack-plan:${item.installation}:${item.eventId}`;
/** The cursor holding a Slack team reply's per-agent parts (`[{agent?, text}]`), so a restart sends each part from its agent. */
export const slackAgentPlanKey = (item: Pick<ChannelInboxItem, "installation" | "eventId">): string => `slack-agents:${item.installation}:${item.eventId}`;
const replyCursorKeys = (item: ChannelInboxItem): string[] => [replyProgressKey(item), replyPreviewKey(item), replyCarryKey(item),
  ...(item.channel === "slack" ? [slackReplyPlanKey(item), slackAgentPlanKey(item)] : [])];
/** Options for {@link ChannelInbox}. Without `store` the inbox is in memory and does not survive a restart. */
export interface ChannelInboxOptions {
  /** A Studio dev store whose SQLite database keeps admissions across restarts. */
  readonly store?: Pick<StudioDevStore, "sqlite">;
  /** Clock; defaults to Date.now. */
  readonly now?: () => number;
  /** Most retained items (default 10,000); delivered items are pruned first, and a full inbox refuses admissions. */
  readonly maxItems?: number;
  /** How long delivered items are kept for dedupe (default 7 days). */
  readonly retentionMs?: number;
}
const OUTPUT_MAX_BYTES = 1024 * 1024;
const capturedToISOString = Date.prototype.toISOString;
const capturedDateValue = Date.prototype.getTime;
const capturedNumberValue = Number.prototype.valueOf;
const capturedStringValue = String.prototype.valueOf;
const capturedBooleanValue = Boolean.prototype.valueOf;
const capturedBigIntValue = BigInt.prototype.valueOf;
const { isBoxedPrimitive, isNumberObject, isStringObject, isBooleanObject, isBigIntObject } = utilTypes;
/** The primitive inside a boxed Number/String/Boolean/BigInt, else undefined. Non-throwing intrinsic brand checks first;
 * the captured valueOf runs only for the matching wrapper. */
function unbox(value: object): { readonly primitive: unknown } | undefined {
  if (!isBoxedPrimitive(value)) return undefined;
  if (isNumberObject(value)) return { primitive: Reflect.apply(capturedNumberValue, value, []) };
  if (isStringObject(value)) return { primitive: Reflect.apply(capturedStringValue, value, []) };
  if (isBooleanObject(value)) return { primitive: Reflect.apply(capturedBooleanValue, value, []) };
  if (isBigIntObject(value)) return { primitive: Reflect.apply(capturedBigIntValue, value, []) };
  return undefined;
}
/**
 * JSON.stringify's output for structured-cloned inbox data, without toJSON calls or getters: own enumerable data
 * properties only, boxed primitives unboxed, a Date as its ISO string (as Date#toJSON gives). A bigint (boxed or not)
 * and a cycle are refused with TypeError, as JSON.stringify refuses them; shared references are fine.
 */
function plainJson(value: unknown, ancestors: Set<object> = new Set()): string | undefined {
  if (value === null) return "null";
  switch (typeof value) {
    case "string": return JSON.stringify(value);
    case "number": return Number.isFinite(value) ? String(value) : "null";
    case "boolean": return value ? "true" : "false";
    case "bigint": throw new TypeError("Do not know how to serialize a BigInt");
    case "undefined": case "function": case "symbol": return undefined;
  }
  const object = value as object;
  if (object instanceof Date) return Number.isNaN(Reflect.apply(capturedDateValue, object, [])) ? "null" : JSON.stringify(Reflect.apply(capturedToISOString, object, []));
  const boxed = unbox(object);
  if (boxed !== undefined) return plainJson(boxed.primitive, ancestors);
  if (ancestors.has(object)) throw new TypeError("Converting circular structure to JSON");
  ancestors.add(object);
  try {
    if (Array.isArray(object)) {
      const parts: string[] = [];
      for (let index = 0; index < object.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(object, index);
        parts.push((descriptor && Object.hasOwn(descriptor, "value") ? plainJson(descriptor.value, ancestors) : undefined) ?? "null");
      }
      return "[" + parts.join(",") + "]";
    }
    const parts: string[] = [];
    for (const key of Object.keys(object)) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      const text = descriptor && Object.hasOwn(descriptor, "value") ? plainJson(descriptor.value, ancestors) : undefined;
      if (text !== undefined) parts.push(JSON.stringify(key) + ":" + text);
    }
    return "{" + parts.join(",") + "}";
  } finally { ancestors.delete(object); }
}
// Identity keys use the same hook-free encoding (byte-identical to JSON.stringify of these string tuples).
// Fixed string tuples are encoded directly (JSON.stringify of a string primitive consults no toJSON); byte-identical to
// JSON.stringify of the tuple array.
/**
 * What arrived, ahead of the notice for what did not, when that notice leads the reply while other files of the reply go out: it
 * names the files that are attached (`Attached: chart.png.`), or counts them when the names would make it long
 * (`Attached: 4 files.`). The notice follows in the same paragraph, so the reply opens with one short note.
 */
function attachedLead(files: readonly OutboundFile[]): string {
  const names = files.map(file => linkSafeName(file.filename));
  const named = `Attached: ${names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`}.`;
  return names.length <= 3 && named.replace(/\u200b/g, "").length <= 120 ? named : `Attached: ${names.length} files.`;
}
/** Drops attachment claims from a caption when upload is refused, preserving the inbox's earlier refusal notice. */
export function withoutRefusedAttachment(text: string, file: OutboundFile): string {
  return withoutAttachmentClaims(text, [file]);
}
/** Drops the candidate lead and one qualifying model claim, preserving the earlier refusal notice. */
export function withoutAttachmentClaims(text: string, files: readonly OutboundFile[]): string {
  if (files.length === 0) return text;
  const lead = attachedLead(files);
  const rest = text.startsWith(lead) ? text.slice(lead.length) : "";
  if (!/^(?: |\n)Not attached:/.test(rest)) return dropAttachedClaim(text, files);
  const noticeEnd = rest.indexOf("\n\n");
  if (noticeEnd === -1) return rest.slice(1);
  return withNotSentNotice(dropAttachedClaim(rest.slice(noticeEnd + 2), files), rest.slice(1, noticeEnd), false);
}
const tuple = (...parts: readonly string[]) => "[" + parts.map(part => JSON.stringify(String(part))).join(",") + "]";
const identity = (channel: InboxChannel, installation: string, eventId: string) => tuple(channel, installation, eventId);
const identities = (item: ChannelInboxInput<unknown>) => [tuple("event", item.eventId), ...(item.aliases ?? [])]
  .map(id => identity(item.channel, item.installation, id));
const itemKey = (item: ChannelInboxInput<unknown>) => identity(item.channel, item.installation, item.eventId);

/**
 * Channel event dedupe and restart recovery. One process owns an inbox. SQLite commits finish before the HTTP
 * acknowledgement; no provider credentials are stored. Pass one to `createSlackChannelHandler` to keep admissions
 * across restarts.
 */
export class ChannelInbox {
  private readonly db: StudioDevStore["sqlite"] | undefined;
  /** Set when a failed batch's transaction could not be confirmed rolled back: no further admissions on this connection. */
  private unavailable = false;
  /** node:sqlite's transaction state, or undefined when the runtime does not report it. */
  private inTransaction(): boolean | undefined {
    const state = (this.db as { readonly isTransaction?: unknown } | undefined)?.isTransaction;
    return typeof state === "boolean" ? state : undefined;
  }
  private readonly items = new Map<string, ChannelInboxItem>();
  private readonly aliases = new Map<string, string>();
  private readonly cursors = new Map<string, string>();
  /** A storeless inbox's committed reply files (JSON), by item key; with a store they live in serve_channel_inbox_files. */
  private readonly replyFiles = new Map<string, string>();
  private readonly now: () => number;
  private readonly maxItems: number;
  private readonly retentionMs: number;

  /** Open the inbox; with a store, recoverable admissions are read back. */
  constructor(options: ChannelInboxOptions = {}) {
    this.db = options.store?.sqlite;
    this.now = options.now ?? Date.now;
    this.maxItems = options.maxItems ?? 10_000;
    this.retentionMs = options.retentionMs ?? 7 * 24 * 60 * 60 * 1000;
    if (!Number.isSafeInteger(this.maxItems) || this.maxItems < 1 || !Number.isFinite(this.retentionMs) || this.retentionMs < 0) throw new Error("Invalid channel inbox retention");
    this.db?.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS serve_channel_inbox (
        key TEXT PRIMARY KEY, event_id TEXT NOT NULL, record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS serve_channel_inbox_cursors (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS serve_channel_inbox_files (key TEXT PRIMARY KEY, files TEXT NOT NULL);
    `);
    for (const row of this.db?.prepare("SELECT key, record FROM serve_channel_inbox ORDER BY rowid").all() ?? []) {
      // SQLite is atomic (there is no JSONL tail). A damaged JSON record must not hide other recoverable admissions.
      let item: ChannelInboxItem;
      try {
        item = JSON.parse(String(row.record)) as ChannelInboxItem;
        if (!item || !["slack", "gmail", "teams", "telegram", "whatsapp"].includes(item.channel) || typeof item.installation !== "string" ||
          typeof item.eventId !== "string" || typeof item.threadKey !== "string" || !["admitted", "delivered", "dead-lettered"].includes(item.state) ||
          (item.runAttempted !== undefined && typeof item.runAttempted !== "boolean") ||
          (item.runAttempted === true && typeof item.threadId !== "string") ||
          (item.state === "dead-lettered" && item.failure !== "run_identity_missing") ||
          !Number.isFinite(item.createdAt) || !Number.isFinite(item.updatedAt) || !("payload" in item) ||
          (item.aliases !== undefined && (!Array.isArray(item.aliases) || !item.aliases.every(id => typeof id === "string"))) ||
          (item.runId !== undefined && (typeof item.runId !== "string" || typeof item.threadId !== "string")) ||
          (item.output !== undefined && (typeof item.output !== "string" || Buffer.byteLength(item.output) > OUTPUT_MAX_BYTES ||
            (item.runId === undefined && (item.runAttempted === true || item.state === "dead-lettered")))) ||
          (item.ending !== undefined && (item.ending !== true || item.runId === undefined || item.output === undefined)) ||
          (item.agentOutput !== undefined && (item.agentOutput !== true || item.ending !== undefined || item.runId === undefined || item.output === undefined)) ||
          (item.outputHasFileNotice !== undefined && (typeof item.outputHasFileNotice !== "boolean" || item.runId === undefined || item.output === undefined)) ||
          (item.input !== undefined && (typeof item.input !== "string" || Buffer.byteLength(item.input) > OUTPUT_MAX_BYTES || item.runAttempted !== true)) || itemKey(item) !== row.key) continue;
      } catch { continue; }
      this.remember(item);
    }
    this.prune();
  }

  /** Admit an event, or return the stored item when any of its identities was admitted before. Throws when full or unavailable. */
  admit<T>(input: ChannelInboxInput<T>, notification?: ChannelInboxItem): ChannelInboxItem<T> {
    if (this.unavailable) throw new Error("Channel inbox unavailable");
    for (const alias of identities(input)) {
      const key = this.aliases.get(alias), existing = key === undefined ? undefined : this.items.get(key);
      if (existing) return structuredClone(existing) as ChannelInboxItem<T>;
    }
    this.prune(1);
    const source = notification === undefined ? undefined : this.items.get(itemKey(notification));
    // One extra slot lets a durable Gmail push become a message even when pending pushes fill the inbox.
    // It is shared across the inbox, not per notification; acknowledged work is never evicted to make room.
    const materializing = input.channel === "gmail" && input.eventId.startsWith("message:") && source?.channel === "gmail" &&
      source.installation === input.installation && source.state === "admitted" && source.eventId.startsWith("push:");
    if (this.items.size >= this.maxItems + (materializing ? 1 : 0)) throw new Error("Channel inbox full");
    const now = this.now(), item = { ...structuredClone(input), state: "admitted" as const, runAttempted: false, createdAt: now, updatedAt: now };
    this.save(item);
    return structuredClone(item);
  }

  /**
   * Count a duplicate delivery of an admitted event. Returns whether `input` was admitted before; the count is kept only
   * while its run has not started, because a started run cannot take it.
   */
  recordDuplicate(input: ChannelInboxInput<unknown>): boolean {
    for (const alias of identities(input)) {
      const key = this.aliases.get(alias), existing = key === undefined ? undefined : this.items.get(key);
      if (!existing) continue;
      if (existing.state === "admitted" && existing.runAttempted !== true && existing.runId === undefined) {
        this.save({ ...existing, delivery: { ...existing.delivery, duplicatesDropped: (existing.delivery?.duplicatesDropped ?? 0) + 1 } });
      }
      return true;
    }
    return false;
  }

  /**
   * Admit one provider webhook batch all-or-nothing. Existing identities (and repeats within the batch) return their
   * stored item; the new entries are stored only if every one fits and every write commits, so a refused batch leaves
   * nothing admitted and the provider's full-batch retry never relies on a delivered prefix that pruning may forget.
   */
  admitAll<T>(inputs: readonly ChannelInboxInput<T>[]): ChannelInboxItem<T>[] {
    if (this.unavailable) throw new Error("Channel inbox unavailable");
    // A known caller transaction is refused before any staging work (a nested commit would not be durable).
    if (this.db && this.inTransaction() === true) throw new Error("Channel inbox unavailable");
    const lookup = (input: ChannelInboxInput<T>) => {
      for (const alias of identities(input)) {
        const key = this.aliases.get(alias), existing = key === undefined ? undefined : this.items.get(key);
        if (existing) return existing;
      }
      return undefined;
    };
    const fresh: ChannelInboxInput<T>[] = [], claimed = new Set<string>(), referenced = new Set<string>();
    for (const input of inputs) {
      const names = identities(input), existing = lookup(input);
      if (existing !== undefined) { referenced.add(itemKey(existing)); continue; }
      if (names.some(name => claimed.has(name))) continue;
      fresh.push(input); for (const name of names) claimed.add(name);
    }
    // Choose evictions without touching memory: never a record this batch resolves to.
    const evict: ChannelInboxItem[] = [];
    const cutoff = this.now() - this.retentionMs;
    let size = this.items.size;
    for (const item of [...this.items.values()].filter(item => item.state === "delivered").sort((a, b) => a.updatedAt - b.updatedAt)) {
      if (item.updatedAt > cutoff && size + fresh.length <= this.maxItems) break;
      if (referenced.has(itemKey(item))) continue;
      evict.push(item); size -= 1;
    }
    if (size + fresh.length > this.maxItems) throw new Error("Channel inbox full");
    const created = fresh.map(input => {
      const now = this.now();
      return { ...structuredClone(input), state: "admitted" as const, runAttempted: false, createdAt: now, updatedAt: now };
    });
    // Durable first, memory only after the commit: whether SQLite rolls back to the savepoint or has already rolled the
    // whole transaction back itself (for example SQLITE_FULL), memory is untouched and still matches the store.
    const deletes = evict.map(item => itemKey(item));
    if (this.db && (created.length > 0 || deletes.length > 0)) {
      // Serialize before the transaction opens, without running any serializer hook (own data only): no host hook can
      // run or re-enter the inbox during staging or inside the transaction. A storeless inbox never serializes.
      const rows = created.map(item => [itemKey(item), item.eventId, plainJson(item)!] as const);
      // A top-level BEGIN establishes ownership without relying on reported transaction state: inside a caller's
      // transaction it fails, and the batch is refused before touching the store (a nested commit is not durable).
      try { this.db.exec("BEGIN IMMEDIATE"); }
      catch { throw new Error("Channel inbox unavailable"); }
      try {
        for (const item of evict) {
          this.db.prepare("DELETE FROM serve_channel_inbox WHERE key = ?").run(itemKey(item));
          for (const cursor of replyCursorKeys(item)) this.db.prepare("DELETE FROM serve_channel_inbox_cursors WHERE key = ?").run(JSON.stringify([item.channel, cursor]));
          this.db.prepare("DELETE FROM serve_channel_inbox_files WHERE key = ?").run(itemKey(item));
        }
        for (const [key, eventId, record] of rows) {
          this.db.prepare("INSERT INTO serve_channel_inbox (key, event_id, record) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET record = excluded.record")
            .run(key, eventId, record);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        // This batch owns the transaction: roll it back fully. If SQLite already ended it (for example SQLITE_FULL), the
        // rollback fails harmlessly. If it is still open (or its state cannot be read) after a failed rollback, this
        // connection may still commit the batch later, so it stops admitting. The original error wins.
        let rolledBack = true;
        try { this.db.exec("ROLLBACK"); } catch { rolledBack = false; }
        if (!rolledBack && this.inTransaction() !== false) this.unavailable = true;
        throw error;
      }
    }
    for (const item of evict) {
      const key = itemKey(item);
      this.items.delete(key); this.replyFiles.delete(key);
      for (const cursor of replyCursorKeys(item)) this.cursors.delete(JSON.stringify([item.channel, cursor]));
      for (const alias of identities(item)) if (this.aliases.get(alias) === key) this.aliases.delete(alias);
    }
    for (const item of created) this.remember(item);
    return inputs.map(input => structuredClone(lookup(input)!) as ChannelInboxItem<T>);
  }

  /** The installation's admitted items that are not yet delivered or dead-lettered. */
  pending<T = unknown>(channel: InboxChannel, installation: string): ChannelInboxItem<T>[] {
    return [...this.items.values()].filter(item => item.channel === channel && item.installation === installation && item.state === "admitted")
      .map(item => structuredClone(item) as ChannelInboxItem<T>);
  }

  /** The current copy of an item, or undefined when it was pruned. */
  get<T>(item: ChannelInboxItem<T>): ChannelInboxItem<T> | undefined {
    const current = this.items.get(itemKey(item));
    return current === undefined ? undefined : structuredClone(current) as ChannelInboxItem<T>;
  }

  /**
   * Commit that a run is about to be started on `threadId`, before the request is sent. `input` is the run input when it is
   * not the message text alone; it is committed with the attempt, so a retry sends the same input.
   */
  recordRunAttempt(item: ChannelInboxItem, threadId: string, input?: string): void {
    const current = this.items.get(itemKey(item));
    if (!current || current.state !== "admitted") throw new Error("Channel inbox admission missing");
    if (input !== undefined && (typeof input !== "string" || Buffer.byteLength(input) > OUTPUT_MAX_BYTES)) throw new Error("Channel inbox input too large");
    this.save({ ...current, runAttempted: true, threadId, ...(input === undefined ? {} : { input }), updatedAt: this.now() });
  }

  /**
   * Whether an admission before this one in the same conversation (channel, installation and thread key) attempted its run.
   * Admissions keep their order, across restarts too, so a queued later message is not counted.
   */
  attemptedBefore(item: ChannelInboxItem): boolean {
    const key = itemKey(item);
    for (const [other, entry] of this.items) {
      if (other === key) return false;
      if (entry.channel === item.channel && entry.installation === item.installation && entry.threadKey === item.threadKey &&
        (entry.runAttempted === true || entry.runId !== undefined)) return true;
    }
    return false;
  }

  /** Give up on an admission whose run cannot be identified; it is never started again. */
  deadLetter(item: ChannelInboxItem): void {
    const current = this.items.get(itemKey(item));
    if (!current || current.state !== "admitted") throw new Error("Channel inbox admission missing");
    this.save({ ...current, state: "dead-lettered", failure: "run_identity_missing", updatedAt: this.now() });
    process.stderr.write("omega serve: channel inbox dead-lettered (run_identity_missing)\n");
  }

  /** Record the started run. */
  recordRun(item: ChannelInboxItem, runId: string, threadId: string): void {
    const current = this.items.get(itemKey(item));
    if (!current || current.state !== "admitted") throw new Error("Channel inbox admission missing");
    this.save({ ...current, runId, threadId, updatedAt: this.now() });
  }

  /**
   * Commit the final reply text before it is sent, and return it; a second call returns the first text. A content-part output
   * (see splitReplyOutput) commits its text here and its files beside it, files first, so a restart re-sends them without
   * Studio's run retention. An agent step's record, or a join of them, commits the answer (see agentAnswer), and any other object its JSON text.
   */
  recordOutput(item: ChannelInboxItem, output: unknown, options?: {
    /** A platform's static rule: the not-sent entry for a file it never takes. Those files are not committed. */
    readonly refuse?: (file: OutboundFile) => FileNotSent | undefined;
    /**
     * How a part with only a URL shows in the text. `"markdown"` (the default) writes `[visits.png](url)` after a kind prefix such as
     * `Image: ` (none when the text before it ends with a colon), `"plain"` writes `Link to visits.png: url`, and `"described"` writes
     * one markdown link named for the file's name words and its kind, `[Open the visits image](url)`. The URL is not fetched.
     */
    readonly links?: "markdown" | "plain" | "described";
    /**
     * Where the notice for files held back here is recorded: `"first"` puts it before the text (Slack), with an `Attached:` lead
     * for the candidate files. By default it follows the text when the reply has candidate files, and leads when it has none.
     */
    readonly notice?: "first";
    /** Record the reply kind: true for a server-written run ending, false for agent output. */
    readonly ending?: boolean;
  }): string {
    const current = this.items.get(itemKey(item));
    if (!current || current.state !== "admitted" || current.runId === undefined) throw new Error("Channel inbox run missing");
    if (current.output !== undefined) return current.output;
    const parts = splitReplyOutput(agentAnswer(output) ?? output, options?.links === undefined ? undefined : { links: options.links });
    let text = parts !== undefined ? parts.text : typeof output === "string" ? output : JSON.stringify(output ?? null);
    let files: OutboundFile[] = [...(parts?.files ?? [])];
    const notSent = [...(parts?.notSent ?? [])];
    if (parts !== undefined) {
      if (options?.refuse !== undefined) {
        files = [];
        for (const file of parts.files) { const refused = options.refuse(file); if (refused === undefined) files.push(file); else notSent.push(refused); }
      }
      // The notice is committed with the text, once, so a restart sends the same bytes. It goes first when no file of the reply goes
      // out, or when the channel asks for it first; then, when other files do go out, it opens with what arrived (`Attached: …`),
      // so the reply leads with one note on what came and what did not. The one sentence of the agent's text that claims a held
      // file is there is dropped (dropAttachedClaim).
      if (notSent.length > 0) {
        const first = files.length === 0 || options?.notice === "first", own = dropAttachedClaim(text, notSent), held = fileNotSentNotice(notSent);
        const notice = first && files.length > 0 ? `${attachedLead(files)}${held.includes("\n") ? "\n" : " "}${held}` : held;
        text = withNotSentNotice(own, notice, !first);
      }
    }
    if (typeof text !== "string" || Buffer.byteLength(text) > OUTPUT_MAX_BYTES) throw new Error("Channel inbox output too large");
    if (files.length > 0) {
      const key = itemKey(current), stored = JSON.stringify(files.map(file => ({ filename: file.filename, mimeType: file.mimeType,
        data: Buffer.from(file.data).toString("base64") })));
      this.db?.prepare("INSERT INTO serve_channel_inbox_files (key, files) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET files = excluded.files").run(key, stored);
      if (!this.db) this.replyFiles.set(key, stored);
    }
    // A failed commit or an oversized reply must prevent provider delivery; keep the admission and run for recovery.
    this.save({ ...current, output: text, ...(notSent.length > 0 ? { outputHasFileNotice: true } : files.length > 0 ? { outputHasFileNotice: false } : {}),
      ...(options?.ending === true ? { ending: true } : options?.ending === false ? { agentOutput: true } : {}), updatedAt: this.now() });
    return text;
  }

  /** The files committed with an item's reply, in order; empty when it has none (a text reply, or a delivered or pruned item). */
  outputFiles(item: Pick<ChannelInboxItem, "channel" | "installation" | "eventId">): OutboundFile[] {
    const key = itemKey(item as ChannelInboxInput<unknown>);
    const stored = this.db ? this.db.prepare("SELECT files FROM serve_channel_inbox_files WHERE key = ?").get(key)?.files : this.replyFiles.get(key);
    if (typeof stored !== "string") return [];
    let entries: unknown;
    try { entries = JSON.parse(stored); } catch { return []; }
    if (!Array.isArray(entries)) return [];
    const files: OutboundFile[] = [];
    for (const entry of entries as unknown[]) {
      const own = (name: string) => entry !== null && typeof entry === "object" && Object.hasOwn(entry, name) ? (entry as Record<string, unknown>)[name] : undefined;
      const filename = own("filename"), mimeType = own("mimeType"), data = own("data");
      // A damaged entry is skipped; the others still go out.
      if (typeof filename !== "string" || !filename || typeof mimeType !== "string" || !mimeType || typeof data !== "string") continue;
      // A stored name goes through the file-name sanitizer again, so a row written by an earlier build is sent as a new one is.
      files.push({ filename: channelFilename(filename, "file", mimeType), mimeType, data: new Uint8Array(Buffer.from(data, "base64")) });
    }
    return files;
  }

  /**
   * Commit a fixed reply for an admission that started no run (a flat DM answered while an approval waits). Refused once a
   * run was attempted, so it cannot replace a run's output. An undelivered notice is sent again after a restart without
   * starting a run. A delivered notice is kept for deduplication.
   */
  recordNotice(item: ChannelInboxItem, text: string): string {
    const current = this.items.get(itemKey(item));
    if (!current || current.state !== "admitted" || current.runId !== undefined || current.runAttempted === true) throw new Error("Channel inbox notice refused");
    if (current.output !== undefined) return current.output;
    if (Buffer.byteLength(text) > OUTPUT_MAX_BYTES) throw new Error("Channel inbox output too large");
    this.save({ ...current, output: text, updatedAt: this.now() });
    return text;
  }

  /** Mark the item delivered. */
  deliver(item: ChannelInboxItem): void {
    const current = this.items.get(itemKey(item));
    if (!current) throw new Error("Channel inbox admission missing");
    this.save({ ...current, state: "delivered", updatedAt: this.now() });
    for (const cursor of replyCursorKeys(item)) this.deleteCursor(item.channel, cursor);
    this.deleteFiles(itemKey(current));
    this.prune();
  }

  /** A channel installation's polling cursor. */
  getCursor(channel: InboxChannel, installation: string): string | undefined {
    const key = JSON.stringify([channel, installation]);
    return this.db ? this.db.prepare("SELECT value FROM serve_channel_inbox_cursors WHERE key = ?").get(key)?.value as string | undefined : this.cursors.get(key);
  }

  /** Store a channel installation's polling cursor. */
  setCursor(channel: InboxChannel, installation: string, value: string): void {
    const key = JSON.stringify([channel, installation]);
    this.db?.prepare("INSERT INTO serve_channel_inbox_cursors (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    this.cursors.set(key, value);
  }

  /** Forget a stored cursor. */
  deleteCursor(channel: InboxChannel, installation: string): void {
    const key = JSON.stringify([channel, installation]);
    this.db?.prepare("DELETE FROM serve_channel_inbox_cursors WHERE key = ?").run(key);
    this.cursors.delete(key);
  }

  /** Drop delivered items past retention, or the oldest delivered ones to make `reserve` slots free. */
  prune(reserve = 0): void {
    const cutoff = this.now() - this.retentionMs;
    const delivered = [...this.items.values()].filter(item => item.state === "delivered").sort((a, b) => a.updatedAt - b.updatedAt);
    for (const item of delivered) {
      if (item.updatedAt > cutoff && this.items.size + reserve <= this.maxItems) break;
      const key = itemKey(item);
      for (const cursor of replyCursorKeys(item)) this.deleteCursor(item.channel, cursor);
      this.deleteFiles(key); this.db?.prepare("DELETE FROM serve_channel_inbox WHERE key = ?").run(key); // cursors and files first: a row left without them is harmless
      this.items.delete(key);
      for (const alias of identities(item)) if (this.aliases.get(alias) === key) this.aliases.delete(alias);
    }
  }

  private deleteFiles(key: string): void {
    this.db?.prepare("DELETE FROM serve_channel_inbox_files WHERE key = ?").run(key);
    this.replyFiles.delete(key);
  }

  private remember(item: ChannelInboxItem): void {
    const key = itemKey(item); this.items.set(key, item);
    for (const alias of identities(item)) this.aliases.set(alias, key);
  }

  private save(item: ChannelInboxItem): void {
    this.db?.prepare("INSERT INTO serve_channel_inbox (key, event_id, record) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET record = excluded.record")
      .run(itemKey(item), item.eventId, JSON.stringify(item));
    this.remember(item);
  }
}
