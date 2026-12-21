/** Reconcile one or more worker pools against the swarm queue's live pressure. */
import { MachineError } from "./types.js";
import type {
  SwarmPoolReconcileReport as PoolReport,
  SwarmPoolWorkload,
  SwarmWorkerPool,
} from "./swarm-pool.js";

export type SwarmPoolWorkloadSource =
  SwarmPoolWorkload | (() => SwarmPoolWorkload | Promise<SwarmPoolWorkload>);

export interface SwarmPoolReconcilerOptions {
  readonly pools: readonly SwarmWorkerPool[];
  readonly workload: SwarmPoolWorkloadSource;
}

export interface SwarmPoolReconcilerReport {
  readonly workload: SwarmPoolWorkload;
  readonly pools: readonly PoolReport[];
  readonly skippedOverlap: boolean;
}

export interface SwarmPoolReconciler {
  reconcile(): Promise<SwarmPoolReconcilerReport>;
}

/**
 * Drive every configured pool from one queue snapshot. Pool reconciliation itself is serialized,
 * and this outer guard prevents two timers from observing different pressure snapshots at once.
 */
export function createSwarmPoolReconciler(
  options: SwarmPoolReconcilerOptions,
): SwarmPoolReconciler {
  if (options === null || typeof options !== "object" || !Array.isArray(options.pools)) {
    throw new MachineError("invalid_options", "createSwarmPoolReconciler requires a pools array.");
  }
  if (options.pools.some((pool) => pool === null || typeof pool !== "object")) {
    throw new MachineError(
      "invalid_options",
      "createSwarmPoolReconciler received an invalid pool.",
    );
  }
  if (
    options.workload === null ||
    (typeof options.workload !== "object" && typeof options.workload !== "function")
  ) {
    throw new MachineError(
      "invalid_options",
      "createSwarmPoolReconciler requires workload data or a workload function.",
    );
  }
  let inFlight = false;
  return {
    async reconcile(): Promise<SwarmPoolReconcilerReport> {
      if (inFlight) {
        return { workload: { queued: 0, leased: 0 }, pools: [], skippedOverlap: true };
      }
      inFlight = true;
      try {
        const raw =
          typeof options.workload === "function" ? await options.workload() : options.workload;
        const workload = validateWorkload(raw);
        const reports = [];
        for (const pool of options.pools) reports.push(await pool.reconcile(workload));
        return { workload, pools: reports, skippedOverlap: false };
      } finally {
        inFlight = false;
      }
    },
  };
}

/** Compatibility spelling for callers that describe the object as a worker-pool reconciler. */
export const createWorkerPoolReconciler = createSwarmPoolReconciler;

function validateWorkload(value: SwarmPoolWorkload): SwarmPoolWorkload {
  if (
    value === null ||
    typeof value !== "object" ||
    !Number.isInteger(value.queued) ||
    value.queued < 0 ||
    !Number.isInteger(value.leased) ||
    value.leased < 0
  ) {
    throw new MachineError(
      "invalid_options",
      "Swarm pool workload queued and leased counts must be non-negative integers.",
    );
  }
  return { queued: value.queued, leased: value.leased };
}
