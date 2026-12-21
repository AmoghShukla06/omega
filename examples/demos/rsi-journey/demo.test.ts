// Tests for the self-improvement journey. Needs a built CLI (pnpm --filter "@omega/cli..." build).
//
// 1. Keyless, always: the whole journey runs --live against the local stub (stub-model.ts, a scripted
//    server, not a model) into a temporary fixture, then --replay serves that fixture; both pass every
//    step and print the same lines. The stub's output is never written into the repository. It runs
//    twice: as the stub answers by default, and varied (extra lookups, another valid order, a policy
//    answer worded another way, a forged tool written another way, one transient HTTP 503), because
//    each step checks the product's outcome, not one model's exact choices.
// 2. The captured live run: --replay of fixtures/live-run.json checks every step's outcome. Skipped while
//    no live run has been captured; OMEGA_DEMO_RSI_JOURNEY_REQUIRE_FIXTURE=1 turns a missing fixture into
//    a failure (record.sh sets it) and OMEGA_DEMO_RSI_JOURNEY_FIXTURE=<path> replays another fixture.
//
//   node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/demos/rsi-journey/demo.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runInNewContext } from "node:vm";
import {
  FIXTURE, LIMITS, NEXT_STEPS, PROGRESS_AFTER_MS, PROGRESS_EVERY_MS, PROGRESS_NON_TTY_EVERY_MS, RESULT_HOLD_MS, RULE, STEPS, WIDTH,
  createProgressReporter, progressKey, progressLine, progressSignature, runDemo, wrap, type DemoResult
} from "./demo.ts";
import { scrubPaths, shown } from "./paths.ts";
import { OMEGA_BIN } from "./journey.ts";
import { fixtureRefusedDomains } from "./fixture-domains.ts";
import { proposeAgentSpecModification } from "@omega/core";
import { ALL_CASES, BASE_TOOLS, FAQ_CACHE, FIT, HELD_OUT, KB_ERROR, baselineSpec } from "./agent.ts";
import { stripReply, type Fixture } from "./relay.ts";
import { DIFF_LINES, GENERATE, OPTIMIZE_CAPTION } from "./step3-optimize.ts";
import * as step3 from "./step3-optimize.ts";
import { dayLate } from "./step4-forge.ts";
import { decisionPhrase, gateVerdict } from "./step5-living.ts";
import { CLOSED_ACCOUNT_RULE } from "./step5-cases.ts";
import { PROPOSER_PREFIX, proposeInstructions, readProposerPrompt, ruleLine } from "./stub/step3.ts";
import { TOOL_CALL_ID, startStubModel, streamed, stubReply, type StubOptions } from "./stub-model.ts";

