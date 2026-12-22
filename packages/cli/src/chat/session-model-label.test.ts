import { describe, expect, it } from "vitest";
import { chatRequestedModel, formatChatModelLabel, modelWithProvider, requestedModelName } from "./session-model-label.js";

describe("the session's model label", () => {
  it("keeps a typed name that names another id, trimmed", () => {
    expect(chatRequestedModel("fable", "claude-fable-5-1")).toEqual({ name: "fable", model: "claude-fable-5-1" });
    expect(chatRequestedModel("  GPT-4O ", "gpt-4o")).toEqual({ name: "GPT-4O", model: "gpt-4o" });
  });

  it("has no typed name for nothing typed, the id itself, or a route that names the id", () => {
    expect(chatRequestedModel(undefined, "claude-fable-5-1")).toBeUndefined();
    expect(chatRequestedModel("   ", "claude-fable-5-1")).toBeUndefined();
    expect(chatRequestedModel("claude-fable-5-1", "claude-fable-5-1")).toBeUndefined();
    expect(chatRequestedModel(" claude-fable-5-1 ", "claude-fable-5-1")).toBeUndefined();
    expect(chatRequestedModel("anthropic/claude-fable-5-1", "claude-fable-5-1")).toBeUndefined();
    expect(chatRequestedModel("ollama/qwen2.5:3b", "qwen2.5:3b")).toBeUndefined();
  });

  it("shows the typed name only while the id it named is the session's model", () => {
    const requested = { name: "fable", model: "claude-fable-5-1" };
    expect(requestedModelName("claude-fable-5-1", requested)).toBe("fable");
    expect(requestedModelName("claude-opus-4-8", requested)).toBeUndefined();
    expect(requestedModelName("claude-fable-5-1", undefined)).toBeUndefined();
  });

  it("puts the provider before the id when the id does not say who serves it", () => {
    expect(modelWithProvider("gpt-4o", "fx")).toBe("fx/gpt-4o");
    expect(modelWithProvider("devin/claude-sonnet-5-5", "px")).toBe("px/devin/claude-sonnet-5-5");
    expect(modelWithProvider("claude-opus-5-5", "claude-code")).toBe("claude-code/claude-opus-5-5");
    for (const [model, provider] of [["gpt-4o", "openai"], ["o4-mini", "openai"], ["claude-opus-5-5", "anthropic"], ["gemini-3-pro", "google"]] as const) {
      expect(modelWithProvider(model, provider)).toBe(model);
    }
    expect(modelWithProvider("ollama/qwen2.5:3b", "ollama")).toBe("ollama/qwen2.5:3b");
    expect(modelWithProvider("echo", "echo")).toBe("echo");
    expect(modelWithProvider("scripted", "injected")).toBe("scripted");
    expect(modelWithProvider("gpt-4o", undefined)).toBe("gpt-4o");
  });

  it("formats `<id> (from <typed>)`, and the id alone otherwise", () => {
    expect(formatChatModelLabel("claude-fable-5-1", "fable")).toBe("claude-fable-5-1 (from fable)");
    expect(formatChatModelLabel("claude-fable-5-1")).toBe("claude-fable-5-1");
    expect(formatChatModelLabel("claude-fable-5-1", "claude-fable-5-1")).toBe("claude-fable-5-1");
  });
});
