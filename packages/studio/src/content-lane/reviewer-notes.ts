import { copiedToolReviewForms } from "./copy-provenance.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { cleanMcpApprovalReason } from "@omega/core";
import { regExpReplace } from "../own-fields.js";
import { boundApprovals } from "../interrupts/bound-approvals.js";
import type { StudioToolAsk } from "../tool-approvals/attempt-scope.js";
import type { ReviewNotes } from "./review-decision-view.js";
import type { StudioServerState } from "../routes/route.js";

export const REVIEWER_NOTE_WITHHELD = "reviewer note withheld";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const field = (value: unknown, name: string): unknown => record(value) && Object.hasOwn(value, name) ? value[name] : undefined;
const escape = (value: string): string => regExpReplace(value, /[.*+?^${}()|[\]\\]/g, "\\$&");
const CONTENT_FIELDS = new Set(["arguments", "commandPayloads", "content", "input", "output", "partialOutput", "result", "stateBarrier", "values"]);
const DISCRIMINANTS = new Set(["kind", "nodeKind", "phase", "status", "type", "decision", "approval", "respondedBy", "protocol"]);
type ToolReviewSource = Pick<StudioToolAsk, "remoteMcp">;

/** Match both the submitted reason and the form Core records and can deliver to the model. */
export function toolReviewNoteVariants(decision: ReviewNotes, source: ToolReviewSource): readonly ReviewNotes[] {
  const reason = field(decision, "reason");
  const normalized = field(source, "remoteMcp") === true ? cleanMcpApprovalReason(reason) : undefined;
  return normalized === undefined || normalized === reason ? [decision] : [decision, { reason: normalized }];
}

/** A display-only mask seeded with review decisions, including copies a workflow routed into later nodes. */
export class StudioReviewerNotes {
  private readonly texts = new Set<string>();
  private pattern: RegExp | undefined;
  private cachedForms: readonly string[] | undefined;

  constructor(metadata?: unknown, ...archivedValues: readonly unknown[]) {
    this.readMetadata(metadata);
    for (const value of archivedValues) this.readResults(value);
  }

  readMetadata(metadata: unknown): void {
    this.readApprovalBag(metadata);
    // New turns can execute with the prior checkpoint's raw node values.
    this.readResults(field(field(metadata, "threadState"), "values"));
  }

  private readApprovalBag(metadata: unknown): void {
    for (const { decision } of boundApprovals(metadata).values()) this.readDecision(decision);
    const bag = field(metadata, "workflowApprovals");
    if (!record(bag)) return;
    for (const value of Object.values(bag)) {
      if (typeof value === "string") this.add(value);
      else this.readDecision(value);
    }
  }

  readDecision(decision: unknown): void {
    this.add(field(decision, "reason"));
    this.add(field(decision, "response"));
  }

  readToolDecision(decision: ReviewNotes, source: ToolReviewSource): void {
    for (const note of toolReviewNoteVariants(decision, source)) this.readDecision(note);
  }

  // The tagged workflow output and the runtime's synthetic tool result are also in stored steps and checkpoints.
  // They let a reader rebuild the mask without putting reviewer text in a separate index or exporting raw state.
  readResults(root: unknown): void {
    const stack = [root];
    const seen = new WeakSet<object>();
    while (stack.length > 0) {
      const value = stack.pop();
      if (value === null || typeof value !== "object" || seen.has(value)) continue;
      seen.add(value);
      if (field(value, "kind") === "approval" && typeof field(value, "approvalId") === "string" && typeof field(value, "approved") === "boolean") {
        this.readDecision(value);
      }
      this.readToolResult(value);
      const content = field(value, "content");
      if (field(value, "role") === "tool" && typeof content === "string") {
        // Runtime messages serialize the synthetic tool result before keeping it in the transcript.
        try { this.readToolResult(JSON.parse(content)); } catch { /* Ordinary tool text is not a decision record. */ }
      }
      this.readApprovalBag(field(value, "metadata"));
      for (const item of Object.values(value)) if (item !== null && typeof item === "object") stack.push(item);
    }
  }

  private readToolResult(value: unknown): void {
    if (!record(value)) return;
    const approval = field(value, "approval");
    if ((approval === "responded" && field(value, "respondedBy") === "reviewer") || approval === "rejected"
      || (approval === "edited" && record(field(value, "arguments")) && Object.hasOwn(value, "result"))) this.readDecision(value);
  }

