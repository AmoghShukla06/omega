import { describe, it, expect, vi } from "vitest";
import { render } from "ink-testing-library";
import React from "react";
import { SocietyWatchOverlay, memberElapsedMs, collapsedLines } from "./SocietyWatchOverlay.js";
import { defaultTuiTheme } from "../theme.js";
import { societyWatchFromTree, EMPTY_WATCH_LEDGER, type SocietyWatchLine } from "../society-watch-ledger.js";
import { foldSocietyTree } from "../../../society/fold-tree.js";
import type { SocietyEvent } from "../../../society/contract.js";
import { SocietyBoardModel, type SocietyBoardEvent } from "@omega/studio-protocol";

const EVENTS: SocietyEvent[] = [
  { kind: "plan", nodeId: "root", title: "ship the release", at: 1_000 },
  { kind: "plan", nodeId: "build", parentId: "root", title: "build team" },
  { kind: "agent.start", nodeId: "build", agentId: "a1", label: "coder", task: "write the patch", at: 1_100 },
  { kind: "agent.tool", nodeId: "build", agentId: "a1", toolName: "edit_file", ok: true },
  { kind: "agent.start", nodeId: "build", agentId: "a2", label: "scribe", task: "draft notes", at: 1_200 },
  { kind: "agent.end", nodeId: "build", agentId: "a2", ok: true, summary: "notes drafted", at: 2_000 },
];

function boardEvent(sequence: number, kind: string, memberId: string, metadata: Record<string, string | number | boolean> = {}): SocietyBoardEvent {
  return {
    protocol: "omega-society-tree-event/v0",
    runId: "watch",
    sequence,
    timestamp: new Date(1_000 + sequence).toISOString(),
    kind,
    nodeId: "team-build",
    metadata: { memberId, ...metadata },
  };
}

