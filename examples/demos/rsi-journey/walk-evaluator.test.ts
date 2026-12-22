// Tests for serve-mode walk evaluations: evaluator JSON built from h-closed-keep, exact CLI argument
// lists, idempotent add/push, both walked runs evaluated, plain-line output and non-throwing failures,
// non-serve isolation, and console-walk.ts's optional evaluation check.
//
//   node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/demos/rsi-journey/walk-evaluator.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import type { RunOutput } from "@omega/core";
import { grade } from "./agent.ts";
import { EVALUATION_NOT_SHOWN, WALK_SPEC, inspectRunEvaluationText } from "./console-walk.ts";
import { ModelRelay } from "./relay.ts";
import {
  ServeSession,
  WALK_EVALUATOR_ADD_TIMEOUT_S,
  WALK_EVALUATOR_EVALUATE_TIMEOUT_S,
  WALK_EVALUATOR_PUSH_TIMEOUT_S,
  saveWalkEvaluations,
  serveConfig,
  serveSession,
  setServeSession,
  type ServedRun,
  type WalkCliResult,
  type WalkEvaluationSession
} from "./serve-mode.ts";
import { CLOSED_ACCOUNT_RULE, HELD_OUT_5, WITHDRAW_CLOSED_RULE } from "./step5-cases.ts";
import {
  WALK_CASE_ID,
  WALK_ENTRIES,
  WALK_EVALUATOR_NAME,
  buildWalkEvaluator,
  evaluatorCliArgs,
  evaluatorsAddArgs,
  evaluatorsPushArgs,
  runsEvaluateArgs
} from "./walk-evaluator.ts";

