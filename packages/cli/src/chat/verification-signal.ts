/**
 * Which of a turn's tool results was a real check (tests, lint, typecheck), and how the last one ended: the evidence
 * behind the fast verify gate's `fast:test-signal` (verify-tree.ts).
 *
 * Only the command that ran is read, never what it printed: a README that mentions `pytest` is not a test run. A call that
 * starts no check (`pytest --version`, `--collect-only`, `cat jest.config.js`) says nothing, so it cannot clear an earlier
 * failure either. The exit code is the check's own only when nothing after it can hide it; behind `|| true`, a pipe or
 * `; echo done` the check's own summary has to show how it ended, and without one the run is `inconclusive`. So is a run
 * that reports it had no tests. A command line that exited non-zero never counts as passed, whatever it printed.
 */
import type { ToolResult } from "@omega/core";
import { ownField } from "../own-fields.js";
import { LAUNCHER_ERROR, NOTHING_RAN } from "./tui/red-green-evidence.js";
import {
  DEDICATED_TEST_TOOL,
  isTestCommandPiece,
  NON_EXECUTING_FLAG,
  RED_GREEN_TEST_TOOL,
  toolLeaf,
} from "./tui/red-green-invocation.js";
import {
  commandText,
  isRecord,
  shellSkeleton,
  shellWords,
  SHELL_TOOL,
  splitEnvPrefix,
  splitShellPieces,
  unwrapSubshell,
  type ShellPiece,
} from "./tui/red-green-shell.js";
import { deriveToolResultState } from "./tui/tool-result-status.js";

/**
 * `none`: no check ran. `inconclusive`: one ran but did not show a result (no tests ran, or its exit code was hidden and
 * its output names no result), or it exited 0 while its own summary counts a failed test.
 */
export type TurnVerificationState = "none" | "passed" | "failed" | "inconclusive";

export interface TurnVerificationSignal {
  readonly state: TurnVerificationState;
  /** The check that decided the state, cut to 80 characters. */
  readonly command?: string;
  /** The test run exited 0 although its own summary counts a failure. */
  readonly countsFailure?: true;
  /** The command line exited non-zero, and the exit code may not be the check's own. */
  readonly lineFailed?: true;
}

interface CheckRun {
  readonly outcome: Exclude<TurnVerificationState, "none">;
  readonly isTest: boolean;
  readonly command: string;
  readonly countsFailure: boolean;
  readonly lineFailed: boolean;
}

/** A package.json script that is a check by its name: `test`, `test:unit`, `lint`, `type-check`. */
const CHECK_SCRIPT = String.raw`(?:(?:test|lint)(?:[:-][\w:-]+)?|(?:type-?check|check|build)(?::[\w:-]+)?|check-types)`;
/** Options of a package manager, each with its value when it takes one: `--prefix web`, `-s`, `-w=@acme/a`. */
const MANAGER_OPTIONS = String.raw`(?:\s+-\S+(?:\s+(?!-|(?:t|run|run-script|workspace|${CHECK_SCRIPT})(?:\s|$))\S+)?)*`;
const RUN = String.raw`(?:run|run-script)${MANAGER_OPTIONS}\s+`;
/** Targets and options before the one that is a check: `make -C api test`, `./gradlew clean :app:test`. */
const BUILD_TOOL = String.raw`(?:g?make|mvnw?|gradlew?)(?:\s+(?:-[CfIoWxp]\s+\S+|(?!-[CfIoWxp]\s)\S+))*\s+(?:\S*:)?(?:test|check|lint|type-?check)`;
/** A check tool named as a whole word (`npx vitest`, `uv run mypy`), not part of a file name (`jest.config.js`). */
const CHECK_COMMAND = new RegExp(
  String.raw`(?:^|[\s/])(?:vitest|jest|mocha|pytest|unittest|tox|nox|playwright\s+test|(?:node|bun|deno)(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:--)?test|cargo\s+(?:test|nextest|check|clippy)|go\s+(?:test|vet)|npm${MANAGER_OPTIONS}\s+(?:t|test|${RUN}${CHECK_SCRIPT})|(?:pnpm|yarn|bun)${MANAGER_OPTIONS}(?:\s+workspace\s+\S+)?\s+(?:${RUN})?${CHECK_SCRIPT}|(?:turbo|nx)(?:\s+run)?\s+${CHECK_SCRIPT}|tsc|eslint|ruff|mypy|pyright|flake8|${BUILD_TOOL}|(?:dotnet|swift|mix)\s+(?:test|check)|ctest|rspec|phpunit)(?=\s|$)`,
  "iu",
);
/** The last word of a {@link CHECK_COMMAND} match that runs tests, not a lint, type check or build. */
const TEST_WORD =
  /^(?!(?:lint|check|type-?check|build)\b)(?:\S*(?:test|jest|mocha|rspec|phpunit)\S*|t|tox|nox)$/iu;
