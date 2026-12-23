/**
 * The append-only memory event log: the only writer, tier derivation, tombstones, and the
 * hash-chain head. Persistence (fsync JSONL + torn-tail recovery) and chain verification are
 * delegated to `./persistence.js` and `./hash-chain.js`; this file assembles them into the log.
 */

import { existsSync } from "node:fs"; import { StoreFileRefusedError, type StoreDirectoryPin } from "../store-file-write.js"; // r10 item 4: a refusal passes value-free

import { anchorFor, readAnchorFile, verifyAgainstAnchor, writeAnchorFile, type MemoryEventLogAnchor } from "./anchor.js";

import { createId, nowIso } from "../internal/id.js";
import { promotionDecisionAllowsPromotion, type PromotionDecision } from "../contracts.js";
import { fail, MemoryEventLogError } from "./errors.js";
import {
  EVENT_KINDS,
  OMEGA_MEMORY_EVENT_PROTOCOL,
  type MemoryEvent,
  type MemoryEventEraseInput,
  type MemoryEventInput,
  type MemoryEventKind,
  type MemoryTombstone,
  type MemoryTruthTier
} from "./types.js";
import { compact, isContentKind, normalizeContent, normalizeProducer, optionalText, requireScope, uniqueStrings } from "./validation.js";
import { OMEGA_MEMORY_EVENT_GENESIS_HASH, hashCanonical, verifyMemoryChain, type MemoryChainVerification } from "./hash-chain.js";
import { createMemoryLogIndexes, type MemoryLogIndexes } from "./indexes.js";
import { hydrateMemoryLog, persistEvent, pinEventLogDirectory, repairTornTail, type MemoryEventLogLoadReport, type MemoryEventLogRepair } from "./persistence.js";
import { ownField } from "../internal/own-fields.js";
import { MEMORY_ERASURE_ANCHOR_TAG, rechainMemoryEvents, rewriteMemoryLogFile, sealMemoryEvent, tombstoneMemoryEvent } from "./erase.js";
import { resolveMemoryVectorCache, type MemoryVectorStore } from "./vector-store.js";

/** Options for {@link createMemoryEventLog}. */
export interface MemoryEventLogOptions {
  /** A clock returning an ISO-8601 timestamp, used as each event's recorded time. Defaults to the system clock. */
  readonly now?: () => string;
  /**
   * JSONL file to persist events to and reload them from. When omitted (and no `eventStore` is given), the log
   * lives in memory only.
   */
  readonly filePath?: string;
  /**
   * A storage backend for events, such as a database, used instead of `filePath`. Passing both throws
   * `MEV_INVALID_PERSISTENCE`.
   */
  readonly eventStore?: MemoryEventStore;
  /**
   * Requests synchronization of the event-log file after each append. This does not
   * synchronize parent directories and is not a portable crash-safety guarantee.
   *
   * @default true
   */
  readonly fsync?: boolean;
  /**
   * Throw a `MemoryEventLogError` with code `MEV_CORRUPT_PERSISTENCE` when any line is quarantined during load.
   * By default a corrupt line is quarantined and loading continues.
   *
   * @default false
   */
  readonly strictLoad?: boolean;
  /**
   * Open a `filePath` log for inspection only: `append` throws `MEV_INVALID_PERSISTENCE`. Opening never writes the
   * file either way: a torn trailing line is reported in the load report, and only the first append of a log opened
   * for appending truncates it (recording the repair in the report and in `<filePath>.repairs.jsonl`).
   *
   * @default false
   */
  readonly readOnly?: boolean;
  /**
   * Keep an anchor with the chain head (sequence + hash): each append replaces it and verification checks the log
   * against it, so a cut at the end of the log or a chain recomputed by someone who can write the log is detected.
   * A `filePath` log keeps it in the sidecar `<filePath>.anchor.json` (replaced atomically and fsynced); a SQLite or
   * Postgres `eventStore` keeps it in an anchor table of its own database. The anchor lives on the same machine as
   * the log unless you also pass `anchorSink`. Pass `false` to turn it off.
   *
   * @default true
   */
  readonly anchor?: boolean;
  /**
   * Called with each new chain head after the append is durable, for a copy off this machine (a remote log, a
   * transparency service). It runs after the anchor is written (to the file or the store); a throw is reported in the load report's
   * `anchorError` and never fails the append.
   */
  readonly anchorSink?: (anchor: MemoryEventLogAnchor) => void;
  /**
   * Verify the chain, and the anchor when there is one, as the log loads, and report the result in
   * {@link MemoryEventLog.loadReport} (`verified`). Cost: one linear pass that hashes every event, so opening a log of
   * millions of events pays that once; pass `false` to skip it. Applies to `filePath` logs and to event stores that
   * report a load (the SQLite and Postgres stores do).
   *
   * @default true
   */
  readonly verifyOnLoad?: boolean;
  /**
   * Allow appends to a log whose load verification failed. Without it such a log is readable, reporting
   * `verified: false`, and `append` throws `MEV_CHAIN_UNVERIFIED`: a new event would extend a chain that was cut,
   * edited or damaged.
   *
   * @default false
   */
  readonly acknowledgeFailedVerification?: boolean;
  /**
   * Decides whether a promotion decision is still in effect in your promotion ledger. When supplied, a decision
   * you later roll back stops counting, so the memory it promoted is demoted, also after a restart. When
   * omitted, the log judges promotions from its own events alone.
   */
  readonly isPromotionDecisionEffective?: (decision: PromotionDecision) => boolean;
  /**
   * Embedding cache the read path reuses instead of re-embedding every candidate on each recall. With a
   * `filePath`, it defaults to a `<filePath>.vectors.jsonl` file beside the log, so recalls stay cheap across
   * processes; without one, there is no default cache. Pass `false` to turn it off, or your own store to
   * replace it.
   */
  readonly vectorCache?: MemoryVectorStore | false;
}

