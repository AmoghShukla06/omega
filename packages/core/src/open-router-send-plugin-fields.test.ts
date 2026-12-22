import { describe, expect, it } from "vitest";
import { openRouterBody } from "./open-router-options.js";
import type { ModelRequest } from "./types.js";

const OR_URL = "https://openrouter.ai/api/v1";

function requestWithDeniedSearch(): ModelRequest {
  return {
    agent: { id: "a1", name: "a1", instructions: "hi", model: "openai/gpt-4o", deniedTools: ["web_search"] },
    messages: [{ role: "user", content: "hi" }]
  };
}

describe("openRouter sendPluginFields opt-out", () => {
  it("sends plugins and preset by default (sendPluginFields omitted or true)", () => {
    const body = openRouterBody(
      OR_URL,
      {
        plugins: [{ id: "response-healing" }],
        autoRouter: { allowedModels: ["openai/*"] },
        preset: "strict"
      },
      requestWithDeniedSearch()
    );
    expect(body.plugins).toEqual([
      { id: "response-healing" },
      { id: "auto-router", allowed_models: ["openai/*"] },
      { id: "web", enabled: false }
    ]);
    expect(body.preset).toBe("@preset/strict");
  });

  it("omits plugins (including auto-router and web-disable) and preset when sendPluginFields is false", () => {
    const body = openRouterBody(
      OR_URL,
      {
        sendPluginFields: false,
        plugins: [{ id: "response-healing" }],
        autoRouter: { allowedModels: ["openai/*"] },
        preset: "strict"
      },
      requestWithDeniedSearch()
    );
    expect(body.plugins).toBeUndefined();
    expect(body.preset).toBeUndefined();
    expect(body.model).toBe("openrouter/auto");
  });
});
