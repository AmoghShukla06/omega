/**
 * @module shell-line-git-config
 *
 * Which git configuration keys hold something git will RUN, and what a line that sets one means.
 *
 * One classifier, three ways a line can set configuration:
 *   - `git -c KEY=VALUE <subcommand>` (a global option, `shell-line-git.ts`);
 *   - `git clone -c/--config KEY=VALUE` (config written into the new repository);
 *   - a `git config` WRITE (`git config KEY VALUE`, `--add`, `--replace-all`, git 2.46+ `git config
 *     set KEY VALUE`), to the repository, `--global` (`~/.gitconfig`) or any `--file`.
 *
 * A key is CODE when git starts a program from its value (`core.pager`, `diff.<driver>.textconv`,
 * `filter.<driver>.smudge`, `credential.helper`, `alias.<name>` …) or when it pulls in other
 * configuration that can hold such a key (`include.path`, `includeIf.<cond>.path`). Writing one is
 * `unresolvable_shell_construct`: the sandbox cannot vet what a later `git status` will run, so a gate
 * must ask and a surface that cannot ask denies. When the value is a literal command line it is also
 * analysed as one, so a denylisted program or a protected path in it is refused outright.
 *
 * This is the TEXT layer, and it is knowingly incomplete: a repository's own config file
 * (`sub/.git/config`, one written by a file tool, one a `--git-dir` points at) holds the same keys
 * and no line mentions them. What contains that is the kernel layer (`sandbox-seatbelt-profile.ts`):
 * whatever git ends up running cannot read the secret paths, write `.git`, or exec `sudo`.
 */
import type { ShellProgramHost } from "./shell-line-programs.js";

/** Keys (lowercased `section[.subsection].name`) whose value git runs, or that pull in more config. */
const CODE_KEYS: readonly RegExp[] = [
  /^alias\./, // `!cmd` is a shell command line; any other value is a git command line (`submodule foreach …`)
  /^core\.(?:pager|editor|fsmonitor|sshcommand|hookspath|askpass|gitproxy|alternaterefscommand)$/,
  /^sequence\.editor$/,
  /^pager\./,
  /^diff\.(?:external|.+\.(?:command|textconv))$/,
  /^(?:diff|merge)tool\..+\.(?:cmd|path)$/,
  /^merge\..+\.driver$/,
  /^filter\./,
  /^credential\.(?:.+\.)?helper$/,
  /^gpg\.(?:.+\.)?program$/,
  /^gpg\.ssh\.defaultkeycommand$/,
  /^remote\..+\.(?:uploadpack|receivepack|vcs)$/,
  /^uploadpack\.packobjectshook$/,
  /^protocol\./, // `protocol.ext.allow` turns on the transport whose URL is a command
  /^include(?:if)?\./, // another config file, which can set any key above
  /^init\.templatedir$/, // templates carry hooks
  /^submodule\..+\.update$/, // `!cmd`
  /^interactive\.difffilter$/,
  /^trailer\..+\.(?:command|cmd)$/,
  /^sendemail\./,
  /^(?:guitool|browser|man)\..+\.(?:cmd|path)$/,
  /^(?:web|help|instaweb)\.browser$/,
  /^instaweb\.httpd$/,
  /^tar\..+\.command$/, // `git archive` pipes through it
  /^gc\.recentobjectshook$/
];

/** Code keys whose value is itself a command line (not a file, a directory or a name). */
const COMMAND_VALUE_KEYS =
  /^(?:core\.(?:pager|editor|fsmonitor|sshcommand|askpass|gitproxy|alternaterefscommand)|sequence\.editor|pager\..+|diff\.(?:external|.+\.(?:command|textconv))|(?:diff|merge)tool\..+\.cmd|merge\..+\.driver|filter\..+\.(?:clean|smudge|process)|gpg\.(?:.+\.)?program|gpg\.ssh\.defaultkeycommand|remote\..+\.(?:uploadpack|receivepack)|uploadpack\.packobjectshook|interactive\.difffilter|trailer\..+\.(?:command|cmd)|sendemail\.(?:smtpserver|tocmd|cccmd|headercmd)|(?:guitool|browser|man)\..+\.cmd|tar\..+\.command|gc\.recentobjectshook)$/;
