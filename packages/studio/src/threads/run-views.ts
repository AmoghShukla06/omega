// How `/studio/v1` reads runs: one concern. A run's view is Studio's merged view (index, core record or
// legacy file; the live projection while it executes here) plus the thread and entry it was started on.
// Checkpoint state leaves out `gotoRuns` and `gotoRun` here, once, so no read holds them. A plan reads the line's `gotoRun` marker
// (readPlanningRunView) and not `gotoRuns`, which a fork does not carry (checkpoint-public-state.ts).
// Lists come newest first. Nothing here writes, except recovering a run whose owner is gone as interrupted.

import {
  isJsonObject, parseStudioCheckpoint, StudioProtocolError, studioPresetRunOf, studioRunRecordStatus, studioSubagentModelOf, type JsonObject, type JsonValue, type StudioActiveRun, type StudioRun, type StudioRunListItem, type StudioRunRequestView, type StudioRunSummary, type StudioRunView, type StudioThreadRunState
} from "@omega/studio-protocol";
import type { AgentWorkflow } from "@omega/core";
import { isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import { studioTracingProjects } from "../projects/store.js";
import { planningCheckpointState, publicCheckpointState } from "../checkpoint-public-state.js";
import { runPolicyView } from "../runs/durability.js";
import type { StudioRunIndexEntry } from "../runs/run-index.js";
import { runOutputFileListing } from "@omega/core/run-output-files";
import { isServerOwnedMetadataKey } from "./server-owned-metadata.js";
import { listStudioRuns, readStudioRun, runAgentIdentity, studioRunView, type StudioRunSummaryObserver } from "../runs/run-view.js";
import type { StudioServerState } from "../routes/route.js";
import { threadScopeCovers } from "./thread-stamp.js";
import { studioRunModelOf } from "./run-model.js";
import { shownRunStarter } from "./run-starter.js";
import { projectRunAsks } from "./run-ask-inspection.js";
import { withProjectedRunSteers } from "./run-steer-inspection.js";
import { runControlViewFields } from "../runs/run-control.js";
import { reviewerNotesForRun, reviewerNotesForThread } from "../content-lane/reviewer-notes.js";
import { readShownRunStatus } from "../calls/tool-waits.js";

type RunViewMode = "public" | "planning" | "seed" | "inspection";

/** One run as `/studio/v1` reports it; 404 when no store knows it. Do not send the execution seed view in a response. */
export async function readRunView(state: StudioServerState, runId: string, mode: "public" | "seed" = "public"): Promise<StudioRunView> {
  return readRunViewAs(state, runId, mode);
}

/** The detail and join responses include ask evidence from the same run snapshot. */
export async function readRunInspectionView(state: StudioServerState, runId: string): Promise<StudioRunView> {
  return readRunViewAs(state, runId, "inspection");
}

/**
 * The run as planning reads it: its checkpoints keep the goto line's `gotoRun` marker, so a fork or a command planned from a
 * checkpoint of that line resumes it as the checkpoint itself would. Only planning uses this; no response carries it.
 * In particular, later Chat turns must feed the model raw stored reply text, not the reviewer-note display mask.
 */
export async function readPlanningRunView(state: StudioServerState, runId: string): Promise<StudioRunView> {
  return readRunViewAs(state, runId, "planning");
}

async function readRunViewAs(state: StudioServerState, runId: string, mode: RunViewMode): Promise<StudioRunView> {
  // A run store URL: a run another server executes, or executed, is shown only when its masks are this server's (runs/run-masks.ts).
  await state.masks?.checkRun(runId, state.reads.registry.active.has(runId));
  // A dispatch seed failure has no core record; expose its durable failure, not a transient registry error.
  if (state.devStore.policies.get(runId)?.threadStateError !== undefined && (await state.devStore.runStore.index.get(runId))?.status === "failed") {
    return await withLink(state, (await studioRunView(state.devStore.runStore.index, runId, undefined))!.run, mode);
  }
  let view: StudioRun | undefined;
  let events: readonly JsonObject[] = [];
  let executionId: string | undefined;
  try {
    await readStudioRun(state.reads, runId, {
      active: (run) => {
        view = fromActive(run.snapshot);
        if (mode === "inspection") { events = run.events.slice(); executionId = run.snapshot.executionId; }
      },
      stored: (stored, logged) => { view = stored; if (mode === "inspection") events = logged; }
    });
  } catch (error) {
    if (state.devStore.policies.get(runId)?.threadStateError !== undefined && (await state.devStore.runStore.index.get(runId))?.status === "failed") {
      return await withLink(state, (await studioRunView(state.devStore.runStore.index, runId, undefined))!.run, mode);
    }
    // A run a rollback deleted says so (runs/cancel.ts), rather than that it never existed.
    const stone = error instanceof StudioProtocolError && error.code === "not_found" ? state.devStore.policies.tombstoneOf(runId) : undefined;
    if (stone === undefined) throw error;
    throw new StudioProtocolError("not_found", `Run ${runId} was rolled back at ${stone.rolledBackAt}; it and its checkpoints were deleted`, 404,
      { runId, rolledBack: true, rolledBackAt: stone.rolledBackAt, threadId: stone.threadId });
  }
  const linked = await withLink(state, view!, mode);
  if (mode !== "inspection") return linked;
  const projected = await withPendingApprovalStatus(state, await withProjectedRunSteers(state, await projectRunAsks(state, linked, events, executionId), events));
  if (state.calls?.contentLane !== "off") return projected;
  const notes = await reviewerNotesForThread(state, { runId: projected.id, threadId: projected.threadId });
  return notes?.redact(projected) ?? projected;
}

/**
 * The run as it is this instant when it is executing here (synchronously, so nothing can land between the call and the
 * read); undefined otherwise. A cancel that answers 202 keeps this, since a rollback may delete the run a moment later.
 */
export function readActiveRunView(state: StudioServerState, runId: string): Promise<StudioRunView> | undefined {
  const active = state.reads.registry.active.get(runId);
  if (active === undefined) return undefined;
  // withLink reads the thread link and policy before its first await, so they are the ones of this instant too.
  const view = withLink(state, fromActive(active.snapshot));
  view.catch(() => undefined);
  return view;
}

/** A run is in scope only through its current persisted thread; stateless and orphan runs fail closed. */
export function runInThreadScope(state: StudioServerState, runId: string, scope: Readonly<Record<string, string>> | undefined): boolean {
  if (scope === undefined) return true;
  const threadId = state.devStore.threads.linkOf(runId)?.threadId;
  return threadScopeCovers(threadId == null ? undefined : state.devStore.threads.get(threadId)?.metadata, scope);
}

/** runInThreadScope on the run store seam: the link and the thread from `records` (Postgres with a run store URL). */
export async function runInThreadScopeOnSeam(state: StudioServerState, runId: string, scope: Readonly<Record<string, string>> | undefined): Promise<boolean> {
  if (scope === undefined) return true;
  const threadId = (await state.devStore.records.threads.linkOf(runId))?.threadId;
  return threadScopeCovers(threadId == null ? undefined : (await state.devStore.records.threads.get(threadId))?.metadata, scope);
}

type ListedRunIdentity = { readonly traceId: string; readonly workflow: AgentWorkflow };

/** Every run (or one thread's runs, or the runs with one trace id), newest first, within any authorization scope. */
export async function listRunItems(
  state: StudioServerState, threadId?: string, scope?: Readonly<Record<string, string>>, traceId?: string,
  projectScope?: "none" | { readonly scope: Readonly<Record<string, string>> | undefined }
): Promise<StudioRunListItem[]> {
  // The projects a run is named in: the caller's projects decision's scope when the front sent one (studioRunProjectScope), else the list's own.
  const naming = projectScope ?? { scope };
  const identities = new Map<string, ListedRunIdentity>(), traced = new Set<string>();
  const summaries = await listStudioRuns(state.reads, (summary, workflow, _checkpoint, trace) => {
    identities.set(summary.id, { traceId: trace, workflow });
    // A run executing here reports its live attempt's trace (a resume can mint a new one); either finds it.
    if (traceId !== undefined && (trace === traceId || state.reads.registry.active.get(summary.id)?.snapshot.traceId === traceId)) traced.add(summary.id);
  });
  // The tracing project each run was recorded into; under a scope, only a project stamped into it is named (any other reads as none).
  // A tag for a project with no row (on a run store URL no foreign key ties the tag to the project) names none, scope or not.
  // The tags are read for the runs this list reads (one trace's, when it names one), not the whole table.
  const listed = summaries.filter((summary) => traceId === undefined || traced.has(summary.id)).map((summary) => summary.id);
  // A project deleted more than the restore window ago is removed with its tags first, so its runs list with no project.
  const projects = studioTracingProjects(state.devStore);
  await projects.sweep();
  const tags = await projects.tagsOf(listed), covered = new Map<string, boolean>();
  const projectOf = (runId: string): string | null => {
    const id = tags.get(runId);
    if (id === undefined) return null;
    if (!covered.has(id)) covered.set(id, naming !== "none" && projects.get(id) !== undefined && projects.covered(id, naming.scope));
    return covered.get(id) === true ? id : null;
  };
  // A run recorded into a since-deleted project the naming scope covers names it as deletedProject (its project reads null).
  const gone = new Map<string, { readonly id: string; readonly name: string } | undefined>();
  const withDeleted = (item: StudioRunListItem): StudioRunListItem => {
    const id = tags.get(item.id);
    if (id === undefined || item.project !== null) return item;
    if (!gone.has(id)) gone.set(id, naming === "none" ? undefined : projects.deletedCovered(id, naming.scope));
    const deletedProject = gone.get(id);
    return deletedProject === undefined ? item : { ...item, deletedProject };
  };
  if (state.devStore.runStoreExternal) {
    const wanted = threadId === undefined ? undefined : new Set(await state.devStore.records.threads.runsOf(threadId));
    const kept = [];
    for (const summary of summaries) {
      if ((wanted === undefined || wanted.has(summary.id)) && (traceId === undefined || traced.has(summary.id)) && await runInThreadScopeOnSeam(state, summary.id, scope)) {
        kept.push(withDeleted(listItemWithLink(state, summary, identities.get(summary.id)!, await state.devStore.records.threads.linkOf(summary.id), projectOf(summary.id))));
      }
    }
    return kept;
  }
  const wanted = threadId === undefined ? undefined : new Set(state.devStore.threads.runsOf(threadId));
  return summaries.filter((summary) => (wanted === undefined || wanted.has(summary.id)) && (traceId === undefined || traced.has(summary.id)) &&
    runInThreadScope(state, summary.id, scope))
    .map((summary) => withDeleted(listItem(state, summary, identities.get(summary.id)!, projectOf(summary.id))));
}

type BridgeCheckpointEvidence = Pick<StudioThreadRunState, "nativeInterrupt" | "bridgeCheckpointAt">;

/** Every run's summary by id: status and bridge evidence come from the same selected listing snapshot. */
export async function runSummaries(
  state: StudioServerState, isAborted: () => boolean = () => false
): Promise<ReadonlyMap<string, StudioRunSummary & BridgeCheckpointEvidence>> {
  let summaries = new Map<string, StudioRunSummary & BridgeCheckpointEvidence>();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (isAborted()) throw new DOMException("Request aborted", "AbortError");
    summaries = new Map();
    let changed = false;
    const close = state.reads.registry.onTouch(() => { changed = true; });
    try {
      await listStudioRuns(state.reads, (...observed) => {
        const [summary] = observed, evidence = nativeInterruptOf(...observed);
        summaries.set(summary.id, evidence === undefined ? summary : { ...summary, ...evidence });
      });
    } finally { close(); }
    if (isAborted()) throw new DOMException("Request aborted", "AbortError");
    // A local resume/start/finish during the async listing invalidates its captured records.
    // Limit global churn to three passes, then return the last internally coherent selection.
    // Normal reads use one listing pass and never perform a second per-run read.
    if (!changed) break;
  }
  return summaries;
}

