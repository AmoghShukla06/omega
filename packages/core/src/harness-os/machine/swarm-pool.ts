/**
 * Worker pools for remote societies.
 *
 * A pool is deliberately a small control-plane object: it turns queue pressure into a bounded
 * number of workers and delegates the actual launch/termination to a driver. Hosted providers can
 * be registered without being launched by this module; batch two permits operator-owned command
 * drivers and test fakes, while the hosted-sandbox security gate remains a later concern.
 */
import { createCommandMachineDriver, type CommandMachineDriverOptions } from "./command-driver.js";
import {
  MachineError,
  machineIdentifier,
  type MachineDriver,
  type MachineHandle,
} from "./types.js";

export const SWARM_POOL_DRIVERS = ["e2b", "daytona", "modal", "omega", "docker", "byo"] as const;
export type SwarmHostedPoolDriver = (typeof SWARM_POOL_DRIVERS)[number];
export type SwarmPoolDriverName = SwarmHostedPoolDriver | `command:${string}`;

const LABEL_KEY = /^[A-Za-z0-9_.-]{1,64}$/u;
const MAX_LABELS = 128;
const MAX_LABEL_VALUE_BYTES = 256;
const DEFAULT_WORKER_TEMPLATE = "omega-worker";
const DEFAULT_WORKER_REGION = "local";

/** A swarm pool declaration. `slots` is how many queue items one worker can process concurrently. */
export interface SwarmPoolSpec {
  readonly driver: SwarmPoolDriverName;
  readonly min: number;
  readonly max: number;
  readonly slots?: number;
  readonly labels?: Readonly<Record<string, string>>;
  readonly template?: string;
  readonly region?: string;
}

export interface SwarmPoolWorkload {
  readonly queued: number;
  readonly leased: number;
}

export interface SwarmPoolWorker {
  readonly workerId: string;
  readonly providerRef?: string;
  readonly endpoint?: string;
  readonly startedAtMs?: number;
  readonly labels?: Readonly<Record<string, string>>;
  /** The underlying machine handle is kept private to the adapter but is useful to custom drivers. */
  readonly handle?: MachineHandle;
}

export interface SwarmPoolProvisionRequest {
  readonly workerId: string;
  readonly pool: SwarmPoolSpec;
  readonly signal?: AbortSignal;
}

export interface SwarmPoolDriver {
  readonly kind: string;
  provision(request: SwarmPoolProvisionRequest): Promise<SwarmPoolWorker>;
  terminate(worker: SwarmPoolWorker): Promise<void>;
}

export interface SwarmPoolAction {
  readonly workerId: string;
  readonly action: "provision" | "terminate";
  readonly outcome: "started" | "terminated" | "failed";
  readonly detail?: string;
}

export interface SwarmPoolReconcileReport {
  readonly queued: number;
  readonly leased: number;
  readonly desired: number;
  readonly current: number;
  readonly actions: readonly SwarmPoolAction[];
  readonly skippedOverlap: boolean;
}

export interface SwarmPoolSnapshot {
  readonly spec: SwarmPoolSpec;
  readonly workers: readonly SwarmPoolWorker[];
}

export interface SwarmWorkerPool {
  readonly spec: SwarmPoolSpec;
  desiredCount(workload: SwarmPoolWorkload): number;
  reconcile(workload: SwarmPoolWorkload): Promise<SwarmPoolReconcileReport>;
  workers(): readonly SwarmPoolWorker[];
  snapshot(): SwarmPoolSnapshot;
  /** A `byo` pool provisions nothing; this is the command an operator can run elsewhere. */
  workerCommand(): string | undefined;
}

export interface SwarmWorkerPoolOptions {
  readonly spec: SwarmPoolSpec;
  readonly driver?: SwarmPoolDriver;
  readonly clock?: () => number;
  readonly idFactory?: (index: number) => string;
  readonly initialWorkers?: readonly SwarmPoolWorker[];
  readonly swarmUrl?: string;
  readonly joinToken?: string;
}

