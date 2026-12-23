/**
 * DreamingEngine — orchestrates the 4-phase Omega Memory sleep consolidation cycle
 * over our real existing memory organs:
 *   - Phase 1: Slow-Wave Replay & Abstraction (reconcileMemory + optional event-log runConsolidationCycle)
 *   - Phase 2: REM Contradiction & Echo Reconciliation (reconcileMemory + demoteMemoryEchoCandidates +
 *              memory-supersession + bitemporal validTo/invalidatedAt envelopes)
 *   - Phase 3: Cross-Session Pattern & Lesson Synthesis (buildPreferenceProfile + cross-session synthesis)
 *   - Phase 4: Synaptic Pruning, Compaction & Reversible DreamReceipt (evictDecayedMemories + purgeExpired +
 *              optional compactLowValueMemories + snapshot-backed 1-click rollbackDreamCycle)
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { resolveStorePath } from "../memory-file-durability.js";
import { writeFileAtomically, writeFileExclusively } from "../memory-file-lock.js";
import path from "node:path";
import { createId, nowIso } from "../internal/id.js";
import { ownField } from "../internal/own-fields.js";
import type { MemoryEventLog } from "../event-log/index.js";
import { evictDecayedMemories } from "../memory-decay-eviction.js";
import { demoteMemoryEchoCandidates, memoryTurnRole } from "../memory-echo-demotion.js";
import { purgeExpired } from "../memory-expired-purge.js";
import {
  detectPlainLanguageContradictions,
  memoryTenancyDuplicateKey,
  normalizeMemoryDuplicateText
} from "../memory-plain-contradictions.js";
import { isQuarantinedMemoryRecord } from "../memory-quarantine.js";
import { memoryRecordExplicitlyHumanAuthored } from "../memory-record-authorship.js";
import {
  reconcileMemory,
  type ReconciliationSignal
} from "../memory-reconciliation.js";
import {
  MEMORY_SUPERSEDES_METADATA_KEY,
  memorySupersedesIds,
  supersededMemoryIds
} from "../memory-supersession.js";
import { compactLowValueMemories, type MemoryCompactionReport } from "../mgmt/compaction.js";
import { runConsolidationCycle } from "../mgmt/consolidation.js";
import { buildPreferenceProfile } from "../mgmt/preference-profile.js";
import { CONSOLIDATED_FROM_KEY, type ConsolidationCycleReport } from "../mgmt/types.js";
import {
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  type MemoryOperation,
  type MemorySnapshotBundle,
  type MemorySnapshotExportOptions,
  type MemorySnapshotRestoreOptions,
  type MemoryStore,
  type MemoryVersionSnapshot
} from "../stores/memory.js";
import { createMemoryRecord, memorySnapshotStateFingerprint } from "../stores/memory.js";
import { MemorySnapshotRestoreConflictError } from "../stores/memory-store-guards.js";
import { memoryErasedDigestBacking, memoryStoreDataKey } from "../stores/memory-audit-digests.js";
import { MemoryFileKeyError } from "../stores/memory-file-encryption.js";
import { supportsMemoryTombstones } from "../stores/memory-tombstones.js";
import {
  createBitemporalEnvelope,
  readBitemporalEnvelope,
  withBitemporalEnvelope
} from "../temporal/envelope.js";
import {
  MEMORY_RETENTION_CLASS_METADATA_KEY,
  type BitemporalEnvelope
} from "../temporal/types.js";
import type { JsonObject, JsonValue, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";
import {
  DEFAULT_DREAM_COST_PER_1K_TOKENS_USD,
  DEFAULT_DREAM_LOCK_TTL_MS,
  DEFAULT_DREAM_MAX_COST_USD,
  DEFAULT_DREAM_MAX_TOKENS,
  DreamCycleLockedError,
  DreamingError,
  OMEGA_MEMORY_DREAMING_PROTOCOL,
  type DreamCycleOptions,
  type DreamDemotedEcho,
  type DreamDiffEntry,
  type DreamFlaggedConflict,
  type DreamMetrics,
  type DreamPhaseSummary,
  type DreamReceipt,
  type DreamReceiptStore,
  type DreamResolvedConflict,
  type DreamRollbackResult,
  type DreamSynthesizedLesson,
  type DreamUndoSnapshot
} from "./types.js";

// ---------------------------------------------------------------------------
// Capability probes on MemoryStore
// ---------------------------------------------------------------------------

interface SnapshotCapableStore extends MemoryStore {
  exportSnapshot(options?: MemorySnapshotExportOptions): Promise<MemorySnapshotBundle>;
  restoreSnapshot(given: MemorySnapshotBundle, options?: MemorySnapshotRestoreOptions): Promise<MemoryVersionSnapshot>;
}

interface UpdateCapableStore extends MemoryStore {
  update(
    id: string,
    patch: {
      readonly content?: string;
      readonly importance?: number;
      readonly tags?: readonly string[];
      readonly metadata?: JsonObject;
    },
    opts?: { readonly actor?: { readonly agentId?: string; readonly userId?: string } }
  ): Promise<MemoryRecord | undefined>;
}

interface TemporalEnvelopeCapableStore extends MemoryStore {
  applyTemporalEnvelope(
    id: string,
    envelope: BitemporalEnvelope,
    opts?: { readonly actor?: { readonly agentId?: string; readonly userId?: string } }
  ): Promise<MemoryRecord | undefined>;
}

function supportsSnapshots(store: MemoryStore): store is SnapshotCapableStore {
  const candidate = store as Partial<SnapshotCapableStore>;
  return typeof candidate.exportSnapshot === "function" && typeof candidate.restoreSnapshot === "function";
}

function supportsUpdate(store: MemoryStore): store is UpdateCapableStore {
  return typeof (store as Partial<UpdateCapableStore>).update === "function";
}

function supportsApplyTemporalEnvelope(store: MemoryStore): store is TemporalEnvelopeCapableStore {
  return typeof (store as Partial<TemporalEnvelopeCapableStore>).applyTemporalEnvelope === "function";
}

function resolveStoreFilePath(store: MemoryStore, explicit?: string): string | undefined {
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return path.resolve(explicit);
  }
  const internalPath = (store as { readonly filePath?: unknown }).filePath;
  if (typeof internalPath === "string" && internalPath.trim().length > 0) {
    return path.resolve(internalPath);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Single-flight lock registry (in-process + optional filesystem lockfile)
// ---------------------------------------------------------------------------

const activeStoreLocks = new WeakMap<object, string>();
const activePathLocks = new Map<string, string>();

interface AcquiredLock {
  readonly storeKey: string;
  readonly lockFilePath?: string;
  release(): Promise<void>;
}

async function acquireSingleFlightLock(
  store: MemoryStore,
  dreamId: string,
  storeFilePath: string | undefined,
  stateDir: string | undefined,
  lockTtlMs: number,
  nowIsoValue: string
): Promise<AcquiredLock> {
  const normalizedPath = storeFilePath !== undefined ? path.resolve(storeFilePath) : undefined;
  const storeKey = normalizedPath ?? `memory-store:${store.constructor?.name ?? "store"}`;

  const existingObj = activeStoreLocks.get(store);
  if (existingObj !== undefined) {
    throw new DreamCycleLockedError(storeKey, existingObj);
  }
  if (normalizedPath !== undefined) {
    const existingPath = activePathLocks.get(normalizedPath);
    if (existingPath !== undefined) {
      throw new DreamCycleLockedError(storeKey, existingPath);
    }
  }

  let lockFilePath: string | undefined;
  if (normalizedPath !== undefined) {
    lockFilePath = `${normalizedPath}.dream.lock`;
  } else if (stateDir !== undefined) {
    lockFilePath = path.join(path.resolve(stateDir), "memory-dream.lock");
  }

  if (lockFilePath !== undefined) {
    await mkdir(path.dirname(lockFilePath), { recursive: true });
    const payload = JSON.stringify({
      protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
      dreamId,
      pid: process.pid,
      acquiredAt: nowIsoValue
    });
    const acquired = await tryCreateLockFile(lockFilePath, payload, lockTtlMs, Date.parse(nowIsoValue));
    if (!acquired.ok) {
      throw new DreamCycleLockedError(storeKey, acquired.holderDreamId);
    }
  }

  activeStoreLocks.set(store, dreamId);
  if (normalizedPath !== undefined) {
    activePathLocks.set(normalizedPath, dreamId);
  }

  let released = false;
  return {
    storeKey,
    ...(lockFilePath !== undefined ? { lockFilePath } : {}),
    async release(): Promise<void> {
      if (released) return;
      released = true;
      if (activeStoreLocks.get(store) === dreamId) {
        activeStoreLocks.delete(store);
      }
      if (normalizedPath !== undefined && activePathLocks.get(normalizedPath) === dreamId) {
        activePathLocks.delete(normalizedPath);
      }
      if (lockFilePath !== undefined) {
        try {
          await rm(lockFilePath, { force: true });
        } catch {
          // Best-effort cleanup if lockfile was already removed.
        }
      }
    }
  };
}

async function tryCreateLockFile(
  lockFilePath: string,
  payload: string,
  lockTtlMs: number,
  nowMs: number
): Promise<{ readonly ok: true } | { readonly ok: false; readonly holderDreamId?: string }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockFilePath, "wx", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
      } finally {
        await handle.close();
      }
      return { ok: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") throw error;
      // Inspect existing lockfile to check whether it is stale.
      let holderDreamId: string | undefined;
      let stale = false;
      try {
        const raw = await readFile(lockFilePath, "utf8");
        const parsed = JSON.parse(raw) as { readonly dreamId?: unknown; readonly acquiredAt?: unknown };
        if (typeof parsed.dreamId === "string") holderDreamId = parsed.dreamId;
        const acquiredMs = typeof parsed.acquiredAt === "string" ? Date.parse(parsed.acquiredAt) : Number.NaN;
        if (Number.isFinite(acquiredMs) && Number.isFinite(nowMs) && nowMs - acquiredMs > lockTtlMs) {
          stale = true;
        }
      } catch {
        // Fallback to mtime staleness check if lockfile is partially written/corrupt.
        try {
          const info = await stat(lockFilePath);
          if (Number.isFinite(nowMs) && nowMs - info.mtimeMs > lockTtlMs) {
            stale = true;
          }
        } catch {
          stale = true;
        }
      }
      if (stale && attempt === 0) {
        await rm(lockFilePath, { force: true });
        continue;
      }
      return { ok: false, ...(holderDreamId !== undefined ? { holderDreamId } : {}) };
    }
  }
  return { ok: false };
}

// ---------------------------------------------------------------------------
// Receipt stores (in-memory & durable JSON file)
// ---------------------------------------------------------------------------

const MAX_RETAINED_UNDO_CYCLES = 2;
const MAX_DREAM_UNDO_BYTES = 4 * 1024 * 1024;
const MAX_FULL_BUNDLE_RECORDS = 500;
const MEMORY_APPLY_DREAM_ROLLBACK_SYMBOL = Symbol.for("omega.memory.applyDreamRollback");
const MEMORY_WHOLE_STORE_DREAM_ROLLBACK_SYMBOL = Symbol.for("omega.memory.wholeStoreDreamRollback");
const SCRUB_RECEIPT_STORE_SYMBOL = Symbol.for("omega.memory.dreamReceiptStore.scrub");
const LEGACY_SCRUB_RECEIPT_STORE_SYMBOL = Symbol.for("omega.dream.scrubErasedRecord");
const FORGET_TRIMMED_RECORDS_SYMBOL = Symbol.for("omega.memory.dreamReceiptStore.forgetTrimmed"); // called by stores/automatic-records.ts
const UNDO_FILE_SUFFIX = ".undo.enc";

function canonicalRecordSha256(record: MemoryRecord): string {
  const stableStringify = (value: unknown): string => {
    if (value === null) return "null";
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
    if (Array.isArray(value)) return "[" + value.map((v) => (v === undefined ? "null" : stableStringify(v))).join(",") + "]";
    if (typeof value === "object") {
      const obj = value as Record<string, unknown>;
      const parts: string[] = [];
      for (const k of Object.keys(obj).sort()) {
        const desc = Object.getOwnPropertyDescriptor(obj, k);
        if (desc === undefined || !Object.hasOwn(desc, "value") || desc.value === undefined) continue;
        parts.push(JSON.stringify(k) + ":" + stableStringify(desc.value));
      }
      return "{" + parts.join(",") + "}";
    }
    return "null";
  };
  return createHash("sha256").update(stableStringify(record)).digest("hex");
}

/**
 * Resolve a durable scope for cross-session abstractions and lessons.
 * Never writes scope="session" without a sessionId, and never merges records across conflicting owners.
 */
function resolveCrossSessionDerivedScope(members: readonly MemoryRecord[]): {
  readonly scope: MemoryScope;
  readonly ownerId?: string;
  readonly orgId?: string;
  readonly workspaceId?: string;
  readonly agentId?: string;
} | undefined {
  if (members.length === 0) return undefined;
  const lead = members[0]!;
  const orgValues = new Set<string>();
  const ownerValues = new Set<string>();
  const workspaceValues = new Set<string>();
  const agentValues = new Set<string>();
  for (const m of members) {
    const o = ownField(m, "orgId");
    if (typeof o === "string" && o.length > 0) orgValues.add(o);
    const ow = ownField(m, "ownerId");
    if (typeof ow === "string" && ow.length > 0) ownerValues.add(ow);
    const ws = ownField(m, "workspaceId");
    if (typeof ws === "string" && ws.length > 0) workspaceValues.add(ws);
    const ag = ownField(m, "agentId");
    if (typeof ag === "string" && ag.length > 0) agentValues.add(ag);
  }
  if (orgValues.size > 1 || ownerValues.size > 1) return undefined;
  const orgId = orgValues.size === 1 ? [...orgValues][0] : undefined;
  const ownerId = ownerValues.size === 1 ? [...ownerValues][0] : undefined;
  const workspaceId = workspaceValues.size === 1 ? [...workspaceValues][0] : undefined;
  const agentId = agentValues.size === 1 ? [...agentValues][0] : undefined;
  if (lead.scope !== "session") {
    return {
      scope: lead.scope,
      ...(ownField(lead, "ownerId") !== undefined ? { ownerId: ownField(lead, "ownerId")! } : {}),
      ...(ownField(lead, "orgId") !== undefined ? { orgId: ownField(lead, "orgId")! } : {}),
      ...(ownField(lead, "workspaceId") !== undefined ? { workspaceId: ownField(lead, "workspaceId")! } : {}),
      ...(ownField(lead, "agentId") !== undefined ? { agentId: ownField(lead, "agentId")! } : {})
    };
  }
  if (ownerId !== undefined) {
    return {
      scope: "user",
      ownerId,
      ...(orgId !== undefined ? { orgId } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(agentId !== undefined ? { agentId } : {})
    };
  }
  if (ownerValues.size === 0 && workspaceId !== undefined) {
    return {
      scope: "workspace",
      workspaceId,
      ...(orgId !== undefined ? { orgId } : {}),
      ...(agentId !== undefined ? { agentId } : {})
    };
  }
  if (ownerValues.size === 0 && agentId !== undefined) {
    return {
      scope: "agent",
      agentId,
      ...(orgId !== undefined ? { orgId } : {})
    };
  }
  return undefined;
}

/** In-memory receipt store (default when no file path is provided). */
export class InMemoryDreamReceiptStore implements DreamReceiptStore {
  private readonly receipts = new Map<string, DreamReceipt>();
  private readonly order: string[] = [];

  constructor() {
    const scrub = async (erasedId: string): Promise<void> => {
      for (const [dreamId, existing] of this.receipts.entries()) {
        const scrubbed = scrubReceiptForErasedId(existing, erasedId);
        if (scrubbed !== existing) {
          this.receipts.set(dreamId, structuredClone(scrubbed));
        }
      }
    };
    Object.defineProperty(this, SCRUB_RECEIPT_STORE_SYMBOL, { value: scrub });
    Object.defineProperty(this, LEGACY_SCRUB_RECEIPT_STORE_SYMBOL, { value: scrub });
  }

  async save(receipt: DreamReceipt): Promise<void> {
    if (!this.receipts.has(receipt.dreamId)) {
      this.order.push(receipt.dreamId);
    }
    this.receipts.set(receipt.dreamId, structuredClone(receipt));
    let retainedWithUndo = 0;
    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const id = this.order[i]!;
      const item = this.receipts.get(id);
      if (item === undefined || item.undo === undefined) continue;
      retainedWithUndo += 1;
      if (retainedWithUndo > MAX_RETAINED_UNDO_CYCLES) {
        this.receipts.set(id, { ...stripUndo(item), reversible: false });
      }
    }
  }

  async get(dreamId: string): Promise<DreamReceipt | undefined> {
    const found = this.receipts.get(dreamId);
    return found === undefined ? undefined : structuredClone(found);
  }

  async list(limit = 50): Promise<readonly DreamReceipt[]> {
    const ids = [...this.order].reverse().slice(0, Math.max(0, limit));
    const result: DreamReceipt[] = [];
    for (const id of ids) {
      const item = this.receipts.get(id);
      if (item !== undefined) result.push(structuredClone(item));
    }
    return result;
  }
}

/** Options for {@link FileDreamReceiptStore}. */ export interface FileDreamReceiptStoreOptions {
  /**
   * Memory store whose data key seals this receipt file (a `FileMemoryStore` or a view over one).
   * Omitted, or a store with no data key (`encryption: false`, an in-memory store): the file is written as clear text.
   */
  readonly keyStore?: object;
  /** Optional explicit 32-byte key (raw bytes, base64, or 64-char hex). */
  readonly key?: string | Uint8Array;
  /** Optional explicit off-box key file path (base64 or hex). */
  readonly keyFile?: string;
}

const DREAM_RECEIPTS_SEAL_MARK = "omegaDreamReceiptsEncrypted";
const DREAM_RECEIPTS_SEAL_LABEL = "omega-memory-dream-receipts/v1";
const DREAM_RECEIPTS_SEAL_ALGORITHM = "aes-256-gcm";
const DREAM_RECEIPTS_IV_BYTES = 12;
const DREAM_RECEIPTS_TAG_BYTES = 16;

interface DreamReceiptsEnvelope {
  readonly omegaDreamReceiptsEncrypted: 1;
  readonly alg: typeof DREAM_RECEIPTS_SEAL_ALGORITHM;
  readonly keyId: string;
  readonly iv: string;
  readonly tag: string;
  readonly data: string;
}

function decodeDreamKeyMaterial(value: string | Uint8Array): Buffer | undefined {
  let buf: Buffer | undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      buf = Buffer.from(trimmed, "hex");
    } else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) {
      buf = Buffer.from(trimmed, "base64");
    }
  } else {
    buf = Buffer.from(value);
  }
  return buf !== undefined && buf.length === 32 ? buf : undefined;
}

function safeUndoFileName(dreamId: string): string {
  return `${dreamId.replace(/[^A-Za-z0-9._-]/g, "_")}${UNDO_FILE_SUFFIX}`;
}

/** The receipt-file key: HMAC-SHA256 of a fixed purpose label under the store's data key, so it is never the data key itself. */
function dreamReceiptsKey(dataKey: Buffer): Buffer {
  return createHmac("sha256", dataKey).update(DREAM_RECEIPTS_SEAL_LABEL, "utf8").digest();
}

