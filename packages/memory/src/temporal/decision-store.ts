/**
 * Keep temporal contradiction decisions across restarts: the operator queue `decision.ts` describes.
 *
 * Storing a decision changes no facts. A store accepts a new decision (open or already closed), and
 * accepts one change to a stored decision: closing an open one with an authored resolution, through
 * the same rules as `resolveTemporalContradictionDecision` / `withdrawTemporalContradictionDecision`.
 * A closed decision is an audit record, so any later change to it is refused, as is any change to an
 * open decision's evidence (its facts, class, authority or summaries).
 *
 * What it cannot check: a store never sees the two facts, so it trusts the `conflictClass` and
 * `requiredAuthority` a new decision arrives with. Open decisions with `openTemporalContradictionDecision`.
 */
import { mkdir } from "node:fs/promises";
import { PinnedStoreFile } from "../pinned-store-file.js";
import { hashCanonical } from "../event-log/index.js";
import { writeFileExclusively } from "../memory-file-lock.js";
import { applyTemporalResolution } from "./decision.js";
import { temporalMs } from "./envelope.js";
import { OMEGA_MEMORY_TEMPORAL_PROTOCOL, type TemporalContradictionDecision, type TemporalDecisionStatus } from "./types.js";

/** Protocol tag of a `FileTemporalDecisionStore` document. */
export const OMEGA_TEMPORAL_DECISION_STORE_PROTOCOL = "omega-temporal-decision-store/v1" as const;

/** Filter for `TemporalDecisionStore.list`. Both fields narrow; omitted fields match everything. */
export interface TemporalDecisionFilter {
  /** Keep only decisions in this scope. */
  readonly scopeKey?: string;
  /** Keep only decisions with this status: `open`, `resolved` or `withdrawn`. */
  readonly status?: TemporalDecisionStatus;
}

/** Where decisions live between runs. Both stores below implement it. */
export interface TemporalDecisionStore {
  /**
   * Insert a decision, or close a stored open decision without changing its evidence. Putting a
   * stored decision again unchanged is a no-op. Throws on anything else, and stores nothing then.
   */
  put(decision: TemporalContradictionDecision): Promise<void>;
  /** The stored decision with this id, or `undefined`. */
  get(id: string): Promise<TemporalContradictionDecision | undefined>;
  /** Stored decisions in insertion order, narrowed by `filter` (for example `{ status: "open" }`). */
  list(filter?: TemporalDecisionFilter): Promise<TemporalContradictionDecision[]>;
}

function clone(decision: TemporalContradictionDecision): TemporalContradictionDecision {
  return structuredClone(decision);
}

function assertDecision(value: unknown): asserts value is TemporalContradictionDecision {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Temporal decision must be an object.");
  const item = value as TemporalContradictionDecision;
  if (item.protocol !== OMEGA_MEMORY_TEMPORAL_PROTOCOL) throw new Error("Unknown temporal decision protocol.");
  for (const field of ["id", "scopeKey", "heldFactId", "incomingFactId", "subjectKey", "heldSummary", "incomingSummary"] as const) {
    if (typeof item[field] !== "string" || item[field].trim().length === 0) throw new Error(`Temporal decision needs ${field}.`);
  }
  temporalMs(item.openedAt, "openedAt");
  if (item.heldFactId === item.incomingFactId ||
    !["succession", "conflict", "retroactive-correction"].includes(item.conflictClass) ||
    !["content-key", "token-fingerprint", "explicit"].includes(item.basis) ||
    !["automatic", "operator"].includes(item.requiredAuthority) ||
    !["open", "resolved", "withdrawn"].includes(item.status)) throw new Error("Invalid temporal decision evidence or status.");
  if (item.status === "open") {
    if (item.resolution !== undefined) throw new Error("An open temporal decision cannot carry a resolution.");
    return;
  }
  if (item.resolution === null || typeof item.resolution !== "object" ||
    typeof item.resolution.at !== "string" || typeof item.resolution.by !== "string" ||
    typeof item.resolution.rationale !== "string" ||
    !["accept-incoming", "keep-held", "reject-incoming", "both-valid"].includes(item.resolution.verdict)) {
    throw new Error("A closed temporal decision needs an authored resolution.");
  }
  const { resolution, ...evidence } = item;
  applyTemporalResolution({ ...evidence, status: "open" }, resolution); // A recorded resolution is re-checked, not made.
}

