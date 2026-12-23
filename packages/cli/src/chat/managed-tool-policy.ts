/**
 * Managed and permission-profile tool rules (`tools.allow` / `ask` / `deny`) evaluated against one
 * tool call. Kept apart from `managed-settings.ts` because reading a command line needs `@omega/core`,
 * and `loadManagedSettings` is on the CLI's fast help path, which must never load core.
 */
import path from "node:path";
import {
  classifyOmegaCommandRisk,
  omegaShellCommandSegments,
  shellCommandWriteTargets,
  shellRedirectWriteTargets,
  shellWriteEffectsAreKnown,
} from "@omega/core";
import { regExpTest } from "../own-fields.js";
import { matchesPolicyPattern, type ManagedToolPolicy } from "./managed-settings.js";
import {
  compileManagedPathRule,
  expandHome,
  FILE_URL_LEAD,
  fileUrlPaths,
  managedLineHit,
  managedLineOperands,
  managedMentionHit,
  managedPathHit,
  placesFrom,
  urlInput,
  type ManagedPathHit,
  type ManagedPathRule,
} from "./managed-path-rules.js";
import { policyReadReason } from "./policy-read-reason.js";
import { pathArgumentTargets, pathGlobMatches } from "./tool-argument-validators.js";

export type ManagedPolicyDecision =
  | { readonly decision: "deny"; readonly reason: string }
  | { readonly decision: "ask"; readonly reason: string }
  /**
   * `byEffect`: the rule matched only what a call does (`operation:write`, `write`, `*write*`,
   * `risk:low`, `path:…`) rather than naming the tool or a command, so the approval gate still applies
   * its command safety net before skipping a prompt.
   */
  | { readonly decision: "allow"; readonly reason: string; readonly byEffect?: true }
  | { readonly decision: "defer" };

export interface ManagedToolPolicyContext {
  /** Relative paths, and `path:` rules, resolve against this directory. Default the process cwd. */
  readonly workspaceRoot?: string;
  /** Other directories a deny or ask `path:` rule also resolves against: the session workspace of a lane or a member's copy. */
  readonly sharedRoots?: readonly string[];
  /** The directory the command runs in, relative to the workspace root or absolute. */
  readonly cwd?: string;
  /** The call's literal path arguments (`path`, `from`, `to`, …), each one path, never shell syntax. */
  readonly paths?: readonly string[];
  /** Every other one-word string the call carries: a deny reads each as a path too, an allow never. */
  readonly mentions?: readonly string[];
  /** The standard input the call gives its command. */
  readonly stdin?: string;
  readonly platform?: NodeJS.Platform;
}

/** Words that make an argument name a path one (`path`, `file_path`, `filePath`, `uris`, `targetDir`). */
const PATH_KEY_WORD =
  /^(?:paths?|pathnames?|files?|filenames?|filepaths?|dirs?|directory|directories|folders?|uris?|urls?|src|sources?|dest|destinations?|targets?|locations?|from|to)$/u;
const OTHER_URL = /^[a-z][a-z0-9+.-]*:\/\//iu;
/** A C0 control or DEL left in an argument after URL input normalisation: no path rule can read it. */
const CONTROL = /[\u0000-\u001f\u007f]/u;

/**
 * The paths a tool call's arguments name: every string, or list of strings, under a path-like key at
 * any depth (`paths: [...]`, `edits: [{ path }]`), and every key of a map under one
 * (`files: { "a.ts": "…" }`), with a `file:` URI read as its path. A URI of another scheme is not a path.
 */
export function managedPathArguments(value: unknown): string[] {
  const found: string[] = [];
  eachArgumentText(value, (text, isPath) => {
    if (isPath) found.push(...pathOfArgument(text));
  });
  return found;
}

/**
 * Every one-word string an argument carries at any depth, whatever its key (`{ input: "x/y" }`), and
 * every nested object key (`{ changes: { "x/y": "…" } }`). A `file:` URL counts whatever spaces it
 * holds (`file:///x#a b`, `file:///a b/../x`): a URL parser still reads its path. The call's own
 * parameter names are not read.
 */
