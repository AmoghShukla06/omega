// Omega Agent Harness OS - durable society ledger + live snapshot.
//
// Society state persists through a small store port. The default store keeps the append-only JSONL
// audit trail plus an atomic live snapshot; the SQLite and Postgres stores keep all society ledgers
// and snapshots in a DB. The snapshot is the recovery image used on boot, so queued society work can
// still find roster/assignments after a daemon restart instead of rebooting into an empty scheduler.

import { statSync } from "node:fs";
import {
  createSocietyScheduler,
  isTerminalAssignmentStatus,
  type Assignment,
  type CommitmentReceipt,
  type CommitmentRecord,
  type SocietyEvent,
  type SocietyScheduler,
  type SocietySchedulerSnapshot,
  type SocietyWorkItem,
} from "../../harness-os-society-scheduler.js";
import { ownField } from "../../own-fields.js";
import type { JsonObject } from "../../types.js";
import { withJsonlLogLock } from "./jsonl-log-lock.js";
import { getSocietySchedulerFastPersistenceHooks } from "../society/live-snapshot-internal.js";
import { OMEGA_COMMITMENT_RECEIPT_PROTOCOL } from "../society/constants.js";
import { appendJsonlSync, readJsonSync, readJsonlSync, writeJsonAtomicSync } from "./persistence.js";

/** Durable society persistence port. One implementation may serve many society ids. */
export interface SocietyPersistenceStore {
  loadSnapshot(societyId: string): SocietySchedulerSnapshot | undefined;
  loadLedger(societyId: string): readonly SocietyEvent[];
  listSummaries?(): readonly SocietyPersistenceSummary[];
  persist(societyId: string, events: readonly SocietyEvent[], snapshot: SocietySchedulerSnapshot): void;
  close?(): void;
}

/** Durable society ledger summary used for discovery without materializing schedulers. */
export interface SocietyPersistenceSummary {
  readonly id: string;
  readonly events: number;
  readonly lastEventAt?: string;
}

/** Method names on the scheduler that can grow the ledger; a persist-check follows each. */
const LEDGER_GROWING_METHODS: ReadonlySet<string> = new Set([
  "spawn",
  "admit",
  "scaleUp",
  "assign", "reassignUnavailable",
  "acceptAssignment",
  "startAssignment",
  "completeAssignment",
  "recordMessage",
  "fulfillCommitment",
  "detectBreaches",
  "rebalance",
  "pause",
  "setCapacity",
  "resume",
  "remove",
  "scaleDown"
]);

/**
 * Wrap a society scheduler so every new ledger event is appended synchronously and the whole live
 * scheduler snapshot is persisted. Events already persisted (by seq within this session) are not
 * re-appended.
 */
