import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "../models.js";
import { withModelFallback } from "../prebuilt-retry.js";
import { BUILTIN_MODELS } from "./builtin-models.js";
import { routeRefusesImages } from "./route-image-input.js";

const GATEWAY_KEY = "sk-agentcc-text-only-synthetic-fixture";

const build = (spec: string, env: Record<string, string> = {}) =>
  createProviderFromModel(spec, { apiKey: "test-key", env, retry: false });

describe("a model the registry knows to be text-only", () => {
  it.each([
    "groq:openai/gpt-oss-120b",
    "groq:openai/gpt-oss-20b",
    "openrouter:openai/gpt-oss-120b",
    "openrouter:openai/gpt-oss-120b:nitro",
    "cerebras:gpt-oss-120b",
    "baseten:openai/gpt-oss-120b",
  ])("%s declares text only", (spec) => {
    // OpenRouter still takes a PDF for these models: it turns the file into text.
    expect(build(spec).supports).toEqual(
      spec.startsWith("openrouter:") ? ["text", "file"] : ["text"],
    );
  });

  it("declares text only through the one-key gateway and the default retry too", () => {
    const gateway = createProviderFromModel("groq:openai/gpt-oss-120b", {
      env: { AGENTCC_API_KEY: GATEWAY_KEY },
    });
    expect(gateway.billingSource).toBe("managed");
    expect(gateway.supports).toEqual(["text"]);
    expect(
      createProviderFromModel("futureagi:groq/openai/gpt-oss-120b", {
        env: { AGENTCC_API_KEY: GATEWAY_KEY },
      }).supports,
    ).toEqual(["text"]);
    expect(
      createProviderFromModel("groq:openai/gpt-oss-120b", { apiKey: "test-key", env: {} }).supports,
    ).toEqual(["text"]);
  });

  it.each([
    "groq:some/new-model",
    "groq:qwen/qwen3.8-27b",
    "openrouter:anthropic/claude-sonnet-4.6",
    "deepseek:deepseek-chat",
  ])("%s, unknown or able to read images, keeps text and images", (spec) => {
    expect(build(spec).supports.slice(0, 2)).toEqual(["text", "image"]);
  });

  it("does not take images away from a fallback chain whose first model reads them", () => {
    const chain = withModelFallback([
      build("openrouter:anthropic/claude-sonnet-4.6"),
      build("groq:openai/gpt-oss-120b"),
    ]);
    expect(chain.supports.slice(0, 2)).toEqual(["text", "image"]);
  });

  it("only a registry no counts", () => {
    expect(routeRefusesImages("groq", "openai/gpt-oss-120b")).toBe(true);
    expect(routeRefusesImages("groq", "some/new-model")).toBe(false);
    expect(routeRefusesImages("no-such-vendor", "openai/gpt-oss-120b")).toBe(false);
  });

  it("the built-in catalog says no only for these routes", () => {
    const refused = BUILTIN_MODELS.filter(
      (model) => model.capabilities.visionInput?.value === "no",
    ).map((model) => `${model.providerId}:${model.id}`);
    expect(refused.sort()).toEqual([
      "baseten:openai/gpt-oss-120b",
      "cerebras:gpt-oss-120b",
      "groq:openai/gpt-oss-120b",
      "groq:openai/gpt-oss-20b",
      "openrouter:openai/gpt-oss-120b",
      "openrouter:openai/gpt-oss-20b",
    ]);
  });
});
