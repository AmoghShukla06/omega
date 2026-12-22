/**
 * `omega <family> <subcommand> --help` ANSWERED ONCE, BEFORE ANY HANDLER RUNS (SURF-01).
 *
 * `--help` used to be honoured per handler. A sub-command that did not look for it ran: `omega
 * workflow approve --help` tried to approve, `omega memory delete --help` tried to delete, `omega
 * memory snapshot create --help` wrote a snapshot. This module reads the usage lines of the
 * complete reference, finds the longest command path the argv names, and renders that path's slice
 * so the dispatcher can print it and return without touching a handler.
 */
import { commandReferenceSection, requestsHelp } from "./cli-command-help.js";
import { FAMILY_HELP_ALIASES } from "./help-family-filter.js";

const WORD = /^[a-z][a-z0-9-]*$/u;

/**
 * Every family alias the dispatcher answers to, mapped to the word the reference documents the family under, so `omega
 * prompts version --help` is answered here as `omega prompt version --help` is, and never reaches prompt's handler (lead
 * ruling 270). help-no-write.test.ts reads every family alias out of the dispatch and fails on one missing here, or on
 * one the dispatch does not have.
 */
export const REFERENCE_NAME: Readonly<Record<string, string>> = FAMILY_HELP_ALIASES;
/**
 * Families whose own handler answers `--help` on every sub-command before it reads or runs anything, with a
 * page the one reference line would make poorer: the whole family page (F-102: `omega blueprint validate
 * --help`), or the sub-command's usage and every flag it accepts (`omega release list --help`, which
 * release-subcommand-flags.ts renders; the reference line names only some of them).
 */
export const FAMILIES_WITH_OWN_SUBCOMMAND_HELP: ReadonlySet<string> = new Set(["blueprint", "release", "deploy", "project"]);
/**
 * Sub-command paths whose own handler answers `--help` before it reads anything, with a page the one
 * reference line cannot match: `omega learn loop --help` names every flag and the exit codes, while its
 * reference line says "see omega learn loop --help for all flags"; `omega society run --help` gives each
 * route's time limit, the ranges and defaults of --max-agents and --max-seconds, and the exit codes, while its
 * reference line is the synopsis alone; `omega society form --help` gives the form's flags and exit codes, and
 * `omega society optimize --help` the family's help with optimize's flags. Exempt only when the help flag comes
 * right after the path, so `omega learn loop --dataset x --help` still gets the reference slice and never
 * reaches the handler.
 */
export const PATHS_WITH_OWN_HELP: ReadonlySet<string> = new Set([
  "learn loop", "learn loop retention", "learn loop imitate", "society run", "society form", "society optimize", "serve token"
]);
/**
 * Paths answered like PATHS_WITH_OWN_HELP, kept apart so the lines above (which docs cite) are unchanged: `omega trace
 * ship --help` prints ship's own page (trace-ship.ts TRACE_SHIP_HELP), with what it does, every default and examples,
 * where the one reference line has the synopsis alone. trace-ship.ts answers --help before it reads anything. So does
 * `omega permissions trust-directory --help` (directory-trust-command.ts TRUST_DIRECTORY_HELP): what it records, when it
 * refuses and why that is not a security boundary, each argument, the trust store, the exit codes and examples.
 */
export const MORE_PATHS_WITH_OWN_HELP: ReadonlySet<string> = new Set([
  "trace ship",
  "permissions trust-directory",
  "memory brief",
  "memory doctor",
  "memory mcp",
  "memory proxy",
  "memory evolve",
  "memory multimodal",
  "memory ingest"
]);

/**
 * Whether argv asks a path in MORE_PATHS_WITH_OWN_HELP for its help with the help flag right after the path, as
 * resolveSubcommandHelp leaves it to the handler: its page is text, so cli-main.ts promisesJsonOutput reads
 * `omega trace ship --help --json` and `omega permissions trust-directory --help --json` as text.
 */
export function asksMorePathForOwnHelp(args: readonly string[]): boolean {
  const [family = "", sub = "", flag = ""] = args;
  const name = Object.hasOwn(REFERENCE_NAME, family) ? REFERENCE_NAME[family]! : family;
  return MORE_PATHS_WITH_OWN_HELP.has(`${name} ${sub}`) && requestsHelp([flag]);
}

/** Every word-prefix of every `omega a b c ...` usage line, e.g. "memory", "memory snapshot". */
export function usagePaths(fullHelp: string): Set<string> {
  const paths = new Set<string>();
  for (const line of fullHelp.split("\n")) {
    const match = /^\s*omega\s+(.*)$/u.exec(line);
    if (match === null) {
      continue;
    }
    const words: string[] = [];
    for (const token of (match[1] ?? "").split(/\s+/u)) {
      // `omega runtime-adapter promote|accept|reject|retire <id>` documents each of the four.
      const alternatives = token.split("|");
      if (alternatives.length > 1 && alternatives.every((word) => WORD.test(word))) {
        for (const word of alternatives) paths.add([...words, word].join(" "));
        break;
      }
      if (!WORD.test(token)) {
        break;
      }
      words.push(token);
      paths.add(words.join(" "));
    }
  }
  return paths;
}

/** The command words at the front of argv, up to the first flag. */
function leadingPositionals(args: readonly string[]): string[] {
  const words: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("-")) {
      break;
    }
    words.push(arg);
  }
  return words;
}

