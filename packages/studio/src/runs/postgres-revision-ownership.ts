// Revision ownership on the Postgres run store: the SQLite store's gates (store/revision-ownership.ts) method for method,
// on the same ledger tables in the store's schema. Every gate is one transaction under the deployment's revision lock
// (postgres-revision-lock.ts), so the lease fence, the admission CAS, its append-only ledger row and the caller's run
// write commit together or not at all. Leases are the store's one studio_runtime_leases table, written with the same
// statements and fences as postgres-runtime-leases.ts; a gate locks the lease row it checks, so a lease writer that does
// not take the revision lock still waits for the gate. Gate callbacks receive the gate's statement function and must run
// every write of theirs through it. A gate entered from inside another gate of the same instance is refused instead of
// waiting on its own lock.

import { AsyncLocalStorage } from "node:async_hooks";
import type { StudioRunOwner } from "./run-index.js";
import {
  copyRuntimeIdentity, floorAnchorKey, revisionOwner, runtimeKey,
  type ElectionRequest, type FloorAnchor, type LedgerEntry, type RevisionEvidence, type RuntimeIdentity
} from "../store/revision-ownership.js";
import { NOW_MS, type PostgresPool, type Transact } from "./postgres-connection.js";
import { revisionGate } from "./postgres-revision-lock.js";
import { assertAdmissionPreconditions } from "./postgres-revision-eligibility.js";
import { revisionOverlapEnabled } from "../store/revision-work.js";
import { RUNTIME_LEASE_MAX_MS, RUNTIME_LEASE_MIN_MS } from "./runtime-leases.js";

const LIVE = `phase IN ('prepared', 'active', 'draining') AND expires_at > ${NOW_MS}`;
const SERVING = `phase IN ('active', 'draining') AND expires_at > ${NOW_MS}`;

function integer(value: number, minimum = 0, maximum = Number.MAX_SAFE_INTEGER - 1): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error("Invalid ownership integer");
}
function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error("Invalid ownership text");
  return value;
}
function nullable(value: unknown): string | null {
  return value === null ? null : text(value);
}
function ownField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}
function lost(): never {
  throw new Error("Revision ownership lost");
}
function changed(count: number | null): void {
  if (count !== 1) lost();
}

async function registerLease(sql: Transact, identity: RuntimeIdentity, milliseconds: number): Promise<number> {
  integer(milliseconds, RUNTIME_LEASE_MIN_MS, RUNTIME_LEASE_MAX_MS);
  await sql(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase)
    VALUES ($1, $2, 1, ${NOW_MS} + $3, 'prepared')`, [runtimeKey(identity), identity.deploymentId, milliseconds]);
  return 1;
}

/** The deployment's ledger evidence inside a transaction the caller holds (and whose revision lock it took). */
export async function readRevisionEvidenceInTransaction(sql: Transact, deploymentId: string): Promise<RevisionEvidence> {
  text(deploymentId);
  const row = async (statement: string) => (await sql(statement, [deploymentId])).rows[0];
  const pair = (value: Record<string, unknown> | undefined) => {
    if (value === undefined) return null;
    const generation = ownField(value, "generation");
    if (typeof generation !== "number") throw new Error("Invalid revision admission");
    integer(generation, 1);
    return Object.freeze({ generation, owner: text(ownField(value, "identity")) });
  };
  // A Postgres store is always at the ledger schema (migration 6): every ledger table exists and no version row is kept.
  const admission = pair(await row("SELECT generation, identity FROM studio_admission WHERE deployment_id = $1"));
  const observed = pair(await row("SELECT generation, identity FROM studio_admission_base WHERE deployment_id = $1"));
  const marker = await row("SELECT anchor, floor, ticket FROM studio_admission_floor WHERE deployment_id = $1");
  const floor = marker === undefined ? null : Object.freeze({ anchor: text(ownField(marker, "anchor")), floor: Number(ownField(marker, "floor")), ticket: text(ownField(marker, "ticket")) });
  const ledger: LedgerEntry[] = (await sql(`SELECT generation, operation_id, identity, expected_identity, ticket, binding FROM studio_admission_ledger
    WHERE deployment_id = $1 ORDER BY generation`, [deploymentId])).rows.map((entry) => Object.freeze({
    generation: Number(ownField(entry, "generation")), operationId: nullable(ownField(entry, "operation_id")), owner: text(ownField(entry, "identity")),
    expectedOwner: nullable(ownField(entry, "expected_identity")), ticket: nullable(ownField(entry, "ticket")), binding: nullable(ownField(entry, "binding"))
  }));
  // Contiguous from its anchor (floor marker, observed legacy base or 1), each edge naming its exact predecessor; the tail is admission.
  if ((floor !== null && observed !== null) || (floor !== null && (!Number.isSafeInteger(floor.floor) || floor.floor < 0))) throw new Error("Inconsistent revision floor");
  let previous: { generation: number; owner: string | null } = floor !== null ? { generation: floor.floor, owner: null } : observed ?? { generation: 0, owner: null };
  for (const [index, entry] of ledger.entries()) {
    if (entry.generation !== previous.generation + 1 || entry.expectedOwner !== previous.owner ||
        (index === 0 && floor !== null ? entry.ticket !== floor.ticket : entry.ticket !== null)) throw new Error("Incomplete revision ledger");
    previous = entry;
  }
  if ((admission?.generation ?? null) !== (previous.owner === null ? null : previous.generation) || (admission?.owner ?? null) !== previous.owner) {
    throw new Error("Unexplained revision admission");
  }
  const liveLease = admission !== null && (await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND deployment_id = $2
    AND phase = 'active' AND expires_at > ${NOW_MS}`, [admission.owner, deploymentId])).rows[0] !== undefined;
  return Object.freeze({ ownership: "ledger", admission, observed, floor, ledger: Object.freeze(ledger), liveLease });
}

