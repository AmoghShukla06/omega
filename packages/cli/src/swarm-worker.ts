import {
  OMEGA_SWARM_LONG_POLL_MS,
  OMEGA_SWARM_WORK_KIND,
  claimSwarmWork,
  completeSwarmWork,
  failSwarmWork,
  heartbeatSwarmWorkLease,
  postSwarmProgress,
  uploadSwarmTranscript,
  type OmegaCliServerAuth,
  type SwarmWorkLease,
} from "./omega-server-client.js";
import { OmegaServerHttpError } from "./omega-server-client.js";
import { SwarmProgressCoalescer, type OmegaSwarmWorkerProgress } from "@omega/code-worker-adapter";
import { RemoteLeaseSupervision, type JsonObject } from "@omega/core";

export interface SwarmWorkerTaskResult {
  readonly result: JsonObject;
  readonly transcript?: string;
  readonly retryable?: boolean;
}

export type SwarmWorkerTaskRunner = (
  lease: SwarmWorkLease,
  signal: AbortSignal,
  progress: (progress: OmegaSwarmWorkerProgress) => void,
) => Promise<SwarmWorkerTaskResult>;

export interface SwarmWorkerOptions {
  readonly serverUrl: string;
  readonly auth: OmegaCliServerAuth;
  readonly workerId: string;
  readonly slots: number;
  readonly labels?: Readonly<Record<string, string>>;
  readonly swarmId?: string;
  readonly watch?: boolean;
  readonly maxRuns?: number;
  readonly idleTimeoutMs?: number;
  readonly leaseTtlMs?: number;
  readonly pollTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly runTask: SwarmWorkerTaskRunner;
}

export interface SwarmWorkerRunRecord {
  readonly workId: string;
  readonly leaseId: string;
  readonly status: "completed" | "failed" | "lease-lost";
  readonly result?: JsonObject;
  readonly error?: string;
  readonly artifactId?: string;
}

export interface SwarmWorkerResult {
  readonly workerId: string;
  readonly serverUrl: string;
  readonly slots: number;
  readonly labels: Readonly<Record<string, string>>;
  readonly dispatched: number;
  readonly idlePolls: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly stoppedReason: "idle" | "idle-timeout" | "max-runs";
  readonly runs: readonly SwarmWorkerRunRecord[];
}

/** Run a bounded set of outbound lease loops. The hub is the only process that admits work. */
export async function runSwarmWorker(options: SwarmWorkerOptions): Promise<SwarmWorkerResult> {
  const slots = positiveInteger(options.slots, "slots");
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const labels = options.labels ?? {};
  const fetchImpl = options.fetchImpl ?? fetch;
  const runs: SwarmWorkerRunRecord[] = [];
  let idlePolls = 0;
  let reservations = 0;
  let dispatched = 0;
  let stopped = false;
  let stoppedReason: SwarmWorkerResult["stoppedReason"] = "idle";

  const reserveClaim = (): boolean => {
    if (stopped) return false;
    if (options.maxRuns !== undefined && dispatched + reservations >= options.maxRuns) {
      stopped = true;
      stoppedReason = "max-runs";
      return false;
    }
    reservations += 1;
    return true;
  };

  const lane = async (): Promise<void> => {
    while (!stopped) {
      if (!reserveClaim()) return;
      let lease: SwarmWorkLease | undefined;
      try {
        lease = await claimSwarmWork(
          options.serverUrl,
          options.auth,
          {
            workerId: options.workerId,
            slots,
            labels,
            kind: OMEGA_SWARM_WORK_KIND,
            waitMs: options.pollTimeoutMs ?? OMEGA_SWARM_LONG_POLL_MS,
            ...(options.swarmId !== undefined ? { swarmId: options.swarmId } : {}),
          },
          fetchImpl,
        );
      } finally {
        reservations -= 1;
      }
      if (lease === undefined) {
        idlePolls += 1;
        if (options.watch === true) {
          const idleTimeout = options.idleTimeoutMs ?? Number.POSITIVE_INFINITY;
          if (Date.now() - startedAtMs < idleTimeout) continue;
          stoppedReason = "idle-timeout";
        }
        stopped = true;
        return;
      }
      dispatched += 1;
      if (options.maxRuns !== undefined && dispatched >= options.maxRuns) {
        stoppedReason = "max-runs";
      }
      runs.push(await executeLease(options, lease, fetchImpl));
      if (options.maxRuns !== undefined && dispatched >= options.maxRuns) {
        stopped = true;
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: slots }, () => lane()));
  const endedAtMs = Date.now();
  return {
    workerId: options.workerId,
    serverUrl: options.serverUrl,
    slots,
    labels,
    dispatched,
    idlePolls,
    startedAt,
    endedAt: new Date(endedAtMs).toISOString(),
    durationMs: endedAtMs - startedAtMs,
    stoppedReason,
    runs,
  };
}

