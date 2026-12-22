/**
 * @module harness-os/machine/swarm-pool
 *
 * WORKER POOLS FOR A REMOTE SWARM. A swarm spec names `pools: [{driver, min, max, labels, template}]`.
 * This module turns the hub's queue pressure into a bounded worker count per pool and hands launch
 * and teardown to a driver:
 *
 *   - `command:<script>`: an operator script speaking the provisioner protocol (k8s, Fly, AWS, GCP,
 *     bare metal), run through the command driver's minimal-env, killable child.
 *   - `docker`: a local container running `omega worker --swarm`.
 *   - `byo`: provisions nothing. {@link swarmWorkerCommand} is the one line an operator runs anywhere.
 *   - `e2b`, `daytona`, `modal`, `omega`: hosted sandboxes. They resolve through the remote sandbox
 *     registry, but launching one is refused until workers can join with a single-use token: no hub
 *     credential goes into a vendor sandbox before then.
 *
 * A pool's desired size is `clamp(ceil((queued + leased) / slots), min, max)`. The queue's demand is
 * placed on pools by each item's `requires` labels first, so two pools never both scale for one item.
 *
 * Every pass first drops workers whose machine is gone, so a dead worker is replaced. Scaling down
 * only ever ends idle workers. Worker ids belong to one pool of one swarm on one hub, and a new run
 * takes over the workers an earlier run left, so `max` holds across restarts and `--once` runs.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";

import { ownField } from "../../own-fields.js";
import { listRemoteSandboxProviders } from "../../sandbox-remote.js";
import { createCommandMachineDriver, type CommandMachineDriverOptions } from "./command-driver.js";
import {
  selectPoolForRequirements,
  validatePlacementLabels,
  type PlacementLabels,
} from "./placement.js";
import { MachineError, machineIdentifier, type MachineHandle, type MachineProbe } from "./types.js";

export const SWARM_HOSTED_POOL_DRIVERS = ["e2b", "daytona", "modal", "omega"] as const;
export type SwarmPoolDriverName =
  (typeof SWARM_HOSTED_POOL_DRIVERS)[number] | "docker" | "byo" | `command:${string}`;

/** The env var a worker reads its swarm bearer from. The value never appears in an argv. */
export const SWARM_POOL_TOKEN_ENV = "OMEGA_SWARM_TOKEN";

const MAX_POOL_SIZE = 10_000;
const DEFAULT_TEMPLATE = "omega-worker";
const DEFAULT_REGION = "local";
const DOCKER_TIMEOUT_MS = 120_000;
/** Liveness checks one pass runs at once: each may be a child process. */
const PROBES_AT_ONCE = 16;

/** One pool as a swarm spec declares it. */
export interface SwarmPoolSpec {
  readonly id?: string;
  readonly driver: string;
  readonly min: number;
  readonly max: number;
  /** Queue items one worker runs at once. Default 1. */
  readonly slots?: number;
  readonly labels?: PlacementLabels;
  readonly template?: string;
  readonly region?: string;
}

/** A validated pool. `labels` always carries `pool=<id>`, so an item can require a pool by name. */
export interface SwarmPool {
  readonly id: string;
  readonly driver: SwarmPoolDriverName;
  readonly min: number;
  readonly max: number;
  readonly slots: number;
  readonly labels: PlacementLabels;
  readonly template: string;
  readonly region: string;
}

export interface SwarmPoolWorkload {
  readonly queued: number;
  readonly leased: number;
}

/** Queue pressure for one set of `requires` labels, as the hub reports it. */
export interface SwarmDemand extends SwarmPoolWorkload {
  readonly requires: PlacementLabels;
}

/** What the hub answers to `GET /swarm/v1/swarms/{id}/demand`. */
export interface SwarmPressure {
  readonly demand: readonly SwarmDemand[];
  /** Workers holding a live lease. A pool never scales these down. */
  readonly busyWorkers: readonly string[];
}

export interface SwarmPoolWorker {
  readonly workerId: string;
  readonly providerRef: string;
  readonly startedAtMs: number;
  readonly handle?: MachineHandle;
}