export function createDurableSociety(inner: SocietyScheduler, ledgerPath: string, snapshotPath: string): SocietyScheduler;
export function createDurableSociety(inner: SocietyScheduler, store: SocietyPersistenceStore): SocietyScheduler;
export function createDurableSociety(
  inner: SocietyScheduler,
  ledgerPathOrStore: string | SocietyPersistenceStore,
  snapshotPath?: string,
): SocietyScheduler {
  const store =
    typeof ledgerPathOrStore === "string"
      ? createFileSocietyPersistenceStore(ledgerPathOrStore, requireSnapshotPath(snapshotPath))
      : ledgerPathOrStore;
  const fastHooks = getSocietySchedulerFastPersistenceHooks(inner);
  const fileStore = isFileSocietyPersistenceStore(store);
  const societyId = inner.getSocietyId();
  const initialLedger = inner.getLedger();
  const unprunableLegacy = createUnprunableState(initialLedger);
  let lastSeq = maxLedgerSeq(initialLedger);
  const persistNew = (): void => {
    const events = lastSeq < 0 ? inner.getLedger() : inner.getLedger(lastSeq);
    trackUnprunableLegacyEvents(events, unprunableLegacy);
    if (fileStore && fastHooks !== undefined) {
      const compact = mergeLegacyWorkIntoCompactSnapshot(fastHooks.liveSnapshot(), () => inner.snapshot(), unprunableLegacy);
      store.persistCompact(societyId, events, compact, fastHooks.getEventBySeq);
    } else if (fileStore) {
      const full = inner.snapshot();
      const compactBase: SocietySchedulerSnapshot = {
        ...full,
        assignments: full.assignments.filter((a) => !isTerminalAssignmentStatus(a.status)),
        commitments: full.commitments.filter((c) => c.status === "open"),
        ledger: full.ledger.length > 64 ? full.ledger.slice(-64) : [...full.ledger],
      };
      const compact = mergeLegacyWorkIntoCompactSnapshot(compactBase, () => full, unprunableLegacy);
      const bySeq = new Map<number, SocietyEvent>();
      for (const e of full.ledger) {
        if (typeof e.seq === "number") bySeq.set(e.seq, e);
      }
      store.persistCompact(societyId, events, compact, (seq) => bySeq.get(seq));
    } else {
      store.persist(societyId, events, inner.snapshot());
    }
    const last = events[events.length - 1];
    if (last?.seq !== undefined) {
      lastSeq = last.seq;
    }
  };
  return new Proxy(inner, {
    get(target, prop, receiver): unknown {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") {
        return value;
      }
      const bound = (value as (...args: unknown[]) => unknown).bind(target);
      if (typeof prop === "string" && LEDGER_GROWING_METHODS.has(prop)) {
        return (...args: unknown[]): unknown => {
          const out = bound(...args);
          persistNew();
          return out;
        };
      }
      return bound;
    }
  }) as SocietyScheduler;
}

function maxLedgerSeq(events: readonly SocietyEvent[]): number {
  return events.reduce((max, event) => Math.max(max, event.seq ?? -1), -1);
}

/** Build a durable society, booting from its live snapshot when present. */
export function loadDurableSociety(options: {
  readonly societyId: string;
  readonly ledgerPath?: string;
  readonly snapshotPath?: string;
  readonly store?: SocietyPersistenceStore;
  readonly nowIso?: () => string;
}): SocietyScheduler {
  const store =
    options.store ??
    createFileSocietyPersistenceStore(
      requirePath(options.ledgerPath, "ledgerPath"),
      requirePath(options.snapshotPath, "snapshotPath"),
    );
  const rawSnapshot = store.loadSnapshot(options.societyId);
  const snapshot = hydrateSnapshotLedger(rawSnapshot, () => store.loadLedger(options.societyId));
  const inner = createSocietyScheduler({
    societyId: options.societyId,
    ...(options.nowIso !== undefined ? { nowIso: options.nowIso } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
  });
  return createDurableSociety(inner, store);
}

/**
 * Read the durable, append-only society audit ledger for one society across all
 * sessions (torn last line tolerated). This is the inspectable history; live scheduler
 * rehydration uses the adjacent atomic snapshot.
 */
export function readSocietyLedger(ledgerPath: string): readonly SocietyEvent[] {
  return readJsonlSync<SocietyEvent>(ledgerPath).records;
}

/** Read one society's durable audit ledger from an injected store. */
export function readSocietyLedgerFromStore(store: SocietyPersistenceStore, societyId: string): readonly SocietyEvent[] {
  return store.loadLedger(societyId);
}

export function summarizeSocietyLedger(events: readonly SocietyEvent[]): SocietyPersistenceSummary | undefined {
  const first = events[0];
  const id = typeof first?.societyId === "string" && first.societyId.length > 0 ? first.societyId : undefined;
  if (id === undefined) {
    return undefined;
  }
  const last = events[events.length - 1];
  const lastEventAt = typeof last?.at === "string" ? last.at : undefined;
  return { id, events: events.length, ...(lastEventAt !== undefined ? { lastEventAt } : {}) };
}

interface FileSocietyPersistenceStore extends SocietyPersistenceStore {
  readonly __compactFileStore: true;
  persistCompact(
    societyId: string,
    events: readonly SocietyEvent[],
    snapshot: SocietySchedulerSnapshot,
    getEventBySeq: (seq: number) => SocietyEvent | undefined
  ): void;
}

function isFileSocietyPersistenceStore(store: SocietyPersistenceStore): store is FileSocietyPersistenceStore {
  return "__compactFileStore" in store && (store as FileSocietyPersistenceStore).__compactFileStore === true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((entry): entry is string => typeof entry === "string");
  return out.length === value.length ? out : undefined;
}

function asCommitmentReceipt(value: unknown): CommitmentReceipt | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (
    typeof value.id !== "string" ||
    !isPlainRecord(value.committer) ||
    typeof value.committer.id !== "string" ||
    typeof value.workItem !== "string" ||
    !Array.isArray(value.evidenceExpected) ||
    typeof value.createdAt !== "string"
  ) {
    return undefined;
  }
  return value as unknown as CommitmentReceipt;
}

