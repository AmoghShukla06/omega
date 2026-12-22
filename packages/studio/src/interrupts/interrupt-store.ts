// The interrupt rows: one concern. One row per pause that waits on a person, kept in the dev store beside the
// run index. A row is `pending` until a decision claims it (`resolving`, under the receipt id the decision
// reserved: one conditional UPDATE, so exactly one decision wins) and then `resolved`; a pause the run left
// without a decision is `withdrawn`. Every change appends an interrupt event in the same transaction, so the
// interrupt stream replays exactly what happened, in order, after a restart too.

import {
  STUDIO_INTERRUPT_DECISIONS_BY_KIND, type JsonObject, type JsonValue, type StudioInterrupt, type StudioInterruptBreakpoint,
  type StudioInterruptAction, type StudioInterruptEvent, type StudioInterruptEventKind, type StudioInterruptKind, type StudioInterruptResolution, type StudioInterruptStatus,
  type StudioToolApproval
} from "@omega/studio-protocol";
import { withholdDecisionNotes } from "../content-lane/review-decision-view.js";
import { changes, sqliteTransaction, sqliteWrite, type SqliteConnection } from "../store/sqlite.js";
import { canonicalJson, type ToolApprovalDecisionKind } from "@omega/core";

/** A pause as the run shows it now (see projection.ts). */
export interface StudioInterruptProjection {
  readonly runId: string;
  readonly workflowId: string;
  readonly kind: StudioInterruptKind;
  readonly nodeId: string;
  readonly label: string | null;
  /** A wait lifted from an embedded child: the child step it belongs to (`parent:child`) and its label. */
  readonly childNodeId?: string;
  readonly childLabel?: string | null;
  readonly key: string;
  /** The Core decision identity for the exact approval occurrence. */
  readonly approvalBinding?: string;
  /** The identity of a live tool approval request and its reviewed arguments. */
  readonly toolReviewId?: string;
  readonly checkpointId: string;
  readonly reason: string;
  readonly input: JsonValue;
  readonly answerSchema: JsonObject | null;
  readonly breakpoint: StudioInterruptBreakpoint | null;
  /** A `tool` interrupt's call (tool-approvals/registry.ts); absent for every other kind. */
  readonly tool?: StudioToolApproval | null;
  readonly expiresAt: string | null;
  /** When the run started waiting here (its checkpoint's time). */
  readonly since: string;
  /** an approval row's decisions when they differ from its kind's (projection.ts). */
  readonly decisions?: readonly StudioInterruptAction[];
  /** An approval step or tool's allowed decision kinds; absent when none is listed. */
  readonly allowedDecisions?: readonly ToolApprovalDecisionKind[];
  /** The input schema of an approval step that permits edits. */
  readonly inputSchema?: JsonObject;
  /** A remote MCP tool interrupt takes a decision on its original arguments. */
  readonly remoteMcp?: true;
}

/** A stored row: `resolving` is internal (a decision holds it while the run takes it); clients see `pending`. */
export interface StudioInterruptRow extends StudioInterruptProjection {
  readonly id: string;
  readonly status: StudioInterruptStatus | "resolving";
  readonly claimId: string | null;
  /** Only deletion withdrawal events retain a link; authorization still checks the current thread. */
  readonly deletedLink?: ReturnType<StudioRunLinkLookup>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly resolution: StudioInterruptResolution | null;
}

/** The thread and entry a run was started on, for the public view. */
export type StudioRunLinkLookup = (runId: string) => { readonly threadId: string | null; readonly entryId: string | null };

export interface StudioInterruptChange {
  readonly seq: number;
  readonly kind: StudioInterruptEventKind;
  readonly row: StudioInterruptRow;
}

