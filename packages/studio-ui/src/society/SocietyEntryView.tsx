// A society entry's screen (UX spec §4.15 "Society"): the shared folded-entry screen (FoldedEntryView) with the society
// as the canvas, the frame scrubber and a member's panel. The society is folded from the run's society frames
// (useFrameItems).

import { type ReactElement } from "react";
import { foldStudioSociety, studioSocietyFrameOfFrame, type StudioSocietyFrame } from "@omega/studio-protocol/client";
import type { EntryViewProps } from "../app/EntryView.js";
import { FoldedEntryView, type FoldedKind } from "../tree/FoldedEntryView.js";
import { useFrameItems } from "../tree/useFrameItems.js";
import { laneMembers, SocietyCanvas } from "./SocietyCanvas.js";
import { SocietyPanel } from "./SocietyPanel.js";
import { SocietyScrubber } from "./SocietyScrubber.js";
import "./society.css";

const SOCIETY: FoldedKind<StudioSocietyFrame, ReturnType<typeof foldStudioSociety>> = {
  kind: "society",
  useItems: (runId, follow) => useFrameItems({ runId, follow, mode: "custom", read: studioSocietyFrameOfFrame, same: (a, b) => a.society === b.society && a.frame === b.frame }),
  fold: foldStudioSociety,
  order: (fold) => laneMembers(fold).flatMap((lane) => lane.members.map((member) => member.memberId)),
  words: {
    start: "Run the society to watch it form, member by member.", stopped: "The society's event stream stopped.",
    waiting: "Waiting for the society to start…", none: "This run sent no society events."
  },
  canvas: (fold, selectedId, onSelect, empty) => <SocietyCanvas fold={fold} selectedMemberId={selectedId} onSelect={onSelect} empty={empty} />,
  scrubber: (frames, fold, position, live, replaying, onScrub, onReplay, onStopReplay) => (
    <SocietyScrubber frames={frames} fold={fold} position={position} live={live} replaying={replaying} onScrub={onScrub} onReplay={onReplay} onStopReplay={onStopReplay} />
  ),
  panel: (memberId, fold, position, tab, selectTab, close) => <SocietyPanel memberId={memberId} fold={fold} position={position} tab={tab} selectTab={selectTab} close={close} />
};

export function SocietyEntryView(props: EntryViewProps): ReactElement {
  return FoldedEntryView({ ...props, view: SOCIETY });
}
