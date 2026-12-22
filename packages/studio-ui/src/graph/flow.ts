// The graph document as @xyflow/react nodes and edges: one concern, pure. Exactly one flow node per document
// node (an expanded `workflow` or `map` node is a group holding its children), one flow edge per document
// edge, and the run overlay (statuses, previews and times of top-level nodes, taken, running and dimmed edges)
// laid on top. A back edge (a loop) carries the route the layout gave it, beside the cards; a forward edge carries the
// route the layout gave it and where its pill sits (layout.ts, forward-routes.ts); edges between one pair of steps share
// one line (parallel-edges.ts), drawn once in the look of them all, each keeping its own state and pill. A card's height
// is its own (56 px before it ran, 76 after, more with a two-line name or an error); the layout lays it out in a slot at
// least that tall (slot-heights.ts), so a grown card moves the rows below it, and a run's status line never moves anything.

import { MarkerType, type Edge, type Node } from "@xyflow/react";
import type { StudioGraphDocument, StudioGraphNode } from "@omega/studio-protocol/client";
import type { NodeStatus } from "../run/status.js";
import { cardLook } from "./card-look.js";
import type { ForwardRoute } from "./forward-routes.js";
import type { GraphLayout } from "./layout.js";
import type { LoopRoute } from "./loop-routes.js";
import { toolCallWords, type MapToolCall } from "./map-tool-calls.js";
import { edgeText, type EdgeText } from "./model.js";
import type { PreviewText } from "./node-preview.js";
import type { NodeRuns } from "./node-runs.js";
import { nodeName } from "./node-words.js";
import { opensSubgraph } from "./subgraph-view.js";

/** What a card shows of the step it ran, at the moment the map draws. */
export interface CardFacts {
  /** Line 2 once the node ran (its record read as one line). */
  readonly preview?: PreviewText | undefined;
  /** A failed step's first error line, under the card. */
  readonly error?: PreviewText | undefined;
  /** Its own time ("0.4 s") and a person's wait on it ("✋ 4.1 s"), from the server's run totals. */
  readonly time?: string | undefined;
  readonly wait?: string | undefined;
  /** A step that ran more than once by the moment shown: how many times, and each run (node-runs.ts). */
  readonly runs?: NodeRuns | undefined;
  /** A step running now inside a loop: "pass 2 of 3". */
  readonly pass?: string | undefined;
  /** A failed step a person's reject of its approval stopped: the card reads Rejected, not Failed. */
  readonly rejected?: true;
  /**
   * An approval step's decision in words, as its card's line 2 shows it without the mark ("Rejected: Not eligible.",
   * "Approved"): the outline says it after the step's status.
   */
  readonly decision?: string | undefined;
  /** An agent step's tool calls in the run shown, one per tool (map-tool-calls.ts): drawn under its card, said in its name. */
  readonly tools?: readonly MapToolCall[] | undefined;
}