export interface SwarmPoolDriver {
  readonly kind: string;
  /** Marks this pool of this swarm in every worker id, so two swarms never share one. */
  readonly scope?: string;
  provision(workerId: string, pool: SwarmPool): Promise<SwarmPoolWorker>;
  terminate(worker: SwarmPoolWorker): Promise<void>;
  /** Is the worker's machine still there? Omitted, or failing, means unknown: it counts as alive. */
  probe?(worker: SwarmPoolWorker): Promise<MachineProbe>;
  /** Workers an earlier run of this pool left running. */
  list?(): Promise<readonly SwarmPoolWorker[]>;
}

export interface SwarmPoolAction {
  readonly workerId: string;
  /** `adopt` took over a worker from an earlier run; `lost` dropped one whose machine is gone. */
  readonly action: "adopt" | "lost" | "provision" | "terminate";
  readonly outcome: "ok" | "failed";
  readonly detail?: string;
}

export interface SwarmPoolReport extends SwarmPoolWorkload {
  readonly poolId: string;
  readonly driver: SwarmPoolDriverName;
  readonly desired: number;
  readonly current: number;
  readonly actions: readonly SwarmPoolAction[];
}

export interface SwarmWorkerPool {
  readonly pool: SwarmPool;
  workers(): readonly SwarmPoolWorker[];
  /**
   * Drive the worker count toward the desired size, never ending a worker in `busyWorkers`. Calls
   * are serialized, never interleaved.
   */
  reconcile(
    workload: SwarmPoolWorkload,
    busyWorkers?: ReadonlySet<string>,
  ): Promise<SwarmPoolReport>;
  /** Terminate every worker of this pool, busy or not. */
  shutdown(): Promise<SwarmPoolReport>;
}

/** Read `pools` from a swarm spec and validate every entry. Pool ids must be unique. */
export function parseSwarmPools(spec: unknown): readonly SwarmPool[] {
  const pools =
    spec !== null && typeof spec === "object" && !Array.isArray(spec)
      ? (spec as { pools?: unknown }).pools
      : undefined;
  if (!Array.isArray(pools))
    throw new MachineError("invalid_options", "A swarm spec needs a pools array.");
  const parsed = pools.map((pool, index) => validateSwarmPool(pool as SwarmPoolSpec, index));
  const seen = new Set<string>();
  for (const pool of parsed) {
    if (seen.has(pool.id))
      throw new MachineError("invalid_options", `Duplicate swarm pool id ${pool.id}.`);
    seen.add(pool.id);
  }
  return parsed;
}

function validateSwarmPool(spec: SwarmPoolSpec, index: number): SwarmPool {
  if (spec === null || typeof spec !== "object")
    throw new MachineError("invalid_options", "A swarm pool must be an object.");
  const driver = driverName(spec.driver);
  const id = machineIdentifier(
    spec.id ?? `${driver.startsWith("command:") ? "command" : driver}-${index + 1}`,
    "pool id",
  );
  const min = integer(spec.min, "min", 0);
  const max = integer(spec.max, "max", 0);
  if (max < min) throw new MachineError("invalid_options", `Swarm pool ${id} has max below min.`);
  return {
    id,
    driver,
    min,
    max,
    slots: spec.slots === undefined ? 1 : integer(spec.slots, "slots", 1),
    labels: { ...validatePlacementLabels(spec.labels, `${id}.labels`), pool: id },
    template: machineIdentifier(spec.template ?? DEFAULT_TEMPLATE, "template"),
    region: machineIdentifier(ownField(spec, "region") ?? DEFAULT_REGION, "region"),
  };
}

/** `clamp(ceil((queued + leased) / slots), min, max)`. */
export function desiredSwarmPoolSize(pool: SwarmPool, workload: SwarmPoolWorkload): number {
  const work = count(workload.queued, "queued") + count(workload.leased, "leased");
  return Math.min(pool.max, Math.max(pool.min, Math.ceil(work / pool.slots)));
}

/**
 * Split queue demand across pools: each `requires` set goes to the pool placement selects for it.
 * Demand no pool can satisfy is returned as `unplaced`, so an operator sees it instead of a pool
 * scaling for work its workers can never lease.
 */
