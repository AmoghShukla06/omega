import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import React from "react";
import { SocietyActivityPanel, societyCounts, partitionAgents, fmtDuration, agentElapsedMs, agentRenderOrder, toolBadge } from "./SocietyActivityPanel.js";
import { defaultTuiTheme } from "../theme.js";
import { foldSocietyTree } from "../../../society/fold-tree.js";
import { EMPTY_SOCIETY_TREE, type SocietyEvent, type SocietyTreeAgent } from "../../../society/contract.js";

const MIDRUN: SocietyEvent[] = [
  { kind: "plan", nodeId: "root", title: "research the market and write a brief" },
  { kind: "plan", nodeId: "research", parentId: "root", title: "research team" },
  { kind: "plan", nodeId: "synth", parentId: "root", title: "synthesis team" },
  { kind: "agent.start", nodeId: "research", agentId: "scout", label: "web-scout", task: "find vendors" },
  { kind: "agent.delta", nodeId: "research", agentId: "scout", text: "scanning pricing pages" },
  { kind: "agent.start", nodeId: "synth", agentId: "writer", label: "writer", task: "draft" },
  { kind: "agent.end", nodeId: "synth", agentId: "writer", ok: true, summary: "drafted 3 of 5 sections" },
];
const DONE: SocietyEvent[] = [
  ...MIDRUN,
  { kind: "agent.end", nodeId: "research", agentId: "scout", ok: true, summary: "found 9 sources" },
  { kind: "rollup", nodeId: "research", summary: "research complete" },
  { kind: "rollup", nodeId: "synth", summary: "synthesis complete" },
  { kind: "rollup", nodeId: "root", summary: "assembled" },
];

const agent = (id: string, status: SocietyTreeAgent["status"]): SocietyTreeAgent => ({ id, label: id, status, toolCount: 0 });

