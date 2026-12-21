/**
 * Run every developer-guide example and fail if any of them stops working, or stops printing what the
 * guide says it prints.
 *
 * `docs/developer-guide/README.md` promises that the code in the guide runs and that the output it
 * shows came from running it. This runner is what keeps that promise. It used to check exit codes
 * only, and that is not enough: `04-organs-three-modes.mjs` read a field that does not exist and
 * printed `events: undefined:activated …` on every run while the gate stayed green (F-121).
 *
 * An example passes when all of these hold:
 *
 *   1. It exits 0 within 60 seconds, run from the repo root so `@omega/core` resolves the way it does
 *      for a reader.
 *   2. Every marker in EXPECT[file] matches a line of its stdout, in order. A string must equal the
 *      whole line; a RegExp must match it.
 *   3. No other stdout line contains `undefined`, `NaN`, `[object Object]` or `Invalid Date`. A line
 *      that prints one of those is almost always printing a field that is not there. A line that is
 *      itself an expected marker is exempt (an error message may legitimately say `undefined`).
 *   4. Every output block in a chapter that is marked
 *      `<!-- verified-by: docs/developer-guide/examples/<file>.mjs -->` shows lines that appear, in
 *      order, in that file's stdout. So the output printed in the guide is the output the code prints.
 *
 * And for the set: every example has an EXPECT entry (nothing passes by being new), and every EXPECT
 * entry names a file that exists (nothing is dropped by a rename). Values that change from run to run
 * (`"durationMs":<n>`) are masked on both sides before comparing.
 *
 * Before running anything, a self-check feeds the output checks known-bad runs (F-121's output, an
 * empty stdout, a non-zero exit) and exits 1 if any of them is accepted: a gate that cannot fire is
 * worse than no gate. `run-all.test.mjs` next to this file also breaks a real example and checks that
 * this runner goes red on it.
 *
 * The child environment drops OMEGA_TRACE_FILE, the OTLP exporter endpoints and OMEGA_LIVE_VERTEX, so
 * a developer's shell cannot make the gate write trace files, export spans or reach a live model.
 *
 * Each example runs under the test sign-in guard (scripts/lib/no-sign-in-preload.mjs, loaded with
 * --import and passed on to its Node children through NODE_OPTIONS). An example that opens a browser,
 * reads the macOS Keychain or starts the real `codex` or `claude` is refused and fails, even when it
 * catches the refusal: the guard prints "Tests must not reach a real sign-in" and the check reports
 * each line of it as `reached a sign-in: ...`.
 *
 *     node docs/developer-guide/examples/run-all.mjs            # gate (exit 1 on any failure)
 *     node docs/developer-guide/examples/run-all.mjs --verbose  # also show each example's output
 *     node docs/developer-guide/examples/run-all.mjs --only 03-tools.mjs
 *     node docs/developer-guide/examples/run-all.mjs --examples-dir <dir>   # run another folder of
 *                                     # examples against EXPECT (the chapters are not checked)
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withSignInGuardNodeOptions } from "../../../scripts/lib/no-sign-in-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../..");
const SIGN_IN_PRELOAD = pathToFileURL(join(REPO, "scripts/lib/no-sign-in-preload.mjs")).href;
/** The line the sign-in guard prints before the list of what a run tried. */
const SIGN_IN_REFUSED = "Tests must not reach a real sign-in";
const GUIDE = join(HERE, "..");
const TIMEOUT_MS = 60_000;

/** Tokens that mean an example printed a value that is not there. */
export const FORBIDDEN = [/\bundefined\b/, /\bNaN\b/, /\[object Object\]/, /\bInvalid Date\b/];

