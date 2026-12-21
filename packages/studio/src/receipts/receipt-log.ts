// The audit trail: one concern. Receipts are appended, one at a time and in order, to core's durable audit log
// (`SqliteOmegaAuditLogStore`, its own SQLite file beside the dev store), each chained to the one before it in its
// segment, and a stored head (`audit-file.ts`) is written with every append. The file is Studio's alone, so every
// row in it is a receipt. A list is the stored rows as they are now (as verify reads them), one per row, keyed by
// the row's entry id: the audit trail shows what the file holds, a receipt verify names is listed with the id and
// hash it names, and a row whose receipt id was copied from another never hides that other. Replays and decisions
// look their own receipts up in a cache of what this process read when it opened the file and wrote since. Before
// every append the head table and its trigger are put back if anything removed or replaced them, so no edit of them
// stops receipting. Where the next receipt goes comes from the last check of the stored chain, never from a receipt's
// own fields: when the chain is broken (rows removed, duplicated, reordered or unreadable, or the head disagrees), the
// next receipt starts a new segment at a number above every one used before, so it can never share a number with, or
// be mistaken for, a receipt before the break.

import { createHash } from "node:crypto";
import {
  canonicalJson, createId, makeEntry, SqliteOmegaAuditLogStore, type JsonObject
} from "@omega/core";
import {
  STUDIO_LOCAL_ACTOR, type JsonValue, type StudioListedReceipt, type StudioReceipt, type StudioReceiptAction, type StudioReceiptList,
  type StudioReceiptVerification
} from "@omega/studio-protocol";
import { withholdReceiptNotes } from "../content-lane/review-decision-view.js";
import { StudioAuditFile, type SealedAuditRow } from "./audit-file.js";
import { envelopeMatches, receiptAuthorization, receiptOfEntry, studioReceiptHash, type StudioReceiptRow } from "./receipt-chain.js";
import { checkReceiptChain, FIRST_RECEIPT_PLACE, type StudioReceiptChainCheck, type StudioReceiptPlace } from "./receipt-verify.js";

export interface StudioReceiptDraft {
  /** Request-local principal supplied by the authenticated serve front; absent for local writes. */
  readonly actor?: string;
  readonly action: StudioReceiptAction;
  readonly operationId: string;
  readonly summary: string;
  readonly runId?: string | null;
  readonly threadId?: string | null;
  readonly interruptId?: string | null;
  readonly detail?: JsonObject;
  /** An id reserved before the write (a decision names its receipt to a losing request before it is written). */
  readonly id?: string;
  /** When the write happened, fixed before the receipt is appended (a receipt staged in a write's transaction); absent: when it is appended. */
  readonly at?: string;
}

/** A receipt fixed before its write commits (id and time named), kept with the write and appended to the trail after the commit. */
export type StagedReceipt = StudioReceiptDraft & { readonly id: string; readonly at: string };

export interface StudioReceiptFilter {
  readonly runId?: string;
  readonly threadId?: string;
  readonly interruptId?: string;
  readonly limit?: number;
}

/** A receipt and the id of the stored row it was read from or written as. */
interface StoredReceipt { readonly rowId: string; readonly receipt: StudioReceipt }

export class StudioReceiptLog {
  private writing: Promise<unknown> = Promise.resolve();
  /** The receipts read from the file once, then kept as this process appends; every reader shares the one load. */
  private receipts: StoredReceipt[] | undefined;
  /** Serialize seal + insert with dev-store deletions, delivering pending sealed receipts before taking a new chain position. */
  withWriter = <T>(write: () => T): T => write();
  /** How many rows the audit file holds, readable or not. */
  private stored = 0;
  /** Where the next receipt goes. */
  private next: StudioReceiptPlace = FIRST_RECEIPT_PLACE;
  /** The highest number this process has written: a new segment starts above it even when its rows and the head are gone. */
  private highestWritten = 0;
  private closed = false;

  private constructor(
    private readonly store: SqliteOmegaAuditLogStore | undefined,
    private readonly file: StudioAuditFile,
    private readonly clock: () => Date,
    private readonly withholdNotes: boolean
  ) {}

  /** An in-memory log cannot recover another server's receipts. */
  get durable(): boolean { return this.store !== undefined; }

