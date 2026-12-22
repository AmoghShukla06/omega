import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createGoalLoop,
  decideGoalStop,
  detectGoalOutcome,
  goalIterationPrompt,
  parseGoalLoopBudget,
  parseGoalLoopCommand,
  GOAL_LOOP_BLOCKED_SENTINEL,
  GOAL_LOOP_DEFAULT_MAX_ITERATIONS,
  GOAL_LOOP_DONE_SENTINEL,
  GOAL_LOOP_MAX_ITERATIONS,
  GOAL_LOOP_PROTOCOL
} from "./goal-loop.js";
import {
  formatGoalLoopIteration,
  formatGoalLoopNotRunning,
  formatGoalLoopStart,
  formatGoalLoopStartError,
  formatGoalLoopStatus,
  formatGoalLoopStop,
  formatGoalTokens
} from "./goal-loop-format.js";
import { decideOrganismWorkflowChoice } from "./organism-workflow-choice.js";

describe("parseGoalLoopCommand — only loop verbs engage (passive /goal <text> stays untouched)", () => {
  it("returns undefined for a non-/goal line", () => {
    expect(parseGoalLoopCommand("/status")).toBeUndefined();
    expect(parseGoalLoopCommand("hello there")).toBeUndefined();
  });

  it("returns undefined for bare /goal (passive show)", () => {
    expect(parseGoalLoopCommand("/goal")).toBeUndefined();
    expect(parseGoalLoopCommand("  /goal  ")).toBeUndefined();
  });

  it("returns undefined for /goal <freeform text> (passive set) that is not a loop verb", () => {
    expect(parseGoalLoopCommand("/goal ship the parser fix")).toBeUndefined();
    expect(parseGoalLoopCommand("/goal clear")).toBeUndefined();
    // "running" is not the exact verb "run" — passive set, never a loop start
    expect(parseGoalLoopCommand("/goal running the whole suite")).toBeUndefined();
  });

  it("parses the exact /goal status|show as a passive READ, never as a goal to set", () => {
    expect(parseGoalLoopCommand("/goal status")).toEqual({ kind: "status", passive: true });
    expect(parseGoalLoopCommand("/goal show")).toEqual({ kind: "status", passive: true });
    expect(parseGoalLoopCommand("/GOAL Status --json")).toEqual({ kind: "status", passive: true });
    // More words make it a goal again: "/goal show the dashboard faster" is an objective.
    expect(parseGoalLoopCommand("/goal show the dashboard faster")).toBeUndefined();
    expect(parseGoalLoopCommand("/goal status page redesign")).toBeUndefined();
  });

  it("parses /goal stop (and aliases) as a stop command", () => {
    expect(parseGoalLoopCommand("/goal stop")).toEqual({ kind: "stop" });
    expect(parseGoalLoopCommand("/goal halt")).toEqual({ kind: "stop" });
    expect(parseGoalLoopCommand("/goal cancel")).toEqual({ kind: "stop" });
    expect(parseGoalLoopCommand("/GOAL STOP")).toEqual({ kind: "stop" });
  });

  it("parses /goal run <objective> with the default cap + note when no budget is named", () => {
    const cmd = parseGoalLoopCommand("/goal run fix the failing parser test");
    expect(cmd).toEqual({
      kind: "start",
      objective: "fix the failing parser test",
      budget: { maxIterations: GOAL_LOOP_DEFAULT_MAX_ITERATIONS, maxIterationsDefaulted: true }
    });
  });

  it("accepts start aliases run/start/loop", () => {
    for (const verb of ["run", "start", "loop"]) {
      const cmd = parseGoalLoopCommand(`/goal ${verb} do the thing`);
      expect(cmd?.kind).toBe("start");
      expect((cmd as { objective: string }).objective).toBe("do the thing");
    }
  });

  it("strips surrounding quotes from the objective", () => {
    expect(parseGoalLoopCommand('/goal run "fix the parser" --max-iterations 3')).toEqual({
      kind: "start",
      objective: "fix the parser",
      budget: { maxIterations: 3, maxIterationsDefaulted: false }
    });
    expect(parseGoalLoopCommand("/goal run 'single quoted objective'")).toMatchObject({
      objective: "single quoted objective"
    });
  });

  it("parses --max-iterations and --max-tokens (space and = forms)", () => {
    expect(parseGoalLoopCommand("/goal run x --max-iterations 8 --max-tokens 20000")).toEqual({
      kind: "start",
      objective: "x",
      budget: { maxIterations: 8, maxIterationsDefaulted: false, maxTokens: 20000 }
    });
    expect(parseGoalLoopCommand("/goal run x --max-iterations=4 --max-tokens=1000")).toEqual({
      kind: "start",
      objective: "x",
      budget: { maxIterations: 4, maxIterationsDefaulted: false, maxTokens: 1000 }
    });
  });

  it("clamps --max-iterations to the absolute ceiling", () => {
    const cmd = parseGoalLoopCommand(`/goal run x --max-iterations 9999`);
    expect((cmd as { budget: { maxIterations: number } }).budget.maxIterations).toBe(GOAL_LOOP_MAX_ITERATIONS);
  });

  it("returns start-error for a non-numeric / non-positive budget or unknown flag", () => {
    expect(parseGoalLoopCommand("/goal run x --max-iterations abc")).toMatchObject({ kind: "start-error" });
    expect(parseGoalLoopCommand("/goal run x --max-iterations 0")).toMatchObject({ kind: "start-error" });
    expect(parseGoalLoopCommand("/goal run x --max-tokens -5")).toMatchObject({ kind: "start-error" });
    expect(parseGoalLoopCommand("/goal run x --frobnicate 3")).toMatchObject({ kind: "start-error" });
  });

  it("treats a start verb with no objective as a status request (never an error)", () => {
    expect(parseGoalLoopCommand("/goal run")).toEqual({ kind: "status" });
    expect(parseGoalLoopCommand("/goal loop  ")).toEqual({ kind: "status" });
  });
});

