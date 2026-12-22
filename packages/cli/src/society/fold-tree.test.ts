import { describe, expect, it } from "vitest";
import { createSocietyTreeFold, foldSocietyTree, foldSocietyEvent, reportSocietyCheck, summarizeSocietyRun, societyTopology } from "./fold-tree.js";
import { EMPTY_SOCIETY_TREE, type SocietyEvent } from "./contract.js";
import { SAMPLE_SOCIETY_RUN } from "./fixture.js";

describe("foldSocietyTree (Phase C)", () => {
  const tree = foldSocietyTree(SAMPLE_SOCIETY_RUN);

  it("builds the node hierarchy (root → research + synthesis)", () => {
    expect(tree.rootId).toBe("root");
    expect(tree.nodes.get("root")?.childIds).toEqual(["research", "synthesis"]);
    expect(tree.nodes.get("research")?.parentId).toBe("root");
  });

  it("places agents under their node with final status", () => {
    const research = tree.nodes.get("research")!;
    expect(research.agents.map((a) => a.id).sort()).toEqual(["doc-reader", "web-scout"]);
    expect(research.agents.every((a) => a.status === "ok")).toBe(true);
    expect(tree.nodes.get("synthesis")!.agents[0]?.id).toBe("writer");
  });

  it("counts tool calls once (on running) and tracks latest activity", () => {
    const scout = tree.nodes.get("research")!.agents.find((a) => a.id === "web-scout")!;
    expect(scout.toolCount).toBe(1); // running+ok for the same call counts once
    expect(scout.activity).toBe("found 9 sources"); // last event (agent.end summary)
  });

  it("rolls node status up to ok when all its agents succeeded", () => {
    expect(tree.nodes.get("research")?.status).toBe("ok");
    expect(tree.nodes.get("root")?.status).toBe("ok");
  });

  it("captures the single final answer + totals", () => {
    expect(tree.final).toMatch(/X market brief/);
    expect(tree.totalAgents).toBe(3);  // web-scout, doc-reader, writer
    expect(tree.totalTools).toBe(1);
  });

  it("marks a failed agent → node failed", () => {
    const t = foldSocietyTree([
      { kind: "plan", nodeId: "n", title: "t" },
      { kind: "agent.start", nodeId: "n", agentId: "a", label: "a" },
      { kind: "agent.end", nodeId: "n", agentId: "a", ok: false, summary: "boom" },
      { kind: "rollup", nodeId: "n", summary: "done" },
    ]);
    expect(t.nodes.get("n")?.agents[0]?.status).toBe("failed");
    expect(t.nodes.get("n")?.status).toBe("failed");
  });

  it("folds model and per-member usage updates onto the matching agent", () => {
    const t = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "g" },
      { kind: "agent.start", nodeId: "root", agentId: "m", label: "member", model: "fixture-model" },
      { kind: "agent.usage", agentId: "m", inputTokens: 100, outputTokens: 25, costUsd: 0.001 },
      { kind: "agent.usage", agentId: "m", inputTokens: 50, outputTokens: 10, costUsd: 0.0005 },
    ]);
    expect(t.nodes.get("root")?.agents[0]).toMatchObject({
      model: "fixture-model", inputTokens: 150, outputTokens: 35, costUsd: 0.0015,
    });
  });

  it("a failed member that starts again is one member, running again, with its attempts counted", () => {
    const t = foldSocietyTree([
      { kind: "plan", nodeId: "n", title: "t" },
      { kind: "agent.start", nodeId: "n", agentId: "a", label: "a" },
      { kind: "agent.end", nodeId: "n", agentId: "a", ok: false, summary: "503 overloaded" },
      { kind: "agent.start", nodeId: "n", agentId: "a", label: "a" },
    ]);
    expect(t.nodes.get("n")?.agents).toHaveLength(1);
    expect(t.nodes.get("n")?.agents[0]).toMatchObject({ status: "running", attempts: 2 });
  });

  it("a failed member that then did its part no longer fails its node", () => {
    const t = foldSocietyTree([
      { kind: "plan", nodeId: "n", title: "t" },
      { kind: "agent.start", nodeId: "n", agentId: "a", label: "a" },
      { kind: "agent.end", nodeId: "n", agentId: "a", ok: false, summary: "503 overloaded" },
      { kind: "agent.start", nodeId: "n", agentId: "a", label: "a" },
      { kind: "agent.end", nodeId: "n", agentId: "a", ok: true, summary: "done" },
      { kind: "final", text: "answer" },
    ]);
    expect(t.nodes.get("n")).toMatchObject({ status: "ok", agents: [{ status: "ok", attempts: 2 }] });
  });

  it("a member that finished and starts its next subtask is not a retry: no attempts", () => {
    const t = foldSocietyTree([
      { kind: "plan", nodeId: "n", title: "t" },
      { kind: "agent.start", nodeId: "n", agentId: "a", label: "a" },
      { kind: "agent.end", nodeId: "n", agentId: "a", ok: true, summary: "done" },
      { kind: "agent.start", nodeId: "n", agentId: "a", label: "a" },
      { kind: "agent.end", nodeId: "n", agentId: "a", ok: true, summary: "done again" },
    ]);
    expect(t.nodes.get("n")?.agents).toHaveLength(1);
    expect(t.nodes.get("n")?.agents[0]?.attempts).toBeUndefined();
  });

  it("folds agent.tool → bumps toolCount and records the tool name + ok (per-member badge)", () => {
    const t = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "do the thing" },
      { kind: "agent.start", nodeId: "root", agentId: "m1", label: "member 1/2" },
      { kind: "agent.delta", nodeId: "root", agentId: "m1", text: "working" },
      { kind: "agent.tool", nodeId: "root", agentId: "m1", toolName: "web_search", ok: true },
      { kind: "agent.tool", nodeId: "root", agentId: "m1", toolName: "read_file", ok: true },
    ]);
    const m1 = t.nodes.get("root")!.agents.find((a) => a.id === "m1")!;
    expect(m1.toolCount).toBe(2);      // two tool calls counted
    expect(m1.lastTool).toBe("read_file"); // latest tool remembered for the badge
    expect(m1.lastToolOk).toBe(true);
    expect(m1.activity).toBe("working"); // agent.tool leaves the live narration column untouched
    expect(t.totalTools).toBe(2);
  });

  it("agent.tool marks a FAILED tool call so the badge can flag it", () => {
    const t = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "g" },
      { kind: "agent.start", nodeId: "root", agentId: "m", label: "m" },
      { kind: "agent.tool", nodeId: "root", agentId: "m", toolName: "run_command", ok: false },
    ]);
    const m = t.nodes.get("root")!.agents.find((a) => a.id === "m")!;
    expect(m.toolCount).toBe(1);
    expect(m.lastTool).toBe("run_command");
    expect(m.lastToolOk).toBe(false);
  });

  it("folds explicit waiting, retrying, timeout and failed-before-start states with reason codes", () => {
    let tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "g" },
      { kind: "agent.start", nodeId: "root", agentId: "m", label: "m" },
    ]);
    tree = foldSocietyEvent(tree, { kind: "agent.state", nodeId: "root", agentId: "m", status: "waiting_for_input", reasonCode: "approval_required" });
    expect(tree.nodes.get("root")?.agents[0]).toMatchObject({ status: "waiting_for_input", reasonCode: "approval_required" });
    tree = foldSocietyEvent(tree, { kind: "agent.state", nodeId: "root", agentId: "m", status: "retrying", reasonCode: "provider_rate_limit" });
    expect(tree.nodes.get("root")?.agents[0]).toMatchObject({ status: "retrying", reasonCode: "provider_rate_limit" });
    tree = foldSocietyEvent(tree, { kind: "agent.state", nodeId: "root", agentId: "m", status: "timed_out", reasonCode: "deadline_exceeded", at: 42 });
    expect(tree.nodes.get("root")?.agents[0]).toMatchObject({ status: "timed_out", reasonCode: "deadline_exceeded", endedAt: 42 });
    tree = foldSocietyEvent(tree, { kind: "agent.state", nodeId: "root", agentId: "m", status: "failed_early", reasonCode: "before_start" });
    expect(tree.nodes.get("root")?.agents[0]).toMatchObject({ status: "failed_early", reasonCode: "before_start" });
  });

  it("incremental fold equals batch fold (live UI == replay)", () => {
    let live = EMPTY_SOCIETY_TREE;
    for (const e of SAMPLE_SOCIETY_RUN) { live = foldSocietyEvent(live, e); }
    expect(JSON.stringify([...live.nodes.entries()])).toBe(JSON.stringify([...tree.nodes.entries()]));
    expect(live.final).toBe(tree.final);
    expect(live.totalAgents).toBe(tree.totalAgents);
  });

  it("applies a 10,000-delta flat swarm without rebuilding the public tree per event", () => {
    const fold = createSocietyTreeFold();
    fold.apply({ kind: "plan", nodeId: "root", title: "large flat swarm" });
    for (let i = 0; i < 1_000; i += 1) {
      fold.apply({ kind: "agent.start", nodeId: "root", agentId: `member-${i}`, label: `member-${i}` });
    }
    const beforeDeltas = fold.snapshot();
    for (let i = 0; i < 10_000; i += 1) {
      fold.apply({ kind: "agent.delta", nodeId: "root", agentId: `member-${i % 1_000}`, text: `delta-${i}` });
    }
    const afterDeltas = fold.snapshot();
    expect(afterDeltas.totalAgents).toBe(1_000);
    expect(afterDeltas.nodes.get("root")?.agents.at(-1)?.activity).toBe("delta-9999");
    expect(beforeDeltas.nodes.get("root")?.agents.every((agent) => agent.activity === undefined)).toBe(true);
  });
});

