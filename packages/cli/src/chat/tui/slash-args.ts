/**
 * Slash-argument pickers (S3). A slash command whose single argument is a small fixed set is a chore to
 * type, so the composer pops a sub-menu of the valid values (a two-step forms flow: pick the command, then
 * pick its value). This module is the PURE core — detection + filtering + the registry — so it is tested
 * deterministically; the Composer wires it to a dropdown.
 *
 * Every value here MUST match what the live command actually accepts (no theater): verified against the
 * real parsers — `/effort`/`/fast` (operator-controls-surface.ts), `/theme` (`TUI_THEME_NAMES`, the App
 * handler's validity gate), `/skin` (`SKIN_NAMES`), `/verbose` aliases and `/mode` (slash.ts),
 * `/indicator` aliases (`SPINNER_STYLES` keys in theme.ts), `/workflow` aliases (workflow-route-override.ts),
 * `/society-mode` aliases (slash.ts), `/import` (import-config.ts `detectImportSources`), `/permissions`
 * (config-surface.ts `parsePermissionsArgs` + the rules/revoke forms in safety-controls-surface.ts),
 * `/motion` (`MOTION_LEVELS`), `/vim` and `/access` (slash.ts `parseSwitchArgument`), `/clear` (slash.ts
 * `resolveTuiClearWords`) and `/trust` (slash.ts). Values known only at run time (`/model` ids) come in
 * through {@link SlashArgSources}.
 * The ui-truth contract test (ui-truth.test.ts) pins every set to its executable source of truth.
 */
import {
  CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER,
  describeChatWorkflowRouteOverride,
} from "../workflow-route-override.js";
import { SPINNER_STYLE_NAMES, TUI_THEME_NAMES } from "./theme.js";
import { TUI_THEME_OPERATOR_GLOSSES } from "./theme-operator-copy.js";
import { SKIN_NAMES } from "./skin.js";
import { MOTION_LEVELS } from "./motion.js";
import { fuzzyMatch, prefixPositions } from "./slash-fuzzy.js";

export interface SlashArgChoice {
  readonly value: string;
  readonly summary: string;
  /** The value needs more after it (`/permissions revoke <id>`): choosing it fills the line instead of running. */
  readonly takesMore?: true;
  /** It widens what Omega may do or discards something: from a partial value, Enter fills it first. */
  readonly fillFirst?: true;
}

/** A choice that matched what was typed, with the characters of `value` that matched (for highlighting). */
export interface SlashArgMatch extends SlashArgChoice {
  readonly matchPositions: readonly number[];
}

const WORKFLOW_ROUTE_CHOICES: readonly SlashArgChoice[] = CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER.map((mode) => ({
  value: mode,
  summary: describeChatWorkflowRouteOverride(mode),
}));

const SOCIETY_MODE_CHOICES: readonly SlashArgChoice[] = [
  { value: "elastic", summary: "recommended adaptive multi-agent team routing" },
  { value: "on", summary: "force fixed multi-agent society routing" },
  { value: "auto", summary: "compatibility gate decides direct/fixed/elastic per turn" },
  { value: "off", summary: "turn society routing off" }
];

const VERBOSITY_CHOICES: readonly SlashArgChoice[] = [
  { value: "verbose", summary: "full tool output + thinking" },
  { value: "compact", summary: "truncated (default)" }
];

// Derived from `SPINNER_STYLES` (theme.ts) so every real style is offered and nothing else is.
const INDICATOR_SUMMARIES: Readonly<Record<string, string>> = {
  braille: "braille dots",
  line: "| / - \\ spinner",
  arc: "arc spinner",
  circle: "circle spinner",
  bounce: "bouncing dot",
  dots: "growing dots",
  pulse: "pulsing circle"
};

const INDICATOR_CHOICES: readonly SlashArgChoice[] = SPINNER_STYLE_NAMES.map((name) => ({
  value: name,
  summary: INDICATOR_SUMMARIES[name] ?? "spinner style"
}));