const scratch = mkdtempSync(join(tmpdir(), "omega-rsi-journey-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** Every outcome a journey run must show, from its step reports and its printed lines. */
function assertJourney(run: DemoResult): void {
  assert.equal(run.reports.length, STEPS.length, `all 5 steps ran: ${run.reports.map((r) => r.result).join(" | ")}`);
  for (const [index, report] of run.reports.entries()) {
    assert.ok(report.ok, `step ${index + 1} passed: ${report.result} ${JSON.stringify(report.checks)}`);
    for (const [name, value] of Object.entries(report.checks)) assert.equal(value, true, `step ${index + 1} check ${name}`);
  }
  assert.ok(run.ok);
  // Each step opens with its caption and ends with one result line.
  for (const [index, step] of STEPS.entries()) {
    const at = run.said.indexOf(step.caption);
    assert.ok(at >= 0, `caption of step ${index + 1}`);
    assert.ok(run.said.slice(at).some((line) => line.startsWith(`RESULT of step ${index + 1}: `)), `result line of step ${index + 1}`);
  }
  // Every printed line fits the 140-column recording, and is wrapped at a word boundary (WIDTH) unless a
  // single word is longer; the wrapped lines put back together are the lines as said.
  for (const line of run.lines) {
    assert.ok(line.length <= 140, `line over 140 columns (${line.length}): ${line}`);
    assert.ok(line.length <= WIDTH || !line.trim().includes(" "), `line over ${WIDTH} columns with a space in it: ${line}`);
  }
  assert.deepEqual(run.said.flatMap((line) => wrap(line)), run.lines);
  // W1b: the summary says what the RESULT lines say; W1c: no line names an absolute machine path.
  assertSummaryAgrees(run);
  assertNoMachinePaths(run.lines);
  // Step 1 ends with what comes next.
  assert.ok(run.said.includes("next: in step 2 the same search_kb failure, seen on the fit cases, gets a fallback tool"));
  // The held-out score goes up step by step, from the baseline to the last step that measures it.
  const scores = run.state.scores.map((s) => Number(s.score.split("/")[0]));
  assert.ok(scores.length >= 4, `held-out scores recorded: ${JSON.stringify(run.state.scores)}`);
  for (let i = 1; i < scores.length; i++) assert.ok(scores[i]! >= scores[i - 1]!, `held-out score never drops: ${JSON.stringify(run.state.scores)}`);
  assert.ok(scores.at(-1)! > scores[0]!, "the journey improved the held-out score");
  // The gates: each improvement passed its gate, and the deliberate regressions were refused.
  const gates = run.state.gates;
  assert.ok(gates.some((g) => g.step === 2 && g.decision === "passed"), "step 2 held-out gate promoted");
  // Step 3 either adopted the version that cleared the bar or kept the current one; both are the product's outcome.
  assert.ok(gates.some((g) => g.step === 3), "step 3 bar decided");
  assert.ok(gates.some((g) => g.step === 4 && g.decision === "passed"), "step 4 forge tests passed");
  assert.ok(gates.some((g) => g.step === 4 && g.decision === "refused"), "step 4 broken draft refused");
  assert.ok(gates.some((g) => g.step === 5 && g.decision === "passed"), "step 5 candidate promoted");
  assert.ok(gates.some((g) => g.step === 5 && g.decision === "refused"), "step 5 regressing candidate refused");
  assert.ok(gates.some((g) => g.step === 5 && g.gate === "promotion gate, deliberately regressing candidate" && g.decision === "refused"), "step 5 deliberately regressing candidate refused");
  // Step 5's deliberately regressing candidate: captioned as such, the cases it would lose named, and why v1 keeps serving.
  const deliberate = run.reports[4]!.data["deliberateRegression"] as { stage: string; lost: string[]; servingAfter: string; phrase: string };
  assert.equal(deliberate.stage, "anti-forgetting");
  // It loses closed-account cases (a live model may also miss another case on its own replay).
  assert.ok(deliberate.lost.some((id) => id.startsWith("h-closed-")), `lost: ${deliberate.lost.join(", ")}`);
  assert.equal(deliberate.phrase, `refused: loses ${deliberate.lost.length} question${deliberate.lost.length === 1 ? "" : "s"} v1 passes`);
  // P1: one name for what omega learning makes, the product's own ("learning artifacts"); no "records".
  assert.ok(run.said.some((line) => /^ {2}aside: omega learning also turned the failure into \d+ learning artifacts? \(/.test(line)), "step 2 aside names learning artifacts");
  assert.ok(run.said.some((line) => /comes from the spec change, the added search_faq_cache, not from the learning artifacts$/.test(line)));
  assert.ok(!run.lines.some((line) => /records? of the failure/.test(line)), "no 'records' for the learning artifacts");
  // P2: live fallback selection: the proposer chose the tool among the registered tools; its chosen tool
  // and its own reason, verbatim from the proposal; no "configured in settings" caption.
  const s2 = run.reports[1]!.data as { fallbackSelection: string; fallback: { tool: string; reason: string; score?: number; candidates?: number } };
  assert.equal(s2.fallbackSelection, "live");
  assert.equal(s2.fallback.tool, "search_faq_cache");
  assert.ok(run.said.includes("  live selection: omega scores the 2 tools registered with the agent against the failed calls (code, no model call): [search_kb, search_faq_cache]"));
  assert.ok(run.said.includes(`  its chosen tool: search_faq_cache (fit ${s2.fallback.score}, scored against 1 other registered tool)`));
  assert.ok(run.said.includes(`  its reason, as the proposer wrote it: ${s2.fallback.reason}`));
  assert.match(s2.fallback.reason, /^Tool "search_kb" failed \d+ time\(s\) \(≥ 2\), error "knowledge base timed out after 5000 ms" \(\d+ of \d+ failed call\(s\) in the trace\); adding registered tool "search_faq_cache" as its fallback \(fit [\d.]+, best of 1 other registered tool\(s\)\): it takes the same input field\(s\) \[topic\]/);
  assert.ok(!run.lines.some((line) => /proposer settings name it|configured in the agent's settings/.test(line)), "no configured-in-settings caption");
  // P5: the promoted change as a diff of the product's spec objects, v1 against v0.
  const diff = run.reports[4]!.data["promotedDiff"] as string[];
  assert.deepEqual(diff, [`+ instructions (appended): "${CLOSED_ACCOUNT_RULE}"`]);
  assert.ok(run.said.includes(`  v1's change against v0 (changed fields only): ${diff[0]}; tools unchanged`));
  assert.ok(run.said.some((line) => /^ {2}a DELIBERATELY regressing candidate, to show the gate: /.test(line)), "the deliberate regression is captioned");
  assert.ok(run.said.some((line) => line.startsWith("  gate on the candidate: ") && line.endsWith(`: ${deliberate.phrase}; v1 keeps serving`)));
  assert.ok(run.said.includes(`  the ${deliberate.lost.length} question${deliberate.lost.length === 1 ? "" : "s"} it would lose: ${deliberate.lost.join(", ")}`));
  assert.ok(run.said.some((line) => /^ {2}v1 keeps serving: a refused candidate is never deployed \(the version store gained 0 versions\)$/.test(line)));
  // One phrase for each gate decision; no unexplained gate stage anywhere on screen.
  assert.ok(!run.lines.some((line) => /robust/i.test(line)), "no 'robust' on screen");
  const refusal = run.reports[4]!.data["refusal"] as { phrase: string };
  assert.ok(run.said.some((line) => line.startsWith("  gate on the candidate: ") && line.includes(refusal.phrase)), refusal.phrase);
  // The "too slow" candidate: its tool calls are measured and the tool-needing held-out questions are named.
  const calls = run.reports[4]!.data["toolCalls"] as { candidate: number; candidateTools: string[]; active: number; activeTools: string[]; needTool: string[]; lostNeedTool: string[] };
  assert.ok(calls.needTool.length >= 4, JSON.stringify(calls));
  assert.ok(run.said.includes(`  tool calls on the 11 held-out questions: candidate ${calls.candidate}, v1 ${calls.active}`));
  // ...and it is a REAL tool removal: the spec the gate replayed has an empty tools field, so it made 0 tool calls.
  assert.deepEqual(calls.candidateTools, []);
  assert.equal(calls.candidate, 0);
  assert.ok(calls.activeTools.length > 0, JSON.stringify(calls));
  assert.ok(run.said.includes(`  a candidate that drops its tools to save calls: its agent spec's tools field is [] (v1's: [${calls.activeTools.join(", ")}]), ` +
    "so the model cannot call one"));
  assert.ok(!run.lines.some((line) => /too slow/.test(line)), "no 'too slow' motive on screen");
  assert.ok(!run.lines.some((line) => /without calling any tool/.test(line)), "no instruction-only tool removal on screen");
  if (calls.lostNeedTool.length > 0) {
    assert.ok(run.said.includes(`  it loses ${calls.lostNeedTool.length} of the ${calls.needTool.length} questions that need a tool: ${calls.lostNeedTool.join(", ")}`));
  }
  // Step 1 says, in one short line, how many held-out cases need a tool.
  assert.ok(run.said.includes("  4 of the 6 held-out cases need a tool"));
  // Step 3 prints at most 2 caveat lines before omega optimize runs: the fit-only line and the instructions-only line.
  const s3 = run.said.indexOf(STEPS[2].caption);
  const s3Run = run.said.findIndex((line, i) => i > s3 && line.startsWith("  running omega optimize --generate: "));
  assert.ok(s3Run > s3 && s3Run - s3 <= 8, `step 3 runs after a short preamble: ${s3Run - s3} lines`);
  // Step 5 explains the gate's 0.99 in plain words where it appears; its second half carries the continued header and promotion context.
  assert.ok(run.said.some((line) => /^ {2}\d\.\d\d is the gate's estimate, from the held-out replay, of how likely the candidate really is better than v0; it promotes only at 0\.\d+ or more$/.test(line)));
  assert.ok(run.said.includes(`${STEPS[4].caption} (continued): v1 serves; next, a candidate that drops its tools`));
  // Step 3 says how the fit set differs from the held-out set; step 4 counts lines and tests with the right plural.
  assert.ok(run.said.includes("  the fit set has 2 more policy cases than the held-out set (4, not 2): one fit case per fact of the 2 policy " +
    "rules the held-out cases do not ask about"));
  // Step 3 uses generate mode: it writes new versions; no "pre-written versions" caption.
  assert.ok(run.said.includes(`  ${OPTIMIZE_CAPTION}`));
  assert.ok(!run.lines.some((line) => /written for this demo|does not write new ones/.test(line)), "no pre-written versions caption");
  // Per round: the candidates' fit scores and the best so far; each kept candidate's diff; held-out apart; the gate's decision.
  const s3data = run.reports[2]!.data as { rounds: { round: number; generated: { candidateId: string }[]; kept: { candidateId: string; diff: string[] }[]; bestCandidateId: string }[]; heldOutReport: { usedInSelection: boolean } | null; promotion: { status: string } };
  assert.ok(s3data.rounds.length >= 1 && s3data.rounds.length <= GENERATE.rounds);
  for (const round of s3data.rounds) {
    assert.ok(run.said.some((line) => line.startsWith(`  round ${round.round}: `) && line.includes(`best so far ${round.bestCandidateId} `)), `round ${round.round} line`);
    for (const g of round.generated) assert.ok(run.said.some((line) => line.startsWith(`  round ${round.round}: `) && line.includes(`${g.candidateId} `)));
    for (const kept of round.kept) {
      assert.ok(run.said.some((line) => line.startsWith(`  new best ${kept.candidateId}; its diff vs the current instructions`)));
      for (const d of kept.diff.slice(0, DIFF_LINES)) assert.ok(run.said.includes(`      ${d}`), d);
    }
  }
  assert.equal(s3data.heldOutReport?.usedInSelection, false);
  assert.ok(run.said.some((line) => line.startsWith("  held-out, instructions alone (no lookup tools; not used in selection): ")));
  // Step 3's decision is one plain line, not the gates' raw verdicts; "model replies" is split into its two kinds.
  assert.ok(run.said.some((line) => /^ {2}the gate (adopted|kept the current instructions|had nothing to adopt)/.test(line)), "one plain gate line");
  assert.ok(!run.lines.some((line) => /held-out gate (reject|promote)|replay gate (reject|promote)|; exit \d+$/.test(line)), "no raw gate verdicts");
  assert.ok(run.said.some((line) => /^ {2}\d+ model replies: \d+ proposer calls? \(bound: --max-calls \d+\) \+ \d+ agent answers /.test(line)), "replies split");
  assert.ok(run.said.some((line) => /^ {2}the model wrote the tool AND its tests: (1 line|([02-9]|\d\d+) lines) of code, (1 test|([02-9]|\d\d+) tests), /.test(line)),
    "step 4 counts lines and tests with the right plural");
  // The rollback is a labelled demonstration that ends serving v1 again, each hash shown.
  const rollback = run.reports[4]!.data["rollback"] as { fromHash: string; v0Hash: string; restoredHash: string; backHash: string; v1Hash: string; endsOn: string };
  assert.ok(run.said.includes("  now an operator rolls back on purpose, to show that it works (a DEMONSTRATION: nothing went wrong)"));
  assert.ok(run.said.includes(`  before: v1 serves, instructions and tools hash ${rollback.fromHash}`));
  assert.ok(run.said.includes(`  then restored v1: hash ${rollback.v1Hash} = v1's ${rollback.v1Hash}; the run ends serving v1`));
  assert.equal(rollback.fromHash, rollback.v1Hash);
  assert.equal(rollback.restoredHash, rollback.v0Hash);
  assert.notEqual(rollback.v0Hash, rollback.v1Hash);
  // Step 4: the deadline case's input and the rule are on screen, and the tool's date is checked by the script.
  assert.ok(run.said.includes("  deadline-oct-29 asks: delivered on 2026-10-29, what is the last day to ask for a refund?"));
  const deadline = run.reports[3]!.data["deadlineCheck"] as { matches: boolean };
  assert.ok(run.said.includes(`  check by hand: 30 days after 2026-10-29 is 2026-11-28, a Saturday, so it moves to Monday 2026-11-30; the tool's answer ${deadline.matches ? "matches" : "does NOT match"}`));
  // Step 3: the bar is printed before the scores.
  const barAt = run.said.findIndex((line) => line.startsWith("  the bar, set before scoring: "));
  const scoresAt = run.said.findIndex((line) => line.startsWith("  fit cases passed by the current instructions: "));
  assert.ok(barAt >= 0 && scoresAt > barAt, "the bar comes before the scores");
  // Step 1 says why search_kb errored: every errored run looked up a payment article.
  const topics = run.reports[0]!.data["kbOutageTopics"] as Record<string, string[]>;
  assert.equal(Object.keys(topics).length, run.reports[0]!.data["kbOutageRuns"]);
  assert.ok(Object.values(topics).every((t) => t.length > 0 && t.every((topic) => FAQ_CACHE[topic] !== undefined)), JSON.stringify(topics));
  assert.ok(run.said.includes("  why: search_kb is built to time out on this demo's 4 payment articles. This is a planted outage."));
  // One word for each thing: the agent, its payment articles, the payment questions. "billing" is not in a line the demo
  // itself writes (its captions and labels): the test "the demo's own words never say billing" checks those. A model's
  // own words (an answer, a lookup topic, a reason it wrote) may say billing: the screen quotes them as they are.
  assert.match(run.state.rollback ?? "", /^exact: v1 .* ends serving v1$/, "the rollback demonstration is exact and ends on v1");
  // The end card, one item per line, and the limits.
  assert.ok(run.said.some((line) => /^step-1 support questions \(held-out cases passed\): \d+\/6 at step 1 -> \d+\/6 at step \d$/.test(line)), "end card");
  assert.ok(run.said.includes("step 5's gate uses its own 11 held-out questions: these 6 plus 5 closed-account questions"), "end card: step 5's set");
  for (const gate of run.state.gates) assert.ok(run.said.some((line) => line.startsWith(`- step ${gate.step}, ${gate.gate}: ${gate.decision}`)), gate.gate);
  assert.ok(run.said.some((line) => /^rollback demonstration: exact: /.test(line)));
  for (const line of [...LIMITS, ...NEXT_STEPS]) assert.ok(run.said.includes(line), line);
}

/** W1c: the absolute-path prefixes of a machine (a volume, a home directory, a scratch directory) that no printed line may carry. */
const MACHINE_PATHS = ["/Volumes/", "/Users/", "/home/", "/srv/", "/tmp/", "/private/", "/var/folders/"];
function assertNoMachinePaths(lines: readonly string[]): void {
  for (const line of lines) for (const prefix of MACHINE_PATHS) assert.ok(!line.includes(prefix), `an absolute path (${prefix}) on screen: ${line}`);
}

/**
 * W1b: one summary, from the same outcomes the steps print. Each RESULT line ends in [FAILED], in [RAN: ...] (the
 * step's checks passed but every promotion gate it ran refused, so nothing changed), or in neither (PASSED).
 * "steps passed: k/n" counts the PASSED lines only, the RAN and FAILED steps are listed by number, a gate inside a
 * failed step is never "(promoted)", and step 4's "forge tests: passed" says the held-out check failed when step 4 did.
 */
function assertSummaryAgrees(run: DemoResult): void {
  const tagged = run.said.flatMap((line) => {
    const m = /^RESULT of step (\d): /.exec(line);
    if (m === null) return [];
    const outcome = line.endsWith("  [FAILED]") ? "FAILED" : / {2}\[RAN: [^\]]+\]$/.test(line) ? "RAN" : "PASSED";
    return [{ step: Number(m[1]), outcome }];
  });
  assert.equal(tagged.length, run.reports.filter((r) => r.result !== "replay differs from the live run").length, "one RESULT line per step run");
  for (const { step, outcome } of tagged) {
    const report = run.reports[step - 1]!;
    assert.equal(outcome === "FAILED", !report.ok, `step ${step}: [FAILED] exactly when its report failed: ${report.result}`);
    const promoting = run.state.gates.filter((g) => g.step === step && /held-out gate|promotion gate/.test(g.gate));
    const refusedAll = promoting.length > 0 && promoting.every((g) => g.decision !== "passed");
    if (report.ok) assert.equal(outcome === "RAN", refusedAll, `step ${step}: [RAN] exactly when every promotion gate it ran refused`);
  }
  const summary = run.said.find((line) => line.startsWith("steps passed: "));
  assert.ok(summary !== undefined, "a steps passed line");
  const stepsOf = (o: string) => tagged.filter((t) => t.outcome === o).map((t) => t.step);
  // Out of all 5 steps (a step after a failed one that did not run is not passed either).
  assert.ok(summary.startsWith(`steps passed: ${stepsOf("PASSED").length}/${STEPS.length}`), `${summary} vs ${JSON.stringify(tagged)}`);
  const ran = stepsOf("RAN");
  const failed = stepsOf("FAILED");
  assert.equal(summary.includes(`; ran with the gate refusing (nothing changed): step ${ran.join(", ")};`), ran.length > 0, summary);
  assert.equal(summary.includes(`; failed: step ${failed.join(", ")};`), failed.length > 0, summary);
  if (ran.length === 0) assert.ok(!summary.includes("ran with the gate refusing"), summary);
  if (failed.length === 0) assert.ok(!summary.includes("; failed: "), summary);
  // The end card's gate lines never contradict a step's tag.
  for (const line of run.said.filter((l) => /^- step \d, /.test(l))) {
    const step = Number(line[7]);
    const outcome = tagged.find((t) => t.step === step)?.outcome;
    if (outcome === "FAILED") assert.ok(!line.includes("(promoted)"), `a gate of failed step ${step} says promoted: ${line}`);
    if (line.startsWith("- step 4, forge tests: passed")) {
      assert.equal(line.includes(", but the held-out check failed"), outcome === "FAILED", `step 4 is ${outcome ?? "not run"}: ${line}`);
    }
  }
}

/** The JSON parts of a reply body: the body itself, or each `data:` object of an event stream. */
const replyParts = (body: string, contentType = "application/json"): string[] =>
  /^text\/event-stream/.test(contentType) ? body.split("\n").filter((l) => l.startsWith("data: {")).map((l) => l.slice(6)) : [body];

/**
 * Where a reply still holds an id that is not a tool call's: a response id (`id` of a Chat Completions
 * reply or chunk, of an Anthropic message or its message_start). Tool-call ids stay, since the replay
 * needs them: `tool_calls[].id` (DeepSeek writes them as "chatcmpl-tool-<hex>") and an Anthropic tool_use
 * block's `id`. What the model wrote as tool input (`arguments`, `input`) is not read.
 */
function responseIds(body: string, contentType?: string): string[] {
  const found: string[] = [];
  const walk = (value: unknown, path: string, inToolCalls: boolean): void => {
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${path}[${i}]`, inToolCalls));
      return;
    }
    if (value === null || typeof value !== "object") return;
    const o = value as Record<string, unknown>;
    if (o.id !== undefined && !inToolCalls && o.type !== "tool_use") found.push(`${path || "(top)"}.id=${JSON.stringify(o.id)}`);
    for (const [key, inner] of Object.entries(o)) {
      if (key !== "arguments" && key !== "input") walk(inner, path ? `${path}.${key}` : key, key === "tool_calls");
    }
  };
  for (const part of replyParts(body, contentType)) walk(JSON.parse(part), "", false);
  return found;
}

/** What a committed or temporary fixture must hold: stripped replies, per-digest attempts, reserved domains. */
function assertFixture(path: string): void {
  const fixture = JSON.parse(readFileSync(path, "utf8")) as Fixture;
  assert.ok(fixture.wire === "anthropic" || fixture.wire === "chat-completions");
  assert.ok(fixture.modelCalls > 0);
  const prefixes = new Set(Object.keys(fixture.runs).map((key) => key.split("-")[0]));
  for (const step of ["s1", "s2", "s3", "s4", "s5"]) assert.ok(prefixes.has(step), `the fixture holds replies of ${step}`);
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const attempts of Object.values(fixture.runs)) {
    for (const attempt of attempts) {
      assert.match(attempt.requestDigest, /^sha256:[0-9a-f]{64}$/);
      if (attempt.dropped === true || attempt.status === 0) {
        // A dropped or failed attempt keeps no reply and no value from the error.
        assert.equal(attempt.body, undefined);
        continue;
      }
      const walk = (value: unknown): void => {
        if (Array.isArray(value)) value.forEach(walk);
        else if (value !== null && typeof value === "object") for (const [key, inner] of Object.entries(value)) {
          if (key !== "arguments" && key !== "input") seen.add(key);
          walk(inner);
        }
      };
      const body = attempt.body ?? "";
      for (const part of replyParts(body, attempt.contentType)) walk(JSON.parse(part));
      ids.push(...responseIds(body, attempt.contentType));
    }
  }
  for (const dropped of ["reasoning", "reasoning_content", "reasoning_details", "thinking", "signature", "provider", "cost", "created", "system_fingerprint", "model"]) {
    assert.ok(!seen.has(dropped), `the fixture keeps "${dropped}"`);
  }
  // No response ids; tool-call ids stay (the replay needs them).
  assert.deepEqual(ids, [], "no response ids");
  assert.deepEqual(fixtureRefusedDomains(fixture), [], "only .example/.test/.invalid/localhost domains");
}

/** The whole journey live on the local stub into a temporary fixture, then its replay; both must pass every step. */
async function stubJourney(name: string, options: StubOptions): Promise<DemoResult> {
  const stub = await startStubModel(options);
  const saved = { base: process.env.OMEGA_MODEL_BASE_URL, model: process.env.OMEGA_MODEL, key: process.env.OMEGA_MODEL_API_KEY };
  const fixturePath = join(scratch, `${name}.json`);
  try {
    process.env.OMEGA_MODEL_BASE_URL = stub.baseUrl;
    process.env.OMEGA_MODEL = "stub-model";
    delete process.env.OMEGA_MODEL_API_KEY;
    const live = await runDemo("live", { fixturePath, live: { wire: "chat-completions", model: "stub-model" }, print: () => {} });
    assertJourney(live);
    assert.ok(existsSync(fixturePath), "a live run that passes every step writes its fixture");
    assert.ok(live.drops >= 1, "the relay retried the call the stub dropped, and recorded the drop");
    assertFixture(fixturePath);
    const replay = await runDemo("replay", { fixturePath, print: () => {} });
    assertJourney(replay);
    assert.equal(replay.modelCalls, live.modelCalls, "the replay makes the live run's calls");
    assert.equal(replay.drops, live.drops, "the replay replays the dropped attempts");
    const body = (lines: readonly string[]) => lines.filter((line) => !/^model: |^mode: |^steps passed: /.test(line));
    assert.deepEqual(body(replay.lines), body(live.lines), "the replay prints the live run's lines");
    return live;
  } finally {
    await stub.close();
    for (const [key, value] of [["OMEGA_MODEL_BASE_URL", saved.base], ["OMEGA_MODEL", saved.model], ["OMEGA_MODEL_API_KEY", saved.key]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const dataOf = (run: DemoResult, step: number) => run.reports[step - 1]!.data;

/** Step 3's generate run on the stub proposer: what the screen and the report say, round by round. */
function assertGenerateOnStub(live: DemoResult): void {
  const s3 = dataOf(live, 3) as { rounds: { round: number; generated: { candidateId: string; fitScore: number }[]; kept: { candidateId: string }[]; bestCandidateId: string }[]; selected: string; stopReason: string; proposerCalls: number; promotion: { status: string; heldOutGate?: string; replayGate?: string }; nowPassing: string[]; bar: number };
  assert.deepEqual(s3.rounds.map((r) => r.generated.map((g) => [g.candidateId, Math.round(g.fitScore * 8)])),
    [[["generated-r1-c1", 1], ["generated-r1-c2", 2]], [["generated-r2-c1", 3], ["generated-r2-c2", 4]]]);
  assert.deepEqual(s3.rounds.map((r) => r.kept.map((k) => k.candidateId)), [["generated-r1-c2"], ["generated-r2-c2"]]);
  assert.equal(s3.selected, "generated-r2-c2");
  assert.equal(s3.stopReason, "max-rounds");
  assert.equal(s3.proposerCalls, 4);
  assert.equal(s3.bar, 1);
  assert.deepEqual([s3.promotion.status, s3.promotion.heldOutGate, s3.promotion.replayGate], ["blocked", "reject", "promote"]);
  assert.deepEqual(s3.nowPassing, []);
  assert.ok(live.said.includes("  round 1: generated-r1-c1 1/8; generated-r1-c2 2/8; best so far generated-r1-c2 2/8"));
  assert.ok(live.said.includes("  round 2: generated-r2-c1 3/8; generated-r2-c2 4/8; best so far generated-r2-c2 4/8"));
  assert.ok(live.said.includes("  held-out, instructions alone (no lookup tools; not used in selection): current 0/6, generated-r2-c2 0/6"));
  // What each count measures: replies = proposer calls + agent answers; the 0/6 is without tools, the 3/6 with them.
  assert.ok(live.said.includes("  at most 56 model replies: up to 4 proposer calls (one version each) + up to 52 agent answers scoring them"));
  assert.ok(live.said.includes("  56 model replies: 4 proposer calls (bound: --max-calls 4) + 52 agent answers (8 fit x 5 + 6 held-out x 2)"));
  assert.ok(live.said.some((line) => /^ {2}generated-r2-c2 pastes the facts of 4 fit \(practice\) cases into its instructions, e\.g\. "[^"]+"; held-out stays 0\/6, so it does not generalise$/.test(line)),
    "the fact-pasting line");
  assert.ok(live.said.includes("  the gate kept the current instructions: generated-r2-c2 did not improve held-out (0/6 -> 0/6, no tools)"));
  assert.ok(live.said.includes("  kept the current instructions and tools [search_kb, search_faq_cache]"));
  assert.ok(live.said.includes("  with its tools the agent still passes 3/6 held-out cases (the 0/6 above: instructions alone, no tools)"));
  assert.ok(!live.said.some((line) => line.startsWith("  kept generated-")), "'kept' names only the outcome");
  assert.ok(live.state.gates.some((g) => g.step === 3 && g.decision === "refused"));
  // W1b: its gate refused, so step 3 RAN (the product kept the current version): tagged so, and not counted as passed.
  assert.ok(live.said.some((line) => line.startsWith("RESULT of step 3: ") && line.endsWith("  [RAN: the gate kept the current instructions]")));
  assert.ok(live.said.some((line) => line.startsWith("steps passed: 4/5; ran with the gate refusing (nothing changed): step 3; model calls: ")));
}

test("keyless: the whole journey runs live on the local stub, and its replay matches", { timeout: 600_000 }, async () => {
  const live = await stubJourney("stub-run", {});
  // As the stub answers by default: only the payment questions hit the outage.
  assert.equal(dataOf(live, 1)["kbOutageRuns"], 2);
  // Step 3 on the stub proposer (stub/step3.ts), seed fixed: 2 rounds x 2 proposals climb the fit cases 0 -> 2 -> 4 of 8;
  // the rules it writes come from fit feedback only, so the held-out cases (instructions alone) stay 0/6 and the
  // held-out gate blocks: the agent keeps its instructions.
  assertGenerateOnStub(live);
  // Step 2 squares the two counts, and says why the 3 cases still fail.
  assert.ok(live.said.includes("  still failing: unused-seats (the fact is in no tool), bank-transfer (the fact is in no tool), deadline-oct-29 (no tool computes the date)"));
  // The "too slow" candidate on the stub has no tools (its tools field is empty): 0 tool calls, and it loses
  // every question that needs a tool, so the anti-forgetting gate refuses it.
  const calls = dataOf(live, 5)["toolCalls"] as { candidate: number; candidateTools: string[]; lostNeedTool: string[]; keptNeedTool: string[] };
  assert.equal(calls.candidate, 0);
  assert.deepEqual(calls.candidateTools, []);
  assert.deepEqual(calls.keptNeedTool, []);
  const refusal = dataOf(live, 5)["refusal"] as { stage: string; phrase: string; lost: string[] };
  assert.equal(refusal.stage, "anti-forgetting");
  assert.equal(refusal.phrase, `refused: loses ${refusal.lost.length} questions v1 passes`);
  assert.ok(live.said.includes("  it loses 4 of the 4 questions that need a tool: change-email, proration, failed-payment, deadline-oct-29"));
  // ...and the stub's 29-day broken draft is the first one tried, and it is refused.
  assert.deepEqual((dataOf(live, 4)["broken"] as { tried: { label: string; refused: boolean }[] }).tried.map((t) => [t.label, t.refused]), [["29 days instead of 30", true]]);
  assert.ok(live.said.includes("  the support agent (brightdesk-support) has one lookup tool: [search_kb]"));
  assert.deepEqual(calls.lostNeedTool, ["change-email", "proration", "failed-payment", "deadline-oct-29"]);
  // On the stub, the deliberately regressing candidate loses exactly the 5 closed-account held-out cases.
  assert.deepEqual(dataOf(live, 5)["deliberateRegression"] && (dataOf(live, 5)["deliberateRegression"] as { lost: string[] }).lost,
    ["h-closed-keep", "h-closed-where", "h-closed-days", "h-closed-now", "h-closed-back"]);
  // optimize selected on the fit cases only; the held-out score is measured after, separately.
  assert.deepEqual(dataOf(live, 3)["suite"], FIT.map((c) => c.id));
  assert.ok(!(dataOf(live, 3)["suite"] as string[]).some((id) => HELD_OUT.some((c) => c.id === id)), "no held-out case in the selection suite");
  assert.equal(dataOf(live, 3)["exit"], 0);
});

test("keyless, varied: other valid model choices and a transient error still pass every step", { timeout: 600_000 }, async () => {
  const live = await stubJourney("stub-run-varied", { varied: true });
  // Policy and deadline cases also looked up a payment article (the live take's step 1 failure).
  assert.ok((dataOf(live, 1)["kbOutageRuns"] as number) > 2, `outage runs: ${String(dataOf(live, 1)["kbOutageRuns"])}`);
  // ...and step 1's why line names that lookup for them.
  assert.deepEqual((dataOf(live, 1)["kbOutageTopics"] as Record<string, string[]>)["unused-seats"], ["refund-method"]);
  // Step 3's generate run is the same on the varied stub: the proposer is seeded, and its rules answer as written.
  assertGenerateOnStub(live);
  // The forged tool takes delivered_on, not the deliveredOn the instructions suggest, and still makes the case pass.
  assert.deepEqual(dataOf(live, 4)["inputSchema"], ["delivered_on"]);
  assert.equal(live.drops, 1, "the one transient 503 was retried");
});

test("keyless, step 4 fails: step 5 still runs, the summary agrees with every RESULT line, and no line names an absolute path", { timeout: 600_000 }, async () => {
  // The captured take's step 4 failure, on the stub: the tool is forged and adopted, but the agent does not call it on
  // the held-out deadline case. Step 5 needs the spec and history of steps 1-3, not step 4's tool, so it still runs.
  const stub = await startStubModel({ skipForgedTool: true });
  const saved = { base: process.env.OMEGA_MODEL_BASE_URL, model: process.env.OMEGA_MODEL, key: process.env.OMEGA_MODEL_API_KEY };
  const fixturePath = join(scratch, "stub-step4-fails.json");
  const stdout: string[] = [];
  try {
    process.env.OMEGA_MODEL_BASE_URL = stub.baseUrl;
    process.env.OMEGA_MODEL = "stub-model";
    delete process.env.OMEGA_MODEL_API_KEY;
    const run = await runDemo("live", { fixturePath, live: { wire: "chat-completions", model: "stub-model" }, print: (line) => stdout.push(line) });
    assert.ok(run.reports[3] !== undefined && !run.reports[3].ok, `step 4 failed: ${run.reports[3]?.result ?? "not run"}`);
    assert.ok(!run.ok, "a failed step marks the run failed");
    // W1a: step 5 ran after the failed step 4, with one line saying why, between its caption and its RESULT line.
    assert.equal(run.reports.length, 5, `step 5 ran: ${run.reports.map((r) => r.result).join(" | ")}`);
    const caption5 = run.said.indexOf(STEPS[4].caption);
    assert.ok(caption5 >= 0, "step 5's caption is on screen");
    const why = run.said.findIndex((line) => /^ {2}step 4 failed \(.+\); step 5 runs on the agent as it stands$/.test(line));
    assert.ok(why > caption5, "the step-5-runs line follows step 5's caption");
    assert.ok(why < run.said.findIndex((line) => line.startsWith("RESULT of step 5: ")), "...and comes before step 5's RESULT line");
    assert.ok(run.said.some((line) => line.startsWith("RESULT of step 4: ") && line.endsWith("  [FAILED]")));
    assert.ok(run.said.includes("END OF THE JOURNEY"));
    // W1b: one summary, from the same outcomes; step 4's forge tests passed, but the held-out check failed.
    assertSummaryAgrees(run);
    assert.ok(run.said.some((line) => line.startsWith("- step 4, forge tests: passed, but the held-out check failed")));
    assert.ok(/; failed: step 4[;,]/.test(run.said.find((line) => line.startsWith("steps passed: ")) ?? ""));
    // A failed live run keeps the fixture as it was, and says so without an absolute path.
    assert.ok(!existsSync(fixturePath), "a failed run writes no fixture");
    assert.ok(run.said.some((line) => line.startsWith("not saved: ") && line.endsWith(" is kept as it was, because a step failed")));
    // W1c: the journey's whole stdout names no absolute machine path.
    assert.deepEqual(stdout, run.lines, "stdout is the run's lines");
    assertNoMachinePaths(stdout);
  } finally {
    await stub.close();
    for (const [key, value] of [["OMEGA_MODEL_BASE_URL", saved.base], ["OMEGA_MODEL", saved.model], ["OMEGA_MODEL_API_KEY", saved.key]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("the fixture keeps tool-call ids, DeepSeek's chatcmpl-tool-<hex> too, and no response id", () => {
  const question = ALL_CASES.find((c) => c.kind === "payment")!.question;
  const request = { model: "stub-model", messages: [{ role: "user", content: question }], tools: [{ function: { name: "search_kb" } }] };
  const raw = stubReply(request);
  const calls = (raw.choices as { message: { tool_calls?: { id: string }[] } }[])[0]!.message.tool_calls ?? [];
  assert.deepEqual(calls.map((c) => c.id), [TOOL_CALL_ID], "the stub answers with one tool call whose id has DeepSeek's shape");
  assert.match(TOOL_CALL_ID, /^chatcmpl-tool-[0-9a-f]+$/);
  // As the provider sends it, the reply has its own response id; as the relay keeps it, only the tool-call id.
  assert.deepEqual(responseIds(JSON.stringify(raw)), ['(top).id="chatcmpl-stub-1"']);
  for (const [contentType, body] of [["application/json", JSON.stringify(raw)], ["text/event-stream", streamed(raw)]] as const) {
    const kept = stripReply("chat-completions", 200, contentType, body);
    assert.ok(kept.includes(`"id":"${TOOL_CALL_ID}"`), `${contentType}: the relay keeps the tool-call id`);
    assert.deepEqual(responseIds(kept, contentType), [], `${contentType}: no response id is kept`);
    assert.deepEqual(responseIds(body, contentType).length > 0, true, `${contentType}: the provider's response id is flagged`);
  }
  // Anthropic: the message id is a response id, a tool_use block's id is a tool-call id.
  const anthropic = { id: "msg_01abc", type: "message", role: "assistant", content: [{ type: "tool_use", id: "toolu_01abc", name: "search_kb", input: { id: "x" } }] };
  assert.deepEqual(responseIds(JSON.stringify(anthropic)), ['(top).id="msg_01abc"']);
  assert.deepEqual(responseIds(stripReply("anthropic", 200, "application/json", JSON.stringify(anthropic))), []);
  const start = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...anthropic, content: [] } })}\n\n`;
  assert.deepEqual(responseIds(start, "text/event-stream"), ['message.id="msg_01abc"']);
  assert.deepEqual(responseIds(stripReply("anthropic", 200, "text/event-stream", start), "text/event-stream"), []);
});

test("step 5 says what the gate decided on a candidate and why, in one phrase, from the gate's own fields", () => {
  const evidence = (candidate: number, active: number, stage: string, extra: Record<string, unknown> = {}) => ({
    decision: stage === "promoted" ? "promote" : "reject",
    evidence: {
      stage, reasons: [`${stage} reason`],
      heldOut: { candidate: { passed: candidate, total: 11 }, active: { passed: active, total: 11 } },
      antiForgetting: { decision: "promote", regressedCapabilities: [] },
      robust: { probCandidateBetter: 0.5, threshold: 0.9, cleared: false },
      ...extra
    }
  }) as unknown as Parameters<typeof gateVerdict>[0];
  // The live take: same score, so the gate sees no gain.
  assert.equal(gateVerdict(evidence(11, 11, "robust"), "v1"), "gate on the candidate: held-out 11/11, same as v1: refused: no gain over v1; v1 keeps serving");
  assert.equal(decisionPhrase(evidence(10, 11, "robust"), "v1"), "refused: worse than v1");
  assert.equal(decisionPhrase(evidence(11, 10, "robust"), "v1"), "refused: the gain is too small to trust (the chance it is better is 0.50, the gate needs 0.9)");
  assert.equal(gateVerdict(evidence(6, 11, "anti-forgetting", { antiForgetting: { decision: "reject", regressedCapabilities: ["closed-accounts"] } }), "v1", ["h-closed-keep", "h-closed-where"]),
    "gate on the candidate: held-out 6/11 vs v1 11/11: refused: loses 2 questions v1 passes; v1 keeps serving");
  assert.equal(decisionPhrase(evidence(8, 11, "anti-forgetting", { antiForgetting: { decision: "reject", regressedCapabilities: ["deadline"] } }), "v1"), "refused: loses deadline");
  assert.equal(decisionPhrase(evidence(0, 0, "materialise"), "v1"), "refused: the gate could not score it (materialise reason)");
  assert.equal(decisionPhrase(evidence(11, 9, "materialise", { robust: { probCandidateBetter: 0.97, threshold: 0.9, cleared: true } }), "v1"),
    "refused: it passed the gates, but the new version could not be built (materialise reason)");
  assert.equal(gateVerdict(evidence(11, 9, "promoted", { robust: { probCandidateBetter: 0.97, threshold: 0.9, cleared: true } }), "v1"),
    "gate on the candidate: held-out 11/11 vs v1 9/11: promoted (the chance it is better is 0.97, the gate needs 0.9)");
  for (const stage of ["robust", "anti-forgetting", "materialise", "promoted"]) assert.doesNotMatch(gateVerdict(evidence(11, 11, stage), "v1"), /robust|reject at/);
});

test("a screen line names a file relative to the repository, never by an absolute path", () => {
  assert.equal(shown(FIXTURE), "examples/demos/rsi-journey/fixtures/live-run.json");
  assert.equal(shown(join(tmpdir(), "omega-rsi-journey-out", "live-run.json")), "$TMPDIR/omega-rsi-journey-out/live-run.json");
  assert.equal(shown(join(homedir(), "takes", "live-run.json")), "~/takes/live-run.json");
  assert.equal(shown("/Volumes/disk/omega/out/live-run.json"), "live-run.json (outside the repository)");
  assertNoMachinePaths([FIXTURE, join(tmpdir(), "x.json"), join(homedir(), "x.json"), "/Volumes/a/x.json", "/srv/a/x.json"].map(shown));
  // A message made elsewhere (product code, Node's fs errors) names its paths the same way on screen.
  const scratchDir = join(tmpdir(), "omega-rsi-journey-2-ab12");
  assert.equal(scrubPaths(`ENOENT: no such file or directory, open '${join(scratchDir, "plan", "fit.json")}'`),
    "ENOENT: no such file or directory, open '$TMPDIR/omega-rsi-journey-2-ab12/plan/fit.json'");
  assert.equal(scrubPaths(`the omega CLI is not built (${join(OMEGA_BIN)}); cwd ${tmpdir()}, home ${homedir()}`),
    "the omega CLI is not built (packages/cli/dist/index.js); cwd $TMPDIR, home ~");
  assert.equal(scrubPaths("no path here: 3/6 -> 3/6"), "no path here: 3/6 -> 3/6");
  // A root only at the start of a path: a longer path that merely contains it is left whole, not cut in two.
  assert.equal(scrubPaths(`cannot write ${join("/var", tmpdir(), "omega-x")}`), `cannot write ${join("/var", tmpdir(), "omega-x")}`);
  assert.equal(scrubPaths(`nothing was written under ${tmpdir()}.`), "nothing was written under $TMPDIR.");
});

test("the demo's own words never say billing: its captions and labels name payment articles and payment questions", () => {
  // The string literals of the modules that print the journey's lines (a template's ${...} parts are values: a
  // model's answer, a lookup topic it chose, a reason it wrote; a live model may say billing, and the screen quotes it).
  const printers = ["demo.ts", "journey.ts", "step1-build.ts", "step2-learn.ts", "step3-optimize.ts", "step4-forge.ts", "step5-living.ts",
    "step5-cases.ts", "serve-mode.ts", "serve-prompts.ts", "relay.ts"];
  for (const file of printers) {
    const source = readFileSync(join(import.meta.dirname, file), "utf8").replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const literals = source.match(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? [];
    const words = literals.map((literal) => literal.replace(/\$\{[^}]*\}/g, " "));
    assert.ok(literals.length > 0, `${file} has string literals`);
    for (const word of words) assert.ok(!/billing/i.test(word), `${file}: "billing" in the demo's own words: ${word.slice(0, 120)}`);
  }
});

