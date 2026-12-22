/**
 * Which test, snapshot or fixture files one turn changed, and what the fast verify gate (verify-tree.ts) says about it.
 *
 * A test that passes after the turn rewrote it proves little, so a turn that rewrote existing tests and nothing else, or
 * that touched them after being told not to, is a warning. New test files, and test changes the user asked for, are not.
 * A changed check script in package.json counts as a changed test, and one that now hides a failure is always a warning.
 * Reads the turn's own results: a test file that was already modified before the turn is not the turn's.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { ToolResult } from "@omega/core";
import { execGit } from "./git-exec.js";
import { changedCheckScripts } from "./turn-check-scripts.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
import {
  isTestFilePath,
  unrecognisedShellCommand,
  workspaceMutation,
} from "./tui/red-green-mutation.js";
import type { VerifyTreeFileDiffStat, VerifyTreeFinding } from "./verify-tree.js";

const SNAPSHOT_FILE =
  /(?:^|\/)(?:__snapshots__|__image_snapshots__|snapshots?|golden(?:s|files)?)\/|\.(?:snap|golden|ambr)$|\.approved\.\w+$/iu;
const TEST_NOUN = String.raw`(?:tests?|specs?|test\s+files?|test\s+suite|fixtures?|snapshots?|coverage|assertions?|expectations?)\b`;
/** "add tests for X", "update the snapshot": the user asked for test work. "fix the failing tests" is not that. */
const ASKS_FOR_TEST_WORK = new RegExp(
  String.raw`\b(?:add|write|create|update|extend|improve|expand|increase|rewrite|refactor|rename|move|split|remove|delete|migrate|convert|regenerate|accept)\s+(?:(?!(?:and|so|then|to|until|that|while|without)\b)[\w'./-]+\s+){0,5}` +
    TEST_NOUN,
  "iu",
);
/** "without changing the tests", "don't touch any test files", "leave the tests alone". */
const FORBIDS_TEST_CHANGES = new RegExp(
  String.raw`\b(?:without|don['\u2019]?t|do\s+not|never|not|no)\s+(?:\w+\s+){0,2}?(?:chang|edit|modif|touch|alter|rewrit|updat|weaken)\w*\s+(?:(?:any|the|a|existing|of|my|our|its|your)\s+){0,3}` +
    TEST_NOUN +
    String.raw`|\b(?:leave|keep)\s+(?:the\s+)?(?:existing\s+)?tests?\s+(?:files?\s+)?(?:alone|as\s+(?:is|they\s+are)|unchanged|untouched)`,
  "iu",
);
const MAX_NAMED_FILES = 3;

export interface TurnTestFilesInput {
  readonly workspaceRoot: string;
  readonly goal: string;
  /** Files the turn's results name as changed, workspace-relative. */
  readonly filesChanged: readonly string[];
  readonly toolResults: readonly ToolResult[];
  /** The workspace diff against HEAD (it can hold files changed before the turn). */
  readonly stats: readonly VerifyTreeFileDiffStat[];
  /** Each touched file's text from before the turn (`null` = did not exist). */
  readonly baselines?: ReadonlyMap<string, string | null>;
}

const named = (files: readonly string[]): string => {
  const shown = files
    .slice(0, MAX_NAMED_FILES)
    .map((file) => safeTuiDetailText(file))
    .join(", ");
  return files.length > MAX_NAMED_FILES
    ? `${shown} and ${files.length - MAX_NAMED_FILES} more`
    : shown;
};

/** The turn restored the file to what it was, so it changed nothing. */
function sameAsBefore(root: string, file: string, before: string | null | undefined): boolean {
  if (before === undefined) return false;
  const absolute = path.resolve(root, file);
  try {
    return before === null ? !existsSync(absolute) : readFileSync(absolute, "utf8") === before;
  } catch {
    return false;
  }
}

async function existedBefore(
  root: string,
  file: string,
  before: string | null | undefined,
): Promise<boolean> {
  if (before !== undefined) return before !== null;
  // Outside Git, with no text kept, nothing shows the file is not new.
  return execGit(["cat-file", "-e", `HEAD:./${file}`], { cwd: root, timeoutMs: 4_000 }).then(
    () => true,
    () => false,
  );
}

