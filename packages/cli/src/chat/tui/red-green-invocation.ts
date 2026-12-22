/**
 * Test invocations for red→green evidence (red-green-evidence.ts) — one concern: which tool results
 * are test runs, exactly what each one ran (working directory, environment, runner, flags, targets),
 * and when a passing run witnesses a failing one.
 *
 * Deliberately conservative, because a false "green" skips real verification:
 *  - only a command a shell-like tool RAN, or a known test tool, is a test run. A runner must be the
 *    command's own head: `./test` and `bin/test` count, `grep -r test src`, `ls test` and the `test`
 *    shell builtin never do;
 *  - a `cd <dir>` and the call's `cwd`, `VAR=value` prefixes and a sourced venv are part of what
 *    ran: `cd packages/a && npm test`, `CI=true npm test` and a root `npm test` are three runs;
 *  - a run is CONCLUSIVE only when it is nothing but `cd`s, venv activations and test commands joined
 *    by `&&` — anything else (a build, a lint, `export`, `trap`, a pipe, `;`) could have produced or
 *    masked its exit status, so it is neither a reproducer nor a covering green;
 *  - a passing run covers a failing one only when it ran at least everything the failing one did.
 *    How targets compare depends on the runner (see {@link TargetsMode}).
 */
import {
  cdTarget,
  commandText,
  isRecord,
  resolveWorkspacePath,
  shellStartContext,
  SHELL_TOOL,
  splitEnvPrefix,
  splitShellPieces,
  unwrapSubshell,
  venvActivation,
  type RedGreenToolResult,
} from "./red-green-shell.js";

export { commandText, isRecord, resolveWorkspacePath, SHELL_TOOL, type RedGreenToolResult } from "./red-green-shell.js";

/** The guard's historical test-tool pattern. It only TIMES the full posture's gates; see {@link RED_GREEN_TEST_TOOL}. */
export const DEDICATED_TEST_TOOL = /(?:^|[_-])(?:test|tests|pytest|vitest|jest|mocha)(?:$|[_-])/u;
/** A tool red→green reads as a test runner: a known runner NAME (the leaf of an MCP name), not any `_test` suffix. */
export const RED_GREEN_TEST_TOOL = /^(?:run_tests?|run_test_suite|test_runner|run_(?:pytest|jest|vitest|mocha)|pytest|vitest|jest|mocha)$/u;
const DISPLAY_MAX_CHARS = 160;

export function commandEvidence(content: unknown): string {
  if (!isRecord(content)) return "";
  const evidence = isRecord(content.evidence) ? content.evidence : undefined;
  for (const value of [content.commandLine, evidence?.commandLine]) {
    if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
      return value.join(" ");
    }
    if (typeof value === "string") return value;
  }
  return "";
}

/**
 * The guard's historical test-run recogniser (a test tool, or a runner named anywhere in the
 * command). It only TIMES the full posture's verification gate, so it stays as it always was;
 * red→green reads the anchored {@link testInvocation} instead.
 */
export function isTestExecution(name: string, detail = "", content?: unknown): boolean {
  const tool = name.toLowerCase();
  if (DEDICATED_TEST_TOOL.test(tool)) return true;
  const command = `${commandEvidence(content)} ${detail}`.trim().toLowerCase();
  return (
    /(?:^|\s)(?:python\d*(?:\.\d+)?\s+(?:-m\s+)?(?:pytest|sympy\.utilities\.runtests)|pytest|vitest|jest|mocha)(?:\s|$)/u.test(command) ||
    /(?:^|\s)(?:\.\/)?(?:bin\/)?test(?:\s|$)/u.test(command) ||
    /(?:^|\s)(?:cargo|go|pnpm|npm|yarn|bun)\s+(?:run\s+)?test(?:\s|$)/u.test(command)
  );
}

/** The leaf of a tool name: `github__run_tests` and `mcp:run_tests` are `run_tests`. */
export function toolLeaf(name: string): string {
  const tool = name.toLowerCase();
  return tool.split(/__|:/u).at(-1) ?? tool;
}

