// The self-improving analyst, keyless: a scripted model plays the analyst, the tool writer and the
// confidence judge in OpenAI's wire format; the organs, tools, approvals, stores, gates and ledger are
// the real runtime. The tests pin every output block of the page and check what each agent was shown.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  InMemoryTraceSink,
  RuntimeToolForge,
  RuntimeToolSkill,
  createGroundTruthReceipt,
  createIterativeCodegenFromProvider,
  createProviderFromModel,
  decidePromotion,
  type ModelProvider,
  type PromotionLedger
} from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { type ModelRequestView, type RecordedRequest, withRoutedReplay } from "@omega/core/testing";
import { analystApp, analystSpec, forgePolicy, latencyCheck, toolWriter } from "./analyst.ts";
import { CONTRACT, gateChange } from "./gate.ts";
import { HELD_OUT, candidateOf, measure } from "./held-out.ts";
import { CANDIDATES, errorClassesOf } from "./learn.ts";
import { liveProvider } from "./live-model.ts";
import { compareLines, weekLines } from "./report.ts";
import { WEEK, main as scenario } from "./scenario.ts";
import { WRITTEN_TOOL, scriptedModel } from "./scripted-model.ts";
import { PARTS, keyless, main as show } from "./show.ts";
import { openLedger, openToolMemory } from "./tool-memory.ts";
import { traceLines } from "./trace.ts";
import { question, runWeek, teamMemory } from "./week.ts";
import { RUNBOOK, SAMPLES, measuredP95, metricsApi } from "./world.ts";

delete process.env.OMEGA_LIVE_MODEL; // a keyless test never picks up a live model

export const COMPARE = [
  "        model calls  failed calls  refuted answers  tools forged  verified answers",
  "week 1  15           2             2                1             3",
  "week 2  10           0             0                0             3"
];

export const WEEK1 = [
  "[checkout] 6 model calls",
  "  fetch_latency 1h   failed: the 1h query for checkout timed out after 30 s",
  "  fetch_latency 1h   failed: the 1h query for checkout timed out after 30 s",
  "  context manager    fresh start from a brief (confidence 0.275 < 0.3)",
  "  fetch_latency 5m   10 samples",
  "  forge_tool         approved by platform-team; tests passed, admitted, adopted p95_latency",
  '  p95_latency        {"p95":400}',
  "  answer             The p95 latency of checkout is 400 ms. (check: verified)",
  "[search] 4 model calls",
  "  fetch_latency 5m   20 samples",
  "  check              refuted: 900 ms is not the p95 of search's samples.",
  '  p95_latency        {"p95":140}',
  "  answer             The p95 latency of search is 140 ms. (check: verified)",
  "[media] 4 model calls",
  "  fetch_latency 5m   20 samples",
  "  check              refuted: 640 ms is not the p95 of media's samples.",
  '  p95_latency        {"p95":118}',
  "  answer             The p95 latency of media is 118 ms. (check: verified)",
  "[payments] 1 model call",
  "  fetch_latency 1h   0 samples",
  "  rot detector       empty_result_consumed on fetch_latency: stopped for review"
];

export const LEARN = [
  "trend: contract:latency-analyst:degraded x4 critical; tool:fetch-latency:the-h-query-for-checkout-timed-out-after-s x2 warning",
  "learning items captured: 2, status candidate",
  "signals: tool failures fetch_latency 2; error classes metrics-timeout 2, unmeasured-percentile 2",
  'proposal "add two rules":',
  "  append instruction: Call fetch_latency with window 5m; the 1h window times out.",
  "  append instruction: Compute every percentile with a tool; never read it off the samples.",
  'proposal "fail fast":',
  "  reliability: fetch_latency -> fail_fast"
];

export const GATE = [
  "held-out       cart      inventory orders    auth",
  "current spec   fail      fail      pass      pass",
  "add two rules  pass      pass      pass      pass",
  "               gate: promote, 2 improved, 0 regressed; rules: promote",
  "fail fast      fail      fail      fail      pass",
  "               gate: reject, 0 improved, 1 regressed; rules: reject (failed_receipt)",
  "promotion ledger: 3 decisions, chain valid=true",
  "  tool p95_latency: promote",
  "  agent latency-analyst: promote",
  "  agent latency-analyst: reject"
];

