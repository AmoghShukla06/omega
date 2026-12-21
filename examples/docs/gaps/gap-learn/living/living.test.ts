// Living agents: the service facade promotes a candidate that wins on held-out replay; the complex
// example promotes two versions and refuses one that forgets; and the pieces behave as the page
// says when they are given too little to go on.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AgentExperienceStore,
  AgentNotDeployedError,
  createLineageDag,
  deployAgent,
  deployedAgentToSpec,
  evaluatePromotion,
  makeHeldOutReplayer,
  rollback,
  runImprovementCycle,
  scoreMoatCompounding,
  type HeldOutEvalSummary,
  type HeldOutSlice,
  type SpecReplayer
} from "@omega/core";
import { withRoutedReplay } from "@omega/core/testing";
import { deskResponder, MODEL } from "./desk-replies.ts";
import { ANSWER_FAST, FIRST_SPEC, HELD_OUT, LOOK_IT_UP, REFUND_WINDOW, seededSampler } from "./desk.ts";
import { main as gateOutput } from "./gate-output.ts";
import { main as gate } from "./gate.ts";
import { main as propose } from "./propose.ts";
import { main as record } from "./record.ts";
import { main as ticks } from "./ticks.ts";
import { main as smallest } from "./smallest.ts";
import { main as smallestOutput } from "./smallest-output.ts";
import { main as threeDeploys } from "./three-deploys.ts";
import { main as threeDeploysOutput } from "./three-deploys-output.ts";

const AT = "2026-09-27T09:00:00.000Z";

function quiet(t: { mock: { method: (o: object, m: string, f: () => void) => unknown } }) {
  t.mock.method(console, "log", () => {});
}

test("smallest: one tick promotes the guard, the history shows two versions", async (t) => {
  quiet(t);
  const { result: service, requests } = await smallestOutput();
  const agent = service.agent("acme", "order-desk")!;
  assert.equal(agent.activeVersion, "order-desk@v1");
  assert.equal(agent.spec, `${FIRST_SPEC}\n${LOOK_IT_UP}`);
  const versions = service.history("acme", "order-desk").versions;
  assert.deepEqual(versions.map((v) => [v.version, v.score.graded, v.score.passed, v.isActive]), [
    ["v0", 3, 1, false],
    ["order-desk@v1", 0, 0, true]
  ]);
  assert.ok(requests.some((r) => r.view.system.includes(LOOK_IT_UP)), "the candidate ran with the guard");
  assert.deepEqual(requests[0]!.view.tools, ["lookup_order"]);

  // The guard is already in the spec, so the next cycle proposes no spec change. Memory
  // consolidation still proposes one abstraction, so a candidate reaches the gate: it replays
  // the twelve held-out questions on both versions (40 requests here) and is refused as no better.
  const again = await withRoutedReplay(MODEL, deskResponder(), () => service.tick({ epoch: "day-2" }));
  assert.equal(again.result[0]!.outcome, "rejected");
  assert.equal(again.requests.length, 40);
  assert.equal(service.agent("acme", "order-desk")?.activeVersion, "order-desk@v1");
  assert.throws(() => service.history("globex", "order-desk"), AgentNotDeployedError);
});

const STEP_LINES = [
  "recorded: 10 graded runs (6 pass, 4 fail) on v0, order-desk@v1, order-desk@v2",
  "candidates: 3 built: cycle 1 append_instruction 42ccad891787, cycle 2 append_instruction e356510d561c, " +
    "cycle 3 append_instruction ff1ee34ce8ad",
  "held-out replay: cycle 1 2/12 -> 8/12 (regressed capabilities 0), " +
    "cycle 2 8/12 -> 2/12 (regressed capabilities 1: orders), cycle 3 8/12 -> 12/12 (regressed capabilities 0)",
  "decisions: cycle 1 advance to order-desk@v1, cycle 2 refuse at anti-forgetting " +
    "(anti-forgetting gate rejected: past-passing competency regressed), cycle 3 advance to order-desk@v2",
  "rolled back: order-desk@v2 -> order-desk@v1"
];
const CROSS_STEP_LINES = [
  "improved: order-desk held-out pass rate 0.17 -> 1.00 (12 tasks, v0 -> order-desk@v2)",
  "gate: evaluatePromotion pass for order-desk@v2 (regressed capabilities 0, P(better) 0.98 >= robustThreshold 0.95, " +
    "held-out 12/12 vs 8/12); 1 of 3 candidates refused",
  "rollback: rollback(agent, \"order-desk@v1\", lineage) -> restores version order-desk@v1 (prior to order-desk@v2)"
];

