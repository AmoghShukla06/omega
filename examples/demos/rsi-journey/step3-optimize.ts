// STEP 3 of 5 - Tune the instructions with omega optimize --generate. Generate mode
// (packages/cli/src/optimize-generate-command.ts, packages/core/src/optimization-generate.ts
// generateOptimizationCandidates) WRITES new instruction versions: each round, a proposer model reads the current
// best instructions, the fit cases they fail and each failing judge's feedback, and proposes improved instructions
// (reflective mutation); every proposal is scored on the FIT suite only; the plan's heldOutEvalSuites run once, after
// selection, for the current and the selected instructions, and are reported separately; then
// promoteGeneratedOptimizationCandidate runs the held-out adaptation gate and the replay (anti-forgetting) gate.
// Bounded and seeded here: GENERATE (2 rounds x 2 candidates, at most 4 proposer calls, a dollar bound, a fixed seed).
// Ported from examples/demos/rsi-b: the journey's FIT cases become an `omega.eval.json` suite (one output.regex judge
// per case: its feedback, "Output did not match /<fact>/", is what the proposer learns from), the HELD_OUT cases an
// `omega.heldout.json` suite. The CLI cannot load this demo's lookup tools, so it scores the instructions alone. The
// agent adopts the selected instructions only when the gate promotes them, and is then measured in-process, with its
// tools, on the held-out cases.
//
// Product rules this step relies on (verified in the source):
//   optimization-generate.ts: selection is on the fit results only, as AgentOptimizer selects: the highest-scoring
//     passed candidate with score >= baseline + minImprovement, else the baseline (the plan's first candidate).
//   optimization-generate.ts summarizeGeneratedOptimizationResult(): per round the generated candidates' fit scores,
//     the kept candidate and its diff vs the current instructions (instructionDiff), the best so far; heldOut with
//     usedInSelection false.
//   optimize-generate-command.ts: --json prints that summary and promotion { status, reason, heldOutGate, replayGate }.
//   evals.ts scoreJudge() "output.regex": case-sensitive RegExp test; reason "Output did not match /<pattern>/.".
import { readFileSync, writeFileSync } from "node:fs";
import { priceTokensUsd, type AgentSpec } from "@omega/core";
import { FIT, FIT_POLICY_RULE, HELD_OUT, measure, passCount, score, type EvalCase } from "./agent.ts";
import { at, omega, type StepContext, type StepReport } from "./journey.ts";
import type { Work } from "./relay.ts";

/**
 * The bar, a rule fixed before any score is seen: a version is adopted only when it passes at least 1 more
 * fit case than the current instructions. In the plan this is `minImprovement` = half of one fit case
 * (0.5 / fit cases): suite scores move in whole cases, so "score >= current + half a case" holds exactly when
 * the version passes at least 1 more case (and it stays exact in floating point). `minScore` is 0, so the
 * current version always passes its constraints and `omega optimize`'s "Accepted:" line says whether
 * another version was selected.
 */
/** What omega optimize does here, in one line: it writes new versions and keeps the best one that clears the bar. */
export const OPTIMIZE_CAPTION = "omega optimize --generate writes new instruction versions from the fit cases the current ones fail, and keeps the best one that clears the bar";
/** The bounds of the generate run: small, so the step fits the demo, and seeded. */
export const GENERATE = { rounds: 2, candidatesPerRound: 2, maxCalls: 4, budgetUsd: 0.5, seed: 128 } as const;
export const BAR_RULE = "adopt a version only if it passes at least 1 more fit case than the current instructions";
export const minImprovement = (fitCases: number) => 0.5 / fitCases;

/**
 * The text a correct answer contains verbatim. output.contains is case-sensitive, so the text keeps the
 * casing the tools and the policy use; a singular stem ("3 business day") also matches the plural.
 */
export const JUDGE_TEXT: Record<string, string> = {
  "reset-password": "45 minute",
  "refund-method": "7 business day",
  invoice: "Ledger",
  "duplicate-charge": "3 business day",
  chargeback: "disputes@brightdesk.example",
  "duplicate-form": "no form",
  "dispute-reply": "2 days",
  "deadline-weekday": "2026-11-19",
  "change-email": "20 minute",
  proration: "Daymeter",
  "failed-payment": "9 day",
  "unused-seats": "Seatback",
  "bank-transfer": "Wirepath",
  "deadline-oct-29": "2026-11-30"
};

