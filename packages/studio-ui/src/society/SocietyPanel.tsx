// A member's panel (UX spec §4.15 "Society"): Member (its role in each society that formed with it, the task it
// holds now and the bids it made), Messages (the last 20, newest first) and Cost (what its work amounted to, from the
// society's events). It shows the member as of the scrubber's position, so dragging back shows what was known then.

import { useState, type ReactElement } from "react";
import type { SocietyBoardMember, SocietyBoardView, StudioSocietyControlAction, StudioSocietyFold, StudioSocietyMemberFold } from "@omega/studio-protocol/client";
import type { PanelTab, SocietyPanelTab } from "../router/routes.js";
import { PanelFrame } from "../run/PanelFrame.js";
import { PanelTabs, type PanelTabItem } from "../state/PanelTabs.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { bidWords, memberStateWord, messageWords, nodeWord, roleWord } from "./society-words.js";

const TABS: readonly PanelTabItem[] = [{ id: "member", label: "Member" }, { id: "messages", label: "Messages" }, { id: "cost", label: "Cost" }];
const SOCIETY_TABS: ReadonlySet<PanelTab> = new Set(TABS.map((item) => item.id));
/** The Messages tab shows this many, newest first. */
export const SOCIETY_MESSAGES_SHOWN = 20;

export interface SocietyPanelProps {
  readonly memberId: string;
  readonly fold: StudioSocietyFold;
  readonly board?: SocietyBoardView;
  readonly boardMembers?: ReadonlyMap<string, SocietyBoardMember>;
  readonly position: number;
  readonly tab: PanelTab | undefined;
  readonly selectTab: (tab: PanelTab) => void;
  readonly close: () => void;
  readonly runId?: string;
}

export function SocietyPanel({ memberId, fold, board, boardMembers, position, tab, selectTab, close, runId }: SocietyPanelProps): ReactElement {
  const member = fold.members.find((item) => item.memberId === memberId);
  const boardMember = boardMembers?.get(memberId) ?? board?.needsYouRows.find((item) => item.id === memberId) ?? board?.rows.find((item) => item.id === memberId);
  const title = <><span className="panel-kicker">Member</span> {member?.name ?? memberId}</>;
  if (member === undefined) {
    return (
      <PanelFrame title={title} close={close} testId="society-panel">
        <p className="muted">This member is not in the society at event {position}.</p>
      </PanelFrame>
    );
  }
  const current = (tab !== undefined && SOCIETY_TABS.has(tab) ? tab : "member") as SocietyPanelTab;
  return (
    <PanelFrame title={title} close={close} testId="society-panel">
      <PanelTabs name="society" label="Member views" tabs={TABS} current={current} select={selectTab}>
        {current === "member" && <MemberTab member={member} fold={fold} />}
        {current === "messages" && <MessagesTab member={member} fold={fold} />}
        {current === "cost" && <CostTab member={member} boardMember={boardMember} />}
      </PanelTabs>
      <SocietyControls {...(runId === undefined ? {} : { runId })} memberId={memberId} ended={fold.ended} />
    </PanelFrame>
  );
}

function SocietyControls({ runId, memberId, ended }: { readonly runId?: string; readonly memberId: string; readonly ended: boolean }): ReactElement | null {
  const session = useOptionalConnection();
  const [note, setNote] = useState("");
  const [status, setStatus] = useState<string | undefined>();
  if (runId === undefined || ended || session === undefined) return null;
  const send = async (action: StudioSocietyControlAction, swarm = false): Promise<void> => {
    setStatus("Sending…");
    try {
      const result = swarm
        ? await session.connection.api.societyControl(runId, { action, ...(note.trim() === "" ? {} : { note: note.trim() }) })
        : await session.connection.api.societyMemberControl(runId, memberId, { action, ...(note.trim() === "" ? {} : { note: note.trim() }) });
      setStatus(result.status);
      if (action === "steer") setNote("");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Control refused");
    }
  };
  return (
    <section className="society-controls" data-testid="society-controls" aria-label="Society controls">
      <h3 className="society-subhead">Control</h3>
      <div className="society-control-buttons">
        <button type="button" data-testid="society-pause" onClick={() => void send("pause")}>Pause</button>
        <button type="button" data-testid="society-resume" onClick={() => void send("resume")}>Resume</button>
        <button type="button" data-testid="society-stop" onClick={() => void send("stop")}>Stop</button>
        <button type="button" data-testid="society-hold" onClick={() => void send("hold", true)}>Hold swarm</button>
        <button type="button" data-testid="society-release" onClick={() => void send("release", true)}>Release swarm</button>
      </div>
      <label>Steer note<input value={note} onChange={(event) => setNote(event.target.value)} maxLength={2_000} /></label>
      <button type="button" data-testid="society-steer" disabled={note.trim() === ""} onClick={() => void send("steer")}>Steer</button>
      {status !== undefined && <p role="status" data-testid="society-control-status">{status}</p>}
    </section>
  );
}