/** argv up to a bare `--`: what follows belongs to the program being run, not to omega. */
function beforeDoubleDash(args: readonly string[]): readonly string[] {
  const index = args.indexOf("--");
  return index === -1 ? args : args.slice(0, index);
}

export interface SubcommandHelpTarget {
  /** The path the user typed, as far as it names words (`workflow approve`). */
  readonly invoked: readonly string[];
  /** The longest prefix of it that the reference documents. */
  readonly documented: readonly string[];
}

/**
 * The command path whose help this argv asks for, or undefined when the handler should run.
 *
 * A top-level command (`omega workflow --help`, `omega login --help`) keeps the help its own handler
 * renders; every deeper path is answered here.
 */
export function resolveSubcommandHelp(args: readonly string[], fullHelp: string): SubcommandHelpTarget | undefined {
  const own = beforeDoubleDash(args);
  if (!requestsHelp(own)) {
    return undefined;
  }
  const typed = leadingPositionals(own);
  if (typed.length === 0) {
    return undefined;
  }
  const invoked = typed;
  const first = typed[0] ?? "";
  const lookup = [Object.hasOwn(REFERENCE_NAME, first) ? REFERENCE_NAME[first]! : first, ...typed.slice(1)];
  const paths = usagePaths(fullHelp);
  let depth = 0;
  for (let k = invoked.length; k >= 1; k -= 1) {
    if (paths.has(lookup.slice(0, k).join(" "))) {
      depth = k;
      break;
    }
  }
  if (depth === 0) {
    return undefined;
  }
  const documented = lookup.slice(0, depth);
  // A top-level command keeps the help its own handler renders (`omega login --help` is richer than
  // its one reference line); so does an alias (`omega providers --help` prints the provider family), and `omega init <dir> --help`.
  if (invoked.length === 1 || COMMANDS_WITH_HELP_ANYWHERE.has(documented[0] ?? "") || FAMILIES_WITH_OWN_SUBCOMMAND_HELP.has(documented[0] ?? "")) {
    return undefined;
  }
  const path = documented.join(" ");
  if (((PATHS_WITH_OWN_HELP.has(path) || MORE_PATHS_WITH_OWN_HELP.has(path)) && invoked.length === depth && requestsHelp([own[depth] ?? ""])) || (MORE_PATHS_WITH_OWN_HELP.has(lookup.join(" ")) && requestsHelp([own[invoked.length] ?? ""]))) {
    return undefined;
  }
  return { invoked, documented };
}

/** The help page for one resolved path. */
export function renderSubcommandHelp(fullHelp: string, target: SubcommandHelpTarget): string {
  return renderSubcommandHelpRows(fullHelp, target).join("\n") + "\n";








}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
// Echoed argument presentation is imported below.

/**
 * Build authored rows, never split an already-composed page containing argv.
 * Sanitize EACH echoed argument before joining it with other arguments or layout.
 * The reference section alone is authored text; its newlines keep their meaning.
 * Resolution still uses the original target, so help selection is not changed.
 */
export function renderSubcommandHelpRows(fullHelp: string, target: SubcommandHelpTarget): string[] {
  const invoked = workflowApprovalDisplayText(target.invoked.map(workflowApprovalDisplayText).join(" "));
  const documented = workflowApprovalDisplayText(target.documented.map(workflowApprovalDisplayText).join(" "));
  const section = commandReferenceSection(fullHelp, target.documented.join(" ")) ?? fullHelp;
  const note = target.documented.length < target.invoked.length
    ? [`No separate usage line documents "${invoked}"; showing "${documented}".`, ""] : [];
  const family = target.documented[0];
  const studio = (family === "datasets" || family === "experiment" || family === "evaluators") && target.documented.length >= 2 && section.includes("[--server <url> --token-file <path>]")
    ? [studioConnectionHelp(family)] : [];
  // A page whose reference line is usage alone can lead with what the command does and end with an example (walk 2: `runs stats --help`).
  const stats = target.documented.join(" ") === "runs stats";
  const lead = stats ? [RUNS_STATS_HELP_LEAD, ""] : [], example = stats ? ["", RUNS_STATS_HELP_EXAMPLE] : [];
  return [`omega ${invoked}`, "", ...lead, ...note, ...section.split("\n"), ...studio, ...example, "", "Every public command: omega help --all"];
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { workflowApprovalDisplayText } from "./workflow-approval-display.js";
import { studioConnectionHelp } from "./studio-connection-help.js";
import { RUNS_STATS_HELP_EXAMPLE, RUNS_STATS_HELP_LEAD } from "./runs-stats.js";

/**
 * Top-level commands whose own handler answers `--help` or `-h` anywhere in argv, before it reads a value or writes
 * a file, so `omega init newdir --help` prints init's own page as `omega init -h` does (init-command.ts
 * initCommand checks the flag first). init has no sub-commands, so every path under it is exempt, including `omega init
 * my-agent --help`, which the reference's example line `omega init my-agent ...` makes a depth-2 path. Every other
 * top-level command with a positional (`omega serve start --help`) gets its reference slice, since its handler can read
 * that positional first. Kept at the end so the line numbers above, which the docs cite, stay put.
 */
export const COMMANDS_WITH_HELP_ANYWHERE: ReadonlySet<string> = new Set(["init"]);
