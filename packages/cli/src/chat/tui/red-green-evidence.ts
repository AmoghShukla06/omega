/**
 * Red→green evidence for one coding turn — one concern: did a test command FAIL before the turn's
 * first workspace mutation, and did that same command (or one that ran at least as much) PASS after
 * the turn's last mutation, with the test itself left alone?
 *
 * Measured on gpt-6-luna (`The test in this repo fails. Run it, find the bug, fix it, and rerun the
 * test`): the fix was correct at the first passing rerun — where Codex CLI stops — yet the turn went
 * on to a completion gate, a verification gate, a fresh-context critic pass and two skeptic calls
 * (12 main + 2 verifier model calls, 62 s). A reproducer that failed on the untouched workspace and
 * passes on the final one is the baseline-distinguishing evidence those audit LOOPS exist to demand.
 *
 * A SPEED HEURISTIC, NOT A GUARANTEE. It reads command lines; it does not sandbox them, and three
 * review rounds each found another way to fake red→green from command lines alone. So what it buys
 * is bounded: the interactive guard (turn-progress-guard.ts) skips its completion gate, verification
 * gate and fresh-context critic, and the chat skeptic (omega-runtime.ts) runs once with no repair
 * round. The skeptic still judges every effectful red→green turn — a question-phrased one included
 * — with this tracker's commands and the workspace diff (workspace-diff.ts) in front of it, so a
 * false green costs the critic loop only. Where it did NOT judge (no skeptic armed: the posture is
 * then `full`; or it abstained or its call failed) the critic runs as without the evidence.
 *
 * Conservative all the same:
 *  - both the red and the green must be CONCLUSIVE runs (red-green-invocation.ts): nothing but
 *    `cd`s, venv activations and test commands joined by `&&`, so the exit status is the tests' own;
 *  - red needs a genuine test failure: an exit the runner uses for failing tests (pytest 1, cargo
 *    101, …; never 124+, a signal, a timeout or "no tests found"), observed while nothing in the
 *    workspace had been changed yet;
 *  - green needs exit 0, and it must cover the reproducer: the same directory, environment, runner
 *    and flags, over the same targets or more;
 *  - a pass of the reproducer BEFORE any edit cancels it (a flaky red witnesses nothing), and a
 *    runner that never started (`No module named pytest`, a missing `test` script) is no red;
 *  - any later mutation — an edit tool, a shell writer, a formatter or package manager, a tool not
 *    declared read-only, or (after a green) any shell command not recognised as read-only — voids the
 *    green until a covering test passes again, and a later failing run of the same runner voids it
 *    too, whatever its targets;
 *  - touching what the verdict rests on — a test, snapshot or fixture, a runner manifest/config, a
 *    file the failing command or its `test` script names — or a snapshot update, or a mutation the
 *    turn could not name WITHDRAWS red→green for the rest of the turn (red-green-mutation.ts), so the
 *    full audit runs.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { safeTuiDetailText } from "./error-safety.js";
import { deriveToolResultState } from "./tool-result-status.js";
import {
  invocationCovers,
  isTestFailureExit,
  resolveWorkspacePath,
  SHELL_TOOL,
  testInvocation,
  type RedGreenToolResult,
  type TestInvocation,
} from "./red-green-invocation.js";
import { redGreenVoidFor, unrecognisedShellCommand, workspaceMutation, type RedGreenVoid, type WorkspaceMutation } from "./red-green-mutation.js";
import { pathLikeTokens } from "./red-green-shell-writes.js";

export { commandEvidence, isTestExecution, type RedGreenToolResult } from "./red-green-invocation.js";
export { shellCommandMutates, WORKSPACE_MUTATION_TOOLS, type RedGreenVoid } from "./red-green-mutation.js";

export interface RedGreenEvidence {
  readonly kind: "red-green";
  /** The test command that failed before the first workspace mutation. */
  readonly failingCommand: string;
  /** The covering command that passed after the last workspace mutation. */
  readonly passingCommand: string;
}

/**
 * What one recorded result was, as the tracker read it: `passed` = a clean, conclusive exit-0 test
 * run; `unrecognised` = a shell command neither a known writer nor known to be read-only.
 */
export type RedGreenObservation = "mutation" | "unrecognised" | "passed" | "failed" | "inconclusive";

/** The turn's first reproducer as recorded, holding or not — what the skeptic is shown. */
export interface RedGreenReproducer {
  readonly failingCommand: string;
  /** Its covering run that passed after the last mutation, if one did. */
  readonly passingCommand?: string;
  /** Why red→green was withdrawn for the turn, in words. */
  readonly withdrawn?: string;
}

export interface RedGreenEvidenceTracker {
  record(result: RedGreenToolResult): RedGreenObservation | undefined;
  /** True once a test command failed conclusively before any workspace mutation (a reproducer exists). */
  hasReproducer(): boolean;
  /** Why red→green was withdrawn for the rest of the turn, or `undefined` while it can still hold. */
  voided(): RedGreenVoid | undefined;
  /** The current red→green evidence, or `undefined` while it does not (or no longer) hold. */
  evidence(): RedGreenEvidence | undefined;
  /** The first reproducer and what became of it, or `undefined` when the turn has none. */
  reproducer(): RedGreenReproducer | undefined;
  /** Workspace keys the turn's recognised writers named, in first-write order. */
  touchedPaths(): readonly string[];
}

