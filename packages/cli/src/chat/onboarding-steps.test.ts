import { describe, expect, it } from "vitest";
import {
  ONBOARDING_STEPS,
  ONBOARDING_STEP_COUNT,
  onboardingStepLabels,
  ONBOARDING_STEP_LABELS,
  ONBOARDING_TEXT_STEP_IDS,
  ONBOARDING_TUI_STEP_IDS
} from "./onboarding-steps.js";
import { WIZARD_STEPS, WIZARD_STEP_COUNT } from "./tui/components/OnboardingWizard.js";

/**
 * The canonical onboarding sequence is the SINGLE source of truth. These parity checks make any future
 * drift between the text `/getstarted` wizard and the interactive TUI wizard a TEST FAILURE, rather than
 * something caught (or missed) by a hand-written comment.
 */
describe("onboarding step parity (single source of truth)", () => {
  it("the TUI wizard's step ids are exactly the canonical TUI ids, in order", () => {
    expect([...WIZARD_STEPS]).toEqual([...ONBOARDING_TUI_STEP_IDS]);
    expect(WIZARD_STEP_COUNT).toBe(ONBOARDING_STEP_COUNT);
  });

  it("both surfaces have the same number of steps", () => {
    expect(ONBOARDING_TEXT_STEP_IDS).toHaveLength(ONBOARDING_STEP_COUNT);
    expect(ONBOARDING_TUI_STEP_IDS).toHaveLength(ONBOARDING_STEP_COUNT);
  });

  it("every canonical step has a concept id, a tui id, and a label", () => {
    for (const step of ONBOARDING_STEPS) {
      expect(step.concept.length).toBeGreaterThan(0);
      expect(step.tuiId.length).toBeGreaterThan(0);
      expect(ONBOARDING_STEP_LABELS[step.concept]).toBe(step.label);
    }
  });

  it("the concept sequence is the stable /getstarted order", () => {
    expect([...ONBOARDING_TEXT_STEP_IDS]).toEqual(["welcome", "login", "model", "connect", "project", "ready"]);
  });

  it("uses folder language when the workspace is not a git project", () => {
    expect(onboardingStepLabels(false).project).toBe("look at this folder");
    expect(onboardingStepLabels(true).project).toBe(ONBOARDING_STEP_LABELS.project);
  });
});
