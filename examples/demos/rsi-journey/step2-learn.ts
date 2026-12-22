// STEP 2 of 5 - A failing tool gets a fallback the proposer chooses from the agent's registered tools.
// Live fallback selection (packages/core/src/agent-self-modification.ts): with criteria.fallbackSelection
// "live" and options.availableTools set to the tools registered with the agent's runtime, proposeAgentSpecModification
// scores each registered tool against the failed calls (the input fields they passed, the failing tool's name and
// description terms) and adds the best one once the failures reach toolFailureThreshold, with its reason. The step
// prints the chosen tool and that reason verbatim. When live selection proposes nothing for this fixture, the step
// keeps the configured path (fallbackTools) and says so on screen. Ported from examples/demos/rsi-a (steps a-c and
// its CLI learning flow). The agent runs on the 6 fit cases with a trace; search_kb fails the same way
// again and again; the trace becomes modification signals; the signals propose ONE spec change (a
// fallback tool); a person reviews the learning item through the shipped CLI; the candidate is measured
// on the held-out cases and the held-out gate (shipped CLI and core) decides. Shipped API only.
import { writeFileSync } from "node:fs";
import {
  applyAgentSpecModification,
  deriveAgentSpecModificationSignalsFromTrace,
  proposeAgentSpecModification,
  toolFailureEvidenceFromRun,
  type AgentSpec,
  type AgentSpecModificationCriteria,
  type AgentSpecModificationProposal,
  type TraceEvent
} from "@omega/core";
import { BASE_TOOLS, DEADLINE_TOOL, FAQ_CACHE, FIT, HELD_OUT, KB, KB_ERROR, measure, passCount, score, type CaseRun, type Results } from "./agent.ts";
import { AT, at, omega, type StepContext, type StepReport } from "./journey.ts";

/** The trace events of failed calls of one tool. */
const failedCalls = (events: readonly TraceEvent[], name: string) =>
  events.filter((e) => e.kind === "tool.finished" && e.data["ok"] === false && e.data["name"] === name);
const errorOf = (event: TraceEvent) => String(event.data["error"] ?? "");
/** 8 hex characters, as step 5 prints its version hashes. */
const short = (hash: string) => hash.replace(/^sha256:/, "").slice(0, 8);
/** What omega learning makes from a learning item (the product's name: learning artifacts, LearningArtifactMaterializedKind). */
export const ARTIFACTS = "learning artifacts";
const list = (tools: readonly string[] | undefined) => `[${(tools ?? []).join(", ")}]`;

/**
 * Omega builds the changed spec only after the gate promotes, so the candidate is measured from a preview
 * of the proposal's typed change: the same edit applyAgentSpecModification makes (as rsi-a's preview()).
 */
function preview(spec: AgentSpec, proposal: AgentSpecModificationProposal): AgentSpec {
  return proposal.changes.reduce<AgentSpec>((next, change) => {
    if (change.detail.kind === "add_fallback_tool") {
      const tools = next.tools ?? [];
      return tools.includes(change.detail.fallbackTool) ? next : { ...next, tools: [...tools, change.detail.fallbackTool] };
    }
    throw new Error(`preview handles add_fallback_tool only, not ${change.kind}`);
  }, spec);
}

/**
 * Step 2's omega CLI commands (no model call), on one counter for the whole step: the learning flow, then the gate.
 * Its total starts with the 4 setup commands and updates as soon as queue-reviews reports how many reviews exist.
 */
interface CliCounter {
  done: number;
  work(what: string, total?: number): { what: string; unit: string; total?: number; done: () => number; callsAtStart: number };
}

