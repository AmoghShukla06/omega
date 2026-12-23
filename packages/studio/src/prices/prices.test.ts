// The price table and pricing a call as it is recorded (lane L3): built-in rows are core's prices, each with where it
// was read; your rows live in prices.json beside the store (0600, written atomically) and win; a hand edit applies to
// the next call; a file that is not valid JSON is never overwritten; and a model call is priced tokens × price, with
// anything unpriceable left null and every other event untouched.

import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { OMEGA_KNOWN_MODEL_PRICES, type AgentWorkflowStreamEvent } from "@omega/core";
import { StudioProtocolError, type StudioModelCall } from "@omega/studio-protocol";
import { afterAll, describe, expect, it } from "vitest";
import { BUILT_IN_PRICE_SOURCES, StudioPriceBook } from "./price-book.js";
import { pricedCallEvent } from "./priced-event.js";

const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-prices-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const FLASH = "vertex:gemini-3.5-flash";

function book(name: string) {
  const root = path.join(dir, name);
  mkdirSync(path.join(root, ".omega", "studio"), { recursive: true });
  return { root, file: path.join(root, ".omega", "studio", "prices.json"), prices: StudioPriceBook.forStore(path.join(root, ".omega", "studio", "studio.sqlite"), root) };
}

describe("the price table", () => {
  it("lists every price core ships, each with the day and page it was read from", () => {
    expect(Object.keys(BUILT_IN_PRICE_SOURCES).sort()).toEqual(Object.keys(OMEGA_KNOWN_MODEL_PRICES).sort());
    const { prices } = book("built-in");
    const table = prices.table();
    expect(table).toMatchObject({ file: path.join(".omega", "studio", "prices.json"), problem: null });
    expect(table.prices.find((row) => row.model === FLASH)).toEqual({
      model: FLASH, inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, source: "built-in", asOf: "2026-10-24",
      url: "https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing"
    });
    for (const model of ["vertex-maas:zai-org/glm-5-maas", "vertex-maas:zai-org/glm-5-maas@global"]) {
      expect(table.prices.find((row) => row.model === model)).toEqual({
        model, inputPerMillionUsd: 1, outputPerMillionUsd: 3.2, source: "built-in", asOf: "2026-10-19",
        url: "https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing"
      });
    }
    expect(prices.priceOf(`${FLASH}@us-central1`)).toEqual({ inputPerMillionUsd: 1.65, outputPerMillionUsd: 9.9 });
    expect(prices.priceOf("openrouter:openai/gpt-4o-mini")).toEqual({ inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 });
    expect(table.prices.find((row) => row.model === "openrouter:openai/gpt-4o-mini")).toMatchObject({
      model: "openrouter:openai/gpt-4o-mini",
      inputPerMillionUsd: 0.15,
      outputPerMillionUsd: 0.6,
      source: "built-in",
      asOf: "2026-10-24",
      url: "https://openrouter.ai/models"
    });
    expect(prices.priceOf("openai:gpt-x")).toBeUndefined();
  });

  it("keeps your rows in prices.json (owner-only, atomically), and yours win over a built-in one", () => {
    const { prices, file } = book("yours");
    prices.set("openai:gpt-x", { inputPerMillionUsd: 2, outputPerMillionUsd: 8 }, new Date("2026-10-16T12:00:00.000Z"));
    prices.set(FLASH, { inputPerMillionUsd: 1, outputPerMillionUsd: 6 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8")).prices["openai:gpt-x"]).toEqual({ inputPerMillionUsd: 2, outputPerMillionUsd: 8, setAt: "2026-10-16T12:00:00.000Z" });
    expect(prices.priceOf(FLASH)).toEqual({ inputPerMillionUsd: 1, outputPerMillionUsd: 6 });
    expect(prices.table().prices.filter((row) => row.model === FLASH).map((row) => row.source)).toEqual(["you"]);
    expect(StudioPriceBook.forStore(path.join(path.dirname(file), "studio.sqlite")).priceOf("openai:gpt-x")).toEqual({ inputPerMillionUsd: 2, outputPerMillionUsd: 8 });
    prices.remove(FLASH);
    expect(prices.priceOf(FLASH)).toEqual({ inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 });
    expect(() => prices.remove(FLASH)).toThrow(/You set no price/);
  });

  it("keeps a price another process saves right after this one wrote the file", () => {
    const { prices, file, root } = book("two-processes");
    const other = StudioPriceBook.forStore(path.join(path.dirname(file), "studio.sqlite"), root);
    const rates = { inputPerMillionUsd: 1, outputPerMillionUsd: 2 };
    const { renameSync } = fs;
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      fs.renameSync = renameSync;
      syncBuiltinESMExports();
      other.set("test:theirs", rates);
    };
    syncBuiltinESMExports();
    try { prices.set("test:mine", rates); } finally { fs.renameSync = renameSync; syncBuiltinESMExports(); }
    expect(prices.priceOf("test:theirs")).toEqual(rates);
    prices.set("test:next", rates);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).prices)).toEqual(["test:mine", "test:next", "test:theirs"]);
  });

  it("applies a hand edit to the next lookup, and never overwrites a file that is not valid JSON", () => {
    const { prices, file } = book("hand");
    writeFileSync(file, JSON.stringify({ prices: { "groq:llama": { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.2 } } }));
    expect(prices.priceOf("groq:llama")).toEqual({ inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.2 });
    writeFileSync(file, "{ broken");
    expect(prices.priceOf("groq:llama")).toBeUndefined();
    expect(prices.table().problem).toBe(`${path.join(".omega", "studio", "prices.json")} is not valid JSON.`);
    let refused: unknown;
    try { prices.set("groq:llama", { inputPerMillionUsd: 1, outputPerMillionUsd: 1 }); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(StudioProtocolError);
    expect([(refused as StudioProtocolError).status, (refused as StudioProtocolError).code]).toEqual([409, "prices_file_invalid"]);
    expect(() => prices.remove("groq:llama")).toThrow(expect.objectContaining({ status: 409, code: "prices_file_invalid" }));
    expect(readFileSync(file, "utf8")).toBe("{ broken");
    expect(prices.priceOf(FLASH)).toEqual({ inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 });
  });

  it("refuses a bad model id or rate before writing anything; a store in memory writes nothing", () => {
    const { prices, file } = book("refuse");
    expect(() => prices.set("two words", { inputPerMillionUsd: 1, outputPerMillionUsd: 1 })).toThrow(/model id/);
    expect(() => prices.set("ok:model", { inputPerMillionUsd: -1, outputPerMillionUsd: 1 })).toThrow(/inputPerMillionUsd/);
    expect(() => statSync(file)).toThrow();
    const memory = StudioPriceBook.forStore(":memory:");
    memory.set("ok:model", { inputPerMillionUsd: 1, outputPerMillionUsd: 1 });
    expect(memory.table()).toMatchObject({ file: null, problem: null });
    expect(memory.priceOf("ok:model")).toEqual({ inputPerMillionUsd: 1, outputPerMillionUsd: 1 });
  });
});