  private add(value: unknown): void {
    if (typeof value !== "string" || !value.trim() || value === REVIEWER_NOTE_WITHHELD) return;
    for (const text of [value, value.trim()]) {
      this.includeForms([text, JSON.stringify(text).slice(1, -1)]);
    }
  }

  include(notes: StudioReviewerNotes): void { this.includeForms(notes.texts); }

  /** Literal match forms for the worker's trace mask; not part of a run request or its execution input. */
  forms(): readonly string[] { return this.cachedForms ??= [...this.texts]; }

  includeForms(forms: Iterable<string>): void {
    for (const form of forms) if (form !== "" && !this.texts.has(form)) {
      this.texts.add(form);
      this.pattern = this.cachedForms = undefined;
    }
  }

  readonly redact = <T>(value: T): T => this.mask(value, false);

  redactContent<T>(value: T): T { return this.mask(value, true); }

  private mask<T>(value: T, content: boolean): T {
    if (this.texts.size === 0) return value;
    const pattern = this.pattern ??= new RegExp([REVIEWER_NOTE_WITHHELD, ...[...this.texts].sort((a, b) => b.length - a.length)].map(escape).join("|"), "g");
    const text = (part: string) => regExpReplace(part, pattern, () => REVIEWER_NOTE_WITHHELD);
    const visit = (item: unknown, inContent: boolean, structural = false): unknown => {
      if (typeof item === "string") return structural ? item : text(item);
      if (Array.isArray(item)) return item.map((child) => visit(child, inContent, structural));
      if (!record(item)) return item;
      // Node outputs and shared state are data; a trace tree's nodes and a checkpoint's steps are envelopes.
      const workflowState = record(field(item, "nodes")) && Array.isArray(field(item, "steps"));
      return Object.fromEntries(Object.entries(item).map(([key, child]) => {
        const data = inContent || CONTENT_FIELDS.has(key) || (workflowState && (key === "nodes" || key === "state"));
        const identity = !data && (key === "id" || key === "run_id" || key.endsWith("Id") || key.endsWith("Ids") || DISCRIMINANTS.has(key));
        return [inContent ? text(key) : key, visit(child, data, identity)];
      }));
    };
    return visit(value, content) as T;
  }
}

type ReviewerNotesSource = Pick<StudioServerState, "calls" | "devStore" | "controls"> & {
  readonly reads: Pick<StudioServerState["reads"], "runs" | "registry" | "legacy">;
};
/** A known thread, or a run whose thread link can be resolved on demand. */
export type ReviewerNotesTarget = { readonly threadId: string } | { readonly runId: string; readonly threadId?: string | null };

async function readRunNotes(state: ReviewerNotesSource, runId: string): Promise<StudioReviewerNotes> {
  const [entry, stored, decisions] = await Promise.all([
    state.devStore.runStore.index.get(runId),
    Promise.resolve(state.reads.runs.get(runId)).then(async (record) => record ?? await state.reads.legacy?.get(runId)),
    state.controls?.interrupts?.toolReviewNotes(runId) ?? []
  ]);
  const active = state.reads.registry.active.get(runId)?.snapshot;
  const notes = new StudioReviewerNotes(entry?.input.metadata ?? stored?.input.metadata, stored?.run, entry?.steps, entry?.checkpoints,
    active?.steps, active?.checkpoints);
  notes.readMetadata(stored?.input.metadata);
  notes.readMetadata(entry?.startMetadata);
  await includeCopiedToolReviews(state, runId, notes, copiedToolReviewForms(entry?.startMetadata));
  for (const decision of decisions) notes.readDecision(decision);
  return notes;
}

async function includeCopiedToolReviews(
  state: ReviewerNotesSource, runId: string, notes: StudioReviewerNotes, copiedForms: readonly string[]
): Promise<void> {
  notes.includeForms(copiedForms);
  const interrupts = state.controls?.interrupts;
  if (copiedForms.length !== 0 || interrupts === undefined) return;
  // Copies without private tool provenance can recover it from their recorded origins.
  const seen = new Set([runId]);
  let origin = await state.devStore.lineageRecords?.get(runId);
  while (origin?.relation === "copy" && !seen.has(origin.parentRunId)) {
    seen.add(origin.parentRunId);
    for (const decision of await interrupts.toolReviewNotes(origin.parentRunId)) notes.readDecision(decision);
    origin = await state.devStore.lineageRecords?.get(origin.parentRunId);
  }
}