  /** Opens the audit log at `file`, or in memory for `:memory:`. */
  static async open(file: string, clock: () => Date, storeSuffix?: string, withholdNotes = false): Promise<StudioReceiptLog> {
    const store = file === ":memory:" ? undefined : await SqliteOmegaAuditLogStore.open(file);
    try { return new StudioReceiptLog(store, await StudioAuditFile.open(file, storeSuffix), clock, withholdNotes); }
    catch (error) { store?.close(); throw error; }
  }

  /** The audit file's interprocess lock, which does not take the dev store's lock or deliver staged deletions. */
  withAuditWriter<T>(write: () => T): T { return this.file.withWriter(write); }

  private atHead(draft: StudioReceiptDraft, reviewedInput?: JsonValue): StudioReceipt {
    if (this.closed) throw new Error("The Studio audit log is closed");
    this.loaded();
    if (this.withholdNotes) draft = withholdReceiptNotes(draft, reviewedInput);
    if (this.file.ensureHeadSchema() || this.next.opens !== null || !this.file.endIsWhereLeft(this.next)) this.check();
    const place = this.next;
    const body = {
      id: draft.id ?? createId("receipt"), seq: place.seq, segment: place.segment, opens: place.opens, at: draft.at ?? this.clock().toISOString(),
      ...draftFields(draft), previousHash: place.previousHash
    };
    return { ...body, hash: studioReceiptHash(body) };
  }

  /**
   * Appends one receipt after every earlier append has finished. The head table and its trigger are put back first
   * when anything removed or replaced them (also after a verify that found a break), so core's insert can always
   * write the head. When the stored end of the chain is not where this process left it, the schema had to be put
   * back, or the last check found the chain broken, the chain is checked again first, so a break that happened while
   * omega dev ran starts a new segment too. With `"id"`, reuse a matching durable receipt or refuse an identity conflict.
   * `"evolving-stop"` lets deployment stop recovery accept an earlier verified actor and detail for the same operation.
   * `reviewedInput` is only used for the capture-off projection, not sealed.
   */
  append(draft: StudioReceiptDraft, once: boolean | "id" = false, recovery?: "evolving-stop", reviewedInput?: JsonValue): Promise<StudioReceipt> {
    return this.serially(async () => {
      if (this.closed) throw new Error("The Studio audit log is closed");
      const receipts = this.loaded();
      if (once === "id") {
        const { row, appended } = this.withWriter(() => this.withAuditWriter(() => {
          const existing = this.reservedReceipt(draft, recovery === "evolving-stop");
          if (existing !== undefined) return { row: existing, appended: false };
          const receipt = this.atHead(draft), entry = this.file.insert(this.sealedRow(receipt));
          return { row: { rowId: entry.entryId, receipt }, appended: true };
        }));
        if (appended) this.noteAppend(row);
        else if (!receipts.some(({ rowId }) => rowId === row.rowId)) receipts.push(row);
        return row.receipt;
      }
      // Start-stream replays ensure their receipt inside the append queue, including repair after a failed write.
      const existing = once ? receipts.find(({ receipt }) => receipt.action === draft.action &&
        receipt.runId === (draft.runId ?? null) && receipt.threadId === (draft.threadId ?? null)) : undefined;
      if (existing !== undefined) return existing.receipt;
      const { receipt, written } = this.withWriter(() => {
        const receipt = this.atHead(draft, reviewedInput);
        return { receipt, written: this.store?.record(receiptAuthorization(receipt), { recordedAt: receipt.at }) ?? this.file.insert(this.sealedRow(receipt)) };
      });
      const entry = await written;
      this.noteAppend({ rowId: entry.entryId, receipt });
      return receipt;
    });
  }

  private noteAppend(row: StoredReceipt): void {
    const { receipt } = row;
    this.stored += 1;
    this.highestWritten = Math.max(this.highestWritten, receipt.seq);
    this.loaded().push(row);
    this.next = { segment: receipt.segment, seq: receipt.seq + 1, previousHash: receipt.hash, opens: null };
  }