/** Result of loading events from a non-JSONL store backend. */
export interface MemoryEventStoreLoadResult {
  readonly events: readonly MemoryEvent[];
  readonly report?: MemoryEventLogLoadReport;
}

/** Durable append/load backend for already sealed memory events. */
export interface MemoryEventStore {
  load(strict: boolean): MemoryEventStoreLoadResult;
  append(event: MemoryEvent): void;
  /** The stored chain-head anchor: `undefined` when there is none, `null` when it cannot be read. Optional. */
  readAnchor?(): MemoryEventLogAnchor | null | undefined;
  /** Replace the stored chain-head anchor. Optional; a store without it has no anchor. */
  writeAnchor?(anchor: MemoryEventLogAnchor): void;
  /** Quarantine every row after `keepThroughSeq` and rewrite the anchor in one transaction. Optional; see `repairMemoryEventLog`. */
  repair?(input: MemoryEventStoreRepairInput): MemoryEventStoreRepairResult;
  close?(): void;
}

/** What `MemoryEventStore.repair` is asked to do. */
export interface MemoryEventStoreRepairInput {
  /** Rows with a larger `event_seq` move to the quarantine table. `-1` quarantines every row. */
  readonly keepThroughSeq: number;
  /** When the repair ran. */
  readonly at: string;
  /** A fresh id naming this repair in the quarantine and repair tables. */
  readonly repairId: string;
  /** The repair record to keep in the store's repair table. */
  readonly record: object;
  /** The anchor to leave behind: the new head, `"remove"` when nothing is left to anchor, or `"keep"` to leave the stored one alone. */
  readonly anchor: MemoryEventLogAnchor | "keep" | "remove";
}

/** What `MemoryEventStore.repair` did. */
export interface MemoryEventStoreRepairResult {
  /** Rows moved to the quarantine table. */
  readonly quarantinedRows: number;
  /** The quarantine table's name. */
  readonly quarantineTable: string;
}

/** Bounds for {@link MemoryEventLog.listScope}. */
export interface MemoryScopeListOptions {
  /** Keep only these kinds (e.g. the content kinds a recall can pack). Absent = every kind. */
  readonly kinds?: readonly MemoryEventKind[];
  /**
   * Keep at most this many events, taking the MOST RECENT and still returning them in `seq` order.
   * Absent = no cap, the only setting that cannot change what a reader sees: a cap is a caller's
   * explicit decision to make older memories ineligible, never a truncation applied on their behalf.
   */
  readonly limit?: number;
}

