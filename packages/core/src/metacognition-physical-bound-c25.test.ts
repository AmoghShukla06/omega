import { describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  createInternalReviewModelProvider,
  createMetacognitionFromProvider,
  createModelAdversarialVerifier,
  createRunCappedModelProvider,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  gatewayModel,
  modelCapabilitySetFrom,
  modelRouter,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
} from "./index.js";

const ASSESSMENT = { confidence: 0.9, rationale: "Checked evidence." };
const JUDGE: AgentSpec = { id: "review", name: "Review", instructions: "Assess.", model: "fixture" };
const CONTEXT = { admitted: ["range passes"], lastAction: "check" };
const request = (text = "ordinary main turn"): ModelRequest => ({
  agent: JUDGE, messages: [{ role: "user", content: text }], tools: [], modalities: ["text"],
});

function adapter(id: string, options: {
  kind?: "chat" | "gateway" | "responses";
  effort?: "yes" | "unknown";
  maximum?: number;
  enforcement?: boolean;
  fail?: boolean;
  reply?: string;
  /**
   * Built-in adapters hard-code paid billing, which a hard ledger refuses without a price-table entry.
   * Ledger controls declare a caller-implemented free route (as the existing recorder fixture does).
   */
  free?: boolean;
} = {}) {
  const requests: ModelRequest[] = [];
  const bodies: Record<string, unknown>[] = [];
  const reply = options.reply ?? JSON.stringify(ASSESSMENT);
  const config = {
    id, model: "fixture-model", baseUrl: "https://fixture.invalid/v1", apiKey: "fixture",
    fetch: (async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (options.fail) return Response.json({ error: { message: "fixture unavailable" } }, { status: 503 });
      if (options.kind === "responses") return Response.json({
        id: "response-fixture", status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      });
      return Response.json({
        choices: [{ message: { role: "assistant", content: reply }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    }) as typeof fetch,
  };
  const physical = options.kind === "gateway" ? gatewayModel({ ...config, env: {}, retry: false })
    : options.kind === "responses" ? new StructuredResponsesProvider(config)
    : new ChatCompletionsCompatibleProvider(config);
  const provider = Object.create(physical, {
    capabilities: { get: () => modelCapabilitySetFrom({ reasoningEffort: options.effort ?? "yes" }, "endpoint") },
    limits: { get: () => options.maximum === undefined ? undefined
      : { outputTokens: { value: options.maximum, source: "endpoint" } } },
    ...(options.enforcement === undefined ? {} : { honorsMaxOutputTokens: { value: options.enforcement } }),
    ...(options.free === true ? { billing: { value: "free" } } : {}),
    generate: { value: (input: ModelRequest) => { requests.push(input); return physical.generate(input); } },
  }) as ModelProvider;
  const caps = () => bodies.map(body => body[options.kind === "responses" ? "max_output_tokens" : "max_tokens"]);
  return { provider, requests, bodies, caps };
}

async function assess(provider: ModelProvider) {
  expect(await createMetacognitionFromProvider(provider, JUDGE).assessConfidence("Fix range", CONTEXT)).toEqual(ASSESSMENT);
}

// These are injected-fetch request/wire controls, not observations of remote services.
describe("C25 physical review defaults", () => {
  for (const kind of ["chat", "gateway"] as const) {
    for (const effort of ["yes", "unknown"] as const) {
      it(`modelRouter ${kind} ${effort} carries a physical review cap but no main-turn cap`, async () => {
        const route = adapter("route", { kind, effort });
        const router = modelRouter({ providers: [route.provider] });
        expect(router.honorsMaxOutputTokens).toBeUndefined();
        await router.generate(request());
        await assess(router);
        await router.generate(request());
        const cap = effort === "yes" ? 4096 : 16384;
        expect(route.requests.map(r => r.maxOutputTokens)).toEqual([undefined, cap, undefined]);
        expect(route.caps()).toEqual([undefined, cap, undefined]);
      });
    }
  }

  for (const effort of ["yes", "unknown"] as const) {
    it(`unbudgeted ${effort} effort clamps the request and wire to a declared 2048 maximum`, async () => {
      const route = adapter("small", { effort, maximum: 2048 });
      await assess(route.provider);
      expect(route.requests[0]?.maxOutputTokens).toBe(2048);
      expect(route.caps()).toEqual([2048]);
      await route.provider.generate(request());
      expect(route.caps()).toEqual([2048, undefined]);
    });
  }

  it("fallback recomputes each route's effort and smaller output maximum", async () => {
    const first = adapter("first", { effort: "yes", maximum: 2048, fail: true });
    const second = adapter("second", { kind: "gateway", effort: "unknown", maximum: 512 });
    await assess(modelRouter({ providers: [first.provider, second.provider] }));
    expect(first.requests[0]?.maxOutputTokens).toBe(2048);
    expect(first.caps()).toEqual([2048]);
    expect(second.requests[0]?.maxOutputTokens).toBe(512);
    expect(second.caps()).toEqual([512]);
  });

  for (const unsupportedFirst of [true, false]) {
    it(`mixed composite leaves the non-enforcing Responses wire uncapped (${unsupportedFirst ? "first" : "fallback"})`, async () => {
      const nonEnforcing = adapter("unsupported", { kind: "responses", enforcement: false, maximum: 128, fail: unsupportedFirst });
      const enforcing = adapter("enforcing", { kind: "gateway", maximum: 2048, fail: !unsupportedFirst });
      const providers = unsupportedFirst ? [nonEnforcing.provider, enforcing.provider] : [enforcing.provider, nonEnforcing.provider];
      await assess(modelRouter({ providers }));
      expect(nonEnforcing.requests).toHaveLength(1);
      expect(nonEnforcing.requests[0]).not.toHaveProperty("maxOutputTokens");
      expect(nonEnforcing.caps()).toEqual([undefined]);
      expect(enforcing.requests[0]?.maxOutputTokens).toBe(2048);
      expect(enforcing.caps()).toEqual([2048]);
    });
  }

  it("nested routers apply the default only to the physical attempt", async () => {
    const route = adapter("leaf", { kind: "gateway", maximum: 1024 });
    await assess(modelRouter({ providers: [modelRouter({ id: "inner", providers: [route.provider] })] }));
    expect(route.requests).toHaveLength(1);
    expect(route.caps()).toEqual([1024]);
  });

  it("re-reads a changed maximum on every assessment", async () => {
    const options = { maximum: 2048 };
    const route = adapter("live", options);
    const port = createMetacognitionFromProvider(route.provider, JUDGE);
    await port.assessConfidence("first", CONTEXT);
    options.maximum = 512;
    await port.assessConfidence("second", CONTEXT);
    expect(route.caps()).toEqual([2048, 512]);
  });

  for (const maximum of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    it(`ignores an invalid declared maximum ${String(maximum)} rather than emitting an invalid cap`, async () => {
      const route = adapter("invalid", { maximum });
      await assess(route.provider);
      expect(route.caps()).toEqual([4096]);
    });
  }

  it("preserves opaque caller wrappers instead of following their inherited physical map", async () => {
    const route = adapter("leaf");
    const router = modelRouter({ providers: [route.provider] });
    let calls = 0;
    const wrapped = Object.create(router, { generate: { value: (input: ModelRequest) => {
      calls += 1;
      return router.generate({ ...input, maxOutputTokens: 256 });
    } } }) as ModelProvider;
    await assess(wrapped);
    expect(calls).toBe(1);
    expect(route.caps()).toEqual([256]);
  });

  it("preserves a tighter routed ledger allowance", async () => {
    const route = adapter("ledger", { maximum: 2048, free: true });
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 256 } });
    await assess(createSpendBudgetedModelProvider(modelRouter({ providers: [route.provider] }), ledger));
    expect(route.caps()).toEqual([256]);
    expect(ledger.snapshot().totalTokens).toBe(15);
  });
});

