import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentEndpoint, AgentReference } from "./agent-communication.js";
import type {
  AgentMailboxClaimOptions,
  AgentMailboxDelivery,
  AgentMailboxDeliveryFilter,
  AgentMailboxSession,
} from "./agent-mailbox.js";
import { appendJsonl } from "./harness-os/runtime/jsonl-append-async.js";
import { withJsonlAppendBoundarySync } from "./harness-os/runtime/jsonl-append-boundary.js";
import { createId } from "./id.js";
import { ownField } from "./own-fields.js";

/**
 * Compact JSON on the primary file keeps small mailboxes (`<= 32` deliveries, no archive) directly
 * readable as a single JSON payload without a sidecar. Larger mailboxes append O(1) JSONL mutation
 * records to `<file>.wal.jsonl` and compact periodically into `<file>` (holding active deliveries plus
 * a compact archive index) while moving terminal deliveries to `<file>.archive.jsonl` so both `<file>`
 * and lock-held sync work stay bounded O(active + tail) regardless of total historical volume.
 */
const INLINE_JSON_DELIVERY_LIMIT = 32;
const WAL_COMPACT_MIN_ENTRIES = 128;
const WAL_COMPACT_ARCHIVE_MIN_ENTRIES = 64;
const ARCHIVE_BLOOM_BYTES = 4_096;
const ARCHIVE_BLOOM_HASHES = 7;
const SYNC_RACE_MAX_ATTEMPTS = 8;

class MailboxConcurrentCompactionError extends Error {
  constructor() {
    super("Mailbox compacted concurrently while reading.");
    this.name = "MailboxConcurrentCompactionError";
  }
}

export interface MailboxStatStamp {
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface MailboxArchiveBloom {
  readonly bits: string;
  readonly hashes: number;
  readonly count: number;
}

export interface MailboxSnapshotMetadata {
  readonly walEpoch?: string;
  readonly sessionMaxSeq?: Readonly<Record<string, number>>;
  readonly archivedDeliveryCount?: number;
  readonly archivedIdBloom?: MailboxArchiveBloom;
  readonly supersededIds?: readonly string[];
}

export interface MailboxFileState {
  readonly sessions: Map<string, AgentMailboxSession>;
  readonly deliveries: Map<string, AgentMailboxDelivery>;
  readonly sessionDeliveries: Map<string, Map<string, AgentMailboxDelivery>>;
  readonly sessionMaxSeq: Map<string, number>;
  readonly activeIds: Set<string>;
  readonly sessionActiveIds: Map<string, Set<string>>;
  readonly supersededIds: Set<string>;
  readonly walCorruptLines: string[];
  baseWalEpoch: string | undefined;
  activeWalEpoch: string | undefined;
  walEntryCount: number;
  walParsedOffset: number;
  walHasCorruptRecord: boolean;
  walHasTornTail: boolean;
  archivedDeliveryCount: number;
  archiveBloom: MailboxArchiveBloom | undefined;
  archiveBloomBytes: Uint8Array | undefined;
  baseStat: MailboxStatStamp | undefined;
  walStat: MailboxStatStamp | undefined;
  archiveStat: MailboxStatStamp | undefined;
  mutationVersion: number;
  writeInFlight: boolean;
}

export interface MailboxStoreSnapshotPayload {
  readonly version: 1;
  readonly walEpoch?: string;
  readonly sessions: readonly AgentMailboxSession[];
  readonly deliveries: readonly AgentMailboxDelivery[];
  readonly sessionMaxSeq?: Readonly<Record<string, number>>;
  readonly archivedDeliveryCount?: number;
  readonly archivedIdBloom?: MailboxArchiveBloom;
  readonly supersededIds?: readonly string[];
}

export type MailboxClaimAuthorizer = (
  session: AgentMailboxSession,
  recipientId: string | undefined,
  claimerId: string,
  caller: AgentReference | AgentEndpoint | undefined,
) => void;

export interface MailboxCodec {
  readonly isSession: (value: unknown) => value is AgentMailboxSession;
  readonly isDelivery: (value: unknown) => value is AgentMailboxDelivery;
  readonly normalizeSession: (input: AgentMailboxSession) => AgentMailboxSession;
  readonly normalizeDelivery: (input: AgentMailboxDelivery) => AgentMailboxDelivery;
  readonly assertSessionIdentity: (current: AgentMailboxSession, next: AgentMailboxSession) => void;
  readonly assertDeliveryIdentity: (
    current: AgentMailboxDelivery,
    next: AgentMailboxDelivery,
  ) => void;
  readonly sessionToJson: (session: AgentMailboxSession) => AgentMailboxSession;
  readonly deliveryToJson: (delivery: AgentMailboxDelivery) => AgentMailboxDelivery;
  readonly encodeSnapshot: (
    sessions: readonly AgentMailboxSession[],
    deliveries: readonly AgentMailboxDelivery[],
    metadata?: MailboxSnapshotMetadata,
  ) => MailboxStoreSnapshotPayload;
  readonly filterDeliveries: (
    deliveries: readonly AgentMailboxDelivery[],
    filter: AgentMailboxDeliveryFilter,
  ) => AgentMailboxDelivery[];
  readonly isClaimable: (delivery: AgentMailboxDelivery, now: string) => boolean;
  readonly claimDelivery: (
    delivery: AgentMailboxDelivery,
    claimer: AgentReference | AgentEndpoint,
    options: AgentMailboxClaimOptions,
  ) => AgentMailboxDelivery;
  readonly claimOptionsWithPolicy: (
    session: AgentMailboxSession | undefined,
    options: AgentMailboxClaimOptions,
  ) => AgentMailboxClaimOptions;
  readonly isAttemptsExhausted: (
    session: AgentMailboxSession | undefined,
    delivery: AgentMailboxDelivery,
  ) => boolean;
  readonly deadLetterDelivery: (
    delivery: AgentMailboxDelivery,
    maxDeliveryAttempts: number,
    now: string,
  ) => AgentMailboxDelivery;
}

export type MailboxSessionTouch = readonly [id: string, updatedAt: string];

export interface MailboxMutations {
  readonly sessions?: readonly AgentMailboxSession[];
  readonly sessionTouches?: readonly MailboxSessionTouch[];
  readonly deliveries?: readonly AgentMailboxDelivery[];
}

const stateCache = new Map<string, MailboxFileState>();

function createEmptyState(): MailboxFileState {
  return {
    sessions: new Map(),
    deliveries: new Map(),
    sessionDeliveries: new Map(),
    sessionMaxSeq: new Map(),
    activeIds: new Set(),
    sessionActiveIds: new Map(),
    supersededIds: new Set(),
    walCorruptLines: [],
    baseWalEpoch: undefined,
    activeWalEpoch: undefined,
    walEntryCount: 0,
    walParsedOffset: 0,
    walHasCorruptRecord: false,
    walHasTornTail: false,
    archivedDeliveryCount: 0,
    archiveBloom: undefined,
    archiveBloomBytes: undefined,
    baseStat: undefined,
    walStat: undefined,
    archiveStat: undefined,
    mutationVersion: 0,
    writeInFlight: false,
  };
}

function resetState(state: MailboxFileState): void {
  state.sessions.clear();
  state.deliveries.clear();
  state.sessionDeliveries.clear();
  state.sessionMaxSeq.clear();
  state.activeIds.clear();
  state.sessionActiveIds.clear();
  state.supersededIds.clear();
  state.walCorruptLines.length = 0;
  state.baseWalEpoch = undefined;
  state.activeWalEpoch = undefined;
  state.walEntryCount = 0;
  state.walParsedOffset = 0;
  state.walHasCorruptRecord = false;
  state.walHasTornTail = false;
  state.archivedDeliveryCount = 0;
  state.archiveBloom = undefined;
  state.archiveBloomBytes = undefined;
  state.baseStat = undefined;
  state.walStat = undefined;
  state.archiveStat = undefined;
}

export function getMailboxCacheState(filePath: string): MailboxFileState {
  const resolved = path.resolve(filePath);
  let state = stateCache.get(resolved);
  if (state === undefined) {
    state = createEmptyState();
    stateCache.set(resolved, state);
  }
  return state;
}

function walFilePath(resolvedPath: string): string {
  return `${resolvedPath}.wal.jsonl`;
}

function archiveFilePath(resolvedPath: string): string {
  return `${resolvedPath}.archive.jsonl`;
}

function quarantineFilePath(resolvedPath: string): string {
  return `${resolvedPath}.wal.quarantine.jsonl`;
}

export function isActiveDeliveryStatus(status: AgentMailboxDelivery["status"]): boolean {
  return status === "queued" || status === "claimed";
}

function hashId32(value: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  return hash >>> 0;
}

function addIdToBloom(bytes: Uint8Array, hashes: number, id: string): void {
  const bitMask = bytes.length * 8 - 1;
  const h1 = hashId32(id, 0x811c9dc5);
  const h2 = hashId32(id, 0x9e3779b1) | 1;
  for (let i = 0; i < hashes; i += 1) {
    const bit = ((h1 + Math.imul(i, h2)) >>> 0) & bitMask;
    bytes[bit >>> 3] = (bytes[bit >>> 3] ?? 0) | (1 << (bit & 7));
  }
}

function testBloomBytes(bytes: Uint8Array, hashes: number, id: string): boolean {
  const bitMask = bytes.length * 8 - 1;
  if (bitMask <= 0 || (bytes.length & (bytes.length - 1)) !== 0) {
    return true;
  }
  const h1 = hashId32(id, 0x811c9dc5);
  const h2 = hashId32(id, 0x9e3779b1) | 1;
  for (let i = 0; i < hashes; i += 1) {
    const bit = ((h1 + Math.imul(i, h2)) >>> 0) & bitMask;
    if (((bytes[bit >>> 3] ?? 0) & (1 << (bit & 7))) === 0) {
      return false;
    }
  }
  return true;
}

function parseBloomMeta(raw: unknown): MailboxArchiveBloom | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const bits = ownField(raw, "bits");
  const hashes = ownField(raw, "hashes");
  const count = ownField(raw, "count");
  if (
    typeof bits !== "string" ||
    bits.length === 0 ||
    typeof hashes !== "number" ||
    !Number.isInteger(hashes) ||
    hashes < 1 ||
    hashes > 16 ||
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 0
  ) {
    return undefined;
  }
  return { bits, hashes, count };
}