export function placeSwarmDemand(
  pools: readonly SwarmPool[],
  demand: readonly SwarmDemand[],
): {
  readonly workloads: ReadonlyMap<string, SwarmPoolWorkload>;
  readonly unplaced: SwarmPoolWorkload;
} {
  const labelled = pools.map((pool) => ({ poolId: pool.id, labels: pool.labels }));
  const workloads = new Map<string, SwarmPoolWorkload>(
    pools.map((pool) => [pool.id, { queued: 0, leased: 0 }]),
  );
  let unplaced: SwarmPoolWorkload = { queued: 0, leased: 0 };
  for (const entry of demand) {
    const queued = count(entry.queued, "queued");
    const leased = count(entry.leased, "leased");
    const selected = selectPoolForRequirements(labelled, entry.requires).selected?.poolId;
    const before = selected === undefined ? unplaced : workloads.get(selected)!;
    const after = { queued: before.queued + queued, leased: before.leased + leased };
    if (selected === undefined) unplaced = after;
    else workloads.set(selected, after);
  }
  return { workloads, unplaced };
}

/** Create one pool. With no driver (a `byo` pool) it reports its desired size and starts nothing. */
export function createSwarmWorkerPool(options: {
  readonly pool: SwarmPool;
  readonly driver?: SwarmPoolDriver;
}): SwarmWorkerPool {
  const { pool, driver } = options;
  const workers = new Map<string, SwarmPoolWorker>();
  const scope = driver !== undefined && Object.hasOwn(driver, "scope") ? driver.scope : undefined;
  const prefix = scope === undefined ? `${pool.id}-w` : `${pool.id.slice(0, 200)}-${scope}-w`;
  let adopted = driver?.list === undefined;
  let started = 0;
  let tail: Promise<unknown> = Promise.resolve();

  const serialized = <T>(step: () => Promise<T>): Promise<T> => {
    const run = tail.then(step);
    tail = run.catch(() => undefined);
    return run;
  };

  /** Run one driver step and report it. A failure is an action, never a throw: the next pass retries. */
  const attempt = async (
    actions: SwarmPoolAction[],
    workerId: string,
    action: SwarmPoolAction["action"],
    step: () => Promise<void>,
  ): Promise<boolean> => {
    try {
      await step();
      actions.push({ workerId, action, outcome: "ok" });
      return true;
    } catch (error) {
      actions.push({ workerId, action, outcome: "failed", detail: messageOf(error) });
      return false;
    }
  };

  const terminate = (actions: SwarmPoolAction[], worker: SwarmPoolWorker): Promise<boolean> =>
    attempt(actions, worker.workerId, "terminate", async () => {
      await driver?.terminate(worker);
      workers.delete(worker.workerId);
    });

  /** Take over what an earlier run left. Until this works nothing starts, or `max` would not hold. */
  const adopt = async (actions: SwarmPoolAction[]): Promise<void> => {
    let found: readonly SwarmPoolWorker[];
    try {
      found = await driver!.list!();
    } catch (error) {
      const detail = `could not list the workers already running: ${messageOf(error)}`;
      actions.push({ workerId: pool.id, action: "adopt", outcome: "failed", detail });
      return;
    }
    const numberOf = (worker: SwarmPoolWorker): number =>
      Number(/-w(\d{1,15})$/u.exec(worker.workerId)?.[1] ?? 0);
    for (const worker of [...found].sort((left, right) => numberOf(left) - numberOf(right))) {
      workers.set(worker.workerId, worker);
      started = Math.max(started, numberOf(worker));
      actions.push({ workerId: worker.workerId, action: "adopt", outcome: "ok" });
    }
    adopted = true;
  };

  const dropDead = async (actions: SwarmPoolAction[]): Promise<void> => {
    const known = [...workers.values()];
    for (let start = 0; start < known.length; start += PROBES_AT_ONCE) {
      await Promise.all(
        known.slice(start, start + PROBES_AT_ONCE).map(async (worker) => {
          const probe = await driver!.probe!(worker).catch(() => undefined);
          if (probe === undefined || (probe.exists && probe.running)) return;
          // A stopped machine still costs money until it is removed.
          if (probe.exists && !(await terminate(actions, worker))) return;
          workers.delete(worker.workerId);
          actions.push({ workerId: worker.workerId, action: "lost", outcome: "ok" });
        }),
      );
    }
  };

  const drive = async (
    workload: SwarmPoolWorkload,
    desired: number,
    busyWorkers?: ReadonlySet<string>,
  ): Promise<SwarmPoolReport> => {
    const actions: SwarmPoolAction[] = [];
    if (!adopted) await adopt(actions);
    if (adopted && driver?.probe !== undefined) await dropDead(actions);
    while (driver !== undefined && adopted && workers.size < desired) {
      const workerId = `${prefix}${++started}`;
      const ok = await attempt(actions, workerId, "provision", async () => {
        const worker = await driver.provision(workerId, pool);
        if (worker.workerId !== workerId) {
          throw new MachineError(
            "protocol_violation",
            `Pool driver returned ${worker.workerId} for ${workerId}.`,
          );
        }
        workers.set(workerId, worker);
      });
      // One failure per pass: the next tick retries instead of spinning on a broken backend.
      if (!ok) break;
    }
    // Newest first (the map keeps start order): the oldest workers are the warmest.
    const idle = [...workers.values()]
      .reverse()
      .filter((worker) => busyWorkers?.has(worker.workerId) !== true);
    for (const worker of idle.slice(0, Math.max(0, workers.size - desired)))
      await terminate(actions, worker);
    return {
      poolId: pool.id,
      driver: pool.driver,
      ...workload,
      desired,
      current: workers.size,
      actions,
    };
  };

  return {
    pool,
    workers: () => [...workers.values()],
    reconcile: (workload, busyWorkers) =>
      serialized(() => drive(workload, desiredSwarmPoolSize(pool, workload), busyWorkers)),
    shutdown: () => serialized(() => drive({ queued: 0, leased: 0 }, 0)),
  };
}

