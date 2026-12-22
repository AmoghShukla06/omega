import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_WINDOW,
  contextSwitchNeedsCompaction,
  contextWindowForModel,
  createContextLedger,
  estimateTextTokens,
  estimateTokensFromChars,
} from "./context-ledger.js";

describe("context ledger — estimation", () => {
  it("estimates chars/4 rounded up, never negative", () => {
    expect(estimateTokensFromChars(0)).toBe(0);
    expect(estimateTokensFromChars(-10)).toBe(0);
    expect(estimateTokensFromChars(1)).toBe(1);
    expect(estimateTokensFromChars(4)).toBe(1);
    expect(estimateTokensFromChars(5)).toBe(2);
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("abcdefgh")).toBe(2);
  });

  it("maps model families to vendor default windows with a 128k fallback", () => {
    expect(contextWindowForModel("gemini-2.5-flash")).toBe(1_048_576);
    expect(contextWindowForModel("claude-opus-4-8")).toBe(200_000);
    expect(contextWindowForModel("claude-sonnet-4-6")).toBe(200_000);
    expect(contextWindowForModel("gpt-5.5")).toBe(400_000);
    expect(contextWindowForModel("codex-mini-latest")).toBe(400_000);
    expect(contextWindowForModel("grok-2-latest")).toBe(131_072);
    expect(contextWindowForModel("deepseek-chat")).toBe(65_536);
    expect(contextWindowForModel("openai/gpt-oss-20b")).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(contextWindowForModel("echo")).toBe(DEFAULT_CONTEXT_WINDOW);
  });
});

