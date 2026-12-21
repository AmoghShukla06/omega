import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider } from "./types.js";

// finding 6: a provider's Retry-After must not park a durable run for years.
const agent: AgentSpec = { id: "retry-cap", name: "Retry cap", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };
const epoch = Date.parse("2026-06-01T00:00:00Z");
const retry = { maxAttempts: 2, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };
const TEN_YEARS_MS = 10 * 365 * 24 * 60 * 60 * 1000;

function maxRetryAfterMs(): unknown {
  return (runs as Record<string, unknown>).MAX_DURABLE_RUN_RETRY_AFTER_MS;
}

function fixture(store: runs.DurableRunStore, generate: ModelProvider["generate"]) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    trace,
    providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate }),
    tools: new ToolRegistry()
  });
  return new runs.DurableRunController({ store, runtime, trace });
}

function notBeforeOf(record: runs.DurableRunRecord): number {
  const state = (record.metadata as Record<string, unknown> | undefined)?.durableRunRetry as Record<string, unknown> | undefined;
  const notBefore = state?.notBefore;
  expect(typeof notBefore).toBe("string");
  return Date.parse(notBefore as string);
}

const hugeRetryAfter: Array<[string, () => Error]> = [
  ["a retry-after header of 999999999 seconds", () =>
    Object.assign(new ModelProviderHttpError("busy", 429), { headers: { "retry-after": "999999999" } })],
  ["a response Headers retry-after of 999999999 seconds", () =>
    Object.assign(new ModelProviderHttpError("busy", 429), { response: { headers: new Headers({ "retry-after": "999999999" }) } })],
  ["retryAfterMs of ten years", () => new ModelProviderHttpError("busy", 429, TEN_YEARS_MS)],
  ["a retry-after HTTP date far in the future", () =>
    Object.assign(new ModelProviderHttpError("busy", 429), { headers: { "retry-after": "Fri, 01 Jan 2100 00:00:00 GMT" } })]
];

describe.each(["memory", "file"] as const)("durable run Retry-After cap (%s)", (kind) => {
  let dir: string | undefined;
  let reopen: () => runs.DurableRunStore;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
    if (kind === "memory") {
      const store = new runs.InMemoryDurableRunStore();
      reopen = () => store;
    } else {
      dir = await mkdtemp(join(tmpdir(), "omega-retry-cap-"));
      const file = join(dir, "runs.json");
      reopen = () => new runs.FileDurableRunStore(file);
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("exports MAX_DURABLE_RUN_RETRY_AFTER_MS as 15 minutes", () => {
    expect(maxRetryAfterMs()).toBe(900_000);
  });

  it.each(hugeRetryAfter)("clamps %s to MAX_DURABLE_RUN_RETRY_AFTER_MS", async (_label, makeError) => {
    expect(maxRetryAfterMs()).toBe(900_000);
    const cap = maxRetryAfterMs() as number;
    const generate = vi.fn<ModelProvider["generate"]>()
      .mockRejectedValueOnce(makeError())
      .mockResolvedValue({ content: "done" });
    const worker = fixture(reopen(), generate);
    const failedAt = Date.now();
    const queued = await worker.start(agent, { input: "go" }, { retry });
    expect(queued.status).toBe("queued");
    const notBefore = notBeforeOf(queued);
    expect(notBefore - failedAt).toBeLessThanOrEqual(cap);
    expect(notBefore - failedAt).toBeGreaterThanOrEqual(retry.backoffMs);
    // The persisted record carries the same clamped eligibility time.
    const stored = await reopen().get(queued.id);
    expect(stored === undefined ? Number.NaN : notBeforeOf(stored)).toBe(notBefore);
    // Once the cap has elapsed, the retried attempt runs and completes.
    vi.setSystemTime(failedAt + cap);
    expect(await fixture(reopen(), generate).dispatchNext()).toMatchObject({ id: queued.id, status: "succeeded", output: { content: "done" } });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("still honours a small Retry-After below the cap", async () => {
    expect(maxRetryAfterMs()).toBe(900_000);
    const generate = vi.fn<ModelProvider["generate"]>()
      .mockRejectedValueOnce(Object.assign(new ModelProviderHttpError("busy", 429), { headers: { "retry-after": "2" } }))
      .mockResolvedValue({ content: "done" });
    const worker = fixture(reopen(), generate);
    const failedAt = Date.now();
    const queued = await worker.start(agent, { input: "go" }, { retry });
    expect(queued.status).toBe("queued");
    const notBefore = notBeforeOf(queued);
    expect(notBefore - failedAt).toBeGreaterThanOrEqual(2_000);
    expect(notBefore - failedAt).toBeLessThanOrEqual(900_000);
    vi.setSystemTime(failedAt + 1_999);
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
    vi.setSystemTime(notBefore);
    expect(await worker.dispatchNext()).toMatchObject({ id: queued.id, status: "succeeded" });
    expect(generate).toHaveBeenCalledTimes(2);
  });
});