/** The append-only memory event log. */
export interface MemoryEventLog {
  /** Append one event. The only writer. Returns the stored, hash-chained event. */
  append(input: MemoryEventInput): MemoryEvent;
  /** All events in append (`seq`) order. */
  list(): readonly MemoryEvent[];
  /**
   * Events recorded at EXACTLY `scopeId`, in append (`seq`) order — the scope-bounded projection a
   * read should use instead of copying the whole cross-tenant corpus and filtering it. Cost is
   * proportional to the result, not to the log; exact-id match is the same predicate
   * `selectPackCandidates` already applies, so this narrows work without widening visibility. OPTIONAL
   * because decorators (the OS write gate, for one) may not forward it — a caller wanting the fast
   * path must fall back to filtering {@link list} when it is absent.
   */
  listScope?(scopeId: string, options?: MemoryScopeListOptions): readonly MemoryEvent[];
  /** Look up a stored event by id. */
  getEvent(id: string): MemoryEvent | undefined;
  /** True iff a `delete` event fully tombstoned this event. */
  isDeleted(eventId: string): boolean;
  /** True iff a `redact` event erased this event's content. */
  isRedacted(eventId: string): boolean;
  /** Governed-removal records (both `delete` and `redact`) in append order. */
  listTombstones(): readonly MemoryTombstone[];
  /** Derived tier for a content event; `undefined` if the id is unknown or not a content event. */
  effectiveTier(eventId: string): MemoryTruthTier | undefined;
  /** Recompute the hash chain and report the first break, if any. */
  verifyChain(): MemoryChainVerification;
  /**
   * Erase a content event for good: the original text is gone from the file, not just hidden. The event
   * becomes a content-free tombstone (id, `seq`, kind, time and scope stay; `erased: true`), the chain is
   * recomputed from that event onward so {@link verifyChain} still passes, and an erasure anchor event (a
   * `redact` tagged `omega:erasure-anchor`, naming the target and the head hash before the rewrite) is
   * appended and returned, so the log shows that an erasure happened. An edit made to the file afterwards
   * still breaks the chain. It rewrites the whole file, so it is for a governed removal, not routine use.
   *
   * Works on a `filePath` log or an in-memory one; a log on a database `eventStore` throws
   * `MEV_INVALID_PERSISTENCE`, since rewriting history is that database's own operation. Throws
   * `MEV_TARGET_ERASED` when the event is already erased. OPTIONAL because decorators may not forward it.
   */
  erase?(targetEventId: string, input: MemoryEventEraseInput): MemoryEvent;
  /** The load report from hydrating a JSONL file, or `undefined` for a pure in-memory log. */
  loadReport(): MemoryEventLogLoadReport | undefined;
  /**
   * The log's embedding cache, when it has one (see {@link MemoryEventLogOptions.vectorCache}).
   * Derived and rebuildable — offered here so the read path finds it without a second wiring seam,
   * and holding nothing a caller could not already compute from the events it can see.
   */
  readonly vectorCache?: MemoryVectorStore | undefined;
  /** Release owned persistence resources. Idempotent. */
  close?(): void;
}

class MemoryEventLogImpl implements MemoryEventLog {
  private events: MemoryEvent[] = [];
  private byId = new Map<string, MemoryEvent>();
  private indexes: MemoryLogIndexes = createMemoryLogIndexes();
  private deletedTargets = new Set<string>();
  private redactedTargets = new Set<string>();
  private readonly now: () => string;
  private readonly filePath: string | undefined;
  private readonly eventStore: MemoryEventStore | undefined;
  private readonly isPromotionDecisionEffective: (decision: PromotionDecision) => boolean;
  private readonly doFsync: boolean;
  private report: MemoryEventLogLoadReport | undefined;
  private readonly useAnchor: boolean;
  private readonly anchorSink: ((anchor: MemoryEventLogAnchor) => void) | undefined;
  private readonly acknowledged: boolean;
  private unverified = false;
  private tornTailPending = false;
  private repairs: MemoryEventLogRepair[] = [];
  private closed = false;
  private nextSeq = 0;
  private headHash = OMEGA_MEMORY_EVENT_GENESIS_HASH;

  readonly vectorCache: MemoryVectorStore | undefined;
  private readonly readOnly: boolean;

  constructor(options: MemoryEventLogOptions = {}) {
    this.now = options.now ?? nowIso;
    this.filePath = options.filePath;
    this.eventStore = options.eventStore;
    this.isPromotionDecisionEffective = options.isPromotionDecisionEffective ?? (() => true);
    this.doFsync = options.fsync ?? true;
    this.readOnly = options.readOnly === true;
    this.useAnchor = ownField(options, "anchor") !== false;
    const sink = ownField(options, "anchorSink");
    this.anchorSink = typeof sink === "function" ? (sink as (anchor: MemoryEventLogAnchor) => void) : undefined;
    this.acknowledged = ownField(options, "acknowledgeFailedVerification") === true;
    const verifyOnLoad = ownField(options, "verifyOnLoad") !== false;
    if (this.filePath !== undefined && this.eventStore !== undefined) {
      fail("MEV_INVALID_PERSISTENCE", "MemoryEventLog cannot use both filePath and eventStore persistence.");
    }
    const own = this.filePath === undefined ? undefined : pinEventLogDirectory(this.filePath); if (own !== undefined) logPins.set(this, own); this.vectorCache = resolveMemoryVectorCache(options.vectorCache, this.filePath, own); // r8 P1-a: the log directory is pinned once, here; every read and write of this log and of its cache stays inside it
    if (this.eventStore !== undefined) {
      const loaded = this.eventStore.load(options.strictLoad ?? false);
      for (const event of loaded.events) {
        this.commit(event);
      }
      this.report = loaded.report;
      if (this.report !== undefined && verifyOnLoad) {
        this.report = this.verifiedReport(this.report);
        this.unverified = this.report.verified === false && !this.acknowledged;
      }
    } else if (this.filePath !== undefined) {
      const filePath = this.filePath;
      if (existsSync(filePath)) {
        this.report = hydrateMemoryLog(
          filePath,
          options.strictLoad ?? false,
          (event) => this.commit(event),
          () => this.events.length, true, own // opening never writes: a torn tail is repaired on the first append
        );
        this.tornTailPending = this.report.tornTail === true && !this.readOnly;
      } else if (this.useAnchor && verifyOnLoad && readAnchorFile(filePath) !== undefined) {
        // The file is gone but its anchor is not: a log cut to nothing must not read as a fresh one.
        this.report = { filePath, totalLines: 0, loadedEvents: 0, quarantined: [], truncatedTornTail: false, tornTail: false };
      }
      if (this.report !== undefined && verifyOnLoad) {
        this.report = this.verifiedReport(this.report);
        this.unverified = this.report.verified === false && !this.acknowledged;
      }
    }
  }

