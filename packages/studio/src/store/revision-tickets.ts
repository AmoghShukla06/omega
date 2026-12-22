import { RevisionOwnership, runtimeKey, type RuntimeIdentity } from "./revision-ownership.js";
import { checkRevisionWork, insertRevisionWork, requireRevisionOverlap, revisionOverlapEnabled, type RevisionWorkInput } from "./revision-work.js";
import { changes, sqliteTransaction, type SqliteConnection } from "./sqlite.js";

// Admission tickets and the switch barrier. A ticket authorizes a request body to arrive; it is not accepted
// work. The barrier closes ticket issuance for one switch and expires automatically once past its deadline.
const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const BARRIER_MS = 30_000;
const MAX_BODY_TIMEOUT_MS = 3_600_000;

export function setupRevisionTickets(db: SqliteConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_revision_barrier (deployment_id TEXT PRIMARY KEY, switch_id TEXT NOT NULL, expected_generation INTEGER NOT NULL,
    old_identity TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('holding','released')), deadline_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS studio_admission_tickets (deployment_id TEXT NOT NULL, request_id TEXT NOT NULL, switch_generation INTEGER NOT NULL,
    runtime_identity TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending','consumed','cancelled')), created_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL,
    run_id TEXT, PRIMARY KEY (deployment_id, request_id));`);
}

/** What issuing an admission ticket takes: the deployment, request, runtime and the body timeout in milliseconds. */
export interface AdmissionTicketIssue { readonly deploymentId: string; readonly requestId: string; readonly runtime: RuntimeIdentity; readonly bodyTimeoutMs: number }
/** What closing a switch's barrier takes: the deployment, switch id, expected generation and the old runtime. */
export interface RevisionBarrierClose { readonly deploymentId: string; readonly switchId: string; readonly expectedGeneration: number; readonly oldRuntime: RuntimeIdentity }
/** The deployment and request that identify one admission ticket. */
export interface AdmissionTicketKey { readonly deploymentId: string; readonly requestId: string }
/** The outcome of issuing a ticket: issued with its switch generation and deadline, or refused because of the barrier or a duplicate. */
export type AdmissionTicketIssued =
  | { readonly issued: true; readonly switchGeneration: number; readonly deadlineAt: number }
  | { readonly issued: false; readonly reason: "barrier" }
  | { readonly issued: false; readonly reason: "duplicate"; readonly state: string };
/** The outcome of closing a barrier: closed with the pending ticket count, or refused for a generation mismatch or a barrier already held. */
export type RevisionBarrierClosed =
  | { readonly closed: true; readonly pendingTickets: number }
  | { readonly closed: false; readonly reason: "generation" }
  | { readonly closed: false; readonly reason: "held"; readonly switchId: string };
export type AdmissionTicketConsumed =
  | { readonly consumed: true; readonly acceptedAt: number }
  | { readonly consumed: false; readonly reason: "not_pending" | "duplicate" | "stopped" };

const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined);
function id(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error("Invalid admission ticket");
  return value;
}
function pendingCount(db: Pick<SqliteConnection, "prepare">, deploymentId: string): number {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM studio_admission_tickets WHERE deployment_id = ? AND state = 'pending'").get(deploymentId)?.n);
}

/**
 * Issues a pending ticket for a request, in the same IMMEDIATE transaction that proves the runtime holds the current
 * admission and an unexpired lease. Refused while an unexpired barrier is held; an expired barrier is released
 * automatically so a crashed deploy never blocks admissions forever. A request id that already has a ticket keeps it.
 */
export function issueAdmissionTicket(db: SqliteConnection, given: AdmissionTicketIssue): AdmissionTicketIssued {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), requestId = id(own(given, "requestId")), runtime = own(given, "runtime") as RuntimeIdentity, timeout = own(given, "bodyTimeoutMs");
  const key = runtimeKey(runtime);
  if (key === null || typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_BODY_TIMEOUT_MS || runtime.deploymentId !== deploymentId) throw new Error("Invalid admission ticket");
  return new RevisionOwnership(db).withCurrentAdmission(runtime, () => {
    db.prepare(`UPDATE studio_revision_barrier SET state = 'released' WHERE deployment_id = ? AND state = 'holding' AND deadline_at <= ${NOW}`).run(deploymentId);
    if (db.prepare("SELECT 1 FROM studio_revision_barrier WHERE deployment_id = ? AND state = 'holding'").get(deploymentId) !== undefined) return { issued: false, reason: "barrier" } as const;
    const existing = db.prepare("SELECT state FROM studio_admission_tickets WHERE deployment_id = ? AND request_id = ?").get(deploymentId, requestId);
    if (existing !== undefined) return { issued: false, reason: "duplicate", state: String(existing.state) } as const;
    const generation = Number(db.prepare("SELECT generation FROM studio_admission WHERE deployment_id = ?").get(deploymentId)?.generation);
    db.prepare(`INSERT INTO studio_admission_tickets VALUES (?, ?, ?, ?, 'pending', ${NOW}, ${NOW} + ?, NULL)`).run(deploymentId, requestId, generation, key, timeout);
    return { issued: true, switchGeneration: generation, deadlineAt: Number(db.prepare("SELECT deadline_at FROM studio_admission_tickets WHERE deployment_id = ? AND request_id = ?").get(deploymentId, requestId)?.deadline_at) } as const;
  });
}

/**
 * Closes ticket issuance for one switch, only against the exact admission generation and owner it names. Reports the tickets
 * still in flight. A holding barrier expires after its 30 second deadline so a killed deploy never wedges future switches.
 */
export function closeRevisionBarrier(db: SqliteConnection, given: RevisionBarrierClose): RevisionBarrierClosed {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), switchId = id(own(given, "switchId")), generation = own(given, "expectedGeneration"), old = own(given, "oldRuntime") as RuntimeIdentity;
  const key = runtimeKey(old);
  if (key === null || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1 || old.deploymentId !== deploymentId) throw new Error("Invalid admission ticket");
  return sqliteTransaction(db, () => {
    const admission = db.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(deploymentId);
    if (admission === undefined || admission.generation !== generation || admission.identity !== key) return { closed: false, reason: "generation" } as const;
    db.prepare(`UPDATE studio_revision_barrier SET state = 'released' WHERE deployment_id = ? AND state = 'holding' AND deadline_at <= ${NOW}`).run(deploymentId);
    const held = db.prepare("SELECT switch_id FROM studio_revision_barrier WHERE deployment_id = ? AND state = 'holding'").get(deploymentId);
    if (held !== undefined && held.switch_id !== switchId) return { closed: false, reason: "held", switchId: String(held.switch_id) } as const;
    if (held === undefined) {
      db.prepare(`INSERT INTO studio_revision_barrier VALUES (?, ?, ?, ?, 'holding', ${NOW} + ?)
        ON CONFLICT (deployment_id) DO UPDATE SET switch_id = excluded.switch_id, expected_generation = excluded.expected_generation, old_identity = excluded.old_identity, state = 'holding', deadline_at = excluded.deadline_at`)
        .run(deploymentId, switchId, generation, key, BARRIER_MS);
    }
    return { closed: true, pendingTickets: pendingCount(db, deploymentId) } as const;
  });
}

/** Releases the barrier of exactly this switch; false when it is not the held one. */
export function releaseRevisionBarrier(db: SqliteConnection, given: { readonly deploymentId: string; readonly switchId: string }): boolean {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), switchId = id(own(given, "switchId"));
  return sqliteTransaction(db, () => changes(db.prepare("UPDATE studio_revision_barrier SET state = 'released' WHERE deployment_id = ? AND switch_id = ? AND state = 'holding'").run(deploymentId, switchId)) === 1);
}

/** Cancels a pending ticket on request; false unless it was pending. A ticket past its deadline is never cancelled by anything else. */
export function cancelAdmissionTicket(db: SqliteConnection, given: AdmissionTicketKey): boolean {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), requestId = id(own(given, "requestId"));
  return sqliteTransaction(db, () => changes(db.prepare("UPDATE studio_admission_tickets SET state = 'cancelled' WHERE deployment_id = ? AND request_id = ? AND state = 'pending'").run(deploymentId, requestId)) === 1);
}

/** Pending tickets, expired ones included and marked, so a switch can see every body that may still arrive. */
export function pendingAdmissionTickets(db: Pick<SqliteConnection, "prepare">, deploymentId: string): readonly { readonly requestId: string; readonly deadlineAt: number; readonly expired: boolean }[] {
  return db.prepare(`SELECT request_id, deadline_at, deadline_at <= ${NOW} AS expired FROM studio_admission_tickets WHERE deployment_id = ? AND state = 'pending' ORDER BY rowid`).all(id(deploymentId))
    .map((row) => ({ requestId: String(row.request_id), deadlineAt: Number(row.deadline_at), expired: Number(row.expired) === 1 }));
}

/**
 * Turns a pending ticket into accepted work: the ticket's consumption and the revision-work reservation commit in one IMMEDIATE
 * transaction, under the runtime and generation the ticket was issued for, or neither does. The deadline does not gate this.
 */
export function consumeAdmissionTicket(db: SqliteConnection, given: AdmissionTicketKey & { readonly work: Omit<RevisionWorkInput, "deploymentId" | "runtime" | "admittedGeneration"> }): AdmissionTicketConsumed {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), requestId = id(own(given, "requestId")), work = own(given, "work") as RevisionWorkInput;
  const row = db.prepare("SELECT switch_generation, runtime_identity FROM studio_admission_tickets WHERE deployment_id = ? AND request_id = ? AND state = 'pending'").get(deploymentId, requestId);
  if (row === undefined) return { consumed: false, reason: "not_pending" };
  const stored = String(row.runtime_identity), parsed = JSON.parse(stored) as RuntimeIdentity;
  const runtime: RuntimeIdentity = { deploymentId: parsed.deploymentId, revision: parsed.revision, runtimeId: parsed.runtimeId, incarnation: parsed.incarnation };
  if (runtimeKey(runtime) !== stored) throw new Error("Invalid admission ticket");
  const generation = Number(row.switch_generation), checked = checkRevisionWork({ ...work, deploymentId, runtime, admittedGeneration: generation });
  try {
    return new RevisionOwnership(db).withAdmission(runtime, generation, () => {
      // The ticket moves first: if the reservation then fails, the whole transaction, this update included, rolls back.
      if (changes(db.prepare("UPDATE studio_admission_tickets SET state = 'consumed', run_id = ? WHERE deployment_id = ? AND request_id = ? AND state = 'pending'").run(checked.input.runId, deploymentId, requestId)) !== 1) {
        return { consumed: false, reason: "not_pending" } as const;
      }
      const reserved = insertRevisionWork(db, checked);
      if (reserved.reserved) return { consumed: true, acceptedAt: reserved.acceptedAt } as const;
      throw new RefusedConsume(reserved.reason); // Rolls the ticket back; reported below, not thrown to the caller.
    });
  } catch (error) {
    if (error instanceof RefusedConsume) return { consumed: false, reason: error.reason };
    throw error;
  }
}
class RefusedConsume extends Error {
  constructor(readonly reason: "duplicate" | "stopped") { super("Admission ticket refused"); }
}

/** The private front-to-Studio header carrying an issued ticket. The Core strip list removes it from every caller request. */
export const REVISION_TICKET_HEADER = "x-omega-admission-ticket";
/** The headers the Core strips from every caller request: the admission ticket header. */
export const REVISION_STRIP_HEADERS: readonly string[] = Object.freeze([REVISION_TICKET_HEADER]);

/** Settles a ticket once Studio answered its request: accepted is consumed, refused is a confirmed cancellation. Unanswered stays pending. */
export function settleAdmissionTicket(db: SqliteConnection, given: AdmissionTicketKey & { readonly accepted: boolean }): boolean {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), requestId = id(own(given, "requestId")), state = own(given, "accepted") === true ? "consumed" : "cancelled";
  return sqliteTransaction(db, () => changes(db.prepare("UPDATE studio_admission_tickets SET state = ? WHERE deployment_id = ? AND request_id = ? AND state = 'pending'")
    .run(state, deploymentId, requestId)) === 1);
}

/**
 * Consumes, inside the caller's write (the run's link), the ticket the front issued to this request for `runtime`, when one is still
 * pending; the run id is recorded. Acceptance is the run's link, so a synchronous start no longer holds its ticket for the run's length. No effect
 * unless revision overlap is on; the front's header-based settlement stays as the fallback for answers that never reach acceptance.
 */
export function acceptAdmissionTicket(db: Pick<SqliteConnection, "prepare">, runtime: RuntimeIdentity, requestId: string, runId: string): boolean {
  const key = runtimeKey(runtime);
  if (!revisionOverlapEnabled() || key === null || typeof requestId !== "string" || requestId.length === 0 || requestId.length > 256) return false;
  return changes(db.prepare("UPDATE studio_admission_tickets SET state = 'consumed', run_id = ? WHERE deployment_id = ? AND request_id = ? AND runtime_identity = ? AND state = 'pending'")
    .run(runId, runtime.deploymentId, requestId, key)) === 1;
}

/** The outcome of completing a barrier: `ready` or `released`, or `waiting` or `aborted` with the pending ticket count. */
export type RevisionBarrierCompletion = { readonly state: "ready" | "released" } | { readonly state: "waiting" | "aborted"; readonly pendingTickets: number };
/**
 * One switch's barrier completion: ready once no ticket is pending. Past the barrier's deadline with bodies still pending, the switch
 * aborts: its barrier is released and the pending bodies go on to the old owner, never dropped. Released: not this switch's barrier.
 */
export function completeRevisionBarrier(db: SqliteConnection, given: { readonly deploymentId: string; readonly switchId: string }): RevisionBarrierCompletion {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), switchId = id(own(given, "switchId"));
  return sqliteTransaction(db, (): RevisionBarrierCompletion => {
    const held = db.prepare(`SELECT deadline_at <= ${NOW} AS expired FROM studio_revision_barrier WHERE deployment_id = ? AND switch_id = ? AND state = 'holding'`).get(deploymentId, switchId);
    if (held === undefined) return { state: "released" };
    const pendingTickets = pendingCount(db, deploymentId);
    if (pendingTickets === 0) return { state: "ready" };
    if (Number(held.expired) !== 1) return { state: "waiting", pendingTickets };
    db.prepare("UPDATE studio_revision_barrier SET state = 'released' WHERE deployment_id = ? AND switch_id = ? AND state = 'holding'").run(deploymentId, switchId);
    return { state: "aborted", pendingTickets };
  });
}
