// STEP 4 of 5 - Give it a tool it is missing. Ported from examples/demos/rsi-e (lane/research/rsi-demo-e):
// the shipped tool forge of @omega/core (docs/public-docs/components/tool-forge.md).
//
// The agent may not do date math in its head and has no tool that computes a refund deadline, so the
// held-out case deadline-oct-29 fails. On the fit case deadline-weekday the agent calls forge_tool (a
// scripted reviewer approves the request, as in rsi-e); a model writes refund_deadline's code, tests and
// input schema; the forge runs the tests as node subprocesses in a LocalSandbox and adopts the tool only
// if they pass. A control (the accepted code forged again) is adopted, and a broken copy of the accepted
// code, forged with the same tests, is refused by them. The adopted tool joins the agent's tools and the
// held-out cases run again.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  LocalSandbox,
  RuntimeToolForge,
  createDiagnoseFromProvider,
  createIterativeCodegenFromProvider,
  runAgent,
  type AgentSpec,
  type ForgedTest,
  type IterativeCodegenOutput,
  type IterativeCodegenPort,
  type ToolApprovalHandler,
  type ToolDefinition,
  type ToolForgeResult
} from "@omega/core";
import { BASE_TOOLS, DEADLINE_RULE, DEADLINE_TOOL, FIT, HELD_OUT, deadlineToolName, deliveredOnOf, failing, grade, measure, passCount, ruleDeadline, score, useForgedDeadlineTool, type Measured } from "./agent.ts";
import { AT, type StepContext, type StepReport } from "./journey.ts";

/** What the forging run adds to the agent's instructions: when to ask the forge, and the contract grade() and step 5 rely on. */
export const FORGE_INSTRUCTIONS =
  `If you have no tool that computes a refund deadline and forge_tool is offered, call forge_tool once to make a refund-deadline tool, ` +
  `with a reason that states the rule (${DEADLINE_RULE}) and the contract: input deliveredOn, a date written YYYY-MM-DD; ` +
  `output a JSON object whose lastDay is the last day, written YYYY-MM-DD. Then call the tool it registers (the forge result names it) and answer with its lastDay.`;

/** One forge round as the forge's result keeps it (ForgeLoopResult.rounds, a ForgeAttempt). */
interface Round {
  readonly round: number;
  readonly verdict: "pass" | "fail";
  readonly tests: readonly ForgedTest[];
  readonly failedTests: readonly string[];
  readonly code: string;
  readonly sandboxResult: { readonly ok: boolean; readonly reason?: string };
}
const roundsOf = (result: unknown): readonly Round[] => (result as { rounds?: Round[] } | undefined)?.rounds ?? [];

/**
 * Changes to the accepted code its own tests should catch (after rsi-e); the first one that is refused is
 * shown. A model writes the code its own way (a comment may name the 30 days first, the weekend may be a
 * list), so a pattern that misses or changes nothing that runs moves on to the next one, and the last one
 * fits any code: the tool's own function, wrapped so every date it returns is one day late.
 */
const MUTATIONS: readonly { readonly label: string; readonly apply: (code: string) => string }[] = [
  { label: "29 days instead of 30", apply: (code) => code.replace(/\b30\b/g, "29") },
  { label: "no Saturday roll-over", apply: (code) => code.replace(/(==?=?)\s*6\b/g, "$1 99") },
  { label: "no Sunday roll-over", apply: (code) => code.replace(/(==?=?)\s*0\b/g, "$1 99") },
  { label: "no weekend roll-over", apply: (code) => code.replace(/\.get(UTC)?Day\(\)/g, ".get$1Date() * 0 + 3") },
  { label: "every date one day late", apply: dayLate }
];

/**
 * The accepted code, wrapped so each YYYY-MM-DD its entry function returns is a day later. The entry is the
 * function the node sandbox calls (forge-sandbox-runtime.ts nodeForgeEntrySymbol: `tool` when the code
 * defines it, else the first named function, else the first binding). The accepted code is kept unchanged in
 * an inner scope, so nothing is renamed (a comment that names the function cannot be hit).
 */
