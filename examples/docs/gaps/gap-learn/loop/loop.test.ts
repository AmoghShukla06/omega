// The learning loop: the smallest loop promotes; the complex example promotes, refuses a candidate
// that forgets, archives the refusal and skips it next time; and each part does what the page says.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  FileOmegaNegativeLearningStore,
  InMemoryOmegaNegativeLearningStore,
  SelfImprovementLedger,
  attributeRun,
  buildLearningGenealogy,
  createOmegaSelfLearningLoopEchoEvaluator,
  runOmegaSelfLearningReplayGate,
  buildSkillAdapter,
  composeSkillAdapters,
  createSelfImprovementLedger,
  defineSkillAdapterSpec,
  developmentStage,
  proposeRollback,
  runOmegaSelfLearningLoop,
  weakTaskDatasetRowsFromLearningExperiences,
  type OmegaFetchLikeInit,
  type RunOutput
} from "@omega/core";
import { feedWeakTaskOutcomesToLearning } from "@omega/bench";
import { main as bridge } from "./bridge.ts";
import { main as ledgerExample } from "./ledger.ts";
import { main as lineage } from "./lineage.ts";
import { main as negativeOutput } from "./negative-output.ts";
import { main as negative } from "./negative.ts";
import { main as replay } from "./replay.ts";
import { billingHost } from "./billing-host.ts";
import { main as gates } from "./gates.ts";
import { main as offRamps } from "./off-ramps.ts";
import { main as openAiTrainer } from "./openai-trainer.ts";
import { main as selectMode } from "./select-mode.ts";
import { main as skills, trajectory } from "./skills.ts";
import { failedCase, main as smallest } from "./smallest.ts";
import { main as complexOutput } from "./weak-task-to-adaptation-output.ts";
import { main as complex } from "./weak-task-to-adaptation.ts";
import { withRoutedReplay } from "@omega/core/testing";

function captured(t: { mock: { method: (o: object, m: string, f: (...a: unknown[]) => void) => unknown } }) {
  const lines: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => lines.push(args.join(" ")));
  return lines;
}

test("smallest: five failed cases, three trained, two held out, promoted", async (t) => {
  const lines = captured(t);
  const receipt = await smallest();
  assert.deepEqual(lines, [
    "dry run: echo trainer, no model", "gated / promoted, mode memory/prompt/policy",
    "train 3, held out 2",
    "held-out: 2 improved, 0 regressed",
    "trained by omega-echo-trainer/v0",
    "rollback to gpt-4o-mini",
    "improved: shipping held-out pass rate 0.00 -> 1.00 (2 rows) (dry run: echo trainer, no model)",
    "gate: held-out promotion gate pass (regressions 0 <= maxRegressions 0, net +2 >= minNetImprovement 1)",
    "rollback: agent({ ..., model: \"gpt-4o-mini\" }) -> serves base model gpt-4o-mini again " +
      "(prior to candidate gpt-4o-mini:omega-echo-e1b87fba9fb4d14c)"
  ]);
  assert.equal(receipt.decision, "promote");
  assert.match(receipt.candidateModelId ?? "", /^gpt-4o-mini:omega-echo-[0-9a-f]{16}$/);
  assert.equal(receipt.trainerResult?.metadata?.exampleCount, 3, "only the train rows reach the trainer");
  assert.equal(receipt.trainerResult?.metadata?.synthetic, true);
});