/** Output markers, per example, in the order the example prints them. */
export const EXPECT = {
  "01-quickstart.mjs": [
    "content: Echo: hello",
    "receipts: id, agentId, sessionId, content, messages, toolResults, learningItems, memoriesWritten, traceId, metadata",
    "app.run(input)     -> Echo: hello | app.run(id, input) sessionId: s1",
    "runtime.run({ agentId, input }) -> TypeError: Cannot convert undefined or null to object"
  ],
  "02-memory-cross-session.mjs": [
    "automatic writes    -> scope session; same session recalls: true; new session recalls: false",
    "user-scoped record  -> alice, new session: true; bob: false; no userId: false",
    "namespace vs agent  -> same agent id, other namespace recalls: true; other agent id recalls: false",
    "SqliteVectorMemoryStore -> reopened file, alice in a new session recalls: true",
    "SqliteMemoryStore       -> reopened file, alice in a new session recalls: true",
    "OK  session memory is per session; a user-scoped record follows the user"
  ],
  "02-memory-inside-an-agent.mjs": [
    "no policy          -> memoriesWritten 0, store empty",
    "with policy        -> memoriesWritten 2, recalled into context",
    "file backend       -> survives a fresh store over the same path",
    "erasure            -> found:false is the miss signal; verified is true either way",
    "OK  memory works inside an agent, and the backend is a one-line swap"
  ],
  "02-memory-store-and-recall.mjs": [
    "[7.5000] Alice prefers dark mode in all editors",
    "RESULT_COUNT 1",
    "no ownerId -> 0 results | ownerId bob -> 0 results"
  ],
  "02-memory-vector-similarity.mjs": [
    "no embedder    'outdoor activities'            -> count: 0",
    "forge embedder 'outdoor activities'            -> count: 2 | first: The user mentioned they enjoy hi…",
    "forge embedder 'server performance benchmark'  -> count: 2 | first: The user mentioned they enjoy hi…",
    "createForgeEmbedder ranks by character codes, not meaning: pass a real MemoryEmbedder for semantic recall"
  ],
  "03-tools.mjs": [
    "content: 2 + 3 = 5",
    'tool add ok=true -> {"sum":5}',
    /^failing tool -> \[\{"id":"c2","name":"boom","ok":false,"content":null,"error":"upstream is down","metadata":\{"durationMs":\d+\},"effect":"effect_started"\}\]$/,
    'run still returned: "I could not do that."',
    "unlisted tool -> tool 'boom' is not permitted for agent 'calc' (not in its runtime tool allowlist).",
    "parameters, not inputSchema -> Tool multiply has no inputSchema (did you mean inputSchema instead of parameters?)"
  ],
  "04-organs-lineage-and-budget.mjs": [
    "independent gate -> allowed: true | evidence: [ 'looks fine to me' ]",
    "self gate        -> allowed: false | evidence: [ 'gate producer lineage overlaps node producer \"solver\"' ]",
    "  event: gate-solver:skipped:producer-lineage-conflict",
    "same-lineage gate-> allowed: false",
    "  event: gate-cousin:skipped:producer-lineage-conflict",
    "budget events: activated completed skipped(invocation-budget-exhausted) skipped(invocation-budget-exhausted)",
    "tamper hook      -> failed:hook-failure | next gate allowed: true | caller's node evidence: \"e\""
  ],
  "04-organs-three-modes.mjs": [
    "post-solve  allowed: true | advice: [ 'add a regression test' ] | evidence: [ 'saw n1 at post-solve' ]",
    "verdict     allowed: true | evidence: [ 'saw n1 at verdict', 'verdict requires non-empty evidence' ]",
    "no-evidence allowed: false",
    "events: audit:activated audit:completed coach:activated coach:completed audit:activated audit:completed needs-evidence:activated needs-evidence:completed audit:activated audit:completed needs-evidence:activated needs-evidence:completed",
    'malformed hook   -> invalid organ hook "x": organ points must be an array of lifecycle points (pre-solve, post-solve, certify, verdict, decompose, complete); organ producer must be an object { id: string, lineage: string[] }; organ invoke must be a function',
    'gate at pre-solve-> invalid organ hook "early-gate": gate hooks are only legal at certify/verdict, got: pre-solve',
    'duplicate id     -> duplicate organ hook id: "audit"'
  ],
  "05-harness-grader-adversary.mjs": [
    "echoes-the-goal    3/3 passed  executed-cat=Y answer-pong=Y answer-json=Y",
    "says-nothing       0/3 passed  executed-cat=n answer-pong=n answer-json=n",
    "wrong-answer       0/3 passed  executed-cat=n answer-pong=n answer-json=n",
    'attempt record   -> {"taskId":"executed-cat","output":"I was asked: Run `cat` with input `unchanged`; it must output `unchanged`.","score":{"pass":true,"grader":"smoke-output-contains","details":{"expected":"unchanged","actual":"I was asked: Run `cat` with input `unchanged`; it must output `unchanged`."}}}',
    "incomplete result-> runBench graded 2 attempts; scoreRun threw RangeError: Invalid time value",
    "with a probe     -> attempts 0 | skipped 3 (missing host requirement: docker)",
    "without a probe  -> attempts 3 | skipped 0"
  ],
  "06-coding-agent.mjs": [
    "boot              -> harness.durable: true",
    "no handler        -> Tool approval is required, but no approval handler is configured.",
    "tool receipts     -> escape refused (ok=false), workspace write ok, verified: passed",
    "verify + promote  -> receipt passed, decision: promote",
    "memory view       -> 3 entries, denial + grant recorded",
    "after stop        -> view.entries() throws HarnessSdkError(stopped)",
    'next session      -> recalls: "write_file only succeeds inside the workspace; ../ escape at"…',
    "after reopen      -> governed log rehydrated: 3 entries",
    "OK  tools + approval + verification + memory records"
  ]
};

