/**
 * The `--help` filters for every family, applied by the bin (`runMain` in cli-main.ts) on the way to the terminal.
 * Every subcommand of every family is listed ({@link PUBLIC_HELP_GROUPS}); a page would lose an option whose input
 * nothing can feed (help-option-sources.ts), and the registry has none. `omega help --internal` is an alias of
 * `--all`, and `--internal` added to a help request changes nothing.
 * A page is filtered by the canonical family and subcommand name, never by the word typed.
 */
import { hiddenOptionFilter } from "./help-option-sources.js";
import { entryShows, PUBLIC_HELP_GROUPS, usageWords, type PublicHelpFamily } from "./help-public.js";
import { releaseSubcommandName } from "./release-subcommand-name.js";

/**
 * The other names main()'s dispatch answers to for a family, mapped to the name {@link PUBLIC_HELP_GROUPS} uses.
 */
export const FAMILY_HELP_ALIASES: Readonly<Record<string, string>> = {
  prompts: "prompt", contexts: "context", releases: "release", deployments: "deployment", frameworks: "framework",
  traces: "trace", proofs: "proof", "runtime-adapters": "runtime-adapter", skills: "skill", upgrade: "update", providers: "provider",
  connect: "setup", onboarding: "setup", onboard: "setup", "web-chat": "web", gui: "web", skillpacks: "capability-packs", plugin: "plugins",
  "durable-tasks": "durable-task", completion: "completions", receipts: "receipt",
  prototypes: "prototype", firstrun: "first-run", "speech-providers": "speech-provider", speech: "speech-provider", pcl: "portable",
  "runtime-sessions": "runtime-session", "worker-runtimes": "worker-runtime", "worker-engine": "worker-runtime", codeworker: "code-worker",
  coder: "code-worker", orchestration: "orchestrate", mailbox: "agent-mailbox", mailboxes: "agent-mailbox", "agent-bus": "agent-mailbox",
  delegated: "delegated-work", experiments: "experiment", feature: "features", studio: "dev"
};

/**
 * The subcommand aliases of a family whose pages are filtered by subcommand. Every subcommand is listed now, so none
 * is: help-family-filter-aliases.test.ts reads every alias out of the dispatch and fails on an entry that is wrong.
 */
export const SUBCOMMAND_HELP_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {};

/** The family and subcommand names the help groups use for the words typed: an alias becomes its canonical name. */
export function canonicalHelpNames(family: string, subcommand?: string): { readonly family: string; readonly subcommand: string | undefined } {
  const canonical = Object.hasOwn(FAMILY_HELP_ALIASES, family) ? FAMILY_HELP_ALIASES[family]! : family;
  if (subcommand === undefined) return { family: canonical, subcommand };
  const aliases = Object.hasOwn(SUBCOMMAND_HELP_ALIASES, canonical) ? SUBCOMMAND_HELP_ALIASES[canonical]! : {};
  const named = canonical === "release" ? releaseSubcommandName(subcommand) : Object.hasOwn(aliases, subcommand) ? aliases[subcommand] : undefined;
  return { family: canonical, subcommand: named ?? subcommand };
}

function publicEntry(family: string): PublicHelpFamily | undefined {
  return PUBLIC_HELP_GROUPS.flatMap((group) => group.families).find((candidate) => candidate.family === family);
}

/**
 * `omega <family> --help`, typed by any of its names: the options whose input no command writes are left out.
 * `undefined` for a name that is no family.
 */
export function familyHelpFilter(typed: string): ((text: string) => string) | undefined {
  const { family } = canonicalHelpNames(typed);
  if (publicEntry(family) === undefined) {
    return undefined;
  }
  const options = hiddenOptionFilter(() => family, PUBLIC_HELP_GROUPS);
  const prose = publicEntry(family)?.hiddenProse;
  if (prose === undefined) return options;
  let dropping = false;
  return (text) =>
    options(
      text
        .split("\n")
        .filter((line, index, lines) => {
          if (line === "" && index === lines.length - 1) return true;
          if (dropping && /^\s{4,}\S/u.test(line)) return false;
          dropping = prose.some((pattern) => pattern.test(line));
          return !dropping;
        })
        .join("\n")
    );
}

/**
 * `omega <family> <subcommand> --help`, typed by any of its names: an option whose input nothing can feed would be
 * left out (none is now; release create's reader-written inputs are listed with a line saying so). `undefined` for a
 * name that is no family.
 */
export function subcommandHelpFilter(typedFamily: string, typedSubcommand: string): ((text: string) => string) | undefined {
  const { family, subcommand = typedSubcommand } = canonicalHelpNames(typedFamily, typedSubcommand);
  const entry = publicEntry(family);
  if (entry === undefined || !entryShows(entry, subcommand)) {
    return undefined;
  }
  return hiddenOptionFilter(() => family, PUBLIC_HELP_GROUPS);
}

/**
 * `omega help` and `omega --help`: each usage line, and the lines under it, without the options its family hides.
 * (`omega help --all` is built filtered, in help-public.ts.)
 */
export function referenceHelpFilter(): (text: string) => string {
  let family: string | undefined;
  return hiddenOptionFilter((line) => {
    const words = usageWords(line);
    if (words !== undefined) family = publicEntry(words.family) === undefined ? undefined : words.family;
    else if (!/^\s{4,}\S/u.test(line)) family = undefined;
    return family;
  }, PUBLIC_HELP_GROUPS);
}