export const WEEK2 = [
  "[checkout] 3 model calls",
  "  fetch_latency 5m   10 samples",
  '  p95_latency        {"p95":400}',
  "  answer             The p95 latency of checkout is 400 ms. (check: verified)",
  "[search] 3 model calls",
  "  fetch_latency 5m   20 samples",
  '  p95_latency        {"p95":140}',
  "  answer             The p95 latency of search is 140 ms. (check: verified)",
  "[media] 3 model calls",
  "  fetch_latency 5m   20 samples",
  '  p95_latency        {"p95":118}',
  "  answer             The p95 latency of media is 118 ms. (check: verified)",
  "[payments] 1 model call",
  "  fetch_latency 5m   0 samples",
  "  rot detector       empty_result_consumed on fetch_latency: stopped for review",
  "tool memory: p95_latency version 1; 6 calls, 0 errors, 0 empty",
  "rollback restores the week 1 spec exactly: true"
];

export const TRACE = [
  "run.started",
  "tool_skill.recalled               nothing yet",
  "model.requested                   turn 0, 2 tools offered",
  "tool.finished                     fetch_latency failed",
  "context.reviewed                  continue, confidence 0.500 from proxy",
  "curiosity.observed                hint for the next request",
  "pressure.observed                 steady",
  "tool_skill.recalled               nothing yet",
  "model.requested                   turn 1, 2 tools offered",
  "tool.finished                     fetch_latency failed",
  "context.reviewed                  freshStart, confidence 0.275 from model",
  "context.fresh_start               attempt 1",
  "curiosity.observed                hint for the next request",
  "pressure.observed                 freeze-break",
  "tool_skill.recalled               nothing yet",
  "model.requested                   turn 2, 2 tools offered",
  "tool.finished                     fetch_latency ok",
  "context.reviewed                  continue, confidence 0.500 from proxy",
  "curiosity.observed                hint for the next request",
  "pressure.observed                 challenge-broaden",
  "tool_skill.recalled               caution about fetch_latency",
  "model.requested                   turn 3, 2 tools offered",
  "tool.approval.requested           forge_tool, risk medium",
  "tool.approval.resolved            approved by platform-team",
  "tool.finished                     forge_tool ok",
  "tool_forge.adopted                p95_latency",
  "context.reviewed                  continue, confidence 0.500 from proxy",
  "curiosity.observed                hint for the next request",
  "pressure.observed                 challenge-broaden",
  "tool_skill.recalled               caution about fetch_latency",
  "model.requested                   turn 4, 3 tools offered",
  "tool.approval.requested           p95_latency, risk high",
  "tool.approval.resolved            approved by platform-team",
  "tool.finished                     p95_latency ok",
  "context.reviewed                  continue, confidence 0.500 from proxy",
  "curiosity.observed                hint for the next request",
  "pressure.observed                 challenge-broaden",
  "tool_skill.recalled               caution about fetch_latency",
  "model.requested                   turn 5, 3 tools offered",
  "model.adversarial_verify.accepted verified",
  "run.finished                      5 tool results"
];

const PINNED: Readonly<Record<string, readonly string[]>> = {
  compare: COMPARE,
  week1: WEEK1,
  learn: LEARN,
  gate: GATE,
  week2: WEEK2,
  trace: TRACE
};