function workItemFromPayload(payload: JsonObject | undefined, fallbackId: string, fallbackDesc?: string): SocietyWorkItem {
  const rawVal = payload !== undefined ? ownField(payload, "workItem") : undefined;
  const raw = isPlainRecord(rawVal) ? rawVal : undefined;
  const rawId = raw !== undefined ? ownField(raw, "id") : undefined;
  const rawDesc = raw !== undefined ? ownField(raw, "description") : undefined;
  const rawMeta = raw !== undefined ? ownField(raw, "metadata") : undefined;
  const id = typeof rawId === "string" && rawId.length > 0 ? rawId : fallbackId;
  const description =
    typeof rawDesc === "string" && rawDesc.length > 0
      ? rawDesc
      : fallbackDesc !== undefined && fallbackDesc.length > 0
        ? fallbackDesc
        : id;
  return isPlainRecord(rawMeta)
    ? { id, description, metadata: rawMeta as JsonObject }
    : { id, description };
}

interface UnprunableLegacyIds {
  readonly assignmentIds: Set<string>;
  readonly commitmentIds: Set<string>;
  readonly legacyWorkIds: Set<string>;
}

function trackUnprunableLegacyEvents(events: readonly SocietyEvent[], state: UnprunableLegacyIds): void {
  for (const event of events) {
    const payload = event.payload;
    if (event.kind === "schedule" && event.scheduleAction === "assign") {
      const assignmentId = payload !== undefined ? ownField(payload, "assignmentId") : undefined;
      const workItemId = payload !== undefined ? ownField(payload, "workItemId") : undefined;
      const resolvedWorkId = typeof workItemId === "string" ? workItemId : event.commitment?.workItem;
      const payloadWorkItem = payload !== undefined ? ownField(payload, "workItem") : undefined;
      if (typeof assignmentId === "string" && !isPlainRecord(payloadWorkItem)) {
        state.assignmentIds.add(assignmentId);
        if (typeof resolvedWorkId === "string") state.legacyWorkIds.add(resolvedWorkId);
      }
    } else if (event.kind === "handoff") {
      const workItemId = payload !== undefined ? ownField(payload, "workItemId") : undefined;
      const resolvedWorkId = typeof workItemId === "string" ? workItemId : event.handoff?.workItem;
      const newAssignmentId = payload !== undefined ? ownField(payload, "newAssignmentId") : undefined;
      const newCommitmentId = payload !== undefined ? ownField(payload, "newCommitmentId") : undefined;
      const newCommitment = payload !== undefined ? ownField(payload, "newCommitment") : undefined;
      const missingNewCommitment = !isPlainRecord(newCommitment);
      const isLegacyChain = missingNewCommitment || (typeof resolvedWorkId === "string" && state.legacyWorkIds.has(resolvedWorkId));
      if (isLegacyChain && typeof newAssignmentId === "string") {
        state.assignmentIds.add(newAssignmentId);
      }
      if (missingNewCommitment && typeof newCommitmentId === "string") {
        state.commitmentIds.add(newCommitmentId);
      }
    }
  }
}

