// A society entry's screen (UX spec §4.15 "Society"): the shared folded-entry screen (FoldedEntryView) with the society
// as the canvas, the frame scrubber and a member's panel. The society is folded from the run's society frames
// (useFrameItems).

import { type ReactElement } from "react";
import { studioSocietyFrameOfFrame, type StudioSocietyFrame } from "@omega/studio-protocol/client";
import type { EntryViewProps } from "../app/EntryView.js";
import { FoldedEntryView, type FoldedKind } from "../tree/FoldedEntryView.js";
import { useFrameItems } from "../tree/useFrameItems.js";
import { laneMembers, SocietyCanvas } from "./SocietyCanvas.js";
import { SocietyPanel } from "./SocietyPanel.js";
import { SocietyScrubber } from "./SocietyScrubber.js";
import { SocietyScreenModel, type SocietyScreenState } from "./society-model.js";
import "./society.css";

const SOCIETY: FoldedKind<StudioSocietyFrame, SocietyScreenState> = {
  kind: "society",
  useItems: (runId, follow) => useFrameItems({
    runId,
    follow,
    mode: "custom",
    read: studioSocietyFrameOfFrame,
    key: (item) => `${item.society}:${item.frame}`,
    same: (a, b) => a.society === b.society && a.frame === b.frame,
  }),
  fold: (items) => new SocietyScreenModel().setItems(items).at(items.length),
  createModel: () => new SocietyScreenModel(),
  order: (state) => laneMembers(state.fold).flatMap((lane) => lane.members.map((member) => member.memberId)),
  words: {
    start: "Run the society to watch it form, member by member.", stopped: "The society's event stream stopped.",
    waiting: "Waiting for the society to start…", none: "This run sent no society events."
  },
  canvas: (state, selectedId, onSelect, empty) => <SocietyCanvas fold={state.fold} board={state.board} boardMembers={state.boardMembers} selectedMemberId={selectedId} onSelect={onSelect} empty={empty} />,
  scrubber: (frames, state, position, live, replaying, onScrub, onReplay, onStopReplay) => (
    <SocietyScrubber frames={frames} fold={state.fold} position={position} live={live} replaying={replaying} onScrub={onScrub} onReplay={onReplay} onStopReplay={onStopReplay} />
  ),
  panel: (memberId, state, position, tab, selectTab, close, runId) => (
    <SocietyPanel
      memberId={memberId}
      fold={state.fold}
      board={state.board}
      boardMembers={state.boardMembers}
      position={position}
      tab={tab}
      selectTab={selectTab}
      close={close}
      {...(runId === undefined ? {} : { runId })}
    />
  )
};

export function SocietyEntryView(props: EntryViewProps): ReactElement {
  return FoldedEntryView({ ...props, view: SOCIETY });
}