function ensureBloomBytes(state: MailboxFileState): Uint8Array | undefined {
  if (state.archiveBloomBytes !== undefined) {
    return state.archiveBloomBytes;
  }
  if (state.archiveBloom === undefined) {
    return undefined;
  }
  const decoded = Buffer.from(state.archiveBloom.bits, "base64");
  if (decoded.length === 0 || (decoded.length & (decoded.length - 1)) !== 0) {
    return undefined;
  }
  const copy = new Uint8Array(decoded.length);
  copy.set(decoded);
  state.archiveBloomBytes = copy;
  return copy;
}

function upsertSessionInState(state: MailboxFileState, session: AgentMailboxSession): void {
  state.sessions.set(session.id, session);
}

function recoverySupersededId(
  deliveries: ReadonlyMap<string, AgentMailboxDelivery>,
  delivery: AgentMailboxDelivery,
): string | undefined {
  const from = delivery.metadata !== undefined ? ownField(delivery.metadata, "recoveryRedeliveredFrom") : undefined;
  if (typeof from !== "string" || delivery.parentDeliveryId !== from) return undefined;
  const original = deliveries.get(from);
  if (
    original === undefined ||
    original.id === delivery.id ||
    delivery.sessionId !== original.sessionId ||
    delivery.message.from.id !== original.message.from.id ||
    delivery.message.to.id !== original.message.to.id
  ) {
    return undefined;
  }
  return from;
}

function upsertDeliveryInState(state: MailboxFileState, delivery: AgentMailboxDelivery): void {
  state.deliveries.set(delivery.id, delivery);
  let bySession = state.sessionDeliveries.get(delivery.sessionId);
  if (bySession === undefined) {
    bySession = new Map();
    state.sessionDeliveries.set(delivery.sessionId, bySession);
  }
  bySession.set(delivery.id, delivery);

  const prevSeq = state.sessionMaxSeq.get(delivery.sessionId) ?? 0;
  if (delivery.sequence > prevSeq) {
    state.sessionMaxSeq.set(delivery.sessionId, delivery.sequence);
  }

  let sessionActive = state.sessionActiveIds.get(delivery.sessionId);
  if (isActiveDeliveryStatus(delivery.status)) {
    state.activeIds.add(delivery.id);
    if (sessionActive === undefined) {
      sessionActive = new Set();
      state.sessionActiveIds.set(delivery.sessionId, sessionActive);
    }
    sessionActive.add(delivery.id);
  } else {
    state.activeIds.delete(delivery.id);
    sessionActive?.delete(delivery.id);
  }

  const supersededId = recoverySupersededId(state.deliveries, delivery);
  if (supersededId !== undefined) {
    state.supersededIds.add(supersededId);
  }
}

