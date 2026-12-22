import { afterEach, describe, expect, it, vi } from "vitest";

import * as selectionExports from "./memory-selection.js";
import {
  selectMemoryCandidates, withMemorySelectionDeadline,
  type MemorySelectionEvidence, type MemorySelectionReply, type MemorySelectionRequest, type MemorySelector
} from "./memory-selection.js";
import {
  createModelMemorySelector,
  type MemorySelectionModelRequest, type MemorySelectionModelResponse
} from "./memory-selection-model.js";
import { resolveStoreSelector, setDefaultMemorySelectorSource } from "./memory-selection-default.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

// Structural, optional additions keep this identical test file type-correct on the RED start API.
// RED must fail on behavior, not on a missing export or an excess-property compilation error.
const deadline: <T>(call: (signal: AbortSignal) => Promise<T>, parentSignal?: AbortSignal, timeoutMs?: number) => Promise<T>
  = withMemorySelectionDeadline;
type ConfiguredSelector = MemorySelector & { readonly timeoutMs?: number };
interface Row { readonly id: string; readonly selection?: MemorySelectionEvidence }
const rows = Array.from({ length: 6 }, (_, index) => ({
  id: `m${index + 1}`, candidate: { id: `m${index + 1}`, content: `ledger ${index}` },
  row: { id: `m${index + 1}` } as Row
}));
const request: MemorySelectionRequest = { query: "ledger", limit: 2, candidates: rows.map((row) => row.candidate) };
const attach = (row: Row, evidence: MemorySelectionEvidence): Row => ({ ...row, selection: evidence });

function observe<T>(pending: Promise<T>) {
  const state: { status: "pending" | "fulfilled" | "rejected"; value?: T; error?: unknown } = { status: "pending" };
  void pending.then((value) => { state.status = "fulfilled"; state.value = value; },
    (error: unknown) => { state.status = "rejected"; state.error = error; });
  return state;
}

function timeoutOption(timeoutMs: number | undefined): { readonly timeoutMs?: number } {
  return timeoutMs === undefined ? {} : { timeoutMs };
}