test("lines wrap at a word boundary and never break a word", () => {
  const long = `  ${"word ".repeat(40)}end`;
  const parts = wrap(long);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= WIDTH));
  assert.equal(parts.map((p) => p.trim()).join(" "), long.trim());
  assert.ok(parts.slice(1).every((p) => p.startsWith("      ")), "continuation lines are indented");
  assert.deepEqual(wrap("short"), ["short"]);
  const word = "x".repeat(WIDTH + 5);
  assert.deepEqual(wrap(`  a ${word}`), ["  a", `      ${word}`]);
});

test("the any-code broken draft returns every date one day late", () => {
  const named = "function refund_deadline(input) { return { deliveredOn: input.d, lastDay: \"2026-11-30\", n: 1 }; }";
  const bound = "const refund_deadline = (input) => ({ lastDay: \"2026-12-31\" });";
  // A comment names the function before the code does.
  const commented = `// function refund_deadline(input) -> { lastDay }\n${named}`;
  // The node sandbox calls `tool` when the code defines it, even after a nested helper.
  const tool = "const tool = (input) => { function addDays(d, n) { return d; } return { lastDay: addDays(\"2026-11-30\", 30) }; };";
  const cases = [
    [named, "refund_deadline", { deliveredOn: "2026-10-02", lastDay: "2026-12-01", n: 1 }],
    [bound, "refund_deadline", { lastDay: "2027-01-01" }],
    [commented, "refund_deadline", { deliveredOn: "2026-10-02", lastDay: "2026-12-01", n: 1 }],
    [tool, "tool", { lastDay: "2026-12-01" }]
  ] as const;
  for (const [code, entry, expected] of cases) {
    const late = dayLate(code);
    assert.ok(late.startsWith(`function ${entry}(input)`), `the wrapper is the sandbox's entry ${entry}`);
    assert.deepEqual(JSON.parse(runInNewContext(`${late}\nJSON.stringify(${entry}({ d: "2026-10-01" }))`) as string), expected);
  }
});

