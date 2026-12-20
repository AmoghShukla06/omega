import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export type HostAdmissionKind = "background-lane" | "society-member" | "task-tree-child";
export type HostAdmissionWaitReason = "active-lane-limit" | "cpu-load" | "free-memory";

export interface HostResourceMetrics {
  readonly parallelism: number;
  readonly load1: number;
  readonly freeMemoryRatio: number;
}

export interface HostAdmissionWait {
  readonly kind: HostAdmissionKind;
  readonly reason: HostAdmissionWaitReason;
  readonly active: number;
  readonly limit: number;
  readonly metrics: HostResourceMetrics;
}

export interface HostAdmissionAcquireOptions {
  readonly signal?: AbortSignal;
}

export interface HostAdmissionLease {
  readonly release: () => Promise<void>;
}

export interface HostResourceAdmission {
  readonly acquire: (
    kind: HostAdmissionKind,
    options?: HostAdmissionAcquireOptions,
  ) => Promise<HostAdmissionLease | undefined>;
  readonly lockPath: string;
  readonly maxConcurrent: number;
}

export interface CreateHostResourceAdmissionOptions {
  readonly userId?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly lockPath?: string;
  readonly maxConcurrent?: number;
  readonly minFreeMemoryRatio?: number;
  readonly maxLoadPerCore?: number;
  readonly pollMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly metrics?: () => HostResourceMetrics;
  readonly isOpen?: () => boolean;
  readonly onWait?: (wait: HostAdmissionWait) => void;
}

interface AdmissionState {
  readonly leases: Record<string, AdmissionLeaseRecord>;
}

interface AdmissionLeaseRecord {
  readonly pid: number;
  readonly startedAt: number;
  readonly kind: HostAdmissionKind;
}

const LOCK_STALE_MS = 15_000;
const LEASE_STALE_MS = 12 * 60 * 60 * 1_000;
const DEFAULT_MIN_FREE_MEMORY_RATIO = 0.2;
const DEFAULT_MAX_LOAD_PER_CORE = 1.25;
const DEFAULT_POLL_MS = 250;