export function setupInterruptSchema(db: SqliteConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_interrupts (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      status TEXT NOT NULL,
      checkpoint_id TEXT NOT NULL,
      body_json TEXT NOT NULL,
      claim_id TEXT,
      resolution_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS studio_interrupts_by_run ON studio_interrupts (run_id);
    CREATE INDEX IF NOT EXISTS studio_interrupts_by_status ON studio_interrupts (status);
    CREATE TABLE IF NOT EXISTS studio_interrupt_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      interrupt_id TEXT NOT NULL,
      at TEXT NOT NULL,
      row_json TEXT NOT NULL
    );
  `);
}

/** The base id of a pause: the run, its kind and its key (approval id, resume key or checkpoint). */
export function interruptBaseId(runId: string, kind: StudioInterruptKind, key: string): string {
  return `${runId}:${kind}:${key}`;
}

/** Bound approvals get a new row when the review snapshot changes. */
export function projectionInterruptBaseId(projection: StudioInterruptProjection): string {
  return projection.kind === "approval" && projection.approvalBinding !== undefined
    ? projection.approvalBinding : interruptBaseId(projection.runId, projection.kind, projection.key);
}

export class StudioInterruptStore {
  // In-process placeholders can be attached to the same snapshot. Persisted rows with unknown provenance cannot.
  private readonly unboundToolRows = new Set<string>();

  constructor(private readonly db: SqliteConnection, private readonly withholdNotes = false) {}

  get(id: string): StudioInterruptRow | undefined {
    const row = this.db.prepare("SELECT * FROM studio_interrupts WHERE id = ?").get(id);
    return row === undefined ? undefined : rowFrom(row);
  }

  forRun(runId: string): StudioInterruptRow[] {
    return this.db.prepare("SELECT * FROM studio_interrupts WHERE run_id = ? ORDER BY created_at ASC, id ASC").all(runId).map(rowFrom);
  }

  /** Rows with these statuses (all when none are given), oldest first. */
  list(statuses: readonly StudioInterruptRow["status"][] = []): StudioInterruptRow[] {
    const where = statuses.length === 0 ? "" : `WHERE status IN (${statuses.map(() => "?").join(", ")})`;
    return this.db.prepare(`SELECT * FROM studio_interrupts ${where} ORDER BY created_at ASC, id ASC`).all(...statuses).map(rowFrom);
  }

  /** The rows that still wait and their last change, in row order: equal strings mean none began, changed or ended. */
  changeSignature(): string {
    const row = this.db.prepare(`SELECT group_concat(id || '/' || status || '/' || updated_at, ',') AS open FROM studio_interrupts
      WHERE status IN ('pending', 'resolving')`).get();
    return String(row?.open ?? "");
  }

  /** Run ids with a row that still waits (pending or held by a decision). */
  runsWithOpenRows(): string[] {
    return this.db.prepare("SELECT DISTINCT run_id FROM studio_interrupts WHERE status IN ('pending', 'resolving')").all().map((row) => String(row.run_id));
  }

  /**
   * Records that the run waits here now: a new row (`interrupt.created`), or the open row of this pause brought
   * up to the run's current checkpoint. A pause decided or withdrawn before that waits again is a new occurrence.
   */
  upsert(projection: StudioInterruptProjection, at: string): { readonly id: string; readonly change?: StudioInterruptChange } {
    return sqliteTransaction(this.db, () => {
      const base = projectionInterruptBaseId(projection);
      const closed = this.db.prepare(`SELECT COUNT(*) AS n FROM studio_interrupts
        WHERE (id = ? OR substr(id, 1, ?) = ?) AND status IN ('resolved', 'withdrawn')`).get(base, base.length + 1, `${base}#`);
      const occurrence = Number(closed?.n ?? 0) + 1;
      let id = occurrence === 1 ? base : `${base}#${occurrence}`;
      let existing = this.get(id);
      const { toolReviewId, ...unbound } = projection;
      if (projection.kind === "tool" && toolReviewId !== undefined && existing !== undefined &&
          !(this.unboundToolRows.delete(id) && existing.status === "pending" && sameInterruptProjection(existing, unbound))) {
        // Keep the ordinary id if free; an occupied row identifies a separate review.
        id = toolReviewId;
        for (let n = 2; this.get(id) !== undefined; n += 1) id = `${toolReviewId}#${n}`;
        existing = undefined;
      }
      if (existing === undefined) {
        this.db.prepare(`INSERT INTO studio_interrupts (id, run_id, kind, key, status, checkpoint_id, body_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`).run(id, projection.runId, projection.kind, projection.key, projection.checkpointId,
          JSON.stringify(projection), projection.since, at);
        if (projection.kind === "tool" && toolReviewId === undefined) this.unboundToolRows.add(id);
        return { id, change: this.event("interrupt.created", this.get(id)!, at) };
      }
      if (existing.status !== "pending" || sameInterruptProjection(existing, projection)) return { id };
      this.db.prepare("UPDATE studio_interrupts SET checkpoint_id = ?, body_json = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
        .run(projection.checkpointId, JSON.stringify(projection), at, id);
      return { id };
    });
  }

  /** Pending rows of the run that no longer wait (the run went on, ended or was deleted): `withdrawn`. */
  withdraw(runId: string, keepIds: ReadonlySet<string>, at: string): StudioInterruptChange[] {
    return sqliteWrite(this.db, () => this.forRun(runId).filter((row) => row.status === "pending" && !keepIds.has(row.id)).flatMap((row) => {
      const done = changes(this.db.prepare("UPDATE studio_interrupts SET status = 'withdrawn', updated_at = ? WHERE id = ? AND status = 'pending'")
        .run(at, row.id));
      return done === 1 ? [this.event("interrupt.withdrawn", this.get(row.id)!, at)] : [];
    }));
  }

  /** A decision takes the row under the receipt id it reserved; false when another decision got there first. */
  claim(id: string, receiptId: string, at: string): boolean {
    return changes(this.db.prepare(`UPDATE studio_interrupts SET status = 'resolving', claim_id = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'`).run(receiptId, at, id)) === 1;
  }

  /** All-or-nothing reservation, including the checkpoint checked before the run claim. */
  claimMany(claims: readonly { id: string; receiptId: string; checkpointId: string }[], at: string): boolean {
    return sqliteTransaction(this.db, () => {
      if (claims.some((claim) => {
        const row = this.get(claim.id);
        return row === undefined || !Object.hasOwn(row, "status") || row.status !== "pending" || row.checkpointId !== claim.checkpointId;
      })) return false;
      for (const claim of claims) this.claim(claim.id, claim.receiptId, at);
      return true;
    });
  }

  /** The decision could not be taken by the run: the row waits again. */
  release(id: string, receiptId: string, at: string): void {
    this.db.prepare(`UPDATE studio_interrupts SET status = 'pending', claim_id = NULL, updated_at = ?
      WHERE id = ? AND status = 'resolving' AND claim_id = ?`).run(at, id, receiptId);
  }

  /** The decision was taken and its receipt written (or the row was pending and another route decided it). */
  resolve(id: string, resolution: StudioInterruptResolution): StudioInterruptChange | undefined {
    return sqliteTransaction(this.db, () => {
      const row = this.get(id);
      const stored = storedResolution(row?.kind, resolution, this.withholdNotes, row?.input);
      const done = changes(this.db.prepare(`UPDATE studio_interrupts SET status = 'resolved', claim_id = ?, resolution_json = ?, updated_at = ?
        WHERE id = ? AND (status = 'pending' OR (status = 'resolving' AND claim_id = ?))`)
        .run(resolution.receiptId, JSON.stringify(stored), resolution.resolvedAt, id, resolution.receiptId));
      return done === 1 ? this.event("interrupt.resolved", this.get(id)!, resolution.resolvedAt) : undefined;
    });
  }

  /** Interrupt events after `afterSeq`, in order. */
  eventsAfter(afterSeq: number, link: StudioRunLinkLookup): Array<{ readonly seq: number; readonly event: StudioInterruptEvent }> {
    return this.db.prepare("SELECT seq, kind, at, row_json FROM studio_interrupt_events WHERE seq > ? ORDER BY seq ASC").all(afterSeq).map((row) => ({
      seq: Number(row.seq),
      event: { kind: String(row.kind) as StudioInterruptEventKind, at: String(row.at), interrupt: publicInterrupt(JSON.parse(String(row.row_json)), link, this.withholdNotes) }
    }));
  }

  lastEventSeq(): number {
    return Number(this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM studio_interrupt_events").get()?.seq ?? 0);
  }

  private event(kind: StudioInterruptEventKind, row: StudioInterruptRow, at: string): StudioInterruptChange {
    const inserted = this.db.prepare("INSERT INTO studio_interrupt_events (kind, interrupt_id, at, row_json) VALUES (?, ?, ?, ?) RETURNING seq")
      .get(kind, row.id, at, JSON.stringify(interruptEventRow(row, this.withholdNotes)));
    return { seq: Number(inserted?.seq), kind, row };
  }
}

