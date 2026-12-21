/**
 * Verifiable memory deletion / machine-unlearning (`omega-memory-deletion/v0`).
 *
 * "Right to be forgotten" is an enterprise hard requirement and the natural third leg of governed
 * memory: provenance lets you see WHAT the agent knows and WHO told it; the write-gate controls what
 * it LEARNS; this lets you PROVE you removed something. A plain `delete(id)` is not enough — it leaves
 * dangling conflict links (which the write-gate then blocks on) and retains the deleted content in the
 * operation-audit `before` snapshot (the erasure leaks straight into the audit log).
 *
 * `verifiablyDeleteMemory` does the complete job over the public `MemoryStore`/`MemoryConnector`
 * interface: hash the content for proof, cascade-remove links that reference the record, delete it
 * with audit redaction (the op-log keeps the hash, not the content), then RE-READ the store to verify
 * nothing remains — returning a `MemoryDeletionReceipt` that is the durable proof of erasure.
 *
 * Honest v0 scope: it erases the record + its links from the memory store. Derived items in a separate
 * LEARNING store are NOT auto-removed (the receipt does not claim they were) — that cross-store cascade
 * is a documented follow-on.
 */

import { createHash } from "node:crypto";
import type { JsonObject, MemoryRecord, MemoryScope } from "./types.js";
import { FileMemoryStore, InMemoryMemoryStore, isMemoryConnector, memoryBlockOperationHasContent, reportsPhysicalErasureResidual, supportsMemoryBlockErasure, supportsMemoryOperationRedaction, type MemoryStore } from "./stores/memory.js"; import { MemoryErasedDigestResolutionError, MEMORY_ERASED_DIGEST_UNRESOLVED_REASON, memoryErasedDigestBacking, memoryStoreErasedDigester, memoryStoreProvenanceIdPseudonym } from "./stores/memory-audit-digests.js"; import { erasureCounts, erasureDataCarriesOrg, erasureIdentityOf, erasurePositivelyPlaced, erasureStoreSingleOrg, erasureTagCopyHeldBy, erasureIsTenantView, erasureViewOrg, erasureViewTagCopyHeld, erasureFactCounts, MEMORY_ERASED_AUDIT_RESIDUAL_REASON, MEMORY_ERASED_TAG_COPY_REASON, type ErasureCopyScope, type ErasureIdentity } from "./stores/memory-audit-erasure-copy.js";
import { readMemoryProvenance, type OMEGA_MEMORY_PROVENANCE_PROTOCOL, type MemoryWriteGateStatus, type MemoryWriteProvenance, type MemoryWriteSource } from "./memory-provenance.js";
import { pruneSessionDigestsForErasedRecord } from "./session-digest.js";

/** Version identifier for memory deletion receipts. */
export const OMEGA_MEMORY_DELETION_PROTOCOL = "omega-memory-deletion/v0" as const;

/** Result returned by an external/remote memory mirror when asked to erase and verify a record. */
export interface RemoteMemoryMirrorErasureResult {
  readonly erased: boolean;
  readonly verified: boolean;
  readonly residualHits?: number;
  readonly detail?: string;
}

/** Remote mirror adapter (e.g. remote Rust TrajectDB) bound to a local MemoryStore for GDPR Art. 17 propagation. */
export interface RemoteMemoryMirror {
  readonly label: string;
  eraseAndVerify(input: {
    readonly recordId: string;
    readonly tenantId?: string;
    readonly contentSample?: string;
    readonly hadEpisodeMeta?: boolean;
  }): Promise<RemoteMemoryMirrorErasureResult>;
}

const remoteMirrorsByStore = new WeakMap<object, Set<RemoteMemoryMirror>>();

/** Bind an external memory mirror (such as remote Rust TrajectDB) to a local MemoryStore so verifiable erasure propagates. */
export function registerRemoteMemoryMirror(store: MemoryStore, mirror: RemoteMemoryMirror): void {
  let set = remoteMirrorsByStore.get(store);
  if (set === undefined) {
    set = new Set();
    remoteMirrorsByStore.set(store, set);
  }
  set.add(mirror);
}

/** Remove a previously registered external memory mirror from a local MemoryStore. */
export function unregisterRemoteMemoryMirror(store: MemoryStore, mirror: RemoteMemoryMirror): void {
  remoteMirrorsByStore.get(store)?.delete(mirror);
}

function collectRemoteMirrors(
  store: MemoryStore,
  explicit?: readonly RemoteMemoryMirror[]
): RemoteMemoryMirror[] {
  const out = new Set<RemoteMemoryMirror>();
  const direct = remoteMirrorsByStore.get(store);
  if (direct !== undefined) {
    for (const m of direct) out.add(m);
  }
  try {
    const backing = memoryErasedDigestBacking(store);
    if (backing !== store) {
      const backingMirrors = remoteMirrorsByStore.get(backing);
      if (backingMirrors !== undefined) {
        for (const m of backingMirrors) out.add(m);
      }
    }
  } catch {
    // Ignore unresolved backing stores; direct mirrors still run.
  }
  if (explicit !== undefined) {
    for (const m of explicit) out.add(m);
  }
  return [...out];
}