test("smallest: the output ends with what improved, the gate that passed and the rollback", async (t) => {
  const lines = captured(t);
  const receipt = await smallest();
  const [improved, gateLine, rollback] = lines.slice(-3);
  // Every value comes from the receipt: the capability, the held-out row count, the gate numbers,
  // the rollback target and the candidate it replaces.
  assert.equal(improved, `improved: ${receipt.readiness.readyCapabilities[0]} held-out pass rate 0.00 -> 1.00 ` +
    `(${receipt.gate?.comparedTasks} rows) (dry run: echo trainer, no model)`);
  assert.equal(gateLine, `gate: held-out promotion gate pass (regressions ${receipt.gate?.regressed.length} ` +
    `<= maxRegressions 0, net +${receipt.gate?.netImprovement} >= minNetImprovement 1)`);
  assert.equal(rollback, `rollback: agent({ ..., model: "${receipt.provenance.rollbackModelId}" }) -> serves base ` +
    `model ${receipt.baseModel} again (prior to candidate ${receipt.candidateModelId})`);
  assert.equal(improved, "improved: shipping held-out pass rate 0.00 -> 1.00 (2 rows) (dry run: echo trainer, no model)");
  assert.equal(gateLine,
    "gate: held-out promotion gate pass (regressions 0 <= maxRegressions 0, net +2 >= minNetImprovement 1)");
  assert.equal(rollback, "rollback: agent({ ..., model: \"gpt-4o-mini\" }) -> serves base model gpt-4o-mini again " +
    "(prior to candidate gpt-4o-mini:omega-echo-e1b87fba9fb4d14c)");
  assert.equal(receipt.gate?.decision, "promote");
  assert.equal(receipt.outcome, "promoted");
  assert.equal(receipt.provenance.rollbackModelId, receipt.baseModel, "the rollback target is the base model");
  for (const line of [improved, gateLine, rollback]) assert.match(line, /^[\x20-\x7e]+$/, "one plain ASCII line");
  process.stdout.write(`${improved}\n${gateLine}\n${rollback}\n`);
});

test("complex: promote, refuse the forgetting candidate at replay, archive it, skip it", async (t) => {
  captured(t);
  const { result, requests, host } = await complexOutput();
  assert.deepEqual(result.lines, [
    "loop 1 (5 weak shipping tasks): promoted, mode memory/prompt/policy, held-out +2/-0",
    "loop 2 (5 weak refund tasks): rejected; held-out +2/-0, replay of 2 old tasks: reject " +
      "(regressed: shipping)",
    "loop 3 (same evidence): skipped-known-bad",
    "negative learning: 1 entry, 1 for the model in service",
    "  genealogy receipt shipping: promote (head)",
    "  genealogy receipt refunds: reject",
    "  genealogy receipt refunds: abort",
    "  genealogy negative-entry refunds: reject (rejected branch)",
    "genealogy: 1 promoted, 2 rejected, 1 skipped, head shipping",
    "retention: 1 learned, 1 regression caught by replay, score 0",
    "ledger: refunds low-metric, stage novice",
    "ledger: shipping stale, stage proficient",
    "still serving the loop 1 model: true"
  ]);
  // Two candidates were trained; loop 3 trained nothing and evaluated nothing.
  assert.equal(host.trainedOn.size, 2);
  assert.equal(result.third.trainerResult, undefined);
  // The eval ran on the base model, then on the loop 1 candidate; both candidates were evaluated.
  const models = new Set(requests.map((r) => r.view.model));
  assert.ok(models.has("gpt-4o-mini"));
  assert.ok(models.has(result.first.candidateModelId!));
  assert.ok(models.has(result.second.candidateModelId!));
  // Loop 2's own gate said promote; the replay gate overrode the outcome, not the decision.
  assert.equal(result.second.decision, "promote");
  assert.equal(result.second.outcome, "rejected");
  // The archived entry copies the decision and the immediate gate's reasons, not the replay's.
  const [entry] = result.entries;
  assert.equal(entry!.gateDecision, "promote");
  assert.ok(entry!.regressionReasons.every((reason) => !reason.includes("replay")));
  assert.equal(entry!.baseModel, result.first.candidateModelId);
  // Retention counts the caught regression as forgetting although the candidate never shipped.
  assert.equal(result.retention.forgettingCount, 1);
  assert.equal(result.retention.retentionScore, 0);
  assert.deepEqual(result.retention.risingCurve.map((c) => c.cumulativeRetained), [1, 0, 0]);
  assert.equal(result.deployed, result.first.candidateModelId);
});

