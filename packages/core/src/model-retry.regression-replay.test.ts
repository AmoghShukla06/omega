import { describe, expect, it } from "vitest";
import { createRetryingModelProvider, isModelTransportFinal } from "./model-retry.js";
import { isRefusedModelRequest, ModelProviderHttpError, modelProviderHttpError, retryAfterMsFromHeaders } from "./model-provider-http-error.js";
import { createSpendBudgetedModelProvider } from "./spend-budget.js";
import { completed, ledger, physical, REQUEST, reply, wire } from "./t0-replay.fixture.js";

// R4: sanitized transport-shape replay, NOT a byte-exact replay of private tau2 conversations.
// Lane classifier/denominator joining belongs to T1TRIAGE; this suite proves the core transport boundary.
describe("T0 R4 bounded transport replay", () => {
  it("R4 200 then 502,502 retains the successful task and the typed failed task", async () => {
    const { provider: raw, bodies } = wire([
      () => Response.json(reply()),
      () => Response.json({ error: { message: "fixture bad gateway" } }, { status: 502 }),
      () => Response.json({ error: { message: "fixture bad gateway" } }, { status: 502 })
    ]);
    const waits: number[] = [];
    const provider = createRetryingModelProvider(raw, { maxRetries: 1, baseDelayMs: 50, maxDelayMs: 100, jitter: "none",
      sleep: async (ms) => { waits.push(ms); }, isAdditionalReplaySafe: isRefusedModelRequest });
    const rows: Array<{ id: string; response?: unknown; error?: unknown }> = [];
    for (const id of ["task-200", "task-502"]) {
      rows.push(await provider.generate(REQUEST).then((response) => ({ id, response }), (error: unknown) => ({ id, error })));
    }
    expect(rows.map((row) => row.id)).toEqual(["task-200", "task-502"]);
    expect(rows[0]?.response).toMatchObject({ content: "done" });
    expect(rows[1]?.error).toBeInstanceOf(ModelProviderHttpError);
    expect(rows[1]?.error).toMatchObject({ status: 502 });
    expect(isModelTransportFinal(rows[1]?.error)).toBe(true);
    expect(bodies).toHaveLength(3);
    expect(waits).toEqual([50]);
  });

  it("R4 typed TLS ambiguity preserves the original error without replay", async () => {
    const tls = Object.assign(new Error("fixture TLS transport"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    let calls = 0;
    const waits: number[] = [];
    const provider = createRetryingModelProvider(physical(async () => { calls++; throw tls; }), {
      maxRetries: 3, sleep: async (ms) => { waits.push(ms); }
    });
    await expect(provider.generate(REQUEST)).rejects.toBe(tls);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it("R4 explicitly pre-dispatch TLS failure retries once and completes", async () => {
    // A handshake alert can clear on a new connection, so a replay-safe one is sent again.
    const tls = Object.assign(new Error("fixture pre-dispatch TLS"), { code: "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR", replaySafe: true });
    let calls = 0;
    const waits: number[] = [];
    const provider = createRetryingModelProvider(physical(async () => { if (++calls === 1) throw tls; return completed(); }), {
      maxRetries: 1, baseDelayMs: 25, jitter: "none", sleep: async (ms) => { waits.push(ms); }
    });
    await expect(provider.generate(REQUEST)).resolves.toMatchObject({ content: "done" });
    expect(calls).toBe(2);
    expect(waits).toEqual([25]);
  });

  it("R4 a replay-safe certificate verification failure is not sent again", async () => {
    // Waiting cannot repair a certificate that does not match the host: even marked replay-safe, it ends the call.
    const tls = Object.assign(new Error("fixture pre-dispatch certificate"), { code: "ERR_TLS_CERT_ALTNAME_INVALID", replaySafe: true });
    let calls = 0;
    const waits: number[] = [];
    const provider = createRetryingModelProvider(physical(async () => { calls++; throw tls; }), {
      maxRetries: 3, baseDelayMs: 25, jitter: "none", sleep: async (ms) => { waits.push(ms); }
    });
    await expect(provider.generate(REQUEST)).rejects.toBe(tls);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it("R4 429 Retry-After advances the injected clock and releases the refused hold", async () => {
    const error = await modelProviderHttpError("fixture", new Response("rate limited", { status: 429, headers: { "retry-after": "2" } }));
    let clock = 0;
    let calls = 0;
    const { value } = ledger();
    const provider = createSpendBudgetedModelProvider(createRetryingModelProvider(physical(async () => {
      if (++calls === 1) throw error;
      return completed();
    }), { maxRetries: 1, jitter: "none", sleep: async (ms) => { clock += ms; }, isAdditionalReplaySafe: isRefusedModelRequest }), value);
    await provider.generate(REQUEST);
    expect(clock).toBe(2000);
    expect(calls).toBe(2);
    expect(value.snapshot().totalTokens).toBe(15);
  });

  it("R4 over-limit Retry-After is terminal without a wait", async () => {
    const error = new ModelProviderHttpError("fixture rate limited", 429, 60_001);
    let calls = 0;
    const waits: number[] = [];
    const provider = createRetryingModelProvider(physical(async () => { calls++; throw error; }), {
      maxRetries: 3, maxRetryAfterMs: 60_000, sleep: async (ms) => { waits.push(ms); }, isAdditionalReplaySafe: isRefusedModelRequest
    });
    await expect(provider.generate(REQUEST)).rejects.toBe(error);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it("R4 abort during Retry-After causes no second physical request", async () => {
    const controller = new AbortController();
    const abort = new Error("fixture caller cancelled");
    const refusal = new ModelProviderHttpError("fixture rate limited", 429, 2000);
    let calls = 0;
    let resumes = 0;
    const provider = createRetryingModelProvider(physical(async () => { calls++; throw refusal; }), {
      maxRetries: 2, isAdditionalReplaySafe: isRefusedModelRequest,
      sleep: async () => { controller.abort(abort); }, onRetryResume: () => { resumes++; }
    });
    await expect(provider.generate({ ...REQUEST, signal: controller.signal })).rejects.toBe(abort);
    expect(calls).toBe(1);
    expect(resumes).toBe(0);
  });

  it("R4 Retry-After dates use the supplied clock, not wall-clock sleeps", () => {
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after": new Date(4000).toUTCString() }), 1000)).toBe(3000);
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after": "-1" }), 1000)).toBeUndefined();
  });
});
