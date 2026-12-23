import { describe, expect, it } from "vitest";
import { modelCapabilitySetFrom } from "./capabilities.js";
import { CODEX_MODEL_ALLOWLIST } from "./builtin-providers.js";
import { builtinModelRegistry } from "./registry.js";
import {
  chatCompletionsTransportFlags,
  codexResponsesTransportFlags,
  responsesTransportFlags
} from "./transport-flags.js";

describe("chatCompletionsTransportFlags", () => {
  it("enables the tool-image bridge only for routes with proven vision input", () => {
    const flags = (visionInput: "yes" | "no" | "unknown") => chatCompletionsTransportFlags(
      modelCapabilitySetFrom({ visionInput, streaming: "yes" }, "catalog")
    );

    expect(flags("yes")).toEqual({ toolResultImageBridge: "user-message" });
    expect(flags("no")).toEqual({});
    expect(flags("unknown")).toEqual({});
  });

  it("passes original image detail only when vision and the detail level are both proven", () => {
    expect(chatCompletionsTransportFlags(modelCapabilitySetFrom({
      visionInput: "yes",
      originalImageDetail: "yes",
      streaming: "yes"
    }, "catalog"))).toEqual({
      toolResultImageBridge: "user-message",
      imageDetailPolicy: "original"
    });
    expect(chatCompletionsTransportFlags(modelCapabilitySetFrom({
      visionInput: "unknown",
      originalImageDetail: "yes",
      streaming: "yes"
    }, "catalog"))).toEqual({});

    expect(chatCompletionsTransportFlags(modelCapabilitySetFrom({
      visionInput: "yes",
      originalImageDetail: "no",
      streaming: "yes"
    }, "catalog"))).toEqual({
      toolResultImageBridge: "user-message",
      imageDetailPolicy: "standard"
    });
  });
});

describe("the pinned parallel_tool_calls request field", () => {
  it("is derived for the ChatGPT-account Codex endpoint only, from its requestDefaults", () => {
    for (const model of [...CODEX_MODEL_ALLOWLIST, "gpt-4o"]) {
      expect(codexResponsesTransportFlags(model).parallelToolCalls, model).toBe(true);
    }
    const registry = builtinModelRegistry();
    const route = (endpointId: string) => {
      const resolved = registry.resolveRoute({
        ref: { providerId: "openai", endpointId, modelId: "gpt-6-luna" },
        allowUnlistedModel: true
      });
      if (!resolved.ok) throw new Error(resolved.message);
      return resolved.route;
    };
    const codex = route("codex");
    expect(responsesTransportFlags(codex.capabilities, codex.endpoint).parallelToolCalls).toBe(true);
    // The public API route pins nothing, so its flags keep no such key at all.
    const api = route("api");
    expect(responsesTransportFlags(api.capabilities, api.endpoint)).not.toHaveProperty("parallelToolCalls");
    // Capabilities alone never produce it: it is an endpoint request default, not a capability.
    expect(responsesTransportFlags(codex.capabilities)).not.toHaveProperty("parallelToolCalls");
  });
});

describe("the output cap on a Responses route", () => {
  const flags = (endpointId: string, modelId: string) => {
    const resolved = builtinModelRegistry().resolveRoute({
      ref: { providerId: "openai", endpointId, modelId },
      allowUnlistedModel: true
    });
    if (!resolved.ok) throw new Error(resolved.message);
    return responsesTransportFlags(resolved.route.capabilities, resolved.route.endpoint);
  };

  it("is sent on the public OpenAI API for a listed and an unlisted model", () => {
    expect(flags("api", "gpt-5-mini").honorsMaxOutputTokens).toBe(true);
    expect(flags("api", "a-model-no-catalog-lists").honorsMaxOutputTokens).toBe(true);
  });

  it("is never sent on the ChatGPT-account Codex endpoint, which refuses the field", () => {
    for (const model of [...CODEX_MODEL_ALLOWLIST, "a-model-no-catalog-lists"]) {
      expect(flags("codex", model).honorsMaxOutputTokens, model).toBe(false);
      expect(codexResponsesTransportFlags(model).honorsMaxOutputTokens, model).toBe(false);
    }
  });
});
