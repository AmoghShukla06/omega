import { randomUUID } from "node:crypto";

/** A durable claim on a running background lane. */
export interface BackgroundLaneLease {
  readonly pid: number;
  readonly leaseId: string;
  readonly expiresAt: string;
}

/** The first provider call must not hold one session's launch queue indefinitely. */
export const BACKGROUND_LANE_FIRST_MODEL_CALL_TIMEOUT_MS = 30_000;
/** A lane cannot spend forever in retries, tools, or later model calls. */
export const BACKGROUND_LANE_MAX_DURATION_MS = 15 * 60 * 1000;
/** The owner is refreshed well before it expires while the lane is alive. */
export const BACKGROUND_LANE_LEASE_DURATION_MS = 60_000;
export const BACKGROUND_LANE_LEASE_HEARTBEAT_MS = 15_000;

export function createBackgroundLaneLease(
  nowMs = Date.now(),
  pid = process.pid,
  leaseId: string | undefined = randomUUID(),
  durationMs = BACKGROUND_LANE_LEASE_DURATION_MS,
): BackgroundLaneLease {
  return { pid, leaseId: leaseId ?? randomUUID(), expiresAt: new Date(nowMs + durationMs).toISOString() };
}

export function renewBackgroundLaneLease(
  lease: BackgroundLaneLease,
  nowMs = Date.now(),
  durationMs = BACKGROUND_LANE_LEASE_DURATION_MS,
): BackgroundLaneLease {
  return { ...lease, expiresAt: new Date(nowMs + durationMs).toISOString() };
}

export function parseBackgroundLaneLease(value: unknown): BackgroundLaneLease | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  const pid = entry.pid;
  const leaseId = entry.leaseId;
  const expiresAt = entry.expiresAt;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0
    || typeof leaseId !== "string" || leaseId.length === 0
    || typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))) {
    return undefined;
  }
  return { pid, leaseId, expiresAt };
}

function processIsAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A second Omega process may only treat a running lane as owned while its claim is live. */
export function backgroundLaneLeaseIsLive(
  lease: BackgroundLaneLease | undefined,
  nowMs = Date.now(),
  isAlive: (pid: number) => boolean = processIsAlive,
): boolean {
  return lease !== undefined && Date.parse(lease.expiresAt) > nowMs && isAlive(lease.pid);
}
