/**
 * The model-aware `/effort` and `/fast` argument menus for the full-screen terminal, built from the live
 * status the controller sends (`effortLevels`, `fast`): the `/effort` menu lists ONLY the levels the current
 * model takes — the one in use marked — plus a `fast` row where the route has a fast tier; the `/fast` menu
 * says what on and off mean on this route. With no model facts yet, the fixed menus stay.
 */
import { chatEffortLevelGloss, isChatNativeEffortLevel } from "../model-effort-profile.js";
import type { SlashArgChoice, SlashArgChoiceOverrides } from "./slash-args.js";
import type { TuiStatus } from "./types.js";

type EffortStatus = Pick<TuiStatus, "effort" | "effortLevels" | "effortOff" | "effortModelDecides" | "fast">;

/** The `/effort` menu rows for the current model, or undefined when the model is not known yet. */
export function effortSlashArgChoices(status: EffortStatus): readonly SlashArgChoice[] | undefined {
  if (status.effortLevels === undefined) return undefined;
  const inUse = status.effortModelDecides === true ? undefined : status.effort;
  const rows: SlashArgChoice[] = status.effortOff === true
    ? [{ value: "off", summary: `${inUse === "off" ? "in use · " : ""}no reasoning; send no effort setting` }]
    : [];
  rows.push(...status.effortLevels
    .filter(isChatNativeEffortLevel)
    .map((level) => ({
      value: level,
      summary: `${level === inUse ? "in use · " : ""}${chatEffortLevelGloss(level)}`,
    })));
  if (status.fast !== undefined) {
    rows.push({
      value: "fast",
      summary: `${status.fast.on ? "turn off" : "turn on"} ${status.fast.label} · ${status.fast.tradeoff}`,
    });
  }
  return rows;
}

/** The `/fast` menu rows for the current route, or undefined when the route is not known yet. */
export function fastSlashArgChoices(status: EffortStatus): readonly SlashArgChoice[] | undefined {
  if (status.effortLevels === undefined) return undefined;
  if (status.fast === undefined) {
    return [
      { value: "on", summary: "no fast tier on this model: lowers effort to low instead" },
      { value: "off", summary: "back to the effort you had" },
      { value: "status", summary: "show current state" },
    ];
  }
  return [
    {
      value: "on",
      summary: `${status.fast.label}${status.fast.on ? " (on now)" : ""} · ${status.fast.tradeoff}`,
    },
    { value: "off", summary: `standard speed and price${status.fast.on ? "" : " (now)"}` },
    { value: "status", summary: "show current state" },
  ];
}

/** Both overrides for the composer, empty until the controller has described the current model. */
export function modelAwareSlashArgChoices(status: EffortStatus): SlashArgChoiceOverrides {
  const effort = effortSlashArgChoices(status);
  const fast = fastSlashArgChoices(status);
  return {
    ...(effort !== undefined ? { "/effort": effort } : {}),
    ...(fast !== undefined ? { "/fast": fast } : {}),
  };
}