describe("parseGoalLoopBudget", () => {
  it("defaults max-iterations with the defaulted flag set when unnamed", () => {
    const parsed = parseGoalLoopBudget([]);
    expect(parsed.errors).toEqual([]);
    expect(parsed.value).toEqual({ maxIterations: GOAL_LOOP_DEFAULT_MAX_ITERATIONS, maxIterationsDefaulted: true });
  });

  it("never emits maxTokens when unnamed (bounded by iterations only)", () => {
    const parsed = parseGoalLoopBudget(["--max-iterations", "3"]);
    expect(parsed.value.maxTokens).toBeUndefined();
  });
});

describe("detectGoalOutcome", () => {
  it("detects the done sentinel and plain phrases", () => {
    expect(detectGoalOutcome(`all set.\n${GOAL_LOOP_DONE_SENTINEL}`)).toBe("met");
    expect(detectGoalOutcome("The goal is complete now.")).toBe("met");
    expect(detectGoalOutcome("objective achieved")).toBe("met");
  });

  it("detects the blocked sentinel and phrase, and blocked wins over met", () => {
    expect(detectGoalOutcome(`need creds.\n${GOAL_LOOP_BLOCKED_SENTINEL}`)).toBe("blocked");
    expect(detectGoalOutcome("goal blocked: I need the API key")).toBe("blocked");
    // a hedging reply that mentions both signals should pause, not declare victory
    expect(detectGoalOutcome(`${GOAL_LOOP_DONE_SENTINEL} but also ${GOAL_LOOP_BLOCKED_SENTINEL}`)).toBe("blocked");
  });

  it("returns continue for an ordinary working reply", () => {
    expect(detectGoalOutcome("I edited the parser and ran the tests; two still fail.")).toBe("continue");
    expect(detectGoalOutcome("")).toBe("continue");
  });

  it("does not false-positive on negations (safe: never abandons the objective early)", () => {
    expect(detectGoalOutcome("the goal is not complete yet")).toBe("continue");
    expect(detectGoalOutcome("the goal is not yet met")).toBe("continue");
    expect(detectGoalOutcome("to complete the goal I still need to run the suite")).toBe("continue");
  });
});

describe("decideGoalStop — failure wins, then completion signals and budgets", () => {
  it("stops on objective-met and blocked before any budget check", () => {
    expect(decideGoalStop({ outcome: "met", iterationsCompleted: 1, maxIterations: 5, tokensSpent: 0 })).toBe("objective-met");
    expect(decideGoalStop({ outcome: "blocked", iterationsCompleted: 1, maxIterations: 5, tokensSpent: 0 })).toBe("blocked");
  });

  it("stops at the iteration cap", () => {
    expect(decideGoalStop({ outcome: "continue", iterationsCompleted: 5, maxIterations: 5, tokensSpent: 0 })).toBe("max-iterations");
    expect(decideGoalStop({ outcome: "continue", iterationsCompleted: 4, maxIterations: 5, tokensSpent: 0 })).toBeUndefined();
  });

  it("stops on a failed turn before met/blocked rather than burning the budget re-failing", () => {
    expect(decideGoalStop({ outcome: "continue", turnFailed: true, iterationsCompleted: 1, maxIterations: 5, tokensSpent: 0 })).toBe("turn-failed");
    // A failed turn cannot certify completion, even when its reply claims the objective is met.
    expect(decideGoalStop({ outcome: "met", turnFailed: true, iterationsCompleted: 1, maxIterations: 5, tokensSpent: 0 })).toBe("turn-failed");
  });

  it("stops on a detected stall before spending the remaining budget", () => {
    expect(decideGoalStop({ outcome: "continue", stalled: true, iterationsCompleted: 2, maxIterations: 5, tokensSpent: 20000, maxTokens: 50000 })).toBe("stalled");
  });

  it("stops at the token budget when set and reached", () => {
    expect(decideGoalStop({ outcome: "continue", iterationsCompleted: 2, maxIterations: 5, tokensSpent: 20000, maxTokens: 20000 })).toBe("token-budget");
    expect(decideGoalStop({ outcome: "continue", iterationsCompleted: 2, maxIterations: 5, tokensSpent: 19999, maxTokens: 20000 })).toBeUndefined();
  });
});

