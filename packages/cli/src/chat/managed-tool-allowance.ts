/**
 * Which calls an administrator's `tools.allow` rules (managed settings) cover.
 *
 * A rule is `toolName` or `toolName:command`, with `*` globs. The chat gate asks here only after deny, ask, plan mode and
 * the sandbox have had their say, and it keeps every other check it makes; this module only answers "does a rule cover it?".
 *
 * A command line is covered only when EVERY command in it is: the line is split by core's shell reader
 * (`splitOmegaShellCommandSegments`), so a rule for one command says nothing about the command after `&&` or inside
 * `$( )`. It is not covered when an `ask` or `deny` rule names a command anywhere in it, also as an argument of another
 * program, or when a word of it leads out of the workspace. Managed settings are the only source: a permission profile can
 * come from the project itself, so its own `allow` list is never read here, while its `ask` and `deny` lists still
 * withhold the allowance.
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  createOmegaWorkerCommandApproval,
  formatOmegaShellArgv,
  RUN_INJECTION_ESCALATION_PREFIX,
  splitOmegaShellCommandSegments,
  type ToolApprovalRequest,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { matchesPolicyPattern, type ManagedToolPolicy } from "./managed-settings.js";
import type { ChatPermissionMode } from "./operator-state.js";

/** The managed rules, and the active permission profile's, which can only withhold. */
export interface ManagedAllowRules {
  readonly managed: ManagedToolPolicy | undefined;
  readonly profile: ManagedToolPolicy | undefined;
}

/** One command call, as the sandbox will run it. */
export interface ManagedAllowCommand {
  /** The command tool's name, as a rule spells it. */
  readonly toolName: string;
  /** What the sandbox will spawn: `npm ci`, or `bash -lc '<line>'` for a shell line. */
  readonly argv: readonly string[];
  /** Whether Omega's own shell reads the call as a line. A call that names a shell itself is not one. */
  readonly shellLine: boolean;
  /** The workspace folder; with none, no path can be placed and nothing is covered. */
  readonly workspace: string | undefined;
  /** The folder the command starts in, when it is not the workspace folder. */
  readonly cwd?: string | undefined;
}

/**
 * The rules that apply to this call, or undefined when none may: in plan mode, and once the run has read a tool result
 * flagged for prompt injection. The runtime puts that reason after the tool's own, so it is looked for anywhere in it.
 */
export function managedAllowRulesInForce(
  mode: ChatPermissionMode,
  request: Pick<ToolApprovalRequest, "reason">,
  managed: ManagedToolPolicy | undefined,
  profile: ManagedToolPolicy | undefined,
): ManagedAllowRules | undefined {
  if (mode === "plan" || String(request.reason).includes(RUN_INJECTION_ESCALATION_PREFIX))
    return undefined;
  return { managed, profile };
}

/**
 * The first `tools.allow` rule that names the tool itself (`lookup_repo`, `lookup_*`), whatever its arguments. A tool whose
 * own policy is to ask on every call has none: its declared risk is not why it asks.
 */
export function managedAllowRuleForTool(
  policy: ManagedToolPolicy | undefined,
  request: Pick<ToolApprovalRequest, "toolName" | "annotations">,
): string | undefined {
  const askPolicy = ownField(ownField(request, "annotations") ?? {}, "approval");
  const askMode = ownField(askPolicy ?? {}, "mode");
  if (askMode !== undefined && askMode !== "on-risk") return undefined;
  return policy?.allow?.find((rule) => matchesPolicyPattern(rule, String(request.toolName)));
}

/** The longest line a rule can cover: each check below reads the line again from many places in it. */
const MAX_COVERED_CHARACTERS = 2_000;

/**
 * The `tools.allow` rules that cover a command call, or undefined when any command in it is not covered.
 *
 * @param rules - The managed rules and the active profile's.
 * @param call - The command call.
 * @returns The rules, one per command, without repeats.
 */
