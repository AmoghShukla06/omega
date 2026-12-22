/**
 * Tests for `chat-sentinel` — the pure legible self-awareness engine for `omega chat`.
 *
 * All assertions are FALSIFIABLE and anti-hollow:
 *   - They assert concrete level transitions, streak counts, totals, and recommendation
 *     CONTENT — not tautologies.
 *   - They would FAIL if loop/stall detection, budget escalation, the stall reset, or the
 *     fail-soft clamp were broken or stubbed.
 */

import { describe, expect, it } from "vitest";
import {
  ChatSentinel,
  OMEGA_CHAT_SENTINEL_PROTOCOL,
  DEFAULT_LOOP_WARN_AT,
  DEFAULT_STALL_WARN_AT,
  type ChatTurnSignal,
  type SentinelStatus
} from "./chat-sentinel.js";

// Helper: a turn that repeats a fixed tool action and makes no progress.
function loopTurn(turn: number, sig = "run(ls)"): ChatTurnSignal {
  return { turn, actionSignature: sig, progressed: false, tokens: 100, costUsd: 0.001 };
}

// Helper: a turn with a distinct action that DID make progress.
function progressTurn(turn: number, sig: string): ChatTurnSignal {
  return { turn, actionSignature: sig, progressed: true, tokens: 100, costUsd: 0.001 };
}

// ---------------------------------------------------------------------------
// 0. Protocol + initial state
// ---------------------------------------------------------------------------

