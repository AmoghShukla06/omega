import { setProjectChatModelChoice } from "../config.js";
import {
  cheaperAlternative,
  estimateModelDailyCost,
  formatDailyCost,
  hasUsageVolume,
  type CheaperAlternative,
  type ModelCostEstimate,
  type ModelRateTable,
  type UsageVolume
} from "../model-cost.js";
import type {
  ChatTuiController,
  TuiModelSwitchResult,
} from "./types.js";

/**
 * A model switch can be temporary for this TUI session or saved as the next project default.
 * `savedForProject` remains for the existing receipt contract; `scope` makes the choice explicit.
 */
export type TuiModelSwitchOutcome = TuiModelSwitchResult & {
  readonly savedForProject?: boolean;
  readonly scope?: "session" | "project";
};

export interface TuiModelSwitchPersistOptions {
  /** Absent (e.g. bare test mounts) → the switch stays session-only and nothing claims durability. */
  readonly workspaceRoot?: string;
  /** Skip the project write for an explicit `/model … --session` or picker session-only choice. */
  readonly sessionOnly?: boolean;
  /** Injectable for tests; defaults to the real project-config writer {@link setProjectChatModelChoice}. */
  readonly persistModelChoice?: (workspaceRoot: string, backend: string, model: string) => void;
}

export type TuiModelSwitchAction =
  | {
      readonly kind: "controller-switch";
      readonly result: Promise<TuiModelSwitchOutcome>;
    }
  | {
      readonly kind: "backend-slash";
      readonly line: string;
    }
  | {
      readonly kind: "select-model";
    }
  | {
      readonly kind: "unavailable";
      readonly reason: string;
    };

/**
 * The model name typed in `/model <query>` when the switch goes to another id (`fable` in `/model fable`, which
 * switches to claude-fable-5-1); `undefined` for a backend's default or a name that is the id itself.
 */
export function typedModelName(query: string | undefined, modelId: string | undefined): string | undefined {
  const typed = query?.trim().split(/\s+/).pop();
  return modelId !== undefined && typed !== undefined && typed.length > 0 && typed !== modelId ? typed : undefined;
}

export interface TuiModelPickerQuery {
  readonly target?: string;
  readonly sessionOnly: boolean;
}

/** Parse the TUI-only persistence flag without making it part of a model id. */
export function parseTuiModelPickerQuery(query: string | undefined): TuiModelPickerQuery {
  const words = query?.trim().split(/\s+/u).filter(Boolean) ?? [];
  const sessionOnly = words.includes("--session");
  const target = words.filter((word) => word !== "--session").join(" ").trim();
  return { sessionOnly, ...(target.length > 0 ? { target } : {}) };
}

/**
 * `requestedName` is the model name a person typed (`fable` for `/model fable`, which switches to claude-fable-5-1).
 * The controller keeps it beside the id, so the HUD reads `fable-5-1 (from fable)` as it does after `--model fable`.
 */
export function startTuiModelSwitch(
  controller: Pick<ChatTuiController, "switchModel" | "selectModel" | "dispatchSlash">,
  vendor: string,
  modelId?: string,
  persist: TuiModelSwitchPersistOptions = {},
  requestedName?: string,
): TuiModelSwitchAction {
  if (controller.switchModel !== undefined) {
    const switched = requestedName !== undefined
      ? controller.switchModel(vendor, modelId, requestedName)
      : controller.switchModel(vendor, modelId);
    return {
      kind: "controller-switch",
      result: switched.then((result) => persistSwitchOutcome(result, persist)),
    };
  }
  if (modelId !== undefined && controller.dispatchSlash !== undefined) {
    return {
      kind: "backend-slash",
      line: `/model ${modelId}`,
    };
  }
  if (modelId === undefined && controller.selectModel !== undefined) {
    controller.selectModel(vendor);
    return { kind: "select-model" };
  }
  return {
    kind: "unavailable",
    reason: "model switching is not available yet (still starting up).",
  };
}

/**
 * W3-10 — expensive-pick confirm thresholds. A switch is "expensive" (worth a confirm) when it either
 * clears an ABSOLUTE $/day at the operator's volume, OR is a large MULTIPLE of the current model and
 * still above a floor (so we never nag when both models cost pennies). Owner-reviewable, like the rates.
 */
export const EXPENSIVE_DAILY_USD = 10;
export const EXPENSIVE_RATIO = 3;
export const EXPENSIVE_RELATIVE_FLOOR_USD = 1;