export interface CanvasOverlay {
  /** Top-level node statuses of the run shown; undefined when no run is shown. */
  readonly statuses: Readonly<Record<string, NodeStatus>> | undefined;
  /** Edges the shown moment had taken. */
  readonly taken: ReadonlySet<string>;
  readonly selectedNodeId: string | undefined;
  /** A forked run's edited nodes (marked ◆) and the nodes it took as they were from the run it came from (Reused ↺). */
  readonly edited?: ReadonlySet<string>;
  readonly inherited?: ReadonlySet<string>;
  /** The later steps whose record shows they read a value the fork's edit set ("Uses edit"). */
  readonly usesEdit?: ReadonlySet<string>;
  /** Taken edges into a node that runs now (dashed, moving). */
  readonly running?: ReadonlySet<string>;
  /** The approval nodes whose step failed because a person rejected it: they read Rejected, not Failed. */
  readonly rejected?: ReadonlySet<string>;
  /** Nodes that ran only after the moment shown (an earlier step is selected): drawn as Not run, faded. */
  readonly dimmed?: ReadonlySet<string>;
  readonly cards?: ReadonlyMap<string, CardFacts>;
  /** Hover/focus-only execution counts and recorded elapsed time, including nodes with zero runs. */
  readonly timings?: ReadonlyMap<string, string>;
  /** A paused run: the nodes it paused before (Paused before) and after (a ⏸ after mark). */
  readonly pausedBefore?: ReadonlySet<string>;
  readonly pausedAfter?: ReadonlySet<string>;
  /** The run shown is paused at its newest step: a node it has not run reads "Waiting to run". */
  readonly pausedRun?: boolean;
  /** The strip's step an earlier moment is at ("step 2 of 4"), for the note on the map. */
  readonly earlierAt?: string | undefined;
  /** A previewed plan (§6.5 preview mode, fork/plan-preview.ts): its nodes that will run (↻) or won't, its edges added and removed. */
  readonly plan?: CanvasPlan;
  /** How many times each step that ran more than once ran in the whole turn (the slots of an Expanded map). */
  readonly repeats?: ReadonlyMap<string, number>;
  /** The run shown (undefined for the declared graph): while it stays the same, a card's slot never shrinks (slot-heights.ts). */
  readonly runId?: string;
}

export interface CanvasPlan {
  readonly willRun: ReadonlySet<string>;
  readonly wontRun: ReadonlySet<string>;
  readonly addedEdges: ReadonlySet<string>;
  readonly removedEdges: ReadonlySet<string>;
}

export interface StudioNodeData extends Record<string, unknown> {
  readonly node: StudioGraphNode;
  /** Outgoing condition paths for line 2 before a run: the whole document is needed, so the card gets it. */
  readonly graph: Pick<StudioGraphDocument, "edges" | "entryId">;
  /** The node's status in the run shown; undefined for a static graph and for nodes inside a nested graph. */
  readonly status: NodeStatus | undefined;
  readonly onXray: (depth: number) => void;
  readonly onOpenSubgraph?: ((node: StudioGraphNode) => void) | undefined;
  /** Its output was edited in the fork this run is (◆), or it was taken as it was from the run the fork came from. */
  readonly edited?: boolean;
  readonly inherited?: boolean;
  /** Its step read a value the fork's edit set. */
  readonly usesEdit?: true;
  /** Its step failed because a person rejected the approval: the card reads Rejected. */
  readonly rejected?: true;
  readonly dimmed?: boolean;
  readonly facts?: CardFacts;
  readonly timing?: string | undefined;
  readonly pause?: "before" | "after";
  /** Not run in a paused run: it waits for the run to continue. */
  readonly waitingToRun?: boolean;
  /** Its status in a previewed plan: it will run, or it won't. */
  readonly plan?: "will-run" | "wont-run";
  /** The map lists each run of a step that ran more than once (Expanded), instead of ×N (Aggregated). */
  readonly expanded?: boolean;
  /** A failed step's whole error is shown (the person opened it), and how to open or close it. */
  readonly errorOpen?: boolean;
  readonly onError?: (nodeId: string) => void;
  /** Opens the step's Calls (its tool calls drawn under the card lead there). */
  readonly onOpenCalls?: (nodeId: string) => void;
}

export interface StudioEdgeData extends Record<string, unknown> {
  readonly text: EdgeText | undefined;
  readonly fallback: boolean;
  readonly taken: boolean;
  readonly running: boolean;
  readonly dimmed: boolean;
  /** In a previewed plan: the new path takes it (dotted) or no longer does (struck). */
  readonly plan?: "added" | "removed";
  /** A back edge (a loop) is drawn along its route beside the cards (loop-routes.ts), never between their handles. */
  readonly route?: LoopRoute;
  /** A forward edge's route and its pill, as the layout placed them (forward-routes.ts). */
  readonly forward?: ForwardRoute;
  /** Seen in a run but not declared (an observed graph): dotted, and said so in its title. */
  readonly observed?: boolean;
  /**
   * The line it shares with the other edges between its two steps (parallel-edges.ts): whether this edge draws it (the
   * first declared does; the others keep a path with no stroke), and the line's look, taken from all of them: taken or
   * running when any is, dimmed when its step is and none was taken, dashed as a fallback only when every one is. In a
   * previewed plan the line reads "added" when the new path takes any of its edges, else "removed" when it drops any.
   */
  readonly line?: {
    readonly lead: string; readonly drawn: boolean; readonly taken: boolean; readonly running: boolean; readonly dimmed: boolean; readonly fallback: boolean;
    readonly plan?: "added" | "removed";
  };
}