function createUnprunableState(events: readonly SocietyEvent[]): UnprunableLegacyIds {
  const state: UnprunableLegacyIds = {
    assignmentIds: new Set<string>(),
    commitmentIds: new Set<string>(),
    legacyWorkIds: new Set<string>(),
  };
  trackUnprunableLegacyEvents(events, state);
  return state;
}

function mergeLegacyWorkIntoCompactSnapshot(
  compact: SocietySchedulerSnapshot,
  fullSnapshot: () => SocietySchedulerSnapshot,
  legacy: UnprunableLegacyIds
): SocietySchedulerSnapshot {
  if (legacy.assignmentIds.size === 0 && legacy.commitmentIds.size === 0) return compact;
  const full = fullSnapshot();
  const seenAssignments = new Set(compact.assignments.map((a) => a.id));
  const extraAssignments: Assignment[] = [];
  for (const assignment of full.assignments) {
    if (legacy.assignmentIds.has(assignment.id) && !seenAssignments.has(assignment.id)) {
      extraAssignments.push(assignment);
      seenAssignments.add(assignment.id);
    }
  }
  const seenCommitments = new Set(compact.commitments.map((c) => c.receipt.id));
  const extraCommitments: CommitmentRecord[] = [];
  for (const commitment of full.commitments) {
    if (legacy.commitmentIds.has(commitment.receipt.id) && !seenCommitments.has(commitment.receipt.id)) {
      extraCommitments.push(commitment);
      seenCommitments.add(commitment.receipt.id);
    }
  }
  if (extraAssignments.length === 0 && extraCommitments.length === 0) return compact;
  return {
    ...compact,
    assignments: [...extraAssignments, ...compact.assignments],
    commitments: [...extraCommitments, ...compact.commitments],
  };
}

