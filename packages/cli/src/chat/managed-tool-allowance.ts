/**
 * Which calls an administrator's `tools.allow` rules (managed settings) cover.
 *
 * A rule is `toolName` or `toolName:command`, with `*` globs. The chat gate asks here only after deny, ask, plan mode and
 * the sandbox have had their say, and it keeps every other check it makes; this module only answers "does a rule cover it?".
 *
 * A command line is covered only when EVERY command in it is: the line is split by core's shell reader
 * (`splitOmegaShellCommandSegments`), so a rule for one command says nothing about the command after `&&` or inside
 * `$( )`. Managed settings are the only source: a permission profile can come from the project itself, so its own
 * `allow` list is never read here, while its `ask` and `deny` lists still withhold the allowance.
 */
import {
  createOmegaWorkerCommandApproval,
  formatOmegaShellArgv,
  splitOmegaShellCommandSegments,
} from "@omega/core";
import { matchesPolicyPattern, type ManagedToolPolicy } from "./managed-settings.js";

/** The managed rules, and the active permission profile's, which can only withhold. */
export interface ManagedAllowRules {
  readonly managed: ManagedToolPolicy | undefined;
  readonly profile: ManagedToolPolicy | undefined;
}

/** The first `tools.allow` rule that names the tool itself (`lookup_repo`, `lookup_*`), whatever its arguments. */
export function managedAllowRuleForTool(
  policy: ManagedToolPolicy | undefined,
  toolName: string,
): string | undefined {
  return policy?.allow?.find((rule) => matchesPolicyPattern(rule, toolName));
}

/**
 * The `tools.allow` rules that cover a command call, or undefined when any command in it is not covered.
 *
 * @param rules - The managed rules and the active profile's.
 * @param toolName - The command tool's name, as a rule spells it.
 * @param argv - What the sandbox will spawn: `npm ci`, or `bash -lc '<line>'` for a shell line.
 * @returns The rules, one per command, without repeats.
 */
export function managedAllowRulesForCommand(
  rules: ManagedAllowRules,
  toolName: string,
  argv: readonly string[],
): readonly string[] | undefined {
  const allow = rules.managed?.allow;
  if (allow === undefined || allow.length === 0 || !readsAsWritten(argv)) return undefined;
  const line = formatOmegaShellArgv(argv);
  // Core's own grading of the line, with every command allowed by name: what is left for it to refuse is a command above
  // moderate risk, a redirect no rule's words show, and a line too large or too deeply nested to read.
  const graded = createOmegaWorkerCommandApproval({
    command: line,
    policy: { allow: ["*"], defaultDecision: "requires_approval", autoApproveMaxRisk: "moderate" },
  });
  if (graded.decision !== "allowed") return undefined;
  const { all, leaves } = splitOmegaShellCommandSegments(line);
  const withheld = [rules.managed, rules.profile].flatMap((policy) => [
    ...(policy?.deny ?? []),
    ...(policy?.ask ?? []),
  ]);
  if (all.some((command) => withheld.some((rule) => ruleNamesCommand(rule, toolName, command))))
    return undefined;
  const covering = leaves.map((command) =>
    allow.find((rule) => allowRuleCoversCommand(rule, toolName, command)),
  );
  // A line with no command in it is covered by nothing.
  if (covering.length === 0 || covering.some((rule) => rule === undefined)) return undefined;
  return [...new Set(covering as string[])];
}

/** An allow rule names the whole tool, or this command; the command is compared with its case (`-c` is not `-C`). */
function allowRuleCoversCommand(rule: string, toolName: string, command: string): boolean {
  return (
    matchesPolicyPattern(rule, toolName) ||
    matchesPolicyPattern(rule, `${toolName}:${command}`, { matchCase: true }) ||
    matchesPolicyPattern(rule, command, { matchCase: true })
  );
}

/** An ask or deny rule names this command, in any case and whether or not the program is written with its directory. */
function ruleNamesCommand(rule: string, toolName: string, command: string): boolean {
  return [command, command.replace(/^\S*\//u, "")].some(
    (text) => matchesPolicyPattern(rule, `${toolName}:${text}`) || matchesPolicyPattern(rule, text),
  );
}

/** A variable or substitution, an escape, an assignment, or a loop that sets a variable: the words shown are not all that runs. */
const NOT_AS_WRITTEN = /[$`\\]|(?:^|[\s'";&|(){}])(?:[A-Za-z_]\w*(?:\[|\+?=)|(?:for|select)\s)/u;
const QUOTED = /'[^']*'|"[^"]*"/gu;

/**
 * Whether a rule can be compared with the words of the call as they are shown. Rules are compared with words joined by
 * spaces, so one quoted word that holds a space is not comparable either, and input read by the line (`<`) shows in no word.
 */
function readsAsWritten(argv: readonly string[]): boolean {
  if (argv.some((word) => NOT_AS_WRITTEN.test(word))) return false;
  const shellLine = argv.length === 3 && argv[1] === "-lc" ? argv[2] : undefined;
  if (shellLine === undefined) return !argv.some((word) => /\s/u.test(word));
  return (
    !shellLine.replace(QUOTED, "").includes("<") &&
    !(shellLine.match(QUOTED) ?? []).some((quoted) => /\s/u.test(quoted))
  );
}
