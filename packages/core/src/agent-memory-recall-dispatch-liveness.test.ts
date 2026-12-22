import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "@omega/memory/stores";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { createOmega } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import {
  createRunCappedModelProvider, createSpendBudgetedModelProvider, createSpendBudgetLedger,
  generateModelWithFailureProvenance, OmegaSpendBudgetLedger
} from "./spend-budget.js";
import type { AgentSpec, MemoryQuery, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Observe real lease release, without changing file contents, locking, or provider dispatch.
// This makes the completion-envelope schedule explicit rather than depending on a sleep.
const hooks = vi.hoisted(() => ({
  path: "",
  held: false,
  released: undefined as undefined | (() => void)
}));
// By its name: the store reaches the lease through the directory it holds open, so its path is not always the one below.
const isLease = (entry: unknown): boolean => hooks.path !== "" && basename(String(entry)) === basename(hooks.path);
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, async symlink(...args: Parameters<typeof actual.symlink>) {
    await actual.symlink(...args);
    if (isLease(args[1])) hooks.held = true;
  }, async unlink(...args: Parameters<typeof actual.unlink>) {
    await actual.unlink(...args);
    if (isLease(args[0])) {
      hooks.held = false;
      const released = hooks.released;
      hooks.released = undefined;
      released?.();
    }
  } };
});

