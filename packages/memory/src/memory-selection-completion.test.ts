import { afterEach, describe, expect, it, vi } from "vitest";

import { createModelMemorySelector, type MemorySelectionModelRequest } from "./memory-selection-model.js";
import { selectMemoryCandidates, type MemorySelectionEvidence } from "./memory-selection.js";

type Response = { content: unknown; raw?: unknown; usage?: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number } };
interface Row { id: string; selection?: MemorySelectionEvidence }
const rows = Array.from({ length: 100 }, (_, i) => ({ id: `m${i + 1}`,
  candidate: { id: `m${i + 1}`, content: `ledger private note ${i}` }, row: { id: `m${i + 1}` } as Row }));
const request = { query: "ledger private query", candidates: rows.map((row) => row.candidate), limit: 3 };
const attach = (row: Row, selection: MemorySelectionEvidence): Row => ({ ...row, selection });

function scripted(responses: readonly Response[], capability?: "yes" | "no" | "unknown") {
  const seen: MemorySelectionModelRequest[] = [];
  const events: unknown[] = [];
  const provider = {
    id: "private-route",
    ...(capability === undefined ? {} : { capabilities: { reasoningEffort: { value: capability } } }),
    async generate(input: MemorySelectionModelRequest) {
      seen.push(input);
      const response = responses[Math.min(seen.length - 1, responses.length - 1)];
      if (response === undefined) throw new Error("missing test response");
      return response;
    }
  };
  // Structural options keep RED typecheck meaningful against the previous adapter type.
  const options = { provider, onEvent: (event: unknown) => events.push(event) };
  return { selector: createModelMemorySelector(options), seen, events };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("selector reasoning budget and complete replies", () => {
  it("requests low effort only on a capable injected provider with a bounded pool100 ceiling", async () => {
    const text = rows.map((row) => `[${row.id}]`).join("\n");
    const { selector, seen, events } = scripted([{ content: text }], "yes");
    expect((await selector.select({ ...request, limit: 100 })).text).toBe(text);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ reasoningEffort: "minimal", maxOutputTokens: 4096, temperature: 0, tools: [], agent: { model: "" } });
    expect(seen[0]?.messages[1]?.content).toContain('"id":"m100"');
    expect(events).toEqual([]);
  });

  it.each([undefined, "no", "unknown"] as const)("omits unsupported reasoning options (%s) without a retry", async (capability) => {
    const text = "[m9]\n[m1]\n[m8]";
    const { selector, seen, events } = scripted([{ content: text }], capability);
    expect((await selector.select(request)).text).toBe(text);
    expect(seen).toHaveLength(1);
    expect(Object.hasOwn(seen[0]!, "reasoningEffort")).toBe(false);
    expect(events).toEqual([]);
  });

  it.each([[Infinity, 4096], [NaN, 4096], [100000, 4096], [-5, 1], [64, 64], [64.9, 64]])("bounds requested output %s to %s", async (maxOutputTokens, expected) => {
    const seen: MemorySelectionModelRequest[] = [];
    const selector = createModelMemorySelector({ maxOutputTokens, provider: { async generate(input) {
      seen.push(input); return { content: "[m1]" };
    } } });
    expect((await selector.select(request)).text).toBe("[m1]");
    expect(seen[0]?.maxOutputTokens).toBe(expected);
  });

  it.each(["[m1] [m1", "[m9] [m1", "", "   ", "[]", "[outside]", "chosen [m9]", "[m9]]", "[m9] [outside]"])("retries and never uses an incomplete or invalid list: %j", async (content) => {
    const { selector, seen, events } = scripted([{ content }]);
    const result = await selectMemoryCandidates(selector, request, rows, attach);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
    expect(result.map((row) => row.id)).toEqual(["m1", "m2", "m3"]);
    expect(result.every((row) => row.selection?.fallback === "full" && row.selection.named === 0)).toBe(true);
    expect(result[0]?.selection?.error).toBe("selection_invalid");
    expect(events).toEqual([{ type: "memory.selection.fallback", reason: "selection_invalid", attempts: 2 }]);
  });

  it.each([
    { choices: [{ finish_reason: "length" }] },
    { candidates: [{ finishReason: "MAX_TOKENS" }] },
    { stop_reason: "max_tokens" },
    { finishReasons: ["stop", "length"] },
    { incomplete_details: { reason: "max_output_tokens" } },
    { modelRouter: {}, providerRaw: { modelRouter: {}, providerRaw: { finishReason: "length" } } }
  ])("rejects a complete-looking list with output-limit metadata: %j", async (raw) => {
    const { selector, seen, events } = scripted([{ content: "[m9] [m1] [m8]", raw }]);
    const result = await selectMemoryCandidates(selector, request, rows, attach);
    expect(seen).toHaveLength(2);
    expect(result.map((row) => row.id)).toEqual(["m1", "m2", "m3"]);
    expect(result[0]?.selection).toMatchObject({ fallback: "full", error: "selection_output_limit", named: 0 });
    expect(events).toEqual([{ type: "memory.selection.fallback", reason: "selection_output_limit", attempts: 2 }]);
  });

  it("uses a successful retry unchanged and accounts for both responses including reasoning", async () => {
    const { selector, seen, events } = scripted([
      { content: "[m9] [", raw: { finish_reason: "length" }, usage: { inputTokens: 11, outputTokens: 2, reasoningTokens: 20 } },
      { content: "[m8] [m1] [m7]", usage: { inputTokens: 13, outputTokens: 8, reasoningTokens: 4 } }
    ]);
    const reply = await selector.select(request);
    expect(reply).toMatchObject({ text: "[m8] [m1] [m7]", inputTokens: 24, outputTokens: 10, reasoningTokens: 24 });
    expect(reply.error).toBeUndefined();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
    expect(events).toEqual([]);
  });

  it("does not invent an aggregate token count when one attempt reports no usage", async () => {
    const { selector } = scripted([{ content: "" }, { content: "[m1]", usage: { inputTokens: 11, outputTokens: 2 } }]);
    const reply = await selector.select(request);
    expect(reply.text).toBe("[m1]");
    expect(reply.inputTokens).toBeUndefined();
    expect(reply.outputTokens).toBeUndefined();
  });

  it("keeps complete sparse lists valid and does not inspect content as stop metadata", async () => {
    const { selector, seen } = scripted([{ content: "[m8]", raw: { unrelated: { finish_reason: "length" } } }]);
    const result = await selectMemoryCandidates(selector, request, rows, attach);
    expect(seen).toHaveLength(1);
    expect(result.map((row) => row.id)).toEqual(["m8", "m1", "m2"]);
    expect(result[0]?.selection).toMatchObject({ fallback: "padded", named: 1 });
  });

  it("uses the valid complete list unchanged at the product seam", async () => {
    const { selector, seen, events } = scripted([{ content: "[m9] [m1] [m8]", raw: { finish_reason: "stop" } }]);
    const result = await selectMemoryCandidates(selector, request, rows, attach);
    expect(result.map((row) => row.id)).toEqual(["m9", "m1", "m8"]);
    expect(result[0]?.selection).toMatchObject({ fallback: "none", named: 3, padded: 0 });
    expect(seen).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it("emits one content-free default event without requiring a subscriber", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let calls = 0;
    const selector = createModelMemorySelector({ provider: { async generate() { calls += 1; return { content: "private invalid reply" }; } } });
    expect((await selector.select(request)).error).toBe("selection_invalid");
    expect(calls).toBe(2);
    expect(warn.mock.calls).toEqual([[{ type: "memory.selection.fallback", reason: "selection_invalid", attempts: 2 }]]);
  });

  it("does not let an event sink failure turn fallback into a recall failure", async () => {
    const sink = vi.fn(() => { throw new Error("private sink error"); });
    const options = { provider: { async generate() { return { content: "" }; } }, onEvent: sink };
    expect(await createModelMemorySelector(options).select(request)).toMatchObject({ text: "", error: "selection_invalid" });
    expect(sink).toHaveBeenCalledTimes(1);
  });

  it("keeps both attempts within one five-second deadline and ignores late retry completion", async () => {
    vi.useFakeTimers();
    const seen: MemorySelectionModelRequest[] = [];
    const events: unknown[] = [];
    let finish: (response: Response) => void = () => { throw new Error("retry not entered"); };
    const options = { provider: { generate(input: MemorySelectionModelRequest): Promise<Response> {
      seen.push(input);
      if (seen.length === 1) return new Promise((resolve) => setTimeout(() => resolve({ content: "" }), 4000));
      return new Promise((resolve) => { finish = resolve; });
    } }, onEvent: (event: unknown) => events.push(event) };
    const pending = createModelMemorySelector(options).select(request);
    await vi.advanceTimersByTimeAsync(4001);
    expect(seen).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(16000);
    const reply = await pending;
    expect(reply).toMatchObject({ text: "", error: "selection_timeout" });
    expect(events).toEqual([{ type: "memory.selection.fallback", reason: "selection_timeout", attempts: 2 }]);
    expect(seen[1]?.signal?.aborted).toBe(true);
    finish({ content: "[m9] [m1] [m8]" });
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