/** The private tool decision is also provenance for the mask of notes that the model copies into a run. */
export function storedResolution(kind: unknown, resolution: StudioInterruptResolution, withholdNotes: boolean, input?: JsonValue): StudioInterruptResolution {
  return withholdNotes && kind !== "tool" ? withholdDecisionNotes(resolution, input) : resolution;
}

/** The event snapshot does not need the private review text. */
export function interruptEventRow(row: StudioInterruptRow, withholdNotes: boolean): StudioInterruptRow {
  return withholdNotes && row.resolution != null ? { ...row, resolution: withholdDecisionNotes(row.resolution, row.input) } : row;
}

/** A row's status as clients see it: a row a decision holds is still `pending` until the run has taken the decision. */
export function publicInterruptStatus(row: Pick<StudioInterruptRow, "status">): StudioInterruptStatus {
  return row.status === "resolving" ? "pending" : row.status;
}

/** The row as clients see it (its status: publicInterruptStatus). */
export function publicInterrupt(row: StudioInterruptRow, link: StudioRunLinkLookup, withholdNotes = false): StudioInterrupt {
  const { threadId, entryId } = row.status === "withdrawn" && Object.hasOwn(row, "deletedLink") && row.deletedLink !== undefined
    ? row.deletedLink : link(row.runId);
  return {
    id: row.id, runId: row.runId, threadId, entryId, workflowId: row.workflowId, kind: row.kind, nodeId: row.nodeId, label: row.label,
    ...childStepOf(row), key: row.key, checkpointId: row.checkpointId, reason: row.reason, input: row.input, answerSchema: row.answerSchema,
    breakpoint: row.breakpoint, tool: row.tool ?? null, decisions: interruptDecisionsOf(row),
    status: publicInterruptStatus(row), createdAt: row.createdAt, updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
    resolution: withholdNotes && row.resolution != null ? withholdDecisionNotes(row.resolution, row.input) : row.resolution,
    ...reviewFieldsOf(row, row.kind === "tool" ? toolReviewAllowance(row) : ownDecisionAllowance(row)), ...remoteMcpOf(row)
  };
}

