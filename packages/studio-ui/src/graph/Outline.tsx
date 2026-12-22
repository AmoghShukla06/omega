// The canvas's parallel outline for screen readers (UX spec §10): every node in reading order with its status,
// reachable with Tab and the arrow keys, and a polite announcement when statuses change ("route done; fast
// running"). It is visually hidden unless focused. A step a person's reject of its approval stopped reads Rejected, as its card
// does: the words come from the same overlay, its statuses and its card facts. An approval step names its
// decision after its status, as its card's line 2 does ("review, approval, Done, Rejected: Not eligible."), and an agent the tools it
// called in the run shown, as its card draws them ("assist, agent, Done, called write_file (Done)").

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import type { NodeStatus } from "../run/status.js";
import { listedStatusLook } from "./card-look.js";
import type { CanvasOverlay } from "./flow.js";
import { toolCallWords } from "./map-tool-calls.js";
import { readingOrder } from "./model.js";

export interface OutlineProps {
  readonly graph: StudioGraphDocument;
  readonly statuses: Readonly<Record<string, NodeStatus>> | undefined;
  /** Approval nodes a person rejected: they read Rejected, not Failed. */
  readonly rejected?: ReadonlySet<string> | undefined;
  /** The overlay's card facts (a rejected approval reads Rejected); the statuses alone when undefined. */
  readonly cards?: CanvasOverlay["cards"];
  readonly onSelectNode: (nodeId: string) => void;
}

/** "route done; fast running" for the statuses that changed ("hold rejected" for a rejected approval). */
export function statusAnnouncement(before: Readonly<Record<string, NodeStatus>>, after: Readonly<Record<string, NodeStatus>>,
  cards?: CanvasOverlay["cards"] | ReadonlySet<string>, rejected?: ReadonlySet<string>): string {
  const cardMap = cards !== undefined && "get" in cards ? cards : undefined;
  const rejectedSet = cards !== undefined && !("get" in cards) ? cards : rejected;
  return Object.keys(after).filter((id) => before[id] !== after[id])
    .map((id) => `${id} ${listedStatusLook(after[id]!, cardMap?.get(id), rejectedSet?.has(id)).word.toLowerCase()}`).join("; ");
}

export function Outline({ graph, statuses, rejected, cards, onSelectNode }: OutlineProps): ReactElement {
  const order = readingOrder(graph);
  const previous = useRef<Readonly<Record<string, NodeStatus>>>({});
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    if (statuses === undefined) { previous.current = {}; return; }
    const text = statusAnnouncement(previous.current, statuses, cards, rejected);
    previous.current = statuses;
    if (text !== "") setAnnouncement(text);
  }, [statuses, cards, rejected]);
  const onKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = items[Math.max(0, Math.min(items.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))];
    if (next !== undefined) { event.preventDefault(); next.focus(); }
  };
  return (
    <>
      <ol className="outline sr-only-focusable" aria-label="Graph outline" onKeyDown={onKeyDown} data-testid="outline">
        {order.map((node) => {
          const status = statuses === undefined || node.parentId !== null ? undefined : listedStatusLook(statuses[node.id] ?? "not-run", cards?.get(node.id), rejected?.has(node.id)).word;
          const where = node.parentId === null ? "" : ` inside ${node.parentId}`;
          // An approval's decision, as its card's line 2 says it ("Rejected: Not eligible."), after its status.
          const decided = status === undefined ? undefined : cards?.get(node.id)?.decision;
          // An agent's tool calls in the run shown, as its card draws them under it ("called write_file (Done)").
          const tools = status === undefined ? undefined : cards?.get(node.id)?.tools;
          return (
            <li key={node.id}>
              <button type="button" onClick={() => onSelectNode(node.id)}>
                {node.localId}, {node.kind}{where}{status === undefined ? "" : `, ${status}`}{decided === undefined ? "" : `, ${decided}`}{tools === undefined || tools.length === 0 ? "" : `, ${toolCallWords(tools)}`}
              </button>
            </li>
          );
        })}
      </ol>
      <p className="sr-only" aria-live="polite" data-testid="announcer">{announcement}</p>
    </>
  );
}