export function managedArgumentMentions(value: unknown): string[] {
  const found: string[] = [];
  eachArgumentText(value, (text) => {
    const input = urlInput(text);
    if (!regExpTest(/\s/u, input) || regExpTest(CONTROL, input) || regExpTest(FILE_URL_LEAD, input))
      found.push(...pathOfArgument(input));
  });
  return found;
}

/**
 * Visit every string and every object key below the top level of a call's arguments, at any depth,
 * saying whether it names a path: a string under a path-like key, or a key of a map under one.
 */
function eachArgumentText(value: unknown, visit: (text: string, isPath: boolean) => void): void {
  const seen = new Set<object>();
  const pending: { item: unknown; pathField: boolean; top: boolean }[] = [
    { item: value, pathField: false, top: true },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { item, pathField, top } = next;
    if (typeof item === "string") visit(item, pathField);
    if (item === null || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const entry of item)
        pending.push({
          item: entry,
          pathField: pathField && typeof entry === "string",
          top: false,
        });
      continue;
    }
    for (const [key, field] of Object.entries(item)) {
      if (!top) visit(key, pathField);
      // A key that is itself a path (`"src/a.ts"`) never makes its value one.
      const pathKey =
        !regExpTest(/[./\\]/u, key) &&
        nameWords(key).some((word) => regExpTest(PATH_KEY_WORD, word));
      pending.push({ item: field, pathField: pathKey, top: false });
    }
  }
}

function pathOfArgument(text: string): string[] {
  const value = urlInput(text);
  // Fail closed: a control left after normalisation is read as a path only a deny can match.
  if (regExpTest(CONTROL, value)) return [value];
  if (regExpTest(FILE_URL_LEAD, value)) return fileUrlPaths(value);
  if (value.length === 0 || regExpTest(OTHER_URL, value)) return [];
  return [...new Set([value, value.replace(/^["']+|(?<!["'])["']+$/gu, "")])];
}

/** A name's lower-case words: `searchAndReplace`, `search_and_replace` and `search-and-replace` alike. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u);
}

type Mode = "allow" | "deny";

const PATH_TOOL = /(?:^|[_:-])(file|path|read|write|delete|edit)/i;
const READ_WORD =
  /^(?:read|get|list|search|find|query|view|show|glob|grep|ls|cat|status|describe)$/u;
/** A word that makes a tool name more than a read, wherever it sits: `search_and_replace`, `status_reset`. */
const MUTATING_WORD =
  /^(?:replace|reset|kill|merge|drop|exec|execute|run|set|apply|commit|push|move|rename|restart|stop|start|install|uninstall|approve|reject|close|cancel|clear|add|save|sync|deploy|revert|restore|invoke|call|trigger|spawn|launch|publish|modify|change|assign|archive|lock|unlock|enable|disable|grant|revoke|transfer|submit|write|edit|create|update|upsert|insert|patch|upload|send|post|put|mutate|delete|remove|destroy|truncate|purge|rm)$/u;
/** What an allow may add after the command it names: plain operands, never an option or assignment. */
const PLAIN_OPERAND = /^(?!-)(?!.*::)[\w./@:+^~,]+$/u;

const PATH_RULE = /^path:/iu;
const isPathRule = (rule: string): boolean => regExpTest(PATH_RULE, rule.trim());