/**
 * How a runner's positional arguments relate to what it runs.
 *  - `filter` (jest, vitest, cargo test): they filter the runner's own discovery, so the bare run
 *    covers any targeted run of it, and so does a superset of its targets;
 *  - `explicit` (pytest, unittest, go test, mocha, node --test, deno test): a named target runs even
 *    where discovery would not look (`pytest repro.py` under `testpaths`), so only a superset covers;
 *  - `opaque` (npm-family `test` scripts, `./test`, make/mvn/gradle/…): the arguments go to a script
 *    this reading cannot see, so only the same arguments in the same order cover.
 */
export type TargetsMode = "filter" | "explicit" | "opaque";

const RUNNER_HEADS: ReadonlyArray<{ readonly head: RegExp; readonly targets: TargetsMode; readonly failureExits?: readonly number[] }> = [
  { head: /^(?:npm|pnpm|yarn|bun) test(?=\s|$)/u, targets: "opaque" },
  { head: /^cargo test(?=\s|$)/u, targets: "filter", failureExits: [101] },
  { head: /^deno test(?=\s|$)/u, targets: "explicit" },
  // pytest: 1 = tests failed; 2-5 = interrupted, internal error, usage error, nothing collected.
  { head: /^pytest(?=\s|$)/u, targets: "explicit", failureExits: [1] },
  { head: /^python(?: -{1,2}[\w-]+)* -m unittest(?=\s|$)/u, targets: "explicit", failureExits: [1] },
  { head: /^vitest(?: run)?(?=\s|$)/u, targets: "filter" },
  { head: /^jest(?=\s|$)/u, targets: "filter" },
  { head: /^playwright test(?=\s|$)/u, targets: "filter" },
  { head: /^node --test(?=\s|$)/u, targets: "explicit" },
  { head: /^python -m sympy\.utilities\.runtests(?=\s|$)/u, targets: "explicit" },
  { head: /^mocha(?=\s|$)/u, targets: "explicit" },
  { head: /^go test(?=\s|$)/u, targets: "explicit", failureExits: [1, 2] },
  { head: /^(?:make|mvn|\.\/mvnw|gradle|\.\/gradlew|dotnet|mix|swift) test(?=\s|$)/u, targets: "opaque" },
  // A test SCRIPT by path. The bare word `test` is always the shell builtin, never a suite.
  { head: /^(?:\.\/|bin\/|\.\/bin\/)test(?=\s|$)/u, targets: "opaque" },
];

/** Flags under which a runner lists, compiles or plans tests without running them (`go test -c`). */
export const NON_EXECUTING_FLAG = /^(?:--co|--collect-only|--setup-plan|--setup-only|--fixtures(?:-per-test)?|--markers|--version|-V|--help|-h|--listTests|--list-tests|--list|-list|--no-run|--showConfig|--show-config|--dry-run|--dryrun|-c)$/u;
/**
 * Flags that change only how results are REPORTED, never which tests run or what passing means, and
 * take no separate value: `pytest -q x.py` and `pytest x.py -v` are the same run.
 */
const OUTPUT_ONLY_FLAG = /^(?:-q|--quiet|-v+|--verbose|-s|--capture=\S+|--tb=\S+|-r[fEsxXpPaAwN]+|--colou?rs?(?:=\S+)?|--no-colou?r|--no-header|--no-summary|--durations=\S+|--silent|--reporter=\S+|--test-reporter=\S+|-count=1|--nocapture|--show-output|--runInBand|--maxWorkers=\S+)$/u;
/** Runners whose `-v` is `--version` (prints a version, exits 0), not pytest's `--verbose`. */
const VERSION_SHORT_FLAG_RUNNER = /^(?:jest|vitest(?: run)?|node --test)$/u;
/** `node -v calc.test.js` / `bun -v …` print a version and never run the file. */
const DIRECT_VERSION_RUN = /^(?:node|bun)(?:\s+-{1,2}[\w-]+)*\s+-v(?:\s|$)/u;
/** `vitest list`, `vitest bench`, `vitest typecheck`, … are not the test run `vitest` is. */
const VITEST_NON_RUN_SUBCOMMAND = /^(?:list|bench|typecheck|init|watch|dev|related)$/u;

