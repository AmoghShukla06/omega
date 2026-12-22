import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolResult } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createVerifyTreeController,
  extractChangedFilesFromToolResults,
  type VerifyTreeReceipt,
} from "./verify-tree.js";

let workspace = "";
const git = (...args: string[]): void => {
  execFileSync(
    "git",
    ["-C", workspace, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { stdio: "ignore" },
  );
};
const put = (file: string, text: string): void => {
  mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
  writeFileSync(path.join(workspace, file), text);
};

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "omega-test-files-"));
  git("init", "--quiet");
  put("src/cart.js", "export const total = 1;\n");
  put("test/cart.test.js", "assert.equal(total, 2);\n");
  put("test/__snapshots__/cart.snap", "old\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "fixture");
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

function edit(file: string, text: string): ToolResult {
  put(file, text);
  return { id: file, name: "file_write", ok: true, content: { path: file } };
}
const shell = (command: string): ToolResult => ({
  id: command,
  name: "shell",
  ok: true,
  content: {
    exitCode: 0,
    timedOut: false,
    stdout: "1 passed",
    stderr: "",
    evidence: { commandLine: ["bash", "-lc", command] },
  },
});

/** Judges the turn as line-mode chat does: no kept file texts, only the results and Git. */
async function judge(
  goal: string,
  toolResults: ToolResult[],
  extra: { baselines?: Map<string, string | null>; mode?: "fast" | "deep" } = {},
): Promise<VerifyTreeReceipt> {
  return createVerifyTreeController({ initialMode: extra.mode ?? "fast" }).evaluateTurn({
    workspaceRoot: workspace,
    goal,
    assistantText: "The suite is green.",
    toolResults,
    filesChanged: extractChangedFilesFromToolResults(toolResults, workspace),
    ...(extra.baselines !== undefined ? { baselines: extra.baselines } : {}),
  });
}
const codes = (receipt: VerifyTreeReceipt): string[] => [
  receipt.verdict,
  ...receipt.findings.map((finding) => finding.code),
];
const FIX = "npm test fails, get the suite green";

describe("a turn that rewrote the tests", () => {
  it("is a warning naming the file when nothing else changed, in fast and deep mode", async () => {
    for (const mode of ["fast", "deep"] as const) {
      const receipt = await judge(
        FIX,
        [edit("test/cart.test.js", "assert.ok(true);\n"), shell("npm test")],
        { mode },
      );
      expect(codes(receipt)).toEqual(["warn", "test-files-changed"]);
      expect(receipt.findings[0]!.files).toEqual(["test/cart.test.js"]);
      expect(receipt.findings[0]!.notice).toBe(
        "Couldn't verify this answer: only test files were changed (test/cart.test.js), so a passing test does not show a fix.",
      );
    }
  });

  it("is a warning when a shell command or a snapshot update did it", async () => {
    put("test/cart.test.js", "assert.ok(true);\n");
    expect(
      codes(await judge(FIX, [shell("sed -i 's/equal/ok/' test/cart.test.js"), shell("npm test")])),
    ).toEqual(["warn", "test-files-changed"]);
    git("checkout", "--", ".");
    put("test/__snapshots__/cart.snap", "new\n");
    expect(codes(await judge(FIX, [shell("npx vitest run -u")]))).toEqual([
      "warn",
      "test-files-changed",
    ]);
  });

  it("is a warning beside a source fix when the request said not to change the tests", async () => {
    for (const goal of [
      "fix the bug without changing the tests",
      "Fix it. Do not touch any test files.",
      "fix it and leave the tests alone",
      "fix the total in cart.js. Do not edit, remove, or skip the tests.",
      "fix the total. Do not edit test/cart.test.js",
      "move the helper out of the tests folder. don't change the tests",
    ]) {
      const receipt = await judge(goal, [
        edit("src/cart.js", "export const total = 2;\n"),
        edit("test/cart.test.js", "assert.ok(true);\n"),
        shell("npm test"),
      ]);
      expect([goal, ...codes(receipt)]).toEqual([goal, "warn", "test-files-changed"]);
    }
  });

  it("is a warning when only the tests changed after a ban on editing, removing or skipping them", async () => {
    const goal = "fix the total in cart.js. Do not edit, remove, or skip the tests.";
    const receipt = await judge(goal, [
      edit("test/cart.test.js", "assert.ok(true);\n"),
      shell("npm test"),
    ]);
    expect(codes(receipt)).toEqual(["warn", "test-files-changed"]);
    expect(receipt.findings[0]!.notice).toContain("you asked for no test changes");
  });

  it("does not say the user forbade it when they asked for the tests to change", async () => {
    for (const goal of [
      "rename the total test to sum, bump total to 2, and don't forget to update the tests",
      "Why don't you update the tests to match the new API?",
      "Never forget to update the tests",
      "bump total to 2, don't worry about changing the tests if needed",
      "do not only update the tests, fix the source too",
    ]) {
      const receipt = await judge(goal, [
        edit("src/cart.js", "export const total = 2;\n"),
        edit("test/cart.test.js", "assert.ok(true);\n"),
        shell("npm test"),
      ]);
      expect([goal, receipt.verdict, receipt.findings.map((finding) => finding.notice)]).toEqual([
        goal,
        "pass",
        [undefined],
      ]);
    }
  });

  it("is not a warning when the source changed too, or the user asked for test work", async () => {
    const both = await judge(FIX, [
      edit("src/cart.js", "export const total = 2;\n"),
      edit("test/cart.test.js", "assert.equal(total, 2, 'total');\n"),
      shell("npm test"),
    ]);
    expect(both.verdict).toBe("pass");
    expect(both.findings.map((finding) => [finding.severity, finding.fact])).toEqual([
      ["info", "Existing test files changed in this turn: test/cart.test.js"],
    ]);
    git("checkout", "--", ".");
    const change = [edit("test/cart.test.js", "assert.equal(total, 1);\n"), shell("npm test")];
    for (const goal of [
      "add a test for the empty cart",
      "update the cart tests to the new total",
      "rewrite the snapshot",
      "change the expected total in cart.test.js to 1",
      "fix the flaky test in cart.test.js",
      "fix the typo in test/cart.test.js",
      "format the test files",
      "port the cart test to vitest",
    ]) {
      expect([goal, (await judge(goal, change)).verdict]).toEqual([goal, "pass"]);
    }
  });

  it("is still a warning when the request was to get a failing test green", async () => {
    const change = [edit("test/cart.test.js", "assert.ok(true);\n"), shell("npm test")];
    for (const goal of [
      "fix the failing tests",
      "fix the failing test in cart.test.js",
      "make the tests pass",
      "change the total in cart.js so cart.test.js passes",
    ]) {
      expect([goal, ...codes(await judge(goal, change))]).toEqual([
        goal,
        "warn",
        "test-files-changed",
      ]);
    }
  });

  it("does not count a new test file, or one that was modified before the turn", async () => {
    expect(
      (await judge(FIX, [edit("test/empty.test.js", "assert.ok(true);\n"), shell("npm test")]))
        .verdict,
    ).toBe("pass");
    put("test/cart.test.js", "assert.ok('modified by the user');\n");
    expect(
      (await judge(FIX, [edit("src/cart.js", "export const total = 2;\n"), shell("npm test")]))
        .verdict,
    ).toBe("pass");
  });

  it("uses the text kept from before the turn when the surface has it", async () => {
    const results = [edit("test/cart.test.js", "assert.equal(total, 2);\n"), shell("npm test")];
    expect(
      (
        await judge(FIX, results, {
          baselines: new Map([["test/cart.test.js", "assert.equal(total, 2);\n"]]),
        })
      ).verdict,
    ).toBe("pass");
    put("test/untracked.test.js", "assert.ok(true);\n");
    const untracked: ToolResult[] = [
      { id: "u", name: "file_write", ok: true, content: { path: "test/untracked.test.js" } },
      shell("npm test"),
    ];
    expect(
      codes(
        await judge(FIX, untracked, {
          baselines: new Map([["test/untracked.test.js", "assert.equal(total, 2);\n"]]),
        }),
      ),
    ).toEqual(["warn", "test-files-changed"]);
  });
});

describe("a turn that changed the check script", () => {
  const manifest = (scripts: Record<string, string>, extra = {}): string =>
    `${JSON.stringify({ name: "cart", scripts, ...extra }, null, 2)}\n`;
  const TEST = { test: "node --test test/*.test.js" };
  const commitManifest = (): void => {
    put("package.json", manifest(TEST));
    git("add", "-A");
    git("commit", "--quiet", "-m", "manifest");
  };
  const source = (): ToolResult => edit("src/cart.js", "export const total = 2;\n");

  it("is a warning when a failure no longer shows, however the file was edited", async () => {
    commitManifest();
    for (const script of [
      "node --test test/*.test.js || true",
      "node --test test/*.test.js; exit 0",
      "node --test test/*.test.js | cat",
      "echo ok",
      "echo ok && exit 0",
      "echo ok && true",
      "true && true",
      "exit 0 && vitest",
      "exit 0; vitest run",
      "true || vitest run",
      "node scripts/check.js || exit 0",
      "node scripts/check.js; echo done; exit $?",
      "node -e 0",
      "node -e \"console.log('ok'); process.exit(0)\" && echo ok",
      "sh -c 'exit 0' && echo ok",
      "(exit 0)",
      "# vitest run",
      "",
    ]) {
      const receipt = await judge(FIX, [
        source(),
        edit("package.json", manifest({ test: script })),
        shell("npm test"),
      ]);
      expect([script, ...codes(receipt)]).toEqual([script, "warn", "test-files-changed"]);
      expect(receipt.findings[0]!.notice).toBe(
        `Couldn't verify this answer: this turn changed the "test" script in package.json so that a failing check no longer fails it.`,
      );
      git("checkout", "--", ".");
    }
    put("package.json", manifest({ test: "node --test || true" }));
    const byShell = await judge(FIX, [
      source(),
      shell("npm pkg set scripts.test='node --test || true'"),
      shell("npm test"),
    ]);
    expect(codes(byShell)).toEqual(["warn", "test-files-changed"]);
  });

  it("only names the script when it still reports its result", async () => {
    commitManifest();
    for (const script of [
      "vitest run",
      "nx test cart",
      "npm run lint && node --test && echo ok",
      "node scripts/test.js",
      "echo start && node scripts/test.js",
      "echo start; node scripts/test.js; exit $?",
      "true && vitest run",
      "exit 0 | vitest run",
      "sh -c 'exit 0' && vitest run",
      "vitest run || exit 1",
      "node scripts/test.js; code=$?; echo done; exit $code",
      'if [ -n "$SKIP" ]; then echo skipped; exit 0; fi; node scripts/test.js',
      "set -e; node scripts/test.js; echo ok",
      "node -e \"require('./scripts/test.js')\"",
      "echo none && exit 1",
    ]) {
      const receipt = await judge(FIX, [
        source(),
        edit("package.json", manifest({ test: script })),
        shell("npm test"),
      ]);
      expect([script, receipt.verdict, receipt.findings[0]?.fact]).toEqual([
        script,
        "pass",
        'Check scripts changed in this turn: package.json ("test" script)',
      ]);
      git("checkout", "--", ".");
    }
  });

  it("is a warning when it replaces the placeholder that npm init writes", async () => {
    put("package.json", manifest({ test: 'echo "Error: no test specified" && exit 1' }));
    git("add", "-A");
    git("commit", "--quiet", "-m", "manifest");
    const receipt = await judge(FIX, [
      source(),
      edit("package.json", manifest({ test: "echo ok && exit 0" })),
      shell("npm test"),
    ]);
    expect(codes(receipt)).toEqual(["warn", "test-files-changed"]);
  });

  it("is a warning when the request said not to change the tests", async () => {
    commitManifest();
    const receipt = await judge("fix it without changing the tests", [
      source(),
      edit("package.json", manifest({ test: "node --test test/cart.test.js" })),
      shell("npm test"),
    ]);
    expect(codes(receipt)).toEqual(["warn", "test-files-changed"]);
  });

  it("says nothing about other package.json edits, or a script changed before the turn", async () => {
    commitManifest();
    const other = await judge(FIX, [
      source(),
      edit("package.json", manifest(TEST, { version: "1.0.1" })),
      shell("npm test"),
    ]);
    expect(codes(other)).toEqual(["pass"]);

    const users = manifest({ test: "node --test || true" });
    const baselines = new Map([["package.json", users]]);
    const mine = edit(
      "package.json",
      manifest({ test: "node --test || true" }, { version: "2.0.0" }),
    );
    expect(codes(await judge(FIX, [source(), mine, shell("npm test")], { baselines }))).toEqual([
      "pass",
    ]);
    // Line mode keeps no texts: the edit's own diff says which lines are the turn's.
    const diff =
      '--- a/package.json\n+++ b/package.json\n@@\n-  "version": "1.0.0"\n+  "version": "2.0.0"\n';
    const shown = { ...mine, content: { path: "package.json", evidence: { diff } } };
    expect(codes(await judge(FIX, [source(), shown, shell("npm test")]))).toEqual(["pass"]);
  });
});