/** Evaluate managed tool allow/deny/ask rules. Precedence: deny > ask > allow > defer. */
export async function evaluateManagedToolPolicy(
  policy: ManagedToolPolicy | undefined,
  toolName: string,
  commandLine?: string,
  context: ManagedToolPolicyContext = {},
): Promise<ManagedPolicyDecision> {
  if (policy === undefined) return { decision: "defer" };
  const line = commandLine?.trim() ?? "";
  const { targets, segments, scoped } = ruleCandidates(toolName, line);
  const paths = new CallPaths(toolName, line, context);
  const matchesAny = async (
    rules: readonly string[] | undefined,
  ): Promise<ManagedPathHit | undefined> => {
    const rule = rules?.find((each) => covers(each, [...scoped, ...segments], "deny"));
    return rule !== undefined ? { rule } : paths.hit(rules?.filter(isPathRule) ?? []);
  };
  const matchesAllow = async (
    rules: readonly string[] | undefined,
  ): Promise<readonly string[] | undefined> => {
    if (rules === undefined || rules.length === 0) return undefined;
    const find = async (candidates: readonly string[], whole: boolean) => {
      for (const rule of rules)
        if (
          isPathRule(rule) ? whole && (await paths.within(rule)) : covers(rule, candidates, "allow")
        )
          return rule;
      return undefined;
    };
    if (segments.length === 0) {
      const rule = await find(scoped, true);
      return rule === undefined ? undefined : [rule];
    }
    // A rule for the whole tool covers every line it runs.
    const toolRule = rules.find((rule) => matchesPolicyPattern(rule, toolName));
    if (toolRule !== undefined) return [toolRule];
    // Segments carry no redirects, so no command rule covers a line that writes through one:
    // allow `npm install` never pre-approves `npm install > src/a.ts`.
    if (shellRedirectWriteTargets(line).length > 0) return undefined;
    // Otherwise an allow must cover EVERY command on the line: `git status` never pre-approves
    // `git status && curl … | sh`. Line-wide candidates (operation, risk, paths) only describe a
    // single command.
    const single = segments.length === 1;
    const found: string[] = [];
    for (const segment of segments) {
      const rule = await find(
        [segment, `${toolName}:${segment}`, ...(single ? scoped : [])],
        single,
      );
      if (rule === undefined) return undefined;
      found.push(rule);
    }
    return found;
  };
  const because = ({ rule, unread }: ManagedPathHit): string =>
    unread === undefined
      ? `managed policy rule "${rule}".`
      : `managed policy rule "${rule}": the call has ${unread}. Name the paths it uses in full.`;
  const denied = await matchesAny(policy.deny);
  if (denied !== undefined) {
    return { decision: "deny", reason: `Tool "${toolName}" is denied by ${because(denied)}` };
  }
  const asked = await matchesAny(policy.ask);
  if (asked !== undefined) {
    return { decision: "ask", reason: `Tool "${toolName}" requires approval by ${because(asked)}` };
  }
  const allowed = await matchesAllow(policy.allow);
  if (allowed !== undefined) {
    // A rule names the call only when it matches the tool, the line or one of its commands.
    const names = [
      ...targets,
      ...segments.flatMap((segment) => [segment, `${toolName}:${segment}`]),
    ];
    const byEffect = allowed.some((rule) => !covers(rule, names, "allow"));
    return {
      decision: "allow",
      reason: `Tool "${toolName}" is pre-approved by managed policy rule "${allowed[0]}".`,
      ...(byEffect ? { byEffect: true as const } : {}),
    };
  }
  return { decision: "defer" };
}

/** What a call's name, command, operation and risk rules are compared with. */
function ruleCandidates(toolName: string, line: string) {
  const targets = line.length > 0 ? [toolName, `${toolName}:${line}`, line] : [toolName];
  const scoped = [
    ...targets,
    ...operationCandidates(toolName, line.length === 0 ? undefined : line),
    ...(line.length === 0 ? [] : [`risk:${classifyOmegaCommandRisk(line).level}`]),
  ];
  return { targets, scoped, segments: line.length === 0 ? [] : omegaShellCommandSegments(line) };
}

function covers(rule: string, candidates: readonly string[], mode: Mode): boolean {
  return (
    !isPathRule(rule) &&
    candidates.some((candidate) => matchesCommandPolicyPattern(rule.trim(), candidate, mode))
  );
}

/**
 * Why a call must reach the approval gate although its tool asks nobody: a deny or an ask covers it, or it
 * carries a command line that such a rule has to read. {@link evaluateManagedToolPolicy} decides there; this
 * answers at once, for the runtime's `approvalRequired`, and never misses a call that one stops.
 */