export interface SwarmPoolReconcilerReport {
  readonly pools: readonly SwarmPoolReport[];
  readonly unplaced: SwarmPoolWorkload;
  /** True when a tick arrived while the previous pass was still running and was dropped. */
  readonly skippedOverlap: boolean;
}

export interface SwarmPoolReconciler {
  reconcile(): Promise<SwarmPoolReconcilerReport>;
  /** Reconcile every `intervalMs` until {@link stop}. A failed pass goes to `onError`; the loop continues. */
  start(
    intervalMs: number,
    onReport?: (report: SwarmPoolReconcilerReport) => void,
    onError?: (error: unknown) => void,
  ): void;
  stop(): Promise<void>;
}

/** Drive every pool from one demand snapshot per pass. This is the caller the machine reconciler lacked. */
export function createSwarmPoolReconciler(options: {
  readonly pools: readonly SwarmWorkerPool[];
  readonly demand: () => SwarmPressure | Promise<SwarmPressure>;
}): SwarmPoolReconciler {
  const specs = options.pools.map((entry) => entry.pool);
  let inFlight: Promise<SwarmPoolReconcilerReport> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  const pass = async (): Promise<SwarmPoolReconcilerReport> => {
    const { demand, busyWorkers } = await options.demand();
    const { workloads, unplaced } = placeSwarmDemand(specs, demand);
    const busy = new Set(busyWorkers);
    // Side by side, so one pool's slow launch never leaves another acting on an old busy list.
    const pools = await Promise.all(
      options.pools.map((entry) => entry.reconcile(workloads.get(entry.pool.id)!, busy)),
    );
    return { pools, unplaced, skippedOverlap: false };
  };

  const reconcile = (): Promise<SwarmPoolReconcilerReport> => {
    if (inFlight !== undefined)
      return Promise.resolve({
        pools: [],
        unplaced: { queued: 0, leased: 0 },
        skippedOverlap: true,
      });
    inFlight = pass().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  return {
    reconcile,
    start(intervalMs, onReport, onError) {
      if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
        throw new MachineError("invalid_options", "intervalMs must be a positive integer.");
      }
      if (running) return;
      running = true;
      const tick = (): void => {
        void reconcile()
          .then(onReport)
          .catch((error: unknown) => onError?.(error))
          .finally(() => {
            if (running) timer = setTimeout(tick, intervalMs);
          });
      };
      tick();
    },
    async stop() {
      running = false;
      if (timer !== undefined) clearTimeout(timer);
      await inFlight?.catch(() => undefined);
    },
  };
}