  append(input: MemoryEventInput): MemoryEvent {
    if (this.readOnly) {
      fail("MEV_INVALID_PERSISTENCE", "MemoryEventLog was opened readOnly; append is not allowed.");
    }
    if (this.unverified) {
      fail(
        "MEV_CHAIN_UNVERIFIED",
        "MemoryEventLog refuses to append: the chain or its anchor did not verify when the log loaded (see loadReport().verification). Repair or restore the log, or open it with acknowledgeFailedVerification: true.",
        this.filePath === undefined ? undefined : { filePath: this.filePath }
      );
    }
    const event = this.requireUnusedId(this.buildEvent(requireAppendable(this, this.filePath, input))); // every refusal runs before anything is written
    if (this.eventStore !== undefined) {
      this.eventStore.append(event);
    } else if (this.filePath !== undefined) {
      if (this.tornTailPending) {
        this.repairTail(this.filePath);
      }
      persistEvent(this.filePath, event, this.doFsync, () => unrestoredLogs.add(this), logPins.get(this)); // a failed rollback fails closed
    }
    this.commit(event); // persist, THEN commit: a store or file that throws leaves this log exactly as it was
    this.writeAnchor(event);
    return event;
  }

  list(): readonly MemoryEvent[] {
    return [...this.events];
  }

  listScope(scopeId: string, options: MemoryScopeListOptions = {}): readonly MemoryEvent[] {
    const scoped = this.indexes.eventsInScope(scopeId);
    const kinds = options.kinds;
    // The copy is unavoidable (the index owns its array) but is O(matching), never O(corpus).
    const filtered = kinds === undefined ? [...scoped] : scoped.filter((event) => kinds.includes(event.kind));
    const limit = options.limit;
    if (limit === undefined) {
      return filtered;
    }
    if (!Number.isInteger(limit) || limit < 0) {
      fail("MEV_INVALID_SCOPE_LIST", "MemoryEventLog listScope limit must be an integer >= 0.", { limit });
    }
    // Keep the TAIL: recall ranks by freshness, so a cap that dropped the newest events would be the
    // opposite of what a bounded read wants.
    return filtered.slice(Math.max(0, filtered.length - limit));
  }

  getEvent(id: string): MemoryEvent | undefined {
    return this.byId.get(id);
  }

  isDeleted(eventId: string): boolean {
    return this.deletedTargets.has(eventId);
  }

  isRedacted(eventId: string): boolean {
    return this.redactedTargets.has(eventId);
  }

  listTombstones(): readonly MemoryTombstone[] {
    const tombstones: MemoryTombstone[] = [];
    for (const event of this.events) {
      if ((event.kind === "delete" || event.kind === "redact") && event.targetEventId !== undefined) {
        tombstones.push({
          targetEventId: event.targetEventId,
          kind: event.kind,
          reason: event.reason ?? "",
          tombstoneEventId: event.id,
          recordedAt: event.recordedAt,
          producerId: event.producer.id
        });
      }
    }
    return tombstones;
  }

  effectiveTier(eventId: string): MemoryTruthTier | undefined {
    const target = this.byId.get(eventId);
    if (target === undefined || !isContentKind(target.kind)) {
      return undefined;
    }
    return this.promotionIdFor(eventId) !== undefined ? "durable" : "unverified";
  }