/** How the map shows a step that ran more than once: once with ×N, or each run in order. */
export type MapMode = "aggregated" | "expanded";

export type StudioFlowNode = Node<StudioNodeData, "studio" | "studioGroup">;
export type StudioFlowEdge = Edge<StudioEdgeData, "studio">;

/** The failed steps whose whole error the person opened, and how a card opens or closes its own. */
export interface CardErrors {
  readonly open: ReadonlySet<string>;
  readonly toggle: (nodeId: string) => void;
}

export function flowNodes(
  doc: StudioGraphDocument, layout: GraphLayout, overlay: CanvasOverlay, onXray: (depth: number) => void, mode: MapMode = "aggregated",
  errors?: CardErrors, onOpenSubgraph?: (node: StudioGraphNode) => void, onOpenCalls?: (nodeId: string) => void
): StudioFlowNode[] {
  const byId = new Map(doc.nodes.map((node) => [node.id, node]));
  return layout.nodes.map((laid) => {
    const node = byId.get(laid.id)!;
    const top = node.parentId === null;
    const dimmed = top && overlay.dimmed?.has(node.id) === true;
    const status = overlay.statuses === undefined || !top ? undefined : dimmed ? "not-run" : overlay.statuses[node.id] ?? "not-run";
    const edited = overlay.edited?.has(node.id) === true;
    const pause = overlay.pausedBefore?.has(node.id) === true ? "before" : overlay.pausedAfter?.has(node.id) === true ? "after" : undefined;
    const facts = dimmed ? undefined : overlay.cards?.get(node.id);
    const data: StudioNodeData = {
      node, graph: doc, status, onXray, onOpenSubgraph,
      timing: overlay.plan !== undefined || overlay.statuses === undefined || !top ? undefined : overlay.timings?.get(node.id),
      ...(edited ? { edited: true } : {}),
      ...(top && !edited && !dimmed && status !== "not-run" && overlay.usesEdit?.has(node.id) === true ? { usesEdit: true as const } : {}),
      ...(top && status === "failed" && overlay.rejected?.has(node.id) === true ? { rejected: true as const } : {}),
      ...(overlay.inherited?.has(node.id) === true && !edited ? { inherited: true } : {}),
      ...(dimmed ? { dimmed: true } : {}),
      ...(top && !dimmed && status === "not-run" && overlay.pausedRun === true ? { waitingToRun: true } : {}),
      ...(facts === undefined ? {} : { facts }),
      ...(pause === undefined || dimmed ? {} : { pause }),
      ...(top && overlay.plan?.willRun.has(node.id) === true ? { plan: "will-run" as const } : top && overlay.plan?.wontRun.has(node.id) === true ? { plan: "wont-run" as const } : {}),
      ...(mode === "expanded" && facts?.runs !== undefined ? { expanded: true } : {}),
      ...(facts?.error === undefined || errors === undefined ? {} : { errorOpen: errors.open.has(node.id), onError: errors.toggle }),
      ...(facts?.tools === undefined || onOpenCalls === undefined ? {} : { onOpenCalls })
    };
    return {
      id: node.id,
      type: laid.group ? "studioGroup" : "studio",
      position: { x: laid.x, y: laid.y },
      ...(laid.parentId === null ? {} : { parentId: laid.parentId }),
      width: laid.width,
      // A group is as large as its laid-out children; a card is as tall as what it says (the slot keeps its place).
      ...(laid.group ? { height: laid.height, style: { width: laid.width, height: laid.height } } : { style: { width: laid.width } }),
      draggable: false,
      connectable: false,
      selected: overlay.selectedNodeId === node.id,
      ariaLabel: nodeAriaLabel(data),
      ...(data.timing === undefined ? {} : { domAttributes: { "aria-description": data.timing } }),
      data
    };
  });
}