// Derived from `SKIN_NAMES` (skin.ts) so the picker can never drift from what `resolveSkin` accepts.
const SKIN_SUMMARIES: Readonly<Record<string, string>> = {
  default: "standard Omega skin",
  mono: "minimal monochrome skin",
  neon: "high-contrast branded skin",
  paper: "lightweight paper skin"
};

const SKIN_CHOICES: readonly SlashArgChoice[] = SKIN_NAMES.map((name) => ({
  value: name,
  summary: SKIN_SUMMARIES[name] ?? "branding skin"
}));

// Derived from `TUI_THEME_NAMES` (theme.ts) — the exact validity gate the App theme handler applies —
// so ALL live themes (incl. nebula/matrix/ice) are offered, and never one the handler would reject.
//
// The SENTENCES come from `TUI_THEME_OPERATOR_GLOSSES` rather than a second table here. This file
// used to keep its own copy, and the two drifted the moment the default palette changed: the gloss
// module was updated to say "neutral greyscale" while this table still told operators the default
// was "forge copper — warm dark on stone". Two tables describing one set of palettes is the whole
// mechanism, so there is now one.
const THEME_SUMMARIES: Readonly<Record<string, string>> = TUI_THEME_OPERATOR_GLOSSES;

const THEME_CHOICES: readonly SlashArgChoice[] = TUI_THEME_NAMES.map((name) => ({
  value: name,
  summary: THEME_SUMMARIES[name] ?? "color theme"
}));

const MODE_CHOICES: readonly SlashArgChoice[] = [
  { value: "default", summary: "balanced permissions" },
  { value: "auto-edit", summary: "edit autonomously within normal gates" },
  { value: "plan", summary: "plan before taking actions" },
  { value: "full-access", summary: "maximum local autonomy under configured safety", fillFirst: true }
];

// Exactly the sources import-config.ts `detectImportSources` can actually read — nothing else is offered.
const IMPORT_CHOICES: readonly SlashArgChoice[] = [
  { value: "hermes", summary: "preview Hermes config import" },
  { value: "openclaw", summary: "preview OpenClaw config import" }
];

// The forms config-surface.ts `parsePermissionsArgs` and safety-controls-surface.ts accept: the posture
// (`status`, the default), the approval `queue`, the session `grants`, the saved always-approval `rules`,
// and `revoke <id>` (which needs the rule id after it). Permission MODES are `/mode`, not this command.
const PERMISSIONS_CHOICES: readonly SlashArgChoice[] = [
  { value: "status", summary: "what Omega may do without asking (the default view)" },
  { value: "queue", summary: "actions waiting for your approval" },
  { value: "grants", summary: "approvals granted for this session" },
  { value: "rules", summary: "saved always-approve rules, with their ids" },
  { value: "revoke", summary: "remove a saved rule: /permissions revoke <id>", takesMore: true }
];

// motion.ts MOTION_LEVELS — the levels the App `/motion` handler and the preference store accept.
const MOTION_SUMMARIES: Readonly<Record<string, string>> = {
  full: "all animation (spinners, reveal)",
  reduced: "calmer: slow, minimal animation",
  off: "still: no animation at all"
};
const MOTION_CHOICES: readonly SlashArgChoice[] = MOTION_LEVELS.map((level) => ({
  value: level,
  summary: MOTION_SUMMARIES[level] ?? "motion level"
}));

// slash.ts `parseSwitchArgument`: on / off / status (the bare command toggles).
const VIM_CHOICES: readonly SlashArgChoice[] = [
  { value: "on", summary: "vim keys in the composer" },
  { value: "off", summary: "standard editing keys" },
  { value: "status", summary: "show whether vim keys are on" }
];

// slash.ts `/access`: on / off / status.
const ACCESS_CHOICES: readonly SlashArgChoice[] = [
  { value: "on", summary: "calm profile: no motion, plain high contrast, quiet notifications" },
  { value: "off", summary: "restore the default display" },
  { value: "status", summary: "show whether the calm profile is on" }
];