  verifyChain(): MemoryChainVerification {
    const chain = verifyMemoryChain(this.events);
    if (!chain.ok || !this.useAnchor) {
      return chain;
    }
    return verifyAgainstAnchor(this.events, this.readStoredAnchor()) ?? chain;
  }

  /** `report` with the chain and anchor result of this load. */
  private verifiedReport(report: MemoryEventLogLoadReport): MemoryEventLogLoadReport {
    const verification = this.verifyChain();
    const stored = this.useAnchor ? this.readStoredAnchor() : undefined;
    const anchor = !this.useAnchor ? "off" : stored === undefined ? "absent" : verifyAgainstAnchor(this.events, stored) === undefined ? "ok" : "failed";
    return { ...report, verified: verification.ok, verification, anchor };
  }

  /** The anchor beside the file or in the store: `undefined` when there is none, `null` when it cannot be read. */
  private readStoredAnchor(): MemoryEventLogAnchor | null | undefined {
    if (this.filePath !== undefined) {
      return readAnchorFile(this.filePath);
    }
    if (this.eventStore?.readAnchor === undefined) {
      return undefined;
    }
    try {
      return this.eventStore.readAnchor();
    } catch {
      return null; // an anchor that cannot be read is a failed check, never a pass
    }
  }

  /** The append path's tail recovery: cut the torn fragment, record it, and show it in the load report. */
  private repairTail(filePath: string): void {
    const repair = repairTornTail(filePath, this.now(), logPins.get(this));
    this.tornTailPending = false;
    if (repair === undefined || this.report === undefined) {
      return;
    }
    this.repairs.push(repair);
    this.report = { ...this.report, truncatedTornTail: true, repairs: [...this.repairs] };
  }

  /** Replace the anchor with the new head and hand it to the sink. The line is already durable, so a failure here is reported, not thrown; an erase passes `strict`, and an anchor file replace that fails or that the pinned directory does not confirm fails the erase value-free (r10 item 4). */
  private writeAnchor(event: MemoryEvent, strict = false): void {
    if (!this.useAnchor || (this.filePath === undefined && this.eventStore === undefined)) {
      return;
    }
    const anchor = anchorFor(event, this.now());
    try {
      if (this.filePath !== undefined) {
        try { writeAnchorFile(this.filePath, anchor, this.doFsync, logPins.get(this)); } catch (error) { if (strict) throw eraseAnchorUnconfirmed(error); throw error; }
      } else {
        this.eventStore?.writeAnchor?.(anchor);
      }
      this.anchorSink?.(anchor);
    } catch (error) { if (error instanceof EraseAnchorUnconfirmedError) throw error; // r10 item 4: the strict (erase) failure
      if (this.report !== undefined) {
        this.report = { ...this.report, anchorError: error instanceof Error ? error.message : String(error) };
      }
    }
  }

  loadReport(): MemoryEventLogLoadReport | undefined {
    return this.report;
  }