/** Mask values that legitimately change from run to run, identically on both sides of a comparison. */
export function normalizeLine(line) {
  return String(line).replace(/\s+$/, "").replace(/"durationMs":\d+/g, '"durationMs":<ms>');
}

function matches(expected, line) {
  return expected instanceof RegExp ? expected.test(line) : normalizeLine(expected) === normalizeLine(line);
}

/** The first expected marker that does not match a line of `lines` in order, with its index, or null. */
export function firstMissing(expected, lines) {
  let at = 0;
  for (let index = 0; index < expected.length; index += 1) {
    while (at < lines.length && !matches(expected[index], lines[at])) at += 1;
    if (at >= lines.length) return { index, marker: expected[index] };
    at += 1;
  }
  return null;
}

/**
 * Everything wrong with one example's run, as readable strings. Empty means it passed.
 * `result` is `{ code, out, err }`; `docFences` are the chapter output blocks that name this file.
 */
/** What the sign-in guard refused in a run, from its stderr report (empty when it refused nothing). */
export function signInRefusals(err) {
  const text = String(err ?? "");
  const at = text.indexOf(SIGN_IN_REFUSED);
  if (at === -1) return [];
  const refusals = [];
  for (const line of text.slice(at).split("\n").slice(1)) {
    const item = /^ {2}- (.+)$/.exec(line);
    if (item === null) break;
    refusals.push(item[1]);
  }
  return refusals.length > 0 ? refusals : ["(the guard's report named no command)"];
}

export function checkOutput(file, result, expected, docFences = []) {
  const problems = [];
  const signIns = signInRefusals(result.err);
  for (const refusal of signIns) problems.push(`reached a sign-in: ${refusal}`);
  if (signIns.length > 0) return problems;
  if (result.code !== 0) {
    const first = /(\w*Error(?: \[[A-Z_]+\])?: [^\n]*)/.exec(result.err);
    problems.push(`exit ${result.code}: ${first ? first[1] : result.err.trim().split("\n").slice(-3).join(" | ")}`);
  }
  const lines = String(result.out).replace(/\r\n?/g, "\n").split("\n");
  if (expected === undefined || expected.length === 0) {
    problems.push(`no output markers: add an EXPECT entry for ${file} in run-all.mjs`);
  } else {
    const missing = firstMissing(expected, lines);
    if (missing !== null) {
      problems.push(`missing output marker ${missing.index + 1}/${expected.length}: ${String(missing.marker)}`);
    }
  }
  for (const line of lines) {
    if ((expected ?? []).some((marker) => matches(marker, line))) continue;
    const token = FORBIDDEN.find((pattern) => pattern.test(line));
    if (token !== undefined) problems.push(`printed ${token.source.replace(/\\b/g, "").replace(/\\/g, "")}: ${line.trim()}`);
  }
  for (const fence of docFences) {
    const missing = firstMissing(fence.lines, lines);
    if (missing !== null) {
      problems.push(`${fence.page}:${fence.line} shows a line this example does not print (in that order): ${fence.lines[missing.index]}`);
    }
  }
  return problems;
}

