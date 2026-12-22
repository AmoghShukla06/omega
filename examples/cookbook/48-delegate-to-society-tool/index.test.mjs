// Keyless test for cookbook 48. Run: node --test examples/cookbook/48-delegate-to-society-tool/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createDelegateSocietyTool } from "@omega/core";
import { scriptedModel, withCallBudget } from "@omega/core/testing";
import { CATALOG, createSocietyTool, createWorker, LANE_ANSWERS, laneTurn, leadTurns, PROPOSALS, runAdmissionDrill, runLead } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const MERGED = `${LANE_ANSWERS.prices}\n---\n${LANE_ANSWERS.limits}`;
const systemOf = (request) => request.messages.find((message) => message.role === "system").content;

test("the lead delegates once; one member per lane runs, and the lead answers from the merged artifact", async () => {
  const worker = createWorker();
  const lead = scriptedModel({ id: "scripted-lead", turns: leadTurns() });
  const result = await runLead({ tool: createSocietyTool({ worker }), lead });

  // The lead was offered the tool, called it with a task, and got one tool result back.
  assert.equal(lead.calls, 2);
  const offered = lead.requests[0].tools.find((schema) => schema.name === "delegate_to_society");
  assert.deepEqual(offered.inputSchema.required, ["task"]);
  assert.deepEqual(Object.keys(offered.inputSchema.properties), ["task", "depth", "roles", "maxAgents", "children"]);
  assert.equal(result.toolResults.length, 1);
  const [delegation] = result.toolResults;
  assert.equal(delegation.name, "delegate_to_society");
  assert.equal(delegation.ok, true);

  // What the tool returned.
  const output = delegation.content;
  assert.equal(output.ok, true);
  assert.equal(output.executionSucceeded, true);
  assert.equal(output.mergedArtifact, MERGED);
  assert.deepEqual(output.completedMemberResults.map((member) => [member.subtaskId, member.status]), [
    ["prices", "succeeded"],
    ["limits", "succeeded"]
  ]);
  assert.equal(output.completedMemberCount, 2);
  assert.deepEqual([output.totalNodes, output.maxDepthReached, output.subSocietyCount, output.terminationReason], [1, 0, 0, "succeeded"]);
  assert.equal(output.resultMeta.kind, "society_trace");
  assert.equal(output.events, undefined);

  // Two member calls, one per lane, each a text-only run with no tools.
  assert.equal(worker.calls, 2);
  assert.deepEqual(worker.requests.map((request) => /Complete subtask (\S+):/.exec(systemOf(request))[1]), ["prices", "limits"]);
  assert.deepEqual(worker.requests.map((request) => request.tools.length), [0, 0]);

  // The lead's second call was shown the tool result, and the answer is built from it.
  const shown = JSON.parse(lead.requests[1].messages.find((message) => message.role === "tool").content);
  assert.equal(shown.mergedArtifact, MERGED);
  assert.equal(result.content, `From 2 specialists:\n${MERGED}`);
});

test("each member is given the plan catalog in its prompt, so a live model answers from it", async () => {
  // Members run with no tools: their system prompt is all they know about the product. Without the
  // catalog a live model invents tiers and prices; the prompt keeps only the first 200 characters of
  // the objective, so every catalog fact must survive that cut.
  const worker = createWorker();
  await runLead({ tool: createSocietyTool({ worker }) });
  assert.equal(worker.calls, 2);
  const facts = ["Starter $10/month", "Team $25/month", "Business $60/month", "3 seats", "20 seats", "unlimited seats"];
  for (const request of worker.requests) {
    const system = systemOf(request);
    assert.ok(system.includes(`${CATALOG}.`), `catalog missing or cut from: ${system}`);
    for (const fact of facts) assert.ok(system.includes(fact), `${fact} missing from: ${system}`);
  }
  // The scripted answers say only what the catalog says.
  for (const fact of ["$10/month", "$25/month", "$60/month"]) assert.ok(LANE_ANSWERS.prices.includes(fact) && CATALOG.includes(fact));
  for (const [tier, seats] of [["Starter", "3"], ["Team", "20"], ["Business", "unlimited"]]) {
    assert.ok(LANE_ANSWERS.limits.includes(`${tier} ${seats} seats`));
    assert.match(CATALOG, new RegExp(`${tier} \\$\\d+/month, ${seats} seats`));
  }
});