const nativeInterruptOf: (...args: Parameters<StudioRunSummaryObserver>) => BridgeCheckpointEvidence | undefined = (summary, workflow, checkpoint) => {
  const metadata = workflow.metadata;
  if (!isJsonObject(metadata) || !isBridgeWorkflow(workflow) || !Object.hasOwn(metadata, "bridgeFramework")
    || metadata.bridgeFramework !== "langgraph" || checkpoint === undefined) return undefined;
  // Non-bridge runs and historical checkpoints are never projected/validated here. Invalid
  // current bridge evidence affects only this run, not another thread (or authorization scope).
  let current: ReturnType<typeof parseStudioCheckpoint>;
  try { current = parseStudioCheckpoint(checkpoint); }
  catch (error) {
    if (error instanceof StudioProtocolError && error.code === "invalid_run") return undefined;
    throw error;
  }
  if (current.id !== summary.lastCheckpointId || !isJsonObject(current.state.bridge) || current.state.bridge.entryId !== workflow.id) return undefined;
  // An explicit false records a newer effective bridge checkpoint that can supersede an old native pause.
  return { bridgeCheckpointAt: current.createdAt, nativeInterrupt: summary.status === "waiting" && current.phase === "waiting"
    && Array.isArray(current.state.steps) && current.state.steps.some((step) => isJsonObject(step)
      && Object.hasOwn(step, "status") && step.status === "waiting" && Object.hasOwn(step, "waiting")
      && isJsonObject(step.waiting) && Object.hasOwn(step.waiting, "kind") && step.waiting.kind === "interrupt") };
};

