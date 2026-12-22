// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  SOCIETY_BOARD_EVENT_PROTOCOL,
  SocietyBoardModel,
  type SocietyBoardEvent,
  type StudioSocietyFold,
} from "@omega/studio-protocol/client";
import { NEEDS_YOU_RAIL_ROWS, SocietyCanvas } from "./SocietyCanvas.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MEMBERS = 5_000;
const NOW = 10_000;

function memberEvent(sequence: number, memberId: string, failed: boolean): SocietyBoardEvent {
  return {
    protocol: SOCIETY_BOARD_EVENT_PROTOCOL,
    runId: "run",
    sequence,
    timestamp: new Date(NOW - 1 + sequence / MEMBERS).toISOString(),
    kind: failed ? "agent.task.completed" : "agent.task.progress",
    nodeId: "root",
    metadata: failed ? { memberId, ok: false } : { memberId, text: `line-${sequence}` },
  };
}

/** A live swarm of 5,000 members; with `failEvery`, every such member has failed and needs you. */
function swarm(failEvery?: number): SocietyBoardModel {
  const model = new SocietyBoardModel({ clock: () => NOW });
  for (let member = 0; member < MEMBERS; member += 1)
    model.apply(
      memberEvent(member, `member-${member}`, failEvery !== undefined && member % failEvery === 0),
    );
  return model;
}

function fold(society: string, frames: number): StudioSocietyFold {
  return {
    society,
    goal: "ship",
    rootNodeId: "root",
    nodes: [],
    members: [],
    roles: [],
    frames,
    events: frames,
    lastSequence: frames - 1,
    contiguous: true,
    ended: false,
    succeeded: null,
    reason: null,
  };
}

function canvas(model: SocietyBoardModel, society: string, frames: number): ReactElement {
  return (
    <SocietyCanvas
      fold={fold(society, frames)}
      board={model.view({ rows: 40, now: NOW })}
      boardMembers={model.members}
      selectedMemberId={undefined}
      onSelect={() => undefined}
      empty="No society yet."
    />
  );
}

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined)
    await act(async () => {
      root!.unmount();
    });
  host?.remove();
  root = undefined;
  host = undefined;
});

async function render(element: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(element);
  });
  return host;
}

async function rerender(element: ReactElement): Promise<void> {
  await act(async () => {
    root!.render(element);
  });
}

const windowText = (): string | null | undefined =>
  host?.querySelector('[data-testid="society-member-window"]')?.textContent;

describe("SocietyCanvas", () => {
  it("keeps the page the reader chose while the swarm runs, and starts a new society at its first page", async () => {
    const model = swarm();
    await render(canvas(model, "swarm", 1));
    expect(windowText()).toBe("Showing 1–40 of 5000");
    const next = [...host!.querySelectorAll("button")].find(
      (button) => button.textContent === "Next",
    );
    expect(next).toBeDefined();
    await act(async () => {
      next!.click();
    });
    expect(windowText()).toBe("Showing 41–80 of 5000");

    // The next live frames: a member reports progress and a new member joins.
    model.apply(memberEvent(MEMBERS, "member-7", false));
    await rerender(canvas(model, "swarm", 2));
    model.apply(memberEvent(MEMBERS + 1, `member-${MEMBERS}`, false));
    await rerender(canvas(model, "swarm", 3));
    expect(windowText()).toBe(`Showing 41–80 of ${MEMBERS + 1}`);

    await rerender(canvas(swarm(), "another-swarm", 1));
    expect(windowText()).toBe("Showing 1–40 of 5000");
  });

  it(`draws at most ${NEEDS_YOU_RAIL_ROWS} Needs-you rows and counts the rest in one line`, async () => {
    const model = swarm(10);
    const needsYou = model.view({ rows: 40, now: NOW }).needsYouRows.length;
    expect(needsYou).toBeGreaterThanOrEqual(MEMBERS / 10);
    await render(canvas(model, "swarm", 1));
    const rail = host!.querySelector('[data-testid="society-needs-you"]');
    expect(rail?.querySelector("h2")?.textContent).toBe(`Needs you ${needsYou}`);
    expect(rail?.querySelectorAll(".society-needs-item")).toHaveLength(NEEDS_YOU_RAIL_ROWS);
    expect(rail?.querySelector('[data-testid="society-needs-you-more"]')?.textContent).toBe(
      `+${needsYou - NEEDS_YOU_RAIL_ROWS} more`,
    );
  });

  it("draws every Needs-you row, with no count line, when they fit", async () => {
    const model = swarm(MEMBERS / 5);
    const needsYou = model.view({ rows: 40, now: NOW }).needsYouRows.length;
    expect(needsYou).toBeLessThanOrEqual(NEEDS_YOU_RAIL_ROWS);
    await render(canvas(model, "swarm", 1));
    const rail = host!.querySelector('[data-testid="society-needs-you"]');
    expect(rail?.querySelectorAll(".society-needs-item")).toHaveLength(needsYou);
    expect(rail?.querySelector('[data-testid="society-needs-you-more"]')).toBeNull();
  });
});
