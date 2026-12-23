import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  PidBudgetController,
  ProviderRegistry,
  resolvePidBudgetControllerOptionsFromEnv,
  StructuredResponsesProvider,
} from "./index.js";

const agent = {
  id: "one-shot",
  name: "One shot",
  instructions: "Answer briefly.",
  model: "login-route",
};

function setup(honorsMaxOutputTokens: boolean) {
  const bodies: Record<string, unknown>[] = [];
  const trace = new InMemoryTraceSink();
  const provider = new StructuredResponsesProvider({
    id: "login-route",
    model: "gpt-5.5",
    baseUrl: "https://example.test/v1",
    honorsMaxOutputTokens,
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const message = {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Hello." }],
      };
      const response = { id: "resp_1", model: "gpt-5.5", status: "completed", output: [message] };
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
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace }),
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
});
