// What the map lays over the graph (STUDIO-10X §6.5): one concern, pure, plus the hook that memoizes it. From the
// shown run (the W7 rule's model, never a second reading of the run's status), the selection and the server's run
// totals it builds the canvas overlay: the moment's statuses, taken, running and dimmed edges, each node's line 2 and
// error line from its own step record, its own time and a person's wait from the totals (summed over its runs when it
// ran more than once, with each run for Expanded), the pass a running step of a loop is in, a fork's edited and
// reused nodes (a card the edit changed, or that used it, previews the field the edit set when its output holds it, so
// the map says what See what changed says), and where a paused run stopped. The page passes the run it shows; the map
// does not read it again (the hook reads only the run a fork came from, for what its edit changed).
// A step's runs are counted as the story counts its rows: the record of a step that waited for a person and the record
// of the run the decision resumed are one run, so one approval is never ×2.

import { useMemo } from "react";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { useForkChanges, type StateChange } from "../fork/StateChanged.js";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import type { RunModel } from "../run/run-model.js";
import { isApprovalRejection } from "../run/status.js";
import { stepCheckpoints } from "../run/run-model.js";
import { rejectedGate } from "../run/status.js";
import { loopFacts, nodeLoops } from "./back-edges.js";
import type { CanvasOverlay, CardFacts } from "./flow.js";
import { mapMoment, recordsUpTo, stepNumber, type MapSelection } from "./map-moment.js";
import { editedPreview, errorLine, previewLine, shownEdit, type StepRecord } from "./node-preview.js";
import { nodeRunsByNode, runCounts, runningPass } from "./node-runs.js";
import { nodeTime, seconds, type NodeTotalsSource } from "./node-times.js";
import { nodeTimings } from "./node-timing.js";
import { STOPPED_SAID_MS } from "../story/run-line.js";

export interface MapOverlayInput {
  /** The run as the page shows it (`useShownRun`); undefined for the declared graph. */
  readonly run: RunModel | undefined;
  readonly graph: Pick<StudioGraphDocument, "nodes" | "edges"> | undefined;
  readonly selection: MapSelection;
  /** Server totals for the visible time line; hover/focus timing separately uses recorded elapsed time. */
  readonly totals?: NodeTotalsSource | undefined;
  /** The one model the entry calls, for a failed agent step whose node and error name none (add-model/useEntryModel.ts). */
  readonly entryModel?: string | undefined;
  /**
   * Where a bridged run waits at a breakpoint (the breakpoint lists of its pending interrupt). A bridged run is
   * `waiting` and carries no `view.pause`, so the card is marked from these; used only for the newest moment. Only lists the
   * process reported (`listed`) mark a card: an older process names one bare node, which may be a different node of the same name.
   */
  readonly pausedAt?: { readonly before: readonly string[]; readonly after: readonly string[]; readonly listed?: boolean } | undefined;
  /** The run is a fork whose edit changed nothing (story/turn-model.ts): no step of it is marked edited. */
  readonly unchanged?: boolean | undefined;
  /** The steps whose record shows they read a value the fork's edit set (fork/StateChanged.ts readBy): marked "Uses edit". */
  readonly usesEdit?: readonly string[] | undefined;
  /** A fork's changed values and the state of the saved point it started from (fork/StateChanged.ts useForkChanges). */
  readonly edit?: { readonly changes: readonly StateChange[]; readonly before?: unknown } | undefined;
}

/** An approval step's decision as the outline says it: its card's line 2 without the mark ("Rejected: Not eligible."). */
function decisionFact(record: { readonly kind: string; readonly status: string; readonly output?: unknown }): { decision?: string } {
  const output = record.output;
  if (record.kind !== "approval" || record.status === "failed" || typeof output !== "object" || output === null) return {};
  const { approved, reason } = output as { approved?: unknown; reason?: unknown };
  if (typeof approved !== "boolean") return {};
  const why = typeof reason === "string" && reason.trim() !== "" ? `: ${reason.trim().replace(/\s+/g, " ")}` : "";
  return { decision: `${approved ? "Approved" : "Rejected"}${why}` };
}

const NO_GRAPH: Pick<StudioGraphDocument, "nodes" | "edges"> = { nodes: [], edges: [] };

const shownStep = (place: { readonly step: number; readonly count: number }) => `step ${place.step} of ${place.count}`;

