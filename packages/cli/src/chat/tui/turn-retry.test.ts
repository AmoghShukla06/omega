import { describe, expect, it, vi } from "vitest";
import { createRetryingModelProvider, markModelTransportFinal, ModelProviderOperationDeadlineError, type ModelProvider } from "@omega/core";
import {
  abortableSleep,
  canContinueFromSettledToolCheckpoint,
  canRecoverModelProviderOperationDeadline,
  formatTurnRetryStatus,
  isPostToolProviderContinuationError,
  retryAttemptCost,
  runTurnWithRetry,
  turnRetryReason,
  type TurnRetryWait
} from "./turn-retry.js";

const instantSleep = async (): Promise<void> => {};

function wait(overrides: Partial<TurnRetryWait> = {}): TurnRetryWait {
  return { retry: 1, maxRetries: 2, delayMs: 1200, reason: "rate limited", error: new Error("429"), ...overrides };
}

describe("turnRetryReason", () => {
  it("names rate limits, overload, timeouts, network faults and server errors in plain words", () => {
    expect(turnRetryReason(new Error("429 too many requests"))).toBe("rate limited");
    expect(turnRetryReason(Object.assign(new Error("provider failure"), { status: 429 }))).toBe("rate limited");
    expect(turnRetryReason(new Error("model overloaded"))).toBe("provider overloaded");
    expect(turnRetryReason(new Error("request timed out"))).toBe("timed out");
    expect(turnRetryReason(new Error("fetch failed: ECONNRESET"))).toBe("network error");
    expect(turnRetryReason(new Error("503 Service Unavailable"))).toBe("server error");
    expect(turnRetryReason(Object.assign(new Error("provider failure"), { status: "500" }))).toBe("server error");
  });
  it("reads a typed transport code when the message names no cause", () => {
    expect(turnRetryReason(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }))).toBe("network error");
  });
  it("falls back to a generic-but-true label", () => {
    expect(turnRetryReason(new Error("please try again"))).toBe("transient error");
  });
});

describe("formatTurnRetryStatus", () => {
  it("renders the HUD line from the design copy", () => {
    expect(formatTurnRetryStatus(wait())).toBe("↻ retrying 1/2 — rate limited, waiting 1.2s");
  });
  it("drops the trailing .0 on whole-second waits", () => {
    expect(formatTurnRetryStatus(wait({ retry: 2, delayMs: 2000, reason: "server error" })))
      .toBe("↻ retrying 2/2 — server error, waiting 2s");
    expect(formatTurnRetryStatus(wait({ delayMs: 250, reason: "network error" })))
      .toBe("↻ retrying 1/2 — network error, waiting 0.3s");
  });
  it("shows the bounded retry window countdown without changing the normal HUD copy", () => {
    expect(formatTurnRetryStatus(wait({ retry: 4, maxRetries: 3, delayMs: 500, windowRemainingMs: 3500 })))
      .toBe("↻ retrying 4 — rate limited, waiting 0.5s, 3.5s left");
  });
});

