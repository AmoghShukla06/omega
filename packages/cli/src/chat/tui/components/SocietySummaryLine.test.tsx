import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import React from "react";
import { SocietySummaryLine, summaryElapsedMs } from "./SocietySummaryLine.js";
import { defaultTuiTheme } from "../theme.js";
import { foldSocietyTree } from "../../../society/fold-tree.js";
import { EMPTY_SOCIETY_TREE, type SocietyEvent } from "../../../society/contract.js";

const RUNNING: SocietyEvent[] = [
  { kind: "plan", nodeId: "root", title: "ship it", at: 1_000 },
  { kind: "agent.start", nodeId: "root", agentId: "a1", label: "coder", task: "patch", at: 1_100 },
  { kind: "agent.start", nodeId: "root", agentId: "a2", label: "tester", task: "verify", at: 1_150 },
];
const SETTLED: SocietyEvent[] = [
  ...RUNNING,
  { kind: "agent.end", nodeId: "root", agentId: "a1", ok: true, summary: "done", at: 2_000 },
  { kind: "agent.end", nodeId: "root", agentId: "a2", ok: true, summary: "green", at: 2_100 },
];

describe("SocietySummaryLine", () => {
  it("renders nothing when there is no society", () => {
    const { lastFrame } = render(<SocietySummaryLine theme={defaultTuiTheme} tree={EMPTY_SOCIETY_TREE} />);
    expect(lastFrame()).toBe("");
  });

  it("shows one calm line with the working count + the ⌃A hint while members run", () => {
    const out = render(<SocietySummaryLine theme={defaultTuiTheme} tree={foldSocietyTree(RUNNING)} />).lastFrame() ?? "";
    expect(out).toContain("2 members working");
    expect(out).toContain("⌃A to watch");
    // Calm: it must NOT spill the multi-line panel content.
    expect(out).not.toContain("coder");
    expect(out).not.toContain("agents");
  });

  it("renders nothing once every member has settled (the recap takes over)", () => {
    const { lastFrame } = render(<SocietySummaryLine theme={defaultTuiTheme} tree={foldSocietyTree(SETTLED)} />);
    expect(lastFrame()).toBe("");
  });

  it("summaryElapsedMs measures from the root plan stamp", () => {
    expect(summaryElapsedMs(foldSocietyTree(RUNNING), 4_000)).toBe(3_000);
    expect(summaryElapsedMs(EMPTY_SOCIETY_TREE, 4_000)).toBeUndefined();
  });
});