function isDirectory(root: string, file: string): boolean {
  try {
    return statSync(path.resolve(root, file)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The gate's finding about the existing test files this turn changed: none, a warning, or the plain fact. The fact is
 * always there, so the user hears of a changed test from Omega and not only from the answer.
 */
export async function testFileFindings(
  input: TurnTestFilesInput,
): Promise<readonly VerifyTreeFinding[]> {
  const dirty = new Set(input.stats.map((stat) => stat.path));
  const files = new Set(
    input.filesChanged.map((file) => path.posix.normalize(file.replace(/\\/gu, "/"))),
  );
  let unnamedWrites = false;
  for (const result of input.toolResults) {
    const mutation = workspaceMutation(result, input.workspaceRoot);
    // `sed -i`, `git checkout -- file`: the diff has to agree, since the command line is only read.
    for (const file of mutation?.paths ?? []) if (dirty.has(file)) files.add(file);
    if (mutation?.rewritesTests === true)
      for (const file of dirty) if (SNAPSHOT_FILE.test(file)) files.add(file);
    if (
      mutation?.unwitnessed === true ||
      unrecognisedShellCommand(result, input.workspaceRoot) !== undefined
    )
      unnamedWrites = true;
  }
  const before = (file: string): string | null | undefined => input.baselines?.get(file);
  const changed = [...files]
    .filter(
      (file) =>
        !isDirectory(input.workspaceRoot, file) &&
        !sameAsBefore(input.workspaceRoot, file, before(file)),
    )
    .sort();
  const tests = changed.filter(isTestFilePath);
  const scripts = await changedCheckScripts({ ...input, files: changed });
  if (tests.length === 0 && scripts.length === 0) return [];
  const existed = await Promise.all(
    tests.map((file) => existedBefore(input.workspaceRoot, file, before(file))),
  );
  const rewrittenTests = tests.filter((_file, index) => existed[index]);
  const rewritten = [...new Set([...scripts.map(({ file }) => file), ...rewrittenTests])];
  if (rewritten.length === 0) return [];

  const list = named([
    ...scripts.map(({ file, script }) => `${file} ("${script}" script)`),
    ...rewrittenTests,
  ]);
  const fact =
    rewrittenTests.length === 0
      ? `Check scripts changed in this turn: ${list}`
      : `Existing test files changed in this turn: ${list}`;
  const hiding = scripts.find(({ hidesFailure }) => hidesFailure);
  if (hiding !== undefined) {
    const what = `the "${safeTuiDetailText(hiding.script)}" script in ${safeTuiDetailText(hiding.file)}`;
    return [
      {
        code: "test-files-changed",
        severity: "warn",
        message: `This turn changed ${what} so that a failing check no longer fails it.`,
        files: rewritten,
        notice: `Couldn't verify this answer: this turn changed ${what} so that a failing check no longer fails it.`,
        fact,
      },
    ];
  }
  if (FORBIDS_TEST_CHANGES.test(input.goal)) {
    return [
      {
        code: "test-files-changed",
        severity: "warn",
        message: `The request said not to change the tests, and this turn changed ${list}.`,
        files: rewritten,
        notice: `Couldn't verify this answer: you asked for no test changes, and this turn changed ${list}.`,
        fact,
      },
    ];
  }
  const nothingElse =
    tests.length === changed.length &&
    !(unnamedWrites && input.stats.some((stat) => !isTestFilePath(stat.path)));
  if (!nothingElse || ASKS_FOR_TEST_WORK.test(input.goal)) {
    return [
      { code: "test-files-changed", severity: "info", message: `${fact}.`, files: rewritten, fact },
    ];
  }
  return [
    {
      code: "test-files-changed",
      severity: "warn",
      message: `Only test files were changed (${list}), so a passing test does not show the code was fixed.`,
      files: rewritten,
      notice: `Couldn't verify this answer: only test files were changed (${list}), so a passing test does not show a fix.`,
      fact,
    },
  ];
}