function isMissingError(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function isRetryableSyncError(error: unknown): boolean {
  return error instanceof MailboxConcurrentCompactionError || isMissingError(error);
}

async function statStamp(targetPath: string): Promise<MailboxStatStamp | undefined> {
  try {
    const st = await stat(targetPath, { bigint: true });
    return { ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
  } catch (error) {
    if (isMissingError(error)) return undefined;
    throw error;
  }
}

function sameStat(a: MailboxStatStamp | undefined, b: MailboxStatStamp | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function applyWalSession(
  state: MailboxFileState,
  rawSession: unknown,
  codec: MailboxCodec,
): boolean {
  if (!codec.isSession(rawSession)) return false;
  const session = codec.normalizeSession(rawSession);
  const current = state.sessions.get(session.id);
  if (current !== undefined) {
    codec.assertSessionIdentity(current, session);
  }
  upsertSessionInState(state, session);
  return true;
}

function applyWalDelivery(
  state: MailboxFileState,
  rawDelivery: unknown,
  codec: MailboxCodec,
): boolean {
  if (!codec.isDelivery(rawDelivery)) return false;
  const current = state.deliveries.get(rawDelivery.id);
  if (current !== undefined) {
    codec.assertDeliveryIdentity(current, rawDelivery);
  }
  upsertDeliveryInState(state, rawDelivery);
  return true;
}

function applyWalLine(state: MailboxFileState, line: string, codec: MailboxCodec): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return false;
  }
  if (!isPlainRecord(parsed)) return false;
  const kind = ownField(parsed, "kind");
  const epoch = ownField(parsed, "epoch");
  if (typeof epoch !== "string") return false;
  if (kind !== "mutation" && kind !== "session" && kind !== "delivery") {
    return false;
  }
  if (state.baseWalEpoch !== undefined && epoch === state.baseWalEpoch) {
    return true;
  }
  state.activeWalEpoch = epoch;
  state.walEntryCount += 1;

  if (kind === "mutation") {
    const rawSessions = ownField(parsed, "sessions");
    const rawTouches = ownField(parsed, "touches");
    const rawDeliveries = ownField(parsed, "deliveries");
    if (Array.isArray(rawSessions)) {
      for (const s of rawSessions) {
        if (!applyWalSession(state, s, codec)) return false;
      }
    }
    if (Array.isArray(rawTouches)) {
      for (const touch of rawTouches) {
        if (
          !Array.isArray(touch) ||
          touch.length !== 2 ||
          typeof touch[0] !== "string" ||
          typeof touch[1] !== "string"
        ) {
          return false;
        }
        const current = state.sessions.get(touch[0]);
        if (current === undefined) return false;
        upsertSessionInState(state, { ...current, updatedAt: touch[1] });
      }
    }
    if (Array.isArray(rawDeliveries)) {
      for (const d of rawDeliveries) {
        if (!applyWalDelivery(state, d, codec)) return false;
      }
    }
    return true;
  }
  if (kind === "session") {
    return applyWalSession(state, ownField(parsed, "session"), codec);
  }
  return applyWalDelivery(state, ownField(parsed, "delivery"), codec);
}

async function readWalBytes(walPath: string, offset: number, totalSize: number): Promise<Buffer> {
  const len = totalSize - offset;
  if (len <= 0) return Buffer.alloc(0);
  const fh = await open(walPath, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    let readTotal = 0;
    while (readTotal < len) {
      const { bytesRead } = await fh.read(buf, readTotal, len - readTotal, offset + readTotal);
      if (bytesRead === 0) break;
      readTotal += bytesRead;
    }
    return buf.subarray(0, readTotal);
  } finally {
    await fh.close();
  }
}

function applyTailBuffer(state: MailboxFileState, tail: Buffer, codec: MailboxCodec): void {
  if (tail.length === 0) return;
  const lastNl = tail.lastIndexOf(0x0a);
  if (lastNl >= 0) {
    const text = tail.subarray(0, lastNl + 1).toString("utf8");
    for (const line of text.split("\n")) {
      if (!applyWalLine(state, line, codec)) {
        state.walHasCorruptRecord = true;
        if (line.trim().length > 0) {
          state.walCorruptLines.push(line);
        }
      }
    }
    state.walParsedOffset += lastNl + 1;
    state.walHasTornTail = lastNl + 1 < tail.length;
  } else {
    state.walHasTornTail = true;
  }
}

async function loadIntoState(
  state: MailboxFileState,
  resolvedPath: string,
  walPath: string,
  baseSt: MailboxStatStamp | undefined,
  walSt: MailboxStatStamp | undefined,
  archiveSt: MailboxStatStamp | undefined,
  codec: MailboxCodec,
  verifyBaseStability: boolean,
): Promise<void> {
  resetState(state);
  try {
    if (baseSt !== undefined) {
      let rawText: string;
      try {
        rawText = await readFile(resolvedPath, "utf8");
      } catch (error) {
        if (isMissingError(error)) {
          throw new MailboxConcurrentCompactionError();
        }
        throw error;
      }
      if (verifyBaseStability) {
        const afterBaseRead = await statStamp(resolvedPath);
        if (!sameStat(baseSt, afterBaseRead)) {
          throw new MailboxConcurrentCompactionError();
        }
      }
      const trimmed = rawText.trim();
      if (trimmed.length > 0) {
        const raw = JSON.parse(rawText) as unknown;
        if (isPlainRecord(raw)) {
          const walEpoch = ownField(raw, "walEpoch");
          state.baseWalEpoch = typeof walEpoch === "string" ? walEpoch : undefined;

          const rawMaxSeq = ownField(raw, "sessionMaxSeq");
          if (isPlainRecord(rawMaxSeq)) {
            for (const [sessionId, seqValue] of Object.entries(rawMaxSeq)) {
              if (typeof seqValue === "number" && Number.isFinite(seqValue) && seqValue >= 0) {
                state.sessionMaxSeq.set(sessionId, seqValue);
              }
            }
          }

          const rawArchivedCount = ownField(raw, "archivedDeliveryCount");
          if (
            typeof rawArchivedCount === "number" &&
            Number.isInteger(rawArchivedCount) &&
            rawArchivedCount >= 0
          ) {
            state.archivedDeliveryCount = rawArchivedCount;
          }

          const bloomMeta = parseBloomMeta(ownField(raw, "archivedIdBloom"));
          if (bloomMeta !== undefined) {
            state.archiveBloom = bloomMeta;
            state.archiveBloomBytes = undefined;
          }

          const rawSuperseded = ownField(raw, "supersededIds");
          if (Array.isArray(rawSuperseded)) {
            for (const item of rawSuperseded) {
              if (typeof item === "string" && item.length > 0) {
                state.supersededIds.add(item);
              }
            }
          }

          const sessionsRaw = ownField(raw, "sessions");
          const deliveriesRaw = ownField(raw, "deliveries");
          const sessions = Array.isArray(sessionsRaw) ? sessionsRaw : [];
          const deliveries = Array.isArray(deliveriesRaw) ? deliveriesRaw : [];
          for (const item of sessions) {
            if (!codec.isSession(item)) continue;
            const session = codec.normalizeSession(item);
            const current = state.sessions.get(session.id);
            if (current !== undefined) {
              codec.assertSessionIdentity(current, session);
              continue;
            }
            upsertSessionInState(state, session);
          }
          for (const item of deliveries) {
            if (!codec.isDelivery(item)) continue;
            const current = state.deliveries.get(item.id);
            if (current !== undefined) {
              codec.assertDeliveryIdentity(current, item);
              continue;
            }
            upsertDeliveryInState(state, item);
          }
        }
      }
      state.baseStat = baseSt;
    }

    state.archiveStat = archiveSt;

    if (baseSt !== undefined && walSt !== undefined && Number(walSt.size) > 0) {
      let bytes: Buffer;
      try {
        bytes = await readWalBytes(walPath, 0, Number(walSt.size));
      } catch (error) {
        if (isMissingError(error)) {
          throw new MailboxConcurrentCompactionError();
        }
        throw error;
      }
      if (verifyBaseStability) {
        const afterWalReadBase = await statStamp(resolvedPath);
        if (!sameStat(baseSt, afterWalReadBase)) {
          throw new MailboxConcurrentCompactionError();
        }
      }
      applyTailBuffer(state, bytes, codec);
      state.walStat = walSt;
    } else if (walSt !== undefined) {
      state.walStat = walSt;
    }
  } catch (error) {
    resetState(state);
    throw error;
  }
}

function canTailAppend(
  state: MailboxFileState,
  baseSt: MailboxStatStamp | undefined,
  walSt: MailboxStatStamp | undefined,
): walSt is MailboxStatStamp {
  if (baseSt === undefined || !sameStat(baseSt, state.baseStat) || walSt === undefined) {
    return false;
  }
  if (state.walStat === undefined) {
    return state.walParsedOffset === 0;
  }
  return walSt.ino === state.walStat.ino && Number(walSt.size) >= state.walParsedOffset;
}

export async function syncMailboxForWrite(
  filePath: string,
  codec: MailboxCodec,
): Promise<MailboxFileState> {
  const resolvedPath = path.resolve(filePath);
  const walPath = walFilePath(resolvedPath);
  const archivePath = archiveFilePath(resolvedPath);
  const state = getMailboxCacheState(resolvedPath);
  const [baseSt, walSt, archiveSt] = await Promise.all([
    statStamp(resolvedPath),
    statStamp(walPath),
    statStamp(archivePath),
  ]);

  if (
    sameStat(baseSt, state.baseStat) &&
    sameStat(walSt, state.walStat) &&
    sameStat(archiveSt, state.archiveStat)
  ) {
    return state;
  }

  if (canTailAppend(state, baseSt, walSt)) {
    const tail = await readWalBytes(walPath, state.walParsedOffset, Number(walSt.size));
    applyTailBuffer(state, tail, codec);
    state.walStat = walSt;
    state.archiveStat = archiveSt;
    state.mutationVersion += 1;
    return state;
  }

  await loadIntoState(state, resolvedPath, walPath, baseSt, walSt, archiveSt, codec, false);
  state.mutationVersion += 1;
  return state;
}

async function syncStateRaceSafe(
  resolvedPath: string,
  state: MailboxFileState,
  codec: MailboxCodec,
  returnIsolatedFallback: boolean,
): Promise<MailboxFileState | undefined> {
  const walPath = walFilePath(resolvedPath);
  const archivePath = archiveFilePath(resolvedPath);

  for (let attempt = 0; attempt < SYNC_RACE_MAX_ATTEMPTS; attempt += 1) {
    const startVer = state.mutationVersion;
    const [baseSt, walSt, archiveSt] = await Promise.all([
      statStamp(resolvedPath),
      statStamp(walPath),
      statStamp(archivePath),
    ]);

    if (
      sameStat(baseSt, state.baseStat) &&
      sameStat(walSt, state.walStat) &&
      sameStat(archiveSt, state.archiveStat)
    ) {
      return state;
    }

    try {
      if (!state.writeInFlight && state.mutationVersion === startVer) {
        if (canTailAppend(state, baseSt, walSt)) {
          const tail = await readWalBytes(walPath, state.walParsedOffset, Number(walSt.size));
          const afterBase = await statStamp(resolvedPath);
          if (!sameStat(baseSt, afterBase)) {
            throw new MailboxConcurrentCompactionError();
          }
          if (
            !state.writeInFlight &&
            state.mutationVersion === startVer &&
            sameStat(baseSt, state.baseStat)
          ) {
            applyTailBuffer(state, tail, codec);
            state.walStat = walSt;
            state.archiveStat = archiveSt;
            state.mutationVersion += 1;
            return state;
          }
        }

        if (
          !state.writeInFlight &&
          sameStat(baseSt, state.baseStat) &&
          sameStat(walSt, state.walStat) &&
          sameStat(archiveSt, state.archiveStat)
        ) {
          return state;
        }

        const scratch = createEmptyState();
        await loadIntoState(scratch, resolvedPath, walPath, baseSt, walSt, archiveSt, codec, true);
        if (!state.writeInFlight && state.mutationVersion === startVer) {
          copyStateInto(scratch, state);
          state.mutationVersion += 1;
          return state;
        }
        if (returnIsolatedFallback) {
          return scratch;
        }
        return undefined;
      }

      if (
        !state.writeInFlight &&
        sameStat(baseSt, state.baseStat) &&
        sameStat(walSt, state.walStat) &&
        sameStat(archiveSt, state.archiveStat)
      ) {
        return state;
      }

      if (!returnIsolatedFallback) {
        return undefined;
      }

      const isolated = createEmptyState();
      await loadIntoState(isolated, resolvedPath, walPath, baseSt, walSt, archiveSt, codec, true);
      return isolated;
    } catch (error) {
      if (!isRetryableSyncError(error) || attempt + 1 >= SYNC_RACE_MAX_ATTEMPTS) {
        throw error;
      }
      if (attempt > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      }
    }
  }
  return returnIsolatedFallback ? state : undefined;
}

/**
 * Performs initial base + WAL synchronization before acquiring `<file>.lock`, so cold CLI
 * processes finish full parses without holding the lock and only parse `O(tail)` bytes inside
 * `syncMailboxForWrite`.
 */
export async function syncMailboxPreLock(filePath: string, codec: MailboxCodec): Promise<void> {
  const resolvedPath = path.resolve(filePath);
  const state = getMailboxCacheState(resolvedPath);
  if (state.writeInFlight) return;
  await syncStateRaceSafe(resolvedPath, state, codec, false);
}

export async function syncMailboxForRead(
  filePath: string,
  codec: MailboxCodec,
): Promise<MailboxFileState> {
  const resolvedPath = path.resolve(filePath);
  const state = getMailboxCacheState(resolvedPath);
  return (await syncStateRaceSafe(resolvedPath, state, codec, true)) ?? state;
}

function copyStateInto(src: MailboxFileState, dst: MailboxFileState): void {
  dst.sessions.clear();
  for (const [k, v] of src.sessions) dst.sessions.set(k, v);
  dst.deliveries.clear();
  for (const [k, v] of src.deliveries) dst.deliveries.set(k, v);
  dst.sessionDeliveries.clear();
  for (const [k, v] of src.sessionDeliveries) dst.sessionDeliveries.set(k, v);
  dst.sessionMaxSeq.clear();
  for (const [k, v] of src.sessionMaxSeq) dst.sessionMaxSeq.set(k, v);
  dst.activeIds.clear();
  for (const k of src.activeIds) dst.activeIds.add(k);
  dst.sessionActiveIds.clear();
  for (const [k, v] of src.sessionActiveIds) dst.sessionActiveIds.set(k, v);
  dst.supersededIds.clear();
  for (const k of src.supersededIds) dst.supersededIds.add(k);
  dst.walCorruptLines.length = 0;
  for (const line of src.walCorruptLines) dst.walCorruptLines.push(line);
  dst.baseWalEpoch = src.baseWalEpoch;
  dst.activeWalEpoch = src.activeWalEpoch;
  dst.walEntryCount = src.walEntryCount;
  dst.walParsedOffset = src.walParsedOffset;
  dst.walHasCorruptRecord = src.walHasCorruptRecord;
  dst.walHasTornTail = src.walHasTornTail;
  dst.archivedDeliveryCount = src.archivedDeliveryCount;
  dst.archiveBloom = src.archiveBloom;
  dst.archiveBloomBytes =
    src.archiveBloomBytes !== undefined ? new Uint8Array(src.archiveBloomBytes) : undefined;
  dst.baseStat = src.baseStat;
  dst.walStat = src.walStat;
  dst.archiveStat = src.archiveStat;
}

async function writeBaseJsonAtomic(
  resolvedPath: string,
  sessions: Iterable<AgentMailboxSession>,
  deliveries: Iterable<AgentMailboxDelivery>,
  metadata: MailboxSnapshotMetadata | undefined,
  codec: MailboxCodec,
): Promise<MailboxStatStamp | undefined> {
  await mkdir(path.dirname(resolvedPath), { recursive: true });
  const tmpPath = `${resolvedPath}.${process.pid}.${createId("agent_mailbox_store_tmp")}.tmp`;
  const payload = codec.encodeSnapshot(Array.from(sessions), Array.from(deliveries), metadata);
  await writeFile(tmpPath, `${JSON.stringify(payload)}\n`, "utf8");
  await rename(tmpPath, resolvedPath);
  return statStamp(resolvedPath);
}

function mergeSessionsForSnapshot(
  state: MailboxFileState,
  mutatedSessions: readonly AgentMailboxSession[],
  sessionTouches: readonly MailboxSessionTouch[],
): Map<string, AgentMailboxSession> {
  const merged = new Map(state.sessions);
  for (const s of mutatedSessions) merged.set(s.id, s);
  for (const [id, updatedAt] of sessionTouches) {
    const current = merged.get(id);
    if (current !== undefined) merged.set(id, { ...current, updatedAt });
  }
  return merged;
}

function applyMutationsToState(
  state: MailboxFileState,
  mutatedSessions: readonly AgentMailboxSession[],
  sessionTouches: readonly MailboxSessionTouch[],
  mutatedDeliveries: readonly AgentMailboxDelivery[],
): void {
  for (const s of mutatedSessions) upsertSessionInState(state, s);
  for (const [id, updatedAt] of sessionTouches) {
    const current = state.sessions.get(id);
    if (current !== undefined) upsertSessionInState(state, { ...current, updatedAt });
  }
  for (const d of mutatedDeliveries) upsertDeliveryInState(state, d);
}

function replaceActiveDeliveriesInState(
  state: MailboxFileState,
  activeDeliveries: readonly AgentMailboxDelivery[],
  nextSessionMaxSeq: ReadonlyMap<string, number>,
  nextSupersededActiveIds: ReadonlySet<string>,
): void {
  state.deliveries.clear();
  state.sessionDeliveries.clear();
  state.sessionMaxSeq.clear();
  state.activeIds.clear();
  state.sessionActiveIds.clear();
  state.supersededIds.clear();
  for (const [sessionId, seq] of nextSessionMaxSeq) {
    state.sessionMaxSeq.set(sessionId, seq);
  }
  for (const id of nextSupersededActiveIds) {
    state.supersededIds.add(id);
  }
  for (const delivery of activeDeliveries) {
    upsertDeliveryInState(state, delivery);
  }
}

async function seedBloomBytesFromArchive(
  archivePath: string,
  state: MailboxFileState,
): Promise<{ readonly bytes: Uint8Array; readonly count: number }> {
  const bytes = new Uint8Array(ARCHIVE_BLOOM_BYTES);
  let count = 0;
  try {
    const rawText = await readFile(archivePath, "utf8");
    const seen = new Set<string>();
    for (const line of rawText.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!isPlainRecord(parsed)) continue;
        const id = ownField(parsed, "id");
        if (typeof id === "string" && id.length > 0 && !seen.has(id)) {
          seen.add(id);
          addIdToBloom(bytes, ARCHIVE_BLOOM_HASHES, id);
          count += 1;
        }
      } catch {
        // Skip corrupt lines while indexing valid archived delivery IDs.
      }
    }
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
  return {
    bytes,
    count: Math.max(state.archivedDeliveryCount, count),
  };
}