export function flowEdges(doc: StudioGraphDocument, overlay: CanvasOverlay, layout?: Pick<GraphLayout, "routes" | "forward">): StudioFlowEdge[] {
  const isTaken = (id: string) => overlay.taken.has(id);
  const isRunning = (id: string) => isTaken(id) && overlay.running?.has(id) === true;
  const isAdded = (id: string) => overlay.plan?.addedEdges.has(id) === true;
  const isRemoved = (id: string) => overlay.plan?.removedEdges.has(id) === true;
  const kinds = new Map(doc.edges.map((edge) => [edge.id, edge.kind]));
  return doc.edges.map((edge) => {
    const route = layout?.routes.get(edge.id);
    const forward = layout?.forward.get(edge.id);
    const taken = isTaken(edge.id);
    const running = isRunning(edge.id);
    // An edge into a step that ran only later fades with it, unless the run had taken it by then: a decision that had
    // routed stays drawn as taken (2 px primary), so the map never reads as if the other branch had been chosen.
    const dimmed = overlay.dimmed?.has(edge.target) === true && !taken;
    const shared = forward?.line;
    // A previewed plan on a shared line (§6.5 preview mode): only its first edge draws a stroke, so the line says the plan
    // for all of them, as it says taken: added when the new path takes any of its edges, else removed when it drops any.
    const linePlan = shared === undefined ? undefined
      : shared.members.some(isAdded) ? "added" as const : shared.members.some(isRemoved) ? "removed" as const : undefined;
    const line = shared === undefined ? undefined : {
      lead: shared.lead, drawn: shared.lead === edge.id, taken: shared.members.some(isTaken), running: shared.members.some(isRunning),
      dimmed: overlay.dimmed?.has(edge.target) === true && !shared.members.some(isTaken), fallback: shared.members.every((id) => kinds.get(id) === "fallback"),
      ...(linePlan === undefined ? {} : { plan: linePlan })
    };
    const look = line ?? { taken, dimmed };
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: "studio",
      focusable: false,
      selectable: false,
      // A shared line has one arrow, on the edge that draws it.
      ...(line?.drawn === false ? {} : { markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: look.taken && !look.dimmed ? "var(--primary)" : "var(--edge)" } }),
      zIndex: edge.parentId === null ? 0 : 1,
      data: {
        text: edgeText(edge), fallback: edge.kind === "fallback", taken, running, dimmed,
        ...(isAdded(edge.id) ? { plan: "added" as const } : isRemoved(edge.id) ? { plan: "removed" as const } : {}),
        ...(route === undefined ? {} : { route }), ...(forward === undefined ? {} : { forward }), ...(edge.observed === true ? { observed: true } : {}),
        ...(line === undefined ? {} : { line })
      }
    };
  });
}

/**
 * What a screen reader hears for a card: its name, its kind and the status word the card shows ("Reused", "Paused
 * before", "Waiting for you"); a card dimmed back to an earlier step says it had not run by the step shown.
 */
function nodeAriaLabel(data: StudioNodeData): string {
  const { node } = data;
  const kind = node.kind === "workflow" || node.kind === "map" ? `${node.kind} step`
    : node.kind === "node" && opensSubgraph(node) ? "subgraph" : `${node.kind} node`;
  const look = cardLook(data).look;
  const word = look === undefined ? "" : data.dimmed === true ? ", not run by the step shown" : `, ${look.word.toLowerCase()}`;
  const tools = data.dimmed === true || data.facts?.tools === undefined || data.facts.tools.length === 0 ? "" : `, ${toolCallWords(data.facts.tools)}`;
  return `${nodeName(node)}, ${kind}${word}${tools}`;
}