/** Where a pool's workers join, and how its driver is chosen. */
export interface SwarmPoolDriverContext {
  readonly swarmUrl: string;
  readonly swarmId: string;
  /** The env var holding the swarm bearer. Default {@link SWARM_POOL_TOKEN_ENV}. */
  readonly tokenEnv?: string;
  /** Drivers supplied by the embedder, by pool id or driver name. They win over the built-in ones. */
  readonly drivers?: Readonly<Record<string, SwarmPoolDriver>>;
  /** Extra settings for a `command:<script>` pool's provisioner. */
  readonly command?: Pick<CommandMachineDriverOptions, "cwd" | "timeoutMs" | "envPassthrough">;
  /** Runs `docker <args>`; tests replace it. */
  readonly docker?: (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<string>;
}

/**
 * Pick a pool's driver. `byo` has none. A hosted driver must be registered as a remote sandbox
 * provider, and is then refused: hosted workers wait for single-use join tokens.
 */
export function resolveSwarmPoolDriver(
  pool: SwarmPool,
  context: SwarmPoolDriverContext,
): SwarmPoolDriver | undefined {
  const injected = context.drivers?.[pool.id] ?? context.drivers?.[pool.driver];
  if (injected !== undefined) return injected;
  if (pool.driver === "byo") return undefined;
  const tokenEnv = context.tokenEnv ?? SWARM_POOL_TOKEN_ENV;
  const scope = createHash("sha256")
    .update(JSON.stringify([context.swarmUrl.replace(/\/+$/u, ""), context.swarmId, pool.id]))
    .digest("hex")
    .slice(0, 12);
  /** The worker's own line. Its id is the one the hub reports as busy. */
  const commandFor = (workerId: string): string =>
    `${swarmWorkerCommand({ ...context, tokenEnv, slots: pool.slots, labels: pool.labels })} --worker-id ${shellQuote(workerId)}`;
  if (pool.driver === "docker")
    return dockerPoolDriver({ pool, context, commandFor, tokenEnv, scope });
  if (pool.driver.startsWith("command:")) {
    const machinesFor = (env: Readonly<Record<string, string>>) =>
      createCommandMachineDriver({
        ...context.command,
        command: pool.driver.slice("command:".length).trim(),
        isolationClass: "process",
        kind: "command",
        env: {
          OMEGA_SWARM_URL: context.swarmUrl,
          OMEGA_SWARM_ID: context.swarmId,
          OMEGA_SWARM_POOL: pool.id,
          OMEGA_SWARM_SLOTS: String(pool.slots),
          ...env,
        },
        envPassthrough: [tokenEnv, ...(context.command?.envPassthrough ?? [])],
      });
    const machines = machinesFor({});
    const ownershipNonce = `omega-swarm-${scope}`;
    const workerOf = (handle: MachineHandle): SwarmPoolWorker => ({
      workerId: handle.machineId,
      providerRef: handle.providerRef,
      startedAtMs: Date.now(),
      handle,
    });
    const handleOf = (worker: SwarmPoolWorker): MachineHandle => {
      if (worker.handle === undefined)
        throw new MachineError("unknown_machine", `No machine for worker ${worker.workerId}.`);
      return worker.handle;
    };
    return {
      kind: "command",
      scope,
      async provision(workerId) {
        const env = { OMEGA_SWARM_WORKER_COMMAND: commandFor(workerId) };
        return workerOf(
          await machinesFor(env).provision({
            machineId: workerId,
            ownershipNonce,
            spec: { templateId: pool.template, region: pool.region, labels: pool.labels },
          }),
        );
      },
      terminate: async (worker) => machines.terminate(handleOf(worker)),
      probe: async (worker) => machines.probe(handleOf(worker)),
      list: async () => (await machines.listOwned!(ownershipNonce)).map(workerOf),
    };
  }
  if (!listRemoteSandboxProviders().includes(pool.driver)) {
    throw new MachineError(
      "driver_unavailable",
      `Pool ${pool.id}: ${pool.driver} is not registered as a remote sandbox provider.`,
    );
  }
  throw new MachineError(
    "driver_unavailable",
    `Pool ${pool.id}: ${pool.driver} workers cannot start until hosted workers join with single-use tokens. Use command:<script> or docker on machines you own.`,
  );
}

/**
 * The `omega worker --swarm` line for this swarm. `--watch` keeps an idle worker polling, so a warm
 * worker outlives an empty queue. The token stays an env reference, never a value.
 */
export function swarmWorkerCommand(options: {
  readonly swarmUrl: string;
  readonly swarmId: string;
  readonly slots: number;
  readonly labels?: PlacementLabels;
  readonly tokenEnv?: string;
}): string {
  const tokenEnv = options.tokenEnv ?? SWARM_POOL_TOKEN_ENV;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokenEnv))
    throw new MachineError("invalid_options", "tokenEnv must be an env var name.");
  const labels = Object.entries(options.labels ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ` --labels ${shellQuote(`${key}=${value}`)}`)
    .join("");
  return (
    `omega worker --swarm ${shellQuote(options.swarmUrl)} --swarm-id ${shellQuote(options.swarmId)}` +
    ` --join-token "$${tokenEnv}" --watch --slots ${options.slots}${labels}`
  );
}