/** The shipped CLI's human-review flow on the failed trace (no model call): a learning item, approved and applied. */
async function learnFromTrace(ctx: StepContext, traceId: string, cli: CliCounter) {
  const env = ctx.relay.cliEnv(ctx.home);
  // The recording's progress line counts the step's CLI commands (no model call) on one counter for the whole step.
  const work = cli.work("omega learning", cli.done + 4);
  ctx.relay.work = work;
  const learning = async (...args: string[]) => {
    const run = await omega(["learning", ...args, "--json"], ctx.dir, env, 120_000);
    cli.done += 1;
    if (run.exit !== 0) throw new Error(`omega learning ${args[0]} exited ${run.exit}: ${(run.stdout + run.stderr).split("\n")[0]!.slice(0, 200)}`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return JSON.parse(run.stdout) as any;
  };
  const feedback = await learning("feedback-from-trace", traceId, "--spec", "omega.agent.json", "--trace-file", "traces.json");
  const item = feedback.capture.items[0] as { id: string; status: string };
  await learning("artifact-plan", item.id, "--spec", "omega.agent.json", "--out", "plan.json");
  await learning("materialize-plan", "plan.json", "--out", "materialized.json");
  const queued = (await learning("queue-reviews", "materialized.json")).reviews as { id: string; artifactKind: string }[];
  work.total = cli.done + 2 * queued.length;
  const approved: string[] = [];
  const applied: { artifactKind: string; status: string }[] = [];
  for (const review of queued) {
    approved.push((await learning("review-approve", review.id, "--reviewer-id", "support-lead", "--notes", "Checked against the incident.")).review.status as string);
    applied.push((await learning("review-apply", review.id, "--applied-by", "support-lead")).application as { artifactKind: string; status: string });
  }
  if (ctx.relay.work === work) ctx.relay.work = undefined;
  return { items: feedback.capture.items.length as number, item, queued, approved, applied };
}

/** The shipped `omega learn gate` on two held-out result files: exit 0 on promote, 1 on reject. */
async function cliGate(ctx: StepContext, baseline: Results, candidate: Results) {
  writeFileSync(at(ctx, "heldout.baseline.json"), JSON.stringify(baseline));
  writeFileSync(at(ctx, "heldout.candidate.json"), JSON.stringify(candidate));
  const run = await omega(["learn", "gate", "--baseline", "heldout.baseline.json", "--candidate", "heldout.candidate.json", "--label", "fallback-tool", "--json"],
    ctx.dir, ctx.relay.cliEnv(ctx.home), 120_000);
  let decision = "unreadable";
  try {
    decision = String((JSON.parse(run.stdout) as { decision?: unknown }).decision);
  } catch {
    // the exit code still decides
  }
  return { exit: run.exit, decision };
}

/**
 * Why a held-out case still fails, from the case's data and its own run: for a deadline case with no date
 * tool, no tool computes the date; when no tool holds the case's fact, the fact is in no tool; when a lookup
 * in the run returned the fact, the answer missed it; else the run's lookups did not return the fact.
 */
export function whyFailed(run: CaseRun, spec: AgentSpec): string {
  if (run.task.kind === "deadline" && !(spec.tools ?? []).includes(DEADLINE_TOOL)) return "no tool computes the date";
  const has = (text: unknown) => squash(String(text ?? "")).includes(squash(run.task.expect));
  if (!factInATool(run.task.expect)) return "the fact is in no tool";
  const returned = run.output.toolResults.some((r) => r.ok && has((r.content as { answer?: unknown } | null)?.answer));
  return returned ? "a lookup returned the fact, but the answer missed it" : "its lookups did not return the fact";
}

/** Whether any lookup tool (search_kb's articles or the FAQ cache) holds this fact; step 1 marks the cases where none does. */
export const factInATool = (expect: string) =>
  [...Object.values(KB), ...Object.values(FAQ_CACHE)].some((text) => squash(String(text ?? "")).includes(squash(expect)));

const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9@.]+/g, "");