const fixturePath = process.env.OMEGA_DEMO_RSI_JOURNEY_FIXTURE || FIXTURE;
const required = process.env.OMEGA_DEMO_RSI_JOURNEY_REQUIRE_FIXTURE === "1";
const captured = existsSync(fixturePath);

test("the captured fixture is there when it is required", { skip: required ? false : "OMEGA_DEMO_RSI_JOURNEY_REQUIRE_FIXTURE is not 1" }, () => {
  assert.ok(captured, `no fixture at ${fixturePath}`);
});

test("replay of the captured live run: every step's outcome", {
  skip: captured ? false : "fixtures/live-run.json is not captured yet: run examples/demos/rsi-journey/record.sh with a model route",
  timeout: 600_000
}, async () => {
  assertFixture(fixturePath);
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as Fixture;
  const run = await runDemo("replay", { fixturePath, print: () => {} });
  assertJourney(run);
  assert.equal(run.modelCalls, fixture.modelCalls, "the replay makes the live run's calls");
  const body = (lines: readonly string[]) => lines.filter((line) => !/^model: |^mode: |^steps passed: /.test(line));
  assert.deepEqual(body(run.lines.slice(1)), body(fixture.lines), "the replay prints the live run's lines");
});

test("the recording holds each RESULT and next: line 8 s and names a long wait in a progress line that fits the screen", () => {
  assert.ok(RESULT_HOLD_MS >= 8_000);
  assert.ok(PROGRESS_AFTER_MS <= 5_000);
  assert.equal(progressLine("s5-heldout-1a2b3c4d/h-closed-where", 412, 6_400),
    "  ... still working, 6 s (last model call: case h-closed-where; 412 model calls so far)");
  assert.equal(progressLine("s3-optimize", 1, 5_000), "  ... still working, 5 s (last model call: s3-optimize; 1 model call so far)");
  assert.equal(progressLine("", 0, 5_000), "  ... still working, 5 s (no model call yet; 0 model calls so far)");
  // The longest run key of the journey, with large counts: within the wrap width, so never wrapped.
  assert.ok(progressLine("s5-heldout-1a2b3c4d/deadline-oct-29", 99_999, 999_000).length <= WIDTH);
  // P4: with counted work, the line carries the step's own counter from the loop.
  assert.equal(progressLine("s2-fit/invoice", 34, 12_300, { what: "fit cases", unit: "answers scored", total: 8, done: () => 5 }),
    "  ... still working, 12 s: fit cases, 5 of 8 answers scored (last case invoice)");
  assert.equal(progressLine("s3-optimize", 9, 20_000, { what: "omega optimize", unit: "answers received", total: 24, done: () => 9 }),
    "  ... still working, 20 s: omega optimize, 9 of 24 answers received");
  assert.ok(progressLine("s5-serve-day2/p2-refund-method", 99_999, 9_999_000,
    { what: "day-2 production questions", unit: "answers scored", total: 12, done: () => 12 }).length <= WIDTH);
  // A CLI wait (no model call since the work was set) names no case: the last run key is from an earlier run.
  const cli = { what: "omega learning", unit: "CLI commands done (no model call)", total: 12, done: () => 11, callsAtStart: 99 };
  assert.equal(progressLine("s2-fit/duplicate-charge", 99, 9_999_000, cli),
    "  ... still working, 9999 s: omega learning, 11 of 12 CLI commands done (no model call)");
  // Step 2's one CLI counter for the whole step has no total: it counts without one.
  assert.equal(progressLine("s2-fit/duplicate-charge", 99, 30_000, { what: "omega learn gate", unit: "step-2 CLI commands done (no model call)", done: () => 9, callsAtStart: 99 }),
    "  ... still working, 30 s: omega learn gate, 9 step-2 CLI commands done (no model call)");
  // Q1: a model call the relay is sending again is named on the line, and the line still fits the screen.
  const optimize = { what: "omega optimize", unit: "answers received", total: 24, done: () => 23 };
  assert.equal(progressLine("s3-optimize/x", 9, 125_000, optimize, { reason: "502", attempt: 2, of: 4 }),
    "  ... still working, 125 s: omega optimize, 23 of 24 answers received; retrying (relay 502), attempt 2 of 4");
  assert.equal(progressLine("s3-optimize", 9, 5_000, undefined, { reason: "502", attempt: 3, of: 4 }),
    "  ... still working, 5 s (last model call: s3-optimize); retrying (relay 502), attempt 3 of 4");
  const both = { what: "held-out replays of 1a2b3c4d and the candidate", unit: "answers in", total: 22, done: () => 21 };
  assert.ok(progressLine("s5-heldout-1a2b3c4d/deadline-oct-29", 99_999, 9_999_000, both, { reason: "UND_ERR_CONNECT_TIMEOUT", attempt: 4, of: 4 }).length <= WIDTH);
  assert.ok(progressLine("s5-heldout-1a2b3c4d/deadline-oct-29", 99_999, 9_999_000, undefined, { reason: "UND_ERR_CONNECT_TIMEOUT", attempt: 4, of: 4 }).length <= WIDTH);
  // A new line prints only when what it says changes (the counter, or a retry), else every PROGRESS_EVERY_MS (20 s).
  assert.equal(PROGRESS_EVERY_MS, 20_000);
  assert.equal(progressKey(9, optimize), progressKey(12, optimize));
  assert.notEqual(progressKey(9, optimize), progressKey(9, { ...optimize, done: () => 24 }));
  assert.notEqual(progressKey(9, optimize), progressKey(9, optimize, { reason: "502", attempt: 2, of: 4 }));
});