function dockerPoolDriver(options: {
  readonly pool: SwarmPool;
  readonly context: SwarmPoolDriverContext;
  readonly commandFor: (workerId: string) => string;
  readonly tokenEnv: string;
  readonly scope: string;
}): SwarmPoolDriver {
  const { pool, context, commandFor, tokenEnv, scope } = options;
  const docker = context.docker ?? runDocker;
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", tokenEnv]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  // A loopback hub is only reachable from a container on the host network.
  const network = isLoopbackUrl(context.swarmUrl) ? ["--network", "host"] : [];
  return {
    kind: "docker",
    scope,
    async provision(workerId) {
      const containerId = (
        await docker(
          [
            "run",
            "--detach",
            "--rm",
            "--label",
            `omega.swarm.scope=${scope}`,
            "--label",
            `omega.swarm.id=${context.swarmId}`,
            "--label",
            `omega.swarm.pool=${pool.id}`,
            "--label",
            `omega.swarm.worker=${workerId}`,
            ...network,
            "--env",
            tokenEnv,
            pool.template,
            "sh",
            "-c",
            `exec ${commandFor(workerId)}`,
          ],
          env,
        )
      ).trim();
      if (!/^[0-9a-f]{12,64}$/u.test(containerId)) {
        throw new MachineError(
          "provision_failed",
          `docker run returned no container id for ${workerId}.`,
        );
      }
      return { workerId, providerRef: containerId, startedAtMs: Date.now() };
    },
    async terminate(worker) {
      await docker(["rm", "--force", worker.providerRef], env);
    },
    async probe(worker) {
      // Containers run with --rm: one that is not running is gone.
      const id = await docker(["ps", "--quiet", "--filter", `id=${worker.providerRef}`], env);
      const running = id.trim() !== "";
      return { running, exists: running };
    },
    async list() {
      const format = '{{.ID}} {{.Label "omega.swarm.worker"}}';
      const listed = await docker(
        ["ps", "--no-trunc", "--filter", `label=omega.swarm.scope=${scope}`, "--format", format],
        env,
      );
      return listed
        .split("\n")
        .map((line) => line.trim().split(" "))
        .filter((fields) => fields.length === 2)
        .map(([providerRef, workerId]) => ({
          workerId: workerId!,
          providerRef: providerRef!,
          startedAtMs: Date.now(),
        }));
    },
  };
}

function runDocker(args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      [...args],
      { env, timeout: DOCKER_TIMEOUT_MS, maxBuffer: 1_000_000 },
      (error, stdout, stderr) => {
        if (error)
          reject(
            new MachineError(
              "driver_unavailable",
              `docker ${args[0]} failed: ${String(stderr).trim() || error.message}`,
            ),
          );
        else resolve(String(stdout));
      },
    );
  });
}

function driverName(value: unknown): SwarmPoolDriverName {
  if (typeof value === "string") {
    const driver = value.trim();
    if (driver.startsWith("command:") && driver.slice("command:".length).trim().length > 0) {
      return driver as `command:${string}`;
    }
    if (
      driver === "docker" ||
      driver === "byo" ||
      (SWARM_HOSTED_POOL_DRIVERS as readonly string[]).includes(driver)
    ) {
      return driver as SwarmPoolDriverName;
    }
  }
  throw new MachineError(
    "invalid_options",
    `Unknown swarm pool driver ${JSON.stringify(value)}. Use e2b, daytona, modal, omega, docker, byo or command:<script>.`,
  );
}

function integer(value: unknown, field: string, min: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > MAX_POOL_SIZE) {
    throw new MachineError(
      "invalid_options",
      `Swarm pool ${field} must be an integer from ${min} to ${MAX_POOL_SIZE}.`,
    );
  }
  return value as number;
}

function count(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new MachineError(
      "invalid_options",
      `Swarm demand ${field} must be a non-negative integer.`,
    );
  }
  return value as number;
}

function isLoopbackUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.replace(/^\[|\]$/gu, "");
    return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/u.test(host);
  } catch {
    return false;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