function dreamReceiptsKeyId(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function isSealedDreamReceipts(parsed: unknown): parsed is Partial<DreamReceiptsEnvelope> {
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Object.hasOwn(parsed, DREAM_RECEIPTS_SEAL_MARK);
}

function sealDreamReceipts(key: Buffer, plain: string): string {
  const iv = randomBytes(DREAM_RECEIPTS_IV_BYTES);
  const cipher = createCipheriv(DREAM_RECEIPTS_SEAL_ALGORITHM, key, iv, { authTagLength: DREAM_RECEIPTS_TAG_BYTES });
  cipher.setAAD(Buffer.from(DREAM_RECEIPTS_SEAL_LABEL, "utf8"));
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const envelope: DreamReceiptsEnvelope = {
    omegaDreamReceiptsEncrypted: 1,
    alg: DREAM_RECEIPTS_SEAL_ALGORITHM,
    keyId: dreamReceiptsKeyId(key),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64")
  };
  return `${JSON.stringify(envelope)}\n`;
}

function openDreamReceipts(key: Buffer | undefined, envelope: Partial<DreamReceiptsEnvelope>, filePath: string): string {
  if (key === undefined) {
    throw new MemoryFileKeyError("key_missing", "The dream receipt file is sealed and no memory store data key was given to open it.", filePath);
  }
  if (envelope.omegaDreamReceiptsEncrypted !== 1 || envelope.alg !== DREAM_RECEIPTS_SEAL_ALGORITHM || typeof envelope.iv !== "string"
    || typeof envelope.tag !== "string" || typeof envelope.data !== "string" || typeof envelope.keyId !== "string") {
    throw new MemoryFileKeyError("sealed_damaged", "The sealed dream receipt file is in a shape this release does not read.", filePath);
  }
  if (envelope.keyId !== dreamReceiptsKeyId(key)) {
    throw new MemoryFileKeyError("key_mismatch", "The dream receipt file is sealed with a different key than the memory store's.", filePath);
  }
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  if (iv.length !== DREAM_RECEIPTS_IV_BYTES || tag.length !== DREAM_RECEIPTS_TAG_BYTES) {
    throw new MemoryFileKeyError("sealed_damaged", "The sealed dream receipt file did not authenticate: its iv or tag has the wrong length.", filePath);
  }
  try {
    const decipher = createDecipheriv(DREAM_RECEIPTS_SEAL_ALGORITHM, key, iv, { authTagLength: DREAM_RECEIPTS_TAG_BYTES });
    decipher.setAAD(Buffer.from(DREAM_RECEIPTS_SEAL_LABEL, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new MemoryFileKeyError("sealed_damaged", "The sealed dream receipt file did not authenticate: it was changed or damaged.", filePath);
  }
}

/**
 * Atomic JSON file-backed receipt store so dream history & rollbacks survive restarts. With a `keyStore` that has a data key
 * the file (and bounded sidecar undo files) are sealed (AES-256-GCM) under a key derived from that data key; a clear-text
 * file from an earlier release is still read, and the next save seals it.
 */
const receiptFileWriteQueues = new Map<string, Promise<unknown>>();

function serializeReceiptFileWork<T>(filePath: string, work: () => Promise<T>): Promise<T> {
  const prev = receiptFileWriteQueues.get(filePath) ?? Promise.resolve();
  const next = prev.then(work, work);
  const settled = next.then(() => undefined, () => undefined);
  receiptFileWriteQueues.set(filePath, settled);
  return next.finally(() => {
    if (receiptFileWriteQueues.get(filePath) === settled) receiptFileWriteQueues.delete(filePath);
  });
}

export class FileDreamReceiptStore implements DreamReceiptStore {
  readonly filePath: string;
  private readonly undoDir: string;
  private readonly keyStore: object | undefined;
  private readonly explicitKey: Buffer | undefined;
  private readonly explicitKeyFile: string | undefined;

  constructor(filePath: string, options: FileDreamReceiptStoreOptions = {}) {
    this.filePath = path.resolve(filePath);
    this.undoDir = `${this.filePath}.undo`;
    const keyStore = ownField(options, "keyStore");
    this.keyStore = keyStore !== null && typeof keyStore === "object" ? keyStore : undefined;
    const explicitKeyOpt = ownField(options, "key");
    this.explicitKey = (typeof explicitKeyOpt === "string" || explicitKeyOpt instanceof Uint8Array)
      ? decodeDreamKeyMaterial(explicitKeyOpt)
      : undefined;
    const explicitKeyFileOpt = ownField(options, "keyFile");
    this.explicitKeyFile = typeof explicitKeyFileOpt === "string" && explicitKeyFileOpt.trim().length > 0
      ? path.resolve(explicitKeyFileOpt)
      : undefined;
    const scrub = (erasedId: string): Promise<void> =>
      serializeReceiptFileWork(this.filePath, async () => {
        const all = await this.readAll();
        if (all.length === 0) return;
        let changed = false;
        const updated: DreamReceipt[] = [];
        for (const receipt of all) {
          if (receipt.undo !== undefined) {
            // Legacy v1.0.x receipt with inline undo: scrub header, strip inline undo, mark non-reversible, and reseal.
            const scrubbedHeader = scrubReceiptForErasedId(stripUndo(receipt), erasedId);
            await this.deleteUndoPayload(receipt.dreamId);
            updated.push({ ...scrubbedHeader, reversible: false });
            changed = true;
            continue;
          }
          const scrubbedHeader = scrubReceiptForErasedId(receipt, erasedId);
          if (scrubbedHeader !== receipt) changed = true;
          updated.push(scrubbedHeader);
          const sidecarUndo = await this.readUndoPayload(receipt.dreamId);
          if (sidecarUndo !== undefined) {
            const scrubbedUndo = scrubUndoSnapshotForErasedId(sidecarUndo, erasedId);
            if (scrubbedUndo !== sidecarUndo) {
              await this.writeUndoPayload(receipt.dreamId, scrubbedUndo);
            }
          }
        }
        if (changed) await this.writeAll(updated);
      });
    Object.defineProperty(this, SCRUB_RECEIPT_STORE_SYMBOL, { value: scrub });
    Object.defineProperty(this, LEGACY_SCRUB_RECEIPT_STORE_SYMBOL, { value: scrub });
    Object.defineProperty(this, FORGET_TRIMMED_RECORDS_SYMBOL, {
      value: (ids: ReadonlySet<string>) => serializeReceiptFileWork(this.filePath, () => this.forgetTrimmed(ids))
    });
  }

  private undoFilePath(dreamId: string): string {
    return path.join(this.undoDir, safeUndoFileName(dreamId));
  }

  private async sealKey(): Promise<Buffer | undefined> {
    if (this.explicitKey !== undefined) return dreamReceiptsKey(this.explicitKey);
    if (this.explicitKeyFile !== undefined) {
      try {
        const raw = (await readFile(this.explicitKeyFile, "utf8")).trim();
        const decoded = decodeDreamKeyMaterial(raw);
        if (decoded !== undefined) return dreamReceiptsKey(decoded);
      } catch {
        // fall through
      }
    }
    if (this.keyStore !== undefined) {
      let dataKey: Buffer | undefined;
      try {
        dataKey = await memoryStoreDataKey(memoryErasedDigestBacking(this.keyStore)); // through a tenant view to the store that holds the key
      } catch (error) {
        if (error instanceof MemoryFileKeyError && error.code === "key_missing") return undefined;
        throw error;
      }
      return dataKey === undefined ? undefined : dreamReceiptsKey(dataKey);
    }
    const envRaw = process.env["OMEGA_MEMORY_FILE_KEY"];
    if (typeof envRaw === "string" && envRaw.trim().length > 0) {
      const envDecoded = decodeDreamKeyMaterial(envRaw);
      if (envDecoded !== undefined) return dreamReceiptsKey(envDecoded);
    }
    return undefined;
  }

  private async readAll(): Promise<DreamReceipt[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return [];
      throw error;
    }
    let parsed = JSON.parse(raw) as unknown;
    if (isSealedDreamReceipts(parsed)) {
      parsed = JSON.parse(openDreamReceipts(await this.sealKey(), parsed, this.filePath)) as unknown;
    }
    const receipts = parsed !== null && typeof parsed === "object" ? (parsed as { readonly receipts?: unknown }).receipts : undefined;
    return Array.isArray(receipts) ? (receipts as DreamReceipt[]) : [];
  }

  private async writeAll(receipts: readonly DreamReceipt[]): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const plain = JSON.stringify(
      { protocol: OMEGA_MEMORY_DREAMING_PROTOCOL, receipts },
      null,
      2
    );
    const key = await this.sealKey();
    const body = key === undefined ? plain : sealDreamReceipts(key, plain);
    await writeFileAtomically(this.filePath, body);
  }

  private async writeUndoPayload(dreamId: string, undo: DreamUndoSnapshot): Promise<boolean> {
    const plain = JSON.stringify(undo);
    if (Buffer.byteLength(plain, "utf8") > MAX_DREAM_UNDO_BYTES) {
      return false;
    }
    const key = await this.sealKey();
    await mkdir(this.undoDir, { recursive: true });
    const target = this.undoFilePath(dreamId);
    const body = key === undefined ? plain : sealDreamReceipts(key, plain);
    await writeFileAtomically(target, body);
    return true;
  }

  private async readUndoPayload(dreamId: string): Promise<DreamUndoSnapshot | undefined> {
    const target = this.undoFilePath(dreamId);
    let raw: string;
    try {
      raw = await readFile(target, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return undefined;
      throw error;
    }
    let parsed = JSON.parse(raw) as unknown;
    if (isSealedDreamReceipts(parsed)) {
      parsed = JSON.parse(openDreamReceipts(await this.sealKey(), parsed, target)) as unknown;
    }
    return parsed !== null && typeof parsed === "object" ? (parsed as DreamUndoSnapshot) : undefined;
  }

  private async deleteUndoPayload(dreamId: string): Promise<void> {
    await rm(this.undoFilePath(dreamId), { force: true }).catch(() => {});
  }

  async save(receipt: DreamReceipt): Promise<void> {
    await serializeReceiptFileWork(this.filePath, async () => {
      const all = await this.readAll();
      let header: DreamReceipt = stripUndo(receipt);
      if (receipt.undo !== undefined && receipt.reversible) {
        const savedUndo = await this.writeUndoPayload(receipt.dreamId, receipt.undo);
        if (!savedUndo) {
          header = { ...header, reversible: false };
        }
      } else if (receipt.status === "rolled_back" || !receipt.reversible) {
        await this.deleteUndoPayload(receipt.dreamId);
      }
      const index = all.findIndex((item) => item.dreamId === receipt.dreamId);
      if (index >= 0) {
        all[index] = header;
      } else {
        all.push(header);
      }

      // Prune undo payloads beyond MAX_RETAINED_UNDO_CYCLES and migrate/strip any legacy v1.0.x inline undo.
      let retainedUndoCount = 0;
      for (let i = all.length - 1; i >= 0; i -= 1) {
        const item = all[i]!;
        if (item.reversible && item.status === "applied") {
          retainedUndoCount += 1;
          if (retainedUndoCount > MAX_RETAINED_UNDO_CYCLES) {
            await this.deleteUndoPayload(item.dreamId);
            all[i] = { ...stripUndo(item), reversible: false };
          } else if (item.undo !== undefined) {
            const savedLegacy = await this.writeUndoPayload(item.dreamId, item.undo);
            all[i] = savedLegacy ? stripUndo(item) : { ...stripUndo(item), reversible: false };
          }
        } else if (item.undo !== undefined) {
          await this.deleteUndoPayload(item.dreamId);
          all[i] = stripUndo(item);
        }
      }
      await this.writeAll(all);
    });
  }

  /** Take the records a store is about to trim (`automaticRecordLimit`) out of the receipts and every undo file. No erase can name them later. */
  private async forgetTrimmed(ids: ReadonlySet<string>): Promise<void> {
    for (const name of await undoFileNames(this.undoDir)) {
      const dreamId = name.slice(0, -UNDO_FILE_SUFFIX.length);
      await forgetTrimmedInFile(this.undoFilePath(dreamId), ids, {
        read: () => this.readUndoPayload(dreamId),
        forget: undoWithoutTrimmedRecords,
        write: async (undo) => {
          if (!(await this.writeUndoPayload(dreamId, undo))) await rm(this.undoFilePath(dreamId), { force: true });
        }
      });
    }
    await forgetTrimmedInFile(this.filePath, ids, {
      read: () => this.readAll(),
      forget: (receipts, named) => {
        const next = receipts.map((receipt) => {
          const undo = receipt.undo === undefined ? undefined : undoWithoutTrimmedRecords(receipt.undo, named); // a v1.0.x receipt holds its undo itself
          return named.reduce(scrubReceiptForErasedId, undo === receipt.undo ? receipt : { ...receipt, undo: undo! });
        });
        return next.some((receipt, index) => receipt !== receipts[index]) ? next : receipts;
      },
      write: (receipts) => this.writeAll(receipts)
    });
  }

  async get(dreamId: string): Promise<DreamReceipt | undefined> {
    const all = await this.readAll();
    const found = all.find((item) => item.dreamId === dreamId);
    if (found === undefined) return undefined;
    if (found.undo !== undefined) return found;
    if (!found.reversible) return found;
    const undo = await this.readUndoPayload(dreamId);
    return undo !== undefined ? { ...found, undo } : found;
  }

  async list(limit = 50): Promise<readonly DreamReceipt[]> {
    const all = await this.readAll();
    return [...all].reverse().slice(0, Math.max(0, limit)).map((item) => stripUndo(item));
  }
}
const MEMORY_ERASURE_LISTENERS_SYMBOL = Symbol.for("omega.memory.erasureListeners");
const MEMORY_ERASURE_COUNTS_SYMBOL = Symbol.for("omega.memory.erasureCounts");
const MEMORY_FILE_ERASURE_SCRUBBERS_SYMBOL = Symbol.for("omega.memory.fileErasureScrubbers");
const MEMORY_PATH_RECEIPT_SCRUBBERS_SYMBOL = Symbol.for("omega.memory.pathReceiptScrubbers");
const MEMORY_STORE_PATH_SYMBOL = Symbol.for("omega.memory.storePath");

/** The ids `store`'s erases named (its `erasedIds()`), or none for a store that does not list them. */
async function storeErasedIds(store: MemoryStore): Promise<ReadonlySet<string>> {
  let holder: object = store;
  if (typeof (store as { readonly erasedIds?: unknown }).erasedIds !== "function") holder = memoryErasedDigestBacking(store); // a tenant view: its store's list
  const list = (holder as { readonly erasedIds?: unknown }).erasedIds;
  if (typeof list !== "function") return new Set();
  const ids = (await (list as () => Promise<unknown>).call(holder)) as unknown;
  return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
}

/** Per-id erasure counts exposed by shipped stores (or undefined on custom stores without count tracking). */
const DREAM_PURGE_SCOPE_SYMBOL = Symbol.for("omega.memory.dreamPurgeScope");

async function runInDreamPurgeScope<T>(store: MemoryStore, work: () => Promise<T>): Promise<T> {
  let holder: object = store;
  let runScoped = (holder as unknown as Record<symbol, unknown>)[DREAM_PURGE_SCOPE_SYMBOL];
  if (typeof runScoped !== "function") {
    holder = memoryErasedDigestBacking(store);
    runScoped = (holder as unknown as Record<symbol, unknown>)[DREAM_PURGE_SCOPE_SYMBOL];
  }
  return typeof runScoped === "function" ? (runScoped as (fn: () => Promise<T>) => Promise<T>).call(holder, work) : work();
}

async function storeErasureCounts(store: MemoryStore): Promise<ReadonlyMap<string, number> | undefined> {
  let holder: object = store;
  let getter = (holder as unknown as Record<symbol, unknown>)[MEMORY_ERASURE_COUNTS_SYMBOL];
  if (typeof getter !== "function") {
    holder = memoryErasedDigestBacking(store);
    getter = (holder as unknown as Record<symbol, unknown>)[MEMORY_ERASURE_COUNTS_SYMBOL];
  }
  if (typeof getter !== "function") return undefined;
  const counts = await (getter as () => unknown).call(holder);
  return counts instanceof Map ? (counts as ReadonlyMap<string, number>) : undefined;
}

/** Backing path of `store` (including SQLite dbPath) without exposing raw JSON file bytes rewrite on non-file stores. */
function storeBackingPath(store: MemoryStore): string | undefined {
  let holder: object = store;
  let raw = (holder as unknown as Record<symbol, unknown>)[MEMORY_STORE_PATH_SYMBOL];
  if (typeof raw !== "string") {
    holder = memoryErasedDigestBacking(store);
    raw = (holder as unknown as Record<symbol, unknown>)[MEMORY_STORE_PATH_SYMBOL];
  }
  if (typeof raw === "string" && raw.trim().length > 0 && raw !== ":memory:") return path.resolve(raw);
  const filePath = (holder as { readonly filePath?: unknown }).filePath;
  return typeof filePath === "string" && filePath.trim().length > 0 ? path.resolve(filePath) : undefined;
}

interface StoreScrubRegistry {
  readonly receiptPaths: Set<string>;
  readonly memoryStores: Set<WeakRef<DreamReceiptStore>>;
  readonly refByStore: WeakMap<DreamReceiptStore, WeakRef<DreamReceiptStore>>;
  readonly listener: (erasedId: string) => Promise<void>;
}

const storeScrubRegistries = new WeakMap<object, StoreScrubRegistry>();

const memoryReceiptFinalizer = new FinalizationRegistry<{
  readonly targetRef: WeakRef<object>;
  readonly ref: WeakRef<DreamReceiptStore>;
}>(({ targetRef, ref }) => {
  const target = targetRef.deref();
  if (target === undefined) return;
  const registry = storeScrubRegistries.get(target);
  if (registry === undefined) return;
  registry.memoryStores.delete(ref);
  cleanupStoreScrubRegistryIfEmpty(target, registry);
});

function cleanupStoreScrubRegistryIfEmpty(target: object, registry: StoreScrubRegistry): void {
  if (registry.receiptPaths.size > 0 || registry.memoryStores.size > 0) return;
  storeScrubRegistries.delete(target);
  const set = (target as unknown as Record<symbol, unknown>)[MEMORY_ERASURE_LISTENERS_SYMBOL];
  if (set instanceof Set) set.delete(registry.listener);
}

function getOrCreateStoreScrubRegistry(target: object): StoreScrubRegistry {
  let registry = storeScrubRegistries.get(target);
  if (registry !== undefined) return registry;
  const targetRef = new WeakRef(target);
  const receiptPaths = new Set<string>();
  const memoryStores = new Set<WeakRef<DreamReceiptStore>>();
  const refByStore = new WeakMap<DreamReceiptStore, WeakRef<DreamReceiptStore>>();
  const listener = async (erasedId: string): Promise<void> => {
    const errors: unknown[] = [];
    for (const ref of [...memoryStores]) {
      const storeInstance = ref.deref();
      if (storeInstance === undefined) {
        memoryStores.delete(ref);
        continue;
      }
      try {
        await scrubReceiptStoreForErasedId(storeInstance, erasedId);
      } catch (error) {
        errors.push(error);
      }
    }
    const keyStore = targetRef.deref();
    for (const receiptPath of [...receiptPaths]) {
      try {
        await scrubReceiptFileIfPresent(receiptPath, erasedId, keyStore);
      } catch (error) {
        errors.push(error);
      }
    }
    if (keyStore !== undefined && registry !== undefined) {
      cleanupStoreScrubRegistryIfEmpty(keyStore, registry);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        errors.map((err) => (err instanceof Error ? err.message : String(err))).join("; ")
      );
    }
  };
  registry = { receiptPaths, memoryStores, refByStore, listener };
  storeScrubRegistries.set(target, registry);
  const rec = target as unknown as Record<symbol, unknown>;
  let set = rec[MEMORY_ERASURE_LISTENERS_SYMBOL];
  if (!(set instanceof Set)) {
    set = new Set<(erasedId: string) => Promise<void>>();
    Object.defineProperty(target, MEMORY_ERASURE_LISTENERS_SYMBOL, { value: set });
  }
  (set as Set<(erasedId: string) => Promise<void>>).add(listener);
  return registry;
}

function registerMemoryReceiptStore(target: object, receiptStore: DreamReceiptStore): void {
  const registry = getOrCreateStoreScrubRegistry(target);
  if (registry.refByStore.has(receiptStore)) return;
  const ref = new WeakRef(receiptStore);
  registry.refByStore.set(receiptStore, ref);
  registry.memoryStores.add(ref);
  memoryReceiptFinalizer.register(receiptStore, { targetRef: new WeakRef(target), ref }, ref);
}

function unregisterMemoryReceiptStore(target: object, receiptStore: DreamReceiptStore): void {
  const registry = storeScrubRegistries.get(target);
  if (registry === undefined) return;
  const ref = registry.refByStore.get(receiptStore);
  if (ref === undefined) return;
  registry.refByStore.delete(receiptStore);
  registry.memoryStores.delete(ref);
  memoryReceiptFinalizer.unregister(ref);
  cleanupStoreScrubRegistryIfEmpty(target, registry);
}

function registerStoreReceiptFilePath(target: object, receiptPath: string): void {
  const registry = getOrCreateStoreScrubRegistry(target);
  registry.receiptPaths.add(path.resolve(receiptPath));
}

/** Record a non-default receipt file path (string only, no strong ref to any engine or store) beside its store path. */
function registerPathReceiptFile(storePath: string, receiptPath: string): void {
  const resolvedStore = path.resolve(storePath);
  const resolvedReceipt = path.resolve(receiptPath);
  if (resolvedReceipt === `${resolvedStore}.dreams.json`) return;
  const g = globalThis as unknown as Record<symbol, unknown>;
  let map = g[MEMORY_PATH_RECEIPT_SCRUBBERS_SYMBOL];
  if (!(map instanceof Map)) {
    map = new Map<string, Set<string>>();
    Object.defineProperty(globalThis, MEMORY_PATH_RECEIPT_SCRUBBERS_SYMBOL, { value: map });
  }
  const typedMap = map as Map<string, Set<string>>;
  let set = typedMap.get(resolvedStore);
  if (set === undefined) {
    set = new Set();
    typedMap.set(resolvedStore, set);
  }
  set.add(resolvedReceipt);
}

async function scrubReceiptFileIfPresent(receiptPath: string, erasedId: string, keyStore?: object): Promise<void> {
  try {
    await stat(receiptPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return;
    throw error;
  }
  const receiptStore = new FileDreamReceiptStore(receiptPath, keyStore !== undefined ? { keyStore } : {});
  await scrubReceiptStoreForErasedId(receiptStore, erasedId);
}

function registerGlobalFileErasureScrubber(): void {
  const g = globalThis as unknown as Record<symbol, unknown>;
  let set = g[MEMORY_FILE_ERASURE_SCRUBBERS_SYMBOL];
  if (!(set instanceof Set)) {
    set = new Set<(storeFilePath: string, erasedId: string, keyStore?: object) => Promise<void>>();
    Object.defineProperty(globalThis, MEMORY_FILE_ERASURE_SCRUBBERS_SYMBOL, { value: set });
  }
  const typedSet = set as Set<(storeFilePath: string, erasedId: string, keyStore?: object) => Promise<void>>;
  const marker = Symbol.for("omega.memory.dreamReceiptFileScrubberRegistered");
  if ((g[marker] as boolean | undefined) === true) return;
  Object.defineProperty(globalThis, marker, { value: true });
  typedSet.add(async (storeFilePath: string, erasedId: string, keyStore?: object): Promise<void> => {
    const resolved = path.resolve(storeFilePath);
    if (resolved === ":memory:") return;
    const candidates = new Set<string>([`${resolved}.dreams.json`]);
    const pathMap = g[MEMORY_PATH_RECEIPT_SCRUBBERS_SYMBOL];
    if (pathMap instanceof Map) {
      const extra = pathMap.get(resolved);
      if (extra instanceof Set) {
        for (const entry of extra) {
          if (typeof entry === "string" && entry.length > 0) candidates.add(entry);
        }
      }
    }
    const errors: unknown[] = [];
    for (const receiptPath of candidates) {
      try {
        await scrubReceiptFileIfPresent(receiptPath, erasedId, keyStore);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        errors.map((err) => (err instanceof Error ? err.message : String(err))).join("; ")
      );
    }
  });
}

registerGlobalFileErasureScrubber();

function valueMentionsId(value: unknown, targetId: string): boolean {
  if (typeof value === "string") return value === targetId;
  if (Array.isArray(value)) return value.some((item) => valueMentionsId(item, targetId));
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((child) => valueMentionsId(child, targetId));
  }
  return false;
}

function operationMentionsErasedId(op: MemoryOperation, erasedId: string): boolean {
  if (op.memoryId === erasedId) return true;
  if (op.kind.startsWith("link.") && valueMentionsId(op, erasedId)) return true;
  if (op.before !== undefined && valueMentionsId(op.before, erasedId)) return true;
  if (op.after !== undefined && valueMentionsId(op.after, erasedId)) return true;
  return false;
}

/**
 * Scrub `erasedId` out of `bundle`, keeping all remaining records, blocks, and non-referencing links intact
 * with a recomputed snapshot and bundle fingerprint so rollback can still undo dream changes on remaining records.
 */
function withoutErasedRecords(
  bundle: MemorySnapshotBundle,
  erased: ReadonlySet<string>,
  priorErased: ReadonlySet<string>,
  scrubLinksAndOps = false
): MemorySnapshotBundle {
  const dropped = bundle.records.filter((record) => erased.has(record.id)).map((record) => record.id);
  const droppedLinks = scrubLinksAndOps
    ? bundle.links.some((link) => erased.has(link.sourceId) || erased.has(link.targetId))
    : false;
  const droppedOps = scrubLinksAndOps
    ? bundle.operations.some((op) => [...erased].some((id) => operationMentionsErasedId(op, id)))
    : false;
  const droppedRefs = scrubLinksAndOps
    ? bundle.snapshot.records.some((ref) => erased.has(ref.id))
    : false;
  const existingErased = ownField(bundle, "erasedIds") ?? [];
  const missingFromErasedList = [...erased].filter((id) => !existingErased.includes(id));
  if (dropped.length === 0 && !droppedLinks && !droppedOps && !droppedRefs && (!scrubLinksAndOps || missingFromErasedList.length === 0)) {
    return bundle;
  }
  const keep = bundle.records.filter((record) => !erased.has(record.id));
  const keepLinks = scrubLinksAndOps
    ? bundle.links.filter((link) => !erased.has(link.sourceId) && !erased.has(link.targetId))
    : bundle.links;
  const keepOps = droppedOps
    ? bundle.operations.filter((op) => ![...erased].some((id) => operationMentionsErasedId(op, id)))
    : bundle.operations;
  const nextSnapshot = scrubLinksAndOps
    ? createMemoryVersionSnapshot({
        records: keep,
        blocks: bundle.blocks,
        operations: keepOps,
        ...(bundle.snapshot.label !== undefined ? { label: bundle.snapshot.label } : {}),
        ...(bundle.snapshot.metadata !== undefined ? { metadata: bundle.snapshot.metadata } : {})
      })
    : bundle.snapshot;
  return createMemorySnapshotBundle({
    snapshot: nextSnapshot,
    records: keep,
    blocks: bundle.blocks,
    links: keepLinks,
    operations: keepOps,
    erasedIds: [...new Set([...priorErased, ...dropped, ...(scrubLinksAndOps ? missingFromErasedList : [])])],
    ...(bundle.metadata !== undefined ? { metadata: bundle.metadata } : {}),
    includeOperationChain: bundle.operationChain !== undefined
  });
}

function scrubUndoSnapshotForErasedId(undo: DreamUndoSnapshot, erasedId: string): DreamUndoSnapshot {
  const inPriorBundle =
    undo.priorBundle !== undefined &&
    (undo.priorBundle.records.some((record) => record.id === erasedId) ||
      undo.priorBundle.links.some((link) => link.sourceId === erasedId || link.targetId === erasedId) ||
      undo.priorBundle.snapshot.records.some((ref) => ref.id === erasedId) ||
      undo.priorBundle.operations.some((op) => operationMentionsErasedId(op, erasedId)));
  const inPriorRecords = undo.priorRecords.some((record) => record.id === erasedId);
  const inAdded = undo.addedRecordIds.includes(erasedId);
  const inUpdated = undo.updatedRecordIds.includes(erasedId);
  const inTombstoned = undo.tombstonedRecordIds.includes(erasedId);
  const inPurged = undo.purgedRecordIds.includes(erasedId);
  const inErasedByDream = undo.erasedByDreamRecordIds?.includes(erasedId) === true;
  const inCounts = undo.erasedByDreamCounts !== undefined && Object.hasOwn(undo.erasedByDreamCounts, erasedId);
  const inAfterSha = undo.updatedRecordAfterSha256 !== undefined && Object.hasOwn(undo.updatedRecordAfterSha256, erasedId);

  if (!inPriorBundle && !inPriorRecords && !inAdded && !inUpdated && !inTombstoned && !inPurged && !inErasedByDream && !inCounts && !inAfterSha) {
    return undo;
  }

  let nextBundle = undo.priorBundle;
  if (nextBundle !== undefined) {
    const existingBundleErased = new Set(ownField(nextBundle, "erasedIds") ?? []);
    nextBundle = withoutErasedRecords(nextBundle, new Set([erasedId]), existingBundleErased, true);
  }
  const nextCounts = undo.erasedByDreamCounts !== undefined && inCounts
    ? Object.fromEntries(Object.entries(undo.erasedByDreamCounts).filter(([key]) => key !== erasedId))
    : undo.erasedByDreamCounts;
  const nextErasedByDream = undo.erasedByDreamRecordIds?.filter((id) => id !== erasedId);

  const { priorFileBytesBase64: _droppedBytes, priorBundle: _oldBundle, ...restUndo } = undo;
  return {
    ...restUndo,
    ...(nextBundle !== undefined ? { priorBundle: nextBundle } : {}),
    priorRecords: undo.priorRecords.filter((record) => record.id !== erasedId),
    addedRecordIds: undo.addedRecordIds.filter((id) => id !== erasedId),
    updatedRecordIds: undo.updatedRecordIds.filter((id) => id !== erasedId),
    tombstonedRecordIds: undo.tombstonedRecordIds.filter((id) => id !== erasedId),
    purgedRecordIds: undo.purgedRecordIds.filter((id) => id !== erasedId),
    ...(nextErasedByDream !== undefined ? { erasedByDreamRecordIds: nextErasedByDream } : {}),
    ...(nextCounts !== undefined ? { erasedByDreamCounts: nextCounts } : {}),
    ...(undo.updatedRecordAfterSha256 !== undefined && inAfterSha
      ? { updatedRecordAfterSha256: Object.fromEntries(Object.entries(undo.updatedRecordAfterSha256).filter(([key]) => key !== erasedId)) }
      : {})
  };
}

/**
 * `undo` without the records the store trims. A rollback puts the whole store back only while every record is as the dream
 * left it, which ends with the trim, so the copies of the whole store go too: what stays is what the dream itself changed,
 * the form a dream over a large store saves in the first place. The next trims find nothing to take out.
 */
function undoWithoutTrimmedRecords(undo: DreamUndoSnapshot, trimmed: readonly string[]): DreamUndoSnapshot {
  const touched = new Set([...undo.updatedRecordIds, ...undo.tombstonedRecordIds, ...undo.purgedRecordIds]);
  const { priorBundle, priorFileBytesBase64, ...delta } = undo;
  const wholeStore =
    priorBundle !== undefined || priorFileBytesBase64 !== undefined || undo.priorRecords.some((record) => !touched.has(record.id));
  const kept: DreamUndoSnapshot = wholeStore
    ? {
        ...delta,
        priorRecords: undo.priorRecords.filter((record) => touched.has(record.id)),
        priorErasedRecordIds: undo.priorErasedRecordIds ?? priorBundle?.erasedIds ?? []
      }
    : undo;
  return trimmed.reduce(scrubUndoSnapshotForErasedId, kept);
}

async function undoFileNames(undoDir: string): Promise<string[]> {
  try {
    return (await readdir(undoDir)).filter((name) => name.endsWith(UNDO_FILE_SUFFIX));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Every string in a receipt or undo file that held nothing to take out, by path, for as long as the file stays the same. A
 * chat trims a record on most writes; without this each of them would open and read the files of the last dreams again.
 */
const readDreamFiles = new Map<string, { readonly stamp: string; readonly strings: ReadonlySet<string> }>();

async function forgetTrimmedInFile<T extends object>(
  file: string,
  ids: ReadonlySet<string>,
  on: {
    readonly read: () => Promise<T | undefined>;
    readonly forget: (value: T, named: readonly string[]) => T;
    readonly write: (value: T) => Promise<unknown>;
  }
): Promise<void> {
  const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined) return;
  const stamp = `${info.ino}:${info.size}:${info.mtimeMs}`;
  const known = readDreamFiles.get(file);
  if (known?.stamp === stamp && ![...ids].some((id) => known.strings.has(id))) return;
  const value = await on.read();
  if (value === undefined) return;
  const strings = collectStrings(value, new Set());
  const next = on.forget(value, [...ids].filter((id) => strings.has(id)));
  if (next === value) {
    readDreamFiles.set(file, { stamp, strings });
    return;
  }
  readDreamFiles.delete(file);
  await on.write(next);
}

/** Every string and key in `value`; record ids are among them. */
function collectStrings(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === "string") into.add(value);
  else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      into.add(key);
      collectStrings(child, into);
    }
  }
  return into;
}

