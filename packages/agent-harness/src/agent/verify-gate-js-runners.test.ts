// The headless chat gate's options: direct `vitest`, `jest` and `tsc` runs (also through `npx` or `pnpm exec`) and a
// package's `typecheck` script count as checks, and a line that only reads is read-only. The commands are the ones a
// coding agent ran in a pnpm monorepo; the vitest output is a real run's, with its path shortened.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject, ToolCall, ToolResult } from "@omega/core";
import { createVerifyGate } from "./verify-gate.js";

const HEADLESS = {
  strictFallbackCommands: true,
  extendedTestRunners: true,
  allowCompoundVerification: true,
  ignoreReadOnlyCommands: true,
} as const;
const VITEST_PASS = [
  "",
  " RUN  v3.2.7 /work/app/packages/cli",
  "",
  " \u2713 |cli| src/schedule.test.ts (18 tests) 96ms",
  "",
  " Test Files  1 passed (1)",
  "      Tests  18 passed (18)",
  "   Start at  13:21:50",
  "   Duration  49.29s",
  "",
].join("\n");
const VITEST_FAIL = VITEST_PASS.replace(
  "Tests  18 passed (18)",
  "Tests  1 failed | 17 passed (18)",
);
const TSC_ERROR =
  "src/schedule.ts(4,7): error TS2322: Type 'string' is not assignable to type 'number'.\n";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A pnpm-style monorepo: a root package with a test script, and packages/cli with a typecheck script and a test file. */
function monorepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-vg-jsrun-"));
  dirs.push(dir);
  mkdirSync(join(dir, "packages/cli/src"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "root", scripts: { test: "pnpm -r test" } }),
  );
  writeFileSync(
    join(dir, "packages/cli/package.json"),
    JSON.stringify({ name: "cli", scripts: { typecheck: "tsc -p tsconfig.json --noEmit" } }),
  );
  writeFileSync(join(dir, "packages/cli/tsconfig.json"), "{}");
  writeFileSync(join(dir, "packages/cli/src/schedule.test.ts"), "");
  return dir;
}

const shell = (command: string, cwd?: string): ToolCall => ({
  id: "c1",
  name: "shell",
  arguments: { command, ...(cwd === undefined ? {} : { cwd }), timeoutMs: 600000 } as JsonObject,
});
const result = (stdout: string, exitCode = 0): ToolResult => ({
  id: "c1",
  name: "shell",
  ok: true,
  content: { exitCode, timedOut: false, stdout, stderr: "" },
});
type Gate = ReturnType<typeof createVerifyGate>;
const qualifies = (gate: Gate, call: ToolCall, stdout: string): boolean =>
  gate.invokesEntryPoint(call) && gate.testsRan!(call, result(stdout));