export async function withLink(state: StudioServerState, run: StudioRun, mode: RunViewMode = "public"): Promise<StudioRunView> {
  const link = state.devStore.runStoreExternal ? await state.devStore.records.threads.linkOf(run.id) : state.devStore.threads.linkOf(run.id);
  // On a run store URL the run's policy, its webhook flag and its notices are Postgres rows, read as the run's other servers read them.
  const remote = state.devStore.runStoreExternal ? state.devStore.records.policies : undefined;
  const storedPolicy = remote === undefined ? state.devStore.policies.get(run.id) : await remote.get(run.id);
  const policy = runPolicyView(storedPolicy);
  // The run preset it used, as its input metadata records it (W12).
  const entry = await state.devStore.runStore.index.get(run.id);
  const preset = studioPresetRunOf(entry?.input.metadata);
  const model = studioRunModelOf(entry?.input.metadata?.studioModel);
  const subagentModel = studioSubagentModelOf(entry?.input.metadata);
  const lineage = await state.devStore.lineageRecords.get(run.id);
  const startedBy = shownRunStarter(state, storedPolicy);
  const listing = run.status === "succeeded" ? runOutputFileListing(run.output) : undefined;
  // Run control: the last control action on the run, its run-record status and why it ended so (runs/run-control.ts).
  const controlled = await runControlViewFields(state, run);
  const view: StudioRunView = {
    ...run, checkpoints: run.checkpoints.map((checkpoint) => ({ ...checkpoint, state: mode === "planning" ? planningCheckpointState(checkpoint.state) : publicCheckpointState(checkpoint.state) })),
    threadId: link?.threadId ?? null, entryId: link?.entryId ?? null, ...(policy === undefined ? {} : { policy }),
    ...(run.status === "failed" && storedPolicy?.threadStateError !== undefined ? { error: storedPolicy.threadStateError } : {}),
    ...(preset === undefined ? {} : { preset: { id: preset.id, name: preset.name, version: preset.version } }),
    ...(preset?.incarnation === undefined ? {} : { presetIncarnation: preset.incarnation }),
    ...(model === undefined ? {} : { model }),
    ...(subagentModel === undefined ? {} : { subagentModel }),
    ...(lineage === undefined ? {} : { lineage }),
    ...(startedBy === undefined ? {} : { startedBy }),
    files: listing === undefined ? [] : [...listing.files],
    ...(listing === undefined || listing.droppedUrls === 0 ? {} : { filesDroppedUrls: listing.droppedUrls }),
    ...controlled
  };
  if (mode !== "public" || state.calls?.contentLane !== "off") return view;
  const notes = await reviewerNotesForThread(state, { runId: run.id, threadId: link?.threadId ?? null });
  return notes?.redact(view) ?? view;
}