/** Validate and defensively copy a pool declaration before it reaches a driver. */
export function validateSwarmPoolSpec(spec: SwarmPoolSpec): SwarmPoolSpec {
  if (spec === null || typeof spec !== "object") {
    throw new MachineError("invalid_options", "A swarm pool spec must be an object.");
  }
  const driver = poolDriverName(spec.driver);
  const min = poolBound(spec.min, "min");
  const max = poolBound(spec.max, "max");
  if (max < min) {
    throw new MachineError(
      "invalid_options",
      "Swarm pool max must be greater than or equal to min.",
    );
  }
  const slots = spec.slots === undefined ? 1 : poolPositiveInteger(spec.slots, "slots");
  const labels = validateLabels(spec.labels);
  const template =
    spec.template === undefined
      ? DEFAULT_WORKER_TEMPLATE
      : machineIdentifier(spec.template, "template");
  const region =
    spec.region === undefined ? DEFAULT_WORKER_REGION : machineIdentifier(spec.region, "region");
  return {
    driver,
    min,
    max,
    slots,
    ...(Object.keys(labels).length === 0 ? {} : { labels }),
    template,
    region,
  };
}

export function desiredSwarmPoolSize(spec: SwarmPoolSpec, workload: SwarmPoolWorkload): number {
  const validated = validateSwarmPoolSpec(spec);
  const pressure = validateWorkload(workload);
  return Math.min(
    validated.max,
    Math.max(validated.min, Math.ceil((pressure.queued + pressure.leased) / validated.slots!)),
  );
}

/**
 * Create one bounded worker pool. Reconciliation is serialized: a timer tick never races a launch
 * or teardown and creates a duplicate worker.
 */