describe("SocietyWatchOverlay", () => {
  it("renders a header with member + working counts and each member section", () => {
    const ledger = societyWatchFromTree(foldSocietyTree(EVENTS));
    const out = render(<SocietyWatchOverlay theme={defaultTuiTheme} ledger={ledger} onClose={() => {}} />).lastFrame() ?? "";
    expect(out).toContain("⧉ society");
    expect(out).toContain("2 members");
    expect(out).toContain("1 working"); // a1 running, a2 joined
    expect(out).toContain("member 1/2");
    expect(out).toContain("member 2/2");
    // SW-1 tool line + SW-3 delegated/joined markers.
    expect(out).toContain("⎿ edit_file");
    expect(out).toContain("← delegated: write the patch");
    expect(out).toContain("→ joined");
    expect(out).toContain("notes drafted");
    // Footer advertises the drill-in keys.
    expect(out).toContain("q/esc/⌃A close");
  });

  // Sweep flow f0016 (rig re-run t2-socwatch): with a long delegated task the header row squeezed the
  // label and the clock, printing "member" / "1/1" and "·" / "0:03" on two lines each.
  it("keeps 'member i/N' and the clock on the header row when the subtask is long", () => {
    const task = "Gather and cite the primary-source evidence required for: Current request: compare three caching strategies, then draft a plan, then list the risks";
    const ledger = societyWatchFromTree(foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "compare", at: 1_000 },
      { kind: "agent.start", nodeId: "root", agentId: "a1", label: "researcher", task, at: 1_000 },
    ]));
    const out = render(<SocietyWatchOverlay theme={defaultTuiTheme} ledger={ledger} onClose={() => {}} />).lastFrame() ?? "";
    const header = out.split("\n").find((line) => line.includes("member 1/1"));
    expect(header, out).toBeDefined();
    expect(header).toMatch(/·\s+\d+:\d{2}/);
    expect(header).toContain("Gather and cite");
  });

  it("shows one approval row with its waiting count per fingerprint group", () => {
    const out = render(<SocietyWatchOverlay theme={defaultTuiTheme} ledger={EMPTY_WATCH_LEDGER}
      approvalGroups={[{
        fingerprint: "write-file-high-shape", tool: "write_file", shape: "{path:<string>}", risk: "high",
        approvalIds: Array.from({ length: 50 }, (_, i) => `approval-${i}`),
        memberIds: Array.from({ length: 50 }, (_, i) => `member-${i}`), count: 50,
      }]}
      onClose={() => {}} />).lastFrame() ?? "";
    expect(out).toContain("1 approval group");
    expect(out).toContain("write_file · high risk · 50 waiting");
  });

  it("shows the empty-forming state when the ledger has no members", () => {
    const out = render(<SocietyWatchOverlay theme={defaultTuiTheme} ledger={EMPTY_WATCH_LEDGER} onClose={() => {}} />).lastFrame() ?? "";
    expect(out).toContain("still forming");
    // Sweep flow f0016: the header read "0 members · all joined" beside that line.
    expect(out).toContain("0 members · forming");
    expect(out).not.toContain("all joined");
  });

  it("shows the ledger's members while the board has none, and the board once it has one", () => {
    const board = new SocietyBoardModel();
    const ledger = societyWatchFromTree(foldSocietyTree(EVENTS));
    const overlay = (): React.ReactElement => <SocietyWatchOverlay theme={defaultTuiTheme} board={board} ledger={ledger} onClose={() => {}} />;
    const { lastFrame, rerender } = render(overlay());
    expect(lastFrame() ?? "").toContain("member 2/2");
    expect(lastFrame() ?? "").toContain("write the patch");
    board.apply(boardEvent(0, "agent.task.delegated", "coder", { objective: "write the patch" }));
    rerender(overlay());
    expect(lastFrame() ?? "").toContain("⧉ society board");
    expect(lastFrame() ?? "").not.toContain("member 2/2");
  });

  it("says controls are not available on a route that takes none, whatever the member's task id", async () => {
    const board = new SocietyBoardModel();
    board.apply(boardEvent(0, "agent.task.delegated", "coder", { objective: "write the patch" }));
    const verb = vi.fn();
    const control = { available: () => false, pause: verb, resume: verb, stop: verb, hold: () => false, release: () => false, steer: verb };
    const { stdin, lastFrame } = render(<SocietyWatchOverlay theme={defaultTuiTheme} board={board} control={control} onClose={() => {}} />);
    const key = async (value: string): Promise<void> => { stdin.write(value); await new Promise((resolve) => setTimeout(resolve, 20)); };
    await key("\r");
    for (const value of ["p", "x", "s", "H"]) {
      await key(value);
      expect(lastFrame() ?? "").toContain("controls are not available for this run");
    }
    expect(verb).not.toHaveBeenCalled();
  });

  it("closes on q", () => {
    let closed = false;
    const ledger = societyWatchFromTree(foldSocietyTree(EVENTS));
    const { stdin } = render(<SocietyWatchOverlay theme={defaultTuiTheme} ledger={ledger} onClose={() => { closed = true; }} />);
    stdin.write("q");
    expect(closed).toBe(true);
  });

  it("memberElapsedMs measures running from now and settled from end", () => {
    const ledger = societyWatchFromTree(foldSocietyTree(EVENTS));
    const a1 = ledger.members.get("a1")!;
    const a2 = ledger.members.get("a2")!;
    expect(memberElapsedMs(a1, 5_000)).toBe(3_900); // running: 5000 - 1100
    expect(memberElapsedMs(a2, 5_000)).toBe(800); // settled: 2000 - 1200
  });

  it("collapsedLines keeps the delegated head plus the recent tail", () => {
    const lines: SocietyWatchLine[] = [
      { kind: "delegated", text: "start" },
      { kind: "activity", text: "one" },
      { kind: "activity", text: "two" },
      { kind: "activity", text: "three" },
      { kind: "activity", text: "four" },
    ];
    const out = collapsedLines(lines);
    expect(out[0]).toEqual({ kind: "delegated", text: "start" });
    expect(out).toContainEqual({ kind: "activity", text: "four" });
    expect(out).not.toContainEqual({ kind: "activity", text: "one" });
  });

  it("renders only the viewport window for a 5,000-member board", () => {
    const board = new SocietyBoardModel({ clock: () => 10_000 });
    for (let i = 0; i < 5_000; i += 1) {
      board.apply(boardEvent(i, "agent.task.delegated", `member-${i}`, { objective: `task-${i}` }));
    }
    const out = render(<SocietyWatchOverlay theme={defaultTuiTheme} board={board} viewportRows={40} onClose={() => {}} />).lastFrame() ?? "";
    const renderedRows = out.split("\n").filter((line) => line.includes("team team-build") || line.includes("member-"));
    expect(renderedRows.length).toBeLessThanOrEqual(40);
  });

  it("routes pause, resume, stop, steer and hold keys through the control seam", async () => {
    const board = new SocietyBoardModel({ clock: () => 10_000 });
    board.apply(boardEvent(0, "agent.task.delegated", "member-1", { objective: "ship" , taskId: "task-1" }));
    const calls: string[] = [];
    const control = {
      pause: (id: string) => { calls.push(`pause:${id}`); },
      resume: (id: string) => { calls.push(`resume:${id}`); },
      stop: (id: string) => { calls.push(`stop:${id}`); },
      hold: () => { calls.push("hold"); },
      release: () => { calls.push("release"); },
      steer: (id: string, note: string) => { calls.push(`steer:${id}:${note}`); },
    };
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const mount = async () => {
      const rendered = render(<SocietyWatchOverlay theme={defaultTuiTheme} board={board} control={control} onClose={() => {}} />);
      await tick();
      return rendered;
    };
    const pauseView = await mount();
    pauseView.stdin.write("\r"); // expand the team row into its member row
    await tick();
    pauseView.stdin.write("p");
    await tick();
    pauseView.unmount();
    const stopView = await mount();
    stopView.stdin.write("\r");
    await tick();
    stopView.stdin.write("x");
    await tick();
    stopView.stdin.write("y");
    await tick();
    stopView.unmount();
    const steerView = await mount();
    steerView.stdin.write("\r");
    await tick();
    steerView.stdin.write("s");
    await tick();
    steerView.stdin.write("note");
    await tick();
    steerView.stdin.write("\r");
    await tick();
    steerView.unmount();
    const holdView = await mount();
    holdView.stdin.write("H");
    await tick();
    holdView.stdin.write("H");
    await tick();
    holdView.unmount();
    expect(calls).toContain("pause:task-1");
    expect(calls).toContain("stop:task-1");
    expect(calls).toContain("steer:task-1:note");
    expect(calls).toContain("hold");
    expect(calls).toContain("release");
  });

  it("acts only on a selected member, names it, and never claims a control that no run took", async () => {
    const board = new SocietyBoardModel({ clock: () => 10_000 });
    board.apply(boardEvent(0, "agent.task.delegated", "member-1", { objective: "ship the patch", taskId: "task-1" }));
    const calls: string[] = [];
    const unavailable = {
      pause: (id: string) => { calls.push(`pause:${id}`); return false; },
      resume: () => false,
      stop: (id: string) => { calls.push(`stop:${id}`); return false; },
      hold: () => false,
      release: () => false,
      steer: async () => ({ status: "unavailable" }),
    };
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const view = render(<SocietyWatchOverlay theme={defaultTuiTheme} board={board} control={unavailable} onClose={() => {}} />);
    // Under load a frame or the key binding can lag one write behind: wait for each expected frame.
    const frameShows = async (text: string): Promise<string> => {
      for (let attempt = 0; attempt < 150 && !(view.lastFrame() ?? "").includes(text); attempt += 1) await wait(20);
      return view.lastFrame() ?? "";
    };
    await frameShows("society board");
    await wait(50);
    view.stdin.write("p"); // a collapsed team row is selected: nothing is sent
    expect(await frameShows("press enter to expand the team")).toContain("press enter to expand the team");
    expect(calls).toEqual([]);
    view.stdin.write("\r");
    await frameShows("▸ ◐");
    await wait(50);
    view.stdin.write("x");
    expect(await frameShows("stop ship the patch? y/n")).toContain("stop ship the patch? y/n");
    view.stdin.write("y");
    const stopped = await frameShows("controls are not available for this run");
    expect(calls).toEqual(["stop:task-1"]);
    expect(stopped).toContain("controls are not available for this run");
    expect(stopped).not.toContain("stopping");
    view.stdin.write("H");
    await wait(100);
    expect(view.lastFrame()).not.toContain("swarm held");
    view.unmount();
  });

  it("says a steer the member finished before reading was not delivered, instead of leaving it queued", async () => {
    const board = new SocietyBoardModel({ clock: () => 10_000 });
    board.apply(boardEvent(0, "agent.task.delegated", "member-1", { objective: "ship", taskId: "task-1" }));
    const control = {
      pause: () => false, resume: () => false, stop: () => false, hold: () => false, release: () => false,
      steer: async (taskId: string) => ({ status: "not_delivered", runId: taskId, agentId: "member-1", agentName: "member-1", reason: "finished_first" }),
    };
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const view = render(<SocietyWatchOverlay theme={defaultTuiTheme} board={board} control={control} onClose={() => {}} />);
    const frameShows = async (text: string): Promise<string> => {
      for (let attempt = 0; attempt < 150 && !(view.lastFrame() ?? "").includes(text); attempt += 1) await wait(20);
      return view.lastFrame() ?? "";
    };
    await frameShows("society board");
    await wait(50);
    view.stdin.write("\r");
    await frameShows("▸ ◐");
    await wait(50);
    view.stdin.write("s");
    await wait(50);
    view.stdin.write("note");
    await wait(50);
    view.stdin.write("\r");
    const frame = await frameShows("finished before reading the steer");
    expect(frame).toContain("finished before reading the steer; it was not delivered");
    expect(frame).not.toContain("steer queued");
    view.unmount();
  });

  it("sends no control for a member whose task id is not known yet", async () => {
    const board = new SocietyBoardModel({ clock: () => 10_000 });
    board.apply(boardEvent(0, "agent.task.delegated", "member-1", { objective: "queued work" }));
    const calls: string[] = [];
    const control = {
      pause: (id: string) => { calls.push(`pause:${id}`); },
      resume: (id: string) => { calls.push(`resume:${id}`); },
      stop: (id: string) => { calls.push(`stop:${id}`); },
      hold: () => { calls.push("hold"); },
      release: () => { calls.push("release"); },
      steer: (id: string, note: string) => { calls.push(`steer:${id}:${note}`); },
    };
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const view = render(<SocietyWatchOverlay theme={defaultTuiTheme} board={board} control={control} onClose={() => {}} />);
    const frameShows = async (text: string): Promise<string> => {
      for (let attempt = 0; attempt < 150 && !(view.lastFrame() ?? "").includes(text); attempt += 1) await wait(20);
      return view.lastFrame() ?? "";
    };
    await frameShows("society board");
    await wait(50);
    view.stdin.write("\r");
    await frameShows("▸ ◐");
    await wait(50);
    view.stdin.write("p");
    expect(await frameShows("has not started a task yet")).toContain("queued work has not started a task yet");
    expect(calls).toEqual([]);
    view.unmount();
  });

  it("paints at most five approval groups and counts the rest", () => {
    const groups = Array.from({ length: 12 }, (_, index) => ({
      fingerprint: `group-${index}`, tool: `tool_${index}`, shape: "{}", risk: "high" as const,
      approvalIds: [`approval-${index}`], memberIds: [`member-${index}`], count: 1,
    }));
    const board = new SocietyBoardModel({ clock: () => 10_000 });
    const out = render(<SocietyWatchOverlay theme={defaultTuiTheme} board={board} approvalGroups={groups} onClose={() => {}} />).lastFrame() ?? "";
    expect(out).toContain("tool_4 · high risk");
    expect(out).not.toContain("tool_5 · high risk");
    expect(out).toContain("+7 more approval groups");
  });

  it("shows a control event in the Needs-you member row", () => {
    const board = new SocietyBoardModel({ clock: () => 10_000 });
    board.apply(boardEvent(0, "agent.task.delegated", "member-1", { objective: "ship", taskId: "task-1" }));
    board.apply(boardEvent(1, "agent.control", "member-1", { action: "abandoned", actor: "user", scope: "member", taskId: "task-1", reason: "worker ignored stop" }));
    const out = render(<SocietyWatchOverlay theme={defaultTuiTheme} board={board} onClose={() => {}} />).lastFrame() ?? "";
    expect(out).toContain("abandoned");
    expect(out).toContain("worker ignored stop");
  });
});