/**
 * What the run was started with, for a read that asks for it (`GET /studio/v1/runs/{id}?include=request`): the metadata its first
 * start sent (a resume does not change it), without the keys the server owns, and the workflow input. Undefined when the run index
 * holds neither. The default run view never carries it: request metadata is not published beside a run (run-request-metadata.test.ts).
 */
export async function readRunRequest(state: StudioServerState, runId: string): Promise<StudioRunRequestView | undefined> {
  const stored: StudioRunIndexEntry | undefined = await state.devStore.runStore.index.get(runId);
  if (stored === undefined) return undefined;
  const source = (Object.hasOwn(stored, "startMetadata") ? stored.startMetadata : undefined) ?? stored.input.metadata;
  const metadata: JsonObject = {};
  for (const key of Object.keys(source ?? {})) {
    if (!isServerOwnedMetadataKey(key)) Object.defineProperty(metadata, key, { value: source![key], enumerable: true, writable: true, configurable: true });
  }
  const input = Object.hasOwn(stored.input, "input") ? stored.input.input as JsonValue | undefined : undefined;
  if (Object.keys(metadata).length === 0 && input === undefined) return undefined;
  const request = { ...(Object.keys(metadata).length === 0 ? {} : { metadata }), ...(input === undefined ? {} : { input }) };
  const notes = await reviewerNotesForRun(state, runId);
  if (notes === undefined) return request;
  return { ...notes.redact(request), ...(request.metadata === undefined ? {} : { metadata: notes.redactContent(request.metadata) }) };
}