/** Propagate erasure to all remote mirrors registered on `store` and report aggregate verification status. */
export async function eraseRegisteredRemoteMirrors(
  store: MemoryStore,
  input: {
    readonly recordId: string;
    readonly tenantId?: string;
    readonly contentSample?: string;
    readonly hadEpisodeMeta?: boolean;
  }
): Promise<{
  readonly mirrorCount: number;
  readonly allVerified: boolean;
  readonly remoteResidual: boolean;
  readonly detail?: string;
}> {
  const mirrors = collectRemoteMirrors(store);
  if (mirrors.length === 0) {
    return { mirrorCount: 0, allVerified: true, remoteResidual: false };
  }
  const failures: string[] = [];
  for (const mirror of mirrors) {
    try {
      const res = await mirror.eraseAndVerify(input);
      if (!res.verified) {
        failures.push(
          `${mirror.label}: ${res.detail ?? `unverified remote erasure (residualHits=${String(res.residualHits ?? "unknown")})`}`
        );
      }
    } catch (err) {
      failures.push(`${mirror.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return {
    mirrorCount: mirrors.length,
    allVerified: failures.length === 0,
    remoteResidual: failures.length > 0,
    ...(failures.length > 0 ? { detail: failures.join("; ") } : {})
  };
}

/** Options for {@link verifiablyDeleteMemory}. Every field is optional; the defaults erase fully. */
export interface VerifiableDeleteOptions {
  /**
   * Remove links that reference the record (default true) so no dangling conflict endpoints remain.
   * Requires an exposed `MemoryConnector`. Tenant views do not cascade or disclose hidden link ids;
   * retained links prevent verification. With `false`, exposed links appear in `danglingLinkIds`.
   *
   * @default true
   */
  readonly cascadeLinks?: boolean;
  /**
   * Redact the deleted content from the operation audit, keeping only a hash (default true). `false`
   * leaves the content in the op log, and the receipt then reports `auditContentResidual: true`.
   * A store that cannot redact its op log also reports `auditContentResidual: true`.
   *
   * @default true
   */
  readonly redactAuditContent?: boolean;
  /**
   * Audit: why the record was erased (e.g. "GDPR erasure request"). Copied onto the receipt; when
   * omitted, the receipt has no `reason`.
   */
  readonly reason?: string;
  /**
   * Audit: who requested the erasure. Copied onto the receipt as `requestedBy`; when omitted, the
   * receipt has none.
   */
  readonly requestedBy?: string;
  /**
   * Injected clock for deterministic tests, returning an ISO-8601 timestamp for the receipt's
   * `deletedAt`. Defaults to wall-clock (`new Date().toISOString()`).
   */
  readonly now?: () => string;
  /**
   * How many times to re-read the store before reporting that the record is still there (default 5).
   * An eventually consistent store (a serverless vector index) can list a deleted record for a few
   * seconds. A store that is consistent passes on the first read and never waits.
   *
   * @default 5
   */
  readonly verifyAttempts?: number;
  /** Wait between those re-reads, in milliseconds (default 1500). */
  readonly verifyRetryDelayMs?: number;
  /** Optional explicit remote memory mirrors to erase & verify alongside any registered mirrors. */
  readonly remoteMirrors?: readonly RemoteMemoryMirror[];
}

/** Durable proof of an erasure — what was removed, what it hashed to, and that nothing remains. */
export interface MemoryDeletionReceipt {
  readonly protocol: typeof OMEGA_MEMORY_DELETION_PROTOCOL;
  readonly recordId: string;
  readonly deletedAt: string;
  /** Was the record present at the time of deletion? */
  readonly found: boolean;
  /** Did the store actually remove it? */
  readonly deleted: boolean;
  /** HMAC-SHA256 of the deleted content under a subkey of the store's data key: it proves WHAT was removed, to the key holder, without retaining it. Absent when the store has no data key. */
  readonly contentSha256?: string;
  readonly scope?: MemoryScope;
  // The receipt holds no tag information: no tag text and no tag count (P1-8).
  /** Provenance of the erased record, when it carried a stamp: the protocol, a write source from the enum, an ISO-8601 `writtenAt` in the canonical `toISOString` form, an admitted or ungated `gateStatus`, and, on a store with a data key only, a keyed pseudonym (HMAC-SHA256 under an erasure subkey, 64 hex) of each of `writerAgentId`, `sessionId` and `reviewId`; a store with no data key drops the three; no free string of the record and no `note`. */
  readonly provenance?: MemoryDeletionReceiptProvenance;
  /** Link ids removed because they referenced the record. */
  readonly cascadedLinkIds: string[];
  /** Link ids LEFT referencing the record (only when cascadeLinks was disabled) — reported honestly. */
  readonly danglingLinkIds: string[];
  /** Past operation-log entries whose retained content was redacted (0 if the store can't redact or redaction was declined). */
  readonly auditEntriesRedacted: number;
  /**
   * True when prior op-log content was not scrubbed or cannot be verified: redaction is unavailable,
   * declined, or a tenant view cannot certify hidden link snapshots. The erasure is NOT audit-complete.
   */
  readonly auditContentResidual: boolean;
  /** Value-free explanation when a backing-store audit cannot be certified, including unreadable file entries. */
  readonly auditVerificationReason?: string;
  /** True when the store may retain erased bytes in its files because compaction was unavailable.
   * Physical residue prevents verification. */
  readonly physicalResidual: boolean;
  /** Present with `physicalResidual: true` when a file a damaged tombstone file was moved to is not provably free of the erased id and text: a machine reason with no path or text (see `StoreResidualReason`). */
  readonly physicalResidualReason?: StoreResidualReason; /** Present with `physicalResidualReason`: every machine reason the store found, each once, in precedence order (the first is `physicalResidualReason`). */ readonly physicalResidualReasons?: readonly StoreResidualReason[]; /** 1 when the id was a recoverable tombstone (an evicted record) and was erased for good with the rest; absent when the store keeps none. */ readonly tombstonesErased?: number;
  /** Number of stored session-digest records refreshed in place to drop sentences quoting the erased record (present when > 0). */
  readonly sessionDigestsRefreshed?: number;
  /** Number of stored session-digest records deleted because every quoted sentence came from the erased record (present when > 0). */
  readonly sessionDigestsRemoved?: number;
  /** True when a configured remote mirror (e.g. remote Rust TrajectDB) could not confirm 0 residual hits for this record. */
  readonly remoteResidual?: boolean;
  /** Value-free failure detail when `remoteResidual` is true. */
  readonly remoteResidualDetail?: string;
  /** The record and its links are gone, with no retained or unverifiable audit content or reported physical/remote residue. */
  readonly verified: boolean;
  readonly reason?: string;
  readonly requestedBy?: string;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function contentString(content: MemoryRecord["content"]): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

/**
 * Erase a memory record verifiably. Works over any `MemoryStore`; when the store is a
 * `MemoryConnector` it also cascades referencing links. Returns a receipt even when the record was
 * not found; a connector-backed tenant view cannot certify hidden copies of an id it does not own.
 */
export async function verifiablyDeleteMemory(
  store: MemoryStore,
  recordId: string,
  options: VerifiableDeleteOptions = {}
): Promise<MemoryDeletionReceipt> { return serializeMemoryErase(store, recordId, () => receiptOverHardlinkedRead(recordId, options, () => runMemoryErasureCall(async (): Promise<MemoryDeletionReceipt> => { // R6 F-C: the identity pins this erase makes are its own, and go when it ends
  const now = options.now ?? (() => new Date().toISOString());
  const cascadeLinks = options.cascadeLinks ?? true;
  const redactAuditContent = options.redactAuditContent ?? true;
  const connector = isMemoryConnector(store) ? store : undefined;
  const checkHiddenLinks = await prepareTenantErasureCheck(store, recordId);
  const target = (await store.list()).find((record) => record.id === recordId); const tombstoned = canListTombstones(store) ? (await store.listTombstones({ allTenants: true })).some((t) => t.id === recordId) : undefined; const singleOrg = target !== undefined && await erasureStoreSingleOrg(store); /* v3.1: the one single-organization gate, over the live and parked records and the log (a tenant view is not single-org) */ const copy = connector !== undefined ? await captureErasureCopyScope(store, recordId) : undefined; /* the erased record's tenant and scope, before the erase */ const parkedTarget = target === undefined && tombstoned === true ? await verifyParkedRecords(store, new Set([recordId])) : undefined; /* v3.4 bar2-C2: the parked target's own copy, read in-store before the erase for the tag-text check */ // a parked (evicted) copy is erased with the live one

  // Identify links referencing the record (connector only).
  const referencingLinkIds: string[] = [];
  if (connector !== undefined) {
    const links = await connector.listLinks();
    for (const link of links) {
      if (link.sourceId === recordId || link.targetId === recordId) {
        referencingLinkIds.push(link.id);
      }
    }
  }

  // Cascade-remove referencing links BEFORE deleting the record (so no dangling endpoints linger).
  const cascadedLinkIds: string[] = [];
  const danglingLinkIds: string[] = [];
  if (cascadeLinks && connector !== undefined) {
    for (const linkId of referencingLinkIds) {
      if (await connector.deleteLink(linkId)) {
        cascadedLinkIds.push(linkId);
      }
    }
  } else {
    danglingLinkIds.push(...referencingLinkIds);
  }

  // Delete the record, redacting the delete-op audit content unless told otherwise.
  const viewMark = tenantViewDeleteMark(); const deleted = await store.delete(recordId, { redactContent: redactAuditContent }); erasureViewRefusal(store, tenantViewDeletedSince(recordId, viewMark)); await eraseOwnScopeDerivedFacts(store, target, redactAuditContent, connector !== undefined, singleOrg); // P1-10: facts derived from the erased record, its own tenant and scope only
  // prune persisted session-digest records referencing the erased turn so quoted text is gone on disk/store.
  const digestPrune = deleted || target !== undefined
    ? await pruneSessionDigestsForErasedRecord(store, recordId, {
        redactContent: redactAuditContent,
        ...(redactAuditContent && supportsMemoryOperationRedaction(store)
          ? { redactOperations: (digestId) => store.redactMemoryOperations(digestId, { includeLinks: connector !== undefined }) }
          : {})
      })
    : { refreshed: 0, removed: 0, auditEntriesRedacted: 0 };

  // Right-to-be-forgotten completeness: scrub content from PRIOR op-log entries too (the original
  // put's `after` snapshot still holds the content). Possible only on stores that support redaction.
  // The op log is left holding content in two cases, and the receipt says so in both: the store cannot
  // redact, or the caller declined redaction (`redactAuditContent: false`), in which case neither the
  // prior entries nor the delete op's own `before` snapshot were scrubbed.
  let auditEntriesRedacted = 0;
  let auditContentResidual = false;
  if (!redactAuditContent) {
    auditContentResidual = true;
  } else if (supportsMemoryOperationRedaction(store)) {
    auditEntriesRedacted = (await store.redactMemoryOperations(recordId, { includeLinks: connector !== undefined })) + digestPrune.auditEntriesRedacted;
  } else {
    auditContentResidual = true;
  }
  const hidden = await checkHiddenLinks?.(); auditContentResidual ||= hidden?.auditContentResidual ?? false;
  // Verify erasure by re-reading the store. Hidden tenant link ids stay private, not on the receipt.
  // A dangling link prevents verification even when cascade is disabled or the view hides its graph.
  const attempts = Math.max(1, options.verifyAttempts ?? 5);
  const retryDelayMs = options.verifyRetryDelayMs ?? 1500;
  let recordGone = false; let opLogResidual = false; let heldTextResidual = false; let keyedCopy: string | undefined; let listed: readonly MemoryRecord[] = []; // the last re-read, also walked for tag copies (P1-8)
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    listed = await store.list(); recordGone = listed.every((record) => record.id !== recordId);
    if (recordGone || attempt === attempts) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
  let referencesGone = hidden?.referencesGone ?? true;
  if (connector !== undefined) {
    referencesGone = referencesGone && (await connector.listLinks()).every((link) => link.sourceId !== recordId && link.targetId !== recordId);
    const exempt = await memoryTombstoneAuditEntryIds(connector); const logged = await connector.listOperations(); opLogResidual = logged.some((operation) => memoryOperationHasErasureResidual(operation, recordId, exempt, copy)); const opLogText = logged.some((operation) => memoryOperationHoldsErasedText(operation, recordId, target?.content ?? parkedTarget?.[0]?.content, copy)); keyedCopy = opLogResidual ? undefined : erasureKeyedCopyHeld(copy, recordId, await store.list()); /* a live copy names the cause before its own write's entry does */ heldTextResidual = !opLogResidual && (opLogText || keyedCopy !== undefined); /* v3.8 fold (f3235d83 ruling 4): another record's entry in the erased place that the erase left holding the erased text counts; a keyed copy counts only in a record the erasure could own or one derived from the subject, and gives its own reason */ auditContentResidual ||= opLogResidual || heldTextResidual; // the store's own tombstone entries keep their audit fields
  }
  const damaged = hidden?.damaged ?? await damagedSidecarResidual(store, recordId); // a file moved aside that is not provably free of the erased id and text keeps the erase unverified (a tenant view asks its own store about its own id)
  const physicalResidual = (reportsPhysicalErasureResidual(store) && store.physicalErasureResidual()) || damaged.count > 0;
  const tombstoneGone = tombstoned !== true || !canListTombstones(store) || (await store.listTombstones({ allTenants: true })).every((t) => t.id !== recordId); const parked = await verifyParkedCopiesHeld(store, recordId, target, copy, listed, parkedTarget?.[0], (hidden !== undefined && Object.hasOwn(hidden, "notOwned")) || (checkHiddenLinks !== undefined && !deleted && tombstoned !== true)); /* v3.7 (C1, review #18081): the view's backing store is read only after the view owned and deleted the id */ /* v3.4: parked records too, and a parked target's text */ const tagCopy = verifyTagCopyHeld(recordId, target, copy, listed) || parked.tag || (target === undefined && tombstoned === true && parkedTarget === undefined); /* P1-8: own scope by ids; v3.2: also from the erased place when the record is not live; v3.6 item6-F1: a parked target whose text cannot be read in-store (a proxy of a tenant view) fails closed */ const factHeld = verifyDerivedFactHeld(recordId, target, copy, listed) || parked.fact; /* P1-10 */

  // Propagate GDPR Art. 17 erasure to any bound remote mirrors (e.g. remote Rust TrajectDB).
  // Fail closed: never claim verified: true if a configured mirror fails or retains residual hits!
  const remoteMirrors = collectRemoteMirrors(store, options.remoteMirrors);
  let remoteResidual = false;
  const remoteFailureDetails: string[] = [];
  if (remoteMirrors.length > 0) {
    const targetTenantId =
      target?.orgId ?? target?.workspaceId ?? target?.ownerId ?? target?.agentId;
    const targetContentSample =
      target !== undefined ? contentString(target.content) : undefined;
    const hadEpisodeMeta =
      target?.metadata !== undefined && Object.prototype.hasOwnProperty.call(target.metadata, "trajectEpisode");
    for (const mirror of remoteMirrors) {
      try {
        const res = await mirror.eraseAndVerify({
          recordId,
          ...(targetTenantId !== undefined ? { tenantId: targetTenantId } : {}),
          ...(targetContentSample !== undefined ? { contentSample: targetContentSample } : {}),
          hadEpisodeMeta
        });
        if (!res.verified) {
          remoteResidual = true;
          remoteFailureDetails.push(
            `${mirror.label}: ${res.detail ?? `unverified remote erasure (residualHits=${String(res.residualHits ?? "unknown")})`}`
          );
        }
      } catch (err) {
        remoteResidual = true;
        remoteFailureDetails.push(
          `${mirror.label}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  const verified = recordGone && tombstoneGone && referencesGone && !auditContentResidual && !physicalResidual && !tagCopy && !factHeld && !remoteResidual;

  const provenance = target !== undefined ? receiptProvenance(readMemoryProvenance(target), await receiptIdPseudonym(store, target)) : undefined; const erased = target !== undefined ? await erasedContentDigest(store, target.content) : undefined; const erasedDigest = erased?.digest; const digestUnresolved = erased?.unresolved === true;
  return markTenantRefusal(hidden, {
    protocol: OMEGA_MEMORY_DELETION_PROTOCOL,
    recordId,
    deletedAt: now(),
    found: target !== undefined || tombstoned === true,
    deleted,
    ...(target !== undefined ? { ...(erasedDigest !== undefined ? { contentSha256: erasedDigest } : {}), scope: target.scope } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
    cascadedLinkIds,
    danglingLinkIds,
    auditEntriesRedacted, auditContentResidual, ...(tombstoned === undefined || (!tombstoned && !supportsMemoryTombstones(store)) ? {} : { tombstonesErased: tombstoned && tombstoneGone ? 1 : 0 }), // a tenant view names the field only for a tombstone it owns, so a refused receipt looks like an unknown id's
    ...(hidden?.auditVerificationReason !== undefined ? { auditVerificationReason: hidden.auditVerificationReason } : digestUnresolved ? { auditVerificationReason: MEMORY_ERASED_DIGEST_UNRESOLVED_REASON } : opLogResidual ? { auditVerificationReason: MEMORY_ERASED_AUDIT_RESIDUAL_REASON } : tagCopy ? { auditVerificationReason: MEMORY_ERASED_TAG_COPY_REASON } : factHeld ? { auditVerificationReason: MEMORY_ERASED_DERIVED_FACT_REASON } : heldTextResidual ? { auditVerificationReason: keyedCopy ?? MEMORY_ERASED_AUDIT_RESIDUAL_REASON } : {}),
    physicalResidual, ...(damaged.count > 0 && damaged.reason !== undefined ? { physicalResidualReason: damaged.reason, physicalResidualReasons: [...(damaged.reasons ?? [damaged.reason])] } : {}),
    ...(digestPrune.refreshed > 0 ? { sessionDigestsRefreshed: digestPrune.refreshed } : {}),
    ...(digestPrune.removed > 0 ? { sessionDigestsRemoved: digestPrune.removed } : {}),
    ...(remoteResidual ? { remoteResidual: true, remoteResidualDetail: remoteFailureDetails.join("; ") } : {}),
    verified: verified && !digestUnresolved,
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
    ...(options.requestedBy !== undefined ? { requestedBy: options.requestedBy } : {})
  });
}))); }