describe("createGoalLoop — bounded state machine, real turns, receipted per iteration", () => {
  const budget = { maxIterations: 3, maxIterationsDefaulted: false } as const;

  it("is inactive until started; start arms it and yields the first iteration prompt", () => {
    const loop = createGoalLoop();
    expect(loop.isActive()).toBe(false);
    expect(loop.nextIterationPrompt()).toBeUndefined();

    const start = loop.start({ objective: "fix parser", budget, tokensAtStart: 100 });
    expect(start.protocol).toBe(GOAL_LOOP_PROTOCOL);
    expect(loop.isActive()).toBe(true);
    const prompt = loop.nextIterationPrompt();
    expect(prompt).toContain("fix parser");
    expect(prompt).toContain("iteration 1 of at most 3");
    expect(prompt).toContain(GOAL_LOOP_DONE_SENTINEL);
  });

  it("continues each ordinary iteration with an honest per-turn + cumulative token receipt", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "obj", budget, tokensAtStart: 1000 });

    const r1 = loop.recordSettledIteration({ assistantText: "did step 1", tokensNow: 1500 });
    expect(r1?.action).toBe("continue");
    expect(r1?.iteration).toMatchObject({
      iteration: 1,
      maxIterations: 3,
      outcome: "continue",
      tokensThisIteration: 500,
      tokensSpent: 500,
      decision: "continue"
    });
    expect(r1?.nextPrompt).toContain("iteration 2 of at most 3");

    const r2 = loop.recordSettledIteration({ assistantText: "did step 2", tokensNow: 1800 });
    expect(r2?.iteration.tokensThisIteration).toBe(300);
    expect(r2?.iteration.tokensSpent).toBe(800);
    expect(r2?.action).toBe("continue");
    expect(loop.isActive()).toBe(true);
  });

  it("auto-stops after two consecutive no-tool iterations with a stalled receipt", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "obj", budget: { maxIterations: 10, maxIterationsDefaulted: false }, tokensAtStart: 0 });

    const first = loop.recordSettledIteration({ assistantText: "Still considering the same step.", toolCalls: 0, tokensNow: 100 });
    expect(first?.action).toBe("continue");

    const second = loop.recordSettledIteration({ assistantText: "Still considering the same step.", toolCalls: 0, tokensNow: 200 });
    expect(second?.action).toBe("stop");
    expect(second?.iteration.stopReason).toBe("stalled");
    expect(second?.stop?.stopReason).toBe("stalled");
    expect(loop.isActive()).toBe(false);
  });

  it("stops on near-identical replies even when the turn made a tool call", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "obj", budget: { maxIterations: 10, maxIterationsDefaulted: false }, tokensAtStart: 0 });
    const reply = "I checked the same pending state and still cannot identify a concrete next step for this objective.";
    expect(loop.recordSettledIteration({ assistantText: reply, toolCalls: 1, tokensNow: 100 })?.action).toBe("continue");
    const result = loop.recordSettledIteration({ assistantText: reply, toolCalls: 1, tokensNow: 200 });
    expect(result?.stop?.stopReason).toBe("stalled");
  });

  it("auto-stops at the iteration cap with a stop receipt and goes inactive", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "obj", budget, tokensAtStart: 0 });
    loop.recordSettledIteration({ assistantText: "1", tokensNow: 10 });
    loop.recordSettledIteration({ assistantText: "2", tokensNow: 20 });
    const r3 = loop.recordSettledIteration({ assistantText: "3", tokensNow: 30 });
    expect(r3?.action).toBe("stop");
    expect(r3?.nextPrompt).toBeUndefined();
    expect(r3?.stop).toMatchObject({ stopReason: "max-iterations", iterationsCompleted: 3, tokensSpent: 30 });
    expect(loop.isActive()).toBe(false);
    // a settle after the loop ended is a no-op (a stale successor turn can't advance a finished loop)
    expect(loop.recordSettledIteration({ assistantText: "late", tokensNow: 40 })).toBeUndefined();
  });

  it("auto-stops early with an unverified label when only the model reports the objective met", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "obj", budget, tokensAtStart: 0 });
    const r = loop.recordSettledIteration({ assistantText: `all done\n${GOAL_LOOP_DONE_SENTINEL}`, tokensNow: 500 });
    expect(r?.action).toBe("stop");
    expect(r?.iteration.outcome).toBe("unverified");
    expect(r?.stop?.stopReason).toBe("objective-unverified");
    expect(loop.isActive()).toBe(false);
  });

  it("auto-stops on a token budget even before the iteration cap", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "obj", budget: { maxIterations: 10, maxIterationsDefaulted: false, maxTokens: 1000 }, tokensAtStart: 0 });
    const r = loop.recordSettledIteration({ assistantText: "kept working", tokensNow: 1200 });
    expect(r?.action).toBe("stop");
    expect(r?.stop?.stopReason).toBe("token-budget");
  });

  it("stops on a failed iteration turn with the turn-failed reason", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "obj", budget, tokensAtStart: 0 });
    const r = loop.recordSettledIteration({ assistantText: "", tokensNow: 100, turnFailed: true });
    expect(r?.action).toBe("stop");
    expect(r?.stop?.stopReason).toBe("turn-failed");
    expect(loop.isActive()).toBe(false);
  });

  it("clamps a token regression to zero (echo/no-usage backends report 0, never negative)", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "obj", budget, tokensAtStart: 5000 });
    const r = loop.recordSettledIteration({ assistantText: "no usage reported", tokensNow: 4000 });
    expect(r?.iteration.tokensThisIteration).toBe(0);
    expect(r?.iteration.tokensSpent).toBe(0);
  });

  it("stop() halts a running loop with a receipt and is a no-op afterward", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "obj", budget, tokensAtStart: 0 });
    loop.recordSettledIteration({ assistantText: "1", tokensNow: 100 });
    const stop = loop.stop("stopped");
    expect(stop).toMatchObject({ stopReason: "stopped", iterationsCompleted: 1, tokensSpent: 100 });
    expect(loop.isActive()).toBe(false);
    expect(loop.stop("stopped")).toBeUndefined();
    // no further iterations run after a manual stop
    expect(loop.nextIterationPrompt()).toBeUndefined();
    expect(loop.recordSettledIteration({ assistantText: "x", tokensNow: 200 })).toBeUndefined();
  });

  it("stop('interrupted') models an Esc abort of the loop", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "obj", budget, tokensAtStart: 0 });
    const stop = loop.stop("interrupted");
    expect(stop?.stopReason).toBe("interrupted");
    expect(loop.isActive()).toBe(false);
  });

  it("stop() on a never-started loop returns undefined (nothing to stop)", () => {
    expect(createGoalLoop().stop("stopped")).toBeUndefined();
  });

  it("snapshot reflects live progress then the terminal stop reason", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "obj", budget, tokensAtStart: 0 });
    loop.recordSettledIteration({ assistantText: "1", tokensNow: 100 });
    expect(loop.snapshot()).toMatchObject({ active: true, iterationsCompleted: 1, tokensSpent: 100 });
    loop.stop("stopped");
    expect(loop.snapshot()).toMatchObject({ active: false, stopReason: "stopped" });
  });
});