function insert(decisions: readonly TemporalContradictionDecision[], incoming: TemporalContradictionDecision): TemporalContradictionDecision[] {
  assertDecision(incoming);
  const existing = decisions.find((item) => item.id === incoming.id);
  if (existing !== undefined) {
    if (hashCanonical(existing) === hashCanonical(incoming)) return [...decisions];
    if (existing.status !== "open") throw new Error(`Temporal decision ${existing.id} is closed; history cannot be edited.`);
    const { status: _oldStatus, resolution: _oldResolution, ...oldEvidence } = existing;
    const { status: _newStatus, resolution: _newResolution, ...newEvidence } = incoming;
    if (hashCanonical(oldEvidence) !== hashCanonical(newEvidence)) throw new Error(`Temporal decision ${existing.id} evidence cannot be edited.`);
    if (incoming.resolution === undefined) throw new Error("An update requires a resolution.");
    const replayed = applyTemporalResolution(existing, incoming.resolution);
    if (hashCanonical(incoming.status === "withdrawn" ? { ...replayed, status: "withdrawn" } : replayed) !== hashCanonical(incoming)) throw new Error("Invalid temporal decision transition.");
  }
  return [...decisions.filter((item) => item.id !== incoming.id), clone(incoming)];
}

function filtered(decisions: readonly TemporalContradictionDecision[], filter: TemporalDecisionFilter): TemporalContradictionDecision[] {
  return decisions.filter((item) => (filter.scopeKey === undefined || item.scopeKey === filter.scopeKey) &&
    (ownField(filter, "status") === undefined || item.status === ownField(filter, "status"))).map(clone);
}

/** A decision store for one process (tests, short-lived tools). */
export class InMemoryTemporalDecisionStore implements TemporalDecisionStore {
  private decisions: TemporalContradictionDecision[] = [];
  async put(decision: TemporalContradictionDecision): Promise<void> { this.decisions = insert(this.decisions, decision); }
  async get(id: string): Promise<TemporalContradictionDecision | undefined> { return (await this.list()).find((item) => item.id === id); }
  async list(filter: TemporalDecisionFilter = {}): Promise<TemporalContradictionDecision[]> { return filtered(this.decisions, filter); }
}

/**
 * A decision store in one JSON file. Every `put` re-reads the file under the memory file lock, so
 * several processes can share it, and the write is fsynced like a `FileMemoryStore` write.
 */
export class FileTemporalDecisionStore implements TemporalDecisionStore {
  private readonly file: PinnedStoreFile; constructor(filePath: string) { this.file = new PinnedStoreFile(filePath); } // read and written only in the directory it was opened in
  async put(decision: TemporalContradictionDecision): Promise<void> {
    assertDecision(decision);
    await mkdir(this.file.directory.directory, { recursive: true, mode: 0o700 });
    await writeFileExclusively(this.file.path, async () => JSON.stringify({
      protocol: OMEGA_TEMPORAL_DECISION_STORE_PROTOCOL,
      decisions: insert(await this.read(), decision)
    }, null, 2) + "\n", this.file.directory.writeOptions());
  }
  async get(id: string): Promise<TemporalContradictionDecision | undefined> { return (await this.list()).find((item) => item.id === id); }
  async list(filter: TemporalDecisionFilter = {}): Promise<TemporalContradictionDecision[]> { return filtered(await this.read(), filter); }
  private async read(): Promise<TemporalContradictionDecision[]> {
    let value: unknown;
    try { value = JSON.parse(await this.file.readText()); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const document = value as { protocol?: unknown; decisions?: unknown } | null;
    if (document === null || typeof document !== "object" || document.protocol !== OMEGA_TEMPORAL_DECISION_STORE_PROTOCOL ||
      !Array.isArray(document.decisions)) throw new Error("Unknown or malformed temporal decision store protocol.");
    const ids = new Set<string>();
    for (const item of document.decisions) {
      assertDecision(item);
      if (ids.has(item.id)) throw new Error(`Duplicate temporal decision ${item.id}.`);
      ids.add(item.id);
    }
    return document.decisions;
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
