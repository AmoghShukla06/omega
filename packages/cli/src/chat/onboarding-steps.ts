/**
 * The SINGLE canonical description of Omega's first-run onboarding sequence — the source of truth both the
 * stateless `/getstarted` text wizard (`onboarding-wizard.ts`) and the interactive TUI wizard
 * (`tui/components/OnboardingWizard.tsx`) are pinned to by a parity test (`onboarding-steps.test.ts`).
 *
 * The two surfaces historically drifted (the text wizard's `connect`/`project` step ids vs the TUI's
 * `connectors`/`index`), kept in sync only by hand-written comments. This module makes that drift a
 * COMPILE/TEST failure instead: it names each step's stable CONCEPT plus the id each surface uses for it,
 * so a step added or renamed in one surface without updating the canonical list breaks the parity test.
 */

/** The stable concept id for each onboarding step (the text wizard's id is the concept id). */
export type OnboardingConceptId = "welcome" | "login" | "model" | "connect" | "project" | "ready";

export interface OnboardingStepDescriptor {
  /** Stable concept id (also the `/getstarted <step>` text-wizard id). */
  readonly concept: OnboardingConceptId;
  /** The id the interactive TUI wizard's reducer keys off (aliases some concepts for historical reasons). */
  readonly tuiId: string;
  /** Plain-language label shown in headers across both surfaces. */
  readonly label: string;
}

/** The ordered onboarding steps — the one sequence both surfaces render. */
export const ONBOARDING_STEPS: readonly OnboardingStepDescriptor[] = [
  { concept: "welcome", tuiId: "welcome", label: "welcome" },
  { concept: "login", tuiId: "login", label: "sign in" },
  { concept: "model", tuiId: "model", label: "pick your AI" },
  { concept: "connect", tuiId: "connectors", label: "connect tools" },
  { concept: "project", tuiId: "index", label: "scan your project" },
  { concept: "ready", tuiId: "ready", label: "done" }
] as const;

/** The concept (text-wizard) step ids, in order. */
export const ONBOARDING_TEXT_STEP_IDS: readonly OnboardingConceptId[] = ONBOARDING_STEPS.map((s) => s.concept);

/** The TUI-wizard step ids, in order. */
export const ONBOARDING_TUI_STEP_IDS: readonly string[] = ONBOARDING_STEPS.map((s) => s.tuiId);

/** Plain-language label per concept, for header copy. */
export const ONBOARDING_STEP_LABELS: Readonly<Record<OnboardingConceptId, string>> = Object.freeze(
  Object.fromEntries(ONBOARDING_STEPS.map((s) => [s.concept, s.label])) as Record<OnboardingConceptId, string>
);

/** Contextual copy for a folder without a repository marker. */
export function onboardingStepLabels(hasGit: boolean): Readonly<Record<OnboardingConceptId, string>> {
  return hasGit
    ? ONBOARDING_STEP_LABELS
    : { ...ONBOARDING_STEP_LABELS, project: "look at this folder" };
}

export const ONBOARDING_STEP_COUNT = ONBOARDING_STEPS.length;