function reconstructClosedWorkFromLedger(
  snapshot: SocietySchedulerSnapshot,
  events: readonly SocietyEvent[]
): { readonly assignments: readonly Assignment[]; readonly commitments: readonly CommitmentRecord[] } {
  const liveAssignments = new Map<string, Assignment>(snapshot.assignments.map((a) => [a.id, a]));
  const trackedAssignments = new Map<string, Assignment>();
  const openAssignmentIdByWork = new Map<string, string>();
  const trackedCommitments = new Map<string, CommitmentRecord>();

  const releaseCommitmentById = (commitmentId: string | undefined, at: string): void => {
    if (commitmentId === undefined) return;
    const existing = trackedCommitments.get(commitmentId);
    if (existing !== undefined && existing.status === "open") {
      trackedCommitments.set(commitmentId, { ...existing, status: "released", releasedAt: at });
    }
  };

  for (const event of events) {
    const payload = event.payload;
    if (event.kind === "schedule") {
      if (event.scheduleAction === "assign") {
        const assignmentId = typeof payload?.assignmentId === "string" ? payload.assignmentId : undefined;
        const memberId = typeof payload?.memberId === "string" ? payload.memberId : undefined;
        const workItemId = typeof payload?.workItemId === "string" ? payload.workItemId : event.commitment?.workItem;
        if (assignmentId !== undefined && memberId !== undefined && workItemId !== undefined) {
          const evidenceDesc = event.commitment?.evidenceExpected[0]?.replace(/^Completed deliverable for:\s*/, "");
          const liveSnapshotAssignment = liveAssignments.get(assignmentId);
          const workItem = liveSnapshotAssignment?.workItem ?? workItemFromPayload(payload, workItemId, evidenceDesc);
          const assignment: Assignment = {
            id: assignmentId,
            workItem,
            memberId,
            status: "assigned",
            assignedAt: event.at,
            updatedAt: event.at,
            ...(event.commitment !== undefined ? { commitmentId: event.commitment.id } : {}),
          };
          trackedAssignments.set(assignmentId, assignment);
          openAssignmentIdByWork.set(workItem.id, assignmentId);
        }
        if (event.commitment !== undefined) {
          trackedCommitments.set(event.commitment.id, { receipt: event.commitment, status: "open" });
        }
      } else if (event.scheduleAction === "accept" || event.scheduleAction === "start" || event.scheduleAction === "complete") {
        const assignmentId = typeof payload?.assignmentId === "string" ? payload.assignmentId : undefined;
        if (assignmentId !== undefined) {
          const existing = trackedAssignments.get(assignmentId);
          if (existing !== undefined) {
            const nextStatus =
              event.scheduleAction === "accept"
                ? "accepted"
                : event.scheduleAction === "start"
                  ? "in_progress"
                  : "completed";
            trackedAssignments.set(assignmentId, { ...existing, status: nextStatus, updatedAt: event.at });
            if (nextStatus === "completed" && openAssignmentIdByWork.get(existing.workItem.id) === assignmentId) {
              openAssignmentIdByWork.delete(existing.workItem.id);
            }
          }
        }
        if (event.scheduleAction === "complete" && payload?.fulfilled === true) {
          const cid = typeof payload.commitmentId === "string" ? payload.commitmentId : event.commitment?.id;
          const existing = cid !== undefined ? trackedCommitments.get(cid) : undefined;
          if (cid !== undefined && existing !== undefined) {
            const refs = asStringArray(payload.evidenceRefs);
            trackedCommitments.set(cid, {
              ...existing,
              status: "fulfilled",
              fulfilledAt: event.at,
              ...(refs !== undefined && refs.length > 0 ? { fulfillmentEvidenceRefs: refs } : {}),
            });
          }
        }
      }
    } else if (event.kind === "commitment" && payload?.fulfilled === true) {
      const cid = typeof payload.commitmentId === "string" ? payload.commitmentId : event.commitment?.id;
      const existing = cid !== undefined ? trackedCommitments.get(cid) : undefined;
      if (cid !== undefined && existing !== undefined) {
        const refs = asStringArray(payload.evidenceRefs);
        trackedCommitments.set(cid, {
          ...existing,
          status: "fulfilled",
          fulfilledAt: event.at,
          ...(refs !== undefined && refs.length > 0 ? { fulfillmentEvidenceRefs: refs } : {}),
        });
      }
    } else if (event.kind === "handoff") {
      const workItemId = typeof payload?.workItemId === "string" ? payload.workItemId : event.handoff?.workItem;
      const toMemberId = typeof payload?.to === "string" ? payload.to : event.handoff?.to.id;
      const newAssignmentId = typeof payload?.newAssignmentId === "string" ? payload.newAssignmentId : undefined;
      const newCommitmentId = typeof payload?.newCommitmentId === "string" ? payload.newCommitmentId : undefined;
      const priorId = workItemId !== undefined ? openAssignmentIdByWork.get(workItemId) : undefined;
      const prior = priorId !== undefined ? trackedAssignments.get(priorId) : undefined;
      if (priorId !== undefined && prior !== undefined) {
        releaseCommitmentById(prior.commitmentId, event.at);
        trackedAssignments.set(priorId, {
          ...prior,
          status: "handed_off",
          updatedAt: event.at,
          ...(event.handoff !== undefined ? { handoffReceiptId: event.handoff.id } : {}),
        });
      }
      const fallbackWorkItem: SocietyWorkItem | undefined =
        prior?.workItem ?? (workItemId !== undefined ? { id: workItemId, description: workItemId } : undefined);
      const successorMeta = isPlainRecord(payload?.successorMetadata) ? (payload.successorMetadata as JsonObject) : undefined;
      const nextWorkItem: SocietyWorkItem | undefined =
        fallbackWorkItem === undefined
          ? undefined
          : successorMeta === undefined
            ? fallbackWorkItem
            : { ...fallbackWorkItem, metadata: { ...(fallbackWorkItem.metadata ?? {}), ...successorMeta } };
      const receiptFromPayload = asCommitmentReceipt(payload?.newCommitment);
      const newCommitmentReceipt: CommitmentReceipt | undefined =
        receiptFromPayload ??
        (newCommitmentId !== undefined && event.handoff !== undefined && nextWorkItem !== undefined
          ? {
              protocol: OMEGA_COMMITMENT_RECEIPT_PROTOCOL,
              schemaVersion: event.schemaVersion,
              id: newCommitmentId,
              committer: event.handoff.to,
              workItem: nextWorkItem.id,
              evidenceExpected: [`Completed deliverable for: ${nextWorkItem.description}`],
              createdAt: event.at,
            }
          : undefined);
      if (newCommitmentReceipt !== undefined) {
        trackedCommitments.set(newCommitmentReceipt.id, { receipt: newCommitmentReceipt, status: "open" });
      }
      if (newAssignmentId !== undefined && toMemberId !== undefined && nextWorkItem !== undefined) {
        trackedAssignments.set(newAssignmentId, {
          id: newAssignmentId,
          workItem: nextWorkItem,
          memberId: toMemberId,
          status: "assigned",
          assignedAt: event.at,
          updatedAt: event.at,
          ...(newCommitmentReceipt !== undefined
            ? { commitmentId: newCommitmentReceipt.id }
            : newCommitmentId !== undefined
              ? { commitmentId: newCommitmentId }
              : {}),
          ...(priorId !== undefined ? { previousAssignmentId: priorId } : {}),
        });
        openAssignmentIdByWork.set(nextWorkItem.id, newAssignmentId);
      }
    } else if (event.kind === "dissent") {
      if (payload?.breach === true) {
        const cid = typeof payload.commitmentId === "string" ? payload.commitmentId : event.commitment?.id;
        const existing = cid !== undefined ? trackedCommitments.get(cid) : undefined;
        if (cid !== undefined && existing !== undefined && existing.status === "open") {
          const asOf = payload !== undefined ? ownField(payload, "asOf") : undefined;
          const breachedAt = typeof asOf === "string" ? asOf : event.at;
          trackedCommitments.set(cid, { ...existing, status: "breached", breachedAt });
        }
      } else if (Array.isArray(payload?.droppedWorkItems)) {
        for (const wid of payload.droppedWorkItems) {
          if (typeof wid !== "string") continue;
          const aid = openAssignmentIdByWork.get(wid);
          if (aid === undefined) continue;
          const existing = trackedAssignments.get(aid);
          if (existing !== undefined) {
            releaseCommitmentById(existing.commitmentId, event.at);
            trackedAssignments.set(aid, { ...existing, status: "dropped", updatedAt: event.at });
          }
          openAssignmentIdByWork.delete(wid);
        }
      }
    }
  }

  const assignments: Assignment[] = [];
  for (const tracked of trackedAssignments.values()) {
    const live = liveAssignments.get(tracked.id);
    if (live !== undefined) {
      assignments.push(live);
      liveAssignments.delete(tracked.id);
    } else if (isTerminalAssignmentStatus(tracked.status)) {
      assignments.push(tracked);
    }
  }
  for (const remaining of liveAssignments.values()) {
    assignments.push(remaining);
  }

  const liveCommitments = new Map<string, CommitmentRecord>(snapshot.commitments.map((c) => [c.receipt.id, c]));
  const commitments: CommitmentRecord[] = [];
  for (const tracked of trackedCommitments.values()) {
    const live = liveCommitments.get(tracked.receipt.id);
    if (live !== undefined) {
      commitments.push(live);
      liveCommitments.delete(tracked.receipt.id);
    } else if (tracked.status !== "open") {
      commitments.push(tracked);
    }
  }
  for (const remaining of liveCommitments.values()) {
    commitments.push(remaining);
  }

  return { assignments, commitments };
}