test("select-mode: the cheapest sufficient rung, and the evidence bar that moves it", async (t) => {
  const lines = captured(t);
  const selections = await selectMode();
  assert.deepEqual(lines.slice(0, 5), [
    "missing facts             memory/prompt/policy (bake bar 40)",
    "wrong tool path           tool/workflow/communication (bake bar 40)",
    "reasoning, 12 examples    model-route (bake bar 40)",
    "reasoning, 60 examples    adapter/sparse (bake bar 40)",
    "reasoning, 60, high risk  model-route (bake bar 80)"
  ]);
  assert.match(lines[5]!, /^next step up: escalate to "adapter\/sparse"/);
  assert.ok(selections.every((s) => s.consideredModes.length === 7));
  assert.ok(selections.every((s) => s.rank <= 3), "the selector never picks the heavier rungs");
});

test("gates: one regression rejects by default; maxRegressions: 1 lets the net win through", async (t) => {
  const lines = captured(t);
  const { strict, tolerant } = await gates();
  assert.deepEqual(lines, [
    "reject: 4 holdout tasks compared: 2 improved, 1 regressed, 1 unchanged (net 1); " +
      "1 regressions exceed the 0 allowed (anti-forgetting)",
    "promote: 4 holdout tasks compared: 2 improved, 1 regressed, 1 unchanged (net 1)"
  ]);
  assert.deepEqual(strict.regressed, ["t3"]);
  assert.equal(tolerant.maxRegressions, 1);
});

test("openai trainer: a multipart file upload, then a job; the candidate is the job id until it finishes", async (t) => {
  captured(t);
  const calls: { url: string; init?: OmegaFetchLikeInit }[] = [];
  const reply = (body: unknown, status = 200) => ({
    ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body)
  });
  const fetchLike = async (url: string, init?: OmegaFetchLikeInit) => {
    calls.push({ url, ...(init !== undefined ? { init } : {}) });
    return url.endsWith("/v1/files")
      ? reply({ id: "file-1" })
      : reply({ id: "ftjob-1", status: "validating_files", fine_tuned_model: null });
  };
  const result = await openAiTrainer(fetchLike);
  assert.deepEqual(calls.map((c) => c.url), [
    "https://api.openai.com/v1/files",
    "https://api.openai.com/v1/fine_tuning/jobs"
  ]);
  const upload = calls[0]!.init!.body as FormData;
  assert.ok(upload instanceof FormData, "multipart/form-data, as the Files API takes");
  assert.equal(calls[0]!.init?.headers?.["content-type"], undefined, "fetch writes the multipart boundary");
  assert.equal(upload.get("purpose"), "fine-tune");
  assert.equal((upload.get("file") as File).name, "training.jsonl");
  assert.deepEqual(JSON.parse(calls[1]!.init!.body as string), {
    training_file: "file-1", model: "gpt-4o-mini", suffix: "billing-desk"
  });
  assert.equal(result.candidateModelId, "ftjob-1");
  assert.equal(result.metadata?.status, "pending");
  assert.equal(result.metadata?.providerStatus, "validating_files");

  const failing = async () => reply({ error: "invalid file" }, 400);
  await assert.rejects(openAiTrainer(failing), /file upload failed with status 400/);
});