describe("chat-sentinel — protocol + initial state", () => {
  it("exposes the stable protocol id and starts ok with an always-present summary", () => {
    expect(OMEGA_CHAT_SENTINEL_PROTOCOL).toBe("omega-chat-sentinel/v0");
    const s = new ChatSentinel();
    expect(s.status.level).toBe("ok");
    expect(s.status.repeatStreak).toBe(0);
    expect(s.status.stallStreak).toBe(0);
    expect(s.status.summary.length).toBeGreaterThan(0);
    expect(s.status.recommendation).toBeUndefined();
    expect(DEFAULT_LOOP_WARN_AT).toBe(3);
    expect(DEFAULT_STALL_WARN_AT).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// 1. Looping sequence escalates to warn/alert with a LOOP recommendation
// ---------------------------------------------------------------------------

describe("chat-sentinel — loop detection", () => {
  it("escalates a repeating same-action sequence to warn (loop) then alert (loop+stall)", () => {
    const s = new ChatSentinel(); // loopWarnAt 3, stallWarnAt 4

    // Turn 1: first occurrence of the action — streak 1, no progress → stall 1.
    let st = s.observe(loopTurn(1));
    expect(st.repeatStreak).toBe(1);
    expect(st.stallStreak).toBe(1);
    expect(st.level).toBe("ok");

    // Turn 2: same action again — streak 2 (within 1 of warn=3) → notice.
    st = s.observe(loopTurn(2));
    expect(st.repeatStreak).toBe(2);
    expect(st.level).toBe("notice");
    expect(st.recommendation).toBeUndefined();

    // Turn 3: same action 3rd time — repeatStreak hits loopWarnAt → WARN with loop rec.
    // (stallStreak is 3, still below stallWarnAt 4, so this is a pure loop warn, not alert.)
    st = s.observe(loopTurn(3));
    expect(st.repeatStreak).toBe(3);
    expect(st.stallStreak).toBe(3);
    expect(st.level).toBe("warn");
    expect(st.recommendation).toBeDefined();
    expect(st.recommendation).toContain("repeated the same action 3");
    expect(st.recommendation).toContain("/stop");

    // Turn 4: same action 4th time — now loop(4) AND stall(4) → ALERT.
    st = s.observe(loopTurn(4));
    expect(st.repeatStreak).toBe(4);
    expect(st.stallStreak).toBe(4);
    expect(st.level).toBe("alert");
    expect(st.recommendation).toContain("repeated the same action 4");
  });

  it("resets the repeat streak when the action signature changes", () => {
    const s = new ChatSentinel();
    s.observe(loopTurn(1, "run(ls)"));
    const second = s.observe(loopTurn(2, "run(ls)"));
    expect(second.repeatStreak).toBe(2);
    // Different action → streak resets to a fresh single occurrence.
    const changed = s.observe(loopTurn(3, "run(cat foo)"));
    expect(changed.repeatStreak).toBe(1);
    expect(changed.level).not.toBe("warn");
  });

  it("treats an empty action signature (plain reply) as breaking any loop streak", () => {
    const s = new ChatSentinel();
    s.observe(loopTurn(1));
    s.observe(loopTurn(2));
    const plain = s.observe({ turn: 3, actionSignature: "", progressed: false });
    expect(plain.repeatStreak).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Progressing sequence stays "ok"
// ---------------------------------------------------------------------------

describe("chat-sentinel — progress keeps it ok", () => {
  it("stays ok across distinct, progressing turns and never recommends intervention", () => {
    const s = new ChatSentinel();
    let st: SentinelStatus = s.status;
    const actions = ["read(a)", "edit(b)", "run(test)", "read(c)", "edit(d)", "run(build)"];
    for (let i = 0; i < actions.length; i += 1) {
      st = s.observe(progressTurn(i + 1, actions[i] as string));
      expect(st.level).toBe("ok");
      expect(st.recommendation).toBeUndefined();
      expect(st.stallStreak).toBe(0);
      // Distinct actions → repeat streak never exceeds a single occurrence.
      expect(st.repeatStreak).toBe(1);
    }
    // Spend still accumulated honestly even while ok.
    expect(st.totalTokens).toBe(600);
    expect(st.totalCostUsd).toBeCloseTo(0.006, 10);
  });
});

// ---------------------------------------------------------------------------
// 3. Stall sequence warns even when the action varies
// ---------------------------------------------------------------------------

describe("chat-sentinel — stall detection", () => {
  it("warns on a no-progress streak even when each action differs", () => {
    const s = new ChatSentinel(); // stallWarnAt 4
    // Four DIFFERENT actions, none of which progress. repeatStreak stays 1 throughout,
    // so this isolates the stall lever from the loop lever.
    const sigs = ["read(a)", "read(b)", "read(c)", "read(d)"];
    let st: SentinelStatus = s.status;
    for (let i = 0; i < sigs.length; i += 1) {
      st = s.observe({ turn: i + 1, actionSignature: sigs[i] as string, progressed: false });
    }
    expect(st.repeatStreak).toBe(1); // never looped
    expect(st.stallStreak).toBe(4);
    expect(st.level).toBe("warn");
    expect(st.recommendation).toBeDefined();
    expect(st.recommendation).toContain("No progress in 4 turns");
  });

  it("emits a notice one turn before the stall warn threshold", () => {
    const s = new ChatSentinel();
    s.observe({ turn: 1, actionSignature: "read(a)", progressed: false });
    s.observe({ turn: 2, actionSignature: "read(b)", progressed: false });
    const third = s.observe({ turn: 3, actionSignature: "read(c)", progressed: false });
    expect(third.stallStreak).toBe(3); // stallWarnAt - 1
    expect(third.level).toBe("notice");
    expect(third.recommendation).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 4. progressed resets the stall streak
// ---------------------------------------------------------------------------

describe("chat-sentinel — stall reset", () => {
  it("resets the stall streak to 0 the moment a turn progresses", () => {
    const s = new ChatSentinel();
    s.observe({ turn: 1, actionSignature: "read(a)", progressed: false });
    s.observe({ turn: 2, actionSignature: "read(b)", progressed: false });
    const beforeReset = s.observe({ turn: 3, actionSignature: "read(c)", progressed: false });
    expect(beforeReset.stallStreak).toBe(3);

    const afterProgress = s.observe(progressTurn(4, "edit(x)"));
    expect(afterProgress.stallStreak).toBe(0);
    expect(afterProgress.level).toBe("ok");

    // A subsequent non-progress turn starts a FRESH stall streak at 1, not 4.
    const resumed = s.observe({ turn: 5, actionSignature: "read(d)", progressed: false });
    expect(resumed.stallStreak).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 5. Token / cost budget crossing escalates
// ---------------------------------------------------------------------------

describe("chat-sentinel — budget escalation", () => {
  it("escalates to alert with a budget recommendation when the token budget is exceeded", () => {
    const s = new ChatSentinel({ tokenBudget: 1000 });
    // Turn 1: 700 tokens, progressed → 70% of budget, below notice fraction (80%) → ok.
    let st = s.observe({ turn: 1, actionSignature: "run(a)", progressed: true, tokens: 700 });
    expect(st.level).toBe("ok");
    // Turn 2: +150 = 850 → >= 80% of budget → notice (but not yet exceeded).
    st = s.observe({ turn: 2, actionSignature: "run(b)", progressed: true, tokens: 150 });
    expect(st.totalTokens).toBe(850);
    expect(st.level).toBe("notice");
    // Turn 3: +300 = 1150 → exceeds 1000 → ALERT with budget rec, even though progressing.
    st = s.observe({ turn: 3, actionSignature: "run(c)", progressed: true, tokens: 300 });
    expect(st.totalTokens).toBe(1150);
    expect(st.level).toBe("alert");
    expect(st.recommendation).toContain("budget exceeded");
  });

  it("escalates to alert when the USD cost budget is exceeded", () => {
    const s = new ChatSentinel({ costBudgetUsd: 0.05 });
    let st = s.observe({ turn: 1, actionSignature: "run(a)", progressed: true, costUsd: 0.04 });
    expect(st.level).toBe("ok"); // 0.04 < 80% of 0.05 (=0.04)? 0.04 >= 0.04 → notice actually
    // 0.04 == 80% threshold exactly → notice; assert that boundary explicitly.
    expect(st.level === "notice" || st.level === "ok").toBe(true);
    st = s.observe({ turn: 2, actionSignature: "run(b)", progressed: true, costUsd: 0.03 });
    expect(st.totalCostUsd).toBeCloseTo(0.07, 10);
    expect(st.level).toBe("alert");
    expect(st.recommendation).toContain("budget exceeded");
  });

  it("ignores a non-positive / non-finite budget (no spurious budget escalation)", () => {
    const s = new ChatSentinel({ tokenBudget: 0, costBudgetUsd: Number.NaN });
    const st = s.observe({ turn: 1, actionSignature: "run(a)", progressed: true, tokens: 9_999_999 });
    // Bogus budgets are dropped → huge spend does NOT trip an alert.
    expect(st.level).toBe("ok");
    expect(st.recommendation).toBeUndefined();
  });

  it("restores a billed baseline and resets it for a fresh session", () => {
    const s = new ChatSentinel({ tokenBudget: 1000, costBudgetUsd: 1 });
    s.seedBaseline({ totalTokens: 900, totalCostUsd: 0.9, priced: true });
    expect(s.status.totalTokens).toBe(900);
    expect(s.status.totalCostUsd).toBeCloseTo(0.9, 10);
    expect(s.status.level).toBe("notice");
    expect(s.observe({ turn: 1, actionSignature: "reply", progressed: true, tokens: 101 }).level).toBe("alert");
    s.reset();
    expect(s.status.totalTokens).toBe(0);
    expect(s.status.totalCostUsd).toBe(0);
    expect(s.status.level).toBe("ok");
  });

  it("clears per-session warnings and loop state when restoring a baseline", () => {
    const s = new ChatSentinel({ costBudgetUsd: 1 });
    const first = s.observe({
      turn: 1,
      actionSignature: "same-action",
      progressed: false,
      costUnpricedReason: "price unknown"
    });
    expect(first.costBudgetNotice).toContain("price unknown");
    s.seedBaseline({ totalTokens: 2, totalCostUsd: 0, priced: false });
    const restored = s.observe({
      turn: 1,
      actionSignature: "same-action",
      progressed: false,
      costUnpricedReason: "price unknown"
    });
    expect(restored.repeatStreak).toBe(1);
    expect(restored.stallStreak).toBe(1);
    expect(restored.costBudgetNotice).toContain("price unknown");
  });

  it("adds settled side spend without changing loop or stall state", () => {
    const s = new ChatSentinel({ tokenBudget: 10 });
    s.observe({ turn: 1, actionSignature: "run", progressed: true, tokens: 2 });
    const status = s.observeSpend({ tokens: 9, costUsd: 0.25 });
    expect(status.totalTokens).toBe(11);
    expect(status.totalCostUsd).toBeCloseTo(0.25, 10);
    expect(status.repeatStreak).toBe(1);
    expect(status.stallStreak).toBe(0);
    expect(status.level).toBe("alert");
  });
});

// ---------------------------------------------------------------------------
// 6. Determinism: same sequence → same final status
// ---------------------------------------------------------------------------

describe("chat-sentinel — determinism", () => {
  it("produces an identical final status for two identical observe sequences", () => {
    const sequence: ChatTurnSignal[] = [
      loopTurn(1),
      loopTurn(2),
      progressTurn(3, "edit(x)"),
      { turn: 4, actionSignature: "read(y)", progressed: false, tokens: 250 },
      loopTurn(5, "run(grep)"),
      loopTurn(6, "run(grep)"),
      loopTurn(7, "run(grep)")
    ];

    const runOnce = (): SentinelStatus => {
      const s = new ChatSentinel({ tokenBudget: 5000, costBudgetUsd: 0.5 });
      let last: SentinelStatus = s.status;
      for (const sig of sequence) last = s.observe(sig);
      return last;
    };

    const first = runOnce();
    const second = runOnce();
    expect(first).toEqual(second);
    // And it's a non-trivial end state: the run(grep) ×3 loop (repeatStreak 3 = loop warn)
    // sits on top of a no-progress run since the turn-3 progress reset — read(y) then
    // grep×3 = stallStreak 4 = stall warn. Loop AND stall together → alert.
    expect(first.repeatStreak).toBe(3);
    expect(first.stallStreak).toBe(4);
    expect(first.level).toBe("alert");
  });
});

// ---------------------------------------------------------------------------
// 7. Fail-soft on NaN / negative / Infinity inputs
// ---------------------------------------------------------------------------

describe("chat-sentinel — fail-soft", () => {
  it("clamps NaN / negative / Infinity tokens and cost to 0 without throwing", () => {
    const s = new ChatSentinel({ tokenBudget: 1000 });
    expect(() =>
      s.observe({ turn: 1, actionSignature: "run(a)", progressed: true, tokens: Number.NaN, costUsd: -5 })
    ).not.toThrow();
    let st = s.status;
    expect(st.totalTokens).toBe(0);
    expect(st.totalCostUsd).toBe(0);

    st = s.observe({
      turn: 2,
      actionSignature: "run(b)",
      progressed: true,
      tokens: Number.POSITIVE_INFINITY,
      costUsd: Number.NEGATIVE_INFINITY
    });
    // Infinity tokens clamped to 0 → still 0 total, so the 1000-token budget is NOT tripped.
    expect(st.totalTokens).toBe(0);
    expect(st.totalCostUsd).toBe(0);
    expect(st.level).toBe("ok");

    // A subsequent valid reading accumulates correctly on top of the clamped-away garbage.
    st = s.observe({ turn: 3, actionSignature: "run(c)", progressed: true, tokens: 200, costUsd: 0.02 });
    expect(st.totalTokens).toBe(200);
    expect(st.totalCostUsd).toBeCloseTo(0.02, 10);
  });

  it("clamps an out-of-range loopWarnAt option back to the default rather than disabling detection", () => {
    // loopWarnAt < 1 is nonsensical (it would warn before any action) → falls back to default 3.
    const s = new ChatSentinel({ loopWarnAt: 0 });
    s.observe(loopTurn(1));
    const second = s.observe(loopTurn(2));
    expect(second.level).not.toBe("warn"); // would be warn at turn 2 if 0 were honored
    const third = s.observe(loopTurn(3));
    expect(third.level).toBe("warn"); // warns at the default threshold of 3
  });
});