/** Projects a deletion receipt into a JSON object, copying its arrays and omitting absent optional fields; does not verify or redact it. */
export function memoryDeletionReceiptToJson(receipt: MemoryDeletionReceipt): JsonObject {
  return {
    protocol: receipt.protocol,
    recordId: receipt.recordId,
    deletedAt: receipt.deletedAt,
    found: receipt.found,
    deleted: receipt.deleted,
    ...(receipt.contentSha256 !== undefined ? { contentSha256: receipt.contentSha256 } : {}),
    ...(ownField(receipt, "scope") !== undefined ? { scope: ownField(receipt, "scope")! } : {}),
    // the receipt holds no tag information (P1-8)
    ...(ownField(receipt, "provenance") !== undefined ? { provenance: ownField(receipt, "provenance") as unknown as JsonObject } : {}),
    cascadedLinkIds: [...receipt.cascadedLinkIds],
    danglingLinkIds: [...receipt.danglingLinkIds],
    auditEntriesRedacted: receipt.auditEntriesRedacted, auditContentResidual: receipt.auditContentResidual,
    ...(receipt.auditVerificationReason !== undefined ? { auditVerificationReason: receipt.auditVerificationReason } : {}),
    physicalResidual: receipt.physicalResidual, ...(receipt.physicalResidualReason !== undefined ? { physicalResidualReason: receipt.physicalResidualReason } : {}), ...(receipt.physicalResidualReasons !== undefined ? { physicalResidualReasons: [...receipt.physicalResidualReasons] } : {}), ...(receipt.tombstonesErased !== undefined ? { tombstonesErased: receipt.tombstonesErased } : {}),
    ...(receipt.sessionDigestsRefreshed !== undefined ? { sessionDigestsRefreshed: receipt.sessionDigestsRefreshed } : {}),
    ...(receipt.sessionDigestsRemoved !== undefined ? { sessionDigestsRemoved: receipt.sessionDigestsRemoved } : {}),
    ...(receipt.remoteResidual === true ? { remoteResidual: true } : {}),
    ...(receipt.remoteResidualDetail !== undefined ? { remoteResidualDetail: receipt.remoteResidualDetail } : {}),
    verified: receipt.verified,
    ...(receipt.reason !== undefined ? { reason: receipt.reason } : {}),
    ...(receipt.requestedBy !== undefined ? { requestedBy: receipt.requestedBy } : {}), ...(ownField(receipt, "setErase") === true ? { setErase: true } : {}) // a set erase receipt verified again after the whole set was erased
  };
}