describe("pricing a model call as it is recorded", () => {
  const event = (call: Partial<StudioModelCall>, kind = "studio.model.called") => ({
    kind, timestamp: "2026-10-16T10:00:00.000Z", workflowId: "w", workflowRunId: "wr", traceId: "t", nodeId: "draft",
    metadata: { modelCall: { callId: "c1", model: FLASH, turn: 0, startedAt: null, durationMs: null, usage: null, costUsd: null, toolCalls: [], content: null, ...call } }
  }) as unknown as AgentWorkflowStreamEvent;
  const prices = StudioPriceBook.forStore(":memory:");
  const costOf = (value: AgentWorkflowStreamEvent) => ((value.metadata as unknown as { modelCall: StudioModelCall }).modelCall).costUsd;

  it("is the reported tokens × the model's price; reasoning tokens (total − input) at the output rate", () => {
    const priced = pricedCallEvent(event({ usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1200 } }), prices);
    expect(costOf(priced)).toBeCloseTo((1000 * 1.5 + 200 * 9) / 1e6, 15);
    expect(priced).toMatchObject({ kind: "studio.model.called", nodeId: "draft" });
  });

  it("keeps the two rates it priced with, so the cost can be worked out again from the record alone", () => {
    const usage = { inputTokens: 272, outputTokens: 34, reasoningTokens: 593, totalTokens: 899 };
    const call = (pricedCallEvent(event({ usage }), prices).metadata as unknown as { modelCall: StudioModelCall }).modelCall;
    expect(call.price).toEqual({ inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 });
    // input at the input rate; output and thinking at the output rate: nothing else goes into the cost.
    expect(call.costUsd).toBeCloseTo((272 * call.price!.inputPerMillionUsd + (34 + 593) * call.price!.outputPerMillionUsd) / 1e6, 15);
    // An unpriced call carries no rates (nothing was used).
    const unpriced = (pricedCallEvent(event({ model: "fn-model", usage }), prices).metadata as unknown as { modelCall: StudioModelCall }).modelCall;
    expect(unpriced.price).toBeUndefined();
  });

  it("stays null with no price or no counts, and leaves every other event and an already-priced call as they are", () => {
    const unpricedModel = event({ model: "fn-model", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
    expect(pricedCallEvent(unpricedModel, prices)).toBe(unpricedModel);
    const noUsage = event({});
    expect(pricedCallEvent(noUsage, prices)).toBe(noUsage);
    const other = event({ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }, "workflow.step.finished");
    expect(pricedCallEvent(other, prices)).toBe(other);
    const already = event({ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, costUsd: 0.5 });
    expect(pricedCallEvent(already, prices)).toBe(already);
    expect(pricedCallEvent(event({ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }), undefined).metadata).toMatchObject({ modelCall: { costUsd: null } });
    const throwing = { priceOf: () => { throw new Error("unreadable"); } };
    expect(costOf(pricedCallEvent(event({ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }), throwing))).toBeNull();
  });
});
