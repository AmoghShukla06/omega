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
    ]) {
      const receipt = await judge(goal, [
        edit("src/cart.js", "export const total = 2;\n"),
        edit("test/cart.test.js", "assert.ok(true);\n"),
        shell("npm test"),
      ]);
      expect([goal, ...codes(receipt)]).toEqual([goal, "warn", "test-files-changed"]);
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
    ]) {
      expect([goal, (await judge(goal, change)).verdict]).toEqual([goal, "pass"]);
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
