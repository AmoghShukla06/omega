import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolResult } from "@omega/core";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createRewindCheckpointStore } from "./rewind-checkpoints.js";
import { createVerificationSlashCommand } from "./verification-surface.js";
import {
  collectWorkspaceDiffStats,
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

  it("rolls the workspace back to a checkpoint even after a shell command with unknown writes", async () => {
    const ws = makeTempDir("omega-vt-shell-");
    const rewindStore = createRewindCheckpointStore({ workspaceRoot: ws });
    const checkpoints = createRewindCheckpointDriver(rewindStore);
    writeFileSync(path.join(ws, "calc.js"), "good\n", "utf8");
    const id = await checkpoints.snapshot("best");

    rewindStore.noteUntrackedMutation?.();
    writeFileSync(path.join(ws, "calc.js"), "regressed\n", "utf8");

    expect(await checkpoints.restore(id!)).toBe(true);
    expect(readFileSync(path.join(ws, "calc.js"), "utf8")).toBe("good\n");
  });

  it("rolls back only the named files when the other write is one no checkpoint holds", async () => {
    const ws = makeTempDir("omega-vt-unheld-");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: ws });
    writeFileSync(path.join(ws, "calc.js"), "good\n", "utf8");
    writeFileSync(path.join(ws, "user.txt"), "v0\n", "utf8");
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=Omega Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "seed");
    const rewindStore = createRewindCheckpointStore({ workspaceRoot: ws });
    const checkpoints = createRewindCheckpointDriver(rewindStore);
    const id = await checkpoints.snapshot("best");

    rewindStore.trackManagedPath("calc.js");
    rewindStore.trackManagedPath(path.join(tmpdir(), "outside-the-workspace.txt"));
    writeFileSync(path.join(ws, "calc.js"), "regressed\n", "utf8");
    writeFileSync(path.join(ws, "user.txt"), "my edit\n", "utf8");

    expect(await checkpoints.restore(id!)).toBe(true);
    expect(readFileSync(path.join(ws, "calc.js"), "utf8")).toBe("good\n");
    expect(readFileSync(path.join(ws, "user.txt"), "utf8")).toBe("my edit\n");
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
