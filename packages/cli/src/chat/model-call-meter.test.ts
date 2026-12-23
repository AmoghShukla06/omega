import {
  createProviderFromModel,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { ModelCallAccount, type ModelCallRecord } from "./model-call-account.js";
import { createModelCallMeter } from "./model-call-meter.js";

const request: ModelRequest = {
  agent: { id: "chat", name: "Chat", model: "fixture", instructions: "Answer." },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  modalities: ["text"],
};
const usage = { inputTokens: 100, outputTokens: 10 };

function meter() {
  const calls: (ModelCallRecord | undefined)[] = [];
  const unowned: ModelCallRecord[] = [];
  const made = createModelCallMeter({
    getContext: () => ({ providerId: "fixture", model: "fixture" }),
    onCall: (call) => calls.push(call),
    onUnowned: (call) => unowned.push(call),
  });
  return { calls, unowned, wrap: made.wrapProvider };
}

function streaming(events: readonly ModelStreamEvent[], failure?: Error): ModelProvider {
  return {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "", usage }),
    async *stream() {
      yield* events;
      if (failure !== undefined) throw failure;
    },
  };
}
const read = async (provider: ModelProvider): Promise<void> => {
  for await (const _event of provider.stream!(request)) void _event;
};

describe("the call meter", () => {
  it.each([
    "anthropic:claude-sonnet-4-5",
    "openai:gpt-5.1",
    "deepseek:deepseek-chat",
    "gemini:gemini-2.5-flash",
    "openrouter:openai/gpt-4o-mini",
  ])("keeps everything %s says about itself", (model) => {
    const provider = createProviderFromModel(model, { apiKey: "test-key", env: {} });
    const wrapped = meter().wrap(provider);
    const lost = new Set<PropertyKey>();
    for (
      let at: object | null = provider;
      at !== null && at !== Object.prototype;
      at = Object.getPrototypeOf(at)
    ) {
      for (const key of Reflect.ownKeys(at)) {
        if (Reflect.get(provider, key) !== undefined && Reflect.get(wrapped, key) === undefined)
          lost.add(key);
      }
    }
    expect([...lost].map(String)).toEqual([]);
  });

  it("counts a call once however many copies of its usage come back, and once when wrapped twice", async () => {
    const t = meter();
    const provider = t.wrap(
      t.wrap(
        streaming([
          { kind: "model.stream.raw", raw: { usage: { input_tokens: 100, output_tokens: 1 } } },
          { kind: "model.stream.completed", response: { content: "done", usage } },
        ]),
      ),
    );
    const account = new ModelCallAccount();
    await account.run(() => read(provider));
    expect(t.calls).toHaveLength(1);
    expect(account.usage()).toMatchObject({ ...usage, totalTokens: 110 });
    expect(t.unowned).toEqual([]);
  });

  it("does not take a run's total, written on a stored error, for the usage of a call", async () => {
    const t = meter();
    const failure = new Error("unavailable");
    const provider = t.wrap(streaming([], failure));
    const account = new ModelCallAccount();
    await expect(account.run(() => read(provider))).rejects.toBe(failure);
    Object.assign(failure, { usage: { inputTokens: 5000, outputTokens: 500 } });
    await expect(account.run(() => read(provider))).rejects.toBe(failure);
    expect(account.calls).toEqual([]);
  });

  it("does not take another run's total, written on the reason a stop was given, for the usage of a call", async () => {
    const t = meter();
    // Two agents are stopped with one reason, and the first to settle has its run's total written on it.
    const reason = Object.assign(new Error("stopped"), {
      usage: { inputTokens: 5000, outputTokens: 500 },
    });
    const stopped = { ...request, signal: AbortSignal.abort(reason) };
    const failing: ModelProvider = {
      ...streaming(
        [{ kind: "model.stream.raw", raw: { usage: { input_tokens: 100, output_tokens: 1 } } }],
        reason,
      ),
      generate: async () => {
        throw reason;
      },
    };
    const provider = t.wrap(failing);
    const account = new ModelCallAccount();
    await expect(account.run(() => provider.generate(stopped))).rejects.toBe(reason);
    expect(account.calls).toEqual([]);
    await expect(
      account.run(async () => {
        for await (const _event of provider.stream!(stopped)) void _event;
      }),
    ).rejects.toBe(reason);
    // The stream's own reading still counts.
    expect(account.usage()).toMatchObject({ inputTokens: 100, outputTokens: 1 });
  });

  it("counts the usage a provider reports with its own error", async () => {
    const t = meter();
    const provider = t.wrap(streaming([], Object.assign(new Error("filtered"), { usage })));
    const account = new ModelCallAccount();
    await expect(account.run(() => read(provider))).rejects.toThrow("filtered");
    expect(account.usage()).toMatchObject(usage);
  });

  it("gives a call to the innermost account only, and one that ends after its account closed to the session", async () => {
    const t = meter();
    const provider = t.wrap(streaming([]));
    const seen: ModelCallRecord[] = [];
    const turn = new ModelCallAccount(undefined, (call) => seen.push(call));
    const side = turn.run(() => new ModelCallAccount());
    await turn.run(() => side.run(() => provider.generate(request)));
    expect(side.calls).toHaveLength(1);
    expect(turn.calls).toEqual([]);
    expect(seen).toEqual(side.calls);
    turn.close();
    await turn.run(() => provider.generate(request));
    expect(turn.calls).toEqual([]);
    expect(t.unowned).toHaveLength(1);
  });
});