function positiveInt(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function ratio(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed < 1 ? parsed : undefined;
}

function finitePositive(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function hostParallelism(): number {
  const osWithParallelism = os as typeof os & { availableParallelism?: () => number };
  const value = osWithParallelism.availableParallelism?.() ?? os.cpus().length;
  return Math.max(1, Math.floor(value));
}

function defaultLockPath(
  userId: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : undefined;
  const owner = userId ?? env.USER ?? env.USERNAME ?? uid ?? "default";
  const safeOwner = encodeURIComponent(owner).replace(/%/gu, "_");
  return path.join(os.tmpdir(), "omega-host-admission", `${safeOwner}.json`);
}

function defaultMetrics(): HostResourceMetrics {
  const parallelism = hostParallelism();
  const totalMemory = Math.max(1, os.totalmem());
  return {
    parallelism,
    load1: os.loadavg()[0] ?? 0,
    freeMemoryRatio: os.freemem() / totalMemory,
  };
}

function isNotFound(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

function isAlreadyExists(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "EEXIST";
}

async function readState(lockPath: string): Promise<AdmissionState> {
  try {
    const raw = JSON.parse(await readFile(lockPath, "utf8")) as unknown;
    if (
      raw === null ||
      typeof raw !== "object" ||
      !("leases" in raw) ||
      raw.leases === null ||
      typeof raw.leases !== "object"
    ) {
      return { leases: {} };
    }
    return { leases: raw.leases as Record<string, AdmissionLeaseRecord> };
  } catch (error) {
    if (isNotFound(error)) return { leases: {} };
    return { leases: {} };
  }
}

async function writeState(lockPath: string, state: AdmissionState): Promise<void> {
  const temporary = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, lockPath);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function withStateLock<T>(lockPath: string, action: () => Promise<T>): Promise<T> {
  const mutexPath = `${lockPath}.mutex`;
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  for (;;) {
    let acquired = false;
    try {
      const handle = await open(mutexPath, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      await handle.close();
      acquired = true;
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      try {
        const age = Date.now() - (await stat(mutexPath)).mtimeMs;
        if (age > LOCK_STALE_MS) await rm(mutexPath, { force: true });
      } catch (statError) {
        if (!isNotFound(statError)) throw statError;
      }
    }
    if (!acquired) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      continue;
    }
    try {
      return await action();
    } finally {
      await rm(mutexPath, { force: true });
    }
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error !== null && typeof error === "object" && "code" in error && error.code === "EPERM";
  }
}

function pruneLeases(state: AdmissionState, now: number): AdmissionState {
  const leases = Object.fromEntries(
    Object.entries(state.leases).filter(
      ([, lease]) =>
        lease !== null &&
        typeof lease === "object" &&
        now - lease.startedAt < LEASE_STALE_MS &&
        processIsAlive(lease.pid),
    ),
  );
  return { leases };
}

function waitReason(
  active: number,
  limit: number,
  metrics: HostResourceMetrics,
  minFreeMemoryRatio: number,
  maxLoadPerCore: number,
): HostAdmissionWaitReason | undefined {
  if (metrics.freeMemoryRatio < minFreeMemoryRatio) return "free-memory";
  if (metrics.load1 > metrics.parallelism * maxLoadPerCore) return "cpu-load";
  if (active >= limit) return "active-lane-limit";
  return undefined;
}

export function createHostResourceAdmission(
  options: CreateHostResourceAdmissionOptions = {},
): HostResourceAdmission {
  const env = options.env ?? process.env;
  const metrics = options.metrics ?? defaultMetrics;
  const initialMetrics = metrics();
  const maxConcurrent = Math.max(
    1,
    options.maxConcurrent ??
      positiveInt(env.OMEGA_HOST_MAX_LANES) ??
      Math.floor(initialMetrics.parallelism * 0.75),
  );
  const minFreeMemoryRatio = Math.max(
    0,
    Math.min(
      0.95,
      options.minFreeMemoryRatio ??
        ratio(env.OMEGA_HOST_MIN_FREE_MEMORY) ??
        DEFAULT_MIN_FREE_MEMORY_RATIO,
    ),
  );
  const maxLoadPerCore = Math.max(
    0.1,
    options.maxLoadPerCore ??
      finitePositive(env.OMEGA_HOST_MAX_LOAD_PER_CORE) ??
      DEFAULT_MAX_LOAD_PER_CORE,
  );
  const pollMs = Math.max(
    25,
    options.pollMs ?? positiveInt(env.OMEGA_HOST_ADMISSION_POLL_MS) ?? DEFAULT_POLL_MS,
  );
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const lockPath = options.lockPath ?? defaultLockPath(options.userId, env);

  const acquire = async (
    kind: HostAdmissionKind,
    acquireOptions: HostAdmissionAcquireOptions = {},
  ): Promise<HostAdmissionLease | undefined> => {
    let lastWaitReason: HostAdmissionWaitReason | undefined;
    for (;;) {
      if (options.isOpen?.() === false || acquireOptions.signal?.aborted === true) return undefined;
      const currentMetrics = metrics();
      const leaseId = `${process.pid}-${randomUUID()}`;
      const decision = await withStateLock(lockPath, async () => {
        const state = pruneLeases(await readState(lockPath), Date.now());
        const active = Object.keys(state.leases).length;
        const reason = waitReason(
          active,
          maxConcurrent,
          currentMetrics,
          minFreeMemoryRatio,
          maxLoadPerCore,
        );
        if (reason !== undefined) {
          await writeState(lockPath, state);
          return { admitted: false as const, reason, active };
        }
        await writeState(lockPath, {
          leases: {
            ...state.leases,
            [leaseId]: { pid: process.pid, startedAt: Date.now(), kind },
          },
        });
        return { admitted: true as const };
      });
      if (decision.admitted) {
        let released = false;
        return {
          release: async () => {
            if (released) return;
            released = true;
            await withStateLock(lockPath, async () => {
              const state = await readState(lockPath);
              if (state.leases[leaseId] === undefined) return;
              const leases = { ...state.leases };
              delete leases[leaseId];
              await writeState(lockPath, { leases });
            });
          },
        };
      }
      if (lastWaitReason !== decision.reason) {
        lastWaitReason = decision.reason;
        try {
          options.onWait?.({
            kind,
            reason: decision.reason,
            active: decision.active,
            limit: maxConcurrent,
            metrics: currentMetrics,
          });
        } catch {
          // Capacity reporting is a convenience and must not break the queue.
        }
      }
      await sleep(pollMs);
    }
  };

  return { acquire, lockPath, maxConcurrent };
}