export function mapOverlay({ run, graph = NO_GRAPH, selection, totals, entryModel, pausedAt, unchanged, usesEdit, edit }: MapOverlayInput): CanvasOverlay {
  const moment = mapMoment(run, graph, selection);
  const lineage = run?.view?.lineage;
  const fork = lineage !== undefined && lineage.relation !== "copy";
  const editedIds = fork && !unchanged ? lineage.editedNodeIds : [];
  const cards = new Map<string, CardFacts>();
  // A step that ran more than once by the moment: ×N and the sum of its times (Aggregated), or each run (Expanded). A
  // wait for a person and the run it resumed count once.
  const counted = oneRunPerWait(recordsUpTo(run, moment.superstep), totals);
  const repeated = nodeRunsByNode(counted.records, graph, moment.taken, counted.totals);
  const solo = soloAgent(totals, graph);
  for (const [nodeId, { record, occurrence }] of moment.records) {
    const found = nodeTime(totals, nodeId, occurrence);
    const time = found !== undefined && nodeId === solo?.nodeId ? { ...found, own: solo.own } : found;
    const runs = repeated.get(nodeId);
    cards.set(nodeId, {
      preview: editedLine(record, editedIds, fork && !unchanged ? usesEdit : undefined, edit) ?? previewLine(record, graph, moment.taken), error: errorLine(record, declaredModel(graph, nodeId) ?? entryModel),
      // A person's reject of the step's approval stopped it: the card says Rejected.
      ...(record.status === "failed" && isApprovalRejection(record.metadata) ? { rejected: true as const } : {}),
      ...decisionFact(record),
      ...(runs !== undefined ? { time: runs.total, wait: runs.wait, runs } : time === undefined ? {} : { time: time.own, wait: time.wait })
    });
  }
  // A step running now inside a loop says which pass it is in.
  if (run !== undefined && moment.superstep === undefined) {
    const loops = nodeLoops(graph, loopFacts(graph));
    const newest = stepCheckpoints(run).at(-1);
    for (const [nodeId, status] of Object.entries(run.nodes)) {
      if (status !== "running") continue;
      const pass = runningPass(loops.get(nodeId), newest);
      if (pass !== undefined) cards.set(nodeId, { ...cards.get(nodeId), pass });
    }
  }
  const pause = run?.status === "paused" && moment.superstep === undefined ? run.view?.pause : undefined;
  const bridged = pause === undefined && pausedAt?.listed === true && run?.view?.pause === undefined && run?.status === "waiting" && moment.superstep === undefined
    ? pausedAt : undefined;
  const earlier = moment.earlierAt;
  const gate = rejectedGate(run?.view);
  return {
    ...(run === undefined ? {} : { runId: run.runId }),
    statuses: moment.statuses,
    ...(moment.superstep === undefined && gate !== undefined ? { rejected: new Set([gate.nodeId]) } : {}),
    taken: moment.taken,
    selectedNodeId: selection.nodeId,
    running: moment.running,
    dimmed: moment.dimmed,
    cards,
    timings: nodeTimings(run, graph, moment),
    ...(run?.status === "paused" && moment.superstep === undefined ? { pausedRun: true } : {}),
    // How many times each step ran in the whole turn (not the moment), so an Expanded map keeps its slots while you scrub.
    repeats: runCounts(oneRunPerWait(recordsUpTo(run, undefined), undefined).records),
    ...(fork ? { edited: new Set(unchanged ? [] : lineage.editedNodeIds), inherited: new Set(lineage.inheritedNodeIds) } : {}),
    ...(fork && !unchanged && usesEdit !== undefined && usesEdit.length > 0 ? { usesEdit: new Set(usesEdit) } : {}),
    // Only a node the run shows paused is Paused before, and only a finished one carries ⏸ after: a pause read before
    // the run moved on never marks a node it no longer holds.
    ...(pause === undefined ? {} : {
      pausedBefore: new Set(pause.before.filter((id) => run?.nodes[id] === "paused")),
      pausedAfter: new Set(pause.after.filter((id) => run?.nodes[id] === "done"))
    }),
    // A bridged pause: each pending id the graph draws, else its nearest drawn ancestor ("review:check" → "review").
    ...(bridged === undefined ? {} : { pausedBefore: drawnIds(graph, bridged.before), pausedAfter: drawnIds(graph, bridged.after) }),
    // Numbered as the step view numbers it (map-moment.ts stepNumber: a resumed wait is one step with its run), so both say the same step.
    ...(earlier === undefined || run === undefined ? {} : { earlierAt: shownStep(stepNumber(stepCheckpoints(run), earlier.step)) })
  };
}

/**
 * Line 2 of a step the fork's edit changed (◆ Edited) or that used it (Uses edit): the field the edit set and its new
 * value, when the step's output holds it; undefined otherwise (its own preview then).
 */
function editedLine(record: StepRecord, editedIds: readonly string[], usesEdit: readonly string[] | undefined, edit: MapOverlayInput["edit"]) {
  if (edit === undefined || record.status !== "succeeded") return undefined;
  const own = editedIds.includes(record.nodeId), used = usesEdit?.includes(record.nodeId) === true;
  if (!own && !used) return undefined;
  for (const change of edit.changes) {
    if (!(own && change.key.startsWith(`${record.nodeId}.`)) && !(used && change.readBy?.includes(record.nodeId) === true)) continue;
    const line = editedPreview(shownEdit(record.output, change, edit.before, editedIds));
    if (line !== undefined) return line;
  }
  return undefined;
}