test("step 2's live fallback on the journey's registered tools picks search_faq_cache, and refuses without them", () => {
  const spec = baselineSpec("stub-model");
  const signals = {
    toolFailures: { search_kb: 2 },
    toolFailureEvidence: [1, 2].map(() => ({ tool: "search_kb", error: KB_ERROR, argumentKeys: ["topic"] }))
  };
  const live = proposeAgentSpecModification(spec, signals, { toolFailureThreshold: 2, fallbackSelection: "live" }, { availableTools: BASE_TOOLS });
  const [change] = live.changes;
  assert.equal(change?.detail.kind, "add_fallback_tool");
  assert.ok(change?.detail.kind === "add_fallback_tool" && change.detail.fallbackTool === "search_faq_cache" && change.detail.selection?.mode === "live");
  assert.match(change!.reason, /adding registered tool "search_faq_cache" as its fallback/);
  // No registered tools: live selection proposes nothing and says why (the step then keeps the configured path).
  const none = proposeAgentSpecModification(spec, signals, { toolFailureThreshold: 2, fallbackSelection: "live" }, { availableTools: [] });
  assert.equal(none.changes.length, 0);
  assert.equal(none.fallbackRefusals?.[0]?.code, "no_tool_inventory");
});

test("step 3's progress line counts model replies with their bound, fresh at most every 20 s", () => {
  assert.equal(typeof step3.throttledCount, "function");
  let now = 0;
  let value = 3;
  const count = step3.throttledCount(() => value, 20_000, () => now);
  assert.equal(count(), 3);
  value = 9;
  now = 19_999;
  assert.equal(count(), 3, "no new count before 20 s: the line does not repeat with each reply");
  now = 20_000;
  assert.equal(count(), 9);
  // A retry starting or ending prints a line at once: the count is read afresh then, never one up to 20 s old.
  let retry = "";
  const withRetry = step3.throttledCount(() => value, 20_000, () => now, () => retry);
  assert.equal(withRetry(), 9);
  value = 11;
  now += 5_000;
  assert.equal(withRetry(), 9);
  retry = "502 2/4";
  assert.equal(withRetry(), 11);
  assert.equal(step3.maxReplies(GENERATE, 8, 6), 56);
  const work = step3.optimizeWork(56, () => 37);
  assert.equal(progressLine("s3-optimize", 99, 105_000, work), "  ... still working, 105 s: omega optimize --generate, 37 of at most 56 model replies (answers + proposals)");
  assert.ok(progressLine("s3-optimize", 99_999, 9_999_000, step3.optimizeWork(999, () => 999)).length <= WIDTH);
});