/** The suite optimize selects on: the fit cases by default, never the held-out ones the step measures after. */
export function evalSuite(cases: readonly EvalCase[] = FIT, id = "brightdesk-support") {
  return {
    id,
    name: `Brightdesk support agent: ${cases.length} questions and the fact each answer must give`,
    cases: cases.map((c) => ({
      id: c.id,
      input: c.question,
      judges: [{ id: "fact", kind: "output.regex", params: { pattern: escapeRegex(JUDGE_TEXT[c.id]!) } }]
    }))
  };
}

/** A fact text as a regular expression that matches it literally. */
export const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What `omega optimize --generate --json` prints that this step reads (summarizeGeneratedOptimizationResult and the command's promotion). */
export interface GenerateReport {
  readonly accepted?: boolean;
  readonly selectedCandidateId?: string;
  readonly selectedScore?: number;
  readonly baselineCandidateId?: string;
  readonly baselineScore?: number;
  readonly candidates?: readonly { readonly id: string; readonly score: number; readonly passed: boolean }[];
  readonly stopReason?: string;
  readonly modelCalls?: number;
  readonly spentUsd?: number;
  readonly unpricedCalls?: number;
  readonly scoreClimb?: readonly number[];
  readonly rounds?: readonly {
    readonly round: number;
    readonly generated: readonly { readonly candidateId: string; readonly fitScore: number; readonly passed: boolean }[];
    readonly skipped: readonly { readonly call: number; readonly reason: string }[];
    readonly kept: readonly { readonly candidateId: string; readonly fitScore: number; readonly diff: readonly string[] }[];
    readonly bestCandidateId: string;
    readonly bestFitScore: number;
  }[];
  readonly heldOut?: { readonly usedInSelection?: boolean; readonly baselineScore: number; readonly selectedScore: number; readonly selectedCandidateId: string };
  readonly promotion?: { readonly status?: string; readonly reason?: string; readonly heldOutGate?: string; readonly replayGate?: string };
}

/** At most this many diff lines on screen; the rest are counted. */
export const DIFF_LINES = 3;

/**
 * The most model replies one generate run can take: up to `maxCalls` proposer calls, the fit cases for the current
 * instructions and for each proposal, and the held-out cases for the current and the selected instructions
 * (optimization-generate.ts: a skipped proposal is not scored; the replay gate reuses the fit results).
 */
export const maxReplies = (bounds: { readonly maxCalls: number }, fitCases: number, heldOutCases: number) =>
  bounds.maxCalls + fitCases * (1 + bounds.maxCalls) + 2 * heldOutCases;

/** How often the optimize progress line may take a new count: the recording's line repeats only when that count moves. */
export const PROGRESS_REFRESH_MS = 20_000;

/**
 * A count read afresh at most every `everyMs` (in between, the last one read), so a progress line on it moves at that
 * pace; also read afresh whenever `also()` changes (a relay retry starting or ending prints a line at once, and that
 * line must carry the count of that moment, not one up to 20 s old).
 */
export function throttledCount(read: () => number, everyMs = PROGRESS_REFRESH_MS, now: () => number = Date.now, also: () => unknown = () => 0): () => number {
  let value = 0;
  let readAt = Number.NEGATIVE_INFINITY;
  let seen: unknown;
  return () => {
    const t = now();
    const token = also();
    if (t - readAt >= everyMs || token !== seen) {
      value = read();
      readAt = t;
      seen = token;
    }
    return value;
  };
}

/** The recording's progress line during omega optimize: model replies so far (both kinds), out of the run's most. */
export const optimizeWork = (most: number, replies: () => number, retries: () => unknown = () => 0): Work =>
  ({ what: "omega optimize --generate", unit: `of at most ${most} model replies (answers + proposals)`, done: throttledCount(replies, PROGRESS_REFRESH_MS, Date.now, retries) });

/** A suite score as the whole cases it stands for, e.g. 0.5 on 8 cases -> 4. */
const cases = (score: number, total: number) => Math.round(score * total);

export async function run(ctx: StepContext): Promise<StepReport> {
  const { state } = ctx;
  const before = state.heldOut;
  const tools = state.spec.tools ?? [];

  // The suites and the current version, as files the CLI reads. The CLI cannot load this demo's lookup tools
  // (it refuses tools the project does not declare), so the spec it scores names none.
  const suite = evalSuite(FIT);
  const heldOutSuite = evalSuite(HELD_OUT, "brightdesk-support-heldout");
  const n = suite.cases.length;
  const h = heldOutSuite.cases.length;
  const overlap = suite.cases.filter((c) => HELD_OUT.some((x) => x.id === c.id)).map((c) => c.id);
  writeFileSync(at(ctx, "omega.eval.json"), `${JSON.stringify(suite, null, 2)}\n`);
  writeFileSync(at(ctx, "omega.heldout.json"), `${JSON.stringify(heldOutSuite, null, 2)}\n`);
  const current = state.spec.instructions;
  writeFileSync(at(ctx, "omega.agent.json"), `${JSON.stringify({ id: state.spec.id, name: state.spec.name, instructions: current, model: ctx.relay.modelId }, null, 2)}\n`);
  const improvement = minImprovement(n);
  writeFileSync(at(ctx, "optimize.json"), `${JSON.stringify({
    id: "brightdesk-support-instructions",
    constraints: { minScore: 0, minImprovement: improvement, requireAllPassed: false, maxFailedSuites: 1 },
    evalSuites: ["omega.eval.json"],
    heldOutEvalSuites: ["omega.heldout.json"],
    candidates: [{ id: "current", spec: "omega.agent.json" }]
  }, null, 2)}\n`);
  const fitPolicy = FIT.filter((c) => c.kind === "policy");
  const g = GENERATE;
  // The dollar bound needs a price: omega prices a proposer call from its token counts and the model's price. For a
  // model omega has no price for, a dollar bound would stop the run after its first call ("unpriced-call"), so the
  // run is then bounded by --max-calls alone, and the screen says so.
  const priced = priceTokensUsd(1, 1, ctx.relay.choice.model) !== undefined || priceTokensUsd(1, 1, ctx.relay.modelId) !== undefined;
  await ctx.say(OPTIMIZE_CAPTION);
  await ctx.say(`each round a proposer model reads the current best instructions, the fit cases they fail and each judge's feedback ` +
    `("Output did not match /<fact>/"), and writes improved instructions; bounds: ${g.rounds} rounds x ${g.candidatesPerRound} candidates, ` +
    `at most ${g.maxCalls} proposer calls${priced ? ` and $${g.budgetUsd.toFixed(2)}` : ""}, seed ${g.seed}`);
  if (!priced) await ctx.say(`omega has no price for ${ctx.relay.choice.model}, so no dollar bound: --max-calls ${g.maxCalls} bounds the run`);
  // Two short caveats before the run; the rest follow the scores (and the end card's LIMITS).
  await ctx.say(`it scores every version on the ${n} fit cases only (an answer passes when it holds the case's fact text exactly, same letter case); ` +
    `the ${h} held-out cases run once, after selection, and are reported separately${overlap.length === 0 ? "; no case is in both sets" : ` (${overlap.length} in both sets)`}`);
  await ctx.say("it scores the instructions alone (the omega CLI cannot load this demo's lookup tools, so tool-dependent cases fail here even when the agent passed them in step 2)");
  // The one rule, printed before any score. The plan holds it as minImprovement (half a fit case, see BAR_RULE).
  await ctx.say(`the bar, set before scoring: ${BAR_RULE}`);
  await ctx.say(`running omega optimize --generate: scoring the current instructions (from steps 1-2) and up to ${g.maxCalls} new candidate versions written by the proposer model during this run, each on the ${n} fit cases`);
  const most = maxReplies(g, n, h);
  await ctx.say(`at most ${most} model replies: up to ${g.maxCalls} proposer calls (one version each) + up to ${most - g.maxCalls} agent answers scoring them`);

  // The recording's progress line counts the model replies the CLI has received (agent answers and proposals), with
  // a fresh count at most every 20 s: a few lines over the run, not one per reply.
  const repliesBefore = ctx.relay.finalsFor("s3-optimize");
  const retryState = () => [...ctx.relay.retrying.values()].map((r) => `${r.reason} ${r.attempt}/${r.of}`).join(",");
  ctx.relay.work = optimizeWork(most, () => ctx.relay.finalsFor("s3-optimize") - repliesBefore, retryState);
  const optimize = await omega(
    ["optimize", "--plan", "optimize.json", "--generate", "--rounds", String(g.rounds), "--candidates-per-round", String(g.candidatesPerRound),
      "--max-calls", String(g.maxCalls), ...(priced ? ["--budget-usd", String(g.budgetUsd)] : []), "--seed", String(g.seed), "--repeats", "1",
      "--selected-out", "selected.agent.json", "--json", ...ctx.relay.cliFlags("s3-optimize")],
    ctx.dir,
    ctx.relay.cliEnv(ctx.home)
  ).finally(() => (ctx.relay.work = undefined));
  let report: GenerateReport;
  try {
    report = JSON.parse(optimize.stdout) as GenerateReport;
  } catch {
    throw new Error(`omega optimize --generate exited ${optimize.exit} with no report: ${(optimize.stderr || optimize.stdout).split("\n")[0]!.slice(0, 200)}`);
  }
  const rounds = report.rounds ?? [];
  const baseFit = cases(report.baselineScore ?? 0, n);
  const bar = baseFit + 1;
  const fit = (score: number) => `${cases(score, n)}/${n}`;
  await ctx.say(`fit cases passed by the current instructions: ${baseFit}/${n} (instructions alone, no lookup tools); bar: ${baseFit}/${n} + 1 = ${bar}/${n}`);
  for (const round of rounds) {
    const scored = round.generated.map((c) => `${c.candidateId} ${fit(c.fitScore)}`);
    const skipped = round.skipped.map((s) => `call ${s.call} skipped (${s.reason})`);
    await ctx.say(`round ${round.round}: ${[...scored, ...skipped].join("; ") || "no proposal"}; best so far ${round.bestCandidateId} ${fit(round.bestFitScore)}`);
    for (const kept of round.kept) {
      const shown = kept.diff.slice(0, DIFF_LINES);
      const more = kept.diff.length - shown.length;
      await ctx.say(`new best ${kept.candidateId}; its diff vs the current instructions${more > 0 ? ` (first ${shown.length} of ${kept.diff.length} lines)` : ""}:`);
      for (const line of shown) await ctx.say(`    ${line}`);
    }
  }
  const spent = report.unpricedCalls ? `${report.unpricedCalls} unpriced call${report.unpricedCalls === 1 ? "" : "s"}` : `$${(report.spentUsd ?? 0).toFixed(4)}`;
  await ctx.say(`stopped: ${report.stopReason ?? "?"}; ${report.modelCalls ?? 0} proposer call${report.modelCalls === 1 ? "" : "s"}, ${spent}; ` +
    `fit score climb ${(report.scoreClimb ?? []).map((x) => fit(x)).join(" -> ")}`);
  // What the bound counts and what the replies count, from the report and the relay: the proposer calls are the only
  // calls --max-calls bounds; every version is scored on the fit cases, and the held-out cases run for the current
  // and (when one was selected) the selected instructions.
  const generatedCount = rounds.reduce((total, r) => total + r.generated.length, 0);
  const proposerCalls = report.modelCalls ?? 0;
  const heldOutRuns = report.heldOut === undefined ? 0 : report.accepted === true ? 2 : 1;
  const answers = n * (1 + generatedCount) + h * heldOutRuns;
  const replies = ctx.relay.finalsFor("s3-optimize") - repliesBefore;
  const kinds = `${proposerCalls} proposer call${proposerCalls === 1 ? "" : "s"} (bound: --max-calls ${g.maxCalls})`;
  const parts = `${n} fit x ${1 + generatedCount}${heldOutRuns > 0 ? ` + ${h} held-out x ${heldOutRuns}` : ""}`;
  await ctx.say(replies === proposerCalls + answers
    ? `${replies} model replies: ${kinds} + ${answers} agent answers (${parts})`
    : `${replies} model replies received; ${kinds}; the scoring needs ${answers} agent answers (${parts})`);
  const selectedId = report.selectedCandidateId ?? "current";
  const selectedFit = cases(report.selectedScore ?? 0, n);
  const selectedCleared = report.accepted === true && selectedId !== "current" && selectedFit >= bar;
  await ctx.say(selectedCleared
    ? `picked ${selectedId}: ${selectedFit}/${n} vs current ${baseFit}/${n} on the fit cases (written by the proposer in this run; >= bar ${bar}/${n})`
    : `picked current: ${baseFit}/${n} (none of the ${generatedCount} proposer-written versions cleared bar ${bar}/${n} on the fit cases)`);
  // The caveats on the fit set, after the scores they qualify.
  const heldOutPolicy = HELD_OUT.filter((c) => c.kind === "policy").length;
  await ctx.say(`the fit set has ${fitPolicy.length - heldOutPolicy} more policy cases than the held-out set (${fitPolicy.length}, not ${heldOutPolicy}): ${FIT_POLICY_RULE}`);
  const held = report.heldOut;
  const heldBase = held === undefined ? undefined : cases(held.baselineScore, h);
  const heldSel = held === undefined ? undefined : cases(held.selectedScore, h);
  if (held !== undefined) {
    await ctx.say(`held-out, instructions alone (no lookup tools; not used in selection): current ${heldBase}/${h}, ` +
      `${held.selectedCandidateId === "current" ? "selected = current" : `${held.selectedCandidateId}`} ${heldSel}/${h}`);
  }
  const selectedSpec = JSON.parse(readFileSync(at(ctx, "selected.agent.json"), "utf8")) as Pick<AgentSpec, "instructions">;
  // Facts of the fit (practice) cases that the selected version writes into its instructions and the current ones do
  // not hold: answers pasted in, not a rule that carries over. The held-out score says whether it generalises.
  const pasted = selectedCleared ? FIT.map((c) => JUDGE_TEXT[c.id]!).filter((fact) => selectedSpec.instructions.includes(fact) && !current.includes(fact)) : [];
  if (pasted.length > 0 && heldBase !== undefined && heldSel !== undefined) {
    await ctx.say(`${selectedId} pastes the facts of ${pasted.length} fit (practice) case${pasted.length === 1 ? "" : "s"} into its instructions, e.g. "${pasted[0]}"; ` +
      (heldSel <= heldBase ? `held-out ${heldSel === heldBase ? `stays ${heldSel}/${h}` : `${heldBase}/${h} -> ${heldSel}/${h}`}, so it does not generalise`
        : `held-out still rises ${heldBase}/${h} -> ${heldSel}/${h}`));
  }
  const promotion = report.promotion ?? {};
  const promoted = promotion.status === "promoted";
  // One plain decision line, from the gates' verdicts and the held-out scores; the replay gate only when it refused.
  const heldOutMove = heldBase === undefined ? "" : ` (${heldBase}/${h} -> ${heldSel}/${h}, no tools)`;
  const heldOutRefused = promotion.heldOutGate === "reject";
  const replayRefused = promotion.replayGate === "reject";
  const why = [
    ...(heldOutRefused ? [heldSel !== undefined && heldBase !== undefined && heldSel <= heldBase
      ? `${selectedId} did not improve held-out${heldOutMove}` : `${selectedId} failed the held-out check${heldOutMove}`] : []),
    ...(replayRefused ? [`it fails fit cases the current instructions pass`] : [])
  ];
  const exitNote = optimize.exit === 0 ? "" : `; omega optimize exited ${optimize.exit}`;
  await ctx.say(promoted && selectedCleared
    ? `the gate adopted ${selectedId}: it improved the held-out cases${heldOutMove} and fails no fit case the current instructions pass${exitNote}`
    : !selectedCleared
      ? `the gate had nothing to adopt: no version cleared the bar, so the current instructions stay${exitNote}`
      : why.length > 0
        ? `the gate kept the current instructions: ${why.join("; ")}${exitNote}`
        : `the gate kept the current instructions (${promotion.status ?? "no decision"}${promotion.reason ? `: ${promotion.reason}` : ""})${exitNote}`);

  // The product outcome, whichever instructions a model writes: the agent adopts the selected instructions only
  // when the gate promotes them (and then measures them with its tools on the held-out cases); otherwise it keeps
  // its current instructions. What the proposer writes, and how far it climbs, is the model's.
  const adopted: AgentSpec = promoted && selectedCleared ? { ...state.spec, instructions: selectedSpec.instructions } : state.spec;
  const changed = adopted !== state.spec;
  let heldOutResults = before;
  let regressions: string[] = [];
  let nowPassing: string[] = [];
  if (changed) {
    const heldOut = await measure(ctx.relay, "s3-heldout", adopted, HELD_OUT, state.extraTools);
    heldOutResults = heldOut.results;
    regressions = Object.entries(before).filter(([id, r]) => r.passed && heldOut.results[id]?.passed !== true).map(([id]) => id);
    nowPassing = HELD_OUT.filter((c) => !before[c.id]?.passed && heldOut.results[c.id]?.passed).map((c) => c.id);
    await ctx.say(`adopted the ${selectedId} instructions; the agent keeps its tools [${tools.join(", ")}]`);
    await ctx.say(`the agent with its tools on the held-out cases: ${score(before)} -> ${score(heldOut.results)}; now passing: ${nowPassing.join(", ") || "none"}; ` +
      `regressions ${regressions.length}`);
  } else {
    // The held-out score with the lookup tools is the agent's last measurement (unchanged spec); the score above is without them.
    await ctx.say(`kept the current instructions and tools [${tools.join(", ")}]`);
    await ctx.say(`with its tools the agent still passes ${score(before)} held-out cases` +
      `${heldBase === undefined ? "" : ` (the ${heldBase}/${h} above: instructions alone, no tools)`}`);
  }

  // What the CLI read: the plan's fit suites and their case ids, read back from the files it was given.
  const plan = JSON.parse(readFileSync(at(ctx, "optimize.json"), "utf8")) as { evalSuites?: string[]; heldOutEvalSuites?: string[] };
  const idsOf = (files: readonly string[] | undefined) => (files ?? []).flatMap((file) =>
    (JSON.parse(readFileSync(at(ctx, file), "utf8")) as { cases?: { id: string }[] }).cases?.map((c) => c.id) ?? []);
  const scoredIds = idsOf(plan.evalSuites);
  const generated = rounds.flatMap((r) => r.generated);
  const best = Math.max(report.baselineScore ?? 0, ...generated.filter((c) => c.passed).map((c) => c.fitScore));
  const checks = {
    // Generate mode ran within its bounds and wrote at least one new version.
    generated: generated.length >= 1 && rounds.length <= g.rounds && (report.modelCalls ?? 0) <= g.maxCalls &&
      rounds.every((r) => r.generated.length + r.skipped.length <= g.candidatesPerRound),
    // Selection on the fit cases only: no held-out case is in the suite selection scored; held-out reported apart.
    selectedOnFitOnly: JSON.stringify([...scoredIds].sort()) === JSON.stringify(FIT.map((c) => c.id).sort()) &&
      !scoredIds.some((id) => HELD_OUT.some((x) => x.id === id)) &&
      JSON.stringify(idsOf(plan.heldOutEvalSuites).sort()) === JSON.stringify(HELD_OUT.map((c) => c.id).sort()),
    heldOutSeparate: held !== undefined && held.usedInSelection === false,
    // The bar as the product applied it: a version was accepted exactly when one passes at least 1 more fit case.
    barApplied: (report.accepted === true) === [{ fitScore: report.baselineScore ?? 0, passed: false }, ...generated].some((c) => c.passed && cases(c.fitScore, n) >= bar),
    outcome: selectedCleared ? (report.selectedScore ?? 0) === best : report.accepted === false && selectedSpec.instructions === current,
    // The agent changes only when the gate promotes.
    gateFollowed: changed === (promoted && selectedCleared) && (promotion.status === "promoted" || promotion.status === "blocked"),
    noRegressions: regressions.length === 0
  };
  const ok = Object.values(checks).every(Boolean);
  if (ok) {
    state.spec = adopted;
    state.heldOut = heldOutResults;
    state.scores.push({ step: 3, score: score(heldOutResults) });
  }
  state.gates.push({ step: 3, gate: "optimize --generate promotion gate", decision: promoted && selectedCleared ? "passed" : "refused" });
  return {
    ok,
    result: changed
      ? `held-out ${score(before)} -> ${score(heldOutResults)}; generated ${generated.length}, adopted ${selectedId} (${selectedFit}/${n} fit cases >= bar ${bar}/${n}), gate promoted`
      : `generated ${generated.length} version${generated.length === 1 ? "" : "s"}; ${selectedCleared ? `${selectedId} ${selectedFit}/${n} >= bar ${bar}/${n} on the fit cases` : `none >= bar ${bar}/${n}`}; ` +
        `gate ${promotion.status ?? "none"}; instructions unchanged, held-out ${score(before)}`,
    checks,
    data: {
      bar,
      suite: scoredIds,
      bounds: { ...g, budgetUsd: priced ? g.budgetUsd : null },
      rounds,
      selected: selectedId,
      accepted: report.accepted,
      stopReason: report.stopReason,
      proposerCalls: report.modelCalls,
      heldOutReport: held ?? null,
      promotion,
      exit: optimize.exit,
      heldOutBefore: passCount(before),
      heldOutAfter: passCount(heldOutResults),
      heldOut: heldOutResults,
      nowPassing,
      regressions,
      ...(ctx.mode === "live" ? { modelCalls: ctx.relay.callsFor("s3-") } : {})
    }
  };
}
