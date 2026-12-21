import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { revisionOverlapEnabled } from "./revision-work.js";
import type { SqliteConnection } from "./sqlite.js";

// The admission CAS's control and owner preconditions, and the read-only Core capability/eligibility port
// (agreed with the EE adapter). Nothing here writes. `present` is true with revision overlap on: the front's ticket handshake is wired.
const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

/** Why a deployment is not eligible for a revision switch. */
export type RevisionIneligibleReason = "stopped" | "ownership-lost" | "generation" | "draining" | "unsupported-capability" | "no-store";
/** The Core store a revision switch runs against: its kind and a value-free identity. */
export interface RevisionCoreStore { readonly kind: "sqlite" | "postgres"; readonly id: string }
/** Whether a deployment is eligible for a revision switch: eligible with its generation, or ineligible with the reason. */
export type RevisionEligibility = { readonly eligible: true; readonly generation: number } | { readonly eligible: false; readonly reason: RevisionIneligibleReason };
/** The read-only Core port that reports its revision capability and a deployment's eligibility. */
export interface RevisionCorePort {
  capability(): Promise<{ readonly present: boolean; readonly store?: RevisionCoreStore }>;
  eligibility(deploymentId: string): Promise<RevisionEligibility>;
}

const short = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 16);
/** A stable, value-free store identity: a digest of the SQLite file's real path, device and inode, or of postgres host:port/db. */
export function revisionStoreId(store: { readonly kind: "sqlite"; readonly location: string } | { readonly kind: "postgres"; readonly host: string; readonly port: number; readonly database: string }): string {
  if (store.kind === "postgres") return short(`${store.host}:${store.port}/${store.database}`);
  const real = realpathSync(store.location), stat = statSync(real, { bigint: true });
  return short(`${real}\u0000${stat.dev}\u0000${stat.ino}`);
}

/**
 * Inside the admission CAS's transaction, for a cutover (admission moving to another revision) with revision overlap on: the deployment
 * runs (or the candidate carries its stop), any held barrier names this generation and predecessor, and no admission ticket is pending.
 */
export function assertAdmissionPreconditions(db: Pick<SqliteConnection, "prepare">, deploymentId: string, revision: number, generation: number, predecessor: string | null,
  carriedStop = false): void {
  if (!revisionOverlapEnabled() || predecessor === null || (JSON.parse(predecessor) as { revision: unknown }).revision === revision) return;
  const control = db.prepare("SELECT mode FROM studio_deployment_control WHERE deployment_id = ?").get(deploymentId);
  // A stopped deployment moves to no other revision while its admitted boot holds a live lease. Once that lease lapsed (the boot is
  // gone, its container removed), the stop stays in this row and binds the boot admitted next, so that admission is allowed.
  // so is the admission of a candidate that carries the stop (it booted stopped, as a redeploy of a stopped deployment
  // starts it): it takes over stopped, the row is untouched, and new runs stay refused until a start. Only this refusal is lifted.
  if (control !== undefined && control.mode !== "running" && carriedStop !== true &&
      db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase IN ('prepared', 'active', 'draining') AND expires_at > ${NOW}`).get(predecessor) !== undefined) {
    throw new Error("Revision admission refused: stopped");
  }
  const barrier = db.prepare("SELECT expected_generation, old_identity FROM studio_revision_barrier WHERE deployment_id = ? AND state = 'holding'").get(deploymentId);
  if (barrier !== undefined && (barrier.expected_generation !== generation || barrier.old_identity !== predecessor)) throw new Error("Revision admission refused: generation");
  // Only pending tickets owned by a currently live runtime lease of the admitted predecessor block cutover (C1273).
  // Pending tickets left behind by an OOM-killed or superseded incarnation whose lease is dead or no longer the
  // predecessor cannot complete and must never wedge future deployments.
  if (db.prepare(`SELECT 1 FROM studio_admission_tickets t
      WHERE t.deployment_id = ? AND t.state = 'pending' AND t.runtime_identity = ?
        AND EXISTS (SELECT 1 FROM studio_runtime_leases l WHERE l.identity = t.runtime_identity
          AND l.phase IN ('prepared', 'active', 'draining') AND l.expires_at > ${NOW})
      LIMIT 1`).get(deploymentId, predecessor) !== undefined) {
    throw new Error("Revision admission refused: tickets");
  }
}

/** The Core port over one store. Flag off: no capability, and every deployment is ineligible (`unsupported-capability`). */
export function revisionCorePort(store: { readonly location: string; readonly sqlite: SqliteConnection }): RevisionCorePort {
  const fileBacked = store.location !== ":memory:" && store.location !== "";
  return {
    capability: async () => Object.freeze(revisionOverlapEnabled() && fileBacked
      ? { present: true, store: Object.freeze({ kind: "sqlite" as const, id: revisionStoreId({ kind: "sqlite", location: store.location }) }) } : { present: false }),
    eligibility: async (deploymentId: string): Promise<RevisionEligibility> => {
      if (typeof deploymentId !== "string" || deploymentId.length === 0 || deploymentId.length > 256) throw new Error("Invalid deployment id");
      const refuse = (reason: RevisionIneligibleReason): RevisionEligibility => Object.freeze({ eligible: false, reason });
      if (!revisionOverlapEnabled()) return refuse("unsupported-capability");
      if (!fileBacked) return refuse("no-store");
      const db = store.sqlite;
      db.exec("BEGIN;"); // one read snapshot; writes nothing
      try {
        const control = db.prepare("SELECT mode FROM studio_deployment_control WHERE deployment_id = ?").get(deploymentId);
        if (control !== undefined && control.mode !== "running") return refuse("stopped");
        const admission = db.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(deploymentId);
        if (admission === undefined) return refuse("generation");
        const lease = db.prepare(`SELECT phase, expires_at > ${NOW} AS live FROM studio_runtime_leases WHERE identity = ?`).get(String(admission.identity));
        if (lease === undefined || Number(lease.live) !== 1 || (lease.phase !== "active" && lease.phase !== "draining")) return refuse("ownership-lost");
        if (lease.phase === "draining") return refuse("draining");
        const barrier = db.prepare("SELECT expected_generation FROM studio_revision_barrier WHERE deployment_id = ? AND state = 'holding'").get(deploymentId);
        if (barrier !== undefined && barrier.expected_generation !== admission.generation) return refuse("generation");
        return Object.freeze({ eligible: true, generation: Number(admission.generation) });
      } finally { db.exec("COMMIT;"); }
    }
  };
}