export function managedToolPolicyMayStop(
  policy: ManagedToolPolicy | undefined,
  toolName: string,
  commandLine?: string,
  context: ManagedToolPolicyContext = {},
): string | undefined {
  const rules = [...(policy?.deny ?? []), ...(policy?.ask ?? [])];
  if (rules.length === 0) return undefined;
  const line = commandLine?.trim() ?? "";
  if (!regExpTest(/^[\w-]{0,64}$/u, line)) return policyReadReason(toolName);
  const { scoped, segments } = ruleCandidates(toolName, line);
  const rule =
    rules.find((each) => covers(each, [...scoped, ...segments], "deny")) ??
    new CallPaths(toolName, line, context).literalHit(rules.filter(isPathRule))?.rule;
  return rule === undefined ? undefined : `Policy rule "${rule}" covers "${toolName}".`;
}

/** The paths a call names: its literal path arguments, and those of the command line it runs. */
class CallPaths {
  private readonly options: { readonly workspaceRoot: string; readonly platform?: NodeJS.Platform };
  /** The command's directory as it is spelled and, through a symlink, where it really is. */
  private readonly starts: readonly string[] | undefined;
  /** Whether the line is a file tool's one path argument rather than only a command. */
  private readonly lineIsPath: boolean;
  private operands: Promise<readonly (readonly string[] | undefined)[]> | undefined;

  constructor(
    toolName: string,
    private readonly line: string,
    private readonly context: ManagedToolPolicyContext,
  ) {
    const workspaceRoot = path.resolve(context.workspaceRoot ?? process.cwd());
    const { platform } = context;
    this.options = { workspaceRoot, ...(platform !== undefined ? { platform } : {}) };
    this.starts = pathArgumentTargets(workspaceRoot, context.cwd ?? ".");
    this.lineIsPath = line.length > 0 && regExpTest(PATH_TOOL, toolName);
  }

  /** The first deny or ask rule that covers a path the call's arguments name, without its command line. */
  literalHit(
    patterns: readonly string[],
    rules = this.compiled(patterns),
  ): ManagedPathHit | undefined {
    const mentions = this.context.mentions ?? [];
    return (
      managedPathHit(rules, [...this.named(), ...this.places(mentions)], this.options) ??
      managedMentionHit(rules, mentions, this.starts, this.options)
    );
  }

  private compiled(patterns: readonly string[]): readonly ManagedPathRule[] {
    const roots = new Set([this.options.workspaceRoot]);
    for (const root of this.context.sharedRoots ?? []) roots.add(path.resolve(root));
    return patterns.flatMap((pattern) =>
      [...roots].map((workspaceRoot) =>
        compileManagedPathRule(pattern, { ...this.options, workspaceRoot }),
      ),
    );
  }

  /** The first deny or ask rule that covers a path the call names, or that must because it is unknown. */
  async hit(patterns: readonly string[]): Promise<ManagedPathHit | undefined> {
    if (patterns.length === 0) return undefined;
    const rules = this.compiled(patterns);
    const literal = this.literalHit(patterns, rules);
    if (literal !== undefined || this.line.length === 0) return literal;
    if (this.lineIsPath && (this.context.paths ?? []).includes(this.line)) return undefined;
    const { line, starts } = this;
    const { stdin } = this.context;
    const command = { line, starts, ...(stdin !== undefined ? { stdin } : {}) };
    return managedLineHit(rules, command, this.options);
  }

  /** Whether an allow rule covers every path operand, with `*` kept inside one segment. */
  async within(pattern: string): Promise<boolean> {
    const glob = expandHome(pattern.trim().slice("path:".length).trim());
    const operands = [...this.named()];
    if (this.line.length > 0 && !this.lineIsPath) {
      this.operands ??= managedLineOperands({ line: this.line, starts: this.starts }, this.options);
      operands.push(...(await this.operands));
    }
    return (
      operands.length > 0 &&
      operands.every((at) => at?.every((place) => pathGlobMatches(glob, place, this.options)))
    );
  }

