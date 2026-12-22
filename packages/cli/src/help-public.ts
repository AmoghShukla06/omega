/**
 * THE COMMAND REFERENCE (`omega help --all`) AND THE LINE LIMIT EVERY HELP PAGE KEEPS.
 *
 * `fullHelpText()` in cli-main.ts is the complete reference: every family main() dispatches, with every
 * flag on one line. It stays the source that `omega <command> --help` slices.
 *
 * `omega help --all` prints all of it, built here (`omega help --internal` is an accepted alias of the same
 * text, not a separate view):
 *   - every family named in {@link PUBLIC_HELP_GROUPS}, grouped under headings, with every subcommand;
 *   - a usage line longer than {@link HELP_LINE_LIMIT} is cut to its synopsis: the command words and
 *     required arguments, then `[options]`; `omega <command> --help` still lists every option.
 *
 * A family that main() dispatches must be named in PUBLIC_HELP_GROUPS: nothing is left out of the reference.
 *
 * {@link wrapHelpText} folds any help text to the line limit. It is applied to the output of every help
 * request (see `runMain` in cli-main.ts), so per-command help keeps every option without a line a
 * terminal cannot show.
 */

import { hiddenOptionFilter } from "./help-option-sources.js";
import { HOSTED_HELP_TITLE, hostedDeployLine } from "./hosted-help.js";

/** No help line printed to a user is longer than this. */
export const HELP_LINE_LIMIT = 160;

/** A family in the reference: every usage line of it, or (kept for callers that still narrow one) only the named subcommands. */
export interface PublicHelpFamily {
  readonly family: string;
  /** Subcommand words to show. Omitted: every line of the family is public. */
  readonly subcommands?: readonly string[];
  /**
   * `<family> --help` prose about options the page leaves out: a line matching one of these, and the
   * indented lines that continue it, is left out.
   */
  readonly hiddenProse?: readonly RegExp[];
  /** Only the usage lines this accepts (and their detail lines) are shown. Omitted: every line. */
  readonly lines?: (usage: string) => boolean;
}

export interface PublicHelpGroup {
  readonly title: string;
  /** Printed under the heading, before the group's commands. */
  readonly note?: readonly string[];
  readonly families: readonly PublicHelpFamily[];
}

const every = (family: string): PublicHelpFamily => ({ family });
// No family drops prose any more: the workflow line about --ship-cockpit-route-dispatch-plan is shown, since
// `omega release report --out` writes the plan it reads (help-family-filter.test.ts checks no entry sets hiddenProse).

/**
 * Every command family, in the order `omega help --all` prints it. A family main() dispatches must be
 * named here (help-no-write.test.ts checks it), and every one is `every()`, so each subcommand is listed.
 * help-option-sources.ts would hide an option whose input nothing listed writes; its registry has no
 * such entry now (help-family-filter.test.ts checks it), so every option that runs is on a page. An
 * input no command writes is listed with a line that says the reader writes it. `omega help --internal`
 * is an alias of `--all` and prints the same text.
 */
