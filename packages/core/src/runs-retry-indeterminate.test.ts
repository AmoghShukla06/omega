import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import { ProviderRegistry } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ToolCall } from "./types.js";

// finding 2: the runtime journal's "external effect is indeterminate" refusal is terminal. A durable run
// whose attempt ends in that refusal must fail at once, never be re-queued, so a re-issued (possibly varied) call
// cannot double-charge.

const agent: AgentSpec = {
  id: "indeterminate", name: "Indeterminate", instructions: "Charge.", model: "script",
  tools: ["charge_card"], sandbox: { mode: "none" }
};
const epoch = Date.parse("2026-06-01T00:00:00Z");
const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };
const charge = (): ToolCall => ({ id: "charge-call", name: "charge_card", arguments: { orderId: "42" } });
const refusal = (stepId: string, status: string) =>
  `Durable tool step ${stepId} is ${status}; its external effect is indeterminate, so Omega will not execute it again.`;
const INDETERMINATE = /^Durable tool step .+ is [a-z_]+; its external effect is indeterminate, so Omega will not execute it again\.$/;

function chargingTools(counter: { charges: number }, failFirst: boolean) {
  return new ToolRegistry().register({
    name: "charge_card", description: "Record a synthetic charge.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
    execute: () => {
      counter.charges += 1;
      if (failFirst && counter.charges === 1) throw new Error("connection lost after the charge");
      return { receipt: `rcpt-${counter.charges}` };
    }
  });
}

describe.each(["memory", "file"] as const)("durable run retry of an indeterminate journal step (%s)", (kind) => {
  let dir: string | undefined;
  let reopen: () => runs.DurableRunStore;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
    if (kind === "memory") {
      const store = new runs.InMemoryDurableRunStore();
      reopen = () => store;
    } else {
      dir = await mkdtemp(join(tmpdir(), "omega-retry-indeterminate-"));
      const file = join(dir, "runs.json");
      reopen = () => new runs.FileDurableRunStore(file);
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  it("fails on attempt one when the real runtime refuses a journaled step whose effect is indeterminate", async () => {
    const journal = { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "one-run" };
    const input = { input: "Charge order 42.", sessionId: "s1" };
    const counter = { charges: 0 };
    // Seed: an earlier run under the same explicit journal started the charge, which never succeeded.
    const seeding = new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: "script", supports: ["text"],
        generate: async (request) => request.messages.some((m) => m.role === "tool")
          ? { content: "Done." } : { content: "", toolCalls: [charge()] }
      }),
      tools: chargingTools(counter, true), trace: new InMemoryTraceSink(), streaming: "off", journal
    });
    await seeding.run(agent, input);
    expect(counter.charges).toBe(1);
    const seeded = await journal.store.list();
    expect(seeded.some((record) => record.status !== "succeeded")).toBe(true);

    const generate = vi.fn<ModelProvider["generate"]>(async (request) =>
      request.messages.some((m) => m.role === "tool") ? { content: "Done." } : { content: "", toolCalls: [charge()] });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate }),
      tools: chargingTools(counter, false), trace, streaming: "off", journal
    });
    const worker = new runs.DurableRunController({ store: reopen(), runtime, trace });
    const first = await worker.start(agent, input, { retry });
    expect(first.error).toMatch(INDETERMINATE);
    expect(first.status).toBe("failed");
    expect(counter.charges).toBe(1);
    const calls = generate.mock.calls.length;

    vi.setSystemTime(epoch + 10_000);
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(calls);
    expect(counter.charges).toBe(1);
    expect(await reopen().get(first.id)).toMatchObject({ status: "failed" });
  });

  it("fails on attempt one when the indeterminate refusal reaches the controller bare", async () => {
    const generate = vi.fn<ModelProvider["generate"]>(async () => { throw new Error(refusal("charge-step-1", "started")); });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate }),
      tools: chargingTools({ charges: 0 }, false), trace, streaming: "off", journal: false
    });
    const worker = new runs.DurableRunController({ store: reopen(), runtime, trace });
    const first = await worker.start(agent, { input: "Charge order 42." }, { retry });
    expect(first).toMatchObject({ status: "failed", error: refusal("charge-step-1", "started") });
    vi.setSystemTime(epoch + 10_000);
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("fails on attempt one when the indeterminate refusal is the cause inside a Retryable", async () => {
    const Retryable = (runs as Record<string, unknown>).Retryable;
    expect(typeof Retryable).toBe("function");
    const RetryableError = Retryable as new (message?: string, options?: { cause?: unknown }) => Error;
    const generate = vi.fn<ModelProvider["generate"]>(async () => {
      throw new RetryableError("transient tool failure", { cause: new Error(refusal("charge-step-1", "started")) });
    });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate }),
      tools: chargingTools({ charges: 0 }, false), trace, streaming: "off", journal: false
    });
    const worker = new runs.DurableRunController({ store: reopen(), runtime, trace });
    const first = await worker.start(agent, { input: "Charge order 42." }, { retry });
    expect(first.status).toBe("failed");
    vi.setSystemTime(epoch + 10_000);
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
  });
});