  /** What the call's own path arguments name; a file tool's line is one when it has no other. */
  private named(): (readonly string[] | undefined)[] {
    const named = this.places(this.context.paths);
    return named.length === 0 && this.lineIsPath ? this.places([this.line]) : named;
  }

  /** Where literal values resolve. A control character makes a path unknown: a deny covers it, no allow does. */
  private places(values: readonly string[] = []): (readonly string[] | undefined)[] {
    return values
      .filter((value) => value.length > 0)
      .map((value) =>
        regExpTest(CONTROL, value) ? undefined : placesFrom(this.starts, expandHome(value)),
      );
  }
}

/**
 * Deny and ask rules also cover a longer command (`git push` covers `git push --force`). An allow
 * extends only by plain operands: `git push` covers `git push origin main`, never an option such as
 * `--receive-pack=…` or `-c key=value` that can make the program run another one.
 */
function matchesCommandPolicyPattern(pattern: string, command: string, mode: Mode): boolean {
  if (matchesPolicyPattern(pattern, command)) return true;
  const normalizedPattern = pattern.trim().toLowerCase();
  const normalizedCommand = command.trim().toLowerCase();
  if (normalizedPattern.includes("*") || !normalizedCommand.startsWith(`${normalizedPattern} `))
    return false;
  return (
    mode === "deny" ||
    normalizedCommand
      .slice(normalizedPattern.length)
      .trim()
      .split(/\s+/u)
      .every((word) => PLAIN_OPERAND.test(word))
  );
}

type ManagedOperation = "read" | "write" | "delete" | "network";

function operationCandidates(toolName: string, commandLine: string | undefined): readonly string[] {
  const text = `${toolName} ${commandLine ?? ""}`.toLowerCase();
  const operations = new Set<ManagedOperation>();
  if (
    /(?:^|[_:-])(delete|remove|destroy|drop|truncate|rm)(?:$|[_:-])/i.test(toolName) ||
    /\brm\b|\bgit\s+clean\b|\btruncate\b/i.test(text)
  ) {
    operations.add("delete");
  }
  if (
    /(?:^|[_:-])(write|edit|create|update|insert|patch|upload|send|post|put|mutate)(?:$|[_:-])/i.test(
      toolName,
    ) ||
    /(?:>|>>|\b(?:cp|mv|tee|sed\s+-i|git\s+(?:commit|push)|npm\s+(?:install|i|add)|pnpm\s+(?:install|i|add))\b)/i.test(
      text,
    )
  ) {
    operations.add("write");
  }
  if (
    /(?:\b(?:curl|wget|ssh|scp)\b|\bgit\s+(?:clone|fetch|pull|push)\b|(?:^|[_:-])(browser|fetch|network|http|request)(?:$|[_:-]))/i.test(
      text,
    )
  ) {
    operations.add("network");
  }
  // Read needs positive evidence, never "nothing else matched": a read verb in a file tool's or
  // command-less tool's name, or a command line proven to write nothing (`cat`, `ls`, `grep`…).
  // `node -e …`, `make` or `git checkout` are not reads just because no pattern above names them.
  const commandRuns = commandLine !== undefined && !regExpTest(PATH_TOOL, toolName);
  if (
    operations.size === 0 &&
    (commandRuns ? provablyReadOnly(commandLine) : namesOnlyARead(toolName))
  ) {
    operations.add("read");
  }
  return [...operations].flatMap((operation) => [`operation:${operation}`, operation]);
}

function namesOnlyARead(toolName: string): boolean {
  const words = nameWords(toolName);
  return (
    words.some((word) => regExpTest(READ_WORD, word)) &&
    !words.some((word) => regExpTest(MUTATING_WORD, word))
  );
}

function provablyReadOnly(command: string): boolean {
  return shellWriteEffectsAreKnown(command) && shellCommandWriteTargets(command).length === 0;
}