/** A lifted wait's child step, read off the stored body's own fields; nothing for every other interrupt. */
function childStepOf(row: StudioInterruptProjection): Pick<StudioInterruptProjection, "childNodeId" | "childLabel"> {
  const childNodeId = Object.hasOwn(row, "childNodeId") ? row.childNodeId : undefined;
  if (typeof childNodeId !== "string" || childNodeId === "") return {};
  const childLabel = Object.hasOwn(row, "childLabel") ? row.childLabel : undefined;
  return { childNodeId, childLabel: typeof childLabel === "string" ? childLabel : null };
}

/** A projection refresh only writes when persisted data differs, regardless of object field order. */
export function sameInterruptProjection(row: StudioInterruptRow, projection: StudioInterruptProjection): boolean {
  return canonicalJson(bodyOf(row)) === canonicalJson(projection);
}

function bodyOf(row: StudioInterruptRow): StudioInterruptProjection {
  return {
    runId: row.runId, workflowId: row.workflowId, kind: row.kind, nodeId: row.nodeId, label: row.label, ...childStepOf(row), key: row.key,
    checkpointId: row.checkpointId, reason: row.reason, input: row.input, answerSchema: row.answerSchema, breakpoint: row.breakpoint,
    ...(row.approvalBinding === undefined ? {} : { approvalBinding: row.approvalBinding }),
    ...(row.toolReviewId === undefined ? {} : { toolReviewId: row.toolReviewId }),
    ...(row.tool === undefined ? {} : { tool: row.tool }), expiresAt: row.expiresAt, since: row.since, ...decisionFieldsOf(row)
  };
}

export function rowFrom(row: Record<string, unknown>): StudioInterruptRow {
  const status = Object.hasOwn(row, "status") ? row.status : undefined;
  if (typeof status !== "string") throw new Error("Stored interrupt has no status");
  const body = JSON.parse(String(row.body_json)) as StudioInterruptProjection;
  return {
    ...body,
    id: String(row.id),
    checkpointId: String(row.checkpoint_id),
    status: status as StudioInterruptRow["status"],
    claimId: typeof row.claim_id === "string" ? row.claim_id : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    resolution: typeof row.resolution_json === "string" ? JSON.parse(row.resolution_json) as StudioInterruptResolution : null
  };
}

/**
 * The decisions a row takes, exactly what the resolve route accepts: an approval row's own list when its step narrows
 * its kind's (projection.ts, approval-rules.ts), the tool policy and remote MCP limits for a tool (edit listed when it has
 * no policy), and approve or reject
 * for an approval that lists exact harness calls
 * (`input.requests[].callId`), whose resume carries one true or false per call. Every other row takes its kind's.
 */