export const PUBLIC_HELP_GROUPS: readonly PublicHelpGroup[] = [
  {
    title: "Getting started",
    families: [every("setup"), every("login"), every("logout"), every("theme"), every("features"), every("config"), every("migrate"), every("profiles"), every("auth"), every("provider"), every("chat"), every("sessions"), every("receipt"), every("doctor"), every("telemetry"), every("update"), every("completions")]
  },
  {
    title: "Build and run agents",
    families: [
      every("init"),
      every("project"),
      every("export"),
      every("evaluators"),
      every("datasets"),
      every("sandbox"),
      every("run"),
      every("validate"),
      every("contract"),
      every("agents"),
      every("prompt"),
      every("context"),
      every("skill"),
      every("capability-packs"),
      every("blueprint"),
      every("experiment"),
      every("first-run"),
      every("prototype")
    ]
  },
  {
    title: "Studio, serving and deployment",
    families: [
      every("dev"),
      every("serve"),
      { family: "deploy", lines: (usage) => !hostedDeployLine(usage) },
      every("web"),
      every("gateway"),
      every("channels"), // Generate Slack and Teams installation manifests for deployed agents.
      every("framework"),
      every("deployment"),
      every("schema"),
      every("fleet"),
      every("speech-provider"),
      every("portable")
    ]
  },
  {
    title: "Workflows, subagents and runs",
    families: [
      every("workflow"),
      every("subagent"),
      every("society"),
      every("runs"),
      every("threads"),
      every("crons"),
      every("assistants"),
      every("team"),
      every("prices"),
      every("store"),
      every("interrupts"),
      every("approvals"),
      every("worker"),
      every("durable-task"),
      every("agent-mailbox"),
      every("delegated-work"),
      every("code-worker"),
      every("worker-runtime"),
      every("workers"),
      every("orchestrate"),
      every("living-agents")
    ]
  },
  { title: "Memory", families: [every("memory")] },
  {
    title: "Evaluate, release and improve",
    families: [
      every("eval"),
      every("simulate"),
      every("optimize"),
      every("trace"),
      every("audit"),
      every("learning"),
      every("release"),
      every("model"),
      every("models"),
      every("proof"),
      every("attribute"),
      every("bench"),
      every("gaia"),
      every("learn"),
      every("evolve")
    ]
  },
  {
    title: "Tools and integrations",
    families: [every("mcp"), every("plugins"), every("hooks"), every("ide"), every("acp"), every("hub"), every("a2a"), every("permissions"),
      every("runtime-adapter")]
  },
  {
    title: HOSTED_HELP_TITLE,
    note: [
      "These need a Future AGI account or a hosted service (Gateway, Omega server, control plane, harness-OS daemon) that",
      "this open-source release does not include. omega fleet's console and workspace modes need one too; its studio mode",
      "works with omega serve."
    ],
    families: [
      ...["whoami", "credits", "subscribe", "account", "os", "personal", "realtime", "runtime-session"].map(every),
      { family: "deploy", lines: hostedDeployLine }
    ]
  }
];

const USAGE = /^\s*omega\s+(\S.*)$/u;
const WORD = /^[a-z][a-z0-9-]*$/u;

/** Every family name PUBLIC_HELP_GROUPS shows. */
export function publicHelpFamilies(): string[] {
  return [...new Set(PUBLIC_HELP_GROUPS.flatMap((group) => group.families.map((entry) => entry.family)))];
}

/**
 * The family and subcommand words of a usage line: `omega release create ...` → release, [create]. An unbracketed
 * pipe run in the subcommand position is several subcommands sharing a line (`omega runtime-adapter
 * promote|accept|reject|retire <id>` → all four, as family-help-coverage.ts reads it); `subcommand` is the first.
 */
export function usageWords(line: string): { family: string; subcommand: string | undefined; subcommands: readonly string[] } | undefined {
  const match = USAGE.exec(line);
  if (match === null) {
    return undefined;
  }
  const [family, second] = (match[1] ?? "").split(/\s+/u);
  if (family === undefined || !WORD.test(family)) {
    return undefined;
  }
  const parts = second?.split("|") ?? [];
  const subcommands = parts.length > 0 && parts.every((part) => WORD.test(part)) ? parts : [];
  return { family, subcommand: subcommands[0], subcommands };
}

/**
 * True when `entry` shows this usage line. A line with no subcommand word belongs to every entry of its family; a line
 * that names several shows only when every one is public, so a public page never lists an internal subcommand.
 */
export function entryShows(entry: PublicHelpFamily, subcommand: string | readonly string[] | undefined): boolean {
  const named = typeof subcommand === "string" ? [subcommand] : subcommand ?? [];
  return entry.subcommands === undefined || named.every((word) => entry.subcommands!.includes(word));
}

/**
 * Split a usage tail into top-level segments: bare words, and bracketed, parenthesised, angled or quoted
 * groups kept whole, so `[--policy development|release]` is one segment.
 */
