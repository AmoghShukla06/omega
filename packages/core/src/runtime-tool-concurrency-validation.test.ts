import { describe, expect, it, vi } from "vitest";
import {
  agent, createOmega, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, tool,
  type AgentSpec, type ModelProvider
} from "./index.js";

const invalidValues = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
const finiteCases = [[undefined, 4], [1, 1], [3, 3], [0, 1], [-3, 1], [0.5, 1], [2.75, 2]] as const;
const answerer: AgentSpec = { id: "answerer", name: "Answerer", instructions: "Answer.", model: "counting" };

function expectInvalid(make: () => unknown, name: string, value: number): void {
  expect(make).toThrow(RangeError);
  expect(make).toThrow(`${name} must be a finite number, got ${String(value)}.`);
}

describe("finite toolConcurrency configuration (L01-F6)", () => {
  it.each(invalidValues)("rejects runtime toolConcurrency %s during construction", (value) => {
    expectInvalid(() => new OmegaRuntime({ autoTracing: false, toolConcurrency: value }), "toolConcurrency", value);
    expectInvalid(() => createOmega({ autoTracing: false, toolConcurrency: value }), "toolConcurrency", value);
  });

  it.each(invalidValues)("rejects agent toolConcurrency %s during definition", (value) => {
    expectInvalid(() => agent({ ...answerer, toolConcurrency: value }), "agent.toolConcurrency", value);
  });

  it.each(invalidValues)("rejects plain and wrapped agent overrides %s before registration", (value) => {
    const app = createOmega({ autoTracing: false });
    const spec = { ...answerer, toolConcurrency: value };
    expectInvalid(() => app.registerAgent(spec), "agent.toolConcurrency", value);
    expectInvalid(() => app.registerAgent({ spec, tools: [] }), "agent.toolConcurrency", value);
    expect(() => app.getAgent(answerer.id)).toThrow("Unknown agent:");
    expectInvalid(() => createOmega({ autoTracing: false, agents: [spec] }), "agent.toolConcurrency", value);
  });

  it.each(invalidValues)("rejects a raw run override %s before any run side effects", async (value) => {
    const generate = vi.fn(async () => ({ content: "done" }));
    const sandboxFactory = vi.fn(() => { throw new Error("sandbox must not be created"); });
    const trace = new InMemoryTraceSink();
    const provider: ModelProvider = { id: answerer.model, supports: ["text"], generate };
    const runtime = new OmegaRuntime({
      autoTracing: false, trace, sandboxFactory, providers: new ProviderRegistry().register(provider)
    });
    const result = runtime.run({ ...answerer, toolConcurrency: value }, { input: "go" });
    await expect(result).rejects.toBeInstanceOf(RangeError);
    await expect(result).rejects.toThrow(`agent.toolConcurrency must be a finite number, got ${String(value)}.`);
    expect(generate).not.toHaveBeenCalled();
    expect(sandboxFactory).not.toHaveBeenCalled();
    expect(await trace.list()).toEqual([]);
  });

  it.each(invalidValues)("rejects a registered override mutated to %s before running", async (value) => {
    const spec = { ...answerer, toolConcurrency: 3 };
    const generate = vi.fn(async () => ({ content: "done" }));
    const app = createOmega({
      autoTracing: false, agents: [{ spec, tools: [] }],
      providers: [{ id: answerer.model, supports: ["text"], generate }]
    });
    spec.toolConcurrency = value;
    await expect(app.run("go")).rejects.toThrow(RangeError);
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(finiteCases)("retains construction and normalization for %s", (value, expected) => {
    const option = value === undefined ? {} : { toolConcurrency: value };
    const runtime = new OmegaRuntime({ autoTracing: false, ...option });
    expect(runtime.toolConcurrency).toBe(expected);
    const defined = agent({ ...answerer, ...option });
    expect(defined.spec.toolConcurrency).toBe(value);
    if (value === undefined) expect(Object.hasOwn(defined.spec, "toolConcurrency")).toBe(false);
    const app = createOmega({ autoTracing: false, agents: [defined], ...option });
    expect(app.runtime.toolConcurrency).toBe(expected);
    expect(app.getAgent(answerer.id).toolConcurrency).toBe(value);
  });

  it("does not impose a safe-integer ceiling on finite concurrency", () => {
    expect(new OmegaRuntime({ autoTracing: false, toolConcurrency: Number.MAX_VALUE }).toolConcurrency).toBe(Number.MAX_VALUE);
    expect(agent({ ...answerer, toolConcurrency: Number.MAX_VALUE }).spec.toolConcurrency).toBe(Number.MAX_VALUE);
  });

  for (const scope of ["runtime", "agent"] as const) {
    it.each(finiteCases)(`preserves ${scope} scheduling for %s`, async (value, expected) => {
      let active = 0;
      let peak = 0;
      let started = 0;
      let waiting: Array<() => void> = [];
      const lookup = tool({
        name: "lookup", description: "Read one item.", inputSchema: { index: "number" },
        annotations: { readOnly: true },
        async execute({ index }: { index: number }) {
          started += 1;
          peak = Math.max(peak, ++active);
          // Release only a complete window (or the last partial window), without timing assumptions.
          await new Promise<void>((resolve) => {
            waiting.push(resolve);
            if (waiting.length === expected || started === 4) {
              const window = waiting;
              waiting = [];
              for (const release of window) release();
            }
          });
          active -= 1;
          return { index };
        }
      });
      const provider: ModelProvider = {
        id: answerer.model, supports: ["text"],
        async generate(request) {
          return request.messages.some((message) => message.role === "tool")
            ? { content: "done" }
            : { content: "", toolCalls: [0, 1, 2, 3].map((index) => ({
                id: `call-${index}`, name: "lookup", arguments: { index }
              })) };
        }
      };
      const option = value === undefined ? {} : { toolConcurrency: value };
      const configured = scope === "agent" ? option : {};
      const defined = agent({ ...answerer, tools: [lookup], ...configured });
      // A finite agent override must take precedence over a different runtime default.
      const runtimeOption = scope === "runtime" || value === undefined ? option : { toolConcurrency: 4 }; // unset on both: the default 4
      const app = createOmega({ autoTracing: false, providers: [provider], agents: [defined], ...runtimeOption });
      const output = await app.run("go");
      expect(output.content).toBe("done");
      expect(peak).toBe(expected);
      expect(started).toBe(4);
      expect(output.toolResults.map((result) => [result.id, result.ok, result.content])).toEqual(
        [0, 1, 2, 3].map((index) => [`call-${index}`, true, { index }])
      );
    });
  }
});