describe("runTurnWithRetry", () => {
  it("passes a first-try success straight through (no retry callbacks)", async () => {
    const run = vi.fn(async () => "ok");
    const onRetryWait = vi.fn();
    const out = await runTurnWithRetry({ run, maxRetries: 2, signal: new AbortController().signal, onRetryWait, sleep: instantSleep });
    expect(out).toBe("ok");
    expect(run).toHaveBeenCalledTimes(1);
    expect(onRetryWait).not.toHaveBeenCalled();
  });

  it("retries a transient failure with the retry-policy backoff, then succeeds", async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error("429 too many requests"))
      .mockResolvedValueOnce("recovered");
    const slept: number[] = [];
    const waits: TurnRetryWait[] = [];
    const onRetryResume = vi.fn();
    const out = await runTurnWithRetry({
      run,
      maxRetries: 2,
      signal: new AbortController().signal,
      sleep: async (ms) => { slept.push(ms); },
      onRetryWait: (w) => waits.push(w),
      onRetryResume
    });
    expect(out).toBe("recovered");
    expect(run).toHaveBeenCalledTimes(2);
    expect(slept).toEqual([500]); // retryDelayMs(1) — reused from core transport policy
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ retry: 1, maxRetries: 2, delayMs: 500, reason: "rate limited" });
    expect(onRetryResume).toHaveBeenCalledTimes(1);
  });

  it("exhausts the budget and rethrows the last error (falls through to classified copy)", async () => {
    const boom = new Error("503 Service Unavailable");
    const run = vi.fn(async () => { throw boom; });
    const slept: number[] = [];
    await expect(runTurnWithRetry({
      run, maxRetries: 2, signal: new AbortController().signal,
      sleep: async (ms) => { slept.push(ms); }
    })).rejects.toBe(boom);
    expect(run).toHaveBeenCalledTimes(3); // first attempt + 2 retries
    expect(slept).toEqual([500, 1000]); // exponential backoff from core retry-policy
  });

  it("never retries fatal classes (auth / content-policy / abort)", async () => {
    for (const message of ["401 Unauthorized: invalid api key", "content_policy safety rejection", "AbortError: operation aborted"]) {
      const run = vi.fn(async () => { throw new Error(message); });
      const onRetryWait = vi.fn();
      await expect(runTurnWithRetry({ run, maxRetries: 2, signal: new AbortController().signal, onRetryWait, sleep: instantSleep }))
        .rejects.toThrow(message);
      expect(run).toHaveBeenCalledTimes(1);
      expect(onRetryWait).not.toHaveBeenCalled();
    }
  });

  it("honors maxRetries 0 (retry disabled)", async () => {
    const run = vi.fn(async () => { throw new Error("429"); });
    await expect(runTurnWithRetry({ run, maxRetries: 0, signal: new AbortController().signal, sleep: instantSleep }))
      .rejects.toThrow("429");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("reopens an exhausted transport pass inside the bounded retry window without a recovery hook", async () => {
    let calls = 0;
    const physical: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      generate: async () => {
        calls += 1;
        if (calls <= 2) throw Object.assign(new Error("503 Service Unavailable"), { status: 503 });
        return { content: "recovered" } as never;
      },
    };
    const provider = createRetryingModelProvider(physical, {
      maxRetries: 1,
      baseDelayMs: 0,
      maxDelayMs: 0,
      jitter: "none",
      resendGatewayErrorStatus: true,
      sleep: async () => undefined,
    });
    const run = vi.fn(async () => provider.generate({ messages: [{ role: "user", content: "hi" }] } as never));
    const waits: TurnRetryWait[] = [];
    await expect(runTurnWithRetry({
      run,
      maxRetries: 1,
      retryWindowMs: 1000,
      signal: new AbortController().signal,
      now: () => 0,
      sleep: instantSleep,
      onRetryWait: (wait) => waits.push(wait),
    })).resolves.toMatchObject({ content: "recovered" });
    expect(run).toHaveBeenCalledTimes(2);
    expect(calls).toBe(3); // one wrapped pass, then one fresh pass in the window
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ retry: 1, maxRetries: 1, windowRemainingMs: 1000 });
  });

  it("does not reopen a transport final that spent no inner retry", async () => {
    const final = markModelTransportFinal(Object.assign(new Error("503 Service Unavailable"), { status: 503 }));
    const run = vi.fn(async () => { throw final; });
    await expect(runTurnWithRetry({
      run,
      maxRetries: 1,
      retryWindowMs: 1000,
      signal: new AbortController().signal,
      planRecovery: () => ({ retry: false, retryWindow: true }),
      sleep: instantSleep,
    })).rejects.toBe(final);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps a trace-free turn pending through recovery and reports elapsed wait at the deadline", async () => {
    let clock = 0;
    const run = vi.fn(async () => { throw new Error("503 Service Unavailable"); });
    const waits: TurnRetryWait[] = [];
    const slept: number[] = [];
    await expect(runTurnWithRetry({
      run,
      maxRetries: 1,
      retryWindowMs: 1200,
      signal: new AbortController().signal,
      planRecovery: () => ({ retry: false, retryWindow: true }),
      delayFor: () => 500,
      now: () => clock,
      sleep: async (ms) => { slept.push(ms); clock += ms; },
      onRetryWait: (wait) => waits.push(wait),
    })).rejects.toMatchObject({
      name: "TurnRetryWindowExpiredError",
      elapsedMs: 1200,
      message: "Provider remained unavailable after waiting 1.2s; retry window expired.",
    });
    expect(run).toHaveBeenCalledTimes(3);
    expect(slept).toEqual([500, 500, 200]);
    expect(waits.map((wait) => wait.windowRemainingMs)).toEqual([1200, 700, 200]);
    expect(waits.every((wait) => wait.retry > wait.maxRetries || wait.retry === 1)).toBe(true);
  });

  it("recovers before the bounded window closes, but never opens it for a traced attempt", async () => {
    let clock = 0;
    const run = vi.fn()
      .mockRejectedValueOnce(new Error("429 too many requests"))
      .mockResolvedValueOnce("recovered");
    const out = await runTurnWithRetry({
      run,
      maxRetries: 1,
      retryWindowMs: 1000,
      signal: new AbortController().signal,
      planRecovery: () => ({ retry: false, retryWindow: true }),
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });
    expect(out).toBe("recovered");
    expect(run).toHaveBeenCalledTimes(2);

    const traced = vi.fn(async () => { throw new Error("503 Service Unavailable"); });
    await expect(runTurnWithRetry({
      run: traced,
      maxRetries: 1,
      retryWindowMs: 1000,
      signal: new AbortController().signal,
      attemptLeftNoTrace: () => false,
      planRecovery: () => ({ retry: false, retryWindow: true }),
      sleep: instantSleep,
    })).rejects.toThrow("503 Service Unavailable");
    expect(traced).toHaveBeenCalledTimes(1);
  });

  it("does not retry when the failed attempt left a trace (streamed text / executed tools)", async () => {
    const run = vi.fn(async () => { throw new Error("429 too many requests"); });
    const onRetryWait = vi.fn();
    await expect(runTurnWithRetry({
      run, maxRetries: 2, signal: new AbortController().signal,
      attemptLeftNoTrace: () => false, onRetryWait, sleep: instantSleep
    })).rejects.toThrow("429");
    expect(run).toHaveBeenCalledTimes(1);
    expect(onRetryWait).not.toHaveBeenCalled();
  });

  it("an abort during the retry wait stops instantly — no re-run, original error surfaces", async () => {
    const boom = new Error("429 too many requests");
    const run = vi.fn(async () => { throw boom; });
    const controller = new AbortController();
    const onRetryResume = vi.fn();
    await expect(runTurnWithRetry({
      run, maxRetries: 2, signal: controller.signal,
      sleep: async () => { controller.abort(); }, // Esc lands mid-wait
      onRetryResume
    })).rejects.toBe(boom);
    expect(run).toHaveBeenCalledTimes(1);
    expect(onRetryResume).not.toHaveBeenCalled();
  });

  it("an abort before the failure lands is not retried", async () => {
    const controller = new AbortController();
    const run = vi.fn(async () => { controller.abort(); throw new Error("fetch failed"); });
    await expect(runTurnWithRetry({ run, maxRetries: 2, signal: controller.signal, sleep: instantSleep }))
      .rejects.toThrow("fetch failed");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("never lets a recovery hook replay a structurally non-replayable failure", async () => {
    const streamFailure = Object.assign(new Error("response stream disconnected"), {
      name: "CodexTransportError",
      code: "CODEX_TRANSPORT_STREAM_DISCONNECTED",
      phase: "stream",
      replaySafe: false,
      retryable: false,
    });
    const wrapped = new Error("runtime failed", { cause: streamFailure });
    const run = vi.fn(async () => { throw wrapped; });
    const planRecovery = vi.fn(() => ({ retry: true }));

    await expect(runTurnWithRetry({
      run,
      maxRetries: 2,
      signal: new AbortController().signal,
      planRecovery,
      sleep: instantSleep,
    })).rejects.toBe(wrapped);

    expect(run).toHaveBeenCalledTimes(1);
    expect(planRecovery).not.toHaveBeenCalled();
    expect(isPostToolProviderContinuationError(wrapped)).toBe(true);
  });

  it("counts inner pre-header POST attempts against the same retry cap", async () => {
    const requestFailure = Object.assign(new Error("request transport failed"), {
      name: "CodexTransportError",
      code: "CODEX_TRANSPORT_REQUEST_FAILED",
      phase: "request",
      replaySafe: true,
      retryable: true,
      attempts: 2,
      requestAttempts: 2
    });
    expect(retryAttemptCost(requestFailure)).toBe(2);

    const run = vi.fn()
      .mockRejectedValueOnce(requestFailure)
      .mockResolvedValueOnce("recovered");
    const waits: TurnRetryWait[] = [];
    await expect(runTurnWithRetry({
      run,
      maxRetries: 2,
      signal: new AbortController().signal,
      sleep: instantSleep,
      onRetryWait: (entry) => waits.push(entry)
    })).resolves.toBe("recovered");
    expect(run).toHaveBeenCalledTimes(2);
    expect(waits[0]).toMatchObject({ retry: 2, maxRetries: 2, delayMs: 1000 });

    const exhausted = vi.fn(async () => { throw { ...requestFailure, attempts: 3 }; });
    await expect(runTurnWithRetry({
      run: exhausted,
      maxRetries: 2,
      signal: new AbortController().signal,
      sleep: instantSleep
    })).rejects.toMatchObject({ phase: "request", attempts: 3 });
    expect(exhausted).toHaveBeenCalledTimes(1);
  });

  it("treats a non-finite retry budget as disabled", async () => {
    const run = vi.fn(async () => { throw new Error("503 Service Unavailable"); });
    await expect(runTurnWithRetry({
      run,
      maxRetries: Number.POSITIVE_INFINITY,
      signal: new AbortController().signal,
      sleep: instantSleep
    })).rejects.toThrow("503 Service Unavailable");
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("canRecoverModelProviderOperationDeadline", () => {
  const deadline = new ModelProviderOperationDeadlineError("fixture", "stream", 300_000);
  const recoverable = {
    error: deadline,
    toolsStarted: 2,
    toolsSettled: 2,
    activeEpoch: true,
    userAborted: false,
  } as const;

  it("allows only an active, non-aborted, fully settled post-tool checkpoint", () => {
    expect(canRecoverModelProviderOperationDeadline(recoverable)).toBe(true);
    expect(canRecoverModelProviderOperationDeadline({ ...recoverable, toolsStarted: 0, toolsSettled: 0 })).toBe(false);
    expect(canRecoverModelProviderOperationDeadline({ ...recoverable, toolsSettled: 1 })).toBe(false);
    expect(canRecoverModelProviderOperationDeadline({ ...recoverable, activeEpoch: false })).toBe(false);
    expect(canRecoverModelProviderOperationDeadline({ ...recoverable, userAborted: true })).toBe(false);
    expect(canRecoverModelProviderOperationDeadline({ ...recoverable, error: new Error("ordinary timeout") })).toBe(false);
  });

  it("recognizes the stable code through a runtime cause wrapper", () => {
    expect(canRecoverModelProviderOperationDeadline({
      ...recoverable,
      error: new Error("model provider failed", { cause: deadline }),
    })).toBe(true);
  });
});

describe("runTurnWithRetry — recovery hook", () => {
  it("lets the hook OWN the decision: retries a fatal, traced failure the ordinary retry gate would reject", async () => {
    // A non-transient error with a trace — the ordinary retry gate would rethrow immediately; the hook recovers it
    // (this is how resume recovers PAST the no-trace line, and failover retries a switched provider).
    const run = vi.fn()
      .mockRejectedValueOnce(new Error("401 fatal + traced"))
      .mockResolvedValueOnce("resumed");
    const attempts: number[] = [];
    const out = await runTurnWithRetry({
      run,
      maxRetries: 2,
      signal: new AbortController().signal,
      attemptLeftNoTrace: () => false,
      planRecovery: (a) => { attempts.push(a.retry); return { retry: true }; },
      sleep: instantSleep
    });
    expect(out).toBe("resumed");
    expect(run).toHaveBeenCalledTimes(2);
    expect(attempts).toEqual([1]);
  });

  it("rethrows when the hook declines (retry:false)", async () => {
    const boom = new Error("429 too many requests");
    const run = vi.fn(async () => { throw boom; });
    const planRecovery = vi.fn(() => ({ retry: false }));
    await expect(runTurnWithRetry({ run, maxRetries: 2, signal: new AbortController().signal, planRecovery, sleep: instantSleep }))
      .rejects.toBe(boom);
    expect(run).toHaveBeenCalledTimes(1);
    expect(planRecovery).toHaveBeenCalledTimes(1);
  });

  it("hands the hook the true no-trace verdict", async () => {
    const run = vi.fn(async () => { throw new Error("429"); });
    const seen: boolean[] = [];
    await expect(runTurnWithRetry({
      run, maxRetries: 1, signal: new AbortController().signal,
      attemptLeftNoTrace: () => true,
      planRecovery: (a) => { seen.push(a.attemptLeftNoTrace); return { retry: false }; },
      sleep: instantSleep
    })).rejects.toThrow("429");
    expect(seen).toEqual([true]);
  });

  it("keeps abort + budget with the loop — the hook never runs past the budget", async () => {
    const run = vi.fn(async () => { throw new Error("429"); });
    const planRecovery = vi.fn(() => ({ retry: true }));
    await expect(runTurnWithRetry({ run, maxRetries: 1, signal: new AbortController().signal, planRecovery, sleep: instantSleep }))
      .rejects.toThrow("429");
    expect(run).toHaveBeenCalledTimes(2); // first attempt + 1 retry, then budget stops it
    expect(planRecovery).toHaveBeenCalledTimes(1); // only consulted while budget remained
  });

  it("keeps abort with the loop — the hook is not consulted on an already-aborted signal", async () => {
    const controller = new AbortController();
    const run = vi.fn(async () => { controller.abort(); throw new Error("429"); });
    const planRecovery = vi.fn(() => ({ retry: true }));
    await expect(runTurnWithRetry({ run, maxRetries: 2, signal: controller.signal, planRecovery, sleep: instantSleep }))
      .rejects.toThrow("429");
    expect(run).toHaveBeenCalledTimes(1);
    expect(planRecovery).not.toHaveBeenCalled();
  });
});

describe("abortableSleep", () => {
  it("resolves instantly when the signal aborts mid-wait", async () => {
    const controller = new AbortController();
    const sleeping = abortableSleep(60_000, controller.signal);
    controller.abort();
    await expect(sleeping).resolves.toBeUndefined();
  });

  it("resolves instantly on an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(abortableSleep(60_000, controller.signal)).resolves.toBeUndefined();
  });

  it("resolves after the timeout elapses", async () => {
    vi.useFakeTimers();
    try {
      const sleeping = abortableSleep(250, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(250);
      await expect(sleeping).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("isPostToolProviderContinuationError — settled checkpoint continuation", () => {
  /**
   * The exact failure that ended nine corpus-10k attempts across six families after 13–41
   * already-settled tool calls: a poisoned pooled HTTP/2 session surfacing as a request-phase
   * `CodexTransportError` with `replaySafe:false` and NO cause code
   * ("TLS record integrity failure cause_name=Error").
   */
  const poisonedPooledSession = (): Error => Object.assign(
    new Error("Codex request transport failed before response headers after 1 attempt(s) "
      + "(body_bytes=108226 input_items=48 tools=11 instructions_chars=13691): TLS record integrity failure"),
    {
      name: "CodexTransportError",
      code: "CODEX_TRANSPORT_REQUEST_FAILED",
      phase: "request",
      replaySafe: false,
      retryable: false,
      attempts: 1,
      requestAttempts: 1
    }
  );

  it("admits a request-phase transport failure so a settled checkpoint can continue", () => {
    expect(isPostToolProviderContinuationError(poisonedPooledSession())).toBe(true);
    expect(isPostToolProviderContinuationError(new Error("runtime failed", { cause: poisonedPooledSession() })))
      .toBe(true);
  });

  it("still admits the stream-phase failure it always did", () => {
    const streamFailure = Object.assign(new Error("response stream disconnected"), {
      name: "CodexTransportError",
      code: "CODEX_TRANSPORT_STREAM_DISCONNECTED",
      phase: "stream",
      replaySafe: false,
      retryable: false
    });
    expect(isPostToolProviderContinuationError(streamFailure)).toBe(true);
  });

  it("does NOT relax the replay rule: the same failure still refuses a whole-turn rerun", async () => {
    const failure = poisonedPooledSession();
    const run = vi.fn(async () => { throw failure; });
    const planRecovery = vi.fn(() => ({ retry: true }));
    await expect(runTurnWithRetry({
      run,
      maxRetries: 3,
      signal: new AbortController().signal,
      planRecovery,
      sleep: instantSleep
    })).rejects.toBe(failure);
    expect(run).toHaveBeenCalledTimes(1);
    expect(planRecovery).not.toHaveBeenCalled();
  });

  it("refuses a user abort", () => {
    const aborted = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(isPostToolProviderContinuationError(aborted)).toBe(false);
    expect(isPostToolProviderContinuationError(new Error("wrapped", { cause: aborted }))).toBe(false);
    expect(isPostToolProviderContinuationError(
      Object.assign(new Error("aborted"), { code: "UND_ERR_ABORTED" })
    )).toBe(false);
  });

  it("refuses a semantic provider rejection that a continuation could never fix", () => {
    const badRequest = Object.assign(new Error("400 Unsupported parameter: temperature"), { status: 400 });
    expect(isPostToolProviderContinuationError(badRequest)).toBe(false);
    const authFailure = Object.assign(new Error("401 authentication_error"), { status: 401 });
    expect(isPostToolProviderContinuationError(authFailure)).toBe(false);
  });
});

describe("canContinueFromSettledToolCheckpoint — the controller's actual gate", () => {
  const poisonedPooledSession = Object.assign(
    new Error("Codex request transport failed before response headers after 1 attempt(s): TLS record integrity failure"),
    {
      name: "CodexTransportError",
      code: "CODEX_TRANSPORT_REQUEST_FAILED",
      phase: "request",
      replaySafe: false,
      retryable: false,
      attempts: 1,
      requestAttempts: 1
    }
  );

  const settled = {
    error: poisonedPooledSession,
    toolsStarted: 25,
    toolsSettled: 25,
    activeEpoch: true,
    userAborted: false
  };

  it("continues the turn that used to die after 25 settled tool calls", () => {
    expect(canContinueFromSettledToolCheckpoint(settled)).toBe(true);
  });

  it("refuses a tool still in flight — that is not a checkpoint", () => {
    expect(canContinueFromSettledToolCheckpoint({ ...settled, toolsSettled: 24 })).toBe(false);
  });

  it("refuses before any tool has settled — nothing to continue FROM", () => {
    expect(canContinueFromSettledToolCheckpoint({ ...settled, toolsStarted: 0, toolsSettled: 0 })).toBe(false);
  });

  it("refuses a user abort and a superseded epoch", () => {
    expect(canContinueFromSettledToolCheckpoint({ ...settled, userAborted: true })).toBe(false);
    expect(canContinueFromSettledToolCheckpoint({ ...settled, activeEpoch: false })).toBe(false);
  });

  it("refuses a semantic rejection a continuation could not fix", () => {
    const badRequest = Object.assign(new Error("400 Unsupported parameter"), { status: 400 });
    expect(canContinueFromSettledToolCheckpoint({ ...settled, error: badRequest })).toBe(false);
  });
});
