import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  RuntimeContextManager,
  createOpenAIAdaptiveProvider,
  gatewayModel,
  modelContextWindow,
} from "./index.js";

describe("gatewayModel context window configuration (OMEGA_MODEL_CONTEXT_WINDOW)", () => {
  it("resolves modelContextWindow from OMEGA_MODEL_CONTEXT_WINDOW for uncatalogued models", () => {
    const plain = gatewayModel({
      env: { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL: "qwen4-35b" },
    });
    expect(modelContextWindow(plain)).toEqual({
      tokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
      source: "default",
      model: "gateway",
    });

    const configured = gatewayModel({
      env: {
        OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
        OMEGA_MODEL: "qwen4-35b",
        OMEGA_MODEL_CONTEXT_WINDOW: "262144",
      },
    });
    expect(configured.limits).toEqual({
      contextTokens: { value: 262_144, source: "user" },
    });
    expect(modelContextWindow(configured)).toEqual({
      tokens: 262_144,
      source: "route",
      model: "gateway",
    });

    const cm = new RuntimeContextManager({ model: configured });
    expect(cm.window).toEqual({ tokens: 262_144, source: "route", model: "gateway" });
  });

  it("overrides catalog inputTokens when OMEGA_MODEL_CONTEXT_WINDOW is set, while explicit options.limits wins", () => {
    const overridden = gatewayModel({
      env: {
        OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
        OMEGA_MODEL: "gpt-5",
        OMEGA_MODEL_CONTEXT_WINDOW: "65536",
      },
    });
    expect(modelContextWindow(overridden).tokens).toBe(65_536);

    const explicit = gatewayModel({
      env: {
        OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
        OMEGA_MODEL: "qwen4-35b",
        OMEGA_MODEL_CONTEXT_WINDOW: "262144",
      },
      limits: { contextTokens: { value: 131_072, source: "user" } },
    });
    expect(modelContextWindow(explicit).tokens).toBe(131_072);
  });

  it("forwards limits through OpenAIResponsesAdaptiveProvider on both responses and chat transports", () => {
    const responses = createOpenAIAdaptiveProvider({
      id: "gw",
      model: "gpt-5",
      baseUrl: "http://127.0.0.1:9/v1",
      apiMode: "responses",
      limits: { contextTokens: { value: 300_000, source: "user" } },
    });
    expect(responses.activeTransport).toBe("responses");
    expect(modelContextWindow(responses)).toEqual({
      tokens: 300_000,
      source: "route",
      model: "gw",
    });

    const chat = createOpenAIAdaptiveProvider({
      id: "gw",
      model: "qwen4-35b",
      baseUrl: "http://127.0.0.1:9/v1",
      apiMode: "chat",
      limits: { contextTokens: { value: 262_144, source: "user" } },
    });
    expect(chat.activeTransport).toBe("chat");
    expect(modelContextWindow(chat)).toEqual({ tokens: 262_144, source: "route", model: "gw" });
  });

  it("rejects non-positive or malformed OMEGA_MODEL_CONTEXT_WINDOW values", () => {
    for (const bad of ["0", "-1024", "262k", "12.5", "NaN"]) {
      expect(() =>
        gatewayModel({
          env: {
            OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
            OMEGA_MODEL: "qwen4-35b",
            OMEGA_MODEL_CONTEXT_WINDOW: bad,
          },
        }),
      ).toThrow(/OMEGA_MODEL_CONTEXT_WINDOW/);
    }
  });
});