/** One coherent read of the deployment's managed namespace, under its revision lock. Inconsistent history throws. */
export async function readRevisionEvidence(pool: PostgresPool, deploymentId: string): Promise<RevisionEvidence> {
  text(deploymentId);
  return revisionGate(pool, "read revision evidence", deploymentId, (sql) => readRevisionEvidenceInTransaction(sql, deploymentId));
}

/** Checks Studio ownership inside the caller's transaction (core's write), which holds the deployment's revision lock. */
export async function guardRevisionOwnership(sql: Transact, runId: string, expectedOwner: unknown): Promise<void> {
  const attempt = ownField(expectedOwner, "attempt");
  const given = ownField(expectedOwner, "runtime");
  if (typeof attempt !== "string" || given === null || typeof given !== "object") lost();
  const runtime: RuntimeIdentity = Object.assign(Object.create(null), {
    deploymentId: ownField(given, "deploymentId"), revision: ownField(given, "revision"),
    runtimeId: ownField(given, "runtimeId"), incarnation: ownField(given, "incarnation")
  });
  let key: string | null;
  try {
    key = runtimeKey(runtime);
  } catch {
    lost();
  }
  if (key === null || (await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND ${SERVING} FOR SHARE`, [key])).rows[0] === undefined ||
    (await sql("SELECT 1 FROM studio_runs WHERE id = $1 AND owner_attempt = $2 AND owner_runtime = $3 FOR UPDATE", [runId, attempt, key])).rows[0] === undefined) lost();
}

/** A gate callback: every write it makes goes through the gate's statement function. */
export type RevisionGateWrite<T> = (sql: Transact) => T | Promise<T>;

/** The revision gates over one Postgres store's pool. */
export class PostgresRevisionOwnership {
  private readonly inGate = new AsyncLocalStorage<true>();
  constructor(private readonly pool: PostgresPool) {}

  register(identity: RuntimeIdentity, milliseconds: number): Promise<number> {
    return this.attempt(() => {
      integer(milliseconds, RUNTIME_LEASE_MIN_MS, RUNTIME_LEASE_MAX_MS);
      runtimeKey(identity);
      return this.gate("register a runtime lease", identity.deploymentId, (sql) => registerLease(sql, identity, milliseconds));
    });
  }

  renew(identity: RuntimeIdentity, sequence: number, milliseconds: number): Promise<number> {
    return this.attempt(() => {
      integer(sequence, 1);
      integer(milliseconds, RUNTIME_LEASE_MIN_MS, RUNTIME_LEASE_MAX_MS);
      const key = runtimeKey(identity);
      return this.gate("renew a runtime lease", identity.deploymentId, async (sql) => {
        changed((await sql(`UPDATE studio_runtime_leases SET sequence = sequence + 1, expires_at = ${NOW_MS} + $1
          WHERE identity = $2 AND sequence = $3 AND ${LIVE}`, [milliseconds, key, sequence])).rowCount);
        return sequence + 1;
      });
    });
  }

  revoke(identity: RuntimeIdentity, sequence: number): Promise<number> {
    return this.attempt(() => {
      integer(sequence, 1);
      const key = runtimeKey(identity);
      return this.gate("end a runtime lease", identity.deploymentId, async (sql) => {
        changed((await sql(`UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1
          WHERE identity = $1 AND sequence = $2 AND phase IN ('prepared', 'active', 'draining')`, [key, sequence])).rowCount);
        return sequence + 1;
      });
    });
  }

  /** Elects identity at expected generation; the exact request/receipt/predecessor ledger row commits with the admission CAS or neither does. */
  activate(identity: RuntimeIdentity, generation: number, sequence: number, registerMilliseconds?: number, election: ElectionRequest = {}): Promise<number> {
    return this.attempt(() => {
      identity = copyRuntimeIdentity(identity);
      integer(generation);
      integer(sequence, 1);
      const operationId = ownField(election, "operationId"), ticket = ownField(election, "ticket"), binding = ownField(election, "binding");
      const given = ownField(election, "expectedOwner"), anchor = ownField(election, "anchor");
      const expectedOwner = given === undefined ? undefined : given === null ? null : runtimeKey(copyRuntimeIdentity(given as RuntimeIdentity));
      const anchorKey = anchor === undefined ? undefined : floorAnchorKey(anchor as FloorAnchor);
      const carriedStop = ownField(election, "carriedStop") === true;
      for (const value of [operationId, ticket, binding]) if (value !== undefined) text(value);
      const deploymentId = identity.deploymentId;
      return this.gate("elect a revision admission", deploymentId, async (sql) => {
        // Optional boot registration rolls back with a refused admission CAS.
        if (registerMilliseconds !== undefined) await registerLease(sql, identity, registerMilliseconds);
        const key = runtimeKey(identity);
        const row = (await sql(`SELECT sequence FROM studio_runtime_leases WHERE identity = $1 AND ${LIVE} FOR UPDATE`, [key])).rows[0];
        if (row === undefined || Number(row.sequence) !== sequence) lost();
        const current = (await sql("SELECT identity FROM studio_admission WHERE deployment_id = $1", [deploymentId])).rows[0];
        const marker = (await sql("SELECT anchor, floor, ticket FROM studio_admission_floor WHERE deployment_id = $1", [deploymentId])).rows[0];
        const predecessor = current === undefined ? null : text(ownField(current, "identity"));
        if (expectedOwner !== undefined && expectedOwner !== predecessor) lost();
        // Discard orphaned pending tickets of dead (expired/revoked lease) or superseded incarnations
        // before checking preconditions (C1273), while keeping a live predecessor's pending tickets intact.
        if (revisionOverlapEnabled() && predecessor !== null) {
          await sql(`UPDATE studio_admission_tickets SET state = 'cancelled'
            WHERE deployment_id = $1 AND state = 'pending'
              AND (runtime_identity <> $2 OR NOT EXISTS (
                SELECT 1 FROM studio_runtime_leases l WHERE l.identity = studio_admission_tickets.runtime_identity
                  AND l.phase IN ('prepared', 'active', 'draining') AND l.expires_at > ${NOW_MS}
              ))`, [deploymentId, predecessor]);
        }
        await assertAdmissionPreconditions(sql, deploymentId, identity.revision, generation, predecessor, carriedStop); // only with revision overlap on
        const explained = (await sql("SELECT generation, identity FROM studio_admission_ledger WHERE deployment_id = $1 ORDER BY generation DESC LIMIT 1", [deploymentId])).rows[0] ??
          (await sql("SELECT generation, identity FROM studio_admission_base WHERE deployment_id = $1", [deploymentId])).rows[0];
        if (current === undefined) {
          // A ticketed floor elects only floor+1 with the installed A/ticket; an unmarked store keeps the legacy zero bootstrap.
          // Either way, like installFloor, only a deployment with no observed base or ledger history bootstraps.
          if (explained !== undefined || (marker === undefined ? generation !== 0 || ticket !== undefined || anchorKey !== undefined
            : marker.ticket !== ticket || marker.anchor !== anchorKey || Number(marker.floor) !== generation)) lost();
        } else if (ticket !== undefined || anchorKey !== undefined || explained === undefined || Number(explained.generation) !== generation || explained.identity !== predecessor) {
          lost(); // Never build on an admission the append-only history cannot explain (an unledgered jump).
        }
        // The ledger row comes first: the admission trigger refuses any write without it, and a failed CAS rolls both back.
        await sql(`INSERT INTO studio_admission_ledger (deployment_id, generation, operation_id, identity, expected_identity, ticket, binding)
          VALUES ($1, $2, $3, $4, $5, $6, $7)`, [deploymentId, generation + 1, operationId === undefined ? null : String(operationId), key, predecessor,
          ticket === undefined ? null : String(ticket), binding === undefined ? null : String(binding)]);
        changed((current === undefined
          ? await sql("INSERT INTO studio_admission (deployment_id, generation, identity) VALUES ($1, $2, $3)", [deploymentId, generation + 1, key])
          : await sql("UPDATE studio_admission SET generation = generation + 1, identity = $1 WHERE deployment_id = $2 AND generation = $3", [key, deploymentId, generation])).rowCount);
        await sql("UPDATE studio_runtime_leases SET phase = 'draining' WHERE deployment_id = $1 AND phase = 'active'", [deploymentId]);
        await sql("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = $1", [key]);
        if (revisionOverlapEnabled()) {
          await sql("UPDATE studio_revision_barrier SET state = 'released' WHERE deployment_id = $1 AND state = 'holding' AND expected_generation = $2", [deploymentId, generation]);
        }
        return generation + 1;
      });
    });
  }

  /** Installs the R-bound floor envelope A + its first ticket on a store with no managed admission history; ordinary rows stay. Exact replay is unchanged. */
  installFloor(anchor: FloorAnchor, ticket: string): Promise<void> {
    return this.attempt(() => {
      const key = floorAnchorKey(anchor), deploymentId = text(ownField(anchor, "deploymentId")), floor = ownField(anchor, "floor");
      text(ticket);
      return this.gate("install a revision floor", deploymentId, async (sql) => {
        const marker = (await sql("SELECT anchor, ticket FROM studio_admission_floor WHERE deployment_id = $1", [deploymentId])).rows[0];
        if (marker !== undefined) {
          if (marker.anchor === key && marker.ticket === ticket) return;
          throw new Error("Revision floor mismatch");
        }
        for (const table of ["studio_admission", "studio_admission_ledger", "studio_admission_base"]) {
          if ((await sql(`SELECT 1 FROM ${table} WHERE deployment_id = $1`, [deploymentId])).rows[0] !== undefined) throw new Error("Revision floor store already initialized");
        }
        await sql("INSERT INTO studio_admission_floor (deployment_id, anchor, floor, ticket) VALUES ($1, $2, $3, $4)", [deploymentId, key, floor as number, ticket]);
      });
    });
  }

  /** Absent-admission CAS of exactly A + the old installed ticket to its replacement; a replay of the same replacement is unchanged. */
  replaceTicket(anchor: FloorAnchor, previous: string, next: string): Promise<void> {
    return this.attempt(() => {
      const key = floorAnchorKey(anchor), deploymentId = text(ownField(anchor, "deploymentId"));
      if (text(previous) === text(next)) throw new Error("Revision ticket replacement must change the ticket");
      return this.gate("replace a revision ticket", deploymentId, async (sql) => {
        const marker = (await sql("SELECT anchor, ticket FROM studio_admission_floor WHERE deployment_id = $1", [deploymentId])).rows[0];
        if (marker === undefined || marker.anchor !== key) throw new Error("Revision floor mismatch");
        if (marker.ticket === next) return;
        if (marker.ticket !== previous || (await sql("SELECT 1 FROM studio_admission WHERE deployment_id = $1", [deploymentId])).rows[0] !== undefined ||
            (await sql("SELECT 1 FROM studio_admission_ledger WHERE deployment_id = $1", [deploymentId])).rows[0] !== undefined) lost();
        changed((await sql("UPDATE studio_admission_floor SET ticket = $1 WHERE deployment_id = $2 AND ticket = $3", [next, deploymentId, previous])).rowCount);
      });
    });
  }

  /** Bind a deployment stamp to its persisted active incarnation, never to an arbitrary lease.
   * No admission row preserves legacy startup; existing but mismatched/lost authority fails closed.
   * This is a snapshot only: the recorder rechecks current admission when it starts the attempt.
   */
  activeRuntime(deploymentId: string, revision: number): Promise<RuntimeIdentity | undefined> {
    return this.attempt(() => this.gate("read the active runtime", deploymentId, async (sql) => {
      const row = (await sql("SELECT identity FROM studio_admission WHERE deployment_id = $1", [deploymentId])).rows[0];
      if (row === undefined) return undefined;
      const key = ownField(row, "identity");
      if (typeof key !== "string") lost();
      const runtime = copyRuntimeIdentity(JSON.parse(key) as RuntimeIdentity);
      if (runtime.deploymentId !== deploymentId || runtime.revision !== revision || runtimeKey(runtime) !== key ||
          (await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND deployment_id = $2
            AND phase = 'active' AND expires_at > ${NOW_MS}`, [key, deploymentId])).rows[0] === undefined) lost();
      return runtime;
    }));
  }

  /** Resolve the current generation and recheck it atomically with the write, in one gate. */
  withCurrentAdmission<T>(identity: RuntimeIdentity, write: RevisionGateWrite<T>): Promise<T> {
    return this.attempt(() => {
      const deploymentId = ownField(identity, "deploymentId");
      if (typeof deploymentId !== "string") lost();
      const key = runtimeKey(identity);
      return this.gate("write under the current admission", deploymentId, async (sql) => {
        const row = (await sql("SELECT generation FROM studio_admission WHERE deployment_id = $1 AND identity = $2", [deploymentId, key])).rows[0];
        const generation = ownField(row, "generation");
        if (typeof generation !== "number") lost();
        integer(generation, 1);
        return this.write(sql, identity, async () => {
          if ((await sql("SELECT 1 FROM studio_admission WHERE deployment_id = $1 AND generation = $2 AND identity = $3", [deploymentId, generation, key])).rows[0] === undefined) lost();
        }, write);
      });
    });
  }

  /**
   * Throws unless `identity` is its deployment's current admitted generation and holds a live lease. It writes nothing:
   * called inside a transaction the caller already holds, it is checked atomically with that transaction's writes.
   */
  async assertCurrentAdmission(sql: Transact, identity: RuntimeIdentity): Promise<void> {
    const runtime = copyRuntimeIdentity(identity);
    const key = runtimeKey(runtime);
    const deploymentId = ownField(runtime, "deploymentId");
    if (typeof deploymentId !== "string" ||
        (await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND ${SERVING} FOR SHARE`, [key])).rows[0] === undefined ||
        (await sql("SELECT 1 FROM studio_admission WHERE deployment_id = $1 AND identity = $2", [deploymentId, key])).rows[0] === undefined) {
      lost();
    }
  }

  withAdmission<T>(identity: RuntimeIdentity, generation: number, write: RevisionGateWrite<T>): Promise<T> {
    return this.attempt(() => {
      integer(generation, 1);
      const key = runtimeKey(identity);
      return this.gate("write under an admission", identity.deploymentId, (sql) => this.write(sql, identity, async () => {
        if ((await sql("SELECT 1 FROM studio_admission WHERE deployment_id = $1 AND generation = $2 AND identity = $3", [identity.deploymentId, generation, key])).rows[0] === undefined) lost();
      }, write));
    });
  }

  withAttempt<T>(runId: string, owner: StudioRunOwner, write: RevisionGateWrite<T>): Promise<T> {
    return this.attempt(() => {
      const expected = revisionOwner(owner);
      if (expected === undefined) throw new Error("Revision identity required");
      const key = runtimeKey(expected.runtime);
      return this.gate("write under a run attempt", expected.runtime.deploymentId, (sql) => this.write(sql, expected.runtime, async () => {
        if ((await sql("SELECT 1 FROM studio_runs WHERE id = $1 AND owner_attempt = $2 AND owner_runtime = $3 FOR UPDATE", [runId, expected.attempt, key])).rows[0] === undefined) lost();
      }, write));
    });
  }

  /**
   * Transfer or end only this boot's accepted queue, even after admission moves on. A run with accepted work is this
   * runtime's when its work row (studio_revision_work, whose owner the adoption gate moves) names it, read and locked in this
   * gate. Only a run with no work row falls back to `policyJson`, the run's stored policy (its `queuedBy` names the boot that
   * accepted it), which the caller reads from where the policy lives: outside this transaction, so it is advice the work row
   * outranks.
   */
  withQueuedRun<T>(runId: string, identity: RuntimeIdentity, policyJson: string | undefined, write: RevisionGateWrite<T>): Promise<T> {
    return this.attempt(() => {
      const runtime = copyRuntimeIdentity(identity);
      return this.gate("write under a queued run", runtime.deploymentId, (sql) => this.write(sql, runtime, async () => {
        const queued = (await sql("SELECT 1 FROM studio_runs WHERE id = $1 AND status = 'queued' AND owner_attempt IS NULL FOR UPDATE", [runId])).rows[0] !== undefined;
        if (!queued) lost();
        const work = (await sql("SELECT runtime_identity FROM studio_revision_work WHERE run_id = $1 AND state = 'queued' FOR UPDATE", [runId])).rows[0];
        if (work !== undefined) {
          if (ownField(work, "runtime_identity") !== runtimeKey(runtime)) lost();
          return;
        }
        const given = typeof policyJson === "string" ? ownField(ownField(JSON.parse(policyJson), "queuedBy"), "runtime") : undefined;
        if (given === undefined || runtimeKey(copyRuntimeIdentity(given as RuntimeIdentity)) !== runtimeKey(runtime)) lost();
      }, write));
    });
  }

  /** Recheck the same queued incarnation and revoke its expired lease in the recovery write. `policyJson` as for withQueuedRun. */
  withExpiredQueue(runId: string, identity: RuntimeIdentity, policyJson: string | undefined, recover: RevisionGateWrite<boolean>): Promise<boolean> {
    return this.attempt(() => {
      const runtime = copyRuntimeIdentity(identity);
      const key = runtimeKey(runtime);
      return this.gate("recover an expired queue", runtime.deploymentId, async (sql) => {
        if ((await sql("SELECT 1 FROM studio_runs WHERE id = $1 AND status = 'queued' AND owner_attempt IS NULL FOR UPDATE", [runId])).rows[0] === undefined) return false;
        if (typeof policyJson !== "string") return false;
        const given = ownField(ownField(JSON.parse(policyJson), "queuedBy"), "runtime");
        if (given === undefined || runtimeKey(copyRuntimeIdentity(given as RuntimeIdentity)) !== key) return false;
        const revoked = (await sql(`UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1
          WHERE identity = $1 AND phase IN ('prepared', 'active', 'draining') AND expires_at <= ${NOW_MS}`, [key])).rowCount;
        if (revoked !== 1 && (await sql("SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase = 'revoked'", [key])).rows[0] === undefined) return false;
        return recover(sql);
      });
    });
  }

  private async write<T>(sql: Transact, identity: RuntimeIdentity, check: () => Promise<void>, write: RevisionGateWrite<T>): Promise<T> {
    if ((await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND ${SERVING} FOR SHARE`, [runtimeKey(identity)])).rows[0] === undefined) lost();
    await check();
    return write(sql);
  }

  /** One gate of this instance; entering a gate from inside another one is refused, never a wait on its own lock. */
  private gate<T>(operation: string, deploymentId: string, body: (sql: Transact) => Promise<T>): Promise<T> {
    if (this.inGate.getStore() === true) throw new Error("Revision gates cannot nest");
    return this.inGate.run(true, () => revisionGate(this.pool, operation, deploymentId, body));
  }

  /** Validation errors reject the returned promise, as every other refusal does. */
  private async attempt<T>(body: () => Promise<T>): Promise<T> {
    return body();
  }
}
