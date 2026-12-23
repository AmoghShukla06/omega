import { describe, expect, it } from "vitest";
import {
  DEFAULT_MCP_SUPERVISOR_POLICY,
  McpProcessSupervisor,
  MCP_SUPERVISOR_PROTOCOL,
  ingestMcpBridgeOutcomes,
  mcpBackoffDelayMs,
  mcpBreakerGuidance,
} from "./mcp-supervisor.js";

/** A hand-cranked clock so backoff/cooldown are deterministic. */
function fakeClock(start = 0): { now: () => number; advance: (ms: number) => void; set: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, set: (ms) => { t = ms; } };
}

describe("mcpBackoffDelayMs — exponential, capped", () => {
  it("doubles per failure and caps", () => {
    expect(mcpBackoffDelayMs(0)).toBe(0);
    expect(mcpBackoffDelayMs(1)).toBe(1_000);
    expect(mcpBackoffDelayMs(2)).toBe(2_000);
    expect(mcpBackoffDelayMs(3)).toBe(4_000);
    expect(mcpBackoffDelayMs(20)).toBe(DEFAULT_MCP_SUPERVISOR_POLICY.backoffCapMs);
  });
});

describe("McpProcessSupervisor — 5-state lifecycle", () => {
  it("starting → ready on a successful attempt", () => {
    const clock = fakeClock();
    const sup = new McpProcessSupervisor({ now: clock.now });
    sup.observeAttempt("notion");
    expect(sup.lifecycle("notion")?.state).toBe("starting");
    sup.observeReady("notion", 12);
    const life = sup.lifecycle("notion");
    expect(life?.state).toBe("ready");
    expect(life?.toolCount).toBe(12);
    expect(life?.consecutiveFailures).toBe(0);
    expect(life?.restarts).toBe(0);
    expect(sup.canRetry("notion")).toBe(true);
  });

  it("ready → degraded on a single failure, with a backed-off retry scheduled", () => {
    const clock = fakeClock(10_000);
    const sup = new McpProcessSupervisor({ now: clock.now });
    sup.observeAttempt("notion");
    sup.observeReady("notion", 3);
    sup.observeFailure("notion", "connection refused");
    const life = sup.lifecycle("notion");
    expect(life?.state).toBe("degraded");
    expect(life?.consecutiveFailures).toBe(1);
    expect(life?.lastError).toBe("connection refused");
    // first backoff is 1s; retry not permitted yet, permitted once the clock advances past it.
    expect(life?.retryAfterSeconds).toBe(1);
    expect(sup.canRetry("notion")).toBe(false);
    clock.advance(1_000);
    expect(sup.canRetry("notion")).toBe(true);
  });

  it("degraded → restarting when the next attempt begins after a failure", () => {
    const sup = new McpProcessSupervisor({ now: fakeClock().now });
    sup.observeAttempt("git");
    sup.observeReady("git", 1);
    sup.observeFailure("git", "boom");
    expect(sup.lifecycle("git")?.state).toBe("degraded");
    sup.observeAttempt("git");
    const life = sup.lifecycle("git");
    expect(life?.state).toBe("restarting");
    expect(life?.restarts).toBe(1);
  });

  it("→ dead when the 3-strike breaker trips, refusing retries for the cooldown", () => {
    const clock = fakeClock(0);
    const sup = new McpProcessSupervisor({ now: clock.now });
    sup.observeAttempt("linear");
    sup.observeFailure("linear", "err1");
    sup.observeFailure("linear", "err2");
    expect(sup.lifecycle("linear")?.state).toBe("degraded");
    sup.observeFailure("linear", "err3");
    const dead = sup.lifecycle("linear");
    expect(dead?.state).toBe("dead");
    expect(dead?.breakerOpen).toBe(true);
    expect(dead?.consecutiveFailures).toBe(3);
    // breaker cooldown is 60s; retry refused until it elapses.
    expect(dead?.retryAfterSeconds).toBe(60);
    expect(sup.canRetry("linear")).toBe(false);
    clock.advance(59_000);
    expect(sup.canRetry("linear")).toBe(false);
    clock.advance(1_000);
    expect(sup.canRetry("linear")).toBe(true);
  });

  it("a successful attempt after the breaker cooldown clears everything", () => {
    const clock = fakeClock(0);
    const sup = new McpProcessSupervisor({ now: clock.now });
    sup.observeAttempt("x");
    sup.observeFailure("x");
    sup.observeFailure("x");
    sup.observeFailure("x");
    expect(sup.lifecycle("x")?.state).toBe("dead");
    clock.advance(60_000);
    sup.observeAttempt("x"); // half-open trial
    expect(sup.lifecycle("x")?.state).toBe("restarting");
    sup.observeReady("x", 5);
    const life = sup.lifecycle("x");
    expect(life?.state).toBe("ready");
    expect(life?.breakerOpen).toBe(false);
    expect(life?.consecutiveFailures).toBe(0);
    expect(life?.lastError).toBeUndefined();
  });

  it("a call-time runtime failure degrades a ready server without counting as a spawn restart", () => {
    const sup = new McpProcessSupervisor({ now: fakeClock().now });
    sup.observeAttempt("fs");
    sup.observeReady("fs", 2);
    sup.observeRuntimeFailure("fs", "MCP stdio server exited with code 1");
    const life = sup.lifecycle("fs");
    expect(life?.state).toBe("degraded");
    expect(life?.consecutiveFailures).toBe(1);
    expect(life?.restarts).toBe(0); // no new spawn attempt happened
    // three runtime strikes still open the breaker.
    sup.observeRuntimeFailure("fs", "exited");
    sup.observeRuntimeFailure("fs", "exited");
    expect(sup.lifecycle("fs")?.state).toBe("dead");
  });
});