  erase(targetEventId: string, input: MemoryEventEraseInput): MemoryEvent {
    if (this.readOnly) {
      fail("MEV_INVALID_PERSISTENCE", "MemoryEventLog was opened readOnly; erase is not allowed.");
    }
    if (this.eventStore !== undefined) {
      fail("MEV_INVALID_PERSISTENCE", "MemoryEventLog.erase rewrites the log file; a log on an eventStore must be erased in that store.");
    }
    // An erase re-hashes every event from its target on, so it would turn an edited or cut log into one that verifies.
    // The chain and the stored anchor are checked first, fresh (not the load-time flag), and nothing is written on a failure.
    const verification = this.verifyChain();
    if (!verification.ok) {
      fail(
        "MEV_CHAIN_UNVERIFIED",
        `MemoryEventLog refuses to erase: the chain or its anchor does not verify (${verification.reason ?? "unknown"}). An erase re-hashes the log and would hide the damage. Repair or restore the log first.`,
        this.filePath === undefined ? undefined : { filePath: this.filePath }
      );
    }
    requireAppendable(this, this.filePath, input as unknown as MemoryEventInput);
    const target = this.requireContentTarget(targetEventId, "redact");
    if (target.erased === true) {
      fail("MEV_TARGET_ERASED", `MemoryEvent ${target.id} was already erased.`, { targetEventId: target.id });
    }
    const reason = optionalText(input.reason);
    if (reason === undefined) {
      fail("MEV_MISSING_REASON", "MemoryEvent erase requires a reason.", { targetEventId: target.id });
    }
    const producer = normalizeProducer(input.producer);
    const ordered = [...this.events].sort((a, b) => a.seq - b.seq);
    const at = ordered.findIndex((event) => event.id === target.id);
    const swapped = ordered.map((event, index) => (index === at ? tombstoneMemoryEvent(event) : event));
    const rechained = rechainMemoryEvents(swapped, at);
    const anchor = sealMemoryEvent({
      protocol: OMEGA_MEMORY_EVENT_PROTOCOL,
      id: createId("mev"),
      seq: this.nextSeq,
      kind: "redact",
      recordedAt: optionalText(input.recordedAt) ?? this.now(),
      scope: target.scope,
      producer,
      tags: [MEMORY_ERASURE_ANCHOR_TAG],
      metadata: { erasure: { erasedEventId: target.id, erasedSeq: target.seq, rewrittenFromSeq: target.seq, previousHeadHash: this.headHash } },
      targetEventId: target.id,
      reason,
      prevEventHash: rechained.at(-1)?.eventHash ?? OMEGA_MEMORY_EVENT_GENESIS_HASH
    } as Omit<MemoryEvent, "eventHash">);
    if (this.filePath !== undefined) {
      // Everything from the target on was re-hashed. The head anchor is written BEFORE the log is replaced and names the old head as
      // `previous`, so a stop at any point leaves a log that verifies (the old one under `previous`, or the new one under the new head),
      // and an anchor that cannot be written fails the erase with the log untouched.
      const changed = new Map(rechained.slice(at).map((event) => [event.id, event] as const));
      const filePath = this.filePath;
      const head = ordered.at(-1);
      const beforeCommit = !this.useAnchor || head === undefined ? undefined : () => { try { writeAnchorFile(filePath, { ...anchorFor(anchor, this.now()), previous: { seq: head.seq, hash: head.eventHash } }, this.doFsync, logPins.get(this)); } catch (error) { throw valueFreeAnchorError(error); } }; // r10 item 4: an anchor errno names no path
      rewriteMemoryLogFile(filePath, changed, [anchor], this.doFsync, beforeCommit, () => this.rebuild([...rechained, anchor]), logPins.get(this)); // r9 P1-3: pinned; a replace the path cannot confirm rebuilds to the committed log, then fails closed
    }
    this.rebuild([...rechained, anchor]);
    this.writeAnchor(anchor, true); // drops `previous` from the stored anchor; both states verify, but a replace that fails or lands outside the pinned directory fails the erase value-free (r10 item 4)
    return anchor;
  }

  /** Replace the committed events (after an erasure rewrote them) and rebuild everything derived from them. */
  private rebuild(events: readonly MemoryEvent[]): void {
    this.events = [];
    this.byId = new Map();
    this.indexes = createMemoryLogIndexes();
    this.deletedTargets = new Set();
    this.redactedTargets = new Set();
    this.nextSeq = 0;
    this.headHash = OMEGA_MEMORY_EVENT_GENESIS_HASH;
    for (const event of events) this.commit(event);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.eventStore?.close?.();
  }

  /**
   * The promotion decision id that makes `eventId` durable, or `undefined`. Single source for tier.
   *
   * Reads the promote-by-target index rather than scanning the log: `effectiveTier` is called once per
   * candidate on every recall, so a full scan here made packing quadratic in the corpus. The predicate
   * is unchanged and the index preserves append order, so the FIRST effective promotion still wins;
   * effectiveness is still re-evaluated per call, so a rolled-back decision demotes immediately.
   */
  private promotionIdFor(eventId: string): string | undefined {
    for (const event of this.indexes.promotesFor(eventId)) {
      if (
        event.kind === "promote" &&
        event.targetEventId === eventId &&
        event.promotionDecision !== undefined &&
        promotionDecisionAllowsPromotion(event.promotionDecision) &&
        this.promotionDecisionRemainsEffective(event.promotionDecision) &&
        !this.deletedTargets.has(event.id)
      ) {
        return event.promotionDecision.id;
      }
    }
    return undefined;
  }

