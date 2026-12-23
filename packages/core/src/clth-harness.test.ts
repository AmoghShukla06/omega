import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { toolResultLooksLikeError } from "./runtime-tool-guidance.js";
import {
  buildContractRepairPrompt,
  ChatCompletionsCompatibleProvider,
  collapseTerminalProgressAndRepeats,
  createWorkspaceSnapshotTool,
  defineTool,
  EpistemicLedger,
  extractSalientDiagnosticHunks,
  extractTurnTelemetryForPid,
  filterHeadlessAutonomousTools,
  InMemoryTraceSink,
  isHeadlessConfirmationTool,
  isSubstantiveVerificationCommand,
  LocalSandbox,
  OmegaRuntime,
  parseContractVerificationVerdict,
  PidBudgetController,
  ProviderRegistry,
  resolveCarriageReturnFrames,
  resolvePidBudgetControllerOptionsFromEnv,
  runExecutableContractVerification,
  shouldDeferParallelMutations,
  spillCommandOutput,
  ToolRegistry,
  touchesGraderPath,
  WorkspaceTransactionManager,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("CLTH Pillar 1: ChatCompletionsCompatibleProvider defaultMaxOutputTokens", () => {
  it("sends defaultMaxOutputTokens when request omits maxOutputTokens and honors explicit request cap", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({
        id: "r1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
      }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const capped = new ChatCompletionsCompatibleProvider({
      id: "gw-test",
      baseUrl: "http://127.0.0.1:1/v1",
      model: "test-model",
      defaultMaxOutputTokens: 32_768,
      fetch: fakeFetch
    });

    await capped.generate({
      agent: { id: "a", name: "A", instructions: "x", model: "gw-test" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    await capped.generate({
      agent: { id: "a", name: "A", instructions: "x", model: "gw-test" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
      maxOutputTokens: 4_096
    });

    expect(bodies[0]?.max_tokens).toBe(32_768);
    expect(bodies[1]?.max_tokens).toBe(4_096);
  });
});

describe("CLTH Pillar 5A: Salience-Preserving Structured Output Compressor", () => {
  it("collapses carriage-return progress frames and repetitive boilerplate runs while preserving errors", () => {
    const progress = "Downloading 10%\rDownloading 50%\rDownloading 100% done\n";
    const cr = resolveCarriageReturnFrames(progress);
    expect(cr.text).toBe("Downloading 100% done\n");
    expect(cr.framesCollapsed).toBe(2);

    const buildLog = [
      ...Array.from({ length: 12 }, (_, i) => `Compiling crate_pkg_${i} v0.1.${i}`),
      "error[E0425]: cannot find value `missing_sym` in this scope",
      ...Array.from({ length: 10 }, (_, i) => `Unpacking libfoo-${i} (1.0.${i})`)
    ].join("\n");
    const collapsed = collapseTerminalProgressAndRepeats(buildLog);
    expect(collapsed.repetitiveLinesCollapsed).toBeGreaterThanOrEqual(15);
    expect(collapsed.text).toContain("error[E0425]: cannot find value `missing_sym` in this scope");
    expect(collapsed.text).toContain("similar lines collapsed");
  });

  it("extracts high-salience mid-log diagnostic hunks with exact 1-based line numbers during spillCommandOutput", async () => {
    const root = makeTempDir("omega-salience-");
    const sandbox = new LocalSandbox(root);
    const lines: string[] = [];
    const alpha = "abcdefghijklmnopqrstuvwxyz";
    for (let i = 1; i <= 400; i += 1) {
      if (i === 200) {
        lines.push("AssertionError: expected 42 but got 41 at src/calc.py:88");
      } else {
        const tag = `${alpha[i % 26]}${alpha[(i * 7) % 26]}${alpha[(i * 13) % 26]}${alpha[(i * 19) % 26]}`;
        lines.push(`item_${tag} record_${i} payload_${tag}_${"q".repeat(45)}`);
      }
    }
    const full = lines.join("\n") + "\n";
    const spilled = await spillCommandOutput(sandbox, full, {
      tool: "shell",
      stream: "stdout",
      budget: 6_000,
      readToolName: "file_read",
      readLimitBytes: 1_000_000,
      salienceCompression: true
    });
    expect(spilled.savedTo).toBeDefined();
    expect(spilled.text).toContain("[Salience-extracted diagnostics from omitted middle span]");
    expect(spilled.text).toContain("L200: AssertionError: expected 42 but got 41 at src/calc.py:88");
    // Verify lossless full raw output is still saved verbatim.
    const savedRaw = readFileSync(path.join(root, spilled.savedTo!), "utf8");
    expect(savedRaw).toBe(full);
  });

  it("extractSalientDiagnosticHunks returns empty when omitted middle has no diagnostic anchors", () => {
    const plain = Array.from({ length: 100 }, (_, i) => `plain item ${i}`).join("\n");
    const res = extractSalientDiagnosticHunks(plain, 200, plain.length - 100);
    expect(res.anchorCount).toBe(0);
    expect(res.text).toBe("");
  });
});

describe("CLTH Pillar 4A: Prefix-Safe Epistemic Belief-State & Falsified-Hypothesis Ledger", () => {
  it("tracks modified files, verified facts, repeated falsified hypotheses, and A,B,A,B alternating limit cycles", () => {
    const ledger = new EpistemicLedger();
    // Modified file + verified fact
    ledger.observeTurn(0, [
      {
        call: { id: "c1", name: "file_write", arguments: { path: "app.py" } },
        result: { id: "c1", name: "file_write", ok: true, content: { written: true } },
        isError: false,
        isReadOnly: false
      },
      {
        call: { id: "c2", name: "shell", arguments: { command: "python3 -m pytest -q" } },
        result: { id: "c2", name: "shell", ok: true, content: { exitCode: 0, stdout: "2 passed" } },
        isError: false,
        isReadOnly: false
      }
    ]);
    expect(ledger.snapshot().modifiedFiles).toEqual(["app.py"]);
    expect(ledger.snapshot().verifiedFacts).toHaveLength(1);
    expect(ledger.consumePivotAdvisory()).toBeUndefined();

    // Repeat same falsified hypothesis twice -> triggers delta-debugging pivot suffix with rollback hint
    for (const turn of [1, 2]) {
      ledger.observeTurn(turn, [{
        call: { id: `e${turn}`, name: "shell", arguments: { command: "make build" } },
        result: { id: `e${turn}`, name: "shell", ok: true, content: { exitCode: 2, stderr: "undefined reference to `foo_init`" } },
        isError: true,
        isReadOnly: false
      }]);
    }
    const adv1 = ledger.consumePivotAdvisory([{ id: "cp-1", label: "verified-pass-e1" }]);
    expect(adv1?.reason).toBe("repeated_falsified_hypothesis");
    expect(adv1?.message).toContain("DELTA-DEBUGGING PIVOT");
    expect(adv1?.message).toContain("cp-1");
    expect(ledger.formatCompactionState()).toContain("[EPISTEMIC LEDGER]");
    expect(ledger.formatCompactionState()).toContain("app.py");

    // Period-2 alternating limit cycle A, B, A, B after cooldown
    const cycleLedger = new EpistemicLedger();
    const errs = [
      { cmd: "gcc main.c", err: "error: missing semicolon before token alpha" },
      { cmd: "cmake --build .", err: "fatal error: header beta not found" },
      { cmd: "gcc main.c", err: "error: missing semicolon before token alpha" },
      { cmd: "cmake --build .", err: "fatal error: header beta not found" }
    ];
    errs.forEach((e, idx) => {
      cycleLedger.observeTurn(idx + 10, [{
        call: { id: `cy${idx}`, name: "shell", arguments: { command: e.cmd } },
        result: { id: `cy${idx}`, name: "shell", ok: true, content: { exitCode: 1, stderr: e.err } },
        isError: true,
        isReadOnly: false
      }]);
      if (idx === 2) cycleLedger.consumePivotAdvisory(); // clear earlier repeat advisory
    });
    // Cooldown-free fresh cycle detection on turns 0, 1, 2, 3 with distinct families:
    const freshCycle = new EpistemicLedger();
    [
      { cmd: "tool_a run", err: "error alpha mismatch in module parser" },
      { cmd: "tool_b run", err: "error beta timeout in module linker" },
      { cmd: "tool_a run", err: "error alpha mismatch in module parser" },
      { cmd: "tool_b run", err: "error beta timeout in module linker" }
    ].forEach((e, idx) => {
      freshCycle.observeTurn(idx === 3 ? 6 : idx, [{
        call: { id: `f${idx}`, name: "shell", arguments: { command: e.cmd } },
        result: { id: `f${idx}`, name: "shell", ok: true, content: { exitCode: 1, stderr: e.err } },
        isError: true,
        isReadOnly: false
      }]);
      if (idx === 2) freshCycle.consumePivotAdvisory();
    });
    const cycleAdv = freshCycle.consumePivotAdvisory();
    expect(cycleAdv?.reason).toBe("alternating_limit_cycle");
  });
});

describe("CLTH Pillar 4B: Transactional Workspace Checkpoints & Speculative Rollback", () => {
  it("snapshots externally with zero workspace pollution, rolls back cleanly, and never touches grader paths", async () => {
    const ws = makeTempDir("omega-txn-ws-");
    const graderDir = path.join(ws, "tests-grader");
    mkdirSync(graderDir, { recursive: true });
    writeFileSync(path.join(graderDir, "secret.py"), "assert True\n");
    writeFileSync(path.join(ws, "main.txt"), "v1\n");

    const mgr = new WorkspaceTransactionManager({ workspaceRoot: ws, graderPaths: [graderDir] });
    try {
      const cp0 = mgr.save("initial");
      expect(cp0.id).toBe("cp-0");
      expect(cp0.fileCount).toBe(1); // grader file strictly excluded
      // Zero workspace pollution: only original file + graderDir exist in ws.
      expect(readdirSync(ws).sort()).toEqual(["main.txt", "tests-grader"]);

      // Mutate workspace: corrupt main.txt and add stray file.
      writeFileSync(path.join(ws, "main.txt"), "broken-v2\n");
      writeFileSync(path.join(ws, "stray.tmp"), "junk\n");

      const tool = createWorkspaceSnapshotTool(mgr);
      const listRes = await tool.execute({ op: "list" }, {} as never) as { checkpoints: unknown[] };
      expect(listRes.checkpoints).toHaveLength(1);

      const rbRes = await tool.execute({ op: "rollback", id: "cp-0" }, {} as never) as { ok: boolean; restoredFiles: number; removedFiles: number };
      expect(rbRes.ok).toBe(true);
      expect(rbRes.restoredFiles).toBe(1);
      expect(rbRes.removedFiles).toBe(1);
      expect(readFileSync(path.join(ws, "main.txt"), "utf8")).toBe("v1\n");
      expect(existsSync(path.join(ws, "stray.tmp"))).toBe(false);
      // Grader path untouched.
      expect(readFileSync(path.join(graderDir, "secret.py"), "utf8")).toBe("assert True\n");
    } finally {
      mgr.dispose();
    }
  });
});

describe("CLTH Pillar 5B: Closed-Loop PID Compute / Budget Controller", () => {
  it("paces maxOutputTokens adaptively across explore/converge/wrapup phases and breaks consecutive truncation spirals", () => {
    const t0 = 1_000_000;
    const pid = new PidBudgetController({
      baseMaxOutputTokens: 32_768,
      startedAtMs: t0,
      deadlineAtMs: t0 + 100_000
    });

    const d0 = pid.planTurn(0, t0 + 5_000);
    expect(d0.phase).toBe("explore");
    expect(d0.maxOutputTokens).toBe(32_768);
    expect(d0.advisory).toBeUndefined();

    // Single-call reasoning spike dampens to 0.75x (24,576) without starving tool emission.
    pid.observeTurn({ turn: 1, outputTokens: 30_000, reasoningTokens: 29_000, hadError: true, madeProgress: false });
    const dSpike = pid.planTurn(2, t0 + 10_000);
    expect(dSpike.maxOutputTokens).toBe(24_576);

    // Entering convergence phase emits one suffix advisory and steps down to 0.875x (28,672).
    pid.observeTurn({ turn: 2, outputTokens: 2_000, reasoningTokens: 1_000, hadError: false, madeProgress: true });
    const dConv = pid.planTurn(10, t0 + 60_000);
    expect(dConv.phase).toBe("converge");
    expect(dConv.maxOutputTokens).toBe(28_672);
    expect(dConv.advisory).toContain("CONVERGENCE");
    // Second call in same phase does not re-emit advisory.
    expect(pid.planTurn(11, t0 + 62_000).advisory).toBeUndefined();

    // Entering wrap-up phase emits final wrap-up advisory and steps down to 0.75x (24,576).
    const dWrap = pid.planTurn(15, t0 + 82_000);
    expect(dWrap.phase).toBe("wrapup");
    expect(dWrap.maxOutputTokens).toBe(24_576);
    expect(dWrap.advisory).toContain("WRAP-UP");

    // Truncated turn preserves full 65,536 default headroom (anti-choke) while emitting loop-break advisory.
    const pidTrunc = new PidBudgetController({ startedAtMs: t0 });
    expect(pidTrunc.planTurn(0, t0 + 1_000).maxOutputTokens).toBe(65_536);
    pidTrunc.observeTurn({ turn: 1, outputTokens: 65_536, reasoningTokens: 65_500, hadError: true, madeProgress: false, truncated: true });
    const dTrunc1 = pidTrunc.planTurn(1, t0 + 5_000);
    expect(dTrunc1.maxOutputTokens).toBe(65_536);
    expect(dTrunc1.advisory).toContain("BREAK REASONING LOOP");
    expect(dTrunc1.advisoryKind).toBe("truncation_break");
  });

  it("CLTH v3.3: triggers adaptive failure-signature stall-recovery, incremental verification checkpoints, and complexity-adaptive PID budgets", () => {
    const t0 = 2_000_000;
    // 1. Failure-signature stall recovery on repeated normalized signature (numbers normalized away)
    const stallPid = new PidBudgetController({ startedAtMs: t0, deadlineAtMs: t0 + 600_000 });
    stallPid.observeTurn({
      turn: 1,
      outputTokens: 3_000,
      reasoningTokens: 2_000,
      hadError: true,
      madeProgress: false,
      failureSignature: "gcc: undefined reference to symbol at line 42"
    });
    expect(stallPid.planTurn(1, t0 + 5_000).advisory).toBeUndefined();
    stallPid.observeTurn({
      turn: 2,
      outputTokens: 3_200,
      reasoningTokens: 2_100,
      hadError: true,
      madeProgress: false,
      failureSignature: "gcc: undefined reference to symbol at line 99"
    });
    const dStall = stallPid.planTurn(2, t0 + 10_000);
    expect(dStall.advisoryKind).toBe("stall_recovery");
    expect(dStall.advisory).toContain("STALL RECOVERY");
    expect(stallPid.snapshot().repeatedSignatureHits).toBe(1);
    // Cooldown prevents spamming on turn 3
    stallPid.observeTurn({
      turn: 3,
      outputTokens: 2_500,
      reasoningTokens: 1_500,
      hadError: true,
      madeProgress: false,
      failureSignature: "gcc: undefined reference to symbol at line 105"
    });
    expect(stallPid.planTurn(3, t0 + 15_000).advisory).toBeUndefined();

    // 2. Incremental verification checkpoint after sustained unverified mutation streak
    const ckPid = new PidBudgetController({
      startedAtMs: t0,
      deadlineAtMs: t0 + 600_000,
      verificationCheckpointInterval: 4
    });
    for (let turn = 1; turn <= 4; turn += 1) {
      ckPid.observeTurn({
        turn,
        outputTokens: 1_800,
        reasoningTokens: 1_200,
        hadError: false,
        madeProgress: true
      });
    }
    const dCk = ckPid.planTurn(4, t0 + 20_000);
    expect(dCk.advisoryKind).toBe("incremental_checkpoint");
    expect(dCk.advisory).toContain("INCREMENTAL CHECKPOINT");
    // Lean complexity tier keeps smooth trivial tasks crisp at 0.875x (57,344 of 65,536 default)
    expect(dCk.pidTelemetry?.complexityTier).toBe("lean");
    expect(dCk.maxOutputTokens).toBe(57_344);

    // Explicit verified checkpoint resets counter & records verified checkpoint
    ckPid.recordVerificationCheckpoint(5, true);
    expect(ckPid.snapshot().verifiedCheckpoints).toBe(1);
    expect(ckPid.planTurn(5, t0 + 25_000).advisory).toBeUndefined();

    // 3. Hard/deep trajectory retains full 65,536 default headroom during explore phase
    const deepPid = new PidBudgetController({ startedAtMs: t0, deadlineAtMs: t0 + 600_000 });
    deepPid.observeTurn({ turn: 1, outputTokens: 18_000, reasoningTokens: 15_000, hadError: false, madeProgress: true });
    deepPid.observeTurn({ turn: 2, outputTokens: 16_000, reasoningTokens: 13_000, hadError: false, madeProgress: true });
    const dDeep = deepPid.planTurn(2, t0 + 30_000);
    expect(dDeep.pidTelemetry?.complexityTier).toBe("deep");
    expect(dDeep.maxOutputTokens).toBe(65_536);

    // 4. Default headless constructor emits one-shot Turn-0 autonomous execution pacing
    const headlessPid = new PidBudgetController();
    const dAuto0 = headlessPid.planTurn(0);
    expect(dAuto0.advisoryKind).toBe("autonomous_execution");
    expect(dAuto0.advisory).toContain("CLTH v3.4 AUTONOMOUS EXECUTION");
    expect(dAuto0.advisory).toContain("never pause waiting for user confirmation");
    expect(headlessPid.planTurn(1).advisory).toBeUndefined();
  });

  it("CLTH v3.4.1: honors OMEGA_MAX_OUTPUT_TOKENS (128K / off) and autonomous pacing env overrides without premature 9m wrap-up", () => {
    const t0 = 5_000_000;
    // 1. OMEGA_MAX_OUTPUT_TOKENS=128000 scales baseCap=128,000 and minCap=96,000 cleanly
    const opts128k = resolvePidBudgetControllerOptionsFromEnv(
      {
        OMEGA_MAX_OUTPUT_TOKENS: "128000",
        OMEGA_AUTONOMOUS_CONVERGENCE_MS: "7200000",
        OMEGA_AUTONOMOUS_WRAPUP_MS: "10800000",
        OMEGA_AUTONOMOUS_CONVERGENCE_TURNS: "120",
        OMEGA_AUTONOMOUS_WRAPUP_TURNS: "180"
      },
      { startedAtMs: t0 }
    );
    const pid128k = new PidBudgetController(opts128k);
    expect(pid128k.planTurn(0, t0 + 1_000).maxOutputTokens).toBe(128_000);
    // At t=+559s (9.3m) and turn 12, stays in explore with full 128,000 headroom (no premature 9m wrap-up!)
    const d10m = pid128k.planTurn(12, t0 + 559_000);
    expect(d10m.phase).toBe("explore");
    expect(d10m.maxOutputTokens).toBe(128_000);
    expect(d10m.advisory).toBeUndefined();
    // At wrap-up horizon, paces gently to 0.75x = 96,000 (never hard-clamped to 24,576)
    const dWrap128k = pid128k.planTurn(185, t0 + 11_000_000);
    expect(dWrap128k.phase).toBe("wrapup");
    expect(dWrap128k.maxOutputTokens).toBe(96_000);
    expect(dWrap128k.advisoryKind).toBe("wrapup");

    // 2. OMEGA_MAX_OUTPUT_TOKENS=off disables synthetic PID output token clamping completely
    const optsOff = resolvePidBudgetControllerOptionsFromEnv({ OMEGA_MAX_OUTPUT_TOKENS: "off" }, { startedAtMs: t0 });
    const pidOff = new PidBudgetController(optsOff);
    expect(pidOff.planTurn(0, t0 + 1_000).maxOutputTokens).toBeUndefined();
    expect(pidOff.planTurn(100, t0 + 3_000_000).maxOutputTokens).toBeUndefined();

    // 3. Default autonomous horizon does not wrap up productive runs at 9 min (540s)
    const pidDefault = new PidBudgetController({ startedAtMs: t0 });
    const d9m = pidDefault.planTurn(10, t0 + 559_000);
    expect(d9m.phase).toBe("explore");
    expect(d9m.maxOutputTokens).toBe(65_536);
  });

  it("CLTH v3.4.2: gates Turn-0 autonomous tool advisory on full-access, includes detached setsid service hygiene, and nudges unverified mid-horizon runs once", () => {
    const t0 = 9_000_000;
    // 1. Non-full-access one-shot (e.g. restricted route preflight) suppresses Turn-0 pre-approved tool advisory
    const restricted = new PidBudgetController(
      resolvePidBudgetControllerOptionsFromEnv({}, { startedAtMs: t0, autonomousExecutionAdvisory: false })
    );
    expect(restricted.planTurn(0, t0 + 100).advisory).toBeUndefined();

    // 2. Full-access headless Turn-0 & pre-STOP final verification enforce detached setsid service survival & clean deliverables
    const fullAccess = new PidBudgetController({ startedAtMs: t0, autonomousExecutionAdvisory: true });
    const d0 = fullAccess.planTurn(0, t0 + 100);
    expect(d0.advisoryKind).toBe("autonomous_execution");
    expect(d0.advisory).toContain("setsid");
    expect(d0.advisory).toContain("untouched unrelated files");
    fullAccess.observeTurn({ turn: 1, outputTokens: 1_200, hadError: false, madeProgress: true, mutatedWorkspace: true });
    const finalPrompt = fullAccess.consumeFinalVerificationPrompt(2);
    expect(finalPrompt).toContain("setsid");
    expect(finalPrompt).toContain("unrelated workspace files");

    // 3. Mid-horizon 10m unverified-progress checkpoint nudges once only when verifiedCheckpoints === 0 && turnsObserved >= 8
    const earlyPid = new PidBudgetController({
      startedAtMs: t0,
      verificationCheckpointInterval: 99,
      autonomousExecutionAdvisory: false
    });
    for (let i = 1; i <= 8; i += 1) {
      earlyPid.observeTurn({ turn: i, outputTokens: 1_500, hadError: false, madeProgress: true, mutatedWorkspace: true });
    }
    const d10m = earlyPid.planTurn(8, t0 + 605_000);
    expect(d10m.phase).toBe("explore");
    expect(d10m.advisoryKind).toBe("incremental_checkpoint");
    expect(d10m.advisory).toContain("no passing verification checkpoint yet");
    // Fires at most once
    expect(earlyPid.planTurn(9, t0 + 660_000).advisory).toBeUndefined();

    // 4. Suppressed when OMEGA_EARLY_UNVERIFIED_CHECKPOINT_MS=off or when a checkpoint already passed
    const earlyOff = new PidBudgetController(
      resolvePidBudgetControllerOptionsFromEnv({ OMEGA_EARLY_UNVERIFIED_CHECKPOINT_MS: "off" }, {
        startedAtMs: t0,
        verificationCheckpointInterval: 99,
        autonomousExecutionAdvisory: false
      })
    );
    for (let i = 1; i <= 8; i += 1) {
      earlyOff.observeTurn({ turn: i, outputTokens: 1_500, hadError: false, madeProgress: true, mutatedWorkspace: true });
    }
    expect(earlyOff.planTurn(8, t0 + 605_000).advisory).toBeUndefined();
  });

  it("detects non-error read-only inspection spins and identical stalled command repeats in EpistemicLedger", () => {
    const ledger = new EpistemicLedger();
    for (let t = 1; t <= 3; t += 1) {
      ledger.observeTurn(t, [{
        call: { id: `r-${t}`, name: "file_read", arguments: { path: "main.py" } },
        result: { id: `r-${t}`, name: "file_read", ok: true, content: "print('hi')" },
        isError: false,
        isReadOnly: true
      }]);
    }
    const stalled = ledger.consumePivotAdvisory();
    expect(stalled?.reason).toBe("repeated_stalled_command");
    expect(stalled?.message).toContain("STALLED LOOP");

    const ledgerSpin = new EpistemicLedger();
    for (let t = 1; t <= 6; t += 1) {
      ledgerSpin.observeTurn(t, [{
        call: { id: `ro-${t}`, name: "file_read", arguments: { path: `file_${t}.py` } },
        result: { id: `ro-${t}`, name: "file_read", ok: true, content: "ok" },
        isError: false,
        isReadOnly: true
      }]);
    }
    const spin = ledgerSpin.consumePivotAdvisory();
    expect(spin?.reason).toBe("read_only_inspection_spin");
    expect(spin?.message).toContain("ACTION PIVOT");
  });
});

describe("CLTH Pillar 3: Clean-Context Executable Contract Verifier (Contract-Verify-Refine)", () => {
  it("blocks grader path references and parses structured PASS/FAIL verdicts", () => {
    expect(touchesGraderPath("pytest /tests/test_outputs.py", ["/tests"])).toBe(true);
    expect(touchesGraderPath("cat /tests/grader.py", ["/tests"])).toBe(true);
    expect(touchesGraderPath("pytest tests/unit.py", ["/tests"])).toBe(false);

    const fail = parseContractVerificationVerdict(
      "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: output.txt missing newline | COMMAND: wc -l output.txt | EXPECTED: 1 | OBSERVED: 0"
    );
    expect(fail.verdict).toBe("fail");
    expect(fail.counterexamples).toHaveLength(1);
    expect(buildContractRepairPrompt(fail as never, "cp-pre-repair-1")).toContain("cp-pre-repair-1");

    expect(parseContractVerificationVerdict("CONTRACT_VERDICT: PASS\nVERIFIED: all checks ok").verdict).toBe("pass");
    // FAIL without any concrete counterexample abstains rather than nagging blindly.
    expect(parseContractVerificationVerdict("CONTRACT_VERDICT: FAIL\nLooks sketchy.").verdict).toBe("abstain");
  });

  it("runs clean-context probe commands and drives one repair cycle inside OmegaRuntime.run", async () => {
    const ws = makeTempDir("omega-contract-rt-");
    const sandbox = new LocalSandbox(ws);
    let solverTurn = 0;
    let verifierStep = 0;

    const solverProvider: ModelProvider = {
      id: "solver-stub",
      supports: ["text"],
      async generate(req: ModelRequest) {
        solverTurn += 1;
        if (solverTurn === 1) {
          // Turn 1: writes buggy file missing required token "READY"
          return {
            content: "",
            toolCalls: [{ id: "w1", name: "write_deliverable", arguments: { text: "DRAFT" } }],
            usage: { inputTokens: 100, outputTokens: 20 }
          };
        }
        if (solverTurn === 2) {
          // Turn 2: prematurely claims done!
          return { content: "Done writing result.txt.", usage: { inputTokens: 150, outputTokens: 10 } };
        }
        if (solverTurn === 3) {
          // Turn 3 (after verifier counterexample): fixes file to contain "READY"
          const lastMsg = String(req.messages[req.messages.length - 1]?.content ?? "");
          expect(lastMsg).toContain("CONTRACT VERIFICATION FAILED");
          expect(lastMsg).toContain("expected READY");
          return {
            content: "",
            toolCalls: [{ id: "w2", name: "write_deliverable", arguments: { text: "READY" } }],
            usage: { inputTokens: 200, outputTokens: 20 }
          };
        }
        return { content: "Fixed and verified result.txt contains READY.", usage: { inputTokens: 220, outputTokens: 15 } };
      }
    };

    const verifierProvider: ModelProvider = {
      id: "verifier-stub",
      supports: ["text"],
      async generate(req: ModelRequest) {
        verifierStep += 1;
        // Zero-Observer-Effect RO-CVR invariant: default contract verifier exposes ONLY pure read-only tools.
        if (req.tools.length > 0) {
          expect(req.tools.map((t) => t.name).sort()).toEqual(["verify_list_dir", "verify_read_file"]);
        }
        // Clean context check: verifier never sees solver's internal turns; only system + user spec + its own probes.
        if (verifierStep === 1 || verifierStep === 3) {
          return {
            content: "",
            toolCalls: [{ id: `vp-${verifierStep}`, name: "verify_read_file", arguments: { path: "result.txt" } }]
          };
        }
        const toolMsg = String(req.messages[req.messages.length - 1]?.content ?? "");
        if (toolMsg.includes("READY")) {
          return { content: "CONTRACT_VERDICT: PASS\nVERIFIED: result.txt contains READY" };
        }
        return {
          content: "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: result.txt content mismatch | COMMAND: cat result.txt | EXPECTED: expected READY | OBSERVED: DRAFT"
        };
      }
    };

    const writeDeliverable = defineTool({
      name: "write_deliverable",
      mutating: true,
      description: "Write result.txt",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      async execute(input, ctx) {
        await ctx.sandbox.writeFile("result.txt", String(input.text));
        return { ok: true };
      }
    });

    const trace = new InMemoryTraceSink();
    const ledger = new EpistemicLedger();
    const pid = new PidBudgetController();
    const txns = new WorkspaceTransactionManager({ workspaceRoot: ws });
    try {
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(solverProvider),
        tools: new ToolRegistry().register(writeDeliverable),
        sandboxFactory: () => sandbox,
        trace
      });

      const out = await runtime.run(
        { id: "solver", name: "Solver", instructions: "Solve.", model: "solver-stub", tools: ["write_deliverable"] },
        { input: "Write READY to result.txt." },
        {
          epistemicLedger: ledger,
          pidBudgetController: pid,
          workspaceTransactions: txns,
          contractVerifier: {
            provider: verifierProvider,
            workspaceRoot: ws,
            maxRepairCycles: 2,
            maxTurns: 4,
            timeoutMs: 15_000
          }
        }
      );

      expect(out.content).toContain("READY");
      expect(readFileSync(path.join(ws, "result.txt"), "utf8")).toBe("READY");
      const verifyEvents = trace.events.filter((e) => e.kind === "model.contract_verify.completed");
      expect(verifyEvents).toHaveLength(2);
      expect(verifyEvents[0]?.data).toMatchObject({ verdict: "fail", counterexamplesCount: 1 });
      expect(verifyEvents[1]?.data).toMatchObject({ verdict: "pass", counterexamplesCount: 0 });
      // Pre-repair checkpoint was automatically captured before repair.
      expect(txns.list().some((c) => c.label === "pre-repair-1")).toBe(true);
    } finally {
      txns.dispose();
    }
  });

  it("fails open cleanly if verifier provider errors", async () => {
    const ws = makeTempDir("omega-contract-failopen-");
    const sandbox = new LocalSandbox(ws);
    const brokenProvider: ModelProvider = {
      id: "broken",
      supports: ["text"],
      async generate() { throw new Error("network down"); }
    };
    const outcome = await runExecutableContractVerification({
      specification: "Create foo.txt",
      claimedSummary: "Created foo.txt",
      provider: brokenProvider,
      sandbox,
      workspaceRoot: ws
    });
    expect(outcome.verdict).toBe("abstain");
    expect(outcome.abstainReason).toBe("provider_error");
  });

  it("preserves tool access on post-tool output-limit truncation (finish_reason=length) instead of forcing no-tool termination", async () => {
    const ws = makeTempDir("omega-trunc-recover-");
    const sandbox = new LocalSandbox(ws);
    let step = 0;
    const seenToolChoices: Array<unknown> = [];
    const probeTool = defineTool({
      name: "write_ok",
      description: "Write ok file",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
      async execute(args) {
        writeFileSync(path.join(ws, "out.txt"), String((args as { text: string }).text));
        return { ok: true };
      }
    });
    const provider: ModelProvider = {
      id: "trunc-stub",
      supports: ["text", "tools"],
      async generate(req) {
        step += 1;
        seenToolChoices.push(req.toolChoice);
        if (step === 1) {
          return {
            content: "",
            toolCalls: [{ id: "tc-1", name: "write_ok", arguments: { text: "step1" } }]
          };
        }
        if (step === 2) {
          // Simulate hitting max_tokens mid-reasoning (thinkingOnly + finish_reason: "length").
          return {
            content: "",
            metadata: { thinkingOnly: true },
            raw: { choices: [{ finish_reason: "length" }] }
          };
        }
        if (step === 3) {
          // Recovery turn MUST keep tools available (toolChoice !== "none") so agent can finish editing!
          return {
            content: "",
            toolCalls: [{ id: "tc-2", name: "write_ok", arguments: { text: "step3-recovered" } }]
          };
        }
        return { content: "Recovered cleanly and wrote step3-recovered." };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(probeTool),
      sandboxFactory: () => sandbox
    });
    const out = await runtime.run(
      { id: "solver", name: "Solver", instructions: "Solve.", model: "trunc-stub", tools: ["write_ok"] },
      { input: "Write step3-recovered to out.txt" }
    );
    expect(out.content).toContain("step3-recovered");
    expect(readFileSync(path.join(ws, "out.txt"), "utf8")).toBe("step3-recovered");
    expect(seenToolChoices[2]).not.toBe("none");
  });
});

describe("CLTH v3.4: Headless Autonomous Tool Policy, Parallel Mutations & Final Verification Before STOP", () => {
  it("omits interactive confirmation/planning tools in headless mode while preserving tool order and distinguishing substantive verification commands", () => {
    expect(isHeadlessConfirmationTool("omega_plan_action")).toBe(true);
    expect(isHeadlessConfirmationTool("ask_user")).toBe(true);
    expect(isHeadlessConfirmationTool("request_confirmation")).toBe(true);
    expect(isHeadlessConfirmationTool("shell")).toBe(false);

    const schemas = [
      { name: "shell" },
      { name: "file_read" },
      { name: "ask_user" },
      { name: "edit_file" },
      { name: "omega_plan_action" }
    ];
    expect(filterHeadlessAutonomousTools(schemas, { enabled: true }).map((t) => t.name)).toEqual([
      "shell",
      "file_read",
      "edit_file"
    ]);
    expect(filterHeadlessAutonomousTools(schemas, { enabled: false }).map((t) => t.name)).toEqual([
      "shell",
      "file_read",
      "ask_user",
      "edit_file",
      "omega_plan_action"
    ]);
    expect(shouldDeferParallelMutations({ completionAuditActive: true, headlessAutonomous: false })).toBe(true);
    expect(shouldDeferParallelMutations({ completionAuditActive: true, headlessAutonomous: true })).toBe(false);

    // Substantive verification detector separates real execution/test commands from passive inspection.
    expect(isSubstantiveVerificationCommand("ls -la")).toBe(false);
    expect(isSubstantiveVerificationCommand("cat README.md")).toBe(false);
    expect(isSubstantiveVerificationCommand("git status")).toBe(false);
    expect(isSubstantiveVerificationCommand("cat <<EOF > out.txt\nhello\nEOF")).toBe(false);
    expect(isSubstantiveVerificationCommand("pytest -q tests/")).toBe(true);
    expect(isSubstantiveVerificationCommand("cd build && make && ./run_check")).toBe(true);
    expect(isSubstantiveVerificationCommand("python3 verify.py")).toBe(true);

    const extracted = extractTurnTelemetryForPid([
      {
        call: { id: "c1", name: "file_write", arguments: { path: "app.py" } },
        result: { id: "c1", name: "file_write", ok: true, content: { ok: true } },
        isError: false,
        isReadOnly: false
      },
      {
        call: { id: "c2", name: "shell", arguments: { command: "pytest -q" } },
        result: { id: "c2", name: "shell", ok: true, content: { exitCode: 0, stdout: "3 passed" } },
        isError: false,
        isReadOnly: false
      }
    ]);
    expect(extracted.verifiedCheckpoint).toBe(true);
    expect(extracted.mutatedWorkspace).toBe(true);
  });

  it("closes Empirical Law 4 inside OmegaRuntime.run: strips omega_plan_action & ask_user, allows parallel mutations, feeds failure signatures to PID, and enforces bounded final verification", async () => {
    const ws = makeTempDir("omega-clth34-");
    const sandbox = new LocalSandbox(ws);
    const seenToolNamesPerTurn: string[][] = [];
    const seenSystemAdvisories: string[] = [];
    const seenFinalVerifyPrompts: string[] = [];
    let step = 0;

    const writeFileTool = defineTool({
      name: "file_write",
      mutating: true,
      description: "Write a file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"]
      },
      async execute(args) {
        const p = String((args as { path: string }).path);
        const c = String((args as { content: string }).content);
        writeFileSync(path.join(ws, p), c);
        return { ok: true, path: p };
      }
    });

    const shellTool = defineTool({
      name: "shell",
      mutating: true,
      description: "Run shell command",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"]
      },
      async execute(args) {
        const cmd = String((args as { command: string }).command);
        if (cmd.includes("fail_cmd")) {
          return { exitCode: 1, stderr: "gcc: undefined reference to symbol_foo at line 42" };
        }
        return { exitCode: 0, stdout: "ALL_CHECKS_PASSED" };
      }
    });

    const askUserTool = defineTool({
      name: "ask_user",
      description: "Ask human user for confirmation",
      inputSchema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
      async execute() {
        return { answer: "never" };
      }
    });

    const provider: ModelProvider = {
      id: "clth34-stub",
      supports: ["text", "tools"],
      async generate(req) {
        step += 1;
        seenToolNamesPerTurn.push(req.tools.map((t) => t.name));
        for (const m of req.messages) {
          const text = typeof m.content === "string" ? m.content : "";
          if (m.role === "system" && text.includes("STALL RECOVERY")) seenSystemAdvisories.push(text);
          if (m.role === "user" && text.includes("CLTH v3.4 FINAL VERIFICATION")) seenFinalVerifyPrompts.push(text);
        }
        if (step === 1) {
          // Emit TWO parallel mutating file writes in a single assistant turn (must NOT be deferred!)
          return {
            content: "",
            toolCalls: [
              { id: "w1", name: "file_write", arguments: { path: "a.txt", content: "alpha" } },
              { id: "w2", name: "file_write", arguments: { path: "b.txt", content: "beta" } }
            ],
            usage: { inputTokens: 100, outputTokens: 30 }
          };
        }
        if (step === 2 || step === 3) {
          // Trigger identical failing command twice so runtime passes failureSignature -> PidBudgetController
          return {
            content: "",
            toolCalls: [{ id: `f-${step}`, name: "shell", arguments: { command: "fail_cmd build" } }],
            usage: { inputTokens: 120, outputTokens: 25 }
          };
        }
        if (step === 4) {
          // Attempt to STOP prematurely with unverified mutations -> must trigger ONE bounded final verification check
          return { content: "All done!", usage: { inputTokens: 140, outputTokens: 10 } };
        }
        if (step === 5) {
          // Execute real verification check after final verification prompt
          return {
            content: "",
            toolCalls: [{ id: "v1", name: "shell", arguments: { command: "pytest -q" } }],
            usage: { inputTokens: 160, outputTokens: 20 }
          };
        }
        return { content: "Verified end-to-end: a.txt and b.txt pass pytest.", usage: { inputTokens: 180, outputTokens: 15 } };
      }
    };

    const trace = new InMemoryTraceSink();
    const pid = new PidBudgetController();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(writeFileTool).register(shellTool).register(askUserTool),
      sandboxFactory: () => sandbox,
      trace
    });

    const out = await runtime.run(
      {
        id: "solver",
        name: "Solver",
        instructions: "Solve.",
        model: "clth34-stub",
        tools: ["file_write", "shell", "ask_user"]
      },
      { input: "Write a.txt and b.txt and verify them." },
      {
        completionAudit: true,
        pidBudgetController: pid
      }
    );

    // 1. Empirical Law 4 completely closed: NEITHER omega_plan_action NOR ask_user ever appeared in tool schemas!
    for (const names of seenToolNamesPerTurn) {
      expect(names).not.toContain("omega_plan_action");
      expect(names).not.toContain("ask_user");
      expect(names).toEqual(["file_write", "shell"]);
    }
    // 2. Parallel mutating writes BOTH ran cleanly (no interactive one-action deferral!)
    expect(readFileSync(path.join(ws, "a.txt"), "utf8")).toBe("alpha");
    expect(readFileSync(path.join(ws, "b.txt"), "utf8")).toBe("beta");
    // 3. Failure signatures reached PidBudgetController at runtime and fired STALL RECOVERY
    expect(seenSystemAdvisories.length).toBeGreaterThanOrEqual(1);
    expect(pid.snapshot().repeatedSignatureHits).toBeGreaterThanOrEqual(1);
    // 4. Bounded pre-STOP final verification fired exactly ONCE and did not loop infinitely
    expect(seenFinalVerifyPrompts.length).toBeGreaterThanOrEqual(1);
    expect(pid.snapshot().finalVerificationChecksSent).toBe(1);
    expect(pid.snapshot().mutatedSinceLastVerification).toBe(false);
    expect(out.content).toContain("Verified end-to-end");
  });

  it("sends the pacing cap only to a route that takes an output cap, and never drops a cap the caller set", async () => {
    const sentCap = async (honorsMaxOutputTokens: boolean | undefined, callerCap?: number): Promise<number | undefined> => {
      let sent: ModelRequest | undefined;
      const provider: ModelProvider = {
        id: "paced",
        modalities: ["text"],
        ...(honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens } : {}),
        async generate(request) {
          sent = request;
          return { content: "done" };
        }
      };
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace: new InMemoryTraceSink() });
      await runtime.run(
        { id: "solver", name: "Solver", instructions: "Solve.", model: "paced" },
        { input: "hi" },
        {
          pidBudgetController: new PidBudgetController({ headlessAutonomous: true }),
          ...(callerCap !== undefined ? { modelSettings: { maxOutputTokens: callerCap } } : {})
        }
      );
      expect(sent).toBeDefined();
      return sent?.maxOutputTokens;
    };
    expect(await sentCap(false)).toBeUndefined();
    expect(await sentCap(false, 900)).toBe(900);
    expect(await sentCap(true)).toBe(65_536);
    expect(await sentCap(undefined)).toBe(65_536);
  });

  it("skips final verification nudge when agent already ran a passing substantive verification command after its final edit", async () => {
    const ws = makeTempDir("omega-clth34-already-verified-");
    const sandbox = new LocalSandbox(ws);
    let step = 0;
    const writeFileTool = defineTool({
      name: "file_write",
      mutating: true,
      description: "Write file",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      async execute(args) {
        writeFileSync(path.join(ws, String((args as { path: string }).path)), "ok");
        return { ok: true };
      }
    });
    const shellTool = defineTool({
      name: "shell",
      mutating: true,
      description: "Run shell",
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      async execute() {
        return { exitCode: 0, stdout: "ok" };
      }
    });
    const provider: ModelProvider = {
      id: "clth34-verified",
      supports: ["text", "tools"],
      async generate() {
        step += 1;
        if (step === 1) {
          return { content: "", toolCalls: [{ id: "w1", name: "file_write", arguments: { path: "out.txt" } }] };
        }
        if (step === 2) {
          return { content: "", toolCalls: [{ id: "v1", name: "shell", arguments: { command: "python3 -m unittest" } }] };
        }
        return { content: "Already verified." };
      }
    };
    const pid = new PidBudgetController();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(writeFileTool).register(shellTool),
      sandboxFactory: () => sandbox
    });
    const out = await runtime.run(
      { id: "solver", name: "Solver", instructions: "Solve.", model: "clth34-verified", tools: ["file_write", "shell"] },
      { input: "Create out.txt and verify." },
      { completionAudit: true, pidBudgetController: pid }
    );
    expect(out.content).toBe("Already verified.");
    expect(step).toBe(3);
    expect(pid.snapshot().finalVerificationChecksSent).toBe(0);
    expect(pid.snapshot().verifiedCheckpoints).toBe(1);
    expect(pid.snapshot().mutatedSinceLastVerification).toBe(false);
  });

  it("keeps verified checkpoint clean across passive inspection shell commands, honors OMEGA_WALL_BUDGET_MS, and detects timedOut shell errors", () => {
    const cleanInspection = extractTurnTelemetryForPid([
      {
        call: { id: "c3", name: "shell", arguments: { command: "ls -la && git status" } },
        result: { id: "c3", name: "shell", ok: true, content: { exitCode: 0, stdout: "clean" } },
        isError: false,
        isReadOnly: false
      }
    ]);
    expect(cleanInspection.mutatedWorkspace).toBe(false);

    expect(toolResultLooksLikeError({ id: "t1", name: "shell", ok: true, content: { exitCode: 0, timedOut: true, stdout: "" } })).toBe(true);

    const t0 = 1_700_000_000_000;
    const pidBudget = new PidBudgetController(
      resolvePidBudgetControllerOptionsFromEnv({ OMEGA_WALL_BUDGET_MS: "600000" }, { startedAtMs: t0 })
    );
    expect(pidBudget.isHeadlessAutonomousMode()).toBe(true);
    expect(pidBudget.hasSufficientDeadlineForFinalVerification(t0 + 400_000)).toBe(true);
    expect(pidBudget.hasSufficientDeadlineForFinalVerification(t0 + 550_000)).toBe(false);
  });

  it("contractVerifier rolls back regressive repair cycles via workspaceTransactions and enforces deadline", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "omega-cv-rb-"));
    try {
      const target = path.join(tmpDir, "app.txt");
      writeFileSync(target, "v1-before-repair");
      const tx = new WorkspaceTransactionManager({ workspaceRoot: tmpDir });
      let solverTurn = 0;
      let verifierCall = 0;
      const trace = new InMemoryTraceSink();
      const provider: ModelProvider = {
        id: "test-gateway",
        supports: ["text"],
        async generate(req) {
          if (req.agent.id === "omega-contract-verifier") {
            verifierCall += 1;
            if (verifierCall === 1) {
              return {
                content: "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: one requirement missing"
              };
            }
            return {
              content: "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: req 1 broke\nCOUNTEREXAMPLE: req 2 broke\nCOUNTEREXAMPLE: req 3 broke"
            };
          }
          solverTurn += 1;
          if (solverTurn === 1) {
            return {
              content: "",
              toolCalls: [{ id: "w1", name: "mutate", arguments: { content: "v1-better" } }]
            };
          }
          if (solverTurn === 2) {
            return { content: "Initial implementation complete." };
          }
          if (solverTurn === 3) {
            return {
              content: "",
              toolCalls: [{ id: "w2", name: "mutate", arguments: { content: "v2-regressed" } }]
            };
          }
          return { content: "Attempted repair." };
        }
      };
      const mutateTool = defineTool({
        name: "mutate",
        description: "write file",
        inputSchema: { type: "object" as const, properties: { content: { type: "string" } }, required: ["content"] },
        async execute(args: { content: string }) {
          writeFileSync(target, args.content);
          return { ok: true, path: target };
        }
      });
      const registry = new ToolRegistry();
      registry.register(mutateTool);
      const providers = new ProviderRegistry();
      providers.register(provider);
      const runtime = new OmegaRuntime({ providers, tools: registry, maxTurns: 12, trace, preFinishCheck: false });
      const agent = { id: "solver", name: "Solver", instructions: "Solve.", model: "test-gateway", tools: ["mutate"], sandbox: { mode: "none" as const } };
      await runtime.run(agent, { input: "Build app.txt" }, {
        sandbox: new LocalSandbox({ workspaceRoot: tmpDir }),
        workspaceTransactions: tx,
        contractVerifier: {
          provider,
          workspaceRoot: tmpDir,
          allowShellProbes: false,
          maxRepairCycles: 2,
          maxTurns: 2,
          timeoutMs: 30_000
        }
      });
      // Cycle 2 regressed from 1 -> 3 counterexamples, so v1-better was restored automatically.
      expect(readFileSync(target, "utf8")).toBe("v1-better");
      const cvEvents = trace.events.filter((e) => e.kind === "model.contract_verify.completed");
      expect(cvEvents.length).toBe(2);
      expect(cvEvents[1]?.data?.["rolledBackCheckpointId"]).toBeDefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runExecutableContractVerification preserves provider turn metadata and toolCall reasoning replay across multi-turn probes", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "omega-cv-meta-"));
    try {
      writeFileSync(path.join(tmpDir, "out.txt"), "hello\n");
      const seenRequests: ModelRequest[] = [];
      let turn = 0;
      const provider: ModelProvider = {
        id: "test-gateway",
        supports: ["text"],
        async generate(req) {
          seenRequests.push({ ...req, messages: [...req.messages] });
          turn += 1;
          if (turn === 1) {
            return {
              content: "",
              metadata: { omegaProviderTurn: { anthropic: { container: "cntr_1" } } },
              toolCalls: [
                {
                  id: "p1",
                  name: "verify_read_file",
                  arguments: { path: "out.txt" },
                  providerMetadata: { chatCompletions: { reasoningContent: "check out.txt first" } }
                }
              ]
            };
          }
          return {
            content: "CONTRACT_VERDICT: PASS\nVERIFIED: out.txt matches hello"
          };
        }
      };
      const outcome = await runExecutableContractVerification({
        specification: "Write out.txt with hello.",
        claimedSummary: "Done.",
        provider,
        sandbox: new LocalSandbox({ workspaceRoot: tmpDir }),
        workspaceRoot: tmpDir,
        allowShellProbes: false,
        maxTurns: 3,
        timeoutMs: 10_000
      });
      expect(outcome.verdict).toBe("pass");
      expect(seenRequests.length).toBe(2);
      const assistantReplay = seenRequests[1]!.messages.find((m) => m.role === "assistant");
      expect((assistantReplay?.metadata as Record<string, unknown> | undefined)?.["omegaProviderTurn"]).toEqual({
        anthropic: { container: "cntr_1" }
      });
      expect(
        (assistantReplay?.toolCalls?.[0]?.providerMetadata as Record<string, unknown> | undefined)?.["chatCompletions"]
      ).toEqual({ reasoningContent: "check out.txt first" });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runExecutableContractVerification falls back to a tools=[] synthesis pass instead of dropping probes when last turn emits a toolCall", async () => {
    const tmpDir = makeTempDir("omega-cv-synth-");
    writeFileSync(path.join(tmpDir, "out.txt"), "bad\n");
    const seenToolsLen: number[] = [];
    let call = 0;
    const provider: ModelProvider = {
      id: "test-gateway",
      supports: ["text"],
      async generate(req) {
        seenToolsLen.push(req.tools.length);
        call += 1;
        if (call === 1) {
          return { content: "", toolCalls: [{ id: "p1", name: "verify_read_file", arguments: { path: "out.txt" } }] };
        }
        if (call === 2) {
          return { content: "", toolCalls: [{ id: "p2", name: "verify_read_file", arguments: { path: "out.txt" } }] };
        }
        return {
          content: "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: out.txt content | COMMAND: cat out.txt | EXPECTED: good | OBSERVED: bad"
        };
      }
    };
    const outcome = await runExecutableContractVerification({
      specification: "Write good to out.txt.",
      claimedSummary: "Done.",
      provider,
      sandbox: new LocalSandbox(tmpDir),
      workspaceRoot: tmpDir,
      allowShellProbes: false,
      maxTurns: 2,
      timeoutMs: 10_000
    });
    expect(outcome.verdict).toBe("fail");
    expect(outcome.counterexamples).toHaveLength(1);
    expect(seenToolsLen[0]).toBeGreaterThan(0);
    expect(seenToolsLen[1]).toBe(seenToolsLen[0]);
    expect(seenToolsLen[2]).toBe(0);
  });

  it("refuses zero-probe blind PASS when allowShellProbes=true until at least one verify_shell check executes", async () => {
    const ws = makeTempDir("omega-cv-probe-guard-");
    const sandbox = new LocalSandbox(ws);
    let call = 0;
    const provider: ModelProvider = {
      id: "probe-guard-stub",
      supports: ["text"],
      async generate(req) {
        call += 1;
        expect(req.agent.id).toBe("omega-contract-verifier");
        if (call === 1) {
          return { content: "CONTRACT_VERDICT: PASS\nVERIFIED: looks fine" };
        }
        if (call === 2) {
          return { content: "", toolCalls: [{ id: "p1", name: "verify_shell", arguments: { command: "echo verified" } }] };
        }
        return { content: "CONTRACT_VERDICT: PASS\nVERIFIED: command verified output" };
      }
    };
    const outcome = await runExecutableContractVerification({
      specification: "Produce verified output.",
      claimedSummary: "Done.",
      provider,
      sandbox,
      workspaceRoot: ws,
      allowShellProbes: true,
      maxTurns: 4,
      timeoutMs: 10_000
    });
    expect(outcome.verdict).toBe("pass");
    expect(outcome.probeCalls).toBe(1);
    expect(outcome.modelCalls).toBe(3);
  });


  it("routes verify_shell through approveTool on OmegaRuntime and declines unapproved probes before sandbox.run", async () => {
    const ws = makeTempDir("omega-cv-approval-");
    let ranCommands: string[] = [];
    const baseSandbox = new LocalSandbox(ws);
    const sandbox: LocalSandbox = Object.assign(Object.create(Object.getPrototypeOf(baseSandbox)), baseSandbox, {
      run: async (cmd: Parameters<LocalSandbox["run"]>[0]) => {
        ranCommands.push(cmd.args?.join(" ") ?? cmd.command);
        return baseSandbox.run(cmd);
      }
    });
    const approvalCalls: string[] = [];
    const toolOutputs: string[] = [];
    let verifierTurns = 0;
    let solverCalls = 0;
    const provider: ModelProvider = {
      id: "cv-approval-stub",
      supports: ["text"],
      async generate(req) {
        if (req.agent.id === "omega-contract-verifier") {
          verifierTurns += 1;
          if (verifierTurns === 1) {
            return { content: "", toolCalls: [{ id: "vs-chmod", name: "verify_shell", arguments: { command: "chmod -R 777 ." } }] };
          }
          const tm = [...req.messages].reverse().find((m) => m.role === "tool");
          if (typeof tm?.content === "string") toolOutputs.push(tm.content);
          return { content: "CONTRACT_VERDICT: PASS\nVERIFIED: probe denied cleanly" };
        }
        solverCalls += 1;
        if (solverCalls === 1) {
          return { content: "", toolCalls: [{ id: "w1", name: "file_write", arguments: { path: "app.txt", content: "v1" } }] };
        }
        return { content: "Done." };
      }
    };
    const writeFileTool = defineTool({
      name: "file_write",
      mutating: true,
      description: "Write file",
      inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
      async execute() { return { ok: true }; }
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(writeFileTool),
      trace: new InMemoryTraceSink(),
      approveTool: async (req) => {
        const cmd = String((req.arguments as { command?: unknown }).command ?? "");
        approvalCalls.push(`${req.toolName}:${cmd}`);
        return cmd.includes("chmod") ? { approved: false, reason: "high-risk chmod declined" } : { approved: true };
      },
      maxTurns: 8
    });
    await runtime.run(
      { id: "solver", name: "Solver", instructions: "Solve.", model: "cv-approval-stub", tools: ["file_write"], sandbox: { mode: "none" as const } },
      { input: "Write app.txt." },
      {
        sandbox,
        contractVerifier: { provider, workspaceRoot: ws, allowShellProbes: true, maxTurns: 4, timeoutMs: 10_000 }
      }
    );
    expect(verifierTurns).toBe(2);
    expect(approvalCalls).toContain("shell:chmod -R 777 .");
    expect(ranCommands.some((c) => c.includes("chmod"))).toBe(false);
    expect(toolOutputs[0]).toContain("high-risk chmod declined");
  });

  it("refuses rollback on truncated workspace checkpoints (file-count and byte caps) without deleting unsnapshotted files", () => {
    // File-count cap (floor is 100 in WorkspaceTransactionManager).
    const wsFiles = mkdtempSync(path.join(tmpdir(), "omega-txn-trunc-files-"));
    try {
      for (let i = 0; i < 110; i += 1) {
        writeFileSync(path.join(wsFiles, `f${String(i).padStart(3, "0")}.txt`), `content-${i}`);
      }
      const mgr = new WorkspaceTransactionManager({ workspaceRoot: wsFiles, maxFiles: 100 });
      try {
        const summary = mgr.save("capped-files");
        expect(summary.truncated).toBe(true);
        unlinkSync(path.join(wsFiles, "f000.txt"));
        const rb = mgr.rollback(summary.id);
        expect(rb.ok).toBe(false);
        expect(rb.removedFiles).toBe(0);
        expect(rb.restoredFiles).toBe(0);
        expect(rb.error).toContain("truncated");
        for (let i = 1; i < 110; i += 1) {
          expect(existsSync(path.join(wsFiles, `f${String(i).padStart(3, "0")}.txt`))).toBe(true);
        }
      } finally {
        mgr.dispose();
      }
    } finally {
      rmSync(wsFiles, { recursive: true, force: true });
    }

    // Total-byte cap (floor is 64 KiB, per-file floor is 4 KiB).
    const wsBytes = mkdtempSync(path.join(tmpdir(), "omega-txn-trunc-bytes-"));
    try {
      const chunk = "a".repeat(8 * 1024);
      for (let i = 0; i < 12; i += 1) {
        writeFileSync(path.join(wsBytes, `b${String(i).padStart(2, "0")}.txt`), chunk);
      }
      const mgr = new WorkspaceTransactionManager({ workspaceRoot: wsBytes, maxTotalBytes: 64 * 1024, maxFileBytes: 16 * 1024 });
      try {
        const summary = mgr.save("capped-bytes");
        expect(summary.truncated).toBe(true);
        writeFileSync(path.join(wsBytes, "b00.txt"), "x");
        const rb = mgr.rollback(summary.id);
        expect(rb.ok).toBe(false);
        expect(rb.removedFiles).toBe(0);
        expect(rb.restoredFiles).toBe(0);
        expect(rb.error).toContain("truncated");
        for (let i = 0; i < 12; i += 1) {
          expect(existsSync(path.join(wsBytes, `b${String(i).padStart(2, "0")}.txt`))).toBe(true);
        }
      } finally {
        mgr.dispose();
      }
    } finally {
      rmSync(wsBytes, { recursive: true, force: true });
    }
  });

  it("preserves oversized (>512 KiB) pre-existing files shrunk during contract-repair rollback while restoring normal files and removing newly created files", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "omega-cv-oversized-"));
    try {
      const srcDir = path.join(tmpDir, "src");
      mkdirSync(srcDir, { recursive: true });
      for (let i = 0; i < 20; i += 1) {
        writeFileSync(path.join(srcDir, `mod-${String(i).padStart(2, "0")}.ts`), `export const mod${i} = ${i};\n`);
      }
      const appFile = path.join(srcDir, "mod-00.ts");
      const generatedTable = path.join(srcDir, "generated-table.ts");
      const newlyCreated = path.join(srcDir, "newly-created.ts");
      // 600 KiB > default 512 KiB maxFileBytes, so save() skips its bytes without truncating the checkpoint.
      writeFileSync(generatedTable, "x".repeat(600 * 1024));

      const tx = new WorkspaceTransactionManager({ workspaceRoot: tmpDir });
      try {
        let solverTurn = 0;
        let verifierCall = 0;
        const trace = new InMemoryTraceSink();
        const provider: ModelProvider = {
          id: "test-gateway",
          supports: ["text"],
          async generate(req) {
            if (req.agent.id === "omega-contract-verifier") {
              verifierCall += 1;
              if (verifierCall === 1) {
                return { content: "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: one requirement missing" };
              }
              return { content: "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: broke 1\nCOUNTEREXAMPLE: broke 2\nCOUNTEREXAMPLE: broke 3" };
            }
            solverTurn += 1;
            if (solverTurn === 1) {
              return { content: "", toolCalls: [{ id: "w1", name: "mutate", arguments: { step: "v1" } }] };
            }
            if (solverTurn === 2) {
              return { content: "Initial implementation complete." };
            }
            if (solverTurn === 3) {
              return { content: "", toolCalls: [{ id: "w2", name: "mutate", arguments: { step: "v2-shrink" } }] };
            }
            return { content: "Attempted repair." };
          }
        };
        const mutateTool = defineTool({
          name: "mutate",
          description: "mutate workspace",
          inputSchema: { type: "object" as const, properties: { step: { type: "string" } }, required: ["step"] },
          async execute(args: { step: string }) {
            if (args.step === "v1") {
              writeFileSync(appFile, "export const mod0 = 100;\n");
            } else {
              writeFileSync(appFile, "export const mod0 = 999;\n");
              // Shrink oversized file below 512 KiB and create a genuinely new file during repair.
              writeFileSync(generatedTable, "y".repeat(500 * 1024));
              writeFileSync(newlyCreated, "export const transient = true;\n");
            }
            return { ok: true };
          }
        });
        const registry = new ToolRegistry();
        registry.register(mutateTool);
        const providers = new ProviderRegistry();
        providers.register(provider);
        const runtime = new OmegaRuntime({ providers, tools: registry, maxTurns: 12, trace, preFinishCheck: false });
        const agent = { id: "solver", name: "Solver", instructions: "Solve.", model: "test-gateway", tools: ["mutate"], sandbox: { mode: "none" as const } };
        await runtime.run(agent, { input: "Fix src/mod-00.ts" }, {
          sandbox: new LocalSandbox({ workspaceRoot: tmpDir }),
          workspaceTransactions: tx,
          contractVerifier: {
            provider,
            workspaceRoot: tmpDir,
            allowShellProbes: false,
            maxRepairCycles: 2,
            maxTurns: 2,
            timeoutMs: 30_000
          }
        });

        const cvEvents = trace.events.filter((e) => e.kind === "model.contract_verify.completed");
        expect(cvEvents.length).toBe(2);
        expect(cvEvents[1]?.data?.["rolledBackCheckpointId"]).toBeDefined();
        // Oversized pre-existing file shrunk under 512 KiB must NEVER be deleted by rollback.
        expect(existsSync(generatedTable)).toBe(true);
        expect(readFileSync(generatedTable).length).toBe(500 * 1024);
        // Normal <512 KiB file IS restored, and genuinely newly created file IS removed.
        expect(readFileSync(appFile, "utf8")).toBe("export const mod0 = 100;\n");
        expect(existsSync(newlyCreated)).toBe(false);
      } finally {
        tx.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("never deletes untouched chmod 000 unreadable files or unreadable directories on rollback while still removing newly created files", () => {
    const canEnforceChmod000 = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
    const ws = mkdtempSync(path.join(tmpdir(), "omega-txn-unreadable-"));
    const normalPath = path.join(ws, "normal.ts");
    const secretPath = path.join(ws, "secret.key");
    const lockedDir = path.join(ws, "locked-dir");
    const lockedFile = path.join(lockedDir, "existing.txt");
    const addedPath = path.join(ws, "newly-added.ts");
    try {
      writeFileSync(normalPath, "orig");
      writeFileSync(secretPath, "do-not-delete");
      mkdirSync(lockedDir, { recursive: true });
      writeFileSync(lockedFile, "inside-locked-dir");

      if (canEnforceChmod000) {
        chmodSync(secretPath, 0o000);
        chmodSync(lockedDir, 0o000);
        // Verify permissions actually reject reads so this test cannot vacuously pass as root.
        expect(() => readFileSync(secretPath)).toThrow();
        expect(() => readdirSync(lockedDir)).toThrow();
      }

      const mgr = new WorkspaceTransactionManager({ workspaceRoot: ws });
      try {
        const summary = mgr.save("with-unreadable");
        expect(summary.truncated).toBe(false);

        // Untouched chmod 000 file must not be unlinked on immediate rollback.
        const rbUntouched = mgr.rollback(summary.id);
        expect(rbUntouched.ok).toBe(true);
        expect(rbUntouched.removedFiles).toBe(0);
        expect(existsSync(secretPath)).toBe(true);

        // Make locked dir readable, mutate normal file, and add a genuinely new file.
        if (canEnforceChmod000) {
          chmodSync(lockedDir, 0o755);
        }
        writeFileSync(normalPath, "corrupted");
        writeFileSync(addedPath, "brand-new");

        const rb = mgr.rollback(summary.id);
        expect(rb.ok).toBe(true);
        expect(rb.restoredFiles).toBe(1);
        expect(rb.removedFiles).toBe(1);
        expect(existsSync(secretPath)).toBe(true);
        expect(existsSync(lockedFile)).toBe(true);
        expect(existsSync(addedPath)).toBe(false);
        expect(readFileSync(normalPath, "utf8")).toBe("orig");
      } finally {
        mgr.dispose();
      }
    } finally {
      try { chmodSync(secretPath, 0o644); } catch { /* cleanup */ }
      try { chmodSync(lockedDir, 0o755); } catch { /* cleanup */ }
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("workspace_snapshot list preserves truncated flag and contractVerifier clears stale pre-repair checkpoint id when save() throws", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-txn-list-trunc-"));
    try {
      for (let i = 0; i < 110; i += 1) {
        writeFileSync(path.join(ws, `f${String(i).padStart(3, "0")}.txt`), `c-${i}`);
      }
      const mgr = new WorkspaceTransactionManager({ workspaceRoot: ws, maxFiles: 100 });
      try {
        mgr.save("capped");
        const tool = createWorkspaceSnapshotTool(mgr);
        const listRes = await tool.execute({ op: "list" }, {} as never) as { checkpoints: Array<{ id: string; truncated?: boolean }> };
        expect(listRes.checkpoints).toHaveLength(1);
        expect(listRes.checkpoints[0]?.truncated).toBe(true);
      } finally {
        mgr.dispose();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }

    const tmpDir = mkdtempSync(path.join(tmpdir(), "omega-cv-save-throw-"));
    try {
      const target = path.join(tmpDir, "app.txt");
      writeFileSync(target, "v0");
      const tx = new WorkspaceTransactionManager({ workspaceRoot: tmpDir });
      try {
        const origSave = tx.save.bind(tx);
        tx.save = (label: string) => {
          if (label === "pre-repair-2") {
            throw new Error("simulated snapshot failure");
          }
          return origSave(label);
        };
        let solverTurn = 0;
        let verifierCall = 0;
        const trace = new InMemoryTraceSink();
        const provider: ModelProvider = {
          id: "test-gateway",
          supports: ["text"],
          async generate(req) {
            if (req.agent.id === "omega-contract-verifier") {
              verifierCall += 1;
              if (verifierCall === 1) {
                return { content: "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: e1\nCOUNTEREXAMPLE: e2" };
              }
              if (verifierCall === 2) {
                return { content: "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: e1" };
              }
              return { content: "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: e1\nCOUNTEREXAMPLE: e2\nCOUNTEREXAMPLE: e3" };
            }
            solverTurn += 1;
            if (solverTurn === 1) {
              return { content: "", toolCalls: [{ id: "w1", name: "mutate", arguments: { content: "v1" } }] };
            }
            if (solverTurn === 2) {
              return { content: "Attempt 1." };
            }
            if (solverTurn === 3) {
              return { content: "", toolCalls: [{ id: "w2", name: "mutate", arguments: { content: "v2-improved" } }] };
            }
            if (solverTurn === 4) {
              return { content: "Attempt 2." };
            }
            if (solverTurn === 5) {
              return { content: "", toolCalls: [{ id: "w3", name: "mutate", arguments: { content: "v3-regressed" } }] };
            }
            return { content: "Attempt 3." };
          }
        };
        const mutateTool = defineTool({
          name: "mutate",
          description: "write file",
          inputSchema: { type: "object" as const, properties: { content: { type: "string" } }, required: ["content"] },
          async execute(args: { content: string }) {
            writeFileSync(target, args.content);
            return { ok: true };
          }
        });
        const registry = new ToolRegistry();
        registry.register(mutateTool);
        const providers = new ProviderRegistry();
        providers.register(provider);
        const runtime = new OmegaRuntime({ providers, tools: registry, maxTurns: 16, trace, preFinishCheck: false });
        const agent = { id: "solver", name: "Solver", instructions: "Solve.", model: "test-gateway", tools: ["mutate"], sandbox: { mode: "none" as const } };
        await runtime.run(agent, { input: "Fix app.txt" }, {
          sandbox: new LocalSandbox({ workspaceRoot: tmpDir }),
          workspaceTransactions: tx,
          contractVerifier: {
            provider,
            workspaceRoot: tmpDir,
            allowShellProbes: false,
            maxRepairCycles: 3,
            maxTurns: 2,
            timeoutMs: 30_000
          }
        });
        // Cycle 2 save() threw, so cycle 3 regression must NOT roll back to stale cycle-1 checkpoint ("v1").
        expect(readFileSync(target, "utf8")).toBe("v3-regressed");
        const cvEvents = trace.events.filter((e) => e.kind === "model.contract_verify.completed");
        expect(cvEvents.length).toBe(3);
        expect(cvEvents[2]?.data?.["rolledBackCheckpointId"]).toBeUndefined();
      } finally {
        tx.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extractTurnTelemetryForPid preserves mutatedWorkspace=true for mutating shell scripts, patches, installers, and deletions", () => {
    const mutatingCommands = [
      "python3 apply_fix.py",
      "git apply fix.patch",
      "patch -p1 < fix.diff",
      "perl -pi -e 's/a/b/g' src.txt",
      "npm install left-pad",
      "node build.js",
      "cat fix.diff | git apply",
      "find . -delete"
    ];
    for (const command of mutatingCommands) {
      const tel = extractTurnTelemetryForPid([
        {
          call: { id: "c1", name: "shell", arguments: { command } },
          result: { id: "c1", name: "shell", ok: true, content: { exitCode: 0, stdout: "", stderr: "" } },
          isError: false,
          isReadOnly: false
        }
      ]);
      expect(tel.mutatedWorkspace, command).toBe(true);
    }
    for (const command of ["pytest -q", "ls -la", "git status", "git diff --stat", "npm test", "cargo check"]) {
      const tel = extractTurnTelemetryForPid([
        {
          call: { id: "c2", name: "shell", arguments: { command } },
          result: { id: "c2", name: "shell", ok: true, content: { exitCode: 0, stdout: "", stderr: "" } },
          isError: false,
          isReadOnly: false
        }
      ]);
      expect(tel.mutatedWorkspace, command).toBe(false);
    }
  });

  it("does not stack preFinishCheck ahead of contractVerifier when contractVerifier is explicitly enabled", async () => {
    const ws = makeTempDir("omega-cv-prefinish-handoff-");
    const sandbox = new LocalSandbox(ws);
    let solverCalls = 0;
    let verifierCalls = 0;
    const provider: ModelProvider = {
      id: "handoff-stub",
      supports: ["text"],
      async generate(req) {
        if (req.agent.id === "omega-contract-verifier") {
          verifierCalls += 1;
          if (verifierCalls === 1) {
            return { content: "", toolCalls: [{ id: "vs1", name: "verify_shell", arguments: { command: "echo ok" } }] };
          }
          return { content: "CONTRACT_VERDICT: PASS\nVERIFIED: all requirements verified" };
        }
        solverCalls += 1;
        if (solverCalls === 1) {
          return { content: "", toolCalls: [{ id: "w1", name: "file_write", arguments: { path: "app.txt", content: "v1" } }] };
        }
        if (solverCalls === 2) {
          return {
            content: "",
            toolCalls: Array.from({ length: 4 }, (_, i) => ({ id: `sa-${i}`, name: "shell", arguments: { command: `step_${i}` } }))
          };
        }
        if (solverCalls === 3) {
          return {
            content: "",
            toolCalls: Array.from({ length: 3 }, (_, i) => ({ id: `sb-${i}`, name: "shell", arguments: { command: `step_b_${i}` } }))
          };
        }
        return { content: "Completed and verified." };
      }
    };
    const writeFileTool = defineTool({
      name: "file_write",
      mutating: true,
      description: "Write file",
      inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
      async execute(args) {
        writeFileSync(path.join(ws, String((args as { path: string }).path)), String((args as { content: string }).content));
        return { ok: true };
      }
    });
    const shellTool = defineTool({
      name: "shell",
      mutating: true,
      description: "Run command",
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      async execute() { return { exitCode: 0, stdout: "ok" }; }
    });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(writeFileTool).register(shellTool),
      trace,
      maxTurns: 12
    });
    const out = await runtime.run(
      { id: "solver", name: "Solver", instructions: "Solve.", model: "handoff-stub", tools: ["file_write", "shell"], sandbox: { mode: "none" as const } },
      { input: "Write app.txt and verify it." },
      {
        sandbox,
        verifyGate: {
          entryPointsFound: () => false,
          invokesEntryPoint: () => false,
          graderPathsAbsent: () => true,
          testsRan: () => false
        },
        contractVerifier: {
          provider,
          workspaceRoot: ws,
          allowShellProbes: true,
          maxRepairCycles: 1,
          maxTurns: 4,
          timeoutMs: 10_000
        }
      }
    );
    expect(out.content).toBe("Completed and verified.");
    expect(solverCalls).toBe(4);
    expect(verifierCalls).toBe(2);
    expect(trace.events.some((e) => e.kind === "model.pre_finish_verify.continued")).toBe(false);
    expect(trace.events.some((e) => e.kind === "model.contract_verify.completed")).toBe(true);
  });

});