function hydrateSnapshotLedger(
  snapshot: SocietySchedulerSnapshot | undefined,
  loadLedger: () => readonly SocietyEvent[]
): SocietySchedulerSnapshot | undefined {
  if (snapshot === undefined) return undefined;
  const snapshotMaxSeq = maxLedgerSeq(snapshot.ledger);
  if (snapshotMaxSeq < 0) return snapshot;
  let upToSnapshot: readonly SocietyEvent[] = [];
  if (snapshot.ledger.length <= snapshotMaxSeq) {
    try {
      const diskLedger = loadLedger();
      upToSnapshot = diskLedger.filter((event) => typeof event.seq === "number" && event.seq <= snapshotMaxSeq);
    } catch {
      upToSnapshot = [];
    }
  }
  const fullLedger = upToSnapshot.length > snapshot.ledger.length ? upToSnapshot : snapshot.ledger;
  const reconstructed = reconstructClosedWorkFromLedger(snapshot, fullLedger);
  return {
    ...snapshot,
    assignments: reconstructed.assignments,
    commitments: reconstructed.commitments,
    ledger: fullLedger,
  };
}

function createFileSocietyPersistenceStore(ledgerPath: string, snapshotPath: string): FileSocietyPersistenceStore {
  let lastWrittenIno: bigint | undefined;
  let lastWrittenSize: bigint | undefined;
  let lastWrittenMtimeNs: bigint | undefined;

  const snapshotUnchangedSinceOurWrite = (): boolean => {
    if (lastWrittenIno === undefined || lastWrittenSize === undefined || lastWrittenMtimeNs === undefined) {
      return false;
    }
    try {
      const st = statSync(snapshotPath, { bigint: true });
      return st.ino === lastWrittenIno && st.size === lastWrittenSize && st.mtimeNs === lastWrittenMtimeNs;
    } catch {
      return false;
    }
  };

  const persistWithLookup = (
    events: readonly SocietyEvent[],
    snapshot: SocietySchedulerSnapshot,
    getEventBySeq?: (seq: number) => SocietyEvent | undefined
  ): void => {
    // One writer at a time across processes and across every name of the ledger. The snapshot on disk is
    // the recovery image: a scheduler that lacks one of its events holds stale state, so it is refused and
    // writes nothing, rather than overwriting the newer image (even when its own call added no event).
    withJsonlLogLock(
      ledgerPath,
      (lockPath) => new Error(`Could not lock society ledger ${lockPath} within 30000 ms.`),
      () => {
        if (!snapshotUnchangedSinceOurWrite()) {
          const missing = firstEventMissingFrom(readStoredSnapshot(snapshotPath), snapshot, getEventBySeq);
          if (missing !== undefined) {
            throw new Error(
              `Society ledger ${ledgerPath} was changed by another scheduler (stale state at seq ${missing}); reopen the society with loadDurableSociety before writing again.`
            );
          }
        }
        for (const event of events) {
          appendJsonlSync(ledgerPath, event, { separateUnterminatedTail: true });
        }
        writeJsonAtomicSync(snapshotPath, snapshot);
        try {
          const st = statSync(snapshotPath, { bigint: true });
          lastWrittenIno = st.ino;
          lastWrittenSize = st.size;
          lastWrittenMtimeNs = st.mtimeNs;
        } catch {
          lastWrittenIno = undefined;
        }
      }
    );
  };

  return {
    __compactFileStore: true,
    loadSnapshot(): SocietySchedulerSnapshot | undefined {
      return readJsonSync<SocietySchedulerSnapshot>(snapshotPath);
    },
    loadLedger(): readonly SocietyEvent[] {
      return readSocietyLedger(ledgerPath);
    },
    listSummaries(): readonly SocietyPersistenceSummary[] {
      const summary = summarizeSocietyLedger(readSocietyLedger(ledgerPath));
      return summary !== undefined ? [summary] : [];
    },
    persist(_societyId: string, events: readonly SocietyEvent[], snapshot: SocietySchedulerSnapshot): void {
      let fullLedger: readonly SocietyEvent[] = snapshot.ledger;
      try {
        const disk = readSocietyLedger(ledgerPath);
        if (disk.length > fullLedger.length) fullLedger = disk;
      } catch {
        // First write before ledger exists.
      }
      const unprunable = createUnprunableState([...fullLedger, ...events]);
      const compactSnapshot: SocietySchedulerSnapshot = {
        ...snapshot,
        assignments: snapshot.assignments.filter((a) => !isTerminalAssignmentStatus(a.status) || unprunable.assignmentIds.has(a.id)),
        commitments: snapshot.commitments.filter((c) => c.status === "open" || unprunable.commitmentIds.has(c.receipt.id)),
        ledger: snapshot.ledger.length > 64 ? snapshot.ledger.slice(-64) : [...snapshot.ledger],
      };
      const bySeq = new Map<number, SocietyEvent>();
      for (const e of snapshot.ledger) {
        if (typeof e.seq === "number") bySeq.set(e.seq, e);
      }
      persistWithLookup(events, compactSnapshot, (seq) => bySeq.get(seq));
    },
    persistCompact(_societyId: string, events: readonly SocietyEvent[], snapshot: SocietySchedulerSnapshot, getEventBySeq: (seq: number) => SocietyEvent | undefined): void {
      persistWithLookup(events, snapshot, getEventBySeq);
    },
  };
}