function scrubReceiptForErasedId(receipt: DreamReceipt, erasedId: string): DreamReceipt {
  let changed = false;
  let nextUndo = receipt.undo;
  if (nextUndo !== undefined) {
    const scrubbedUndo = scrubUndoSnapshotForErasedId(nextUndo, erasedId);
    if (scrubbedUndo !== nextUndo) {
      nextUndo = scrubbedUndo;
      changed = true;
    }
  }

  const nextAbstractions = (Array.isArray(receipt.abstractions) ? receipt.abstractions : []).map((abs) => {
    if ((abs.summaryRecordId === erasedId || abs.consolidatedFrom.includes(erasedId)) && abs.content !== "[redacted]") {
      changed = true;
      return { ...abs, content: "[redacted]" };
    }
    return abs;
  });

  const nextFlaggedConflicts = (Array.isArray(receipt.flaggedConflicts) ? receipt.flaggedConflicts : []).map((conflict) => {
    const redactA = conflict.recordAId === erasedId && conflict.recordAContent !== "[redacted]";
    const redactB = conflict.recordBId === erasedId && conflict.recordBContent !== "[redacted]";
    if (!redactA && !redactB) return conflict;
    changed = true;
    return {
      ...conflict,
      ...(redactA ? { recordAContent: "[redacted]" } : {}),
      ...(redactB ? { recordBContent: "[redacted]" } : {})
    };
  });

  const nextResolvedConflicts = (Array.isArray(receipt.resolvedConflicts) ? receipt.resolvedConflicts : []).map((conflict) => {
    if ((conflict.keepId === erasedId || conflict.supersededId === erasedId) && (conflict.subject !== "[redacted]" || conflict.reason !== "[redacted]")) {
      changed = true;
      return { ...conflict, subject: "[redacted]", reason: "[redacted]" };
    }
    return conflict;
  });

  const nextLessons = (Array.isArray(receipt.lessons) ? receipt.lessons : []).map((lesson) => {
    if ((lesson.recordId === erasedId || lesson.sourceIds.includes(erasedId)) && lesson.content !== "[redacted]") {
      changed = true;
      return { ...lesson, content: "[redacted]" };
    }
    return lesson;
  });

  const nextDiff = (Array.isArray(receipt.diff) ? receipt.diff : []).map((entry) => {
    const touchesErased =
      entry.recordId === erasedId ||
      entry.supersededBy === erasedId ||
      entry.consolidatedFrom?.includes(erasedId) === true;
    if (touchesErased && entry.summary !== "[redacted]") {
      changed = true;
      return { ...entry, summary: "[redacted]" };
    }
    return entry;
  });

  if (!changed) return receipt;
  return {
    ...receipt,
    abstractions: nextAbstractions,
    flaggedConflicts: nextFlaggedConflicts,
    resolvedConflicts: nextResolvedConflicts,
    lessons: nextLessons,
    diff: nextDiff,
    ...(nextUndo !== undefined ? { undo: nextUndo } : {})
  };
}

async function scrubReceiptStoreForErasedId(receiptStore: DreamReceiptStore, erasedId: string): Promise<void> {
  const directScrub = (receiptStore as unknown as Record<symbol, unknown>)[SCRUB_RECEIPT_STORE_SYMBOL];
  if (typeof directScrub === "function") {
    await (directScrub as (id: string) => Promise<void>).call(receiptStore, erasedId);
    return;
  }
  const all = await receiptStore.list(Number.MAX_SAFE_INTEGER);
  for (const receipt of all) {
    const full = (await receiptStore.get(receipt.dreamId)) ?? receipt;
    const scrubbed = scrubReceiptForErasedId(full, erasedId);
    if (scrubbed !== full) {
      await receiptStore.save(scrubbed);
    }
  }
}

// ---------------------------------------------------------------------------
// Deterministic helpers
// ---------------------------------------------------------------------------

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function recordTokenEstimate(record: MemoryRecord): number {
  return estimateTokens(record.content) + Math.ceil(record.tags.join(" ").length / 4);
}

function canonicalSortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalSortValue);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) out[key] = canonicalSortValue(val);
    }
    return out;
  }
  return value;
}