function MemberTab({ member, fold }: { readonly member: StudioSocietyMemberFold; readonly fold: StudioSocietyFold }): ReactElement {
  return (
    <div className="inspect" data-testid="society-member-tab">
      <dl className="society-facts">
        <dt>Role</dt><dd data-testid="society-role">{member.role === null ? "None yet" : roleWord(member.role)}</dd>
        <dt>Now</dt>
        <dd data-testid="society-holding">
          {member.holding.length === 0 ? memberStateWord(member, fold.ended) : member.holding
            .map((held) => `Holds ${held.objective ?? held.subtaskId ?? "a task"} in ${nodeWord(fold, held.nodeId)}`).join(" · ")}
        </dd>
        {member.roles.length > 0 && (
          <><dt>Formed in</dt><dd>{member.roles.map((item) => `${roleWord(item.role)} in ${nodeWord(fold, item.nodeId)}`).join(" · ")}</dd></>
        )}
      </dl>
      <h3 className="society-subhead">Bids</h3>
      {member.bids.length === 0
        ? <p className="muted">No bids yet.</p>
        : (
          <ol className="society-list">
            {member.bids.map((bid) => (
              <li key={bid.frame} className="society-item" data-testid="society-bid" data-role={bid.role} data-outcome={bid.outcome}
                data-score={bid.fitScore ?? ""}>
                <span>{bidWords(bid)}</span>
                <span className="muted"> · {bid.nodeId === null ? "a forming society" : nodeWord(fold, bid.nodeId)}</span>
              </li>
            ))}
          </ol>
        )}
    </div>
  );
}

function MessagesTab({ member, fold }: { readonly member: StudioSocietyMemberFold; readonly fold: StudioSocietyFold }): ReactElement {
  const shown = member.messages.slice(-SOCIETY_MESSAGES_SHOWN).reverse();
  return (
    <div className="inspect" data-testid="society-messages">
      {shown.length === 0
        ? <p className="muted">No messages yet.</p>
        : (
          <ol className="society-list">
            {shown.map((message) => (
              <li key={`${message.frame}:${message.kind}`} className="society-item" data-testid="society-message" data-sequence={message.sequence}
                data-kind={message.kind}>
                <span className="society-message-text">{messageWords(fold, message, member.memberId)}</span>
                <span className="muted"> · {nodeWord(fold, message.nodeId)} · event {message.frame}</span>
              </li>
            ))}
          </ol>
        )}
      {member.messages.length > shown.length && <p className="muted">The last {shown.length} of {member.messages.length}.</p>}
    </div>
  );
}

function CostTab({ member, boardMember }: { readonly member: StudioSocietyMemberFold; readonly boardMember: SocietyBoardMember | undefined }): ReactElement {
  const { given, completed, failed } = member.tasks;
  return (
    <div className="inspect" data-testid="society-cost">
      <dl className="society-facts">
        <dt>Tasks</dt><dd data-testid="society-tasks">{`${given} given · ${completed} done${failed > 0 ? ` · ${failed} failed` : ""}`}</dd>
        <dt>Output</dt><dd data-testid="society-output">{`${member.outputCharacters.toLocaleString("en-US")} characters`}</dd>
        <dt>Bids</dt><dd>{member.bids.length}</dd>
        {boardMember !== undefined && <>
          <dt>Status</dt><dd data-testid="society-member-status">{boardMember.status}</dd>
          <dt>Spend</dt><dd data-testid="society-member-spend">${boardMember.spend.usd.toFixed(4)} · {boardMember.spend.tokens.toLocaleString("en-US")} tokens</dd>
          <dt>Placement</dt><dd>{boardMember.placement ?? "local"}</dd>
        </>}
      </dl>
      {boardMember === undefined
        ? <p className="muted">The society's events carry no token or spend figures, so none are shown.</p>
        : <p className="muted">Spend is recorded from the canonical society board stream.</p>}
    </div>
  );
}