/** Snapshot the tool-review forms recoverable by the read path without copying interrupt or audit rows. */
export async function toolReviewFormsForCopy(state: ReviewerNotesSource, runId: string): Promise<readonly string[]> {
  if (state.calls?.contentLane !== "off") return [];
  const [entry, decisions] = await Promise.all([state.devStore.runStore.index.get(runId), state.controls?.interrupts?.toolReviewNotes(runId) ?? []]);
  const notes = new StudioReviewerNotes();
  await includeCopiedToolReviews(state, runId, notes, copiedToolReviewForms(entry?.startMetadata));
  for (const decision of decisions) notes.readDecision(decision);
  return notes.forms();
}

/** Memoizes provenance within one read operation. The local lane does not read review provenance. */
export class StudioReviewerNotesRead {
  private readonly links = new Map<string, Promise<string | null>>();
  private readonly runs = new Map<string, Promise<StudioReviewerNotes>>();
  private readonly threads = new Map<string, Promise<StudioReviewerNotes>>();

  constructor(private readonly state: ReviewerNotesSource) {}

  async read(target: ReviewerNotesTarget): Promise<StudioReviewerNotes | undefined> {
    const { state } = this;
    if (state.calls?.contentLane !== "off") return undefined;
    const threads = state.devStore.runStoreExternal ? state.devStore.records?.threads : state.devStore.threads;
    const runId = "runId" in target ? target.runId : undefined;
    if (!threads?.runsOf || (target.threadId === undefined && !threads.linkOf)) {
      return runId === undefined ? undefined : this.run(runId);
    }
    let threadId = target.threadId;
    if (threadId === undefined && runId !== undefined) {
      let link = this.links.get(runId);
      if (link === undefined) {
        link = Promise.resolve(threads.linkOf(runId)).then((row) => row?.threadId ?? null);
        this.links.set(runId, link);
      }
      threadId = await link;
    }
    if (threadId == null) return runId === undefined ? undefined : this.run(runId);
    const id = threadId;
    let mask = this.threads.get(id);
    if (mask === undefined) {
      mask = (async () => {
        const ids = await threads.runsOf(id);
        const notes = new StudioReviewerNotes();
        // Links include branches and retries, not just Chat ancestry. A matching literal in a sibling branch is masked too.
        for (const member of ids) this.links.set(member, Promise.resolve(id));
        // Bound concurrent reads against the external pool and avoid holding every run's raw data at once.
        for (let start = 0; start < ids.length; start += 8) {
          for (const member of await Promise.all(ids.slice(start, start + 8).map((member) => this.run(member)))) notes.include(member);
        }
        return notes;
      })();
      this.threads.set(id, mask);
    }
    const notes = await mask;
    // A new link may have landed after this operation took its initial thread snapshot.
    if (runId !== undefined) notes.include(await this.run(runId));
    return notes;
  }

  /** Refresh provenance for a newly started attempt in a long-lived thread stream. */
  async refreshRun(threadId: string, runId: string): Promise<void> {
    if (this.state.calls?.contentLane !== "off") return;
    const notes = await this.read({ threadId });
    this.links.set(runId, Promise.resolve(threadId));
    this.runs.delete(runId);
    notes?.include(await this.run(runId));
  }

  private run(runId: string): Promise<StudioReviewerNotes> {
    let notes = this.runs.get(runId);
    if (notes === undefined) { notes = readRunNotes(this.state, runId); this.runs.set(runId, notes); }
    return notes;
  }
}

const reads = new AsyncLocalStorage<StudioReviewerNotesRead>();

/** Share one provenance scan across all projections in a read-only request. */
export function withReviewerNotesRead<T>(state: ReviewerNotesSource, read: () => T): T {
  return state.calls?.contentLane === "off" && reads.getStore() === undefined ? reads.run(new StudioReviewerNotesRead(state), read) : read();
}

/** Collect linked runs' reviewer decisions for the display mask, or just the run's if it has no thread. */
export function reviewerNotesForThread(state: ReviewerNotesSource, target: ReviewerNotesTarget): Promise<StudioReviewerNotes | undefined> {
  if (state.calls?.contentLane !== "off") return Promise.resolve(undefined);
  return (reads.getStore() ?? new StudioReviewerNotesRead(state)).read(target);
}

/** Rebuild the display mask for a run and its thread, including records written on the local lane. */
export function reviewerNotesForRun(state: ReviewerNotesSource, runId: string): Promise<StudioReviewerNotes | undefined> {
  return reviewerNotesForThread(state, { runId });
}
