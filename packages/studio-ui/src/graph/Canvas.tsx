// The map's canvas (STUDIO-10X §6.5): one concern. It draws the laid-out graph with @xyflow/react, never moves a node
// by hand, and reports clicks. The layout gets each card's measured height (slot-heights.ts), so a card that grows (a
// failed step's error, opened in full or not) moves the rows below it instead of covering them; the canvas carries the
// layout's revision (`data-layout`) so a reader can wait for it. Loops are drawn beside the cards (layout.ts,
// loop-routes.ts) and counted in the fit with every pill, so a loop's lane and pill are never cut off at the pane's edge. It fits itself whenever the graph or its pane changes, at a readable scale (map-scale.ts:
// never below 0.85; on a phone it is fitted above the zoom row and centred across; a graph too tall for that scrolls inside the pane, the wheel pans; on a phone a graph
// wider than the panel at the floor widens the pane to hold it and the panel scrolls sideways in its own box, opening centred, until Fit), and brings the selected node
// into view (scrolling the panel first). Zoom in, zoom out, Fit and an overview (minimap) sit on it from the first paint (MapControls.tsx; the keys + - 0 and `f`
// work too; a ctrl+wheel notch is one 1.15x step); a pan or zoom keeps where the person put the map until Fit. A soft fade at a pane edge says the graph continues past it. When an earlier step is selected one quiet line
// (announced politely) says the map shows that moment. It renders every node, not only the visible ones, so what is
// on the page is exactly the graph document. A map that cannot be drawn says so in its place (map-problem.tsx): an
// error from the layout is caught where it is called, and MapBoundary round the whole map catches one while drawing it,
// so the page is never blank and the graph is still there as a list.

import {
  ReactFlow, ReactFlowProvider, useReactFlow, useStore, useUpdateNodeInternals, type NodeChange, type NodeMouseHandler, type ReactFlowState, type Viewport
} from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject, type ReactElement, type RefObject } from "react";
import type { StudioGraphDocument, StudioGraphNode } from "@omega/studio-protocol/client";
import type { ResolvedTheme } from "../theme/theme.js";
import { STUDIO_CANVAS_LAYERS } from "./canvas-layers.js";
import { EdgeLine } from "./EdgeLine.js";
import { flowEdges, flowNodes, type CanvasOverlay, type MapMode, type StudioFlowNode } from "./flow.js";
import { NODE_HEIGHT } from "./layout.js";
import type { Box } from "./loop-routes.js";
import { MapBoundary, MapProblem, tryLayout } from "./map-problem.js";
import { expandedHeight } from "./node-runs.js";
import { slotsKey, useSlotHeights } from "./slot-heights.js";
import { edgesPast, fitPane, inView, MAP_NARROW_QUERY, MAP_PADDING, MAP_ZOOM_FLOOR, MAP_ZOOM_MAX, MAP_ZOOM_MIN, revealBox, sameViewport } from "./map-scale.js";
import { MapControls } from "./MapControls.js";
import { StudioGroupCard, StudioNodeCard } from "./NodeCard.js";
import { InstructionsOpenContext } from "./NodeAssistant.js";
import "./map.css";

const NODE_TYPES = { studio: StudioNodeCard, studioGroup: StudioGroupCard };
const EDGE_TYPES = { studio: EdgeLine };

export interface CanvasProps {
  readonly graph: StudioGraphDocument;
  readonly overlay: CanvasOverlay;
  readonly theme: ResolvedTheme;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onXray: (depth: number) => void;
  readonly onOpenSubgraph?: (node: StudioGraphNode) => void;
  /** Opens a step's Calls: an agent card's tool calls (map-tool-calls.ts) lead there. */
  readonly onOpenCalls?: (nodeId: string) => void;
  readonly focusId?: string | undefined;
  /** Bumped to ask for a fit (the `f` key). */
  readonly fitRequest: number;
  /** A step that ran more than once: once with ×N (Aggregated, the default) or each run listed (Expanded). */
  readonly mode?: MapMode;
}

/** Whether every node has been measured (a controlled flow never marks its nodes initialized itself). */
const allMeasured = (state: ReactFlowState): boolean => {
  if (state.nodeLookup.size === 0) return false;
  for (const node of state.nodeLookup.values()) if (node.measured.width === undefined || node.measured.height === undefined) return false;
  return true;
};

/** Where the canvas itself last put the map (a fit or a reveal): a move that ends anywhere else is the person's. */
type Settled = MutableRefObject<Viewport | undefined>;