export interface RedGreenEvidenceTrackerOptions {
  /**
   * Absolute workspace root, so `cd /abs/workspace` and the root name the same directory, and so an
   * npm-family reproducer's `test` script can be read for the files it runs.
   */
  readonly workspaceRoot?: string;
}

const DISPLAY_MAX_CHARS = 160;
/**
 * The runner never started, so its exit says nothing about the tests: `python3 -m pytest` without
 * pytest installed exits 1, as does `npm test` with no `test` script.
 */
export const LAUNCHER_ERROR = /\bNo module named '?(?:pytest|unittest)'?(?![\w.])|\bMissing script: "?test\b|\bERR_PNPM_NO_SCRIPT\b|\bCannot find module '[^'\n]*[/\\](?:jest|vitest|mocha)[/\\][^'\n]*'/u;
/** Runner output that says no test ran (a filter that matched nothing), or a `cd` that failed first. */
export const NOTHING_RAN = /\bNo tests found\b|\bNo test files found\b|\bno tests ran\b|\bcollected 0 items\b|\bRan 0 tests\b|(?<!\d)# tests 0\b|(?<!\d)0 passing\b|\bcd: [^\n]*(?:No such file or directory|Not a directory|Permission denied)/iu;

function numericExit(content: unknown): number | undefined {
  if (typeof content !== "object" || content === null) return undefined;
  const code = (content as Record<string, unknown>).exitCode;
  return typeof code === "number" && Number.isFinite(code) ? code : undefined;
}

function timedOut(content: unknown): boolean {
  return typeof content === "object" && content !== null && (content as Record<string, unknown>).timedOut === true;
}

function output(content: unknown): string {
  if (typeof content !== "object" || content === null) return "";
  const record = content as Record<string, unknown>;
  return [record.stdout, record.stderr].filter((part): part is string => typeof part === "string").join("\n");
}

type TestOutcome = Exclude<RedGreenObservation, "mutation" | "unrecognised">;

function testOutcome(result: RedGreenToolResult, invocation: TestInvocation): TestOutcome {
  const text = output(result.content);
  if (timedOut(result.content) || NOTHING_RAN.test(text) || LAUNCHER_ERROR.test(text)) return "inconclusive";
  const state = deriveToolResultState({ name: result.name, ok: result.ok, content: result.content });
  if (!SHELL_TOOL.test(result.name.toLowerCase())) return state === "ok" ? "passed" : "failed";
  const exit = numericExit(result.content);
  if (exit === undefined) return "inconclusive";
  if (exit === 0) return state === "ok" ? "passed" : "inconclusive";
  return isTestFailureExit(invocation, exit) ? "failed" : "inconclusive";
}

/**
 * The files an npm-family `test` script runs (`"test": "sh scripts/verify.sh && jest"`), read from
 * the reproducer's package.json: editing one changes the test as surely as editing the test file.
 */
function testScriptPaths(invocation: TestInvocation, workspaceRoot: string | undefined): string[] {
  if (workspaceRoot === undefined || !path.isAbsolute(workspaceRoot)) return [];
  const paths: string[] = [];
  for (const segment of invocation.segments) {
    if (!/^(?:npm|pnpm|yarn|bun) test$/u.test(segment.runner) || segment.context.startsWith("?") || segment.context.startsWith("/")) continue;
    let scripts: Record<string, unknown>;
    try {
      const manifest: unknown = JSON.parse(readFileSync(path.join(workspaceRoot, segment.context, "package.json"), "utf8"));
      const declared = typeof manifest === "object" && manifest !== null ? (manifest as { scripts?: unknown }).scripts : undefined;
      if (typeof declared !== "object" || declared === null) continue;
      scripts = declared as Record<string, unknown>;
    } catch {
      continue;
    }
    const lines = ["test", "pretest", "posttest"].map((name) => scripts[name]).filter((line): line is string => typeof line === "string");
    // One level of `npm run <script>` indirection (`"test": "npm run test:unit"`).
    for (const line of [...lines]) {
      for (const match of line.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/gu)) {
        const nested = scripts[match[1]!];
        if (typeof nested === "string") lines.push(nested);
      }
    }
    paths.push(...lines.flatMap(pathLikeTokens).map((token) => resolveWorkspacePath(segment.context, token, workspaceRoot)));
  }
  return paths;
}