test("three deploys: promote, refuse the forgetting candidate, promote; the trend is proven", async (t) => {
  const printed = captured(t);
  const { result, requests } = await threeDeploysOutput();
  assert.deepEqual(result.lines, [
    "deployed order-desk (tenant acme) at v0",
    "day 1 on v0: 1/3 runs passed",
    `cycle 1: candidate adds "${LOOK_IT_UP}"`,
    "  held-out 8/12 vs active 2/12, P(better) 0.99",
    "  promoted: now serving order-desk@v1",
    "day 2 on order-desk@v1: 2/2 runs passed",
    `cycle 2: candidate adds "${ANSWER_FAST}"`,
    "  held-out 2/12 vs active 8/12, P(better) 0.01",
    "  refused at anti-forgetting (regressed: orders)",
    "day 3 on order-desk@v1: 0/2 runs passed",
    `cycle 3: candidate adds "${REFUND_WINDOW}"`,
    "  held-out 12/12 vs active 8/12, P(better) 0.98",
    "  promoted: now serving order-desk@v2",
    "day 4 on order-desk@v2: 3/3 runs passed",
    "history v0: 1/3 passed (0.33)",
    "history order-desk@v1: 2/4 passed (0.50)",
    "history order-desk@v2: 3/3 passed (1.00)",
    "trend: held-out 0.17 -> 1.00, unverified_status 6 -> 0, baseline lift 0.00, P 1.00, proven true",
    `rollback to v0 would serve: "${FIRST_SPEC}"`,
    ...STEP_LINES,
    ...CROSS_STEP_LINES
  ]);
  assert.deepEqual(printed, result.lines, "the example prints every line, in order");
  assert.equal(result.undone.agent.activeVersion, "order-desk@v1", "the rollback the last line names was run");
  assert.equal(result.undone.agent.spec, `${FIRST_SPEC}\n${LOOK_IT_UP}`);
  assert.equal(result.agent.activeVersion, "order-desk@v2", "rollback returns a new agent; the example's stays put");
  assert.equal(result.agent.spec, `${FIRST_SPEC}\n${LOOK_IT_UP}\n${REFUND_WINDOW}`);
  assert.equal(result.lineage.get("order-desk@v2")?.parents[0], "order-desk@v1");
  assert.equal(result.lineage.get("order-desk@v3"), undefined, "the refused candidate wrote no node");
  assert.ok(requests.every((r) => r.view.model === "gpt-4o-mini"));
  assert.equal(requests.length, 258, "the model calls the page counts");
  assert.ok(requests.some((r) => r.view.system.includes(ANSWER_FAST)), "the refused candidate ran");
  assert.ok(requests.some((r) => r.view.toolResults.some((x) => x.output.includes("delivered"))));
  assert.equal(result.trend.c3.memoryOnLift > result.trend.c3.memoryOffLift, true);
});