  /** Accepts a lost acknowledgement only if the durable row carries the reserved operation. */
  private reservedReceipt(draft: StudioReceiptDraft, evolvingStop: boolean): StoredReceipt | undefined {
    if (draft.id === undefined) throw new Error("A reserved receipt requires an id");
    const matches = this.file.rows(draft.id);
    const row = matches[0];
    if (row === undefined) return undefined;
    const receipt = "unreadable" in row ? undefined : receiptOfEntry(row);
    if (matches.length === 1 && receipt?.id === draft.id && "authorization" in row) {
      const { hash, ...body } = receipt;
      if ((draft.at === undefined || draft.at === receipt.at) && studioReceiptHash(body) === hash && envelopeMatches(row.authorization, receipt) &&
          sameReservedDraft(draft, receipt, evolvingStop)) return { rowId: row.entryId, receipt };
    }
    throw new Error(`Reserved Studio receipt id ${draft.id} conflicts with the audit file`);
  }

  /** Freeze the final audit row under the deletion transaction's writer lock. */
  sealDeletion(draft: StudioReceiptDraft): string { return this.withWriter(() => JSON.stringify(this.sealedRow(this.atHead(draft)))); }

  /** Deliver the original bytes: false for an identity or placement conflict; a storage failure throws. */
  deliverSealed({ row, receipt }: { row: SealedAuditRow; receipt: StudioReceipt }): boolean {
    if (!this.file.deliver(row, receipt)) return false;
    const cache = this.loaded();
    if (!cache.some(item => item.rowId === row.entryId)) cache.push({ rowId: row.entryId, receipt });
    this.highestWritten = Math.max(this.highestWritten, receipt.seq);
    return true;
  }

  private sealedRow(receipt: StudioReceipt): SealedAuditRow {
    const auth = receiptAuthorization(receipt), { entryId, recordedAt } = makeEntry(auth, this.stored, { recordedAt: receipt.at });
    return { entryId, recordedAt, authorizationJson: JSON.stringify(auth) };
  }


  /**
   * The stored receipts newest first, one per stored row with its row id, filtered; `total` counts the whole chain,
   * every stored row (as verify's `length` does). Read from the file each time, so a row edited, added or removed
   * while omega dev runs shows as it is stored (a removed one is gone, and verify reports the gap).
   */
  async list(filter: StudioReceiptFilter = {}, covers?: (receipt: StudioReceipt) => boolean): Promise<StudioReceiptList> {
    const rows = this.closed ? undefined : this.file.rows();
    const all: StudioListedReceipt[] = (rows === undefined ? this.loaded() : storedReceipts(rows))
      .map(({ rowId, receipt }) => ({ ...receipt, rowId }));
    // Scope precedes query filters and limits; a scoped total counts only readable, admitted receipts.
    const scoped = covers === undefined ? all : all.filter(covers);
    const total = covers === undefined ? (rows === undefined ? this.stored : rows.length) : scoped.length;
    const matching = scoped.filter((receipt) =>
      (filter.runId === undefined || receipt.runId === filter.runId) &&
      (filter.threadId === undefined || receipt.threadId === filter.threadId) &&
      (filter.interruptId === undefined || receipt.interruptId === filter.interruptId)).reverse();
    const page = filter.limit === undefined ? matching : matching.slice(0, filter.limit);
    // A receipt sealed on the local lane keeps its original hash; verification reads the sealed row.
    return { receipts: this.withholdNotes ? page.map((receipt) => withholdReceiptNotes(receipt)) : page, total };
  }

  /** The first receipt with this id (an edit can copy an id onto a later row). */
  async get(id: string): Promise<StudioReceipt | undefined> {
    return this.loaded().find(({ receipt }) => receipt.id === id)?.receipt;
  }

  /** The newest receipt matching `match`, if any. */
  async latest(match: (receipt: StudioReceipt) => boolean): Promise<StudioReceipt | undefined> {
    return [...this.loaded()].reverse().find(({ receipt }) => match(receipt))?.receipt;
  }

