import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { SocietyBoardPanel, flattenMembers, derivePhase, summarizeBoard } from "./SocietyBoardPanel.js";
import { defaultTuiTheme } from "../theme.js";
import { foldSocietyTree } from "../../../society/fold-tree.js";
import { EMPTY_SOCIETY_TREE } from "../../../society/contract.js";

/** A tree with a mix of running + done + failed members across a couple of teams. */
function mixedTree() {
  return foldSocietyTree([
    { kind: "plan", nodeId: "root", title: "ship the feature" },
    { kind: "agent.start", nodeId: "root", agentId: "researcher", label: "researcher", task: "reading docs" },
    { kind: "agent.delta", nodeId: "root", agentId: "researcher", text: "reading the api docs" },
    { kind: "agent.start", nodeId: "root", agentId: "impl", label: "implementer", task: "writing" },
    { kind: "agent.end", nodeId: "root", agentId: "impl", ok: true, summary: "wrote the adapter" },
    { kind: "agent.start", nodeId: "root", agentId: "critic", label: "critic", task: "review" },
    { kind: "agent.end", nodeId: "root", agentId: "critic", ok: true, summary: "lgtm" },
  ]);
}

describe("SocietyBoardPanel pure helpers", () => {
  it("flattenMembers gathers every member across nodes", () => {
    expect(flattenMembers(mixedTree()).map((m) => m.agent.label).sort()).toEqual(["critic", "implementer", "researcher"]);
  });

  it("derivePhase: forming (none) → working (any running) → done (all ok) → needs attention (any failed)", () => {
    expect(derivePhase([])).toBe("forming");
    expect(derivePhase(flattenMembers(mixedTree()))).toBe("working"); // researcher still running
    const allDone = foldSocietyTree([
      { kind: "plan", nodeId: "r", title: "t" },
      { kind: "agent.start", nodeId: "r", agentId: "a", label: "a" },
      { kind: "agent.end", nodeId: "r", agentId: "a", ok: true },
    ]);
    expect(derivePhase(flattenMembers(allDone))).toBe("done");
    const withFail = foldSocietyTree([
      { kind: "plan", nodeId: "r", title: "t" },
      { kind: "agent.start", nodeId: "r", agentId: "a", label: "a" },
      { kind: "agent.end", nodeId: "r", agentId: "a", ok: false },
    ]);
    expect(derivePhase(flattenMembers(withFail))).toBe("needs attention");
  });

  it("summarizeBoard splits running / done-count / failed", () => {
    const s = summarizeBoard(flattenMembers(mixedTree()));
    expect(s.running.map((m) => m.agent.label)).toEqual(["researcher"]);
    expect(s.doneCount).toBe(2);
    expect(s.failed).toEqual([]);
  });
});

describe("SocietyBoardPanel (render — calm flat board, pure consumer)", () => {
  it("shows a calm header with counts + phase, active member + activity, and collapses the done into one line", () => {
    const frame = render(<SocietyBoardPanel theme={defaultTuiTheme} tree={mixedTree()} />).lastFrame() ?? "";
    expect(frame).toContain("⧉ agents");
    expect(frame).toMatch(/3 agents/);
    expect(frame).toContain("working");
    expect(frame).toContain("researcher");           // the active member
    expect(frame).toContain("reading the api docs");  // its live activity
    expect(frame).toContain("✓ 2 done");              // the two settled members collapse to ONE line
    expect(frame).not.toContain("implementer");       // settled members don't crowd the active frontier
  });

  it("surfaces failed members + 'needs attention'", () => {
    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "r", title: "t" },
      { kind: "agent.start", nodeId: "r", agentId: "x", label: "flaky-worker" },
      { kind: "agent.end", nodeId: "r", agentId: "x", ok: false },
    ]);
    const frame = render(<SocietyBoardPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(frame).toContain("needs attention");
    expect(frame).toContain("✗ 1 failed");
    expect(frame).toContain("flaky-worker");
  });

  it("UXC-6: a long team name is TRUNCATED with an ellipsis next to the active member (no dangling separator)", () => {
    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "build the whole authentication system" }, // > 16 chars
      { kind: "agent.start", nodeId: "root", agentId: "w", label: "worker", task: "coding" }, // running
    ]);
    const frame = render(<SocietyBoardPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(frame).toContain("worker");
    expect(frame).toContain("build the whole…"); // truncated team name shown (not dropped, not a dangling `·`)
    expect(frame).not.toMatch(/·\s*$/m);           // no line ends with a dangling separator
  });

  it("renders an empty (no-decomposition) tree without crashing", () => {
    // graceful: a forming/empty board just shows the header
    const frame = render(<SocietyBoardPanel theme={defaultTuiTheme} tree={EMPTY_SOCIETY_TREE} />).lastFrame() ?? "";
    expect(frame).toContain("⧉ agents");
  });
});
