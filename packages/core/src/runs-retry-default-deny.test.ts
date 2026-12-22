import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelProviderHttpError, modelRequestDispatchState } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider } from "./types.js";

// run-level retry is default-deny. Only a positive retryable class re-queues a failed attempt.
const agent: AgentSpec = { id: "deny", name: "Deny", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };
const epoch = Date.parse("2026-06-01T00:00:00Z");
const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };

type ErrorClass = new (message?: string, options?: { cause?: unknown }) => Error;

function retryableClass(): ErrorClass {
  const Retryable = (runs as Record<string, unknown>).Retryable;
  expect(typeof Retryable, "runs.Retryable must be an exported class").toBe("function");
  return Retryable as ErrorClass;
}

function fixture(store: runs.DurableRunStore, generate: ModelProvider["generate"]) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    trace,
    providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate }),
    tools: new ToolRegistry(),
    modelRetry: false
  });
  return new runs.DurableRunController({ store, runtime, trace });
}

describe.each(["memory", "file"] as const)("durable run retry is default-deny (%s)", (kind) => {
  let dir: string | undefined;
  let reopen: () => runs.DurableRunStore;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
    if (kind === "memory") {
      const store = new runs.InMemoryDurableRunStore();
      reopen = () => store;
    } else {
      dir = await mkdtemp(join(tmpdir(), "omega-default-deny-"));
      const file = join(dir, "runs.json");
      reopen = () => new runs.FileDurableRunStore(file);
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function expectTerminal(error: () => Error, message: string) {
    const generate = vi.fn<ModelProvider["generate"]>(async () => { throw error(); });
    const worker = fixture(reopen(), generate);
    const started = await worker.start(agent, { input: "go" }, { retry });
    expect(started, "an unclassified or terminal error must fail the run on attempt 1").toMatchObject({ status: "failed", error: message });
    expect(generate).toHaveBeenCalledTimes(1);
    vi.setSystemTime(epoch + 60_000);
    expect(await worker.dispatchNext(), "no queued retry record may remain").toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await reopen().get(started.id)).toMatchObject({ status: "failed", error: message });
  }

  async function expectRetriedThenSucceeds(error: () => Error) {
    const generate = vi.fn<ModelProvider["generate"]>()
      .mockImplementationOnce(async () => { throw error(); })
      .mockResolvedValue({ content: "done" });
    const worker = fixture(reopen(), generate);
    const queued = await worker.start(agent, { input: "go" }, { retry });
    expect(queued, "a positive retryable class must re-queue the run").toMatchObject({ status: "queued", metadata: { durableRunRetry: { attempt: 2 } } });
    expect(generate).toHaveBeenCalledTimes(1);
    const notBefore = Date.parse((queued.metadata as { durableRunRetry: { notBefore: string } }).durableRunRetry.notBefore);
    expect(notBefore).toBeGreaterThanOrEqual(epoch);
    vi.setSystemTime(notBefore);
    expect(await fixture(reopen(), generate).dispatchNext()).toMatchObject({ id: queued.id, status: "succeeded", output: { content: "done" } });
    expect(generate).toHaveBeenCalledTimes(2);
  }

  it("fails a plain Error('connection reset') on the first attempt despite retry.maxAttempts 3", async () => {
    await expectTerminal(() => new Error("connection reset"), "connection reset");
  });

  it("retries an instance of the exported Retryable class and succeeds on attempt 2", async () => {
    const Retryable = retryableClass();
    const probe = new Retryable("transient upstream");
    expect(probe).toBeInstanceOf(Error);
    expect(probe.name).toBe("Retryable");
    await expectRetriedThenSucceeds(() => new Retryable("transient upstream"));
  });

  it("retries an HTTP 429 ModelProviderHttpError and succeeds on attempt 2", async () => {
    await expectRetriedThenSucceeds(() => new ModelProviderHttpError("Model provider script failed: 429 slow down", 429));
  });

  it("retries a 5xx marked replaySafe true and succeeds on attempt 2", async () => {
    await expectRetriedThenSucceeds(() => {
      const error = new ModelProviderHttpError("Model provider script failed: 500 internal", 500);
      Object.defineProperty(error, "replaySafe", { value: true, enumerable: true });
      return error;
    });
  });

  it("retries a model request proven not sent and succeeds on attempt 2", async () => {
    const notSent = () => new ModelProviderHttpError("Model provider script failed: 500 internal", 500,
      undefined, undefined, undefined, undefined, { dispatched: false });
    expect(modelRequestDispatchState(notSent())).toBe(false);
    await expectRetriedThenSucceeds(notSent);
  });

  it("fails a NonRetryable that wraps a Retryable cause on the first attempt", async () => {
    const Retryable = retryableClass();
    await expectTerminal(() => new runs.NonRetryable("invalid job", { cause: new Retryable("transient upstream") }), "invalid job");
  });
});
