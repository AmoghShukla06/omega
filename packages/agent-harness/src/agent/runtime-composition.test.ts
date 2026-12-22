import { describe, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import { buildOrgans } from "./organs.js";
import { alphaParityProfile, type HarnessProfile } from "./profiles.js";
import {
  OMEGA_ALPHA_RUNTIME_COMPOSITION_REFERENCE_PROTOCOL,
  OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION,
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE,
  OMEGA_HARNESS_RUNTIME_COMPOSITION_PROTOCOL,
  createAlphaParityRuntimeComposition,
  createAlphaRuntimeCompositionReference,
  createHarnessRuntimeComposition
} from "./runtime-composition.js";

const provider: ModelProvider = {
  id: "test:runtime-composition",
  supports: ["text"],
  async generate() {
    throw new Error("Runtime composition construction must not call the model.");
  }
};

/** Re-id an executed-spec profile and DECLARE its isolation posture on its own organ toggles. */
function executedSpecProfile(
  base: HarnessProfile,
  id: string,
  isolationUnavailable: "abstain" | "block"
): HarnessProfile {
  return {
    ...base,
    id,
    organs: {
      ...base.organs,
      adversarialVerify: { mode: "executed_spec", maxRetries: 3, onError: "block", isolationUnavailable }
    }
  };
}

describe("harness runtime composition", () => {
  it("exposes only a deterministic static alpha composition reference", () => {
    const first = createAlphaParityRuntimeComposition();
    const second = createAlphaParityRuntimeComposition();
    const organs = first.buildOrgans({ provider, env: {} });

    expect(first.provenance).toEqual(second.provenance);
    expect(first.reference).toEqual(second.reference);
    expect(first.reference).toMatchObject({
      protocol: OMEGA_ALPHA_RUNTIME_COMPOSITION_REFERENCE_PROTOCOL,
      profileId: "alpha-parity-v1",
      compositionFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      executedVerification: {
        isolationUnavailable: "block",
        verifierImplementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
      }
    });
    expect(first.provenance).toMatchObject({
      protocol: OMEGA_HARNESS_RUNTIME_COMPOSITION_PROTOCOL,
      profileId: "alpha-parity-v1",
      profileFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/)
    });
    expect(Object.keys(first).map((key) => key.toLowerCase())).not.toContain("receipt");
    expect(Object.keys(first).map((key) => key.toLowerCase())).not.toContain("proof");
    expect(Object.keys(first.reference).sort()).toEqual([
      "compositionFingerprint",
      "executedVerification",
      "profileId",
      "protocol"
    ]);
    expect(Object.isFrozen(first.reference)).toBe(true);
    expect(Object.isFrozen(first.reference.executedVerification)).toBe(true);
    expect(Object.keys(organs).sort()).toEqual([
      "adversarialVerify",
      "contextManager",
      "curiosity",
      "embodiment",
      "pressure",
      "rotDetector",
      "sideCalls",
      "toolSkill"
    ]);
    const instructions = first.composeInstructions("Complete the work.");
    expect(instructions).toContain(first.completionInstructions);
    expect(first.composeInstructions(instructions)).toBe(instructions);
  });

  it("keeps effective verifier policy and implementation identity in static provenance", () => {
    const profile = alphaParityProfile();
    const canonical = createHarnessRuntimeComposition({
      profile,
      executedVerificationIdentity: {
        isolationUnavailable: "block",
        verifierImplementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
      }
    });
    const unavailable = createHarnessRuntimeComposition({
      profile,
      executedVerificationIdentity: {
        isolationUnavailable: "block",
        verifierImplementationId: OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
      }
    });
    // A research profile's posture is now DECLARED on its own organ toggles, not passed beside them.
    const researchAbstaining = createHarnessRuntimeComposition({
      profile: executedSpecProfile(profile, "research-executed-spec", "abstain"),
      executedVerificationIdentity: {
        isolationUnavailable: "abstain",
        verifierImplementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
      }
    });
    const researchBlocking = createHarnessRuntimeComposition({
      profile: executedSpecProfile(profile, "research-executed-spec", "block"),
      executedVerificationIdentity: {
        isolationUnavailable: "block",
        verifierImplementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
      }
    });

    expect(canonical.provenance.profileFingerprint).not.toBe(
      unavailable.provenance.profileFingerprint
    );
    expect(researchAbstaining.provenance.profileFingerprint).not.toBe(
      researchBlocking.provenance.profileFingerprint
    );
    // Alpha parity declares `block`; a caller-supplied abstain identity is still refused.
    expect(() => createHarnessRuntimeComposition({
      profile,
      executedVerificationIdentity: {
        isolationUnavailable: "abstain",
        verifierImplementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
      }
    })).toThrow('declares executed-verification isolation policy "block"');
  });

  it("refuses to create an alpha reference from a non-alpha or non-blocking composition", () => {
    const nonAlpha = createHarnessRuntimeComposition();
    expect(() => createAlphaRuntimeCompositionReference(nonAlpha.provenance)).toThrow(
      "alpha parity profile"
    );

    const alpha = createHarnessRuntimeComposition({
      profile: alphaParityProfile(),
      executedVerificationIdentity: {
        isolationUnavailable: "block",
        verifierImplementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
      }
    });
    expect(createAlphaRuntimeCompositionReference(alpha.provenance)).toEqual(
      createAlphaParityRuntimeComposition().reference
    );
  });

  // REGRESSION (executed-verifier fail-open): the policy used to be
  // `profile.id === alphaParityProfile().id ? "block" : "abstain"`. Re-iding alpha's composition —
  // exactly what the managed/chat daemon does when it calls its copy `managed-v1` — silently turned a
  // fail-closed verifier gate into a fail-open one. The policy is a declaration now, so a rename is
  // just a rename.
  it("keeps the declared isolation policy when a profile is renamed", () => {
    const alpha = alphaParityProfile();
    const renamedAlpha = { ...alpha, id: "managed-v1" };
    const renamedComposition = createHarnessRuntimeComposition({ profile: renamedAlpha });

    expect(renamedComposition.provenance.profileId).toBe("managed-v1");
    expect(renamedComposition.provenance.executedVerification.isolationUnavailable).toBe("block");
    expect(renamedComposition.buildOrgans({ provider, env: {} }).adversarialVerify).toMatchObject({
      mode: "executed_spec",
      isolationUnavailable: "block"
    });

    // ...and the converse: wearing alpha's id does not arm a composition that declares `abstain`.
    const abstainingUnderAlphaId = executedSpecProfile(alpha, alpha.id, "abstain");
    const abstainingComposition = createHarnessRuntimeComposition({ profile: abstainingUnderAlphaId });
    expect(abstainingComposition.provenance.executedVerification.isolationUnavailable).toBe("abstain");
    expect(abstainingComposition.buildOrgans({ provider, env: {} }).adversarialVerify).toMatchObject({
      isolationUnavailable: "abstain"
    });
    // An alpha RELEASE reference still refuses anything that is not fail-closed.
    expect(() => createAlphaRuntimeCompositionReference(abstainingComposition.provenance)).toThrow(
      'declares executed-verification isolation policy "block"'
    );
  });

  it("refuses a caller policy that contradicts the profile declaration", () => {
    const abstaining = executedSpecProfile(alphaParityProfile(), "managed-v1", "abstain");
    expect(() => createHarnessRuntimeComposition({
      profile: abstaining,
      executedVerificationIdentity: {
        isolationUnavailable: "block",
        verifierImplementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
      }
    })).toThrow('declares executed-verification isolation policy "abstain"');
    // The composition's own resolved policy is authoritative for the organs it builds: a caller
    // option passed through `buildOrgans` cannot raise or lower it behind the composition's back.
    expect(createHarnessRuntimeComposition({ profile: abstaining })
      .buildOrgans({ provider, env: {}, executedVerificationIsolationPolicy: "block" })
      .adversarialVerify).toMatchObject({ isolationUnavailable: "abstain" });
    // A DIRECT buildOrgans caller that contradicts the declaration is refused outright.
    expect(() => buildOrgans({
      organs: abstaining.organs,
      provider,
      env: {},
      executedVerificationIsolationPolicy: "block"
    })).toThrow('is declared "abstain"; refusing a contradicting "block"');
  });

  it("marks the complete benchmark runner with package composition provenance", () => {
    const composition = createHarnessRuntimeComposition();
    expect(composition.provenance.protocol).toBe(OMEGA_HARNESS_RUNTIME_COMPOSITION_PROTOCOL);
    expect(composition.profile.id).toBe("full");
  });
});