test("step 3's stub proposer reads omega optimize --generate's prompt and writes one rule per shown failure, up to the proposal number", () => {
  const prompt = [
    "Current instructions:", '"""', "Be kind.", '"""', "",
    "The agent fails 2 case(s) of its training set:", "",
    "Failure 1: suite s, case a (score 0.000)\nInput: Where are invoices?\nAgent output: no\nJudge feedback:\n- output.regex: Output did not match /Ledger/.",
    "",
    "Failure 2: suite s, case b (score 0.000)\nInput: Disputes?\nAgent output: no\nJudge feedback:\n- output.regex: Output did not match /disputes@brightdesk\\.example/.",
    "", "Write the complete improved instruction set: ...", "Reply with ...",
    "Variation seed: 7 (proposal 2 of 2, round 1)"
  ].join("\n");
  const read = readProposerPrompt(prompt);
  assert.equal(read.instructions, "Be kind.");
  assert.deepEqual(read.failures, [{ input: "Where are invoices?", fact: "Ledger" }, { input: "Disputes?", fact: "disputes@brightdesk.example" }]);
  assert.equal(read.proposal, 2);
  assert.equal(proposeInstructions(prompt), ["Be kind.", ruleLine(read.failures[0]!), ruleLine(read.failures[1]!)].join("\n"));
  assert.equal(proposeInstructions(prompt.replace("proposal 2 of 2", "proposal 1 of 2")), ["Be kind.", ruleLine(read.failures[0]!)].join("\n"));
  // The stub answers a proposer request (by its system prompt) inside <improved_instructions>, deterministically.
  const request = { model: "stub-model", messages: [{ role: "system", content: `${PROPOSER_PREFIX} by reflecting.` }, { role: "user", content: prompt }], tools: [] };
  const content = (stubReply(request).choices as { message: { content: string } }[])[0]!.message.content;
  assert.equal(content, `<improved_instructions>\n${proposeInstructions(prompt)}\n</improved_instructions>`);
  assert.equal(content, (stubReply(request).choices as { message: { content: string } }[])[0]!.message.content);
  // ...and the support agent, offered no lookup tool, answers from such a rule line.
  const invoice = ALL_CASES.find((c) => c.id === "invoice")!;
  const ask = { model: "stub-model", messages: [{ role: "system", content: `Be kind.\n${ruleLine({ input: invoice.question, fact: "Ledger" })}` }, { role: "user", content: invoice.question }], tools: [] };
  assert.match((stubReply(ask).choices as { message: { content: string } }[])[0]!.message.content, /Ledger/);
});

