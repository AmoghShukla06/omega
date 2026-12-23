import { describe, expect, it } from "vitest";
import {
  createProviderFailover,
  createRetryingModelProvider,
  InMemoryTraceSink,
  type ModelProvider,
  modelRouter,
  OmegaRuntime,
  PidBudgetController,
  ProviderRegistry,
  resolvePidBudgetControllerOptionsFromEnv,
  StructuredResponsesProvider,
  withModelFallback,
  withModelFallbacks,
} from "./index.js";

const agent = {
  id: "one-shot",
  name: "One shot",
  instructions: "Answer briefly.",
  model: "login-route",
};

function setup(
  honorsMaxOutputTokens: boolean,
  wrap: (route: ModelProvider) => ModelProvider = (route) => route,
) {
  const bodies: Record<string, unknown>[] = [];
  const trace = new InMemoryTraceSink();
  const provider = new StructuredResponsesProvider({
    id: "login-route",
    model: "gpt-5.5",
    baseUrl: "https://example.test/v1",
    honorsMaxOutputTokens,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const message = {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Hello." }],
      };
      const response = { id: "resp_1", model: "gpt-5.5", status: "completed", output: [message] };
      if (body.stream !== true) return Response.json(response);
      const events = [
        {
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta: "Hello.",
        },
        { type: "response.completed", response },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return {
    bodies,
    trace,
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(wrap(provider)),
      trace,
    }),
  };
}

function advisedCaps(trace: InMemoryTraceSink): unknown[] {
  return trace.events
    .filter((event) => event.kind === "runtime.pid_budget_advisory")
    .map((event) => (event.data as { maxOutputTokens?: number }).maxOutputTokens);
}

describe("the budget controller's output cap", () => {
  it("is left out on a route that refuses capped requests", async () => {
    const { bodies, runtime, trace } = setup(false);
    const pidBudgetController = new PidBudgetController({
      headlessAutonomous: true,
      autonomousExecutionAdvisory: true,
    });

    const result = await runtime.run(agent, { input: "Say hello." }, { pidBudgetController });

    expect(result.content).toBe("Hello.");
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body).not.toHaveProperty("max_output_tokens");
    const caps = advisedCaps(trace);
    expect(caps.length).toBeGreaterThan(0);
    for (const cap of caps) expect(cap).toBeUndefined();
  });

  it("is still sent on a route that enforces it", async () => {
    const { bodies, runtime, trace } = setup(true);
    const pidBudgetController = new PidBudgetController({
      headlessAutonomous: true,
      autonomousExecutionAdvisory: true,
    });

    await runtime.run(agent, { input: "Say hello." }, { pidBudgetController });

    expect(bodies[0]?.max_output_tokens).toEqual(expect.any(Number));
    expect(advisedCaps(trace)[0]).toEqual(expect.any(Number));
  });

  it("does not hide a cap the caller set: the refusing route still refuses it", async () => {
    const { bodies, runtime } = setup(false);
    const pidBudgetController = new PidBudgetController({ headlessAutonomous: true });

    await expect(
      runtime.run(
        agent,
        { input: "Say hello." },
        { pidBudgetController, modelSettings: { maxOutputTokens: 321 } },
      ),
    ).rejects.toThrow("does not support provider-side maxOutputTokens");
    expect(bodies).toHaveLength(0);
  });

  it("does not drop a cap chosen with OMEGA_MAX_OUTPUT_TOKENS: the refusing route still refuses it", async () => {
    const { bodies, runtime } = setup(false);
    const pidBudgetController = new PidBudgetController(
      resolvePidBudgetControllerOptionsFromEnv(
        { OMEGA_MAX_OUTPUT_TOKENS: "4000" },
        { headlessAutonomous: true },
      ),
    );

    await expect(
      runtime.run(agent, { input: "Say hello." }, { pidBudgetController }),
    ).rejects.toThrow("does not support provider-side maxOutputTokens");
    expect(bodies).toHaveLength(0);
  });

  const backup = (declared: Pick<ModelProvider, "honorsMaxOutputTokens">): ModelProvider => ({
    id: "backup",
    supports: ["text"],
    ...declared,
    async generate() {
      throw new Error("the first route answers");
    },
  });
  const chains: [string, (members: readonly ModelProvider[]) => ModelProvider][] = [
    ["withModelFallback", (members) => withModelFallback(members)],
    ["createProviderFailover", (members) => createProviderFailover({ providers: members })],
  ];

  it.each(chains)(
    "is still sent through %s when a backup says nothing about caps",
    async (_name, chain) => {
      const { bodies, runtime } = setup(true, (route) => chain([route, backup({})]));
      const pidBudgetController = new PidBudgetController({ headlessAutonomous: true });

      await runtime.run(agent, { input: "Say hello." }, { pidBudgetController });

      expect(bodies[0]?.max_output_tokens).toEqual(expect.any(Number));
    },
  );

  it.each(chains)(
    "is left out through %s when one member refuses capped requests",
    async (_name, chain) => {
      const { bodies, runtime } = setup(false, (route) =>
        chain([route, backup({ honorsMaxOutputTokens: true })]),
      );
      const pidBudgetController = new PidBudgetController({ headlessAutonomous: true });

      const result = await runtime.run(agent, { input: "Say hello." }, { pidBudgetController });

      expect(result.content).toBe("Hello.");
      expect(bodies.length).toBeGreaterThan(0);
      for (const body of bodies) expect(body).not.toHaveProperty("max_output_tokens");
    },
  );

  it.each(chains)("%s claims a cap only when every member enforces it", (_name, chain) => {
    const yes = backup({ honorsMaxOutputTokens: true });
    expect(chain([yes, { ...yes, id: "b" }]).honorsMaxOutputTokens).toBe(true);
    expect(chain([yes, { ...backup({}), id: "b" }]).honorsMaxOutputTokens).toBeUndefined();
    expect(
      chain([yes, { ...backup({ honorsMaxOutputTokens: false }), id: "b" }]).honorsMaxOutputTokens,
    ).toBe(false);
  });

  it.each(chains)("a cap the caller set still goes through %s", async (_name, chain) => {
    const { bodies, runtime } = setup(true, (route) => chain([route, backup({})]));
    const pidBudgetController = new PidBudgetController({ headlessAutonomous: true });

    await runtime.run(
      agent,
      { input: "Say hello." },
      { pidBudgetController, modelSettings: { maxOutputTokens: 321 } },
    );

    expect(bodies[0]?.max_output_tokens).toBe(321);
  });

  it.each(chains)("%s sees a refusing route inside another chain", (_name, chain) => {
    const yes = backup({ honorsMaxOutputTokens: true });
    const inner = withModelFallback([
      yes,
      { ...backup({ honorsMaxOutputTokens: false }), id: "b" },
    ]);
    expect(chain([{ ...yes, id: "c" }, inner]).honorsMaxOutputTokens).toBe(false);
  });

  it.each([
    [
      "withModelFallback",
      (members: readonly ModelProvider[]) => withModelFallback(members, { retryOn: () => true }),
    ],
    [
      "createProviderFailover",
      (members: readonly ModelProvider[]) =>
        createProviderFailover({ providers: members, isHardFailure: () => true }),
    ],
  ])(
    "a money budget still limits the paid backup of a refusing route in %s",
    async (_name, chain) => {
      const caps: (number | undefined)[] = [];
      const paid: ModelProvider = {
        id: "paid",
        supports: ["text"],
        billing: "paid",
        honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: () => 100 },
        async generate(request) {
          caps.push(request.maxOutputTokens);
          const outputTokens = request.maxOutputTokens ?? 1_000_000; // as long an answer as the request allows
          return {
            content: "A long answer.",
            usage: { inputTokens: 100, outputTokens, totalTokens: 100 + outputTokens },
          };
        },
      };
      const refusing: ModelProvider = {
        ...backup({ honorsMaxOutputTokens: false }),
        id: "login",
        billing: "paid",
        hardBudget: { estimateInputTokens: () => 100 },
      };
      const price = { inputPerMillionUsd: 1, outputPerMillionUsd: 20 };
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(chain([refusing, paid])),
        spendBudget: { maxRunUsd: 0.01, priceTable: { login: price, paid: price } },
      });
      const pidBudgetController = new PidBudgetController({ headlessAutonomous: true });

      await runtime.run(
        { ...agent, model: "login" },
        { input: "Say hello." },
        { pidBudgetController },
      );

      // $0.01 less $0.0001 of input leaves 495 output tokens at $20 per million.
      expect(caps).toEqual([495]);
    },
  );

  const outage: ModelProvider = {
    id: "outage",
    supports: ["text"],
    honorsMaxOutputTokens: true,
    async generate() {
      throw Object.assign(new Error("unavailable"), { status: 503 });
    },
  };

  it.each([
    ["withModelFallbacks", (route: ModelProvider) => withModelFallbacks(outage, [route])],
    ["modelRouter", (route: ModelProvider) => modelRouter({ providers: [route] })],
    [
      "a retry around modelRouter",
      (route: ModelProvider) => createRetryingModelProvider(modelRouter({ providers: [route] })),
    ],
  ])("is left out when %s can reach a route that refuses capped requests", async (_name, chain) => {
    const { bodies, runtime } = setup(false, (route) => ({ ...chain(route), id: "login-route" }));
    const pidBudgetController = new PidBudgetController({ headlessAutonomous: true });

    const result = await runtime.run(agent, { input: "Say hello." }, { pidBudgetController });

    expect(result.content).toBe("Hello.");
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body).not.toHaveProperty("max_output_tokens");
  });

  it.each([
    ["withModelFallbacks", (route: ModelProvider) => withModelFallbacks(route, [backup({})])],
    ["modelRouter", (route: ModelProvider) => modelRouter({ providers: [route, backup({})] })],
  ])("is still sent through %s when no route refuses capped requests", async (_name, chain) => {
    const { bodies, runtime } = setup(true, (route) => ({ ...chain(route), id: "login-route" }));
    const pidBudgetController = new PidBudgetController({ headlessAutonomous: true });

    await runtime.run(agent, { input: "Say hello." }, { pidBudgetController });

    expect(bodies[0]?.max_output_tokens).toEqual(expect.any(Number));
  });

  it.each([
    ...chains,
    [
      "withModelFallbacks",
      ([first, ...rest]: readonly ModelProvider[]) => withModelFallbacks(first!, rest),
    ],
    [
      "modelRouter",
      (members: readonly ModelProvider[]) => modelRouter({ id: "paid", providers: members }),
    ],
  ])(
    "a hard spend budget still runs and limits %s with a backup that refuses capped requests",
    async (_name, chain) => {
      const caps: (number | undefined)[] = [];
      const paid: ModelProvider = {
        id: "paid",
        supports: ["text"],
        billing: "paid",
        honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: () => 100 },
        async generate(request) {
          caps.push(request.maxOutputTokens);
          return {
            content: "Hello.",
            usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 },
          };
        },
      };
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(
          chain([paid, backup({ honorsMaxOutputTokens: false })]),
        ),
        spendBudget: {
          maxRunUsd: 0.01,
          priceTable: { paid: { inputPerMillionUsd: 1, outputPerMillionUsd: 20 } },
        },
      });
      const pidBudgetController = new PidBudgetController({ headlessAutonomous: true });

      const result = await runtime.run(
        { ...agent, model: "paid" },
        { input: "Say hello." },
        { pidBudgetController },
      );

      expect(result.content).toBe("Hello.");
      expect(caps).toEqual([495]);
    },
  );
});
