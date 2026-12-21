/**
 * W2-12 — the `/access` accessibility profile. `/access on` collapses the whole TUI to its calmest,
 * most legible, least noisy state in ONE atomic move — no motion, no color theme, no branding accent
 * hexes, a plain ASCII spinner, the hardware cursor kept at the input, and notifications narrowed to
 * "blocked on you" only — for a
 * screen-reader / low-vision / motion-sensitive operator. `/access off` restores the shipped defaults
 * for those same five knobs.
 *
 * This module owns the PURE definition (what each profile IS) plus the receipt copy. App.tsx applies
 * the appearance to the live surfaces and persists every knob through the existing durable stores it
 * already holds — the W1-06 preference store (motion/theme/skin/indicator) and the W2-15
 * notify-settings store (the live notify router reads it per event, so the mute takes effect at once).
 * No new store, no new file format: the profile is a coordinated write across the two that exist.
 */
import { NOTIFY_EVENT_KINDS, type NotifyEventKind, type NotifyEventToggles } from "./notify-policy.js";
import { DEFAULT_MOTION_LEVEL, type MotionLevel } from "./motion.js";
import { DEFAULT_TUI_THEME_NAME } from "./theme.js";

/** The four appearance knobs a profile sets (theme/skin/indicator are the durable preference-store keys). */
export interface AccessProfileAppearance {
  readonly motion: MotionLevel;
  /** A theme name in TUI_THEME_NAMES. */
  readonly theme: string;
  /** A skin name in SKIN_NAMES. */
  readonly skin: string;
  /** A spinner style name in SPINNER_STYLE_NAMES. */
  readonly indicator: string;
}

/** `/access on` — the calmest, quietest surface: static, monochrome, unbranded, plain spinner. */
export const ACCESS_ON_APPEARANCE: AccessProfileAppearance = {
  motion: "off",
  theme: "plain", // monochrome — no accent hues
  skin: "mono", // wordmark only, no accent hexes
  indicator: "line", // plain ASCII spinner (| / - \)
};

/** `/access off` — restore the shipped defaults for the same five knobs. */
export const ACCESS_OFF_APPEARANCE: AccessProfileAppearance = {
  motion: DEFAULT_MOTION_LEVEL, // "full"
  theme: DEFAULT_TUI_THEME_NAME, // "auto": the theme a launch with no saved theme opens on (X02)
  skin: "default",
  indicator: "braille", // the default braille spinner
};

/** The appearance the given `/access` state maps to. */
export function accessAppearance(on: boolean): AccessProfileAppearance {
  return on ? ACCESS_ON_APPEARANCE : ACCESS_OFF_APPEARANCE;
}

/**
 * "focus-only" notifications: only a "blocked on you" approval is allowed to break focus; every other
 * event (turn done/failed, background lanes settling, schedules firing, merge-pending) stays silent.
 * Expressed as the W2-15 per-event toggle map so the live notify router honors it on the next event.
 */
export function focusOnlyNotifyToggles(): NotifyEventToggles {
  const toggles: Partial<Record<NotifyEventKind, boolean>> = {};
  for (const kind of NOTIFY_EVENT_KINDS) {
    toggles[kind] = kind === "approval";
  }
  return toggles;
}

/** `/access off` — every notification kind back on (the shipped default). */
export function allOnNotifyToggles(): NotifyEventToggles {
  const toggles: Partial<Record<NotifyEventKind, boolean>> = {};
  for (const kind of NOTIFY_EVENT_KINDS) {
    toggles[kind] = true;
  }
  return toggles;
}

/** The notification toggles the given `/access` state applies. */
export function accessNotifyToggles(on: boolean): NotifyEventToggles {
  return on ? focusOnlyNotifyToggles() : allOnNotifyToggles();
}

/**
 * The single `(saved)` receipt for the whole atomic profile change: one line naming every knob it
 * moved, with the durability suffix keyed on whether ALL of the writes actually landed (the fix-pass
 * convention — "(saved)" only on real success; the caller passes the computed suffix in).
 * `restoredPrevious` says whether OFF put back the settings saved by `/access on` in this session;
 * after a restart there are none, and OFF applies the shipped defaults.
 */
export function accessProfileReceipt(on: boolean, savedSuffix: string, restoredPrevious = false): string {
  if (on) {
    return `✓ accessibility on — motion off · plain theme · mono skin · line spinner · hardware cursor at the input · notifications: focus-only (only "needs you") · tip: use \`omega chat --no-tui --plain\` for linear screen-reader output${savedSuffix}`;
  }
  return restoredPrevious
    ? `✓ accessibility off — restored previous settings: motion · theme · skin · spinner · hardware cursor · notifications${savedSuffix}`
    : `✓ accessibility off — reset to defaults: motion · theme · skin · spinner · hardware cursor · notifications${savedSuffix}`;
}

/**
 * `/access status` (or a bare `/access --json`) — is the calm profile in effect right now? Read off the
 * live appearance knobs the profile sets, so the answer describes the screen, not a remembered flag.
 * Before this, both forms fell through to `/access` and turned the profile ON.
 */
export function accessProfileStatusLine(current: {
  readonly motion: string;
  readonly theme: string;
  readonly skin: string;
  /** Whether the hardware cursor is kept at the input; omitted, the line does not mention it. */
  readonly hardwareCursor?: boolean;
}): string {
  const on = current.motion === ACCESS_ON_APPEARANCE.motion &&
    current.theme === ACCESS_ON_APPEARANCE.theme &&
    current.skin === ACCESS_ON_APPEARANCE.skin;
  const cursor = current.hardwareCursor === undefined ? "" : ` · hardware cursor ${current.hardwareCursor ? "on" : "off"}`;
  return on
    ? `accessibility profile: on (motion off · plain theme · mono skin${cursor}) — /access off turns it off · for linear screen-reader output, run \`omega chat --no-tui --plain\``
    : `accessibility profile: off (motion ${current.motion} · ${current.theme} theme · ${current.skin} skin${cursor}) — /access on turns it on · for linear output, run \`omega chat --no-tui --plain\``;
}