  private buildEvent(input: MemoryEventInput): MemoryEvent {
    const kind = input.kind;
    if (!EVENT_KINDS.includes(kind)) {
      fail("MEV_UNKNOWN_KIND", `MemoryEvent kind must be one of: ${EVENT_KINDS.join(", ")}.`, { kind: String(kind) });
    }
    const scope = requireScope(input.scope);
    const producer = normalizeProducer(input.producer);
    const recordedAt = optionalText(input.recordedAt) ?? this.now();
    const id = optionalText(input.id) ?? createId("mev");
    const common = {
      protocol: OMEGA_MEMORY_EVENT_PROTOCOL,
      id,
      seq: this.nextSeq,
      kind,
      recordedAt,
      scope,
      producer,
      groundTruthReceiptRef: optionalText(input.groundTruthReceiptRef),
      tags: uniqueStrings(input.tags),
      metadata: input.metadata,
      prevEventHash: this.headHash
    };

    if (isContentKind(kind)) {
      const content = normalizeContent(input.content);
      if (content === undefined) {
        fail("MEV_MISSING_CONTENT", `MemoryEvent of kind ${kind} requires content with text or data.`, { id });
      }
      return this.seal(compact({ ...common, content }));
    }

    const target = this.requireContentTarget(input.targetEventId, kind);
    if (this.deletedTargets.has(target.id)) {
      fail("MEV_TARGET_DELETED", `MemoryEvent ${kind} target ${target.id} was deleted and is immutable.`, { targetEventId: target.id });
    }

    if (kind === "promote") {
      const decision = input.promotionDecision;
      if (decision === undefined) {
        fail("MEV_MISSING_DECISION", "MemoryEvent promote requires a PromotionDecision.", { targetEventId: target.id });
      }
      if (decision.subject.id !== target.id) {
        fail(
          "MEV_PROMOTION_SUBJECT_MISMATCH",
          `PromotionDecision subject ${decision.subject.kind}:${decision.subject.id} does not name the promoted event ${target.id}.`,
          { targetEventId: target.id, subjectId: decision.subject.id, subjectKind: decision.subject.kind }
        );
      }
      if (!promotionDecisionAllowsPromotion(decision)) {
        fail("MEV_DECISION_NOT_PROMOTING", "MemoryEvent promote requires a PromotionDecision that allows promotion.", { targetEventId: target.id });
      }
      if (!this.promotionDecisionRemainsEffective(decision)) {
        fail(
          "MEV_DECISION_NOT_EFFECTIVE",
          "MemoryEvent promote requires a promotion decision that is present and effective in the governing ledger.",
          { targetEventId: target.id, decisionId: decision.id }
        );
      }
      return this.seal(compact({ ...common, targetEventId: target.id, promotionDecision: decision }));
    }

    // delete | redact
    const reason = optionalText(input.reason);
    if (reason === undefined) {
      fail("MEV_MISSING_REASON", `MemoryEvent ${kind} requires a reason.`, { targetEventId: target.id });
    }
    return this.seal(compact({ ...common, targetEventId: target.id, reason }));
  }

  /** Compute and attach the event hash, closing the chain link. */
  private seal(base: Record<string, unknown>): MemoryEvent {
    const eventHash = hashCanonical(base);
    return { ...base, eventHash } as MemoryEvent;
  }

  /** A resolver failure is a governance failure, so durability fails closed. */
  private promotionDecisionRemainsEffective(decision: PromotionDecision): boolean {
    try {
      return this.isPromotionDecisionEffective(decision);
    } catch {
      return false;
    }
  }

  private requireContentTarget(targetEventId: string | undefined, kind: MemoryEventKind): MemoryEvent {
    const id = optionalText(targetEventId);
    if (id === undefined) {
      fail("MEV_MISSING_TARGET", `MemoryEvent ${kind} requires a targetEventId.`);
    }
    const target = this.byId.get(id);
    if (target === undefined) {
      fail("MEV_TARGET_NOT_FOUND", `MemoryEvent ${kind} target ${id} does not exist.`, { targetEventId: id });
    }
    if (!isContentKind(target.kind)) {
      fail("MEV_TARGET_NOT_CONTENT", `MemoryEvent ${kind} target ${id} must be a content event, not ${target.kind}.`, { targetEventId: id, targetKind: target.kind });
    }
    return target;
  }

  private commit(event: MemoryEvent): void {
    if (this.byId.has(event.id)) {
      fail("MEV_DUPLICATE_ID", `MemoryEvent id ${event.id} already exists; the log is append-only.`, { id: event.id });
    }
    this.events.push(event);
    this.byId.set(event.id, event);
    this.indexes.add(event);
    this.nextSeq = Math.max(this.nextSeq, event.seq + 1);
    this.headHash = event.eventHash;
    if (event.erased === true) {
      this.deletedTargets.add(event.id); // an erased event reads as deleted: no view or pack shows it
    }
    if (event.kind === "delete" && event.targetEventId !== undefined) {
      this.deletedTargets.add(event.targetEventId);
    } else if (event.kind === "redact" && event.targetEventId !== undefined) {
      this.redactedTargets.add(event.targetEventId);
    }
  }

  /**
   * {@link commit}'s duplicate-id refusal, run BEFORE the event is persisted. `append` writes first and
   * commits second, so without it a repeated caller-supplied id would reach the store or file (whose next
   * load refuses the whole log with `MEV_DUPLICATE_ID`) before `commit` refused it. Same code and message
   * as `commit`, which keeps its own check for the load path. Past this point `commit` cannot throw.
   */
  private requireUnusedId(event: MemoryEvent): MemoryEvent {
    if (this.byId.has(event.id)) {
      fail("MEV_DUPLICATE_ID", `MemoryEvent id ${event.id} already exists; the log is append-only.`, { id: event.id });
    }
    return event;
  }
}