describe("verify gate: JS runners and typechecks on the headless chat gate", () => {
  it("counts the vitest and tsc runs a coding agent makes, from the package folder or through cd", () => {
    const dir = monorepo();
    const gate = createVerifyGate(dir, HEADLESS);
    const cli = join(dir, "packages/cli");
    expect(qualifies(gate, shell("npx vitest run src/schedule.test.ts", cli), VITEST_PASS)).toBe(
      true,
    );
    expect(
      qualifies(
        gate,
        shell("cd packages/cli && npx vitest run src/schedule.test.ts --reporter=dot", dir),
        VITEST_PASS,
      ),
    ).toBe(true);
    expect(
      qualifies(gate, shell("pnpm exec vitest run src/schedule.test.ts", cli), VITEST_PASS),
    ).toBe(true);
    expect(qualifies(gate, shell("npx tsc -p tsconfig.json --noEmit", cli), "")).toBe(true);
    expect(
      qualifies(gate, shell("cd packages/cli && npx tsc --noEmit -p tsconfig.json", dir), ""),
    ).toBe(true);
    expect(qualifies(gate, shell("npx tsc --noEmit -p packages/cli"), "")).toBe(true);
    expect(
      qualifies(
        gate,
        shell(
          "npx tsc --noEmit -p packages/cli && cd packages/cli && npx vitest run src/schedule.test.ts --reporter=dot",
          dir,
        ),
        VITEST_PASS,
      ),
    ).toBe(true);
    expect(qualifies(gate, shell("pnpm typecheck", cli), "")).toBe(true);
    expect(qualifies(gate, shell("npm run typecheck", cli), "")).toBe(true);
  });

  it("does not count a failing run, a run that reports errors, or a typecheck whose exit code a pipe or ; hides", () => {
    const dir = monorepo();
    const gate = createVerifyGate(dir, HEADLESS);
    const cli = join(dir, "packages/cli");
    expect(qualifies(gate, shell("npx vitest run src/schedule.test.ts", cli), VITEST_FAIL)).toBe(
      false,
    );
    expect(
      gate.testsRan!(shell("npx vitest run src/schedule.test.ts", cli), result(VITEST_FAIL, 1)),
    ).toBe(false);
    expect(qualifies(gate, shell("npx tsc -p tsconfig.json --noEmit", cli), TSC_ERROR)).toBe(false);
    expect(qualifies(gate, shell("npx tsc --noEmit -p tsconfig.json; true", cli), "")).toBe(false);
    expect(qualifies(gate, shell("npx tsc --noEmit -p tsconfig.json | tail -1", cli), "")).toBe(
      false,
    );
    // No typecheck script at the root, no package.json at all, an unknown option, a path outside the workdir.
    expect(gate.invokesEntryPoint(shell("pnpm typecheck", dir))).toBe(false);
    expect(
      gate.invokesEntryPoint(shell("npx vitest run src/schedule.test.ts --config=../evil.ts", cli)),
    ).toBe(false);
    expect(gate.invokesEntryPoint(shell("npx vitest run /tests/grader.test.ts", cli))).toBe(false);
    const bare = mkdtempSync(join(tmpdir(), "omega-vg-jsrun-bare-"));
    dirs.push(bare);
    expect(createVerifyGate(bare, HEADLESS).invokesEntryPoint(shell("npx vitest run"))).toBe(false);
  });

  it("does not count a JS run whose exit code is hidden when its output shows a failure or lacks the file count", () => {
    const dir = monorepo();
    const gate = createVerifyGate(dir, HEADLESS);
    const cli = join(dir, "packages/cli");
    const passed = VITEST_PASS.split("\n");
    const failedFile = VITEST_PASS.replace("Files  1 passed (1)", "Files  1 failed | 1 passed (2)");
    const unhandled = VITEST_PASS.replace("   Start at", "     Errors  1 error\n   Start at");
    const jest = (suites: string) =>
      `Test Suites: ${suites}\nTests:       5 passed, 5 total\nTime:        1.2 s\n`;
    for (const command of [
      "npx vitest run 2>&1 | tail -8",
      "npx vitest run; true",
      "npx vitest run || true",
    ]) {
      expect(gate.testsRan!(shell(command, cli), result(failedFile)), command).toBe(false);
      expect(gate.testsRan!(shell(command, cli), result(unhandled)), command).toBe(false);
    }
    const piped = shell("npx vitest run src/schedule.test.ts 2>&1 | tail -8", cli);
    expect(qualifies(gate, piped, passed.slice(-8).join("\n"))).toBe(true);
    // The cut left only the `Tests` line, which does not count the files that failed to load.
    expect(qualifies(gate, piped, passed.slice(-4).join("\n"))).toBe(false);
    // The same through the package's own test script.
    const script = shell("npm test 2>&1 | tail -8", dir);
    expect(qualifies(gate, script, passed.slice(-8).join("\n"))).toBe(true);
    expect(qualifies(gate, script, failedFile)).toBe(false);
    expect(qualifies(gate, script, unhandled)).toBe(false);
    expect(qualifies(gate, script, `${failedFile}\n${VITEST_PASS}`)).toBe(false);
    expect(qualifies(gate, script, jest("1 failed, 1 passed, 2 total"))).toBe(false);
    expect(qualifies(gate, script, jest("2 passed, 2 total"))).toBe(true);
    // With its exit code in view, a passing script keeps counting whatever its last lines are.
    expect(qualifies(gate, shell("npm test", dir), passed.slice(-4).join("\n"))).toBe(true);
  });

  it("the default gate keeps its strict grammar: no direct runners and no read-only hook", () => {
    const dir = monorepo();
    const gate = createVerifyGate(dir);
    expect(
      gate.invokesEntryPoint(
        shell("npx vitest run src/schedule.test.ts", join(dir, "packages/cli")),
      ),
    ).toBe(false);
    expect(gate.invokesEntryPoint(shell("npx tsc --noEmit -p packages/cli"))).toBe(false);
    expect(gate.readOnlyCall).toBeUndefined();
  });

  it("calls a line read-only only when every stage only reads", () => {
    const gate = createVerifyGate(monorepo(), HEADLESS);
    const readOnly = (command: string): boolean => gate.readOnlyCall!(shell(command));
    expect(readOnly("git status --short && git diff --check")).toBe(true);
    expect(readOnly("git diff --stat -- packages/cli 2>&1 | head -50")).toBe(true);
    expect(readOnly("ls -la src; grep -rn needle src | wc -l")).toBe(true);
    expect(readOnly("echo done > notes.md")).toBe(false);
    expect(readOnly("cat a.ts | tee b.ts")).toBe(false);
    expect(readOnly("sed -i s/a/b/ src/a.ts")).toBe(false);
    expect(readOnly("find . -name '*.tmp' -delete")).toBe(false);
    expect(readOnly("git checkout -- src")).toBe(false);
    expect(readOnly("git diff --output=patch.diff")).toBe(false);
    // The shell drops the quotes and expands the braces, so these are the same options.
    expect(readOnly('git diff "--output=patch.diff"')).toBe(false);
    expect(readOnly("git diff --out'put'=patch.diff")).toBe(false);
    expect(readOnly("git diff --output\\=patch.diff")).toBe(false);
    expect(readOnly("find . '-delete'")).toBe(false);
    expect(readOnly("find . {-name,x} -d{elete,x}")).toBe(false);
    expect(readOnly('rg "--pre=./x.sh" needle')).toBe(false);
    expect(readOnly("rg --hostname-bin=./x.sh needle")).toBe(false);
    for (const word of ["${Z--name}", "$'-name'", '$"-name"', "$X", "-na$@me", "-na\\\nls"])
      expect(readOnly(`find . ${word}`), word).toBe(false);
    expect(readOnly("grep -n foo$ notes.txt")).toBe(true);
    expect(readOnly('grep -rn "needle" src')).toBe(true);
    expect(readOnly("ls $(touch x)")).toBe(false);
    expect(readOnly("git status & rm -rf src")).toBe(false);
    expect(readOnly("ls & touch x")).toBe(false);
    expect(readOnly("npx vitest run")).toBe(false);
    expect(
      gate.readOnlyCall!({
        id: "c1",
        name: "shell",
        arguments: { command: "git status", background: true },
      }),
    ).toBe(false);
  });
});
