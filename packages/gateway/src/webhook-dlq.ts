/**
 * Signed-webhook replay guard + ack-first retry Dead-Letter Queue (DLQ) for `@omega/gateway`.
 *
 * Complements {@link createGatewayWebhookRegistry} so ack-first (202) background deliveries
 * never silently drop on transient errors or provider rate limits:
 *   1. Replay guard: bounded TTL-expiring dedupe at the verified ingress boundary (works even
 *      when an inbound payload carries no `messageId`).
 *   2. Dead-Letter Queue (DLQ): captures deliveries that still fail after bounded retries,
 *      scrubs credentials from error messages, and supports explicit operator replay.
 */
import { createHash, randomUUID } from "node:crypto";
import { deliverStreaming, type DeliveryResult } from "./delivery.js";
import type { GatewayRunner } from "./runner.js";
import type { SendRetryOptions } from "./send-retry.js";
import type { MessageEvent, PlatformAdapter } from "./types.js";

export interface WebhookReplayGuard {
  /**
   * Atomically record `key` if not seen (or expired). Returns `true` if newly accepted,
   * `false` if this delivery is an active replay within its retention window.
   */
  checkAndRecord(key: string, ttlMs?: number): boolean;
  /** Number of active (non-expired) entries currently tracked. */
  size(): number;
  clear(): void;
}

export interface MemoryReplayGuardOptions {
  readonly maxEntries?: number | undefined;
  readonly defaultTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Bounded in-memory replay guard with deterministic TTL expiration and FIFO capacity cap.
 * Suitable for single-node gateways and testable against injectable clocks.
 */
export function createMemoryReplayGuard(options: MemoryReplayGuardOptions = {}): WebhookReplayGuard {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 16_384));
  const defaultTtlMs = Math.max(1_000, Math.floor(options.defaultTtlMs ?? 301_000));
  const now = options.now ?? Date.now;
  const entries = new Map<string, number>();

  const prune = (currentMs: number): void => {
    for (const [key, expiresAt] of entries) {
      if (currentMs >= expiresAt) {
        entries.delete(key);
      }
    }
  };

  return {
    checkAndRecord(key: string, ttlMs?: number): boolean {
      const currentMs = now();
      const existing = entries.get(key);
      if (existing !== undefined) {
        if (currentMs < existing) {
          return false;
        }
        entries.delete(key);
      }
      if (entries.size >= maxEntries) {
        prune(currentMs);
        while (entries.size >= maxEntries) {
          const oldest = entries.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          entries.delete(oldest);
        }
      }
      const retention = ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : defaultTtlMs;
      entries.set(key, currentMs + retention);
      return true;
    },
    size(): number {
      prune(now());
      return entries.size;
    },
    clear(): void {
      entries.clear();
    }
  };
}

/** Build a collision-safe replay key from platform + explicit delivery id or raw body/timestamp hash. */
export function webhookDeliveryReplayKey(input: {
  readonly platform: string;
  readonly rawBody: string;
  readonly deliveryId?: string | undefined;
  readonly timestamp?: string | undefined;
}): string {
  if (input.deliveryId !== undefined && input.deliveryId.trim().length > 0) {
    return `${encodeURIComponent(input.platform)}:id:${encodeURIComponent(input.deliveryId.trim())}`;
  }
  const digest = createHash("sha256")
    .update(input.platform, "utf8")
    .update("\0", "utf8")
    .update(input.timestamp ?? "", "utf8")
    .update("\0", "utf8")
    .update(input.rawBody, "utf8")
    .digest("hex");
  return `${encodeURIComponent(input.platform)}:sha256:${digest}`;
}

export interface WebhookDeadLetterRecord {
  readonly id: string;
  readonly platform: string;
  readonly event: MessageEvent;
  readonly attempts: number;
  readonly lastError: string;
  readonly firstFailedAt: string;
  readonly lastFailedAt: string;
  readonly replayed: boolean;
  readonly replayedAt?: string | undefined;
}