describe("goal-loop workflow routing — iterations route on the objective, not the scaffold", () => {
  const budget = { maxIterations: 5, maxIterationsDefaulted: true } as const;

  it("returns the objective only for the loop's own pending iteration prompt", () => {
    const loop = createGoalLoop();
    expect(loop.workflowRouteTextFor("anything")).toBeUndefined();
    loop.start({ objective: "fix the typo in the README", budget, tokensAtStart: 0 });
    const first = loop.nextIterationPrompt()!;
    expect(loop.workflowRouteTextFor(first)).toBe("fix the typo in the README");
    expect(loop.workflowRouteTextFor("fix the typo in the README")).toBeUndefined();

    const next = loop.recordSettledIteration({ assistantText: "did a step", tokensNow: 0 })!.nextPrompt!;
    expect(loop.workflowRouteTextFor(first)).toBeUndefined(); // a stale iteration prompt is not the loop's
    expect(loop.workflowRouteTextFor(next)).toBe("fix the typo in the README");
    loop.stop("stopped");
    expect(loop.workflowRouteTextFor(next)).toBeUndefined();
  });

  it("keeps a trivial objective off the organism route even though the scaffold carries organism signals", () => {
    const loop = createGoalLoop();
    loop.start({ objective: "fix the typo in the README", budget, tokensAtStart: 0 });
    const prompt = loop.nextIterationPrompt()!;

    // The scaffold alone ("autonomous iteration", "blocked") meets the signal threshold, which forced
    // every iteration into organism_status + a run_task_tree approval under signal auto-routing.
    expect(decideOrganismWorkflowChoice({ text: prompt, autoRoute: true }).route).toBe("organism");
    const routeText = loop.workflowRouteTextFor(prompt)!;
    expect(decideOrganismWorkflowChoice({ text: routeText, autoRoute: true }).route).toBe("direct");
    expect(decideOrganismWorkflowChoice({ text: routeText }).route).toBe("direct");
  });
});

describe("goalIterationPrompt", () => {
  it("uses a fresh opener for iteration 1 and a continue opener after", () => {
    expect(goalIterationPrompt({ objective: "x", iteration: 1, maxIterations: 5 })).toContain("Standing objective: x");
    expect(goalIterationPrompt({ objective: "x", iteration: 2, maxIterations: 5 })).toContain("Continue the standing objective: x");
  });

  it("always tells the model how to end the loop early", () => {
    const prompt = goalIterationPrompt({ objective: "x", iteration: 1, maxIterations: 5 });
    expect(prompt).toContain(GOAL_LOOP_DONE_SENTINEL);
    expect(prompt).toContain(GOAL_LOOP_BLOCKED_SENTINEL);
  });
});

