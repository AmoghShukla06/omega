import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import type { ToolResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  createRedGreenEvidenceTracker,
  type RedGreenToolResult,
} from "./tui/red-green-evidence.js";
import {
  commandHidesCheckResult,
  lastUnknownCommand,
  readVerificationSignal,
} from "./verification-signal.js";
import { runFastVerifyGate } from "./verify-tree.js";

const LIMIT_MS = 5_000;

/** Runs `read` and stops it at the limit: a test timeout cannot end a pattern match that never returns. */
function withinLimit<T>(read: () => T): T {
  return runInNewContext("read()", { read }, { timeout: LIMIT_MS }) as T;
}

function options(form: (index: number) => string, count = 30): string {
  return Array.from({ length: count }, (_, index) => form(index)).join(" ");
}

const LONG = options((index) => `--no-opt${index}`);
const SHORT = options((index) => `-o${index}`);
const VALUED = options((index) => `--opt${index}=${index}`);

type TurnResult = ToolResult & RedGreenToolResult;

function shell(command: string, exitCode = 0): TurnResult {
  return {
    id: "s",
    name: "shell",
    ok: true,
    readOnly: false,
    content: {
      exitCode,
      timedOut: false,
      stdout: "",
      stderr: "",
      evidence: { commandLine: ["bash", "-lc", command] },
    },
  };
}
const edit: TurnResult = {
  id: "e",
  name: "edit_file",
  ok: true,
  arguments: { path: "cart.py" },
  content: { path: "cart.py" },
};

/** Commands that run no check this reading knows, with the options each is given. */
const NOT_CHECKS: ReadonlyArray<readonly [name: string, command: string]> = [
  ["node", `node ${LONG} z.js`],
  ["node, options with values", `node ${VALUED} z.js`],
  ["bun", `bun ${LONG} z.ts`],
  ["deno, options with values", `deno ${VALUED} z.ts`],
  ["deno run", `deno run ${LONG} z.ts`],
  ["python", `python3 ${LONG} z.py`],
  ["ruby", `ruby ${LONG} z.rb`],
  ["php", `php ${LONG} z.php`],
  ["bash", `bash ${LONG} x.sh`],
  ["bash, short options", `bash ${SHORT} x.sh`],
  ["perl, a quoted script", `perl ${LONG} "z.pl"`],
];

/** The same shapes when they do run a test. */
const TEST_RUNS: ReadonlyArray<readonly [name: string, command: string]> = [
  ["a node test file", `node ${LONG} cart.test.js`],
  ["node --test", `node ${LONG} --test`],
  ["node --test, options with values", `node ${VALUED} --test`],
  ["a python test file", `python3 ${LONG} test_cart.py`],
  ["python -m unittest", `python3 ${LONG} -m unittest`],
  ["a script in a test folder", `bash ${LONG} ./tests/run.sh`],
];

describe("a command with many options is read in time", () => {
  it.each(NOT_CHECKS)("the check after a turn that ran %s", async (_name, command) => {
    const line = `${command} || true`;
    const results = [edit, shell(line)];
    expect(withinLimit(() => readVerificationSignal(results).state)).toBe("none");
    expect(withinLimit(() => lastUnknownCommand(results))).toBe(line.slice(0, 80));
    expect(withinLimit(() => commandHidesCheckResult(line))).toBe(true);
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-options-"));
    try {
      writeFileSync(path.join(workspace, "cart.py"), "x = 1\n");
      const receipt = await runFastVerifyGate({
        workspaceRoot: workspace,
        goal: "fix the discount bug in cart.py",
        diffStats: [{ path: "cart.py", added: 1, removed: 1 }],
        toolResults: results,
      });
      expect(receipt.findings.map((finding) => finding.code)).toContain(
        "missing-verification-signal",
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it.each(TEST_RUNS)("still counts %s as a test run", (_name, command) => {
    expect(withinLimit(() => readVerificationSignal([edit, shell(command)]).state)).toBe("passed");
    expect(withinLimit(() => readVerificationSignal([edit, shell(command, 1)]).state)).toBe(
      "failed",
    );
  });

  it.each([...NOT_CHECKS, ...TEST_RUNS])("the red to green reading after %s", (_name, command) => {
    const tracker = createRedGreenEvidenceTracker();
    tracker.record(shell("npm test", 1));
    tracker.record(edit);
    tracker.record(shell("npm test"));
    withinLimit(() => tracker.record(shell(command)));
    withinLimit(() => tracker.record(shell(`${command} || true`)));
    tracker.record(shell("npm test"));
    expect(tracker.evidence()?.passingCommand).toBe("npm test");
  });
});