describe("SocietyActivityPanel", () => {
  it("renders null when there's no decomposition yet", () => {
    const { lastFrame } = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={EMPTY_SOCIETY_TREE} />);
    expect(lastFrame()).toBe("");
  });

  it("shows the goal, the teams, and each running agent's LIVE activity", () => {
    const tree = foldSocietyTree(MIDRUN);
    const out = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(out).toContain("⧉ agents");
    expect(out).toContain("research the market and write a brief"); // goal
    expect(out).toContain("research team");
    expect(out).toContain("synthesis team");
    expect(out).toContain("web-scout");
    expect(out).toContain("scanning pricing pages"); // live activity from agent.delta
  });

  it("bounds a large running crew to the viewport while keeping failures visible", () => {
    const events: SocietyEvent[] = [{ kind: "plan", nodeId: "root", title: "big swarm" }];
    for (let i = 0; i < 15; i += 1) {
      events.push({ kind: "agent.start", nodeId: "root", agentId: `m${i}`, label: `member-${i}`, task: "work" });
    }
    events.push(
      { kind: "agent.start", nodeId: "root", agentId: "failed", label: "failed-member", task: "work" },
      { kind: "agent.end", nodeId: "root", agentId: "failed", ok: false, summary: "failed visibly" },
    );
    const tree = foldSocietyTree(events);
    const bounded = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} maxRows={16} />).lastFrame() ?? "";
    expect(bounded).toMatch(/\+ \d+ working/);
    expect(bounded).toContain("failed-member");
    expect(bounded.split("\n").length).toBeLessThanOrEqual(16);

    const unbounded = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(unbounded).toContain("member-14");
    expect(unbounded).not.toMatch(/\+ \d+ working/);
  });

  it("caps hundreds of failed rows and reports the hidden failures", () => {
    const events: SocietyEvent[] = [{ kind: "plan", nodeId: "root", title: "failure storm" }];
    for (let i = 0; i < 500; i += 1) {
      events.push(
        { kind: "agent.start", nodeId: "root", agentId: `failed-${i}`, label: `failed-${i}` },
        { kind: "agent.end", nodeId: "root", agentId: `failed-${i}`, ok: false, summary: "failed" },
      );
    }
    const frame = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={foldSocietyTree(events)} maxRows={16} />).lastFrame() ?? "";
    expect(frame).toMatch(/\+ \d+ failed/);
    expect(frame.split("\n").length).toBeLessThanOrEqual(16);
  });

  it("renders the latest member-to-member mesh messages", () => {
    const tree = {
      ...foldSocietyTree(MIDRUN),
      messages: [
        { from: "planner", to: "web-scout", content: "stale request" },
        { from: "web-scout", to: "writer", content: "found 9 sources, prioritise recent", crossNode: true },
        { from: "writer", to: "web-scout", content: "need the 2024 pricing ones" },
        { from: "web-scout", to: "writer", content: "pricing links delivered" },
      ],
    };
    const out = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(out).toContain("members talking");
    expect(out).not.toContain("stale request");
    expect(out).toContain("web-scout ↔ writer:");
    expect(out).toContain("writer → web-scout:");
    expect(out).toContain("pricing links delivered");
  });

  it("names the post-worker synthesis phase 'merging results'", () => {
    const tree = foldSocietyTree(DONE);
    const out = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(out).toContain("merging results");
  });

  it("KEEPS every finished agent visible WITH its result summary — never collapses to a bare count", () => {
    const tree = foldSocietyTree(DONE);
    const out = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    // The regression this whole redesign exists to kill: the old board showed only "✓ 3 done".
    expect(out).toContain("web-scout");
    expect(out).toContain("found 9 sources");
    expect(out).toContain("writer");
    expect(out).toContain("drafted 3 of 5 sections");
    expect(out).not.toMatch(/✓\s*\d+\s*done/); // no "✓ N done" collapse line
  });

  it("societyCounts tallies running/done/failed across the whole tree", () => {
    expect(societyCounts(foldSocietyTree(MIDRUN))).toEqual({ total: 2, running: 1, done: 1, failed: 0 });
    expect(societyCounts(foldSocietyTree(DONE))).toEqual({ total: 2, running: 0, done: 2, failed: 0 });
  });

  it("shows waiting, retrying, timeout and failed-before-start states with their reason codes", () => {
    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "resolve the incident" },
      { kind: "agent.start", nodeId: "root", agentId: "waiter", label: "waiter" },
      { kind: "agent.state", nodeId: "root", agentId: "waiter", status: "waiting_for_input", reasonCode: "approval_required" },
      { kind: "agent.start", nodeId: "root", agentId: "retry", label: "retry" },
      { kind: "agent.state", nodeId: "root", agentId: "retry", status: "retrying", reasonCode: "provider_rate_limit" },
      { kind: "agent.start", nodeId: "root", agentId: "timeout", label: "timeout" },
      { kind: "agent.state", nodeId: "root", agentId: "timeout", status: "timed_out", reasonCode: "deadline_exceeded" },
      { kind: "agent.start", nodeId: "root", agentId: "early", label: "early" },
      { kind: "agent.state", nodeId: "root", agentId: "early", status: "failed_early", reasonCode: "before_start" },
    ]);
    const out = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(out).toContain("waiting for input [approval_required]");
    expect(out).toContain("retrying [provider_rate_limit]");
    expect(out).toContain("timed out [deadline_exceeded]");
    expect(out).toContain("failed before starting [before_start]");
  });

  it("fmtDuration formats seconds as compact m:ss / h:mm:ss", () => {
    expect(fmtDuration(0)).toBe("0:00");
    expect(fmtDuration(8_000)).toBe("0:08");
    expect(fmtDuration(72_000)).toBe("1:12");
    expect(fmtDuration(3_661_000)).toBe("1:01:01");
  });

  it("agentElapsedMs uses now for running, endedAt for settled, and is undefined when unstamped", () => {
    const now = 100_000;
    expect(agentElapsedMs({ id: "a", label: "a", status: "running", toolCount: 0, startedAt: 70_000 }, now)).toBe(30_000);
    expect(agentElapsedMs({ id: "a", label: "a", status: "ok", toolCount: 0, startedAt: 70_000, endedAt: 88_000 }, now)).toBe(18_000);
    expect(agentElapsedMs({ id: "a", label: "a", status: "ok", toolCount: 0 }, now)).toBeUndefined(); // graceful: no stamp → no time
  });

  it("renders live per-agent + society-total elapsed when events carry `at` stamps", () => {
    const base = Date.now() - 60_000;
    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "do the thing", at: base },
      { kind: "agent.start", nodeId: "root", agentId: "w", label: "worker", task: "go", at: base + 12_000 },
      { kind: "agent.end", nodeId: "root", agentId: "w", ok: true, summary: "done it", at: base + 30_000 },
    ]);
    const out = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(out).toContain("0:18"); // worker ran 12s→30s = 18s
    expect(out).toMatch(/agents.*\d+:\d{2}/); // header carries a society-total elapsed
  });

  it("shows NO timing when events are unstamped (graceful — old/replayed logs)", () => {
    const tree = foldSocietyTree(MIDRUN); // MIDRUN has no `at`
    const out = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(out).not.toMatch(/\d+:\d{2}/); // no m:ss anywhere
  });

  it("agentRenderOrder numbers agents in document order (root agents, then DFS into teams)", () => {
    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "goal" },
      { kind: "agent.start", nodeId: "root", agentId: "r0", label: "r0" },
      { kind: "plan", nodeId: "t1", parentId: "root", title: "t1" },
      { kind: "agent.start", nodeId: "t1", agentId: "a", label: "a" },
      { kind: "agent.start", nodeId: "t1", agentId: "b", label: "b" },
    ]);
    const order = agentRenderOrder(tree);
    expect(order.get("r0")).toBe(0);
    expect(order.get("a")).toBe(1);
    expect(order.get("b")).toBe(2);
  });

  it("running agents carry a PHASE-OFFSET spinner wave (adjacent agents on consecutive frames, not lockstep)", () => {
    const now = Date.now();
    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "g", at: now },
      { kind: "plan", nodeId: "t", parentId: "root", title: "team", at: now },
      { kind: "agent.start", nodeId: "t", agentId: "a1", label: "a1", at: now },
      { kind: "agent.start", nodeId: "t", agentId: "a2", label: "a2", at: now },
      { kind: "agent.start", nodeId: "t", agentId: "a3", label: "a3", at: now },
    ]);
    const out = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    // default braille frames 0/1/2 = ⠋ ⠙ ⠹; all three appear on the first (frame-0) render = the wave, not lockstep
    expect(out).toContain("⠋");
    expect(out).toContain("⠙");
    expect(out).toContain("⠹");
  });

  it("shows each member's model, token usage, cost, and the parent's wait reason", () => {
    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "compare models" },
      { kind: "agent.start", nodeId: "root", agentId: "m1", label: "researcher", model: "claude-sonnet", task: "compare", at: 10 },
      { kind: "agent.usage", agentId: "m1", inputTokens: 1_250, outputTokens: 320, costUsd: 0.0042 },
    ]);
    const out = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(out).toContain("claude-sonnet");
    expect(out).toContain("1.3k in/320 out");
    expect(out).toContain("$0.0042");
    expect(out).toContain("waiting on 1 member");
  });

  it("shows the per-member tool NAME + count once a member surfaces tool calls (⎿ <tool> ·N)", () => {
    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "compare vendors" },
      { kind: "agent.start", nodeId: "root", agentId: "m1", label: "member 1/1", task: "scan" },
      { kind: "agent.tool", nodeId: "root", agentId: "m1", toolName: "web_search", ok: true },
      { kind: "agent.tool", nodeId: "root", agentId: "m1", toolName: "read_file", ok: true },
    ]);
    const out = render(<SocietyActivityPanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(out).toContain("⎿ read_file ·2"); // WHAT it is doing (latest tool) + how many, not just a bare count
  });

  it("toolBadge names the latest tool + count, falls back to the bare count, and truncates long tool ids", () => {
    expect(toolBadge({ id: "a", label: "a", status: "running", toolCount: 0 })).toBe(""); // no tools → no badge
    expect(toolBadge({ id: "a", label: "a", status: "running", toolCount: 3 })).toBe("  ⎿ 3"); // legacy tree: no lastTool
    expect(toolBadge({ id: "a", label: "a", status: "running", toolCount: 2, lastTool: "web_search", lastToolOk: true })).toBe("  ⎿ web_search ·2");
    // A long tool id is truncated (first 17 chars + ellipsis) so the row can never run wide.
    const long = toolBadge({ id: "a", label: "a", status: "running", toolCount: 1, lastTool: "an_extremely_long_tool_name_here", lastToolOk: true });
    expect(long.startsWith("  ⎿ an_extremely_long")).toBe(true);
    expect(long.endsWith("·1")).toBe(true);
    expect(long.length).toBeLessThan("  ⎿ an_extremely_long_tool_name_here ·1".length);
  });

  it("partitionAgents always keeps running/failed and caps finished agents with a '+K more' overflow", () => {
    const many = [
      agent("run1", "running"),
      ...Array.from({ length: 7 }, (_v, i) => agent(`done${i}`, "ok")),
      agent("boom", "failed"),
    ];
    const { visible, hiddenDone } = partitionAgents(many);
    expect(visible.some((a) => a.id === "run1")).toBe(true);  // running never hidden
    expect(visible.some((a) => a.id === "boom")).toBe(true);  // failed never hidden
    expect(hiddenDone).toBe(3); // 7 done, cap 4 → 3 hidden
    expect(visible.filter((a) => a.status === "ok")).toHaveLength(4);
  });
});