export function usageSegments(text: string): string[] {
  const segments: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | undefined;
  for (const char of text) {
    if (quote !== undefined) {
      current += char;
      if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "[" || char === "(" || char === "<" || char === "{") {
      depth += 1;
    } else if ((char === "]" || char === ")" || char === ">" || char === "}") && depth > 0) {
      depth -= 1;
    }
    if (/\s/u.test(char) && depth === 0) {
      if (current.length > 0) {
        segments.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

/**
 * The synopsis of an over-long usage line: its indent, `omega`, the command words and the required
 * arguments, then `[options]` in place of every optional `[...]` group.
 */
export function usageSynopsis(line: string): string {
  const indent = /^\s*/u.exec(line)?.[0] ?? "";
  const kept = usageSegments(line.trim()).filter((segment) => !segment.startsWith("["));
  return `${indent}${kept.join(" ")} [options]`;
}

/**
 * Break one line into pieces no longer than `limit`; continuation pieces are indented four more spaces. The gap
 * of two or more spaces between a usage line's command and its description stays two spaces when both land on
 * the same piece, so the description never runs into the last option. An option row (`  --flag <v>   what it
 * does`) keeps its own gap, and its continuation pieces start at its description column.
 */
export function wrapHelpLine(line: string, limit = HELP_LINE_LIMIT): string[] {
  const expanded = line.replace(/\t/gu, "  ");
  if (expanded.length <= limit) {
    return [line];
  }
  const indent = /^\s*/u.exec(expanded)?.[0] ?? "";
  const body = expanded.trim();
  const isUsage = USAGE.test(expanded);
  const isRow = !isUsage && /^-{1,2}[A-Za-z0-9]/u.test(body);
  const gap = isUsage || isRow ? /\s{2,}/u.exec(body) : null;
  // An option row continues under its description, unless that column leaves too little room.
  const column = isRow && gap !== null ? indent.length + gap.index + gap[0].length : undefined;
  const continuation = column !== undefined && column <= limit - 40 ? " ".repeat(column) : `${indent}    `;
  // A single token wider than this is cut at its own separators (the width a usage continuation leaves).
  const width = limit - indent.length - 4;
  const usage = gap === null ? body : body.slice(0, gap.index);
  const description = gap === null ? [] : body.slice(gap.index + gap[0].length).split(/\s+/u);
  const head = isUsage ? usageSegments(usage) : usage.split(/\s+/u);
  const firstSep = isRow && gap !== null ? gap[0] : "  ";
  // Each word with the separator that goes before it on a shared piece.
  const words = [...head.map((text) => ({ text, sep: " " })), ...description.map((text, index) => ({ text, sep: index === 0 ? firstSep : " " }))].flatMap(
    (word) => (word.text.length > width ? splitLongWord(word.text, width).map((text, index) => ({ text, sep: index === 0 ? word.sep : " " })) : [word])
  );
  const joined = (row: readonly { text: string; sep: string }[]): string => row.map((word, index) => (index === 0 ? "" : word.sep) + word.text).join("");
  const lines: { text: string; sep: string }[][] = [[]];
  const lengthOf = (row: readonly { text: string; sep: string }[], index: number): number => (index === 0 ? indent : continuation).length + joined(row).length;
  for (const word of words) {
    const row = lines[lines.length - 1] ?? [];
    if (row.length === 0 || lengthOf([...row, word], lines.length - 1) <= limit) {
      row.push(word);
      continue;
    }
    // A continuation must not start with the word `omega`: the reference slicers read such a line as a new
    // command. Carry the word before it down too.
    const carried = word.text === "omega" && row.length > 1 ? [row.pop()!, word] : [word];
    lines.push(carried);
  }
  return lines.map((row, index) => `${index === 0 ? indent : continuation}${joined(row)}`);
}

/** A single token wider than a line (a long `a|b|c` choice list) is cut at its own separators. */
function splitLongWord(word: string, width: number): string[] {
  const parts = word.split(/(?<=[|,])/u);
  const pieces: string[] = [];
  let current = "";
  for (const part of parts) {
    if (current.length > 0 && current.length + part.length > width) {
      pieces.push(current);
      current = part;
    } else {
      current += part;
    }
  }
  if (current.length > 0) {
    pieces.push(current);
  }
  return pieces.flatMap((piece) => (piece.length > width ? piece.match(new RegExp(`.{1,${width}}`, "gu")) ?? [piece] : [piece]));
}

/** Fold every line of a help text to the line limit. */
export function wrapHelpText(text: string, limit = HELP_LINE_LIMIT): string {
  return text
    .split("\n")
    .flatMap((line) => wrapHelpLine(line, limit))
    .join("\n");
}

/** The usage lines (and their indented detail lines) of one public family, in the complete reference's order. */
function familyLines(complete: readonly string[], entry: PublicHelpFamily): string[] {
  const picked: string[] = [];
  let keepDetails = false;
  for (const raw of complete) {
    const line = raw.replace(/^\t+/u, "");
    const words = usageWords(line);
    if (words !== undefined) {
      keepDetails = words.family === entry.family && entryShows(entry, words.subcommands) && (entry.lines?.(line) ?? true);
      if (keepDetails) {
        picked.push(line.replace(/^\s*/u, "  "));
      }
      continue;
    }
    if (keepDetails && /^\s{4,}\S/u.test(line)) {
      picked.push(line);
      continue;
    }
    keepDetails = false;
  }
  return withoutRepeats(picked);
}

/** Drop a line that repeats, or is a bare prefix of, a line already kept (`omega setup` under `omega setup  guided ...`). */
function withoutRepeats(lines: readonly string[]): string[] {
  const kept: string[] = [];
  for (const line of lines) {
    const text = line.trim();
    const isDetail = /^\s{4,}\S/u.test(line);
    if (!isDetail && kept.some((other) => other.trim() === text || other.trim().startsWith(`${text} `))) {
      continue;
    }
    const longer = kept.findIndex((other) => !/^\s{4,}\S/u.test(other) && text.startsWith(`${other.trim()} `));
    if (!isDetail && longer !== -1) {
      kept[longer] = line;
      continue;
    }
    kept.push(line);
  }
  return kept;
}

/** One printed line: a usage line over the limit becomes its synopsis; any other line is folded. */
function publicLine(line: string): string[] {
  if (line.replace(/\t/gu, "  ").length <= HELP_LINE_LIMIT) {
    return [line];
  }
  if (USAGE.test(line) && !/\S\s{2,}\S/u.test(line.trim())) {
    return wrapHelpLine(usageSynopsis(line));
  }
  return wrapHelpLine(line);
}

/** `omega help --all`: the command reference, built from the complete one. */
export function renderPublicHelp(complete: string): string {
  const lines = complete.split("\n");
  const out = [
    "omega: the command reference",
    "",
    "Run an agent with omega run or omega chat. Serve a Studio project with omega serve, and ship it to",
    "local Docker or a control plane with omega deploy. Print this build's version with omega --version (or -v).",
    ""
  ];
  for (const group of PUBLIC_HELP_GROUPS) {
    // Each family's lines without the options whose input no public command writes (help-option-sources.ts).
    const shown = (entry: PublicHelpFamily): string[] =>
      hiddenOptionFilter(() => entry.family, PUBLIC_HELP_GROUPS)(familyLines(lines, entry).join("\n")).split("\n").filter((line) => line !== "");
    const body = group.families.flatMap(shown).flatMap(publicLine);
    if (body.length === 0) {
      continue;
    }
    out.push(`${group.title}:`, ...(group.note ?? []).map((line) => `  ${line}`), ...body, "");
  }
  out.push(
    "A line that ends in [options] has more options. omega <command> --help lists every option of one command.",
    ""
  );
  return out.join("\n");
}

/** Damerau (optimal string alignment) distance: an adjacent transposition costs 1, as a typo does. */
function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, rows[i - 2]![j - 2]! + 1);
      rows[i]![j] = value;
    }
  }
  return rows[a.length]![b.length]!;
}

/**
 * What to add to "Unknown command: <word>": the nearest public command when one is a plausible typo (an edit
 * distance of 2 or less, 1 for words of four letters or fewer), and where the commands are listed.
 */
export function unknownCommandHint(word: string): string {
  const typed = word.trim().toLowerCase();
  const list = "Run omega --help for the common commands, or omega help --all for every command.";
  if (typed === "studio") return `Did you mean omega dev? ${list}`;
  const limit = typed.length <= 4 ? 1 : 2;
  let best: { readonly family: string; readonly distance: number } | undefined;
  for (const family of publicHelpFamilies()) {
    const distance = editDistance(typed, family);
    if (distance <= limit && (best === undefined || distance < best.distance)) best = { family, distance };
  }
  return best === undefined ? list : `Did you mean omega ${best.family}? ${list}`;
}