const scratch = mkdtempSync(join(tmpdir(), "omega-rsi-journey-walk-eval-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const okRun = (stdout = ""): WalkCliResult => ({
  run: { exit: 0, stdout, stderr: "" },
  json: (() => {
    try {
      const parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as unknown;
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  })()
});

const servedRuns = (): ServedRun[] => [
  { runId: "run_step1", entryId: "step1.held-out.change-email", title: "step1 · held-out · change-email" },
  { runId: "run_v0_closed", entryId: WALK_ENTRIES.v0, title: "v0 · held-out · h-closed-keep" },
  { runId: "run_v1_closed", entryId: WALK_ENTRIES.v1, title: "v1 · held-out · h-closed-keep" },
  { runId: "run_v1_other", entryId: "v1.held-out.h-closed-where", title: "v1 · held-out · h-closed-where" }
];

test("buildWalkEvaluator derives an output.regex evaluator from HELD_OUT_5 h-closed-keep and agrees with grade()", () => {
  assert.equal(WALK_CASE_ID, "h-closed-keep");
  assert.equal(WALK_EVALUATOR_NAME, "rsi-walk-closed-account");
  assert.match(WALK_EVALUATOR_NAME, /^[a-z][a-z0-9-]{0,39}$/);

  const walkCase = HELD_OUT_5.find((c) => c.id === WALK_CASE_ID);
  assert.ok(walkCase !== undefined, "HELD_OUT_5 defines h-closed-keep");

  const spec = buildWalkEvaluator();
  // Allowed top-level keys of packages/cli/src/evaluators-command.ts judgeSpec().
  const allowedKeys = new Set(["kind", "id", "weight", "threshold", "required", "params"]);
  assert.ok(Object.keys(spec).every((key) => allowedKeys.has(key)), `allowed keys: ${Object.keys(spec).join(", ")}`);
  assert.equal(spec.kind, "output.regex");
  assert.equal(typeof spec.params.pattern, "string");
  assert.ok(spec.params.pattern.length > 0);
  assert.equal(spec.params.flags, "i");

  // Source must derive the pattern from HELD_OUT_5, never retype the fact literal.
  const source = readFileSync(join(import.meta.dirname, "walk-evaluator.ts"), "utf8");
  assert.ok(!source.includes(walkCase.expect), "walk-evaluator.ts imports the fact from step5-cases.ts instead of retyping it");

  // Evaluator regex agrees with the demo's own grade() on stored serve-entry.ts outputs.
  const re = new RegExp(spec.params.pattern, spec.params.flags);
  const samples = [
    { label: "v0 stub miss", title: "v0 · held-out · h-closed-keep", answer: "Sorry, I could not find that in the help center." },
    { label: "v1 stub rule", title: "v1 · held-out · h-closed-keep", answer: CLOSED_ACCOUNT_RULE },
    { label: "hyphenated 60-day", title: "v1 · held-out · h-closed-keep", answer: "Closed account data has a 60-day retention window." },
    { label: "capitalised 60 Days", title: "v1 · held-out · h-closed-keep", answer: "Data is kept for 60 Days after closing." },
    { label: "singular 60 day", title: "v1 · held-out · h-closed-keep", answer: "Kept for a 60 day period." },
    { label: "wrong duration", title: "v0 · held-out · h-closed-keep", answer: "Closed account data is kept for 30 days." },
    { label: "withdrawn rule", title: "regressing-candidate · held-out · h-closed-keep", answer: WITHDRAW_CLOSED_RULE }
  ];
  for (const sample of samples) {
    const demoPassed = grade(walkCase, { content: sample.answer, toolResults: [] } as unknown as RunOutput);
    const storedWorkflowOutput = JSON.stringify({
      id: "brightdesk",
      name: "brightdesk_case",
      ok: true,
      content: { title: sample.title, answer: sample.answer, tools: [{ name: "search_kb", ok: true }] }
    });
    const evaluatorPassed = re.test(storedWorkflowOutput);
    assert.equal(evaluatorPassed, demoPassed, `${sample.label}: evaluator (${evaluatorPassed}) must agree with grade() (${demoPassed})`);
  }
  // Explicitly verify expected v0 fail / v1 pass outcomes.
  assert.equal(re.test(JSON.stringify({ content: { title: "v0 · held-out · h-closed-keep", answer: "Sorry, I could not find that in the help center.", tools: [] } })), false);
  assert.equal(re.test(JSON.stringify({ content: { title: "v1 · held-out · h-closed-keep", answer: CLOSED_ACCOUNT_RULE, tools: [] } })), true);
});

test("evaluatorCliArgs builds the exact CLI argument lists for add, push and runs evaluate", () => {
  assert.deepEqual(
    evaluatorsAddArgs("/tmp/rsi-walk-closed-account.json"),
    ["evaluators", "add", "/tmp/rsi-walk-closed-account.json", "--name", "rsi-walk-closed-account", "--force"]
  );
  assert.deepEqual(
    evaluatorCliArgs.add("/tmp/eval.json"),
    ["evaluators", "add", "/tmp/eval.json", "--name", "rsi-walk-closed-account", "--force"]
  );
  assert.deepEqual(
    evaluatorsPushArgs("http://127.0.0.1:4100", "/tmp/serve/token"),
    ["evaluators", "push", "rsi-walk-closed-account", "--server", "http://127.0.0.1:4100", "--token-file", "/tmp/serve/token", "--json"]
  );
  assert.deepEqual(
    evaluatorCliArgs.push("http://127.0.0.1:4100", "/tmp/serve/token"),
    ["evaluators", "push", "rsi-walk-closed-account", "--server", "http://127.0.0.1:4100", "--token-file", "/tmp/serve/token", "--json"]
  );
  assert.deepEqual(
    runsEvaluateArgs("run_v0_closed"),
    ["runs", "evaluate", "run_v0_closed", "--evaluator", "rsi-walk-closed-account", "--json"]
  );
  assert.deepEqual(
    evaluatorCliArgs.evaluate("run_v1_closed"),
    ["runs", "evaluate", "run_v1_closed", "--evaluator", "rsi-walk-closed-account", "--json"]
  );
});

test("saveWalkEvaluations registers + pushes once, evaluates both WALK_ENTRY runs, and prints one plain line per evaluation", async () => {
  const dir = mkdtempSync(join(scratch, "ok-"));
  const calls: (readonly string[])[] = [];
  const timeouts: (number | undefined)[] = [];
  const printed: string[] = [];
  let addedFileContent: unknown;
  const session: WalkEvaluationSession = {
    config: { server: "http://127.0.0.1:4100", tokenFile: join(dir, "token") },
    dir,
    print: (line) => printed.push(line),
    cli: async (args, timeoutMs) => {
      calls.push([...args]);
      timeouts.push(timeoutMs);
      if (args[0] === "evaluators" && args[1] === "add") {
        const file = args[2]!;
        assert.ok(existsSync(file), "evaluator definition JSON file exists when add runs");
        addedFileContent = JSON.parse(readFileSync(file, "utf8"));
        return okRun("Added rsi-walk-closed-account.\n");
      }
      if (args[0] === "evaluators" && args[1] === "push") {
        return okRun(JSON.stringify({ name: WALK_EVALUATOR_NAME, version: 1, judge: buildWalkEvaluator() }));
      }
      if (args[0] === "runs" && args[1] === "evaluate") {
        const runId = args[2];
        const passed = runId === "run_v1_closed";
        const score = passed ? 1 : 0;
        return okRun(JSON.stringify({ protocol: "studio-run-evaluations/1", id: `eval_${runId}`, runId, passed, score, judges: [] }));
      }
      throw new Error(`unexpected cli call: ${args.join(" ")}`);
    }
  };

  const out = await saveWalkEvaluations(session, servedRuns());
  assert.deepEqual(addedFileContent, buildWalkEvaluator());
  assert.equal(calls.length, 4, "add once, push once, evaluate v0, evaluate v1");
  const evalFile = calls[0]![2]!;
  assert.deepEqual(calls[0], ["evaluators", "add", evalFile, "--name", "rsi-walk-closed-account", "--force"]);
  assert.deepEqual(calls[1], ["evaluators", "push", "rsi-walk-closed-account", "--server", "http://127.0.0.1:4100", "--token-file", join(dir, "token"), "--json"]);
  assert.deepEqual(calls[2], ["runs", "evaluate", "run_v0_closed", "--evaluator", "rsi-walk-closed-account", "--json"]);
  assert.deepEqual(calls[3], ["runs", "evaluate", "run_v1_closed", "--evaluator", "rsi-walk-closed-account", "--json"]);
  assert.deepEqual(timeouts, [
    WALK_EVALUATOR_ADD_TIMEOUT_S * 1000,
    WALK_EVALUATOR_PUSH_TIMEOUT_S * 1000,
    WALK_EVALUATOR_EVALUATE_TIMEOUT_S * 1000,
    WALK_EVALUATOR_EVALUATE_TIMEOUT_S * 1000
  ], "each evaluator CLI call passes its explicit bounded timeout");
  assert.equal(existsSync(evalFile), false, "temporary evaluator JSON file is removed after add");
  assert.equal(existsSync(dirname(evalFile)), false, "temporary evaluator directory is removed after add");

  assert.equal(printed.length, 2, "one plain line per saved evaluation");
  assert.deepEqual(out.lines, printed);
  assert.match(printed[0]!, /run_v0_closed/);
  assert.match(printed[0]!, /rsi-walk-closed-account/);
  assert.match(printed[0]!, /passed:\s*false/);
  assert.match(printed[0]!, /score:\s*0\b/);
  assert.match(printed[1]!, /run_v1_closed/);
  assert.match(printed[1]!, /rsi-walk-closed-account/);
  assert.match(printed[1]!, /passed:\s*true/);
  assert.match(printed[1]!, /score:\s*1\b/);
  assert.equal(out.results.length, 2);
  assert.deepEqual(
    out.results.map((r) => ({ runId: r.runId, ok: r.ok, passed: r.passed, score: r.score })),
    [
      { runId: "run_v0_closed", ok: true, passed: false, score: 0 },
      { runId: "run_v1_closed", ok: true, passed: true, score: 1 }
    ]
  );
});

test("saveWalkEvaluations is idempotent: add passes --force and repeat push returns unchanged exit 0", async () => {
  const dir = mkdtempSync(join(scratch, "idempotent-"));
  const calls: (readonly string[])[] = [];
  const printed: string[] = [];
  let pushCount = 0;
  const session: WalkEvaluationSession = {
    config: { server: "http://127.0.0.1:4100", tokenFile: join(dir, "token") },
    dir,
    print: (line) => printed.push(line),
    cli: async (args) => {
      calls.push([...args]);
      if (args[0] === "evaluators" && args[1] === "add") {
        assert.ok(args.includes("--force"), "add passes --force");
        return okRun("Added rsi-walk-closed-account.\n");
      }
      if (args[0] === "evaluators" && args[1] === "push") {
        pushCount += 1;
        // POST /studio/v1/evaluators returns HTTP 201 on first create and HTTP 200 (unchanged, exit 0) on repeat push.
        return okRun(JSON.stringify({ name: WALK_EVALUATOR_NAME, version: 1, judge: buildWalkEvaluator() }));
      }
      const runId = args[2];
      const passed = runId === "run_v1_closed";
      return okRun(JSON.stringify({ runId, passed, score: passed ? 1 : 0 }));
    }
  };

  const first = await saveWalkEvaluations(session, servedRuns());
  const second = await saveWalkEvaluations(session, servedRuns());
  assert.equal(pushCount, 2);
  assert.equal(calls.length, 8, "both runs invoke add --force, push, and evaluate v0/v1");
  assert.equal(printed.length, 4);
  for (const out of [first, second]) {
    assert.equal(out.results.every((r) => r.ok), true);
    assert.equal(out.results[0]?.passed, false);
    assert.equal(out.results[1]?.passed, true);
  }
});

test("saveWalkEvaluations failure paths print a plain line with the cause and never throw", async () => {
  // 1. evaluators add failure
  {
    const calls: (readonly string[])[] = [];
    const printed: string[] = [];
    const session: WalkEvaluationSession = {
      config: { server: "http://127.0.0.1:4100", tokenFile: "/tmp/token" },
      print: (line) => printed.push(line),
      cli: async (args) => {
        calls.push([...args]);
        return { run: { exit: 2, stdout: "error: Invalid evaluator kind.\n", stderr: "" }, json: {} };
      }
    };
    const out = await saveWalkEvaluations(session, servedRuns());
    assert.equal(calls.length, 1, "stops after add fails");
    assert.equal(printed.length, 1);
    assert.match(printed[0]!, /Invalid evaluator kind/);
    assert.equal(out.results.length, 0);
  }

  // 2. evaluators push failure
  {
    const calls: (readonly string[])[] = [];
    const printed: string[] = [];
    const session: WalkEvaluationSession = {
      config: { server: "http://127.0.0.1:4100", tokenFile: "/tmp/token" },
      print: (line) => printed.push(line),
      cli: async (args) => {
        calls.push([...args]);
        if (args[1] === "add") return okRun("Added.\n");
        return { run: { exit: 1, stdout: "error: request_failed (HTTP 502)\n", stderr: "" }, json: {} };
      }
    };
    await saveWalkEvaluations(session, servedRuns());
    assert.equal(calls.length, 2, "stops after push fails");
    assert.equal(printed.length, 1);
    assert.match(printed[0]!, /HTTP 502/);
  }

  // 3. runs evaluate fails for v0, still evaluates v1, never throws
  {
    const printed: string[] = [];
    const session: WalkEvaluationSession = {
      config: { server: "http://127.0.0.1:4100", tokenFile: "/tmp/token" },
      print: (line) => printed.push(line),
      cli: async (args) => {
        if (args[0] === "evaluators") return okRun("{}");
        if (args[2] === "run_v0_closed") {
          return { run: { exit: 1, stdout: "", stderr: "error: No run run_v0_closed on the server.\n" }, json: {} };
        }
        return okRun(JSON.stringify({ runId: "run_v1_closed", passed: true, score: 1 }));
      }
    };
    const out = await saveWalkEvaluations(session, servedRuns());
    assert.equal(printed.length, 2);
    assert.match(printed[0]!, /run_v0_closed/);
    assert.match(printed[0]!, /No run run_v0_closed on the server/);
    assert.match(printed[1]!, /run_v1_closed/);
    assert.match(printed[1]!, /passed:\s*true/);
    assert.equal(out.results[0]?.ok, false);
    assert.equal(out.results[1]?.ok, true);
  }

  // 4. thrown error from cli runner is caught and reported as one plain line
  {
    const printed: string[] = [];
    const session: WalkEvaluationSession = {
      config: { server: "http://127.0.0.1:4100", tokenFile: "/tmp/token" },
      print: (line) => printed.push(line),
      cli: async () => {
        throw new Error("spawn omega ENOENT");
      }
    };
    await saveWalkEvaluations(session, servedRuns());
    assert.equal(printed.length, 1);
    assert.match(printed[0]!, /spawn omega ENOENT/);
  }

  // 5. invalid JSON from runs evaluate reports a plain error line and never throws
  {
    const printed: string[] = [];
    const session: WalkEvaluationSession = {
      config: { server: "http://127.0.0.1:4100", tokenFile: "/tmp/token" },
      print: (line) => printed.push(line),
      cli: async (args) => (args[0] === "evaluators" ? okRun("{}") : okRun("not json"))
    };
    const out = await saveWalkEvaluations(session, servedRuns());
    assert.equal(printed.length, 2);
    assert.match(printed[0]!, /invalid evaluation JSON response/);
    assert.equal(out.results.every((r) => !r.ok), true);
  }
});

test("saveWalkEvaluations passes explicit timeouts and reports timed-out CLI calls with a plain line and no throw", async () => {
  assert.equal(WALK_EVALUATOR_ADD_TIMEOUT_S, 60);
  assert.equal(WALK_EVALUATOR_PUSH_TIMEOUT_S, 60);
  assert.equal(WALK_EVALUATOR_EVALUATE_TIMEOUT_S, 120);

  // 1. evaluators add times out (omega() child killed on timeout resolves with exit: null)
  {
    const printed: string[] = [];
    const timeouts: (number | undefined)[] = [];
    let evalFile = "";
    const session: WalkEvaluationSession = {
      config: { server: "http://127.0.0.1:4100", tokenFile: "/tmp/token" },
      print: (line) => printed.push(line),
      cli: async (args, timeoutMs) => {
        timeouts.push(timeoutMs);
        evalFile = args[2]!;
        assert.ok(existsSync(evalFile), "temp evaluator file exists while add is running");
        return { run: { exit: null, stdout: "", stderr: "" }, json: {} };
      }
    };
    const out = await saveWalkEvaluations(session, servedRuns());
    assert.deepEqual(timeouts, [WALK_EVALUATOR_ADD_TIMEOUT_S * 1000]);
    assert.equal(printed.length, 1);
    assert.ok(!printed[0]!.includes("\n"), "prints one plain line");
    assert.match(printed[0]!, /not registered/);
    assert.match(printed[0]!, /timed out after 60 s/);
    assert.equal(out.results.length, 0);
    assert.equal(existsSync(evalFile), false, "temp evaluator file removed after add timeout");
    assert.equal(existsSync(dirname(evalFile)), false, "temp evaluator directory removed after add timeout");
  }

  // 2. evaluators push times out (exit: null)
  {
    const printed: string[] = [];
    const timeouts: (number | undefined)[] = [];
    const session: WalkEvaluationSession = {
      config: { server: "http://127.0.0.1:4100", tokenFile: "/tmp/token" },
      print: (line) => printed.push(line),
      cli: async (args, timeoutMs) => {
        timeouts.push(timeoutMs);
        if (args[1] === "add") return okRun("Added.\n");
        return { run: { exit: null, stdout: "", stderr: "" }, json: {} };
      }
    };
    const out = await saveWalkEvaluations(session, servedRuns());
    assert.deepEqual(timeouts, [WALK_EVALUATOR_ADD_TIMEOUT_S * 1000, WALK_EVALUATOR_PUSH_TIMEOUT_S * 1000]);
    assert.equal(printed.length, 1);
    assert.ok(!printed[0]!.includes("\n"));
    assert.match(printed[0]!, /not pushed/);
    assert.match(printed[0]!, /timed out after 60 s/);
    assert.equal(out.results.length, 0);
  }

  // 3. runs evaluate times out for v0 (exit: null), still evaluates v1, never throws
  {
    const printed: string[] = [];
    const timeouts: (number | undefined)[] = [];
    const session: WalkEvaluationSession = {
      config: { server: "http://127.0.0.1:4100", tokenFile: "/tmp/token" },
      print: (line) => printed.push(line),
      cli: async (args, timeoutMs) => {
        timeouts.push(timeoutMs);
        if (args[0] === "evaluators") return okRun("{}");
        if (args[2] === "run_v0_closed") {
          return { run: { exit: null, stdout: "", stderr: "" }, json: {} };
        }
        return okRun(JSON.stringify({ runId: "run_v1_closed", passed: true, score: 1 }));
      }
    };
    const out = await saveWalkEvaluations(session, servedRuns());
    assert.deepEqual(timeouts, [
      WALK_EVALUATOR_ADD_TIMEOUT_S * 1000,
      WALK_EVALUATOR_PUSH_TIMEOUT_S * 1000,
      WALK_EVALUATOR_EVALUATE_TIMEOUT_S * 1000,
      WALK_EVALUATOR_EVALUATE_TIMEOUT_S * 1000
    ]);
    assert.equal(printed.length, 2);
    assert.ok(!printed[0]!.includes("\n"));
    assert.match(printed[0]!, /run_v0_closed/);
    assert.match(printed[0]!, /timed out after 120 s/);
    assert.match(printed[1]!, /run_v1_closed/);
    assert.match(printed[1]!, /passed:\s*true/);
    assert.equal(out.results[0]?.ok, false);
    assert.equal(out.results[1]?.ok, true);
  }
});

test("saveWalkEvaluations and ServeSession.close() clean up temp files and session state on failure without private casts", async () => {
  // 1. temp evaluator file is removed when add fails (non-zero exit), even when session.dir is provided
  {
    const dir = mkdtempSync(join(scratch, "cleanup-exit-"));
    const printed: string[] = [];
    let evalFile = "";
    const session: WalkEvaluationSession = {
      config: { server: "http://127.0.0.1:4100", tokenFile: join(dir, "token") },
      dir,
      print: (line) => printed.push(line),
      cli: async (args) => {
        evalFile = args[2]!;
        assert.ok(existsSync(evalFile), "temp file exists while add executes");
        return { run: { exit: 1, stdout: "", stderr: "error: write failed\n" }, json: {} };
      }
    };
    await saveWalkEvaluations(session, servedRuns());
    assert.equal(printed.length, 1);
    assert.match(printed[0]!, /write failed/);
    assert.equal(existsSync(evalFile), false, "temp evaluator file removed on non-zero add exit");
    assert.equal(existsSync(dirname(evalFile)), false, "temp evaluator directory removed on non-zero add exit");
  }

  // 2. temp evaluator file is removed when add throws, even when session.dir is provided
  {
    const dir = mkdtempSync(join(scratch, "cleanup-throw-"));
    const printed: string[] = [];
    let evalFile = "";
    const session: WalkEvaluationSession = {
      config: { server: "http://127.0.0.1:4100", tokenFile: join(dir, "token") },
      dir,
      print: (line) => printed.push(line),
      cli: async (args) => {
        evalFile = args[2]!;
        assert.ok(existsSync(evalFile), "temp file exists before add throws");
        throw new Error("add runner crashed");
      }
    };
    await saveWalkEvaluations(session, servedRuns());
    assert.equal(printed.length, 1);
    assert.match(printed[0]!, /add runner crashed/);
    assert.equal(existsSync(evalFile), false, "temp evaluator file removed after thrown add error");
    assert.equal(existsSync(dirname(evalFile)), false, "temp evaluator directory removed after thrown add error");
  }

  // 3. temp evaluator file is already removed when push fails
  {
    const dir = mkdtempSync(join(scratch, "cleanup-push-"));
    const printed: string[] = [];
    let evalFile = "";
    let existedDuringPush = true;
    const session: WalkEvaluationSession = {
      config: { server: "http://127.0.0.1:4100", tokenFile: join(dir, "token") },
      dir,
      print: (line) => printed.push(line),
      cli: async (args) => {
        if (args[1] === "add") {
          evalFile = args[2]!;
          assert.ok(existsSync(evalFile), "temp file exists during add");
          return okRun("Added.\n");
        }
        existedDuringPush = existsSync(evalFile);
        return { run: { exit: 1, stdout: "", stderr: "error: request_failed (HTTP 500)\n" }, json: {} };
      }
    };
    await saveWalkEvaluations(session, servedRuns());
    assert.equal(existedDuringPush, false, "temp evaluator file is removed before push starts");
    assert.equal(existsSync(evalFile), false);
    assert.equal(existsSync(dirname(evalFile)), false);
    assert.equal(printed.length, 1);
    assert.match(printed[0]!, /HTTP 500/);
  }

  // 4. real ServeSession uses public runCli (no private-member cast) and close() tears down host + temp files on failure
  {
    const relay = new ModelRelay("live", join(scratch, "unused-fixture.json"), { wire: "chat-completions", model: "stub-model" });
    const session = new ServeSession({ server: "http://127.0.0.1:4100", tokenFile: join(scratch, "token") }, relay);
    await session.start();
    session.runs.push(...servedRuns());
    let evalFile = "";
    let seenTimeout: number | undefined;
    session.runCli = async (args, timeoutMs) => {
      evalFile = args[2]!;
      seenTimeout = timeoutMs;
      assert.ok(existsSync(evalFile), "temp evaluator file exists during ServeSession.runCli");
      throw new Error("simulated cli failure");
    };
    let hostClosed = false;
    const originalHostClose = session.host.close.bind(session.host);
    session.host.close = async () => {
      hostClosed = true;
      await originalHostClose();
    };
    const stdoutChunks: string[] = [];
    const originalStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await session.close();
    } finally {
      process.stdout.write = originalStdoutWrite;
    }
    assert.equal(seenTimeout, WALK_EVALUATOR_ADD_TIMEOUT_S * 1000);
    assert.equal(existsSync(evalFile), false, "ServeSession.close() cleans up temp evaluator file on failure");
    assert.equal(existsSync(dirname(evalFile)), false, "ServeSession.close() cleans up temp evaluator directory on failure");
    assert.equal(hostClosed, true, "ServeSession.close() closes ToolHost in finally even when evaluation fails");
    const output = stdoutChunks.join("");
    assert.match(output, /simulated cli failure/);
  }

  // 5. real ServeSession happy path routes all four evaluator calls through public runCli with explicit timeouts
  {
    const relay = new ModelRelay("live", join(scratch, "unused-fixture.json"), { wire: "chat-completions", model: "stub-model" });
    const session = new ServeSession({ server: "http://127.0.0.1:4100", tokenFile: join(scratch, "token") }, relay);
    const seen: { args: readonly string[]; timeoutMs: number | undefined }[] = [];
    const printed: string[] = [];
    session.runCli = async (args, timeoutMs) => {
      seen.push({ args: [...args], timeoutMs });
      if (args[0] === "evaluators") return okRun("{}");
      const runId = args[2];
      const passed = runId === "run_v1_closed";
      return okRun(JSON.stringify({ runId, passed, score: passed ? 1 : 0 }));
    };
    try {
      const out = await saveWalkEvaluations(session, servedRuns(), (line) => printed.push(line));
      assert.equal(seen.length, 4);
      assert.deepEqual(
        seen.map((entry) => entry.timeoutMs),
        [
          WALK_EVALUATOR_ADD_TIMEOUT_S * 1000,
          WALK_EVALUATOR_PUSH_TIMEOUT_S * 1000,
          WALK_EVALUATOR_EVALUATE_TIMEOUT_S * 1000,
          WALK_EVALUATOR_EVALUATE_TIMEOUT_S * 1000
        ]
      );
      assert.equal(out.results.length, 2);
      assert.equal(out.results.every((r) => r.ok), true);
      assert.equal(printed.length, 2);
    } finally {
      await session.close();
    }
  }

  // 6. serve-mode.ts has no private-member cast, no dead already-exists branch, and guards close() with finally
  {
    const serveSource = readFileSync(join(import.meta.dirname, "serve-mode.ts"), "utf8");
    const walkSection = serveSource.slice(serveSource.indexOf("export async function saveWalkEvaluations("));
    assert.ok(!walkSection.includes("as unknown as"), "saveWalkEvaluations does not cast to reach private ServeSession members");
    assert.ok(!/already exists/i.test(walkSection), "dead 'already exists' push branch is removed");
    const sessionClass = serveSource.slice(serveSource.indexOf("export class ServeSession"), serveSource.indexOf("private env()"));
    assert.match(sessionClass, /finally\s*\{[\s\S]*this\.host\.close\(\)/, "ServeSession.close() closes host in finally");
    assert.match(sessionClass, /finally\s*\{[\s\S]*rmSync\(this\.dir/, "ServeSession.close() removes session dir in finally");
  }
});

test("non-serve mode makes no evaluator calls and produces no output", async () => {
  assert.equal(serveConfig({}), undefined);
  setServeSession(undefined);
  assert.equal(serveSession(), undefined);

  // Even when saveWalkEvaluations is handed a served list without the walked runs, no CLI call or output happens.
  const calls: (readonly string[])[] = [];
  const printed: string[] = [];
  const session: WalkEvaluationSession = {
    config: { server: "http://127.0.0.1:4100", tokenFile: "/tmp/token" },
    print: (line) => printed.push(line),
    cli: async (args) => {
      calls.push([...args]);
      return okRun("{}");
    }
  };
  const out = await saveWalkEvaluations(session, [
    { runId: "run_step1", entryId: "step1.held-out.change-email", title: "step1 · held-out · change-email" }
  ]);
  assert.equal(calls.length, 0);
  assert.equal(printed.length, 0);
  assert.deepEqual(out, { lines: [], results: [] });

  // Non-serve mode demo.ts never calls saveWalkEvaluations: only ServeSession.close() wires it.
  const serveSource = readFileSync(join(import.meta.dirname, "serve-mode.ts"), "utf8");
  const closeSection = serveSource.slice(serveSource.indexOf("async close()"), serveSource.indexOf("private env()"));
  assert.ok(closeSection.includes("saveWalkEvaluations(this, this.runs)"), "ServeSession.close() invokes saveWalkEvaluations");
  const agentRunSection = serveSource.slice(serveSource.indexOf("export function agentRun("), serveSource.indexOf("export async function saveWalkEvaluations("));
  assert.ok(!agentRunSection.includes("saveWalkEvaluations"), "in-process agentRun path never touches walk evaluations");
});

test("console-walk.ts checks for Console evaluation lines when exposed and records fallback without failing", () => {
  assert.equal(EVALUATION_NOT_SHOWN, "evaluation not shown by this Console build");

  const v0Shown = inspectRunEvaluationText("run_v0", "Core runs\nStatus: Succeeded\nEvaluation\nrsi-walk-closed-account\nDid not pass (score 0)");
  assert.equal(v0Shown.shown, true);
  assert.match(v0Shown.line, /run_v0/);
  assert.match(v0Shown.line, /Did not pass/);

  const v1Shown = inspectRunEvaluationText("run_v1", "Core runs\nStatus: Succeeded\nEvaluation: Passed (score 1)");
  assert.equal(v1Shown.shown, true);
  assert.match(v1Shown.line, /run_v1/);
  assert.match(v1Shown.line, /Passed/);

  const absent = inspectRunEvaluationText("run_v0", "Core runs\nStatus: Succeeded\nOutput\n{\"answer\":\"...\"}");
  assert.equal(absent.shown, false);
  assert.match(absent.line, /run_v0/);
  assert.ok(absent.line.includes("evaluation not shown by this Console build"));

  // WALK_SPEC invokes the evaluation check in the v0/v1 loop and keeps every serve.test.ts invariant intact.
  assert.ok(WALK_SPEC.includes("checkEvaluation(page, runId)"));
  assert.ok(WALK_SPEC.includes("evaluation not shown by this Console build"));
  assert.ok(!/getByText/.test(WALK_SPEC), "serve.test.ts forbids getByText in WALK_SPEC");
  assert.ok(!/operate/i.test(WALK_SPEC), "serve.test.ts forbids operate in WALK_SPEC");
  assert.ok(!/OMEGA_CORE_SERVER_(URL|TOKEN)|OMEGA_RUNS_TOKEN|serve\/token/.test(WALK_SPEC));

  const specFile = join(scratch, "walk.spec.mjs");
  writeFileSync(specFile, WALK_SPEC);
  const checked = spawnSync(process.execPath, ["--check", specFile], { encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr);
});
