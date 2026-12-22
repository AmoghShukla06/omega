// Admission tickets and the switch barrier on the Postgres run store: the SQLite store's studio_admission_tickets and
// studio_revision_barrier rows (store/revision-tickets.ts), function for function, in the store's own schema. A ticket
// authorizes a request body to arrive; it is not accepted work. The barrier closes ticket issuance for one switch and
// expires automatically once past its deadline. Every call that opens its own transaction holds the deployment's
// revision lock (postgres-revision-lock.ts) before its first read; results and error messages are the SQLite store's.

import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import type { AdmissionTicketConsumed, AdmissionTicketIssue, AdmissionTicketIssued, AdmissionTicketKey, RevisionBarrierClose, RevisionBarrierClosed, RevisionBarrierCompletion } from "../store/revision-tickets.js";
import { checkRevisionWork, requireRevisionOverlap, revisionOverlapEnabled, type RevisionWork, type RevisionWorkInput, type RevisionWorkReservation, type RevisionWorkState } from "../store/revision-work.js";
import { NOW_MS, type PostgresPool, type Transact } from "./postgres-connection.js";
import { revisionGate } from "./postgres-revision-lock.js";

const BARRIER_MS = 30_000;
const MAX_BODY_TIMEOUT_MS = 3_600_000;

const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined);
function id(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error("Invalid admission ticket");
  return value;
}
function ownershipInteger(value: number, minimum = 0, maximum = Number.MAX_SAFE_INTEGER - 1): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error("Invalid ownership integer");
}
async function pendingCount(sql: Transact, deploymentId: string): Promise<number> {
  return Number((await sql("SELECT COUNT(*) AS n FROM studio_admission_tickets WHERE deployment_id = $1 AND state = 'pending'", [deploymentId])).rows[0]?.n);
}

/**
 * Inside the gate: the runtime holds an unexpired active or draining lease and exactly this admission generation of its
 * deployment, then `write` runs in the same transaction. The SQLite store's RevisionOwnership.withAdmission.
 */