/**
 * Direct execution of a test FILE (`python3 test_pager.py`, `node calc.test.js`), which the
 * historical recogniser misses. Only an identical run covers one.
 */
const DIRECT_TEST_FILE = /^(?:python|node|bun|deno(?:\s+(?:run|test))?|tsx|ts-node|ruby)(?:\s+-{1,2}[\w-]+)*\s+(?:\.\/)?(?:[\w.-]+\/)*(?:test_[\w.-]*|[\w.-]*_test|[\w.-]+\.(?:test|spec)|tests?)\.(?:py|[cm]?js|[cm]?ts|rb)(?:\s|$)/u;

export interface TestSegment {
  /** Working-directory key ("" = the workspace root). */
  readonly context: string;
  /** Sourced venvs and `VAR=value` prefixes in force, sorted: they must match exactly. */
  readonly env: readonly string[];
  readonly runner: string;
  /** Flag tokens, sorted (a flag may change what runs, so flags must match exactly). */
  readonly flags: readonly string[];
  /** Positional (focusing) tokens, sorted and unique. */
  readonly targets: readonly string[];
  /** Every token after the runner, in the order given (what an opaque script receives). */
  readonly args: readonly string[];
  readonly targetsMode: TargetsMode;
  /** Exit codes that mean the tests failed; any other nonzero exit is inconclusive. Absent = 1-123. */
  readonly failureExits?: readonly number[];
  /** Some flag is directly followed by a positional token, which may be that flag's VALUE (`-k edge`). */
  readonly flagValueAmbiguous: boolean;
  /** A direct test-file run or a dedicated test tool: only an identical run covers it. */
  readonly exactOnly: boolean;
  readonly text: string;
}

export interface TestInvocation {
  readonly segments: readonly TestSegment[];
  readonly display: string;
  /** Nothing can mask the command's exit status: its pieces are joined only by `&&`. */
  readonly exitIsTheTests: boolean;
  /** Its only pieces are `cd`s, venv activations and test commands, so a nonzero exit is the tests'. */
  readonly pure: boolean;
  /** Workspace paths the command names — its test script, test files, path targets and venv. */
  readonly namedPaths: readonly string[];
}