describe("McpProcessSupervisor — verdicts the model reads", () => {
  it("emits an open-breaker verdict with a do-not-retry instruction", () => {
    const clock = fakeClock(0);
    const sup = new McpProcessSupervisor({ now: clock.now });
    sup.observeAttempt("notion");
    sup.observeFailure("notion", "500");
    sup.observeFailure("notion", "500");
    sup.observeFailure("notion", "500");
    const v = sup.verdict("notion");
    expect(v?.breakerOpen).toBe(true);
    expect(v?.state).toBe("dead");
    expect(v?.retryAfterSeconds).toBe(60);
    expect(v?.guidance).toContain("do not retry for 60s");
    expect(v?.guidance).toContain("3 consecutive failures");
  });

  it("verdicts + lifecycles are sorted by name", () => {
    const sup = new McpProcessSupervisor({ now: fakeClock().now });
    sup.observeAttempt("zed");
    sup.observeReady("zed", 1);
    sup.observeAttempt("acme");
    sup.observeReady("acme", 1);
    expect(sup.verdicts().map((v) => v.name)).toEqual(["acme", "zed"]);
    expect(sup.lifecycles().map((l) => l.name)).toEqual(["acme", "zed"]);
  });

  it("guidance covers every lifecycle state", () => {
    expect(mcpBreakerGuidance({ state: "ready", consecutiveFailures: 0, toolCount: 1 })).toBe("ready — 1 tool bridged");
    expect(mcpBreakerGuidance({ state: "starting", consecutiveFailures: 0 })).toContain("starting");
    expect(mcpBreakerGuidance({ state: "restarting", consecutiveFailures: 2 })).toContain("restarting");
    expect(mcpBreakerGuidance({ state: "degraded", consecutiveFailures: 1, retryAfterSeconds: 2 })).toContain("retry in 2s");
    expect(mcpBreakerGuidance({ state: "dead", consecutiveFailures: 3, retryAfterSeconds: 0 })).toContain("cooldown elapsed");
  });
});

describe("ingestMcpBridgeOutcomes — seed from startup diagnostics", () => {
  it("maps imported → ready and unavailable → failure", () => {
    const sup = new McpProcessSupervisor({ now: fakeClock().now });
    ingestMcpBridgeOutcomes(sup, [
      { name: "ok", status: "imported", toolCount: 4 },
      { name: "bad", status: "unavailable", toolCount: 0, error: "spawn ENOENT" },
    ]);
    expect(sup.lifecycle("ok")?.state).toBe("ready");
    expect(sup.lifecycle("ok")?.toolCount).toBe(4);
    expect(sup.lifecycle("bad")?.state).toBe("degraded");
    expect(sup.lifecycle("bad")?.lastError).toBe("spawn ENOENT");
  });

  it("keeps a server that is still connecting as starting, without a strike", () => {
    const sup = new McpProcessSupervisor({ now: fakeClock().now });
    ingestMcpBridgeOutcomes(sup, [{ name: "slow", status: "unavailable", toolCount: 0, error: "still connecting", connecting: true }]);
    expect(sup.lifecycle("slow")).toMatchObject({ state: "starting", consecutiveFailures: 0 });
    expect(sup.canRetry("slow")).toBe(true);
  });
});

describe("case-insensitive keying + reset", () => {
  it("treats server names case-insensitively but keeps the last display name", () => {
    const sup = new McpProcessSupervisor({ now: fakeClock().now });
    sup.observeAttempt("Notion");
    sup.observeReady("Notion", 1);
    sup.observeRuntimeFailure("notion", "died");
    expect(sup.lifecycle("NOTION")?.state).toBe("degraded");
    sup.reset("notion");
    expect(sup.lifecycle("notion")).toBeUndefined();
  });

  it("exposes the protocol tag", () => {
    expect(MCP_SUPERVISOR_PROTOCOL).toBe("omega-mcp-supervisor/v1");
  });
});