export function createRedGreenEvidenceTracker(options: RedGreenEvidenceTrackerOptions = {}): RedGreenEvidenceTracker {
  let mutations = 0;
  const reproducers: TestInvocation[] = [];
  const reproducerPaths: string[] = [];
  let voided: RedGreenVoid | undefined;
  // Each reproducer's covering green since the last mutation. Red→green holds only when EVERY
  // reproducer has one: two failing tests may be two bugs, and fixing one says nothing of the other.
  const greens = new Map<TestInvocation, TestInvocation>();
  const touched = new Set<string>();
  const voidFor = (mutation: WorkspaceMutation): void => {
    // Reproducers are frozen at the first mutation, so a void can only matter once one exists.
    if (voided === undefined && reproducers.length > 0) voided = redGreenVoidFor(mutation, reproducerPaths);
  };

  return {
    record(result) {
      const mutation = workspaceMutation(result, options.workspaceRoot);
      if (mutation !== undefined) {
        mutations += 1;
        for (const key of mutation.paths) touched.add(key);
        greens.clear();
        voidFor(mutation);
        return "mutation";
      }
      // A command this reading does not recognise may have written anything. After a green it voids
      // the green (a covering rerun restores it); a path it names can still withdraw the turn.
      const unrecognised = unrecognisedShellCommand(result, options.workspaceRoot);
      if (unrecognised !== undefined) {
        greens.clear();
        voidFor(unrecognised);
      }
      const invocation = testInvocation(result, options.workspaceRoot);
      if (invocation === undefined) return unrecognised !== undefined ? "unrecognised" : undefined;
      const outcome = testOutcome(result, invocation);
      // Only a run that is nothing but test commands joined by `&&` speaks for the tests.
      const conclusive = invocation.exitIsTheTests && invocation.pure;
      if (outcome === "failed") {
        if (mutations === 0 && conclusive) {
          reproducers.push(invocation);
          reproducerPaths.push(...invocation.namedPaths, ...testScriptPaths(invocation, options.workspaceRoot));
        }
        // A failing run of the same runner is the newer fact about a reproducer, whatever it targets:
        // a full suite failing after a targeted green, or a narrower rerun failing, voids the green.
        for (const [reproducer, green] of [...greens]) {
          if (sharesRunner(invocation, reproducer) || sharesRunner(invocation, green)) greens.delete(reproducer);
        }
        return conclusive ? outcome : "inconclusive";
      }
      if (outcome === "passed" && !conclusive) return "inconclusive";
      if (outcome === "passed" && mutations === 0) {
        // The reproducer passed before anything was changed: its red was flaky, not the bug.
        for (let index = reproducers.length - 1; index >= 0; index -= 1) {
          if (invocationCovers(invocation, reproducers[index]!)) reproducers.splice(index, 1);
        }
        return outcome;
      }
      // Greens are still recorded after a void, so the skeptic can be shown the rerun; a voided turn
      // never yields evidence() whatever they say.
      if (outcome !== "passed") return outcome;
      for (const reproducer of reproducers) {
        if (invocationCovers(invocation, reproducer)) greens.set(reproducer, invocation);
      }
      return outcome;
    },
    hasReproducer() {
      return reproducers.length > 0;
    },
    voided() {
      return voided;
    },
    evidence() {
      if (voided !== undefined || reproducers.length === 0 || !reproducers.every((reproducer) => greens.has(reproducer))) return undefined;
      const [failing] = reproducers;
      return {
        kind: "red-green",
        failingCommand: failing!.display,
        passingCommand: greens.get(failing!)!.display,
      };
    },
    reproducer() {
      const [failing] = reproducers;
      if (failing === undefined) return undefined;
      const green = greens.get(failing);
      return {
        failingCommand: failing.display,
        ...(green !== undefined ? { passingCommand: green.display } : {}),
        ...(voided !== undefined ? { withdrawn: describeRedGreenVoid(voided) } : {}),
      };
    },
    touchedPaths() {
      return [...touched];
    },
  };
}

function sharesRunner(left: TestInvocation, right: TestInvocation): boolean {
  return left.segments.some((segment) => right.segments.some((other) => other.runner === segment.runner));
}

const VOID_WORDS: Readonly<Record<RedGreenVoid["reason"], string>> = {
  "test-file": "the turn edited a test, snapshot or fixture file",
  "runner-config": "the turn changed a runner manifest or config",
  "reproducer-file": "the turn edited a file the failing command names",
  "snapshot-update": "the turn ran a snapshot or golden-file update",
  environment: "the turn changed the installed environment or wrote outside the workspace",
  "unwitnessed-mutation": "the turn ran a writer whose paths it could not name",
};

/** Why red→green was withdrawn, in words the skeptic's prompt can carry. */
export function describeRedGreenVoid(voided: RedGreenVoid): string {
  return `${VOID_WORDS[voided.reason]}${voided.path !== undefined ? ` (${voided.path})` : ""}`;
}

/**
 * The /verbose receipt for a completion audit the turn's own red→green evidence satisfied. The
 * commands are model-written, so they are redacted and collapsed like any other terminal detail.
 */
export function formatRedGreenCompletionReceipt(evidence: RedGreenEvidence): string {
  const failing = safeTuiDetailText(evidence.failingCommand, DISPLAY_MAX_CHARS);
  const passing = safeTuiDetailText(evidence.passingCommand, DISPLAY_MAX_CHARS);
  const green = failing === passing ? "passes" : `\`${passing}\` passes`;
  return `Completion audit satisfied by red→green evidence: \`${failing}\` failed before the first edit and ${green} after the last; the completion gates and the critic were skipped, and the skeptic reviewed the diff once and accepted it, with no repair round.`;
}