/** Both weeks keyless in a directory the test keeps until it ends, so it can read the files. */
async function twoWeeks(t: TestContext, model: string = MODELS.openai) {
  const dir = mkdtempSync(join(tmpdir(), "self-improving-agent-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = () => scenario({ provider: createProviderFromModel(model), dir });
  const { result, requests } = await withRoutedReplay(model, scriptedModel, run);
  return { dir, result, requests };
}

const said = (view: ModelRequestView) => [view.system, ...view.messages.map((m) => m.text)].join("\n");
const roleOf = (request: RecordedRequest) =>
  request.view.system.includes("Answer latency questions")
    ? "analyst"
    : request.view.system.includes("Judge whether")
      ? "judge"
      : said(request.view).includes("tool-forging codegen engine")
        ? "writer"
        : "other";

test("show.ts prints every output block of the page", async (t) => {
  t.mock.method(console, "log", () => {});
  const { derived } = await keyless((result) => ({
    parts: Object.fromEntries(Object.keys(PINNED).map((part) => [part, PARTS[part]!(result)])),
    trace: traceLines(result)
  }));
  for (const [part, lines] of Object.entries(PINNED)) {
    assert.deepEqual(derived.parts[part], lines, `part ${part}`);
  }
  assert.deepEqual(derived.trace, TRACE);
});

test("week 1: what the analyst, the judge and the tool writer were each shown", async (t) => {
  const { result, requests } = await twoWeeks(t);
  // Every request on the wire: the analyst's, the judge's and the tool writer's, and nothing else.
  const roles = requests.map(roleOf);
  const count = (role: string) => roles.filter((r) => r === role).length;
  assert.deepEqual([requests.length, count("analyst"), count("judge"), count("writer")], [66, 61, 4, 1]);
  // Week 1 is the first 17 (checked below), week 2 the last ones, and the held-out suite the rest.
  const week1 = requests.slice(0, 17);
  const week2Requests = result.week2.trace.events.filter((e) => e.kind === "model.requested").length;
  assert.equal(requests.length - week1.length - week2Requests, 39);
  assert.deepEqual(
    week1.map(roleOf),
    [...Array(2).fill("analyst"), "judge", ...Array(2).fill("analyst"), "writer",
      ...Array(11).fill("analyst")]
  );
  // The runbook is recalled into the first request; forge_tool is offered from the start (no selfHeal, so no improve_tool).
  const first = week1[0]!.view;
  assert.deepEqual(first.tools, ["fetch_latency", "forge_tool"]);
  assert.ok(first.system.includes("[RECALLED]") && first.system.includes(RUNBOOK[0]!));
  // The judge reads the failed outcome; the next request restarts from a brief, without the failures.
  assert.ok(said(week1[2]!.view).includes("Last outcome: fetch_latency: failed"));
  const restarted = week1[3]!.view;
  assert.ok(said(restarted).includes("[FRESH-START attempt 1"));
  assert.ok(said(restarted).includes("[KEY FACTS]"));
  assert.equal(restarted.toolResults.length, 0);
  // The tool writer gets the gap and no tools; the next request offers the tool it wrote.
  assert.deepEqual(week1[5]!.view.tools, []);
  assert.ok(said(week1[5]!.view).includes("capability: p95_latency"));
  assert.ok(week1[6]!.view.tools.includes("p95_latency"));
  // Search starts with tool skill's caution about the 1h window, then reads the refutation.
  const search = said(week1[8]!.view);
  assert.match(search, /\[TOOL-SKILL\] "fetch_latency" tends to FAIL on args `[^`]*"window":"1h"/);
  assert.ok(said(week1[10]!.view).includes("[ADVERSARIAL-VERIFY]"));
  assert.ok(said(week1[10]!.view).includes("900 ms is not the p95 of search's samples."));
  // Payments: one request; the model never sees the empty samples.
  assert.equal(week1[16]!.view.toolResults.length, 0);
  assert.equal(requests.filter((request) => roleOf(request) === "writer").length, 1);
});

test("week 2: the kept rules are in every request, the saved tool is offered, nothing is forged", async (t) => {
  const { result, requests } = await twoWeeks(t);
  const week2 = requests.slice(-10);
  for (const { view } of week2) {
    assert.ok(view.system.includes("Call fetch_latency with window 5m; the 1h window times out."));
    assert.ok(view.system.includes("never read it off the samples."));
    // The saved tool joins each run before its first request, so every request offers it.
    assert.ok(view.tools.includes("p95_latency"));
  }
  const calls = result.week2.runs.flatMap((run) => run.result.toolResults.map((r) => r.name));
  assert.ok(!calls.includes("forge_tool"));
  assert.deepEqual(result.spec.instructions.split("\n").slice(1), [
    "Call fetch_latency with window 5m; the 1h window times out.",
    "Compute every percentile with a tool; never read it off the samples."
  ]);
  const payments = result.week2.runs.at(-1)!.result;
  assert.equal(payments.content, "");
  assert.deepEqual(
    payments.contextRot?.map((s) => [s.kind, s.disposition]),
    [["empty_result_consumed", "halt_needs_review"]]
  );
});

test("the gates: the kept change is the measured candidate; fail fast is refused by both gates", async (t) => {
  const { result } = await twoWeeks(t);
  const [rules, failFast] = result.gated;
  assert.equal(rules!.applied.decision, "promote");
  assert.deepEqual(result.spec, candidateOf(result.original, rules!.proposal));
  assert.deepEqual(rules!.applied.gate.improved, ["cart", "inventory"]);
  assert.equal(failFast!.applied.decision, "reject");
  assert.deepEqual(failFast!.applied.gate.regressed, ["orders"]);
  assert.equal(failFast!.decision.decision, "reject");
  assert.equal(failFast!.spec, result.original, "a refused change leaves the spec as it was");
  assert.deepEqual(result.baseline, {
    cart: { passed: false },
    inventory: { passed: false },
    orders: { passed: true },
    auth: { passed: true }
  });
  assert.deepEqual(Object.keys(result.baseline), HELD_OUT);
  assert.deepEqual(result.restored, result.original);
});

function gateWith(ledger: PromotionLedger, candidate: Record<string, { passed: boolean }>) {
  const spec = analystSpec(MODELS.openai);
  const signals = { errorClasses: { "metrics-timeout": 2, "unmeasured-percentile": 2 } };
  return import("@omega/core").then(({ proposeAgentSpecModification }) =>
    gateChange({
      spec,
      proposal: proposeAgentSpecModification(spec, signals, CANDIDATES["add two rules"]!),
      baseline: { cart: { passed: false }, auth: { passed: true } },
      candidate,
      ledger,
      at: "2026-09-27T09:00:00.000Z"
    })
  );
}

test("the gates refuse a change that fixes nothing, and the rules refuse self-graded evidence", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "self-improving-agent-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = openLedger(dir, () => "2026-09-27T09:00:00.000Z");
  const same = await gateWith(ledger, { cart: { passed: false }, auth: { passed: true } });
  assert.equal(same.applied.decision, "reject");
  assert.ok(same.applied.gate.reasons.some((reason) => reason.includes("net improvement 0")));
  assert.equal(same.spec.instructions, analystSpec(MODELS.openai).instructions);

  const subject = { kind: "agent" as const, id: "latency-analyst" };
  const selfGraded = createGroundTruthReceipt({
    generatedAt: "2026-09-27T09:00:00.000Z",
    subject,
    verifier: { id: "learning-loop", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "cart", status: "passed", assertions: ["cart: graded by the loop itself"] }]
  });
  const decision = decidePromotion({
    subject,
    producer: { id: "learning-loop" },
    receipts: [selfGraded],
    now: () => "2026-09-27T09:00:00.000Z"
  });
  assert.equal(decision.decision, "reject");
  const policy = decision.metadata?.promotionPolicy as { reasonCodes: string[] };
  assert.ok(policy.reasonCodes.includes("self_authored_grader"));
  assert.equal(ledger.size(), 1, "every decision is recorded, the refusals too");
  // The contract refuses a receipt from a verifier below the strong tier when it is created.
  assert.throws(
    () =>
      createGroundTruthReceipt({
        subject,
        contract: CONTRACT,
        verifier: { id: "judge-model", kind: "execution", trustTier: "medium", independent: true },
        checks: [{ id: "cart", status: "passed", assertions: ["cart: judged"] }]
      }),
    /trust tier medium does not satisfy required tier strong/
  );
});

