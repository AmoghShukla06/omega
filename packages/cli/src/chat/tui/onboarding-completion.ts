import { modelRecommendationRank } from "../onboarding-model-picker.js";
import { resolveTypedModelTarget } from "./model-query.js";
import type {
  ChatTuiController,
  TuiModelOption,
  TuiOnboardingCompletion,
  TuiStatus,
} from "./types.js";

export { modelRecommendationRank };

export type TuiOnboardingSelectionCompletion =
  | {
      readonly ok: true;
      readonly persisted: boolean;
      readonly vendor: string;
      readonly model?: string;
      readonly completedAt?: string;
      readonly providerId?: string;
      readonly liveRebound?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface TuiOnboardingAuthProviderResult {
  readonly ok: boolean;
  readonly vendor?: string;
  readonly reason?: string;
}

/**
 * The best quick-start model: the highest-RANKED CONFIGURED option (native > compatible > local), NOT
 * merely the first configured vendor in table order (the prior behavior, which contradicted its own
 * "best" contract). Stable: ties keep the caller's order. Returns undefined when nothing is configured.
 */
export function pickQuickStartModelOption(
  options: readonly TuiModelOption[],
): TuiModelOption | undefined {
  let best: TuiModelOption | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const option of options) {
    if (!option.configured || option.vendor === "echo") {
      continue;
    }
    const rank = modelRecommendationRank(option.vendor);
    if (rank < bestRank) {
      best = option;
      bestRank = rank;
    }
  }
  return best;
}

/** The provider and model quick setup uses. The start card's label and its action both read this one value. */
export interface QuickStartPick {
  readonly option: TuiModelOption;
  readonly modelId: string;
}

/**
 * What quick setup would use. The model the session already names (`--model`, the saved project or user model, the
 * running one) wins when a connected provider can serve it; otherwise the recommended provider and its default.
 *
 * `localReady: false` leaves local servers out, so one that answers late does not change the row under the
 * cursor. The provider the session already runs on is never left out.
 */
export function resolveQuickStartPick(
  options: readonly TuiModelOption[],
  session: Partial<Pick<TuiStatus, "model" | "vendor" | "providerId">> = {},
  localReady = true,
): QuickStartPick | undefined {
  const connected = options.filter((option) => option.configured && option.vendor !== "echo");
  const steady = connected.filter((option) => option.via !== "local");
  const settled = localReady ? connected : steady;
  const model = session.model?.trim() ?? "";
  if (model.length > 0 && model !== "echo") {
    const bound = (session.vendor ?? session.providerId)?.toLowerCase();
    const running = connected.find((option) => option.vendor.toLowerCase() === bound);
    if (running !== undefined) {
      return { option: running, modelId: model };
    }
    const named = resolveTypedModelTarget(model, settled);
    const option = named.kind === "switch" ? settled.find((candidate) => candidate.vendor === named.vendor) : undefined;
    if (named.kind === "switch" && option !== undefined) {
      return { option, modelId: named.modelId ?? option.defaultModel };
    }
  }
  const recommended = pickQuickStartModelOption(steady) ?? pickQuickStartModelOption(settled);
  return recommended === undefined ? undefined : { option: recommended, modelId: recommended.defaultModel };
}

export function completeTuiOnboardingSelection(
  controller: Pick<ChatTuiController, "completeOnboarding" | "selectModel">,
  vendor: string,
  modelId?: string,
): Promise<TuiOnboardingSelectionCompletion> {
  return completeTuiOnboardingSelectionAsync(controller, vendor, modelId);
}

async function completeTuiOnboardingSelectionAsync(
  controller: Pick<ChatTuiController, "completeOnboarding" | "selectModel">,
  vendor: string,
  modelId: string | undefined,
): Promise<TuiOnboardingSelectionCompletion> {
  const completed: TuiOnboardingCompletion | undefined = modelId === undefined
    ? await controller.completeOnboarding?.(vendor)
    : await controller.completeOnboarding?.(vendor, modelId);
  if (completed !== undefined) {
    return completed.ok
      ? {
          ok: true,
          persisted: true,
          vendor: completed.backend,
          model: completed.model,
          completedAt: completed.completedAt,
          ...(completed.providerId !== undefined ? { providerId: completed.providerId } : {}),
          ...(completed.liveRebound !== undefined ? { liveRebound: completed.liveRebound } : {}),
        }
      : completed;
  }
  controller.selectModel?.(vendor);
  return {
    ok: true,
    persisted: false,
    vendor,
  };
}

export function completeTuiOnboardingAfterProviderAuth(
  controller: Pick<ChatTuiController, "completeOnboarding" | "selectModel">,
  auth: TuiOnboardingAuthProviderResult,
  onboardingActive: boolean,
  modelId?: string,
): Promise<TuiOnboardingSelectionCompletion | undefined> {
  if (!onboardingActive || !auth.ok || auth.vendor === undefined) {
    return Promise.resolve(undefined);
  }
  return completeTuiOnboardingSelection(controller, auth.vendor, modelId);
}