/** The drawn node for each id: the node of that id, else the nearest drawn ancestor (trailing `:segment` removed). */
function drawnIds(graph: Pick<StudioGraphDocument, "nodes">, ids: readonly string[]): Set<string> {
  const drawn = new Set(graph.nodes.map((node) => node.id));
  const marked = new Set<string>();
  for (const id of ids) {
    let at = id;
    while (!drawn.has(at) && at.includes(":")) at = at.slice(0, at.lastIndexOf(":"));
    if (drawn.has(at)) marked.add(at);
  }
  return marked;
}

/**
 * The runs of each step as the story shows them (step-rows.ts): a record that waited for a person, once its step ran
 * again (the run the decision resumed), is part of that run and not a run of its own. The server numbers every record,
 * the waiting one included, so each run keeps its own totals row, renumbered to its place among the runs kept.
 */
function oneRunPerWait(records: readonly StepRecord[], totals: NodeTotalsSource | undefined): {
  readonly records: readonly StepRecord[]; readonly totals: NodeTotalsSource | undefined;
} {
  const recorded = new Map<string, number>();
  const kept = new Map<string, number>();
  const runs: StepRecord[] = [];
  const steps: NodeTotalsSource["steps"][number][] = [];
  records.forEach((record, index) => {
    const occurrence = (recorded.get(record.nodeId) ?? 0) + 1;
    recorded.set(record.nodeId, occurrence);
    if (record.status === "waiting" && records.slice(index + 1).some((later) => later.nodeId === record.nodeId)) return;
    const at = (kept.get(record.nodeId) ?? 0) + 1;
    kept.set(record.nodeId, at);
    runs.push(record);
    const row = totals?.steps.find((step) => step.nodeId === record.nodeId && step.occurrence === occurrence);
    if (row !== undefined) steps.push({ ...row, occurrence: at });
  });
  return { records: runs, totals: totals === undefined ? undefined : { steps } };
}

/**
 * A turn whose one step of work is one agent's single run: that agent's card says the turn's own time (its agent time,
 * with a stop too short for the run line to name: StepsGroup workedMs), so the turn and its agent read one figure, not
 * 2.7 s on the run line and 2.6 s on the card. Input and output steps take no time of their own.
 */
function soloAgent(totals: NodeTotalsSource | undefined, graph: Pick<StudioGraphDocument, "nodes">): { readonly nodeId: string; readonly own: string } | undefined {
  if (totals?.agentMs === undefined || totals.live !== false) return undefined;
  const kind = (id: string) => graph.nodes.find((node) => node.id === id)?.kind;
  const work = totals.steps.filter((row) => kind(row.nodeId) !== "input" && kind(row.nodeId) !== "output");
  const only = work.length === 1 ? work[0]! : undefined;
  if (only === undefined || only.occurrence !== 1 || only.agentMs === null || kind(only.nodeId) !== "agent") return undefined;
  const idle = totals.idleMs ?? 0;
  return { nodeId: only.nodeId, own: seconds(totals.agentMs + (idle < STOPPED_SAID_MS ? idle : 0)) };
}

/** The model a node declares (`config.model`, as an agent's line 2 reads it), for a failure that names none. */
function declaredModel(graph: Pick<StudioGraphDocument, "nodes">, nodeId: string): string | undefined {
  const model = graph.nodes.find((node) => node.id === nodeId)?.config?.model;
  return typeof model === "string" && model !== "" ? model : undefined;
}

/** The overlay for the run shown, recomputed only when what it reads changes. */
export function useMapOverlay(input: MapOverlayInput): CanvasOverlay {
  const { run, graph, selection, totals, entryModel, pausedAt, unchanged, usesEdit } = input;
  // A fork's edit, read here from the run it came from (the page passes which steps used it, not what it changed).
  const changed = useForkChanges(run?.view, useOptionalConnection());
  const edit = input.edit ?? (changed.changes.length === 0 ? undefined : { changes: changed.changes, before: changed.before });
  const editKey = edit === undefined ? "" : JSON.stringify(changed.pair ?? null) + edit.changes.length;
  const usesKey = usesEdit === undefined ? "" : usesEdit.join("\n");
  const pausedKey = pausedAt === undefined ? "" : JSON.stringify([pausedAt.before, pausedAt.after, pausedAt.listed === true]);
  return useMemo(() => mapOverlay({ run, graph, selection: { step: selection.step, nodeId: selection.nodeId }, totals, entryModel, pausedAt, unchanged, usesEdit, edit }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [run, graph, selection.step, selection.nodeId, totals, entryModel, pausedKey, unchanged, usesKey, editKey]);
}
