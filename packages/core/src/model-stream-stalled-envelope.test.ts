import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  agent, agentStep, AgentWorkflowRunner, defineWorkflow, OmegaRuntime, ProviderRegistry, type ModelProvider,
  isModelStreamStalledError, isRefusal, MODEL_STREAM_STALLED_ERROR_CODE, ModelStreamStalledError, modelStreamStalledEnvelopeOf,
  refusalEnvelopeOf, type ModelStreamStalledEnvelope, type RefusalEnvelope
} from "./index.js";

// The stalled-stream error carries Core's refusal envelope (RefusalEnvelope, built by Core's envelope constructor: checked,
// scrubbed and frozen). A stall is a failure, not a refusal: the error is not registered as one of Core's refusals, so a run it
// ends is failed with these fields as its cause.

describe("ModelStreamStalledError and Core's refusal envelope", () => {
  it("its envelope is a RefusalEnvelope: code MODEL_STREAM_STALLED, kind limit, retryable true, frozen", () => {
    const error = new ModelStreamStalledError({ phase: "idle", afterMs: 45_000, providerId: "openai", attempts: 2 });
    const envelope: RefusalEnvelope = error.envelope();
    expect(envelope).toEqual({ code: MODEL_STREAM_STALLED_ERROR_CODE, kind: "limit", cause: error.cause, next: error.next, retryable: true });
    expect(Object.isFrozen(envelope)).toBe(true);
    expect(Object.keys(envelope).sort()).toEqual(["cause", "code", "kind", "next", "retryable"]);
    const read: ModelStreamStalledEnvelope | undefined = modelStreamStalledEnvelopeOf(new Error("turn failed", { cause: error }));
    expect(read).toEqual(envelope);
  });

  it("cause and next pass Core's envelope scrub: a home directory in the provider id reads as ~", () => {
    const home = homedir();
    const error = new ModelStreamStalledError({ phase: "first-byte", afterMs: 60_000, providerId: `${home}/models/local-llm` });
    expect(error.cause).toContain("~/models/local-llm");
    expect(error.cause).not.toContain(home + "/");
    expect(error.envelope().cause).toBe(error.cause);
    expect(error.message).toContain("~/models/local-llm");
  });

  it("a stall is a failure: it is not one of Core's refusals", () => {
    const error = new ModelStreamStalledError({ phase: "idle", afterMs: 1000 });
    expect(isModelStreamStalledError(error)).toBe(true);
    expect(isRefusal(error)).toBe(false);
    expect(refusalEnvelopeOf(error)).toBeUndefined();
  });

  it("a workflow run a twice-stalled model call ends is failed, its step without a refusal record", async () => {
    const stalled: ModelProvider = { id: "stalling-model", supports: ["text"], async generate() {
      throw new ModelStreamStalledError({ phase: "idle", afterMs: 1000, providerId: "stalling-model", attempts: 2 });
    } } as unknown as ModelProvider;
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(stalled) });
    const helper = agent({ id: "stall-helper", name: "Stall helper", instructions: "Answer", model: stalled.id });
    const workflow = defineWorkflow({ name: "Stalls", steps: [agentStep("answer", helper, { inline: true })] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "Hello?" });
    expect(run.status).toBe("failed");
    const step = run.steps.find((item) => item.nodeId === "answer");
    expect(step?.status).toBe("failed");
    expect(step?.metadata?.refusal).toBeUndefined();
    expect((run as { refusal?: unknown }).refusal).toBeUndefined();
  });

  it("a credential value the envelope scrub cannot mask does not make the stall error throw", () => {
    const before = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "redacted";
    try {
      const error = new ModelStreamStalledError({ phase: "idle", afterMs: 45_000, providerId: "openai", attempts: 2 });
      expect(error.envelope()).toMatchObject({ code: MODEL_STREAM_STALLED_ERROR_CODE, kind: "limit", retryable: true });
      // The mask refuses, so the provider id is the fixed "unknown", never the unmasked id.
      expect(error.cause).toContain("Model provider unknown sent nothing for 45 s");
      expect(error.providerId).toBe("unknown");
      expect(Object.isFrozen(error.envelope())).toBe(true);
    } finally {
      if (before === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = before;
    }
  });
});
