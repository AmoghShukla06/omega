import { offeredChatCommands } from "../command-retirement.js";
import {
  slashDiscoveryCategorySafeNext,
  slashDiscoveryCommandPurpose,
  slashDiscoveryFlow,
  slashDiscoveryGuidance,
  type SlashDiscoveryEntry,
} from "./slash-discovery.js";

export interface SlashCommandPreviewBadge {
  readonly label: string;
}

export interface SlashCommandPreviewRow {
  readonly label: string;
  readonly value: string;
}

export interface SlashCommandPreviewCoach {
  readonly goal: string;
  readonly action: string;
  readonly usage: string;
  readonly example?: string;
  readonly next?: string;
  readonly safety?: string;
}

export interface SlashCommandPreview {
  readonly name: string;
  readonly summary: string;
  readonly badges: readonly SlashCommandPreviewBadge[];
  readonly coach: SlashCommandPreviewCoach;
  readonly rows: readonly SlashCommandPreviewRow[];
}

export interface SlashCommandArgumentPolicyEntry {
  readonly name: string;
  readonly usage?: string;
  readonly acceptsArgs?: boolean;
}

export function slashCommandOpensArgumentComposer(entry: SlashCommandArgumentPolicyEntry): boolean {
  if (entry.acceptsArgs === true) {
    return true;
  }
  if (entry.usage === undefined || entry.usage.trim().length === 0) {
    return false;
  }
  return summarizeSlashCommandUsageArguments(entry.usage, entry.name) !== undefined;
}

/**
 * True when the command cannot do anything useful bare: the primary form of its usage names a REQUIRED
 * argument (`/background <agent> <task>`, `/add <path>`). Optional arguments (`/model [model]`) do not
 * count; those commands run bare and ask, or show their current state.
 */
export function slashCommandRequiresArgument(entry: SlashCommandArgumentPolicyEntry): boolean {
  if (entry.usage === undefined || entry.usage.trim().length === 0) {
    return false;
  }
  const primary = splitTopLevelPipes(entry.usage)
    .map((part) => part.trim())
    .find((part) => part.startsWith(entry.name));
  if (primary === undefined) {
    return false;
  }
  const tokens = tokenizeUsageForm(primary);
  if (tokens[0] !== entry.name) {
    return false;
  }
  return tokens.slice(1).some((token) => {
    const piece = summarizeUsageToken(token);
    return piece !== undefined && piece.required && !token.startsWith("-");
  });
}

/**
 * The short argument hint a menu row shows after the command name: the primary usage form minus the
 * name, e.g. `[model]` for `/model [model]` or `<agent> <task>` for `/background <agent> <task>`. When the
 * primary form has no arguments, the first alternative that has some (`/memory | /memory search <query>`
 * gives `search <query>`). Undefined when the usage names no arguments at all.
 */
export function slashCommandArgumentHint(entry: SlashCommandArgumentPolicyEntry): string | undefined {
  if (entry.usage === undefined || entry.usage.trim().length === 0) {
    return undefined;
  }
  for (const part of splitTopLevelPipes(entry.usage).map((piece) => piece.trim())) {
    if (!part.startsWith(`${entry.name} `)) {
      continue;
    }
    const rest = part.slice(entry.name.length).trim();
    if (rest.length > 0) {
      return rest.replace(/\s+/g, " ");
    }
  }
  return undefined;
}

export interface SlashCommandPreviewOptions {
  /**
   * Keep a maintainer command in the example and the next steps whatever OMEGA_MAINTAINER says. The `--json`
   * command records do (their `learning` is a machine contract); the full-screen cards do not (OT-FIX-TUI-1-d).
   */
  readonly listMaintainer?: boolean;
}

export function buildSlashCommandPreview(entry: SlashDiscoveryEntry, options: SlashCommandPreviewOptions = {}): SlashCommandPreview {
  const flow = slashDiscoveryFlow(entry);
  const guidance = slashDiscoveryGuidance(entry);
  const usage = slashCommandPreviewUsage(entry);
  const argumentSummary = summarizeSlashCommandUsageArguments(usage, entry.name);
  // OT-FIX-TUI-1-d: a card names a maintainer command (`/copy-context` next `/readiness --json`) only for
  // OMEGA_MAINTAINER=1, as the menus list one.
  const offered = (commands: readonly string[]): readonly string[] =>
    options.listMaintainer === true ? commands : offeredChatCommands(commands);
  const examples = offered(slashCommandPreviewExamples(entry, guidance.examples, usage));
  const safeNext = offered(entry.safeNext !== undefined && entry.safeNext.length > 0
    ? entry.safeNext
    : guidance.safeNext.length > 0
      ? guidance.safeNext
      : slashDiscoveryCategorySafeNext(entry));
  const effect = entry.effectLabel ?? entry.turnEffect;
  const badges = [
    flow !== undefined ? { label: flow.label } : undefined,
    effect !== undefined ? { label: effect } : undefined,
    entry.safetyLabel !== undefined ? { label: entry.safetyLabel } : undefined,
    argumentSummary !== undefined ? { label: "args" } : undefined,
  ].filter((badge): badge is SlashCommandPreviewBadge => badge !== undefined);
  return {
    name: entry.name,
    summary: entry.summary,
    badges: uniqueBadges(badges),
    coach: {
      goal: slashDiscoveryCommandPurpose(entry),
      action: slashCommandCoachAction(entry, argumentSummary),
      usage,
      ...(examples[0] !== undefined ? { example: examples[0] } : {}),
      ...(safeNext[0] !== undefined ? { next: safeNext[0] } : {}),
      ...(entry.safetyLabel !== undefined ? { safety: entry.safetyLabel } : {}),
    },
    rows: [
      { label: "for", value: slashDiscoveryCommandPurpose(entry) },
      { label: "press", value: slashCommandEnterBehavior(entry, argumentSummary) },
      { label: "type", value: usage },
      effect !== undefined ? { label: "does", value: effect } : undefined,
      entry.safetyLabel !== undefined ? { label: "safe", value: entry.safetyLabel } : undefined,
      argumentSummary !== undefined ? { label: "args", value: argumentSummary } : undefined,
      entry.aliases !== undefined && entry.aliases.length > 0
        ? { label: "also", value: entry.aliases.slice(0, 4).join(", ") }
        : undefined,
      examples.length > 0 ? { label: "try", value: examples.slice(0, 2).join(" | ") } : undefined,
      safeNext.length > 0 ? { label: "next", value: safeNext.slice(0, 2).join(" | ") } : undefined,
    ].filter((row): row is SlashCommandPreviewRow => row !== undefined),
  };
}