afterEach(() => {
  setDefaultMemorySelectorSource(undefined);
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("configurable selection deadline", () => {
  it("exports the 20000 ms helper default", () => {
    expect(Reflect.get(selectionExports, "DEFAULT_MEMORY_SELECTION_TIMEOUT_MS")).toBe(20000);
  });

  it.each([
    [undefined, 20000], [NaN, 20000], [Infinity, 20000], [-Infinity, 20000],
    [-10, 250], [0, 250], [249, 250], [250, 250], [15000, 15000],
    [120000, 120000], [120001, 120000], [Number.MAX_VALUE, 120000]
  ] as const)("normalizes helper timeout %s to %s ms", async (timeoutMs, expected) => {
    vi.useFakeTimers();
    let calls = 0;
    let signal: AbortSignal | undefined;
    const state = observe(deadline((input) => {
      calls += 1;
      signal = input;
      return new Promise<string>(() => {});
    }, undefined, timeoutMs));
    // The provider dispatch must stay in the caller's current synchronous turn.
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(state.status).toBe("pending");
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.status).toBe("rejected");
    expect(state.error).toMatchObject({ message: "selection_timeout" });
    expect(signal?.aborted).toBe(true);
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, 30000])("honors selector timeout %s at the generic seam with a 21000 ms reply", async (timeoutMs) => {
    vi.useFakeTimers();
    let calls = 0;
    let signal: AbortSignal | undefined;
    const selector: ConfiguredSelector = { ...timeoutOption(timeoutMs), select(input) {
      calls += 1;
      signal = input.signal;
      return new Promise<MemorySelectionReply>((resolve) => setTimeout(() => resolve({ text: "[m6] [m1]" }), 21000));
    } };
    const state = observe(selectMemoryCandidates(selector, request, rows, attach));
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(20001);
    expect(state.status).toBe(timeoutMs === undefined ? "fulfilled" : "pending");
    const earlier = JSON.stringify(state.value);
    await vi.advanceTimersByTimeAsync(999);
    expect(state.status).toBe("fulfilled");
    expect(state.value?.map((row) => row.id)).toEqual(timeoutMs === undefined ? ["m1", "m2"] : ["m6", "m1"]);
    if (timeoutMs === undefined) {
      expect(state.value?.[0]?.selection).toMatchObject({ fallback: "full", error: "selection_timeout" });
      expect(JSON.stringify(state.value)).toBe(earlier);
    } else {
      expect(state.value?.[0]?.selection?.fallback).toBe("none");
      expect(state.value?.[0]?.selection?.error).toBeUndefined();
    }
    expect(signal?.aborted).toBe(timeoutMs === undefined);
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, 30000])("honors factory timeout %s on direct adapter calls", async (timeoutMs) => {
    vi.useFakeTimers();
    const seen: MemorySelectionModelRequest[] = [];
    const onEvent = vi.fn();
    const options = { ...timeoutOption(timeoutMs), onEvent, provider: { generate(input: MemorySelectionModelRequest) {
      seen.push(input);
      return new Promise<MemorySelectionModelResponse>((resolve) => setTimeout(() => resolve({ content: "[m6] [m1]" }), 21000));
    } } };
    const selector = createModelMemorySelector(options);
    const state = observe(selector.select(request));
    expect(seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20001);
    expect(state.status).toBe(timeoutMs === undefined ? "fulfilled" : "pending");
    const earlier = JSON.stringify(state.value);
    await vi.advanceTimersByTimeAsync(999);
    expect(state.status).toBe("fulfilled");
    if (timeoutMs === undefined) {
      expect(state.value).toMatchObject({ text: "", error: "selection_timeout" });
      expect(JSON.stringify(state.value)).toBe(earlier);
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(onEvent).toHaveBeenCalledWith({ type: "memory.selection.fallback", reason: "selection_timeout", attempts: 1 });
    } else {
      expect(state.value?.text).toBe("[m6] [m1]");
      expect(state.value?.error).toBeUndefined();
      expect(onEvent).not.toHaveBeenCalled();
      expect((selector as ConfiguredSelector).timeoutMs).toBe(30000);
    }
    expect(seen[0]?.signal?.aborted).toBe(timeoutMs === undefined);
    expect(seen).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([[0, 250], [150000, 120000], [NaN, 20000]] as const)(
    "normalizes factory timeout %s consistently across both selection layers", async (timeoutMs, expected) => {
      vi.useFakeTimers();
      const seen: MemorySelectionModelRequest[] = [];
      const onEvent = vi.fn();
      const options = { timeoutMs, onEvent, provider: { generate(input: MemorySelectionModelRequest) {
        seen.push(input);
        return new Promise<MemorySelectionModelResponse>(() => {});
      } } };
      const selector = createModelMemorySelector(options);
      const state = observe(selectMemoryCandidates(selector, request, rows, attach));
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(state.status).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      expect(state.status).toBe("fulfilled");
      expect(state.value?.map((row) => row.id)).toEqual(["m1", "m2"]);
      expect(state.value?.[0]?.selection).toMatchObject({ fallback: "full", error: "selection_timeout" });
      expect((selector as ConfiguredSelector).timeoutMs).toBe(expected);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.signal?.aborted).toBe(true);
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(onEvent).toHaveBeenCalledWith({ type: "memory.selection.fallback", reason: "selection_timeout", attempts: 1 });
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it.each([false, true])("ignores a late configured selector settlement (reject: %s)", async (rejectLate) => {
    vi.useFakeTimers();
    let finish: (reply: MemorySelectionReply) => void = () => { throw new Error("not entered"); };
    let fail: (error: Error) => void = () => { throw new Error("not entered"); };
    let signal: AbortSignal | undefined;
    let calls = 0;
    const selector: ConfiguredSelector = { timeoutMs: 15000, select(input) {
      calls += 1;
      signal = input.signal;
      return new Promise<MemorySelectionReply>((resolve, reject) => { finish = resolve; fail = reject; });
    } };
    const state = observe(selectMemoryCandidates(selector, request, rows, attach, { live: (row) => row.id !== "m1" }));
    await vi.advanceTimersByTimeAsync(14999);
    expect(state.status).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(state.status).toBe("fulfilled");
    expect(state.value?.map((row) => row.id)).toEqual(["m2", "m3"]);
    expect(state.value?.[0]?.selection).toMatchObject({ fallback: "full", error: "selection_timeout", removed: 1 });
    const before = JSON.stringify(state.value);
    if (rejectLate) fail(new Error("late failure")); else finish({ text: "[m6] [m1]", inputTokens: 7 });
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.stringify(state.value)).toBe(before);
    expect(signal?.aborted).toBe(true);
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("keeps parent abort authoritative with a configured wait (pre-aborted: %s)", async (preAborted) => {
    vi.useFakeTimers();
    const parent = new AbortController();
    if (preAborted) parent.abort();
    let calls = 0;
    let signal: AbortSignal | undefined;
    const state = observe(deadline((input) => {
      calls += 1;
      signal = input;
      return new Promise<string>(() => {});
    }, parent.signal, 15000));
    if (!preAborted) {
      await vi.advanceTimersByTimeAsync(1000);
      expect(state.status).toBe("pending");
      parent.abort();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(state.status).toBe("rejected");
    expect(state.error).toMatchObject({ message: "selection_timeout" });
    expect(calls).toBe(preAborted ? 0 : 1);
    if (!preAborted) expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the existing invalid-reply retry inside the original configured deadline", async () => {
    vi.useFakeTimers();
    const seen: MemorySelectionModelRequest[] = [];
    const onEvent = vi.fn();
    let finish: (reply: MemorySelectionModelResponse) => void = () => { throw new Error("retry not entered"); };
    const options = { timeoutMs: 15000, onEvent, provider: { generate(input: MemorySelectionModelRequest) {
      seen.push(input);
      return new Promise<MemorySelectionModelResponse>((resolve) => {
        if (seen.length === 1) setTimeout(() => resolve({ content: "" }), 14000);
        else finish = resolve;
      });
    } } };
    const state = observe(createModelMemorySelector(options).select(request));
    await vi.advanceTimersByTimeAsync(14001);
    expect(state.status).toBe("pending");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
    await vi.advanceTimersByTimeAsync(999);
    expect(state.status).toBe("fulfilled");
    expect(state.value).toMatchObject({ text: "", error: "selection_timeout" });
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith({ type: "memory.selection.fallback", reason: "selection_timeout", attempts: 2 });
    expect(seen[1]?.signal?.aborted).toBe(true);
    finish({ content: "[m6] [m1]" });
    await vi.advanceTimersByTimeAsync(15000);
    expect(state.value?.error).toBe("selection_timeout");
    expect(seen).toHaveLength(2);
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("protected default-ON policy and explicit host timeout", () => {
  it.each([
    { source: "store", timeoutMs: undefined },
    { source: "store", timeoutMs: 30000 },
    { source: "installed", timeoutMs: 30000 }
  ] as const)("uses $source selector timeout $timeoutMs without changing retrieval policy", async ({ source, timeoutMs }) => {
    const seen: MemorySelectionModelRequest[] = [];
    const onEvent = vi.fn();
    const options = { ...timeoutOption(timeoutMs), onEvent, provider: { generate(input: MemorySelectionModelRequest) {
      seen.push(input);
      return new Promise<MemorySelectionModelResponse>((resolve) => setTimeout(() => resolve({ content: "[m6] [m1]" }), 21000));
    } } };
    const selector = createModelMemorySelector(options);
    if (source === "installed") {
      setDefaultMemorySelectorSource(() => selector);
      expect(resolveStoreSelector(undefined)).toBe(selector);
    }
    const store = new InMemoryMemoryStore(source === "installed" ? {} : { selector });
    for (let index = 0; index < 6; index += 1) {
      await store.put({ scope: "workspace", workspaceId: "w", content: `ledger note ${index}`, tags: [], importance: 0.5 });
    }
    const query = { scopes: ["workspace" as const], workspaceId: "w", text: "ledger", limit: 2, retrieval: { answerTimeSelection: true } };
    const ranked = await store.search({ ...query, limit: 6, retrieval: { answerTimeSelection: false } });
    expect(ranked).toHaveLength(6);
    expect(seen).toHaveLength(0);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const state = observe(store.search(query));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20001);
    expect(state.status).toBe(timeoutMs === undefined ? "fulfilled" : "pending");
    await vi.advanceTimersByTimeAsync(999);
    expect(state.status).toBe("fulfilled");
    const indices = timeoutMs === undefined ? [0, 1] : [5, 0];
    expect(state.value?.map((row) => row.record.id)).toEqual(indices.map((index) => ranked[index]!.record.id));
    if (timeoutMs === undefined) {
      // The protected file-refresh test requires this absent-option default to stay 5000 ms.
      expect(state.value?.[0]?.selection).toMatchObject({ fallback: "full", error: "selection_timeout" });
      expect(onEvent).toHaveBeenCalledTimes(1);
    } else {
      expect(state.value?.[0]?.selection?.fallback).toBe("none");
      expect(state.value?.[0]?.selection?.error).toBeUndefined();
      expect(onEvent).not.toHaveBeenCalled();
    }
    expect(seen).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
