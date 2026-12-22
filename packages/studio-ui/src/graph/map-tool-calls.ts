// The tool calls an agent made, drawn on the map under its card (STUDIO-10X §6.5): one concern, pure. The graph document
// declares an agent as one node (its tools are config names), so the model ⇄ tool loop it runs is never a declared edge;
// the run shows it. From the calls the steps column already reads (story/useStepCalls.ts: one node's model and tool calls
// in the run shown), each top-level agent card that ran by the moment shown gets its tool calls, one per tool in the order
// first called: the tool's name, how many times it was called (×N), the state of its calls and their time. A call waiting
// for a person reads Waiting for you; one rejected or refused reads Refused. They are transient: drawn only while a run is
// shown, never part of the graph document (its nodes, edges, outline order, breakpoints and editors stay as declared).
// A reused step (a fork's step taken as it was from the run it came from) has its calls on that run: its card draws none.

import type {
  StudioGraphDocument,
  StudioNodeCall,
  StudioNodeToolCall,
} from "@omega/studio-protocol/client";
import type { StatusLook } from "../run/status.js";
import type { CanvasOverlay, CardFacts } from "./flow.js";
import { seconds } from "./node-times.js";

export type ToolCallStatus = StudioNodeToolCall["status"];

/** One tool an agent's step called, its calls taken together. */
export interface MapToolCall {
  readonly name: string;
  /** How many times the step called it. */
  readonly calls: number;
  /** The state its calls show together: running, else waiting, else failed, else succeeded, else refused. */
  readonly status: ToolCallStatus;
  /** The sum of its finished calls' times ("0.4 s"); undefined when none recorded a time. */
  readonly time?: string | undefined;
  /** The call ids, in the order made (the Calls tab lists them). */
  readonly callIds: readonly string[];
}

/** How a tool call's state reads: icon, word and colour together (run/StatusMark.tsx). */
export const TOOL_CALL_LOOK: Readonly<Record<ToolCallStatus, StatusLook>> = {
  running: { word: "Running", icon: "dot", tone: "info" },
  waiting: { word: "Waiting for you", icon: "hand", tone: "warning" },
  succeeded: { word: "Done", icon: "check", tone: "success" },
  failed: { word: "Failed", icon: "cross", tone: "error" },
  "not-run": { word: "Refused", icon: "stop", tone: "muted" },
};

const PRECEDENCE: readonly ToolCallStatus[] = [
  "running",
  "waiting",
  "failed",
  "succeeded",
  "not-run",
];

/** A step's tool calls, one per tool in the order first called. Model calls are not drawn (the card already names the model). */
export function toolCallsOf(calls: readonly StudioNodeCall[]): MapToolCall[] {
  const byName = new Map<string, StudioNodeToolCall[]>();
  for (const item of [...calls].sort((a, b) => a.seq - b.seq)) {
    if (item.kind !== "tool") continue;
    const list = byName.get(item.call.toolName);
    if (list === undefined) byName.set(item.call.toolName, [item.call]);
    else list.push(item.call);
  }
  return [...byName].map(([name, list]) => {
    const status =
      PRECEDENCE.find((state) => list.some((call) => call.status === state)) ?? "succeeded";
    const timed = list.filter((call) => call.durationMs !== null);
    const ms = timed.reduce((sum, call) => sum + call.durationMs!, 0);
    return {
      name,
      calls: list.length,
      status,
      ...(timed.length === 0 ? {} : { time: seconds(ms) }),
      callIds: list.map((call) => call.callId),
    };
  });
}

/** The top-level agent nodes whose calls the map reads for the run shown. */
export function agentNodeIds(graph: Pick<StudioGraphDocument, "nodes"> | undefined): string[] {
  return graph === undefined
    ? []
    : graph.nodes
        .filter((node) => node.parentId === null && node.kind === "agent")
        .map((node) => node.id);
}

/**
 * The overlay with each agent card's tool calls: only a top-level agent that ran by the moment shown (not dimmed, not Not run, not
 * reused) and that called a tool. The overlay is returned as it was when no card gains any.
 */
export function withToolCalls(
  overlay: CanvasOverlay,
  graph: Pick<StudioGraphDocument, "nodes"> | undefined,
  calls: ReadonlyMap<string, readonly StudioNodeCall[]>,
): CanvasOverlay {
  if (overlay.statuses === undefined || calls.size === 0) return overlay;
  let cards: Map<string, CardFacts> | undefined;
  for (const nodeId of agentNodeIds(graph)) {
    const status = overlay.statuses[nodeId];
    if (
      status === undefined ||
      status === "not-run" ||
      overlay.dimmed?.has(nodeId) === true ||
      overlay.inherited?.has(nodeId) === true
    )
      continue;
    const tools = toolCallsOf(calls.get(nodeId) ?? []);
    if (tools.length === 0) continue;
    cards ??= new Map(overlay.cards);
    cards.set(nodeId, { ...cards.get(nodeId), tools });
  }
  return cards === undefined ? overlay : { ...overlay, cards };
}

/** The tool calls in words, as the outline and a screen reader say them: "called write_file (Done), lookup_order 2 times (Failed)". */
export function toolCallWords(tools: readonly MapToolCall[]): string {
  return `called ${tools.map((tool) => `${tool.name}${tool.calls > 1 ? ` ${tool.calls} times` : ""} (${TOOL_CALL_LOOK[tool.status].word})`).join(", ")}`;
}