// slash.ts `/ime`: on / off / status.
const IME_CHOICES: readonly SlashArgChoice[] = [
  { value: "on", summary: "keep IME candidate windows at the input caret" },
  { value: "off", summary: "hide the terminal cursor at the input caret" },
  { value: "status", summary: "show whether the IME cursor is on" }
];

// slash.ts `resolveTuiClearWords`: the canonical word of each form (synonyms still work when typed).
const CLEAR_CHOICES: readonly SlashArgChoice[] = [
  { value: "screen", summary: "clear this view; the conversation is kept (the default)" },
  { value: "context", summary: "start a fresh conversation (same as /new)", fillFirst: true }
];

// slash.ts `/trust`: bare opens the card, `reset` forgets a saved decision.
const TRUST_CHOICES: readonly SlashArgChoice[] = [
  { value: "reset", summary: "forget the saved trust; the next launch asks again", fillFirst: true }
];

const SLASH_ARG_CHOICES: Record<string, readonly SlashArgChoice[]> = {
  // The whole ladder, for a surface that does not know the model. The full-screen terminal replaces it with
  // the CURRENT model's own levels (effort-slash-args.ts), so it never offers a level the model lacks.
  "/effort": [
    { value: "off", summary: "disable reasoning; send no effort setting" },
    { value: "low", summary: "least native reasoning" },
    { value: "medium", summary: "default native reasoning" },
    { value: "high", summary: "strong native reasoning" },
    { value: "xhigh", summary: "extended reasoning when the model supports it" },
    { value: "max", summary: "the most reasoning the model allows, when it supports it" }
  ],
  "/theme": THEME_CHOICES,
  "/skin": SKIN_CHOICES,
  "/verbose": VERBOSITY_CHOICES,
  "/details": VERBOSITY_CHOICES,
  "/verbosity": VERBOSITY_CHOICES,
  "/workflow": WORKFLOW_ROUTE_CHOICES,
  "/workflow-mode": WORKFLOW_ROUTE_CHOICES,
  "/route": WORKFLOW_ROUTE_CHOICES,
  "/routing": WORKFLOW_ROUTE_CHOICES,
  "/society-mode": SOCIETY_MODE_CHOICES,
  "/societymode": SOCIETY_MODE_CHOICES,
  "/society_mode": SOCIETY_MODE_CHOICES,
  "/fast": [
    { value: "on", summary: "fast tier on where the model has one (else low effort)" },
    { value: "off", summary: "standard speed" },
    { value: "status", summary: "show current state" }
  ],
  "/indicator": INDICATOR_CHOICES,
  "/spinner": INDICATOR_CHOICES,
  "/mode": MODE_CHOICES,
  "/import": IMPORT_CHOICES,
  "/permissions": PERMISSIONS_CHOICES,
  "/motion": MOTION_CHOICES,
  "/animation": MOTION_CHOICES,
  "/vim": VIM_CHOICES,
  "/ime": IME_CHOICES,
  "/hardware-cursor": IME_CHOICES,
  "/access": ACCESS_CHOICES,
  "/accessibility": ACCESS_CHOICES,
  "/clear": CLEAR_CHOICES,
  "/trust": TRUST_CHOICES
};

/** The set of slash commands that have an argument picker (for tests / discovery). */
export const SLASH_ARG_COMMANDS: readonly string[] = Object.keys(SLASH_ARG_CHOICES);

export interface ActiveSlashArg {
  readonly command: string;
  readonly partial: string;
}

/**
 * Value lists the composer learns at run time (the `/model` ids of the vendors this session can reach): the
 * list for a lowercased command, or `undefined` when there is none. It is asked only once a `/command `
 * line names that command, so a source may build its list lazily. A run-time list takes precedence over a
 * built-in one for the same command.
 */
export type SlashArgSources = (command: string) => readonly SlashArgChoice[] | undefined;

/**
 * Detect `"/command <partial>"` where `command` has an argument picker AND there is whitespace after the
 * command name (so it is unambiguous from command-NAME completion, which never has a space). Returns the
 * command + the partial typed so far (empty right after the command). `undefined` when there is no active
 * pickable argument — the composer then shows the command menu or nothing.
 */