/** Code keys whose value is a shell command line only when it starts with `!`. */
const BANG_VALUE_KEYS = /^(?:alias\..+|credential\.(?:.+\.)?helper|submodule\..+\.update)$/;

/** True when git runs something named by `key`'s value (or `key` includes more configuration). */
export function gitConfigKeyRunsCode(key: string): boolean {
  const lower = key.toLowerCase();
  return CODE_KEYS.some((pattern) => pattern.test(lower));
}

/** The command line git would run from `key = value`, when the value is one; otherwise undefined. */
export function gitConfigValueCommand(key: string, value: string): string | undefined {
  const lower = key.toLowerCase();
  if (BANG_VALUE_KEYS.test(lower)) return value.startsWith("!") && value.length > 1 ? value.slice(1) : undefined;
  return COMMAND_VALUE_KEYS.test(lower) && value.trim().length > 0 ? value : undefined;
}

/**
 * One `KEY=VALUE` given to `git -c` or `git clone -c` (or a `--config-env` pair): always reported —
 * any configuration on the command line is asked about, because the code keys are open-ended — and a
 * literal command-line value is analysed.
 */
export async function gitConfigSetting(host: ShellProgramHost, raw: string | undefined, fromEnv: boolean, where: string): Promise<void> {
  host.unresolve("unresolvable_shell_construct", `${where} sets configuration that can start a program`);
  if (fromEnv) {
    host.unresolve("unresolvable_shell_construct", "git --config-env reads a config value from the environment at run time");
    return;
  }
  if (raw === undefined) return; // the value is built at run time — reported above, nothing to read
  const eq = raw.indexOf("=");
  if (eq < 0) return; // `-c KEY` with no value: reported above
  await analyseValue(host, raw.slice(0, eq), raw.slice(eq + 1));
}

/** `git config` options that take an argument, as the next word or attached with `=`. */
const CONFIG_OPTIONS_WITH_ARG = new Set(["-f", "--file", "--blob", "--type", "--default", "--comment", "--value", "--url"]);
/** `git config` options that only read or remove: what follows is a name (and a pattern), never a new value. */
const CONFIG_READ_OPTIONS = new Set([
  "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool",
  "-l", "--list", "--unset", "--unset-all", "--remove-section"
]);
/** Every long `git config` option (old and 2.46+ spellings); git also takes any unique abbreviation of one. */
const CONFIG_LONG_OPTIONS = [
  ...[...CONFIG_OPTIONS_WITH_ARG, ...CONFIG_READ_OPTIONS].filter((option) => option.startsWith("--")),
  "--global", "--system", "--local", "--worktree", "--replace-all", "--add", "--rename-section", "--fixed-value", "--edit",
  "--bool", "--int", "--bool-or-int", "--bool-or-str", "--path", "--expiry-date", "--null", "--name-only", "--includes",
  "--show-origin", "--show-scope", "--show-names", "--all", "--regexp"
];
/** Short options: `-f`/`-t` take an argument; `-l`, `-e`, `-z` do not. */
const CONFIG_SHORT_OPTIONS: Readonly<Record<string, string>> = { f: "-f", t: "--type", l: "-l", e: "--edit", z: "--null" };

/**
 * The option a `git config` word names, the way git's option parser reads it: `--name[=value]` exactly or by a unique
 * prefix (`--fil` is `--file`, `--ed` is `--edit`), `--no-name` as a negation (which never writes), short options
 * bundled (`-lz`, `-fFILE`). Undefined for a word git would refuse or that this cannot read: the caller asks then.
 */
