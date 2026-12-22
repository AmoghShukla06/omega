// A task tree entry's screen (UX spec §4.15): the shared folded-entry screen (FoldedEntryView) with the tree as the
// canvas, the event scrubber and a task's panel. The tree is folded from the run's tree events (useFrameItems).

import { type ReactElement } from "react";
import { foldStudioTree, studioTreeEventOfFrame, type StudioTreeEvent } from "@omega/studio-protocol/client";
import type { EntryViewProps } from "../app/EntryView.js";
import { EventScrubber } from "./EventScrubber.js";
import { FoldedEntryView, type FoldedKind } from "./FoldedEntryView.js";
import { TaskTreeCanvas } from "./TaskTreeCanvas.js";
import { TreePanel } from "./TreePanel.js";
import { useFrameItems } from "./useFrameItems.js";
import "./tree.css";

const TREE: FoldedKind<StudioTreeEvent, ReturnType<typeof foldStudioTree>> = {
  kind: "tree",
  useItems: (runId, follow) => useFrameItems({
    runId,
    follow,
    mode: "custom",
    read: studioTreeEventOfFrame,
    key: (item) => `${item.tree}:${item.seq}`,
    same: (a, b) => a.tree === b.tree && a.seq === b.seq,
  }),
  fold: foldStudioTree,
  order: (fold) => fold.nodes.map((node) => node.id),
  words: { start: "Run the tree to watch it grow, task by task.", stopped: "The tree's event stream stopped.", waiting: "Waiting for the first task…", none: "This run sent no tree events." },
  canvas: (fold, selectedId, onSelect, empty) => <TaskTreeCanvas fold={fold} selectedNodeId={selectedId} onSelect={onSelect} empty={empty} />,
  scrubber: (events, _fold, position, live, replaying, onScrub, onReplay, onStopReplay) => (
    <EventScrubber events={events} position={position} live={live} replaying={replaying} onScrub={onScrub} onReplay={onReplay} onStopReplay={onStopReplay} />
  ),
  panel: (nodeId, fold, position, tab, selectTab, close) => <TreePanel nodeId={nodeId} fold={fold} position={position} tab={tab} selectTab={selectTab} close={close} />
};

export function TreeEntryView(props: EntryViewProps): ReactElement {
  return FoldedEntryView({ ...props, view: TREE });
}
