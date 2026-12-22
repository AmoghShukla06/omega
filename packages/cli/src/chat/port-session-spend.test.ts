import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelUsage } from "@omega/core";
import { SESSION_TOKEN_BUDGET_REASON, chatModelPrice, countTurnRequest, createChatSessionBudgetedProvider, createChatSessionSpend, priceChatTurn, type ChatSessionCost, type ChatTurnRequests } from "./turn-cost.js";
import { createSocietyUsageLedger } from "../society/society-usage-ledger.js";
import { createUsageCountingProvider } from "../society/usage-counter.js";
import { declareRouteBilling } from "../providers/resolve-selection.js";

const freshCost = (): ChatSessionCost => ({ inputTokens: 0, outputTokens: 0, usd: 0, priced: false });
const usage: ModelUsage = { inputTokens: 1_000, outputTokens: 100, cacheReadInputTokens: 600, reasoningTokens: 20 };

describe("B7 recorded S2 route-aware pricing composition", () => {
  it("keeps the full usage object through the society ledger and settles cached/thinking spend once", () => {
    const cost = freshCost();
    const received: unknown[] = [];
    const spend = createChatSessionSpend({ cost, getModel: () => "never-price-this-label", priceUsage: (value) => {
      received.push(value);
      return priceChatTurn({ providerId: "vertex:gemini-3.5-flash", usage: value });
    } });
    const ledger = createSocietyUsageLedger({ session: spend.society({ live: true }) });
    ledger.record("member", "member", usage);
    expect(received).toEqual([usage]);
    expect(received[0]).toBe(usage);
    expect(ledger.totals()).toEqual(usage);
    expect(cost.usd).toBeCloseTo(0.00177, 12);
    expect(cost.children).toEqual([
      expect.objectContaining({ id: "society", model: "never-price-this-label", inputTokens: 1_000, outputTokens: 100, priced: true })
    ]);
    expect(cost.children?.[0]?.usd).toBeCloseTo(0.00177, 12);
    const settled = spend.settleTurn(undefined);
    expect(settled.costUsd).toBeCloseTo(0.00177, 12);
    expect(cost.usd).toBeCloseTo(0.00177, 12);
    expect(spend.takePending()).toBeUndefined();
  });

  it("attributes society provider calls to the participant and model that ran them", async () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({
      cost,
      getModel: () => "session-model",
      priceUsage: () => ({ usd: 0.01 }),
    });
    const ledger = createSocietyUsageLedger({ session: spend.society({ live: true }) });
    const provider = ledger.providerFor({
      id: "provider-model",
      supports: ["text"],
      generate: async () => ({ content: "ok", usage }),
    }, "member-a", "member");

    await provider.generate({
      agent: { id: "member-agent", name: "Member", instructions: "", model: "member-model" } as never,
      messages: [],
      tools: [],
      modalities: ["text"],
    });

    expect(cost.children).toEqual([
      expect.objectContaining({ id: "member-a", model: "member-model", inputTokens: 1_000, outputTokens: 100, usd: 0.01, priced: true })
    ]);
  });

  it("prices a side call with its own model and route, not the lead model", () => {
    const cost = freshCost();
    const leadModel = "vertex:gemini-3.5-flash";
    const sideModel = "claude-sonnet-5-5";
    const sideRoute = { providerId: "anthropic", endpointId: "messages", modelId: sideModel };
    const sideUsage: ModelUsage = { inputTokens: 1_000_000, outputTokens: 0 };
    const sidePrice = priceChatTurn({ providerId: sideModel, model: sideModel, route: sideRoute, usage: sideUsage });
    const leadPrice = priceChatTurn({ providerId: leadModel, usage: sideUsage });
    expect(sidePrice?.usd).toBeDefined();
    expect(leadPrice?.usd).toBeDefined();
    expect(sidePrice?.usd).not.toBe(leadPrice?.usd);

    const spend = createChatSessionSpend({
      cost,
      getModel: () => leadModel,
      priceUsage: (value, attribution) => priceChatTurn({
        providerId: attribution?.providerId ?? leadModel,
        ...(attribution?.model !== undefined ? { model: attribution.model } : {}),
        route: attribution?.route,
        usage: value
      })
    });
    spend.society({ live: true }).add?.(sideUsage, { id: "side-member", providerId: sideModel, model: sideModel, route: sideRoute });
    expect(cost.usd).toBe(sidePrice?.usd);
  });

  it("does not fall back to model-name prices for plan or unreported gateway usage", () => {
    for (const billing of ["plan", "gateway"] as const) {
      const route = { providerId: "openai", endpointId: "fixture", modelId: "gpt-4o" };
      declareRouteBilling(route, billing);
      const cost = freshCost();
      const spend = createChatSessionSpend({ cost, getModel: () => "gpt-4o", priceUsage: (value) =>
        priceChatTurn({ providerId: "gpt-4o", usage: value, route }) });
      spend.add(usage);
      const settled = spend.settleTurn(undefined);
      expect(cost.usd).toBe(0);
      expect(cost.priced).toBe(false);
      expect(cost.unpricedTurns).toBe(1);
      expect(settled.costUsd).toBeUndefined();
      expect(settled.unpricedReason).toBe(billing === "plan" ? "billed by your plan, not per token" : "the gateway reported no cost for this call");
    }
  });

  it("peeks the side usage the sentinel has not seen yet, without taking it", () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "vertex:gemini-3.5-flash" });
    expect(spend.peekPendingBilled()).toBeUndefined();
    spend.add(usage);
    const peeked = spend.peekPendingBilled();
    expect(peeked?.totalTokens).toBe(1_100);
    expect(peeked?.totalCostUsd).toBe(cost.usd);
    expect(spend.takePending()).toEqual({ inputTokens: 1_000, outputTokens: 100 });
    expect(spend.peekPendingBilled()).toBeUndefined();
    spend.add(usage);
    spend.markPendingBilled();
    expect(spend.peekPendingBilled()).toBeUndefined();
  });

  it("does not replay side usage after it has been added to the billed sentinel", () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "vertex:gemini-3.5-flash" });
    spend.add(usage);
    spend.markPendingBilled();
    expect(spend.takePending()).toBeUndefined();
    expect(cost.inputTokens).toBe(1_000);
    expect(cost.outputTokens).toBe(100);
  });

  it("records lead and side requests by category for usage comparisons", () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "vertex:gemini-3.5-flash" });
    spend.recordLead({ inputTokens: 10, outputTokens: 2 });
    spend.add({ inputTokens: 20, outputTokens: 3 }, "lanes");
    spend.add({ inputTokens: 30, outputTokens: 4 }, "compaction");
    spend.recordSide({ inputTokens: 40, outputTokens: 5 }, "failover");
    expect(cost.usage).toEqual({
      protocol: "omega-chat-usage/v1",
      lead: { requests: 1, inputTokens: 10, outputTokens: 2 },
      side: {
        lanes: { requests: 1, inputTokens: 20, outputTokens: 3 },
        compaction: { requests: 1, inputTokens: 30, outputTokens: 4 },
        recovery: { requests: 0, inputTokens: 0, outputTokens: 0 },
        failover: { requests: 1, inputTokens: 40, outputTokens: 5 },
        society: { requests: 0, inputTokens: 0, outputTokens: 0 },
        other: { requests: 0, inputTokens: 0, outputTokens: 0 }
      }
    });
  });

  it("keeps recording after /new or a resume replaces the session's usage ledger", () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "vertex:gemini-3.5-flash" });
    spend.recordLead({ inputTokens: 10, outputTokens: 2 });
    cost.usage = undefined; // what /new and /clear do
    spend.recordLead({ inputTokens: 7, outputTokens: 1 });
    const fresh = cost as ChatSessionCost; // the assignment above narrowed `usage`; the spend wrote it since
    expect(fresh.usage?.lead).toEqual({ requests: 1, inputTokens: 7, outputTokens: 1 });
    spend.add({ inputTokens: 3, outputTokens: 1 }, "lanes");
    expect(fresh.usage?.side.lanes).toEqual({ requests: 1, inputTokens: 3, outputTokens: 1 });
  });

  it("counts a turn's lead requests per model response, not per turn", () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "vertex:gemini-3.5-flash" });
    const requests: ChatTurnRequests = {};
    for (const inputTokens of [100, 200, 300]) countTurnRequest(requests, "lead", { inputTokens, outputTokens: 10 });
    spend.settleTurn({ inputTokens: 600, outputTokens: 30 }, requests);
    expect(cost.usage?.lead).toEqual({ requests: 3, inputTokens: 600, outputTokens: 30 });
  });

  it("splits a recovered turn between the lead's first pass and the recovery", () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "vertex:gemini-3.5-flash" });
    const requests: ChatTurnRequests = {};
    countTurnRequest(requests, "lead", { inputTokens: 100, outputTokens: 10 });
    countTurnRequest(requests, "lead", { inputTokens: 150, outputTokens: 10 });
    countTurnRequest(requests, "recovery", { inputTokens: 200, outputTokens: 20 });
    // The turn's aggregate also carries a failed call that never produced a response reading.
    spend.recordTurn({ inputTokens: 500, outputTokens: 45 }, requests, "recovery");
    expect(cost.usage?.lead).toEqual({ requests: 2, inputTokens: 250, outputTokens: 20 });
    expect(cost.usage?.side.recovery).toEqual({ requests: 1, inputTokens: 250, outputTokens: 25 });
  });

  it("counts a turn with no response readings once, under its source", () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "vertex:gemini-3.5-flash" });
    spend.recordTurn({ inputTokens: 40, outputTokens: 5 }, {}, "failover");
    expect(cost.usage?.lead.requests).toBe(0);
    expect(cost.usage?.side.failover).toEqual({ requests: 1, inputTokens: 40, outputTokens: 5 });
  });

  it("writes child rows through an accessor-backed cost, across a reset of the rows", () => {
    // The TUI hands the accumulator a view whose fields read and write its session cost.
    const session: ChatSessionCost = { ...freshCost(), children: [] };
    const view: ChatSessionCost = {
      get inputTokens() { return session.inputTokens; }, set inputTokens(value) { session.inputTokens = value; },
      get outputTokens() { return session.outputTokens; }, set outputTokens(value) { session.outputTokens = value; },
      get usd() { return session.usd; }, set usd(value) { session.usd = value; },
      get priced() { return session.priced; }, set priced(value) { session.priced = value; },
      get children() { return (session.children ??= []); }, set children(value) { session.children = value; },
    };
    const spend = createChatSessionSpend({ cost: view, getModel: () => "vertex:gemini-3.5-flash" });
    spend.add({ inputTokens: 10, outputTokens: 1 }, "lanes", { id: "bg-1", model: "vertex:gemini-3.5-flash" });
    expect(session.children?.map((child) => child.id)).toEqual(["bg-1"]);
    session.children = []; // what /new does
    spend.add({ inputTokens: 5, outputTokens: 1 }, "lanes", { id: "bg-2", model: "vertex:gemini-3.5-flash" });
    expect(session.children?.map((child) => child.id)).toEqual(["bg-2"]);
  });

  it("marks live society usage for aggregate sentinel settlement", () => {
    const cost = freshCost();
    let observedTokens = 0;
    const spend = createChatSessionSpend({
      cost,
      getModel: () => "vertex:gemini-3.5-flash",
      onAdd: (value, _billed, source) => {
        if (source !== "society") observedTokens += (value.inputTokens ?? 0) + (value.outputTokens ?? 0);
      },
    });
    spend.society({ live: true }).add?.(usage);
    spend.markPendingBilled();
    expect(observedTokens, "member usage waits for the society aggregate").toBe(0);
    expect(spend.takePending()).toBeUndefined();
    observedTokens += usage.inputTokens! + usage.outputTokens!;
    expect(observedTokens).toBe(1_100);
  });

  it("takes already-priced side dollars without repricing them after a model switch", () => {
    const cost = freshCost();
    let providerId = "vertex:gemini-3.5-flash";
    const spend = createChatSessionSpend({ cost, getModel: () => providerId, priceUsage: (value) => priceChatTurn({ providerId, usage: value }) });
    spend.add(usage);
    providerId = "unlisted:model";
    let pending: { readonly usd?: number; readonly unpricedReason?: string } = {};
    expect(spend.takePending((value) => { pending = value; })).toEqual({ inputTokens: 1_000, outputTokens: 100 });
    expect(pending.usd).toBeCloseTo(0.00177, 12);
    expect(cost.usd).toBeCloseTo(0.00177, 12);
    expect(spend.takePending()).toBeUndefined();
  });

  it("a mixed priced and unpriced settlement retains both the known dollars and the missing-price reason", () => {
    const cost = freshCost();
    let providerId = "vertex:gemini-3.5-flash";
    const spend = createChatSessionSpend({ cost, getModel: () => providerId, priceUsage: (value) => priceChatTurn({ providerId, usage: value }) });
    spend.add(usage);
    providerId = "unlisted:model";
    const settled = spend.settleTurn(usage);
    expect(settled.costUsd).toBeCloseTo(0.00177, 12);
    expect(settled.unpricedReason).toBe("price unknown for this model");
    expect(cost.unpricedTurns).toBe(1);
    expect(cost.unpricedReasons).toEqual(["price unknown for this model"]);
  });

  it("holds concurrent side calls against the budget a society checks, and releases the estimate on settlement", () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "fixture", tokenBudget: 100 });
    const first = spend.reserve({ inputTokens: 60, outputTokens: 40 });
    expect(spend.blockReason({ inputTokens: 1, outputTokens: 1 })).toBe(SESSION_TOKEN_BUDGET_REASON);
    first.settle({ inputTokens: 10, outputTokens: 5 });
    expect(spend.blockReason()).toBeUndefined();
    const second = spend.reserve({ inputTokens: 40, outputTokens: 40 });
    second.release();
    expect(spend.blockReason()).toBeUndefined();
    expect(cost).toMatchObject({ inputTokens: 10, outputTokens: 5 });
  });

  it("does not retain a reservation when the caller abandons a failed physical call", () => {
    const spend = createChatSessionSpend({ cost: freshCost(), getModel: () => "fixture", tokenBudget: 10 });
    const reservation = spend.reserve({ inputTokens: 5, outputTokens: 5 });
    reservation.release();
    expect(spend.blockReason({ inputTokens: 5, outputTokens: 4 })).toBeUndefined();
  });

  it("answers a side call past the session budget, which only warns, and counts its real usage", async () => {
    const spend = createChatSessionSpend({ cost: freshCost(), getModel: () => "fixture", tokenBudget: 4 });
    let calls = 0;
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      generate: async (_request: ModelRequest) => {
        calls += 1;
        return { content: "ok", usage: { inputTokens: 2, outputTokens: 3 } };
      },
    };
    const budgeted = createChatSessionBudgetedProvider(provider, () => spend);
    await budgeted.generate({
      agent: { id: "fixture-agent", name: "Fixture", model: "fixture", instructions: "test" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
    });
    expect(calls).toBe(1);
    expect(spend.cost).toMatchObject({ inputTokens: 2, outputTokens: 3 });
    expect(spend.blockReason()).toBe(SESSION_TOKEN_BUDGET_REASON);
    await budgeted.generate({
      agent: { id: "fixture-agent", name: "Fixture", model: "fixture", instructions: "test" },
      messages: [{ role: "user", content: "x".repeat(120) }],
      tools: [],
      modalities: ["text"],
    });
    expect(calls).toBe(2);
    expect(spend.cost).toMatchObject({ inputTokens: 4, outputTokens: 6 });
  });

  it("the counting wrapper retains its provider's exact route object", () => {
    const route = { providerId: "openai", endpointId: "codex", modelId: "gpt-4o" };
    const provider: ModelProvider = { id: "gpt-4o", route, supports: ["text"], generate: async () => ({ content: "ok", usage }) };
    expect(createUsageCountingProvider(provider).route).toBe(route);
  });
});

describe("the society ledger keeps the one-hour cache-write split", () => {
  it("sums cacheWrite1hInputTokens and prices it at the one-hour rate", () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "claude-sonnet-5-5" });
    const ledger = createSocietyUsageLedger({ session: spend.society({ live: true }) });
    const call: ModelUsage = { inputTokens: 1_000_000, outputTokens: 0, cacheWriteInputTokens: 1_000_000, cacheWrite1hInputTokens: 1_000_000 };
    ledger.record("member", "member", call);
    ledger.record("member", "member", { inputTokens: 10, outputTokens: 0, cacheWriteInputTokens: 10, cacheWrite1hInputTokens: 4 });
    expect(ledger.totals()).toMatchObject({ cacheWriteInputTokens: 1_000_010, cacheWrite1hInputTokens: 1_000_004 });
    expect(cost.usd).toBeCloseTo(2 * chatModelPrice("claude-sonnet-5-5")!.inputPerMillionUsd, 3);
  });
});
