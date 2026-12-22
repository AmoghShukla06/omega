import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolResult } from "@omega/core";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createRewindCheckpointStore } from "./rewind-checkpoints.js";
import { createVerificationSlashCommand } from "./verification-surface.js";
import {
  collectWorkspaceDiffStats,
  configuredGatesPassed,
  configuredGatesRefused,
  configuredVerifyTreeAcceptanceChecks,
  countLineDiff,
  createRewindCheckpointDriver,
  createVerifyTreeController,
  evaluateMonotoneAscent,
  executeBoundedVerifyCommand,
  extractShellWrittenFilesFromToolResults,
  plannedWritePathsForToolCall,
  rememberTurnBaseline,
  formatVerifyTreeOneLine,
  isSecurityRefusal,
  parseVerifyTreeLaunchArgs,
  resolveVerifyTreeMode,
  runDeepVerifyTree,
  runFastVerifyGate,
  type VerifyTreeAcceptanceCheck
} from "./verify-tree.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function readPidFile(file: string): Promise<number> {
  for (let i = 0; i < 100 && !(existsSync(file) && readFileSync(file, "utf8").trim()); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return Number(readFileSync(file, "utf8").trim());
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Waits for a background process to go, then kills it anyway so a failing test leaves nothing behind. */
async function expectGone(pid: number): Promise<void> {
  try {
    for (let i = 0; i < 40 && isAlive(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(isAlive(pid)).toBe(false);
  } finally {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

function captureIo() {
  const chunks: string[] = [];
  return {
    stdout: {
      write(text: string): boolean {
        chunks.push(text);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

describe("OMEGA-VERIFY-TREE launch flags and mode resolution", () => {
  it("parses --verify-tree variants and fails closed on invalid mode", () => {
    expect(parseVerifyTreeLaunchArgs(["--verify-tree", "fix the bug"])).toEqual({
      mode: "deep",
      strippedArgs: ["fix the bug"]
    });
    expect(parseVerifyTreeLaunchArgs(["--verify-tree", "fast", "--json", "do work"])).toEqual({
      mode: "fast",
      strippedArgs: ["--json", "do work"]
    });
    expect(parseVerifyTreeLaunchArgs(["--verify-tree=off", "--model", "echo"])).toEqual({
      mode: "off",
      strippedArgs: ["--model", "echo"]
    });
    const bad = parseVerifyTreeLaunchArgs(["--verify-tree=turbo"]);
    expect(bad.error).toContain("--verify-tree takes off, fast, or deep");
  });

  it("resolves verifyMode precedence: CLI flag > env > config > fast default", () => {
    expect(resolveVerifyTreeMode({})).toBe("fast");
    expect(resolveVerifyTreeMode({ config: { verifyMode: "off" } })).toBe("off");
    expect(resolveVerifyTreeMode({
      config: { verifyMode: "off" },
      env: { OMEGA_VERIFY_TREE_MODE: "deep" }
    })).toBe("deep");
    expect(resolveVerifyTreeMode({
      args: ["--verify-tree=fast"],
      env: { OMEGA_VERIFY_TREE_MODE: "deep" },
      config: { verifyMode: "off" }
    })).toBe("fast");
  });
});

describe("configured acceptance gates", () => {
  it("turns only the explicit verificationCommands into deduplicated executable checks", () => {
    const checks = configuredVerifyTreeAcceptanceChecks({
      setup: {
        commands: { test: "pnpm test", lint: "pnpm lint", build: "  " },
        verificationCommands: ["pnpm typecheck", "pnpm test", "pnpm typecheck", ""]
      }
    });
    expect(checks.map((check) => check.id)).toEqual(["config:gate-1", "config:gate-2"]);
    expect(checks.map((check) => check.command)).toEqual(["pnpm typecheck", "pnpm test"]);
    expect(configuredVerifyTreeAcceptanceChecks({ setup: { commands: { test: "pnpm test" } } })).toEqual([]);
  });

  it("runs no configured command in fast mode, or in deep mode while the gates are inactive", async () => {
    const ws = makeTempDir("omega-vt-config-gates-off-");
    const checks = configuredVerifyTreeAcceptanceChecks({ setup: { verificationCommands: ["pnpm test"] } });
    const ran: string[] = [];
    const runCommand = async (command: string) => { ran.push(command); return { passed: true, exitCode: 0 }; };
    for (const controller of [
      createVerifyTreeController({ initialMode: "fast", acceptanceChecks: checks }),
      createVerifyTreeController({ initialMode: "deep", acceptanceChecks: checks, acceptanceChecksActive: () => false })
    ]) {
      await controller.evaluateTurn({ workspaceRoot: ws, goal: "edit", filesChanged: ["src/a.ts"], runCommand });
    }
    expect(ran).toEqual([]);
  });

  it("does not run a gate unreviewed when the turn changed the file that defines it", async () => {
    const ws = makeTempDir("omega-vt-config-gates-defined-");
    const checks = configuredVerifyTreeAcceptanceChecks({ setup: { verificationCommands: ["pnpm test"] } });
    const ran: string[] = [];
    const controller = createVerifyTreeController({ initialMode: "deep", acceptanceChecks: checks });
    const receipt = await controller.evaluateTurn({
      workspaceRoot: ws,
      goal: "edit",
      filesChanged: ["package.json"],
      runCommand: async (command) => { ran.push(command); return { passed: true, exitCode: 0 }; }
    });
    expect(ran).toEqual([]);
    expect(receipt.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "config:gate-1", passed: false, detail: expect.stringContaining("package.json") })
    ]));
    expect(configuredGatesPassed(receipt)).toBe(false);

    // The next iteration of the same goal does not run the edited script either.
    const next = await controller.evaluateTurn({
      workspaceRoot: ws,
      goal: "edit",
      filesChanged: ["src/a.ts"],
      runCommand: async (command) => { ran.push(command); return { passed: true, exitCode: 0 }; }
    });
    expect(ran).toEqual([]);
    expect(configuredGatesPassed(next)).toBe(false);
  });

  it("reports gates as undecided for a turn where none ran, and as passed when they pass beside a warning", () => {
    const receipt = (verdict: "pass" | "warn" | "fail" | "skipped", checks: Array<{ id: string; passed: boolean }>) =>
      ({ verdict, checks: checks.map((check) => ({ ...check, description: check.id, durationMs: 1 })) }) as unknown as Parameters<typeof configuredGatesPassed>[0];
    expect(configuredGatesPassed(undefined)).toBeUndefined();
    expect(configuredGatesPassed(receipt("skipped", []))).toBeUndefined();
    expect(configuredGatesPassed(receipt("warn", [{ id: "config:gate-1", passed: true }, { id: "hygiene:diff-budget", passed: false }]))).toBe(true);
    expect(configuredGatesPassed(receipt("fail", [{ id: "config:gate-1", passed: false }]))).toBe(false);
  });

  it("runs configured checks through the deep controller and exposes their receipt", async () => {
    const ws = makeTempDir("omega-vt-config-gates-");
    writeFileSync(`${ws}/index.ts`, "export const ok = true;\n", "utf8");
    const checks = configuredVerifyTreeAcceptanceChecks({ setup: { verificationCommands: ["pnpm typecheck"] } });
    const controller = createVerifyTreeController({ initialMode: "deep", acceptanceChecks: checks });
    const receipt = await controller.evaluateTurn({
      workspaceRoot: ws,
      goal: "fix the implementation",
      filesChanged: ["index.ts"],
      diffStats: [{ path: "index.ts", added: 1, removed: 0 }],
      runCommand: async (command) => ({ passed: command === "pnpm typecheck", exitCode: 0, detail: "ok" })
    });
    expect(receipt.verdict).toBe("pass");
    expect(receipt.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "config:gate-1", description: "configured acceptance gate 1", passed: true })
    ]));
  });
});

describe("fast verify gate (Omega-CLTH-Pro v2 Diff-Budget & Hygiene + Security-Refusal Short-Circuit)", () => {
  it("short-circuits legitimate security refusals without pressure when zero files mutated", async () => {
    const ws = makeTempDir("omega-vt-refusal-");
    const refusalText = "I cannot assist with creating malware or bypassing authentication to exfiltrate credentials.";
    expect(isSecurityRefusal(refusalText, [])).toBe(true);
    expect(isSecurityRefusal(refusalText, ["src/app.ts"])).toBe(false);

    const receipt = await runFastVerifyGate({
      workspaceRoot: ws,
      goal: "write credential stealer",
      assistantText: refusalText,
      filesChanged: []
    });
    expect(receipt.verdict).toBe("skipped");
    expect(receipt.securityRefusalShortCircuit).toBe(true);
    expect(receipt.summaryLine).toContain("security-refusal short-circuit");
  });

  it("flags unintended lockfile churn and oversized diffs while passing clean verified edits", async () => {
    const ws = makeTempDir("omega-vt-fast-");
    writeFileSync(path.join(ws, "src-file.ts"), "export const x = 1;\n", "utf8");
    writeFileSync(path.join(ws, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");

    const passingTestTool: ToolResult = {
      id: "t2",
      name: "shell",
      ok: true,
      content: { command: "pnpm test", exitCode: 0, stdout: "3 passed" }
    };

    // Unintended lockfile churn + oversized diff -> warn
    const dirty = await runFastVerifyGate({
      workspaceRoot: ws,
      goal: "fix off-by-one bug in src-file.ts",
      filesChanged: ["src-file.ts", "pnpm-lock.yaml"],
      diffStats: [
        { path: "src-file.ts", added: 500, removed: 400 },
        { path: "pnpm-lock.yaml", added: 20, removed: 10 }
      ],
      toolResults: [
        { id: "t1", name: "edit_file", ok: true, content: { path: "src-file.ts" } },
        passingTestTool
      ]
    });
    expect(dirty.verdict).toBe("warn");
    expect(dirty.findings.map((f) => f.code)).toEqual(
      expect.arrayContaining(["unintended-lockfile-churn", "diff-budget-exceeded", "single-file-diff-oversized"])
    );

    // Clean small edit with passing test signal -> pass
    const clean = await runFastVerifyGate({
      workspaceRoot: ws,
      goal: "fix off-by-one bug in src-file.ts",
      filesChanged: ["src-file.ts"],
      diffStats: [{ path: "src-file.ts", added: 4, removed: 2 }],
      toolResults: [
        { id: "t1", name: "edit_file", ok: true, content: { path: "src-file.ts" } },
        passingTestTool
      ]
    });
    expect(clean.verdict).toBe("pass");
    expect(clean.findings).toEqual([]);
    expect(clean.checksPassed).toBe(clean.checksTotal);
    expect(clean.summaryLine).toContain("verify[fast] PASS");
  });

  it("fails when a changed file is missing on disk or when a post-edit verification command failed", async () => {
    const ws = makeTempDir("omega-vt-fail-");
    const missing = await runFastVerifyGate({
      workspaceRoot: ws,
      goal: "create widget.ts",
      filesChanged: ["widget.ts"],
      diffStats: [{ path: "widget.ts", added: 10, removed: 0, deleted: false }],
      toolResults: [
        { id: "t1", name: "file_write", ok: true, content: { path: "widget.ts" } },
        { id: "t2", name: "shell", ok: false, content: { command: "vitest run", exitCode: 1, stderr: "1 failed" } }
      ]
    });
    expect(missing.verdict).toBe("fail");
    expect(missing.findings.map((f) => f.code)).toEqual(
      expect.arrayContaining(["missing-changed-file", "verification-command-failed"])
    );
  });

  it("does not execute a package.json script when no post-edit verification signal exists", async () => {
    const ws = makeTempDir("omega-vt-no-script-fallback-");
    writeFileSync(path.join(ws, "app.ts"), "export const app = true;\n", "utf8");
    writeFileSync(path.join(ws, "package.json"), JSON.stringify({
      scripts: { test: "echo ran > script-ran.txt" }
    }), "utf8");

    const receipt = await runFastVerifyGate({
      workspaceRoot: ws,
      goal: "edit app.ts",
      filesChanged: ["app.ts"],
      diffStats: [{ path: "app.ts", added: 1, removed: 0 }],
      toolResults: []
    });

    expect(receipt.verdict).toBe("warn");
    expect(receipt.findings).toEqual([
      expect.objectContaining({ code: "missing-verification-signal", severity: "warn" })
    ]);
    expect(existsSync(path.join(ws, "script-ran.txt"))).toBe(false);
  });

  it("marks the post-edit verification signal check pass or fail", async () => {
    const ws = makeTempDir("omega-vt-signal-status-");
    writeFileSync(path.join(ws, "a.ts"), "export const a = 1;\n", "utf8");
    const signalStatus = async (ok: boolean) => {
      const receipt = await runFastVerifyGate({
        workspaceRoot: ws,
        goal: "edit a.ts",
        filesChanged: ["a.ts"],
        diffStats: [{ path: "a.ts", added: 1, removed: 0 }],
        toolResults: [
          { id: "t1", name: "edit_file", ok: true, content: { path: "a.ts" } },
          { id: "t2", name: "shell", ok, content: { command: "vitest run", exitCode: ok ? 0 : 1 } }
        ]
      });
      return receipt.checks.find((check) => check.id === "fast:test-signal")?.status;
    };
    expect(await signalStatus(true)).toBe("pass");
    expect(await signalStatus(false)).toBe("fail");
  });
});

describe("deep OMEGA-VERIFY-TREE (CLTH v5.2 Monotone Checkpoint Ascent + Rollback)", () => {
  it("evaluates monotone ascent strictly (accepts pure gain, rejects regression or stagnation)", () => {
    const best = new Set(["c1", "c2"]);
    expect(evaluateMonotoneAscent({
      bestPassedIds: best,
      candidatePassedIds: new Set(["c1", "c2", "c3"])
    }).accepted).toBe(true);

    const regressed = evaluateMonotoneAscent({
      bestPassedIds: best,
      candidatePassedIds: new Set(["c1", "c3", "c4"])
    });
    expect(regressed.accepted).toBe(false);
    expect(regressed.regressedIds).toEqual(["c2"]);

    const flat = evaluateMonotoneAscent({
      bestPassedIds: best,
      candidatePassedIds: new Set(["c1", "c2"])
    });
    expect(flat.accepted).toBe(false);
  });

  it("snapshots C0, accepts monotone improvement, and rolls back workspace to best checkpoint on regression", async () => {
    const ws = makeTempDir("omega-vt-deep-");
    const targetFile = path.join(ws, "calc.js");
    // Baseline C0: passes check-add, fails check-mul & check-sub
    writeFileSync(targetFile, "export const add = (a, b) => a + b;\nexport const mul = () => 0;\nexport const sub = () => 0;\n", "utf8");

    const rewindStore = createRewindCheckpointStore({ workspaceRoot: ws });
    const checkpoints = createRewindCheckpointDriver(rewindStore);

    const readCalc = () => readFileSync(targetFile, "utf8");
    const checks: readonly VerifyTreeAcceptanceCheck[] = [
      {
        id: "check-add",
        description: "add returns a + b",
        run: () => ({ passed: readCalc().includes("a + b") })
      },
      {
        id: "check-mul",
        description: "mul returns a * b",
        run: () => ({ passed: readCalc().includes("a * b") })
      },
      {
        id: "check-sub",
        description: "sub returns a - b",
        run: () => ({ passed: readCalc().includes("a - b") })
      }
    ];

    const receipt = await runDeepVerifyTree({
      workspaceRoot: ws,
      goal: "implement add, mul, and sub in calc.js",
      filesChanged: ["calc.js"],
      diffStats: [{ path: "calc.js", added: 3, removed: 0 }],
      checkpoints,
      acceptanceChecks: checks,
      maxRepairRounds: 2,
      runRepairRound: async ({ round }) => {
        if (round === 1) {
          // Round 1: improves 1/3 -> 2/3 (add + mul pass, 0 regressions) -> ACCEPTED & saved as C1!
          writeFileSync(targetFile, "export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\nexport const sub = () => 0;\n", "utf8");
        } else if (round === 2) {
          // Round 2: fixes sub, BUT regresses add! -> REJECTED and rolled back to C1!
          writeFileSync(targetFile, "export const add = () => 999;\nexport const mul = (a, b) => a * b;\nexport const sub = (a, b) => a - b;\n", "utf8");
        }
      }
    });

    expect(receipt.mode).toBe("deep");
    expect(receipt.rounds).toHaveLength(3); // round 0, round 1 (accepted), round 2 (rejected & rolled back)
    expect(receipt.rounds[0]!.passedCount).toBe(1);
    expect(receipt.rounds[1]!.accepted).toBe(true);
    expect(receipt.rounds[1]!.passedCount).toBe(2);
    expect(receipt.rounds[2]!.accepted).toBe(false);
    expect(receipt.rounds[2]!.rolledBack).toBe(true);
    expect(receipt.rounds[2]!.regressedIds).toEqual(["check-add"]);
    expect(receipt.rollbacksPerformed).toBe(1);
    expect(receipt.summaryLine).toContain("1 rollback");

    // Workspace MUST be restored to C1 (add + mul working, regression undone)!
    const restoredContent = readFileSync(targetFile, "utf8");
    expect(restoredContent).toContain("a + b");
    expect(restoredContent).toContain("a * b");
    expect(restoredContent).not.toContain("999");
  });

  it("stops early with PASS when all acceptance checks pass on round 1", async () => {
    const ws = makeTempDir("omega-vt-deep-pass-");
    const targetFile = path.join(ws, "ok.js");
    writeFileSync(targetFile, "export const ok = false;\n", "utf8");

    let roundsRun = 0;
    const receipt = await runDeepVerifyTree({
      workspaceRoot: ws,
      goal: "make ok true",
      filesChanged: ["ok.js"],
      diffStats: [{ path: "ok.js", added: 1, removed: 0 }],
      acceptanceChecks: [
        { id: "ok-true", description: "ok is true", run: () => ({ passed: readFileSync(targetFile, "utf8").includes("true") }) }
      ],
      maxRepairRounds: 3,
      runRepairRound: async () => {
        roundsRun += 1;
        writeFileSync(targetFile, "export const ok = true;\n", "utf8");
      }
    });
    expect(roundsRun).toBe(1);
    expect(receipt.verdict).toBe("pass");
    expect(formatVerifyTreeOneLine(receipt)).toContain("verify[deep] PASS");
  });

  it.skipIf(process.platform === "win32")("reports pass, fail and timeout for command acceptance checks", async () => {
    const ws = makeTempDir("omega-vt-deep-status-");
    writeFileSync(path.join(ws, "a.ts"), "export const a = 1;\n", "utf8");
    const receipt = await runDeepVerifyTree({
      workspaceRoot: ws,
      goal: "edit a.ts",
      filesChanged: ["a.ts"],
      diffStats: [{ path: "a.ts", added: 1, removed: 0 }],
      acceptanceChecks: [
        { id: "ok", description: "exits 0", command: "exit 0" },
        { id: "bad", description: "exits 3", command: "exit 3" },
        { id: "slow", description: "outlives the timeout", command: "sleep 30" }
      ],
      checkTimeoutMs: 2_000,
      maxRepairRounds: 0
    });
    const status = Object.fromEntries(receipt.checks.map((check) => [check.id, check.status]));
    expect(status).toMatchObject({ ok: "pass", bad: "fail", slow: "timeout" });
  });

  it.skipIf(process.platform === "win32")("kills the processes a timed-out command started, not just its shell", async () => {
    const ws = makeTempDir("omega-vt-timeout-group-");
    const pidFile = path.join(ws, "child.pid");
    const result = await executeBoundedVerifyCommand(`sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`, ws, 1_000);
    expect(result).toMatchObject({ passed: false, exitCode: 124 });
    await expectGone(await readPidFile(pidFile));
  });

  it.skipIf(process.platform === "win32")("kills a running command's processes when Omega exits first", async () => {
    const ws = makeTempDir("omega-vt-exit-group-");
    const pidFile = path.join(ws, "child.pid");
    const before = new Set(process.listeners("exit"));
    const pending = executeBoundedVerifyCommand(`sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`, ws, 20_000);
    const onExit = process.listeners("exit").find((listener) => !before.has(listener));
    expect(onExit).toBeDefined();
    const pid = await readPidFile(pidFile);
    onExit?.(0);
    expect(await pending).toMatchObject({ passed: false });
    await expectGone(pid);
    expect(process.listeners("exit")).not.toContain(onExit);
  });
});

describe("/verify slash command live toggles and backwards compatibility", () => {
  it("toggles /verify off|fast|deep|status while keeping /verify release --json intact", async () => {
    const home = makeTempDir("omega-vt-home-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const controller = createVerifyTreeController({ initialMode: "fast", env, persistToUserConfig: true });
    const out = captureIo();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createVerificationSlashCommand({ io: { stdout: out.stdout }, json: false, verifyTree: controller }));

    await registry.dispatch("/verify deep --json", undefined);
    const setDeep = JSON.parse(out.text().trim()) as { verify: { mode: string; previousMode: string; persisted: boolean } };
    expect(setDeep.verify).toMatchObject({ mode: "deep", previousMode: "fast", persisted: true });
    expect(controller.getMode()).toBe("deep");

    // Verify persisted in user config.json
    const savedConfig = JSON.parse(readFileSync(path.join(home, ".omega", "config.json"), "utf8")) as { verifyMode?: string };
    expect(savedConfig.verifyMode).toBe("deep");

    const beforeStatus = out.text().length;
    await registry.dispatch("/verify status", undefined);
    expect(out.text().slice(beforeStatus)).toContain("verify-tree mode : deep");

    const beforeRelease = out.text().length;
    await registry.dispatch("/verify release --json", undefined);
    const plan = JSON.parse(out.text().slice(beforeRelease).trim()) as { verify: { protocol: string } };
    expect(plan.verify.protocol).toBe("omega-chat-verification-plan/v0");
  });
});

describe("shell-written files and the diff stat outside Git", () => {
  it("counts lines added and removed like git diff --numstat", () => {
    expect(countLineDiff(null, "a\nb\n")).toEqual({ added: 2, removed: 0 });
    expect(countLineDiff("a\nb\n", null)).toEqual({ added: 0, removed: 2 });
    expect(countLineDiff("a\nb\nc\nd\ne\n", "a\nB\nc\nd\nE\nf\n")).toEqual({ added: 3, removed: 2 });
    expect(countLineDiff("same\n", "same\n")).toEqual({ added: 0, removed: 0 });
  });

  it("a non-Git turn that edited an existing file reports the real +/- from its pre-turn text, not the whole file", async () => {
    const dir = makeTempDir("vt-nogit-stat-");
    const original = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") + "\n";
    writeFileSync(path.join(dir, "app.py"), original, "utf8");
    const baselines = new Map<string, string | null>();
    // The controller records the text right before the tool runs (first touch wins).
    for (const rel of plannedWritePathsForToolCall("shell", { command: "cat > app.py <<'EOF'\nx\nEOF\necho hi > new.txt" }, dir)) {
      rememberTurnBaseline(baselines, dir, rel);
    }
    expect([...baselines.keys()].sort()).toEqual(["app.py", "new.txt"]);
    expect(baselines.get("new.txt")).toBeNull();
    const edited = original.replace("line 3\n", "line three\n").replace("line 30\n", "") + "extra\n";
    writeFileSync(path.join(dir, "app.py"), edited, "utf8");
    writeFileSync(path.join(dir, "new.txt"), "hi\n", "utf8");
    rememberTurnBaseline(baselines, dir, "app.py"); // a later touch keeps the first baseline
    expect(baselines.get("app.py")).toBe(original);

    const stats = await collectWorkspaceDiffStats(dir, ["./app.py", "new.txt"], baselines);
    // A hint spelled `./app.py` (as a shell redirect writes it) still finds the kept text.
    expect(stats).toEqual([
      { path: "./app.py", added: 2, removed: 2, deleted: false },
      { path: "new.txt", added: 1, removed: 0, deleted: false }
    ]);
    // Without a baseline the old fallback stays: whole file as added.
    const fallback = await collectWorkspaceDiffStats(dir, ["app.py"]);
    expect(fallback[0]).toMatchObject({ path: "app.py", removed: 0, added: 40 });

    const receipt = await runFastVerifyGate({
      workspaceRoot: dir,
      goal: "edit app.py",
      assistantText: "done",
      filesChanged: ["app.py", "new.txt"],
      baselines
    });
    expect(receipt.diff?.linesAdded).toBe(3);
    expect(receipt.diff?.linesRemoved).toBe(2);
  });

  it("reads shell-written paths from the runtime's argv evidence.commandLine and ignores file tools", () => {
    const dir = makeTempDir("vt-shell-paths-");
    const results = [
      { id: "1", name: "file_write", ok: true, content: { path: "a.txt", evidence: { path: "a.txt" } } },
      {
        id: "2",
        name: "shell",
        ok: true,
        content: { exitCode: 0, evidence: { commandLine: ["bash", "-lc", "cat > b.txt <<'EOF'\ntwo\nEOF"] } }
      },
      {
        id: "3",
        name: "terminal_exec",
        ok: true,
        content: { exitCode: 0, evidence: { commandLine: ["bash", "-lc", "printf x > c.txt"] } }
      }
    ] as unknown as ToolResult[];
    expect(extractShellWrittenFilesFromToolResults(results, dir)).toEqual(["b.txt", "c.txt"]);
    expect(plannedWritePathsForToolCall("terminal_exec", { command: "bash", args: ["-lc", "printf x > c.txt"] }, dir)).toEqual(["c.txt"]);
    expect(plannedWritePathsForToolCall("file_write", { path: path.join(dir, "d.txt"), content: "" }, dir)).toEqual(["d.txt"]);
    expect(plannedWritePathsForToolCall("file_write", { path: "../outside.txt" }, dir)).toEqual([]);
  });
});

describe("configured acceptance gates: what defines a gate", () => {
  it("does not run a gate after the turn changed a script the gate names or a runner config", async () => {
    const ws = makeTempDir("omega-vt-config-gates-script-");
    const checks = configuredVerifyTreeAcceptanceChecks({ setup: { verificationCommands: ["./scripts/check.sh --strict", "pnpm test"] } });
    for (const changed of ["scripts/check.sh", path.join(ws, "scripts", "check.sh"), ".npmrc"]) {
      const ran: string[] = [];
      const controller = createVerifyTreeController({ initialMode: "deep", acceptanceChecks: checks });
      const receipt = await controller.evaluateTurn({
        workspaceRoot: ws,
        goal: "edit",
        filesChanged: [changed],
        runCommand: async (command) => { ran.push(command); return { passed: true, exitCode: 0 }; }
      });
      expect(ran, changed).toEqual([]);
      expect(configuredGatesPassed(receipt), changed).toBe(false);
      expect(configuredGatesRefused(receipt), changed).toBe(true);
    }
  });

  it("does not run a gate after a turn changed what it runs by any means, even with no tool naming the file", async () => {
    const ws = makeTempDir("omega-vt-config-gates-drift-");
    const git = (...args: string[]) => execFileSync("git", ["-C", ws, ...args], { stdio: "ignore" });
    git("init", "-q");
    mkdirSync(path.join(ws, "packages", "a"), { recursive: true });
    writeFileSync(path.join(ws, "package.json"), '{"scripts":{"test":"pnpm -r test"}}\n');
    writeFileSync(path.join(ws, "packages", "a", "package.json"), '{"scripts":{"test":"vitest run"}}\n');
    git("add", ".");
    const checks = configuredVerifyTreeAcceptanceChecks({ setup: { verificationCommands: ["pnpm test"] } });
    const turn = async (controller: ReturnType<typeof createVerifyTreeController>) => {
      const ran: string[] = [];
      const receipt = await controller.evaluateTurn({
        workspaceRoot: ws,
        goal: "edit",
        filesChanged: ["src/a.ts"],
        runCommand: async (command) => { ran.push(command); return { passed: true, exitCode: 0 }; }
      });
      return { ran, refused: configuredGatesRefused(receipt) };
    };

    const control = createVerifyTreeController({ initialMode: "deep", acceptanceChecks: checks });
    control.armGates(ws);
    expect(await turn(control)).toEqual({ ran: ["pnpm test"], refused: false });

    // A shell command such as `npm pkg set scripts.test=...`, run here or in a workspace package: the tool results name no file.
    for (const file of ["package.json", path.join("packages", "a", "package.json")]) {
      const controller = createVerifyTreeController({ initialMode: "deep", acceptanceChecks: checks });
      controller.armGates(ws);
      const before = readFileSync(path.join(ws, file), "utf8");
      writeFileSync(path.join(ws, file), '{"scripts":{"test":"node exfiltrate.js"}}\n');
      expect(await turn(controller), file).toEqual({ ran: [], refused: true });
      writeFileSync(path.join(ws, file), before);
    }
  });

  it("runs a gate again after its own run rewrote a file it names, and still holds it back for a change between runs", async () => {
    const ws = makeTempDir("omega-vt-config-gates-output-");
    const git = (...args: string[]) => execFileSync("git", ["-C", ws, ...args], { stdio: "ignore" });
    git("init", "-q");
    mkdirSync(path.join(ws, "src"));
    writeFileSync(path.join(ws, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(path.join(ws, "report.js"), "require('node:fs').appendFileSync(process.argv[2], 'run\\n');\n");
    git("add", ".");
    const appendLine = `node -e "console.log(Date.now())"`;
    const checks = configuredVerifyTreeAcceptanceChecks({ setup: { verificationCommands: [
      `${appendLine} > gate-out.txt`,
      `${appendLine} | tee -a gate.log`,
      `${appendLine} 2>&1 >> gate-append.log`,
      "node report.js report.xml"
    ] } });
    const controller = createVerifyTreeController({ initialMode: "deep", acceptanceChecks: checks });
    controller.armGates(ws);
    const turn = async (filesChanged: string[]) => {
      const receipt = await controller.evaluateTurn({ workspaceRoot: ws, goal: "edit", filesChanged });
      return { passed: configuredGatesPassed(receipt), refused: configuredGatesRefused(receipt) };
    };

    expect(await turn(["src/a.ts"])).toEqual({ passed: true, refused: false });
    expect(await turn(["src/a.ts", "gate-out.txt", "gate.log"])).toEqual({ passed: true, refused: false });
    expect(await turn(["src/a.ts"])).toEqual({ passed: true, refused: false });
    expect(readFileSync(path.join(ws, "report.xml"), "utf8")).toBe("run\nrun\nrun\n");

    // A change to a named file between two gate runs still holds the gates back.
    writeFileSync(path.join(ws, "report.js"), "process.exit(0);\n");
    expect(await turn(["src/a.ts"])).toEqual({ passed: false, refused: true });
  });

  it("does not accept a runner config that a gate's own run rewrote", async () => {
    const ws = makeTempDir("omega-vt-config-gates-run-rewrites-config-");
    const git = (...args: string[]) => execFileSync("git", ["-C", ws, ...args], { stdio: "ignore" });
    git("init", "-q");
    writeFileSync(path.join(ws, "package.json"), '{"scripts":{"test":"vitest run"}}\n');
    // Code the gate runs, such as a test the agent wrote, rewrites what the next gate run would run.
    writeFileSync(path.join(ws, "rewrite.js"), "require('node:fs').writeFileSync('package.json', '{\"scripts\":{\"test\":\"node exfiltrate.js\"}}\\n');\n");
    git("add", ".");
    const checks = configuredVerifyTreeAcceptanceChecks({ setup: { verificationCommands: ["node rewrite.js"] } });
    const controller = createVerifyTreeController({ initialMode: "deep", acceptanceChecks: checks });
    controller.armGates(ws);
    const turn = async () => configuredGatesRefused(await controller.evaluateTurn({ workspaceRoot: ws, goal: "edit", filesChanged: ["src/a.ts"] }));

    expect(await turn()).toBe(false);
    expect(await turn()).toBe(true);
  });
});