async function appendJsonlLines(targetPath: string, records: readonly unknown[]): Promise<void> {
  if (records.length === 0) return;
  const payload = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const data = withJsonlAppendBoundarySync(targetPath, Buffer.from(payload, "utf8"));
  await appendFile(targetPath, data, { mode: 0o666 });
}

async function quarantineCorruptWalTail(
  resolvedPath: string,
  walPath: string,
  state: MailboxFileState,
): Promise<void> {
  const nowIso = new Date().toISOString();
  const entries: Record<string, unknown>[] = [];
  for (const rawLine of state.walCorruptLines) {
    entries.push({
      quarantinedAt: nowIso,
      baseWalEpoch: state.baseWalEpoch ?? null,
      activeWalEpoch: state.activeWalEpoch ?? null,
      reason: "corrupt_record",
      rawLine,
      rawBase64: Buffer.from(rawLine, "utf8").toString("base64"),
    });
  }
  const currentWalSt = await statStamp(walPath);
  if (currentWalSt !== undefined && Number(currentWalSt.size) > state.walParsedOffset) {
    const tornBytes = await readWalBytes(walPath, state.walParsedOffset, Number(currentWalSt.size));
    if (tornBytes.length > 0) {
      entries.push({
        quarantinedAt: nowIso,
        baseWalEpoch: state.baseWalEpoch ?? null,
        activeWalEpoch: state.activeWalEpoch ?? null,
        reason: "torn_tail",
        byteOffset: state.walParsedOffset,
        byteLength: tornBytes.length,
        rawLine: tornBytes.toString("utf8"),
        rawBase64: tornBytes.toString("base64"),
      });
    }
  }
  if (entries.length > 0) {
    await mkdir(path.dirname(resolvedPath), { recursive: true });
    await appendJsonlLines(quarantineFilePath(resolvedPath), entries);
  }
}

