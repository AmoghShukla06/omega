import { describe, expect, it } from "vitest";
import { functionModel } from "./testing/scripted-model.js";
import { DurableRunController, DurableRunWorker, InMemoryDurableRunStore } from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import type { AgentSpec, RunInput } from "./types.js";

const agent: AgentSpec = {
  id: "worker-test",
  name: "Worker test",
  instructions: "Answer.",
  model: "slow",
};
const input: RunInput = { input: "hello" };

describe("DurableRunWorker concurrency", () => {
  it("dispatches independent queued runs concurrently up to its configured limit", async () => {
    const store = new InMemoryDurableRunStore();
    await Promise.all([store.create({ agent, input }), store.create({ agent, input })]);
    let active = 0;
    let peak = 0;
    const model = functionModel({
      id: "slow",
      respond: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return "done";
      },
    });
    const controller = new DurableRunController({
      store,
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
    });
    const result = await new DurableRunWorker({ controller, concurrency: 2, maxRuns: 2 }).run();
    expect(result.dispatched).toBe(2);
    expect(peak).toBe(2);
  });
});
