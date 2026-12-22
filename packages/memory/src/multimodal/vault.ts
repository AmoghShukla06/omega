/**
 * Tenant-Scoped Content-Addressed Media Artifact Vault (`mmv1`).
 *
 * Stores raw multimodal blobs keyed by SHA-256 under strict tenant partitions
 * (`orgId/workspaceId/ownerId/agentId/sessionId`) so cross-tenant reads ALWAYS
 * fail closed with HTTP 403 (`MM_TENANT_FORBIDDEN`), even when an attacker knows
 * the exact `artifactRef` or `sha256` from another tenant.
 *
 * Ships two complete implementations:
 *  - {@link InMemoryMediaVault}: fast, isolated, zero-filled on erasure.
 *  - {@link FileSystemMediaVault}: atomic `openSync(0o600) + writeSync + fsyncSync + renameSync`,
 *    per-tenant directory partitioning (`0o700`), reference-counted record linkage, and
 *    cryptographic overwrite + fsync + unlink cascading GDPR erasure with zero orphan blobs.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from "node:fs";
import path from "node:path";
import type { MemorySourceModality } from "../ingest/connector-types.js";
import type { MemoryDocumentBinding } from "../ingest/types.js";
import { ownField, regExpTester } from "../internal/own-fields.js";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt, type VerifiableDeleteOptions } from "../memory-deletion.js";
import { PinnedStoreDirectory } from "../pinned-store-file.js";
import { HeldStoreDirectory, StoreFileRefusedError } from "../store-file-write.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryScope } from "../types.js";
import {
  MultimodalMediaError,
  verifyMediaBytes,
  type MediaFormat
} from "./magic-bytes.js";

/** Protocol version prefix for all content-addressed vault artifact references. */
export const MEDIA_VAULT_REF_PREFIX = "mmv1" as const;

/** Tenant partition identity required for every vault operation. */
export interface MediaVaultTenant {
  readonly scope: MemoryScope;
  readonly orgId?: string;
  readonly workspaceId?: string;
  readonly ownerId?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
}

/** Input to {@link MediaVault.put}. */
export interface MediaVaultPutInput {
  readonly tenant: MediaVaultTenant;
  readonly bytes: Uint8Array;
  readonly filename?: string;
  readonly claimedMediaType?: string;
  readonly maxBytes?: number;
  readonly strictClaimMatch?: boolean;
  /** Optional memory record IDs to immediately bind for reference counting. */
  readonly recordIds?: readonly string[];
  /** Optional ISO-8601 timestamp for deterministic tests. */
  readonly now?: () => string;
}

/** Metadata stored alongside each tenant-scoped content-addressed artifact. */
export interface MediaArtifactMeta {
  readonly artifactRef: string;
  readonly sha256: string;
  readonly tenantKey: string;
  readonly format: MediaFormat;
  readonly mediaType: string;
  readonly modality: MemorySourceModality;
  readonly byteLength: number;
  readonly filename?: string;
  readonly createdAt: string;
  readonly recordIds: readonly string[];
  readonly refCount: number;
}

/** Result returned by {@link MediaVault.get}. */
export interface MediaVaultReadResult {
  readonly meta: MediaArtifactMeta;
  readonly bytes: Uint8Array;
}

/** Result returned by {@link MediaVault.eraseForRecords}. */
export interface MediaVaultCascadeEraseResult {
  readonly detachedRecordIds: readonly string[];
  readonly erasedArtifactRefs: readonly string[];
  readonly retainedArtifactRefs: readonly string[];
  /**
   * Artifacts whose files were left as they are, present only when there are any: their metadata names one of the records and another tenant, or does not
   * say which records they belong to.
   */
  readonly unerasedArtifactRefs?: readonly string[];
}

