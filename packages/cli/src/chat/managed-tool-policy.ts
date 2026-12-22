/**
 * Managed and permission-profile tool rules (`tools.allow` / `ask` / `deny`) evaluated against one
 * tool call. Kept apart from `managed-settings.ts` because reading a command line needs `@omega/core`,
 * and `loadManagedSettings` is on the CLI's fast help path, which must never load core.
 */
import os from "node:os";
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
  pathArgumentTargets,
  pathGlobMatches,
  resolvePathArgument,
} from "./tool-argument-validators.js";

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
  /** The directory the command runs in, relative to the workspace root or absolute. */
  readonly cwd?: string;
  /** The call's literal path arguments (`path`, `from`, `to`, …), each one path, never shell syntax. */
  readonly paths?: readonly string[];
  /** Every other one-word string the call carries: a deny reads each as a path too, an allow never. */
  readonly mentions?: readonly string[];
  readonly platform?: NodeJS.Platform;
}

/** Words that make an argument name a path one (`path`, `file_path`, `filePath`, `uris`, `targetDir`). */
const PATH_KEY_WORD =
  /^(?:paths?|pathnames?|files?|filenames?|filepaths?|dirs?|directory|directories|folders?|uris?|urls?|src|sources?|dest|destinations?|targets?|locations?|from|to)$/u;
/**
 * What a reader peels off before a `file:` URL: Unicode spaces (Python strips U+0085, which `\s` leaves
 * out), an opening `<` or quote, and `URL:` or an outer scheme (`view-source:`, `git+`).
 */