// The trace id the run's view reports: a run executing here, its live attempt's (readRunView); otherwise the listed source's.
function listItem(state: StudioServerState, summary: StudioRunSummary, identity: ListedRunIdentity, project: string | null): StudioRunListItem {
  return listItemWithLink(state, summary, identity, state.devStore.threads.linkOf(summary.id), project);
}

function listItemWithLink(
  state: StudioServerState, summary: StudioRunSummary, identity: ListedRunIdentity,
  link: { readonly threadId: string | null; readonly entryId: string | null } | undefined, project: string | null
): StudioRunListItem {
  const traceId = state.reads.registry.active.get(summary.id)?.snapshot.traceId ?? identity.traceId;
  const entryId = link?.entryId ?? null;
  const agent = entryId !== null && state.entries.get(entryId)?.kind === "agent" ? runAgentIdentity(identity.workflow) : undefined;
  return {
    id: summary.id, workflowId: summary.workflowId, traceId, status: summary.status, createdAt: summary.createdAt, updatedAt: summary.updatedAt,
    lastCheckpointId: summary.lastCheckpointId ?? null, threadId: link?.threadId ?? null, entryId, project,
    ...(agent === undefined ? {} : { agent })
  };
}

// The live projection without the attempt-only fields (the attempt's runner id and replay offset).
function fromActive(snapshot: StudioActiveRun): StudioRun {
  const { executionId: _executionId, eventOffset: _eventOffset, approvals: _approvals, ...run } = snapshot;
  return run;
}

/** Reports `waiting` on GET /studio/v1/runs/{id} while an active run has a tool approval interrupt waiting for a person. */
export async function withPendingApprovalStatus(state: StudioServerState, view: StudioRunView): Promise<StudioRunView> {
  const status = await readShownRunStatus(state.controls?.interrupts, view.id, view.status);
  if (status === view.status) return view;
  return { ...view, status, ...(view.recordStatus === undefined ? {} : { recordStatus: studioRunRecordStatus(status) }) };
}
