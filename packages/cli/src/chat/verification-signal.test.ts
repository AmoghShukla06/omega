import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolResult } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { runFastVerifyGate } from "./verify-tree.js";

let workspace: string | undefined;
afterEach(() => {
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true });
  workspace = undefined;
});

/** One shell call as core's `shell` tool records it: the command only under `evidence.commandLine`. */
function shell(command: string, exitCode = 0, stdout = "", stderr = ""): ToolResult {
  return {
    id: "s",
    name: "shell",
    ok: true,
    content: {
      exitCode,
      timedOut: false,
      stdout,
      stderr,
      evidence: { commandLine: ["bash", "-lc", command], stdoutPreview: stdout },
    },
  };
}

async function verdictAfterEdit(...results: ToolResult[]): Promise<string> {
  workspace ??= mkdtempSync(path.join(tmpdir(), "omega-signal-"));
  writeFileSync(path.join(workspace, "cart.py"), "x = 1\n");
  const receipt = await runFastVerifyGate({
    workspaceRoot: workspace,
    goal: "fix the discount bug in cart.py",
    diffStats: [{ path: "cart.py", added: 1, removed: 1 }],
    toolResults: [
      { id: "e", name: "edit_file", ok: true, content: { path: "cart.py" } },
      ...results,
    ],
  });
  return `${receipt.verdict}${receipt.findings.map((finding) => ` ${finding.code}`).join("")}`;
}

const WARN = "warn missing-verification-signal";
const FAIL = "fail verification-command-failed";
const NO_TESTS = "\nno tests ran in 0.01s\n";