/**
 * Construct an append-only memory event log. Hydrates from `filePath` when it already exists,
 * quarantining any un-loadable line into {@link MemoryEventLog.loadReport} and truncating a torn
 * trailing fragment off the file (unless `strictLoad` is set, which fails closed first and leaves the
 * file untouched, or `readOnly` is set, which never writes the file).
 */
export function createMemoryEventLog(options: MemoryEventLogOptions = {}): MemoryEventLog {
  return new MemoryEventLogImpl(options);
}

/**
 * Logs whose failed JSONL append could not be rolled back: `persistEvent` could not cut the file back to its
 * length before that append, or could not confirm the cut. The file may then end in bytes the log never
 * committed, a torn fragment the next line would glue onto or a whole line the next append would fork at the
 * same `seq`, so such a log fails closed: it refuses every later append and stays readable. Reopening the log
 * is the repair, since a new log loads what the file really holds and truncates a torn tail. Kept beside the
 * class rather than as a field so the docs' line citations into the class stay put; a WeakSet, so a dropped
 * log is not retained.
 */
const unrestoredLogs = new WeakSet<MemoryEventLog>(); /** The directory each file log was opened in: its own, whatever a later open of the same path finds there. */ const logPins = new WeakMap<MemoryEventLog, StoreDirectoryPin>();

/** `append`'s refusal for a log in {@link unrestoredLogs}, run before `buildEvent`; returns `input` unchanged. */
function requireAppendable(log: MemoryEventLog, filePath: string | undefined, input: MemoryEventInput): MemoryEventInput {
  if (unrestoredLogs.has(log)) {
    fail(
      "MEV_INVALID_PERSISTENCE",
      "MemoryEventLog refuses to append because an earlier failed append could not be rolled back or its rollback could not be confirmed. The file may contain uncommitted bytes. Reopen to reload complete events. With strictLoad, any quarantined line blocks reopening. To recover a torn tail, remove that fragment or reopen once with strictLoad and readOnly disabled.",
      filePath === undefined ? undefined : { filePath }
    );
  }
  return input;
}

// ---- r10 item 4: an erase reports a failed or unconfirmed anchor replace, value-free ----

/** The error an erase throws when its final anchor replace failed or was not confirmed in the pinned log directory. */
class EraseAnchorUnconfirmedError extends MemoryEventLogError {}

/** The errno code and syscall of a raw filesystem error, when they look like one (never its message or path). */
function errnoDetails(error: unknown): { errno: string; syscall?: string } {
  const raw = error as { code?: unknown; syscall?: unknown } | null;
  const errno = typeof raw?.code === "string" && /^E[A-Z0-9]{1,15}$/.test(raw.code) ? raw.code : "UNKNOWN";
  const syscall = typeof raw?.syscall === "string" && /^[a-z0-9_]{1,24}$/.test(raw.syscall) ? raw.syscall : undefined;
  return syscall === undefined ? { errno } : { errno, syscall };
}

/** The log was rewritten, but the anchor replace that names its new head failed or landed outside the pinned directory: no path, no id, no text. */
function eraseAnchorUnconfirmed(error: unknown): EraseAnchorUnconfirmedError {
  const cause = error instanceof MemoryEventLogError ? { cause: error.code } : error instanceof StoreFileRefusedError ? { cause: error.code, reason: error.reason } : errnoDetails(error);
  return new EraseAnchorUnconfirmedError(
    "MEV_CORRUPT_PERSISTENCE",
    "The memory event log was rewritten by the erase, but its anchor replace failed or was not confirmed in the log's own directory. The erase is not reported as complete. Reopen the log and check it.",
    { step: "anchor", ...cause }
  );
}

/** The anchor write before the log rewrite failed: a typed event-log error or a store refusal passes as it is; a raw errno error (which names a path) becomes value-free. The log is not replaced. */
function valueFreeAnchorError(error: unknown): unknown {
  if (error instanceof MemoryEventLogError || error instanceof StoreFileRefusedError) return error;
  if (!(error instanceof Error) || typeof (error as { code?: unknown }).code !== "string") return error;
  return new MemoryEventLogError("MEV_CORRUPT_PERSISTENCE", "The memory event log anchor could not be replaced before the erase rewrite; the erase did not complete. Reopen the log and check it.", { step: "anchor-before-rewrite", ...errnoDetails(error) });
}