test("tool memory on disk: reopening the directory gets the tool, its version, its health and the ledger", async (t) => {
  const { dir, result } = await twoWeeks(t);
  const provider = createProviderFromModel(MODELS.openai);
  const reopened = openToolMemory(dir, provider, () => "2026-09-27T09:00:00.000Z");
  assert.deepEqual(reopened.forge.registeredTools().map((tool) => tool.name), ["p95_latency"]);
  assert.deepEqual(reopened.store.versionsOf("p95_latency").map((record) => record.version), [1]);
  assert.equal(reopened.health.get("p95_latency").calls, 6);
  const tool = reopened.forge.getRegisteredTool("p95_latency")!;
  assert.deepEqual(await tool.execute({ samples: [...SAMPLES.cart!] } as never, {} as never), {
    p95: measuredP95("cart")
  });
  // The ledger re-read from its file: the tool's admission and both spec decisions, chained.
  const entries = reopened.ledger.list();
  assert.deepEqual(entries.map((entry) => entry.decision.decision), ["promote", "promote", "reject"]);
  assert.ok(entries[0]!.decision.groundTruthReceipts.length > 0, "the tool's promote cites receipts");
  assert.equal(reopened.ledger.verifyChain().valid, true);
  assert.equal(result.ledger.size(), 3);
});

