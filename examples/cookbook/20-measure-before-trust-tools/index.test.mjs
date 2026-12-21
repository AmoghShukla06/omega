// Keyless test for cookbook 20. Run: node --test examples/cookbook/20-measure-before-trust-tools/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { defineHarness } from "@omega/core";
import { readJsonLines, tempDir } from "../_shared/fixtures.mjs";
import { scriptedModel } from "@omega/core/testing";
import {
  SKILL_KEY_ENV,
  WORD_COUNT_PROBES,
  WORD_COUNT_SOURCE,
  admitSignedSkill,
  askWordStats,
  defineWordCounters,
  graduate,
  runMeasureBeforeTrust
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;
process.env[SKILL_KEY_ENV] = "test-signing-key";

const report = await runMeasureBeforeTrust();

test("the working counter is refused before admission, then promoted on a measured gain", () => {
  assert.equal(report.calledBeforeAdmit, "tool_not_admitted");

  const { admitted } = report;
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.decision.decision, "promote");
  assert.deepEqual(admitted.delta.newlyReached, ["counts-five-words", "collapses-extra-spaces"]);
  assert.equal(admitted.delta.dReachable, 2);
  assert.deepEqual(admitted.delta.regressed, []);

  // The receipt carries one check per probe (unreached without the tool, reached with it) and a delta check.
  const checks = Object.fromEntries(admitted.receipt.checks.map((check) => [check.id, check]));
  assert.equal(checks["probe:counts-five-words"].status, "passed");
  assert.equal(checks["probe:counts-five-words"].metadata.baselineReached, false);
  assert.equal(checks["probe:counts-five-words"].metadata.withToolReached, true);
  assert.equal(checks["empowerment-delta"].status, "passed");
  assert.equal(admitted.receipt.verifier.id, "omega-empowerment-probes");
});

test("the buggy counter is refused for no gain, and only the promote is persisted", () => {
  const { refused } = report;
  assert.equal(refused.admitted, false);
  assert.equal(refused.decision.decision, "reject");
  assert.match(refused.reason, /codes=\[failed_receipt\]/);
  assert.equal(refused.delta.dReachable, 0);
  assert.deepEqual(
    refused.receipt.checks.map((check) => [check.id, check.status]),
    [["probe:counts-five-words", "warning"], ["probe:collapses-extra-spaces", "warning"], ["empowerment-delta", "failed"]]
  );
  assert.match(refused.receipt.checks.at(-1).summary, /^no capability gain/);

  // Both decisions are in the on-disk ledger, hash-chained in order.
  const entries = readJsonLines(join(report.rootDir, "promotion", "decisions.jsonl"));
  assert.deepEqual(
    entries.map((entry) => [entry.seq, entry.decision.subject.id, entry.decision.decision]),
    [[0, "word_count", "promote"], [1, "word_count_v0", "reject"]]
  );
  assert.equal(entries[1].prevHash, entries[0].hash);
  assert.deepEqual(report.ledger, { size: 2, chain: { valid: true, checkedEntries: 2, legacyPrefix: 0 } });

  // The forged-tool store holds the promoted tool's measured source, and nothing for the refused one.
  const stored = JSON.parse(readFileSync(join(report.rootDir, "forged-tools", "word-stats.json"), "utf8"));
  assert.deepEqual(stored.map((record) => record.name), ["word_count"]);
  assert.equal(stored[0].code, WORD_COUNT_SOURCE);
});

test("admission promotes on any regression-free gain: passing one of two probes is enough", async () => {
  const harness = await defineHarness({ name: "partial", rootDir: tempDir("omega-cookbook-20-partial-"), sandbox: "local" }).start();
  try {
    // Splits on single spaces, so "  two   words " counts 4: it passes counts-five-words only.
    const partial = harness.defineTool({
      name: "word_count_partial",
      description: "Count the words in a text.",
      source: 'const t = (process.argv[2] ?? "").trim(); process.stdout.write(String(t === "" ? 0 : t.split(" ").length));',
      probes: WORD_COUNT_PROBES
    });
    const admission = await partial.admit();
    assert.equal(admission.admitted, true);
    assert.deepEqual(admission.delta.newlyReached, ["counts-five-words"]);
    assert.equal(admission.receipt.checks.find((check) => check.id === "probe:collapses-extra-spaces").status, "warning");
  } finally {
    await harness.stop();
  }
});

test("a draft tool is callable but can never be admitted or granted", () => {
  assert.deepEqual(report.draft, { call: { words: 3 }, admitted: false, admit: "tool_not_admitted" });
});

test("graduation names only admitted grants; the refused tool cannot be granted", () => {
  const { spec } = report;
  assert.equal(spec.id, "word-stats");
  assert.equal(spec.accountId, "acct-demo");
  assert.deepEqual(spec.allowedTools, ["word_count"]);
  assert.deepEqual(spec.allowedSkills, ["word-stats"]);
  assert.equal(spec.memoryScope.id, "agent:word-stats");
  assert.equal(spec.approvalPolicy.riskyActions, "require_approval");
  assert.deepEqual(spec.sandboxPolicy, { kind: "local", envPassthrough: [] });
  assert.equal(report.buggyGrant, "tool_not_admitted");
  assert.equal(report.skillAdmission.admitted, true);
  assert.equal(report.skillAdmission.reason, "admitted: signature verified");
});