  /** Re-reads every stored receipt and the head and checks the chain (in turn with appends, so the next one follows it). */
  verify(): Promise<StudioReceiptVerification> {
    return this.serially(async () => {
      this.loaded();
      return this.check().verification;
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.store?.close();
    this.file.close();
  }

  private serially<T>(body: () => Promise<T>): Promise<T> {
    const run = this.writing.then(body);
    this.writing = run.catch(() => undefined);
    return run;
  }

  private loaded(): StoredReceipt[] { return this.receipts ??= storedReceipts(this.check().rows); }

  /** Reads every stored row and the head, checks the chain, and takes where the next receipt goes from it. */
  private check(): StudioReceiptChainCheck & { readonly rows: readonly StudioReceiptRow[] } {
    const rows = this.file.rows();
    const checked = checkReceiptChain(rows, this.file.head(), this.clock().toISOString());
    this.stored = rows.length;
    this.next = checked.next.opens === null ? checked.next : { ...checked.next, seq: Math.max(checked.next.seq, this.highestWritten + 1) };
    return { ...checked, rows };
  }
}

function draftFields(draft: StudioReceiptDraft) {
  return {
    actor: (Object.hasOwn(draft, "actor") ? draft.actor : undefined) ?? STUDIO_LOCAL_ACTOR,
    action: draft.action, operationId: draft.operationId, summary: draft.summary, runId: draft.runId ?? null,
    threadId: draft.threadId ?? null, interruptId: draft.interruptId ?? null, detail: draft.detail ?? {}
  };
}

/** Adoption can audit a stop before its source finishes cancellation or escalates it; the first verified draft owns the id. */
function sameReservedDraft(draft: StudioReceiptDraft, receipt: StudioReceipt, evolvingStop: boolean): boolean {
  const expected = draftFields(draft), actual = draftFields(receipt);
  if (evolvingStop && expected.action === "deployment.stop" && expected.operationId === "stopDeployment" &&
      expected.runId === null && expected.threadId === null && expected.interruptId === null) {
    return canonicalJson({ ...expected, actor: actual.actor, detail: actual.detail }) === canonicalJson(actual);
  }
  return canonicalJson(expected) === canonicalJson(actual);
}

/**
 * The receipts stored rows carry, in storage order, each with its row's id: one per row (entry ids are the log's
 * primary key), so two rows carrying one receipt id are both kept; none for a row nothing can read.
 */
function storedReceipts(rows: readonly StudioReceiptRow[]): StoredReceipt[] {
  return rows.flatMap((row) => {
    const receipt = "unreadable" in row ? undefined : receiptOfEntry(row);
    return receipt === undefined || typeof receipt.id !== "string" ? [] : [{ rowId: row.entryId, receipt }];
  });
}

/** A small synchronous chain for control-plane receipts that are owned by the swarm hub. */
export interface SwarmControlReceiptDraft {
  readonly swarmId: string;
  readonly action: string;
  readonly actor: string;
  readonly scope: "member" | "squad" | "swarm";
  readonly targetId?: string;
  readonly taskId?: string;
  readonly status: string;
  readonly reason?: string;
  readonly at?: string;
}

export interface SwarmControlReceipt extends SwarmControlReceiptDraft {
  readonly id: string;
  readonly seq: number;
  readonly previousHash: string | null;
  readonly hash: string;
}

/**
 * Keeps the remote swarm's control history hash-chained without making a synchronous hub route depend on a file I/O
 * promise. A durable hub can seed or replace this log at its storage boundary; the chain itself is deterministic and
 * uses the same canonical-json and sha256 conventions as Studio receipts.
 */
export class SwarmControlReceiptLog {
  private readonly entries: SwarmControlReceipt[] = [];
  private nextSequence = 1;

  append(draft: SwarmControlReceiptDraft, now = new Date().toISOString()): SwarmControlReceipt {
    const body = {
      id: createId("swarm-receipt"),
      seq: this.nextSequence,
      swarmId: draft.swarmId,
      action: draft.action,
      actor: draft.actor,
      scope: draft.scope,
      ...(draft.targetId === undefined ? {} : { targetId: draft.targetId }),
      ...(draft.taskId === undefined ? {} : { taskId: draft.taskId }),
      status: draft.status,
      ...(draft.reason === undefined ? {} : { reason: draft.reason }),
      at: draft.at ?? now,
      previousHash: this.entries.at(-1)?.hash ?? null,
    } as const;
    const receipt: SwarmControlReceipt = {
      ...body,
      hash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`,
    };
    this.entries.push(receipt);
    this.nextSequence += 1;
    return receipt;
  }

  list(swarmId?: string): readonly SwarmControlReceipt[] {
    return swarmId === undefined ? [...this.entries] : this.entries.filter((entry) => entry.swarmId === swarmId);
  }
}
