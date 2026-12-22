// The society canvas (UX spec §4.15 "Society"): one concern. The society as the folded frames describe it: the
// societies themselves on one row (the root first, every sub-society a collapsed group: its goal, its state and how
// many members its roster has), and the members in role lanes, left to right in the order rosters named the roles,
// with a last lane for members no roster names. Message lines appear only for the selected member, to the societies
// and members its messages went to or came from, so the canvas stays calm. Every card is a button.

import { useLayoutEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import type { StudioSocietyFold, StudioSocietyMemberFold, StudioSocietyNodeFold } from "@omega/studio-protocol/client";
import { borderPoint, centre, type Box } from "../handoffs/route-geometry.js";
import { memberStateWord, noRoleWord, nodeStatusWord, roleWord } from "./society-words.js";

export interface SocietyCanvasProps {
  readonly fold: StudioSocietyFold;
  readonly selectedMemberId: string | undefined;
  readonly onSelect: (memberId: string) => void;
  /** What to say when there is no society to draw. */
  readonly empty: string;
}

interface Line { readonly to: string; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number }

export function SocietyCanvas({ fold, selectedMemberId, onSelect, empty }: SocietyCanvasProps): ReactElement {
  const lanes = useMemo(() => laneMembers(fold), [fold]);
  const plane = useRef<HTMLDivElement>(null);
  const lines = useMessageLines(plane, fold, selectedMemberId);
  const nodes = [...fold.nodes].sort((a, b) => (a.nodeId === fold.rootNodeId ? -1 : b.nodeId === fold.rootNodeId ? 1 : a.firstFrame - b.firstFrame));
  const blank = fold.nodes.length === 0 && fold.members.length === 0;
  return (
    <div className="canvas society-canvas" data-testid="society-canvas" data-society={fold.society ?? ""} data-frames={fold.frames}
      data-events={fold.events} data-contiguous={fold.contiguous} role="region" aria-label="Society">
      {blank
        ? <p className="canvas-empty">{empty}</p>
        : (
          <div className="society-plane" ref={plane}>
            <ol className="society-nodes" aria-label="Societies">
              {nodes.map((node) => <li key={node.nodeId}><NodeChip node={node} root={node.nodeId === fold.rootNodeId} /></li>)}
            </ol>
            <div className="society-lanes">
              {lanes.map(({ role, members }) => (
                <section key={role ?? ""} className="society-lane" data-testid="society-lane" data-role={role ?? ""}
                  aria-label={role === null ? noRoleWord(fold.ended) : roleWord(role)}>
                  <h3 className="society-lane-title">{role === null ? noRoleWord(fold.ended) : roleWord(role)}</h3>
                  <ul className="society-members">
                    {members.map((member) => (
                      <li key={member.memberId}>
                        <MemberCard member={member} ended={fold.ended} selected={member.memberId === selectedMemberId} onSelect={onSelect} />
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
            <svg className="society-edges" aria-hidden="true">
              {lines.map((line) => (
                <line key={line.to} data-testid="society-edge" data-from={selectedMemberId} data-to={line.to} className="society-edge"
                  x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} />
              ))}
            </svg>
          </div>
        )}
    </div>
  );
}

/** Lanes in roster order, each with its members in the order they were first seen; members with no role last. */
export function laneMembers(fold: StudioSocietyFold): Array<{ readonly role: string | null; readonly members: StudioSocietyMemberFold[] }> {
  const lanes = fold.roles.map((role) => ({ role: role as string | null, members: fold.members.filter((member) => member.role === role) }));
  const unplaced = fold.members.filter((member) => member.role === null);
  return unplaced.length === 0 ? lanes : [...lanes, { role: null, members: unplaced }];
}

function NodeChip({ node, root }: { readonly node: StudioSocietyNodeFold; readonly root: boolean }): ReactElement {
  const size = node.members === null ? "" : `${node.members.length} ${node.members.length === 1 ? "member" : "members"}`;
  return (
    <div className="society-node" data-testid="society-node" data-node-id={node.nodeId} data-parent-id={node.parentId ?? ""}
      data-status={node.status} data-verified={node.verified === null ? "" : String(node.verified)} data-members={node.members?.length ?? ""}
      data-root={root} title={node.goal ?? node.nodeId}>
      <span className="society-node-kicker">{root ? "Society" : "Sub-society"}</span>
      <span className="society-node-goal">{node.goal ?? node.nodeId}</span>
      <span className="society-node-meta">{[nodeStatusWord(node), size].filter(Boolean).join(" · ")}</span>
    </div>
  );
}

function MemberCard({ member, ended, selected, onSelect }: {
  readonly member: StudioSocietyMemberFold; readonly ended: boolean; readonly selected: boolean; readonly onSelect: (memberId: string) => void;
}): ReactElement {
  const name = member.name ?? member.memberId;
  const state = memberStateWord(member, ended);
  return (
    <button type="button" className="society-member" data-testid="society-member" data-member-id={member.memberId}
      data-holding={member.holding.map((held) => `${held.nodeId}/${held.subtaskId ?? ""}`).join(" ")} data-given={member.tasks.given}
      data-completed={member.tasks.completed} data-bids={member.bids.length} data-messages={member.messages.length} data-working={member.holding.length > 0}
      data-selected={selected} aria-pressed={selected} aria-label={`${name}, ${state}`} onClick={() => onSelect(member.memberId)}>
      <span className="society-member-name">{name}</span>
      <span className="society-member-state">{state}</span>
    </button>
  );
}

/** The selected member's message lines, measured from the drawn cards (plane coordinates). */
function useMessageLines(plane: RefObject<HTMLDivElement | null>, fold: StudioSocietyFold, memberId: string | undefined): Line[] {
  const [lines, setLines] = useState<Line[]>([]);
  const [size, setSize] = useState(0);
  useLayoutEffect(() => {
    const onResize = () => setSize((count) => count + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useLayoutEffect(() => {
    const root = plane.current;
    const member = memberId === undefined ? undefined : fold.members.find((item) => item.memberId === memberId);
    if (root === null || member === undefined) { setLines([]); return; }
    const box = root.getBoundingClientRect();
    const place = (element: Element | null): Box | undefined => {
      if (element === null) return undefined;
      const rect = element.getBoundingClientRect();
      return { x: rect.left - box.left, y: rect.top - box.top, width: rect.width, height: rect.height };
    };
    const from = place(root.querySelector(`[data-member-id="${CSS.escape(member.memberId)}"]`));
    const counterparts = [...new Set(member.messages.map((message) => message.counterpart))].filter((id) => id !== member.memberId);
    setLines(from === undefined ? [] : counterparts.flatMap((to) => {
      const end = place(root.querySelector(`[data-node-id="${CSS.escape(to)}"], [data-member-id="${CSS.escape(to)}"]`));
      if (end === undefined) return [];
      // From border to border, so a line never crosses either card's words.
      const a = borderPoint(from, centre(end));
      const b = borderPoint(end, centre(from));
      return [{ to, x1: a.x, y1: a.y, x2: b.x, y2: b.y }];
    }));
  }, [plane, fold, memberId, size]);
  return lines;
}