export function createSwarmWorkerPool(options: SwarmWorkerPoolOptions): SwarmWorkerPool {
  const spec = validateSwarmPoolSpec(options.spec);
  const clock = options.clock ?? Date.now;
  const idFactory = options.idFactory ?? ((index: number) => `swarm-worker-${index + 1}`);
  const workers = new Map<string, SwarmPoolWorker>();
  for (const worker of options.initialWorkers ?? []) {
    const workerId = machineIdentifier(worker.workerId, "workerId");
    if (workers.has(workerId)) {
      throw new MachineError("invalid_id", `Duplicate swarm worker ${workerId}.`);
    }
    const startedAtMs = Number.isFinite(worker.startedAtMs)
      ? (worker.startedAtMs as number)
      : clock();
    workers.set(workerId, {
      ...worker,
      workerId,
      startedAtMs,
      labels: { ...spec.labels, ...worker.labels },
    });
  }
  if (workers.size > spec.max) {
    throw new MachineError("invalid_options", "Initial swarm workers exceed the pool max.");
  }
  let inFlight = false;

  return {
    spec,

    desiredCount(workload: SwarmPoolWorkload): number {
      return desiredSwarmPoolSize(spec, workload);
    },

    async reconcile(workload: SwarmPoolWorkload): Promise<SwarmPoolReconcileReport> {
      if (inFlight) {
        return {
          queued: workload.queued,
          leased: workload.leased,
          desired: workers.size,
          current: workers.size,
          actions: [],
          skippedOverlap: true,
        };
      }
      const pressure = validateWorkload(workload);
      const desired = desiredSwarmPoolSize(spec, pressure);
      inFlight = true;
      try {
        const actions: SwarmPoolAction[] = [];
        if (workers.size < desired) {
          if (options.driver === undefined) {
            actions.push({
              workerId: "pool",
              action: "provision",
              outcome: "failed",
              detail:
                spec.driver === "byo"
                  ? "byo pools do not provision workers; run workerCommand() on operator-owned machines"
                  : `No driver is registered for swarm pool driver '${spec.driver}'.`,
            });
          } else {
            let nextIndex = workers.size;
            while (workers.size < desired) {
              const workerId = uniqueWorkerId(idFactory, nextIndex, workers);
              nextIndex += 1;
              try {
                const worker = await options.driver.provision({ workerId, pool: spec });
                if (worker.workerId !== workerId) {
                  throw new MachineError(
                    "protocol_violation",
                    `Swarm pool driver returned worker ${worker.workerId} for requested worker ${workerId}.`,
                  );
                }
                const startedAtMs = Number.isFinite(worker.startedAtMs)
                  ? (worker.startedAtMs as number)
                  : clock();
                workers.set(workerId, {
                  ...worker,
                  startedAtMs,
                  labels: { ...spec.labels, ...worker.labels },
                });
                actions.push({ workerId, action: "provision", outcome: "started" });
              } catch (error) {
                actions.push({
                  workerId,
                  action: "provision",
                  outcome: "failed",
                  detail: error instanceof Error ? error.message : String(error),
                });
                // A failed provision must not prevent a later timer tick from retrying it, but a
                // tight loop would retry the same failure forever in this pass.
                break;
              }
            }
          }
        }
        if (workers.size > desired) {
          const excess = [...workers.values()]
            .sort(
              (left, right) =>
                (right.startedAtMs ?? 0) - (left.startedAtMs ?? 0) ||
                right.workerId.localeCompare(left.workerId),
            )
            .slice(0, workers.size - desired);
          for (const worker of excess) {
            try {
              if (options.driver !== undefined) await options.driver.terminate(worker);
              workers.delete(worker.workerId);
              actions.push({
                workerId: worker.workerId,
                action: "terminate",
                outcome: "terminated",
              });
            } catch (error) {
              actions.push({
                workerId: worker.workerId,
                action: "terminate",
                outcome: "failed",
                detail: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
        return {
          queued: pressure.queued,
          leased: pressure.leased,
          desired,
          current: workers.size,
          actions,
          skippedOverlap: false,
        };
      } finally {
        inFlight = false;
      }
    },

    workers(): readonly SwarmPoolWorker[] {
      return [...workers.values()];
    },

    snapshot(): SwarmPoolSnapshot {
      return { spec, workers: [...workers.values()] };
    },

    workerCommand(): string | undefined {
      if (spec.driver !== "byo") return undefined;
      const url = options.swarmUrl ?? "$OMEGA_SWARM_URL";
      const token = options.joinToken ?? "$OMEGA_SWARM_JOIN_TOKEN";
      const labels = Object.entries(spec.labels ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => ` --labels ${shellQuote(`${key}=${value}`)}`)
        .join("");
      return `omega worker --swarm ${shellQuote(url)} --join-token ${shellQuote(token)} --slots ${spec.slots}${labels}`;
    },
  };
}

/** Alias with the shorter name used by pool callers. */
export const createSwarmPool = createSwarmWorkerPool;

/** Adapt the existing machine driver seam to the worker-pool seam. */
export function createMachineSwarmPoolDriver(
  machineDriver: MachineDriver,
  options: {
    readonly ownershipNonce: string;
    readonly template?: string;
    readonly region?: string;
  } = { ownershipNonce: "omega-swarm" },
): SwarmPoolDriver {
  if (machineDriver === null || typeof machineDriver !== "object") {
    throw new MachineError(
      "invalid_options",
      "createMachineSwarmPoolDriver requires a machine driver.",
    );
  }
  const ownershipNonce = machineIdentifier(options.ownershipNonce, "ownershipNonce");
  const handles = new Map<string, MachineHandle>();
  return {
    kind: machineDriver.kind,
    async provision(request) {
      const handle = await machineDriver.provision({
        machineId: request.workerId,
        ownershipNonce,
        spec: {
          templateId: request.pool.template ?? options.template ?? DEFAULT_WORKER_TEMPLATE,
          region: request.pool.region ?? options.region ?? DEFAULT_WORKER_REGION,
          ...(request.pool.labels === undefined ? {} : { labels: request.pool.labels }),
        },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      handles.set(request.workerId, handle);
      return {
        workerId: request.workerId,
        providerRef: handle.providerRef,
        ...(handle.endpoint === undefined ? {} : { endpoint: handle.endpoint }),
        startedAtMs: Date.now(),
        labels: { ...request.pool.labels },
        handle,
      };
    },
    async terminate(worker) {
      const handle = worker.handle ?? handles.get(worker.workerId);
      if (handle === undefined)
        throw new MachineError(
          "unknown_machine",
          `No machine for swarm worker ${worker.workerId}.`,
        );
      await machineDriver.terminate(handle);
      handles.delete(worker.workerId);
    },
  };
}

/** Resolve the operator-script form (`command:<script>`) without importing a cloud SDK. */
export function createCommandSwarmPoolDriver(
  spec: Pick<SwarmPoolSpec, "driver">,
  options: Omit<CommandMachineDriverOptions, "command"> & { readonly ownershipNonce: string },
): SwarmPoolDriver {
  if (!spec.driver.startsWith("command:")) {
    throw new MachineError(
      "invalid_options",
      "createCommandSwarmPoolDriver requires a command:<script> driver.",
    );
  }
  const command = spec.driver.slice("command:".length).trim();
  if (command.length === 0)
    throw new MachineError("invalid_options", "command:<script> needs a non-empty script.");
  const machineDriver = createCommandMachineDriver({ ...options, command });
  return createMachineSwarmPoolDriver(machineDriver, { ownershipNonce: options.ownershipNonce });
}

function poolDriverName(value: unknown): SwarmPoolDriverName {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new MachineError("invalid_options", "Swarm pool driver must be a non-empty string.");
  }
  const driver = value.trim();
  if (driver.startsWith("command:")) {
    if (driver.slice("command:".length).trim().length === 0) {
      throw new MachineError("invalid_options", "command:<script> needs a non-empty script.");
    }
    return driver as `command:${string}`;
  }
  if ((SWARM_POOL_DRIVERS as readonly string[]).includes(driver))
    return driver as SwarmHostedPoolDriver;
  throw new MachineError("invalid_options", `Unknown swarm pool driver '${driver}'.`);
}

function poolBound(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 10_000) {
    throw new MachineError(
      "invalid_options",
      `Swarm pool ${field} must be an integer from 0 to 10000.`,
    );
  }
  return value as number;
}

function poolPositiveInteger(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) <= 0 || (value as number) > 10_000) {
    throw new MachineError(
      "invalid_options",
      `Swarm pool ${field} must be a positive integer no greater than 10000.`,
    );
  }
  return value as number;
}

function validateWorkload(workload: SwarmPoolWorkload): SwarmPoolWorkload {
  if (workload === null || typeof workload !== "object") {
    throw new MachineError("invalid_options", "Swarm pool workload must be an object.");
  }
  return {
    queued: nonNegativeInteger(workload.queued, "queued"),
    leased: nonNegativeInteger(workload.leased, "leased"),
  };
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new MachineError(
      "invalid_options",
      `Swarm pool workload ${field} must be a non-negative integer.`,
    );
  }
  return value as number;
}

function validateLabels(
  value: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new MachineError("invalid_options", "Swarm pool labels must be an object.");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_LABELS)
    throw new MachineError(
      "invalid_options",
      `Swarm pool labels may contain at most ${MAX_LABELS} entries.`,
    );
  const labels: Record<string, string> = {};
  for (const [key, raw] of entries) {
    if (
      !LABEL_KEY.test(key) ||
      typeof raw !== "string" ||
      Buffer.byteLength(raw, "utf8") > MAX_LABEL_VALUE_BYTES
    ) {
      throw new MachineError("invalid_options", "Swarm pool labels have invalid keys or values.");
    }
    labels[key] = raw;
  }
  return labels;
}

function uniqueWorkerId(
  idFactory: (index: number) => string,
  start: number,
  workers: ReadonlyMap<string, SwarmPoolWorker>,
): string {
  for (let index = start; index < start + 10_001; index += 1) {
    const candidate = machineIdentifier(idFactory(index), "workerId");
    if (!workers.has(candidate)) return candidate;
  }
  throw new MachineError("invalid_id", "Unable to allocate a unique swarm worker id.");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
