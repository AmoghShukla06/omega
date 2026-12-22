// The admission CAS's control and owner preconditions, and the read-only Core capability/eligibility port, on the
// Postgres run store: the SQLite store's checks (store/revision-eligibility.ts) statement for statement, on the same
// ledger tables in the store's schema. Nothing here writes. The port reads under the deployment's revision lock, so it
// never sees half a gate; the preconditions run inside the admission CAS's own gate.

import { revisionOverlapEnabled } from "../store/revision-work.js";
import {
  revisionStoreId, type RevisionCorePort, type RevisionEligibility, type RevisionIneligibleReason
} from "../store/revision-eligibility.js";
import { NOW_MS, type PostgresPool, type Transact } from "./postgres-connection.js";
import { revisionGate } from "./postgres-revision-lock.js";

/**
 * Inside the admission CAS's transaction, for a cutover (admission moving to another revision) with revision overlap on: the deployment
 * runs (or the candidate carries its stop), any held barrier names this generation and predecessor, and no admission ticket is pending.
 */
export async function assertAdmissionPreconditions(sql: Transact, deploymentId: string, revision: number, generation: number, predecessor: string | null,
  carriedStop = false): Promise<void> {
  if (!revisionOverlapEnabled() || predecessor === null || (JSON.parse(predecessor) as { revision: unknown }).revision === revision) return;
  const control = (await sql("SELECT mode FROM studio_deployment_control WHERE deployment_id = $1", [deploymentId])).rows[0];
  // As on SQLite: refused only while the admitted boot holds a live lease; a lapsed one's stop binds the boot admitted next, and a
  // candidate that carries the stop (it booted stopped) is admitted stopped, the row untouched.
  if (control !== undefined && control.mode !== "running" && carriedStop !== true && (await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase IN ('prepared', 'active', 'draining') AND expires_at > ${NOW_MS}`,
    [predecessor])).rows[0] !== undefined) {
    throw new Error("Revision admission refused: stopped");
  }
  const barrier = (await sql("SELECT expected_generation, old_identity FROM studio_revision_barrier WHERE deployment_id = $1 AND state = 'holding'", [deploymentId])).rows[0];
  if (barrier !== undefined && (Number(barrier.expected_generation) !== generation || barrier.old_identity !== predecessor)) throw new Error("Revision admission refused: generation");
  // Only pending tickets owned by a currently live runtime lease of the admitted predecessor block cutover (C1273).
  if ((await sql(`SELECT 1 FROM studio_admission_tickets t
      WHERE t.deployment_id = $1 AND t.state = 'pending' AND t.runtime_identity = $2
        AND EXISTS (SELECT 1 FROM studio_runtime_leases l WHERE l.identity = t.runtime_identity
          AND l.phase IN ('prepared', 'active', 'draining') AND l.expires_at > ${NOW_MS})
      LIMIT 1`, [deploymentId, predecessor])).rows[0] !== undefined) {
    throw new Error("Revision admission refused: tickets");
  }
}

/** Where the store lives, for its value-free id only: never the URL, a user or a password. */
export interface PostgresRevisionStore {
  readonly pool: PostgresPool;
  readonly host: string;
  readonly port: number;
  readonly database: string;
}

/** The Core port over one Postgres store. Flag off: no capability, and every deployment is ineligible (`unsupported-capability`). */
export function revisionCorePort(store: PostgresRevisionStore): RevisionCorePort {
  const { pool, host, port, database } = store;
  return {
    capability: async () => Object.freeze(revisionOverlapEnabled()
      ? { present: true, store: Object.freeze({ kind: "postgres" as const, id: revisionStoreId({ kind: "postgres", host, port, database }) }) } : { present: false }),
    eligibility: async (deploymentId: string): Promise<RevisionEligibility> => {
      if (typeof deploymentId !== "string" || deploymentId.length === 0 || deploymentId.length > 256) throw new Error("Invalid deployment id");
      const refuse = (reason: RevisionIneligibleReason): RevisionEligibility => Object.freeze({ eligible: false, reason });
      if (!revisionOverlapEnabled()) return refuse("unsupported-capability");
      // One read under the deployment's revision lock; writes nothing.
      return revisionGate(pool, "read revision eligibility", deploymentId, async (sql) => {
        const control = (await sql("SELECT mode FROM studio_deployment_control WHERE deployment_id = $1", [deploymentId])).rows[0];
        if (control !== undefined && control.mode !== "running") return refuse("stopped");
        const admission = (await sql("SELECT generation, identity FROM studio_admission WHERE deployment_id = $1", [deploymentId])).rows[0];
        if (admission === undefined) return refuse("generation");
        const lease = (await sql(`SELECT phase, expires_at > ${NOW_MS} AS live FROM studio_runtime_leases WHERE identity = $1`, [String(admission.identity)])).rows[0];
        if (lease === undefined || lease.live !== true || (lease.phase !== "active" && lease.phase !== "draining")) return refuse("ownership-lost");
        if (lease.phase === "draining") return refuse("draining");
        const barrier = (await sql("SELECT expected_generation FROM studio_revision_barrier WHERE deployment_id = $1 AND state = 'holding'", [deploymentId])).rows[0];
        if (barrier !== undefined && Number(barrier.expected_generation) !== Number(admission.generation)) return refuse("generation");
        return Object.freeze({ eligible: true, generation: Number(admission.generation) });
      });
    }
  };
}