/** Deterministic SHA-256 fingerprint of a store's records (order-independent by id). */
export function computeRecordsStateSha256(records: readonly MemoryRecord[]): string {
  const sorted = [...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const payload = JSON.stringify(canonicalSortValue(sorted));
  return createHash("sha256").update(payload).digest("hex");
}

function sha256Buffer(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function tenancyPartitionKey(record: MemoryRecord): string {
  const parts = [
    record.scope,
    record.orgId ?? "-",
    record.workspaceId ?? "-",
    record.ownerId ?? "-",
    record.agentId ?? "-"
  ];
  return parts.map((p) => `${p.length}:${p}`).join("|");
}

function sessionOfRecord(record: MemoryRecord): string | undefined {
  if (typeof record.sessionId === "string" && record.sessionId.trim().length > 0) {
    return record.sessionId.trim();
  }
  const metaSession = ownField(record.metadata ?? {}, "sessionId");
  if (typeof metaSession === "string" && metaSession.trim().length > 0) {
    return metaSession.trim();
  }
  const source = ownField(record.metadata ?? {}, "source");
  if (source !== null && typeof source === "object" && !Array.isArray(source)) {
    const srcSession = ownField(source as JsonObject, "sessionId");
    if (typeof srcSession === "string" && srcSession.trim().length > 0) {
      return srcSession.trim();
    }
  }
  return undefined;
}

function readConsolidatedSources(records: readonly MemoryRecord[]): Set<string> {
  const cited = new Set<string>();
  for (const record of records) {
    const raw = record.metadata?.[CONSOLIDATED_FROM_KEY];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.length > 0) {
          cited.add(item);
        }
      }
    }
    const recMeta = record.metadata?.["_reconciliation"];
    if (recMeta !== null && typeof recMeta === "object" && !Array.isArray(recMeta)) {
      const srcIds = (recMeta as Record<string, unknown>)["sourceIds"];
      if (Array.isArray(srcIds)) {
        for (const item of srcIds) {
          if (typeof item === "string" && item.length > 0) {
            cited.add(item);
          }
        }
      }
    }
  }
  return cited;
}

function isPinned(record: MemoryRecord): boolean {
  return ownField(record.metadata ?? {}, "pinned") === true || record.tags.includes("pinned");
}

function extractFactKey(record: MemoryRecord): { readonly key: string; readonly value: string } | undefined {
  const meta = record.metadata;
  if (meta === undefined) return undefined;
  const fact = ownField(meta, "fact");
  if (fact !== null && typeof fact === "object" && !Array.isArray(fact)) {
    const subject = ownField(fact as JsonObject, "subject");
    const relation = ownField(fact as JsonObject, "relation");
    const obj = ownField(fact as JsonObject, "object");
    if (typeof subject === "string" && typeof relation === "string" && typeof obj === "string") {
      return {
        key: `${subject.trim().toLowerCase()}::${relation.trim().toLowerCase()}`,
        value: obj.trim().toLowerCase()
      };
    }
  }
  const subjectKey = ownField(meta, "subjectKey");
  if (typeof subjectKey === "string" && subjectKey.trim().length > 0) {
    return {
      key: `subject::${subjectKey.trim().toLowerCase()}`,
      value: record.content.trim().toLowerCase()
    };
  }
  return undefined;
}

const OPPOSING_CLAIM_PATTERNS: readonly RegExp[] = [
  /^([a-z0-9 _-]{2,40}?)\s+(?:prefers|uses|lives in|works at|is set to|defaults to|runs on)\s+(.+)$/i,
  /^([a-z0-9 _-]{2,40}?)\s+(?:is|are)\s+(not\s+)?(.+)$/i
];

function extractHeuristicClaim(record: MemoryRecord): { readonly key: string; readonly value: string } | undefined {
  const normalized = record.content.trim().replace(/[.!?]+$/, "");
  for (const pattern of OPPOSING_CLAIM_PATTERNS) {
    const match = pattern.exec(normalized);
    if (!match) continue;
    const subject = match[1]?.trim().toLowerCase();
    if (!subject || subject.length < 2) continue;
    // Distinguish verb to avoid matching unrelated predicates on same subject
    const verbMatch = normalized.slice(match[1]!.length).trim().match(/^(prefers|uses|lives in|works at|is set to|defaults to|runs on|is|are)\b/i);
    const verb = verbMatch?.[1]?.toLowerCase() ?? "claim";
    const value = normalized.slice(match[1]!.length).trim().toLowerCase();
    return { key: `${subject}::${verb}`, value };
  }
  return undefined;
}

function nextIsoAfter(isoA: string, isoB: string): string {
  const aMs = Date.parse(isoA);
  const bMs = Date.parse(isoB);
  const targetMs = Math.max(Number.isFinite(aMs) ? aMs + 1 : 1, Number.isFinite(bMs) ? bMs : 1);
  return new Date(targetMs).toISOString();
}

function buildValidBitemporalSupersession(
  loser: MemoryRecord,
  winner: MemoryRecord,
  now: string
): BitemporalEnvelope {
  let existing: BitemporalEnvelope | undefined;
  try {
    existing = readBitemporalEnvelope(loser.metadata);
  } catch {
    existing = undefined;
  }
  const validFrom = existing?.validFrom ?? loser.createdAt;
  const recordedAt = existing?.recordedAt ?? loser.createdAt;
  const candidateEnd = winner.createdAt > now ? winner.createdAt : now;
  const validTo = nextIsoAfter(validFrom, candidateEnd);
  const invalidatedAt = Date.parse(now) >= Date.parse(recordedAt) ? now : recordedAt;

  return createBitemporalEnvelope({
    validFrom,
    validTo,
    recordedAt,
    invalidatedAt,
    supersededBy: winner.id,
    ...(existing?.supersedes !== undefined ? { supersedes: existing.supersedes } : {}),
    coverage: existing?.coverage === "asserted" ? "asserted" : "observed"
  });
}

function buildContestedEnvelope(record: MemoryRecord, decisionId: string): BitemporalEnvelope {
  let existing: BitemporalEnvelope | undefined;
  try {
    existing = readBitemporalEnvelope(record.metadata);
  } catch {
    existing = undefined;
  }
  return createBitemporalEnvelope({
    validFrom: existing?.validFrom ?? record.createdAt,
    ...(existing?.validTo !== undefined ? { validTo: existing.validTo } : {}),
    recordedAt: existing?.recordedAt ?? record.createdAt,
    ...(existing?.invalidatedAt !== undefined ? { invalidatedAt: existing.invalidatedAt } : {}),
    ...(existing?.supersededBy !== undefined ? { supersededBy: existing.supersededBy } : {}),
    ...(existing?.supersedes !== undefined ? { supersedes: existing.supersedes } : {}),
    openDecisionId: decisionId,
    coverage: existing?.coverage === "asserted" ? "asserted" : "observed"
  });
}

function normalizeTopicKey(record: MemoryRecord): string | undefined {
  const nonSystemTags = record.tags
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0 && !t.startsWith("dream-") && t !== "consolidated" && t !== "pinned");
  if (nonSystemTags.length > 0) {
    return nonSystemTags.sort()[0];
  }
  const fact = extractFactKey(record);
  if (fact !== undefined) return fact.key;
  return undefined;
}

function stripUndo(receipt: DreamReceipt): Omit<DreamReceipt, "undo"> {
  const { undo: _undo, ...rest } = receipt;
  return rest;
}

// ---------------------------------------------------------------------------
// Budget tracker
// ---------------------------------------------------------------------------

class DreamBudgetTracker {
  /** Actual model tokens consumed (0 unless a real model synthesizer executed). */
  tokensUsed = 0;
  /** Actual model USD spend (0 unless a real model synthesizer executed). */
  costUsd = 0;
  /** Heuristic token volume processed (used strictly to bound work against `maxTokens`/`maxCostUsd`). */
  estimatedTokens = 0;
  /** Heuristic estimated cost corresponding to `estimatedTokens` (never billed when no model ran). */
  estimatedCostUsd = 0;
  exhausted = false;
  stoppedAtPhase: 1 | 2 | 3 | 4 | undefined;

  constructor(
    readonly maxTokens: number,
    readonly maxCostUsd: number,
    readonly costPer1kTokensUsd: number
  ) {}

  canAfford(additionalTokens: number, explicitCostUsd?: number): boolean {
    const projectedTokens = this.estimatedTokens + additionalTokens;
    const projectedCost =
      this.estimatedCostUsd + (explicitCostUsd ?? (additionalTokens / 1000) * this.costPer1kTokensUsd);
    return projectedTokens <= this.maxTokens && projectedCost <= this.maxCostUsd + 1e-12;
  }

