/**
 * The two operator writes over effort and speed — an explicit effort level and the fast toggle — shared by
 * `/effort`, `/fast` and `/config effort=|fast=`, so every surface lands the same state for the same words.
 *
 * With a route (the model the session is on), both are model-aware:
 *  - an effort level is fitted to the levels the model takes and remembered for that model;
 *  - `/fast` turns the route's fast tier on or off where it has one, and never touches the effort level.
 * Where the route has no fast tier, `/fast` keeps its older meaning — low-effort steering that hands the
 * previous effort back on the way out (GATE-RW-204) — and says so.
 */
import type { ChatEffortMode, ChatNativeReasoningEffort } from "./operator-effort.js";
import { canonicalChatEffortMode, canonicalChatEffortSetting } from "./operator-effort.js";
import {
  applyExplicitEffortPosture,
  applyFastModePosture,
  readEffortPosture,
  writeEffortPosture,
  type MutableChatEffortPosture,
} from "./operator-effort-posture.js";
import {
  chatFastTierOn,
  chatModelEffortProfile,
  effortMemoryKey,
  fitEffortToProfile,
  type ChatEffortRoute,
  type ChatFastTier,
  type ChatModelEffortProfile,
} from "./model-effort-profile.js";

/** The session state these writes touch. */
export interface ChatEffortSelectionState extends MutableChatEffortPosture {
  effortByModel?: Record<string, ChatNativeReasoningEffort | "off">;
  effortChosen?: boolean;
  fastTier?: boolean;
  fastSteering?: boolean;
}

export interface ChatEffortSelection {
  /** The level asked for, or `off` when reasoning is explicitly disabled. */
  readonly requested: ChatNativeReasoningEffort | "off";
  /** The model the selection was made on, when the route is known. */
  readonly model?: string;
  /** The level sent on that model (undefined when it takes none, or with no route). */
  readonly applied?: ChatNativeReasoningEffort | "off";
  /** True when `applied` stands in for a level the model lacks. */
  readonly fellBack: boolean;
  /** The model's levels, when the route is known. */
  readonly levels?: readonly ChatNativeReasoningEffort[];
  /** Why the model takes no level, when it takes none. */
  readonly noLevelsReason?: string;
}

/**
 * Apply an explicit effort selection: the session posture (as before), the "chosen" mark, and — on a known
 * route — this model's memory, holding the level actually sent there.
 */
export function applyChatEffortSelection(
  state: ChatEffortSelectionState,
  effort: ChatEffortMode,
  route?: ChatEffortRoute,
): ChatEffortSelection {
  writeEffortPosture(state, applyExplicitEffortPosture(effort));
  state.effortChosen = true;
  // An explicit level ends any low-effort steering: the operator has just said what they want.
  delete state.fastSteering;
  const requested = canonicalChatEffortSetting(effort);
  if (route === undefined) return { requested, fellBack: false };
  const profile = chatModelEffortProfile(route);
  if (requested === "off") {
    state.effortByModel = {
      ...(state.effortByModel ?? {}),
      [effortMemoryKey(route.model)]: "off",
    };
    return { requested, model: route.model, applied: "off", fellBack: false, levels: profile.levels };
  }
  const fitted = fitEffortToProfile(requested, profile);
  if (fitted === undefined) {
    return {
      requested,
      model: route.model,
      fellBack: false,
      levels: [],
      ...(profile.noLevelsReason !== undefined ? { noLevelsReason: profile.noLevelsReason } : {}),
    };
  }
  state.effortByModel = {
    ...(state.effortByModel ?? {}),
    [effortMemoryKey(route.model)]: fitted.level,
  };
  return {
    requested,
    model: route.model,
    applied: fitted.level,
    fellBack: !fitted.exact,
    levels: profile.levels,
  };
}

export type ChatFastSelection =
  | {
      /** The route has a fast tier: the toggle drove it. */
      readonly kind: "tier";
      readonly model: string;
      readonly tier: ChatFastTier;
      readonly on: boolean;
    }
  | {
      /** No fast tier on this route (or no route): the older low-effort steering. */
      readonly kind: "steering";
      readonly model?: string;
      /** False when the route's model takes no effort setting either, so the steering changes nothing on it. */
      readonly takesEffort: boolean;
      readonly on: boolean;
      /** The effort the steering restored on the way out, when it held one. */
      readonly restored?: ChatEffortMode;
    };

/** Turn fast on or off (`undefined` toggles) for the route, per the rules in the module doc. */
export function applyChatFastSelection(
  state: ChatEffortSelectionState,
  next: boolean | undefined,
  route?: ChatEffortRoute,
): ChatFastSelection {
  const profile: ChatModelEffortProfile | undefined =
    route === undefined ? undefined : chatModelEffortProfile(route);
  if (profile?.fast !== undefined) {
    const on = next ?? !chatFastTierOn(state, profile);
    state.fastTier = on;
    if (!on && state.fastSteering === true) {
      // Off means off here too: low-effort steering turned on from a route without a tier ends with it.
      writeEffortPosture(state, applyFastModePosture(readEffortPosture(state), false));
      delete state.fastSteering;
    }
    return { kind: "tier", model: profile.model, tier: profile.fast, on };
  }
  const before = readEffortPosture(state);
  const on = next ?? !before.fastMode;
  writeEffortPosture(state, applyFastModePosture(before, on));
  // Steering holds every model at low while it is on, whatever each one remembers.
  if (on) state.fastSteering = true;
  else delete state.fastSteering;
  // Off means off: a fast-tier choice made on another route does not linger either.
  if (!on) delete state.fastTier;
  return {
    kind: "steering",
    ...(route !== undefined ? { model: route.model } : {}),
    takesEffort: profile === undefined || profile.levels.length > 0,
    on,
    ...(!on && before.effortBeforeFast !== undefined ? { restored: before.effortBeforeFast } : {}),
  };
}

/** One human line for a fast selection (the receipt's headline). */
export function formatChatFastSelection(selection: ChatFastSelection): string {
  if (selection.kind === "tier") {
    return selection.on
      ? `${selection.tier.label} on for ${selection.model}: ${selection.tier.tradeoff}.`
      : `${selection.tier.label} off for ${selection.model}: standard speed and price.`;
  }
  const model = selection.model ?? "this model";
  if (selection.on) {
    return selection.takesEffort
      ? `${model} has no fast tier, so fast mode lowers reasoning effort to low instead. /fast off restores it.`
      : `${model} has no fast tier and takes no effort setting, so fast mode changes nothing on it; it lowers effort to low on reasoning models.`;
  }
  return selection.restored !== undefined
    ? `fast mode off: effort back to ${canonicalChatEffortMode(selection.restored)}.`
    : "fast mode off.";
}

/** One human line for an effort selection (the receipt's headline). */
export function formatChatEffortSelection(selection: ChatEffortSelection): string {
  if (selection.model === undefined) return `effort ${selection.requested}.`;
  if (selection.applied === "off") {
    return `reasoning off on ${selection.model} (no effort is sent).`;
  }
  if (selection.applied === undefined) {
    return `${selection.noLevelsReason ?? `${selection.model} takes no reasoning-effort setting`}. ${selection.requested} is kept for reasoning models.`;
  }
  if (selection.fellBack) {
    return `${selection.model} has no ${selection.requested}: using ${selection.applied}, its closest lower level (it offers ${selection.levels!.join(", ")}).`;
  }
  return `effort ${selection.applied} on ${selection.model} (remembered for this model).`;
}