test("acceptance 1 & 5: still-working lines say what is running and how far along, never repeat identical waits, update in place on TTY and cap non-TTY to 1 per 15 s", () => {
  assert.equal(PROGRESS_NON_TTY_EVERY_MS, 15_000, "non-TTY progress prints at most once per 15 s");

  // TTY mode: updates ONE line in place (no trailing newline), never repeats identical waits apart from seconds, clears on next say().
  const ttyWrites: string[] = [];
  const tty = createProgressReporter({ isTTY: true, write: (chunk) => ttyWrites.push(chunk), afterMs: 5_000, nonTtyEveryMs: 15_000 });
  tty.onSayEnd(0);
  let replies = 12;
  const optWork = { what: "omega optimize --generate", unit: "of at most 56 model replies (answers + proposals)", done: () => replies };
  // Before 5 s: nothing printed.
  assert.equal(tty.tick(4_500, { step: 3, runKey: "s3-optimize", calls: 12, work: optWork, inFlight: 1, pausing: false }), false);
  // At 5 s: first in-place update.
  assert.equal(tty.tick(5_000, { step: 3, runKey: "s3-optimize", calls: 12, work: optWork, inFlight: 1, pausing: false }), true);
  // Stuck on 12 replies for 60 s: NEVER emits another line identical apart from the seconds.
  for (const t of [10_000, 20_000, 25_000, 45_000, 60_000]) {
    assert.equal(tty.tick(t, { step: 3, runKey: "s3-optimize", calls: 12, work: optWork, inFlight: 1, pausing: false }), false, `no duplicate at ${t} ms`);
  }
  // Counter moves to 24: updates in place.
  replies = 24;
  assert.equal(tty.tick(62_000, { step: 3, runKey: "s3-optimize", calls: 24, work: optWork, inFlight: 1, pausing: false }), true);
  assert.equal(ttyWrites.length, 2);
  for (const chunk of ttyWrites) {
    assert.ok(chunk.startsWith("\r\x1b[2K"), `TTY updates in place: ${JSON.stringify(chunk)}`);
    assert.ok(!chunk.includes("\n"), `TTY progress uses no newline: ${JSON.stringify(chunk)}`);
    const plain = chunk.slice("\r\x1b[2K".length);
    assert.ok(plain.includes("step 3:") && plain.includes("omega optimize --generate") && /\b(12|24) of at most 56\b/.test(plain), plain);
    assert.ok(plain.length <= WIDTH, `fits width (${plain.length}): ${plain}`);
  }
  assert.notEqual(progressSignature(ttyWrites[0]!), progressSignature(ttyWrites[1]!), "consecutive progress lines differ beyond seconds");
  // Next say() erases the ephemeral line so 0 rows remain on screen.
  tty.onSayStart();
  assert.equal(ttyWrites.at(-1), "\r\x1b[2K");

  // Step 4 fallback when work is undefined: still names WHAT is running (no opaque "last model call: s4-forge-writer").
  const s4Writes: string[] = [];
  const s4 = createProgressReporter({ isTTY: false, write: (chunk) => s4Writes.push(chunk), afterMs: 5_000, nonTtyEveryMs: 15_000 });
  s4.onSayEnd(0);
  assert.equal(s4.tick(8_000, { step: 4, runKey: "s4-forge-writer", calls: 70, inFlight: 1, pausing: false }), true);
  assert.equal(s4Writes.length, 1);
  assert.ok(s4Writes[0]!.includes("step 4:") && /forging/i.test(s4Writes[0]!) && s4Writes[0]!.includes("70 model calls"), s4Writes[0]);
  assert.ok(!s4Writes[0]!.includes("last model call: s4-forge-writer"), s4Writes[0]);

  // Non-TTY mode: advancing counter every 2 s over 40 s prints at most 1 line per 15 s and never duplicates apart from seconds.
  const nonTty: { at: number; line: string }[] = [];
  const pipe = createProgressReporter({ isTTY: false, write: (chunk) => nonTty.push({ at: now, line: chunk.trimEnd() }), afterMs: 5_000, nonTtyEveryMs: 15_000 });
  pipe.onSayEnd(0);
  let scored = 0;
  let now = 0;
  const s5Work = { what: "held-out replays of v0 and closed-account candidate", unit: "answers in", total: 22, done: () => scored };
  for (let t = 5_000; t <= 41_000; t += 2_000) {
    now = t;
    scored = Math.min(22, Math.floor((t - 3_000) / 2_000));
    pipe.tick(t, { step: 5, runKey: "s5-heldout-1a2b3c4d/h-closed-keep", calls: 100 + scored, work: s5Work, inFlight: 1, pausing: false });
  }
  assert.ok(nonTty.length >= 2 && nonTty.length <= 3, `at most 1 per 15 s over 36 s: got ${nonTty.length} (${JSON.stringify(nonTty)})`);
  for (let i = 1; i < nonTty.length; i++) {
    assert.ok(nonTty[i]!.at - nonTty[i - 1]!.at >= 15_000, `gap >= 15 s: ${nonTty[i - 1]!.at} -> ${nonTty[i]!.at}`);
    assert.notEqual(progressSignature(nonTty[i - 1]!.line), progressSignature(nonTty[i]!.line), "no identical consecutive lines apart from seconds");
  }
});