  consume(
    phase: 1 | 2 | 3 | 4,
    estimatedTokens: number,
    modelUsage?: { readonly tokensUsed: number; readonly costUsd?: number }
  ): boolean {
    const budgetTokens = modelUsage !== undefined ? modelUsage.tokensUsed : estimatedTokens;
    const budgetCost =
      modelUsage?.costUsd ?? (budgetTokens / 1000) * this.costPer1kTokensUsd;
    if (this.estimatedTokens + budgetTokens > this.maxTokens || this.estimatedCostUsd + budgetCost > this.maxCostUsd + 1e-12) {
      this.exhausted = true;
      if (this.stoppedAtPhase === undefined) {
        this.stoppedAtPhase = phase;
      }
      return false;
    }
    this.estimatedTokens += budgetTokens;
    this.estimatedCostUsd = Number((this.estimatedCostUsd + budgetCost).toFixed(6));
    if (modelUsage !== undefined) {
      this.tokensUsed += modelUsage.tokensUsed;
      const actualCost = modelUsage.costUsd ?? (modelUsage.tokensUsed / 1000) * this.costPer1kTokensUsd;
      this.costUsd = Number((this.costUsd + actualCost).toFixed(6));
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// DreamingEngine
// ---------------------------------------------------------------------------

export interface DreamingEngineOptions {
  readonly store: MemoryStore;
  readonly receiptStore?: DreamReceiptStore;
  readonly storeFilePath?: string;
  readonly stateDir?: string;
}

/**
 * Governed, reversible 4-phase sleep consolidation engine over a {@link MemoryStore}.
 */
export class DreamingEngine {
  readonly store: MemoryStore;
  readonly receiptStore: DreamReceiptStore;
  readonly storeFilePath?: string;
  readonly stateDir?: string;
  private ownedInMemoryReceiptStore: DreamReceiptStore | undefined;

  constructor(options: DreamingEngineOptions) {
    this.store = options.store;
    const resolvedFile = resolveStoreFilePath(options.store, options.storeFilePath);
    if (resolvedFile !== undefined) {
      this.storeFilePath = resolvedFile;
    }
    if (options.stateDir !== undefined) {
      this.stateDir = path.resolve(options.stateDir);
    }
    if (options.receiptStore !== undefined) {
      this.receiptStore = options.receiptStore;
    } else if (this.storeFilePath !== undefined) {
      this.receiptStore = new FileDreamReceiptStore(`${this.storeFilePath}.dreams.json`, { keyStore: this.store });
    } else if (this.stateDir !== undefined) {
      this.receiptStore = new FileDreamReceiptStore(path.join(this.stateDir, "memory-dreams.json"), { keyStore: this.store });
    } else {
      const created = new InMemoryDreamReceiptStore();
      this.receiptStore = created;
      this.ownedInMemoryReceiptStore = created;
    }
    const backing = memoryErasedDigestBacking(this.store);
    const backingPath = this.storeFilePath ?? storeBackingPath(this.store);
    if (this.receiptStore instanceof FileDreamReceiptStore) {
      if (backingPath !== undefined) {
        registerPathReceiptFile(backingPath, this.receiptStore.filePath);
      } else {
        registerStoreReceiptFilePath(this.store, this.receiptStore.filePath);
        if (backing !== this.store) registerStoreReceiptFilePath(backing, this.receiptStore.filePath);
      }
    } else {
      registerMemoryReceiptStore(this.store, this.receiptStore);
      if (backing !== this.store) registerMemoryReceiptStore(backing, this.receiptStore);
    }
  }

  /** Detach this engine's owned in-memory receipt scrubber from its store (idempotent). */
  dispose(): void {
    const owned = this.ownedInMemoryReceiptStore;
    if (owned === undefined) return;
    this.ownedInMemoryReceiptStore = undefined;
    unregisterMemoryReceiptStore(this.store, owned);
    const backing = memoryErasedDigestBacking(this.store);
    if (backing !== this.store) unregisterMemoryReceiptStore(backing, owned);
  }

  /** Return the active dream id if a cycle is currently running on this store. */
  activeDreamId(): string | undefined {
    const byObj = activeStoreLocks.get(this.store);
    if (byObj !== undefined) return byObj;
    if (this.storeFilePath !== undefined) {
      return activePathLocks.get(this.storeFilePath);
    }
    return undefined;
  }

  /** List persisted dream receipts (newest first), optionally stripping heavy undo payloads. */
  async history(options: { readonly limit?: number; readonly includeUndo?: boolean } = {}): Promise<readonly DreamReceipt[]> {
    const items = await this.receiptStore.list(options.limit ?? 50);
    if (options.includeUndo === true) {
      return Promise.all(
        items.map(async (receipt) =>
          receipt.undo !== undefined || !receipt.reversible
            ? receipt
            : (await this.receiptStore.get(receipt.dreamId)) ?? receipt
        )
      );
    }
    return items.map((receipt) => stripUndo(receipt));
  }

  /** Retrieve one dream receipt by id. */
  async getReceipt(dreamId: string): Promise<DreamReceipt | undefined> {
    return this.receiptStore.get(dreamId);
  }

  /**
   * Execute a deterministic, budget-bounded 4-phase sleep consolidation cycle.
   */
  async runDreamCycle(options: DreamCycleOptions = {}): Promise<DreamReceipt> {
    const dryRun = ownField(options, "dryRun") === true;
    const maxCostUsd = ownField(options, "maxCostUsd") ?? DEFAULT_DREAM_MAX_COST_USD;
    const maxTokens = ownField(options, "maxTokens") ?? DEFAULT_DREAM_MAX_TOKENS;
    const costPer1kTokensUsd = ownField(options, "costPer1kTokensUsd") ?? DEFAULT_DREAM_COST_PER_1K_TOKENS_USD;
    if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) {
      throw new DreamingError("DREAM_INVALID_OPTIONS", "maxCostUsd must be a non-negative finite number.");
    }
    if (!Number.isFinite(maxTokens) || maxTokens < 0) {
      throw new DreamingError("DREAM_INVALID_OPTIONS", "maxTokens must be a non-negative finite number.");
    }

    const clock = ownField(options, "now") ?? nowIso;
    const startedAt = clock();
    const startedMs = Date.parse(startedAt);
    if (Number.isNaN(startedMs)) {
      throw new DreamingError("DREAM_INVALID_OPTIONS", "Dream clock must return a parseable ISO-8601 timestamp.");
    }
    const idFactory =
      ownField(options, "idFactory") ??
      ((prefix: string, index?: number) =>
        index === undefined ? createId(prefix) : `${prefix}_${createId("id").slice(-10)}_${index}`);

    const dreamId = idFactory("dream");
    const storeFilePath = resolveStoreFilePath(this.store, options.storeFilePath ?? this.storeFilePath);
    const stateDir = options.stateDir ?? this.stateDir;
    const lockTtlMs = options.lockTtlMs ?? DEFAULT_DREAM_LOCK_TTL_MS;

    const lock = await acquireSingleFlightLock(
      this.store,
      dreamId,
      storeFilePath,
      stateDir,
      lockTtlMs,
      startedAt
    );

    try {
      const budget = new DreamBudgetTracker(maxTokens, maxCostUsd, costPer1kTokensUsd);
      const actor = { agentId: options.actorId ?? "omega-memory-dreaming" };

      // Capture pre-dream full snapshot for exact metrics & 1-click rollback.
      const beforeAllRecords = await this.listAllRecords(options.scope);
      const beforeRecordCount = beforeAllRecords.length;
      const beforeTokenEstimate = beforeAllRecords.reduce((sum, r) => sum + recordTokenEstimate(r), 0);
      const priorStateSha256 = computeRecordsStateSha256(await this.listAllRecords(undefined));

      const priorRecordsFull = dryRun ? [] : (await this.listAllRecords(undefined)).map((r) => structuredClone(r));
      const captureFullBundle = !dryRun && priorRecordsFull.length <= MAX_FULL_BUNDLE_RECORDS;
      let priorBundle: MemorySnapshotBundle | undefined;
      let priorFileSha256: string | undefined;
      let priorFileBytesBase64: string | undefined;
      if (!dryRun) {
        if (storeFilePath !== undefined) {
          try {
            const bytes = await readStoreDocument(storeFilePath);
            priorFileSha256 = sha256Buffer(bytes);
            if (captureFullBundle && bytes.length <= MAX_DREAM_UNDO_BYTES / 2) {
              priorFileBytesBase64 = bytes.toString("base64");
            }
          } catch {
            // File may not exist yet if store has not written to disk.
          }
        }
        if (captureFullBundle && supportsSnapshots(this.store)) {
          priorBundle = await this.store.exportSnapshot({
            label: `pre-dream:${dreamId}`,
            includeOperations: false
          });
        }
      }

      const beforeById = new Map<string, MemoryRecord>(
        dryRun ? [] : beforeAllRecords.map((r) => [r.id, structuredClone(r)])
      );
      const beforeErasedIds = dryRun ? new Set<string>() : await storeErasedIds(this.store);
      const addedRecordIds: string[] = [];
      const updatedRecordIds = new Set<string>();
      const tombstonedRecordIds: string[] = [];
      const purgedRecordIds: string[] = [];
      const erasedByDreamRecordIds: string[] = [];
      const diff: DreamDiffEntry[] = [];
      const phases: DreamPhaseSummary[] = [];

      // Working view of records so dryRun can preview Phase 2/3/4 accurately without mutating the store.
      const workingRecords = new Map<string, MemoryRecord>(
        beforeAllRecords.map((r) => [r.id, structuredClone(r)])
      );

      // =====================================================================
      // PHASE 1 — Slow-Wave Replay & Abstraction
      // =====================================================================
      const p1Start = Date.now();
      const p1TokensBefore = budget.tokensUsed;
      const p1CostBefore = budget.costUsd;
      const p1EstTokensBefore = budget.estimatedTokens;
      const p1EstCostBefore = budget.estimatedCostUsd;
      const abstractions: Array<{
        readonly summaryRecordId: string;
        readonly content: string;
        readonly consolidatedFrom: readonly string[];
        readonly tags: readonly string[];
      }> = [];
      let episodesMerged = 0;
      let p1Capped = false;

      const alreadyConsolidated = readConsolidatedSources([...workingRecords.values()]);
      const alreadySuperseded = supersededMemoryIds([...workingRecords.values()]);

      // Partition un-consolidated episodic memories by tenancy so multi-tenant boundaries are preserved.
      const episodicByTenant = new Map<string, MemoryRecord[]>();
      for (const record of workingRecords.values()) {
        if (record.kind !== "episodic") continue;
        if (alreadyConsolidated.has(record.id) || alreadySuperseded.has(record.id)) continue;
        if (isQuarantinedMemoryRecord(record)) continue;
        const key = tenancyPartitionKey(record);
        const list = episodicByTenant.get(key) ?? [];
        list.push(record);
        episodicByTenant.set(key, list);
      }

      const sortedTenantKeys = [...episodicByTenant.keys()].sort();
      let absCounter = 0;
      for (const tenantKey of sortedTenantKeys) {
        if (p1Capped) break;
        const episodicList = episodicByTenant.get(tenantKey) ?? [];
        if (episodicList.length < (options.minClusterSize ?? 2)) continue;

        const recon = reconcileMemory(episodicList, {
          now: startedAt,
          minClusterSize: options.minClusterSize ?? 2,
          tagSimilarityThreshold: options.tagSimilarityThreshold ?? 0.25,
          ...(options.clusterer !== undefined ? { clusterer: options.clusterer } : {}),
          idFactory: (prefix, idx) => idFactory(`${dreamId}_${prefix}`, idx)
        });

        for (const proposal of recon.abstractionProposals) {
          const members = proposal.sourceIds
            .map((id) => workingRecords.get(id))
            .filter((r): r is MemoryRecord => r !== undefined);
          if (members.length < (options.minClusterSize ?? 2)) continue;

          const inputTokens = members.reduce((sum, r) => sum + recordTokenEstimate(r), 0);
          if (!budget.canAfford(inputTokens)) {
            budget.exhausted = true;
            if (budget.stoppedAtPhase === undefined) budget.stoppedAtPhase = 1;
            p1Capped = true;
            break;
          }

          let summaryContent = proposal.semanticSummary.content;
          let modelUsage: { readonly tokensUsed: number; readonly costUsd?: number } | undefined;

          if (options.synthesizer?.synthesizeAbstraction !== undefined) {
            const synth = await options.synthesizer.synthesizeAbstraction({
              records: members,
              defaultSummary: summaryContent,
              tags: proposal.semanticSummary.tags
            });
            summaryContent = synth.content;
            modelUsage = {
              tokensUsed: synth.tokensUsed ?? inputTokens,
              ...(synth.costUsd !== undefined ? { costUsd: synth.costUsd } : {})
            };
          }

          if (!budget.consume(1, inputTokens, modelUsage)) {
            p1Capped = true;
            break;
          }

          const lead = members[0]!;
          const derivedScope = resolveCrossSessionDerivedScope(members);
          if (derivedScope === undefined) continue;
          const mergedTags = [...new Set([...proposal.semanticSummary.tags, "dream-consolidated"])].sort();
          const newRecordInput: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> = {
            scope: derivedScope.scope,
            kind: "semantic",
            content: summaryContent,
            tags: mergedTags,
            importance: clamp01(Math.max(proposal.semanticSummary.importance, 0.65)),
            ...(ownField(derivedScope, "ownerId") !== undefined ? { ownerId: ownField(derivedScope, "ownerId")! } : {}),
            ...(ownField(derivedScope, "orgId") !== undefined ? { orgId: ownField(derivedScope, "orgId")! } : {}),
            ...(ownField(derivedScope, "workspaceId") !== undefined ? { workspaceId: ownField(derivedScope, "workspaceId")! } : {}),
            ...(ownField(derivedScope, "agentId") !== undefined ? { agentId: ownField(derivedScope, "agentId")! } : {}),
            metadata: {
              [CONSOLIDATED_FROM_KEY]: [...proposal.sourceIds],
              [MEMORY_RETENTION_CLASS_METADATA_KEY]: "derived",
              dreamId,
              dreamPhase: 1,
              consolidatedAt: startedAt,
              _reconciliation: {
                protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
                proposalId: proposal.proposalId,
                sourceIds: [...proposal.sourceIds],
                clusterSize: proposal.clusterSize
              }
            }
          };

          // Validate with the exact same record guard in both dryRun and real runs.
          try {
            createMemoryRecord(newRecordInput);
          } catch {
            continue;
          }

          let savedId: string;
          if (!dryRun) {
            try {
              const saved = await this.store.put(newRecordInput, { actor });
              savedId = saved.id;
              addedRecordIds.push(saved.id);
              workingRecords.set(saved.id, structuredClone(saved));
            } catch {
              continue;
            }
          } else {
            savedId = idFactory("dream_sem", absCounter++);
            workingRecords.set(savedId, {
              ...newRecordInput,
              id: savedId,
              createdAt: startedAt,
              updatedAt: startedAt
            });
          }

          for (const srcId of proposal.sourceIds) {
            alreadyConsolidated.add(srcId);
          }
          episodesMerged += proposal.sourceIds.length;
          abstractions.push({
            summaryRecordId: savedId,
            content: summaryContent,
            consolidatedFrom: [...proposal.sourceIds],
            tags: mergedTags
          });
          diff.push({
            action: "added",
            phase: 1,
            recordId: savedId,
            kind: "semantic",
            scope: lead.scope,
            summary: `Abstracted ${proposal.sourceIds.length} episodic memories into semantic fact: ${summaryContent.slice(0, 120)}`,
            afterImportance: newRecordInput.importance,
            consolidatedFrom: [...proposal.sourceIds]
          });
        }
      }

      // Optional companion MemoryEventLog consolidation (if supplied)
      const eventLogConsolidation: ConsolidationCycleReport[] = [];
      if (options.eventLog !== undefined && !dryRun) {
        const distinctScopes = new Map<string, (ReturnType<MemoryEventLog["list"]>[number])["scope"]>();
        for (const event of options.eventLog.list()) {
          if (!options.eventLog.isDeleted(event.id)) {
            distinctScopes.set(event.scope.id, event.scope);
          }
        }
        for (const scopeRef of distinctScopes.values()) {
          eventLogConsolidation.push(
            runConsolidationCycle(options.eventLog, { scope: scopeRef, now: () => startedAt })
          );
        }
      }

      phases.push({
        phase: 1,
        name: "Slow-Wave Replay & Abstraction",
        status: p1Capped ? "budget_capped" : "completed",
        durationMs: Math.max(0, Date.now() - p1Start),
        tokensUsed: budget.tokensUsed - p1TokensBefore,
        costUsd: Number((budget.costUsd - p1CostBefore).toFixed(6)),
        estimatedTokens: budget.estimatedTokens - p1EstTokensBefore,
        estimatedCostUsd: Number((budget.estimatedCostUsd - p1EstCostBefore).toFixed(6)),
        detail: `Merged ${episodesMerged} episodic record(s) into ${abstractions.length} semantic summary record(s).`
      });

      // =====================================================================
      // PHASE 2 — REM Contradiction & Echo Reconciliation
      // =====================================================================
      const p2Start = Date.now();
      const p2TokensBefore = budget.tokensUsed;
      const p2CostBefore = budget.costUsd;
      const p2EstTokensBefore = budget.estimatedTokens;
      const p2EstCostBefore = budget.estimatedCostUsd;
      const resolvedConflicts: DreamResolvedConflict[] = [];
      const flaggedConflicts: DreamFlaggedConflict[] = [];
      const demotedEchoes: DreamDemotedEcho[] = [];
      let reweightedRecords = 0;
      let p2Capped = false;

      const conflictPolicy = options.conflictPolicy ?? "auto-safe";
      const highStakesImportance = options.highStakesImportance ?? 0.85;
      const autoResolveReliabilityMargin = options.autoResolveReliabilityMargin ?? 0.1;
      const ambiguousRecencyWindowMs = options.ambiguousRecencyWindowMs ?? 60 * 60 * 1000;
      const echoDemotionDelta = options.echoDemotionDelta ?? 0.15;

      // Partition all live non-quarantined records by tenancy.
      const recordsByTenant = new Map<string, MemoryRecord[]>();
      for (const record of workingRecords.values()) {
        if (isQuarantinedMemoryRecord(record)) continue;
        const key = tenancyPartitionKey(record);
        const list = recordsByTenant.get(key) ?? [];
        list.push(record);
        recordsByTenant.set(key, list);
      }

      const processedConflictPairs = new Set<string>();
      const newlySupersededIds = new Set<string>();

      const MAX_P2_FINDINGS_PER_KEY = 1_000;
      const MAX_P2_FINDINGS_PER_DREAM = 5_000;
      let totalP2Findings = 0;
      let lastYieldMs = performance.now();
      const yieldEventLoop = async (): Promise<void> => {
        if (performance.now() - lastYieldMs < 25) return;
        await new Promise<void>((resolve) => setImmediate(resolve));
        lastYieldMs = performance.now();
      };

      for (const tenantKey of [...recordsByTenant.keys()].sort()) {
        if (p2Capped || budget.exhausted) {
          p2Capped = true;
          break;
        }
        await yieldEventLoop();
        const tenantRecords = recordsByTenant.get(tenantKey) ?? [];
        const existingSuperseded = supersededMemoryIds(tenantRecords);
        const activeRecords = tenantRecords.filter((r) => !existingSuperseded.has(r.id));

        // Build enriched signals combining caller signals + detected fact/claim contradictions.
        const combinedSignals = new Map<string, ReconciliationSignal>();
        if (options.signals !== undefined) {
          for (const [id, sig] of options.signals) {
            combinedSignals.set(id, sig);
          }
        }

        // Detect opposing claims within this tenancy (structured fact key or opposing content predicate).
        const byClaimKey = new Map<string, Array<{ readonly record: MemoryRecord; readonly value: string }>>();
        for (let idx = 0; idx < activeRecords.length; idx += 1) {
          if (idx > 0 && idx % 500 === 0) await yieldEventLoop();
          const record = activeRecords[idx]!;
          const extracted = extractFactKey(record) ?? extractHeuristicClaim(record);
          if (extracted === undefined) continue;
          const bucket = byClaimKey.get(extracted.key) ?? [];
          bucket.push({ record, value: extracted.value });
          byClaimKey.set(extracted.key, bucket);
        }

        const detectedPairMeta = new Map<string, { readonly subject: string; readonly reason: string; readonly explicitSupersession?: boolean; readonly winnerId?: string; readonly loserId?: string }>();
        await yieldEventLoop();
        for (const plain of detectPlainLanguageContradictions(activeRecords, { crossSession: true })) {
          if (totalP2Findings >= MAX_P2_FINDINGS_PER_DREAM) {
            p2Capped = true;
            break;
          }
          const pairKey = plain.older.id < plain.newer.id
            ? `${plain.older.id}:${plain.newer.id}`
            : `${plain.newer.id}:${plain.older.id}`;
          detectedPairMeta.set(pairKey, {
            subject: plain.subject,
            reason: plain.reason,
            explicitSupersession: plain.explicitSupersession,
            ...(plain.explicitSupersession ? { winnerId: plain.newer.id, loserId: plain.older.id } : {})
          });
          if (!combinedSignals.has(plain.older.id)) {
            combinedSignals.set(plain.older.id, { recordId: plain.older.id, contradictsPeerId: plain.newer.id });
          } else {
            const cur = combinedSignals.get(plain.older.id)!;
            if (cur.contradictsPeerId === undefined) {
              combinedSignals.set(plain.older.id, { ...cur, contradictsPeerId: plain.newer.id });
            }
          }
          totalP2Findings += 1;
        }
        for (const [claimKey, entries] of byClaimKey) {
          if (p2Capped || budget.exhausted) break;
          if (entries.length < 2) continue;
          await yieldEventLoop();
          const sortedEntries = [...entries].sort(
            (a, b) => Date.parse(a.record.updatedAt) - Date.parse(b.record.updatedAt) || (a.record.id < b.record.id ? -1 : 1)
          );
          // Linear O(K) pass per claim key: compare each record with the current chronological winner
          // rather than comparing all K*(K-1)/2 pairs.
          let currentWinner = sortedEntries[0]!;
          let keyFindings = 0;
          for (let i = 1; i < sortedEntries.length; i += 1) {
            if (i % 500 === 0) await yieldEventLoop();
            if (keyFindings >= MAX_P2_FINDINGS_PER_KEY || totalP2Findings >= MAX_P2_FINDINGS_PER_DREAM) {
              p2Capped = true;
              break;
            }
            const b = sortedEntries[i]!;
            const a = currentWinner;
            if (a.value === b.value) {
              currentWinner = b;
              continue;
            }
            const pairKey = a.record.id < b.record.id
              ? `${a.record.id}:${b.record.id}`
              : `${b.record.id}:${a.record.id}`;
            if (!detectedPairMeta.has(pairKey)) {
              detectedPairMeta.set(pairKey, {
                subject: claimKey,
                reason: `Conflicting values for "${claimKey}": "${a.value.slice(0, 60)}" vs "${b.value.slice(0, 60)}"`
              });
              if (!combinedSignals.has(a.record.id)) {
                combinedSignals.set(a.record.id, { recordId: a.record.id, contradictsPeerId: b.record.id });
              } else {
                const cur = combinedSignals.get(a.record.id)!;
                if (cur.contradictsPeerId === undefined) {
                  combinedSignals.set(a.record.id, { ...cur, contradictsPeerId: b.record.id });
                }
              }
              keyFindings += 1;
              totalP2Findings += 1;
            }
            currentWinner = b;
          }
        }

        await yieldEventLoop();
        // Call our REAL reconcileMemory organ for contradiction resolution & homeostasis re-weighting.
        // Phase 2 only consumes contradictionResolutionProposals and reweightingProposals, so skip
        // abstraction clustering here to avoid unnecessary quadratic similarity scans.
        const recon = reconcileMemory(activeRecords, {
          now: startedAt,
          signals: combinedSignals,
          clusterer: { cluster: () => [] },
          idFactory: (prefix, idx) => idFactory(`${dreamId}_${prefix}`, idx)
        });

        for (const proposal of recon.contradictionResolutionProposals) {
          const pairKey = [proposal.keepId, proposal.flagId].sort().join(":");
          if (processedConflictPairs.has(pairKey)) continue;
          processedConflictPairs.add(pairKey);

          const pairInfo = detectedPairMeta.get(pairKey);
          const resolvedKeepId = pairInfo?.winnerId ?? proposal.keepId;
          const resolvedFlagId = pairInfo?.loserId ?? proposal.flagId;
          const winner = workingRecords.get(resolvedKeepId);
          const loser = workingRecords.get(resolvedFlagId);
          if (winner === undefined || loser === undefined) continue;

          // Skip if already resolved in a previous dream cycle.
          if (ownField(loser.metadata ?? {}, "conflict_resolved") === true) continue;
          try {
            if (readBitemporalEnvelope(loser.metadata)?.supersededBy !== undefined) continue;
          } catch {
            // ignore damaged envelope
          }

          const pairTokens = recordTokenEstimate(winner) + recordTokenEstimate(loser);
          if (!budget.consume(2, pairTokens)) {
            p2Capped = true;
            break;
          }

          const subject = pairInfo?.subject ?? "contradiction";
          const reason = pairInfo?.reason ?? proposal.conflictDescription;

          const relWinner = combinedSignals.get(winner.id)?.reliabilityScore ?? winner.importance;
          const relLoser = combinedSignals.get(loser.id)?.reliabilityScore ?? loser.importance;
          const timeGapMs = Math.abs(Date.parse(winner.updatedAt) - Date.parse(loser.updatedAt));
          const bothHighStakes =
            (winner.importance >= highStakesImportance || isPinned(winner) || memoryRecordExplicitlyHumanAuthored(winner)) &&
            (loser.importance >= highStakesImportance || isPinned(loser) || memoryRecordExplicitlyHumanAuthored(loser));
          const ambiguous =
            pairInfo?.explicitSupersession !== true &&
            bothHighStakes &&
            Math.abs(relWinner - relLoser) < autoResolveReliabilityMargin &&
            (Number.isNaN(timeGapMs) || timeGapMs <= ambiguousRecencyWindowMs);

          if (conflictPolicy === "flag-only" || ambiguous) {
            const decisionId = idFactory("dream_conflict", flaggedConflicts.length);
            const flagInfo: DreamFlaggedConflict = {
              decisionId,
              recordAId: winner.id,
              recordBId: loser.id,
              subject,
              reason: ambiguous
                ? `High-stakes ambiguous conflict (${reason}); queued for human review.`
                : `Policy flag-only (${reason}); queued for human review.`,
              recordAContent: winner.content,
              recordBContent: loser.content,
              flaggedAt: startedAt
            };
            flaggedConflicts.push(flagInfo);

            for (const target of [winner, loser]) {
              const env = buildContestedEnvelope(target, decisionId);
              const nextMeta = withBitemporalEnvelope(target.metadata, env);
              await this.persistRecordPatch(
                target,
                { metadata: nextMeta },
                env,
                dryRun,
                actor,
                workingRecords,
                updatedRecordIds
              );
            }
            diff.push({
              action: "flagged",
              phase: 2,
              recordId: loser.id,
              ...(loser.kind !== undefined ? { kind: loser.kind } : {}),
              scope: loser.scope,
              summary: `Flagged conflict with ${winner.id} for human review (${subject}).`
            });
            continue;
          }

          // Safe policy-cleared resolution: apply bitemporal supersession (`validTo`/`invalidatedAt`/`supersededBy`)
          // AND stamp `metadata.supersedes` on winner so `memory-supersession.ts` withholds the loser in recall.
          const supersededEnvelope = buildValidBitemporalSupersession(loser, winner, startedAt);
          const loserNextMeta: JsonObject = {
            ...withBitemporalEnvelope(loser.metadata, supersededEnvelope),
            conflict_resolved: true,
            resolved_in_favor_of: winner.id,
            resolution: proposal.resolution,
            flaggedAt: startedAt,
            dreamResolvedBy: dreamId
          };
          await this.persistRecordPatch(
            loser,
            { metadata: loserNextMeta },
            supersededEnvelope,
            dryRun,
            actor,
            workingRecords,
            updatedRecordIds
          );

          const existingSupersedes = memorySupersedesIds(winner);
          const nextSupersedes = [...new Set([...existingSupersedes, loser.id])];
          const winnerNextMeta: JsonObject = {
            ...(winner.metadata ?? {}),
            [MEMORY_SUPERSEDES_METADATA_KEY]: nextSupersedes.length === 1 ? nextSupersedes[0]! : nextSupersedes,
            dreamSupersessionCycle: dreamId
          };
          await this.persistRecordPatch(
            winner,
            { metadata: winnerNextMeta },
            undefined,
            dryRun,
            actor,
            workingRecords,
            updatedRecordIds
          );

          newlySupersededIds.add(loser.id);
          resolvedConflicts.push({
            proposalId: proposal.proposalId,
            keepId: winner.id,
            supersededId: loser.id,
            resolution: proposal.resolution,
            validTo: supersededEnvelope.validTo!,
            invalidatedAt: supersededEnvelope.invalidatedAt!,
            subject,
            reason
          });
          diff.push({
            action: "superseded",
            phase: 2,
            recordId: loser.id,
            ...(loser.kind !== undefined ? { kind: loser.kind } : {}),
            scope: loser.scope,
            summary: `Superseded by ${winner.id} (${proposal.resolution}; validTo=${supersededEnvelope.validTo})`,
            supersededBy: winner.id
          });
        }

        // Echo demotion using our REAL `demoteMemoryEchoCandidates` organ!
        if (!p2Capped && activeRecords.length >= 2) {
          const candidates: MemorySearchResult[] = activeRecords
            .filter((r) => !newlySupersededIds.has(r.id))
            .map((r) => ({
              record: r,
              score: r.importance,
              reason: "dream-echo-scan"
            }));
          const echoedIds = new Set<string>();
          const scanScopes = [...new Set(activeRecords.map((r) => r.scope))];
          const demotedResults = demoteMemoryEchoCandidates(
            candidates,
            { text: "dream-echo-scan", scopes: scanScopes },
            () => activeRecords,
            candidates.length,
            undefined,
            echoedIds
          );

          for (const row of demotedResults) {
            if (!echoedIds.has(row.record.id)) continue;
            const current = workingRecords.get(row.record.id);
            if (current === undefined) continue;
            if (ownField(current.metadata ?? {}, "echoDemotedByDream") !== undefined) continue;
            if (memoryTurnRole(current) !== "assistant") continue;

            const echoTokens = recordTokenEstimate(current);
            if (!budget.consume(2, echoTokens)) {
              p2Capped = true;
              break;
            }

            const echoSignal = (row.signals as Record<string, unknown> | undefined)?.["echoDemotion"] as
              | { readonly of?: string }
              | undefined;
            const echoOfId = typeof echoSignal?.of === "string" ? echoSignal.of.replace(/^mem:/, "") : "unknown";
            const previousImportance = current.importance;
            const newImportance = Number(Math.max(0.05, previousImportance - echoDemotionDelta).toFixed(4));

            if (newImportance < previousImportance) {
              await this.persistRecordPatch(
                current,
                {
                  importance: newImportance,
                  metadata: {
                    ...(current.metadata ?? {}),
                    echoDemotedByDream: dreamId,
                    echoOf: echoOfId
                  }
                },
                undefined,
                dryRun,
                actor,
                workingRecords,
                updatedRecordIds
              );
              demotedEchoes.push({
                recordId: current.id,
                echoOfId,
                previousImportance,
                newImportance
              });
              diff.push({
                action: "demoted",
                phase: 2,
                recordId: current.id,
                ...(current.kind !== undefined ? { kind: current.kind } : {}),
                scope: current.scope,
                summary: `Echo demoted (restates user turn ${echoOfId}): importance ${previousImportance} -> ${newImportance}`,
                beforeImportance: previousImportance,
                afterImportance: newImportance
              });
            }
          }
        }

        // Synaptic homeostasis re-weighting from reconcileMemory proposals
        if (!p2Capped) {
          for (const rw of recon.reweightingProposals) {
            const current = workingRecords.get(rw.recordId);
            if (current === undefined || newlySupersededIds.has(current.id)) continue;
            if (demotedEchoes.some((e) => e.recordId === current.id)) continue;
            if (Math.abs(rw.proposedImportance - current.importance) < 0.005) continue;
            if (!budget.consume(2, 8)) {
              p2Capped = true;
              break;
            }
            const beforeImportance = current.importance;
            await this.persistRecordPatch(
              current,
              {
                importance: rw.proposedImportance,
                metadata: {
                  ...(current.metadata ?? {}),
                  dreamReweightedBy: dreamId,
                  dreamReweightReason: rw.reason
                }
              },
              undefined,
              dryRun,
              actor,
              workingRecords,
              updatedRecordIds
            );
            reweightedRecords += 1;
            diff.push({
              action: "reweighted",
              phase: 2,
              recordId: current.id,
              ...(current.kind !== undefined ? { kind: current.kind } : {}),
              scope: current.scope,
              summary: `Synaptic reweight (${rw.reason}): ${beforeImportance} -> ${rw.proposedImportance}`,
              beforeImportance,
              afterImportance: rw.proposedImportance
            });
          }
        }
      }

      phases.push({
        phase: 2,
        name: "REM Contradiction & Echo Reconciliation",
        status: p2Capped ? "budget_capped" : "completed",
        durationMs: Math.max(0, Date.now() - p2Start),
        tokensUsed: budget.tokensUsed - p2TokensBefore,
        costUsd: Number((budget.costUsd - p2CostBefore).toFixed(6)),
        estimatedTokens: budget.estimatedTokens - p2EstTokensBefore,
        estimatedCostUsd: Number((budget.estimatedCostUsd - p2EstCostBefore).toFixed(6)),
        detail: `Resolved ${resolvedConflicts.length} conflict(s), flagged ${flaggedConflicts.length}, demoted ${demotedEchoes.length} echo(es), reweighted ${reweightedRecords} record(s).`
      });

      // =====================================================================
      // PHASE 3 — Cross-Session Pattern & Lesson Synthesis
      // =====================================================================
      const p3Start = Date.now();
      const p3TokensBefore = budget.tokensUsed;
      const p3CostBefore = budget.costUsd;
      const p3EstTokensBefore = budget.estimatedTokens;
      const p3EstCostBefore = budget.estimatedCostUsd;
      const lessons: DreamSynthesizedLesson[] = [];
      let p3Capped = false;
      const minSessions = options.minSessionsForLesson ?? 2;

      // Track fingerprints of already-synthesized lessons for idempotency.
      const existingLessonFingerprints = new Set<string>();
      for (const record of workingRecords.values()) {
        const fp = ownField(record.metadata ?? {}, "lessonFingerprint");
        if (typeof fp === "string" && fp.length > 0) {
          existingLessonFingerprints.add(fp);
        }
      }

      let lessonCounter = 0;
      for (const tenantKey of [...recordsByTenant.keys()].sort()) {
        if (p3Capped) break;
        const liveTenant = [...workingRecords.values()].filter(
          (r) =>
            tenancyPartitionKey(r) === tenantKey &&
            !isQuarantinedMemoryRecord(r) &&
            !newlySupersededIds.has(r.id) &&
            ownField(r.metadata ?? {}, "lessonFingerprint") === undefined
        );

        // 3a: Preference profile fold using our REAL `buildPreferenceProfile` organ!
        const prefProfile = buildPreferenceProfile(liveTenant);
        const prefRecords = liveTenant.filter((r) => r.kind === "preference");
        const prefSessions = [...new Set(prefRecords.map(sessionOfRecord).filter((s): s is string => s !== undefined))].sort();
        if (prefProfile !== undefined && prefProfile.lines.length > 0 && prefSessions.length >= minSessions) {
          const prefSourceIds = prefRecords.map((r) => r.id).sort();
          const fp = createHash("sha256")
            .update(`pref:${tenantKey}:${prefSourceIds.join(",")}`)
            .digest("hex")
            .slice(0, 16);
          if (!existingLessonFingerprints.has(fp)) {
            const estimated = estimateTokens(prefProfile.text) + prefRecords.reduce((s, r) => s + recordTokenEstimate(r), 0);
            if (!budget.canAfford(estimated)) {
              budget.exhausted = true;
              if (budget.stoppedAtPhase === undefined) budget.stoppedAtPhase = 3;
              p3Capped = true;
              break;
            }
            let content = `[Cross-session preference profile across ${prefSessions.length} sessions] ${prefProfile.lines.join(" | ")}`;
            let modelUsage: { readonly tokensUsed: number; readonly costUsd?: number } | undefined;
            if (options.synthesizer?.synthesizeLesson !== undefined) {
              const synth = await options.synthesizer.synthesizeLesson({
                records: prefRecords,
                sessionIds: prefSessions,
                topic: "user-preferences",
                kind: "preference",
                defaultLesson: content
              });
              content = synth.content;
              modelUsage = {
                tokensUsed: synth.tokensUsed ?? estimated,
                ...(synth.costUsd !== undefined ? { costUsd: synth.costUsd } : {})
              };
            }
            if (!budget.consume(3, estimated, modelUsage)) {
              p3Capped = true;
              break;
            }
            const derivedPrefScope = resolveCrossSessionDerivedScope(prefRecords);
            if (derivedPrefScope !== undefined) {
            const lessonInput: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> = {
              scope: derivedPrefScope.scope,
              kind: "preference",
              content,
              tags: ["dream-lesson", "cross-session", "preference-profile"],
              importance: 0.8,
              ...(ownField(derivedPrefScope, "ownerId") !== undefined ? { ownerId: ownField(derivedPrefScope, "ownerId")! } : {}),
              ...(ownField(derivedPrefScope, "orgId") !== undefined ? { orgId: ownField(derivedPrefScope, "orgId")! } : {}),
              ...(ownField(derivedPrefScope, "workspaceId") !== undefined ? { workspaceId: ownField(derivedPrefScope, "workspaceId")! } : {}),
              ...(ownField(derivedPrefScope, "agentId") !== undefined ? { agentId: ownField(derivedPrefScope, "agentId")! } : {}),
              metadata: {
                [CONSOLIDATED_FROM_KEY]: prefSourceIds,
                [MEMORY_RETENTION_CLASS_METADATA_KEY]: "derived",
                dreamId,
                dreamPhase: 3,
                crossSessionIds: prefSessions,
                lessonFingerprint: fp,
                topic: "user-preferences"
              }
            };
            let prefValid = true;
            try { createMemoryRecord(lessonInput); } catch { prefValid = false; }
            if (prefValid) {
            let savedId: string | undefined;
            try {
              savedId = await this.persistNewRecord(
                lessonInput,
                dryRun,
                actor,
                idFactory,
                "dream_les",
                lessonCounter++,
                workingRecords,
                addedRecordIds
              );
            } catch {
              savedId = undefined;
            }
            if (savedId !== undefined) {
            existingLessonFingerprints.add(fp);
            lessons.push({
              recordId: savedId,
              kind: "preference",
              topic: "user-preferences",
              content,
              sourceIds: prefSourceIds,
              sessionIds: prefSessions,
              fingerprint: fp
            });
            diff.push({
              action: "added",
              phase: 3,
              recordId: savedId,
              kind: "preference",
              scope: derivedPrefScope.scope,
              summary: `Synthesized cross-session preference profile (${prefSessions.length} sessions)`,
              afterImportance: 0.8,
              consolidatedFrom: prefSourceIds
            });
            }
            }
            }
          }
        }

        // 3b: Recurring cross-session operational lessons & preference patterns grouped by topic.
        const byTopic = new Map<string, MemoryRecord[]>();
        for (const record of liveTenant) {
          const sid = sessionOfRecord(record);
          if (sid === undefined) continue;
          const topic = normalizeTopicKey(record);
          if (topic === undefined) continue;
          const bucket = byTopic.get(topic) ?? [];
          bucket.push(record);
          byTopic.set(topic, bucket);
        }

        const contestedRecordIds = new Set<string>(
          flaggedConflicts.flatMap((conflict) => [conflict.recordAId, conflict.recordBId])
        );
        for (const [topic, rawMembers] of [...byTopic.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
          if (p3Capped) break;
          // Never promote unresolved contradicting or already-contested facts into a merged procedural lesson.
          let members = rawMembers.filter((record) => {
            if (contestedRecordIds.has(record.id)) return false;
            try {
              const env = readBitemporalEnvelope(record.metadata);
              if (
                env?.supersededBy !== undefined ||
                env?.invalidatedAt !== undefined ||
                env?.openDecisionId !== undefined
              ) {
                return false;
              }
            } catch {
              // ignore malformed envelope
            }
            return true;
          });
          if (members.length < 2) continue;
          const plainContradictions = detectPlainLanguageContradictions(members, { crossSession: true });
          if (plainContradictions.length > 0) {
            const newlyContested = new Set<string>();
            for (const finding of plainContradictions) {
              if (finding.kind !== "contradiction") continue;
              newlyContested.add(finding.older.id);
              newlyContested.add(finding.newer.id);
              contestedRecordIds.add(finding.older.id);
              contestedRecordIds.add(finding.newer.id);
              const pairKey = [finding.older.id, finding.newer.id].sort().join(":");
              if (!processedConflictPairs.has(pairKey)) {
                processedConflictPairs.add(pairKey);
                const decisionId = idFactory("dream_conflict", flaggedConflicts.length);
                flaggedConflicts.push({
                  decisionId,
                  recordAId: finding.newer.id,
                  recordBId: finding.older.id,
                  subject: finding.subject,
                  reason: `Cross-session contradiction in topic "${topic}" (${finding.reason}); excluded from lesson synthesis and queued for review.`,
                  recordAContent: finding.newer.content,
                  recordBContent: finding.older.content,
                  flaggedAt: startedAt
                });
                for (const target of [finding.newer, finding.older]) {
                  const env = buildContestedEnvelope(target, decisionId);
                  const nextMeta = withBitemporalEnvelope(target.metadata, env);
                  await this.persistRecordPatch(
                    target,
                    { metadata: nextMeta },
                    env,
                    dryRun,
                    actor,
                    workingRecords,
                    updatedRecordIds
                  );
                }
                diff.push({
                  action: "flagged",
                  phase: 3,
                  recordId: finding.older.id,
                  ...(finding.older.kind !== undefined ? { kind: finding.older.kind } : {}),
                  scope: finding.older.scope,
                  summary: `Flagged cross-session contradiction with ${finding.newer.id} in topic "${topic}" (${finding.subject}).`
                });
              }
            }
            if (newlyContested.size > 0) {
              members = members.filter((record) => !newlyContested.has(record.id));
            }
          }
          if (members.length < 2) continue;
          const distinctSessions = [...new Set(members.map(sessionOfRecord).filter((s): s is string => s !== undefined))].sort();
          if (distinctSessions.length < minSessions) continue;

          const sourceIds = members.map((r) => r.id).sort();
          const fp = createHash("sha256")
            .update(`topic:${tenantKey}:${topic}:${sourceIds.join(",")}`)
            .digest("hex")
            .slice(0, 16);
          if (existingLessonFingerprints.has(fp)) continue;

          const estimated = members.reduce((sum, r) => sum + recordTokenEstimate(r), 0);
          if (!budget.canAfford(estimated)) {
            budget.exhausted = true;
            if (budget.stoppedAtPhase === undefined) budget.stoppedAtPhase = 3;
            p3Capped = true;
            break;
          }

          const hasPreference = members.some((r) => r.kind === "preference");
          const lessonKind: "preference" | "procedural" | "semantic" = hasPreference ? "preference" : "procedural";
          const snippets = [...members]
            .sort((a, b) => b.importance - a.importance || (a.id < b.id ? -1 : 1))
            .slice(0, 3)
            .map((r) => r.content.trim());
          let content = `[Cross-session ${lessonKind} lesson: ${topic} (${distinctSessions.length} sessions)] ${snippets.join(" ; ")}`;
          let modelUsage: { readonly tokensUsed: number; readonly costUsd?: number } | undefined;

          if (options.synthesizer?.synthesizeLesson !== undefined) {
            const synth = await options.synthesizer.synthesizeLesson({
              records: members,
              sessionIds: distinctSessions,
              topic,
              kind: lessonKind,
              defaultLesson: content
            });
            content = synth.content;
            modelUsage = {
              tokensUsed: synth.tokensUsed ?? estimated,
              ...(synth.costUsd !== undefined ? { costUsd: synth.costUsd } : {})
            };
          }

          if (!budget.consume(3, estimated, modelUsage)) {
            p3Capped = true;
            break;
          }

          const lead = members[0]!;
          const derivedLessonScope = resolveCrossSessionDerivedScope(members);
          if (derivedLessonScope === undefined) continue;
          const importance = clamp01(
            Math.max(0.7, members.reduce((sum, r) => sum + r.importance, 0) / members.length + 0.05)
          );
          const lessonInput: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> = {
            scope: derivedLessonScope.scope,
            kind: lessonKind,
            content,
            tags: [...new Set(["dream-lesson", "cross-session", topic])].sort(),
            importance: Number(importance.toFixed(4)),
            ...(ownField(derivedLessonScope, "ownerId") !== undefined ? { ownerId: ownField(derivedLessonScope, "ownerId")! } : {}),
            ...(ownField(derivedLessonScope, "orgId") !== undefined ? { orgId: ownField(derivedLessonScope, "orgId")! } : {}),
            ...(ownField(derivedLessonScope, "workspaceId") !== undefined ? { workspaceId: ownField(derivedLessonScope, "workspaceId")! } : {}),
            ...(ownField(derivedLessonScope, "agentId") !== undefined ? { agentId: ownField(derivedLessonScope, "agentId")! } : {}),
            metadata: {
              [CONSOLIDATED_FROM_KEY]: sourceIds,
              [MEMORY_RETENTION_CLASS_METADATA_KEY]: "derived",
              dreamId,
              dreamPhase: 3,
              crossSessionIds: distinctSessions,
              lessonFingerprint: fp,
              topic
            }
          };

          try {
            createMemoryRecord(lessonInput);
          } catch {
            continue;
          }

          let savedId: string;
          try {
            savedId = await this.persistNewRecord(
              lessonInput,
              dryRun,
              actor,
              idFactory,
              "dream_les",
              lessonCounter++,
              workingRecords,
              addedRecordIds
            );
          } catch {
            continue;
          }
          existingLessonFingerprints.add(fp);
          lessons.push({
            recordId: savedId,
            kind: lessonKind,
            topic,
            content,
            sourceIds,
            sessionIds: distinctSessions,
            fingerprint: fp
          });
          diff.push({
            action: "added",
            phase: 3,
            recordId: savedId,
            kind: lessonKind,
            scope: lead.scope,
            summary: `Synthesized cross-session ${lessonKind} lesson on "${topic}" (${distinctSessions.length} sessions)`,
            afterImportance: lessonInput.importance,
            consolidatedFrom: sourceIds
          });
        }
      }

      phases.push({
        phase: 3,
        name: "Cross-Session Pattern & Lesson Synthesis",
        status: p3Capped ? "budget_capped" : "completed",
        durationMs: Math.max(0, Date.now() - p3Start),
        tokensUsed: budget.tokensUsed - p3TokensBefore,
        costUsd: Number((budget.costUsd - p3CostBefore).toFixed(6)),
        estimatedTokens: budget.estimatedTokens - p3EstTokensBefore,
        estimatedCostUsd: Number((budget.estimatedCostUsd - p3EstCostBefore).toFixed(6)),
        detail: `Synthesized ${lessons.length} cross-session lesson(s) across recurring patterns.`
      });

      // =====================================================================
      // PHASE 4 — Synaptic Pruning, Compaction & Reversible DreamReceipt
      // =====================================================================
      const p4Start = Date.now();
      const p4TokensBefore = budget.tokensUsed;
      const p4CostBefore = budget.costUsd;
      const p4EstTokensBefore = budget.estimatedTokens;
      const p4EstCostBefore = budget.estimatedCostUsd;

      let decayedEvicted = 0;
      let expiredPurged = 0;
      let duplicatesPruned = 0;
      let eventLogCompacted = 0;
      let prunedTokens = 0;

      // Protect all records cited as consolidatedFrom sources from accidental pruning.
      const protectedSources = readConsolidatedSources([...workingRecords.values()]);

      // 4a: Strength-weighted decay eviction (REAL evictDecayedMemories organ)
      if (options.decayEviction !== false && supportsMemoryTombstones(this.store)) {
        const decayDry = await evictDecayedMemories(this.store, {
          dryRun: true,
          now: () => startedAt,
          ...(options.decayConfig !== undefined ? { config: options.decayConfig } : {}),
          limit: options.maxEvictions ?? 200
        });

        // Filter out consolidated sources to keep provenance intact.
        const eligibleEvictions = decayDry.candidates.filter((id) => {
          if (protectedSources.has(id)) return false;
          if (options.scope !== undefined) {
            const rec = workingRecords.get(id);
            if (rec !== undefined && rec.scope !== options.scope) return false;
          }
          return true;
        });

        const cappedEvictions = eligibleEvictions.slice(0, options.maxEvictions ?? 200);
        if (!dryRun && cappedEvictions.length > 0) {
          // If no candidates were filtered out, delegate directly to evictDecayedMemories;
          // otherwise tombstone only the source-protected eligible set through the store's tombstone API.
          if (cappedEvictions.length === decayDry.candidates.length && options.scope === undefined) {
            const evictRes = await evictDecayedMemories(this.store, {
              dryRun: false,
              now: () => startedAt,
              ...(options.decayConfig !== undefined ? { config: options.decayConfig } : {}),
              limit: options.maxEvictions ?? 200
            });
            for (const id of evictRes.evicted) {
              const rec = workingRecords.get(id);
              tombstonedRecordIds.push(id);
              decayedEvicted += 1;
              if (rec !== undefined) {
                prunedTokens += recordTokenEstimate(rec);
                workingRecords.delete(id);
                diff.push({
                  action: "pruned",
                  phase: 4,
                  recordId: id,
                  ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
                  scope: rec.scope,
                  summary: `Decay-evicted unused operational memory: ${rec.content.slice(0, 100)}`,
                  beforeImportance: rec.importance
                });
              }
            }
          } else {
            for (const id of cappedEvictions) {
              const made = await this.store.tombstone(id, {
                reason: "decay-eviction",
                allTenants: true,
                actor,
                now: () => startedAt
              });
              if (made !== undefined) {
                const rec = workingRecords.get(id);
                tombstonedRecordIds.push(id);
                decayedEvicted += 1;
                if (rec !== undefined) {
                  prunedTokens += recordTokenEstimate(rec);
                  workingRecords.delete(id);
                  diff.push({
                    action: "pruned",
                    phase: 4,
                    recordId: id,
                    ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
                    scope: rec.scope,
                    summary: `Decay-evicted unused operational memory: ${rec.content.slice(0, 100)}`,
                    beforeImportance: rec.importance
                  });
                }
              }
            }
          }
        } else if (dryRun) {
          for (const id of cappedEvictions) {
            const rec = workingRecords.get(id);
            decayedEvicted += 1;
            if (rec !== undefined) {
              prunedTokens += recordTokenEstimate(rec);
              workingRecords.delete(id);
              diff.push({
                action: "pruned",
                phase: 4,
                recordId: id,
                ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
                scope: rec.scope,
                summary: `[Dry-run] Would decay-evict unused operational memory: ${rec.content.slice(0, 100)}`,
                beforeImportance: rec.importance
              });
            }
          }
        }
      }

      // 4b: Expired operational lesson purge (REAL purgeExpired organ)
      const expiredRes = await runInDreamPurgeScope(this.store, () =>
        purgeExpired(this.store, {
          apply: !dryRun,
          now: () => startedMs,
          limit: options.maxPurges ?? 200
        })
      );
      if (!dryRun) {
        const deletedCount = expiredRes.deleted;
        expiredPurged = deletedCount;
        const missingSet = new Set(expiredRes.missing);
        const failedSet = new Set(expiredRes.failures.map((f) => f.id));
        for (const cand of expiredRes.candidates) {
          if (missingSet.has(cand.id) || failedSet.has(cand.id)) continue;
          const rec = workingRecords.get(cand.id);
          purgedRecordIds.push(cand.id);
          erasedByDreamRecordIds.push(cand.id);
          if (rec !== undefined) {
            prunedTokens += recordTokenEstimate(rec);
            workingRecords.delete(cand.id);
            diff.push({
              action: "pruned",
              phase: 4,
              recordId: cand.id,
              ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
              scope: rec.scope,
              summary: `Purged expired operational lesson (expiredAt=${cand.expiresAt})`,
              beforeImportance: rec.importance
            });
          }
        }
      } else {
        expiredPurged = expiredRes.candidates.length;
        for (const cand of expiredRes.candidates) {
          const rec = workingRecords.get(cand.id);
          if (rec !== undefined) {
            prunedTokens += recordTokenEstimate(rec);
            workingRecords.delete(cand.id);
            diff.push({
              action: "pruned",
              phase: 4,
              recordId: cand.id,
              ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
              scope: rec.scope,
              summary: `[Dry-run] Would purge expired operational lesson (expiredAt=${cand.expiresAt})`,
              beforeImportance: rec.importance
            });
          }
        }
      }

      // 4c: Source-protected event-log compaction when companion MemoryEventLog is present (REAL compactLowValueMemories organ)
      let eventLogCompaction: MemoryCompactionReport | undefined;
      if (options.eventLog !== undefined) {
        eventLogCompaction = compactLowValueMemories(
          options.eventLog,
          {
            decayAgeMs: options.eventLogCompactionDecayAgeMs ?? 14 * 24 * 60 * 60 * 1000,
            maxEvictions: options.maxEvictions ?? 200,
            protectConsolidatedSources: true
          },
          { now: () => startedAt, dryRun }
        );
        eventLogCompacted = eventLogCompaction.evicted.length;
      }

      // 4d: Exact/normalized duplicate pruning within the same scope, kind, and tenancy.
      const duplicateGroups = new Map<string, MemoryRecord[]>();
      const allLiveSuperseded = supersededMemoryIds([...workingRecords.values()]);
      for (const rec of workingRecords.values()) {
        if (isQuarantinedMemoryRecord(rec)) continue;
        const normText = normalizeMemoryDuplicateText(rec.content);
        if (normText.length === 0) continue;
        const groupKey = `${memoryTenancyDuplicateKey(rec)}\0${normText}`;
        const list = duplicateGroups.get(groupKey) ?? [];
        list.push(rec);
        duplicateGroups.set(groupKey, list);
      }

      for (const group of duplicateGroups.values()) {
        if (group.length < 2) continue;
        const ordered = [...group].sort((a, b) => {
          const aSup = allLiveSuperseded.has(a.id) ? 1 : 0;
          const bSup = allLiveSuperseded.has(b.id) ? 1 : 0;
          if (aSup !== bSup) return aSup - bSup;
          const aProt = protectedSources.has(a.id) ? 0 : 1;
          const bProt = protectedSources.has(b.id) ? 0 : 1;
          if (aProt !== bProt) return aProt - bProt;
          if (a.importance !== b.importance) return b.importance - a.importance;
          const aTs = Date.parse(a.updatedAt);
          const bTs = Date.parse(b.updatedAt);
          if (Number.isFinite(aTs) && Number.isFinite(bTs) && aTs !== bTs) return bTs - aTs;
          return a.id < b.id ? -1 : 1;
        });
        const keeper = ordered[0]!;
        for (const dup of ordered.slice(1)) {
          if (protectedSources.has(dup.id)) continue;
          if (!dryRun) {
            const removed = await this.store.delete(dup.id, { actor });
            if (!removed) continue;
            purgedRecordIds.push(dup.id);
          }
          duplicatesPruned += 1;
          prunedTokens += recordTokenEstimate(dup);
          workingRecords.delete(dup.id);
          diff.push({
            action: "pruned",
            phase: 4,
            recordId: dup.id,
            ...(dup.kind !== undefined ? { kind: dup.kind } : {}),
            scope: dup.scope,
            summary: `${dryRun ? "[Dry-run] Would prune" : "Pruned"} duplicate of ${keeper.id}: ${dup.content.slice(0, 100)}`,
            beforeImportance: dup.importance
          });
        }
      }

      const recordsPruned = decayedEvicted + expiredPurged + duplicatesPruned + eventLogCompacted;

      phases.push({
        phase: 4,
        name: "Synaptic Pruning, Compaction & Reversible Receipt",
        status: "completed",
        durationMs: Math.max(0, Date.now() - p4Start),
        tokensUsed: budget.tokensUsed - p4TokensBefore,
        costUsd: Number((budget.costUsd - p4CostBefore).toFixed(6)),
        estimatedTokens: budget.estimatedTokens - p4EstTokensBefore,
        estimatedCostUsd: Number((budget.estimatedCostUsd - p4EstCostBefore).toFixed(6)),
        detail: `Pruned ${recordsPruned} record(s) (decay=${decayedEvicted}, expired=${expiredPurged}, duplicates=${duplicatesPruned}, compacted=${eventLogCompacted}).`
      });

      // Compute exact before/after metrics.
      const afterRecords = dryRun ? [...workingRecords.values()] : await this.listAllRecords(options.scope);
      const afterRecordCount = afterRecords.length;
      const afterTokenEstimate = afterRecords.reduce((sum, r) => sum + recordTokenEstimate(r), 0);

      // Tokens reclaimed from recall context = pruned records + superseded records now withheld from recall + echo noise.
      let supersededTokens = 0;
      for (const id of newlySupersededIds) {
        const rec = beforeAllRecords.find((r) => r.id === id);
        if (rec !== undefined) supersededTokens += recordTokenEstimate(rec);
      }
      const tokensReclaimed = Math.max(
        0,
        prunedTokens + supersededTokens,
        beforeTokenEstimate - afterTokenEstimate
      );

      const finishedAt = clock();
      const finishedMs = Date.parse(finishedAt);
      const durationMs = Number.isFinite(finishedMs) ? Math.max(0, finishedMs - startedMs) : 0;

      const metrics: DreamMetrics = {
        beforeRecordCount,
        afterRecordCount,
        beforeTokenEstimate,
        afterTokenEstimate,
        episodesMerged,
        abstractionsCreated: abstractions.length,
        conflictsDetected: resolvedConflicts.length + flaggedConflicts.length,
        conflictsResolved: resolvedConflicts.length,
        conflictsFlagged: flaggedConflicts.length,
        echoesDemoted: demotedEchoes.length,
        reweightedRecords,
        lessonsSynthesized: lessons.length,
        recordsPruned,
        decayedEvicted,
        expiredPurged,
        duplicatesPruned,
        eventLogCompacted,
        tokensReclaimed,
        tokensUsed: budget.tokensUsed,
        costUsd: budget.costUsd,
        estimatedTokens: budget.estimatedTokens,
        estimatedCostUsd: budget.estimatedCostUsd
      };

      let undo: DreamUndoSnapshot | undefined;
      if (!dryRun) {
        const touchedIds = new Set<string>([...updatedRecordIds, ...tombstonedRecordIds, ...purgedRecordIds]);
        const deltaPriorRecords: MemoryRecord[] = [];
        for (const id of touchedIds) {
          const prev = beforeById.get(id);
          if (prev !== undefined) deltaPriorRecords.push(prev);
        }
        const postDreamRecords = await this.listAllRecords(undefined);
        const postDreamStateSha256 = computeRecordsStateSha256(postDreamRecords);
        const postById = new Map<string, MemoryRecord>(postDreamRecords.map((r) => [r.id, r]));
        const updatedRecordAfterSha256: Record<string, string> = {};
        for (const id of updatedRecordIds) {
          const afterRec = postById.get(id);
          if (afterRec !== undefined) updatedRecordAfterSha256[id] = canonicalRecordSha256(afterRec);
        }
        let erasedByDreamCounts: Record<string, number> | undefined;
        const postDreamCounts = await storeErasureCounts(this.store);
        if (postDreamCounts !== undefined) {
          erasedByDreamCounts = {};
          for (const id of erasedByDreamRecordIds) {
            const count = postDreamCounts.get(id);
            if (count !== undefined) erasedByDreamCounts[id] = count;
          }
        }
        const baseUndo: DreamUndoSnapshot = {
          capturedAt: startedAt,
          priorStateSha256,
          postDreamStateSha256,
          ...(priorFileSha256 !== undefined ? { priorFileSha256 } : {}),
          ...(storeFilePath !== undefined ? { storeFilePath } : {}),
          priorRecords: deltaPriorRecords,
          addedRecordIds,
          updatedRecordIds: [...updatedRecordIds],
          tombstonedRecordIds,
          purgedRecordIds,
          updatedRecordAfterSha256,
          priorErasedRecordIds: [...beforeErasedIds],
          erasedByDreamRecordIds,
          ...(erasedByDreamCounts !== undefined ? { erasedByDreamCounts } : {})
        };
        // A record that left the store while the dream ran (trimmed or erased by another writer) must not stay in this copy.
        const leftMeanwhile = priorRecordsFull.some((record) => !postById.has(record.id) && !touchedIds.has(record.id));
        if (!leftMeanwhile && (priorBundle !== undefined || priorFileBytesBase64 !== undefined)) {
          const fullCandidate: DreamUndoSnapshot = {
            ...baseUndo,
            ...(priorFileBytesBase64 !== undefined ? { priorFileBytesBase64 } : {}),
            ...(priorBundle !== undefined ? { priorBundle } : {}),
            priorRecords: priorRecordsFull
          };
          if (Buffer.byteLength(JSON.stringify(fullCandidate), "utf8") <= MAX_DREAM_UNDO_BYTES) {
            undo = fullCandidate;
          }
        }
        if (undo === undefined && Buffer.byteLength(JSON.stringify(baseUndo), "utf8") <= MAX_DREAM_UNDO_BYTES) {
          undo = baseUndo;
        }
      }

      const receipt: DreamReceipt = {
        protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
        dreamId,
        status: dryRun ? "dry_run" : "applied",
        dryRun,
        applied: !dryRun,
        reversible: !dryRun && undo !== undefined,
        trigger: options.trigger ?? "manual",
        ...(options.actorId !== undefined ? { actorId: options.actorId } : {}),
        ...(options.scope !== undefined ? { scope: options.scope } : {}),
        startedAt,
        finishedAt,
        durationMs,
        budget: {
          maxCostUsd,
          maxTokens,
          exhausted: budget.exhausted,
          ...(budget.stoppedAtPhase !== undefined ? { stoppedAtPhase: budget.stoppedAtPhase } : {})
        },
        metrics,
        phases,
        abstractions,
        resolvedConflicts,
        flaggedConflicts,
        demotedEchoes,
        lessons,
        diff,
        ...(eventLogConsolidation.length > 0 ? { eventLogConsolidation } : {}),
        ...(eventLogCompaction !== undefined ? { eventLogCompaction } : {}),
        ...(undo !== undefined ? { undo } : {})
      };

      // SC-006 — dry-run preview promises zero mutations: never persist a dry_run receipt to disk/store.
      // If saving the receipt fails, roll back the applied dream changes so the store stays as before the dream.
      if (!dryRun) {
        try {
          await this.receiptStore.save(receipt);
        } catch (saveError) {
          if (undo !== undefined) {
            try {
              await this.applySelectiveUndo(undo, { agentId: options.actorId ?? "omega-memory-dreaming-rollback" });
            } catch {
              // Best-effort undo on receipt-save failure; original save error still propagates.
            }
          }
          throw saveError;
        }
      }
      return receipt;
    } finally {
      await lock.release();
    }
  }

  /**
   * 1-click full restoration of the store to its exact pre-dream state.
   */
  async rollbackDreamCycle(
    dreamId: string,
    options: { readonly now?: () => string; readonly actorId?: string } = {}
  ): Promise<DreamRollbackResult> {
    const receipt = await this.receiptStore.get(dreamId);
    if (receipt === undefined) {
      throw new DreamingError("DREAM_RECEIPT_NOT_FOUND", `Dream receipt "${dreamId}" was not found.`, { dreamId });
    }
    if (receipt.status === "rolled_back") {
      throw new DreamingError("DREAM_ALREADY_ROLLED_BACK", `Dream "${dreamId}" was already rolled back at ${receipt.rolledBackAt ?? "unknown"}.`, { dreamId });
    }
    if (!receipt.reversible || receipt.dryRun || receipt.undo === undefined) {
      throw new DreamingError("DREAM_NOT_REVERSIBLE", `Dream "${dreamId}" is a dry run or has no undo snapshot.`, { dreamId });
    }

    const clock = options.now ?? nowIso;
    const restoredAt = clock();
    const storeFilePath = receipt.undo.storeFilePath ?? this.storeFilePath;
    const lock = await acquireSingleFlightLock(
      this.store,
      `rollback:${dreamId}`,
      storeFilePath,
      this.stateDir,
      DEFAULT_DREAM_LOCK_TTL_MS,
      restoredAt
    );

    try {
      const undo = receipt.undo;

      const rollbackActor = { agentId: options.actorId ?? "omega-memory-dreaming-rollback" };
      let skippedRecordIds: readonly string[] = [];

      // Records erased since the dream stay erased: a rollback undoes the dream, not a later erase.
      // Even when the dream's own expired purge wrote an erased-list entry (erasedByDreamRecordIds), a later user erase
      // increments the store's erasure count (or removes it via listener scrub), so rollback never restores or un-lists it.
      // Legacy receipts without erasedByDreamRecordIds fail closed and lift none.
      const priorErased = new Set(undo.priorErasedRecordIds ?? undo.priorBundle?.erasedIds ?? []);
      const bundleErased = new Set(undo.priorBundle?.erasedIds ?? []);
      const erasedByDream = new Set(undo.erasedByDreamRecordIds ?? []);
      const hasDreamCounts = undo.erasedByDreamCounts !== undefined;
      // Read again before each step that writes, so an erase that lands while the rollback runs is kept too.
      const erasedSinceDream = new Set<string>();
      const readErasedSinceDream = async (): Promise<ReadonlySet<string>> => {
        const currentErased = await storeErasedIds(this.store);
        const currentCounts = await storeErasureCounts(this.store);
        for (const id of currentErased) {
          if (priorErased.has(id)) continue;
          if (erasedByDream.has(id)) {
            if (currentCounts !== undefined) {
              const expectedCount = hasDreamCounts ? ownField(undo.erasedByDreamCounts!, id) : undefined;
              const actualCount = currentCounts.get(id);
              if (expectedCount !== undefined && actualCount === expectedCount) continue;
            } else if (!hasDreamCounts) {
              continue;
            }
          }
          erasedSinceDream.add(id);
        }
        return erasedSinceDream;
      };
      await readErasedSinceDream();

      // Detect whether any records were added, modified, deleted, or erased after the dream finished.
      // Whole-store rollback only runs when no post-dream mutations exist AND the store supports fenced
      // compare-and-swap / exclusive locked restore; otherwise (or on concurrent write conflict) we fall
      // back to locked selective delta undo so concurrent/post-dream writes and erasures are never lost.
      const canUseFencedWholeStore =
        erasedSinceDream.size === 0 &&
        undo.priorBundle !== undefined &&
        supportsSnapshots(this.store) &&
        ownField(this.store, "restoreChecksExpectedState") === true;
      let useSelectiveUndo = !canUseFencedWholeStore;
      if (!useSelectiveUndo && undo.priorBundle !== undefined) {
        const currentRecords = await this.listAllRecords(undefined);
        if (
          undo.postDreamStateSha256 !== undefined &&
          computeRecordsStateSha256(currentRecords) !== undo.postDreamStateSha256
        ) {
          useSelectiveUndo = true;
        } else {
          const priorMap = new Map<string, MemoryRecord>(undo.priorBundle.records.map((r) => [r.id, r]));
          const addedSet = new Set<string>(undo.addedRecordIds);
          const updatedSet = new Set<string>(undo.updatedRecordIds);
          for (const rec of currentRecords) {
            if (addedSet.has(rec.id)) continue;
            if (updatedSet.has(rec.id)) {
              const expectedAfter = undo.updatedRecordAfterSha256 !== undefined && Object.hasOwn(undo.updatedRecordAfterSha256, rec.id)
                ? undo.updatedRecordAfterSha256[rec.id]
                : undefined;
              if (expectedAfter !== undefined && canonicalRecordSha256(rec) !== expectedAfter) {
                useSelectiveUndo = true;
                break;
              }
              continue;
            }
            const preRec = priorMap.get(rec.id);
            if (preRec === undefined || canonicalRecordSha256(rec) !== canonicalRecordSha256(preRec)) {
              useSelectiveUndo = true;
              break;
            }
          }
        }
      }

      let actualFileSha256: string | undefined;
      const alreadyUnparked = new Map<string, string>();
      if (!useSelectiveUndo && supportsSnapshots(this.store) && undo.priorBundle !== undefined) {
        const snapshotStore = this.store;
        const priorBundle = undo.priorBundle;
        const prepareUnparkedFingerprint = async (): Promise<string | undefined> => {
          if (supportsMemoryTombstones(snapshotStore) && undo.tombstonedRecordIds.length > 0) {
            for (const id of undo.tombstonedRecordIds) {
              if ((await readErasedSinceDream()).has(id)) {
                return undefined;
              }
              const restoredRec = await snapshotStore.restore(id, { allTenants: true, actor: rollbackActor });
              if (restoredRec !== undefined) {
                alreadyUnparked.set(id, canonicalRecordSha256(restoredRec));
              }
            }
          }
          if ((await readErasedSinceDream()).size > 0) {
            return undefined;
          }
          const currentSnapshot = await snapshotStore.exportSnapshot({ includeOperations: false });
          const priorMap = new Map<string, MemoryRecord>(priorBundle.records.map((r) => [r.id, r]));
          const addedSet = new Set<string>(undo.addedRecordIds);
          const updatedSet = new Set<string>(undo.updatedRecordIds);
          const tombstonedSet = new Set<string>(undo.tombstonedRecordIds);
          for (const rec of currentSnapshot.records) {
            if (addedSet.has(rec.id)) continue;
            if (tombstonedSet.has(rec.id)) {
              const unparkedSha = alreadyUnparked.get(rec.id);
              if (unparkedSha !== undefined && canonicalRecordSha256(rec) !== unparkedSha) {
                return undefined;
              }
              continue;
            }
            if (updatedSet.has(rec.id)) {
              const expectedAfter = undo.updatedRecordAfterSha256 !== undefined && Object.hasOwn(undo.updatedRecordAfterSha256, rec.id)
                ? undo.updatedRecordAfterSha256[rec.id]
                : undefined;
              if (expectedAfter !== undefined && canonicalRecordSha256(rec) !== expectedAfter) {
                return undefined;
              }
              continue;
            }
            const preRec = priorMap.get(rec.id);
            if (preRec === undefined || canonicalRecordSha256(rec) !== canonicalRecordSha256(preRec)) {
              return undefined;
            }
          }
          return memorySnapshotStateFingerprint(currentSnapshot);
        };

        const snapshotErased = new Set([...priorErased, ...bundleErased]);
        const restoreBundle = withoutErasedRecords(priorBundle, erasedSinceDream, snapshotErased);
        const wholeStoreLocked = (this.store as unknown as Record<symbol, unknown>)[MEMORY_WHOLE_STORE_DREAM_ROLLBACK_SYMBOL];

        if (typeof wholeStoreLocked === "function") {
          let usePriorFileBytes = false;
          if (undo.priorFileBytesBase64 !== undefined) {
            if (storeFilePath === undefined) {
              usePriorFileBytes = true;
            } else {
              const backing = storeBackingPath(this.store);
              if (backing === undefined) {
                usePriorFileBytes = true;
              } else {
                const [resolvedTarget, resolvedBacking] = await Promise.all([
                  resolveStorePath(storeFilePath),
                  resolveStorePath(backing)
                ]);
                usePriorFileBytes = resolvedTarget === resolvedBacking;
              }
            }
          }
          const wholeResult = await (wholeStoreLocked as (req: {
            readonly beforeLock: () => Promise<string | undefined>;
            readonly bundle: MemorySnapshotBundle;
            readonly priorFileBytesBase64?: string;
            readonly actor: { readonly agentId: string };
            readonly priorErased: ReadonlySet<string>;
            readonly erasedByDream: ReadonlySet<string>;
            readonly erasedByDreamCounts?: Readonly<Record<string, number>>;
          }) => Promise<
            | { readonly applied: true; readonly actualFileSha256: string }
            | { readonly applied: false; readonly reason: "state_conflict" | "erased_since_dream" }
          >).call(this.store, {
            beforeLock: prepareUnparkedFingerprint,
            bundle: restoreBundle,
            ...(usePriorFileBytes && undo.priorFileBytesBase64 !== undefined ? { priorFileBytesBase64: undo.priorFileBytesBase64 } : {}),
            actor: rollbackActor,
            priorErased,
            erasedByDream,
            ...(undo.erasedByDreamCounts !== undefined ? { erasedByDreamCounts: undo.erasedByDreamCounts } : {})
          });
          if (wholeResult.applied) {
            actualFileSha256 = wholeResult.actualFileSha256;
          } else {
            useSelectiveUndo = true;
          }
        } else {
          const expectedStateFingerprint = await prepareUnparkedFingerprint();
          if (expectedStateFingerprint === undefined) {
            useSelectiveUndo = true;
          } else {
            try {
              await this.store.restoreSnapshot(restoreBundle, {
                replaceOperations: false,
                allowErased: true, // re-adds only what the bundle holds: the dream's own purges, never an id erased since
                actor: rollbackActor,
                expectedStateFingerprint
              });
            } catch (error) {
              if (error instanceof MemorySnapshotRestoreConflictError) {
                useSelectiveUndo = true;
              } else {
                throw error;
              }
            }

            if (!useSelectiveUndo && storeFilePath !== undefined) {
              if (undo.priorFileBytesBase64 !== undefined && (await readErasedSinceDream()).size === 0) {
                const expectedBytes = Buffer.from(undo.priorFileBytesBase64, "base64");
                const expectedText = expectedBytes.toString("utf8");
                if (Buffer.compare(Buffer.from(expectedText, "utf8"), expectedBytes) === 0) {
                  let expectedPostRestoreBytes: Buffer | undefined;
                  try {
                    expectedPostRestoreBytes = await readStoreDocument(storeFilePath);
                  } catch {
                    expectedPostRestoreBytes = undefined;
                  }
                  const skippedConcurrentSentinel = Symbol("rollbackFileChanged");
                  try {
                    await writeFileExclusively(storeFilePath, async () => {
                      if (expectedPostRestoreBytes !== undefined) {
                        const currentOnDisk = await readStoreDocument(storeFilePath);
                        if (Buffer.compare(currentOnDisk, expectedPostRestoreBytes) !== 0) {
                          throw skippedConcurrentSentinel;
                        }
                      }
                      return expectedText;
                    });
                  } catch (error) {
                    if (error !== skippedConcurrentSentinel) throw error;
                  }
                  const diskBytes = await readFile(storeFilePath);
                  actualFileSha256 = sha256Buffer(diskBytes);
                }
              }
              if (actualFileSha256 === undefined) {
                try {
                  const diskBytes = await readFile(storeFilePath);
                  actualFileSha256 = sha256Buffer(diskBytes);
                } catch {
                  // Store file may not exist yet.
                }
              }
            }
          }
        }
      }

      if (useSelectiveUndo) {
        const selective = await this.applySelectiveUndo(
          undo,
          rollbackActor,
          {
            erasedSinceDream: await readErasedSinceDream(),
            priorErased,
            erasedByDream
          },
          alreadyUnparked
        );
        skippedRecordIds = selective.skippedRecordIds;
        if (storeFilePath !== undefined) {
          try {
            const diskBytes = await readFile(storeFilePath);
            actualFileSha256 = sha256Buffer(diskBytes);
          } catch {
            // Store file may not exist yet.
          }
        }
      }

      const restoredRecords = await this.listAllRecords(undefined);
      const actualStateSha256 = computeRecordsStateSha256(restoredRecords);
      const byteExact = skippedRecordIds.length === 0 && actualStateSha256 === undo.priorStateSha256;

      const { undo: _consumedUndo, ...receiptWithoutUndo } = receipt;
      const updatedReceipt: DreamReceipt = {
        ...receiptWithoutUndo,
        status: "rolled_back",
        reversible: false,
        rolledBackAt: restoredAt,
        rollbackSha256: actualStateSha256
      };
      await this.receiptStore.save(updatedReceipt);

      return {
        protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
        dreamId,
        restored: true,
        byteExact,
        restoredAt,
        restoredRecordCount: restoredRecords.length,
        expectedStateSha256: undo.priorStateSha256,
        actualStateSha256,
        ...(undo.priorFileSha256 !== undefined ? { expectedFileSha256: undo.priorFileSha256 } : {}),
        ...(actualFileSha256 !== undefined ? { actualFileSha256 } : {}),
        ...(skippedRecordIds.length > 0 ? { skippedRecordIds } : {})
      };
    } finally {
      await lock.release();
    }
  }

  private async applySelectiveUndo(
    undo: DreamUndoSnapshot,
    actor: { readonly agentId: string },
    erasureGuard?: {
      readonly erasedSinceDream: ReadonlySet<string>;
      readonly priorErased: ReadonlySet<string>;
      readonly erasedByDream: ReadonlySet<string>;
    },
    alreadyUnparked?: ReadonlyMap<string, string>
  ): Promise<{ readonly skippedRecordIds: readonly string[] }> {
    const skipped: string[] = [];
    const priorById = new Map<string, MemoryRecord>(undo.priorRecords.map((r) => [r.id, r]));
    const currentErased = await storeErasedIds(this.store);
    const erasedSinceDream = erasureGuard?.erasedSinceDream ?? new Set<string>();
    const priorErased = erasureGuard?.priorErased ?? new Set<string>(undo.priorErasedRecordIds ?? []);
    const erasedByDream = erasureGuard?.erasedByDream ?? new Set<string>(undo.erasedByDreamRecordIds ?? []);

    const restoreUpdated: { readonly id: string; readonly before: MemoryRecord; readonly afterSha256?: string }[] = [];

    // Step 1: Un-park records tombstoned during Phase 4 (skipping any that were erased after the dream),
    // then restore their exact pre-dream fields inside Step 2.
    if (supportsMemoryTombstones(this.store) && undo.tombstonedRecordIds.length > 0) {
      for (const id of undo.tombstonedRecordIds) {
        if (erasedSinceDream.has(id)) {
          skipped.push(id);
          continue;
        }
        const preUnparkedSha = alreadyUnparked?.get(id);
        if (preUnparkedSha !== undefined) {
          const before = priorById.get(id);
          if (before !== undefined) restoreUpdated.push({ id, before, afterSha256: preUnparkedSha });
          continue;
        }
        try {
          const restored = await this.store.restore(id, { allTenants: true, actor });
          if (restored === undefined) {
            skipped.push(id);
          } else {
            const before = priorById.get(id);
            if (before !== undefined) restoreUpdated.push({ id, before });
          }
        } catch {
          skipped.push(id);
        }
      }
    }

    // Step 2: Prepare selective undo patch (delete dream-added, restore untouched dream-updated, restore dream-purged ONLY).
    const addedSet = new Set(undo.addedRecordIds);
    const tombstonedSet = new Set(undo.tombstonedRecordIds);
    const purgedSet = new Set(undo.purgedRecordIds);
    for (const id of undo.updatedRecordIds) {
      if (addedSet.has(id) || tombstonedSet.has(id) || purgedSet.has(id)) continue;
      if (erasedSinceDream.has(id)) {
        skipped.push(id);
        continue;
      }
      const before = priorById.get(id);
      if (before === undefined) {
        skipped.push(id);
        continue;
      }
      const afterSha = undo.updatedRecordAfterSha256 !== undefined && Object.hasOwn(undo.updatedRecordAfterSha256, id)
        ? undo.updatedRecordAfterSha256[id]
        : undefined;
      restoreUpdated.push({ id, before, ...(afterSha !== undefined ? { afterSha256: afterSha } : {}) });
    }
    const restorePurged: MemoryRecord[] = [];
    for (const id of undo.purgedRecordIds) {
      if (erasedSinceDream.has(id) || (currentErased.has(id) && (priorErased.has(id) || !erasedByDream.has(id)))) {
        skipped.push(id);
        continue;
      }
      const before = priorById.get(id);
      if (before === undefined) {
        skipped.push(id);
        continue;
      }
      restorePurged.push(before);
    }

    const applyLocked = (this.store as unknown as Record<symbol, unknown>)[MEMORY_APPLY_DREAM_ROLLBACK_SYMBOL];
    if (typeof applyLocked === "function") {
      const res = await (applyLocked as (patch: {
        readonly deleteIds: readonly string[];
        readonly restoreUpdated: typeof restoreUpdated;
        readonly restorePurged: readonly MemoryRecord[];
        readonly actor: { readonly agentId: string };
      }) => Promise<{ readonly skippedRecordIds: readonly string[] }>).call(this.store, {
        deleteIds: undo.addedRecordIds,
        restoreUpdated,
        restorePurged,
        actor
      });
      for (const id of res.skippedRecordIds) skipped.push(id);
    } else {
      // Fallback for custom MemoryStore implementations: selective per-record undo only (never wipe unrelated records).
      for (const id of undo.addedRecordIds) {
        try { await this.store.delete(id); } catch { skipped.push(id); }
      }
      const current = await this.listAllRecords(undefined);
      const currById = new Map(current.map((r) => [r.id, r]));
      for (const item of restoreUpdated) {
        const curr = currById.get(item.id);
        if (curr === undefined || (item.afterSha256 !== undefined && canonicalRecordSha256(curr) !== item.afterSha256)) {
          skipped.push(item.id);
          continue;
        }
        await this.store.delete(item.id);
        await this.store.put({
          scope: item.before.scope,
          ...(item.before.kind !== undefined ? { kind: item.before.kind } : {}),
          content: item.before.content,
          tags: [...item.before.tags],
          importance: item.before.importance,
          ...(ownField(item.before, "ownerId") !== undefined ? { ownerId: ownField(item.before, "ownerId")! } : {}),
          ...(ownField(item.before, "orgId") !== undefined ? { orgId: ownField(item.before, "orgId")! } : {}),
          ...(ownField(item.before, "workspaceId") !== undefined ? { workspaceId: ownField(item.before, "workspaceId")! } : {}),
          ...(ownField(item.before, "agentId") !== undefined ? { agentId: ownField(item.before, "agentId")! } : {}),
          ...(ownField(item.before, "sessionId") !== undefined ? { sessionId: ownField(item.before, "sessionId")! } : {}),
          ...(item.before.metadata !== undefined ? { metadata: structuredClone(item.before.metadata) } : {})
        });
      }
      for (const rec of restorePurged) {
        if (currById.has(rec.id)) {
          skipped.push(rec.id);
          continue;
        }
        await this.store.put({
          scope: rec.scope,
          ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
          content: rec.content,
          tags: [...rec.tags],
          importance: rec.importance,
          ...(ownField(rec, "ownerId") !== undefined ? { ownerId: ownField(rec, "ownerId")! } : {}),
          ...(ownField(rec, "orgId") !== undefined ? { orgId: ownField(rec, "orgId")! } : {}),
          ...(ownField(rec, "workspaceId") !== undefined ? { workspaceId: ownField(rec, "workspaceId")! } : {}),
          ...(ownField(rec, "agentId") !== undefined ? { agentId: ownField(rec, "agentId")! } : {}),
          ...(ownField(rec, "sessionId") !== undefined ? { sessionId: ownField(rec, "sessionId")! } : {}),
          ...(rec.metadata !== undefined ? { metadata: structuredClone(rec.metadata) } : {})
        });
      }
    }
    return { skippedRecordIds: [...new Set(skipped)] };
  }

  private async listAllRecords(scope?: MemoryScope): Promise<MemoryRecord[]> {
    try {
      return await this.store.list(scope, { allTenants: true });
    } catch {
      return await this.store.list(scope);
    }
  }

  private async persistNewRecord(
    input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
    dryRun: boolean,
    actor: { readonly agentId: string },
    idFactory: (prefix: string, index?: number) => string,
    prefix: string,
    index: number,
    workingRecords: Map<string, MemoryRecord>,
    addedRecordIds: string[]
  ): Promise<string> {
    if (!dryRun) {
      const saved = await this.store.put(input, { actor });
      addedRecordIds.push(saved.id);
      workingRecords.set(saved.id, structuredClone(saved));
      return saved.id;
    }
    const previewId = idFactory(prefix, index);
    const ts = nowIso();
    workingRecords.set(previewId, { ...input, id: previewId, createdAt: ts, updatedAt: ts });
    return previewId;
  }

  private async persistRecordPatch(
    record: MemoryRecord,
    patch: { readonly importance?: number; readonly metadata?: JsonObject; readonly tags?: readonly string[] },
    temporalEnvelope: BitemporalEnvelope | undefined,
    dryRun: boolean,
    actor: { readonly agentId: string },
    workingRecords: Map<string, MemoryRecord>,
    updatedRecordIds: Set<string>
  ): Promise<void> {
    const nextRecord: MemoryRecord = {
      ...record,
      ...(patch.importance !== undefined ? { importance: patch.importance } : {}),
      ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
      ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {})
    };
    workingRecords.set(record.id, nextRecord);
    if (dryRun) return;

    updatedRecordIds.add(record.id);
    if (supportsUpdate(this.store)) {
      await this.store.update(record.id, patch, { actor });
      if (temporalEnvelope !== undefined && supportsApplyTemporalEnvelope(this.store)) {
        await this.store.applyTemporalEnvelope(record.id, temporalEnvelope, { actor });
      }
      return;
    }
    if (temporalEnvelope !== undefined && supportsApplyTemporalEnvelope(this.store)) {
      await this.store.applyTemporalEnvelope(record.id, temporalEnvelope, { actor });
    }
  }
}

/** Convenience functional entry point to run one Dream cycle on a {@link MemoryStore}. */
export async function runDreamCycle(
  store: MemoryStore,
  options: DreamCycleOptions & { readonly receiptStore?: DreamReceiptStore } = {}
): Promise<DreamReceipt> {
  const engine = new DreamingEngine({
    store,
    ...(options.receiptStore !== undefined ? { receiptStore: options.receiptStore } : {}),
    ...(options.storeFilePath !== undefined ? { storeFilePath: options.storeFilePath } : {}),
    ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {})
  });
  try {
    return await engine.runDreamCycle(options);
  } finally {
    engine.dispose();
  }
}

/** Convenience functional entry point to roll back a dream cycle by id. */
export async function rollbackDreamCycle(
  store: MemoryStore,
  dreamId: string,
  options: {
    readonly receiptStore?: DreamReceiptStore;
    readonly storeFilePath?: string;
    readonly stateDir?: string;
    readonly now?: () => string;
    readonly actorId?: string;
  } = {}
): Promise<DreamRollbackResult> {
  const engine = new DreamingEngine({
    store,
    ...(options.receiptStore !== undefined ? { receiptStore: options.receiptStore } : {}),
    ...(options.storeFilePath !== undefined ? { storeFilePath: options.storeFilePath } : {}),
    ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {})
  });
  try {
    return await engine.rollbackDreamCycle(dreamId, options);
  } finally {
    engine.dispose();
  }
}

/** The bytes of a store's document, read as the store reads it: a link is refused, and so is a file of another directory in the place of the store's pinned root. */
async function readStoreDocument(storeFilePath: string): Promise<Buffer> {
  return (await readStoreFileDescriptor(await resolveStorePath(storeFilePath), { allowHardlink: true })).bytes;
}
import { readStoreFileDescriptor } from "../store-file-read.js"; // at the end of the file so that no line above it moves