/** The snapshot on disk, or `undefined` when there is none or it cannot be read (it is then rewritten, as before). */
function readStoredSnapshot(snapshotPath: string): SocietySchedulerSnapshot | undefined {
  try {
    return readJsonSync<SocietySchedulerSnapshot>(snapshotPath);
  } catch {
    return undefined;
  }
}

/** The seq of the first event of `stored` that `next` does not hold unchanged, or `undefined` when it holds them all. */
function firstEventMissingFrom(
  stored: SocietySchedulerSnapshot | undefined,
  next: SocietySchedulerSnapshot,
  getEventBySeq?: (seq: number) => SocietyEvent | undefined
): number | undefined {
  const storedLedger = stored !== undefined && Object.hasOwn(stored, "ledger") && Array.isArray(stored.ledger) ? stored.ledger : [];
  if (storedLedger.length === 0) return undefined;
  if (getEventBySeq !== undefined) {
    for (const event of storedLedger) {
      const seq = event !== null && typeof event === "object" && Object.hasOwn(event, "seq") ? event.seq : undefined;
      if (typeof seq !== "number") continue;
      const candidate = getEventBySeq(seq);
      if (candidate === undefined || JSON.stringify(candidate) !== JSON.stringify(event)) return seq;
    }
    return undefined;
  }
  const nextBySeq = new Map<number, string>();
  for (const event of next.ledger) {
    if (typeof event.seq === "number") nextBySeq.set(event.seq, JSON.stringify(event));
  }
  for (const event of storedLedger) {
    const seq = event !== null && typeof event === "object" && Object.hasOwn(event, "seq") ? event.seq : undefined;
    if (typeof seq === "number" && nextBySeq.get(seq) !== JSON.stringify(event)) return seq;
  }
  return undefined;
}

function requirePath(value: string | undefined, field: string): string {
  if (value === undefined) {
    throw new Error(`${field} is required when no society persistence store is provided.`);
  }
  return value;
}

function requireSnapshotPath(value: string | undefined): string {
  return requirePath(value, "snapshotPath");
}