export async function run(ctx: StepContext): Promise<StepReport> {
  const spec = ctx.state.spec;
  const baseline = ctx.state.heldOut;

  // a. The fit runs, traced: the same failure again and again. One line first says what the step does.
  await ctx.say(`this step runs the ${FIT.length} fit cases with a trace (a log of each call), proposes a fallback for any repeatedly failing tool, and gates it on the held-out cases`);
  const fit = await measure(ctx.relay, "s2-fit", spec, FIT, ctx.state.extraTools);
  const failures = failedCalls(fit.events, "search_kb");
  const timeouts = failures.filter((e) => errorOf(e).includes(KB_ERROR));
  const errors = new Set(failures.map(errorOf));
  const timeoutRuns = fit.runs.filter((r) => r.output.toolResults.some((t) => t.name === "search_kb" && !t.ok && String(t.error ?? "").includes(KB_ERROR)));
  const sameError = errors.size === 1 ? "the same error each time" : `${errors.size} different errors`;
  await ctx.say(`the agent on the ${FIT.length} fit cases, traced: ${score(fit.results)} passed`);
  const failedRuns = fit.runs.filter((r) => r.output.toolResults.some((t) => t.name === "search_kb" && !t.ok));
  await ctx.say(`search_kb failed ${failures.length} times in ${failedRuns.length} of the ${FIT.length} runs (one run can call it more than once), ` +
    (errors.size === 1 ? `${sameError}: "${[...errors][0]}"` : `${timeouts.length} of them "${KB_ERROR}"`));

  // b. Trace -> signals -> one proposed change. Live selection: the proposer chooses the fallback among the tools
  // registered with the agent's runtime (the ones measure() gives it), from the failed calls' evidence.
  const signals = {
    ...deriveAgentSpecModificationSignalsFromTrace(fit.events),
    toolFailureEvidence: fit.runs.flatMap((r) => toolFailureEvidenceFromRun(r.output))
  };
  const registered = [...BASE_TOOLS, ...ctx.state.extraTools];
  const live = { toolFailureThreshold: 2, fallbackSelection: "live" } as const satisfies AgentSpecModificationCriteria;
  const liveProposal = proposeAgentSpecModification(spec, signals, live, { proposedAt: AT, availableTools: registered });
  const liveChange = liveProposal.changes.find((c) => c.detail.kind === "add_fallback_tool");
  // Only when live selection proposes no usable fallback: the configured path (an operator-set fallbackTools table).
  const usedLive = liveChange !== undefined;
  const criteria: AgentSpecModificationCriteria = usedLive ? live : { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } };
  const proposal = usedLive ? liveProposal : proposeAgentSpecModification(spec, signals, criteria, { proposedAt: AT });
  const [change] = proposal.changes;
  const candidateSpec = preview(spec, proposal);
  const signalled = signals.toolFailures?.["search_kb"] ?? 0;
  const t = criteria.toolFailureThreshold!;
  await ctx.say(`omega counts the failures in the trace: search_kb failed ${signalled} times, ${signalled > t ? "over" : signalled === t ? "at" : "below"} ` +
    `the proposer's threshold of ${t} (it proposes a change at ${t} or more)`);
  if (usedLive) await ctx.say(`live selection: omega scores the ${registered.length} tools registered with the agent against the failed calls (code, no model call): [${registered.map((r) => r.name).join(", ")}]`);
  const changeSummary = change === undefined
    ? "no change"
    : change.detail.kind === "add_fallback_tool"
      ? `add a fallback tool to its "${change.field}" list (the tools the agent may call)`
      : `${change.kind.replace(/_/g, " ")} on its "${change.field}" setting`;
  await ctx.say(`the proposer's output: ${proposal.changes.length} change to the agent's spec (its saved settings): ${changeSummary}`);
  if (change?.detail.kind === "add_fallback_tool") {
    const selection = change.detail.selection;
    await ctx.say(`its chosen tool: ${change.detail.fallbackTool}` + (selection !== undefined
      ? ` (fit ${selection.score}, scored against ${selection.candidates} other registered tool${selection.candidates === 1 ? "" : "s"})`
      : ""));
  }
  if (change !== undefined) await ctx.say(`its reason, as the proposer wrote it: ${change.reason}`);
  if (!usedLive) {
    const refusal = liveProposal.fallbackRefusals?.[0];
    await ctx.say(`live selection, from the ${registered.length} tools registered with the agent, proposed no fallback${refusal !== undefined ? ` (${refusal.code}): ${refusal.reason}` : ""}`);
    await ctx.say("so this take falls back to the operator's backup tool map (configured as search_kb -> search_faq_cache)");
  }
  await ctx.say(`diff:  - tools ${list(spec.tools)}   + tools ${list(candidateSpec.tools)}`);

  // The same failed trace through the shipped CLI: a learning item, reviewed by a person, applied.
  writeFileSync(at(ctx, "omega.agent.json"), JSON.stringify(spec, null, 2));
  writeFileSync(at(ctx, "traces.json"), JSON.stringify(fit.events));
  const failedRun = timeoutRuns[0] ?? fit.runs[0]!;
  const cli: CliCounter = {
    done: 0,
    work: (what, total) => ({ what, unit: "step-2 CLI commands done (no model call)", ...(total !== undefined ? { total } : {}), done: () => cli.done, callsAtStart: ctx.relay.calls })
  };
  const learned = await learnFromTrace(ctx, failedRun.output.traceId ?? "", cli);
  const appliedCount = learned.applied.filter((a) => a.status === "applied").length;
  const kinds = [...new Set(learned.applied.filter((a) => a.status === "applied").map((a) => a.artifactKind.replace(/_/g, " ")))];
  // The candidate measured below is the spec with the proposal's change (preview()); no artifact is part of it.
  const fallbackName = change?.detail.kind === "add_fallback_tool" ? change.detail.fallbackTool : "the proposed change";
  await ctx.say(`aside: omega learning also turned the failure into ${appliedCount} ${appliedCount === 1 ? ARTIFACTS.replace(/s$/, "") : ARTIFACTS} ` +
    `(${kinds.join(", ")}; approved here by the script); ${appliedCount === 1 ? "it is" : "they are"} not part of the agent measured below`);

  // c. The candidate on the held-out cases; the held-out gate decides (shipped CLI and core).
  const candidate = await measure(ctx.relay, "s2-candidate-heldout", candidateSpec, HELD_OUT, ctx.state.extraTools);
  const nowPassing = HELD_OUT.filter((c) => !baseline[c.id]?.passed && candidate.results[c.id]?.passed).map((c) => c.id);
  await ctx.say(`the candidate on the ${HELD_OUT.length} held-out cases: ${score(baseline)} -> ${score(candidate.results)}; now passing: ${nowPassing.join(", ") || "none"}`);
  const still = candidate.runs.filter((r) => !r.passed).map((r) => `${r.task.id} (${whyFailed(r, candidateSpec)})`);
  if (nowPassing.length > 0) {
    await ctx.say(`so the gain (${nowPassing.join(", ")}) comes from the spec change, the added ${fallbackName}, not from the ${ARTIFACTS}`);
  }
  if (still.length > 0) await ctx.say(`still failing: ${still.join(", ")}`);
  ctx.relay.work = cli.work("omega learn gate", cli.done + 1);
  const gateCli = await cliGate(ctx, baseline, candidate.results).finally(() => {
    cli.done += 1;
    ctx.relay.work = undefined;
  });
  const applied = applyAgentSpecModification(spec, proposal, { baseline, candidate: candidate.results, at: AT });
  const g = applied.gate;
  await ctx.say(`the gate's rule: promote only with ${g.maxRegressions === 0 ? "no" : `at most ${g.maxRegressions}`} regressions and a net gain of at least ${g.minNetImprovement} held-out case`);
  await ctx.say(`gate: ${applied.decision === "promote" ? "promoted" : "refused"} (omega learn gate decision "${gateCli.decision}", exit ${gateCli.exit}); ` +
    `improved ${g.improved.length}, regressed ${g.regressed.length}, net ${g.netImprovement}`);
  // Names for the hashes: step 5 deploys the spec steps 3 and 4 build on this one as v0, and numbers versions from there.
  await ctx.say(`the agent's spec changed: hash ${short(applied.rollback.priorSpecFingerprint)} (step-1 agent) -> ` +
    `${short(applied.rollback.resultSpecFingerprint)} (step-2 agent); step 5 deploys the agent from step 4 as v0`);

  const promoted = applied.decision === "promote";
  const checks = {
    // The repeated failure the proposal learns from: the outage reached the proposer's threshold, in one run
    // or in several (a model may retry the lookup in the same run, or look up a payment article for any case).
    failedOverThreshold: timeouts.length >= t && (signals.toolFailures?.["search_kb"] ?? 0) >= t,
    oneChange: proposal.changes.length === 1 && change?.field === "tools" && change.detail.kind === "add_fallback_tool",
    // The fallback is a registered tool: live selection only picks from them, and the configured one is registered too.
    fallbackRegistered: change?.detail.kind === "add_fallback_tool" && registered.some((r) => r.name === fallbackName),
    cliLearningReviewed: learned.items >= 1 && learned.approved.length > 0 && learned.approved.every((s) => s === "approved") &&
      learned.applied.length > 0 && learned.applied.every((a) => a.status === "applied"),
    decisionPromote: promoted && g.netImprovement >= 1,
    cliGateExit0: gateCli.exit === 0 && gateCli.decision === "promote",
    noRegressions: g.regressed.length === 0,
    scoreImproved: passCount(candidate.results) > passCount(baseline)
  };
  if (promoted) {
    ctx.state.spec = applied.spec;
    ctx.state.heldOut = candidate.results;
    ctx.state.scores.push({ step: 2, score: score(candidate.results) });
  }
  ctx.state.gates.push({ step: 2, gate: "held-out gate", decision: promoted ? "passed" : "refused" });
  return {
    ok: Object.values(checks).every(Boolean),
    result: `held-out ${score(baseline)} -> ${score(candidate.results)}, gate ${promoted ? "promoted" : "refused"}, regressions ${g.regressed.length}`,
    checks,
    data: {
      fitPassed: passCount(fit.results),
      kbFailures: failures.length,
      kbTimeouts: timeouts.length,
      kbTimeoutRuns: timeoutRuns.length,
      signals,
      changes: proposal.changes.map((c) => ({ kind: c.kind, field: c.field })),
      fallbackSelection: usedLive ? "live" : "configured",
      fallback: { tool: fallbackName, reason: change?.reason ?? "", ...(change?.detail.kind === "add_fallback_tool" && change.detail.selection !== undefined
        ? { score: change.detail.selection.score, candidates: change.detail.selection.candidates } : {}) },
      ...(usedLive ? {} : { liveRefusals: (liveProposal.fallbackRefusals ?? []).map((r) => ({ code: r.code, reason: r.reason })) }),
      tools: applied.spec.tools,
      baselinePassed: passCount(baseline),
      candidatePassed: passCount(candidate.results),
      heldOut: candidate.results,
      decision: applied.decision,
      cliGateExit: gateCli.exit,
      improved: g.improved,
      regressed: g.regressed,
      netImprovement: g.netImprovement,
      specFingerprints: { prior: applied.rollback.priorSpecFingerprint, result: applied.rollback.resultSpecFingerprint },
      learningReviews: learned.queued.length,
      stillFailing: still
    }
  };
}