describe("summarizeSocietyRun (R19 — durable recap)", () => {
  it("returns undefined for an empty/trivial run", () => {
    expect(summarizeSocietyRun(EMPTY_SOCIETY_TREE)).toBeUndefined();
  });

  it("recaps agent count, elapsed, and each team with its members", () => {
    const t0 = 1_000_000;
    const events: SocietyEvent[] = [
      { kind: "plan", nodeId: "root", title: "research the market", at: t0 },
      { kind: "plan", nodeId: "research", parentId: "root", title: "research team", at: t0 + 1000 },
      { kind: "plan", nodeId: "synth", parentId: "root", title: "synthesis team", at: t0 + 1000 },
      { kind: "agent.start", nodeId: "research", agentId: "scout", label: "web-scout", at: t0 + 2000 },
      { kind: "agent.start", nodeId: "research", agentId: "reader", label: "doc-reader", at: t0 + 3000 },
      { kind: "agent.start", nodeId: "synth", agentId: "writer", label: "writer", at: t0 + 4000 },
      { kind: "agent.end", nodeId: "research", agentId: "scout", ok: true, at: t0 + 60_000 },
      { kind: "agent.end", nodeId: "research", agentId: "reader", ok: true, at: t0 + 69_000 },
      { kind: "agent.end", nodeId: "synth", agentId: "writer", ok: true, at: t0 + 72_000 },
    ];
    const recap = summarizeSocietyRun(foldSocietyTree(events))!;
    expect(recap).toContain("⧉ society recap · 3 agents");
    expect(recap).toContain("1:12"); // 72s elapsed from root plan to last agent end
    expect(recap).toContain("research team — web-scout · doc-reader");
    expect(recap).toContain("synthesis team — writer");
    expect(recap).not.toContain("failed"); // all ok → no failure note
  });

  it("marks failed members with ✗ and notes the failure count in the head (R21)", () => {
    const t0 = 2_000_000;
    const events: SocietyEvent[] = [
      { kind: "plan", nodeId: "root", title: "research", at: t0 },
      { kind: "plan", nodeId: "r", parentId: "root", title: "research team", at: t0 },
      { kind: "agent.start", nodeId: "r", agentId: "scout", label: "web-scout", at: t0 },
      { kind: "agent.start", nodeId: "r", agentId: "reader", label: "doc-reader", at: t0 },
      { kind: "agent.end", nodeId: "r", agentId: "scout", ok: true, at: t0 + 5000 },
      { kind: "agent.end", nodeId: "r", agentId: "reader", ok: false, at: t0 + 6000 }, // failed
    ];
    const recap = summarizeSocietyRun(foldSocietyTree(events))!;
    expect(recap).toContain("(1 failed)");
    expect(recap).toContain("doc-reader ✗"); // the failed member is marked
    expect(recap).toContain("web-scout"); // the ok member is not marked
    expect(recap).not.toContain("web-scout ✗");
  });

  it("shows the failure REASON next to ✗ (not a bare mark the user can't act on)", () => {
    const t0 = 2_000_000;
    const events: SocietyEvent[] = [
      { kind: "plan", nodeId: "root", title: "build", at: t0 },
      { kind: "plan", nodeId: "b", parentId: "root", title: "build team", at: t0 },
      { kind: "agent.start", nodeId: "b", agentId: "impl", label: "implementer", at: t0 },
      // The failure carries its reason (e.g. the un-swallowed worker-error from society-runtime).
      { kind: "agent.end", nodeId: "b", agentId: "impl", ok: false, summary: "worker model call failed: 429 rate limit", at: t0 + 4000 },
    ];
    const recap = summarizeSocietyRun(foldSocietyTree(events))!;
    expect(recap).toContain("implementer ✗");
    expect(recap).toMatch(/implementer ✗ — worker model call failed: 429 rate limit/);
  });

  it("surfaces DELIVERED member-to-member mesh messages (the cooperation) and drops blocked ones", () => {
    const t0 = 3_000_000;
    const events: SocietyEvent[] = [
      { kind: "plan", nodeId: "root", title: "research", at: t0 },
      { kind: "plan", nodeId: "r", parentId: "root", title: "research team", at: t0 },
      { kind: "agent.start", nodeId: "r", agentId: "scout", label: "web-scout", at: t0 },
      { kind: "agent.end", nodeId: "r", agentId: "scout", ok: true, at: t0 + 1000 },
    ];
    const recap = summarizeSocietyRun(foldSocietyTree(events), {
      log: { messages: [
        { from: "web-scout", to: "writer", content: "found 9 sources, prioritise the recent ones", crossNode: true },
        { from: "writer", to: "web-scout", content: "thanks — need the 2024 ones" },
        { from: "critic", to: "writer", content: "this never left the outbox", blocked: true },
      ] },
    })!;
    expect(recap).toContain("2 member messages");           // count of DELIVERED (blocked excluded)
    expect(recap).toContain("web-scout ↔ writer:");          // cross-team arrow
    expect(recap).toContain("writer → web-scout:");          // same-team arrow
    expect(recap).not.toContain("never left the outbox");    // blocked send is omitted
  });

  it("folds LIVE mesh events into a bounded tree.messages tail (for the watch-them-talk panel)", () => {
    let tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "research" },
      { kind: "agent.start", nodeId: "root", agentId: "s", label: "web-scout" },
    ]);
    tree = foldSocietyEvent(tree, { kind: "mesh", from: "web-scout", to: "writer", content: "found 9 sources", crossNode: true });
    tree = foldSocietyEvent(tree, { kind: "mesh", from: "writer", to: "web-scout", content: "prioritise 2024" });
    expect(tree.messages?.length).toBe(2);
    expect(tree.messages?.[0]).toMatchObject({ from: "web-scout", to: "writer", crossNode: true });
    expect(tree.messages?.[1]).toMatchObject({ from: "writer", to: "web-scout" });
    // Bounded tail: pushing well past the cap keeps only the newest MESH_LINE_CAP (8).
    for (let i = 0; i < 20; i += 1) tree = foldSocietyEvent(tree, { kind: "mesh", from: "a", to: "b", content: `m${i}` });
    expect(tree.messages!.length).toBe(8);
    expect(tree.messages!.at(-1)?.content).toBe("m19");
  });

  it("omits the mesh section entirely when no messages were delivered", () => {
    const events: SocietyEvent[] = [
      { kind: "plan", nodeId: "root", title: "solo", at: 1 },
      { kind: "agent.start", nodeId: "root", agentId: "a", label: "worker", at: 1 },
      { kind: "agent.end", nodeId: "root", agentId: "a", ok: true, at: 2 },
    ];
    expect(summarizeSocietyRun(foldSocietyTree(events))).not.toContain("member message");
    expect(summarizeSocietyRun(foldSocietyTree(events), { log: { messages: [] } })).not.toContain("member message");
  });

  it("says an answer is unverified, and why, when its node's latest check did not run its block", () => {
    const notRun = "not run: this host cannot confine python/node; the answer is unverified";
    const run: SocietyEvent[] = [
      { kind: "plan", nodeId: "root", title: "compute", at: 1 },
      { kind: "plan", nodeId: "t", parentId: "root", title: "compute team", at: 1 },
      { kind: "agent.start", nodeId: "t", agentId: "a", label: "implementer", at: 1 },
      { kind: "agent.end", nodeId: "t", agentId: "a", ok: true, at: 2 },
      { kind: "check", nodeId: "t", ok: true, verified: false, reason: notRun },
      { kind: "check", nodeId: "root", ok: true, verified: false, reason: notRun },
    ];
    const tree = foldSocietyTree(run);
    expect(tree.unverified).toEqual([{ nodeId: "t", reason: notRun }, { nodeId: "root", reason: notRun }]);
    // One line per distinct reason, after the teams.
    expect(summarizeSocietyRun(tree)).toBe(`⧉ society recap · 1 agent · 0:00\n  compute team — implementer\n  unverified — ${notRun}`);

    // A later check that ran (or found nothing runnable) clears its node; a passing run leaves no line.
    const cleared = foldSocietyTree([...run,
      { kind: "check", nodeId: "t", ok: true, reason: "execution passed (python, exit 0, confined)" },
      { kind: "check", nodeId: "root", ok: true, verified: false, reason: "no executable artifact — unverified (not penalised)" },
    ]);
    expect(cleared.unverified).toBeUndefined();
    expect(summarizeSocietyRun(cleared)).not.toContain("unverified");
  });

  it("reports a check's verdict as a check event and hands the verdict back unchanged, even when the consumer throws", () => {
    const verdict = { ok: true, verified: false, reason: "not run: this host cannot confine python/node; the answer is unverified" };
    const seen: SocietyEvent[] = [];
    expect(reportSocietyCheck((event) => { seen.push(event); }, "n1", verdict)).toBe(verdict);
    expect(seen).toEqual([{ kind: "check", nodeId: "n1", ...verdict }]);
    expect(reportSocietyCheck(() => { throw new Error("renderer crashed"); }, "n1", verdict)).toBe(verdict);
  });
});

describe("societyTopology (v2/L2 — persist the structure)", () => {
  it("returns undefined for an empty run", () => {
    expect(summarizeSocietyRun(EMPTY_SOCIETY_TREE)).toBeUndefined();
  });

  it("encodes teams + members in a compact single line", () => {
    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "research the market" },
      { kind: "plan", nodeId: "r", parentId: "root", title: "research team" },
      { kind: "plan", nodeId: "s", parentId: "root", title: "synthesis team" },
      { kind: "agent.start", nodeId: "r", agentId: "scout", label: "web-scout" },
      { kind: "agent.start", nodeId: "r", agentId: "reader", label: "doc-reader" },
      { kind: "agent.start", nodeId: "s", agentId: "writer", label: "writer" },
    ]);
    expect(societyTopology(tree)).toBe("research team[web-scout,doc-reader] · synthesis team[writer]");
  });
});