test("a failed member fails the delegation, and the runtime prefixes the lead's answer with a notice", async () => {
  const worker = scriptedModel({ id: "scripted-members", turns: [laneTurn, () => new Error("429 rate limited")] });
  const result = await runLead({ tool: createSocietyTool({ worker }) });
  const [delegation] = result.toolResults;

  // The tool call itself succeeded; the delegation it ran did not.
  assert.equal(delegation.ok, true);
  assert.equal(delegation.content.ok, false);
  assert.equal(delegation.content.executionSucceeded, false);
  assert.equal(delegation.content.terminationReason, "failed");
  assert.match(delegation.content.answerConstraint, /This delegation did NOT succeed/);
  // The message names the failed lane and its error, not unverified criteria.
  assert.match(delegation.content.answerConstraint, /1 member lane failed: limits \(429 rate limited\)/);
  assert.doesNotMatch(delegation.content.answerConstraint, /criterion/);
  // The finished lane's artifact is still returned.
  assert.equal(delegation.content.mergedArtifact, LANE_ANSWERS.prices);
  // The failed lane is listed as failed, with its error, and is not counted as a completed member.
  assert.deepEqual(delegation.content.completedMemberResults.map((member) => [member.subtaskId, member.status, member.error]), [
    ["prices", "succeeded", undefined],
    ["limits", "failed", "429 rate limited"]
  ]);
  assert.equal(delegation.content.completedMemberCount, 1);
  assert.match(delegation.content.summary, /Completed 1 member result\(s\); 1 member lane\(s\) failed\./);

  assert.match(result.content, /^_Verification notice — derived by the Omega runtime from this run's own receipts/);
  assert.match(result.content, /\n\nThe research did not finish \(failed\)\.$/);
});

test("the tool validates its input and its own options", async () => {
  const tool = createSocietyTool({ worker: scriptedModel({ id: "unused", turns: ["unused"] }) });
  assert.deepEqual(await tool.execute({ task: "   " }), {
    ok: false,
    message: "delegate_to_society: 'task' is required and must be a non-empty string"
  });
  const worker = scriptedModel({ id: "unused", turns: ["unused"] });
  assert.throws(() => createDelegateSocietyTool({ workerProvider: worker, defaultDepth: 4 }), /defaultDepth must be an integer from 0 to 3/);
  assert.throws(() => createDelegateSocietyTool({ workerProvider: worker, maxConcurrentSubtasks: 0 }), /maxConcurrentSubtasks must be a whole number of at least 1/);
  assert.doesNotThrow(() => createDelegateSocietyTool({ workerProvider: worker, maxConcurrentSubtasks: 33 }));
});

test("an out-of-range depth is refused by the input schema in an agent loop, and only clamped when execute() is called directly", async () => {
  // Through runAgent, the tool registry checks the arguments against the tool's input schema first.
  const worker = scriptedModel({ id: "scripted-members", turns: [laneTurn, laneTurn] });
  const lead = scriptedModel({
    id: "scripted-lead",
    turns: [{ content: "", toolCalls: [{ id: "deep", name: "delegate_to_society", arguments: { task: "Compare plan tiers", depth: 5 } }] }, { content: "ok" }]
  });
  const result = await runLead({ tool: createSocietyTool({ worker }), lead });
  assert.deepEqual(result.toolResults.map((item) => [item.ok, item.error]), [
    [false, "Invalid input for delegate_to_society: input.depth must be <= 3. Fix the arguments and call the tool again."]
  ]);
  assert.equal(worker.calls, 0, "nothing ran");

  // Called directly, the tool clamps depth to 3 and runs.
  const direct = await createSocietyTool({ worker: scriptedModel({ id: "scripted-members", turns: [laneTurn, laneTurn] }) }).execute({ task: "Compare plan tiers", depth: 5 });
  assert.equal(direct.ok, true);
  assert.equal(direct.executionSucceeded, true);
});

test("fan-out admission: only a well-formed proposal of 2-8 lanes runs, and only once per tool", async () => {
  const { result, worker, lead } = await runAdmissionDrill();

  assert.equal(lead.calls, PROPOSALS.length + 1);
  assert.equal(result.toolResults.length, PROPOSALS.length);
  const [single, badRole, prose, admitted, second] = result.toolResults;

  // One lane: not an error. Control returns to the lead, and nothing runs.
  assert.equal(single.ok, true);
  assert.deepEqual([single.content.ok, single.content.executionSucceeded, single.content.control], [true, false, "return_to_root"]);
  assert.deepEqual([single.content.admission.decision, single.content.admission.reason], ["single", "insufficient-children"]);

  // A role outside the specialist set never reaches admission: the tool's input schema refuses it.
  assert.equal(badRole.ok, false);
  assert.match(badRole.error, /^Invalid input for delegate_to_society: input\.children\.0\.role must be one of "explore", "implement", "test", "fix", "package", "review"\./);

  // A success criterion with no quoted exact text is refused by admission.
  assert.equal(prose.ok, true);
  assert.deepEqual([prose.content.ok, prose.content.admission.decision, prose.content.admission.reason], [false, "rejected", "uncheckable-criterion"]);
  assert.match(prose.content.message, /must use the word "exactly" and quote each string/);

  // Two valid lanes: admitted, run in parallel, merged.
  assert.deepEqual([admitted.content.ok, admitted.content.executionSucceeded], [true, true]);
  const receipt = admitted.content.admission;
  assert.deepEqual([receipt.decision, receipt.reason, receipt.parallel, receipt.concurrency], ["fan_out", "accepted", true, 2]);
  assert.deepEqual(receipt.admittedChildIds, ["pricing", "limits"]);
  assert.deepEqual(receipt.executedChildIds, ["pricing", "limits"]);
  assert.equal(admitted.content.mergedArtifact, "pricing.md: Starter $10/month\n---\nlimits.md: Starter 3 seats");

  // One delegation per tool instance.
  assert.deepEqual([second.content.ok, second.content.admission.decision, second.content.admission.reason], [false, "rejected", "delegation-limit"]);

  // Only the admitted lanes ran, each told its scope and that it is read-only.
  assert.equal(worker.calls, 2);
  for (const [index, id] of ["pricing", "limits"].entries()) {
    const system = systemOf(worker.requests[index]);
    assert.match(system, new RegExp(`Complete subtask ${id}: Read the ${id} page\\nAuthorized scope: docs/${id}\\.md\\.`));
    assert.match(system, /Read-only lane: this member holds no mutating tool/);
  }
});

test("live-mode wiring: members behind the live call budget (withCallBudget) run the delegation in two calls", async () => {
  // In live mode createWorker() returns withCallBudget(<Vertex provider>, { maxCalls: 2 }). This wraps the
  // scripted members the same way, so the tool is shown to work with that object, with no model call.
  delete process.env.OMEGA_LIVE_SPEND_LOG;
  const worker = withCallBudget(scriptedModel({ id: "scripted-members", turns: [laneTurn, laneTurn] }), { maxCalls: 2 });
  const result = await runLead({ tool: createSocietyTool({ worker }) });
  const output = result.toolResults[0].content;

  assert.equal(worker.calls, 2);
  assert.equal(output.executionSucceeded, true);
  assert.equal(output.mergedArtifact, MERGED);
  assert.equal(result.content, `From 2 specialists:\n${MERGED}`);
});

test("node examples/cookbook/48-delegate-to-society-tool/index.mjs prints the delegation and the admission drill", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^delegate_to_society: executionSucceeded=true members=2 nodes=1$/m);
  assert.match(run.stdout, /^answer: From 2 specialists:\nPRICES: .*\n---\nLIMITS: .*$/m);
  assert.match(run.stdout, /^ {2}one lane: single \(insufficient-children\); control returns to the lead; nothing ran$/m);
  assert.match(run.stdout, /^ {2}a role outside the specialist set: refused by the input schema: /m);
  assert.match(run.stdout, /^ {2}a criterion with no quoted text: rejected \(uncheckable-criterion\)/m);
  assert.match(run.stdout, /^ {2}two valid lanes: admitted \(accepted\); ran pricing, limits; executionSucceeded=true$/m);
  assert.match(run.stdout, /^ {2}a second delegation: rejected \(delegation-limit\)/m);
});

// Runs `body` in a child node process that has imported this recipe as `recipe` and scriptedModel, so a
// test sees the exit code the script itself would end with. Keyless: the live switches are removed.
function runScript(body) {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  delete env.OMEGA_LIVE_MODEL;
  const script = [
    `import * as recipe from ${JSON.stringify(new URL("./index.mjs", import.meta.url).href)};`,
    `import { scriptedModel } from ${JSON.stringify(import.meta.resolve("@omega/core/testing"))};`,
    body
  ].join("\n");
  return spawnSync(process.execPath, ["--input-type=module", "--eval", script], { env, encoding: "utf8" });
}

test("the script exits 1 when the delegation fails, and prints why on stderr", () => {
  const run = runScript(`await recipe.main({ worker: scriptedModel({ id: "scripted-members", turns: [recipe.laneTurn, () => new Error("429 rate limited")] }) });`);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /^delegate_to_society: executionSucceeded=false members=1 nodes=1$/m);
  assert.match(run.stderr, /^delegation failed: .*1 member lane failed: limits \(429 rate limited\)/m);
});