export interface ModelSwitchCostInput {
  readonly targetModelId: string;
  /** The model in use now, for the "N× your current model" comparison. */
  readonly currentModelId?: string | undefined;
  /** The operator's OWN metered volume (last-7-day slice). Absent → no confirm (we never quote list prices). */
  readonly volume?: UsageVolume | undefined;
  /** Other reachable models (same vendor) to consider for the did-you-mean suggestion. */
  readonly candidates?: readonly string[] | undefined;
  /** Injectable rate table (defaults to the cli mirror of the billing table). */
  readonly rates?: ModelRateTable | undefined;
}

/**
 * The verdict a picker uses to decide whether to interrupt a switch with a confirm. When `expensive`
 * is false the caller switches immediately. All copy is TRUE — it quotes the operator's projected
 * `$/day` at their own volume, never a vendor list price, and only when there is metered volume.
 */
export interface ModelSwitchCostAssessment {
  readonly expensive: boolean;
  readonly target?: ModelCostEstimate | undefined;
  readonly current?: ModelCostEstimate | undefined;
  readonly cheaper?: CheaperAlternative | undefined;
  readonly ratio?: number | undefined;
  /** Confirm question, present only when `expensive`. */
  readonly prompt?: string | undefined;
  /** "did-you-mean" line, present only when a cheaper alternative exists. */
  readonly suggestion?: string | undefined;
}

/**
 * Assess whether switching to `targetModelId` warrants a confirm, quoting the operator's metered
 * volume. Pure. With no volume (or an unpriced target) it returns `{ expensive: false }` — the guard
 * stays silent rather than inventing a number.
 */
export function assessModelSwitchCost(input: ModelSwitchCostInput): ModelSwitchCostAssessment {
  const { volume, rates } = input;
  if (!hasUsageVolume(volume)) {
    return { expensive: false };
  }
  const target = estimateModelDailyCost(input.targetModelId, volume, rates);
  if (target === undefined) {
    return { expensive: false };
  }
  const current =
    input.currentModelId !== undefined && input.currentModelId !== input.targetModelId
      ? estimateModelDailyCost(input.currentModelId, volume, rates)
      : undefined;
  const ratio = current !== undefined && current.dailyUsd > 0 ? target.dailyUsd / current.dailyUsd : undefined;

  const overAbsolute = target.dailyUsd >= EXPENSIVE_DAILY_USD;
  const overRelative =
    ratio !== undefined && ratio >= EXPENSIVE_RATIO && target.dailyUsd >= EXPENSIVE_RELATIVE_FLOOR_USD;
  if (!overAbsolute && !overRelative) {
    return { expensive: false, target, current, ratio };
  }

  const cheaper = cheaperAlternative(input.targetModelId, input.candidates ?? [], volume, rates);
  return {
    expensive: true,
    target,
    current,
    cheaper,
    ratio,
    prompt: buildExpensivePrompt(target, current, ratio),
    suggestion: cheaper !== undefined ? buildCheaperSuggestion(cheaper) : undefined
  };
}

function buildExpensivePrompt(
  target: ModelCostEstimate,
  current: ModelCostEstimate | undefined,
  ratio: number | undefined
): string {
  const head = `switch to ${target.modelId}? ${target.label} at your last-7-day volume`;
  if (current !== undefined && ratio !== undefined) {
    return `${head} (${ratio.toFixed(1)}× ${current.modelId} at ${current.label})`;
  }
  return head;
}

function buildCheaperSuggestion(cheaper: CheaperAlternative): string {
  return `cheaper: ${cheaper.modelId} ${cheaper.label} — saves ${formatDailyCost(cheaper.savingUsd)} at your volume`;
}

function persistSwitchOutcome(
  result: TuiModelSwitchResult,
  persist: TuiModelSwitchPersistOptions,
): TuiModelSwitchOutcome {
  if (!result.ok) {
    return result;
  }
  if (persist.sessionOnly === true || persist.workspaceRoot === undefined) {
    return { ...result, scope: "session" };
  }
  try {
    (persist.persistModelChoice ?? setProjectChatModelChoice)(persist.workspaceRoot, result.vendor, result.model);
    return { ...result, savedForProject: true, scope: "project" };
  } catch {
    // Fail-soft: the live switch already succeeded; the project default was not changed.
    return { ...result, scope: "session" };
  }
}