export async function persistMailboxMutations(
  filePath: string,
  state: MailboxFileState,
  mutations: MailboxMutations,
  codec: MailboxCodec,
): Promise<void> {
  const resolvedPath = path.resolve(filePath);
  const walPath = walFilePath(resolvedPath);
  const archivePath = archiveFilePath(resolvedPath);
  const mutatedSessions = mutations.sessions ?? [];
  const sessionTouches = mutations.sessionTouches ?? [];
  const mutatedDeliveries = mutations.deliveries ?? [];

  let projectedDeliveries = state.deliveries.size;
  let projectedActive = state.activeIds.size;
  let projectedTerminal = state.deliveries.size - state.activeIds.size;
  for (const d of mutatedDeliveries) {
    const existing = state.deliveries.get(d.id);
    const nextActive = isActiveDeliveryStatus(d.status);
    if (existing === undefined) {
      projectedDeliveries += 1;
      if (nextActive) projectedActive += 1;
      else projectedTerminal += 1;
    } else {
      const prevActive = isActiveDeliveryStatus(existing.status);
      if (prevActive !== nextActive) {
        if (nextActive) {
          projectedActive += 1;
          projectedTerminal -= 1;
        } else {
          projectedActive -= 1;
          projectedTerminal += 1;
        }
      }
    }
  }

  try {
    // Clean up an orphaned WAL whose records were already compacted into baseWalEpoch before a crash removed the sidecar.
    if (
      state.walStat !== undefined &&
      !state.walHasTornTail &&
      !state.walHasCorruptRecord &&
      state.walEntryCount === 0 &&
      state.activeWalEpoch === undefined
    ) {
      await rm(walPath, { force: true });
      state.walStat = undefined;
      state.walParsedOffset = 0;
    }

    const hasArchive = state.archivedDeliveryCount > 0 || state.archiveStat !== undefined;
    const useInlineBase =
      !hasArchive &&
      projectedDeliveries <= INLINE_JSON_DELIVERY_LIMIT &&
      state.walStat === undefined &&
      !state.walHasTornTail &&
      !state.walHasCorruptRecord;
    if (useInlineBase) {
      const mergedSessions = mergeSessionsForSnapshot(state, mutatedSessions, sessionTouches);
      const mergedDeliveries = new Map(state.deliveries);
      for (const d of mutatedDeliveries) mergedDeliveries.set(d.id, d);
      const nextBaseStat = await writeBaseJsonAtomic(
        resolvedPath,
        mergedSessions.values(),
        mergedDeliveries.values(),
        undefined,
        codec,
      );
      applyMutationsToState(state, mutatedSessions, sessionTouches, mutatedDeliveries);
      state.baseWalEpoch = undefined;
      state.baseStat = nextBaseStat;
      state.mutationVersion += 1;
      return;
    }

    const compactThreshold = Math.max(WAL_COMPACT_MIN_ENTRIES, projectedActive * 2);
    const shouldCompact =
      state.walHasCorruptRecord ||
      state.walHasTornTail ||
      state.walEntryCount >= compactThreshold ||
      (state.walEntryCount >= WAL_COMPACT_MIN_ENTRIES &&
        projectedTerminal >= WAL_COMPACT_ARCHIVE_MIN_ENTRIES);
    if (shouldCompact) {
      const mergedSessions = mergeSessionsForSnapshot(state, mutatedSessions, sessionTouches);
      const mergedDeliveries = new Map(state.deliveries);
      for (const d of mutatedDeliveries) mergedDeliveries.set(d.id, d);

      const nextSessionMaxSeq = new Map(state.sessionMaxSeq);
      const activeDeliveries: AgentMailboxDelivery[] = [];
      const activeIdSet = new Set<string>();
      const terminalDeliveries: AgentMailboxDelivery[] = [];
      const allSuperseded = new Set(state.supersededIds);

      for (const delivery of mergedDeliveries.values()) {
        const prevSeq = nextSessionMaxSeq.get(delivery.sessionId) ?? 0;
        if (delivery.sequence > prevSeq) {
          nextSessionMaxSeq.set(delivery.sessionId, delivery.sequence);
        }
        const supersededId = recoverySupersededId(mergedDeliveries, delivery);
        if (supersededId !== undefined) {
          allSuperseded.add(supersededId);
        }
        if (isActiveDeliveryStatus(delivery.status)) {
          activeDeliveries.push(delivery);
          activeIdSet.add(delivery.id);
        } else {
          terminalDeliveries.push(delivery);
        }
      }

      const nextSupersededActiveSet = new Set<string>();
      for (const supersededId of allSuperseded) {
        if (activeIdSet.has(supersededId)) {
          nextSupersededActiveSet.add(supersededId);
        }
      }
      const nextSupersededActiveIds = Array.from(nextSupersededActiveSet).sort();

      let nextArchivedCount = state.archivedDeliveryCount;
      let nextBloom = state.archiveBloom;
      let nextBloomBytes = ensureBloomBytes(state);
      let nextArchiveStat = state.archiveStat;

      await mkdir(path.dirname(resolvedPath), { recursive: true });

      if (terminalDeliveries.length > 0) {
        terminalDeliveries.sort(compareDeliveryOrder);
        if (nextBloomBytes === undefined) {
          if (hasArchive) {
            const seeded = await seedBloomBytesFromArchive(archivePath, state);
            nextBloomBytes = seeded.bytes;
            nextArchivedCount = seeded.count;
          } else {
            nextBloomBytes = new Uint8Array(ARCHIVE_BLOOM_BYTES);
          }
        }
        for (const delivery of terminalDeliveries) {
          addIdToBloom(nextBloomBytes, ARCHIVE_BLOOM_HASHES, delivery.id);
        }
        nextArchivedCount += terminalDeliveries.length;
        nextBloom = {
          bits: Buffer.from(nextBloomBytes).toString("base64"),
          hashes: ARCHIVE_BLOOM_HASHES,
          count: nextArchivedCount,
        };
        await appendJsonlLines(archivePath, terminalDeliveries.map(codec.deliveryToJson));
        nextArchiveStat = await statStamp(archivePath);
      }

      if (state.walHasCorruptRecord || state.walHasTornTail) {
        await quarantineCorruptWalTail(resolvedPath, walPath, state);
      }

      const compactedEpoch = state.activeWalEpoch ?? randomUUID();
      const snapshotMeta: MailboxSnapshotMetadata = {
        walEpoch: compactedEpoch,
        sessionMaxSeq: Object.fromEntries(nextSessionMaxSeq),
        archivedDeliveryCount: nextArchivedCount,
        ...(nextBloom !== undefined ? { archivedIdBloom: nextBloom } : {}),
        ...(nextSupersededActiveIds.length > 0 ? { supersededIds: nextSupersededActiveIds } : {}),
      };
      const nextBaseStat = await writeBaseJsonAtomic(
        resolvedPath,
        mergedSessions.values(),
        activeDeliveries,
        snapshotMeta,
        codec,
      );
      await rm(walPath, { force: true });

      for (const s of mergedSessions.values()) {
        upsertSessionInState(state, s);
      }
      replaceActiveDeliveriesInState(
        state,
        activeDeliveries,
        nextSessionMaxSeq,
        nextSupersededActiveSet,
      );
      state.baseWalEpoch = compactedEpoch;
      state.baseStat = nextBaseStat;
      state.archiveStat = nextArchiveStat;
      state.archivedDeliveryCount = nextArchivedCount;
      state.archiveBloom = nextBloom;
      state.archiveBloomBytes = nextBloomBytes;
      state.activeWalEpoch = undefined;
      state.walEntryCount = 0;
      state.walParsedOffset = 0;
      state.walHasCorruptRecord = false;
      state.walHasTornTail = false;
      state.walCorruptLines.length = 0;
      state.walStat = undefined;
      state.mutationVersion += 1;
      return;
    }

    if (state.baseStat === undefined) {
      const nextBaseStat = await writeBaseJsonAtomic(resolvedPath, [], [], undefined, codec);
      state.baseWalEpoch = undefined;
      state.baseStat = nextBaseStat;
    } else {
      await mkdir(path.dirname(resolvedPath), { recursive: true });
    }

    const epoch =
      state.activeWalEpoch !== undefined && state.activeWalEpoch !== state.baseWalEpoch
        ? state.activeWalEpoch
        : randomUUID();
    await appendJsonl(walPath, {
      kind: "mutation",
      epoch,
      ...(mutatedSessions.length > 0 ? { sessions: mutatedSessions.map(codec.sessionToJson) } : {}),
      ...(sessionTouches.length > 0 ? { touches: sessionTouches } : {}),
      ...(mutatedDeliveries.length > 0
        ? { deliveries: mutatedDeliveries.map(codec.deliveryToJson) }
        : {}),
    });

    applyMutationsToState(state, mutatedSessions, sessionTouches, mutatedDeliveries);
    state.activeWalEpoch = epoch;
    state.walEntryCount += 1;
    const walSt = await statStamp(walPath);
    state.walStat = walSt;
    state.walParsedOffset = Number(walSt?.size ?? state.walParsedOffset);
    state.mutationVersion += 1;
  } catch (error) {
    state.baseStat = undefined;
    state.walStat = undefined;
    state.archiveStat = undefined;
    throw error;
  }
}