/**
 * Fits the graph at a readable scale: once its nodes are measured, whenever the pane or a card's size changes (a card
 * grows a line when its step runs) while the person has not moved the map, and on request.
 */
function FitMap({ request, moved, revision, onFitted, settled, loops }: {
  readonly request: number; readonly moved: boolean; readonly revision: string; readonly onFitted: () => void; readonly settled: Settled;
  /** The box the cards, lines and pills take (lines and pills are edges, so the nodes' bounds leave them out). */
  readonly loops: Box | undefined;
}): null {
  const flow = useReactFlow();
  const ready = useStore(allMeasured);
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  // Once Fit was pressed, the map is fitted whole (every node inside the pane) until the graph changes.
  const whole = useRef(false);
  const fit = useCallback(() => {
    if (width <= 0 || height <= 0) return;
    // Bounds of the drawn cards (as measured), so a card's own height counts.
    const ids = flow.getNodes().filter((node) => node.parentId === undefined).map((node) => node.id);
    if (ids.length === 0) return;
    const nodes = flow.getNodesBounds(ids);
    const box = loops === undefined ? nodes : union(nodes, loops);
    const target = fitPane(box, width, height, whole.current, globalThis.matchMedia?.(MAP_NARROW_QUERY).matches ?? false);
    // Recorded before the move: its own end arrives later (debounced) and a person's gesture can cancel it.
    settled.current = target;
    void flow.setViewport(target);
    onFitted();
  }, [flow, width, height, onFitted, settled, loops]);
  const first = useRef(true);
  useEffect(() => {
    if (!ready) return;
    if (first.current || !moved) { first.current = false; fit(); }
  // A change refits only while the person has not moved the map; their pan and zoom stay until they press Fit.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, width, height, revision]);
  useEffect(() => { if (request > 0) { whole.current = true; fit(); } }, [request]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

/**
 * Brings the selected node into view (keeping the zoom) when it is outside what is on screen: on a phone, where the panel
 * scrolls sideways over a pane wider than itself, by scrolling the panel first, then by moving the map for what is left.
 */
function RevealSelected({ nodeId, settled, host }: { readonly nodeId: string | undefined; readonly settled: Settled; readonly host: RefObject<HTMLDivElement> }): null {
  const flow = useReactFlow();
  const ready = useStore(allMeasured);
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  useEffect(() => {
    if (!ready || nodeId === undefined || width <= 0) return;
    const node = flow.getInternalNode(nodeId);
    if (node === undefined) return;
    const box = { ...node.internals.positionAbsolute, width: node.measured.width ?? 0, height: node.measured.height ?? 0 };
    const viewport = flow.getViewport();
    const panel = host.current;
    const room = panel === null || panel.clientWidth <= 0 ? width : Math.min(width, panel.clientWidth);
    const seen = (offset: number) => ({ ...viewport, x: viewport.x - offset });
    let offset = panel?.scrollLeft ?? 0;
    if (inView(box, seen(offset), room, height)) return;
    if (panel !== null && panel.scrollWidth > panel.clientWidth) {
      const left = box.x * viewport.zoom + viewport.x;
      const right = left + box.width * viewport.zoom;
      const want = left < offset ? left - MAP_PADDING : right > offset + room ? right - room + MAP_PADDING : offset;
      panel.scrollLeft = Math.max(0, Math.min(panel.scrollWidth - panel.clientWidth, want));
      offset = panel.scrollLeft;
      if (inView(box, seen(offset), room, height)) return;
    }
    const target = revealBox(box, seen(offset), room, height);
    const moved = { ...target, x: target.x + offset };
    settled.current = moved;
    void flow.setViewport(moved, { duration: 150 });
  }, [flow, ready, nodeId, width, height, settled, host]);
  return null;
}

/** The pane edges the graph runs past, as a soft fade on each (the map pans to show what is there). */
function MapEdgeCue(): ReactElement | null {
  const sides = useStore((state) => {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const node of state.nodeLookup.values()) {
      if (node.parentId !== undefined || node.measured.width === undefined || node.measured.height === undefined) continue;
      const { x, y } = node.internals.positionAbsolute;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + node.measured.width);
      maxY = Math.max(maxY, y + node.measured.height);
    }
    if (!Number.isFinite(minX) || state.width <= 0 || state.height <= 0) return "";
    const [x, y, zoom] = state.transform;
    const past = edgesPast({ x: minX, y: minY, width: maxX - minX, height: maxY - minY }, { x, y, zoom }, state.width, state.height);
    return (["left", "right", "top", "bottom"] as const).filter((side) => past[side]).join(" ");
  });
  if (sides === "") return null;
  return (
    <>
      {sides.split(" ").map((side) => (
        <div key={side} className={`map-more map-more-${side}`} aria-hidden="true" data-testid="map-more" data-side={side} />
      ))}
    </>
  );
}

/**
 * An edge needs measured handle bounds. React Flow discards those bounds when it adopts new controlled
 * node objects without `measured` (including status/selection updates, not just different IDs). A browser
 * can miss the resize notification because the cards have not changed size. Measure after each adoption,
 * on the next frame, rather than only on mount; otherwise a settled run can permanently lose every edge.
 */
function MeasureNodes({ nodes }: { readonly nodes: readonly StudioFlowNode[] }): null {
  const update = useUpdateNodeInternals();
  useEffect(() => {
    const frame = requestAnimationFrame(() => update(nodes.map((node) => node.id)));
    return () => cancelAnimationFrame(frame);
  }, [update, nodes]);
  return null;
}

type Size = { readonly width: number; readonly height: number };

/**
 * The map panel's sideways scroll (on a phone, a graph wider than the panel at the floor): it tells the CSS how far the
 * panel is scrolled (`--map-scroll-x`) and how much room is left (`--map-scroll-room`), so the zoom controls and the
 * overview stay where they are, and which of its sides have more to show (`data-more-left`, `data-more-right`: a soft
 * fade). Opened, and whenever the scrollable width changes, the panel is scrolled to the middle, so the first view is the
 * fit's own: centred across, the start in view. `recentre` asks for that after a fit.
 */
function usePanelScroll(host: RefObject<HTMLDivElement>, drawing: string | undefined): () => void {
  const centredAt = useRef(-1);
  const update = useCallback(() => {
    const panel = host.current;
    if (panel === null) return;
    const room = Math.max(0, panel.scrollWidth - panel.clientWidth);
    panel.style.setProperty("--map-scroll-x", `${panel.scrollLeft}px`);
    panel.style.setProperty("--map-scroll-room", `${room}px`);
    panel.dataset.moreLeft = String(panel.scrollLeft > 1);
    panel.dataset.moreRight = String(panel.scrollLeft < room - 1);
  }, [host]);
  const recentre = useCallback(() => {
    const panel = host.current;
    if (panel === null) return;
    const room = Math.max(0, panel.scrollWidth - panel.clientWidth);
    if (room !== centredAt.current) {
      centredAt.current = room;
      panel.scrollLeft = room / 2;
    }
    update();
  }, [host, update]);
  useEffect(() => {
    const panel = host.current;
    if (panel === null) return;
    update();
    panel.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(recentre);
    observer?.observe(panel);
    if (panel.firstElementChild !== null) observer?.observe(panel.firstElementChild);
    return () => { panel.removeEventListener("scroll", update); observer?.disconnect(); };
    // `drawing` names the flow drawn in the panel (undefined while a failed layout shows in its place): the panel mounts
    // after such a failure, and each new flow is a new element to watch.
  }, [host, update, recentre, drawing]);
  return recentre;
}

/** The box holding both `a` and `b`. */
function union(a: Box, b: Box): Box {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

/**
 * Each node's measured size, kept here and handed back with every new set of nodes. @xyflow/react forgets a node's
 * measurement (and with it the handles every edge is drawn between) whenever a controlled node arrives without one,
 * so a status change (a run pausing, say) dropped every edge until something resized (the audit's P0 #6, proof P4).
 */
function useMeasuredSizes(): [ReadonlyMap<string, Size>, (changes: NodeChange<StudioFlowNode>[]) => void] {
  const [sizes, setSizes] = useState<ReadonlyMap<string, Size>>(() => new Map());
  const onNodesChange = useCallback((changes: NodeChange<StudioFlowNode>[]) => {
    setSizes((current) => {
      let next: Map<string, Size> | undefined;
      for (const change of changes) {
        if (change.type !== "dimensions" || change.dimensions === undefined) continue;
        const was = current.get(change.id);
        if (was?.width === change.dimensions.width && was.height === change.dimensions.height) continue;
        next ??= new Map(current);
        next.set(change.id, change.dimensions);
      }
      return next ?? current;
    });
  }, []);
  return [sizes, onNodesChange];
}

/** The map, or (when it cannot be drawn) why not and the graph as a list; a new graph, run or mode tries again. */
export function Canvas(props: CanvasProps): ReactElement {
  const { graph, overlay, onSelectNode, mode = "aggregated" } = props;
  return (
    <MapBoundary resetKey={`${graph.fingerprint}:${graph.xray.requested}:${overlay.runId ?? ""}:${mode}`}
      fallback={(reason) => <MapProblem graph={graph} statuses={overlay.statuses} rejected={overlay.rejected} cards={overlay.cards} reason={reason} onSelectNode={onSelectNode} />}>
      <MapCanvas {...props} />
    </MapBoundary>
  );
}

function MapCanvas({ graph, overlay, theme, onSelectNode, onXray, onOpenSubgraph, onOpenCalls, focusId, fitRequest, mode = "aggregated" }: CanvasProps): ReactElement {
  // Expanded gives a repeated step a slot tall enough for its runs, counted over the whole turn, so scrubbing never moves a card.
  const repeats = mode === "expanded" ? overlay.repeats : undefined;
  const repeatsKey = repeats === undefined ? "" : [...repeats].map(([id, count]) => `${id}:${count}`).join(",");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reserve = useMemo(() => new Map([...(repeats ?? new Map<string, number>())].map(([id, count]) => [id, expandedHeight(NODE_HEIGHT, count)])), [repeatsKey]);
  const [sizes, onNodesChange] = useMeasuredSizes();
  // The failed steps whose whole error the person opened (a run shown anew starts with every error cut to its lines).
  const [openErrors, setOpenErrors] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => setOpenErrors(new Set()), [overlay.runId, graph.fingerprint]);
  const toggleError = useCallback((nodeId: string) => setOpenErrors((open) => {
    const next = new Set(open);
    if (!next.delete(nodeId)) next.add(nodeId);
    return next;
  }), []);
  const errors = useMemo(() => ({ open: openErrors, toggle: toggleError }), [openErrors, toggleError]);
  // The agent cards whose whole instructions the person opened (NodeAssistant.tsx); opening or closing one lays the map out again.
  const [openInstructions, setOpenInstructions] = useState<ReadonlySet<string>>(() => new Set());
  const toggleInstructions = useCallback((nodeId: string) => setOpenInstructions((open) => {
    const next = new Set(open);
    if (!next.delete(nodeId)) next.add(nodeId);
    return next;
  }), []);
  const instructions = useMemo(() => ({ open: openInstructions, toggle: toggleInstructions }), [openInstructions, toggleInstructions]);
  const opened = useMemo(() => new Set([...openErrors, ...[...openInstructions].map((id) => `instructions ${id}`)]), [openErrors, openInstructions]);
  const slots = useSlotHeights({ graph, measured: sizes, ran: overlay.statuses !== undefined, runId: overlay.runId, mode, open: opened, reserve });
  const heightsKey = slotsKey(slots);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const drawing = useMemo(() => tryLayout(graph, { heights: slots }), [graph, heightsKey]);
  const layout = drawing.layout;
  const laid = useMemo(() => flowNodes(graph, layout, overlay, onXray, mode, errors, onOpenSubgraph, onOpenCalls),
    [graph, layout, overlay, onXray, mode, errors, onOpenSubgraph, onOpenCalls]);
  const nodes = useMemo(() => laid.map((node) => {
    const measured = sizes.get(node.id);
    return measured === undefined ? node : { ...node, measured };
  }), [laid, sizes]);
  const edges = useMemo(() => flowEdges(graph, overlay, layout), [graph, overlay, layout]);
  const revision = useMemo(() => `${heightsKey}|${[...sizes].map(([id, size]) => `${id}:${size.width}x${size.height}`).join(",")}`, [sizes, heightsKey]);
  // The fit holds every line and pill too (a loop's lane, a pill dagre placed beside the outermost card).
  const loops = layout.nodes.length === 0 ? undefined : layout.extent;
  const onNodeClick: NodeMouseHandler<StudioFlowNode> = (_event, node) => onSelectNode(node.id);
  const [moved, setMoved] = useState(false);
  const [fits, setFits] = useState(0);
  useEffect(() => { if (fitRequest > 0) setFits((count) => count + 1); }, [fitRequest]);
  const host = useRef<HTMLDivElement>(null);
  const recentre = usePanelScroll(host, drawing.problem !== undefined ? undefined : `${graph.fingerprint}:${graph.xray.requested}`);
  const fitted = useCallback(() => { setMoved(false); recentre(); }, [recentre]);
  // The width the graph takes at the readable floor with its padding: on a phone (map.css) the pane is at least this wide
  // and the panel scrolls sideways over it, rather than the graph being cut at the panel's edges. Fit lifts it: Fit
  // draws the whole graph inside the panel, below the floor if it must.
  const floorWidth = loops === undefined || fits > 0 ? undefined : Math.ceil(loops.width * MAP_ZOOM_FLOOR + MAP_PADDING * 2);
  const hostStyle = useMemo(() => (floorWidth === undefined ? undefined : { "--map-floor-width": `${floorWidth}px` } as CSSProperties), [floorWidth]);
  const [minimap, setMinimap] = useState(false);
  const requestFit = useCallback(() => setFits((count) => count + 1), []);
  const markMoved = useCallback(() => setMoved(true), []);
  const toggleMinimap = useCallback(() => setMinimap((on) => !on), []);
  // A person's pan or zoom (drag, wheel, pinch) is a move with an event that ends away from where the canvas last put
  // the map; the canvas's own fits and reveals have no event. One comparison at the end covers a pinch that reaches
  // the floor on its first tick and a one-notch wheel pan alike (xyflow reports a start per wheel tick, after it moved).
  const settled = useRef<Viewport | undefined>(undefined);
  // Each drawing of the map (a graph, an opened or closed nested node) is its own flow with its own store. xyflow
  // ends a gesture on a 150 ms timer that outlives the flow it began in (a click on a nested node's open control), and
  // calls the move-end handler of that flow's store; an end from a flow no longer drawn is ignored: it would compare
  // that flow's viewport with this one's.
  const flowKey = `${graph.fingerprint}:${graph.xray.requested}`;
  const drawn = useRef(flowKey);
  drawn.current = flowKey;
  const onMoveEnd = useMemo(() => (event: MouseEvent | TouchEvent | null, viewport: Viewport) => {
    if (drawn.current !== flowKey) return;
    const was = settled.current;
    settled.current = viewport;
    if (event !== null && was !== undefined && !sameViewport(was, viewport)) setMoved(true);
  }, [flowKey]);
  // Every hook above runs either way; a layout that failed puts the state in the map's place.
  if (drawing.problem !== undefined) return <MapProblem graph={graph} statuses={overlay.statuses} rejected={overlay.rejected} cards={overlay.cards} reason={drawing.problem} onSelectNode={onSelectNode} />;
  return (
    <div className="canvas map-canvas" data-testid="canvas" ref={host} tabIndex={-1} style={hostStyle} data-graph-fingerprint={graph.fingerprint} data-xray={graph.xray.requested}
      data-zoom-floor={MAP_ZOOM_FLOOR} data-map-mode={mode} data-loops={layout.routes.size} data-layout={heightsKey}>
      <InstructionsOpenContext.Provider value={instructions}>
        <ReactFlowProvider key={flowKey}>
          <ReactFlow
            nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} edgeTypes={EDGE_TYPES} onNodeClick={onNodeClick} onNodesChange={onNodesChange}
            nodesDraggable={false} nodesConnectable={false} elementsSelectable edgesFocusable={false} nodesFocusable
            minZoom={MAP_ZOOM_MIN} maxZoom={MAP_ZOOM_MAX} colorMode={theme} panOnScroll zoomOnScroll={false} zoomOnPinch onMoveEnd={onMoveEnd}
            proOptions={{ hideAttribution: true }} onlyRenderVisibleElements={false} deleteKeyCode={null} selectionKeyCode={null}
            multiSelectionKeyCode={null} zoomOnDoubleClick={false} aria-label="Map of the agent"
          >
            <FitMap request={fits} moved={moved} revision={revision} onFitted={fitted} settled={settled} loops={loops} />
            <RevealSelected nodeId={overlay.selectedNodeId} settled={settled} host={host} />
            <MapEdgeCue />
            <MapControls host={host} fit={requestFit} onMoved={markMoved} moved={moved} minimap={minimap} toggleMinimap={toggleMinimap} />
            <MeasureNodes nodes={nodes} />
            {focusId === undefined && STUDIO_CANVAS_LAYERS.map(({ id, Layer }) => <Layer key={id} graph={graph} />)}
          </ReactFlow>
        </ReactFlowProvider>
      </InstructionsOpenContext.Provider>
      {overlay.earlierAt !== undefined && (
        <p className="map-note" role="status" data-testid="map-note">{`Showing the map at ${overlay.earlierAt}: later steps are dimmed`}</p>
      )}
      {graph.nodes.length === 0 && <p className="canvas-empty">This agent has no steps to draw yet.</p>}
    </div>
  );
}
