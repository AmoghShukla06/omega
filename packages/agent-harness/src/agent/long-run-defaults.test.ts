// Agent defaults for long runs: every built-in harness profile lets a model call stay silent for
// LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS (900 s) when the harness builds the provider itself, not the core adapter's 300 s.
// The turn caps are named profile defaults (controls). An injected provider keeps its own timeoutMs.
import { describe, expect, it, vi } from "vitest";

vi.mock("./provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provider.js")>();
  return { ...actual, resolveModelProvider: vi.fn(actual.resolveModelProvider) };
});

import { EchoModelProvider } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { longHorizonModelIdleOptions } from "./long-horizon-model-idle.js";
import { ablate, alphaParityProfile, fullProfile, leanProfile, longHorizonProfile, resolveProfile, societyProfile } from "./profiles.js";
import { resolveModelProvider } from "./provider.js";

const resolved = vi.mocked(resolveModelProvider);

describe("long-run idle limit on every built-in profile", () => {
  it.each([
    ["lean", leanProfile().id],
    ["society", societyProfile().id],
    ["alpha-parity-v1", alphaParityProfile().id],
    ["an ablated lean", ablate(leanProfile(), "foraging").id]
  ])("%s: vendor specs get timeoutMs 900,000", (_name, profileId) => {
    for (const spec of ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-6", "Groq:openai/gpt-oss-120b"]) {
      expect(longHorizonModelIdleOptions(spec, profileId)).toEqual({ timeoutMs: 900_000 });
    }
  });

  it.each(["lean", "society", "alpha-parity-v1"])("createHarnessAgent on %s resolves an openai: spec with timeoutMs 900,000", (id) => {
    resolved.mockClear();
    createHarnessAgent({ profile: resolveProfile(id), model: "openai:gpt-4o-mini", apiKey: "unit-fixture", env: {}, sandboxKind: "local" });
    expect(resolved).toHaveBeenCalledTimes(1);
    expect(resolved.mock.calls[0]![1]).toMatchObject({ timeoutMs: 900_000 });
  });

  it("an injected provider is used as given, with its own idle limit (control)", () => {
    resolved.mockClear();
    const provider = new EchoModelProvider();
    const handle = createHarnessAgent({ profile: leanProfile(), provider, sandboxKind: "local" });
    expect(resolved).not.toHaveBeenCalled();
    expect(handle).toBeDefined();
  });

  it("vertex:, vertex-maas: and echo keep no provider idle limit on lean (control)", () => {
    for (const spec of ["vertex:gemini-3.5-flash", "Vertex-MaaS:zai-org/glm-5-maas", "echo"]) {
      expect(longHorizonModelIdleOptions(spec, leanProfile().id)).toEqual({});
    }
  });

  it("the profile turn caps are the long-run defaults, and an override wins (control)", () => {
    expect(fullProfile().maxTurns).toBe(10_000);
    expect(leanProfile().maxTurns).toBe(1_000);
    expect(societyProfile().maxTurns).toBe(10_000);
    expect(longHorizonProfile().maxTurns).toBe(100_000);
    expect(leanProfile({ maxTurns: 12 }).maxTurns).toBe(12);
    expect(fullProfile({ maxTurns: 40 }).maxTurns).toBe(40);
  });
});