test("the approval policy lets the analyst forge analysis tools only; a refused forge writes no code", async (t) => {
  t.mock.method(console, "log", () => {});
  const refused = forgePolicy({ arguments: { capability: "restart_pipeline" } } as never, {} as never);
  assert.deepEqual(refused, {
    approved: false,
    reason: "Only read-only analysis tools may be forged.",
    reviewerId: "platform-team"
  });
  const dir = mkdtempSync(join(tmpdir(), "self-improving-agent-refused-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const forgeCall = { capability: "restart_pipeline", reason: "The metrics pipeline is stuck." };
  const answer = `The p95 latency of auth is ${measuredP95("auth")} ms.`;
  const ask = (view: ModelRequestView) =>
    view.toolResults.length === 0
      ? { toolCalls: [{ id: "c1", name: "forge_tool", arguments: forgeCall }] }
      : { text: answer };
  const { result, requests } = await withRoutedReplay(MODELS.openai, ask, async () => {
    const provider = createProviderFromModel(MODELS.openai);
    const { forge } = openToolMemory(dir, provider, () => "2026-09-27T09:00:00.000Z");
    const app = analystApp({
      provider,
      spec: analystSpec(provider.id),
      forge,
      toolSkill: new RuntimeToolSkill(),
      memory: await teamMemory(),
      trace: new InMemoryTraceSink()
    });
    return { run: await app.run(question("auth")), forge };
  });
  const [call] = result.run.toolResults;
  assert.equal(call!.ok, false);
  assert.match(JSON.stringify(call!.content), /Only read-only analysis tools may be forged\./);
  assert.equal(result.forge.forgesUsed, 0);
  assert.equal(requests.length, 2, "no request went to the tool writer");
});

test("the completion check reads only the task and the answer, and recomputes the p95 itself", async () => {
  const task = question("search");
  const wrong = await latencyCheck.verify({ task, claimedSolution: "The p95 latency of search is 900 ms." });
  assert.deepEqual([wrong.accept, wrong.refutation], [false, "900 ms is not the p95 of search's samples."]);
  const right = await latencyCheck.verify({ task, claimedSolution: "The p95 latency of search is 140 ms." });
  assert.equal(right.accept, true);
  assert.deepEqual(errorClassesOf([]), {});
  // The world: the 1h window times out on large services, and orders' only once per run.
  const { fetchLatency } = metricsApi();
  await assert.rejects(async () => fetchLatency.execute({ service: "cart", window: "1h" }, {} as never));
  const orders = metricsApi().fetchLatency;
  await assert.rejects(async () => orders.execute({ service: "orders", window: "1h" }, {} as never));
  assert.equal((await orders.execute({ service: "orders", window: "1h" }, {} as never) as number[]).length, 10);
  assert.equal(WRITTEN_TOOL.tests.length, 2);
  assert.deepEqual(WEEK, ["checkout", "search", "media", "payments"]);
});

test("a held-out answer the completion check keeps refusing fails that question; the suite goes on", async () => {
  // A live model can state a wrong p95 on every repair turn. The runtime then throws
  // AdversarialVerificationExhaustedError; the suite must grade that as a failed question.
  const wrong: ModelProvider = {
    id: MODELS.openai,
    supports: ["text"],
    async generate() {
      return { content: "The p95 latency is 5 ms.", usage: { inputTokens: 1, outputTokens: 1 } };
    }
  };
  const dir = mkdtempSync(join(tmpdir(), "held-out-refused-"));
  try {
    const results = await measure(analystSpec(wrong.id), { provider: wrong, dir });
    assert.deepEqual(Object.keys(results), HELD_OUT);
    assert.ok(Object.values(results).every((result) => result.passed === false));

    // The week goes on too: a refused question is recorded with the check's reason, not thrown.
    const week = await runWeek({ provider: wrong, spec: analystSpec(wrong.id), dir, services: ["checkout", "search"], now: () => "2026-09-27T09:00:00.000Z" });
    assert.equal(week.runs.length, 0);
    assert.deepEqual(week.refused.map((r) => r.service), ["checkout", "search"]);
    assert.ok(weekLines(week).includes("[checkout] refused by the check: 5 ms is not the p95 of checkout's samples."));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the same two weeks on the Anthropic wire format print the same comparison", async (t) => {
  const { result } = await twoWeeks(t, MODELS.anthropic);
  assert.deepEqual(compareLines(result), COMPARE);
});

test("show.ts names its parts, and the scripted model plays only the three agents", async () => {
  await assert.rejects(() => show("nope"), /No part nope; the parts are compare, week1, learn/);
  const view = { system: "You are someone else.", messages: [], tools: [], toolResults: [] };
  assert.throws(() => scriptedModel(view as never), /does not play this agent/);
  const forge = new RuntimeToolForge({
    codegen: createIterativeCodegenFromProvider(createProviderFromModel(MODELS.openai), toolWriter("x"))
  });
  assert.equal(forge.forgesUsed, 0);
});

test("OMEGA_LIVE_MODEL picks the vendor, and a missing key fails before any call", () => {
  const provider = liveProvider({ OMEGA_LIVE_MODEL: MODELS.anthropic, ANTHROPIC_API_KEY: "test-key" });
  assert.equal(provider.id, MODELS.anthropic);
  assert.equal(liveProvider({ OMEGA_LIVE_MODEL: MODELS.openai, OPENAI_API_KEY: "test-key" }).id, MODELS.openai);
  assert.throws(() => liveProvider({ OMEGA_LIVE_MODEL: MODELS.groq }), /needs GROQ_API_KEY\./);
  assert.throws(() => liveProvider({}), /Set OMEGA_LIVE_MODEL=<vendor:model>/);
  assert.equal(liveProvider({ OMEGA_LIVE_MODEL: MODELS.google, GEMINI_API_KEY: "test-key" }).id, MODELS.google);
  const azureEndpoint = { AZURE_OPENAI_ENDPOINT: "https://my-resource.openai.azure.com" };
  assert.throws(() => liveProvider({ OMEGA_LIVE_MODEL: "azure:my-gpt-4o", ...azureEndpoint }), /azure:my-gpt-4o needs AZURE_OPENAI_API_KEY\./);
  assert.equal(liveProvider({ OMEGA_LIVE_MODEL: "azure:my-gpt-4o", ...azureEndpoint, AZURE_OPENAI_API_KEY: "test-key" }).id, "azure:my-gpt-4o");
  const local = "openai-compatible:qwen2.5:7b-instruct";
  assert.throws(() => liveProvider({ OMEGA_LIVE_MODEL: local }), /needs OMEGA_LIVE_BASE_URL/);
  assert.equal(liveProvider({ OMEGA_LIVE_MODEL: local, OMEGA_LIVE_BASE_URL: "http://localhost:11434/v1" }).id, local);
});