// Contract for the separately owned harness/CLI companion: the core callback uses
// the exported review-only provider, not an untagged explicit maxOutputTokens.
// This does not assert that those non-owned consumers have adopted the helper.
describe("C25 skeptic companion helper contract", () => {
  for (const effort of ["yes", "unknown"] as const) {
    for (const allowances of [[256], [20000, 256], [256, 20000]] as const) {
      it(`${effort} skeptic default preserves ledger allowances ${allowances.join("/")}`, async () => {
        const route = adapter("skeptic", { effort, reply: "VERDICT: CORRECT", free: true });
        const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: allowances[0] } });
        let budgeted = createSpendBudgetedModelProvider(route.provider, shared);
        const run = allowances.length === 2
          ? createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: allowances[1] } }) : undefined;
        if (run) budgeted = createRunCappedModelProvider(budgeted, run);
        const review = createInternalReviewModelProvider(budgeted);
        const verifier = createModelAdversarialVerifier({
          onError: "block",
          generate: async prompt => String((await review.generate(request(prompt))).content),
        });
        expect((await verifier.verify({ task: "Check range", claimedSolution: "range checked" })).accept).toBe(true);
        expect(route.requests[0]?.maxOutputTokens).toBe(256);
        expect(route.caps()).toEqual([256]);
        expect(shared.snapshot().totalTokens).toBe(15);
        if (run) expect(run.snapshot().totalTokens).toBe(15);
        // Ordinary explicit caller caps keep the established precedence, including stacked ledgers.
        await review.generate({ ...request(), maxOutputTokens: 2048 });
        expect(route.caps()).toEqual([256, 2048]);
        expect(shared.snapshot().totalTokens).toBe(30);
        if (run) expect(run.snapshot().totalTokens).toBe(30);
      });
    }
  }
});