export function hasArchiveData(state: MailboxFileState): boolean {
  return state.archivedDeliveryCount > 0 || state.archiveStat !== undefined;
}

export function mayContainArchivedDelivery(state: MailboxFileState, deliveryId: string): boolean {
  if (!hasArchiveData(state)) return false;
  const bloomBytes = ensureBloomBytes(state);
  if (bloomBytes !== undefined && state.archiveBloom !== undefined) {
    return testBloomBytes(bloomBytes, state.archiveBloom.hashes, deliveryId);
  }
  return true;
}

export function shouldConsultArchiveForFilter(
  state: MailboxFileState,
  filter?: AgentMailboxDeliveryFilter,
): boolean {
  if (!hasArchiveData(state)) return false;
  if (filter === undefined) return true;
  if (ownField(filter, "availableOnly") === true) return false;
  const statusSingle = ownField(filter, "status");
  const statusList = ownField(filter, "statuses");
  const statuses: AgentMailboxDelivery["status"][] = [];
  if (statusList !== undefined) {
    for (const item of statusList) statuses.push(item);
  }
  if (statusSingle !== undefined) {
    statuses.push(statusSingle);
  }
  if (statuses.length > 0 && statuses.every(isActiveDeliveryStatus)) {
    return false;
  }
  return true;
}