function configOption(word: string): { readonly name: string; readonly attached: boolean } | undefined {
  if (word.startsWith("--")) {
    const eq = word.indexOf("=");
    const spelled = word.slice(0, eq < 0 ? undefined : eq);
    const negated = spelled.startsWith("--no-") && !CONFIG_LONG_OPTIONS.includes(spelled);
    const typed = negated ? `--${spelled.slice(5)}` : spelled;
    const matches = CONFIG_LONG_OPTIONS.includes(typed) ? [typed] : CONFIG_LONG_OPTIONS.filter((option) => option.startsWith(typed));
    if (matches.length !== 1) return undefined;
    return { name: negated ? "--no-" : matches[0]!, attached: eq >= 0 };
  }
  const first = CONFIG_SHORT_OPTIONS[word[1] ?? ""];
  if (first === undefined) return undefined;
  if (first === "-f" || first === "--type") return { name: first, attached: word.length > 2 };
  // A bundle of flags only (`-lz`); a value-taking letter later in the bundle is not read here.
  return [...word.slice(2)].every((letter) => ["l", "z"].includes(letter)) || word.length === 2 ? { name: first, attached: false } : undefined;
}

/** git 2.46+ `git config <verb>`: which verbs read or remove, which write. */
const CONFIG_READ_VERBS = new Set(["get", "list", "unset", "remove-section"]);

/**
 * A `git config …` command (`words[start]` is the first word after `config`). A write of a code key
 * is reported (and its literal value analysed); `--edit` and `--rename-section` can set any key, so
 * they are reported too. Reads, unsets and writes of ordinary keys (`user.name`) are untouched.
 */
export async function checkGitConfigCommand(host: ShellProgramHost, words: readonly (string | undefined)[], start: number): Promise<void> {
  if (words.slice(start).some((word) => word === undefined)) {
    host.unresolve("unresolvable_shell_construct", "git config's arguments are decided only when the line runs");
    return;
  }
  const args = words.slice(start) as readonly string[];
  const positional: string[] = [];
  let verb: string | undefined;
  let adds = false;
  let reads = false;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (word === "--") { positional.push(...args.slice(i + 1)); break; }
    if (word.startsWith("-") && word.length > 1) {
      const option = configOption(word);
      if (option === undefined) {
        host.unresolve("unresolvable_shell_construct", "git config is given an option this cannot read, so whether it writes a setting git runs is unknown");
        continue;
      }
      const name = option.name;
      if (name === "-e" || name === "--edit") {
        host.unresolve("unresolvable_shell_construct", "git config --edit opens the configuration in an editor, where any key can be set");
      } else if (name === "--rename-section") {
        host.unresolve("unresolvable_shell_construct", "git config --rename-section can move settings into a section git runs");
      } else if (name === "--add" || name === "--replace-all") {
        adds = true;
      } else if (CONFIG_READ_OPTIONS.has(name)) {
        reads = true;
      } else if (CONFIG_OPTIONS_WITH_ARG.has(name) && !option.attached) {
        i += 1;
      }
      continue;
    }
    if (verb === undefined && positional.length === 0 && /^(?:get|list|set|unset|rename-section|remove-section|edit)$/.test(word)) {
      verb = word;
      if (verb === "edit") host.unresolve("unresolvable_shell_construct", "git config edit opens the configuration in an editor, where any key can be set");
      if (verb === "rename-section") host.unresolve("unresolvable_shell_construct", "git config rename-section can move settings into a section git runs");
      continue;
    }
    positional.push(word);
  }
  if (reads || (verb !== undefined && CONFIG_READ_VERBS.has(verb))) return;
  const writes = verb === "set" || adds || (verb === undefined && positional.length >= 2);
  const key = positional[0];
  if (!writes || key === undefined || !gitConfigKeyRunsCode(key)) return;
  host.unresolve("unresolvable_shell_construct", `git config writes ${key}, a setting git runs as a program`);
  const value = positional[1];
  if (value !== undefined) await analyseValue(host, key, value);
}

async function analyseValue(host: ShellProgramHost, key: string, value: string): Promise<void> {
  const command = gitConfigValueCommand(key, value);
  if (command !== undefined) await host.nestedText([command], undefined, "git runs a configured program as a command line");
}
