import { randomUUID } from "node:crypto";
/**
 * @module telemetry/queue
 *
 * Bounded offline event queue stored at `~/.omega/telemetry-queue.json` (mode 0600).
 * Enforces strict event count, total byte size, and age limits so disk usage stays
 * tightly bounded even on permanently air-gapped or offline machines.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { omegaHomeDirectory } from "./config.js";
import type { TelemetryEventName, TelemetryPrimitive } from "./schema.js";

export const MAX_TELEMETRY_QUEUE_EVENTS = 500;
export const MAX_TELEMETRY_QUEUE_BYTES = 256 * 1024;
export const MAX_TELEMETRY_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export interface QueuedTelemetryEvent {
  /**
   * Random id made when the event is recorded and kept across resends, so PostHog drops the copies when a batch it
   * stored is sent again (its reply was late or lost). Absent on events an older version queued.
   */
  readonly uuid?: string;
  readonly event: TelemetryEventName;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly properties: Readonly<Record<string, TelemetryPrimitive | boolean>>;
}

export function telemetryQueuePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(omegaHomeDirectory(env), "telemetry-queue.json");
}

function pruneEvents(
  events: readonly QueuedTelemetryEvent[],
  nowMs: number,
): QueuedTelemetryEvent[] {
  const cutoff = nowMs - MAX_TELEMETRY_EVENT_AGE_MS;
  const fresh = events.filter((item) => {
    const ts = Date.parse(item.timestamp);
    return Number.isFinite(ts) && ts >= cutoff;
  });
  let kept =
    fresh.length > MAX_TELEMETRY_QUEUE_EVENTS
      ? fresh.slice(fresh.length - MAX_TELEMETRY_QUEUE_EVENTS)
      : [...fresh];
  while (
    kept.length > 0 &&
    Buffer.byteLength(JSON.stringify(kept), "utf8") > MAX_TELEMETRY_QUEUE_BYTES
  ) {
    kept = kept.slice(Math.max(1, Math.floor(kept.length / 4)));
  }
  return kept;
}

export function loadTelemetryQueue(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): QueuedTelemetryEvent[] {
  return readTelemetryQueueFile(telemetryQueuePath(env), nowMs);
}

function readTelemetryQueueFile(filePath: string, nowMs: number): QueuedTelemetryEvent[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed)) return [];
    const valid: QueuedTelemetryEvent[] = [];
    for (const entry of parsed) {
      if (
        entry !== null &&
        typeof entry === "object" &&
        typeof (entry as Record<string, unknown>)["event"] === "string" &&
        typeof (entry as Record<string, unknown>)["distinct_id"] === "string" &&
        typeof (entry as Record<string, unknown>)["timestamp"] === "string"
      ) {
        valid.push(entry as QueuedTelemetryEvent);
      }
    }
    return pruneEvents(valid, nowMs);
  } catch {
    return [];
  }
}

export function saveTelemetryQueue(
  events: readonly QueuedTelemetryEvent[],
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): void {
  const filePath = telemetryQueuePath(env);
  const pruned = pruneEvents(events, nowMs);
  if (pruned.length === 0) {
    clearTelemetryQueue(env);
    return;
  }
  try {
    const dir = path.dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmpPath, JSON.stringify(pruned), { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
    renameSync(tmpPath, filePath);
  } catch {
    // Queue I/O errors must never affect CLI stability.
  }
}

export function clearTelemetryQueue(env: NodeJS.ProcessEnv = process.env): void {
  try {
    rmSync(telemetryQueuePath(env), { force: true });
  } catch {
    // ignore
  }
}

function eventKey(item: QueuedTelemetryEvent): string {
  return item.uuid ?? `${item.event}:${item.timestamp}:${item.distinct_id}`;
}

/** Add events to the disk queue, skipping any already there (a crash is persisted before it is buffered). */
export function appendToTelemetryQueue(
  events: readonly QueuedTelemetryEvent[],
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): void {
  if (events.length === 0) return;
  const existing = loadTelemetryQueue(env, nowMs);
  const seen = new Set(existing.map(eventKey));
  saveTelemetryQueue([...existing, ...events.filter((item) => !seen.has(eventKey(item)))], env, nowMs);
}

/** Drop delivered events from the disk queue, keeping whatever other processes added meanwhile. */
export function removeFromTelemetryQueue(
  events: readonly QueuedTelemetryEvent[],
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): void {
  if (events.length === 0 || !existsSync(telemetryQueuePath(env))) return;
  const sent = new Set(events.map(eventKey));
  saveTelemetryQueue(
    loadTelemetryQueue(env, nowMs).filter((item) => !sent.has(eventKey(item))),
    env,
    nowMs,
  );
}

const SENDING_MARKER = ".sending.";

/**
 * Take the whole disk queue for sending by renaming it, so events other processes add while it is in flight
 * land in a fresh queue file instead of being deleted with the sent batch. Returns the claimed file, or
 * undefined when there is no queue.
 */
export function claimTelemetryQueue(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const filePath = telemetryQueuePath(env);
  const claimed = `${filePath}${SENDING_MARKER}${process.pid}.${randomUUID()}`;
  try {
    renameSync(filePath, claimed);
    return claimed;
  } catch {
    return undefined;
  }
}

/** The events in a claimed file. */
export function readClaimedTelemetryQueue(
  claimed: string,
  nowMs: number = Date.now(),
): QueuedTelemetryEvent[] {
  return readTelemetryQueueFile(claimed, nowMs);
}

/** Put a claimed file's events back in the disk queue (the send failed) and delete the claimed file. */
export function returnClaimedTelemetryQueue(
  claimed: string,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): void {
  appendToTelemetryQueue(readTelemetryQueueFile(claimed, nowMs), env, nowMs);
  try {
    rmSync(claimed, { force: true });
  } catch {
    // ignore
  }
}

/** Claimed files: one a flusher is sending now, or one a killed flusher left behind. */
export function claimedTelemetryQueues(env: NodeJS.ProcessEnv = process.env): string[] {
  const filePath = telemetryQueuePath(env);
  const prefix = `${path.basename(filePath)}${SENDING_MARKER}`;
  try {
    return readdirSync(path.dirname(filePath))
      .filter((name) => name.startsWith(prefix))
      .map((name) => path.join(path.dirname(filePath), name));
  } catch {
    return [];
  }
}

/** Delete every queued event, claimed files included (`omega telemetry off`). */
export function discardTelemetryQueues(env: NodeJS.ProcessEnv = process.env): void {
  clearTelemetryQueue(env);
  for (const claimed of claimedTelemetryQueues(env)) {
    try {
      rmSync(claimed, { force: true });
    } catch {
      // ignore
    }
  }
}