test("three deploys: the output ends with one line per step, then improved, gate and rollback", async (t) => {
  const printed = captured(t);
  const { result } = await threeDeploysOutput();
  assert.deepEqual(printed.slice(-8, -3), STEP_LINES, "recorded, candidates, held-out replay, decisions, rolled back");
  assert.deepEqual(printed.slice(-3), CROSS_STEP_LINES, "the last three lines");
  assert.match(printed.at(-3)!, /^improved: .+ \d\.\d\d -> \d\.\d\d /);
  assert.match(printed.at(-2)!, /^gate: evaluatePromotion (pass|refuse) /);
  assert.match(printed.at(-1)!, /^rollback: rollback\(agent, "[^"]+", lineage\) -> restores version \S+ \(prior to \S+\)$/);
  const prior = result.lineage.get(result.agent.activeVersion)?.parents[0];
  assert.ok(printed.at(-1)!.includes(`"${prior}"`), "the rollback target is the active version's parent");
  t.mock.restoreAll();
  process.stdout.write(`${printed.slice(-8).join("\n")}\n`);
});

// A replayer with no model: each spec passes the tasks listed for it.
function replayerFor(passing: (instructions: string) => readonly string[]): SpecReplayer {
  return (spec, slice) => {
    const ids = passing(spec.instructions);
    const results = slice.tasks.map((task) => ({
      id: task.id, proven: ids.includes(task.id), answer: "", evidence: ""
    }));
    const passed = results.filter((r) => r.proven).length;
    const summary: HeldOutEvalSummary = {
      total: results.length, passed, passRate: passed / results.length, byLevel: {},
      calibration: { meanConfidencePass: null, meanConfidenceFail: null, n: 0 }, results
    };
    return summary;
  };
}

function setup() {
  const agent = deployAgent({
    agentId: "desk", tenantScope: "acme", spec: FIRST_SPEC, tools: ["lookup_order"],
    successSignal: { kind: "accept-callback" }, createdAt: AT
  });
  const lineage = createLineageDag();
  const genesis = JSON.parse(JSON.stringify(deployedAgentToSpec(agent)));
  lineage.add({ id: "v0", parents: [], fitness: 0, meta: { spec: genesis } });
  const store = new AgentExperienceStore();
  store.append({
    agentId: "desk", tenantScope: "acme", version: "v0", input: "q", outcome: "failure",
    executedScore: 0, at: AT, metadata: { weakness: { errorClasses: { unverified_status: 2 } } }
  });
  const candidate = runImprovementCycle({
    agent, store,
    deps: {
      dueDecider: () => ({ due: true }), proposedAt: AT,
      criteria: { errorClassThreshold: 2, instructionGuards: { unverified_status: LOOK_IT_UP } }
    }
  })!;
  return { agent, lineage, candidate };
}

test("forgetting is refused twice over: pastPassing names it early, the write check catches it anyway", async () => {
  const ids = HELD_OUT.tasks.map((task) => task.id);
  // The active version passes the first six; the candidate passes eleven but drops the first one.
  const replay = replayerFor((instructions) => (instructions.includes(LOOK_IT_UP) ? ids.slice(1) : ids.slice(0, 6)));
  const marked: HeldOutSlice = { tasks: HELD_OUT.tasks.map((task, i) => ({ ...task, pastPassing: i < 6 })) };
  const run = async (heldOut: HeldOutSlice) => {
    const { agent, lineage, candidate } = setup();
    return evaluatePromotion({ agent, candidate, heldOut, deps: { replay, sampler: seededSampler(1), lineage } });
  };
  const withFlags = await run(marked);
  assert.equal(withFlags.decision, "reject");
  assert.equal(withFlags.evidence.stage, "anti-forgetting");
  assert.deepEqual(withFlags.evidence.antiForgetting.regressedCapabilities, ["orders"]);
  // With no task marked, the replay check has nothing to replay; the strict regression check that
  // runs before a version is written still refuses the candidate, one stage later.
  const withoutFlags = await run(HELD_OUT);
  assert.equal(withoutFlags.decision, "reject");
  assert.equal(withoutFlags.evidence.stage, "materialise");
  assert.deepEqual(withoutFlags.evidence.antiForgetting.regressedCapabilities, []);
  assert.equal(withoutFlags.evidence.robust.cleared, true);
  assert.match(withoutFlags.evidence.error ?? "", /6 improved, 1 regressed/);
});

test("a replayer that throws is a refusal with no version written", async () => {
  const { agent, lineage, candidate } = setup();
  const replay: SpecReplayer = () => { throw new Error("model endpoint down"); };
  const result = await evaluatePromotion({ agent, candidate, heldOut: HELD_OUT, deps: { replay, sampler: seededSampler(1), lineage } });
  assert.equal(result.decision, "reject");
  assert.equal(result.evidence.stage, "materialise");
  assert.match(result.evidence.error ?? "", /model endpoint down/);
  assert.equal(result.lineageNode, undefined);
  assert.equal(lineage.get("desk@v1"), undefined);
});

test("fixed: rollback restores the version's instructions and its tools from the version store", async () => {
  const agent = deployAgent({
    agentId: "desk", tenantScope: "acme", spec: FIRST_SPEC, tools: ["lookup_order"],
    successSignal: { kind: "tool-success" }, createdAt: AT
  });
  const lineage = createLineageDag();
  lineage.add({ id: "v0", parents: [], fitness: 0, meta: { spec: JSON.parse(JSON.stringify(deployedAgentToSpec(agent))) } });
  const store = new AgentExperienceStore();
  store.append({
    agentId: "desk", tenantScope: "acme", version: "v0", input: "q", outcome: "failure", executedScore: 0,
    at: AT, metadata: { weakness: { toolFailures: { lookup_order: 3 } } }
  });
  const candidate = runImprovementCycle({
    agent, store,
    deps: {
      dueDecider: () => ({ due: true }), proposedAt: AT,
      criteria: { toolFailureThreshold: 2, fallbackTools: { lookup_order: "lookup_order_cache" } }
    }
  })!;
  const ids = HELD_OUT.tasks.map((task) => task.id);
  const replay = replayerFor((instructions) => (instructions === FIRST_SPEC ? ids.slice(0, 2) : ids));
  const result = await evaluatePromotion({
    agent, candidate, heldOut: HELD_OUT,
    deps: { replay: (spec, slice) => replay({ ...spec, instructions: spec.tools?.includes("lookup_order_cache") ? "x" : spec.instructions }, slice), sampler: seededSampler(3), lineage }
  });
  assert.equal(result.decision, "promote");
  const node = result.lineageNode!;
  assert.deepEqual((node.meta?.spec as { tools: string[] }).tools, ["lookup_order", "lookup_order_cache"]);
  const advanced = rollback(agent, node.id, lineage);
  assert.deepEqual(advanced.restoredSpec.tools, ["lookup_order", "lookup_order_cache"]);
  assert.deepEqual(advanced.agent.tools, ["lookup_order", "lookup_order_cache"], "DeployedAgent.tools comes back with the version");
  assert.deepEqual(rollback(advanced.agent, "v0", lineage).agent.tools, ["lookup_order"], "rolling back drops the promoted tool again");
  assert.throws(() => rollback(agent, "v9", lineage), /is not a node in the lineage DAG/);
});

test("the pieces fail closed on missing input", () => {
  assert.throws(
    () => deployAgent({ agentId: "a", tenantScope: " ", spec: "s", successSignal: { kind: "tool-success" }, createdAt: AT }),
    /tenantScope is required/
  );
  assert.throws(
    () => deployAgent({ agentId: "a", tenantScope: "t", spec: "s", successSignal: { kind: "test-command", command: "" }, createdAt: AT }),
    /test-command successSignal needs a command/
  );
  const store = new AgentExperienceStore();
  store.append({ agentId: "a", tenantScope: "acme", version: "v0", input: "q", outcome: "success", executedScore: 1, at: AT });
  store.append({ agentId: "a", tenantScope: "acme", version: "v0", input: "q", outcome: "unknown", at: AT });
  assert.equal(store.read("globex").length, 0, "another tenant reads nothing");
  assert.deepEqual(store.successRate("acme", "a"), { graded: 1, passed: 1, rate: 1 }, "ungraded runs do not count");
  assert.equal(AgentExperienceStore.load(store.serialize()).size, 2);
  assert.throws(() => AgentExperienceStore.load("{}"), /unrecognized or corrupt/);

  const one = [{ round: 1, arm: "memory-on" as const, tasks: [{ taskId: "t", passed: false }] },
    { round: 2, arm: "memory-on" as const, tasks: [{ taskId: "t", passed: true }] }];
  const verdict = scoreMoatCompounding({ rounds: one, recurringFailureMode: "x" }, { posterior: () => 1 });
  assert.equal(verdict.proven, false);
  assert.match(verdict.reason, /missing memory-off ablation arm/);
});

test("the example runs directly too", async (t) => {
  quiet(t);
  const { result } = await withRoutedReplay(MODEL, deskResponder(), () => smallest(MODEL));
  assert.equal(result.agent("acme", "order-desk")?.activeVersion, "order-desk@v1");
  const { result: full } = await withRoutedReplay(MODEL, deskResponder(), () => threeDeploys(MODEL));
  assert.equal(full.agent.activeVersion, "order-desk@v2");
});

test("a clean win on a small slice can fall short of the robust bar", async () => {
  const slice: HeldOutSlice = { tasks: HELD_OUT.tasks.slice(0, 4) };
  const ids = slice.tasks.map((task) => task.id);
  const replay = replayerFor((instructions) => (instructions.includes(LOOK_IT_UP) ? ids : ids.slice(0, 2)));
  const { agent, lineage, candidate } = setup();
  const result = await evaluatePromotion({ agent, candidate, heldOut: slice, deps: { replay, sampler: seededSampler(5), lineage } });
  assert.deepEqual([result.evidence.heldOut.candidate.passed, result.evidence.heldOut.active.passed], [4, 2]);
  assert.equal(result.decision, "reject");
  assert.equal(result.evidence.stage, "robust");
  assert.ok(result.evidence.robust.probCandidateBetter < 0.95);
});

test("a solver that throws fails its task and the replay goes on", async () => {
  const replay = makeHeldOutReplayer(() => async (question: string) => {
    if (question.includes("A-1")) throw new Error("model timed out");
    return { answer: "shipped" };
  });
  const summary = await replay(deployedAgentToSpec(setup().agent), { tasks: HELD_OUT.tasks.slice(0, 2) });
  assert.deepEqual(summary.results.map((r) => [r.id, r.proven]), [["status-A-1", false], ["status-A-2", false]]);
  assert.match(summary.results[0]!.error ?? "", /model timed out/);
  assert.equal(summary.total, 2);
});

test("the fleet isolates a member whose cycle throws, and a lease runs each cycle key once", async () => {
  const { DeployedAgentFleet } = await import("@omega/core");
  const fleet = new DeployedAgentFleet();
  const member = (agentId: string, dueDecider: () => { due: boolean }) => {
    const { agent, lineage } = setup();
    return {
      agent: { ...agent, agentId }, store: new AgentExperienceStore(), lineage, heldOut: HELD_OUT,
      improvementDeps: { dueDecider }, promotionDeps: { replay: replayerFor(() => []), sampler: seededSampler(1), lineage }
    };
  };
  fleet.register(member("broken", () => { throw new Error("scheduler state missing"); }));
  fleet.register(member("quiet", () => ({ due: false })));
  const outcomes = await fleet.tick({ epoch: "e1" });
  assert.deepEqual(outcomes.map((o) => [o.agentId, o.outcome]), [["broken", "errored"], ["quiet", "not-due"]]);
  assert.match(outcomes[0]!.error ?? "", /scheduler state missing/);
  const claimed = new Set<string>();
  const lease = { acquire: (key: string) => (claimed.has(key) ? false : (claimed.add(key), true)) };
  await fleet.tick({ epoch: "e2", lease });
  const again = await fleet.tick({ epoch: "e2", lease });
  assert.ok(again.every((o) => o.outcome === "lease-held"));
});

test("the version store is in memory; its nodes, added back in order, rebuild it", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODEL, deskResponder(), () => threeDeploys(MODEL));
  const saved = JSON.parse(JSON.stringify(result.lineage.nodes())) as { id: string; parents: string[]; fitness: number }[];
  const rebuilt = createLineageDag();
  for (const node of saved) rebuilt.add(node);
  assert.deepEqual(rebuilt.nodes().map((n) => n.hash), result.lineage.nodes().map((n) => n.hash));
  assert.equal(rollback(result.agent, "order-desk@v1", rebuilt).restoredSpec.instructions, `${FIRST_SPEC}\n${LOOK_IT_UP}`);
});