export function interruptDecisionsOf(row: Pick<StudioInterruptRow, "kind" | "input" | "decisions" | "allowedDecisions" | "remoteMcp">): readonly StudioInterruptAction[] {
  return listedDecisionsOf(row);
}

const APPROVE_OR_REJECT: readonly StudioInterruptAction[] = Object.freeze(["approve", "reject"]);
/** a tool call with no policy of its own takes edited arguments with approve, so its list names edit, as its card offers it. */
const TOOL_DECISIONS: readonly StudioInterruptAction[] = Object.freeze(["approve", "edit", "reject", "respond"]);

/** Whether an approval's input lists its calls (`requests`, each with a string `callId`), read through own fields. */
export function approvalListsCalls(input: JsonValue): boolean {
  if (input === null || typeof input !== "object" || Array.isArray(input) || !Object.hasOwn(input, "requests")) return false;
  const requests = input.requests;
  return Array.isArray(requests) && requests.every((item) =>
    item !== null && typeof item === "object" && !Array.isArray(item) && Object.hasOwn(item, "callId") && typeof item.callId === "string");
}

// Decision fields persisted with a projection, read through own fields.
function decisionFieldsOf(row: StudioInterruptProjection): Pick<StudioInterruptProjection, "decisions" | "allowedDecisions" | "inputSchema" | "remoteMcp"> {
  const decisions = Object.hasOwn(row, "decisions") ? row.decisions : undefined;
  return { ...(Array.isArray(decisions) ? { decisions } : {}), ...reviewFieldsOf(row), ...remoteMcpOf(row) };
}

function listedDecisionsOf(row: Pick<StudioInterruptRow, "kind" | "input" | "decisions" | "allowedDecisions" | "remoteMcp">): readonly StudioInterruptAction[] {
  const allowed = row.kind === "tool" ? toolReviewAllowance(row) : row.kind === "approval" ? ownDecisionAllowance(row) : undefined;
  if (allowed !== undefined) return allowed;
  const decisions = Object.hasOwn(row, "decisions") ? row.decisions : undefined;
  if (Array.isArray(decisions)) return decisions;
  if ((row.kind === "tool" && isRemoteMcp(row)) || (row.kind === "approval" && approvalListsCalls(row.input))) return APPROVE_OR_REJECT;
  return row.kind === "tool" ? TOOL_DECISIONS : STUDIO_INTERRUPT_DECISIONS_BY_KIND[row.kind];
}

function ownDecisionAllowance(row: Pick<StudioInterruptProjection, "allowedDecisions">): readonly ToolApprovalDecisionKind[] | undefined {
  const allowed = Object.hasOwn(row, "allowedDecisions") ? row.allowedDecisions : undefined;
  return Array.isArray(allowed) ? allowed : undefined;
}

/** An explicit tool policy, narrowed to original arguments for remote MCP calls. */
export function toolReviewAllowance(row: Pick<StudioInterruptProjection, "allowedDecisions" | "remoteMcp">): readonly ToolApprovalDecisionKind[] | undefined {
  const allowed = ownDecisionAllowance(row);
  return isRemoteMcp(row) ? allowed?.filter((kind) => kind !== "edit") : allowed;
}

/** Whether this row carries the remote MCP capability marker from the runtime request. */
export function isRemoteMcp(row: Pick<StudioInterruptProjection, "remoteMcp">): boolean {
  return Object.hasOwn(row, "remoteMcp") && row.remoteMcp === true;
}

function remoteMcpOf(row: StudioInterruptProjection): Pick<StudioInterruptProjection, "remoteMcp"> {
  return isRemoteMcp(row) ? { remoteMcp: true } : {};
}

function reviewFieldsOf(row: StudioInterruptProjection, allowedDecisions = ownDecisionAllowance(row)): Pick<StudioInterruptProjection, "allowedDecisions" | "inputSchema"> {
  if (row.kind !== "approval" && row.kind !== "tool") return {};
  const inputSchema = row.kind === "approval" && Object.hasOwn(row, "inputSchema") ? row.inputSchema : undefined;
  return { ...(allowedDecisions === undefined ? {} : { allowedDecisions }), ...(inputSchema === undefined ? {} : { inputSchema }) };
}
