import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import type { RedisCommandClient } from "./redis-stores.js";

/** The atomic operation a receiver performs before acting on an A2A delivery. */
export interface A2ADeliveryLedger {
  /** Returns true exactly once for a task/delivery pair. */
  claim(taskId: string, deliveryId: string): Promise<boolean>;
}

/** Process-local ledger for hosts that already provide their own durable claim service. */
export class InMemoryA2ADeliveryLedger implements A2ADeliveryLedger {
  private readonly claimed = new Set<string>();

  async claim(taskId: string, deliveryId: string): Promise<boolean> {
    const key = ledgerKey(taskId, deliveryId);
    if (this.claimed.has(key)) return false;
    this.claimed.add(key);
    return true;
  }
}

interface FileLedgerState {
  readonly version: 1;
  readonly claimed: Record<string, string>;
}

/**
 * Durable ledger for a single shared filesystem. Claims are serialized with the same lock used by file stores,
 * so separate Omega processes cannot both act on the first copy. Use {@link RedisA2ADeliveryLedger} when gateways
 * run on different hosts.
 */
export class FileA2ADeliveryLedger implements A2ADeliveryLedger {
  constructor(private readonly filePath: string) {}

  async claim(taskId: string, deliveryId: string): Promise<boolean> {
    const key = ledgerKey(taskId, deliveryId);
    return withFileStoreLock(this.filePath, "A2A delivery ledger", async () => {
      const state = await readFileLedger(this.filePath);
      if (Object.hasOwn(state.claimed, key)) return false;
      const next: FileLedgerState = {
        version: 1,
        claimed: { ...state.claimed, [key]: new Date().toISOString() },
      };
      await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(next) + "\n", { encoding: "utf8", mode: 0o600 });
        await rename(temporary, this.filePath);
      } finally {
        await rm(temporary, { force: true });
      }
      return true;
    });
  }
}

/** Redis-backed ledger for gateways that need one atomic claim namespace across hosts. */
export class RedisA2ADeliveryLedger implements A2ADeliveryLedger {
  private readonly prefix: string;
  private readonly ttlSeconds: number | undefined;

  constructor(options: {
    readonly client: RedisCommandClient;
    readonly prefix?: string;
    readonly ttlSeconds?: number;
  }) {
    this.client = options.client;
    this.prefix = options.prefix ?? "omega:{a2a-delivery}";
    if (!/^[A-Za-z0-9:_{}-]{1,128}$/.test(this.prefix)) {
      throw new RangeError("Invalid A2A delivery ledger prefix");
    }
    if (
      options.ttlSeconds !== undefined &&
      (!Number.isSafeInteger(options.ttlSeconds) || options.ttlSeconds < 1)
    ) {
      throw new RangeError("A2A delivery ledger ttlSeconds must be a positive integer");
    }
    this.ttlSeconds = options.ttlSeconds;
  }

  private readonly client: RedisCommandClient;

  async claim(taskId: string, deliveryId: string): Promise<boolean> {
    const key = `${this.prefix}:${ledgerKey(taskId, deliveryId)}`;
    const result = await this.client.command([
      "SET",
      key,
      "1",
      "NX",
      ...(this.ttlSeconds === undefined ? [] : ["EX", String(this.ttlSeconds)]),
    ]);
    return result === "OK";
  }
}

function ledgerKey(taskId: string, deliveryId: string): string {
  if (taskId.length === 0 || deliveryId.length === 0) {
    throw new TypeError("A2A delivery ledger keys must be non-empty");
  }
  return createHash("sha256")
    .update(taskId, "utf8")
    .update("\0", "utf8")
    .update(deliveryId, "utf8")
    .digest("hex");
}

async function readFileLedger(filePath: string): Promise<FileLedgerState> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
    if (!isFileLedgerState(parsed)) throw new Error();
    return parsed;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return { version: 1, claimed: {} };
    }
    throw new Error("A2A delivery ledger is corrupt or unreadable.");
  }
}

function isFileLedgerState(value: unknown): value is FileLedgerState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    record["version"] !== 1 ||
    record["claimed"] === null ||
    typeof record["claimed"] !== "object" ||
    Array.isArray(record["claimed"])
  ) {
    return false;
  }
  return Object.values(record["claimed"] as Record<string, unknown>).every(
    (timestamp) => typeof timestamp === "string",
  );
}
