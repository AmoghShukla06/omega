// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  SOCIETY_BOARD_EVENT_PROTOCOL,
  SocietyBoardModel,
  STUDIO_SOCIETY_PROTOCOL,
  foldStudioSociety,
  type SocietyBoardEvent,
  type StudioSocietyFrame,
} from "@omega/studio-protocol/client";
import { SocietyMemberTable } from "./SocietyMemberTable.js";
import { SocietyScreenModel } from "./society-model.js";

const base = { protocol: STUDIO_SOCIETY_PROTOCOL, society: "swarm" } as const;
let frame = 0;
let sequence = -1;

function event(
  kind: string,
  nodeId: string,
  metadata: Record<string, unknown>,
): StudioSocietyFrame {
  sequence += 1;
  return {
    ...base,
    type: "event",
    frame: ++frame,
    after: sequence - 1,
    runId: "run",
    sequence,
    timestamp: new Date(1_000 + sequence).toISOString(),
    kind,
    nodeId,
    metadata: metadata as never,
  };
}

function boardEvent(sequence: number, memberId: string): SocietyBoardEvent {
  return {
    protocol: SOCIETY_BOARD_EVENT_PROTOCOL,
    runId: "run",
    sequence,
    timestamp: new Date(1_000 + sequence).toISOString(),
    kind: "agent.task.progress",
    nodeId: "root",
    metadata: { memberId, text: `line-${sequence}` },
  };
}

describe("SocietyScreenModel", () => {
  it("keeps every scrubber position equal to the canonical full fold", () => {
    frame = 0;
    sequence = -1;
    const frames: StudioSocietyFrame[] = [
      {
        ...base,
        type: "start",
        frame: ++frame,
        after: -1,
        goal: "Ship",
        rootNodeId: "root",
        candidates: [{ id: "ada", name: "Ada" }],
      },
      event("agent.task.delegated", "root", { memberId: "ada", objective: "Build" }),
      event("agent.task.progress", "root", { memberId: "ada", text: "working" }),
      {
        ...base,
        type: "formed",
        frame: ++frame,
        after: sequence,
        nodeId: "root",
        members: [{ memberId: "ada", role: "builder" }],
      },
      event("agent.task.completed", "root", { memberId: "ada", ok: true, summary: "done" }),
      {
        ...base,
        type: "end",
        frame: ++frame,
        after: sequence,
        succeeded: true,
        reason: null,
        events: sequence + 1,
      },
    ];
    const model = new SocietyScreenModel({ clock: () => 10_000 });
    model.setItems(frames);

    for (let position = 0; position <= frames.length; position += 1) {
      expect(model.at(position).fold).toEqual(foldStudioSociety(frames.slice(0, position)));
    }
    expect(model.at(frames.length).board.rows[0]?.role).toBe("builder");
  });

  it("mounts only the requested table window", () => {
    const model = new SocietyBoardModel({ clock: () => 10_000 });
    for (let member = 0; member < 5_000; member += 1)
      model.apply(boardEvent(member, `member-${member}`));
    const view = model.view({ rows: 40 });
    const markup = renderToStaticMarkup(
      <SocietyMemberTable board={view} selectedMemberId={undefined} onSelect={() => undefined} />,
    );
    expect(view.totalRows).toBe(5_000);
    expect(markup.match(/data-testid="society-member-row"/g) ?? []).toHaveLength(40);
    expect(markup).toContain("Showing 1–40 of 5000");
  });

  it("never shows a member of an old log as stalled at a scrubbed position", () => {
    frame = 0;
    sequence = -1;
    const frames: StudioSocietyFrame[] = [
      event("agent.task.delegated", "root", { memberId: "ada", objective: "Build" }),
      event("agent.task.progress", "root", { memberId: "ada", text: "working" }),
      event("agent.task.completed", "root", { memberId: "ada", ok: true, summary: "done" }),
    ];
    const weekLater = 7 * 24 * 60 * 60 * 1_000;
    const model = new SocietyScreenModel({ clock: () => weekLater });
    model.setItems(frames);

    const middle = model.at(2);
    expect(middle.board.rows[0]?.status).toBe("running");
    expect(middle.board.needsYou).toEqual([]);
    expect(middle.board.swarmAlarm).toBeNull();
    expect(model.at(3).board.needsYou).toEqual([]);
  });

  it("keeps a few board checkpoints spanning the whole log, and every position equal to a fresh replay", () => {
    frame = 0;
    sequence = -1;
    const frames: StudioSocietyFrame[] = [];
    for (let index = 0; index < 6_000; index += 1)
      frames.push(
        event("agent.task.progress", "root", {
          memberId: `member-${index % 50}`,
          text: `line ${index}`,
        }),
      );
    const model = new SocietyScreenModel({ clock: () => 10_000 });
    model.setItems(frames);
    const checkpoints = (
      model as unknown as { readonly checkpoints: readonly { readonly position: number }[] }
    ).checkpoints;
    expect(checkpoints.length).toBeLessThanOrEqual(8);
    expect(checkpoints[0]!.position).toBeLessThanOrEqual(1_024);
    for (const position of [1, 700, 2_049, 3_333, 5_999]) {
      const fresh = new SocietyBoardModel({ clock: () => 10_000, watchdogClock: "events" });
      for (const item of frames.slice(0, position)) {
        if (item.type !== "event") continue;
        fresh.apply({
          protocol: SOCIETY_BOARD_EVENT_PROTOCOL,
          runId: item.runId,
          sequence: item.sequence,
          timestamp: item.timestamp,
          kind: item.kind,
          nodeId: item.nodeId,
          metadata: item.metadata as never,
        });
      }
      expect(model.at(position).board).toEqual(fresh.view({ rows: 40 }));
    }
  });

  it("judges a settled run at its last event even at the end position", () => {
    frame = 0;
    sequence = -1;
    // The run ended with a member still running (it was stopped from outside): opened a week later, nothing stalls.
    const frames: StudioSocietyFrame[] = [
      event("agent.task.delegated", "root", { memberId: "ada", objective: "Build" }),
      event("agent.task.progress", "root", { memberId: "ada", text: "working" }),
      {
        ...base,
        type: "end",
        frame: ++frame,
        after: sequence,
        succeeded: false,
        reason: "stopped",
        events: sequence + 1,
      },
    ];
    const weekLater = 7 * 24 * 60 * 60 * 1_000;
    const model = new SocietyScreenModel({ clock: () => weekLater });
    model.setItems(frames);
    const end = model.at(frames.length);
    expect(end.board.rows[0]?.status).toBe("running");
    expect(end.board.needsYou).toEqual([]);
    expect(end.board.swarmAlarm).toBeNull();
    // A live run with no end frame is still judged at the wall clock.
    const live = new SocietyScreenModel({ clock: () => weekLater });
    live.setItems(frames.slice(0, 2));
    expect(live.at(2).board.needsYou).toEqual(["ada"]);
  });
});