const FILE_URL_LEAD = /^(?:[\s\u0085<"']|url:(?=\s)|[a-z][a-z0-9.-]*[:+](?!\s))*?(?=file:)/iu;
const OTHER_URL = /^[a-z][a-z0-9+.-]*:\/\//iu;
/** A C0 control or DEL left in an argument after URL input normalisation: no path rule can read it. */
const CONTROL = /[\u0000-\u001f\u007f]/u;

/**
 * An argument as a URL parser reads it: C0 controls and spaces trimmed from both ends, then every
 * tab, carriage return and line feed dropped, so ` file:…`, `fi\tle:…` and `.\t.` read as it does.
 */
function urlInput(text: string): string {
  // The lookbehind tries each run of spaces once, so a long run inside a file's text costs no time.
  return text
    .replace(/^[\u0000-\u0020]+|(?<![\u0000-\u0020])[\u0000-\u0020]+$/gu, "")
    .replace(/[\t\n\r]/gu, "");
}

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

/**
 * Every path a reader may take from a `file:` URL; none for any other text. A deny covers any of them,
 * an allow must cover them all, because readers disagree on three things:
 * - the authority: `file://build/x` is `build/x` in the workspace to a reader that cuts `file://` off,
 *   and `/x` to one that takes the host for this machine, as `127.0.0.1` or its own name is;
 * - dot segments: the URL parser drops `..` and `%2E%2E` by spelling, a reader of the raw path leaves
 *   them for the kernel to walk (`link/../x`);
 * - the query: part of the name to a reader that cuts off only the last fragment, as Python's does.
 */
function fileUrlPaths(text: string): string[] {
  const input = urlInput(text);
  const lead = FILE_URL_LEAD.exec(input)?.[0];
  if (lead === undefined) return [];
  const tail = /[<"']/u.test(lead)
    ? /(?<![\s\u0085>"'])[\s\u0085>"']+$/u
    : /(?<![\s\u0085])[\s\u0085]+$/u;
  const url = input.slice(lead.length).replace(tail, "");
  const rest = url.slice("file:".length);
  const authority = /^\/\/[^/?#]*/u.exec(rest)?.[0] ?? "";
  const readings = [rest.replace(/[?#].*$/su, ""), rest.replace(/#[^#]*$/u, "")].flatMap(
    (spelled) => [spelled.slice(authority.length), spelled.replace(/^\/\//u, "")],
  );
  if (URL.canParse(url)) {
    const { host, pathname } = new URL(url);
    readings.push(pathname, `${host}${pathname}`);
  }
  const paths = readings.map((reading) => {
    const decoded = decodeEscapes(reading);
    const drive = process.platform === "win32" && /^\/[A-Za-z]:(?:[\\/]|$)/u.test(decoded);
    return drive ? decoded.slice(1) : decoded;
  });
  return [...new Set(paths)].filter((reading) => reading.length > 0);
}

/** Decode every run of valid escapes, as a lenient decoder does: one bad `%` keeps only itself. */
function decodeEscapes(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/gu, (run) =>
    Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"),
  );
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
const SHELL_BREAK = /[\s;&|<>()]/u;

/** Evaluate managed tool allow/deny/ask rules. Precedence: deny > ask > allow > defer. */
export function evaluateManagedToolPolicy(
  policy: ManagedToolPolicy | undefined,
  toolName: string,
  commandLine?: string,
  context: ManagedToolPolicyContext = {},
): ManagedPolicyDecision {
  if (policy === undefined) return { decision: "defer" };
  const line = commandLine?.trim() ?? "";
  const targets = line.length > 0 ? [toolName, `${toolName}:${line}`, line] : [toolName];
  const segments = line.length === 0 ? [] : omegaShellCommandSegments(line);
  const paths = pathArguments(toolName, line, context);
  const scoped = [
    ...targets,
    ...operationCandidates(toolName, line.length === 0 ? undefined : line),
    ...(line.length === 0 ? [] : [`risk:${classifyOmegaCommandRisk(line).level}`]),
  ];
  const covers = (
    pattern: string,
    candidates: readonly string[],
    mode: Mode,
    withPaths: boolean,
  ): boolean => {
    const rule = pattern.trim();
    if (/^path:/i.test(rule))
      return withPaths && paths.length > 0 && pathRuleMatches(rule.slice(5), paths, mode, context);
    return candidates.some((candidate) => matchesCommandPolicyPattern(rule, candidate, mode));
  };
  const matchesAny = (patterns: readonly string[] | undefined): string | undefined =>
    patterns?.find((pattern) => covers(pattern, [...scoped, ...segments], "deny", true));
  const matchesAllow = (patterns: readonly string[] | undefined): readonly string[] | undefined => {
    if (patterns === undefined || patterns.length === 0) return undefined;
    if (segments.length === 0) {
      const rule = patterns.find((pattern) => covers(pattern, scoped, "allow", true));
      return rule === undefined ? undefined : [rule];
    }
    // A rule for the whole tool covers every line it runs.
    const toolRule = patterns.find((pattern) => matchesPolicyPattern(pattern, toolName));
    if (toolRule !== undefined) return [toolRule];
    // Segments carry no redirects, so no command rule covers a line that writes through one:
    // allow `npm install` never pre-approves `npm install > src/a.ts`.
    if (shellRedirectWriteTargets(line).length > 0) return undefined;
    // Otherwise an allow must cover EVERY command on the line: `git status` never pre-approves
    // `git status && curl … | sh`. Line-wide candidates (operation, risk, paths) only describe a
    // single command.
    const single = segments.length === 1;
    const rules = segments.map((segment) =>
      patterns.find((pattern) =>
        covers(
          pattern,
          [segment, `${toolName}:${segment}`, ...(single ? scoped : [])],
          "allow",
          single,
        ),
      ),
    );
    return rules.every((rule): rule is string => rule !== undefined) ? rules : undefined;
  };
  const denied = matchesAny(policy.deny);
  if (denied !== undefined) {
    return {
      decision: "deny",
      reason: `Tool "${toolName}" is denied by managed policy rule "${denied}".`,
    };
  }
  const asked = matchesAny(policy.ask);
  if (asked !== undefined) {
    return {
      decision: "ask",
      reason: `Tool "${toolName}" requires approval by managed policy rule "${asked}".`,
    };
  }
  const allowed = matchesAllow(policy.allow);
  if (allowed !== undefined) {
    // A rule names the call only when it matches the tool, the line or one of its commands.
    const names = [
      ...targets,
      ...segments.flatMap((segment) => [segment, `${toolName}:${segment}`]),
    ];
    const byEffect = allowed.some(
      (rule) =>
        /^path:/i.test(rule.trim()) ||
        !names.some((name) => matchesCommandPolicyPattern(rule.trim(), name, "allow")),
    );
    return {
      decision: "allow",
      reason: `Tool "${toolName}" is pre-approved by managed policy rule "${allowed[0]}".`,
      ...(byEffect ? { byEffect: true as const } : {}),
    };
  }
  return { decision: "defer" };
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

/** A path a call names: where it resolves (from every directory the line may `cd` into), or unknown. */
interface PathArgument {
  /** Absolute candidates; `undefined` when only the shell knows (an expansion, a glob, an unknown `cd`). */
  readonly at: readonly string[] | undefined;
  /** A whole argument an allow must cover: not the program word, not a plain flag, not a split-off value. */
  readonly operand: boolean;
}

const MAX_BASES = 16;
const PLAIN_FLAG = /^--?[A-Za-z0-9][\w-]*$/u;

/**
 * The paths a call names. A file tool's path arguments are literal paths; a command line it runs is
 * also read word by word, for a deny only. A command line is read word by word with shell quoting,
 * including the value after `=`, `:`, `@` or `,` and a value attached anywhere in a short-option group
 * (`--out=f`, `HEAD:f`, `@f`, `-ff`, `-0af`), then again without any quoting left inside the word.
 * Relative words resolve from the start directory and from every directory a `cd`/`pushd` on the line
 * names.
 */
function pathArguments(
  toolName: string,
  line: string,
  context: ManagedToolPolicyContext,
): readonly PathArgument[] {
  const root = path.resolve(context.workspaceRoot ?? process.cwd());
  // The command's directory as it is spelled and, through a symlink, where it really is.
  const starts = pathArgumentTargets(root, context.cwd ?? ".");
  // A control character makes the path unknown: every path deny covers it, no allow does.
  const literal = (value: string, operand: boolean): PathArgument => ({
    at: regExpTest(CONTROL, value) ? undefined : targetsFrom(starts, expandHome(value)),
    operand,
  });
  const named = (context.paths ?? [])
    .filter((value) => value.length > 0)
    .map((value) => literal(value, true));
  const mentioned = (context.mentions ?? [])
    .filter((value) => value.length > 0)
    .map((value) => literal(value, false));
  if (line.length === 0) return [...named, ...mentioned];
  if (!regExpTest(PATH_TOOL, toolName))
    return [...named, ...mentioned, ...commandPaths(line, starts)];
  return [
    ...(named.length > 0 ? named : [literal(line, true)]),
    ...mentioned,
    ...((context.paths ?? []).includes(line)
      ? []
      : commandPaths(line, starts).map((entry) => ({ ...entry, operand: false }))),
  ];
}

/**
 * Where `value` may resolve from each base, by spelling and as the kernel walks it (`link/../x` is
 * beside the link's target); undefined when any is unknown.
 */
function targetsFrom(bases: readonly string[] | undefined, value: string): string[] | undefined {
  const found = new Set<string>();
  for (const base of bases ?? []) {
    const targets = pathArgumentTargets(base, value);
    if (targets === undefined) return undefined;
    for (const target of targets) found.add(target);
  }
  return bases === undefined ? undefined : [...found];
}

function commandPaths(line: string, starts: readonly string[] | undefined): PathArgument[] {
  const words = shellWords(line);
  const bases = [...(starts ?? [])];
  let lostBase = starts === undefined;
  words.forEach((word, index) => {
    if (word !== "cd" && word !== "pushd" && word !== "popd") return;
    // `cd` alone, `cd -`, `popd` and a computed target go somewhere this does not know. Order is not
    // tracked (`(cd x); cat y`), so every word resolves from every directory the line names.
    const target = words
      .slice(index + 1)
      .find((next) => next === undefined || !/^(?:-[LPe@]+|--)$/u.test(next));
    // `cd` is logical by default and physical with `-P`: both directories count.
    const reached =
      word === "popd" || target === undefined || target === "-" || bases.length > MAX_BASES
        ? undefined
        : targetsFrom(bases, expandHome(target));
    if (reached === undefined) lostBase = true;
    else bases.push(...reached);
  });
  return words.flatMap((word, index): PathArgument[] => {
    if (word === undefined) return [{ at: undefined, operand: true }];
    return [...new Set(rereadings(word).flatMap(attachedValues))].flatMap((value, valueIndex) => {
      const operand = valueIndex === 0 && index > 0 && !PLAIN_FLAG.test(value);
      // A `file:` URL names its decoded path (`curl file:///x/%73ecrets`).
      return [value, ...fileUrlPaths(value)]
        .filter((reading) => reading.length > 0)
        .map((reading) => {
          const expanded = expandHome(reading);
          const absolute = path.isAbsolute(expanded);
          return {
            at: !absolute && lostBase ? undefined : targetsFrom(absolute ? ["/"] : bases, expanded),
            operand,
          };
        });
    });
  });
}

/**
 * A word as the shell passes it, then as a program that unquotes it again may take it: `xargs` drops
 * quotes and backslashes (`"a/b"`, `a/"b"`, `a/\b`), and a curl config line, a curl list of whole URLs
 * (`{file:///a,file:///b}`) and a `printf` escape hold a value between their marks (`url="a/b"\n`).
 */
function rereadings(word: string): string[] {
  return [word, word.replace(/["'\\]/gu, ""), ...word.split(/["'{},]|\\./su)];
}

/** A word and every value attached inside it: after `=`, `:`, `@` or `,`, from `file:`, or in a short-option group. */
function attachedValues(word: string): string[] {
  const values = [
    word,
    ...[...word.matchAll(/[=:@,]|(?=file:)/giu)].map((match) =>
      word.slice(match.index + match[0].length),
    ),
  ];
  // A short option's value may follow any letter of its group: `-abuild/x`, `-0abuild/x`, `-rtdir`.
  if (/^-[A-Za-z0-9]/u.test(word))
    for (let at = 2; at < word.length && /[A-Za-z0-9]/u.test(word[at - 1]!); at += 1)
      values.push(word.slice(at));
  return values;
}

/**
 * A deny covers a call naming any path the glob matches with `*` crossing `/` (so `*.pem` covers
 * `keys/a.pem` and `build/secrets/*` covers `build/secrets/sub/key`), anything under such a path, the
 * directory the glob protects (`cd build/secrets`, `grep -r x build/secrets`), or any path only the
 * shell can know. An allow covers a call only when every operand is known and matches, with `*`
 * kept inside one segment. Both sides resolve against
 * the workspace and through symlinks, so `./build/secrets/x`, `build/x/../secrets/x` and
 * `build//secrets/x` read alike, and a `..` after a symlink is read both by spelling and from the
 * link's target (`link/../build/secrets/x`), as the kernel walks it. Not a filesystem sandbox: a program that finds the file itself
 * (`grep -r token` with no path, an interpreter building the name) is the sandbox's to stop.
 */
function pathRuleMatches(
  rawGlob: string,
  paths: readonly PathArgument[],
  mode: Mode,
  context: ManagedToolPolicyContext,
): boolean {
  const glob = expandHome(rawGlob.trim());
  const options = {
    workspaceRoot: path.resolve(context.workspaceRoot ?? process.cwd()),
    ...(context.platform !== undefined ? { platform: context.platform } : {}),
  };
  const matches = (candidate: string): boolean => pathGlobMatches(glob, candidate, options);
  if (mode === "allow") {
    const operands = paths.filter((entry) => entry.operand);
    return (
      operands.length > 0 &&
      operands.every((entry) => entry.at !== undefined && entry.at.every(matches))
    );
  }
  const wide = glob.replace(/\*+/gu, "**").replace(/\/+$/u, "");
  const denied = (candidate: string): boolean =>
    pathGlobMatches(wide, candidate, options) || pathGlobMatches(`${wide}/**`, candidate, options);
  const wildcard = glob.indexOf("*");
  const split = glob.lastIndexOf("/", wildcard);
  // The directory a glob protects; none when the wildcard is in its first segment (`**/secrets/*`).
  const base = wildcard < 0 ? glob : split > 0 ? glob.slice(0, split) : undefined;
  const protectedBase = base === undefined ? undefined : resolvePathArgument(base, options);
  const platform = options.platform ?? process.platform;
  const fold = (text: string): string =>
    platform === "win32" || platform === "darwin" ? text.toLowerCase() : text;
  const isBase = (candidate: string): boolean =>
    protectedBase !== undefined &&
    fold(resolvePathArgument(candidate, options)) === fold(protectedBase);
  return paths.some(
    (entry) =>
      entry.at === undefined ||
      entry.at.some((candidate) => denied(candidate) || isBase(candidate)),
  );
}

function expandHome(value: string): string {
  return value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value;
}

/**
 * The words of a command line after quote removal; `undefined` for a word only the shell can know
 * (`$…`, a backtick, an unquoted glob or brace, `~user`, a backslash, an unterminated quote). A
 * quoted word that is itself a script (`sh -c 'cd x && cat y'`, `eval "…"`) is read again.
 */
function shellWords(line: string, depth = 0): (string | undefined)[] {
  const words: (string | undefined)[] = [];
  let word = "";
  let active = false;
  let unknown = false;
  let quote: "'" | '"' | undefined;
  const end = (): void => {
    if (active) {
      words.push(unknown ? undefined : word);
      if (!unknown && depth < 4 && SHELL_BREAK.test(word))
        words.push(...shellWords(word, depth + 1));
    }
    word = "";
    active = false;
    unknown = false;
  };
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word += char;
    } else if (quote === '"') {
      if (char === '"') quote = undefined;
      else {
        if (char === "$" || char === "`" || char === "\\") unknown = true;
        word += char;
      }
    } else if (char === "'" || char === '"') {
      quote = char;
      active = true;
    } else if (SHELL_BREAK.test(char)) {
      end();
    } else {
      const next = line[index + 1];
      const homeTilde =
        char === "~" && !active && (next === undefined || next === "/" || SHELL_BREAK.test(next));
      if (/[$`\\*?[{]/u.test(char) || (char === "~" && !active && !homeTilde)) unknown = true;
      word += char;
      active = true;
    }
  }
  if (quote !== undefined) unknown = true;
  end();
  return words;
}