describe("receipt formatting is plain, true, and legible", () => {
  it("formatGoalTokens compacts thousands", () => {
    expect(formatGoalTokens(0)).toBe("0");
    expect(formatGoalTokens(900)).toBe("900");
    expect(formatGoalTokens(3100)).toBe("3.1k");
    expect(formatGoalTokens(20000)).toBe("20k");
  });

  it("start receipt shows the default-cap note only when defaulted", () => {
    const defaulted = formatGoalLoopStart({
      protocol: GOAL_LOOP_PROTOCOL,
      kind: "start",
      objective: "fix parser",
      budget: { maxIterations: 5, maxIterationsDefaulted: true }
    });
    expect(defaulted).toContain("(default — name your own with --max-iterations N)");
    expect(defaulted).toContain("no token cap");
    expect(defaulted).toContain("/goal stop");

    const named = formatGoalLoopStart({
      protocol: GOAL_LOOP_PROTOCOL,
      kind: "start",
      objective: "x",
      budget: { maxIterations: 3, maxIterationsDefaulted: false, maxTokens: 20000 }
    });
    expect(named).not.toContain("default");
    expect(named).toContain("≤ 20k tokens");
  });

  it("iteration receipt shows this-turn and cumulative spend + the decision tail", () => {
    const cont = formatGoalLoopIteration({
      protocol: GOAL_LOOP_PROTOCOL,
      kind: "iteration",
      objective: "x",
      iteration: 2,
      maxIterations: 5,
      outcome: "continue",
      tokensThisIteration: 3100,
      tokensSpent: 6000,
      decision: "continue"
    });
    expect(cont).toBe("◈ goal iteration 2/5 · 3.1k tokens this turn · 6k tokens total · continuing");

    const stop = formatGoalLoopIteration({
      protocol: GOAL_LOOP_PROTOCOL,
      kind: "iteration",
      objective: "x",
      iteration: 5,
      maxIterations: 5,
      outcome: "continue",
      tokensThisIteration: 2000,
      tokensSpent: 12000,
      maxTokens: 20000,
      decision: "stop",
      stopReason: "max-iterations"
    });
    expect(stop).toContain("12k/20k tokens");
    expect(stop).toContain("stopping — reached the iteration budget");
  });

  it("stop receipt names the reason and pluralizes iterations", () => {
    expect(
      formatGoalLoopStop({ protocol: GOAL_LOOP_PROTOCOL, kind: "stop", objective: "x", iterationsCompleted: 1, tokensSpent: 500, stopReason: "objective-met" })
    ).toBe("■ goal loop stopped — objective met after 1 iteration · 500 tokens");
    expect(
      formatGoalLoopStop({ protocol: GOAL_LOOP_PROTOCOL, kind: "stop", objective: "x", iterationsCompleted: 3, tokensSpent: 9000, stopReason: "interrupted" })
    ).toContain("after 3 iterations");
    expect(
      formatGoalLoopStop({ protocol: GOAL_LOOP_PROTOCOL, kind: "stop", objective: "x", iterationsCompleted: 2, tokensSpent: 1200, stopReason: "stalled" })
    ).toContain("stalled — no measurable progress");
  });

  it("not-running, status, and start-error copy teach the exact usage", () => {
    expect(formatGoalLoopNotRunning()).toContain("/goal run <objective>");
    expect(formatGoalLoopStatus({ active: true, objective: "ship it", budget: { maxIterations: 5, maxIterationsDefaulted: false }, iterationsCompleted: 2, tokensSpent: 4000 })).toContain("2/5 iterations done");
    expect(formatGoalLoopStartError("--max-iterations needs a positive whole number (got \"abc\")")).toContain("usage: /goal run <objective>");
  });
});