test("the agent calls the admitted tool and answers from its result", () => {
  const { answer } = report;
  assert.equal(answer.toolResults.length, 1);
  assert.equal(answer.toolResults[0].name, "word_count");
  assert.equal(answer.toolResults[0].ok, true);
  assert.deepEqual(answer.toolResults[0].content, { words: 5 });
  assert.equal(answer.content, "That sentence has 5 words.");
});

test("a skill with no signing key is refused, and graduation refuses it as a grant", async () => {
  const harness = await defineHarness({ name: "no-key", rootDir: tempDir("omega-cookbook-20-nokey-"), sandbox: "local" }).start();
  const saved = process.env[SKILL_KEY_ENV];
  delete process.env[SKILL_KEY_ENV];
  try {
    const { skill, admission } = await admitSignedSkill(harness);
    assert.equal(admission.admitted, false);
    assert.equal(admission.reason, `refused: signature required but no key in env[${SKILL_KEY_ENV}] (unsigned artifact, blocked)`);
    assert.equal(skill.verified, false);
    assert.throws(() => graduate(harness, { toolGrants: [], skillGrants: [skill] }), { code: "skill_not_admitted" });
  } finally {
    process.env[SKILL_KEY_ENV] = saved;
    await harness.stop();
  }
});

test("a skill with no signature configured is admitted, and its reason says no signature was required", async () => {
  // The reason names the gate that ran: nothing was signed or checked on the unsigned path, so it does not
  // claim a verification. The signed skill in the recipe reads "admitted: signature verified".
  const harness = await defineHarness({ name: "unsigned", rootDir: tempDir("omega-cookbook-20-unsigned-"), sandbox: "local" }).start();
  try {
    const skill = harness.defineSkill({ manifest: { name: "unsigned-skill", version: "1.0.0", description: "no signature" } });
    const admission = await skill.admit();
    assert.equal(admission.admitted, true);
    assert.deepEqual(admission.verification, { ok: true });
    assert.equal(admission.reason, "admitted: no signature required");
  } finally {
    await harness.stop();
  }
});

test("an unadmitted tool handed to an agent still refuses inside the run", async () => {
  const harness = await defineHarness({ name: "unadmitted", rootDir: tempDir("omega-cookbook-20-unadmitted-"), sandbox: "local" }).start();
  try {
    const { buggy } = defineWordCounters(harness, tempDir("omega-cookbook-20-tools-"));
    const model = scriptedModel({
      id: "scripted-unadmitted",
      turns: [
        { content: "", toolCalls: [{ id: "c1", name: "word_count_v0", arguments: { text: "a b c" } }] },
        "I could not count the words."
      ]
    });
    const result = await askWordStats({ handle: buggy, model });
    assert.equal(result.toolResults[0].ok, false);
    assert.equal(result.toolResults[0].error, 'Tool "word_count_v0" must be admitted before it can be called.');
    const shown = model.requests[1].messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
    assert.deepEqual(shown, [{ ok: false, error: 'Tool "word_count_v0" must be admitted before it can be called.' }]);
  } finally {
    await harness.stop();
  }
});

test("a restarted harness keeps the ledger and the admission of an unchanged tool", async () => {
  const rootDir = tempDir("omega-cookbook-20-restart-");
  const first = await defineHarness({ name: "restart", rootDir, sandbox: "local" }).start();
  const firstTools = defineWordCounters(first, tempDir("omega-cookbook-20-tools-"));
  assert.equal((await firstTools.wordCount.admit()).admitted, true);
  await first.stop();

  const second = await defineHarness({ name: "restart", rootDir, sandbox: "local" }).start();
  try {
    assert.equal(second.os.promotion.ledger.size(), 1);
    const { wordCount } = defineWordCounters(second, tempDir("omega-cookbook-20-tools-"));
    assert.equal(wordCount.admitted, true);
    assert.deepEqual(await wordCount.call({ text: "a b" }), { words: 2 });
    // admit() on a restored admission is idempotent: no second decision is appended.
    assert.equal((await wordCount.admit()).admitted, true);
    assert.equal(second.os.promotion.ledger.size(), 1);
  } finally {
    await second.stop();
  }
});

test("node examples/cookbook/20-measure-before-trust-tools/index.mjs prints the measured decisions", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  delete env[SKILL_KEY_ENV];
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^measure  word_count call before admit=tool_not_admitted; admit -> promote, gained \["counts-five-words","collapses-extra-spaces"\]$/m);
  assert.match(run.stdout, /^measure  word_count_v0 admit -> reject: no capability gain \(empowerment delta <= 0\) - tool theater$/m);
  assert.match(run.stdout, /^ledger   2 decisions in promotion\/decisions\.jsonl, chain valid=true$/m);
  assert.match(run.stdout, /^graduate spec "word-stats" allowedTools=\["word_count"\] allowedSkills=\["word-stats"\]; word_count_v0\.toGrant\(\) -> tool_not_admitted$/m);
  assert.match(run.stdout, /^agent    That sentence has 5 words\.$/m);
});