async function executeLease(
  options: SwarmWorkerOptions,
  lease: SwarmWorkLease,
  fetchImpl: typeof fetch,
): Promise<SwarmWorkerRunRecord> {
  const leaseTtlMs = Math.max(
    30,
    options.leaseTtlMs ??
      (lease.expiresAt === undefined ? 30_000 : Math.max(30, lease.expiresAt - Date.now())),
  );
  const supervision = new RemoteLeaseSupervision({
    leaseId: lease.leaseId,
    heartbeatIntervalMs: Math.max(10, Math.floor(leaseTtlMs / 3)),
    renew: async () => {
      await heartbeatSwarmWorkLease(
        options.serverUrl,
        options.auth,
        {
          workerId: options.workerId,
          leaseId: lease.leaseId,
          workId: lease.item.id,
        },
        fetchImpl,
      );
    },
    isLeaseLost: isLeaseLostError,
  });
  const progress = new SwarmProgressCoalescer(async (value) => {
    await postSwarmProgress(
      options.serverUrl,
      options.auth,
      {
        workerId: options.workerId,
        leaseId: lease.leaseId,
        workId: lease.item.id,
        ...value,
      },
      fetchImpl,
    );
  });

  try {
    progress.report({ status: "running" });
    const task = await supervision.race(
      options.runTask(lease, supervision.signal, (value) => progress.report(value)),
    );
    if (supervision.stopReason !== undefined) {
      return {
        workId: lease.item.id,
        leaseId: lease.leaseId,
        status: "lease-lost",
        error:
          supervision.signal.reason instanceof Error
            ? supervision.signal.reason.message
            : "Swarm lease was lost.",
      };
    }
    const transcript = task.transcript ?? JSON.stringify(task.result);
    const artifact = await uploadSwarmTranscript(
      options.serverUrl,
      options.auth,
      {
        workerId: options.workerId,
        leaseId: lease.leaseId,
        workId: lease.item.id,
        kind: "worker-transcript",
        content: transcript,
      },
      fetchImpl,
    );
    const artifactId =
      typeof artifact.artifactId === "string"
        ? artifact.artifactId
        : typeof artifact.id === "string"
          ? artifact.id
          : undefined;
    await completeSwarmWork(
      options.serverUrl,
      options.auth,
      {
        workerId: options.workerId,
        leaseId: lease.leaseId,
        workId: lease.item.id,
        result: task.result,
        ...(artifactId !== undefined ? { artifactId } : {}),
      },
      fetchImpl,
    );
    progress.report({ status: "completed" });
    return {
      workId: lease.item.id,
      leaseId: lease.leaseId,
      status: "completed",
      result: task.result,
      ...(artifactId !== undefined ? { artifactId } : {}),
    };
  } catch (error) {
    if (supervision.stopReason !== undefined || isLeaseLostError(error)) {
      return {
        workId: lease.item.id,
        leaseId: lease.leaseId,
        status: "lease-lost",
        error: errorMessage(error),
      };
    }
    const message = errorMessage(error);
    try {
      await failSwarmWork(
        options.serverUrl,
        options.auth,
        {
          workerId: options.workerId,
          leaseId: lease.leaseId,
          workId: lease.item.id,
          error: message,
          retryable: false,
        },
        fetchImpl,
      );
    } catch {
      // A lost worker lease is recovered by the hub's visibility timeout; never mask the task error.
    }
    return { workId: lease.item.id, leaseId: lease.leaseId, status: "failed", error: message };
  } finally {
    await progress.close().catch(() => undefined);
    await supervision.settle();
  }
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer.`);
  return value;
}

function isLeaseLostError(error: unknown): boolean {
  return (
    error instanceof OmegaServerHttpError &&
    (error.status === 401 || error.status === 404 || error.status === 409)
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