function normalizeTestSegment(segment: string): string {
  return segment
    .replace(/\s+\d*>&\d+/gu, "")
    .replace(/\s+(?:\d*>>?|&>)\s*\/dev\/null\b/gu, "")
    .replace(/^(?:npx|bunx|pnpx)\s+/u, "")
    .replace(/^(?:pnpm|yarn)\s+(?:exec\s+|dlx\s+)?(?=(?:vitest|jest|mocha|pytest|playwright)(?:\s|$))/u, "")
    .replace(/^(npm|pnpm|yarn|bun)\s+run\s+test(?=\s|$)/u, "$1 test")
    .replace(/^python\d*(?:\.\d+)?\s+-m\s+pytest(?=\s|$)/u, "pytest")
    .replace(/^python\d*(?:\.\d+)?(?=\s)/u, "python")
    .replace(/\s+--\s*$/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Split on unquoted spaces and drop the quotes, as the shell does: `pytest '-k' "a b"` is the flag
 * `-k` and the value `a b`, never a target named `'-k'`.
 */
function argumentTokens(text: string): string[] {
  return [...text.matchAll(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/gu)]
    .map((match) => match[0].replace(/'([^']*)'|"([^"]*)"/gu, (_quoted, single?: string, double?: string) => single ?? double ?? ""));
}

/** The `test` shell BUILTIN (`test -f x`), which the historical recogniser also matches. */
const SHELL_TEST_BUILTIN = /^test(?:\s|$)/u;
/** Shell syntax a plain test command never needs: functions, subshells, expansions, redirects, escapes. */
const SHELL_SYNTAX = /[`$(){}<>\\;|&]/u;

function parseTestSegment(text: string, context: string, env: readonly string[]): TestSegment | undefined {
  if (SHELL_TEST_BUILTIN.test(text) || SHELL_SYNTAX.test(text)) return undefined;
  for (const { head, targets: targetsMode, failureExits } of RUNNER_HEADS) {
    const match = head.exec(text);
    if (match === null) continue;
    const args = argumentTokens(text.slice(match[0].length)).filter((token) => token.length > 0);
    if (args.some((token) => NON_EXECUTING_FLAG.test(token))) return undefined;
    if (VERSION_SHORT_FLAG_RUNNER.test(match[0]) && args.includes("-v")) return undefined;
    if (match[0] === "vitest" && VITEST_NON_RUN_SUBCOMMAND.test(args[0] ?? "")) return undefined;
    const rest = args.filter((token) => token !== "--" && !OUTPUT_ONLY_FLAG.test(token));
    return {
      context,
      env,
      runner: match[0],
      flags: rest.filter((token) => token.startsWith("-")).sort(),
      targets: [...new Set(rest.filter((token) => !token.startsWith("-")))].sort(),
      args,
      targetsMode,
      ...(failureExits !== undefined ? { failureExits } : {}),
      flagValueAmbiguous: rest.some((token, index) =>
        token.startsWith("-") && !token.includes("=") && rest[index + 1] !== undefined && !rest[index + 1]!.startsWith("-")),
      exactOnly: false,
      text,
    };
  }
  if (DIRECT_TEST_FILE.test(text) && !DIRECT_VERSION_RUN.test(text)) {
    return { context, env, runner: text, flags: [], targets: [], args: [], targetsMode: "opaque", flagValueAmbiguous: false, exactOnly: true, text };
  }
  return undefined;
}

/**
 * Is this raw shell piece (one command between `&&`, `||`, `;`, `|`) itself a test run? A test run
 * READS its test files: `python3 test_pager.py | tee out.log` writes `out.log`, not the test.
 */
export function isTestCommandPiece(raw: string): boolean {
  const { rest } = splitEnvPrefix(raw);
  return parseTestSegment(normalizeTestSegment(rest.replace(/\s+\d*>>?\s*\S+/gu, "")), "", []) !== undefined;
}

function segmentNamedPaths(segment: TestSegment, workspaceRoot?: string): string[] {
  return argumentTokens(segment.text)
    .filter((token) => !token.startsWith("-") && /[/.]/u.test(token))
    .map((token) => resolveWorkspacePath(segment.context, token.replace(/::.*$/u, ""), workspaceRoot));
}

/** A stable rendering of a dedicated test tool's call arguments: they choose what it runs. */
function stableArguments(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableArguments).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableArguments(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function testInvocation(result: RedGreenToolResult, workspaceRoot?: string): TestInvocation | undefined {
  const command = commandText(result);
  const display = command.length <= DISPLAY_MAX_CHARS ? command : `${command.slice(0, DISPLAY_MAX_CHARS - 1)}…`;
  const tool = result.name.toLowerCase();
  if (RED_GREEN_TEST_TOOL.test(toolLeaf(tool)) && !SHELL_TOOL.test(tool)) {
    const text = `${tool} ${stableArguments(result.arguments ?? {})} ${normalizeTestSegment(command)}`.trim();
    return {
      segments: [{ context: "", env: [], runner: text, flags: [], targets: [], args: [], targetsMode: "opaque", flagValueAmbiguous: false, exactOnly: true, text }],
      display: display || tool,
      exitIsTheTests: true,
      pure: true,
      namedPaths: [],
    };
  }
  // Only a command a shell-like tool RAN is a test run; a search for "test" is not. A run fed stdin
  // is not a plain test run either.
  if (!SHELL_TOOL.test(tool) || command.length === 0) return undefined;
  if (isRecord(result.arguments) && typeof result.arguments.stdin === "string" && result.arguments.stdin.length > 0) return undefined;
  let context = shellStartContext(result.arguments, workspaceRoot);
  const activations: string[] = [];
  const segments: TestSegment[] = [];
  const pieces = splitShellPieces(unwrapSubshell(command));
  let pure = true;
  for (const piece of pieces) {
    const { env, rest } = splitEnvPrefix(piece.text);
    const cd = env.length === 0 ? cdTarget(rest) : undefined;
    if (cd !== undefined) {
      // A directory change is context for what follows, never a test run itself.
      context = resolveWorkspacePath(context, cd, workspaceRoot);
      continue;
    }
    const activate = env.length === 0 ? venvActivation(rest) : undefined;
    if (activate !== undefined) {
      activations.push(resolveWorkspacePath(context, activate, workspaceRoot));
      continue;
    }
    const identity = [...activations.map((script) => `source ${script}`), ...[...env].sort()];
    const segment = rest.length > 0 ? parseTestSegment(normalizeTestSegment(rest), context, identity) : undefined;
    if (segment !== undefined) segments.push(segment);
    else pure = false;
  }
  if (segments.length === 0) return undefined;
  return {
    segments,
    display,
    exitIsTheTests: pieces.every((piece) => piece.next === "&&" || piece.next === ""),
    pure,
    namedPaths: [...segments.flatMap((segment) => segmentNamedPaths(segment, workspaceRoot)), ...activations],
  };
}

/** Is `exit` a test FAILURE for this invocation (not a timeout, a signal, a usage error or an empty run)? */
export function isTestFailureExit(invocation: TestInvocation, exit: number): boolean {
  if (exit <= 0 || exit >= 124) return false;
  return invocation.segments.some((segment) => segment.failureExits === undefined || segment.failureExits.includes(exit));
}

function sameTokens(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((token, index) => token === right[index]);
}

/** Does running `passing` run `failing`? A pytest file runs its node ids; a unittest module its cases. */
function targetContains(runner: string, passing: string, failing: string): boolean {
  if (passing === failing) return true;
  if (runner === "pytest") return failing.startsWith(`${passing}::`) || failing.startsWith(`${passing}[`);
  if (runner.endsWith("-m unittest")) return failing.startsWith(`${passing}.`);
  return false;
}

/** Did the passing segment run at least everything the failing one did? */
export function segmentCovers(passing: TestSegment, failing: TestSegment): boolean {
  if (passing.context !== failing.context || !sameTokens(passing.env, failing.env)) return false;
  if (passing.text === failing.text) return true;
  if (passing.exactOnly || failing.exactOnly || passing.runner !== failing.runner) return false;
  // The same arguments in the same order, once the shell's quotes are gone, are the same run.
  if (sameTokens(passing.args, failing.args)) return true;
  if (passing.targetsMode === "opaque") return false;
  if (!sameTokens(passing.flags, failing.flags)) return false;
  // The same flags and targets in another order is the same run (`pytest x.py -v -x` / `pytest x.py
  // -x -v`) — unless a flag may be taking the next token as its value (`-k a -m b` / `-k b -m a`).
  if (!passing.flagValueAmbiguous && !failing.flagValueAmbiguous && sameTokens(passing.targets, failing.targets)) return true;
  // No focusing target: the whole suite. It covers a focused run only where targets FILTER discovery.
  if (passing.targets.length === 0) return failing.targets.length === 0 || passing.targetsMode === "filter";
  // A focused pass says nothing about an unfocused failure.
  if (failing.targets.length === 0) return false;
  // With flags present a positional token may be a flag's VALUE (`-k edge`), so only an identical
  // run covers a focused one.
  if (passing.flags.length > 0) return false;
  return failing.targets.every((target) => passing.targets.some((candidate) => targetContains(passing.runner, candidate, target)));
}

export function invocationCovers(passing: TestInvocation, failing: TestInvocation): boolean {
  return failing.segments.every((failed) => passing.segments.some((passed) => segmentCovers(passed, failed)));
}