describe("context ledger — model switch admission", () => {
  it("requires compaction when the transcript leaves less than a normal output reserve", () => {
    expect(contextSwitchNeedsCompaction(124_000, 128_000)).toBe(true);
    expect(contextSwitchNeedsCompaction(123_904, 128_000)).toBe(false);
    expect(contextSwitchNeedsCompaction(200_000, 128_000)).toBe(true);
  });

  it("does not reject invalid measurements", () => {
    expect(contextSwitchNeedsCompaction(Number.NaN, 128_000)).toBe(false);
    expect(contextSwitchNeedsCompaction(1_000, Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe("context ledger — snapshot", () => {
  it("sums per-segment estimates into used and marks them estimated before any reconcile", () => {
    const ledger = createContextLedger();
    ledger.setModel("claude-opus-4-8"); // 200k window
    ledger.setCharCounts({ system: 400, pins: 100, history: 4_000, toolSchemas: 1_000 });
    const snap = ledger.snapshot();
    expect(snap.composition).toEqual({ system: 100, pins: 25, history: 1_000, toolSchemas: 250, estimated: true });
    expect(snap.used).toBe(1_375);
    expect(snap.max).toBe(200_000);
    expect(snap.pct).toBe(1);
    expect(snap.estimated).toBe(true);
  });

  it("uses the 128k fallback window when the model is unknown", () => {
    const ledger = createContextLedger();
    ledger.setModel("echo");
    ledger.setCharCounts({ system: 0, pins: 0, history: 512_000, toolSchemas: 0 });
    const snap = ledger.snapshot();
    expect(snap.max).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(snap.pct).toBe(100);
  });

  it("counts recalled memory and loaded skill bodies outside transcript history", () => {
    const ledger = createContextLedger();
    ledger.setModel("echo");
    ledger.setCharCounts({
      system: 400,
      pins: 0,
      history: 400,
      toolSchemas: 0,
      recalledMemory: 800,
      loadedSkills: 1_200,
    });
    expect(ledger.snapshot().composition).toEqual({
      system: 100,
      pins: 0,
      history: 100,
      toolSchemas: 0,
      recalledMemory: 200,
      loadedSkills: 300,
      estimated: true,
    });
    expect(ledger.snapshot().used).toBe(700);
  });
});

describe("context ledger — provider reconciliation", () => {
  it("anchors the estimate to provider-reported tokens on a single-call turn", () => {
    const ledger = createContextLedger();
    ledger.setModel("echo");
    ledger.setCharCounts({ system: 0, pins: 0, history: 4_000, toolSchemas: 0 }); // ~1000 tokens
    ledger.reconcile(2_000, 1); // provider says the real context was 2x the estimate
    const snap = ledger.snapshot();
    expect(snap.estimated).toBe(false);
    expect(snap.composition.estimated).toBe(false);
    expect(snap.used).toBe(2_000);
  });

  it("drops a reported floor at a context boundary before another model call", () => {
    const ledger = createContextLedger();
    ledger.setModel("gpt-5.5");
    ledger.setCharCounts({ system: 400_000, pins: 0, history: 200_000, toolSchemas: 400_000 });
    ledger.reportTurnPromptTokens(352_000);
    ledger.setCharCounts({ system: 400, pins: 0, history: 200, toolSchemas: 400 });
    ledger.invalidateReportedPromptTokens();
    expect(ledger.snapshot().used).toBe(250);
  });

  it("keeps the reported floor within a normal turn", () => {
    const ledger = createContextLedger();
    ledger.setModel("gpt-5.5");
    ledger.setCharCounts({ system: 400, pins: 0, history: 200, toolSchemas: 400 });
    ledger.reportTurnPromptTokens(352_000);
    ledger.setCharCounts({ system: 400, pins: 0, history: 400, toolSchemas: 400 });
    expect(ledger.snapshot().used).toBe(352_000);
  });

  it("invalidates the floor when the effective model or context window changes", () => {
    const ledger = createContextLedger();
    ledger.setModel("gpt-5.5");
    ledger.setCharCounts({ system: 0, pins: 0, history: 400, toolSchemas: 0 });
    ledger.reportTurnPromptTokens(352_000);
    ledger.setModel("claude-opus-4-8");
    expect(ledger.snapshot().used).toBe(100);
  });

  it("keeps the floor when setModel is repeated for the same route", () => {
    const ledger = createContextLedger();
    ledger.setModel("gpt-5.5");
    ledger.setCharCounts({ system: 0, pins: 0, history: 400, toolSchemas: 0 });
    ledger.reportTurnPromptTokens(352_000);
    ledger.setModel("gpt-5.5");
    expect(ledger.snapshot().used).toBe(352_000);
  });

  it("keeps the anchored ratio for later estimates (self-correcting chars/4)", () => {
    const ledger = createContextLedger();
    ledger.setModel("echo");
    ledger.setCharCounts({ system: 0, pins: 0, history: 4_000, toolSchemas: 0 });
    ledger.reconcile(2_000, 1);
    ledger.setCharCounts({ system: 0, pins: 0, history: 8_000, toolSchemas: 0 }); // ~2000 raw
    expect(ledger.snapshot().used).toBe(4_000); // ratio 2 persists
  });

  it("anchors a multi-call turn to its first call's prompt, not summed usage or tool-heavy later calls", () => {
    const ledger = createContextLedger();
    ledger.setModel("echo");
    ledger.setCharCounts({ system: 0, pins: 0, history: 4_000, toolSchemas: 0 }); // ~1000 raw
    ledger.reportTurnPromptTokens(1_500); // the first call sent exactly the measured segments
    ledger.reportTurnPromptTokens(16_000); // a later call also carried 15k tokens of file reads
    expect(ledger.snapshot().used).toBe(16_000); // in flight, the latest report is the floor
    ledger.reconcile(30_000, 3); // aggregate usage is not a context size
    expect(ledger.snapshot().estimated).toBe(false);
    expect(ledger.snapshot().used).toBe(1_500); // ratio 1.5; the floor is back to the first call
    ledger.setCharCounts({ system: 0, pins: 0, history: 8_000, toolSchemas: 0 });
    expect(ledger.snapshot().used).toBe(3_000);

    // The next turn anchors afresh to its own first call.
    ledger.reportTurnPromptTokens(2_000);
    ledger.reportTurnPromptTokens(40_000);
    ledger.reconcile(50_000, 2);
    expect(ledger.snapshot().used).toBe(2_000);
  });

  it("does not anchor a multi-call turn without a per-call prompt report", () => {
    const ledger = createContextLedger();
    ledger.setModel("echo");
    ledger.setCharCounts({ system: 0, pins: 0, history: 4_000, toolSchemas: 0 });
    ledger.reconcile(9_000, 3); // no per-call prompt means there is no safe anchor
    ledger.reconcile(0, 1); // empty usage → skip
    ledger.reconcile(-5, 1); // nonsense → skip
    const snap = ledger.snapshot();
    expect(snap.estimated).toBe(true);
    expect(snap.used).toBe(1_000);
  });

  it("clamps the reconcile ratio so one weird usage report cannot zero or explode the ledger", () => {
    const low = createContextLedger();
    low.setModel("echo");
    low.setCharCounts({ system: 0, pins: 0, history: 4_000, toolSchemas: 0 }); // 1000 raw
    low.reconcile(1, 1); // ratio would be 0.001 → clamps to 0.25
    expect(low.snapshot().used).toBe(250);

    const high = createContextLedger();
    high.setModel("echo");
    high.setCharCounts({ system: 0, pins: 0, history: 4_000, toolSchemas: 0 });
    high.reconcile(1_000_000, 1); // ratio would be 1000 → clamps to 4
    expect(high.snapshot().used).toBe(4_000);
  });
});

describe("context ledger — one-shot threshold warnings", () => {
  // 128k fallback window: 82% = 104,960 tokens = 419,840 chars; 96% = 122,880 tokens = 491,520 chars.
  const chars = (pct: number): number => Math.round(DEFAULT_CONTEXT_WINDOW * (pct / 100)) * 4;

  it("stays silent below 80%", () => {
    const ledger = createContextLedger();
    ledger.setModel("echo");
    ledger.setCharCounts({ system: 0, pins: 0, history: chars(50), toolSchemas: 0 });
    expect(ledger.takeThresholdWarning()).toBeUndefined();
  });

  it("fires the 80% line exactly once per crossing, with the live percentage", () => {
    const ledger = createContextLedger();
    ledger.setModel("echo");
    ledger.setCharCounts({ system: 0, pins: 0, history: chars(82), toolSchemas: 0 });
    expect(ledger.takeThresholdWarning()).toBe(
      "▲ context 82% full — /compact folds older turns into a summary · /compact --dry-run previews"
    );
    expect(ledger.takeThresholdWarning()).toBeUndefined(); // one-shot
    ledger.setCharCounts({ system: 0, pins: 0, history: chars(88), toolSchemas: 0 });
    expect(ledger.takeThresholdWarning()).toBeUndefined(); // still armed-off within the band
  });

  it("fires the 95% line once when pressure escalates past 95", () => {
    const ledger = createContextLedger();
    ledger.setModel("echo");
    ledger.setCharCounts({ system: 0, pins: 0, history: chars(82), toolSchemas: 0 });
    ledger.takeThresholdWarning(); // consume the 80% line
    ledger.setCharCounts({ system: 0, pins: 0, history: chars(96), toolSchemas: 0 });
    expect(ledger.takeThresholdWarning()).toBe(
      "■ context 96% — the next turn may hit the limit; /compact now is strongly advised"
    );
    expect(ledger.takeThresholdWarning()).toBeUndefined();
  });

  it("jumping straight past 95 fires only the strong line (95 supersedes 80)", () => {
    const ledger = createContextLedger();
    ledger.setModel("echo");
    ledger.setCharCounts({ system: 0, pins: 0, history: chars(96), toolSchemas: 0 });
    const first = ledger.takeThresholdWarning();
    expect(first).toContain("■ context 96%");
    expect(ledger.takeThresholdWarning()).toBeUndefined(); // no trailing 80% line
  });

  it("re-arms after pressure falls back below a threshold (e.g. /compact folded turns)", () => {
    const ledger = createContextLedger();
    ledger.setModel("echo");
    ledger.setCharCounts({ system: 0, pins: 0, history: chars(82), toolSchemas: 0 });
    expect(ledger.takeThresholdWarning()).toContain("▲ context 82% full");
    ledger.setCharCounts({ system: 0, pins: 0, history: chars(30), toolSchemas: 0 }); // compacted
    expect(ledger.takeThresholdWarning()).toBeUndefined(); // below band → silent + re-armed
    ledger.setCharCounts({ system: 0, pins: 0, history: chars(85), toolSchemas: 0 });
    expect(ledger.takeThresholdWarning()).toContain("▲ context 85% full"); // fires again
  });
});

describe("context ledger — in-flight provider usage", () => {
  it("uses the latest prompt-token report as a replaceable floor", () => {
    const ledger = createContextLedger();
    ledger.setModel("gpt-5.5");
    ledger.setCharCounts({ system: 400, pins: 0, history: 200, toolSchemas: 400 });
    expect(ledger.snapshot().max).toBe(400_000);
    expect(ledger.snapshot().used).toBeLessThan(1_000);

    ledger.reportTurnPromptTokens(352_000);
    expect(ledger.snapshot()).toMatchObject({ used: 352_000, pct: 88 });

    ledger.reportTurnPromptTokens(90_000);
    expect(ledger.snapshot().used).toBe(90_000);
    ledger.reportTurnPromptTokens(-5);
    expect(ledger.snapshot().used).toBe(90_000);
  });
});