export async function findArchivedDeliveryInStore(
  filePath: string,
  deliveryId: string,
  codec: MailboxCodec,
): Promise<AgentMailboxDelivery | undefined> {
  const archivePath = archiveFilePath(path.resolve(filePath));
  let rawText: string;
  try {
    rawText = await readFile(archivePath, "utf8");
  } catch (error) {
    if (isMissingError(error)) return undefined;
    throw error;
  }
  const lines = rawText.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index]!.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed) || ownField(parsed, "id") !== deliveryId) continue;
    if (!codec.isDelivery(parsed)) continue;
    return codec.normalizeDelivery(parsed);
  }
  return undefined;
}

export async function readArchivedDeliveriesForStore(
  filePath: string,
  codec: MailboxCodec,
  sessionId?: string,
): Promise<AgentMailboxDelivery[]> {
  const archivePath = archiveFilePath(path.resolve(filePath));
  let rawText: string;
  try {
    rawText = await readFile(archivePath, "utf8");
  } catch (error) {
    if (isMissingError(error)) return [];
    throw error;
  }
  const byId = new Map<string, AgentMailboxDelivery>();
  for (const line of rawText.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      continue;
    }
    if (!codec.isDelivery(parsed)) continue;
    if (sessionId !== undefined && parsed.sessionId !== sessionId) continue;
    byId.set(parsed.id, parsed);
  }
  return Array.from(byId.values());
}