export function managedAllowRulesForCommand(
  rules: ManagedAllowRules,
  call: ManagedAllowCommand,
): readonly string[] | undefined {
  const allow = rules.managed?.allow;
  if (allow === undefined || allow.length === 0 || !readsAsWritten(call)) return undefined;
  const line = formatOmegaShellArgv(call.argv);
  if (line.length > MAX_COVERED_CHARACTERS) return undefined;
  // Core's own grading of the line, with every command allowed by name: what is left for it to refuse is a command above
  // moderate risk, a redirect no rule's words show, and a line too deeply nested to read.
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
  if (
    all.some((command) => withheld.some((rule) => ruleNamesCommand(rule, call.toolName, command)))
  )
    return undefined;
  // The shell Omega itself starts is no word of the call, so a shell line is read on its own.
  const written = call.shellLine ? splitOmegaShellCommandSegments(call.argv.at(-1) ?? "").all : all;
  if (leadsOutside(written, call)) return undefined;
  const covering = leaves.map((command) =>
    allow.find((rule) => allowRuleCoversCommand(rule, call.toolName, command)),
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

/**
 * Whether an ask or deny rule names a command anywhere in this one, in any case. Many programs start another from their
 * arguments and no list of them is complete, so the rule is compared with the text from every place a program could begin.
 * It is read widely, because the worst outcome is a card: the rule's words may have options between them, and a rule
 * without `*` also names the command with arguments after it.
 */
function ruleNamesCommand(rule: string, toolName: string, command: string): boolean {
  // A rule whose own text is nowhere in the call matches at no start, and most rules stop here.
  const shown = `${toolName}:${command}`.toLowerCase();
  if (
    !rule
      .toLowerCase()
      .split(/[*:\s]+/u)
      .every((text) => shown.includes(text))
  )
    return false;
  const wide = rule.trim().replace(/\s+/gu, "* ");
  return commandStarts(command).some((text) =>
    [rule, wide, `${wide} *`].some(
      (pattern) =>
        matchesPolicyPattern(pattern, `${toolName}:${text}`) || matchesPolicyPattern(pattern, text),
    ),
  );
}

/**
 * The text of a command from each place a program name could begin: every word, after any mark inside a word (`/usr/bin/x`,
 * `--exec=x`), and inside a short option (`-ex`). Read a second time with shell marks as spaces and without `.exe`.
 */
function commandStarts(command: string): string[] {
  const starts: string[] = [];
  const plain = command
    .replace(/[(){}[\],;|&<>'"]+/gu, " ")
    .replace(/\.(?:exe|cmd|bat|com)(?=\s|$)/giu, "");
  for (const text of new Set([command, plain])) {
    let word = 0;
    for (let at = 0; at < text.length; at += 1) {
      if (/\s/u.test(text[at]!)) {
        word = at + 1;
        continue;
      }
      const inShortOption = at >= word + 2 && /^-[A-Za-z]/u.test(text.slice(word, word + 2));
      if (at === word || inShortOption || !/[\w.-]/u.test(text[at - 1]!))
        starts.push(text.slice(at));
    }
  }
  return starts;
}

/** A variable or substitution, an escape, an assignment, or a loop that sets a variable: the words shown are not all that runs. */
const NOT_AS_WRITTEN = /[$`\\]|(?:^|[\s'";&|(){}])(?:[A-Za-z_]\w*(?:\[|\+?=)|(?:for|select)\s)/u;
/** What a shell rewrites when it is not quoted: a glob, a brace list, a home folder, and zsh's `=name`; `<` reads input. */
const REWRITTEN_UNQUOTED = /[<*?[\]{}]|(?:^|\s)[=~]|[=:]~/u;
const QUOTED = /'[^']*'|"[^"]*"/gu;

/**
 * Whether a rule can be compared with the words of the call as they are shown. Rules are compared with words joined by
 * spaces, so one quoted word that holds a space is not comparable either, and input read by the line (`<`) shows in no word.
 */
function readsAsWritten(call: ManagedAllowCommand): boolean {
  if (call.argv.some((word) => NOT_AS_WRITTEN.test(word))) return false;
  const shellLine = call.shellLine ? call.argv.at(-1) : undefined;
  if (shellLine === undefined) return !call.argv.some((word) => /\s/u.test(word));
  return (
    !REWRITTEN_UNQUOTED.test(shellLine.replace(QUOTED, "_")) &&
    !(shellLine.match(QUOTED) ?? []).some((quoted) => /\s/u.test(quoted))
  );
}

/** An address on another machine. Its own slashes and marks name nothing on this one. */
const REMOTE_ADDRESS = /\b(?:https?|ssh|git|ftps?):\/\/[^/,\s][^,\s]*/giu;
/** How many folders a call may name (each could be where it starts, as in `git -C sub`), and how many paths, before it is asked about. */
const MAX_START_FOLDERS = 8;
const MAX_PATHS_IN_CALL = 200;
const OUTPUT_DEVICES: ReadonlySet<string> = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

/**
 * Whether a word of the call leads out of the workspace, or might: the program, an argument, or a path written inside a word
 * (`name@file:x`, `--dir=x`, `-Cx`). `..`, a home folder and an encoded character always count, and an address that is
 * not remote is read as the path it holds. Every other path is followed through its links, from the start folder and from each folder the call names.
 */
function leadsOutside(commands: readonly string[], call: ManagedAllowCommand): boolean {
  if (call.workspace === undefined) return true;
  let root: string;
  try {
    root = realpathSync(call.workspace);
  } catch {
    return true;
  }
  const paths = new Set<string>();
  for (const word of new Set(commands.flatMap((command) => command.split(/\s+/u)))) {
    if (/(?:^|[^.])\.\.(?:[^.]|$)/u.test(word) || /(?:^|[=:])~/u.test(word)) return true;
    const local = word.replace(REMOTE_ADDRESS, "");
    if (local.includes("%")) return true;
    for (const candidate of pathsInWord(local)) paths.add(candidate);
  }
  for (const device of OUTPUT_DEVICES) paths.delete(device);
  if (paths.size > MAX_PATHS_IN_CALL) return true;
  const start = path.resolve(root, call.cwd ?? ".");
  const folders = [...paths].map((name) => path.resolve(start, name)).filter(isFolder);
  if (folders.length > MAX_START_FOLDERS) return true;
  return [start, ...folders].some((from) =>
    [...paths].some((name) => endsOutside(root, path.resolve(from, name))),
  );
}

/** The word, and each part of it that could be a path of its own: after a mark, between two marks, and after a short option. */
function pathsInWord(word: string): string[] {
  const parts = [word, ...word.split(/[^\p{L}\p{N}_./-]+/u)];
  for (const mark of word.matchAll(/[^\p{L}\p{N}_./-]/gu)) parts.push(word.slice(mark.index + 1));
  const shortOption = /^-[A-Za-z0-9]+/u.exec(word)?.[0].length ?? 0;
  for (let at = 2; at <= shortOption; at += 1) parts.push(word.slice(at));
  return parts.filter((part) => part !== "");
}

function isFolder(target: string): boolean {
  try {
    return lstatSync(realpathSync(target)).isDirectory();
  } catch {
    return false;
  }
}

/** Whether the target, or for one that does not exist yet its nearest folder that does, is outside `root` once links are followed. */
function endsOutside(root: string, target: string): boolean {
  let nearest = path.parse(target).root;
  for (const name of target.slice(nearest.length).split(path.sep)) {
    const next = path.join(nearest, name);
    if (isBrokenLink(next)) return true;
    if (!existsSync(next)) break;
    nearest = next;
  }
  const inside = path.relative(root, realpathSync(nearest));
  return inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
}

/** A link whose target is missing: a program that writes to it creates the target, wherever that is. */
function isBrokenLink(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink() && !existsSync(target);
  } catch {
    return false;
  }
}