test("skills: admitted when the held-out example is reproduced; refused and unsigned when not", async (t) => {
  captured(t);
  const admitted = await skills();
  assert.equal(admitted.admission.admitted, true);
  assert.equal(admitted.admission.heldOut?.total, 1, "one of four examples held out");
  assert.equal(admitted.ledger.list().length, 1);
  assert.equal(admitted.composed.activeAdapters.length, 1);

  // The default scorer compares case-insensitively, so a wrong skill must get the text wrong.
  const refused = await skills((_skill, input) => input.replace("-", ""));
  assert.equal(refused.admission.admitted, false);
  assert.match(refused.admission.reason, /^refused: held-out eval/);
  assert.deepEqual(refused.store.load(), []);
  assert.equal(refused.ledger.list().length, 1, "the refusal is recorded too");
  assert.equal(refused.adapter.adapter?.spec.status, "trained", "not promoted when promoteIf is false");
  assert.deepEqual(refused.composed.activeAdapters, [], "only promoted adapters compose");

  const blocked = await buildSkillAdapter({
    spec: defineSkillAdapterSpec("x", "gpt-4o-mini", { method: "lora", targetModules: ["q_proj"] }, "d", "f"),
    dataset: []
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.blockedReason ?? "", /no training data/);
  const other = composeSkillAdapters("another-base", admitted.adapter.adapter ? [admitted.adapter.adapter] : []);
  assert.deepEqual(other.activeAdapters, [], "an adapter for another base model is dropped");
  assert.equal(trajectory.examples.length, 4);
});

test("bridge: a benchmark lesson is review-gated and never becomes a weak-task row", async (t) => {
  const lines = captured(t);
  const { experience, receipt, hit } = await bridge();
  assert.deepEqual(lines.slice(0, 2), ["benchmark: failed, private true", "without a lesson: nothing to learn"]);
  assert.equal(experience?.correction, "Check file permissions before editing a script.");
  assert.deepEqual(weakTaskDatasetRowsFromLearningExperiences(experience ? [experience] : []), [],
    "no failed judge in its metadata, so no weak-task row");
  assert.equal(hit?.record.kind, "procedural");
  assert.equal(hit?.record.metadata?.receiptId, receipt.receiptId);
  assert.equal(receipt.memoryId, "mem_dispatch_route-refunds-to-billing");
  const off = await feedWeakTaskOutcomesToLearning({} as never, {} as never, {} as never);
  assert.deepEqual(off, { fed: false, items: [], declineReason: "disabled" });
  const uncertified = await feedWeakTaskOutcomesToLearning({} as never, {} as never, { integrity: {} } as never, { enabled: true });
  assert.equal(uncertified.declineReason, "uncertified");
});

test("off-ramps: each stops before training and still returns a record; a throwing evaluator rejects", async (t) => {
  const lines = captured(t);
  await offRamps();
  assert.deepEqual(lines, [
    "four rows, five needed    not-ready / not-ready, trained false",
    "holdoutRatio 0.1 of 5     empty-holdout / empty-holdout, trained false",
    "dispatchByAdaptationMode  mode-selected-lightweight / lightweight-mode-selected, trained false"
  ]);
  const experiences = ["a", "b", "c", "d", "e"].map((x) => failedCase(`Q ${x}?`, `a ${x}`));
  await assert.rejects(runOmegaSelfLearningLoop({
    experiences, baseModel: "gpt-4o-mini", holdoutRatio: 0.4,
    policy: { minRowsPerCapability: 5, minTotalRows: 5 },
    deps: { evaluate: () => { throw new Error("eval runner down"); } }
  }), /eval runner down/);
  await assert.rejects(
    runOmegaSelfLearningLoop({ experiences, baseModel: " ", deps: { evaluate: () => ({}) } }),
    /`baseModel` is required/
  );
});

test("negative learning in a file: kept across handles; two open handles keep and see each other's refusals", async (t) => {
  const lines = captured(t);
  await negativeOutput();
  assert.deepEqual(lines, [
    "same evidence, same base  skip true",
    "new evidence              skip false",
    "another base model        skip false",
    "archived: ftjob-refunds-2, replay: shipping regressed"
  ]);
  const dir = mkdtempSync(join(tmpdir(), "neg-"));
  try {
    const file = join(dir, "negative.json");
    const first = new FileOmegaNegativeLearningStore(file);
    const second = new FileOmegaNegativeLearningStore(file);
    await first.list();
    await second.list();
    await first.record({ cohortFingerprint: "c1", baseModel: "m" });
    assert.equal(await second.shouldSkip({ cohortFingerprint: "c1", baseModel: "m" }), true,
      "a read returns the file's current contents, so a handle sees a refusal another handle wrote after its first read");
    await second.record({ cohortFingerprint: "c2", baseModel: "m" });
    assert.equal(await first.shouldSkip({ cohortFingerprint: "c2", baseModel: "m" }), true,
      "and the first handle sees the second handle's refusal");
    const fresh = new FileOmegaNegativeLearningStore(file);
    assert.deepEqual((await fresh.list()).map((entry) => entry.cohortFingerprint), ["c2", "c1"],
      "record re-reads the file under its lock, so both handles' refusals are kept (most recent first)");
    const { entry } = await negative(dir);
    assert.equal(entry?.baseModel, "gpt-4o-mini", "the example runs directly on a directory too");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger stages and regressions; rollback proposals are never applied", () => {
  assert.deepEqual([0.4, 0.7, 0.9, 1].map((m) => developmentStage(m, 1)),
    ["novice", "advanced-beginner", "competent", "proficient"]);
  assert.equal(developmentStage(1, 3), "expert");
  const ledger = createSelfImprovementLedger();
  ledger.record({ component: "tool", target: "lookup", change: "a", metric: "pass", before: 0.2, after: 0.8 });
  ledger.record({ component: "tool", target: "lookup", change: "b", metric: "pass", before: 0.8, after: 0.6 });
  assert.equal(ledger.regressions().length, 1);
  assert.equal(ledger.improvementTargets()[0]?.reason, "regressed");
  assert.equal(ledger.netDelta("lookup"), 0.6 - 0.2);
  assert.equal(createSelfImprovementLedger().record({
    component: "nope" as never, target: "x", change: "", metric: "m", before: Number.NaN, after: 1
  }).component, "code", "fail-soft: an unknown component is filed under code, a bad number as 0");

  const output = { id: "run-1", traceId: "trace-1" } as unknown as RunOutput;
  const attribution = attributeRun({
    output,
    memoryReads: [{ eventId: "e1", memoryBlockId: "mem-9", scope: "agent", retrievalScore: 0.9 }]
  });
  const proposal = proposeRollback({ attribution, targetCandidateId: attribution.candidates[0]!.id });
  assert.equal(proposal.applied, false);
  assert.equal(proposal.op.kind, "restore_memory");
  assert.throws(() => proposeRollback({ attribution, targetCandidateId: "nope" }), /not found/);
});

test("the complex example runs directly on the host too", async (t) => {
  captured(t);
  const host = billingHost();
  const { result } = await withRoutedReplay("openai:gpt-4o-mini", host.responder, () => complex(host.trainer));
  assert.equal(result.third.outcome, "skipped-known-bad");
});

test("replay gate: strict by default, loosened per capability, and an empty set passes", () => {
  const fixtures = ["f1", "f2"].map((fixtureId) => ({
    fixtureId, capability: "shipping", label: fixtureId, kind: "holdout-row" as const, sourceLoopId: "loop-1"
  }));
  const evaluate = (fixture: { fixtureId: string }) => ({ passed: fixture.fixtureId === "f1" });
  assert.equal(runOmegaSelfLearningReplayGate({ replaySet: fixtures, evaluate }).decision, "reject");
  assert.equal(runOmegaSelfLearningReplayGate({ replaySet: fixtures, evaluate, maxRegressionFraction: 0.5 }).decision, "promote");
  const empty = runOmegaSelfLearningReplayGate({ replaySet: [], evaluate });
  assert.deepEqual([empty.decision, empty.immediateGateOnly], ["promote", true]);
});

test("genealogy: a second promotion for a capability supersedes the first", async () => {
  const run = (answers: string[]) => runOmegaSelfLearningLoop({
    experiences: answers.map((a, i) => failedCase(`Question ${i} ${a}?`, a)),
    baseModel: "gpt-4o-mini", holdoutRatio: 0.4, policy: { minRowsPerCapability: 5, minTotalRows: 5 },
    deps: { evaluate: createOmegaSelfLearningLoopEchoEvaluator("gpt-4o-mini") }, at: "2026-09-27T09:00:00.000Z"
  });
  const first = await run(["a", "b", "c", "d", "e"]);
  const second = await run(["f", "g", "h", "i", "j"]);
  const genealogy = buildLearningGenealogy({ receipts: [first, second] });
  assert.deepEqual(genealogy.supersedes.map((edge) => edge.capability), ["shipping"]);
  assert.equal(genealogy.heads.shipping, genealogy.nodes[1]!.nodeId);
  assert.equal(genealogy.nodes[0]!.supersededBy, genealogy.nodes[1]!.nodeId);
});

test("more failure paths: a throwing trainer, a job with no id, unverified work, no target modules", async () => {
  const negative = new InMemoryOmegaNegativeLearningStore();
  await assert.rejects(runOmegaSelfLearningLoop({
    experiences: ["a", "b", "c", "d", "e"].map((x) => failedCase(`Q ${x}?`, x)),
    baseModel: "gpt-4o-mini", holdoutRatio: 0.4, policy: { minRowsPerCapability: 5, minTotalRows: 5 },
    negativeLearningStore: negative,
    deps: {
      evaluate: createOmegaSelfLearningLoopEchoEvaluator("gpt-4o-mini"),
      trainer: { trainerId: "broken", train: async () => { throw new Error("gpu quota"); } }
    }
  }), /gpu quota/);
  assert.deepEqual(await negative.list(), [], "nothing archived");

  const noJobId = async (url: string) => ({
    ok: true, status: 200, text: async () => "", json: async () => (url.endsWith("/v1/files") ? { id: "file-1" } : {})
  });
  await assert.rejects(openAiTrainer(noJobId), /did not include a job id/);

  const { admitSkillFromTrajectory, InMemorySkillArtifactStore, createPromotionLedger, createHmacSkillSigner } =
    await import("@omega/core");
  const refused = await admitSkillFromTrajectory({ ...trajectory, receipts: [] }, {
    ledger: createPromotionLedger(() => "2026-09-27T09:00:00.000Z"), store: new InMemorySkillArtifactStore(),
    signer: createHmacSkillSigner({ key: "k" }), executor: (_s, input) => input.toUpperCase()
  });
  assert.equal(refused.admitted, false);
  assert.match(refused.reason, /unverified or has too few examples/);
  const noTarget = await buildSkillAdapter({
    spec: defineSkillAdapterSpec("x", "gpt-4o-mini", { method: "lora", targetModules: [] }, "d", "f"),
    dataset: [1]
  });
  assert.match(noTarget.blockedReason ?? "", /no target modules/);
});

test("the ledger round-trips through JSON", () => {
  const ledger = createSelfImprovementLedger({ clock: () => "2026-09-27T09:00:00.000Z" });
  ledger.record({ component: "skill", target: "ids", change: "admitted", metric: "held-out", before: 0, after: 1 });
  const restored = SelfImprovementLedger.fromJSON(JSON.parse(JSON.stringify(ledger.toJSON())));
  assert.deepEqual(restored.history(), ledger.history());
  assert.equal(restored.trajectory("ids")[0]?.value, 1);
});

test("replay: the set holds held-out rows and a regression suite; one forgotten task refuses", async (t) => {
  const lines = captured(t);
  const { replaySet, strict, tolerant } = await replay();
  assert.deepEqual(lines, [
    "holdout-row shipping: How fast is standard shipping?",
    "holdout-row shipping: Do you ship abroad?",
    "regression-suite refunds: Refunds within 30 days",
    "strict: reject (regressed: shipping)",
    "maxRegressionFraction 0.5: promote"
  ]);
  assert.ok(replaySet.every((fixture) => fixture.sourceLoopId === "loop-1"));
  assert.match(replaySet[2]!.fixtureId, /^replay-loop-1-refund-window$/);
  assert.deepEqual(strict.competencyResults.map((c) => [c.capability, c.passed, c.failedCount]).sort(),
    [["refunds", true, 0], ["shipping", false, 1]]);
  assert.equal(tolerant.regressedCapabilities.length, 0);
});

test("lineage: the later promotion supersedes the earlier; retention counts one competency", async (t) => {
  const lines = captured(t);
  const { first, second, genealogy } = await lineage();
  assert.deepEqual(lines, [
    "2026-09-20 shipping promote, superseded by 2026-09-27",
    "2026-09-27 shipping promote, head, supersedes 2026-09-20",
    "retention: 1 learned, 0 forgotten, score 1"
  ]);
  assert.equal(second.baseModel, first.candidateModelId, "week 2 trained on top of week 1");
  assert.equal(genealogy.nodes[1]!.rollbackRef, first.candidateModelId);
});

test("ledger: summary, trend, regression, next targets, and a JSON round trip", async (t) => {
  const lines = captured(t);
  const { ledger, restored } = await ledgerExample();
  assert.deepEqual(lines, [
    "tool: 2 changes, net 0.35",
    "skill: 2 changes, net 0.20",
    "lookup_order: 0.91 -> 0.97",
    "regressed: refund_policy 0.9 -> 0.7",
    "next: refund_policy (regressed, 0.7, advanced-beginner)",
    "next: lookup_order (stale, 0.97, proficient)",
    "after restore: 4 entries"
  ]);
  assert.deepEqual(restored.regressions(), ledger.regressions());
});

test("agentSpecSelfImprovement: a spec change from the run's trace, gated on the same held-out rows", async () => {
  const at = "2026-09-27T09:00:00.000Z";
  const traceEvents = [1, 2].map((n) => ({
    id: `e${n}`, traceId: "trace-1", runId: "run-1", kind: "tool.finished" as const, timestamp: at,
    data: { name: "search_kb", ok: false }
  }));
  const currentSpec = {
    id: "billing-desk", name: "Billing desk", instructions: "Answer billing questions.",
    model: "openai:gpt-4o-mini", tools: ["search_kb"]
  };
  const criteria = { toolFailureThreshold: 2, fallbackTools: { search_kb: "lookup_invoice" } };
  const experiences = ["a", "b", "c", "d", "e"].map((x) => failedCase(`Question ${x}?`, `answer ${x}`));
  const run = (echoEval?: string) => runOmegaSelfLearningLoop({
    experiences, baseModel: "gpt-4o-mini", holdoutRatio: 0.4, at,
    policy: { minRowsPerCapability: 5, minTotalRows: 5 },
    rowOptions: { createdAt: at, ...(echoEval !== undefined ? { metadata: { echoEval } } : {}) },
    deps: { evaluate: createOmegaSelfLearningLoopEchoEvaluator("gpt-4o-mini") },
    agentSpecSelfImprovement: { currentSpec, traceEvents, criteria }
  });
  const promoted = await run();
  assert.equal(promoted.outcome, "promoted");
  assert.deepEqual(promoted.agentSpecSelfImprovement?.signals, { toolFailures: { search_kb: 2 } });
  assert.equal(promoted.agentSpecSelfImprovement?.outcome.applied?.decision, "promote");
  assert.deepEqual(promoted.improvedAgentSpec?.tools, ["search_kb", "lookup_invoice"]);
  assert.deepEqual(currentSpec.tools, ["search_kb"], "the spec you passed is not changed");

  // The held-out rows do not improve: the loop and the spec change are both refused.
  const refused = await run("unfixed");
  assert.equal(refused.outcome, "rejected");
  assert.equal(refused.agentSpecSelfImprovement?.outcome.applied?.decision, "reject");
  assert.equal(refused.improvedAgentSpec, undefined);
});