describe("what counts as a passing check after the last edit", () => {
  it("does not read a check from what a command printed", async () => {
    expect(
      await verdictAfterEdit(
        shell("cat README.md", 0, "Run the tests with `pytest`. `npm test` works too."),
      ),
    ).toBe(WARN);
    expect(
      await verdictAfterEdit(shell("pip show pytest | head -2", 0, "Name: pytest\nVersion: 9.2.0")),
    ).toBe(WARN);
    expect(await verdictAfterEdit(shell("cat jest.config.js && ls node_modules/.bin/eslint"))).toBe(
      WARN,
    );
    expect(
      await verdictAfterEdit(
        shell("echo '# pass 2'; echo '# fail 0'; exit 0", 0, "# pass 2\n# fail 0"),
      ),
    ).toBe(WARN);
  });

  it("does not count a version, help or listing call, and does not let one clear an earlier result", async () => {
    for (const command of [
      "pytest --version",
      "pytest --collect-only -q",
      "npx tsc --version",
      "vitest list",
      "jest --listTests",
    ]) {
      expect(await verdictAfterEdit(shell(command, 0, "ok"))).toBe(WARN);
    }
    expect(
      await verdictAfterEdit(
        shell("pytest -q", 1, "1 failed"),
        shell("pytest --version", 0, "pytest 9.2.0"),
      ),
    ).toBe(FAIL);
    expect(
      await verdictAfterEdit(
        shell("pytest -q", 1, "1 failed"),
        shell("cat README.md", 0, "`pytest`"),
      ),
    ).toBe(FAIL);
    expect(
      await verdictAfterEdit(
        shell("pytest -q", 1, "1 failed"),
        shell("ruff check .", 0, "All checks passed!"),
      ),
    ).toBe(FAIL);
  });

  it("does not pass a run that had no tests, however its exit code was hidden", async () => {
    for (const command of [
      "pytest -q 2>&1 | tail -5",
      "pytest -q || true",
      "pytest -q; echo done",
      "bash -c 'pytest -q || true'",
    ]) {
      expect(await verdictAfterEdit(shell(command, 0, NO_TESTS))).toBe(WARN);
    }
    expect(
      await verdictAfterEdit(
        shell("vitest run --passWithNoTests", 0, "No test files found, exiting with code 0"),
      ),
    ).toBe(WARN);
  });

  it("reads the check's own summary when its exit code is hidden", async () => {
    expect(
      await verdictAfterEdit(shell("npm test 2>&1 | tail -20", 0, "Tests  3 passed (3)")),
    ).toBe("pass");
    expect(
      await verdictAfterEdit(
        shell("npm test 2>&1 | tail -20", 0, "Tests  1 failed | 2 passed (3)"),
      ),
    ).toBe(FAIL);
    expect(await verdictAfterEdit(shell("npm test || true", 0, "started"))).toBe(WARN);
    expect(
      await verdictAfterEdit(shell("npm test | tail -1; echo '3 passed'", 0, "3 passed")),
    ).toBe(WARN);
    expect(await verdictAfterEdit(shell("npx tsc --noEmit | head -20", 0, ""))).toBe("pass");
    expect(
      await verdictAfterEdit(
        shell("npx tsc --noEmit | head -20", 0, "a.ts(1,7): error TS2322: Type"),
      ),
    ).toBe(FAIL);
  });

  it("keeps trusting the exit code when nothing can hide it", async () => {
    for (const command of [
      "npm test",
      "cd packages/a && npm test -- cart",
      "CI=1 pnpm --filter @acme/a test",
      "set -o pipefail; pytest -q | tail -5",
      "pytest -q || exit 1",
      "npx eslint -c eslint.config.js src",
      "timeout 60 cargo test",
      "python3 -m unittest",
      'bash -lc "npm test"',
    ]) {
      expect([command, await verdictAfterEdit(shell(command, 0, "done"))]).toEqual([
        command,
        "pass",
      ]);
      expect([command, await verdictAfterEdit(shell(command, 1, "done"))]).toEqual([command, FAIL]);
    }
  });

  it("doubts an exit code of 0 when the run's own summary counts a failed test", async () => {
    const node = "not ok 2 - empty cart\n1..2\n# tests 2\n# pass 1\n# fail 1\n# cancelled 0\n";
    for (const [command, output] of [
      ["npm test", node],
      ["npm test", " Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)\n"],
      ["npm test", "Tests:       1 failed, 2 passed, 3 total\n"],
      ["pytest -q", "1 failed, 2 passed in 0.12s\n"],
      ["make test", "test result: FAILED. 1 passed; 1 failed; 0 ignored\n"],
    ] as const) {
      expect([command, output, await verdictAfterEdit(shell(command, 0, output))]).toEqual([
        command,
        output,
        "warn check-output-counts-failure",
      ]);
    }
  });

  it("does not take other text for the run's own failed summary", async () => {
    const passed = "# tests 2\n# pass 2\n# fail 0\n";
    for (const output of [
      passed,
      `not ok 1 - later # TODO\n${passed}`,
      `retried after 2 errors\n1 failed login is refused\n${passed}`,
      `# fail 1\n${"log line\n".repeat(60)}${passed}`,
    ]) {
      expect([output, await verdictAfterEdit(shell("npm test", 0, output))]).toEqual([
        output,
        "pass",
      ]);
    }
  });

  it("never passes a command line that exited non-zero, whatever was printed", async () => {
    const jest =
      'Tests:       5 passed, 5 total\nJest: "global" coverage threshold for lines (80%) not met: 50%\n';
    const crash = "All checks passed!\nERROR: usage: pytest [options]\n";
    for (const [command, exitCode, output] of [
      ["npm run lint 2>&1 | tail -5; npm test", 1, jest],
      ["npm test 2>&1 | tail -20; exit ${PIPESTATUS[0]}", 1, jest],
      ["npm test > out.log 2>&1; rc=$?; tail -20 out.log; exit $rc", 1, jest],
      ["npm test 2>&1 | tail -20; test ${PIPESTATUS[0]} -eq 0", 1, jest],
      ["ruff check . | tail -3; pytest -q", 4, crash],
      ["ruff check . | tail -3; pytest --cov-fail-under=80", 1, "All checks passed!\n5 passed\n"],
    ] as const) {
      expect([command, await verdictAfterEdit(shell(command, exitCode, output))]).toEqual([
        command,
        FAIL,
      ]);
    }
    for (const command of [
      "npm test 2>&1 | tail -20; grep -q TODO cart.py",
      "npm test 2>&1 | tail -20 | grep passed; git diff --exit-code",
      "npm test || true; false",
    ]) {
      expect([command, await verdictAfterEdit(shell(command, 1, "5 passed\n"))]).toEqual([
        command,
        WARN,
      ]);
    }
  });

  it("does not let an earlier pass cover a test line that exited non-zero", async () => {
    const failedLine = shell("npm test | tail -5; grep -q x cart.py", 1, "5 passed\n");
    expect(await verdictAfterEdit(shell("npm run lint", 0, "clean"), failedLine)).toBe(WARN);
    expect(await verdictAfterEdit(shell("npm test", 0, "5 passed"), failedLine)).toBe(WARN);
    expect(await verdictAfterEdit(shell("npm test", 1, "1 failed"), failedLine)).toBe(FAIL);
    expect(await verdictAfterEdit(failedLine, shell("npm test", 0, "5 passed"))).toBe("pass");
    // A lint line says nothing about the tests that passed.
    expect(
      await verdictAfterEdit(
        shell("npm test", 0, "5 passed"),
        shell("npx eslint . | tail -5; grep -q x cart.py", 1),
      ),
    ).toBe("pass");
  });

  it("still passes those lines when they exit 0", async () => {
    for (const [command, output] of [
      ["npm run lint 2>&1 | tail -5; npm test", "clean\nTests: 5 passed, 5 total\n"],
      ["npm test 2>&1 | tail -20; exit ${PIPESTATUS[0]}", "Tests: 5 passed, 5 total\n"],
      ["ruff check . | tail -3; pytest -q", "All checks passed!\n5 passed in 0.02s\n"],
      ["ruff check . | tail -3; ./tests/run.sh", "All checks passed!\nok\n"],
      ["pytest a | tail -3; pytest b | tail -3", "2 passed in 0.1s\n3 passed in 0.1s\n"],
    ] as const) {
      expect([command, await verdictAfterEdit(shell(command, 0, output))]).toEqual([
        command,
        "pass",
      ]);
    }
  });

  it("does not take another check's clean line for a test run whose exit code was hidden", async () => {
    for (const [command, output] of [
      ["pytest -q | tail -3; ruff check .", "ERROR: usage: pytest [options]\nAll checks passed!\n"],
      ["pytest a | tail -3; pytest b | tail -3", "ERROR: usage: pytest [options]\n3 passed\n"],
    ] as const) {
      expect([command, await verdictAfterEdit(shell(command, 0, output))]).toEqual([command, WARN]);
    }
  });

  it("knows node --test and a script in a test folder", async () => {
    for (const command of [
      "node --test test/*.test.js",
      "node test/run.js",
      "./tests/run.sh",
      "bun test",
      "deno test",
    ]) {
      expect([command, await verdictAfterEdit(shell(command, 0, "4/4 cases ok"))]).toEqual([
        command,
        "pass",
      ]);
      expect([command, await verdictAfterEdit(shell(command, 1, "4/5 cases ok"))]).toEqual([
        command,
        FAIL,
      ]);
    }
  });

  it("knows a check behind options, a build tool or an environment runner", async () => {
    for (const command of [
      "npm --prefix . test",
      "npm --prefix=web run test:unit",
      "npm --prefix web --silent run lint",
      "npm -w @acme/a test",
      "npm run -s test",
      "npm run --workspace @acme/a type-check",
      "pnpm --filter test-utils test",
      "yarn workspace @acme/a test",
      "npx turbo run test",
      "make -C api test",
      "make -j4 build lint",
      "make DEBUG=1 test",
      "./gradlew clean :app:test",
      "mvn -q -pl core test",
      "tox",
      "tox -e py312",
      "nox -s tests",
    ]) {
      expect([command, await verdictAfterEdit(shell(command, 0, "done"))]).toEqual([
        command,
        "pass",
      ]);
      expect([command, await verdictAfterEdit(shell(command, 1, "done"))]).toEqual([command, FAIL]);
    }
  });

  it("does not count a build tool that only plans the check, or an install that names one", async () => {
    for (const command of [
      "make -n test",
      "make -C api -n test",
      "make test -n",
      "make -C test build",
      "gradle build -x test",
      "mvn -DskipTests -f pom.xml test",
      "tox -l",
      "uv tool install tox",
      "npm --prefix web install -D vitest",
      "pnpm --filter web add -D jest",
    ]) {
      expect([command, await verdictAfterEdit(shell(command, 0, "done"))]).toEqual([command, WARN]);
    }
  });

  it("does not let a passing lint environment clear a failed test", async () => {
    for (const command of ["tox -e lint", "make -C tests lint", "npm --prefix tests run lint"]) {
      expect([
        command,
        await verdictAfterEdit(shell("pytest -q", 1, "1 failed"), shell(command, 0, "done")),
      ]).toEqual([command, FAIL]);
    }
  });

  it("still judges a turn with a call that was refused before it ran", async () => {
    // What the runtime records for `shell {"cmd": "npm test"}`: no content and no metadata.
    const refused: ToolResult = {
      id: "r",
      name: "shell",
      ok: false,
      content: null,
      error: "input.command is required",
    };
    expect(await verdictAfterEdit(refused)).toBe(WARN);
    expect(await verdictAfterEdit(refused, shell("npm test | cat", 0, "started"))).toBe(WARN);
    expect(await verdictAfterEdit(refused, shell("npm test", 0, "3 passed"))).toBe("pass");
    expect(await verdictAfterEdit(refused, shell("npm test", 1, "1 failed"))).toBe(FAIL);
    const emptyEdit: ToolResult = { id: "e2", name: "edit_file", ok: true, content: null };
    expect(await verdictAfterEdit(emptyEdit, refused)).toBe(WARN);
  });

  it("does not take a check started in the background as passed", async () => {
    const started: ToolResult = {
      id: "b",
      name: "shell",
      ok: true,
      content: { jobId: "job-1", command: "npm test" },
    };
    expect(await verdictAfterEdit(started)).toBe(WARN);
  });
});

