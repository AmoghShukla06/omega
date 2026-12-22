// buildOrgans wiring — one concern: profile toggles produce the runtime options they claim to.
// embodiedCuriosity is the one behavioral toggle worth testing directly here (a config passthrough
// with a real effect, not just presence/absence of an object) — see runtime.test.ts in @omega/core
// for the full end-to-end stall→exploration→hint proof this organ depends on.

import { describe, expect, it } from "vitest";
import type { TurnContext } from "@omega/core";
import { buildOrgans } from "./organs.js";
import { resolveModelProvider } from "./provider.js";
import { alphaParityProfile } from "./profiles.js";

const provider = resolveModelProvider("echo", { env: {} });
const ctx: TurnContext = { query: "test", signal: { novelty: 0.5, confidence: 0.5, risk: "low" } };

describe("buildOrgans — embodiedCuriosity", () => {
  it("embodiedCuriosity:true layers a working stall detector onto the embodiment organ", async () => {
    const { embodiment } = buildOrgans({
      organs: {
        contextManager: false,
        curiosity: false,
        toolSkill: false,
        toolForgeHints: false,
        toolForgeEngine: false,
        foraging: false,
        pressure: false,
        embodiment: true,
        embodiedCuriosity: true,
        rotDetector: false,
        adversarialVerify: false
      },
      provider
    });
    expect(embodiment).toBeDefined();

    // Drive 3 consecutive no-progress turns on the same topic, then confirm the detector fires.
    for (let i = 0; i < 3; i += 1) {
      await embodiment!.afterTurn(ctx, { progress: { topic: "stuck_topic", newInformationGained: 0, confidence: 0.3, predictionError: 0.7 } });
    }
    const result = await embodiment!.beforeTurn(ctx);
    expect(result.exploration).toBeDefined();
  });

  it("embodiedCuriosity:false (default) never proposes exploration, even under the same stalled signals", async () => {
    const { embodiment } = buildOrgans({
      organs: {
        contextManager: false,
        curiosity: false,
        toolSkill: false,
        toolForgeHints: false,
        toolForgeEngine: false,
        foraging: false,
        pressure: false,
        embodiment: true,
        embodiedCuriosity: false,
        rotDetector: false,
        adversarialVerify: false
      },
      provider
    });
    expect(embodiment).toBeDefined();

    for (let i = 0; i < 3; i += 1) {
      await embodiment!.afterTurn(ctx, { progress: { topic: "stuck_topic", newInformationGained: 0, confidence: 0.3, predictionError: 0.7 } });
    }
    const result = await embodiment!.beforeTurn(ctx);
    expect(result.exploration).toBeUndefined();
  });

  it("embodiedCuriosity:true is a no-op when embodiment itself is off", () => {
    const { embodiment } = buildOrgans({
      organs: {
        contextManager: false,
        curiosity: false,
        toolSkill: false,
        toolForgeHints: false,
        toolForgeEngine: false,
        foraging: false,
        pressure: false,
        embodiment: false,
        embodiedCuriosity: true,
        rotDetector: false,
        adversarialVerify: false
      },
      provider
    });
    expect(embodiment).toBeUndefined();
  });
});

describe("buildOrgans — executed spec verifier", () => {
  it("passes alpha's verifier as a declarative core mode without constructing a skeptic", () => {
    const wiring = buildOrgans({
      organs: alphaParityProfile().organs,
      provider
    });

    expect(wiring.adversarialVerify).toEqual({
      mode: "executed_spec",
      maxRetries: 3,
      onError: "block",
      // buildOrgans now always emits the DECLARED policy, so the runtime can never fall back to a
      // default that disagrees with the composition it was built from.
      isolationUnavailable: "block"
    });
    expect(wiring.adversarialVerify).not.toHaveProperty("verifier");
  });
});

describe("buildOrgans — toolForgeHints gating", () => {
  it("does not wire toolForge hints when toolForgeEngine is disabled", () => {
    const wiring = buildOrgans({
      organs: {
        contextManager: false,
        curiosity: false,
        toolSkill: false,
        toolForgeHints: true,
        toolForgeEngine: false,
        foraging: false,
        pressure: false,
        embodiment: false,
        embodiedCuriosity: false,
        rotDetector: false,
        adversarialVerify: false
      },
      provider
    });
    expect(wiring.toolForge).toBeUndefined();
    expect(wiring.toolForgeEngine).toBeUndefined();
  });

  it("wires toolForge hints when toolForgeEngine is enabled", () => {
    const wiring = buildOrgans({
      organs: {
        contextManager: false,
        curiosity: false,
        toolSkill: false,
        toolForgeHints: true,
        toolForgeEngine: { maxForgesPerRun: 2 },
        foraging: false,
        pressure: false,
        embodiment: false,
        embodiedCuriosity: false,
        rotDetector: false,
        adversarialVerify: false
      },
      provider
    });
    expect(wiring.toolForge).toBeDefined();
    expect(wiring.toolForgeEngine).toBeDefined();
  });
});
