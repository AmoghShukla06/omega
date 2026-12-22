import { describe, expect, it } from "vitest";
import { formatTurnSettle, TURN_LIMIT_NOTICE } from "./live-activity.js";
import { createLiveActivityTracker, SETTLE_REPORT_MIN_MS } from "./live-activity-tracker.js";

const T0 = 1_700_000_000_000;

describe("live activity tracker", () => {
  it("starts a period on the rising busy edge and measures silence from the last real event", () => {
    const t = createLiveActivityTracker(T0);
    expect(t.status({ busy: true, statusLabel: "thinking" }, T0 + 100)).toBeUndefined();
    expect(t.snapshot()).toMatchObject({
      busy: true,
      busySince: T0 + 100,
      lastDataAt: T0 + 100,
      outputChars: 0,
    });
    t.delta("Hello", T0 + 2_000);
    t.delta("", T0 + 9_000); // an empty delta proves nothing
    expect(t.snapshot()).toMatchObject({ lastDataAt: T0 + 2_000, outputChars: 5 });
    t.status({ statusLabel: "verifying answer grounding" }, T0 + 3_000);
    expect(t.snapshot()).toMatchObject({ lastDataAt: T0 + 3_000, labelSince: T0 + 3_000 });
    t.status({ statusLabel: "verifying answer grounding" }, T0 + 5_000); // same label: no news
    expect(t.snapshot().labelSince).toBe(T0 + 3_000);
  });

  it("counts reasoning once, even as the controller's 4,000-character window slides", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    const first = "a".repeat(3_990) + "0123456789";
    t.thinking(first, T0 + 1);
    const slid = first.slice(30) + "x".repeat(30);
    t.thinking(slid, T0 + 2);
    t.thinking(slid, T0 + 3); // a repeat adds nothing
    expect(t.snapshot()).toMatchObject({ outputChars: 4_030, lastDataAt: T0 + 2 });
  });

  it("settles as done with the tools it ran and the output it streamed", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    t.tool({ id: "a", state: "running" }, T0 + 10);
    t.tool({ id: "a", state: "ok" }, T0 + 20);
    t.tool({ id: "b", state: "running" }, T0 + 30);
    t.tool({ id: "b", state: "failed" }, T0 + 40);
    t.delta("x".repeat(400), T0 + 50);
    expect(t.status({ busy: false, statusLabel: "ready" }, T0 + 12_000)).toEqual({
      outcome: "done",
      elapsedMs: 12_000,
      tools: 2,
      outputChars: 400,
    });
  });

  it("settles as interrupted on the interrupted label", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    expect(t.status({ busy: false, statusLabel: "interrupted" }, T0 + 9_000)).toMatchObject({
      outcome: "interrupted",
      elapsedMs: 9_000,
    });
  });

  it("settles as stopped at the turn limit, and only for the turn that hit it", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    t.tool({ id: "a", state: "running" }, T0 + 10);
    t.message("system", TURN_LIMIT_NOTICE, T0 + 20);
    const limited = t.status({ busy: false, statusLabel: "ready" }, T0 + 18_000);
    expect(limited).toMatchObject({ outcome: "interrupted", reason: "turn limit" });
    expect(formatTurnSettle(limited!)).toBe("■ stopped at the turn limit after 18s");
    t.status({ busy: true, statusLabel: "thinking" }, T0 + 20_000);
    t.delta("done", T0 + 21_000);
    expect(t.status({ busy: false, statusLabel: "ready" }, T0 + 22_000)).toMatchObject({
      outcome: "done",
    });
  });

  it("settles as failed with the reason the controller posted, even when the frame says ready", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    t.message(
      "system",
      "Message failed: the provider rate limited this request.\n[TUI-TURN-001]",
      T0 + 3_000,
    );
    expect(t.status({ busy: false, statusLabel: "ready" }, T0 + 4_000)).toEqual({
      outcome: "failed",
      elapsedMs: 4_000,
      tools: 0,
      outputChars: 0,
      reason: "the provider rate limited this request",
    });
    // The next period starts clean.
    t.status({ busy: true, statusLabel: "thinking" }, T0 + 5_000);
    t.delta("ok", T0 + 5_100);
    expect(t.status({ busy: false, statusLabel: "ready" }, T0 + 8_000)).toMatchObject({
      outcome: "done",
    });
  });

  it("a failure notice followed by more work (a failover re-run) does not decide the outcome", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    t.message(
      "system",
      "Message failed: the provider rate limited this request.\n[TUI-TURN-001]",
      T0 + 1_000,
    );
    t.message(
      "system",
      "⇄ failover — gpt-5 was rate limited; switched to claude-opus-4-8, re-running this turn",
      T0 + 1_100,
    );
    t.delta("answer", T0 + 2_000);
    expect(t.status({ busy: false, statusLabel: "ready" }, T0 + 3_000)).toMatchObject({
      outcome: "done",
    });
  });

  it("keeps the newest reasoning summary for the stale-label check", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    t.thinking("**Reading the loader**", T0 + 1);
    t.thinking("**Reading the loader**\n**Checking the env**", T0 + 2);
    expect(t.snapshot().reasoningLabel).toBe("Checking the env");
    t.status({ busy: false }, T0 + 3);
    t.status({ busy: true }, T0 + 4);
    expect(t.snapshot().reasoningLabel).toBeUndefined();
  });

  it("a failed or error frame is a failure without a reason", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    expect(t.status({ busy: false, statusLabel: "failed" }, T0 + 1)).toMatchObject({
      outcome: "failed",
    });
    expect(t.status({ busy: false }, T0 + 2)).toBeUndefined(); // no second edge
  });

  it("stays quiet for session start-up and for a blink-fast command", () => {
    const boot = createLiveActivityTracker(T0);
    boot.status({ busy: true, statusLabel: "starting" }, T0);
    expect(boot.status({ busy: false, statusLabel: "ready" }, T0 + 5_000)).toBeUndefined();
    boot.status({ busy: true, statusLabel: "compacting context" }, T0 + 6_000);
    expect(boot.status({ busy: false, statusLabel: "ready" }, T0 + 16_000)).toBeUndefined();
    const quick = createLiveActivityTracker(T0);
    quick.status({ busy: true, statusLabel: "running /status" }, T0);
    expect(
      quick.status({ busy: false, statusLabel: "ready" }, T0 + SETTLE_REPORT_MIN_MS - 1),
    ).toBeUndefined();
    quick.status({ busy: true, statusLabel: "running /plan" }, T0 + 10_000);
    expect(
      quick.status({ busy: false, statusLabel: "ready" }, T0 + 10_000 + SETTLE_REPORT_MIN_MS),
    ).toMatchObject({ outcome: "done" });
  });

  it("remembers when each running tool started, for the slow-tool note", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    t.tool({ id: "a", state: "queued" }, T0 + 1);
    t.tool({ id: "a", state: "running" }, T0 + 5);
    t.tool({ id: "b", state: "running" }, T0 + 9);
    t.tool({ id: "a", state: "running" }, T0 + 20); // a repeat keeps the first start
    expect(t.oldestToolSince(["a", "b"])).toBe(T0 + 5);
    expect(t.oldestToolSince(["b"])).toBe(T0 + 9);
    expect(t.oldestToolSince(["zzz"])).toBeUndefined();
    t.tool({ id: "a", state: "ok" }, T0 + 30);
    expect(t.oldestToolSince(["a", "b"])).toBe(T0 + 9);
  });

  it("remembers a provider failover", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    t.message(
      "system",
      "⇄ failover — gpt-5 was rate limited; switched to claude-opus-4-8, re-running this turn",
      T0 + 7,
    );
    expect(t.snapshot().failover).toEqual({
      from: "gpt-5",
      reason: "rate limited",
      to: "claude-opus-4-8",
      at: T0 + 7,
    });
  });

  it("a one-off status notice is not the phase and not data from the model", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    const note =
      "sleep-inhibitor: `systemd-inhibit` unavailable — this machine may sleep during long turns.";
    t.status({ statusLabel: note }, T0 + 500);
    expect(t.snapshot()).toMatchObject({
      phaseLabel: "thinking",
      lastDataAt: T0,
      labelSince: T0,
      statusNotice: { text: note, at: T0 + 500 },
    });
  });

  it("an answered approval resets the silence clock", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    t.touch(T0 + 40_000);
    expect(t.snapshot().lastDataAt).toBe(T0 + 40_000);
  });
});