/** One-line human summary for CLI/audit display. */
export function summarizeMemoryDeletionReceipt(receipt: MemoryDeletionReceipt): string {
  if (!receipt.found && receipt.verified && !receipt.auditContentResidual && !receipt.physicalResidual) {
    return `memory ${receipt.recordId} not found (already absent) — verified erased`;
  }
  // A tenant view that may not delete the id (unknown, another tenant's, or shared) prints one line for all three, so
  // the text says nothing about whether the id exists elsewhere. The receipt still reports verified: false.
  if (isTenantRefusal(receipt) && !receipt.deleted && receipt.cascadedLinkIds.length === 0 && receipt.danglingLinkIds.length === 0 && receipt.auditEntriesRedacted === 0) {
    const refused = [`memory ${receipt.recordId} NOT erased`, "this tenant may delete no record with this id, so nothing was erased", "this tenant's view cannot verify erasure for this id"];
    if (receipt.physicalResidual) refused.push("FILE RESIDUAL ⚠");
    return refused.join(" · ");
  }
  const parts = [
    `memory ${receipt.recordId} ${receipt.deleted ? "erased" : "NOT erased"}`,
    ...(receipt.contentSha256 !== undefined ? [`sha256=${receipt.contentSha256.slice(0, 12)}…`] : []),
    `links cascaded=${receipt.cascadedLinkIds.length}`
  ];
  if (receipt.danglingLinkIds.length > 0) parts.push(`DANGLING=${receipt.danglingLinkIds.length}`);
  parts.push(`audit redacted=${receipt.auditEntriesRedacted}`);
  if (receipt.auditContentResidual) parts.push("AUDIT RESIDUAL ⚠");
  if (receipt.physicalResidual) parts.push("FILE RESIDUAL ⚠");
  parts.push(receipt.verified ? "verified ✓" : "VERIFY FAILED ✗");
  return parts.join(" · ");
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "./internal/own-fields.js";
import { isTenantRefusal, markTenantRefusal, prepareTenantErasureCheck, tenantViewDeleteMark, tenantViewDeletedSince } from "./internal/tenant-erasure-check.js";
import { memoryOperationHasErasureResidual, memoryOperationHoldsErasedText, memoryTombstoneAuditEntryIds } from "./stores/memory-audit-erasure.js";
import { damagedSidecarResidual, memoryParkedRecords, runMemoryErasureCall, supportsMemoryTombstones, type MemoryTombstoneStore, type StoreResidualReason } from "./stores/memory-tombstones.js";
/** A store, or a tenant view over one, that can list the tombstones its caller may see (a view lists its own tenant's, whatever it is passed). */
function canListTombstones(store: MemoryStore): store is MemoryStore & Pick<MemoryTombstoneStore, "listTombstones"> {
  return typeof (store as unknown as { listTombstones?: unknown }).listTombstones === "function";
}
import { captureErasureCopyScope } from "./stores/memory-audit-erasure-copy.js"; // the erasure copy rule: at the end so that no line above moves

/** The receipt's keyed content digest for `content`; `unresolved` when the store's wrapper chain cannot be followed to a store (the receipt then fails closed). */
async function erasedContentDigest(store: MemoryStore, content: MemoryRecord["content"]): Promise<{ readonly digest?: string; readonly unresolved?: true }> {
  try {
    const digest = (await memoryStoreErasedDigester(store)).digest("contentSha256", sha256(contentString(content)));
    return digest === undefined ? {} : { digest };
  } catch (error) {
    if (error instanceof MemoryErasedDigestResolutionError) return { unresolved: true };
    throw error;
  }
}

// ---- R6 P1-1: a store file refused for a second hard link gives an unverified receipt, not a throw ----
import { StoreFileRefusedError } from "./store-file-write.js";

/**
 * Run the erase; when a store read refuses a file with a second hard link (the document, or the default keyfile: its records or key may be another
 * store's), answer a receipt that is not verified, with `physicalResidual` and the machine reason `hardlinked_store_file`, in place of the throw.
 * Nothing was read from that file, so nothing is claimed as found, deleted or redacted, and the audit is not certified.
 */
async function receiptOverHardlinkedRead(recordId: string, options: VerifiableDeleteOptions, run: () => Promise<MemoryDeletionReceipt>): Promise<MemoryDeletionReceipt> {
  try { return await run(); } catch (error) {
    if (!(error instanceof StoreFileRefusedError) || error.reason !== "target_is_hardlinked") throw error;
    return {
      protocol: OMEGA_MEMORY_DELETION_PROTOCOL, recordId, deletedAt: (options.now ?? (() => new Date().toISOString()))(), found: false, deleted: false,
      cascadedLinkIds: [], danglingLinkIds: [], auditEntriesRedacted: 0, auditContentResidual: true,
      physicalResidual: true, physicalResidualReason: "hardlinked_store_file", physicalResidualReasons: ["hardlinked_store_file"], verified: false,
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      ...(options.requestedBy !== undefined ? { requestedBy: options.requestedBy } : {})
    };
  }
}

// ---- v3.3: concurrent erases of one id on one store run one after another ----

/** The erase in progress per store object (the one the caller passed: a tenant view is its own key) and record id. */
const memoryErasesInProgress = new WeakMap<object, Map<string, Promise<unknown>>>();

/**
 * Runs `erase` after the previous erase of the same `recordId` on the same `store` object has settled (with a
 * result or a throw), so each receipt verifies its own finished erase. Different ids or store objects do not wait.
 * The entry goes when the last erase of the id ends.
 */
async function serializeMemoryErase<T>(store: object, recordId: string, erase: () => Promise<T>): Promise<T> {
  let byId = memoryErasesInProgress.get(store);
  if (byId === undefined) { byId = new Map(); memoryErasesInProgress.set(store, byId); }
  const previous = byId.get(recordId);
  const guarded = async (): Promise<T> => erase(); // a synchronous throw becomes a rejection
  const run = previous === undefined ? guarded() : previous.then(guarded, guarded); // the previous outcome is not passed on
  byId.set(recordId, run);
  try {
    return await run;
  } finally {
    if (byId.get(recordId) === run) byId.delete(recordId);
  }
}

/** Options for {@link verifiablyEraseMemoryBlock}. */
export interface VerifiableBlockEraseOptions {
  /** Copied onto the receipt. */
  readonly reason?: string;
  /** Copied onto the receipt. */
  readonly requestedBy?: string;
  /** Clock for `erasedAt`. */
  readonly now?: () => string;
}

/** Proof of a block erasure. It holds the block id and counts, not the block text. */
export interface MemoryBlockErasureReceipt {
  readonly protocol: typeof OMEGA_MEMORY_DELETION_PROTOCOL;
  readonly blockId: string;
  readonly erasedAt: string;
  /** The block existed when the erase ran. An id that matches nothing reads `found: false`. */
  readonly found: boolean;
  /** `block.*` log entries redacted to their audit envelope. */
  readonly auditEntriesRedacted: number;
  /** True when the store cannot erase blocks, or a `block.*` entry for the id still carries content after the erase. */
  readonly auditContentResidual: boolean;
  /**
   * True when the store reports that the erase left older page images on disk (a SQLite WAL whose checkpoint
   * a concurrent reader blocked), the same signal the record receipt reads. Retry the erase once readers close.
   */
  readonly physicalResidual: boolean;
  /** The block is absent on re-read, no `block.*` log entry for it carries content, and `physicalResidual` is false. */
  readonly verified: boolean;
  readonly reason?: string;
  readonly requestedBy?: string;
}

/**
 * Erase one memory block (a shared block, or a working-memory block an agent wrote) and read the store back.
 * The store must implement `eraseBlock` (`SupportsMemoryBlockErasure`); otherwise nothing is deleted and the
 * receipt reads `verified: false` with `auditContentResidual: true`.
 */
export async function verifiablyEraseMemoryBlock(store: MemoryStore, blockId: string, options: VerifiableBlockEraseOptions = {}): Promise<MemoryBlockErasureReceipt> {
  if (typeof blockId !== "string" || !blockId) throw new TypeError("verifiablyEraseMemoryBlock requires a block id.");
  const now = options.now ?? (() => new Date().toISOString());
  const connector = isMemoryConnector(store) ? store : undefined;
  let found = false, auditEntriesRedacted = 0, auditContentResidual = true, blockGone = false, physicalResidual = false;
  if (connector !== undefined && supportsMemoryBlockErasure(store)) {
    ({ found, auditEntriesRedacted } = await store.eraseBlock(blockId));
    blockGone = (await connector.listBlocks()).every((block) => block.id !== blockId);
    auditContentResidual = (await connector.listOperations()).some((op) => op.blockId === blockId && memoryBlockOperationHasContent(op));
    physicalResidual = reportsPhysicalErasureResidual(store) && store.physicalErasureResidual();
  }
  return {
    protocol: OMEGA_MEMORY_DELETION_PROTOCOL, blockId, erasedAt: now(), found, auditEntriesRedacted, auditContentResidual, physicalResidual,
    verified: blockGone && !auditContentResidual && !physicalResidual,
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
    ...(options.requestedBy !== undefined ? { requestedBy: options.requestedBy } : {})
  };
}

/** The receipt's copy of the erased record's provenance: content-free, with a keyed pseudonym in place of each id on a keyed store, no id on an unkeyed store, and no free-form `note` (P1-8, v3 F3, v3.2 RCPT-1). */
function receiptProvenance(provenance: MemoryWriteProvenance | undefined, pseudonym?: ProvenanceIdPseudonym): MemoryDeletionReceiptProvenance | undefined {
  if (provenance === undefined) return undefined;
  const kept = contentFreeProvenance(provenance, pseudonym); // defined at the end of the file so that no line above moves
  return kept;
}

// ---- P1-10 (release hotfix): conversation facts derived from an erased record ----

/** The value-free reason a receipt gives when a conversation fact derived from the erased record is still held in its tenant and scope (P1-10). */
const MEMORY_ERASED_DERIVED_FACT_REASON = "Erasure is incomplete: a conversation fact derived from the erased record is still held in its tenant and scope.";

/** The own data value at `key` of `container`: an accessor is not called and an inherited value is not read; undefined for anything else. */
function ownDataValue(container: unknown, key: string): unknown {
  if (container === null || typeof container !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(container, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

/**
 * True when a conversation fact's metadata (`metadata.fact`) names `id` as a supporting record: in `sourceRecordIds`, or as the `recordId`
 * of one of its `sourceSpans`. Such a fact is derived from record `id`, and its `fact.object` (writer-supplied text the write gate does not
 * screen) can carry that record's data. Own data only.
 */
function factSourceNamesId(metadata: unknown, id: string): boolean {
  const fact = ownDataValue(metadata, "fact");
  const ids = ownDataValue(fact, "sourceRecordIds"), spans = ownDataValue(fact, "sourceSpans");
  const listed = (list: unknown, read: (item: unknown) => unknown): boolean =>
    Array.isArray(list) && Array.from({ length: list.length }, (_, at) => read(ownDataValue(list, String(at)))).some((held) => held === id);
  return listed(ids, (item) => item) || listed(spans, (span) => ownDataValue(span, "recordId"));
}

/**
 * The records of `records`, other than `erased`, whose conversation fact names `erased.id` as a source and whose tenant and scope (scope and
 * organization, the one id the scope binds, held on both sides, the owner, and every other id both sides hold) equal the erased record's, a known organization on both sides ({@link erasurePositivelyPlaced}). A fact of another tenant, scope or of an
 * unknown organization is not selected and not erased; one in the caller's scope by ids that is not selected is counted by the verify (v3.4). A multi-source fact is selected when any of its sources is the erased record.
 */
function ownScopeDerivedFacts(erased: MemoryRecord, records: readonly MemoryRecord[], liveSingleOrg = false): MemoryRecord[] { // `liveSingleOrg`: the erase proved the single-organization rule (v3.1); `erased` and `records` are live records
  const identity = erasureIdentityOf(erased);
  if (identity === undefined) return [];
  return records.filter((record) => record.id !== erased.id && factSourceNamesId(ownField(record, "metadata"), erased.id) &&
    erasurePositivelyPlaced(identity, erasureIdentityOf(record), true, liveSingleOrg) && erasurePositivelyPlaced(identity, erasureIdentityOf(record), false, liveSingleOrg) && erasureIdentityOf(record)![2] === identity[2]); // v3.4 (W1): the full V31 compare: a known organization on both sides, the scope, the id the scope binds held and equal, every id both sides hold equal, and the same owner; a fact that differs in any of them is not erased (the verify counts it)
}

/** Erase, with the same audit redaction as the erased record, every conversation fact {@link ownScopeDerivedFacts} selects. */
async function eraseOwnScopeDerivedFacts(store: MemoryStore, target: MemoryRecord | undefined, redactContent: boolean, includeLinks: boolean, liveSingleOrg = false): Promise<void> {
  if (target === undefined) return; const listed = await store.list(); // v3.1: a record that carries an organization makes the rule stricter
  for (const fact of ownScopeDerivedFacts(target, listed, liveSingleOrg && !erasureDataCarriesOrg(listed))) {
    await store.delete(fact.id, { redactContent });
    if (redactContent && supportsMemoryOperationRedaction(store)) await store.redactMemoryOperations(fact.id, { includeLinks });
  }
}

// ---- v3 F3: the receipt carries no free string of the erased record's provenance ----

const RECEIPT_PROVENANCE_SOURCES: ReadonlySet<string> = new Set(["runtime", "learning", "tool", "conversation", "user", "unified-mind", "import", "society", "unknown"]);
const RECEIPT_CANONICAL_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/; // a year outside 0000 to 9999 has no four-digit form: it is dropped
const RECEIPT_ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * The provenance of the erased record as a deletion receipt carries it. `source`, `writtenAt` and `gateStatus` are present only when they hold a
 * permitted value. `writtenAt` is the canonical `toISOString` form of the instant. On a keyed store `writerAgentId`, `sessionId` and `reviewId` hold a pseudonym: the
 * lower-case hex HMAC-SHA256 (64 characters) of the field name and the id under an erasure subkey of the store's data key, bound to the erased record's own organization when it has one (an `orgId` absent, `null` or empty is none);
 * a dictionary does not recover the id, a holder of the key can confirm a guess, and so can a caller who puts and erases a record in that same organization (none: one with none), but no caller in another organization. A store with no data key drops the three fields.
 */
export interface MemoryDeletionReceiptProvenance {
  readonly protocol: typeof OMEGA_MEMORY_PROVENANCE_PROTOCOL;
  readonly source?: MemoryWriteSource;
  readonly writtenAt?: string;
  readonly writerAgentId?: string;
  readonly sessionId?: string;
  readonly reviewId?: string;
  readonly gateStatus?: MemoryWriteGateStatus;
}

/** The function that gives the receipt's pseudonym of a provenance id (see {@link memoryStoreProvenanceIdPseudonym}). */
type ProvenanceIdPseudonym = (field: string, id: string) => string;

/** The pseudonym function of the store's key, or `undefined` for a store with no key or a wrapper chain that cannot be followed (the ids are then dropped). */
async function receiptIdPseudonym(store: MemoryStore, record: MemoryRecord): Promise<ProvenanceIdPseudonym | undefined> {
  try { return await memoryStoreProvenanceIdPseudonym(store, ownField(record, "orgId")); } catch (error) {
    if (error instanceof MemoryErasedDigestResolutionError) return undefined;
    throw error;
  }
}

/**
 * The provenance a deletion receipt may carry: `protocol`; `source` only as a write source; `writtenAt` only as an ISO-8601 timestamp the engine reads as a
 * date, written as `toISOString` gives it; `gateStatus` only as admitted or ungated; and, only when `pseudonym` is given, a keyed pseudonym in place of
 * `writerAgentId`, `sessionId` and `reviewId` (with no key the three are dropped). Every other field, including `note`, is dropped, so no free string of the
 * record reaches the receipt.
 */
function contentFreeProvenance(provenance: MemoryWriteProvenance, pseudonym?: ProvenanceIdPseudonym): MemoryDeletionReceiptProvenance {
  const kept: { -readonly [K in keyof MemoryDeletionReceiptProvenance]: MemoryDeletionReceiptProvenance[K] } = { protocol: provenance.protocol };
  const source: unknown = ownField(provenance, "source"), writtenAt: unknown = ownField(provenance, "writtenAt"), gateStatus: unknown = ownField(provenance, "gateStatus");
  if (typeof source === "string" && RECEIPT_PROVENANCE_SOURCES.has(source)) kept.source = source as MemoryWriteSource;
  const instant = typeof writtenAt === "string" && RECEIPT_ISO_TIMESTAMP.test(writtenAt) ? Date.parse(writtenAt) : Number.NaN;
  if (Number.isFinite(instant) && RECEIPT_CANONICAL_TIMESTAMP.test(new Date(instant).toISOString())) kept.writtenAt = new Date(instant).toISOString();
  if (gateStatus === "admitted" || gateStatus === "ungated") kept.gateStatus = gateStatus;
  for (const name of ["writerAgentId", "sessionId", "reviewId"] as const) {
    const id: unknown = ownField(provenance, name);
    const held = typeof id === "string" ? pseudonym?.(name, id) : undefined;
    if (held !== undefined) kept[name] = held;
  }
  return kept;
}

// ---- v3.2: the verify of a tag copy and of a derived fact (fi-security ruling A) ----

/** The place a verify judges against: the live target's, else the captured place of an id that is not live (ids and scope, no content); `undefined` when the id cannot be placed. */
function verifyErasedPlace(target: MemoryRecord | undefined, copy: ErasureCopyScope | undefined): ErasureIdentity | undefined {
  return target !== undefined ? erasureIdentityOf(target) : copy?.identity;
}

/**
 * Whether a record of `listed` holds the erased id, or the erased text when the record is live, in its tags and is in the caller's own scope by ids
 * ({@link erasureCounts}: an unknown organization counts, a known different one does not). A record that is not live is judged by its captured
 * place and by id only; an id that cannot be placed is judged by id over every record `listed`. It writes nothing.
 */
function verifyTagCopyHeld(recordId: string, target: MemoryRecord | undefined, copy: ErasureCopyScope | undefined, listed: readonly MemoryRecord[]): boolean {
  return erasureTagCopyHeldBy(recordId, typeof target?.content === "string" ? target.content : "", verifyErasedPlace(target, copy), listed);
}

/** Whether a record of `listed` other than `recordId` holds a conversation fact that names `recordId` as a source and is counted ({@link verifyTagCopyHeld}: the same place rule). The facts an erase writes are the narrower {@link ownScopeDerivedFacts}. */
function verifyDerivedFactHeld(recordId: string, target: MemoryRecord | undefined, copy: ErasureCopyScope | undefined, listed: readonly MemoryRecord[]): boolean {
  const place = verifyErasedPlace(target, copy);
  return listed.some((record) => record.id !== recordId && factSourceNamesId(ownField(record, "metadata"), recordId) && (place === undefined || erasureIdentityOf(record) === undefined || erasureFactCounts(place, erasureIdentityOf(record)!))); // v3.7 (item 4): a same-organization other owner's user-scope fact counts too
}

// ---- v3.4: the tag check and the fact check read parked records too (STEER 2/3 preferred route, bar2-C2) ----

/** The method, on the stores this package makes, that answers the records parked in the store's tombstone layer, with their content. The symbol is not registered and not exported, but the method is defined on the exported prototypes, so code that holds a store can find it (Object.getOwnPropertySymbols) and call it: it answers only what that store holds. */
const VERIFY_PARKED_RECORDS: unique symbol = Symbol("omega.memory.erase-verify-parked-records");
for (const made of [InMemoryMemoryStore, FileMemoryStore]) {
  Object.defineProperty(made.prototype, VERIFY_PARKED_RECORDS, { configurable: true, writable: true, value: function (this: object): MemoryRecord[] { return memoryParkedRecords(this); } });
}

/**
 * The parked records of `store` whose ids are in `ids`, with their content, read in-store: through a tenant view, of the store it wraps (the caller
 * passes only ids the view's own `listTombstones` lists). `undefined` when they cannot be read: a store this package did not make, a wrapper chain that
 * cannot be followed, or a layer that cannot be read. Nothing is written; the content never leaves the verify.
 */
async function verifyParkedRecords(store: MemoryStore, ids: ReadonlySet<string>): Promise<MemoryRecord[] | undefined> {
  try {
    const backing = memoryErasedDigestBacking(store);
    const read: unknown = (backing as { readonly [VERIFY_PARKED_RECORDS]?: unknown })[VERIFY_PARKED_RECORDS];
    if (typeof read !== "function") return undefined;
    const held: unknown = (read as (this: object) => unknown).call(backing);
    return Array.isArray(held) ? (held as unknown[]).filter((record): record is MemoryRecord => ids.has(ownField(record as object, "id") as string)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a record parked in `store` (one its caller's `listTombstones` lists, other than `recordId`) holds a tag copy or a conversation fact of the
 * erased record, by the same place rule as live records ({@link verifyTagCopyHeld}, {@link verifyDerivedFactHeld}); and, for a `parkedTarget` (the erased
 * record was parked, read in-store before the erase), whether a live or parked record in its own place holds its text in a tag (bar2-C2). A parked entry in
 * the place whose content cannot be read counts for both checks (fail closed). It reads only and writes nothing; the answer is two booleans.
 */
async function verifyParkedCopiesHeld(store: MemoryStore, recordId: string, target: MemoryRecord | undefined, copy: ErasureCopyScope | undefined, listed: readonly MemoryRecord[], parkedTarget: MemoryRecord | undefined, refused = false): Promise<{ readonly tag: boolean; readonly fact: boolean }> { // `refused`: the tenant view may not delete the id (v3.7 C1): its backing store is not read
  const ownPlace = parkedTarget === undefined ? undefined : erasureIdentityOf(parkedTarget), ownText = typeof parkedTarget?.content === "string" ? parkedTarget.content : "";
  const textHeld = (records: readonly MemoryRecord[]): boolean => ownPlace !== undefined && ownText !== "" && erasureTagCopyHeldBy(recordId, ownText, ownPlace, records); // the parked target's text in its own place only: no clear compare outside it
  const ownFact = (records: readonly MemoryRecord[]): boolean => ownPlace !== undefined && verifyDerivedFactHeld(recordId, parkedTarget, undefined, records); // a parked target's facts, placed by its own parked copy
  let tag = textHeld(listed), fact = ownFact(listed);
  if (!canListTombstones(store)) return verifyViewBackingHeld(store, recordId, target, copy, parkedTarget, tag, fact, refused, new Set(listed.map((record) => ownField(record, "id")))); // v3.6 (b1w-V1, L3-1): through a tenant view, also what its backing store holds in the erased place
  const entries = (await store.listTombstones({ allTenants: true })).filter((entry) => ownField(entry, "id") !== recordId);
  if (entries.length === 0) return verifyViewBackingHeld(store, recordId, target, copy, parkedTarget, tag, fact, refused, new Set(listed.map((record) => ownField(record, "id"))));
  const records = await verifyParkedRecords(store, new Set(entries.map((entry) => ownField(entry, "id") as string))); if (records === undefined) return { tag: true, fact: true }; // v3.8b (V6): a parked read that fails (a throw, a layer that cannot be read) counts both checks as held
  const placed: ErasureCopyScope | undefined = copy ?? (ownPlace !== undefined ? { identity: ownPlace } : undefined), place = verifyErasedPlace(target, placed), read = new Set(records.map((record) => ownField(record, "id"))); // v3.6 (L3-3): a parked target with no captured place is placed by its own parked copy
  const unread = entries.some((entry) => { const at = erasureIdentityOf(entry); return !read.has(ownField(entry, "id")) && (place === undefined || at === undefined || erasureCounts(place, at) || (ownPlace !== undefined && erasureCounts(ownPlace, at))); }), unreadFact = unread || entries.some((entry) => { const at = erasureIdentityOf(entry); return !read.has(ownField(entry, "id")) && (place === undefined || at === undefined || erasureFactCounts(place, at) || (ownPlace !== undefined && erasureFactCounts(ownPlace, at))); }); // v3.8b (V6): an unread parked entry counts for the fact check by the Q3 fact rule
  tag ||= unread || verifyTagCopyHeld(recordId, target, placed, records) || textHeld(records);
  fact ||= unreadFact || verifyDerivedFactHeld(recordId, target, placed, records) || ownFact(records);
  return verifyViewBackingHeld(store, recordId, target, copy, parkedTarget, tag, fact, refused, new Set([...listed, ...entries].map((record) => ownField(record, "id"))));
}

// ---- v3.6 (b1w-V1, L3-1): through a tenant view, the verify also counts what the backing store holds in the erased place ----

/** The method, on the stores this package makes, that answers every live record of the store, read in-store with no read log. The symbol is not registered and not exported, but the method is defined on the exported prototypes, so code that holds a store can find it (Object.getOwnPropertySymbols) and call it: it answers only what that store holds (a tenant view does not carry it). */
const VERIFY_LIVE_RECORDS: unique symbol = Symbol("omega.memory.erase-verify-live-records");
for (const made of [InMemoryMemoryStore, FileMemoryStore]) {
  Object.defineProperty(made.prototype, VERIFY_LIVE_RECORDS, { configurable: true, writable: true, value: function (this: { listUnlogged(scope?: undefined, options?: { allTenants: true }): Promise<MemoryRecord[]> }): Promise<MemoryRecord[]> { return this.listUnlogged(undefined, { allTenants: true }); } });
}

/**
 * `tag` and `fact` (what the caller's own reads found), and, when `store` is a tenant view over a store this package made, what its backing store holds,
 * read in-store: a live record other than `recordId` with a conversation fact that names `recordId` (another owner's, or one with another id the scope
 * does not bind, that the view's `list()` hides: b1w-V1), and a parked record with a tag copy or such a fact (L3-1). Each is counted only when
 * {@link erasureCounts} places it against the erased place (the live target's, the captured place, else the parked target's own): an unknown organization
 * counts, a known different one does not. It reads only and writes nothing; the answer is two booleans, and nothing new is readable through the view.
 */
async function verifyViewBackingHeld(store: MemoryStore, recordId: string, target: MemoryRecord | undefined, copy: ErasureCopyScope | undefined, parkedTarget: MemoryRecord | undefined, tag: boolean, fact: boolean, refused = false, visible: ReadonlySet<unknown> = new Set()): Promise<{ readonly tag: boolean; readonly fact: boolean }> { // `visible`: the ids the caller's own reads listed (their tags were checked there)
  if ((tag && fact) || refused) return { tag, fact }; if (erasureViewUnresolved(store)) return { tag: true, fact: true }; // v3.7 (C1): a refused id reads nothing past the view, so its receipt does not depend on what another tenant holds; v3.8b (F3): a wrapper of a tenant view that is not the branded view (or a proxy of it) is refused: both checks count as held
  try {
    let backing: object = store; const viewOrg = erasureViewOrg(store)?.org; for (let depth = 0, next: object = memoryErasedDigestBacking(backing); depth <= 16 && next !== undefined; depth += 1) { if (next === backing) { const inner = erasureViewOrg(backing)?.inner; if (inner === undefined) break; next = inner; } backing = next; next = memoryErasedDigestBacking(backing); } // v3.7 (C1, C3): the caller's view, or a forwarding proxy of it, by its token
    if (backing === store || erasureIsTenantView(backing)) return erasureIsTenantView(store) || erasureIsTenantView(backing) ? { tag: true, fact: true } : { tag, fact }; // v3.7 (C3): a view whose backing store cannot be followed fails closed
    const placed = verifyErasedPlace(target, copy) ?? (parkedTarget === undefined ? undefined : erasureIdentityOf(parkedTarget)); if (placed === undefined) return { tag, fact };
    const place: ErasureIdentity = placed[1] === "" && viewOrg !== undefined && viewOrg !== "" ? [placed[0], viewOrg, placed[2], placed[3], placed[4], placed[5]] : placed; // v3.7 (C1): an org-less erased place is placed by the view's own organization, so a known other organization is not counted
    const readLive: unknown = (backing as { readonly [VERIFY_LIVE_RECORDS]?: unknown })[VERIFY_LIVE_RECORDS], readParked: unknown = (backing as { readonly [VERIFY_PARKED_RECORDS]?: unknown })[VERIFY_PARKED_RECORDS];
    const list: unknown = (backing as { readonly list?: unknown }).list, live: unknown = typeof readLive === "function" ? await (readLive as (this: object) => Promise<unknown>).call(backing) : typeof list === "function" ? await (list as (this: object, scope: undefined, options: { allTenants: true }) => Promise<unknown>).call(backing, undefined, { allTenants: true }) : undefined; // another store (a SQLite store): its list across tenants, as the copy capture reads it
    const parked: unknown = typeof readParked === "function" ? (readParked as (this: object) => unknown).call(backing) : undefined; if (!Array.isArray(live)) return { tag: true, fact: true }; // v3.7 (C3): live records that cannot be read fail closed
    const placedHere = (record: unknown): boolean => { const at = erasureIdentityOf(record); return ownField(record as object, "id") !== recordId && (at === undefined || erasureCounts(place, at)); };
    const facts = (records: unknown): boolean => Array.isArray(records) && records.some((record) => { if (record === null || typeof record !== "object" || ownField(record, "id") === recordId || !factSourceNamesId(ownField(record, "metadata"), recordId)) return false; const at = erasureIdentityOf(record); return at === undefined || erasureFactCounts(place, at); }); // v3.7 (item 4): the fact count rule
    const text = typeof target?.content === "string" ? target.content : typeof parkedTarget?.content === "string" ? parkedTarget.content : "";
    return {
      tag: tag || [live, parked].some((records) => Array.isArray(records) && erasureViewTagCopyHeld(recordId, text, place, (records as unknown[]).filter((record) => record !== null && typeof record === "object" && !visible.has(ownField(record, "id"))))), // v3.6 item5-F1: a live record's tag copy the view's list() hides counts too; v3.7 (C2, ruling A.2): text in clear only against a known equal organization
      fact: fact || facts(live) || facts(parked)
    };
  } catch {
    return { tag: true, fact: true }; // v3.7 (C3): a backing read that throws fails closed
  }
}

// ---- v3.8b (F3; fi-security ca4024d9, P2 EXISTING): a wrapper of a tenant view that is not the branded view is refused ----

/** The stores whose current erase a tenant view deleted for while the store is none of those views nor a proxy of one (a forwarding object), noted by that erase. */
const erasureViewForwarders = new WeakSet<object>();

/** Note `store` as a forwarder for this erase when tenant views deleted the id (`deleters`) and `store` is none of them and resolves to none by a view's token; otherwise clear the note. */
function erasureViewRefusal(store: object, deleters: readonly object[]): void {
  const own = erasureViewOrg(store);
  if (deleters.length > 0 && !deleters.some((view) => view === store || (own !== undefined && own === erasureViewOrg(view)))) erasureViewForwarders.add(store);
  else erasureViewForwarders.delete(store);
}

/**
 * Whether `store` stands for a tenant view the verify cannot resolve: a view is recognised only by its construction brand (or, through a proxy, by the
 * view's own token). An object whose prototype chain holds a view (`Object.create(view)`), and a forwarding object a view deleted for, are refused.
 */
function erasureViewUnresolved(store: object): boolean {
  try {
    if (erasureViewForwarders.has(store)) return true;
    if (erasureIsTenantView(store) || erasureViewOrg(store) !== undefined) return false;
    for (let proto: unknown = Object.getPrototypeOf(store), depth = 0; proto !== null && typeof proto === "object" && depth <= 64; proto = Object.getPrototypeOf(proto), depth += 1) if (erasureIsTenantView(proto) || erasureViewOrg(proto) !== undefined) return true;
    return false;
  } catch {
    return true;
  }
}

// ---- v3.8 H2 (LEAD STEER (2)(ii), fi-security ruling sealed 2026-11-27T21:25:17Z): a keyed store detects a copy of the erased text under another record ----

/**
 * (fi-security ruling 2026-11-30): the reason of a keyed copy (keyed stores only, no text read in clear) held by a live record of `records` other than `recordId` that the erasure could own or that derives from
 * the subject ({@link erasureKeyedCopyReason}); `undefined` when none holds one. A MAC that cannot be computed counts. A record of another owner with no provenance link to the subject is not read.
 */
function erasureKeyedCopyHeld(copy: ErasureCopyScope | undefined, recordId: string, records: readonly MemoryRecord[]): string | undefined {
  return erasureKeyedCopyReason(copy, recordId, records);
}

// ---- a set erase verifies copies inside one erase request ----

/** A receipt of {@link verifiablyDeleteMemories}: the receipt of {@link verifiablyDeleteMemory}, marked when the set erase verified it again. */
export interface MemorySetDeletionReceipt extends MemoryDeletionReceipt {
  /**
   * True when this record's own erase read `verified: false` while another record of the same request, still live then, held
   * byte-identical content ('s keyed copy rule), and the verify run once more after the whole set was erased passed.
   * Absent on every other receipt.
   */
  readonly setErase?: true;
}

/**
 * Erase a set of records as one request (for example one user's records), each with {@link verifiablyDeleteMemory} and the same
 * `options`, in input order. Erased one by one, the first of two records with byte-identical content reads `verified: false` while
 * the second is live. Here, a receipt that read `verified: false` with that copy signature (found and deleted; no dangling link,
 * file residue or tenant refusal; the audit-residual reason) while another id of the request held the same content is verified once
 * more after the whole set is erased: the verify of {@link verifiablyDeleteMemory} runs again on the id, and the operation log is
 * read again for an entry that holds the erased text or the id's residue, with the text and the erased place taken before the
 * erase (a verify of an id that is gone has no text to compare). When both pass, the receipt reads `verified: true`,
 * `auditContentResidual: false` and `setErase: true`, its `auditVerificationReason` is dropped, and `auditEntriesRedacted` adds the
 * entries the second verify redacted. Every other receipt is returned as its erase gave it: a copy held by a record outside the set,
 * or a failure with any other cause, keeps `verified: false`. Returns one receipt per id, in input order; an id repeated in
 * `recordIds` is erased once and each of its positions gets that receipt.
 */
export async function verifiablyDeleteMemories(
  store: MemoryStore,
  recordIds: readonly string[],
  options: VerifiableDeleteOptions = {}
): Promise<MemorySetDeletionReceipt[]> {
  const ids = [...new Set(recordIds)];
  const requested = new Set(ids);
  const connector = isMemoryConnector(store) ? store : undefined;
  const before = new Map<string, MemoryRecord>(); // the caller's view of the requested records before the erase, compared in memory only
  if (ids.length > 0 && connector !== undefined) for (const record of await store.list()) if (requested.has(record.id)) before.set(record.id, record);
  const receipts = new Map<string, MemorySetDeletionReceipt>();
  const copyHeldInSet = new Map<string, ErasureCopyScope | undefined>(); // id -> its erased place, captured before its erase
  for (const recordId of ids) {
    const target = before.get(recordId), content = target === undefined ? undefined : contentString(target.content);
    if (content !== undefined && ids.some((other) => other !== recordId && !receipts.has(other) && before.has(other) && contentString(before.get(other)!.content) === content)) copyHeldInSet.set(recordId, await captureErasureCopyScope(store, recordId));
    receipts.set(recordId, await verifiablyDeleteMemory(store, recordId, options));
  }
  for (const [recordId, copy] of copyHeldInSet) {
    const first = receipts.get(recordId)!;
    if (connector === undefined || copy?.mac === undefined || !setEraseCopySignature(first, options)) continue;
    const again = await verifiablyDeleteMemory(store, recordId, options);
    if (!again.verified || again.auditContentResidual || again.physicalResidual) continue;
    const exempt = await memoryTombstoneAuditEntryIds(connector), text = before.get(recordId)!.content;
    if ((await connector.listOperations()).some((operation) => memoryOperationHasErasureResidual(operation, recordId, exempt, copy) || memoryOperationHoldsErasedText(operation, recordId, text, copy))) continue;
    const { auditVerificationReason: _copyReason, ...kept } = first;
    receipts.set(recordId, { ...kept, auditEntriesRedacted: first.auditEntriesRedacted + again.auditEntriesRedacted, auditContentResidual: false, verified: true, setErase: true });
  }
  return recordIds.map((recordId) => receipts.get(recordId)!);
}

/** Whether `receipt` failed with the signature's keyed copy rule gives a record that was found and deleted: the audit-residual reason and nothing else. */
function setEraseCopySignature(receipt: MemoryDeletionReceipt, options: VerifiableDeleteOptions): boolean {
  return !receipt.verified && receipt.found && receipt.deleted && options.redactAuditContent !== false && receipt.contentSha256 !== undefined
    && receipt.danglingLinkIds.length === 0 && !receipt.physicalResidual && receipt.physicalResidualReason === undefined
    && receipt.auditContentResidual && MEMORY_ERASED_HELD_TEXT_REASONS.includes(receipt.auditVerificationReason ?? "") && !isTenantRefusal(receipt); // the op-log reason, or a keyed copy's own reason
}

// ---- (fi-security ruling 2026-11-30): the keyed-copy check counts only records the erasure could own, or records derived from the subject ----

import { erasureCouldOwn, erasureDerivedFromIds, erasureSubjectRecord } from "./stores/memory-audit-erasure-copy.js"; // at the end so that no line above moves

/** The value-free reason a receipt gives when another live record of the erased record's owner, workspace or session holds the erased text. */
export const MEMORY_ERASED_KEYED_COPY_REASON = "Erasure is incomplete: another record of the erased record's owner, workspace or session still holds the erased text.";
/** The value-free reason a receipt gives when a live record whose provenance links to the erased record (or to another record of its owner) holds the erased text. */
export const MEMORY_ERASED_DERIVED_COPY_REASON = "Erasure is incomplete: a record derived from the erased record still holds the erased text.";
/** The reasons of a receipt that failed on held text alone: the op-log reason, and the two keyed-copy reasons. */
const MEMORY_ERASED_HELD_TEXT_REASONS: readonly string[] = [MEMORY_ERASED_AUDIT_RESIDUAL_REASON, MEMORY_ERASED_KEYED_COPY_REASON, MEMORY_ERASED_DERIVED_COPY_REASON];

/**
 * The reason of the first keyed copy of the erased content (`copy.mac`) held by a live record of `records` other than `recordId` that counts
 * under the ruling: {@link MEMORY_ERASED_DERIVED_COPY_REASON} for a record, whatever its owner, whose provenance names the erased id
 * or another record of the erased record's owner; else {@link MEMORY_ERASED_KEYED_COPY_REASON} for a record the erasure could own
 * ({@link erasureCouldOwn}); a record whose place cannot be told counts there too. A record of another owner with no such link is not compared,
 * so the receipt holds nothing about it. `undefined` on a store without key material or when no record counts.
 */
function erasureKeyedCopyReason(copy: ErasureCopyScope | undefined, recordId: string, records: readonly MemoryRecord[]): string | undefined {
  const macOf = copy?.macOf;
  if (copy?.mac === undefined || macOf === undefined) return undefined;
  const erased = copy.identity;
  const subject = (id: string): boolean => erasureSubjectRecord(copy, recordId, id);
  let reason: string | undefined;
  for (const record of records) {
    if (record.id === recordId) continue;
    const derived = erasureDerivedFromIds(ownDataValue(record, "metadata")).some(subject), place = erasureIdentityOf(record);
    if (!derived && place !== undefined && !erasureCouldOwn(erased, place)) continue; // another owner's own record: not read, not reported
    let held: boolean;
    try { held = macOf(typeof record.content === "string" ? record.content : JSON.stringify(record.content)) === copy.mac; } catch { held = true; }
    if (!held) continue;
    if (derived) return MEMORY_ERASED_DERIVED_COPY_REASON;
    reason = MEMORY_ERASED_KEYED_COPY_REASON;
  }
  return reason;
}

// ---- S8: a receipt re-checked against the store as it reads at the call (after a restart) ----

/** The fields of a written receipt that {@link recheckMemoryDeletionReceipt} reads: a record receipt's id and keyed digest, or a block receipt's id. */
export interface MemoryDeletionReceiptRecheckInput {
  readonly recordId?: string;
  readonly blockId?: string;
  readonly found?: boolean;
  readonly contentSha256?: string;
  /** The receipt's own verdict: `false` when its erase could not verify (a copy, a tag copy, a derived fact or residue it found). */
  readonly verified?: boolean;
}

/** What {@link recheckMemoryDeletionReceipt} found. Ids and counts only: no record text, and no digest. */
export interface MemoryDeletionReceiptRecheck {
  /** The receipt's record id or block id. */
  readonly id: string;
  readonly kind: "record" | "block";
  /** The id is live in the store again, or parked (an evicted record). */
  readonly idPresent: boolean;
  /** Ids of the live and parked records whose content or a tag has the receipt's keyed digest (a copy of the erased text under another id). */
  readonly heldBy: readonly string[];
  /** Operation-log entries that hold the erased id's content, or content with the receipt's keyed digest. */
  readonly operationsHolding: number;
  /** False when the receipt names an erased record with no keyed digest this store can compare (a store with no data key, or a receipt with none): copies cannot be looked for, so it does not verify. */
  readonly digestCompared: boolean;
  /** The store reports bytes its files may retain (the receipt's `physicalResidual` signal). */
  readonly physicalResidual: boolean;
  /**
   * The receipt reads `verified: false`: its erase found a copy, a tag copy, a derived fact or residue that this re-check cannot
   * look for from the receipt alone (a copy inside a longer text, for example), so the receipt does not verify. Erase the copy,
   * then write a new receipt (`verifiablyDeleteMemory` on the id gives a verified one for an id that is gone).
   */
  readonly receiptUnverified: boolean;
  /** Nothing above was found, and every check could run. */
  readonly verified: boolean;
}

/**
 * Re-check a written deletion receipt against `store` as it reads at this call, for example after a restart: the receipt's id is
 * absent (no live record, no parked record, no block), no live or parked record holds content whose keyed digest is the receipt's
 * `contentSha256` (the digest {@link verifiablyDeleteMemory} wrote, made again under the store's data key), and no operation-log entry
 * holds the erased id's content (the verify's residual rule) or content or a tag with that digest, and the receipt itself reads
 * `verified: true` (a receipt its erase wrote at `verified: false` does not verify here). Nothing is erased or written. A record
 * receipt that names a record that was found carries a keyed digest; when it has none, or the store has no data key, copies cannot
 * be looked for and the result reads `verified: false` with `digestCompared: false`.
 */
export async function recheckMemoryDeletionReceipt(store: MemoryStore, receipt: MemoryDeletionReceiptRecheckInput): Promise<MemoryDeletionReceiptRecheck> {
  const connector = isMemoryConnector(store) ? store : undefined;
  const physicalResidual = reportsPhysicalErasureResidual(store) && store.physicalErasureResidual();
  const logged = connector !== undefined ? await connector.listOperations() : [];
  if (typeof receipt.blockId === "string" && receipt.blockId !== "" && typeof receipt.recordId !== "string") {
    const blockId = receipt.blockId;
    const idPresent = connector !== undefined && (await connector.listBlocks()).some((block) => block.id === blockId);
    const operationsHolding = logged.filter((operation) => operation.blockId === blockId && memoryBlockOperationHasContent(operation)).length;
    const receiptUnverified = receipt.verified !== true;
    return { id: blockId, kind: "block", idPresent, heldBy: [], operationsHolding, digestCompared: true, physicalResidual, receiptUnverified, verified: connector !== undefined && !idPresent && operationsHolding === 0 && !physicalResidual && !receiptUnverified };
  }
  const recordId = typeof receipt.recordId === "string" ? receipt.recordId : "";
  const live = await store.list(undefined, { allTenants: true });
  const parkedIds = canListTombstones(store) ? (await store.listTombstones({ allTenants: true })).map((tombstone) => tombstone.id) : [];
  const parked = parkedIds.length > 0 ? await verifyParkedRecords(store, new Set(parkedIds)) : [];
  const idPresent = recordId === "" || live.some((record) => record.id === recordId) || parkedIds.includes(recordId);
  const digest = typeof receipt.contentSha256 === "string" && /^[0-9a-f]{64}$/u.test(receipt.contentSha256) ? receipt.contentSha256 : undefined;
  const digester = await memoryStoreErasedDigester(store);
  const digestCompared = receipt.found === false ? digest === undefined || digester.keyed : digest !== undefined && digester.keyed;
  const holdsDigest = (content: unknown): boolean => digest !== undefined && digester.keyed && content !== undefined
    && digester.digest("contentSha256", sha256(contentString(content as MemoryRecord["content"]))) === digest;
  const tagsOf = (value: unknown): unknown[] => (Array.isArray(value) ? value.filter((tag) => typeof tag === "string") : []);
  const heldBy = [...live, ...(parked ?? [])].filter((record) => record.id !== recordId && [record.content, ...tagsOf(record.tags)].some(holdsDigest)).map((record) => record.id);
  const exempt = connector !== undefined ? await memoryTombstoneAuditEntryIds(connector) : new Set<string>();
  const operationsHolding = logged.filter((operation) => memoryOperationHasErasureResidual(operation, recordId, exempt)
    || [operation.before, operation.after].some((snapshot) => snapshot !== null && typeof snapshot === "object" && [(snapshot as JsonObject)["content"], ...tagsOf((snapshot as JsonObject)["tags"])].some(holdsDigest))).length;
  const parkedUnread = parkedIds.length > 0 && parked === undefined;
  const receiptUnverified = receipt.verified !== true;
  return {
    id: recordId, kind: "record", idPresent, heldBy, operationsHolding, digestCompared, physicalResidual, receiptUnverified,
    verified: !idPresent && heldBy.length === 0 && operationsHolding === 0 && digestCompared && !physicalResidual && !parkedUnread && !receiptUnverified
  };
}