export interface WebhookDeadLetterQueue {
  enqueue(input: {
    readonly platform: string;
    readonly event: MessageEvent;
    readonly attempts: number;
    readonly error: unknown;
  }): WebhookDeadLetterRecord;
  list(filter?: { readonly platform?: string | undefined; readonly includeReplayed?: boolean | undefined }): readonly WebhookDeadLetterRecord[];
  get(id: string): WebhookDeadLetterRecord | undefined;
  markReplayed(id: string): WebhookDeadLetterRecord | undefined;
  remove(id: string): boolean;
  size(): number;
  clear(): void;
}

function scrubDlqError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/g, "Bearer [REDACTED]")
    .replace(/\b(?=[A-Z0-9_]*?(?:SECRET|TOKEN|PASSWORD|API_KEY))([A-Z0-9_]*)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .slice(0, 512);
}

/** Bounded in-memory Dead-Letter Queue for failed ack-first webhook deliveries. */
export function createMemoryWebhookDlq(options: {
  readonly maxEntries?: number | undefined;
  readonly now?: (() => number) | undefined;
} = {}): WebhookDeadLetterQueue {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 4_096));
  const now = options.now ?? Date.now;
  const records = new Map<string, WebhookDeadLetterRecord>();

  return {
    enqueue(input): WebhookDeadLetterRecord {
      while (records.size >= maxEntries) {
        const oldest = records.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        records.delete(oldest);
      }
      const id = `dlq_${randomUUID()}`;
      const ts = new Date(now()).toISOString();
      const record: WebhookDeadLetterRecord = Object.freeze({
        id,
        platform: input.platform,
        event: input.event,
        attempts: Math.max(1, Math.floor(input.attempts)),
        lastError: scrubDlqError(input.error),
        firstFailedAt: ts,
        lastFailedAt: ts,
        replayed: false
      });
      records.set(id, record);
      return record;
    },

    list(filter = {}): readonly WebhookDeadLetterRecord[] {
      const out: WebhookDeadLetterRecord[] = [];
      for (const rec of records.values()) {
        if (filter.platform !== undefined && rec.platform !== filter.platform) continue;
        if (filter.includeReplayed !== true && rec.replayed) continue;
        out.push(rec);
      }
      return Object.freeze(out);
    },

    get(id: string): WebhookDeadLetterRecord | undefined {
      return records.get(id);
    },

    markReplayed(id: string): WebhookDeadLetterRecord | undefined {
      const existing = records.get(id);
      if (existing === undefined) return undefined;
      const updated: WebhookDeadLetterRecord = Object.freeze({
        ...existing,
        replayed: true,
        replayedAt: new Date(now()).toISOString()
      });
      records.set(id, updated);
      return updated;
    },

    remove(id: string): boolean {
      return records.delete(id);
    },

    size(): number {
      return records.size;
    },

    clear(): void {
      records.clear();
    }
  };
}

/**
 * Replay one dead-lettered delivery through `deliverStreaming` (with optional retry) and mark
 * the DLQ entry `replayed: true` on success.
 */
export async function replayWebhookDeadLetter(options: {
  readonly dlq: WebhookDeadLetterQueue;
  readonly id: string;
  readonly adapter: PlatformAdapter;
  readonly runner: GatewayRunner;
  readonly retry?: SendRetryOptions | undefined;
}): Promise<{ readonly ok: boolean; readonly record?: WebhookDeadLetterRecord | undefined; readonly result?: DeliveryResult | undefined; readonly error?: string | undefined }> {
  const existing = options.dlq.get(options.id);
  if (existing === undefined) {
    return { ok: false, error: `Dead-letter record not found: ${options.id}` };
  }
  try {
    const result = await deliverStreaming({
      adapter: options.adapter,
      runner: options.runner,
      event: existing.event,
      ...(options.retry !== undefined ? { retry: options.retry } : {})
    });
    if (result.delivered === false) {
      return { ok: false, record: existing, result, error: scrubDlqError(result.deliveryError ?? "send_failed") };
    }
    const updated = options.dlq.markReplayed(options.id);
    return { ok: true, record: updated, result };
  } catch (error) {
    return { ok: false, record: existing, error: scrubDlqError(error) };
  }
}