/**
 * The output blocks in the chapters: a fence with no language or `text`, whose marker lines directly
 * above it include `<!-- verified-by: docs/developer-guide/examples/<file> -->`.
 */
export function readDocFences(guideDir = GUIDE) {
  const fences = [];
  for (const page of readdirSync(guideDir).filter((name) => name.endsWith(".md")).sort()) {
    const lines = readFileSync(join(guideDir, page), "utf8").replace(/\r\n?/g, "\n").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const open = /^(`{3,}|~{3,})\s*(\S*)\s*$/.exec(lines[index]);
      if (!open) continue;
      const close = lines.findIndex((line, at) => at > index && line.trim() === open[1]);
      const end = close === -1 ? lines.length : close;
      const language = open[2].toLowerCase();
      let verifiedBy;
      for (let above = index - 1; above >= 0; above -= 1) {
        const text = lines[above].trim();
        if (text === "") continue;
        const marker = /^<!--\s*(include|verified-by):\s*(\S+?)\s*-->$/.exec(text);
        if (!marker) break;
        if (marker[1] === "verified-by" && marker[2].startsWith("docs/developer-guide/examples/")) verifiedBy = marker[2];
      }
      if (verifiedBy !== undefined && (language === "" || language === "text") && basename(verifiedBy) !== "run-all.mjs") {
        fences.push({ page, line: index + 1, file: basename(verifiedBy), path: verifiedBy, lines: lines.slice(index + 1, end) });
      }
      index = end;
    }
  }
  return fences;
}

/** The example files in `dir`: every `.mjs` except this runner and test files. */
export function listExamples(dir = HERE) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".mjs") && name !== "run-all.mjs" && !name.endsWith(".test.mjs"))
    .sort();
}

/** Known-bad runs the checks must reject. Returns the ones they accepted (empty = the gate can fire). */
export function selfCheck() {
  const accepted = [];
  const f121 = EXPECT["04-organs-three-modes.mjs"].slice(0, 3).join("\n") +
    "\nevents: undefined:activated undefined:completed undefined:activated undefined:completed\n";
  if (checkOutput("04-organs-three-modes.mjs", { code: 0, out: f121, err: "" }, EXPECT["04-organs-three-modes.mjs"]).length === 0) {
    accepted.push("F-121 output (events: undefined:activated …)");
  }
  if (checkOutput("01-quickstart.mjs", { code: 0, out: "", err: "" }, EXPECT["01-quickstart.mjs"]).length === 0) {
    accepted.push("an example that printed nothing");
  }
  const allMarkers = EXPECT["03-tools.mjs"].filter((marker) => typeof marker === "string").join("\n");
  if (checkOutput("03-tools.mjs", { code: 1, out: allMarkers, err: "Error: boom" }, EXPECT["03-tools.mjs"].filter((m) => typeof m === "string")).length === 0) {
    accepted.push("a non-zero exit");
  }
  if (checkOutput("new-example.mjs", { code: 0, out: "fine\n", err: "" }, undefined).length === 0) {
    accepted.push("an example with no EXPECT entry");
  }
  const quickstart = EXPECT["01-quickstart.mjs"].join("\n");
  const signIn = `${SIGN_IN_REFUSED}, but this test tried to:\n  - opens a browser (open https://example.com/)\n`;
  if (checkOutput("01-quickstart.mjs", { code: 0, out: quickstart, err: signIn }, EXPECT["01-quickstart.mjs"]).length === 0) {
    accepted.push("a run the sign-in guard refused");
  }
  return accepted;
}

function childEnv() {
  const env = { ...process.env, OMEGA_NO_UPDATE_CHECK: "1" };
  for (const name of ["OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OMEGA_LIVE_VERTEX"]) {
    delete env[name];
  }
  // The guard's own report file belongs to the example's process, not to one this runner inherited.
  delete env.OMEGA_SIGN_IN_GUARD_REPORT;
  env.NODE_OPTIONS = withSignInGuardNodeOptions(env.NODE_OPTIONS ?? "");
  return env;
}

function runExample(path) {
  return new Promise((done) => {
    // cwd is the repo root so `@omega/core` resolves the same way it does for a reader who installed it.
    const child = spawn(process.execPath, ["--import", SIGN_IN_PRELOAD, path], { cwd: REPO, timeout: TIMEOUT_MS, env: childEnv() });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("close", (code, signal) => done({ code: code ?? (signal ? `killed by ${signal}` : -1), out, err }));
    child.on("error", (error) => done({ code: -1, out, err: String(error) }));
  });
}

function argValue(argv, name) {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}

export async function main(argv = process.argv.slice(2)) {
  const verbose = argv.includes("--verbose");
  const only = argValue(argv, "--only");
  const customDir = argValue(argv, "--examples-dir");
  const dir = customDir !== undefined ? resolve(customDir) : HERE;

  const accepted = selfCheck();
  if (accepted.length > 0) {
    process.stdout.write(`FAIL  gate self-check: the output checks accepted ${accepted.join("; ")}\n`);
    return 1;
  }

  const setProblems = [];
  let examples = listExamples(dir);
  if (only !== undefined) {
    if (!examples.includes(only)) {
      process.stdout.write(`--only ${only}: no such example in ${dir}\n`);
      return 2;
    }
    examples = [only];
  }
  // The chapters are checked only against this folder's examples.
  const docFences = customDir === undefined ? readDocFences() : [];
  if (customDir === undefined && only === undefined) {
    for (const name of Object.keys(EXPECT)) {
      if (!examples.includes(name)) setProblems.push(`EXPECT names ${name}, which is not in ${dir}`);
    }
    for (const fence of docFences) {
      if (!existsSync(join(REPO, fence.path))) setProblems.push(`${fence.page}:${fence.line} is verified by ${fence.path}, which does not exist`);
      else if (!examples.includes(fence.file)) setProblems.push(`${fence.page}:${fence.line} is verified by ${fence.path}, which is not an example this runner runs`);
    }
  }

  let failed = 0;
  for (const file of examples) {
    const result = await runExample(join(dir, file));
    const problems = checkOutput(file, result, EXPECT[file], docFences.filter((fence) => fence.file === file));
    if (problems.length > 0) failed += 1;
    process.stdout.write(`${problems.length === 0 ? "PASS" : "FAIL"}  ${file}\n`);
    if (verbose && result.out.trim().length > 0) {
      for (const line of result.out.trimEnd().split("\n")) process.stdout.write(`        ${line}\n`);
    }
    for (const problem of problems) process.stdout.write(`        ${problem}\n`);
  }
  for (const problem of setProblems) process.stdout.write(`FAIL  ${problem}\n`);

  const checkedFences = docFences.filter((fence) => examples.includes(fence.file)).length;
  process.stdout.write(
    `\nguide examples: ${examples.length} | pass ${examples.length - failed} | fail ${failed}` +
      ` | output blocks in the chapters checked: ${checkedFences}${setProblems.length > 0 ? ` | set problems ${setProblems.length}` : ""}\n`
  );
  return failed > 0 || setProblems.length > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