async function withAdmission<T>(sql: Transact, identity: RuntimeIdentity, generation: number, write: () => Promise<T>): Promise<T> {
  ownershipInteger(generation, 1);
  const key = runtimeKey(identity);
  if ((await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase IN ('active', 'draining') AND expires_at > ${NOW_MS}`, [key])).rows[0] === undefined) {
    throw new Error("Revision ownership lost");
  }
  if ((await sql("SELECT 1 FROM studio_admission WHERE deployment_id = $1 AND generation = $2 AND identity = $3", [identity.deploymentId, generation, key])).rows[0] === undefined) {
    throw new Error("Revision ownership lost");
  }
  return write();
}
/** Inside the gate: {@link withAdmission} at the runtime's current admission generation. RevisionOwnership.withCurrentAdmission. */
async function withCurrentAdmission<T>(sql: Transact, identity: RuntimeIdentity, write: () => Promise<T>): Promise<T> {
  const deploymentId = own(identity, "deploymentId");
  if (typeof deploymentId !== "string") throw new Error("Revision ownership lost");
  const row = (await sql("SELECT generation FROM studio_admission WHERE deployment_id = $1 AND identity = $2", [deploymentId, runtimeKey(identity)])).rows[0];
  const generation = row === undefined ? undefined : own(row, "generation");
  if (typeof generation !== "number") throw new Error("Revision ownership lost");
  return withAdmission(sql, identity, generation, write);
}
/**
 * The write step of a revision-work reservation, inside the gate that has already checked the lease and the admission
 * generation (store/revision-work.ts insertRevisionWork). A run id already reserved is reported, never overwritten.
 */
async function insertRevisionWork(sql: Transact, work: RevisionWork): Promise<RevisionWorkReservation> {
  const { input } = work;
  const existing = (await sql("SELECT state, attempt_id FROM studio_revision_work WHERE run_id = $1", [input.runId])).rows[0];
  if (existing !== undefined) return { reserved: false, reason: "duplicate", state: existing.state as RevisionWorkState, attemptId: String(existing.attempt_id) };
  const control = (await sql("SELECT mode FROM studio_deployment_control WHERE deployment_id = $1", [input.deploymentId])).rows[0];
  if (control !== undefined && control.mode !== "running") return { reserved: false, reason: "stopped" }; // A stop one runtime wrote is read in the same transaction as the insert.
  const inserted = (await sql(`INSERT INTO studio_revision_work (deployment_id, run_id, runtime_identity, admitted_generation, attempt_id, thread_id, request_json, revision_digest, accepted_at, state)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${NOW_MS}, 'queued') RETURNING accepted_at`,
  [input.deploymentId, input.runId, work.runtimeKey, input.admittedGeneration, input.attemptId, input.threadId ?? null, work.requestJson, input.revisionDigest])).rows[0];
  return { reserved: true, acceptedAt: Number(inserted?.accepted_at) };
}

/**
 * Issues a pending ticket for a request, in the same gate that proves the runtime holds the current admission and an
 * unexpired lease. Refused while an unexpired barrier is held; an expired barrier is released automatically so a crashed
 * deploy never blocks admissions forever. A request id that already has a ticket keeps it.
 */
export async function issueAdmissionTicket(pool: PostgresPool, given: AdmissionTicketIssue): Promise<AdmissionTicketIssued> {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), requestId = id(own(given, "requestId")), runtime = own(given, "runtime") as RuntimeIdentity, timeout = own(given, "bodyTimeoutMs");
  const key = runtimeKey(runtime);
  if (key === null || typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_BODY_TIMEOUT_MS || runtime.deploymentId !== deploymentId) throw new Error("Invalid admission ticket");
  return revisionGate(pool, "issue an admission ticket", deploymentId, (sql) => withCurrentAdmission(sql, runtime, async (): Promise<AdmissionTicketIssued> => {
    await sql(`UPDATE studio_revision_barrier SET state = 'released' WHERE deployment_id = $1 AND state = 'holding' AND deadline_at <= ${NOW_MS}`, [deploymentId]);
    if ((await sql("SELECT 1 FROM studio_revision_barrier WHERE deployment_id = $1 AND state = 'holding'", [deploymentId])).rows[0] !== undefined) return { issued: false, reason: "barrier" };
    const existing = (await sql("SELECT state FROM studio_admission_tickets WHERE deployment_id = $1 AND request_id = $2", [deploymentId, requestId])).rows[0];
    if (existing !== undefined) return { issued: false, reason: "duplicate", state: String(existing.state) };
    const generation = Number((await sql("SELECT generation FROM studio_admission WHERE deployment_id = $1", [deploymentId])).rows[0]?.generation);
    const inserted = (await sql(`INSERT INTO studio_admission_tickets (deployment_id, request_id, switch_generation, runtime_identity, state, created_at, deadline_at, run_id)
      VALUES ($1, $2, $3, $4, 'pending', ${NOW_MS}, ${NOW_MS} + $5, NULL) RETURNING deadline_at`, [deploymentId, requestId, generation, key, timeout])).rows[0];
    return { issued: true, switchGeneration: generation, deadlineAt: Number(inserted?.deadline_at) };
  }));
}

/**
 * Closes ticket issuance for one switch, only against the exact admission generation and owner it names. Reports the tickets
 * still in flight. A holding barrier expires after its 30 second deadline so a killed deploy never wedges future switches.
 */
export async function closeRevisionBarrier(pool: PostgresPool, given: RevisionBarrierClose): Promise<RevisionBarrierClosed> {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), switchId = id(own(given, "switchId")), generation = own(given, "expectedGeneration"), old = own(given, "oldRuntime") as RuntimeIdentity;
  const key = runtimeKey(old);
  if (key === null || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1 || old.deploymentId !== deploymentId) throw new Error("Invalid admission ticket");
  return revisionGate(pool, "close a revision barrier", deploymentId, async (sql): Promise<RevisionBarrierClosed> => {
    const admission = (await sql("SELECT generation, identity FROM studio_admission WHERE deployment_id = $1", [deploymentId])).rows[0];
    if (admission === undefined || Number(admission.generation) !== generation || admission.identity !== key) return { closed: false, reason: "generation" };
    await sql(`UPDATE studio_revision_barrier SET state = 'released' WHERE deployment_id = $1 AND state = 'holding' AND deadline_at <= ${NOW_MS}`, [deploymentId]);
    const held = (await sql("SELECT switch_id FROM studio_revision_barrier WHERE deployment_id = $1 AND state = 'holding'", [deploymentId])).rows[0];
    if (held !== undefined && held.switch_id !== switchId) return { closed: false, reason: "held", switchId: String(held.switch_id) };
    if (held === undefined) {
      await sql(`INSERT INTO studio_revision_barrier (deployment_id, switch_id, expected_generation, old_identity, state, deadline_at) VALUES ($1, $2, $3, $4, 'holding', ${NOW_MS} + $5)
        ON CONFLICT (deployment_id) DO UPDATE SET switch_id = excluded.switch_id, expected_generation = excluded.expected_generation, old_identity = excluded.old_identity,
        state = 'holding', deadline_at = excluded.deadline_at`, [deploymentId, switchId, generation, key, BARRIER_MS]);
    }
    return { closed: true, pendingTickets: await pendingCount(sql, deploymentId) };
  });
}

/** Releases the barrier of exactly this switch; false when it is not the held one. */
export async function releaseRevisionBarrier(pool: PostgresPool, given: { readonly deploymentId: string; readonly switchId: string }): Promise<boolean> {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), switchId = id(own(given, "switchId"));
  return revisionGate(pool, "release a revision barrier", deploymentId, async (sql) =>
    (await sql("UPDATE studio_revision_barrier SET state = 'released' WHERE deployment_id = $1 AND switch_id = $2 AND state = 'holding'", [deploymentId, switchId])).rowCount === 1);
}

/** Cancels a pending ticket on request; false unless it was pending. A ticket past its deadline is never cancelled by anything else. */
export async function cancelAdmissionTicket(pool: PostgresPool, given: AdmissionTicketKey): Promise<boolean> {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), requestId = id(own(given, "requestId"));
  return revisionGate(pool, "cancel an admission ticket", deploymentId, async (sql) =>
    (await sql("UPDATE studio_admission_tickets SET state = 'cancelled' WHERE deployment_id = $1 AND request_id = $2 AND state = 'pending'", [deploymentId, requestId])).rowCount === 1);
}

/**
 * Pending tickets, expired ones included and marked, so a switch can see every body that may still arrive. In issue order:
 * the table has no insertion sequence column, so the order is the issue time, then the row's physical position (a
 * pending ticket is never updated, so that is the order its insert was written in).
 */
export async function pendingAdmissionTickets(pool: PostgresPool, deploymentId: string): Promise<readonly { readonly requestId: string; readonly deadlineAt: number; readonly expired: boolean }[]> {
  const deployment = id(deploymentId);
  return revisionGate(pool, "read pending admission tickets", deployment, async (sql) =>
    (await sql(`SELECT request_id, deadline_at, deadline_at <= ${NOW_MS} AS expired FROM studio_admission_tickets WHERE deployment_id = $1 AND state = 'pending'
      ORDER BY created_at, ctid`, [deployment])).rows
      .map((row) => ({ requestId: String(row.request_id), deadlineAt: Number(row.deadline_at), expired: row.expired === true })));
}

/**
 * Turns a pending ticket into accepted work: the ticket's consumption and the revision-work reservation commit in one gate,
 * under the runtime and generation the ticket was issued for, or neither does. The deadline does not gate this.
 */
export async function consumeAdmissionTicket(pool: PostgresPool, given: AdmissionTicketKey & { readonly work: Omit<RevisionWorkInput, "deploymentId" | "runtime" | "admittedGeneration"> }): Promise<AdmissionTicketConsumed> {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), requestId = id(own(given, "requestId")), work = own(given, "work") as RevisionWorkInput;
  try {
    return await revisionGate(pool, "consume an admission ticket", deploymentId, async (sql): Promise<AdmissionTicketConsumed> => {
      const row = (await sql("SELECT switch_generation, runtime_identity FROM studio_admission_tickets WHERE deployment_id = $1 AND request_id = $2 AND state = 'pending'",
        [deploymentId, requestId])).rows[0];
      if (row === undefined) return { consumed: false, reason: "not_pending" };
      const stored = String(row.runtime_identity), parsed = JSON.parse(stored) as RuntimeIdentity;
      const runtime: RuntimeIdentity = { deploymentId: parsed.deploymentId, revision: parsed.revision, runtimeId: parsed.runtimeId, incarnation: parsed.incarnation };
      if (runtimeKey(runtime) !== stored) throw new Error("Invalid admission ticket");
      const generation = Number(row.switch_generation), checked = checkRevisionWork({ ...work, deploymentId, runtime, admittedGeneration: generation });
      return withAdmission(sql, runtime, generation, async (): Promise<AdmissionTicketConsumed> => {
        // The ticket moves first: if the reservation then fails, the whole transaction, this update included, rolls back.
        if ((await sql("UPDATE studio_admission_tickets SET state = 'consumed', run_id = $1 WHERE deployment_id = $2 AND request_id = $3 AND state = 'pending'",
          [checked.input.runId, deploymentId, requestId])).rowCount !== 1) {
          return { consumed: false, reason: "not_pending" };
        }
        const reserved = await insertRevisionWork(sql, checked);
        if (reserved.reserved) return { consumed: true, acceptedAt: reserved.acceptedAt };
        throw new RefusedConsume(reserved.reason); // Rolls the ticket back; reported below, not thrown to the caller.
      });
    });
  } catch (error) {
    if (error instanceof RefusedConsume) return { consumed: false, reason: error.reason };
    throw error;
  }
}
class RefusedConsume extends Error {
  constructor(readonly reason: "duplicate" | "stopped") { super("Admission ticket refused"); }
}

/** Settles a ticket once Studio answered its request: accepted is consumed, refused is a confirmed cancellation. Unanswered stays pending. */
export async function settleAdmissionTicket(pool: PostgresPool, given: AdmissionTicketKey & { readonly accepted: boolean }): Promise<boolean> {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), requestId = id(own(given, "requestId")), state = own(given, "accepted") === true ? "consumed" : "cancelled";
  return revisionGate(pool, "settle an admission ticket", deploymentId, async (sql) =>
    (await sql("UPDATE studio_admission_tickets SET state = $1 WHERE deployment_id = $2 AND request_id = $3 AND state = 'pending'", [state, deploymentId, requestId])).rowCount === 1);
}

/**
 * Consumes, inside the caller's transaction (the run's link, which holds the deployment's revision lock), the ticket the
 * front issued to this request for `runtime`, when one is still pending; the run id is recorded. No effect unless revision
 * overlap is on.
 */
export async function acceptAdmissionTicket(sql: Transact, runtime: RuntimeIdentity, requestId: string, runId: string): Promise<boolean> {
  const key = runtimeKey(runtime);
  if (!revisionOverlapEnabled() || key === null || typeof requestId !== "string" || requestId.length === 0 || requestId.length > 256) return false;
  return (await sql("UPDATE studio_admission_tickets SET state = 'consumed', run_id = $1 WHERE deployment_id = $2 AND request_id = $3 AND runtime_identity = $4 AND state = 'pending'",
    [runId, runtime.deploymentId, requestId, key])).rowCount === 1;
}

/**
 * One switch's barrier completion: ready once no ticket is pending. Past the barrier's deadline with bodies still pending, the switch
 * aborts: its barrier is released and the pending bodies go on to the old owner, never dropped. Released: not this switch's barrier.
 */
export async function completeRevisionBarrier(pool: PostgresPool, given: { readonly deploymentId: string; readonly switchId: string }): Promise<RevisionBarrierCompletion> {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), switchId = id(own(given, "switchId"));
  return revisionGate(pool, "complete a revision barrier", deploymentId, async (sql): Promise<RevisionBarrierCompletion> => {
    const held = (await sql(`SELECT deadline_at <= ${NOW_MS} AS expired FROM studio_revision_barrier WHERE deployment_id = $1 AND switch_id = $2 AND state = 'holding'`,
      [deploymentId, switchId])).rows[0];
    if (held === undefined) return { state: "released" };
    const pendingTickets = await pendingCount(sql, deploymentId);
    if (pendingTickets === 0) return { state: "ready" };
    if (held.expired !== true) return { state: "waiting", pendingTickets };
    await sql("UPDATE studio_revision_barrier SET state = 'released' WHERE deployment_id = $1 AND switch_id = $2 AND state = 'holding'", [deploymentId, switchId]);
    return { state: "aborted", pendingTickets };
  });
}