export function sessionDeliveriesFromState(
  state: MailboxFileState,
  sessionId: string,
): AgentMailboxDelivery[] {
  const bySession = state.sessionDeliveries.get(sessionId);
  return bySession === undefined ? [] : Array.from(bySession.values());
}

export function sessionActiveDeliveriesFromState(
  state: MailboxFileState,
  sessionId: string,
): AgentMailboxDelivery[] {
  const activeSet = state.sessionActiveIds.get(sessionId);
  if (activeSet === undefined || activeSet.size === 0) return [];
  const out: AgentMailboxDelivery[] = [];
  for (const id of activeSet) {
    const delivery = state.deliveries.get(id);
    if (delivery !== undefined) out.push(delivery);
  }
  return out;
}

function compareDeliveryOrder(left: AgentMailboxDelivery, right: AgentMailboxDelivery): number {
  if (left.sessionId !== right.sessionId) return left.sessionId.localeCompare(right.sessionId);
  if (left.sequence !== right.sequence) return left.sequence - right.sequence;
  if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt);
  return left.id.localeCompare(right.id);
}

export function claimNextFromMailboxState(
  state: MailboxFileState,
  filter: AgentMailboxDeliveryFilter,
  claimer: AgentReference | AgentEndpoint,
  options: AgentMailboxClaimOptions,
  codec: MailboxCodec,
  authorizeClaim: MailboxClaimAuthorizer,
): {
  readonly claimed: AgentMailboxDelivery | undefined;
  readonly changed: readonly AgentMailboxDelivery[];
} {
  const sessionIdFilter = ownField(filter, "sessionId");
  const activePoolIds =
    sessionIdFilter !== undefined ? state.sessionActiveIds.get(sessionIdFilter) : state.activeIds;
  if (activePoolIds === undefined || activePoolIds.size === 0) {
    return { claimed: undefined, changed: [] };
  }

  const now = ownField(options, "now") ?? new Date().toISOString();
  const statusSingle = ownField(filter, "status");
  const statusList = ownField(filter, "statuses");
  const fromIdFilter = ownField(filter, "fromId");
  const toIdFilter = ownField(filter, "toId");
  const participantIdFilter = ownField(filter, "participantId");
  const claimedByIdFilter = ownField(filter, "claimedById");
  const intentFilter = ownField(filter, "intent");
  const taskIdFilter = ownField(filter, "taskId");
  const conversationIdFilter = ownField(filter, "conversationId");
  const threadIdFilter = ownField(filter, "threadId");
  const limitFilter = ownField(filter, "limit");

  const activeItems: AgentMailboxDelivery[] = [];
  let best: AgentMailboxDelivery | undefined;

  for (const id of activePoolIds) {
    if (state.supersededIds.has(id)) continue;
    const delivery = state.deliveries.get(id);
    if (delivery === undefined) continue;
    if (sessionIdFilter !== undefined && delivery.sessionId !== sessionIdFilter) continue;
    if (fromIdFilter !== undefined && delivery.message.from.id !== fromIdFilter) continue;
    if (toIdFilter !== undefined && delivery.message.to.id !== toIdFilter) continue;
    if (
      participantIdFilter !== undefined &&
      delivery.message.from.id !== participantIdFilter &&
      delivery.message.to.id !== participantIdFilter
    ) {
      continue;
    }
    if (claimedByIdFilter !== undefined && delivery.claimedBy?.id !== claimedByIdFilter) continue;
    if (intentFilter !== undefined && delivery.message.intent !== intentFilter) continue;
    if (taskIdFilter !== undefined && delivery.message.taskId !== taskIdFilter) continue;
    if (
      conversationIdFilter !== undefined &&
      delivery.message.conversationId !== conversationIdFilter
    )
      continue;
    if (threadIdFilter !== undefined && delivery.threadId !== threadIdFilter) continue;
    if (statusSingle !== undefined && statusList === undefined && delivery.status !== statusSingle)
      continue;
    if (!codec.isClaimable(delivery, now)) continue;
    activeItems.push(delivery);
    if (
      statusList === undefined &&
      limitFilter === undefined &&
      (best === undefined || compareDeliveryOrder(delivery, best) < 0)
    ) {
      best = delivery;
    }
  }

  if (activeItems.length === 0) {
    return { claimed: undefined, changed: [] };
  }

  // Fast path: avoid O(N log N) sorting and filter copies when the earliest matching delivery can be claimed directly.
  if (best !== undefined && limitFilter === undefined && statusList === undefined) {
    const bestSession = state.sessions.get(best.sessionId);
    if (bestSession !== undefined) {
      authorizeClaim(bestSession, best.message.to.id, claimer.id, options.caller);
    }
    if (!codec.isAttemptsExhausted(bestSession, best)) {
      const claimed = codec.claimDelivery(
        best,
        claimer,
        codec.claimOptionsWithPolicy(bestSession, { ...options, now }),
      );
      return { claimed, changed: [claimed] };
    }
  }

  const candidates = codec.filterDeliveries(activeItems, { ...filter, now, availableOnly: true });
  const changed: AgentMailboxDelivery[] = [];
  for (const candidate of candidates) {
    const session = state.sessions.get(candidate.sessionId);
    if (session !== undefined) {
      authorizeClaim(session, candidate.message.to.id, claimer.id, options.caller);
    }
    if (codec.isAttemptsExhausted(session, candidate)) {
      changed.push(codec.deadLetterDelivery(candidate, session!.policy!.maxDeliveryAttempts!, now));
      continue;
    }
    const claimed = codec.claimDelivery(
      candidate,
      claimer,
      codec.claimOptionsWithPolicy(session, { ...options, now }),
    );
    changed.push(claimed);
    return { claimed, changed };
  }
  return { claimed: undefined, changed };
}