describe("which warnings everyone sees", () => {
  const edit: ToolResult = { id: "e", name: "edit_file", ok: true, content: { path: "cart.py" } };
  async function notices(
    assistantText: string,
    ...results: ToolResult[]
  ): Promise<(string | undefined)[]> {
    workspace ??= mkdtempSync(path.join(tmpdir(), "omega-signal-"));
    writeFileSync(path.join(workspace, "cart.py"), "x = 1\n");
    const receipt = await runFastVerifyGate({
      workspaceRoot: workspace,
      goal: "fix cart.py",
      assistantText,
      diffStats: [{ path: "cart.py", added: 1, removed: 1 }],
      toolResults: [edit, ...results],
    });
    return receipt.findings.map((finding) => finding.notice);
  }

  it("names a missing check only when the answer claims one, and always names one without a result", async () => {
    const missing =
      "Couldn't verify this answer: no test, lint or typecheck ran after the last change (/verify status shows the checks).";
    for (const claim of [
      "The suite is green now (2/2 passing).",
      "All 5 tests are passing.",
      "npm test exits 0, 0 failing.",
      "Fixed and verified.",
    ]) {
      expect([claim, await notices(claim)]).toEqual([claim, [missing]]);
    }
    expect(await notices("Renamed the variable.")).toEqual([undefined]);
    expect(await notices("Done.", shell("npm test | tail -5; grep -q x f", 1, "5 passed"))).toEqual(
      [
        "Couldn't verify this answer: the last check (npm test | tail -5; grep -q x f) was part of a command line that exited with an error (/verify status shows the checks).",
      ],
    );
    expect(await notices("Done.", shell("pytest -q || true", 0, NO_TESTS))).toEqual([
      "Couldn't verify this answer: the last check (pytest -q || true) did not show a passing result (/verify status shows the checks).",
    ]);
  });

  it("does not say that no check ran when a command it does not know did", async () => {
    const line = (what: string): string =>
      `Couldn't verify this answer: ${what} (/verify status shows the checks).`;
    const unknown = (command: string): string =>
      `Omega does not know whether a command that ran after the last change (${command}) was a test, lint or typecheck`;
    for (const command of [
      "just ci",
      "npm run verify",
      "python3 run_checks.py",
      "bash -c './ci.sh'",
    ]) {
      expect([
        command,
        await notices("Fixed. All tests pass.", shell(command), shell("cat cart.py; git status")),
      ]).toEqual([command, [line(unknown(command))]]);
    }
    for (const command of ["cat cart.py", "pytest --version", "git diff && echo 'all good'"]) {
      expect([command, await notices("Fixed. All tests pass.", shell(command))]).toEqual([
        command,
        [line("no test, lint or typecheck ran after the last change")],
      ]);
    }
    const declined: ToolResult = {
      id: "d",
      name: "shell",
      ok: false,
      content: { error: "declined by the user" },
      metadata: { approval: { required: true, approved: false } },
    };
    expect(await notices("Done.", declined)).toEqual([
      line("a command was declined, and no test, lint or typecheck ran after the last change"),
    ]);
    expect(await notices("Done.", shell("just ci"), declined)).toEqual([
      line(`a command was declined, and ${unknown("just ci")}`),
    ]);
  });

  it("does not turn a diff-size warning into a line for everyone", async () => {
    workspace ??= mkdtempSync(path.join(tmpdir(), "omega-signal-"));
    writeFileSync(path.join(workspace, "notes.md"), "x\n");
    const receipt = await runFastVerifyGate({
      workspaceRoot: workspace,
      goal: "write notes",
      assistantText: "All tests pass.",
      diffStats: [{ path: "notes.md", added: 5000, removed: 0 }],
      toolResults: [edit],
    });
    expect(receipt.verdict).toBe("warn");
    expect(receipt.findings.map((finding) => finding.notice)).toEqual([undefined, undefined]);
  });
});