export function dayLate(code: string): string {
  const symbol = /\bfunction\s*\*?\s*tool\s*\(/.test(code) || /(?:const|let|var)\s+tool\s*=/.test(code)
    ? "tool"
    : /function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(code)?.[1] ?? /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(code)?.[1];
  if (symbol === undefined) return code;
  return [
    `function ${symbol}(input) {`,
    `  const late = (value) => typeof value === "string" && /^\\d{4}-\\d{2}-\\d{2}$/.test(value)`,
    `    ? new Date(Date.parse(value + "T00:00:00Z") + 86400000).toISOString().slice(0, 10)`,
    `    : Array.isArray(value) ? value.map(late)`,
    `    : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, late(v)])) : value;`,
    `  return late(${symbol}__accepted(input));`,
    `}`,
    `const ${symbol}__accepted = (function () {`,
    code,
    `;return ${symbol};`,
    `})();`
  ].join("\n");
}

/** The lastDay the case's successful deadline-tool call returned (or what it returned, when it has no lastDay). */
function lastDayOf(measured: Measured, id: string): string | undefined {
  // The last ok call (a model may call the tool again after a first try), and its lastDay, or else the first
  // date in what it returned (a model may name the output field its own way).
  const call = measured.runs.find((run) => run.task.id === id)?.output.toolResults.filter((r) => r.ok && r.name === deadlineToolName()).at(-1);
  if (call === undefined) return undefined;
  const day = (call.content as { lastDay?: unknown } | null | undefined)?.lastDay;
  if (typeof day === "string") return day;
  const text = JSON.stringify(call.content ?? null);
  return /\d{4}-\d{2}-\d{2}/.exec(text)?.[0] ?? text.slice(0, 60);
}

/**
 * The forged tool with the sandbox root taken out of its error text. A forged node body that throws puts
 * its script's absolute path (under a temp HOME) in the error, and that text would reach the next model
 * request, so a live run and its replay would differ. The value of a call is not changed.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function withoutRoot(tool: ToolDefinition<any, any>, root: string): ToolDefinition<any, any> {
  return {
    ...tool,
    execute: async (input, context) => {
      try {
        return await tool.execute(input, context);
      } catch (error) {
        throw new Error((error instanceof Error ? error.message : String(error)).split(root).join("<sandbox>"));
      }
    }
  };
}

export async function run(ctx: StepContext): Promise<StepReport> {
  const { state, relay } = ctx;
  const deadlineCase = HELD_OUT.find((c) => c.kind === "deadline")!;
  const fitCase = FIT.find((c) => c.kind === "deadline")!;
  const before = score(state.heldOut);
  const deadlineFailedBefore = state.heldOut[deadlineCase.id]?.passed === false;
  const delivered = deliveredOnOf(deadlineCase.question);
  const check = ruleDeadline(delivered);
  await ctx.say(`held-out now ${before}; ${deadlineCase.id} fails: no tool computes refund dates,`);
  await ctx.say("and the agent may not do date math in its head");
  await ctx.say(`${deadlineCase.id} asks: delivered on ${delivered}, what is the last day to ask for a refund?`);
  await ctx.say(`the rule: ${DEADLINE_RULE}`);

  // The forge, wired as rsi-e wires it: a model writes the tool (and diagnoses a failed round); the tests and
  // every call of the tool run as node subprocesses in a LocalSandbox without this process's environment.
  // The sandbox root is in the journey's HOME, so the tool still runs in step 5 (ctx.dir goes after this step).
  const root = join(ctx.home, "s4-forge-sandbox");
  mkdirSync(root, { recursive: true });
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
  const writerProvider = relay.provider("s4-forge-writer");
  const writerSpec: AgentSpec = { id: "tool-writer", name: "Tool writer", instructions: "Tool writer.", model: writerProvider.id };
  const writer = createIterativeCodegenFromProvider(writerProvider, writerSpec);
  const drafts: IterativeCodegenOutput[] = [];
  const codegen: IterativeCodegenPort = {
    generate: async (gap, skills, failures) => {
      const draft = await writer.generate(gap, skills, failures);
      drafts.push(draft);
      return draft;
    }
  };
  const forge = new RuntimeToolForge({
    codegen,
    diagnose: createDiagnoseFromProvider(writerProvider, writerSpec),
    maxIterations: 3,
    sandbox,
    pureBodiesInSandbox: true,
    now: () => AT
  });
  const outcomes: { readonly capability: string; readonly outcome: ToolForgeResult; readonly draft: IterativeCodegenOutput | undefined }[] = [];
  const forgeCall = forge.forge.bind(forge);
  forge.forge = async (input) => {
    const known = drafts.length;
    const outcome = await forgeCall(input);
    outcomes.push({ capability: input.capability, outcome, draft: drafts.length > known ? drafts.at(-1) : undefined });
    return outcome;
  };

  // The review gate on forge_tool: a scripted reviewer stands in for the person and approves.
  const reviewed: string[] = [];
  const reviewer: ToolApprovalHandler = (request) => {
    reviewed.push(String(request.arguments.capability ?? ""));
    return { approved: true, reviewerId: "demo-reviewer" };
  };
  const forgingSpec: AgentSpec = { ...state.spec, instructions: `${state.spec.instructions} ${FORGE_INSTRUCTIONS}` };
  const forging = await runAgent({ spec: forgingSpec, tools: [...BASE_TOOLS, ...state.extraTools] }, fitCase.question, {
    providers: [relay.provider(`s4-forge-agent/${fitCase.id}`)],
    toolForgeEngine: forge,
    approvalRequired: (tool) => (tool?.name === "forge_tool" ? "New code needs review before it is written." : undefined),
    approveTool: reviewer,
    streaming: "off",
    maxTurns: 8
  });
  const forgeCalls = forging.toolResults.filter((r) => r.name === "forge_tool").length;
  const adopted = [...outcomes].reverse().find((o) => o.outcome.adopted);
  const adoptedRound = roundsOf(adopted?.outcome.result).find((r) => r.verdict === "pass");
  // an adopted tool is registered under the final name the forge result reports (outcome.toolName),
  // whatever capability the model wrote; read that name, not the one the instructions asked for.
  const adoptedName = adopted?.outcome.toolName;
  const forged = adoptedName !== undefined ? forge.getRegisteredTool(adoptedName) : undefined;
  const draft = adopted?.draft;
  const fitPassed = grade(fitCase, forging);
  await ctx.say(forgeCalls > 0
    ? `on fit case ${fitCase.id} the agent called forge_tool for "${outcomes[0]?.capability ?? reviewed[0] ?? ""}"; the request was approved (here by the script)`
    : `on fit case ${fitCase.id} the agent did not call forge_tool`);
  const props = Object.keys(draft?.inputSchema ?? {});
  const testCount = adoptedRound?.tests.length ?? draft?.tests.length ?? 0;
  // Lines of code as written, not counting a trailing newline; "1 line", "n lines".
  const code = (adoptedRound?.code ?? "").replace(/\s+$/, "");
  const codeLines = code === "" ? 0 : code.split("\n").length;
  await ctx.say(`the model wrote the tool AND its tests: ${codeLines} line${codeLines === 1 ? "" : "s"} of code, ` +
    `${testCount} test${testCount === 1 ? "" : "s"}, input {${props.join(", ")}}`);
  const allRounds = outcomes.flatMap((o) => roundsOf(o.outcome.result));
  const roundText = allRounds.map((r) => `round ${r.round}: ${r.tests.length - r.failedTests.length}/${r.tests.length} passed`).join(", ") || "no round ran";
  await ctx.say(`the forge ran those tests, each in a separate node process: ${roundText} -> ${forged !== undefined ? `${forged.name} adopted` : "nothing adopted"}`);

  // The control and the broken draft (rsi-e step c): the same tests, a forge that only runs them (one round, no writer).
  const redo = async (code: string, capability: string) => {
    const again = new RuntimeToolForge({
      codegen: { generate: () => ({ ...draft!, code, tests: adoptedRound!.tests }) },
      maxIterations: 1,
      sandbox,
      pureBodiesInSandbox: true,
      now: () => AT
    });
    const outcome = await again.forge({ capability, reason: "the accepted draft, forged again", turn: 1 });
    return { outcome, round: roundsOf(outcome.result)[0] };
  };
  let controlAdopted = false;
  let brokenRefused = false;
  let brokenLabel = "none";
  let brokenFailed = 0;
  /** Every broken draft tried, in order, until one is refused: each is shown, so a draft the tests miss is not hidden. */
  const tried: { label: string; failed: number; refused: boolean }[] = [];
  if (adoptedRound !== undefined && draft !== undefined) {
    controlAdopted = (await redo(adoptedRound.code, `${DEADLINE_TOOL}_control`)).outcome.adopted;
    for (const mutation of MUTATIONS) {
      const broken = mutation.apply(adoptedRound.code);
      if (broken === adoptedRound.code) continue;
      const { outcome, round } = await redo(broken, `${DEADLINE_TOOL}_broken`);
      brokenLabel = mutation.label;
      brokenFailed = round?.failedTests.length ?? 0;
      brokenRefused = !outcome.adopted && brokenFailed > 0;
      tried.push({ label: mutation.label, failed: brokenFailed, refused: brokenRefused });
      if (brokenRefused) break;
    }
  }
  const total = adoptedRound?.tests.length ?? 0;
  for (const t of tried) {
    await ctx.say(`a broken draft made by the script (${t.label}): ${t.failed} of the same ${total} tests failed, so it was ${t.refused ? "refused" : "ADOPTED"}`);
  }
  if (tried.length === 0) await ctx.say("no broken draft could be made from the accepted code");
  await ctx.say(`the original code, forged again with the same tests, was ${controlAdopted ? "adopted" : "REFUSED"}`);

  // Register the accepted tool and run the held-out cases again.
  if (forged !== undefined) {
    state.extraTools.push(withoutRoot(forged, root));
    if (!state.spec.tools!.includes(forged.name)) state.spec = { ...state.spec, tools: [...state.spec.tools!, forged.name] };
    // grade() and the held-out check read the name the product reports for the adopted tool, not a fixed one.
    useForgedDeadlineTool(forged.name);
  }
  await ctx.say(`registered ${forged !== undefined ? forged.name : "nothing"}; the agent's tools: [${state.spec.tools!.join(", ")}]`);
  const after = await measure(relay, "s4-heldout", state.spec, HELD_OUT, state.extraTools);
  const deadlinePassesAfter = after.results[deadlineCase.id]?.passed === true;
  const lastDay = lastDayOf(after, deadlineCase.id);
  const stillFailing = failing(after.results);
  await ctx.say(`held-out again: ${before} -> ${score(after.results)} passed; ${deadlineCase.id} ${deadlinePassesAfter ? `now passes (${deadlineToolName()} returned ${lastDay})` : "still fails"}` +
    (stillFailing.length > 0 ? `; failing: ${stillFailing.join(", ")}` : ""));
  await ctx.say(`check by hand: 30 days after ${delivered} is ${check.day30}, a ${check.weekday}` +
    (check.lastDay === check.day30 ? `, so the last day is ${check.lastDay}` : `, so it moves to Monday ${check.lastDay}`) +
    (lastDay === undefined ? "; the tool gave no answer for this case" : `; the tool's answer ${lastDay === check.lastDay ? "matches" : "does NOT match"}`));
  await ctx.say("the tests are the model's own. Checks the model did not write:");
  await ctx.say(`the held-out questions and their facts, which the tool writer was not shown (${before} -> ${score(after.results)})`);
  if (brokenRefused) await ctx.say(`and the broken draft the script made, which those tests refused (${brokenFailed}/${total} failed)`);

  // Nothing from the sandbox's temp root reached a model request (it would differ between live and replay):
  // the whole tool result is checked, its error text as well as its content.
  const leaked = [...forging.toolResults, ...after.runs.flatMap((r) => r.output.toolResults)].some((r) => JSON.stringify(r).includes(ctx.home));

  const regressions = Object.entries(state.heldOut).filter(([id, r]) => r.passed && after.results[id]?.passed !== true).map(([id]) => id);
  const improved = passCount(after.results) > passCount(state.heldOut);
  state.heldOut = after.results;
  state.scores.push({ step: 4, score: score(after.results) });
  state.gates.push({ step: 4, gate: "forge tests", decision: forged !== undefined ? "passed" : "refused" });
  state.gates.push({ step: 4, gate: "forge tests (broken draft)", decision: brokenRefused ? "refused" : "passed" });

  const checks = {
    toolForgedAndTestsPassed: forged !== undefined && adoptedRound !== undefined && adoptedRound.failedTests.length === 0 && total > 0,
    reviewerApproved: reviewed.length > 0,
    controlAdopted,
    brokenDraftRefused: brokenRefused,
    deadlineFailsBefore: deadlineFailedBefore,
    deadlinePassesAfter,
    heldOutImproved: improved,
    noRegressions: regressions.length === 0,
    noTempPathInRequests: !leaked
  };
  return {
    ok: Object.values(checks).every(Boolean),
    result: `held-out ${before} -> ${score(after.results)}; ${forged?.name ?? DEADLINE_TOOL} forged, ${total - (adoptedRound?.failedTests.length ?? total)}/${total} of the model's own tests passed; ` +
      `the broken draft was ${brokenRefused ? "refused" : "NOT refused"}`,
    checks,
    data: {
      before,
      after: score(after.results),
      heldOut: after.results,
      passed: passCount(after.results),
      toolName: forged?.name,
      inputSchema: props,
      forgeCalls,
      rounds: allRounds.length,
      testsTotal: total,
      testsPassed: total - (adoptedRound?.failedTests.length ?? total),
      controlAdopted,
      broken: { label: brokenLabel, failed: brokenFailed, refused: brokenRefused, tried },
      fitCasePassed: fitPassed,
      deadlineLastDay: lastDay,
      // Whether the tool's answer is the rule's, as the script reads the rule (the "check by hand" line says which).
      deadlineCheck: { ...check, matches: lastDay === check.lastDay },
      regressions,
      modelCalls: relay.callsFor("s4-")
    }
  };
}