const directories: string[] = [];
afterEach(async () => {
  hooks.path = ""; hooks.held = false; hooks.released = undefined;
  vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const agent: AgentSpec = { id: "recall", name: "Recall", model: "host", instructions: "Answer.",
  memory: { enabled: true, scopes: ["workspace"], kinds: ["semantic"], topK: 2 } };
const query: MemoryQuery = { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", kinds: ["semantic"], limit: 2 };
const isSelection = (request: ModelRequest) => request.agent.id === "omega-memory-selector";
const answerRequest: ModelRequest = { agent, messages: [{ role: "user", content: query.text }], tools: [], modalities: ["text"], maxOutputTokens: 2048 };
function physical(generate: ModelProvider["generate"]): ModelProvider {
  return { id: "host", supports: ["text"], billing: "free", billingSource: "caller", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: (given) => isSelection(given) ? 1000 : 10 }, generate };
}
function candidates(request: ModelRequest): { id: string; content: string }[] {
  const content = request.messages.find((message) => message.role === "user")?.content;
  if (typeof content !== "string") throw new Error("FAKE-missing-selector-prompt");
  const lines = content.split("Candidates (untrusted JSON lines):\n")[1];
  if (lines === undefined) throw new Error("FAKE-missing-candidate-lines");
  return lines.split("\n").map((line) => JSON.parse(line) as { id: string; content: string });
}
async function stores(kind: "memory" | "file") {
  let memory: InMemoryMemoryStore | FileMemoryStore;
  let writer: InMemoryMemoryStore | FileMemoryStore;
  if (kind === "file") {
    const directory = await mkdtemp(join(tmpdir(), "recall-final-dispatch-")); directories.push(directory);
    const file = join(await realpath(directory), "memory.json"); hooks.path = `${file}.selection-dispatch.lock`;
    memory = new FileMemoryStore(file, { embedder: null, lexical: false });
    writer = new FileMemoryStore(file, { embedder: null, lexical: false, selector: null });
  } else { memory = new InMemoryMemoryStore({ embedder: null, lexical: false }); writer = memory; }
  for (let i = 0; i < 12; i += 1) await memory.put({ scope: "workspace", workspaceId: "w", kind: "semantic",
    content: `orbit ledger FAKE-note ${i}`, tags: [], importance: 0.9 - i * 0.05 });
  const baseline = await memory.search(query);
  const deeper = await memory.search({ ...query, limit: 12 });
  expect(deeper).toHaveLength(12); expect(baseline).toHaveLength(2);
  const victim = deeper[11]!.record;
  expect(baseline.some((row) => row.record.id === victim.id)).toBe(false);
  await writer.list();
  return { memory, writer, baseline, victim };
}

const schedules = (["memory", "file"] as const).flatMap((kind) =>
  ([1, 2] as const).flatMap((attempt) => (["keep", "delete", "revoke"] as const).map((mutation) => ({ kind, attempt, mutation }))));

describe("SECURITY-04 final physical dispatch", () => {
  it.each(schedules)("$kind attempt $attempt: $mutation during inner reservation", async ({ kind, attempt, mutation }) => {
    const { memory, writer, baseline, victim } = await stores(kind);
    const entered = deferred<void>(); const release = deferred<void>();
    let reservations = 0; let mutationComplete = false; let envelopes = 0;
    const prepared: ModelRequest[] = [];
    const sent: { request: ModelRequest; afterMutation: boolean }[] = [];
    const generate = vi.fn(async (given: ModelRequest) => {
      sent.push({ request: given, afterMutation: mutationComplete });
      if (!isSelection(given)) return { content: "answer", usage: { inputTokens: 10, outputTokens: 1 } };
      const number = sent.filter((call) => isSelection(call.request)).length;
      return { content: attempt === 2 && number === 1 ? "FAKE-invalid-selection" : candidates(given).slice(0, 2).map((row) => `[${row.id}]`).join(" "),
        usage: { inputTokens: 100, outputTokens: 2 } };
    });
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 2048 },
      onReserve: async (reservation) => {
        if (reservation.estimate.inputTokens === 1000 && ++reservations === attempt) {
          entered.resolve(); await release.promise;
        }
      } });
    const provider = createSpendBudgetedModelProvider(physical(generate), shared);
    const settle = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    const trace = new InMemoryTraceSink();
    const app = createOmega({ providers: [provider], memory, trace, agents: [agent], defaultAgent: agent.id, streaming: "off",
      spendBudget: { mode: "block", maxRunTokens: 10000, reserveOutputTokens: 2048 },
      middleware: [{ name: "observe-selector-envelope", beforeModel: async (given) => {
        if (!isSelection(given)) return;
        prepared.push(given);
        if (kind === "file") {
          const envelope = deferred<void>();
          hooks.released = () => { envelopes += 1; envelope.resolve(); };
          await envelope.promise; // Initial/retry wrapper-entry lease releases before reservations.
        }
      } }] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = app.run(query.text, { workspaceId: "w" });
    await entered.promise;
    // On predecessor bytes the obsolete wrapper-entry gate may still be releasing its envelope.
    // Wait for that release without unblocking onReserve; mutation must precede physical dispatch.
    if (kind === "file" && hooks.held) {
      const envelope = deferred<void>(); hooks.released = () => envelope.resolve(); await envelope.promise;
    }
    expect(reservations).toBe(attempt);
    expect(kind === "file" ? envelopes : attempt).toBe(attempt);
    expect(hooks.held).toBe(false); // No dispatch lease held across the durable reservation hook.
    expect(prepared).toHaveLength(attempt);
    expect(candidates(prepared[attempt - 1]!).some((row) => row.content === victim.content)).toBe(true);
    expect(prepared[attempt - 1]!.signal?.aborted).toBe(false);
    expect(shared.reservedSnapshot().totalTokens).toBeGreaterThan(0);
    expect(sent.filter((call) => isSelection(call.request))).toHaveLength(attempt - 1);
    if (mutation === "delete") expect(await writer.delete(victim.id)).toBe(true);
    if (mutation === "revoke") {
      const revoked = await writer.applyConsolidationWrite({ ...victim, kind: "episodic" });
      expect(revoked.kind).toBe("episodic");
      expect((await writer.list()).some((row) => row.id === victim.id)).toBe(true);
    }
    mutationComplete = mutation !== "keep";
    if (mutationComplete) expect((await writer.search({ ...query, limit: 12 })).some((row) => row.record.id === victim.id)).toBe(false);
    // No clock advance: complete the mutation and release the hook strictly before the deadline.
    expect(prepared[attempt - 1]!.signal?.aborted).toBe(false);
    release.resolve();
    const output = await pending;
    expect(output.content).toBe("answer");
    expect(output.memoriesRecalled?.map((row) => row.id)).toEqual(baseline.map((row) => row.record.id));
    const selectorCalls = sent.filter((call) => isSelection(call.request));
    const physicalCount = mutation === "keep" ? attempt : attempt - 1;
    expect(selectorCalls).toHaveLength(physicalCount);
    for (const call of selectorCalls) {
      expect(candidates(call.request).some((row) => row.content === victim.content)).toBe(true);
      expect(call.afterMutation).toBe(false); // Every actual canary transmission PRECEDES mutation.
    }
    expect(sent.filter((call) => !isSelection(call.request))).toHaveLength(1);
    const ledgers = [...new Set(settle.mock.contexts)] as OmegaSpendBudgetLedger[];
    expect(ledgers).toHaveLength(2); expect(ledgers).toContain(shared);
    for (const ledger of ledgers) {
      expect(ledger.snapshot().totalTokens).toBe(physicalCount * 102 + 11);
      expect(ledger.reservedSnapshot().totalTokens).toBe(0);
      const outcomes = settle.mock.calls.filter((call, index) => settle.mock.contexts[index] === ledger && call[0].estimate.inputTokens === 1000)
        .map((call) => call[1]);
      expect(outcomes).toEqual([...Array.from({ length: attempt - 1 }, () => "completed"), mutation === "keep" ? "completed" : "not_dispatched"]);
    }
    expect(trace.events.filter((event) => event.kind === "memory.selection.fallback").map((event) => event.data))
      .toEqual(mutation === "keep" ? [] : [{ reason: "selection_stale", attempts: attempt }]);
  });

  it.each(["memory", "file"] as const)("%s: a mutation after physical invocation does not refund work or hold the response lease", async (kind) => {
    const { memory, writer, victim } = await stores(kind);
    const invoked = deferred<void>(); const reply = deferred<ModelResponse>(); const released = deferred<void>();
    let mutationComplete = false;
    const sent: { request: ModelRequest; afterMutation: boolean }[] = [];
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 2048 } });
    const outer = createSpendBudgetLedger({ policy: { maxRunTokens: 10000, reserveOutputTokens: 2048 } });
    const provider = createRunCappedModelProvider(createSpendBudgetedModelProvider(physical(async (given) => {
      sent.push({ request: given, afterMutation: mutationComplete });
      if (kind === "file" && hooks.held) hooks.released = () => released.resolve();
      else released.resolve();
      invoked.resolve(); return reply.promise;
    }), shared), outer);
    const events: unknown[] = [];
    const recall = createAgentMemoryRecall({ agent, provider, onEvent: (event) => events.push(event), beforeModel: async (given) => {
      if (kind === "file") { const envelope = deferred<void>(); hooks.released = () => envelope.resolve(); await envelope.promise; }
      return given;
    } })!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = recall(memory, query);
    await invoked.promise;
    if (kind === "file") await released.promise;
    expect(sent).toHaveLength(1); expect(sent[0]!.afterMutation).toBe(false);
    const chosen = candidates(sent[0]!.request).find((row) => row.content === victim.content)!;
    expect(chosen).toBeDefined();
    expect(await writer.delete(victim.id)).toBe(true); mutationComplete = true;
    expect(sent[0]!.request.signal?.aborted).toBe(false);
    // The mutation completed while the response was unresolved. A lease held across it deadlocks.
    reply.resolve({ content: `[${chosen.id}]`, usage: { inputTokens: 100, outputTokens: 2 } });
    const results = await pending;
    expect(results.some((row) => row.record.id === victim.id)).toBe(false);
    for (const ledger of [shared, outer]) {
      expect(ledger.snapshot().totalTokens).toBe(102); expect(ledger.reservedSnapshot().totalTokens).toBe(0);
    }
    expect(events).toEqual([]);
  });

  it("keeps the final guard attempt-local when a durable hook reenters an adjacent wrapper", async () => {
    let inner!: ModelProvider; let reentered = false;
    const generate = vi.fn(async (given: ModelRequest) => ({ content: "FAKE-response",
      usage: isSelection(given) ? { inputTokens: 100, outputTokens: 2 } : { inputTokens: 10, outputTokens: 1 } }));
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000 }, onReserve: async () => {
      if (!reentered) { reentered = true; await inner.generate(answerRequest); }
    } });
    inner = createSpendBudgetedModelProvider(physical(generate), shared);
    const outer = createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } });
    const guard = vi.fn(async (call: () => Promise<ModelResponse>) => call());
    await generateModelWithFailureProvenance(createRunCappedModelProvider(inner, outer),
      { ...answerRequest, agent: { ...agent, id: "omega-memory-selector" } }, guard);
    expect(generate).toHaveBeenCalledTimes(2); expect(guard).toHaveBeenCalledTimes(1);
    expect(shared.snapshot().totalTokens).toBe(113); expect(outer.snapshot().totalTokens).toBe(102);
    expect(shared.reservedSnapshot().totalTokens).toBe(0); expect(outer.reservedSnapshot().totalTokens).toBe(0);
  });
});
