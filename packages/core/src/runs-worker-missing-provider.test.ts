import { describe, expect, it } from "vitest";
import { EchoModelProvider, ProviderRegistry } from "./models.js";
import { DurableRunController, DurableRunWorker, InMemoryDurableRunStore } from "./runs.js";
import { InMemoryMemoryStore } from "./index.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";

describe("DurableRunWorker missing-provider error guidance", () => {
  it.each([
    {
      model: "openai/gpt-4o-mini",
      expectedFlags: [
        "--provider-id openai/gpt-4o-mini",
        "--backend <vendor> --model openai/gpt-4o-mini",
      ],
    },
    {
      model: "openrouter:openai/gpt-4o-mini",
      expectedFlags: [
        "--provider-id openrouter:openai/gpt-4o-mini",
        "--backend openrouter --model openai/gpt-4o-mini",
      ],
    },
  ])(
    "names --provider-id and --backend instead of SDK helpers for $model",
    async ({ model, expectedFlags }) => {
      const store = new InMemoryDurableRunStore();
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        memory: new InMemoryMemoryStore(),
        trace,
      });
      const controller = new DurableRunController({ runtime, trace, store });
      await controller.submit(
        { id: "a", name: "A", instructions: "Reply concisely.", model },
        { input: "hello" },
      );

      const worker = new DurableRunWorker({ controller, workerId: "worker-test", maxRuns: 1 });
      const result = await worker.run();
      expect(result.dispatched).toBe(1);
      const failed = result.runs[0]!;
      expect(failed.status).toBe("failed");
      expect(failed.error).toContain(`No provider is registered for model '${model}'`);
      for (const flag of expectedFlags) {
        expect(failed.error).toContain(flag);
      }
      expect(failed.error).not.toContain("createOmega");
      expect(failed.error).not.toContain("registry.register");
    },
  );
});
