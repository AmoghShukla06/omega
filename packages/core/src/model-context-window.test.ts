// The context window of a model route (model-context-window.ts): one case per source, plus the guards that keep a
// family's window from being given to a model of the family whose window is smaller.
import { describe, expect, it } from "vitest";
import { DEFAULT_CONTEXT_WINDOW_TOKENS, modelContextWindow, type ModelProvider } from "./index.js";

function provider(id: string, extra: Partial<ModelProvider> = {}): ModelProvider {
  return { id, supports: ["text"], generate: async () => ({ content: "" }), ...extra };
}

describe("modelContextWindow", () => {
  it("takes the limits a provider declares, its input share before the whole window", () => {
    const limits = { contextTokens: { value: 400_000, source: "catalog" as const }, inputTokens: { value: 272_000, source: "catalog" as const } };
    expect(modelContextWindow(provider("my-route", { limits }))).toEqual({ tokens: 272_000, source: "route", model: "my-route" });
  });

  it("uses provider-reported limits ahead of catalog and family guesses", () => {
    expect(modelContextWindow(provider("openrouter:custom-model", {
      limits: { contextTokens: { value: 262_144, source: "provider" as const } }
    }))).toEqual({ tokens: 262_144, source: "provider", model: "openrouter:custom-model" });
  });

  it("names a provider by its route's model id when it has one", () => {
    const route = { providerId: "google", endpointId: "vertex", modelId: "gemini-3.5-flash" };
    expect(modelContextWindow(provider("house", { route }))).toEqual({ tokens: 1_048_576, source: "catalog", model: "gemini-3.5-flash" });
  });

  it("reads Omega's built-in catalog by model id, under a vendor prefix and an @ suffix", () => {
    expect(modelContextWindow("vertex:gemini-3.5-flash@global")).toEqual({ tokens: 1_048_576, source: "catalog", model: "vertex:gemini-3.5-flash@global" });
    expect(modelContextWindow("openai:gpt-5").tokens).toBe(272_000);
  });

  it("passes over a catalog entry without token limits to the model's own entry or its family's", () => {
    expect(modelContextWindow("openai:gpt-5.5")).toEqual({ tokens: 922_000, source: "catalog", model: "openai:gpt-5.5" });
    expect(modelContextWindow("openai:gpt-5.4")).toEqual({ tokens: 272_000, source: "family", model: "openai:gpt-5.4" });
    expect(modelContextWindow("openai:gpt-5.5-pro")).toEqual({ tokens: 922_000, source: "family", model: "openai:gpt-5.5-pro" });
  });

  it("gives a recognised family its published window, whatever the route's id shape", () => {
    for (const spec of ["anthropic:claude-sonnet-4-5", "openrouter:anthropic/claude-sonnet-4.5", "us.anthropic.claude-3-5-sonnet-20241022-v2:0", "claude-opus-4-1@20250805"]) {
      expect(modelContextWindow(spec)).toEqual({ tokens: 200_000, source: "family", model: spec });
    }
    expect(modelContextWindow("openai:gpt-5-mini")).toEqual({ tokens: 272_000, source: "family", model: "openai:gpt-5-mini" });
    expect(modelContextWindow("deepseek:deepseek-flash")).toEqual({ tokens: 1_000_000, source: "family", model: "deepseek:deepseek-flash" });
  });

  it("gives the models a family leaves out their own window or the default, not the family's", () => {
    // One id for each kind of member the options page lists as left out of its family: the window of its own entry
    // where its vendor's page states one (model-own-windows.test.ts covers each entry), else the default.
    const excepted: ReadonlyArray<readonly [spec: string, tokens: number]> = [
      ["openai:gpt-5-pro", 128_000], ["openai:gpt-5-chat-latest", 111_616], ["openrouter:openai/gpt-5-chat", 128_000],
      ["openrouter:openai/gpt-5.2-chat", 128_000],
      ["anthropic:claude-fable-5-1", 1_000_000], ["anthropic:claude-fable-5", 1_000_000],
      ["vertex:gemini-1.0-pro-002", 32_000], ["google:gemini-2.5-flash-image", 32_768], ["google:gemini-2.5-flash-preview-tts", 8_192], ["google:gemini-embedding-001", 2_048],
      ["google:gemini-2.5-flash-native-audio-preview-09-2025", DEFAULT_CONTEXT_WINDOW_TOKENS], ["vertex:gemini-live-2.5-flash", DEFAULT_CONTEXT_WINDOW_TOKENS],
      ["openai:gpt-4o-mini-tts", 2_000], ["openai:gpt-4o-transcribe", 14_000], ["openai:gpt-4o-realtime-preview", 27_904],
      ["xai:grok-2-vision-1212", DEFAULT_CONTEXT_WINDOW_TOKENS], ["xai:grok-2-image-1212", DEFAULT_CONTEXT_WINDOW_TOKENS],
      ["deepseek-coder", DEFAULT_CONTEXT_WINDOW_TOKENS]
    ];
    for (const [spec, tokens] of excepted) {
      const source = tokens === DEFAULT_CONTEXT_WINDOW_TOKENS ? "default" : "family";
      expect(modelContextWindow(spec)).toEqual({ tokens, source, model: spec });
    }
    // Only the DeepSeek Coder models before Coder V2 are left out.
    expect(modelContextWindow("deepseek-coder-v2-instruct")).toEqual({ tokens: 65_536, source: "family", model: "deepseek-coder-v2-instruct" });
  });

  it("falls back to 180,000 tokens for an unknown model or none", () => {
    expect(DEFAULT_CONTEXT_WINDOW_TOKENS).toBe(180_000);
    expect(modelContextWindow("groq:llama-3.3-70b-versatile")).toEqual({ tokens: 180_000, source: "default", model: "groq:llama-3.3-70b-versatile" });
    expect(modelContextWindow(undefined)).toEqual({ tokens: 180_000, source: "default" });
  });
});