describe("current correlated goal acceptance", () => {
  const budget = { maxIterations: 3, maxIterationsDefaulted: false };
  const start = () => {
    const loop = createGoalLoop();
    loop.start({ objective: "fix parser", budget, tokensAtStart: 0 });
    return loop;
  };
  // Structural fixtures compile against the base API as well as the new settle inputs.
  const output = (id: string, receipt: unknown = { status: "verified", mode: "injected" }) => ({
    id,
    metadata: { adversarialVerification: receipt }
  });
  const input = (
    runOutput: { readonly id: string; readonly metadata?: Readonly<Record<string, unknown>> } | undefined,
    currentRunId = runOutput?.id
  ) => ({
    assistantText: `Parser fixed.\n${GOAL_LOOP_DONE_SENTINEL}`,
    tokensNow: 10,
    ...(runOutput !== undefined ? { runOutput } : {}),
    ...(currentRunId !== undefined ? { currentRunId } : {})
  });

  it("failed turn plus verified met sentinel stops as turn-failed, never met", () => {
    const loop = start();
    const result = loop.recordSettledIteration({ ...input(output("failed-run")), turnFailed: true });
    expect(result?.stop?.stopReason).toBe("turn-failed");
    expect(result?.iteration.outcome).not.toBe("met");
    expect(result?.action).toBe("stop");
    expect(loop.isActive()).toBe(false);
  });

  it("failed turn takes precedence over a blocked claim", () => {
    expect(decideGoalStop({
      outcome: "blocked", turnFailed: true, iterationsCompleted: 1, maxIterations: 3, tokensSpent: 0
    })).toBe("turn-failed");
  });

  it("quoted or echoed completion markers cannot certify a verified run", () => {
    for (const assistantText of [
      `The marker ${GOAL_LOOP_DONE_SENTINEL} is only an example.`,
      'The task says "The goal is complete now."',
      `> ${GOAL_LOOP_DONE_SENTINEL}`,
      `\`\`\`\n${GOAL_LOOP_DONE_SENTINEL}\n\`\`\``,
      `"${GOAL_LOOP_DONE_SENTINEL}"`,
      `${GOAL_LOOP_DONE_SENTINEL}\nStill working.`
    ]) {
      const result = start().recordSettledIteration({ ...input(output("quoted-run")), assistantText });
      expect(result?.iteration.outcome, assistantText).toBe("continue");
      expect(result?.action, assistantText).toBe("continue");
    }
  });

  it("verified receipt without a mode remains non-verified within caps", () => {
    const loop = start();
    for (let iteration = 1; iteration <= budget.maxIterations; iteration += 1) {
      const result = loop.recordSettledIteration(input(output(`missing-mode-${iteration}`, { status: "verified" })));
      expect(result?.iteration.outcome).toBe("continue");
      expect(result?.action).toBe(iteration < budget.maxIterations ? "continue" : "stop");
      expect(result?.stop?.stopReason).toBe(iteration < budget.maxIterations ? undefined : "max-iterations");
    }
  });

  it("verified receipt with an invalid mode remains non-verified within caps", () => {
    const loop = start();
    for (let iteration = 1; iteration <= budget.maxIterations; iteration += 1) {
      const result = loop.recordSettledIteration(input(output(`invalid-mode-${iteration}`, { status: "verified", mode: "bogus" })));
      expect(result?.iteration.outcome).toBe("continue");
      expect(result?.action).toBe(iteration < budget.maxIterations ? "continue" : "stop");
      expect(result?.stop?.stopReason).toBe(iteration < budget.maxIterations ? undefined : "max-iterations");
    }
  });

  it("indented marker examples cannot certify a verified run", () => {
    for (const indent of ["    ", "     ", "\t", " \t"]) {
      const assistantText = `Example only; still working:\n\n${indent}${GOAL_LOOP_DONE_SENTINEL}`;
      const result = start().recordSettledIteration({ ...input(output("indented-marker")), assistantText });
      expect(result?.iteration.outcome, assistantText).toBe("continue");
      expect(result?.action, assistantText).toBe("continue");
    }
  });

  it("unterminated fenced marker examples cannot certify a verified run", () => {
    for (const prefix of ["```\n", "```text\n", "   ```text\r\n", "````\n```\n"]) {
      const assistantText = `Example only; still working:\n\n${prefix}${GOAL_LOOP_DONE_SENTINEL}`;
      const result = start().recordSettledIteration({ ...input(output("fenced-marker")), assistantText });
      expect(result?.iteration.outcome, assistantText).toBe("continue");
      expect(result?.action, assistantText).toBe("continue");
    }
  });

  it("unterminated tilde fences with info strings cannot certify a verified run", () => {
    for (const opener of ["~~~text", "   ~~~text\r", "~~~text `example`"]) {
      const assistantText = `Example only:\n${opener}\n${GOAL_LOOP_DONE_SENTINEL}`;
      const result = start().recordSettledIteration({ ...input(output("tilde-open")), assistantText });
      expect(detectGoalOutcome(assistantText), assistantText).toBe("continue");
      expect(result?.iteration.outcome, assistantText).toBe("continue");
      expect(result?.action, assistantText).toBe("continue");
    }
  });

  it("shorter tilde fences do not close a longer opening fence", () => {
    for (const fences of ["~~~~text\n~~~", "   ~~~~~text\n   ~~~~"]) {
      const assistantText = `Example only:\n${fences}\n${GOAL_LOOP_DONE_SENTINEL}`;
      const result = start().recordSettledIteration({ ...input(output("tilde-short")), assistantText });
      expect(detectGoalOutcome(assistantText), assistantText).toBe("continue");
      expect(result?.iteration.outcome, assistantText).toBe("continue");
      expect(result?.action, assistantText).toBe("continue");
    }
  });

  it("a fence of the other character never closes the opening fence", () => {
    for (const fences of ["```text\n~~~", "~~~text\n```"]) {
      const assistantText = `Example only:\n${fences}\n${GOAL_LOOP_DONE_SENTINEL}`;
      const result = start().recordSettledIteration({ ...input(output("mixed-fence")), assistantText });
      expect(detectGoalOutcome(assistantText), assistantText).toBe("continue");
      expect(result?.iteration.outcome, assistantText).toBe("continue");
      expect(result?.action, assistantText).toBe("continue");
    }
  });

  it("fence lines with trailing text do not close an open example", () => {
    for (const fences of ["~~~text\n~~~not-a-close", "```text\n```not-a-close"]) {
      const assistantText = `Example only:\n${fences}\n${GOAL_LOOP_DONE_SENTINEL}`;
      const result = start().recordSettledIteration({ ...input(output("fence-trailing-text")), assistantText });
      expect(detectGoalOutcome(assistantText), assistantText).toBe("continue");
      expect(result?.iteration.outcome, assistantText).toBe("continue");
      expect(result?.action, assistantText).toBe("continue");
    }
  });

  it("closed tilde examples allow a plain terminal marker to certify", () => {
    for (const [opener, closer] of [["~~~text", "~~~"], ["   ~~~text `example`", "   ~~~~ \t"]]) {
      const assistantText = `Example only:\n${opener}\n${GOAL_LOOP_DONE_SENTINEL}\n${closer}\n${GOAL_LOOP_DONE_SENTINEL}`;
      const result = start().recordSettledIteration({ ...input(output("tilde-closed")), assistantText });
      expect(detectGoalOutcome(assistantText), assistantText).toBe("met");
      expect(result?.iteration.outcome, assistantText).toBe("met");
      expect(result?.stop?.stopReason, assistantText).toBe("objective-met");
    }
  });

  it("a lazy blockquote completion declaration cannot certify a verified run", () => {
    for (const indent of ["", " ", "  ", "   "]) {
      const assistantText = `${indent}> Example only; still working:\nThe objective is complete.`;
      const result = start().recordSettledIteration({ ...input(output("lazy-quote-phrase")), assistantText });
      expect(detectGoalOutcome(assistantText), assistantText).toBe("continue");
      expect(result?.iteration.outcome, assistantText).toBe("continue");
      expect(result?.action, assistantText).toBe("continue");
    }
  });

  it("a lazy blockquote completion marker cannot certify a verified run", () => {
    for (const indent of ["", " ", "  ", "   "]) {
      const assistantText = `${indent}> Example only; still working:\n${GOAL_LOOP_DONE_SENTINEL}`;
      const result = start().recordSettledIteration({ ...input(output("lazy-quote-marker")), assistantText });
      expect(detectGoalOutcome(assistantText), assistantText).toBe("continue");
      expect(result?.iteration.outcome, assistantText).toBe("continue");
      expect(result?.action, assistantText).toBe("continue");
    }
  });

  it("a blank line after a blockquote permits a plain terminal declaration", () => {
    for (const blankLine of ["", " \t", "\r"]) {
      const assistantText = `> Example only; still working:\n${blankLine}\nThe objective is complete.`;
      const result = start().recordSettledIteration({ ...input(output("quote-new-paragraph")), assistantText });
      expect(detectGoalOutcome(assistantText), assistantText).toBe("met");
      expect(result?.iteration.outcome, assistantText).toBe("met");
      expect(result?.stop?.stopReason, assistantText).toBe("objective-met");
    }
  });

  it("plain terminal marker controls preserve audited and unverified completion", () => {
    for (const assistantText of [
      GOAL_LOOP_DONE_SENTINEL,
      `All parser checks pass.\r\n${GOAL_LOOP_DONE_SENTINEL} \t\r\n`,
      `All parser checks pass.\n   ${GOAL_LOOP_DONE_SENTINEL}`,
      `Example:\n\`\`\`text\n${GOAL_LOOP_DONE_SENTINEL}\n\`\`\`\nAll parser checks pass.\n${GOAL_LOOP_DONE_SENTINEL}`
    ]) {
      const audited = start().recordSettledIteration({ ...input(output("terminal-marker")), assistantText });
      expect(audited?.stop?.stopReason, assistantText).toBe("objective-met");
      expect(audited?.iteration.outcome, assistantText).toBe("met");
      const unverified = start().recordSettledIteration({ ...input(undefined), assistantText });
      expect(unverified?.stop?.stopReason, assistantText).toBe("objective-unverified");
      expect(unverified?.iteration.outcome, assistantText).toBe("unverified");
    }
  });

  it("a final completion sentence or line after prose preserves labelled completion", () => {
    for (const assistantText of [
      "All parser checks pass. The objective is complete.",
      "All parser checks pass.\nThe objective is complete.",
      "All parser checks pass! The goal has been achieved.",
      "All parser checks pass.\r\nThe task is now fully done. \t\r\n"
    ]) {
      expect(detectGoalOutcome(assistantText), assistantText).toBe("met");
      const audited = start().recordSettledIteration({ ...input(output("final-phrase")), assistantText });
      expect(audited?.stop?.stopReason, assistantText).toBe("objective-met");
      const unverified = start().recordSettledIteration({ ...input(undefined), assistantText });
      expect(unverified?.stop?.stopReason, assistantText).toBe("objective-unverified");
    }
  });

  it("quoted or example completion phrases cannot certify a verified run", () => {
    for (const assistantText of [
      'All parser checks pass. "The objective is complete."',
      "All parser checks pass. 'The objective is complete.'",
      "All parser checks pass. `The objective is complete.`",
      '"All parser checks pass. The objective is complete."',
      "Example only:\n\n    The objective is complete.",
      "Example only:\n\n\tThe objective is complete.",
      "Example only:\n```\nThe objective is complete.\n```",
      "Example only:\n```\nThe objective is complete.",
      "> All parser checks pass. The objective is complete."
    ]) {
      const result = start().recordSettledIteration({ ...input(output("quoted-phrase")), assistantText });
      expect(result?.iteration.outcome, assistantText).toBe("continue");
      expect(result?.action, assistantText).toBe("continue");
    }
  });

  it("negated or hypothetical final sentences cannot certify a verified run", () => {
    for (const assistantText of [
      "All parser checks pass. The objective is not complete.",
      "All parser checks pass. Once the objective is complete.",
      "All parser checks pass. I will stop once the objective is complete.",
      "All parser checks pass. The objective is complete if the checks pass."
    ]) {
      const result = start().recordSettledIteration({ ...input(output("conditional-phrase")), assistantText });
      expect(result?.iteration.outcome, assistantText).toBe("continue");
      expect(result?.action, assistantText).toBe("continue");
    }
  });

  it("an earlier-run verified receipt cannot certify the current iteration", () => {
    const loop = start();
    const earlier = output("earlier-run");
    loop.recordSettledIteration({ ...input(earlier), assistantText: "Still working." });
    const result = loop.recordSettledIteration(input(earlier, "current-run"));
    expect(result?.action).toBe("continue");
    expect(result?.iteration.outcome).toBe("continue");
    expect(result?.iteration.iteration).toBe(2);
  });

  it("an earlier-goal verified receipt cannot certify a restarted goal", () => {
    const loop = start();
    const earlier = output("earlier-goal-run");
    expect(loop.recordSettledIteration(input(earlier))?.stop?.stopReason).toBe("objective-met");
    loop.start({ objective: "fix a different parser", budget, tokensAtStart: 10 });
    const result = loop.recordSettledIteration(input(earlier, "new-goal-run"));
    expect(result?.action).toBe("continue");
    expect(result?.iteration.outcome).toBe("continue");
    expect(result?.iteration.objective).toBe("fix a different parser");
  });

  it("only a current id-matched verified RunOutput yields audited met", () => {
    for (const mode of ["injected", "executed_spec"]) {
      const result = start().recordSettledIteration(input(output("current-run", { status: "verified", mode })));
      expect(result?.stop?.stopReason).toBe("objective-met");
      expect(result?.iteration.outcome).toBe("met");
      expect(result?.action).toBe("stop");
    }
    const unidentified = {
      assistantText: GOAL_LOOP_DONE_SENTINEL,
      tokensNow: 10,
      runOutput: output("not-correlated")
    };
    expect(start().recordSettledIteration(unidentified)?.action).toBe("continue");
  });

  it("current non-verified receipts continue instead of claiming met or blocked", () => {
    for (const status of ["abstained", "refuted", "declined", "deferred_to_official_grader", "unknown"]) {
      const loop = start();
      const result = loop.recordSettledIteration(input(output("current-run", { status, mode: "injected" })));
      expect(result?.action, status).toBe("continue");
      expect(result?.iteration.outcome, status).toBe("continue");
      expect(result?.stop, status).toBeUndefined();
      expect(loop.isActive(), status).toBe(true);
    }
  });

  it("no receipt or verifier stops with a visible unverified completion label", () => {
    for (const runOutput of [undefined, { id: "no-verifier-run" }, { id: "empty-metadata-run", metadata: {} }]) {
      const loop = start();
      const result = loop.recordSettledIteration(input(runOutput));
      expect(result?.action).toBe("stop");
      expect(result?.iteration.outcome).toBe("unverified");
      expect(result?.stop?.stopReason).toBe("objective-unverified");
      expect(loop.isActive()).toBe(false);
      expect(result?.nextPrompt).toBeUndefined();
      expect(result?.stop).toBeDefined();
      expect(formatGoalLoopStop(result!.stop!)).toContain("completion unverified");
      expect(formatGoalLoopIteration(result!.iteration)).toContain("completion unverified");
    }
  });

  it("a missing current receipt never inherits an earlier verified result", () => {
    const loop = start();
    loop.recordSettledIteration({ ...input(output("earlier-run")), assistantText: "Still working." });
    const result = loop.recordSettledIteration(input({ id: "current-run" }));
    expect(result?.stop?.stopReason).toBe("objective-unverified");
    expect(result?.iteration.outcome).toBe("unverified");
  });

  it("non-verified completion claims still obey iteration and token budgets", () => {
    for (const [limitedBudget, reason] of [
      [{ maxIterations: 1, maxIterationsDefaulted: false }, "max-iterations"],
      [{ maxIterations: 3, maxIterationsDefaulted: false, maxTokens: 10 }, "token-budget"]
    ] as const) {
      const loop = createGoalLoop();
      loop.start({ objective: "fix parser", budget: limitedBudget, tokensAtStart: 0 });
      const result = loop.recordSettledIteration(input(output("current-run", { status: "refuted" })));
      expect(result?.stop?.stopReason).toBe(reason);
      expect(result?.iteration.outcome).toBe("continue");
      expect(result?.action).toBe("stop");
    }
  });

  it("present malformed receipts are not acceptance or missing-verifier signals", () => {
    for (const receipt of [null, {}, [], "verified", { status: true }]) {
      const result = start().recordSettledIteration(input(output("current-run", receipt)));
      expect(result?.action).toBe("continue");
      expect(result?.iteration.outcome).toBe("continue");
    }
  });

  it("live-controller settle wiring passes the turn-local RunOutput to recordSettledIteration", () => {
    const source = readFileSync(new URL("./tui/live-controller.ts", import.meta.url), "utf8");
    // This named wiring check complements the runtime settle tests above without importing the TUI.
    expect(source).toContain("let turnError: unknown;\n      let out: RunOutput | void = undefined;");
    expect(source).not.toContain("          let out: RunOutput | void;");
    expect(source).toContain("advanceGoalLoopOnSettle(h, { assistantText: goalReply, turnFailed: turnFailedForGoal, toolCalls: turnToolsUsed }, out || undefined);");
    const settle = source.slice(source.indexOf("  const advanceGoalLoopOnSettle ="), source.indexOf("  const controller: ChatTuiController ="));
    expect(settle).toContain("runOutput?: RunOutput");
    expect(settle).toContain("goalLoop.recordSettledIteration({");
    expect(settle).toContain("      runOutput,\n      currentRunId: runOutput?.id,");
    const current = output("wire-current", { status: "refuted", mode: "injected" });
    const result = start().recordSettledIteration(input(current));
    expect(result?.action).toBe("continue");
  });
});
