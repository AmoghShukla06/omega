// Society board v2: one bounded table for members, a Needs-you rail, and compact team rollups.
// The fold remains available for the node context and member drawer; rows come from SocietyBoardModel.

import { useEffect, useMemo, useState, type ReactElement } from "react";
import type { SocietyBoardMember, SocietyBoardView, StudioSocietyFold, StudioSocietyMemberFold, StudioSocietyNodeFold } from "@omega/studio-protocol/client";
import { memberStateWord, noRoleWord, nodeStatusWord, roleWord } from "./society-words.js";
import { SocietyMemberTable } from "./SocietyMemberTable.js";
import { SocietyReviewQueue } from "./SocietyReviewQueue.js";

export interface SocietyCanvasProps {
  readonly fold: StudioSocietyFold;
  readonly board: SocietyBoardView;
  readonly boardMembers: ReadonlyMap<string, SocietyBoardMember>;
  readonly selectedMemberId: string | undefined;
  readonly onSelect: (memberId: string) => void;
  readonly empty: string;
}

export function SocietyCanvas({ fold, board, boardMembers, selectedMemberId, onSelect, empty }: SocietyCanvasProps): ReactElement {
  const [offset, setOffset] = useState(0);
  // A new society starts at its first page; a live frame of the same one keeps the page the reader chose.
  useEffect(() => setOffset(0), [fold.society]);
  const allMembers = useMemo(() => [...boardMembers.values()], [boardMembers]);
  const first = Math.min(offset, Math.max(0, allMembers.length - 40));
  const visibleBoard = useMemo(() => ({
    ...board,
    rows: allMembers.slice(first, first + 40),
    offset: first,
    hasMore: first + Math.min(40, allMembers.length - first) < allMembers.length,
  }), [allMembers, board, first]);
  const nodes = useMemo(
    () => [...fold.nodes].sort((a, b) => (a.nodeId === fold.rootNodeId ? -1 : b.nodeId === fold.rootNodeId ? 1 : a.firstFrame - b.firstFrame)),
    [fold.nodes, fold.rootNodeId],
  );
  const blank = fold.nodes.length === 0 && fold.members.length === 0 && board.rows.length === 0;
  return (
    <div className="canvas society-canvas" data-testid="society-canvas" data-society={fold.society ?? ""} data-frames={fold.frames}
      data-events={fold.events} data-contiguous={fold.contiguous} role="region" aria-label="Society board">
      {blank
        ? <p className="canvas-empty">{empty}</p>
        : (
          <div className="society-board" data-testid="society-board">
            <header className="society-board-header">
              <div>
                <span className="society-board-kicker">Swarm board</span>
                <strong data-testid="society-board-summary">{board.totals.members} members · {board.totals.done} done · {board.totals.failed} failed</strong>
              </div>
              <span className="society-board-spend" data-testid="society-board-spend">{spendWords(board)}</span>
            </header>
            <div className="society-board-columns">
              <NeedsYouRail board={board} selectedMemberId={selectedMemberId} onSelect={onSelect} />
              <main className="society-board-main">
                <RoleRollups board={board} />
                <SocietyMemberTable board={visibleBoard} selectedMemberId={selectedMemberId} onSelect={onSelect}
                  onPage={(next) => setOffset(next)} />
              </main>
            </div>
            {nodes.length > 0 && (
              <ol className="society-nodes" aria-label="Societies">
                {nodes.map((node) => <li key={node.nodeId}><NodeChip node={node} root={node.nodeId === fold.rootNodeId} /></li>)}
              </ol>
            )}
          </div>
        )}
      <SocietyReviewQueue fold={fold} />
    </div>
  );
}

/** Lanes in roster order, each with its members in the order they were first seen; members with no role last. */
export function laneMembers(fold: StudioSocietyFold): Array<{ readonly role: string | null; readonly members: StudioSocietyMemberFold[] }> {
  const lanes = fold.roles.map((role) => ({ role: role as string | null, members: fold.members.filter((member) => member.role === role) }));
  const unplaced = fold.members.filter((member) => member.role === null);
  return unplaced.length === 0 ? lanes : [...lanes, { role: null, members: unplaced }];
}

/** The most Needs-you rows the rail draws; the rest are counted in one "+N more" line (the member table pages them all). */
export const NEEDS_YOU_RAIL_ROWS = 20;

function NeedsYouRail({ board, selectedMemberId, onSelect }: { readonly board: SocietyBoardView; readonly selectedMemberId: string | undefined; readonly onSelect: (id: string) => void }): ReactElement {
  const more = board.needsYouRows.length - NEEDS_YOU_RAIL_ROWS;
  return (
    <aside className="society-needs" data-testid="society-needs-you" aria-label="Needs you">
      <h2>Needs you <span>{board.needsYouRows.length}</span></h2>
      {board.needsYouRows.length === 0
        ? <p className="muted">Nothing needs attention.</p>
        : <ul>{board.needsYouRows.slice(0, NEEDS_YOU_RAIL_ROWS).map((member) => (
          <li key={member.id}>
            <button type="button" className="society-needs-item" data-selected={member.id === selectedMemberId} onClick={() => onSelect(member.id)}>
              <strong>{member.id}</strong><span>{member.needsYouReasons.join(" · ")}</span>
            </button>
          </li>
        ))}{more > 0 && <li className="muted" data-testid="society-needs-you-more">+{more} more</li>}</ul>}
    </aside>
  );
}

function RoleRollups({ board }: { readonly board: SocietyBoardView }): ReactElement {
  return (
    <div className="society-rollups" data-testid="society-rollups" aria-label="Team rollups">
      {board.rollups.byRole.map((rollup) => (
        <div className="society-rollup" key={rollup.key}>
          <strong>{rollup.key}</strong><span>{rollup.total} members</span>
          <small>{Object.entries(rollup.statuses).map(([status, count]) => `${count} ${status}`).join(" · ")}</small>
        </div>
      ))}
    </div>
  );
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

function spendWords(board: SocietyBoardView): string {
  const cap = board.totals.spendCapUsd === null ? "no cap" : `$${board.totals.spendCapUsd.toFixed(2)} cap`;
  return `$${board.totals.usd.toFixed(4)} · ${cap}`;
}

export function memberAccessibility(member: StudioSocietyMemberFold, ended: boolean): string {
  return `${member.name ?? member.memberId}, ${memberStateWord(member, ended)}, ${member.role === null ? noRoleWord(ended) : roleWord(member.role)}`;
}