/** `tox -e lint`, `nox -s mypy`: the environment is not a test run. */
const LINT_ENVIRONMENT =
  /(?:^|[\s/])(?:tox|nox)\s.*\b(?:lint|types?|typing|mypy|ruff|flake8|format|style|docs?)\b/iu;
/** A build tool told to print, plan or skip the check instead of running it: `make -n test`, `mvn -DskipTests`. */
const PLANS_ONLY =
  /(?:^|[\s/])(?:g?make\s(?:.*\s)?(?:-[a-z]*[nqt][a-z]*|--(?:just-print|recon|question|touch))|gradlew?\s(?:.*\s)?-m|mvnw?\s(?:.*\s)?-D(?:skipTests|maven\.test\.skip)(?:=true)?|tox\s(?:.*\s)?(?:-l|-a|--listenvs(?:-all)?|--notest|--showconfig|list|config|devenv)|nox\s(?:.*\s)?-l)(?=\s|$)/iu;
/** Commands that read, print, install or move things: a check tool in their arguments is not run by them. */
const NOT_A_CHECK_HEAD =
  /^(?:cat|less|more|head|tail|wc|ls|tree|echo|printf|grep|egrep|fgrep|rg|ag|ack|find|fd|which|type|command|man|git|gh|cp|mv|rm|mkdir|touch|ln|chmod|sed|awk|cut|sort|uniq|diff|jq|tee|export|cd|pushd|test|\[|curl|wget|apt|apt-get|brew|pip\d*|pipx|python\d*\s+-m\s+pip|(?:npm|pnpm|yarn|bun)(?:\s+-\S+(?:\s+(?!-)\S+)?)*\s+(?:i|ci|install|add|remove|rm|uninstall|update|up|ls|list|view|info|why)|(?:uv|poetry)\s+(?:tool\s+)?(?:add|remove|sync|lock|pip|install))(?=\s|$)/iu;
/** An interpreter or a path running a script in a test folder: `node test/run.js`, `./tests/run.sh`. */
const TEST_FOLDER_SCRIPT =
  /^(?:(?:python\d*(?:\.\d+)?|node|bun|deno\s+run|tsx|ts-node|ruby|php|bash|sh|zsh)(?:\s+-{1,2}[\w-]+)*\s+)?(?:\.\/)?(?:[\w.-]+\/)*(?:tests?|__tests__|specs?|e2e)\/(?:[\w.-]+\/)*[\w-]+\.(?:py|[cm]?[jt]s|rb|php|sh)(?=\s|$)/iu;
/** Shell words that run nothing of their own, so they cannot have been a check. */
const SHELL_WORD =
  /^(?:true|false|:|exit|set|unset|wait|sleep|pwd|date|env|source|\.|if|then|else|elif|fi|for|while|do|done|case|esac|\{|\}|\w+=\S*)(?=\s|$)/u;
const NESTED_SHELL = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh$/u;

/** A check's summary that counts a failure, whichever runner wrote it. */
const REPORTS_FAILURE =
  /(?<![\d.])[1-9]\d*\s+(?:failed|failing|failures?|errors?|problems?)\b|^\s*(?:#|\u2139)\s*fail\s+[1-9]|^\s*not ok\s+\d|^\s*(?:FAIL|FAILED)\b|\berror(?:\s+TS\d+|\[E\d+\]):/mu;
/** A test run's summary that counts at least one pass. */
const REPORTS_TEST_PASS =
  /(?<![\d.])[1-9]\d*\s+(?:passed|passing)\b|^\s*(?:#|\u2139)\s*pass\s+[1-9]|^\s*ok\s+\S|^\s*(?:OK|PASS)\b|^test result: ok\.\s+[1-9]/gmu;
/** A linter's or type checker's clean line. */
const REPORTS_CLEAN = /\bAll checks passed\b|\bSuccess: no issues found\b/gu;
/** A test runner's own closing line that counts a failed test, strict enough to doubt an exit code of 0. */
const SUMMARY_COUNTS_FAILURE =
  /^(?:#|\u2139)\s*fail\s+[1-9]|^\s*Tests:?\s+(?:.*\s)?[1-9]\d*\s+failed\b|^=*\s*(?:.*\s)?[1-9]\d*\s+(?:failed|errors?)\b.*\sin\s+[\d.]+m?s|^\s*[1-9]\d*\s+failing\s*$|^FAILED \((?:failures|errors)=|^test result: FAILED|^(?:--- FAIL:|FAIL(?:\t|$))|^\d+ examples?, [1-9]\d* failures?|^Tests: \d+.*(?:Failures|Errors): [1-9]/mu;
/** A run that prints other programs' summaries puts its own last. */
const SUMMARY_TAIL_LINES = 40;
const SUMMARY_TAIL_CHARS = 8_000;

const MAX_COMMAND_CHARS = 80;

/** The command line a shell tool ran, from its receipt; empty when the result carries none (a declined call). */
function ranCommand(result: ToolResult): string {
  const command = commandText(result);
  if (command.length > 0) return command;
  const raw = isRecord(result.content) ? ownField(result.content, "command") : undefined;
  return typeof raw === "string" ? raw.trim() : "";
}

/** A `bash -c "<line>"` piece replaced by the commands of its line. */
function flattenPieces(command: string, depth = 0): ShellPiece[] {
  return splitShellPieces(unwrapSubshell(command)).flatMap((piece) => {
    const words = shellWords(splitEnvPrefix(piece.text).rest);
    const line =
      NESTED_SHELL.test(words[0] ?? "") && /^-[a-z]*c$/u.test(words[1] ?? "")
        ? words[2]
        : undefined;
    if (line === undefined || depth >= 2) return [piece];
    const inner = flattenPieces(line, depth + 1);
    return inner.map((item, index) =>
      index === inner.length - 1 ? { text: item.text, next: piece.next } : item,
    );
  });
}

/** Is this one simple command a check that really runs, and is it a test run? */
function checkPiece(text: string): { readonly isTest: boolean } | undefined {
  const { rest } = splitEnvPrefix(text);
  if (PLANS_ONLY.test(shellSkeleton(rest).replace(/\s+/gu, " "))) return undefined;
  if (isTestCommandPiece(rest)) return { isTest: true };
  if (NOT_A_CHECK_HEAD.test(rest)) return undefined;
  const words = shellWords(rest);
  // `-c` names a config file for most tools (only `go test -c` compiles without running), and ctest's `-V` is verbose.
  if (
    words.some(
      (word) =>
        NON_EXECUTING_FLAG.test(word) &&
        (word !== "-c" || /^go\s+test\b/u.test(rest)) &&
        (word !== "-V" || words[0] !== "ctest"),
    )
  )
    return undefined;
  if (/(?:^|[\s/])vitest\s+list\b/u.test(rest)) return undefined;
  if (TEST_FOLDER_SCRIPT.test(rest)) return { isTest: true };
  const check = CHECK_COMMAND.exec(shellSkeleton(rest))?.[0];
  if (check === undefined) return undefined;
  const word =
    check
      .trim()
      .split(/[\s/]+/u)
      .at(-1) ?? "";
  return { isTest: TEST_WORD.test(word) && !LINT_ENVIRONMENT.test(rest) };
}

/** A command this reading does not know: it may have been a check under another name (`just ci`, `python run_checks.py`). */
function isUnknownPiece(text: string): boolean {
  const rest = splitEnvPrefix(text).rest.replace(/^(?:(?:if|then|else|do|while|!)\s+)+/u, "");
  return (
    rest.length > 0 &&
    checkPiece(rest) === undefined &&
    !NOT_A_CHECK_HEAD.test(rest) &&
    !SHELL_WORD.test(rest) &&
    !CHECK_COMMAND.test(shellSkeleton(rest))
  );
}

/**
 * Can anything after the check at `index` replace its exit code? `&&` keeps a failure, `|| exit 1` does too, and
 * `set -o pipefail` / `set -e` make a pipe or a `;` keep it.
 */
function exitIsHidden(pieces: readonly ShellPiece[], index: number): boolean {
  const options = pieces
    .slice(0, index)
    .map((piece) => piece.text)
    .filter((text) => /^set\s+-/u.test(text))
    .join(" ");
  const pipefail = /\bpipefail\b/u.test(options);
  const errexit = /\s-[a-z]*e/u.test(options);
  return pieces.slice(index).some((piece, offset, rest) => {
    const following = rest[offset + 1];
    if (piece.next === "&") return true;
    if (following === undefined || piece.next === "&&" || piece.next === "") return false;
    if (piece.next === "|") return !pipefail;
    if (piece.next === "||") return !/^(?:exit\s+[1-9]\d*|false)$/u.test(following.text);
    return !errexit;
  });
}

/** After the check, the line reads that check's exit code and ends with it: `…; exit ${PIPESTATUS[0]}`, `[ $? -eq 0 ]`. */
function handsOnExitCode(after: readonly ShellPiece[]): boolean {
  return (
    after.some((piece) => /(?:^|\s)exit\s+"?\$/u.test(piece.text)) ||
    /\$\?|\bPIPESTATUS\b/iu.test(after.at(-1)?.text ?? "")
  );
}

/** How many times these streams report a pass, not counting a summary the command itself spells out. */
function reportedPasses(text: string, line: string, tests: boolean): number {
  const spelledOut = line.replace(/["']/gu, "\n");
  const patterns = tests ? [REPORTS_TEST_PASS] : [REPORTS_TEST_PASS, REPORTS_CLEAN];
  if (patterns.some((pattern) => spelledOut.match(pattern) !== null)) return 0;
  return patterns.reduce((count, pattern) => count + (text.match(pattern)?.length ?? 0), 0);
}

function outputStreams(content: unknown): string[] {
  if (!isRecord(content)) return [];
  return [ownField(content, "stdout"), ownField(content, "stderr")].filter(
    (part): part is string => typeof part === "string",
  );
}

const summaryCountsFailure = (streams: readonly string[]): boolean =>
  streams.some((text) =>
    SUMMARY_COUNTS_FAILURE.test(
      text.trimEnd().slice(-SUMMARY_TAIL_CHARS).split("\n").slice(-SUMMARY_TAIL_LINES).join("\n"),
    ),
  );

type Ending = "ok" | "fail";
const OK: readonly Ending[] = ["ok"];
const FAIL: readonly Ending[] = ["fail"];
const EITHER: readonly Ending[] = ["ok", "fail"];

/** Commands that end well whatever the code under test does. */
const ALWAYS_ENDS_WELL =
  /^(?:(?:true|:|echo|printf|pwd|date|sleep)(?=\s|$)|set\s|\S+\s+--(?:version|help)$)/u;
const CONSTANT = String.raw`(?:\d+(?:\.\d+)?|true|false|null|undefined|'[^'\\]*'|"[^"\\]*")`;
/** One statement of an inline program that can only end well: a constant, a print of one, `process.exit(0)`. */
const HARMLESS_STATEMENT = new RegExp(
  String.raw`^(?:${CONSTANT}|pass|(?:console\.log|print)\(${CONSTANT}?\)|(?:process\.|sys\.)?exit\(0?\)|import sys)?$`,
  "u",
);
/** The shell runs what follows only sometimes, so an `exit` in it does not always end the line. */
const COMPOUND = /^(?:(?:if|for|while|until|case|\{)(?=\s|$)|\()/u;

/** `node -e 0`, `python -c pass`: an interpreter given a program that runs nothing. */
function isHarmlessProgram(words: readonly string[]): boolean {
  const [name = "", flag = "", program, ...more] = words;
  if (program === undefined || more.length > 0) return false;
  const inline = /^(?:node|bun)$/u.test(name)
    ? /^(?:-e|--eval|-p|--print)$/u.test(flag)
    : /^python\d*(?:\.\d+)?$/u.test(name) && flag === "-c";
  return inline && program.split(/[;\n]/u).every((part) => HARMLESS_STATEMENT.test(part.trim()));
}

/** How one simple command can end; `exits` when it ends the whole line with that. */
function pieceEndings(
  text: string,
  before: readonly Ending[],
  depth: number,
): { readonly endings: readonly Ending[]; readonly exits?: true } {
  const { rest } = splitEnvPrefix(text);
  const exit = /^exit(?:\s+(\S+))?$/u.exec(rest);
  if (exit !== null) {
    const code = exit[1];
    const endings =
      code === undefined || code === "$?"
        ? before
        : !/^\d+$/u.test(code)
          ? EITHER
          : Number(code) % 256 === 0
            ? OK
            : FAIL;
    return { endings, exits: true };
  }
  if (rest.startsWith("#")) return { endings: before };
  if (rest === "false") return { endings: FAIL };
  const words = shellWords(rest);
  if (rest.length === 0 || ALWAYS_ENDS_WELL.test(rest) || isHarmlessProgram(words))
    return { endings: OK };
  const nested =
    NESTED_SHELL.test(words[0] ?? "") && /^-[a-z]*c$/u.test(words[1] ?? "")
      ? words[2]
      : unwrapSubshell(rest) !== rest
        ? unwrapSubshell(rest)
        : undefined;
  return { endings: nested === undefined || depth >= 2 ? EITHER : lineEndings(nested, depth + 1) };
}

/**
 * How a command line can end, read without running it. A command this reading does not know can end either way, and
 * one that is never reached (`exit 0 && vitest`, `true || vitest`) does not count.
 */
function lineEndings(command: string, depth = 0): readonly Ending[] {
  const pieces = splitShellPieces(unwrapSubshell(command));
  const compound = pieces.some((piece) => COMPOUND.test(piece.text));
  const ends = new Set<Ending>();
  let now: readonly Ending[] = OK;
  let operator: ShellPiece["next"] = "";
  let errexit = false;
  let pipefail = false;
  for (let index = 0; index < pieces.length; index += 1) {
    const kept = operator === "&&" ? FAIL : operator === "||" ? OK : [];
    const stays = now.filter((ending) => kept.includes(ending));
    if (operator !== "&&" && operator !== "||" && errexit && now.includes("fail")) ends.add("fail");
    const runs = now.length > stays.length;
    // One pipeline: each command runs in its own shell, and the last one's ending counts.
    const start = index;
    while (pieces[index]?.next === "|") index += 1;
    const last = pieces[index] ?? pieces[start]!;
    operator = last.next;
    if (!runs) {
      now = stays;
      continue;
    }
    const piped = index > start;
    const { endings, exits } = pieceEndings(last.text, now, depth);
    if (/^set\s+-/u.test(last.text)) {
      errexit ||= /\s-[a-z]*e/u.test(last.text);
      pipefail ||= /\bpipefail\b/u.test(last.text);
    }
    if (exits === true && !piped) {
      for (const ending of endings) ends.add(ending);
      now = compound && index < pieces.length - 1 ? EITHER : stays;
      continue;
    }
    const failsBefore =
      piped &&
      pipefail &&
      pieces
        .slice(start, index)
        .some((piece) => pieceEndings(piece.text, OK, depth).endings.includes("fail"));
    const own = operator === "&" ? OK : failsBefore ? [...endings, ...FAIL] : endings;
    now = [...new Set([...stays, ...own])];
  }
  return [...new Set([...ends, ...now])];
}

/** Does this command line end well whatever its check found: `vitest || true`, `pytest | cat`, `echo ok && exit 0`? */
export function commandHidesCheckResult(command: string): boolean {
  if (!lineEndings(command).includes("fail")) return true;
  const pieces = flattenPieces(command);
  return pieces.some(
    (piece, index) =>
      checkPiece(piece.text) !== undefined &&
      exitIsHidden(pieces, index) &&
      !handsOnExitCode(pieces.slice(index + 1)),
  );
}

function readCheckRun(result: ToolResult): CheckRun | undefined {
  const tool = result.name.toLowerCase();
  const isShell = SHELL_TOOL.test(tool);
  if (!isShell && !RED_GREEN_TEST_TOOL.test(toolLeaf(tool))) return undefined;
  const line = ranCommand(result);
  const command = (line.length > 0 ? line : tool).slice(0, MAX_COMMAND_CHARS);
  const pieces = isShell ? flattenPieces(line) : [];
  const checks = pieces.flatMap((piece, index) => {
    const check = checkPiece(piece.text);
    return check === undefined
      ? []
      : [{ index, isTest: check.isTest, hidden: exitIsHidden(pieces, index) }];
  });
  const lastCheck = checks.at(-1);
  if (isShell && lastCheck === undefined) return undefined;
  const isTest = !isShell || checks.some((check) => check.isTest);
  const streams = outputStreams(result.content);
  const text = streams.join("\n");
  const record = isRecord(result.content) ? result.content : undefined;
  // No exit code yet: a check started in the background.
  const hasExit =
    !isShell || (record !== undefined && typeof ownField(record, "exitCode") === "number");
  const hidden = !hasExit || checks.some((check) => check.hidden);
  // The last check in the line is the one whose exit code the line can still carry.
  const exitIsTheChecks =
    hasExit && (lastCheck?.hidden !== true || handsOnExitCode(pieces.slice(lastCheck.index + 1)));
  // A clean lint, or one of two test runs, says nothing about a test run whose exit code was hidden.
  const hidesTest = checks.some((check) => check.hidden && check.isTest);
  const passesNeeded = hidesTest ? checks.filter((check) => check.isTest).length : 1;
  const reportsPass = reportedPasses(text, line, hidesTest) >= passesNeeded;
  const exitFailed =
    deriveToolResultState({ name: result.name, ok: result.ok, content: result.content }) ===
    "failed";
  const countsFailure = isTest && !hidden && !exitFailed && summaryCountsFailure(streams);
  const outcome = ((): CheckRun["outcome"] => {
    if (exitFailed && exitIsTheChecks) return "failed";
    if (record !== undefined && ownField(record, "timedOut") === true) return "inconclusive";
    if (LAUNCHER_ERROR.test(text) || (NOTHING_RAN.test(text) && !reportsPass))
      return "inconclusive";
    if (countsFailure) return "inconclusive";
    if (hidden && REPORTS_FAILURE.test(text)) return "failed";
    if (exitFailed) return "inconclusive";
    if (!hidden || reportsPass) return "passed";
    // A linter or type checker with nothing to say prints nothing.
    return !isTest && text.trim().length === 0 ? "passed" : "inconclusive";
  })();
  return {
    outcome,
    isTest,
    command,
    countsFailure: countsFailure && outcome === "inconclusive",
    lineFailed: hasExit && exitFailed && outcome === "inconclusive",
  };
}

/** A shell or test tool call the user, or the rule their earlier decline set, refused: it never ran. */
function checkCallDeclined(result: ToolResult): boolean {
  const tool = result.name.toLowerCase();
  if (result.ok !== false || !(SHELL_TOOL.test(tool) || RED_GREEN_TEST_TOOL.test(toolLeaf(tool))))
    return false;
  // A call the runtime refused before it ran (invalid arguments) carries no metadata.
  const approval = isRecord(result.metadata) ? ownField(result.metadata, "approval") : undefined;
  return (
    isRecord(approval) &&
    ownField(approval, "required") === true &&
    ownField(approval, "approved") === false
  );
}

/** Was a shell or test call among these results declined, with no check passing beside it? */
export function checkWasDeclined(results: readonly ToolResult[]): boolean {
  return results.some(checkCallDeclined) && readVerificationSignal(results).state !== "passed";
}

/** The last command among these results that ran and may have been a check this reading does not know, cut for display. */
export function lastUnknownCommand(results: readonly ToolResult[]): string | undefined {
  for (const result of [...results].reverse()) {
    if (checkCallDeclined(result)) continue;
    const tool = result.name.toLowerCase();
    const line = ranCommand(result);
    const unknown = SHELL_TOOL.test(tool)
      ? flattenPieces(line).some((piece) => isUnknownPiece(piece.text))
      : DEDICATED_TEST_TOOL.test(toolLeaf(tool));
    if (unknown) return (line.length > 0 ? line : tool).slice(0, MAX_COMMAND_CHARS);
  }
  return undefined;
}

/** How the checks among these results ended: the last one that said anything decides. */
export function readVerificationSignal(results: readonly ToolResult[]): TurnVerificationSignal {
  let last: CheckRun | undefined;
  for (const result of results) {
    const run = readCheckRun(result);
    if (run === undefined) continue;
    // A run that showed nothing leaves an earlier result standing, and a clean lint does not undo a failed test.
    if (last !== undefined && (last.outcome !== "inconclusive" || last.countsFailure)) {
      // Unless its command line failed: an earlier pass, or a clean lint, does not make up for that.
      const undoesPass =
        run.lineFailed && last.outcome === "passed" && (run.isTest || !last.isTest);
      if (run.outcome === "inconclusive" && !run.countsFailure && !undoesPass) continue;
      const testFailed = last.isTest && (last.outcome === "failed" || last.countsFailure);
      if (testFailed && run.outcome === "passed" && !run.isTest) continue;
    }
    last = run;
  }
  if (last === undefined) return { state: "none" };
  return {
    state: last.outcome,
    command: last.command,
    ...(last.countsFailure ? { countsFailure: true as const } : {}),
    ...(last.lineFailed ? { lineFailed: true as const } : {}),
  };
}