export function activeSlashArg(value: string, sources?: SlashArgSources): ActiveSlashArg | undefined {
  const match = /^(\/[a-z][a-z_-]*)\s+(\S*)$/i.exec(value);
  if (match === null) {
    return undefined;
  }
  const command = match[1]!.toLowerCase();
  if (SLASH_ARG_CHOICES[command] === undefined && sources?.(command) === undefined) {
    return undefined;
  }
  return { command, partial: match[2] ?? "" };
}

/**
 * Choices that replace a command's fixed set for the current session (the model-aware `/effort` and `/fast`
 * menus). A command absent here keeps its fixed set.
 */
export type SlashArgChoiceOverrides = Readonly<Record<string, readonly SlashArgChoice[]>>;

let lastWithOverrides:
  | { readonly key: string; readonly base: SlashArgSources | undefined; readonly source: SlashArgSources | undefined }
  | undefined;

/**
 * Layer session overrides (the model-aware `/effort` and `/fast` menus) over a run-time source (the `/model`
 * ids): an override wins for its command, every other command asks the base source. The same function comes
 * back while the overrides' content and the base are unchanged, so the composer's memo holds.
 */
export function slashArgSourcesWithOverrides(
  overrides: SlashArgChoiceOverrides | undefined,
  base: SlashArgSources | undefined
): SlashArgSources | undefined {
  if (overrides === undefined || Object.keys(overrides).length === 0) {
    return base;
  }
  const key = JSON.stringify(overrides);
  const last = lastWithOverrides;
  if (last !== undefined && last.key === key && last.base === base) {
    return last.source;
  }
  const source: SlashArgSources = (command) => overrides[command] ?? base?.(command);
  lastWithOverrides = { key, base, source };
  return source;
}

/** All choices for a command (empty when the command has no picker). */
export function slashArgChoices(command: string, sources?: SlashArgSources): readonly SlashArgChoice[] {
  const key = command.toLowerCase();
  return sources?.(key) ?? SLASH_ARG_CHOICES[key] ?? [];
}

/**
 * The choices for an active argument, filtered by what has been typed so far: values that START with it
 * first, in their listed order, then values it fuzzy-matches (anchored on a word start, so `opus` finds
 * `claude-opus-5` and `fa` finds `full-access`), best match first. Each match carries the characters that
 * matched, for highlighting.
 */
export function filterSlashArgChoices(arg: ActiveSlashArg, sources?: SlashArgSources): readonly SlashArgMatch[] {
  const all = slashArgChoices(arg.command, sources);
  if (arg.partial.length === 0) {
    return all.map((choice) => ({ ...choice, matchPositions: [] }));
  }
  const prefix = arg.partial.toLowerCase();
  const prefixed: SlashArgMatch[] = [];
  const fuzzy: { readonly match: SlashArgMatch; readonly score: number; readonly index: number }[] = [];
  all.forEach((choice, index) => {
    if (choice.value.toLowerCase().startsWith(prefix)) {
      const match = { ...choice, matchPositions: prefixPositions(prefix.length) };
      // The value typed in full goes first, so Enter on it runs exactly what was typed.
      if (choice.value.length === prefix.length) {
        prefixed.unshift(match);
      } else {
        prefixed.push(match);
      }
      return;
    }
    const found = fuzzyMatch(prefix, choice.value);
    if (found !== undefined) {
      fuzzy.push({ match: { ...choice, matchPositions: found.positions }, score: found.score, index });
    }
  });
  fuzzy.sort((a, b) => b.score - a.score || a.index - b.index);
  return [...prefixed, ...fuzzy.map((item) => item.match)];
}

/**
 * Digits pick a row in short value lists (`/effort` → `3`), but in a list whose values contain digits a
 * digit is part of what the user is typing (`gpt-5`), so quick-pick is off there.
 */
export function slashArgDigitsPick(choices: readonly SlashArgChoice[]): boolean {
  return !choices.some((choice) => /\d/.test(choice.value));
}
