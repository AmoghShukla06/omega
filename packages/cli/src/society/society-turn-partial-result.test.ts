/**
 * A fixed society run stopped by its time limit prints the work its members finished.
 *
 * `omega society run` promises that on exit 1 "the partial result and terminatedBy" are printed, but a deadline
 * stop printed only its one-line stop sentence. Now each member that finished before the limit is listed with its
 * whole answer, and a failed member carries a reason. Zero spend: a scripted provider only.
 */
import { expect, it } from "vitest";
import type { ModelProvider, ModelStreamEvent } from "@omega/core";
import { EMPTY_SOCIETY_TREE } from "./contract.js";
import { foldSocietyEvent } from "./fold-tree.js";
import { runSocietyChatTurn, withSocietyPartialResult } from "./society-turn.js";
import { createSocietyUsageLedger } from "./society-usage-ledger.js";
import { formatSocietyRun, type SocietyRunReport } from "../society-run-command.js";

const DOCS_BULLET = `- Docs: ship a README with install, usage and a troubleshooting section. ${"Keep it short and current. ".repeat(10)}`.trim();

it("prints each finished member's whole answer as the partial result when the time limit stops the run", async () => {
  const provider: ModelProvider = { id: "scripted", supports: ["text"], generate: async (request) => {
    if (request.agent.id === "society-roster-planner") return { content: "writer, tester" };
    if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") {
      return { content: JSON.stringify({ mode: "society", subtasks: [
        { id: "docs", objective: "Write the docs bullet", role: "writer", dependsOn: [], successCriterion: "one bullet" },
        { id: "tests", objective: "Write the testing bullet", role: "tester", dependsOn: [], successCriterion: "one bullet" }
      ] }) };
    }
    if (JSON.stringify(request.messages ?? "").includes("testing bullet")) {
      // Outlasts the run's limit: only the abort ends it.
      return new Promise<never>((_resolve, reject) => request.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    return { content: DOCS_BULLET };
  } };
  const result = await runSocietyChatTurn({ text: "Write a 2-bullet release checklist", provider, depth: 0, maxWallClockMs: 2_000 });
  expect(result.deliverable).toBe(false);
  expect(result.execution?.["outcome"]).toBe("deadline");
  expect(result.text.startsWith("I stopped before completing the answer: the fixed society reached its total wall-clock limit (maxWallClockMs:2000).")).toBe(true);
  expect(result.text).toContain("Partial result: the work 1 of 2 members finished before the limit.");
  expect(result.text).toContain(`### writer (agent-0-writer)\n\n${DOCS_BULLET}`); // whole answer, not the 200-character summary
  expect(result.text).not.toContain("### tester");
  expect(result.tree.final).toBe(result.text);
  const tester = [...result.tree.nodes.values()].flatMap((node) => node.agents).find((agent) => agent.id === "agent-1-tester");
  expect(tester?.status).toBe("failed");
  expect(tester?.activity).toBe("maxWallClockMs:2000");
}, 20_000);

it("says when no member finished, and leaves a run with no members as the stop sentence", () => {
  const stop = "I stopped before completing the answer.";
  expect(withSocietyPartialResult(stop, EMPTY_SOCIETY_TREE, new Map())).toBe(stop);
  let tree = foldSocietyEvent(EMPTY_SOCIETY_TREE, { kind: "plan", nodeId: "n", title: "goal" });
  tree = foldSocietyEvent(tree, { kind: "agent.start", nodeId: "n", agentId: "a", label: "writer" });
  tree = foldSocietyEvent(tree, { kind: "agent.end", nodeId: "n", agentId: "a", ok: false, summary: "maxWallClockMs:1000" });
  expect(withSocietyPartialResult(stop, tree, new Map())).toBe(`${stop}\n\nPartial result: no member finished before the limit.`);
  // A finished member with no recorded answer falls back to its completion summary.
  tree = foldSocietyEvent(tree, { kind: "agent.start", nodeId: "n", agentId: "b", label: "tester" });
  tree = foldSocietyEvent(tree, { kind: "agent.end", nodeId: "n", agentId: "b", ok: true, summary: "- Testing: run the suite." });
  expect(withSocietyPartialResult(stop, tree, new Map())).toContain("### tester (b)\n\n- Testing: run the suite.");
});

it("keeps each member's latest streamed answer, and no planner or synthesizer text", async () => {
  const ledger = createSocietyUsageLedger();
  const inner: ModelProvider = { id: "streamed", supports: ["text"], generate: async () => ({ content: "unused" }),
    stream: async function* (): AsyncIterable<ModelStreamEvent> {
      yield { kind: "model.stream.completed", response: { content: [{ type: "text", text: "- Security: " }, { type: "text", text: "audit deps." }] } } as ModelStreamEvent;
    } };
  const provider = ledger.provider(inner);
  const drain = async (agent: { id: string; name: string; instructions: string }) => {
    for await (const _event of provider.stream!({ agent, messages: [] } as never)) { /* drain */ }
  };
  await drain({ id: "worker-agent-2-security", name: "worker-agent-2-security", instructions: "Do your subtask." });
  await drain({ id: "society-synthesizer", name: "Synthesizer", instructions: "Join the parts." });
  expect([...ledger.memberOutputs()]).toEqual([["agent-2-security", "- Security: audit deps."]]);
});

it("prints a failed member's reason on its status line and in --json", () => {
  const report: SocietyRunReport = { route: "fixed", goal: "g", model: "m", roles: ["writer", "tester"], result: "stopped", deliverable: false,
    members: [
      { id: "agent-0-writer", role: "writer", nodeId: "n", status: "ok" },
      { id: "agent-1-tester", role: "tester", nodeId: "n", status: "failed", reason: "worker model call failed: 429 rate limit" }
    ],
    usage: { inputTokens: 1, outputTokens: 1 }, terminatedBy: "the time limit" };
  const text = formatSocietyRun(report);
  expect(text).toContain("agent-1-tester  failed (worker model call failed: 429 rate limit)");
  expect(text).toMatch(/agent-0-writer {2}ok\n/u);
  expect(JSON.parse(JSON.stringify(report)).members[1].reason).toBe("worker model call failed: 429 rate limit");
});