function captured(t: { mock: { method: (o: object, m: string, f: (...a: unknown[]) => void) => unknown } }) {
  const lines: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => lines.push(args.join(" ")));
  return lines;
}

test("record: graded runs only, per tenant, and a store that saves and loads", async (t) => {
  const lines = captured(t);
  const { restored } = await record();
  assert.deepEqual(lines, [
    "acme: 3 runs, 1/2 graded runs passed",
    "globex reads: 0 runs",
    "restored: 3 runs, first trace trace-0192"
  ]);
  assert.equal(restored.successRate("acme", "order-desk").graded, 2);
});

test("propose: the guard from two graded failures; the run ids are the trace refs; not due is null", async (t) => {
  const lines = captured(t);
  const { candidate } = await propose();
  assert.deepEqual(lines, [
    "append_instruction: Error class \"unverified_status\" recurred 2 time(s) (≥ 2); appending guardrail instruction.",
    "from runs: trace-0192, trace-0193",
    "memory proposals: 1",
    "agent still serves v0",
    "not due: null"
  ]);
  assert.equal(candidate?.baseVersion, "v0");
});

test("gate: four clean wins fall short of the robust bar; twelve promote and write a version", async (t) => {
  const lines = captured(t);
  const { result, requests } = await gateOutput();
  assert.deepEqual(lines, [
    "4 tasks: candidate 4, active 2, P(better) 0.92: reject at robust",
    "12 tasks: candidate 8, active 2, P(better) 0.99: promote, wrote order-desk@v1"
  ]);
  assert.deepEqual(result.lineage.nodes().map((node) => node.id), ["v0", "order-desk@v1"]);
  assert.ok(requests.some((r) => r.view.system.includes(LOOK_IT_UP)), "the candidate ran as an agent");
  const direct = await withRoutedReplay(MODEL, deskResponder(), () => gate(MODEL));
  assert.equal(direct.result.lineage.nodes().length, 2);
});

test("ticks: no-candidate and not-due, then lease-held for the same epoch", async (t) => {
  const lines = captured(t);
  const service = await ticks("openai:gpt-4o-mini");
  assert.deepEqual(lines, [
    "02:00: acme no-candidate at v0; globex not-due at v0",
    "02:00 again: acme lease-held at v0; globex lease-held at v0"
  ]);
  assert.equal(service.agent("globex", "order-desk")?.activeVersion, "v0");
});