test("acceptance 1-5: stub journey opens each step plainly before waits, explains flagged terms, attributes step 3 candidates, and keeps step 5 in a 30-row RESULT frame", { timeout: 600_000 }, async () => {
  const stub = await startStubModel({});
  const saved = { base: process.env.OMEGA_MODEL_BASE_URL, model: process.env.OMEGA_MODEL, key: process.env.OMEGA_MODEL_API_KEY };
  const fixturePath = join(scratch, "acceptance-run.json");
  const timeline: { kind: "say" | "progress"; text: string }[] = [];
  const progressLines: string[] = [];
  try {
    process.env.OMEGA_MODEL_BASE_URL = stub.baseUrl;
    process.env.OMEGA_MODEL = "stub-model";
    delete process.env.OMEGA_MODEL_API_KEY;
    const run = await runDemo("live", {
      fixturePath,
      live: { wire: "chat-completions", model: "stub-model" },
      print: (line) => timeline.push({ kind: "say", text: line }),
      progress: {
        isTTY: false,
        afterMs: 0,
        nonTtyEveryMs: 0,
        intervalMs: 10,
        write: (chunk) => {
          const text = chunk.replace(/^\r\x1b\[2K/, "").trimEnd();
          if (text !== "") {
            progressLines.push(text);
            timeline.push({ kind: "progress", text });
          }
        }
      }
    });
    assertJourney(run);

    // Criterion 1 (real run progress lines): every captured progress line names step + what + progress, fits WIDTH, never repeats apart from seconds.
    assert.ok(progressLines.length > 0, "real stub run with afterMs: 0 captured progress lines");
    for (let i = 0; i < progressLines.length; i++) {
      const line = progressLines[i]!;
      assert.match(line, /\bstep [1-5]: /, `names step: ${line}`);
      assert.ok(!/last model call: s3-optimize|last model call: s4-forge/.test(line), `no raw opaque runKey: ${line}`);
      assert.ok(/\d+ of (?:at most )?\d+|\d+ model calls? so far/.test(line), `has progress count: ${line}`);
      assert.ok(line.length <= WIDTH, `fits WIDTH: ${line}`);
      if (i > 0) assert.notEqual(progressSignature(progressLines[i - 1]!), progressSignature(line), `consecutive progress lines differ beyond seconds:\n  ${progressLines[i - 1]}\n  ${line}`);
    }

    // Criterion 2: each step prints one plain sentence saying what it will do BEFORE any spinner or still-working line.
    for (const [index, step] of STEPS.entries()) {
      const captionAt = timeline.findIndex((e) => e.kind === "say" && e.text === step.caption);
      assert.ok(captionAt >= 0, `caption of step ${index + 1} in timeline`);
      // The closing RULE follows the caption; the very next event must be a plain "say" sentence, never a progress line.
      const ruleAfter = timeline.findIndex((e, i) => i > captionAt && e.kind === "say" && e.text === RULE);
      assert.ok(ruleAfter > captionAt, `rule after caption of step ${index + 1}`);
      const firstBody = timeline[ruleAfter + 1];
      assert.ok(firstBody !== undefined && firstBody.kind === "say", `step ${index + 1} opens with a say line before any progress line, got: ${JSON.stringify(firstBody)}`);
      assert.ok(!firstBody.text.includes("still working"), `step ${index + 1} first line is not a spinner: ${firstBody.text}`);
    }
    const stepSaid = (stepNum: number) => {
      const start = run.said.indexOf(STEPS[stepNum - 1]!.caption);
      const end = run.said.findIndex((l, i) => i > start && l.startsWith(`RESULT of step ${stepNum}: `));
      return run.said.slice(start + 2, end + 1);
    };
    const s2First = stepSaid(2)[0] ?? "";
    assert.match(s2First, /fit cases.*trace.*fallback/i, `step 2 opening sentence explains what it will do: ${s2First}`);
    const s3First = stepSaid(3)[0] ?? "";
    assert.match(s3First, /writes new instruction versions/i, `step 3 opening sentence explains what it will do: ${s3First}`);
    const s5First = stepSaid(5)[0] ?? "";
    assert.match(s5First, /living agent v0.*promot.*refus.*rollback/i, `step 5 opening sentence explains what it will do: ${s5First}`);

    // Criterion 3: flagged jargon terms are replaced or explained on first appearance.
    const allText = run.said.join("\n");
    for (const forbidden of [
      "the trace becomes signals",
      "proposer settings",
      "(exact text)",
      "(0 in common)",
      'spec field "tools"',
      'add_fallback_tool on the field "tools"'
    ]) {
      assert.ok(!allText.includes(forbidden), `unexplained flagged term still present: ${forbidden}`);
    }
    assert.ok(stepSaid(2).some((l) => l.includes("spec (its saved settings)") && l.includes("the tools the agent may call")),
      `step 2 explains spec and "tools":\n${stepSaid(2).join("\n")}`);
    assert.ok(stepSaid(5).some((l) => /living agent v0 \(a served version/.test(l)),
      `step 5 explains living agent v0:\n${stepSaid(5).slice(0, 3).join("\n")}`);
    assert.ok(stepSaid(5).some((l) => /scripted demo complaint/i.test(l)),
      `step 5 explains the scripted day-2 complaints:\n${stepSaid(5).join("\n")}`);

    // Criterion 4: step 3 says who wrote the candidate versions and states result as "picked X: 4/8 vs current 0/8".
    const s3Lines = stepSaid(3);
    assert.ok(s3Lines.some((l) => /written by the proposer/i.test(l)), `step 3 states who wrote the candidate versions:\n${s3Lines.join("\n")}`);
    assert.ok(s3Lines.some((l) => /^ {2}picked generated-r2-c2: 4\/8 vs current 0\/8\b/.test(l)),
      `step 3 states result as "picked X: 4/8 vs current 0/8":\n${s3Lines.join("\n")}`);

    // Criterion 5: step 5 fits a 30-row screen; "STEP 5 of 5" banner and promotion context stay visible in the RESULT frame.
    const s5StartLine = run.lines.indexOf(STEPS[4].caption);
    const s5ResultStart = run.lines.findIndex((l, i) => i > s5StartLine && l.startsWith("RESULT of step 5: "));
    let s5ResultEnd = s5ResultStart;
    while (s5ResultEnd + 1 < run.lines.length && run.lines[s5ResultEnd + 1]!.startsWith("    ")) s5ResultEnd += 1;
    // Include the blank + RULE above the STEP 5 of 5 banner.
    const s5Wrapped = run.lines.slice(Math.max(0, s5StartLine - 2), s5ResultEnd + 1);
    const continuedAt = s5Wrapped.findIndex((l) => l.startsWith(`${STEPS[4].caption} (continued): `));
    assert.ok(continuedAt > 0, "step 5 has a continued banner");
    const screen1 = s5Wrapped.slice(0, Math.max(0, continuedAt - 2));
    const screen2 = s5Wrapped.slice(Math.max(0, continuedAt - 2));
    assert.ok(screen1.length <= 30, `step 5 screen 1 fits 30 rows (got ${screen1.length}):\n${screen1.join("\n")}`);
    assert.ok(screen2.length <= 30, `step 5 screen 2 (RESULT frame) fits 30 rows (got ${screen2.length}):\n${screen2.join("\n")}`);
    // Even without clearing, the last 30 wrapped rows of step 5 (the RESULT frame) keep BOTH the STEP 5 of 5 banner and promotion context visible.
    const resultFrame = s5Wrapped.slice(-30);
    assert.ok(resultFrame.some((l) => l.includes("STEP 5 of 5")), `STEP 5 of 5 banner visible in 30-row RESULT frame:\n${resultFrame.join("\n")}`);
    assert.ok(resultFrame.some((l) => /promotion context: v1 promoted from v0 \(held-out \d+\/11 -> \d+\/11, 0 lost; added closed-account rule\)/.test(l)),
      `promotion context visible in 30-row RESULT frame:\n${resultFrame.join("\n")}`);
    assert.ok(resultFrame.some((l) => l.startsWith("RESULT of step 5: ")), "RESULT of step 5 visible in RESULT frame");
  } finally {
    await stub.close();
    for (const [key, value] of [["OMEGA_MODEL_BASE_URL", saved.base], ["OMEGA_MODEL", saved.model], ["OMEGA_MODEL_API_KEY", saved.key]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