/** Unified tenant-scoped content-addressed media artifact vault contract. */
export interface MediaVault {
  put(input: MediaVaultPutInput): Promise<MediaArtifactMeta>;
  get(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaVaultReadResult>;
  head(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaArtifactMeta | undefined>;
  attachRecords(artifactRef: string, tenant: MediaVaultTenant, recordIds: readonly string[]): Promise<MediaArtifactMeta>;
  detachRecords(
    artifactRef: string,
    tenant: MediaVaultTenant,
    recordIds: readonly string[]
  ): Promise<{ readonly remainingRefs: number; readonly erased: boolean }>;
  eraseForRecords(recordIds: readonly string[], tenant: MediaVaultTenant): Promise<MediaVaultCascadeEraseResult>;
  eraseArtifact(artifactRef: string, tenant: MediaVaultTenant): Promise<boolean>;
  list(tenant: MediaVaultTenant): Promise<readonly MediaArtifactMeta[]>;
}

const isSafeTenantSegment = regExpTester(/^[A-Za-z0-9._:@-]+$/);
const isSha256Hex = regExpTester(/^[a-f0-9]{64}$/);
const isTenantHashHex = regExpTester(/^[a-f0-9]{24}$/);

function cleanTenantId(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new MultimodalMediaError("MM_INVALID_TENANT", `Tenant field "${label}" must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", `Tenant field "${label}" must not be blank.`);
  }
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0") || !isSafeTenantSegment(trimmed)) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", `Tenant field "${label}" contains forbidden characters.`);
  }
  return trimmed;
}

/** Normalize a `MemoryDocumentBinding` or `MediaVaultTenant` into a strict canonical tenant partition key & hash. */
export function normalizeMediaVaultTenant(tenant: MediaVaultTenant | MemoryDocumentBinding): {
  readonly tenantKey: string;
  readonly tenantHash: string;
  readonly orgPartition: string;
  readonly workspacePartition: string;
} {
  if (tenant === null || typeof tenant !== "object") {
    throw new MultimodalMediaError("MM_INVALID_TENANT", "MediaVault operation requires an explicit tenant binding.");
  }
  const scope = ownField(tenant, "scope");
  if (
    scope !== "global" &&
    scope !== "org" &&
    scope !== "workspace" &&
    scope !== "agent" &&
    scope !== "user" &&
    scope !== "session"
  ) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", `Invalid media vault tenant scope "${String(scope)}".`);
  }

  const orgId = cleanTenantId(ownField(tenant, "orgId"), "orgId");
  const workspaceId = cleanTenantId(ownField(tenant, "workspaceId"), "workspaceId");
  const ownerId = cleanTenantId(ownField(tenant, "ownerId"), "ownerId");
  const agentId = cleanTenantId(ownField(tenant, "agentId"), "agentId");
  const sessionId = cleanTenantId(ownField(tenant, "sessionId"), "sessionId");

  if (scope === "org" && orgId === undefined) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", 'Tenant scope "org" requires `orgId`.');
  }
  if (scope === "workspace" && workspaceId === undefined) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", 'Tenant scope "workspace" requires `workspaceId`.');
  }
  if (scope === "user" && ownerId === undefined) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", 'Tenant scope "user" requires `ownerId`.');
  }
  if (scope === "agent" && agentId === undefined) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", 'Tenant scope "agent" requires `agentId`.');
  }
  if (scope === "session" && sessionId === undefined) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", 'Tenant scope "session" requires `sessionId`.');
  }

  const orgPartition = orgId ?? "_no_org";
  const workspacePartition = workspaceId ?? "_no_ws";
  const tenantKey = [
    `scope=${scope}`,
    `org=${orgPartition}`,
    `ws=${workspacePartition}`,
    `owner=${ownerId ?? "_"}`,
    `agent=${agentId ?? "_"}`,
    `session=${sessionId ?? "_"}`
  ].join("/");
  const tenantHash = createHash("sha256").update(tenantKey, "utf8").digest("hex").slice(0, 24);
  return { tenantKey, tenantHash, orgPartition, workspacePartition };
}

/** Parse and validate a `mmv1:<tenantHash>:<sha256>` artifact reference. */
export function parseMediaArtifactRef(artifactRef: string): { readonly tenantHash: string; readonly sha256: string } {
  if (typeof artifactRef !== "string") {
    throw new MultimodalMediaError("MM_INVALID_REFERENCE", "Artifact reference must be a string.");
  }
  const parts = artifactRef.split(":");
  if (parts.length !== 3 || parts[0] !== MEDIA_VAULT_REF_PREFIX) {
    throw new MultimodalMediaError("MM_INVALID_REFERENCE", `Malformed artifactRef "${artifactRef}".`);
  }
  const tenantHash = parts[1] ?? "";
  const sha256 = parts[2] ?? "";
  if (!isTenantHashHex(tenantHash) || !isSha256Hex(sha256)) {
    throw new MultimodalMediaError("MM_INVALID_REFERENCE", `Invalid hash segments in artifactRef "${artifactRef}".`);
  }
  return { tenantHash, sha256 };
}

function buildArtifactRef(tenantHash: string, sha256: string): string {
  return `${MEDIA_VAULT_REF_PREFIX}:${tenantHash}:${sha256}`;
}

function assertRefMatchesTenant(artifactRef: string, tenant: MediaVaultTenant): {
  readonly tenantKey: string;
  readonly tenantHash: string;
  readonly orgPartition: string;
  readonly workspacePartition: string;
  readonly sha256: string;
} {
  const normalized = normalizeMediaVaultTenant(tenant);
  const parsed = parseMediaArtifactRef(artifactRef);
  if (parsed.tenantHash !== normalized.tenantHash) {
    throw crossTenant(artifactRef);
  }
  return { ...normalized, sha256: parsed.sha256 };
}

function uniqueNonEmptyStrings(values: readonly string[] | undefined): string[] {
  if (values === undefined) return [];
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) {
      seen.add(v.trim());
    }
  }
  return [...seen].sort();
}

function mergeRecordIds(existing: readonly string[], added: readonly string[] | undefined): string[] {
  const merged = new Set<string>(existing);
  for (const id of uniqueNonEmptyStrings(added)) {
    merged.add(id);
  }
  return [...merged].sort();
}

function cloneMeta(info: MediaArtifactMeta): MediaArtifactMeta {
  return {
    ...info,
    recordIds: [...info.recordIds],
    refCount: info.recordIds.length
  };
}

interface InMemoryVaultEntry {
  info: MediaArtifactMeta;
  bytes: Uint8Array;
}

/**
 * In-memory tenant-scoped content-addressed media artifact vault.
 * Copies blobs on write and read, enforces strict 403 tenant isolation,
 * and cryptographically zero-fills buffers on erasure.
 */
export class InMemoryMediaVault implements MediaVault {
  private readonly entries = new Map<string, InMemoryVaultEntry>();

  async put(input: MediaVaultPutInput): Promise<MediaArtifactMeta> {
    const normalized = normalizeMediaVaultTenant(input.tenant);
    const detected = verifyMediaBytes(input.bytes, {
      ...(input.filename !== undefined ? { filename: input.filename } : {}),
      ...(input.claimedMediaType !== undefined ? { claimedMediaType: input.claimedMediaType } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.strictClaimMatch !== undefined ? { strictClaimMatch: input.strictClaimMatch } : {})
    });

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const artifactRef = buildArtifactRef(normalized.tenantHash, sha256);
    const existing = this.entries.get(artifactRef);

    if (existing !== undefined) {
      const mergedIds = mergeRecordIds(existing.info.recordIds, input.recordIds);
      existing.info = {
        ...existing.info,
        recordIds: mergedIds,
        refCount: mergedIds.length
      };
      return cloneMeta(existing.info);
    }

    const recordIds = uniqueNonEmptyStrings(input.recordIds);
    const info: MediaArtifactMeta = {
      artifactRef,
      sha256,
      tenantKey: normalized.tenantKey,
      format: detected.format,
      mediaType: detected.mediaType,
      modality: detected.modality,
      byteLength: input.bytes.byteLength,
      ...(input.filename !== undefined ? { filename: input.filename } : {}),
      createdAt: (input.now ?? (() => new Date().toISOString()))(),
      recordIds,
      refCount: recordIds.length
    };
    this.entries.set(artifactRef, {
      info,
      bytes: new Uint8Array(input.bytes)
    });
    return cloneMeta(info);
  }

  async get(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaVaultReadResult> {
    assertRefMatchesTenant(artifactRef, tenant);
    const entry = this.entries.get(artifactRef);
    if (entry === undefined) {
      throw new MultimodalMediaError("MM_ARTIFACT_NOT_FOUND", `Media artifact "${artifactRef}" not found.`, {
        httpStatus: 404,
        details: { artifactRef }
      });
    }
    return {
      meta: cloneMeta(entry.info),
      bytes: new Uint8Array(entry.bytes)
    };
  }

  async head(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaArtifactMeta | undefined> {
    assertRefMatchesTenant(artifactRef, tenant);
    const entry = this.entries.get(artifactRef);
    return entry !== undefined ? cloneMeta(entry.info) : undefined;
  }

  async attachRecords(artifactRef: string, tenant: MediaVaultTenant, recordIds: readonly string[]): Promise<MediaArtifactMeta> {
    assertRefMatchesTenant(artifactRef, tenant);
    const entry = this.entries.get(artifactRef);
    if (entry === undefined) {
      throw new MultimodalMediaError("MM_ARTIFACT_NOT_FOUND", `Media artifact "${artifactRef}" not found.`, {
        httpStatus: 404,
        details: { artifactRef }
      });
    }
    const merged = mergeRecordIds(entry.info.recordIds, recordIds);
    entry.info = { ...entry.info, recordIds: merged, refCount: merged.length };
    return cloneMeta(entry.info);
  }

  async detachRecords(
    artifactRef: string,
    tenant: MediaVaultTenant,
    recordIds: readonly string[]
  ): Promise<{ readonly remainingRefs: number; readonly erased: boolean }> {
    assertRefMatchesTenant(artifactRef, tenant);
    const entry = this.entries.get(artifactRef);
    if (entry === undefined) {
      return { remainingRefs: 0, erased: false };
    }
    const removeSet = new Set(uniqueNonEmptyStrings(recordIds));
    const remaining = entry.info.recordIds.filter((id) => !removeSet.has(id));
    if (remaining.length === 0) {
      entry.bytes.fill(0);
      this.entries.delete(artifactRef);
      return { remainingRefs: 0, erased: true };
    }
    entry.info = { ...entry.info, recordIds: remaining, refCount: remaining.length };
    return { remainingRefs: remaining.length, erased: false };
  }

  async eraseForRecords(recordIds: readonly string[], tenant: MediaVaultTenant): Promise<MediaVaultCascadeEraseResult> {
    const normalized = normalizeMediaVaultTenant(tenant);
    const removeSet = new Set(uniqueNonEmptyStrings(recordIds));
    const erasedArtifactRefs: string[] = [];
    const retainedArtifactRefs: string[] = [];

    for (const [ref, entry] of [...this.entries.entries()]) {
      if (entry.info.tenantKey !== normalized.tenantKey) {
        continue;
      }
      if (!entry.info.recordIds.some((id) => removeSet.has(id))) {
        continue;
      }
      const remaining = entry.info.recordIds.filter((id) => !removeSet.has(id));
      if (remaining.length === 0) {
        entry.bytes.fill(0);
        this.entries.delete(ref);
        erasedArtifactRefs.push(ref);
      } else {
        entry.info = { ...entry.info, recordIds: remaining, refCount: remaining.length };
        retainedArtifactRefs.push(ref);
      }
    }

    return {
      detachedRecordIds: [...removeSet].sort(),
      erasedArtifactRefs: erasedArtifactRefs.sort(),
      retainedArtifactRefs: retainedArtifactRefs.sort()
    };
  }

  async eraseArtifact(artifactRef: string, tenant: MediaVaultTenant): Promise<boolean> {
    assertRefMatchesTenant(artifactRef, tenant);
    const entry = this.entries.get(artifactRef);
    if (entry === undefined) {
      return false;
    }
    entry.bytes.fill(0);
    this.entries.delete(artifactRef);
    return true;
  }

  async list(tenant: MediaVaultTenant): Promise<readonly MediaArtifactMeta[]> {
    const normalized = normalizeMediaVaultTenant(tenant);
    const out: MediaArtifactMeta[] = [];
    for (const entry of this.entries.values()) {
      if (entry.info.tenantKey === normalized.tenantKey) {
        out.push(cloneMeta(entry.info));
      }
    }
    return out.sort((a, b) => a.artifactRef.localeCompare(b.artifactRef));
  }
}

/** The bytes of `name` in the partition `held`; undefined when there is no such file. */
function readHeldFile(held: HeldStoreDirectory, name: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(held.entry(name), "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    held.refuseMovedReadSync();
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Replace `name` in the partition `held` in one step. A partition that moved meanwhile is refused, and no file of the one that took its place changes. */
function writeFileAtomically0600(held: HeldStoreDirectory, name: string, data: Uint8Array): void {
  const tmpName = `${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const tmpPath = held.entry(tmpName);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    held.verifyOpenedSync(fd, tmpName);
    let offset = 0;
    while (offset < data.byteLength) {
      const written = writeSync(fd, data, offset, data.byteLength - offset);
      if (written <= 0) {
        throw new Error(`Short write while persisting "${name}".`);
      }
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmpPath, 0o600);
    const before = held.identityOfSync(name);
    renameSync(tmpPath, held.entry(name));
    held.refuseUnlandedSync(name, before);
    chmodSync(held.entry(name), 0o600);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore cleanup close error */ }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch { /* ignore cleanup unlink error */ }
    throw error;
  }
}

/** Overwrite and remove `name` in the partition `held`. The opened file is checked to be that entry before a byte of it changes. */
function cryptographicOverwriteAndUnlink(held: HeldStoreDirectory, name: string): boolean {
  let fd: number;
  try {
    fd = openSync(held.entry(name), constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return false;
    if (code === "ELOOP") throw new StoreFileRefusedError("target_is_symlink");
    throw error;
  }
  try {
    const opened = held.verifyOpenedSync(fd, name);
    const size = fstatSync(fd).size;
    if (size > 0) {
      const chunkSize = Math.min(size, 64 * 1024);
      const randomPass = randomBytes(chunkSize);
      const zeroPass = new Uint8Array(chunkSize);
      for (const pass of [randomPass, zeroPass]) {
        let written = 0;
        while (written < size) {
          const len = Math.min(chunkSize, size - written);
          writeSync(fd, pass, 0, len, written);
          written += len;
        }
        fsyncSync(fd);
      }
    }
    if (!held.holdsSync(name, opened)) throw new StoreFileRefusedError("outside_store_root");
  } finally {
    closeSync(fd);
  }
  unlinkSync(held.entry(name));
  return true;
}

/**
 * Durable, atomic filesystem media artifact vault.
 *
 * Partition layout: `<rootDir>/<orgPartition>/<workspacePartition>/<tenantHash>/<sha256>.blob`
 * and `<sha256>.meta.json`, all written atomically with `openSync(0o600) + fsyncSync + renameSync`.
 * Cryptographic erasure overwrites blobs with random + zero bytes + fsync before unlinking.
 *
 * The vault keeps to the root directory it was opened on: once another directory is at that path, every operation is refused
 * (`MEM_STORE_FILE_REFUSED`) until a new vault is opened there. An artifact whose metadata names another tenant is not served, changed or erased.
 */
export class FileSystemMediaVault implements MediaVault {
  readonly rootDir: string;
  private readonly root: PinnedStoreDirectory;

  constructor(rootDir: string) {
    if (typeof rootDir !== "string" || rootDir.trim().length === 0) {
      throw new MultimodalMediaError("MM_INVALID_REFERENCE", "FileSystemMediaVault requires a non-empty root directory path.");
    }
    this.rootDir = path.resolve(rootDir);
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    this.root = new PinnedStoreDirectory(this.rootDir);
  }

  /**
   * Run `use` on the tenant's partition with the vault's root and the partition held, so every file of the operation is in that one partition whatever
   * their paths name meanwhile. `put` creates a missing partition; otherwise `absent` answers for it. An operation that saved a file ends with a check
   * that the root is still at its path, so a success is an artifact a reader finds.
   */
  private inPartition<T>(
    tenant: NormalizedTenant,
    operation: "read" | "put" | "update" | "erase",
    absent: () => T,
    use: (held: HeldStoreDirectory) => T
  ): T {
    const isMissing = (error: unknown): boolean => operation !== "put" && (error as NodeJS.ErrnoException).code === "ENOENT";
    if (operation === "put") mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    let root: HeldStoreDirectory;
    try {
      root = this.root.hold(operation === "read" ? "read" : "write");
    } catch (error) {
      if (isMissing(error)) return absent();
      throw error;
    }
    let held: HeldStoreDirectory | undefined;
    try {
      const directory = root.entry(path.join(tenant.orgPartition, tenant.workspacePartition, tenant.tenantHash));
      if (operation === "put") mkdirSync(directory, { recursive: true, mode: 0o700 });
      try {
        held = HeldStoreDirectory.openSync(`${directory}/.`, null); // `/.`: a partition an operator keeps behind a link stays usable
      } catch (error) {
        if (isMissing(error)) return absent();
        throw error;
      }
      root.refuseMovedReadSync(); // by path: the partition was opened under the pinned root
      const result = use(held);
      if (operation === "put" || operation === "update") root.refuseMovedSync("confirm");
      return result;
    } catch (error) {
      throw root.namedByPath(held === undefined ? error : held.namedByPath(error));
    } finally {
      held?.closeSync();
      root.closeSync();
    }
  }

  private readMeta(held: HeldStoreDirectory, name: string): MediaArtifactMeta | undefined {
    const raw = readHeldFile(held, name);
    return raw === undefined ? undefined : cloneMeta(JSON.parse(raw.toString("utf8")) as MediaArtifactMeta);
  }

  /** The metadata of one artifact the caller named; refused when it was written for another tenant. */
  private readOwnMeta(held: HeldStoreDirectory, sha256: string, tenant: NormalizedTenant): MediaArtifactMeta | undefined {
    const meta = this.readMeta(held, `${sha256}.meta.json`);
    if (meta !== undefined && meta.tenantKey !== tenant.tenantKey) throw crossTenant(buildArtifactRef(tenant.tenantHash, sha256));
    return meta;
  }

  /** What an erase knows of one artifact: whatever its metadata holds, nothing when that cannot be read, undefined when there is no such file. */
  private metaForErase(held: HeldStoreDirectory, name: string): Partial<MediaArtifactMeta> | undefined {
    const raw = readHeldFile(held, name);
    if (raw === undefined) return undefined;
    try {
      return Object(JSON.parse(raw.toString("utf8"))) as Partial<MediaArtifactMeta>;
    } catch {
      return {};
    }
  }

  private writeMeta(held: HeldStoreDirectory, sha256: string, meta: MediaArtifactMeta): void {
    writeFileAtomically0600(held, `${sha256}.meta.json`, new TextEncoder().encode(JSON.stringify(meta, null, 2)));
  }

  async put(input: MediaVaultPutInput): Promise<MediaArtifactMeta> {
    const normalized = normalizeMediaVaultTenant(input.tenant);
    const detected = verifyMediaBytes(input.bytes, {
      ...(input.filename !== undefined ? { filename: input.filename } : {}),
      ...(input.claimedMediaType !== undefined ? { claimedMediaType: input.claimedMediaType } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.strictClaimMatch !== undefined ? { strictClaimMatch: input.strictClaimMatch } : {})
    });

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const artifactRef = buildArtifactRef(normalized.tenantHash, sha256);
    const notFound = (): MediaArtifactMeta => { throw artifactNotFound(artifactRef); };
    return this.inPartition(normalized, "put", notFound, (held) => {
      const existing = this.readOwnMeta(held, sha256, normalized);
      if (existing !== undefined && existsSync(held.entry(`${sha256}.blob`))) {
        const mergedIds = mergeRecordIds(existing.recordIds, input.recordIds);
        const updated: MediaArtifactMeta = {
          ...existing,
          recordIds: mergedIds,
          refCount: mergedIds.length
        };
        this.writeMeta(held, sha256, updated);
        return cloneMeta(updated);
      }

      const recordIds = uniqueNonEmptyStrings(input.recordIds);
      const meta: MediaArtifactMeta = {
        artifactRef,
        sha256,
        tenantKey: normalized.tenantKey,
        format: detected.format,
        mediaType: detected.mediaType,
        modality: detected.modality,
        byteLength: input.bytes.byteLength,
        ...(input.filename !== undefined ? { filename: input.filename } : {}),
        createdAt: (input.now ?? (() => new Date().toISOString()))(),
        recordIds,
        refCount: recordIds.length
      };
      writeFileAtomically0600(held, `${sha256}.blob`, input.bytes);
      this.writeMeta(held, sha256, meta);
      return cloneMeta(meta);
    });
  }

  async get(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaVaultReadResult> {
    const resolved = assertRefMatchesTenant(artifactRef, tenant);
    const notFound = (): MediaVaultReadResult => { throw artifactNotFound(artifactRef); };
    return this.inPartition(resolved, "read", notFound, (held) => {
      const meta = this.readOwnMeta(held, resolved.sha256, resolved);
      const buf = meta === undefined ? undefined : readHeldFile(held, `${resolved.sha256}.blob`);
      if (meta === undefined || buf === undefined) return notFound();
      return {
        meta,
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      };
    });
  }

  async head(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaArtifactMeta | undefined> {
    const resolved = assertRefMatchesTenant(artifactRef, tenant);
    return this.inPartition(resolved, "read", (): MediaArtifactMeta | undefined => undefined, (held) =>
      existsSync(held.entry(`${resolved.sha256}.blob`)) ? this.readOwnMeta(held, resolved.sha256, resolved) : undefined);
  }

  async attachRecords(artifactRef: string, tenant: MediaVaultTenant, recordIds: readonly string[]): Promise<MediaArtifactMeta> {
    const resolved = assertRefMatchesTenant(artifactRef, tenant);
    const notFound = (): MediaArtifactMeta => { throw artifactNotFound(artifactRef); };
    return this.inPartition(resolved, "update", notFound, (held) => {
      const existing = this.readOwnMeta(held, resolved.sha256, resolved);
      if (existing === undefined || !existsSync(held.entry(`${resolved.sha256}.blob`))) return notFound();
      const merged = mergeRecordIds(existing.recordIds, recordIds);
      const updated: MediaArtifactMeta = { ...existing, recordIds: merged, refCount: merged.length };
      this.writeMeta(held, resolved.sha256, updated);
      return cloneMeta(updated);
    });
  }

  async detachRecords(
    artifactRef: string,
    tenant: MediaVaultTenant,
    recordIds: readonly string[]
  ): Promise<{ readonly remainingRefs: number; readonly erased: boolean }> {
    const resolved = assertRefMatchesTenant(artifactRef, tenant);
    const nothing = (): { readonly remainingRefs: number; readonly erased: boolean } => ({ remainingRefs: 0, erased: false });
    return this.inPartition(resolved, "erase", nothing, (held) => {
      const existing = this.readOwnMeta(held, resolved.sha256, resolved);
      if (existing === undefined) return nothing();
      const removeSet = new Set(uniqueNonEmptyStrings(recordIds));
      const remaining = existing.recordIds.filter((id) => !removeSet.has(id));
      if (remaining.length === 0) {
        cryptographicOverwriteAndUnlink(held, `${resolved.sha256}.blob`);
        cryptographicOverwriteAndUnlink(held, `${resolved.sha256}.meta.json`);
        return { remainingRefs: 0, erased: true };
      }
      this.writeMeta(held, resolved.sha256, { ...existing, recordIds: remaining, refCount: remaining.length });
      return { remainingRefs: remaining.length, erased: false };
    });
  }

  async eraseForRecords(recordIds: readonly string[], tenant: MediaVaultTenant): Promise<MediaVaultCascadeEraseResult> {
    const normalized = normalizeMediaVaultTenant(tenant);
    const removeSet = new Set(uniqueNonEmptyStrings(recordIds));
    const erasedArtifactRefs: string[] = [];
    const retainedArtifactRefs: string[] = [];
    const unerasedArtifactRefs: string[] = [];

    this.inPartition(normalized, "erase", () => undefined, (held) => {
      for (const file of readdirSync(held.entry("."))) {
        if (!file.endsWith(".meta.json")) continue;
        const info = this.metaForErase(held, file);
        if (info === undefined) continue;
        const attached = Array.isArray(info.recordIds) ? info.recordIds : undefined;
        if (attached !== undefined && !attached.some((id) => removeSet.has(id))) continue;
        const sha256 = file.slice(0, -".meta.json".length);
        const artifactRef = buildArtifactRef(normalized.tenantHash, sha256);
        if (attached === undefined || namesAnotherTenant(info, normalized)) {
          if (isSha256Hex(sha256)) unerasedArtifactRefs.push(artifactRef); // any other name is no artifact's
          continue;
        }
        const remaining = attached.filter((id) => !removeSet.has(id));
        if (remaining.length === 0) {
          cryptographicOverwriteAndUnlink(held, `${sha256}.blob`);
          cryptographicOverwriteAndUnlink(held, file);
          erasedArtifactRefs.push(artifactRef);
        } else {
          this.writeMeta(held, sha256, { ...(info as MediaArtifactMeta), recordIds: remaining, refCount: remaining.length });
          retainedArtifactRefs.push(artifactRef);
        }
      }
    });

    return {
      detachedRecordIds: [...removeSet].sort(),
      erasedArtifactRefs: erasedArtifactRefs.sort(),
      retainedArtifactRefs: retainedArtifactRefs.sort(),
      ...(unerasedArtifactRefs.length > 0 ? { unerasedArtifactRefs: unerasedArtifactRefs.sort() } : {})
    };
  }

  async eraseArtifact(artifactRef: string, tenant: MediaVaultTenant): Promise<boolean> {
    const resolved = assertRefMatchesTenant(artifactRef, tenant);
    return this.inPartition(resolved, "erase", () => false, (held) => {
      const info = this.metaForErase(held, `${resolved.sha256}.meta.json`);
      if (info !== undefined && namesAnotherTenant(info, resolved)) throw crossTenant(artifactRef); // metadata that names no tenant, or cannot be read, does not keep an artifact from being erased
      const blobRemoved = cryptographicOverwriteAndUnlink(held, `${resolved.sha256}.blob`);
      const metaRemoved = cryptographicOverwriteAndUnlink(held, `${resolved.sha256}.meta.json`);
      return blobRemoved || metaRemoved;
    });
  }

  async list(tenant: MediaVaultTenant): Promise<readonly MediaArtifactMeta[]> {
    const normalized = normalizeMediaVaultTenant(tenant);
    const out = this.inPartition(normalized, "read", (): MediaArtifactMeta[] => [], (held) =>
      readdirSync(held.entry("."))
        .filter((file) => file.endsWith(".meta.json"))
        .map((file) => this.readMeta(held, file))
        .filter((meta): meta is MediaArtifactMeta => meta?.tenantKey === normalized.tenantKey));
    return out.sort((a, b) => a.artifactRef.localeCompare(b.artifactRef));
  }
}

type NormalizedTenant = ReturnType<typeof normalizeMediaVaultTenant>;

/** Whether `info` names a tenant, and not this one. */
function namesAnotherTenant(info: Partial<MediaArtifactMeta>, tenant: NormalizedTenant): boolean {
  return info.tenantKey != null && info.tenantKey !== tenant.tenantKey;
}

function artifactNotFound(artifactRef: string): MultimodalMediaError {
  return new MultimodalMediaError("MM_ARTIFACT_NOT_FOUND", `Media artifact "${artifactRef}" not found.`, {
    httpStatus: 404,
    details: { artifactRef }
  });
}

function crossTenant(artifactRef: string): MultimodalMediaError {
  return new MultimodalMediaError(
    "MM_TENANT_FORBIDDEN",
    `Cross-tenant media artifact access denied for "${artifactRef}" (403 Forbidden).`,
    { httpStatus: 403, details: { artifactRef } }
  );
}

/** Combined proof receipt for cascading memory + media-vault cryptographic erasure. */
export interface MultimodalErasureReceipt {
  readonly deletionReceipts: readonly MemoryDeletionReceipt[];
  readonly vaultErasure: MediaVaultCascadeEraseResult;
  /** Whether every record is gone from the store and the vault left none of their artifacts unerased. */
  readonly allVerified: boolean;
}

/**
 * Verifiably erase one or more multimodal memory records from `store` AND cascade-erase
 * any tenant-scoped media blobs in `vault` whose reference count reaches zero.
 */
export async function verifiablyEraseMultimodalMemory(
  store: MemoryStore,
  vault: MediaVault,
  tenant: MediaVaultTenant,
  recordIds: readonly string[],
  options?: VerifiableDeleteOptions
): Promise<MultimodalErasureReceipt> {
  // Validate tenant upfront so invalid tenants fail before mutating the store.
  normalizeMediaVaultTenant(tenant);
  const deletionReceipts: MemoryDeletionReceipt[] = [];
  for (const recordId of recordIds) {
    deletionReceipts.push(await verifiablyDeleteMemory(store, recordId, options));
  }
  const vaultErasure = await vault.eraseForRecords(recordIds, tenant);
  return {
    deletionReceipts,
    vaultErasure,
    allVerified: deletionReceipts.every((r) => r.verified) && (vaultErasure.unerasedArtifactRefs ?? []).length === 0
  };
}
