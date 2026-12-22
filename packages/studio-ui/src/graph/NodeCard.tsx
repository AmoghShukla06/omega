// A node on the canvas (STUDIO-10X §6.5): the card's words (NodeCardBody) inside the @xyflow/react node, with its
// handles, its breakpoint dots and, for a nested graph, its own open and close control (never the pause control). A
// graph check (a static lint) is never drawn on a card: the map shows what ran, not warnings about the code.

import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { MouseEvent, ReactElement } from "react";
import { BreakpointDots } from "../breakpoints/Breakpoints.js";
import { NodeCardActions } from "../presets/NodeActions.js";
import { Icon, type IconName } from "../icons/icons.js";
import { NODE_STATUS_LOOK } from "../run/status.js";
import { StatusMark } from "../run/StatusMark.js";
import { cardLook } from "./card-look.js";
import type { StudioFlowNode } from "./flow.js";
import { collapsedSummary } from "./model.js";
import { NodeCardBody } from "./NodeCardBody.js";
import { NodeAssistant } from "./NodeAssistant.js";
import { nodeName } from "./node-words.js";
import { MapToolCalls } from "./MapToolCalls.js";
import { opensSubgraph } from "./subgraph-view.js";

const KIND_ICON: Readonly<Record<string, IconName>> = {
  input: "input", agent: "agent", tool: "tool", decision: "decision", wait: "wait", approval: "approval", output: "output",
  workflow: "workflow", map: "map"
};

const stop = (action: () => void) => (event: MouseEvent) => { event.stopPropagation(); action(); };

export function StudioNodeCard({ data, selected }: NodeProps<StudioFlowNode>): ReactElement {
  const { node, onXray, edited, inherited, dimmed } = data;
  const card = cardLook(data);
  const summary = collapsedSummary(node);
  const lineage = edited === true ? "Edited in this version" : data.usesEdit === true ? "Uses a value edited in this version"
    : inherited === true ? "Reused: taken as it was from the run this one came from" : undefined;
  return (
    <div className={`map-card kind-${node.kind}${summary === undefined ? "" : " has-xray"}`} data-testid="studio-node" data-node-id={node.id} data-status={card.status}
      data-edited={edited === true ? "true" : undefined} data-uses-edit={data.usesEdit === true ? "true" : undefined} data-inherited={inherited === true ? "true" : undefined}
      data-dimmed={dimmed === true ? "true" : undefined} data-ran={card.status === "static" || card.status === "not-run" ? "false" : "true"} data-plan={data.plan}
      title={[lineage, data.timing].filter(Boolean).join("\n") || undefined}>
      <Handle type="target" position={Position.Top} isConnectable={false} className="node-handle" />
      <NodeCardBody card={card} error={data.onError === undefined ? undefined : { open: data.errorOpen === true, toggle: () => data.onError?.(node.id) }} />
      <NodeAssistant entryId={data.graph.entryId} node={node} />
      {data.facts?.tools !== undefined && data.facts.tools.length > 0 && dimmed !== true && (
        <MapToolCalls agent={nodeName(node)} tools={data.facts.tools} open={data.onOpenCalls === undefined ? undefined : () => data.onOpenCalls?.(node.id)} />
      )}
      <BreakpointDots nodeId={node.id} name={nodeName(node)} paused={dimmed === true ? undefined : data.pause} />
      <NodeCardActions node={node} selected={selected === true} />
      {summary !== undefined && (
        <button type="button" className="node-xray icon-button" aria-label={`Open ${nodeName(node)} (${summary})`} title={`Open ${nodeName(node)}`}
          onClick={stop(() => data.onOpenSubgraph !== undefined && opensSubgraph(node)
            ? data.onOpenSubgraph(node) : onXray(node.depth + 1))} data-testid="node-expand">
          <Icon name="expand" size={14} />
        </button>
      )}
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="node-handle" />
    </div>
  );
}

export function StudioGroupCard({ data }: NodeProps<StudioFlowNode>): ReactElement {
  const { node, status, onXray } = data;
  return (
    <div className={`group-card kind-${node.kind}`} data-testid="studio-group" data-node-id={node.id} data-status={status ?? "static"} title={data.timing}>
      <Handle type="target" position={Position.Top} isConnectable={false} className="node-handle" />
      <header className="group-head">
        <Icon name={KIND_ICON[node.kind] ?? "workflow"} />
        <span className="node-name">{nodeName(node)}</span>
        {status !== undefined && <StatusMark look={NODE_STATUS_LOOK[status]} compact />}
        {data.onOpenSubgraph !== undefined && opensSubgraph(node) && (
          <button type="button" className="icon-button" aria-label={`Open ${nodeName(node)}`} title={`Open ${nodeName(node)}`}
            onClick={stop(() => data.onOpenSubgraph?.(node))} data-testid="node-expand"><Icon name="expand" size={14} /></button>
        )}
        <button type="button" className="icon-button group-close" aria-label={`Close ${nodeName(node)}`} title={`Close ${nodeName(node)}`}
          onClick={stop(() => onXray(node.depth))} data-testid="node-collapse">
          <Icon name="collapse" size={14} />
        </button>
      </header>
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="node-handle" />
    </div>
  );
}
