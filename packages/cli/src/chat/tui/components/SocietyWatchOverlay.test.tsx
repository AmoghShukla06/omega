import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import React from "react";
import { SocietyWatchOverlay, memberElapsedMs, collapsedLines } from "./SocietyWatchOverlay.js";
import { defaultTuiTheme } from "../theme.js";
import { societyWatchFromTree, EMPTY_WATCH_LEDGER, type SocietyWatchLine } from "../society-watch-ledger.js";
import { foldSocietyTree } from "../../../society/fold-tree.js";
import type { SocietyEvent } from "../../../society/contract.js";

const EVENTS: SocietyEvent[] = [
  { kind: "plan", nodeId: "root", title: "ship the release", at: 1_000 },
  { kind: "plan", nodeId: "build", parentId: "root", title: "build team" },
  { kind: "agent.start", nodeId: "build", agentId: "a1", label: "coder", task: "write the patch", at: 1_100 },
  { kind: "agent.tool", nodeId: "build", agentId: "a1", toolName: "edit_file", ok: true },
  { kind: "agent.start", nodeId: "build", agentId: "a2", label: "scribe", task: "draft notes", at: 1_200 },
  { kind: "agent.end", nodeId: "build", agentId: "a2", ok: true, summary: "notes drafted", at: 2_000 },
];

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

  it("shows the empty-forming state when the ledger has no members", () => {
    const out = render(<SocietyWatchOverlay theme={defaultTuiTheme} ledger={EMPTY_WATCH_LEDGER} onClose={() => {}} />).lastFrame() ?? "";
    expect(out).toContain("still forming");
    // Sweep flow f0016: the header read "0 members · all joined" beside that line.
    expect(out).toContain("0 members · forming");
    expect(out).not.toContain("all joined");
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
});