function slashCommandCoachAction(
  entry: SlashDiscoveryEntry,
  argumentSummary: string | undefined,
): string {
  if (entry.acceptsArgs === true || argumentSummary !== undefined) {
    return argumentSummary !== undefined
      ? `select ${entry.name}, then fill ${argumentSummary}`
      : `select ${entry.name}, then keep typing the values it asks for`;
  }
  return `select ${entry.name} to run it now`;
}

function slashCommandEnterBehavior(
  entry: SlashDiscoveryEntry,
  argumentSummary: string | undefined,
): string {
  if (entry.acceptsArgs === true || argumentSummary !== undefined) {
    return "choose it; keep typing the values it asks for";
  }
  return "run it now when the typed command is exact";
}

function slashCommandPreviewUsage(entry: SlashDiscoveryEntry): string {
  if (entry.usage !== undefined && entry.usage.trim().length > 0) {
    return entry.usage;
  }
  return entry.acceptsArgs === true ? `${entry.name} <args>` : entry.name;
}

export function summarizeSlashCommandUsageArguments(
  usage: string,
  commandName: string,
  maxParts: number = 4,
): string | undefined {
  const primary = splitTopLevelPipes(usage)
    .map((part) => part.trim())
    .find((part) => part.startsWith(commandName))
    ?? usage.trim();
  const tokens = tokenizeUsageForm(primary);
  if (tokens.length <= 1 || tokens[0] !== commandName) {
    return undefined;
  }
  const required: string[] = [];
  const optional: string[] = [];
  for (const token of tokens.slice(1)) {
    const piece = summarizeUsageToken(token);
    if (piece === undefined) {
      continue;
    }
    if (piece.required) {
      required.push(piece.label);
    } else {
      optional.push(piece.label);
    }
  }
  const parts = [
    ...uniqueStrings(required).map((value) => `required ${value}`),
    ...uniqueStrings(optional).map((value) => `optional ${value}`),
  ];
  if (parts.length === 0) {
    return undefined;
  }
  const shown = parts.slice(0, maxParts);
  const more = parts.length - shown.length;
  return `${shown.join("; ")}${more > 0 ? `; +${more} more` : ""}`;
}

function slashCommandPreviewExamples(
  entry: SlashDiscoveryEntry,
  guidanceExamples: readonly string[],
  usage: string,
): readonly string[] {
  const explicit = entry.examples !== undefined && entry.examples.length > 0
    ? entry.examples
    : guidanceExamples;
  return uniqueStrings(explicit.length > 0 ? explicit : [usage]);
}

function uniqueBadges(badges: readonly SlashCommandPreviewBadge[]): readonly SlashCommandPreviewBadge[] {
  const seen = new Set<string>();
  return badges.filter((badge) => {
    if (seen.has(badge.label)) {
      return false;
    }
    seen.add(badge.label);
    return true;
  });
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

function summarizeUsageToken(token: string): { readonly required: boolean; readonly label: string } | undefined {
  const trimmed = token.trim();
  if (trimmed.length === 0 || trimmed.startsWith("/")) {
    return undefined;
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const label = normalizeUsageArgumentLabel(trimmed.slice(1, -1));
    return label.length > 0 ? { required: false, label } : undefined;
  }
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    const label = normalizeUsageArgumentLabel(trimmed.slice(1, -1));
    return label.length > 0 ? { required: true, label } : undefined;
  }
  const label = normalizeUsageArgumentLabel(trimmed);
  return label.length > 0 ? { required: true, label } : undefined;
}

function normalizeUsageArgumentLabel(value: string): string {
  return value
    .replace(/<([^>]+)>/g, "$1")
    .replace(/[[\]]/g, "")
    .replace(/\s*\|\s*/g, "/")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeUsageForm(value: string): readonly string[] {
  const tokens: string[] = [];
  let current = "";
  let squareDepth = 0;
  let angleDepth = 0;
  for (const char of value) {
    if (char === " " && squareDepth === 0 && angleDepth === 0) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    if (char === "[") {
      squareDepth += 1;
    } else if (char === "]") {
      squareDepth = Math.max(0, squareDepth - 1);
    } else if (char === "<") {
      angleDepth += 1;
    } else if (char === ">") {
      angleDepth = Math.max(0, angleDepth - 1);
    }
    current += char;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function splitTopLevelPipes(value: string): readonly string[] {
  const parts: string[] = [];
  let current = "";
  let squareDepth = 0;
  let angleDepth = 0;
  for (const char of value) {
    if (char === "|" && squareDepth === 0 && angleDepth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    if (char === "[") {
      squareDepth += 1;
    } else if (char === "]") {
      squareDepth = Math.max(0, squareDepth - 1);
    } else if (char === "<") {
      angleDepth += 1;
    } else if (char === ">") {
      angleDepth = Math.max(0, angleDepth - 1);
    }
    current += char;
  }
  parts.push(current);
  return parts;
}
